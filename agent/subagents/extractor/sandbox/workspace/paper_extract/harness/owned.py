"""Folders and files only the validator writes, beside the paper: <paper>/cache/ocr and <paper>/check.

A folder or file counts as the validator's own when it is of the right kind (a directory, a regular file; never a
symlink), owned by this process's user, and writable by no group or other user. Every read and write goes through
the folder's descriptor, so the folder checked is the folder used. What these folders hold is worked out again by the
validator on each run: a check never takes a file here as its evidence.
"""
import json
import os
import secrets
import stat


def own(s, kind):
    """True when s (an os.stat_result) is of kind (stat.S_ISDIR or stat.S_ISREG), owned by this process's user, and
    writable by no group or other user."""
    return kind(s.st_mode) and s.st_uid == os.geteuid() and not s.st_mode & 0o022


def folder(path, create=True):
    """A descriptor for the folder at path, made with mode 0700 when it is missing (and create is true), or None when
    it is missing, a symlink, not a directory, or not this user's own (own)."""
    try:
        if create:
            os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
            try:
                os.mkdir(path, 0o700)
            except FileExistsError:
                pass
        fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except OSError:
        return None
    if own(os.fstat(fd), stat.S_ISDIR):
        return fd
    os.close(fd)
    return None


def read_json(fd, name):
    """The JSON value of the file name in the folder fd, or None: a missing file, a symlink, anything that is not a
    regular file of this user's own, or text that is not JSON."""
    try:
        # O_NONBLOCK: opening a FIFO returns at once, and fstat then turns it away
        f = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
    except OSError:
        return None
    try:
        if not own(os.fstat(f), stat.S_ISREG):
            return None
        with os.fdopen(os.dup(f), "rb") as h:
            return json.loads(h.read())
    except (OSError, ValueError, RecursionError):
        return None
    finally:
        os.close(f)


def write_text(fd, name, text):
    """Writes text to the file name in the folder fd, whole or not at all: a new temporary file (O_EXCL) renamed over
    name, which replaces whatever stood there, a symlink included, without writing through it. A run stopped mid-write
    leaves a .tmp file, never a short file. True when written; a failed write removes its temporary file."""
    tmp = f"tmp{secrets.token_hex(8)}.tmp"
    try:
        f = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=fd)
        with os.fdopen(f, "w") as h:
            h.write(text)
        os.replace(tmp, name, src_dir_fd=fd, dst_dir_fd=fd)
        return True
    except OSError:
        try:
            os.unlink(tmp, dir_fd=fd)
        except OSError:
            pass
        return False
