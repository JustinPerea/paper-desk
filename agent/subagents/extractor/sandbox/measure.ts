import type { VercelSandboxSession } from "eve/sandbox/vercel";

/**
 * Print-only measurements of the template's sandbox, for the next change to the command wrapper. Nothing here checks
 * or fails the build: every result goes to the build log as it is. This file and its call in prepareTemplate are
 * removed before the branch merges.
 */
export const MEASURE_MARK = ": paper-extract-measure";
export const MEASURE_INBOX = "/opt/paper-extract/inbox";
/** Ports tried on top of the ones the sandbox's own socket listing shows. */
const EXTRA_PORTS = [52, 1024];
const MAX_PORTS = 40;

const HOST_PY = String.raw`
import errno, fcntl, os, socket, struct
def err(e):
    return errno.errorcode.get(e.errno, str(e.errno))
try:
    with open("/dev/vsock", "rb") as f:
        print("local cid", struct.unpack("I", fcntl.ioctl(f, 0x7B9, b"\0" * 4))[0])
except OSError as e:
    print("local cid: error", err(e))
owner = {}
for pid in filter(str.isdigit, os.listdir("/proc")):
    try:
        comm = open("/proc/%s/comm" % pid).read().strip()
        for fd in os.listdir("/proc/%s/fd" % pid):
            try:
                link = os.readlink("/proc/%s/fd/%s" % (pid, fd))
            except OSError:
                continue
            if link.startswith("socket:["):
                owner.setdefault(int(link[8:-1]), set()).add("%s/%s" % (pid, comm))
    except OSError:
        pass
ports = set()
try:
    s = socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, 4)
    req = struct.pack("=BBHIIIII", 40, 0, 0, 0xFFFFFFFF, 0, 0, 0, 0)
    s.send(struct.pack("=IHHII", 16 + len(req), 20, 0x301, 1, 0) + req)
    done = False
    while not done:
        buf = s.recv(65536)
        off = 0
        while off + 16 <= len(buf):
            ln, typ = struct.unpack_from("=IH", buf, off)
            if typ == 3:
                done = True
                break
            if typ == 2:
                print("sock_diag error", -struct.unpack_from("=i", buf, off + 16)[0])
                done = True
                break
            fam, styp, state, shut, scid, sport, dcid, dport, ino = struct.unpack_from("=BBBBIIIII", buf, off + 16)
            print("vsock type %d state %d %d:%d -> %d:%d ino %d %s" % (styp, state, scid, sport, dcid, dport, ino, " ".join(sorted(owner.get(ino, ["?"])))))
            ports.update(p for p in (sport, dport) if 0 < p < 0xFFFFFFFF)
            off += (ln + 3) & ~3
except OSError as e:
    print("sock_diag: error", err(e))
print("ports:", " ".join(map(str, sorted(ports))))
`;

const WRAPPED_PY = String.raw`
import errno, socket, sys
def err(e):
    return errno.errorcode.get(e.errno, str(e.errno))
for name, kind in (("stream", socket.SOCK_STREAM), ("dgram", socket.SOCK_DGRAM), ("seqpacket", socket.SOCK_SEQPACKET)):
    try:
        socket.socket(socket.AF_VSOCK, kind).close()
        print("socket(AF_VSOCK, %s): ok" % name)
    except OSError as e:
        print("socket(AF_VSOCK, %s): %s" % (name, err(e)))
for cid in (1, 2, 3):
    for port in map(int, sys.argv[1:]):
        try:
            s = socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM)
        except OSError as e:
            print("connect cid %d: no socket, %s" % (cid, err(e)))
            break
        s.settimeout(2)
        try:
            s.connect((cid, port))
            r = "CONNECTED"
        except socket.timeout:
            r = "timeout"
        except OSError as e:
            r = err(e)
        finally:
            s.close()
        print("connect cid %d port %d: %s" % (cid, port, r))
`;

const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

/** Run with every capability the sandbox's commands hold, outside any namespace of ours. */
export const hostCommand = (python: string) =>
  [
    MEASURE_MARK,
    "echo '== kernel'; uname -r",
    "echo '== self'; id; grep -E '^(Cap(Inh|Prm|Eff|Bnd|Amb)|NoNewPrivs|Seccomp):' /proc/self/status",
    "echo '== pid 1'; tr '\\0' ' ' < /proc/1/cmdline; echo; grep -E '^(Name|Uid|Cap(Prm|Eff|Bnd)|NoNewPrivs|Seccomp):' /proc/1/status",
    "echo '== pid namespaces'; for p in /proc/[0-9]*; do readlink \"$p/ns/pid\" 2>/dev/null || echo \"unreadable ${p#/proc/}\"; done | sort | uniq -c",
    "echo '== yama'; Y=/proc/sys/kernel/yama/ptrace_scope; if [ -e $Y ]; then echo \"present: $(cat $Y)\"; if printf 2 > $Y 2>/dev/null; then echo \"write 2: ok, now $(cat $Y)\"; else echo 'write 2: failed'; fi; else echo absent; ls /proc/sys/kernel | grep -i -E 'yama|ptrace' || true; fi",
    "echo '== vsock devices'; ls -l /dev/vsock /dev/vhost-vsock 2>&1",
    "echo '== vsock modules'; grep -i vsock /proc/modules || echo 'none in /proc/modules'; ls -d /sys/module/*vsock* 2>&1",
    "echo '== vsock ss'; if command -v ss >/dev/null; then ss --vsock -anp 2>&1 | head -60; else echo 'no ss'; fi",
    `echo '== vsock diag'; ${python} -I -c ${quote(HOST_PY)}`,
    "echo '== dev'; find /dev -printf '%y %m %u:%g %p %l\\n' 2>&1 | head -250",
    "echo '== sys mounts'; grep -E ' /sys( |/)' /proc/self/mountinfo",
    "echo '== path'; echo \"$PATH\"; (IFS=:; for d in $PATH; do stat -c '%U:%G %a %F %n' \"$d\" 2>&1; done)",
    "echo '== login env'; echo \"BASH_ENV=${BASH_ENV-unset} ENV=${ENV-unset} HOME=$HOME\"",
    "echo '== login trace'; T=$(PS4='+ ${BASH_SOURCE[0]:-?} ' bash -lxc true 2>&1); printf '%s\\n' \"$T\" | head -150 | sed -E 's/[A-Za-z0-9_+\/=.-]{40,}/<long>/g'",
    "echo '== login files'; printf '%s\\n' \"$T\" | grep -o -E '^\\++ /[^ ]+' | awk '{print $2}' | sort -u | while read -r f; do stat -c '%U:%G %a %n' \"$f\"; done; for f in /etc/profile /etc/bash.bashrc /etc/profile.d \"$HOME\"/.bash_profile \"$HOME\"/.bash_login \"$HOME\"/.profile \"$HOME\"/.bashrc; do stat -c '%U:%G %a %n' \"$f\" 2>&1; done",
    "exit 0",
  ].join("\n");

