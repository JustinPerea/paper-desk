"""The paper's PDF as bytes: one open, one read, and the SHA-256 the verifier holds them to.

PAPER_PDF_SHA256 names the bytes the verifier grades. The server passes its own hash of the PDF it fetched on every
production command, and `paper-extract run` refuses to start without one, or with one that is not 64 lowercase hex
digits. Only a run given --hash-from-input, which the production command never passes (a local run or a test), may
start without one: cli.py then sets it from the bytes it reads from the input PDF and writes to raw/paper.pdf itself,
before fetch.py or any stage that parses the PDF runs; for an arXiv ID, a URL or an existing paper folder, from
raw/paper.pdf as it stands before the first stage after fetch. cli.py never replaces a value the environment already
has, and nothing in the paper folder supplies one.

validate.py reads raw/paper.pdf once with bound(), never through a symlink, and grades only the bytes it returns: a
missing or malformed hash, a symlink, a file that is not a regular file and bytes with another hash all fail the run.
"""
import errno
import hashlib
import hmac
import os
import re
import stat

ENV = "PAPER_PDF_SHA256"
MAX_BYTES = 150 * 1024 * 1024  # fetch.MAX_FETCH_BYTES: the largest PDF the harness downloads
_SHA256 = re.compile(r"[0-9a-f]{64}")


class Refused(Exception):
    """Why a file is not read as the paper's PDF. The message is fixed text and hex digests, never file content."""


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def is_sha256(text):
    """True for 64 lowercase hex digits, the form sha256() returns."""
    return bool(_SHA256.fullmatch(text))


def read(path, follow=True):
    """The bytes of path, read through one descriptor: a regular file of at most MAX_BYTES. With follow=False a
    symlink at path is refused. O_NONBLOCK: a FIFO is refused at once instead of holding the open until the time limit."""
    flags = os.O_RDONLY | os.O_NONBLOCK | os.O_CLOEXEC | (0 if follow else os.O_NOFOLLOW)
    try:
        fd = os.open(path, flags)
    except OSError as e:
        code = errno.errorcode.get(e.errno, e.errno)
        raise Refused("it is a symlink" if e.errno == errno.ELOOP and not follow else f"it cannot be opened ({code})") from None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise Refused("it is not a regular file")
        chunks, size = [], 0
        while chunk := os.read(fd, 1 << 20):
            size += len(chunk)
            if size > MAX_BYTES:
                raise Refused(f"it is larger than {MAX_BYTES} bytes")
            chunks.append(chunk)
    finally:
        os.close(fd)
    return b"".join(chunks)


def read_input(path):
    """The input PDF a local run names, as read(), when it starts with %PDF (fetch.py's own test of a local file)."""
    data = read(path)
    if not data.startswith(b"%PDF"):
        raise Refused("it is not a PDF")
    return data


def place(path, data):
    """Write data to path when nothing stands there yet, a symlink included; True when written. An existing file is
    kept, as fetch.py keeps one: the verifier then grades it only if it holds the same bytes."""
    try:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o644)
    except FileExistsError:
        return False
    with os.fdopen(fd, "wb") as fh:
        fh.write(data)
    return True


def bound(path, expected):
    """The bytes at path (read with follow=False) when their SHA-256 is expected, 64 lowercase hex digits."""
    if expected is None:
        raise Refused(f"no expected SHA-256 was passed ({ENV})")
    if not is_sha256(expected):
        raise Refused(f"the expected SHA-256 ({ENV}) is not 64 lowercase hex digits")
    data = read(path, follow=False)
    got = sha256(data)
    if not hmac.compare_digest(got, expected):
        raise Refused(f"its SHA-256 is {got[:16]}…, not the expected {expected[:16]}…")
    return data
