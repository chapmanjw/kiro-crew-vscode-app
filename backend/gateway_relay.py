"""The gateway's route module for vscode-pane (manifest: backend.hooks.routes).

Kiro Crew imports this file into the gateway when the app is enabled and trusted, and
asks it for routes under /api/apps/vscode-pane/. They carry VS Code's workbench, HTTP
and WebSocket, from the dashboard's own origin to the app's launcher on 127.0.0.1. The
dashboard reaches a browser through whatever carries the dashboard (its tunnel, an ssh
forward), so VS Code arrives the same way with nothing for the user to set up. The
gateway has already signed the browser in by the time a request gets here, and the
workbench stays under the unguessable /vsc-<key>/ path the launcher serves it on.

What this module does and does not do:

* It relays for the machine owner's own dashboard session only, as Kiro Crew's own owner
  predicate decides. An app's token, the gateway's internal secret, a Shared Crew teammate
  and every other dashboard session are refused, because VS Code includes a terminal that
  runs as the owner.
* It talks only to the launcher's frame port on 127.0.0.1, read from data/state/frame.json
  (the launcher writes it; the module never takes a host or port from a request). It does
  not check that the process listening on that port is the launcher.
* It forwards the workbench's own paths, the secret-key mint path and the launcher's probe,
  and nothing else. A dashboard credential passed in the address is refused.
* It forwards a short list of request headers and two cookies, so the dashboard's own
  session cookie, Authorization and every X-KiroCrew-* header never reach the launcher.
* It lets the launcher set only VS Code's own cookies, and pins them to this app's path,
  so nothing the workbench sets reaches the rest of the dashboard.
* It tells the launcher which dashboard origin the browser used, taken from the request's
  Origin, Referer or a query value and accepted only when it is one of the origins the
  gateway itself allows. The launcher turns that into the address the workbench connects
  its WebSocket back to.
* It adds X-Frame-Options and a frame-ancestors policy so only the dashboard may frame it.
  A response that is streamed leaves before the gateway's own header middleware runs, so
  every header the workbench needs is set here.
* It never follows a redirect, on the HTTP path or on the WebSocket handshake.

The module imports the standard library, aiohttp and yarl (which aiohttp requires). At request time it asks Kiro Crew's owner predicate (kiro_crew.dashboard.handlers.source_providers) and its origin check (kiro_crew.dashboard.origin). A request is refused when the owner predicate cannot answer.
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
import time
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlsplit

import aiohttp
from aiohttp import web
from yarl import URL

APP_NAME = "vscode-pane"
#: Where the gateway mounts an in-gateway app's routes, and so what the browser sees.
PREFIX = f"/api/apps/{APP_NAME}"
#: The launcher's key mint route, outside the workbench's key path.
MINT_PATH = "/_vscode-cli/mint-key"
#: The page's check that the route reaches the launcher. Outside the key path, so a probe never puts the workbench key in the gateway's log.
PROBE_PATH = "/_vscp-relay-probe"
#: The workbench's path, `/vsc-<key>` then a slash or the end.
_KEY_PATH = re.compile(r"^/vsc-[A-Za-z0-9_-]{8,128}(?:/|$)")
#: How many path segments deep a route is registered. The gateway's route table matches one
#: segment per `{name}`, so every depth needs its own pattern. VS Code's deepest files sit
#: about 14 segments below the key.
MAX_DEPTH = 24

#: Request headers that are passed on. Everything else, the dashboard's credentials included, is dropped.
_REQUEST_HEADERS = frozenset(
    {
        "accept",
        "accept-encoding",
        "accept-language",
        "cache-control",
        "content-type",
        "dnt",
        "if-match",
        "if-modified-since",
        "if-none-match",
        "if-range",
        "pragma",
        "range",
        "sec-fetch-dest",
        "sec-fetch-mode",
        "sec-fetch-site",
        "sec-fetch-user",
        "upgrade-insecure-requests",
        "user-agent",
    }
)
#: Cookies passed to the launcher: the secret-storage client half and the viewer cookie.
_REQUEST_COOKIES = frozenset({"vscode-cli-secret-half", "vscp-viewer"})
#: Response headers that belong to one hop, that this module sets itself, or that would act on the
#: dashboard's own origin (clearing its data, a service worker scope, alternate services, reporting).
_DROP_RESPONSE = frozenset(
    {
        "connection",
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "te",
        "trailer",
        "trailers",
        "transfer-encoding",
        "upgrade",
        "content-length",
        "date",
        "server",
        "x-frame-options",
        "x-powered-by",
        "strict-transport-security",
        "clear-site-data",
        "service-worker-allowed",
        "alt-svc",
        "nel",
        "report-to",
        "reporting-endpoints",
        "set-login",
    }
)
#: Cookies the workbench may set: VS Code's own, and the viewer cookie.
_RESPONSE_COOKIE = re.compile(r"^(?:vscode[-.][A-Za-z0-9_.-]*|vscp-viewer)=", re.IGNORECASE)

_FRAME_PORT_TTL = 2.0


class _Route:
    """What the gateway's route table reads: a method, a path pattern and a handler."""

    __slots__ = ("method", "path", "handler")

    def __init__(self, method: str, path: str, handler: Any) -> None:
        self.method = method
        self.path = path
        self.handler = handler


