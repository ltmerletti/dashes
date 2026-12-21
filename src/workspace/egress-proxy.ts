import { z } from 'zod'

export const egressOptionsSchema = z.strictObject({
  enabled: z.boolean().default(true),
  maxConnections: z.number().int().min(1).max(256).default(32),
  connectTimeoutMs: z.number().int().min(500).max(30_000).default(10_000),
  requestTimeoutMs: z.number().int().min(500).max(300_000).default(60_000),
  maxTotalBytes: z.number().int().min(1024).max(2 * 1024 * 1024 * 1024).default(100 * 1024 * 1024),
  proxyMemoryMb: z.number().int().min(32).max(512).default(128),
  proxyPidsLimit: z.number().int().min(16).max(256).default(64),
  outboundNetwork: z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/)
    .default('bridge'),
})

export type EgressOptions = z.input<typeof egressOptionsSchema>
export type ResolvedEgressOptions = z.output<typeof egressOptionsSchema>

export function resolveEgressOptions(value: boolean | EgressOptions | undefined): ResolvedEgressOptions {
  if (!value) return egressOptionsSchema.parse({ enabled: false })
  if (value === true) return egressOptionsSchema.parse({ enabled: true })
  return egressOptionsSchema.parse(value)
}

/**
 * Trusted Python 3 stdlib HTTP/CONNECT filtering egress proxy.
 * Runs non-root on a read-only filesystem inside the worker image.
 * Logs only host, port, and allow/deny decisions as JSON lines on stderr.
 */
