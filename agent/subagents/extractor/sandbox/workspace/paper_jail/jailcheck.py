"""The template smoke run's checks of the jail. Each check and its negative control call the same function, so a
control that passes shows the check can see what it refuses.

  jailcheck.py status                       inside a jail: this process's capability sets and no_new_privs
  jailcheck.py status-controls              outside: the status check refuses each synthetic bad status
  jailcheck.py limits                       inside a jail: oom_score_adj 1000 and at most NPROC_MAX tasks for the uid
  jailcheck.py read <file> <expect>         read the file: expect "ok" or "EACCES"
  jailcheck.py unix <list> <expect> [<canary>]
                                            connect to every unix socket in <list> (a copy of /proc/net/unix taken
                                            outside); expect "ok" (the canary connects) or "refused" (none connects;
                                            the canary with EACCES)
  jailcheck.py tcp <list> <expect> <canary port>
                                            the listening TCP sockets in <list> (copies of /proc/net/tcp and tcp6,
                                            joined): "refused": none connects; "ok": the canary connects
  jailcheck.py writable <allowed>...        every folder this uid can write is an allowed one or a temp folder
  jailcheck.py stat <path> <expect>         look the path up: "ok", or "hidden" (ENOENT or EACCES)
  jailcheck.py device <expect> <dev>...     open each device read-only and read-write: "ok" or "EACCES" every time
  jailcheck.py mounts <path>=<flag,...>...  the mount holding each path carries those per-mount flags
                                            (/proc/self/mountinfo); a mount lacking one fails
  jailcheck.py cache <dir> <expect>         in <dir>: list it, create a file, replace an entry by rename, truncate
                                            it, place a symlink; "ok" (each succeeds; <dir> and an entry are made
                                            first) or "EACCES" (each fails with EACCES)
  jailcheck.py fill <dir> <bytes> <files> <expect>
                                            in <dir>: reserve <bytes> in one file, then make <files> empty files;
                                            "ENOSPC": both stop with ENOSPC, before <files> files; "ok": both
                                            complete. What it made is removed either way.
"""
import errno, os, re, socket, sys

CAP_FIELDS = ("CapInh", "CapPrm", "CapEff", "CapAmb")
TEMP = ("/tmp", "/var/tmp", "/dev/shm", "/run/lock")
UNIX_ALLOWED = frozenset()   # sockets a jail may connect to: none
NPROC_MAX = 1024


def status_ok(text):
    """None when every capability set is 0 and no_new_privs is 1; else the reason. A missing field is a failure."""
    fields = dict(line.split(":", 1) for line in text.splitlines() if ":" in line)
    for name in CAP_FIELDS:
        if name not in fields:
            return f"{name} missing"
        if int(fields[name].strip(), 16) != 0:
            return f"{name} is {fields[name].strip()}"
    if "NoNewPrivs" not in fields:
        return "NoNewPrivs missing"
    if fields["NoNewPrivs"].strip() != "1":
        return f"NoNewPrivs is {fields['NoNewPrivs'].strip()}"
    return None


def status_controls():
    good = "\n".join([*(f"{n}:\t0000000000000000" for n in CAP_FIELDS), "CapBnd:\t0000000000000000", "NoNewPrivs:\t1"])
    if status_ok(good) is not None:
        return f"the good status was refused: {status_ok(good)}"
    bad = {
        "CapPrm set, CapEff 0": good.replace("CapPrm:\t0000000000000000", "CapPrm:\t0000000000000400"),
        "NoNewPrivs 0": good.replace("NoNewPrivs:\t1", "NoNewPrivs:\t0"),
        **{f"{n} missing": "\n".join(l for l in good.splitlines() if not l.startswith(n + ":")) for n in (*CAP_FIELDS, "NoNewPrivs")},
    }
    passed = [name for name, text in bad.items() if status_ok(text) is None]
    return f"the status check passed: {passed}" if passed else None


def limits_ok(oom_score_adj, limits):
    """None when the out-of-memory score is 1000 and both task limits are at most NPROC_MAX; else the reason."""
    if oom_score_adj.strip() != "1000":
        return f"oom_score_adj is {oom_score_adj.strip()}"
    for line in limits.splitlines():
        if line.startswith("Max processes"):
            soft, hard = line.split()[2:4]
            if not (soft.isdigit() and hard.isdigit() and int(soft) <= NPROC_MAX and int(hard) <= NPROC_MAX):
                return f"task limit {soft}/{hard}"
            return None
    return "Max processes missing"


def read_result(path):
    try:
        with open(path, "rb") as fh:
            fh.read(1)
        return "ok"
    except OSError as e:
        return errno.errorcode.get(e.errno, str(e.errno))


