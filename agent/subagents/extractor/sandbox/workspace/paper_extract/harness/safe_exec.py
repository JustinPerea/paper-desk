"""The only way the harness starts another program.

run() accepts the Python interpreter running the harness (for its own stage scripts) and the tools named in TOOLS,
taken from PATH. Any other program raises PermissionError: neither a paper nor a setting can choose what runs.
A process that calls kill_children_on_exit() has every program run() starts for it end when it ends.
"""
import errno
import os
import shutil
import signal
import subprocess
import sys
import threading

TOOLS = frozenset({
    "pdfinfo", "pdftoppm",  # poppler: page counts and page renders
    "tesseract",  # OCR of tick labels, figure text and unmapped glyphs
    "ocrmypdf",  # text layer for a scanned PDF (optional; not installed in the sandbox)
    "docling",  # equation LaTeX (optional; not installed in the sandbox)
    "pandoc", "pdflatex", "xelatex", "lualatex", "bibtex", "biber",  # TeX route
})

DEVNULL = subprocess.DEVNULL
TimeoutExpired = subprocess.TimeoutExpired


def which(name):
    """The PATH copy of an allowed tool, or None when it is not installed."""
    if name not in TOOLS:
        raise PermissionError(f"not an allowed tool: {name!r}")
    return shutil.which(name)


_child_setup = None     # what kill_children_on_exit() has a child run before its program starts
_main_thread_only = False   # set by kill_children_on_exit(): run() only from the main thread


def kill_children_on_exit():
    """From now on, every program run() starts in this process gets SIGKILL when this process ends, however it ends
    (Linux's parent-death signal, set in the child before its program starts). Returns False, changing nothing, where
    the system has no such signal (macOS). The signal comes when the thread that started the program ends, so from now
    on run() refuses a call from any thread but the main one, on every system."""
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


def run(cmd, **kwargs):
    """subprocess.run for an allowed program, given by bare name or by the path which() returns.

    A shell, another executable for the same argv (`executable=`) and code run in the child before it starts
    (`preexec_fn=`) are refused, so the program that runs is always the one checked here. The only code run in the
    child is this module's own (kill_children_on_exit)."""
    if kwargs.get("shell"):
        raise PermissionError("a shell is not allowed")
    for key in ("executable", "preexec_fn"):
        if key in kwargs:
            raise PermissionError(f"{key}= is not allowed")
    if _main_thread_only and threading.current_thread() is not threading.main_thread():
        raise PermissionError("after kill_children_on_exit(), programs start only from the main thread")
    if _child_setup is not None:
        kwargs = {**kwargs, "preexec_fn": _child_setup}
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
    return subprocess.run(cmd, **kwargs)


PR_SET_DUMPABLE, PR_GET_DUMPABLE = 4, 3


def not_dumpable():
    """Mark this process not dumpable (prctl PR_SET_DUMPABLE 0), on Linux: another process of the same user, which is
    what a stage's leftover process is, can then neither ptrace it nor open its /proc/<pid>/mem, whatever Yama's
    ptrace_scope. cli.py and validate.py call it first. The flag does not pass through exec, so each one sets its own.
    True when set; False elsewhere (macOS), where there is no such flag. A failed prctl raises OSError."""
    if not sys.platform.startswith("linux"):
        return False
    import ctypes
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) != 0 or libc.prctl(PR_GET_DUMPABLE, 0, 0, 0, 0) != 0:
        e = ctypes.get_errno()
        raise OSError(e, f"prctl(PR_SET_DUMPABLE, 0) did not hold: {os.strerror(e)}")
    return True