/** Sent through unprivileged(), as the server sends every command. */
export const wrappedCommand = (python: string, ports: readonly number[]) =>
  [
    MEASURE_MARK,
    "echo '== wrapped self'; grep -E '^(Cap(Prm|Eff|Bnd)|NoNewPrivs|Seccomp):' /proc/self/status; read -r l < /proc/self/stat; echo \"stat: ${l##*) }\" | cut -d' ' -f1-8",
    "echo '== wrapped pid 1'; grep -E '^(Name|Cap(Prm|Eff)):' /proc/1/status",
    `echo '== wrapped vsock'; ${python} -I -c ${quote(WRAPPED_PY)} ${ports.join(" ")}`,
    "for d in /sys /dev; do echo \"== wrapped writable in $d\"; find $d ! -type l -writable -printf '%y %m %u:%g %p\\n' 2>/dev/null | head -80; echo \"count $(find $d ! -type l -writable 2>/dev/null | wc -l)\"; done",
    "echo '== wrapped readable devices'; find /dev -readable \\( -type c -o -type b \\) -printf '%y %m %u:%g %p\\n' 2>/dev/null | head -60",
    "echo '== wrapped sysv ipc'; for f in shm msg sem; do echo \"$f: $(($(wc -l < /proc/sysvipc/$f) - 1))\"; done",
    "echo '== wrapped mounts'; cat /proc/self/mountinfo",
    "echo '== wrapped path'; echo \"$PATH\"; (IFS=:; for d in $PATH; do if [ -w \"$d\" ]; then w=writable; else w=-; fi; stat -c \"%U:%G %a %n $w\" \"$d\" 2>&1; done)",
    "exit 0",
  ].join("\n");

export const inboxMakeCommand = `${MEASURE_MARK}\nsudo install -d -o root -g root -m 0755 ${MEASURE_INBOX} && stat -c '%U:%G %a %n' ${MEASURE_INBOX}`;
export const inboxStatCommand =
  `${MEASURE_MARK}\nstat -c '%U:%G %a %F %n' ${MEASURE_INBOX}/m.pdf ${MEASURE_INBOX} /opt/paper-extract /opt / 2>&1; ` +
  `sudo rm -rf ${MEASURE_INBOX}; test ! -e ${MEASURE_INBOX} && echo 'inbox removed'; exit 0`;

/** The ports in the host run's `ports:` line, then 52 and 1024, at most MAX_PORTS of them. */
export function portsFrom(stdout: string): number[] {
  const line = stdout.split("\n").find((l) => l.startsWith("ports:")) ?? "";
  const listed = line.slice(6).trim().split(/\s+/).filter((p) => /^\d{1,10}$/.test(p)).map(Number);
  return [...new Set([...listed, ...EXTRA_PORTS])].filter((p) => p > 0 && p < 0xffffffff).slice(0, MAX_PORTS);
}

export async function measure(
  sandbox: VercelSandboxSession,
  wrap: (command: string, seconds: number) => string,
  python: string,
): Promise<void> {
  const say = (label: string, text: string) => {
    for (const line of text.split("\n")) if (line !== "") console.log(`extract sandbox measure ${label}: ${line}`);
  };
  const run = async (label: string, command: string) => {
    try {
      const r = await sandbox.run({ command });
      say(label, `exit ${r.exitCode}`);
      say(label, r.stdout);
      say(label, r.stderr);
      return r.stdout;
    } catch (e) {
      say(label, `threw ${e instanceof Error ? e.message : String(e)}`);
      return "";
    }
  };
  const host = await run("host", hostCommand(python));
  await run("wrapped", wrap(wrappedCommand(python, portsFrom(host)), 300));
  await run("inbox", inboxMakeCommand);
  try {
    await sandbox.writeFiles({ files: [{ path: `${MEASURE_INBOX}/m.pdf`, content: Buffer.from("%PDF-1.4 measure\n") }] });
    say("inbox", "writeFiles ok");
  } catch (e) {
    say("inbox", `writeFiles threw ${e instanceof Error ? e.message : String(e)}`);
  }
  await run("inbox", inboxStatCommand);
}
