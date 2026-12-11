"""No network for the Python that the tests and the harness checks start.

install() replaces the name lookups (getaddrinfo, gethostbyname, gethostbyname_ex, gethostbyaddr, getnameinfo) and
the connecting calls of socket.socket (connect, connect_ex, sendto, sendmsg) with versions that refuse any host but
loopback. Unix sockets are allowed. A socket made from the C type `_socket.socket` directly skips these methods.
A refusal raises OfflineError, a PermissionError, so code that turns OSError into its own error (urllib's URLError,
for one) still carries the message, which starts with "offline:".

It covers the process it runs in. run.py installs it and puts this directory first on PYTHONPATH, so a Python child
started without -I, -E or -S (the harness starts its stages that way, with sys.executable) imports sitecustomize.py
from here and installs it too.
"""
import ipaddress
import socket

MODEL_HOSTS = ("openrouter.ai", "anthropic.com", "ai-gateway.vercel.sh", "openai.com", "chatgpt.com")
MARK = "_paper_desk_offline"


class OfflineError(PermissionError):
    pass


def _bare(host):
    if isinstance(host, bytes):
        host = host.decode("ascii", "replace")
    return str(host).strip().lower().strip("[]").rstrip(".")


def model_host(host):
    h = _bare(host)
    for m in MODEL_HOSTS:
        if h == m or h.endswith("." + m):
            return m
    return None


def is_loopback(host):
    h = _bare(host)
    if h == "localhost" or h.endswith(".localhost"):
        return True
    try:
        ip = ipaddress.ip_address(h.split("%", 1)[0])
    except ValueError:
        return False
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    return ip.is_loopback


def _refuse(host, via):
    model = model_host(host)
    note = f" (a model host: {model})" if model else ""
    raise OfflineError(f"offline: {via} to {_bare(host) or '(no host)'} refused{note}")


def _check_address(sock, address, via):
    if sock is not None and sock.family == getattr(socket, "AF_UNIX", None):
        return
    if isinstance(address, tuple) and address:
        host = address[0]
    else:
        host = address
    if not is_loopback(host):
        _refuse(host, via)


def install():
    if getattr(socket, MARK, False):
        return
    real_getaddrinfo = socket.getaddrinfo
    real_gethostbyname = socket.gethostbyname
    real_gethostbyname_ex = socket.gethostbyname_ex
    real_gethostbyaddr = socket.gethostbyaddr
    real_getnameinfo = socket.getnameinfo
    cls = socket.socket
    real_connect, real_connect_ex, real_sendto, real_sendmsg = cls.connect, cls.connect_ex, cls.sendto, cls.sendmsg

    def getaddrinfo(host, *args, **kwargs):
        # A None host asks for the local wildcard or loopback address; nothing is looked up.
        if host is not None and not is_loopback(host):
            _refuse(host, "getaddrinfo")
        return real_getaddrinfo(host, *args, **kwargs)

    def gethostbyname(host):
        if not is_loopback(host):
            _refuse(host, "gethostbyname")
        return real_gethostbyname(host)

    def gethostbyname_ex(host):
        if not is_loopback(host):
            _refuse(host, "gethostbyname_ex")
        return real_gethostbyname_ex(host)

    def gethostbyaddr(host):
        if not is_loopback(host):
            _refuse(host, "gethostbyaddr")
        return real_gethostbyaddr(host)

    def getnameinfo(sockaddr, flags):
        _check_address(None, sockaddr, "getnameinfo")
        return real_getnameinfo(sockaddr, flags)

    def connect(self, address):
        _check_address(self, address, "connect")
        return real_connect(self, address)

    def connect_ex(self, address):
        _check_address(self, address, "connect")
        return real_connect_ex(self, address)

    def sendto(self, data, *args):
        _check_address(self, args[-1], "sendto")
        return real_sendto(self, data, *args)

    def sendmsg(self, buffers, ancdata=(), flags=0, address=None):
        if address is not None:
            _check_address(self, address, "sendmsg")
        return real_sendmsg(self, buffers, ancdata, flags, *(() if address is None else (address,)))

    socket.getaddrinfo = getaddrinfo
    socket.gethostbyname = gethostbyname
    socket.gethostbyname_ex = gethostbyname_ex
    socket.gethostbyaddr = gethostbyaddr
    socket.getnameinfo = getnameinfo
    cls.connect, cls.connect_ex, cls.sendto, cls.sendmsg = connect, connect_ex, sendto, sendmsg
    setattr(socket, MARK, True)
