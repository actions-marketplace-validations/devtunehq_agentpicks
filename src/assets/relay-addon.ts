/**
 * ABOUTME: The self-run relay's mitmdump addon (spec 53 §7), relay_addon.py, and the swap and scrub it runs, which
 * mirror `run/test-key-swap.ts`, whose swap and scrub DevTune's hosted relay shares. relay.py (`relay-scripts.ts`) hands
 * it only the connections whose TLS server name is a key's host.
 */
import { script } from './script';

/**
 * The swap and scrub of `run/test-key-swap.ts` in Python, for relay_addon.py: `swap(value, key)` on a header value and
 * `scrub_with(data, pairs)` on bytes, `pairs` being each key that has a value with its placeholder. Standard library
 * only, so a host's python3 runs it in tests.
 */
export const RELAY_KEYS_PY = script`import base64, binascii, json, re
from urllib.parse import quote


def swap(value, key):
    """(value, swapped): the header value with the key in place of its placeholder, in the key's form."""
    form, placeholder, secret = key["form"], key["placeholder"], key["value"]
    if form == "bare":
        return (value.replace(placeholder, secret, 1), True) if value.strip() == placeholder else (value, False)
    scheme = "Bearer" if form == "bearer" else "Basic"
    match = re.match(r"^(\s*" + scheme + r"\s+)(\S+)(\s*)$", value, re.IGNORECASE)
    if not match:
        return value, False
    head, token, tail = match.groups()
    if form == "bearer":
        return (head + secret + tail, True) if token == placeholder else (value, False)
    try:
        credentials = base64.b64decode(token, validate=True).decode("utf-8")
    except (binascii.Error, ValueError):
        return value, False
    if placeholder not in credentials:
        return value, False
    return head + base64.b64encode(credentials.replace(placeholder, secret).encode()).decode() + tail, True


# A "/" may be written "\/", as some JSON encoders write it.
BASE64_RUN = re.compile(rb"(?:[A-Za-z0-9+/_-]|\\/)+={0,2}")
# encodeURIComponent's unescaped characters.
URI_SAFE = "-_.!~*'()"


def _scrub_token(token, key, placeholder):
    urlsafe = b"-" in token or b"_" in token
    for start in range(min(4, len(token))):
        rest = token[start:]
        body = rest.rstrip(b"=")
        padding = rest[len(body):]
        usable = body[:-1] if len(body) % 4 == 1 else body
        standard = usable.replace(b"-", b"+").replace(b"_", b"/") if urlsafe else usable
        try:
            decoded = base64.b64decode(standard + b"=" * (-len(standard) % 4), validate=True)
        except (binascii.Error, ValueError):
            continue
        if key not in decoded:
            continue
        encoded = base64.b64encode(decoded.replace(key, placeholder))
        if urlsafe:
            encoded = encoded.replace(b"+", b"-").replace(b"/", b"_")
        return token[:start] + encoded.rstrip(b"=") + body[len(usable):] + padding
    return None


def _hex_escape(byte):
    """A pattern for one byte's percent escape, its hex in either case."""
    return b"%" + b"".join(
        ("[%s%s]" % (digit, digit.lower())).encode() if digit in "ABCDEF" else digit.encode() for digit in "%02X" % byte
    )


def percent_encoded_key(key):
    """A pattern for key as it is or percent-encoded by any encoder: each character but an ASCII letter or digit as
    itself or as its UTF-8 bytes' escapes, in either case of hex, and a space as + too."""
    parts = []
    for char in key:
        raw = char.encode()
        if char.isascii() and char.isalnum():
            parts.append(re.escape(raw))
            continue
        forms = [re.escape(raw), b"".join(_hex_escape(byte) for byte in raw)] + ([rb"\+"] if char == " " else [])
        parts.append(b"(?:" + b"|".join(forms) + b")")
    return re.compile(b"".join(parts))


def json_escaped_text(text):
    """A pattern for text as a JSON encoder may write it inside a string: each character but an ASCII letter or digit as
    itself or as a JSON unicode escape in either case of hex, and a quote, backslash or slash as a backslash escape
    too."""
    parts = []
    for char in text:
        raw = char.encode()
        if char.isascii() and char.isalnum():
            parts.append(re.escape(raw))
            continue
        hex_digits = b"".join(
            ("[%s%s]" % (digit, digit.upper())).encode() if digit in "abcdef" else digit.encode()
            for digit in "%04x" % ord(char)
        )
        forms = [re.escape(raw), rb"\\u" + hex_digits] + ([rb"\\" + re.escape(raw)] if char in '"\\/' else [])
        parts.append(b"(?:" + b"|".join(forms) + b")")
    return re.compile(b"".join(parts))


def _scrub_run(token, key, placeholder):
    """A base64 run scrubbed, read with "/" for each escaped slash a JSON encoder wrote, and written back that way."""
    escaped = b"\\/" in token
    scrubbed = _scrub_token(token.replace(b"\\/", b"/") if escaped else token, key, placeholder)
    if scrubbed is None:
        return token
    return scrubbed.replace(b"/", b"\\/") if escaped else scrubbed


def scrub_with(data, pairs):
    """data (bytes) with each key, as it is, percent-encoded, escaped in a JSON string or inside base64, replaced by its
    placeholder."""
    for key, placeholder in pairs:
        raw, fake = key.encode(), placeholder.encode()
        fake_encoded = quote(placeholder, safe=URI_SAFE).encode()
        data = percent_encoded_key(key).sub(lambda m: fake if m.group(0) == raw else fake_encoded, data)
        fake_json = json.dumps(placeholder)[1:-1].encode()
        data = json_escaped_text(key).sub(lambda m: fake if m.group(0) == raw else fake_json, data)
        shortest = len(raw) * 4 // 3
        data = BASE64_RUN.sub(
            lambda m: m.group(0) if len(m.group(0)) < shortest else _scrub_run(m.group(0), raw, fake),
            data,
        )
    return data
`;