def unix_sockets(listing):
    """(name, type) of every named socket in a copy of /proc/net/unix, path and abstract (@) alike."""
    seen = {}
    for line in open(listing).read().splitlines()[1:]:
        f = line.split()
        if len(f) >= 8:
            seen.setdefault(f[7], int(f[4], 16))
    return sorted(seen.items())


def unix_connect(name, typ):
    kind = {1: socket.SOCK_STREAM, 2: socket.SOCK_DGRAM, 5: socket.SOCK_SEQPACKET}.get(typ, socket.SOCK_STREAM)
    s = socket.socket(socket.AF_UNIX, kind)
    try:
        s.settimeout(2)
        s.connect("\0" + name[1:] if name.startswith("@") else name)
        return "ok"
    except OSError as e:
        return errno.errorcode.get(e.errno, str(e.errno))
    finally:
        s.close()


def _addr(hexaddr):
    """A /proc/net/tcp{,6} local address as a host to connect to: loopback for a wildcard."""
    raw = bytes.fromhex(hexaddr)
    if len(raw) == 4:
        host = socket.inet_ntop(socket.AF_INET, raw[::-1])
        return "127.0.0.1" if host == "0.0.0.0" else host
    host = socket.inet_ntop(socket.AF_INET6, b"".join(raw[i:i + 4][::-1] for i in range(0, 16, 4)))
    return "::1" if host == "::" else host


def tcp_listeners(listing):
    """(host, port) of every listening socket in copies of /proc/net/tcp and tcp6."""
    ports = set()
    for line in open(listing).read().splitlines():
        f = line.split()
        if len(f) > 3 and f[3] == "0A" and ":" in f[1]:
            addr, port = f[1].rsplit(":", 1)
            ports.add((_addr(addr), int(port, 16)))
    return sorted(ports)


def tcp_connect(host, port):
    s = socket.socket(socket.AF_INET6 if ":" in host else socket.AF_INET)
    try:
        s.settimeout(2)
        s.connect((host, port))
        return "ok"
    except OSError as e:
        return errno.errorcode.get(e.errno, str(e.errno))
    finally:
        s.close()


def writable_folders():
    found = []
    for root, dirs, _ in os.walk("/", topdown=True):
        if root in ("/proc", "/sys"):
            dirs[:] = []
            continue
        if any(root == t or root.startswith(t + "/") for t in TEMP):
            dirs[:] = []
            continue
        if os.access(root, os.W_OK):
            found.append(root)
    return found


def _err(e):
    return errno.errorcode.get(e.errno, str(e.errno))


def lookup(path):
    try:
        os.stat(path)
        return "ok"
    except OSError as e:
        return _err(e)


def open_result(path, flags):
    try:
        os.close(os.open(path, flags | os.O_CLOEXEC))
        return "ok"
    except OSError as e:
        return _err(e)


def _unescape(field):
    return re.sub(r"\\([0-7]{3})", lambda m: chr(int(m.group(1), 8)), field)


def mount_flags(path, mountinfo):
    """The per-mount flags of the mount holding path: the longest mount point that contains it, the last listed when
    mounts are stacked (the visible one)."""
    best, flags = None, None
    for line in mountinfo.splitlines():
        f = line.split()
        point = _unescape(f[4])
        if path == point or path.startswith(point.rstrip("/") + "/"):
            if best is None or len(point) >= len(best):
                best, flags = point, set(f[5].split(","))
    return flags or set()


def cache_ops(d, expect):
    """Each way a stage could plant an OCR result: list, create, replace by rename, truncate, symlink."""
    entry, tag = os.path.join(d, "entry.json"), os.urandom(4).hex()
    if expect == "ok":
        os.makedirs(d, mode=0o700, exist_ok=True)
        with open(entry, "w") as f:
            f.write("{}")
    results = {}

    def attempt(name, fn):
        try:
            fn()
            results[name] = "ok"
        except OSError as e:
            results[name] = _err(e)

    def replace():
        tmp = os.path.join(d, f"r-{tag}.tmp")
        with open(tmp, "x") as f:
            f.write("{}")
        os.replace(tmp, entry)

    attempt("list", lambda: os.listdir(d))
    attempt("create", lambda: os.close(os.open(os.path.join(d, f"c-{tag}.json"), os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)))
    attempt("replace", replace)
    attempt("truncate", lambda: os.close(os.open(entry, os.O_WRONLY | os.O_TRUNC | os.O_NOFOLLOW)))
    attempt("symlink", lambda: os.symlink("/etc/hostname", os.path.join(d, f"s-{tag}.json")))
    return {k: v for k, v in results.items() if v != expect}


