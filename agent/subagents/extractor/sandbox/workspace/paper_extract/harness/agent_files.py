"""Files an agent wrote under <paper>/agent/, read and copied only as regular files inside that folder.

A symbolic link there, in a file's place or on the way to it, could bring a file from outside the paper into the
bundle, so it stops the run instead.
"""
import os
import pathlib
import shutil
import sys


def check_tree(A):
    """Stops the run when anything under agent/ is a symbolic link, or neither a regular file nor a folder. No stage
    writes agent/, so one check before the first stage covers every stage that reads it; checked() still guards the
    copies into out/."""
    A = pathlib.Path(A)
    if A.is_symlink():
        sys.exit("agent is a symbolic link")
    if not A.exists():
        return
    if not A.is_dir():
        sys.exit("agent is not a folder")
    todo = [A]
    while todo:
        with os.scandir(todo.pop()) as entries:
            for e in sorted(entries, key=lambda e: e.name):
                rel = pathlib.Path(e.path).relative_to(A).as_posix()
                if e.is_symlink():
                    sys.exit(f"agent/{rel} is a symbolic link")
                if e.is_dir(follow_symlinks=False):
                    todo.append(pathlib.Path(e.path))
                elif not e.is_file(follow_symlinks=False):
                    sys.exit(f"agent/{rel} is neither a regular file nor a folder")


def checked(A, rel):
    """A / rel when nothing on the way is a link and it is a regular file; None when it does not exist."""
    cur = pathlib.Path(A)
    if cur.is_symlink():
        sys.exit(f"agent/{rel} goes through a symbolic link")
    for name in pathlib.PurePosixPath(rel).parts:
        cur = cur / name
        if cur.is_symlink():
            sys.exit(f"agent/{rel} goes through a symbolic link")
    if not cur.exists():
        return None
    if not cur.is_file():
        sys.exit(f"agent/{rel} is not a regular file")
    return cur


def copy_sidecars(A, O):
    """agent/data/* into out/figures and agent/code/* into out/code: plotted data and code derived from the paper.
    Every file is checked before any is copied."""
    todo = []
    for sub, dest in (("data", pathlib.Path(O) / "figures"), ("code", pathlib.Path(O) / "code")):
        d = pathlib.Path(A) / sub
        if d.is_symlink() or pathlib.Path(A).is_symlink():
            sys.exit(f"agent/{sub} goes through a symbolic link")
        todo += [(checked(A, f"{sub}/{f.name}"), dest) for f in (sorted(d.glob("*")) if d.is_dir() else [])]
    for f, dest in todo:
        dest.mkdir(parents=True, exist_ok=True)
        shutil.copy2(f, dest / f.name)