/**
 * mitmdump addon (relay_addon.py): handles only connections relay.py hands it, each a CONNECT to a key's host. It
 * connects only to that host on 443, refusing one that resolves to a private address unless the config allows it,
 * with the upstream certificate checked against that name; pins the Host header to it; asks for an unencoded
 * response; in the agent and check phases swaps each key's placeholder for the key in the header the key names;
 * scrubs every key from response reason phrases, headers, bodies, trailers and WebSocket messages; never follows a
 * redirect (a proxy passes the 3xx back). It refuses what it couldn't scrub: a body it can't decode (`response_undecodable`), and a
 * protocol switch other than WebSocket (`upgrade_refused`), asked for or answered, which mitmproxy would pass on as raw
 * bytes. Each call is appended to the calls file: phase, method, host, path without its query, status or
 * `relayError`, whether a key went in. After `MAX_CALLS` lines it writes one overflow line and records no more. A
 * refusal, or a hook that raises (`relay_failed`), answers the client with an empty 502 and is recorded, so nothing
 * unswapped or unscrubbed passes; it writes `addon-ready` once mitmdump runs it, which relay.py waits for.
 */
export const RELAY_ADDON_PY = [
  RELAY_KEYS_PY,
  script`import asyncio, ipaddress, json, os, socket, time
from mitmproxy import http

ROOT = "/run/agentpicks-relay"
CONF = json.load(open(ROOT + "/config.json"))
KEYS = CONF["keys"]
HOSTS = {}
for _key in KEYS:
    for _host in _key["hosts"]:
        HOSTS.setdefault(_host, []).append(_key)
SCRUB = [(k["value"], k["placeholder"]) for k in KEYS if k.get("value")]
MAX_CALLS = CONF["maxCalls"]
written = 0


def phase():
    try:
        with open(ROOT + "/phase") as f:
            return f.read().strip()
    except OSError:
        return "setup"


def now():
    t = time.time()
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(t)) + ".%03dZ" % int((t % 1) * 1000)


def record(entry):
    global written
    if written > MAX_CALLS:
        return
    written += 1
    line = {"overflow": True} if written > MAX_CALLS else entry
    fd = os.open(CONF["calls"], os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o644)
    try:
        os.write(fd, (json.dumps(line) + "\n").encode())
    finally:
        os.close(fd)


def scrub(data):
    return scrub_with(data, SCRUB) if SCRUB and data else data


class Refused(Exception):
    """What the relay won't carry, with the relayError it records."""

    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


def failure(message):
    """The relay's own failure, as a short reason: never the message, which can carry an address or a URL."""
    text = (message or "").lower()
    for reason in ("private_address", "not_key_host", "dns_failed"):
        if reason in text:
            return reason
    if "too large" in text or "body size" in text:
        return "body_too_large"
    if "timeout" in text or "timed out" in text:
        return "timeout"
    return "upstream_failed"


class Relay:
    def running(self):
        # relay.py serves only once this is written: a script that failed to load would relay with no swap or scrub.
        with open(ROOT + "/addon-ready", "w") as f:
            f.write("ok")

    async def server_connect(self, data):
        host, port = data.server.address
        host = str(host).lower()
        if host not in HOSTS or port != 443:
            data.server.error = "not_key_host"
            return
        try:
            infos = await asyncio.get_running_loop().getaddrinfo(host, 443, type=socket.SOCK_STREAM)
        except OSError:
            data.server.error = "dns_failed"
            return
        addresses = [info[4][0] for info in infos]
        if not addresses or (not CONF["allowPrivate"] and any(not ipaddress.ip_address(a.split("%")[0]).is_global for a in addresses)):
            data.server.error = "private_address"
            return
        data.server.sni = host

    def request(self, flow):
        try:
            self._request(flow)
        except Refused as refused:
            self._failed(flow, refused.reason)
        except Exception:
            self._failed(flow)

    def response(self, flow):
        try:
            self._response(flow)
        except Refused as refused:
            self._failed(flow, refused.reason)
        except Exception:
            self._failed(flow)

    def websocket_message(self, flow):
        message = flow.websocket.messages[-1]
        try:
            if SCRUB and not message.from_client:
                message.content = scrub(message.content)
        except Exception:
            message.drop()

    def _failed(self, flow, reason="relay_failed"):
        """A refusal or a hook that raised: the client gets an empty 502, never a request or response the hook didn't
        finish."""
        flow.response = http.Response.make(502, b"", {"content-type": "text/plain"})
        meta = flow.metadata.setdefault("agentpicks", {"phase": phase(), "host": (flow.client_conn.sni or "").lower(), "added": False})
        if not meta.get("skip") and not meta.get("recorded") and meta["phase"] in ("setup", "agent", "check") and meta["host"]:
            record({
                "phase": meta["phase"], "method": flow.request.method[:16], "host": meta["host"],
                "path": flow.request.path.split("?", 1)[0][:500], "status": None,
                "relayError": reason, "keyAdded": meta["added"], "at": now(),
            })
        meta["recorded"] = meta["skip"] = True

    def _request(self, flow):
        current = phase()
        # The server name the client sent: relay.py hands over only a key's host, whatever address the client dialled.
        host = (flow.client_conn.sni or "").lower()
        meta = flow.metadata["agentpicks"] = {"phase": current, "host": host, "added": False}
        if current not in ("setup", "agent", "check") or host not in HOSTS:
            meta["skip"] = True
            flow.response = http.Response.make(503, b"", {"content-type": "text/plain"})
            return
        # Past a 101 that isn't WebSocket's, mitmproxy relays raw bytes, which nothing here scrubs.
        upgrade = flow.request.headers.get("upgrade")
        if upgrade is not None and upgrade.strip().lower() != "websocket":
            raise Refused("upgrade_refused")
        flow.request.scheme, flow.request.host, flow.request.port = "https", host, 443
        flow.request.host_header = host
        flow.request.headers["accept-encoding"] = "identity"
        if current == "setup":
            return
        for key in HOSTS[host]:
            if not key.get("value"):
                continue
            values = flow.request.headers.get_all(key["header"])
            if not values:
                continue
            swapped = [swap(value, key) for value in values]
            flow.request.headers.set_all(key["header"], [value for value, _ in swapped])
            meta["added"] = meta["added"] or any(done for _, done in swapped)

    def _response(self, flow):
        meta = flow.metadata.get("agentpicks")
        # mitmproxy marks a WebSocket switch before this hook; any other 101 would hand the client raw bytes.
        if flow.response.status_code == 101 and not flow.websocket:
            raise Refused("upgrade_refused")
        if SCRUB:
            if flow.response.raw_content:
                # Strictly: a body left encoded would pass the scrub with the key still inside it.
                try:
                    flow.response.decode()
                except ValueError:
                    raise Refused("response_undecodable")
            for headers in (flow.response.headers, flow.response.trailers):
                if headers is None:
                    continue
                fields = tuple((name, scrub(value)) for name, value in headers.fields)
                if fields != headers.fields:
                    headers.fields = fields
            body = flow.response.raw_content
            if body and scrub(body) != body:
                flow.response.content = scrub(body)
            # The reason phrase as bytes, the type the header fields above are scrubbed in.
            flow.response.data.reason = scrub(flow.response.data.reason)
        if not meta or meta.get("skip") or flow.error:
            return
        meta["recorded"] = True
        record({
            "phase": meta["phase"], "method": flow.request.method[:16], "host": meta["host"],
            "path": flow.request.path.split("?", 1)[0][:500], "status": flow.response.status_code,
            "relayError": None, "keyAdded": meta["added"], "at": now(),
        })

    def error(self, flow):
        meta = flow.metadata.get("agentpicks")
        if not meta or meta.get("skip") or meta.get("recorded"):
            return
        message = str(flow.error.msg) if flow.error else ""
        # The agent hung up: not the relay's failure, and no answer came back to count.
        if "client disconnected" in message.lower():
            return
        meta["recorded"] = True
        record({
            "phase": meta["phase"], "method": flow.request.method[:16], "host": meta["host"],
            "path": flow.request.path.split("?", 1)[0][:500], "status": None,
            "relayError": failure(message), "keyAdded": meta["added"], "at": now(),
        })

    def tls_failed_client(self, data):
        # The agent's client refused the relay's certificate: its request never reached the relay.
        current = phase()
        sni = (data.context.client.sni or "").lower()
        if current in ("agent", "check") and sni in HOSTS:
            record({
                "phase": current, "method": None, "host": sni, "path": None, "status": None,
                "relayError": "client_tls", "keyAdded": False, "at": now(),
            })


addons = [Relay()]
`,
].join('\n');