class _State:
    def __init__(self) -> None:
        self.session: aiohttp.ClientSession | None = None
        self.port = 0
        self.port_read_at = 0.0
        self.sockets: set[web.WebSocketResponse] = set()
        # Set when the gateway shuts the module down: no request is admitted and no connection is opened after that.
        self.stopping = False


_state = _State()


def _patterns() -> list[str]:
    """Route patterns for 1 to MAX_DEPTH segments, with and without a trailing slash."""
    out: list[str] = []
    for depth in range(1, MAX_DEPTH + 1):
        path = "/" + "/".join("{s%d}" % i for i in range(depth))
        out.append(path)
        out.append(path + "/")
    return out


def register_routes(ctx: Any) -> list[_Route]:
    """The gateway's `routes` hook: GET and POST for every depth."""
    _state.stopping = False
    handler = _make_handler()
    return [_Route(method, path, handler) for method in ("GET", "POST") for path in _patterns()]


async def on_shutdown(ctx: Any) -> None:
    """The gateway's `on_shutdown` hook: stop admitting requests, then drop open sockets and the client session."""
    _state.stopping = True
    for ws in list(_state.sockets):
        try:
            await ws.close(code=1001)
        except Exception:  # noqa: BLE001 - going away anyway
            pass
    _state.sockets.clear()
    session, _state.session = _state.session, None
    if session is not None:
        await session.close()


# --------------------------------------------------------------------------- helpers


def _log(ctx: Any) -> logging.Logger:
    return getattr(ctx, "logger", None) or logging.getLogger("kirocrew.app.vscode-pane")


def _mask(text: str) -> str:
    return re.sub(r"/vsc-[A-Za-z0-9_-]+", "/vsc-<key>", text)


class _RedirectRefused(aiohttp.ClientConnectionError):
    """The launcher answered a request with a redirect, which the relay never follows."""


async def _refuse_redirect(session: Any, trace_config_ctx: Any, params: Any) -> None:
    """Stop aiohttp before it follows a redirect. The WebSocket handshake would otherwise go wherever the launcher said."""
    params.response.close()
    raise _RedirectRefused("the launcher asked for a redirect")


def _redirect_guard() -> aiohttp.TraceConfig:
    trace = aiohttp.TraceConfig()
    trace.on_request_redirect.append(_refuse_redirect)
    return trace


def _session() -> aiohttp.ClientSession:
    if _state.stopping:
        # A request that passed admission before shutdown must not open a new connection pool.
        raise aiohttp.ClientConnectionError("the relay is stopping")
    if _state.session is None or _state.session.closed:
        # The launcher closes a connection idle for 5 seconds; drop ours sooner, so a reused one is never a dead one.
        _state.session = aiohttp.ClientSession(
            connector=aiohttp.TCPConnector(limit=256, keepalive_timeout=2.0),
            auto_decompress=False,
            cookie_jar=aiohttp.DummyCookieJar(),
            trust_env=False,
            timeout=aiohttp.ClientTimeout(total=None, connect=10, sock_connect=10),
            trace_configs=[_redirect_guard()],
        )
    return _state.session


def _frame_port(ctx: Any, fresh: bool = False) -> int:
    """The launcher's frame port from data/state/frame.json, or 0."""
    now = time.monotonic()
    if not fresh and _state.port and now - _state.port_read_at < _FRAME_PORT_TTL:
        return _state.port
    port = 0
    try:
        data = json.loads((Path(ctx.data_dir) / "state" / "frame.json").read_text("utf-8"))
        value = data.get("port") if isinstance(data, dict) else None
        if isinstance(value, int) and not isinstance(value, bool) and 1024 <= value <= 65535:
            port = value
    except (OSError, ValueError):
        port = 0
    _state.port, _state.port_read_at = port, now
    return port


