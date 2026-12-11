"""
Writes the seccomp filter every extraction command runs under, as the raw BPF program `setpriv --seccomp-filter` loads
(an array of struct sock_filter, native byte order). usage: seccomp_filter.py x86_64|aarch64 > filter.bpf

The template build writes the x86_64 program; aarch64 is for testing on an arm64 machine. The program:
  - kills the process for any other architecture (on x86_64 that includes 32-bit calls through int 0x80);
  - on x86_64, kills it for an x32 system call number;
  - allows socket() only for AF_UNIX, AF_INET and AF_INET6, and socketpair() only for AF_UNIX: any other family
    (AF_VSOCK, AF_NETLINK, AF_PACKET...) fails with EAFNOSUPPORT;
  - fails io_uring_setup, io_uring_enter, io_uring_register and pidfd_getfd with ENOSYS (io_uring can make a socket
    without socket(); pidfd_getfd copies a descriptor out of another process);
  - allows everything else.
"""

import struct
import sys

ARCHES = {
    # audit arch, socket, socketpair, x32 bit
    "x86_64": (0xC000003E, 41, 53, True),
    "aarch64": (0xC00000B7, 198, 199, False),
}
NOSYS_CALLS = (425, 426, 427, 438)  # io_uring_setup, io_uring_enter, io_uring_register, pidfd_getfd (both tables)
AF_UNIX, AF_INET, AF_INET6 = 1, 2, 10
EAFNOSUPPORT, ENOSYS = 97, 38

LD_ABS_W, JEQ_K, JGE_K, RET_K = 0x20, 0x15, 0x35, 0x06
RET_ALLOW, RET_ERRNO, RET_KILL_PROCESS = 0x7FFF0000, 0x00050000, 0x80000000
NR, ARCH, ARG0 = 0, 4, 16  # offsets in struct seccomp_data; ARG0 is args[0]'s low 32 bits on a little-endian machine


def program(machine):
    arch, socket_nr, socketpair_nr, x32 = ARCHES[machine]
    code = []  # (op, jt, jf, k); jt and jf are label names or 0

    def ins(op, k, jt=0, jf=0):
        code.append([op, jt, jf, k])

    labels = {}

    def label(name):
        labels[name] = len(code)

    ins(LD_ABS_W, ARCH)
    ins(JEQ_K, arch, 0, "kill")
    ins(LD_ABS_W, NR)
    if x32:
        ins(JGE_K, 0x40000000, "kill", 0)
    ins(JEQ_K, socket_nr, "socket", 0)
    ins(JEQ_K, socketpair_nr, "socketpair", 0)
    for nr in NOSYS_CALLS:
        ins(JEQ_K, nr, "nosys", 0)
    ins(RET_K, RET_ALLOW)
    label("socket")
    ins(LD_ABS_W, ARG0)
    ins(JEQ_K, AF_UNIX, "allow", 0)
    ins(JEQ_K, AF_INET, "allow", 0)
    ins(JEQ_K, AF_INET6, "allow", 0)
    ins(RET_K, RET_ERRNO | EAFNOSUPPORT)
    label("socketpair")
    ins(LD_ABS_W, ARG0)
    ins(JEQ_K, AF_UNIX, "allow", 0)
    ins(RET_K, RET_ERRNO | EAFNOSUPPORT)
    label("nosys")
    ins(RET_K, RET_ERRNO | ENOSYS)
    label("kill")
    ins(RET_K, RET_KILL_PROCESS)
    label("allow")
    ins(RET_K, RET_ALLOW)

    out = b""
    for i, (op, jt, jf, k) in enumerate(code):
        jumps = [labels[j] - i - 1 if isinstance(j, str) else j for j in (jt, jf)]
        if not all(0 <= j <= 255 for j in jumps):
            raise SystemExit("seccomp_filter.py: a jump is out of range")
        out += struct.pack("<HBBI", op, jumps[0], jumps[1], k)
    return out


if __name__ == "__main__":
    if len(sys.argv) != 2 or sys.argv[1] not in ARCHES:
        raise SystemExit("usage: seccomp_filter.py x86_64|aarch64")
    sys.stdout.buffer.write(program(sys.argv[1]))
