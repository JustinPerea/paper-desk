"""The only way the harness starts another program.

run() accepts the Python interpreter running the harness (for its own stage scripts) and the tools named in TOOLS,
taken from PATH. Any other program raises PermissionError: neither a paper nor a setting can choose what runs.
"""
import errno
import os
import shutil
import subprocess
import sys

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


def run(cmd, **kwargs):
    """subprocess.run for an allowed program, given by bare name or by the path which() returns.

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