def _safe_target(request: web.Request) -> str | None:
    """The path and query to ask the launcher for, or None when this request is not one the module serves."""
    raw = request.raw_path
    if not raw.startswith(PREFIX + "/"):
        return None
    rest = raw[len(PREFIX) :]
    path, sep, query = rest.partition("?")
    if path not in (MINT_PATH, PROBE_PATH) and not _KEY_PATH.match(path):
        return None
    if any(c in path for c in "\\\x00") or re.search(r"[\x00-\x1f\x7f]", rest):
        return None
    for segment in path.split("/")[1:]:
        decoded = unquote(segment)
        if decoded in (".", "..") or "/" in decoded or "\\" in decoded or re.search(r"[\x00-\x1f\x7f]", decoded):
            return None
    return path + (sep + query if sep else "")


def _allowed_origins(request: web.Request) -> set[str]:
    allowed = request.app.get("allowed_origins") if hasattr(request.app, "get") else None
    return {o for o in allowed if isinstance(o, str)} if isinstance(allowed, (set, frozenset, list, tuple)) else set()


def _origin_of(url: str | None) -> str | None:
    """`scheme://host[:port]` of a URL or Origin header, or None when it is not one."""
    if not url or len(url) > 2048:
        return None
    try:
        parts = urlsplit(url.strip())
        host = parts.hostname
        port = parts.port
    except ValueError:
        return None
    if parts.scheme not in ("http", "https") or not host or parts.username or parts.password or port == 0:
        return None
    host = host.lower()
    if ":" in host:
        host = f"[{host}]"
    default = {"http": 80, "https": 443}[parts.scheme]
    return f"{parts.scheme}://{host}" + (f":{port}" if port is not None and port != default else "")


def _gateway_accepts(request: web.Request, source: str) -> bool:
    """Whether the gateway's own origin check accepts this request, when it can be asked."""
    try:
        from kiro_crew.dashboard.origin import check_origin  # noqa: PLC0415 - optional, private to Kiro Crew

        return bool(check_origin(request, require=True, fallback_header="Referer" if source == "referer" else None))
    except Exception:  # noqa: BLE001 - the allow-list alone decides then
        return False


def _public_origin(request: web.Request) -> tuple[str | None, str | None]:
    """`(origin, source)`: the dashboard origin the browser used, accepted only when the gateway allows it.

    The origin comes from the Origin header, the Referer, or the `vscpOrigin` query value
    (a page opened without either), in that order, and `source` says which one
    ('origin', 'referer' or 'query'). The first one that names an origin decides: when that
    origin is not one the gateway allows, nothing is accepted, and a later source is not tried.
    """
    allowed = _allowed_origins(request)
    for source, value in (
        ("origin", request.headers.get("Origin")),
        ("referer", request.headers.get("Referer")),
        ("query", request.rel_url.query.get("vscpOrigin")),
    ):
        origin = _origin_of(value)
        if not origin:
            continue
        if origin in allowed or (source != "query" and _gateway_accepts(request, source)):
            return origin, source
        return None, None
    return None, None


def _cookie_header(request: web.Request) -> str | None:
    kept: list[str] = []
    for header in request.headers.getall("Cookie", []):
        for part in header.split(";"):
            name, _, value = part.strip().partition("=")
            if name in _REQUEST_COOKIES and value:
                kept.append(f"{name}={value}")
    return "; ".join(kept) or None


def _scoped_cookie(value: str) -> str | None:
    """A Set-Cookie from the launcher, kept only when it is one the workbench may set, and pinned to this app's path."""
    head, *attrs = [p.strip() for p in value.split(";")]
    if not _RESPONSE_COOKIE.match(head):
        return None
    kept = [a for a in attrs if a and a.split("=", 1)[0].strip().lower() not in ("path", "domain")]
    return "; ".join([head, *kept, f"Path={PREFIX}/"])


def _problem(status: int, text: str) -> web.Response:
    return web.Response(
        status=status,
        text=text,
        content_type="text/plain",
        headers={
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "X-Frame-Options": "SAMEORIGIN",
            "Content-Security-Policy": "frame-ancestors 'self'",
        },
    )


def _is_document(path: str) -> bool:
    return bool(re.match(r"^/vsc-[A-Za-z0-9_-]+/?$", path))


