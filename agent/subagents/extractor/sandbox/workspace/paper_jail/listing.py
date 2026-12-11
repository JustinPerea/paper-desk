"""The bundle listing the extractor's server reads before it reads any bundle file.

usage: listing.py <out folder> <uid>
Prints one JSON object: {"ok": true, "entries": [{"path", "type": "d"|"f", "bytes"}]}, sorted by path, or
{"ok": false, "refused": "<reason>"} and exits 1. The walk starts from a descriptor of <out folder> and opens every
folder and file below it relative to its parent's descriptor, with O_NOFOLLOW, so no link is followed at any depth.
Each entry, folders included, must:
  - have a name of NAME (letters, digits, dot, underscore, hyphen; a letter or digit first; no "..");
  - be a folder or a regular file, owned by <uid>, with the same device and inode through lstat and fstat;
  - as a file, have one link.
The extraction stage wrote every one of these names, so a name is matched before it is used, and the output is
JSON: no name can shape the server's parse. paper-jail runs this only when no stage process is alive.
"""
import hashlib, json, os, re, stat, sys

NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}")
MAX_ENTRIES = 2000
MAX_DEPTH = 4


class Refused(Exception):
    pass


def check(st, kind, uid, path):
    if kind == "d" and not stat.S_ISDIR(st.st_mode):
        raise Refused(f"{path}: not a folder")
    if kind == "f" and not stat.S_ISREG(st.st_mode):
        raise Refused(f"{path}: not a regular file")
    if st.st_uid != uid:
        raise Refused(f"{path}: owner {st.st_uid}, not {uid}")
    if kind == "f" and st.st_nlink != 1:
        raise Refused(f"{path}: {st.st_nlink} links")


def walk(root, uid, digest=False):
    """The entries under root; with digest, each file's SHA-256 too, read through the descriptor that was checked."""
    entries = []
    flags = os.O_RDONLY | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0)
    stack = [(os.open(root, flags | os.O_DIRECTORY), "", 0)]
    try:
        check(os.fstat(stack[0][0]), "d", uid, ".")
        while stack:
            fd, rel, depth = stack.pop()
            try:
                for name in sorted(os.listdir(fd)):
                    path = f"{rel}/{name}" if rel else name
                    if not NAME.fullmatch(name) or ".." in name:
                        raise Refused(f"{json.dumps(path)}: name outside the allowed pattern")
                    if len(entries) >= MAX_ENTRIES:
                        raise Refused(f"more than {MAX_ENTRIES} entries")
                    lst = os.stat(name, dir_fd=fd, follow_symlinks=False)
                    kind = "d" if stat.S_ISDIR(lst.st_mode) else "f"
                    check(lst, kind, uid, path)
                    child = os.open(name, flags | (os.O_DIRECTORY if kind == "d" else 0), dir_fd=fd)
                    fst = os.fstat(child)
                    if (fst.st_dev, fst.st_ino) != (lst.st_dev, lst.st_ino):
                        os.close(child)
                        raise Refused(f"{path}: changed between lstat and open")
                    check(fst, kind, uid, path)
                    if kind == "d":
                        if depth + 1 >= MAX_DEPTH:
                            os.close(child)
                            raise Refused(f"{path}: deeper than {MAX_DEPTH} levels")
                        entries.append({"path": path, "type": "d", "bytes": 0})
                        stack.append((child, path, depth + 1))
                    else:
                        entry = {"path": path, "type": "f", "bytes": fst.st_size}
                        try:
                            if digest:
                                h, n = hashlib.sha256(), 0
                                while chunk := os.read(child, 1 << 20):
                                    h.update(chunk)
                                    n += len(chunk)
                                if n != fst.st_size:
                                    raise Refused(f"{path}: {n} bytes read, {fst.st_size} listed")
                                entry["sha256"] = h.hexdigest()
                        finally:
                            os.close(child)
                        entries.append(entry)
            finally:
                os.close(fd)
    except BaseException:
        for fd, _, _ in stack:
            os.close(fd)
        raise
    return sorted(entries, key=lambda e: e["path"])


def main(argv):
    if len(argv) != 3 or not argv[2].isdigit():
        print(json.dumps({"ok": False, "refused": "usage: listing.py <out folder> <uid>"}))
        return 2
    try:
        entries = walk(argv[1], int(argv[2]))
    except Refused as e:
        print(json.dumps({"ok": False, "refused": str(e)}, ensure_ascii=True))
        return 1
    except OSError as e:
        print(json.dumps({"ok": False, "refused": f"{type(e).__name__} errno {e.errno}"}))
        return 1
    print(json.dumps({"ok": True, "entries": entries}, ensure_ascii=True))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
