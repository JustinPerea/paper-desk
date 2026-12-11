"""The only way the harness starts another program.

run() and run_until() accept the Python interpreter running the harness (for its own stage scripts) and the tools
named in TOOLS, taken from PATH. Any other program raises PermissionError: neither a paper nor a setting can choose
what runs. The TeX route's programs (TEX_PROGRAMS and pandoc) also run only in the shape checked here: their flags, an
environment made only of the keys allowed below, and limits on file size and memory. A process that calls
kill_children_on_exit() has every program run() or run_until() starts for it end when it ends.
"""
import errno
import os
import pathlib
import resource
import shutil
import signal
import subprocess
import sys
import threading
import time

TOOLS = frozenset({
    "pdfinfo", "pdftoppm",  # poppler: page counts and page renders
    "tesseract",  # OCR of tick labels, figure text and unmapped glyphs
    "ocrmypdf",  # text layer for a scanned PDF (optional; not installed in the sandbox)
    "docling",  # equation LaTeX (optional; not installed in the sandbox)
    "pandoc", "pdflatex", "xelatex", "bibtex", "biber",  # TeX route
})

# The TeX route's engines, the only ones it runs. Each pass is `<engine> ENGINE_FLAGS -fmt=<engine> -- <file>`
# (engine_argv): no shell escape, the first line of the file never chooses a format, the engine's own format.
ENGINES = ("pdflatex", "xelatex")
TEX_PROGRAMS = frozenset(ENGINES) | {"bibtex", "biber"}
ENGINE_FLAGS = ("-no-shell-escape", "-no-parse-first-line", "-interaction=nonstopmode", "-halt-on-error")
# biber with no configuration file, its data files looked up in the working folder
BIBER_FLAGS = ("--noconf", "--input-directory=.")
# Where TeX looks for a format: the distribution's own trees. TeX's default also looks in the working folder and in the
# per-user trees, which the TeX route places in the build.
TEXFORMATS = "{!!$TEXMFLOCAL,!!$TEXMFSYSCONFIG,!!$TEXMFSYSVAR,!!$TEXMFDIST}/web2c{/$engine,}"
# Settings every TeX program gets, and the only keys its environment may hold (kpathsea takes a setting from the
# environment before texmf.cnf, so nothing else may pass)
TEX_ENV = {"openin_any": "p", "openout_any": "p", "shell_escape": "f", "shell_escape_commands": "",
           "TEXFORMATS": TEXFORMATS}
TEX_TREES = ("TEXMFHOME", "TEXMFCONFIG", "TEXMFVAR")
TEX_ENV_KEYS = frozenset({"PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", *TEX_TREES, *TEX_ENV})
# The largest file a TeX program may write, and its address space. macOS does not let a process lower its
# address-space limit, so there only the file size applies; elsewhere a limit that cannot be set stops the program
# before it starts.
TEX_LIMITS = ((resource.RLIMIT_FSIZE, 2 << 30),) if sys.platform == "darwin" else \
    ((resource.RLIMIT_FSIZE, 2 << 30), (resource.RLIMIT_AS, 4 << 30))
# pandoc's heap limit (GHC runtime options, first on its command line), and the keys its environment may hold
PANDOC_RTS = ("+RTS", "-M2g", "-RTS")
PANDOC_ENV_KEYS = frozenset({"PATH", "HOME", "LANG", "LC_ALL", "LC_CTYPE"})

DEVNULL = subprocess.DEVNULL
TimeoutExpired = subprocess.TimeoutExpired

# run_until: how long a stopped process group gets after SIGTERM before SIGKILL, and again after SIGKILL before
# run_until gives up waiting for it
GRACE_S = 5.0
# the signals that stop this process; run_until stops its process group before it obeys one
STOP_SIGNALS = (signal.SIGTERM, signal.SIGINT, signal.SIGHUP)


def which(name):
    """The PATH copy of an allowed tool, or None when it is not installed."""
    if name not in TOOLS:
        raise PermissionError(f"not an allowed tool: {name!r}")
    return shutil.which(name)


