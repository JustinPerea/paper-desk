"""The only way the harness starts another program.

run() and run_until() accept the Python interpreter running the harness (for its own stage scripts) and the tools
named in TOOLS, taken from PATH. Any other program raises PermissionError: neither a paper nor a setting can choose
what runs.
"""
import errno
import os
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
    "pandoc", "pdflatex", "xelatex", "lualatex", "bibtex", "biber",  # TeX route
})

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


def _checked(cmd, kwargs):
    """The argv to start, with an allowed tool's PATH copy in front; PermissionError for anything else.

    A shell, another executable for the same argv (`executable=`) and code run in the child before it starts
    (`preexec_fn=`) are refused, so the program that runs is always the one checked here."""
    if kwargs.get("shell"):
        raise PermissionError("a shell is not allowed")
    for key in ("executable", "preexec_fn"):
        if key in kwargs:
            raise PermissionError(f"{key}= is not allowed")
    cmd = [os.fspath(c) for c in cmd]
    exe = cmd[0]
    if exe != sys.executable:
        name = os.path.basename(exe)
        path = which(name)
        if exe not in (name, path):
            raise PermissionError(f"not an allowed tool: {exe!r}")
        if path is None:
            raise FileNotFoundError(errno.ENOENT, "not found on PATH", name)
        cmd[0] = path
    return cmd


def run(cmd, **kwargs):
    """subprocess.run for an allowed program, given by bare name or by the path which() returns."""
    return subprocess.run(_checked(cmd, kwargs), **kwargs)


def _stop_group(proc):
    """SIGTERM to proc's process group, then SIGKILL to what is left of it GRACE_S seconds later.

    Returns once the group is empty, or GRACE_S seconds after the SIGKILL. The group is gone when signalling it fails:
    ESRCH, or EPERM, which macOS gives for a group left with only exited processes."""
    for sig in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(proc.pid, sig)
        except (ProcessLookupError, PermissionError):
            return
        end = time.monotonic() + GRACE_S
        while time.monotonic() < end:
            proc.poll()  # an exited leader that nobody waited for still counts as a member of its group
            try:
                os.killpg(proc.pid, 0)
            except (ProcessLookupError, PermissionError):
                return
            time.sleep(0.05)


def _stop_group_first(started):
    """While run_until runs: a stop signal to this process stops the group of started["proc"] (once it exists), then is
    obeyed as before. Installed before the program starts, so no signal falls between the two.

    Python runs signal handlers only in the main thread, so from any other thread nothing is installed. A signal this
    process ignores stays ignored. Returns the function that puts the old handlers back."""
    if threading.current_thread() is not threading.main_thread():
        return lambda: None
    old = {}

    def obey(signum, frame):
        if started.get("proc") is not None:
            _stop_group(started["proc"])
        for s, handler in old.items():
            signal.signal(s, handler)
        os.kill(os.getpid(), signum)

    for s in STOP_SIGNALS:
        if signal.getsignal(s) is not signal.SIG_IGN:
            old[s] = signal.signal(s, obey)
    return lambda: [signal.signal(s, handler) for s, handler in old.items()]


def run_until(cmd, deadline, **kwargs):
    """run(), with a deadline for the program and every process it starts.

    `deadline` is a time.monotonic() value. The program starts in a new session, so it and its children form a process
    group of their own. At the deadline the group gets SIGTERM, then SIGKILL GRACE_S seconds later, and TimeoutExpired
    is raised once it is empty. When the program exits in time, whatever it left running in the group is stopped the
    same way. A process that calls setsid() or setpgid() leaves the group, and this does not stop it.

    Because the group is no longer this process's, a signal sent to this process's group (as `timeout` sends one) does
    not reach it: if this process gets SIGTERM, SIGINT or SIGHUP while it waits, it stops the group first. SIGKILL
    cannot be caught, and leaves the group running."""
    for key in ("start_new_session", "process_group"):
        if key in kwargs:
            raise PermissionError(f"{key}= is not allowed")
    cmd = _checked(cmd, kwargs)
    if kwargs.pop("capture_output", False):
        kwargs["stdout"] = kwargs["stderr"] = subprocess.PIPE
    start = time.monotonic()
    started = {}
    restore = _stop_group_first(started)
    try:
        proc = started["proc"] = subprocess.Popen(cmd, start_new_session=True, **kwargs)
        try:
            out, err = proc.communicate(timeout=max(0.0, deadline - time.monotonic()))
        except subprocess.TimeoutExpired:
            _stop_group(proc)
            try:
                out, err = proc.communicate(timeout=GRACE_S)
            except subprocess.TimeoutExpired:  # a process outside the group still holds the pipes
                for f in (proc.stdout, proc.stderr):
                    if f:
                        f.close()
                proc.wait()
                out = err = None
            raise subprocess.TimeoutExpired(cmd, deadline - start, output=out, stderr=err) from None
        _stop_group(proc)
        return subprocess.CompletedProcess(cmd, proc.returncode, out, err)
    finally:
        restore()