def _public_location(value: str) -> str:
    """A Location that names the launcher itself, as the path the browser reaches the same thing by.

    The workbench builds its redirects from the address it was told, so they are usually already
    the browser's own. One that names the launcher (127.0.0.1 or localhost) is turned into a
    path under this app's prefix, so the browser stays on the dashboard's origin.
    """
    split = urlsplit(value)
    if split.scheme in ("http", "https") and split.hostname in ("127.0.0.1", "localhost", "::1"):
        path = split.path or "/"
        if path == MINT_PATH or _KEY_PATH.match(path):
            path = PREFIX + path
        return path + (f"?{split.query}" if split.query else "")
    return value


# --------------------------------------------------------------------------- the handler


def _is_owner_session(request: web.Request) -> bool:
    """Whether the request is the machine owner's own dashboard session.

    Kiro Crew's own owner predicate decides (source_providers.is_host_owner_dashboard_request):
    the configured owner id, or the local bootstrap subject when none is configured. An app's
    token, the gateway's internal secret, a Shared Crew teammate and every other dashboard
    session are refused, including a messaging allowlist link, which holds the same empty app
    claim as the owner. A predicate that cannot be imported or that raises also refuses. VS
    Code includes a terminal that runs as the owner, so this route is the owner's alone.
    """
    if request.get("is_dashboard_user") is not True or request.get("app") or request.get("internal_auth") is True:
        return False
    try:
        from kiro_crew.dashboard.handlers import source_providers  # noqa: PLC0415 - private to Kiro Crew
    except ImportError:
        return False
    check = getattr(source_providers, "is_host_owner_dashboard_request", None)
    if check is None:
        return False
    try:
        return check(request) is True
    except Exception:  # noqa: BLE001 - cannot tell who this is: refuse
        return False


def _make_handler() -> Any:
    async def handle(request: web.Request, ctx: Any) -> web.StreamResponse:
        log = _log(ctx)
        if _state.stopping:
            return _problem(503, "VS Code is stopping")
        if not _is_owner_session(request):
            return _problem(403, "not available to this credential")
        # A dashboard credential in the address would be passed to the launcher and to VS Code unchanged.
        if "token" in request.query:
            return _problem(400, "a dashboard credential in the address is not passed on")
        target = _safe_target(request)
        if target is None:
            return _problem(404, "not found")
        path = target.partition("?")[0]
        websocket = request.headers.get("Upgrade", "").lower() == "websocket"
        changes = request.method not in ("GET", "HEAD", "OPTIONS")
        public, source = _public_origin(request)
        # A WebSocket or a POST must carry the dashboard's own Origin header itself (a Referer or a
        # query value says nothing about which page made the request). The workbench document needs
        # the address to connect back to. Other GETs (files) do not care.
        if (websocket or changes) and source != "origin":
            return _problem(403, "origin not allowed")
        if _is_document(path) and not public:
            return _problem(421, "the dashboard's address is not known; open VS Code from the dashboard's own page")
        port = _frame_port(ctx)
        if not port:
            return _problem(502, "VS Code is not running")
        headers = {
            name: value
            for name, value in ((n, request.headers.get(n)) for n in _REQUEST_HEADERS)
            if value is not None
        }
        headers["Host"] = f"127.0.0.1:{port}"
        headers["X-Vscp-Relay"] = "1"
        if public:
            headers["X-Vscp-Public-Origin"] = public
        cookie = _cookie_header(request)
        if cookie:
            headers["Cookie"] = cookie
        origin = f"http://127.0.0.1:{port}" if request.headers.get("Origin") else None
        if origin:
            headers["Origin"] = origin
        try:
            if websocket:
                return await _relay_websocket(request, _launcher_url("ws", port, target), headers, origin, log)
            return await _relay_http(request, _launcher_url("http", port, target), headers, log)
        except (aiohttp.ClientConnectionError, asyncio.TimeoutError, OSError) as exc:
            # The launcher may have moved to another frame port: read the file once more next time.
            _state.port_read_at = 0.0
            # The exception text is not logged: aiohttp's timeout message carries the full URL, and the URL carries the workbench key.
            log.warning("vscode-pane relay: the launcher did not answer (%s) for %s", type(exc).__name__, _mask(path))
            return _problem(502, "VS Code is not answering")

    return handle


def _launcher_url(scheme: str, port: int, target: str) -> URL:
    """The launcher's address for a path and query exactly as the browser sent them (no encoding changed)."""
    return URL(f"{scheme}://127.0.0.1:{port}{target}", encoded=True)