_child_setup = None     # what kill_children_on_exit() has a child run before its program starts
_main_thread_only = False   # set by kill_children_on_exit(): run() only from the main thread


def kill_children_on_exit():
    """From now on, every program run() or run_until() starts in this process gets SIGKILL when this process ends,
    however it ends (Linux's parent-death signal, set in the child before its program starts). Returns False, changing
    nothing, where the system has no such signal (macOS). The signal comes when the thread that started the program
    ends, so from now on run() and run_until() refuse a call from any thread but the main one, on every system."""
    global _child_setup, _main_thread_only
    _main_thread_only = True
    try:
        import ctypes
        prctl = ctypes.CDLL(None, use_errno=True).prctl
    except (OSError, AttributeError):
        return False
    prctl.argtypes = [ctypes.c_int] + [ctypes.c_ulong] * 4   # int prctl(int option, unsigned long arg2, ...)
    prctl.restype = ctypes.c_int
    parent, kill = os.getpid(), int(signal.SIGKILL)

    def die_with_parent():
        if prctl(1, kill, 0, 0, 0) != 0:     # PR_SET_PDEATHSIG; an error stops the program from starting
            raise OSError(ctypes.get_errno(), "PR_SET_PDEATHSIG failed")
        if os.getppid() != parent:           # the parent ended before the signal was set: end as it would have
            os.kill(os.getpid(), kill)

    _child_setup = die_with_parent
    return True


def pandoc_argv(src, dest):
    """The one argv pandoc starts with (assemble.py): its heap limit, --sandbox ahead of every other option, LaTeX
    from `src` to GitHub Markdown in `dest`."""
    return ["pandoc", *PANDOC_RTS, "--sandbox", src, "-f", "latex", "-t", "gfm", "--wrap=none",
            "--shift-heading-level-by=1", "-o", dest]


def engine_argv(engine, file):
    """The argv of one engine pass over `file`, the only shape run() starts an engine in."""
    return [engine, *ENGINE_FLAGS, f"-fmt={engine}", "--", file]


def _apply_tex_limits():
    """In the child, before a TeX program starts: lower its file-size and address-space limits (to the current hard
    limit if that is lower already). An error here stops the program from starting."""
    for res, value in TEX_LIMITS:
        hard = resource.getrlimit(res)[1]
        value = value if hard == resource.RLIM_INFINITY else min(value, hard)
        resource.setrlimit(res, (value, value))


# characters kpathsea reads as path syntax in a variable's value: a list (":" ";"), a variable ("$"), the home folder
# ("~"), braces ("{a,b}") and "!!"
KPSE_SYNTAX = frozenset(":;$~{},!")


def _trees_in_build(env, cwd):
    """HOME and each per-user TeX tree: an absolute path, written plainly (no "..", "//" or kpathsea syntax), inside
    the working folder's _texmf, where build_tex makes them."""
    if cwd is None:
        return False
    root = pathlib.Path(os.fspath(cwd)).resolve() / "_texmf"
    for key in ("HOME", *TEX_TREES):
        v = env.get(key)
        if (not v or not os.path.isabs(v) or os.path.normpath(v) != v or v.startswith("//")
                or KPSE_SYNTAX.intersection(v) or not pathlib.Path(v).resolve().is_relative_to(root)):
            return False
    return True


def _plain_stem(s):
    """A file name in the working folder, as BibTeX and biber are given one: not empty, no folder, not an option."""
    return bool(s) and "/" not in s and not s.startswith("-")