export const egressProxySource = String.raw`
import argparse
import ipaddress
import json
import select
import signal
import socket
import sys
import threading
import time
import urllib.parse

ALLOWED_PORTS = (80, 443)
ALLOWED_HTTP_METHODS = {"GET", "HEAD", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"}
MAX_HEADER_BYTES = 16384
BUF_SIZE = 32768

DENIED_HOSTS = {
    "localhost",
    "host.docker.internal",
    "gateway.docker.internal",
    "kubernetes.docker.internal",
    "metadata",
    "metadata.google.internal",
    "metadata.goog",
    "metadata.azure.internal",
    "instance-data",
}

DENIED_SUFFIXES = (
    ".localhost",
    ".local",
    ".internal",
    ".localdomain",
    ".home.arpa",
    ".docker.internal",
)

DENIED_V4_NETS = tuple(
    ipaddress.IPv4Network(cidr)
    for cidr in (
        "0.0.0.0/8",
        "10.0.0.0/8",
        "100.64.0.0/10",
        "127.0.0.0/8",
        "169.254.0.0/16",
        "172.16.0.0/12",
        "192.0.0.0/24",
        "192.0.2.0/24",
        "192.88.99.0/24",
        "192.168.0.0/16",
        "198.18.0.0/15",
        "198.51.100.0/24",
        "203.0.113.0/24",
        "224.0.0.0/4",
        "240.0.0.0/4",
        "255.255.255.255/32",
    )
)

DENIED_V6_NETS = tuple(
    ipaddress.IPv6Network(cidr)
    for cidr in (
        "::/96",
        "::ffff:0:0/96",
        "::ffff:0:0:0/96",
        "64:ff9b::/96",
        "64:ff9b:1::/48",
        "100::/64",
        "2001::/32",
        "2001:2::/48",
        "2001:10::/28",
        "2001:20::/28",
        "2001:db8::/32",
        "2002::/16",
        "fc00::/7",
        "fe80::/10",
        "fec0::/10",
        "ff00::/8",
    )
)

HOP_BY_HOP_HEADERS = {
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "proxy-connection",
    "te",
    "trailer",
    "upgrade",
}


class DenyError(Exception):
    def __init__(self, status, reason, message):
        super().__init__(message)
        self.status = status
        self.reason = reason
        self.message = message


class ProxyState:
    def __init__(self, max_connections, connect_timeout_s, request_timeout_s, max_total_bytes, allowed_subnet, blocked_ips):
        self.max_connections = max_connections
        self.connect_timeout_s = connect_timeout_s
        self.request_timeout_s = request_timeout_s
        self.max_total_bytes = max_total_bytes
        self.allowed_subnet = allowed_subnet
        self.blocked_ips = blocked_ips
        self.lock = threading.Lock()
        self.active = 0
        self.total_bytes = 0
        self.stopping = False

    def try_enter(self):
        with self.lock:
            if self.stopping or self.active >= self.max_connections:
                return False
            self.active += 1
            return True

    def leave(self):
        with self.lock:
            self.active -= 1

    def consume_bytes(self, count):
        with self.lock:
            if self.total_bytes + count > self.max_total_bytes:
                return False
            self.total_bytes += count
            return True

    def bytes_remaining(self):
        with self.lock:
            return max(0, self.max_total_bytes - self.total_bytes)


def sanitize_host(host):
    cleaned = "".join(ch for ch in str(host).lower() if 32 <= ord(ch) <= 126 and ch not in " \t\r\n")
    return cleaned[:253] or "-"


def log_decision(host, port, decision):
    entry = json.dumps({"host": sanitize_host(host), "port": int(port) if isinstance(port, int) else 0, "decision": decision})
    try:
        sys.stderr.write(entry + "\n")
        sys.stderr.flush()
    except OSError:
        pass


def send_error(sock, status, reason, message):
    body = ("dashes-proxy: " + message + "\n").encode("utf-8", "replace")
    header = (
        f"HTTP/1.1 {status} {reason}\r\n"
        "Content-Type: text/plain; charset=utf-8\r\n"
        f"Content-Length: {len(body)}\r\n"
        "Connection: close\r\n"
        "\r\n"
    ).encode("ascii")
    try:
        sock.sendall(header + body)
    except OSError:
        pass


def is_public_ip(ip, blocked_ips):
    if ip in blocked_ips:
        return False
    if ip.version == 4:
        if (
            not ip.is_global
            or ip.is_private
            or ip.is_loopback
            or ip.is_link_local
            or ip.is_multicast
            or ip.is_reserved
            or ip.is_unspecified
        ):
            return False
        return not any(ip in net for net in DENIED_V4_NETS)
    if ip.scope_id is not None or ip.ipv4_mapped is not None:
        return False
    if (
        not ip.is_global
        or ip.is_private
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_multicast
        or ip.is_reserved
        or ip.is_unspecified
    ):
        return False
    return not any(ip in net for net in DENIED_V6_NETS)


def validate_host(raw_host):
    if not raw_host:
        raise DenyError(400, "Bad Request", "missing host")
    if any(ord(ch) <= 32 or ord(ch) >= 127 for ch in raw_host):
        raise DenyError(400, "Bad Request", "invalid host characters")
    if any(ch in raw_host for ch in ("@", "/", "\\", "%")):
        raise DenyError(403, "Forbidden", "disallowed host syntax")
    host = raw_host.lower().rstrip(".")
    if not host:
        raise DenyError(400, "Bad Request", "empty host")
    # Try parsing as an IP literal first (handles plain IPv4/IPv6).
    try:
        ip = ipaddress.ip_address(host)
        return host, ip
    except ValueError:
        pass
    if host in DENIED_HOSTS or any(host.endswith(suffix) for suffix in DENIED_SUFFIXES):
        raise DenyError(403, "Forbidden", "destination hostname is blocked")
    return host, None


def validate_port(port):
    if not isinstance(port, int) or port not in ALLOWED_PORTS:
        raise DenyError(403, "Forbidden", "only ports 80 and 443 are allowed")
    return port


def resolve_and_connect(raw_host, port, state):
    validate_port(port)
    host, literal_ip = validate_host(raw_host)
    if literal_ip is not None:
        if not is_public_ip(literal_ip, state.blocked_ips):
            raise DenyError(403, "Forbidden", "destination IP address is not public")
        af = socket.AF_INET6 if literal_ip.version == 6 else socket.AF_INET
        candidates = [(af, (str(literal_ip), port))]
    else:
        try:
            infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
        except socket.gaierror:
            raise DenyError(502, "Bad Gateway", "DNS resolution failed")
        if not infos:
            raise DenyError(502, "Bad Gateway", "DNS resolution returned no addresses")
        candidates = []
        seen = set()
        for af, socktype, _proto, _canon, sockaddr in infos:
            if af not in (socket.AF_INET, socket.AF_INET6):
                raise DenyError(403, "Forbidden", "unsupported address family")
            try:
                ip = ipaddress.ip_address(sockaddr[0])
            except ValueError:
                raise DenyError(403, "Forbidden", "invalid resolved address")
            if not is_public_ip(ip, state.blocked_ips):
                raise DenyError(403, "Forbidden", "destination resolves to a non-public address")
            # Reconstruct exact numeric sockaddr so connect() never re-resolves.
            target = (str(ip), port)
            key = (af, target)
            if key not in seen:
                seen.add(key)
                candidates.append(key)
        # Prefer IPv4 first when available (Docker bridge networks often lack IPv6 egress).
        candidates.sort(key=lambda item: 0 if item[0] == socket.AF_INET else 1)

    last_error = None
    for af, target in candidates:
        sock = socket.socket(af, socket.SOCK_STREAM)
        sock.settimeout(state.connect_timeout_s)
        try:
            sock.connect(target)
            return host, sock
        except OSError as error:
            sock.close()
            last_error = error
    raise DenyError(502, "Bad Gateway", f"upstream connection failed: {last_error}")


def parse_connect_target(target):
    if not target or any(ch in target for ch in ("/", "\\", "@", "?", "#")):
        raise DenyError(400, "Bad Request", "invalid CONNECT target")
    if target.startswith("["):
        end = target.find("]")
        if end == -1 or end + 1 >= len(target) or target[end + 1] != ":":
            raise DenyError(400, "Bad Request", "invalid IPv6 CONNECT target")
        host = target[1:end]
        port_text = target[end + 2 :]
    else:
        if target.count(":") != 1:
            raise DenyError(400, "Bad Request", "CONNECT target must be host:port")
        host, port_text = target.split(":", 1)
    if not (port_text.isascii() and port_text.isdigit()):
        raise DenyError(400, "Bad Request", "invalid port")
    return host, int(port_text)


def read_request_head(client, deadline):
    data = bytearray()
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise DenyError(408, "Request Timeout", "request header timed out")
        client.settimeout(min(remaining, 10.0))
        chunk = client.recv(4096)
        if not chunk:
            return None, b""
        data.extend(chunk)
        idx = data.find(b"\r\n\r\n")
        if idx != -1:
            if idx + 4 > MAX_HEADER_BYTES:
                raise DenyError(431, "Request Header Fields Too Large", "request headers too large")
            return bytes(data[:idx]), bytes(data[idx + 4 :])
        if len(data) > MAX_HEADER_BYTES:
            raise DenyError(431, "Request Header Fields Too Large", "request headers too large")


def parse_headers(lines):
    headers = []
    for line in lines:
        if b":" not in line:
            raise DenyError(400, "Bad Request", "malformed header line")
        name_b, value_b = line.split(b":", 1)
        name = name_b.decode("latin-1").strip()
        value = value_b.decode("latin-1").strip()
        if not name or any(ord(ch) <= 32 or ord(ch) >= 127 for ch in name):
            raise DenyError(400, "Bad Request", "invalid header name")
        if any(ord(ch) < 32 and ch != "\t" for ch in value) or "\r" in value or "\n" in value:
            raise DenyError(400, "Bad Request", "invalid header value")
        headers.append((name, value))
    return headers


def relay_bidirectional(client, upstream, state, deadline, initial_up=b"", half_close_upstream=True):
    if initial_up:
        if not state.consume_bytes(len(initial_up)):
            raise DenyError(429, "Too Many Requests", "byte limit exceeded")
        upstream.sendall(initial_up)
    client.setblocking(False)
    upstream.setblocking(False)
    read_client = True
    read_upstream = True
    while read_client or read_upstream:
        remaining = deadline - time.monotonic()
        if remaining <= 0 or state.stopping:
            return
        rlist = []
        if read_client:
            rlist.append(client)
        if read_upstream:
            rlist.append(upstream)
        try:
            readable, _, _ = select.select(rlist, [], [], min(remaining, 1.0))
        except (OSError, ValueError):
            return
        for src in readable:
            dst = upstream if src is client else client
            try:
                chunk = src.recv(BUF_SIZE)
            except BlockingIOError:
                continue
            except OSError:
                return
            if not chunk:
                if src is client:
                    read_client = False
                    if half_close_upstream:
                        try:
                            upstream.shutdown(socket.SHUT_WR)
                        except OSError:
                            pass
                else:
                    read_upstream = False
                    try:
                        client.shutdown(socket.SHUT_WR)
                    except OSError:
                        pass
                continue
            if not state.consume_bytes(len(chunk)):
                return
            dst.setblocking(True)
            dst.settimeout(max(0.5, min(deadline - time.monotonic(), 10.0)))
            try:
                dst.sendall(chunk)
            except OSError:
                return
            finally:
                try:
                    dst.setblocking(False)
                except OSError:
                    return


def send_fixed_body_and_stream_response(client, upstream, state, deadline, leftover, content_length):
    sent = 0
    if leftover:
        take = leftover[:content_length]
        if take:
            if not state.consume_bytes(len(take)):
                raise DenyError(429, "Too Many Requests", "byte limit exceeded")
            upstream.sendall(take)
            sent += len(take)
    while sent < content_length:
        remaining = deadline - time.monotonic()
        if remaining <= 0 or state.stopping:
            return
        client.settimeout(min(remaining, 10.0))
        want = min(BUF_SIZE, content_length - sent)
        chunk = client.recv(want)
        if not chunk:
            raise DenyError(400, "Bad Request", "truncated request body")
        if not state.consume_bytes(len(chunk)):
            raise DenyError(429, "Too Many Requests", "byte limit exceeded")
        upstream.sendall(chunk)
        sent += len(chunk)
    # Do not half-close upstream before reading the response; servers such as
    # Cloudflare treat an early client FIN as an aborted request and reply empty.
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0 or state.stopping:
            return
        upstream.settimeout(min(remaining, 10.0))
        chunk = upstream.recv(BUF_SIZE)
        if not chunk:
            return
        if not state.consume_bytes(len(chunk)):
            return
        client.settimeout(min(remaining, 10.0))
        client.sendall(chunk)


def handle_client(client, addr, state):
    logged_host = "-"
    logged_port = 0
    try:
        client_ip = ipaddress.ip_address(addr[0])
        if client_ip not in state.allowed_subnet:
            return
    except ValueError:
        return
    if not state.try_enter():
        send_error(client, 503, "Service Unavailable", "connection limit exceeded")
        return
    upstream = None
    try:
        deadline = time.monotonic() + state.request_timeout_s
        head, leftover = read_request_head(client, deadline)
        if head is None:
            return
        lines = head.split(b"\r\n")
        if not lines:
            raise DenyError(400, "Bad Request", "empty request")
        parts = lines[0].decode("latin-1").split(" ")
        if len(parts) != 3 or parts[2] not in ("HTTP/1.0", "HTTP/1.1"):
            raise DenyError(400, "Bad Request", "unsupported HTTP request line")
        method, target, version = parts
        headers = parse_headers(lines[1:])

        if method == "CONNECT":
            raw_host, port = parse_connect_target(target)
            logged_host = raw_host
            logged_port = port
            if state.bytes_remaining() <= 0:
                raise DenyError(429, "Too Many Requests", "byte limit exceeded")
            host, upstream = resolve_and_connect(raw_host, port, state)
            logged_host = host
            log_decision(host, port, "allow")
            client.settimeout(10.0)
            client.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            relay_bidirectional(client, upstream, state, deadline, leftover)
            return

        if method not in ALLOWED_HTTP_METHODS:
            raise DenyError(405, "Method Not Allowed", "method is not allowed")

        parsed = urllib.parse.urlsplit(target)
        if parsed.scheme.lower() != "http":
            raise DenyError(403, "Forbidden", "only http:// or CONNECT requests are allowed")
        if parsed.username is not None or parsed.password is not None:
            raise DenyError(403, "Forbidden", "userinfo in URL is not allowed")
        raw_host = parsed.hostname or ""
        try:
            port = parsed.port if parsed.port is not None else 80
        except ValueError:
            raise DenyError(400, "Bad Request", "invalid port")
        logged_host = raw_host
        logged_port = port

        connection_tokens = set()
        content_lengths = []
        has_te = False
        for name, value in headers:
            lower = name.lower()
            if lower == "connection":
                connection_tokens.update(tok.strip().lower() for tok in value.split(",") if tok.strip())
            elif lower == "content-length":
                content_lengths.append(value)
            elif lower == "transfer-encoding":
                has_te = True

        if has_te and content_lengths:
            raise DenyError(400, "Bad Request", "ambiguous framing headers")
        content_length = 0
        if content_lengths:
            if len(set(content_lengths)) != 1 or not (content_lengths[0].isascii() and content_lengths[0].isdigit()):
                raise DenyError(400, "Bad Request", "invalid Content-Length")
            content_length = int(content_lengths[0])

        origin_path = parsed.path if parsed.path else "/"
        if not origin_path.startswith("/"):
            origin_path = "/" + origin_path
        if parsed.query:
            origin_path = origin_path + "?" + parsed.query
        if any(ord(ch) < 32 or ord(ch) == 127 for ch in origin_path):
            raise DenyError(400, "Bad Request", "invalid request path")

        if state.bytes_remaining() <= 0:
            raise DenyError(429, "Too Many Requests", "byte limit exceeded")
        host, upstream = resolve_and_connect(raw_host, port, state)
        logged_host = host
        log_decision(host, port, "allow")

        skip_names = HOP_BY_HOP_HEADERS | connection_tokens
        out_headers = []
        has_host = False
        for name, value in headers:
            lower = name.lower()
            if lower in skip_names:
                continue
            if lower == "host":
                has_host = True
            out_headers.append(f"{name}: {value}")
        if not has_host:
            host_header = f"[{host}]" if ":" in host else host
            if port != 80:
                host_header = f"{host_header}:{port}"
            out_headers.insert(0, f"Host: {host_header}")
        out_headers.append("Connection: close")
        request_bytes = (f"{method} {origin_path} {version}\r\n" + "\r\n".join(out_headers) + "\r\n\r\n").encode("latin-1")
        if not state.consume_bytes(len(request_bytes)):
            raise DenyError(429, "Too Many Requests", "byte limit exceeded")
        upstream.settimeout(min(max(0.5, deadline - time.monotonic()), 10.0))
        upstream.sendall(request_bytes)
        if has_te:
            relay_bidirectional(client, upstream, state, deadline, leftover, half_close_upstream=False)
        else:
            send_fixed_body_and_stream_response(client, upstream, state, deadline, leftover, content_length)
    except DenyError as error:
        log_decision(logged_host, logged_port, "deny")
        send_error(client, error.status, error.reason, error.message)
    except OSError:
        pass
    finally:
        if upstream is not None:
            try:
                upstream.close()
            except OSError:
                pass
        try:
            client.close()
        except OSError:
            pass
        state.leave()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=3128)
    parser.add_argument("--allowed-client-subnet", required=True)
    parser.add_argument("--blocked-ips", default="")
    parser.add_argument("--max-connections", type=int, default=32)
    parser.add_argument("--connect-timeout-ms", type=int, default=10000)
    parser.add_argument("--request-timeout-ms", type=int, default=60000)
    parser.add_argument("--max-total-bytes", type=int, default=104857600)
    args = parser.parse_args()

    allowed_subnet = ipaddress.ip_network(args.allowed_client_subnet, strict=False)
    blocked_ips = set()
    for raw in args.blocked_ips.split(","):
        item = raw.strip()
        if item:
            blocked_ips.add(ipaddress.ip_address(item))

    state = ProxyState(
        max_connections=args.max_connections,
        connect_timeout_s=args.connect_timeout_ms / 1000.0,
        request_timeout_s=args.request_timeout_ms / 1000.0,
        max_total_bytes=args.max_total_bytes,
        allowed_subnet=allowed_subnet,
        blocked_ips=blocked_ips,
    )

    server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    server.bind(("0.0.0.0", args.port))
    server.listen(64)
    server.settimeout(1.0)

    def stop(_signum, _frame):
        state.stopping = True

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)

    try:
        while not state.stopping:
            try:
                client, addr = server.accept()
            except socket.timeout:
                continue
            except OSError:
                if state.stopping:
                    break
                raise
            thread = threading.Thread(target=handle_client, args=(client, addr, state), daemon=True)
            thread.start()
    finally:
        server.close()


if __name__ == "__main__":
    main()
`