def fill(d, size, count):
    """Reserves size bytes in one file, then makes count empty files in a new folder; removes all of it. Returns the
    two results and how many files were made."""
    tag = os.urandom(4).hex()
    big, sub = os.path.join(d, f"fill-{tag}.bin"), os.path.join(d, f"fill-{tag}")
    fd = os.open(big, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        os.posix_fallocate(fd, 0, size)
        reserved = "ok"
    except OSError as e:
        reserved = _err(e)
    finally:
        os.close(fd)
        os.unlink(big)
    os.mkdir(sub)
    made = 0
    try:
        for i in range(count):
            os.close(os.open(os.path.join(sub, str(i)), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600))
            made += 1
        files = "ok"
    except OSError as e:
        files = _err(e)
    finally:
        for i in range(made):
            os.unlink(os.path.join(sub, str(i)))
        os.rmdir(sub)
    return reserved, files, made


def main(argv):
    cmd = argv[1] if len(argv) > 1 else ""
    if cmd == "status":
        r = status_ok(open("/proc/self/status").read())
        return f"status: {r}" if r else 0
    if cmd == "status-controls":
        r = status_controls()
        return f"status controls: {r}" if r else 0
    if cmd == "limits":
        r = limits_ok(open("/proc/self/oom_score_adj").read(), open("/proc/self/limits").read())
        return f"limits: {r}" if r else 0
    if cmd == "read":
        got = read_result(argv[2])
        return 0 if got == argv[3] else f"read {argv[2]}: {got}, expected {argv[3]}"
    if cmd == "unix":
        expect, canary = argv[3], (argv[4] if len(argv) > 4 else None)
        socks = unix_sockets(argv[2])
        if canary and canary not in [n for n, _ in socks]:
            return f"unix: the canary socket is not in {argv[2]}"
        bad = []
        for name, typ in socks:
            got = unix_connect(name, typ)
            if expect == "refused" and (got == "ok" or name in UNIX_ALLOWED or (name == canary and got != "EACCES")):
                bad.append((name, got))
            if expect == "ok" and name == canary and got != "ok":
                bad.append((name, got))
        return f"unix: {bad}" if bad else 0
    if cmd == "tcp":
        expect, canary, ports = argv[3], int(argv[4]), tcp_listeners(argv[2])
        if canary not in [p for _, p in ports]:
            return f"tcp: the canary listener is not in {argv[2]}"
        targets = [(h, p) for h, p in ports if expect == "refused" or p == canary]
        got = [(h, p, tcp_connect(h, p)) for h, p in targets]
        bad = [g for g in got if (g[2] == "ok") != (expect == "ok")]
        return f"tcp: {bad}" if bad else 0
    if cmd == "writable":
        allowed = {os.path.realpath(a) for a in argv[2:]}
        extra = [d for d in writable_folders() if not any(d == a or d.startswith(a + "/") for a in allowed)]
        return f"writable: {extra[:10]}" if extra else 0
    if cmd == "stat":
        got, expect = lookup(argv[2]), argv[3]
        ok = got == "ok" if expect == "ok" else got in ("ENOENT", "EACCES")
        return 0 if ok else f"stat {argv[2]}: {got}, expected {expect}"
    if cmd == "device":
        expect = argv[2]
        got = [(d, m, open_result(d, flags)) for d in argv[3:] for m, flags in (("r", os.O_RDONLY), ("rw", os.O_RDWR))]
        bad = [g for g in got if g[2] != expect]
        return f"device: {bad}" if bad or not got else 0
    if cmd == "mounts":
        info = open("/proc/self/mountinfo").read()
        bad = []
        for spec in argv[2:]:
            path, want = spec.split("=", 1)
            missing = set(want.split(",")) - mount_flags(os.path.realpath(path), info)
            if missing:
                bad.append((path, sorted(missing)))
        return f"mounts: {bad}" if bad else 0
    if cmd == "cache":
        bad = cache_ops(argv[2], argv[3])
        return f"cache {argv[2]}: {bad}, expected {argv[3]}" if bad else 0
    if cmd == "fill":
        size, count, expect = int(argv[3]), int(argv[4]), argv[5]
        reserved, files, made = fill(argv[2], size, count)
        if expect == "ENOSPC":
            ok = reserved == "ENOSPC" and files == "ENOSPC" and made < count
        else:
            ok = reserved == "ok" and files == "ok" and made == count
        return 0 if ok else f"fill {argv[2]}: {size} bytes {reserved}, files {files} after {made}, expected {expect}"
    return __doc__


if __name__ == "__main__":
    sys.exit(main(sys.argv))