def _tex_checked(name, args, kwargs):
    """PermissionError unless a TeX program's argv (without the program) and environment have the TeX route's shape."""
    env = kwargs.get("env")
    if not isinstance(env, dict):
        raise PermissionError(f"{name} runs only with an explicit env=")
    if set(env) - TEX_ENV_KEYS:
        raise PermissionError(f"{name}: environment keys not allowed: {sorted(set(env) - TEX_ENV_KEYS)}")
    if any(env.get(k) != v for k, v in TEX_ENV.items()) or not all(env.get(k) for k in TEX_TREES):
        raise PermissionError(f"{name}: the environment lacks the TeX route's settings")
    if not _trees_in_build(env, kwargs.get("cwd")):
        raise PermissionError(f"{name}: HOME and the TeX trees must be folders under the working folder's _texmf")
    if name in ENGINES:
        ok = (len(args) == len(ENGINE_FLAGS) + 3 and args[:-1] == engine_argv(name, "")[1:-1]
              and not args[-1].startswith("-"))
    elif name == "biber":
        # its output is the .bbl beside the .bcf it reads, both in the working folder
        ok = (len(args) == 5 and tuple(args[:2]) == BIBER_FLAGS and args[3] == "--" and _plain_stem(args[4])
              and args[2] == f"--output-file={args[4]}.bbl")
    else:  # bibtex
        ok = len(args) == 1 and _plain_stem(args[0])
    if not ok:
        raise PermissionError(f"{name}: not the argv the TeX route runs it with")


def _pandoc_checked(args, kwargs):
    env = kwargs.get("env")
    if not isinstance(env, dict) or set(env) - PANDOC_ENV_KEYS:
        raise PermissionError("pandoc runs only with an explicit env= of PATH, HOME and the locale")
    # exactly pandoc_argv's shape; the two file names may not read as an option or as the runtime's +RTS
    ok = (len(args) == len(pandoc_argv("", "")) - 1 and args == pandoc_argv(args[4], args[-1])[1:]
          and all(f and not f.startswith(("-", "+")) for f in (args[4], args[-1])))
    if not ok:
        raise PermissionError("pandoc runs only as: pandoc +RTS -M2g -RTS --sandbox <in> -f latex -t gfm --wrap=none "
                              "--shift-heading-level-by=1 -o <out>")


def _in_child(tex):
    """The one function run in the child before its program starts, or None: for a TeX program its limits
    (_apply_tex_limits), then, once kill_children_on_exit() has set it, the parent-death signal. Either one failing
    stops the program from starting."""
    setup = _child_setup
    if not tex:
        return setup
    if setup is None:
        return _apply_tex_limits

    def limits_then_signal():
        _apply_tex_limits()
        setup()
    return limits_then_signal


def _checked(cmd, kwargs):
    """The argv to start, with an allowed tool's PATH copy in front; PermissionError for anything else. Returns the
    argv and the keyword arguments to start it with.

    A shell, another executable for the same argv (`executable=`) and code run in the child before it starts
    (`preexec_fn=`) are refused, so the program that runs is always the one checked here. A TeX program or pandoc is
    also checked for the TeX route's shape (_tex_checked, _pandoc_checked). The only code run in the child is this
    module's own, _in_child's: TEX_LIMITS for a TeX program, then kill_children_on_exit's signal once it is set."""
    if kwargs.get("shell"):
        raise PermissionError("a shell is not allowed")
    for key in ("executable", "preexec_fn"):
        if key in kwargs:
            raise PermissionError(f"{key}= is not allowed")
    if _main_thread_only and threading.current_thread() is not threading.main_thread():
        raise PermissionError("after kill_children_on_exit(), programs start only from the main thread")
    cmd = [os.fspath(c) for c in cmd]
    exe = cmd[0]
    tex = False
    if exe != sys.executable:
        name = os.path.basename(exe)
        path = which(name)
        if exe not in (name, path):
            raise PermissionError(f"not an allowed tool: {exe!r}")
        if name in TEX_PROGRAMS:
            _tex_checked(name, cmd[1:], kwargs)
            tex = True
        elif name == "pandoc":
            _pandoc_checked(cmd[1:], kwargs)
        if path is None:
            raise FileNotFoundError(errno.ENOENT, "not found on PATH", name)
        cmd[0] = path
    setup = _in_child(tex)
    if setup is not None:
        kwargs = {**kwargs, "preexec_fn": setup}
    return cmd, kwargs