async def _relay_http(request: web.Request, url: URL, headers: dict[str, str], log: logging.Logger) -> web.StreamResponse:
    body = await request.read() if request.method not in ("GET", "HEAD") else None
    try:
        return await _relay_http_once(request, url, headers, body)
    except (aiohttp.ServerDisconnectedError, aiohttp.ClientOSError) as exc:
        # A connection that was closed while it sat idle is found out on its first use. Nothing has been
        # sent to the browser yet, and a read has no effect to repeat, so a read is asked once more.
        if request.method != "GET" or request.get("vscp_started"):
            raise
        log.debug("vscode-pane relay: asking again after %s", type(exc).__name__)
        return await _relay_http_once(request, url, headers, body)


async def _relay_http_once(request: web.Request, url: URL, headers: dict[str, str], body: bytes | None) -> web.StreamResponse:
    async with _session().request(request.method, url, headers=headers, data=body, allow_redirects=False) as up:
        resp = web.StreamResponse(status=up.status, reason=up.reason)
        for name, value in up.headers.items():
            lower = name.lower()
            if lower in _DROP_RESPONSE:
                continue
            if lower == "set-cookie":
                scoped = _scoped_cookie(value)
                if scoped:
                    resp.headers.add("Set-Cookie", scoped)
                continue
            if lower == "location":
                value = _public_location(value)
            resp.headers.add(name, value)
        # Only the dashboard may frame this, whatever the workbench's own policy says. A second
        # policy header adds to the workbench's own: every policy has to pass.
        resp.headers.add("Content-Security-Policy", "frame-ancestors 'self'")
        resp.headers["X-Frame-Options"] = "SAMEORIGIN"
        resp.headers.setdefault("X-Content-Type-Options", "nosniff")
        length = up.headers.get("Content-Length")
        if length is not None and "Transfer-Encoding" not in up.headers and length.isdigit():
            resp.content_length = int(length)
        else:
            resp.enable_chunked_encoding()
        await resp.prepare(request)
        request["vscp_started"] = True  # from here a retry would repeat what the browser has seen
        try:
            async for chunk in up.content.iter_chunked(64 * 1024):
                await resp.write(chunk)
            await resp.write_eof()
        except (ConnectionResetError, aiohttp.ClientError, asyncio.TimeoutError):
            # The browser went away, or the launcher did, part way. The status line is out, so there is no
            # other answer to give: end the connection and let the browser see a truncated response.
            if request.transport is not None:
                request.transport.close()
        return resp


async def _relay_websocket(
    request: web.Request, url: URL, headers: dict[str, str], origin: str | None, log: logging.Logger
) -> web.StreamResponse:
    protocols = [p.strip() for p in request.headers.get("Sec-WebSocket-Protocol", "").split(",") if p.strip()]
    ws_headers = {k: v for k, v in headers.items() if k.lower() not in ("origin", "accept-encoding", "content-type")}
    # Only a request that is a WebSocket handshake is dialled upstream. Any other is refused here.
    if not web.WebSocketResponse(protocols=protocols).can_prepare(request).ok:
        return _problem(400, "not a WebSocket handshake")
    try:
        up = await _session().ws_connect(
            url,
            headers=ws_headers,
            origin=origin,
            protocols=protocols,
            max_msg_size=0,
            compress=0,
            autoping=True,
            heartbeat=None,
        )
    except aiohttp.WSServerHandshakeError as exc:
        return _problem(502 if exc.status < 400 else exc.status, "VS Code refused the connection")
    ws = web.WebSocketResponse(protocols=[up.protocol] if up.protocol else (), max_msg_size=0, compress=False, autoping=True)
    try:
        await ws.prepare(request)
    except BaseException:
        # The launcher already accepted our side, so close it before the failure carries on.
        await up.close()
        raise
    _state.sockets.add(ws)

    async def pump(src: Any, dst: Any) -> None:
        async for message in src:
            if message.type == aiohttp.WSMsgType.TEXT:
                await dst.send_str(message.data)
            elif message.type == aiohttp.WSMsgType.BINARY:
                await dst.send_bytes(message.data)
            else:
                break

    def close_code(code: Any) -> int:
        return code if isinstance(code, int) and 1000 <= code <= 4999 and code not in (1004, 1005, 1006, 1015) else 1000

    tasks = [asyncio.ensure_future(pump(ws, up)), asyncio.ensure_future(pump(up, ws))]
    try:
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        _state.sockets.discard(ws)
        await asyncio.gather(ws.close(code=close_code(up.close_code)), up.close(code=close_code(ws.close_code)), return_exceptions=True)
    return ws
