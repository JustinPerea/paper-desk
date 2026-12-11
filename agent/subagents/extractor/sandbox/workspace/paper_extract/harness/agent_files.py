"""Files an agent wrote under <paper>/agent/, read and copied only as regular files inside that folder.

A symbolic link there, in a file's place or on the way to it, could bring a file from outside the paper into the
bundle, so it stops the run instead.
"""
import pathlib
import shutil
import sys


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