def run(cmd, **kwargs):
    """subprocess.run for an allowed program, given by bare name or by the path which() returns."""
    cmd, kwargs = _checked(cmd, kwargs)
    return subprocess.run(cmd, **kwargs)


def _stop_group(proc, grace=None):
    """SIGTERM to proc's process group, then SIGKILL to what is left of it `grace` seconds (GRACE_S) later.

    Returns once the group is empty, or `grace` seconds after the SIGKILL. The group is gone when signalling it fails:
    ESRCH, or EPERM, which macOS gives for a group left with only exited processes."""
    grace = GRACE_S if grace is None else grace
    for sig in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(proc.pid, sig)
        except (ProcessLookupError, PermissionError):
            return
        end = time.monotonic() + grace
        while time.monotonic() < end:
            proc.poll()  # an exited leader that nobody waited for still counts as a member of its group
            try:
                os.killpg(proc.pid, 0)
            except (ProcessLookupError, PermissionError):
                return
            time.sleep(0.05)


def _stop_group_first(started, grace):
    """While run_until runs: a stop signal to this process stops the group of started["proc"] (once it exists), then is
    obeyed as before. Installed before the program starts, so no signal falls between the two.

    Python runs signal handlers only in the main thread, so from any other thread nothing is installed. A signal this
    process ignores stays ignored. Returns the function that puts the old handlers back."""
    if threading.current_thread() is not threading.main_thread():
        return lambda: None
    old = {}

    def obey(signum, frame):
        if started.get("proc") is not None:
            _stop_group(started["proc"], grace)
        for s, handler in old.items():
            signal.signal(s, handler)
        os.kill(os.getpid(), signum)

    for s in STOP_SIGNALS:
        if signal.getsignal(s) is not signal.SIG_IGN:
            old[s] = signal.signal(s, obey)
    return lambda: [signal.signal(s, handler) for s, handler in old.items()]


def run_until(cmd, deadline, grace=None, **kwargs):
    """run(), with a deadline for the program and every process it starts.

    `deadline` is a time.monotonic() value. The program starts in a new session, so it and its children form a process
    group of their own. At the deadline the group gets SIGTERM, then SIGKILL `grace` seconds (GRACE_S) later, and TimeoutExpired
    is raised once it is empty. When the program exits in time, whatever it left running in the group is stopped the
    same way. A process that calls setsid() or setpgid() leaves the group, and this does not stop it.

    Because the group is no longer this process's, a signal sent to this process's group (as `timeout` sends one) does
    not reach it: if this process gets SIGTERM, SIGINT or SIGHUP while it waits, it stops the group first. SIGKILL
    cannot be caught, and leaves the group running. So a run_until inside a program that a run_until started (a TeX
    pass inside stage 1b) takes a smaller `grace` than the outer one: its group is gone before the outer SIGKILL."""
    grace = GRACE_S if grace is None else grace
    for key in ("start_new_session", "process_group"):
        if key in kwargs:
            raise PermissionError(f"{key}= is not allowed")
    cmd, kwargs = _checked(cmd, kwargs)
    if kwargs.pop("capture_output", False):
        kwargs["stdout"] = kwargs["stderr"] = subprocess.PIPE
    start = time.monotonic()
    started = {}
    restore = _stop_group_first(started, grace)
    try:
        proc = started["proc"] = subprocess.Popen(cmd, start_new_session=True, **kwargs)
        try:
            out, err = proc.communicate(timeout=max(0.0, deadline - time.monotonic()))
        except subprocess.TimeoutExpired:
            _stop_group(proc, grace)
            try:
                out, err = proc.communicate(timeout=grace)
            except subprocess.TimeoutExpired:  # a process outside the group still holds the pipes
                for f in (proc.stdout, proc.stderr):
                    if f:
                        f.close()
                proc.wait()
                out = err = None
            raise subprocess.TimeoutExpired(cmd, deadline - start, output=out, stderr=err) from None
        _stop_group(proc, grace)
        return subprocess.CompletedProcess(cmd, proc.returncode, out, err)
    finally:
        restore()
