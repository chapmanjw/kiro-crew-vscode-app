#!/usr/bin/env python3
"""A stand-in for the part of the Kiro Crew gateway that backend/gateway_relay.py runs in.

For test/relay-gateway.test.mjs and scripts/relay-smoke.mjs. It is an aiohttp application on
127.0.0.1 with what the relay depends on from the gateway:

  * a catch-all at /api/apps/{app_name}/{path:.*} that dispatches to the app's routes
    through Kiro Crew's own RouteRegistry (single-segment `{name}` patterns, the handler
    called as handler(request, ctx)) when the gateway's Python is the one running this,
    and through a small copy of its matching rules when it is not;
  * a sign-in: /api/ paths answer 401 unless the request carries the cookie given with
    --auth-cookie, and a request that passes is the machine owner's: request["app"] == "",
    request["is_dashboard_user"] == True and request["user"] is the owner's subject, as the
    gateway's token middleware sets them, on an app whose state is the dashboard's own
    (app["state"], which Kiro Crew's owner check reads);
  * with --test-principals, a test header that changes those claims one at a time (see
    make_app); the owner check is Kiro Crew's own predicate, or a stand-in where the Kiro
    Crew package is absent (see install_owner_shim);
  * a CSRF rule for POST and other changes (Origin must be an allowed origin);
  * app["allowed_origins"], the set the gateway's origin checks read (--allowed-origin);
  * the gateway's header defaults, applied when a response is prepared, so a response that
    leaves a header unset gets the dashboard's own policy. A workbench under that policy
    would not run, which is what the relay's explicit headers have to prevent.

It prints one JSON line, {"event": "listening", "port": N, "registry": "real"|"copy"}, and
serves until it is stopped. It never touches the real Kiro Crew home: KIROCREW_HOME is set to
a scratch folder before Kiro Crew is imported.

The registry matching rules here restate kiro_crew/apps/route_registry.py, and the owner
stand-in (install_owner_shim) is installed only where the Kiro Crew package cannot be imported.
"""

from __future__ import annotations

import argparse
import asyncio
import importlib
import importlib.util
import json
import os
import re
import signal
import sys
import tempfile
import types
from pathlib import Path

from aiohttp import web

# Kiro Crew writes audit rows under its home when it is imported: never the real one.
if not os.environ.get("KIROCREW_HOME"):
    os.environ["KIROCREW_HOME"] = tempfile.mkdtemp(prefix="relay-gateway-home-")
sys.dont_write_bytecode = True

#: The gateway's default response policy, as much of it as matters here.
DEFAULT_CSP = "default-src 'self'; script-src 'self' 'unsafe-inline' https://esm.sh; object-src 'none'; frame-ancestors 'self'"
DEFAULT_HEADERS = {
    "Content-Security-Policy": DEFAULT_CSP,
    "X-Frame-Options": "DENY",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
}

_PARAM_RE = re.compile(r"\{([a-zA-Z_][a-zA-Z0-9_]*)\}")


class CopyRegistry:
    """The gateway's route table rules (apps/route_registry.py), for a Python that does not have Kiro Crew."""

    def __init__(self, app: web.Application) -> None:
        self._app = app
        self._routes: dict[str, list] = {}
        self._contexts: dict[str, object] = {}

    def ensure_catch_all(self) -> None:
        self._app.router.add_route("*", "/api/apps/{app_name}/{path:.*}", self.dispatch)

    async def register_app_routes(self, app_name: str, app_dir: Path, hook_path: str, ctx: object) -> list[str]:
        module_name, _, func = hook_path.rpartition(":")
        file = app_dir / (module_name.replace(".", "/") + ".py")
        spec = importlib.util.spec_from_file_location(f"_copy_app_{app_name}_{module_name}", file)
        module = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = module
        spec.loader.exec_module(module)
        routes = []
        for route in getattr(module, func)(ctx):
            path = route.path if route.path.startswith("/") else "/" + route.path
            has_params = bool(_PARAM_RE.search(path))
            pattern = None
            if has_params:
                parts, last = [], 0
                for m in _PARAM_RE.finditer(path):
                    parts.append(re.escape(path[last : m.start()]))
                    parts.append(r"([^/]+)")
                    last = m.end()
                parts.append(re.escape(path[last:]))
                pattern = re.compile("^" + "".join(parts) + "$")
            routes.append((route.method.upper(), path, route.handler, has_params, pattern))
        self.ensure_catch_all()
        self._routes[app_name] = routes
        self._contexts[app_name] = ctx
        return [f"{m} {p}" for m, p, *_ in routes]

    async def dispatch(self, request: web.Request) -> web.StreamResponse:
        app_name = request.match_info.get("app_name", "")
        path = "/" + request.match_info.get("path", "")
        for method, route_path, handler, has_params, pattern in self._routes.get(app_name, []):
            if method == request.method and (route_path == path if not has_params else bool(pattern.match(path))):
                return await handler(request, self._contexts[app_name])
        return web.json_response({"error": "not found"}, status=404)


def build_registry(app: web.Application, which: str):
    """`(registry, 'real'|'copy', ctx_factory)`."""
    if which in ("real", "auto"):
        try:
            from kiro_crew.apps import module_loader
            from kiro_crew.apps.context import AppContext
            from kiro_crew.apps.route_registry import RouteRegistry

            # This is a test stand-in with no trust store: the app counts as granted here.
            module_loader.app_execution_denied = lambda *a, **k: None
            return RouteRegistry(app), "real", lambda name, data_dir: AppContext(name=name, data_dir=data_dir)
        except Exception as exc:  # noqa: BLE001
            if which == "real":
                raise
            print(f"# Kiro Crew's route registry is not importable ({exc}); using a copy of its rules", file=sys.stderr)

    class Ctx:
        def __init__(self, name: str, data_dir: Path) -> None:
            self.name, self.data_dir = name, data_dir

    return CopyRegistry(app), "copy", lambda name, data_dir: Ctx(name, data_dir)


def install_owner_shim() -> None:
    """Keep the owner check the real one: Kiro Crew's own predicate, wherever Kiro Crew is importable.

    The relay imports kiro_crew.dashboard.handlers.source_providers at request time, and the tests and
    the smoke exercise that real predicate. Only where the Kiro Crew package cannot be imported at all
    are stand-in modules installed, with the same rule: the request's app claim is empty and its
    subject is the configured owner (the app state's owner_id), or a bootstrap subject when none is set.
    """
    try:
        from kiro_crew.dashboard.handlers import source_providers  # noqa: F401
        return
    except ImportError as exc:
        if exc.name not in ("kiro_crew", "kiro_crew.dashboard", "kiro_crew.dashboard.handlers", "kiro_crew.dashboard.handlers.source_providers"):
            raise
    for name in ("kiro_crew", "kiro_crew.dashboard", "kiro_crew.dashboard.handlers"):
        module = sys.modules.setdefault(name, types.ModuleType(name))
        module.__path__ = []
    source_providers = types.ModuleType("kiro_crew.dashboard.handlers.source_providers")

    def is_host_owner_dashboard_request(request):
        owner = str(getattr(request.app["state"], "owner_id", "") or "")
        caller = str(request.get("user") or "")
        if request.get("app") != "" or not caller:
            return False
        return caller == owner if owner else caller in ("local-app", "local-startup")

    source_providers.is_host_owner_dashboard_request = is_host_owner_dashboard_request
    sys.modules[source_providers.__name__] = source_providers
    sys.modules["kiro_crew.dashboard.handlers"].source_providers = source_providers


def make_app(args: argparse.Namespace) -> tuple[web.Application, str, object, object]:
    cookie_name, _, cookie_value = args.auth_cookie.partition("=")
    # The subject Kiro Crew mints for the machine owner when no owner id is configured (token_auth, tailnet_owner).
    owner_subject = "local-app"

    @web.middleware
    async def sign_in(request: web.Request, handler):
        if request.path.startswith("/api/"):
            if request.cookies.get(cookie_name) != cookie_value:
                return web.json_response({"error": "Token required"}, status=401)
            request["app"] = ""
            request["is_dashboard_user"] = True
            request["user"] = owner_subject
            # For the tests only: one claim changed at a time, so each half of the refusal is tested alone.
            principal = request.headers.get("x-test-principal") if args.test_principals else None
            if principal == "app":
                request["app"] = "some-other-app"  # the dashboard claim stays set
            elif principal == "non-dashboard":
                request["is_dashboard_user"] = False  # the app claim stays empty
            elif principal == "internal":
                request["internal_auth"] = True  # the dashboard claims stay set, so only the internal_auth clause refuses it
            elif principal == "claimless":
                del request["app"]
                del request["is_dashboard_user"]
            elif principal == "teammate":
                request["user"] = "ssm:invite-1"  # a Shared Crew guest's own subject
            elif principal == "allowlist":
                request["user"] = "telegram:12345"  # a messaging allowlist link: the same empty app claim, not the owner
            if request.method not in ("GET", "HEAD", "OPTIONS") and request.headers.get("Origin") not in request.app["allowed_origins"]:
                return web.Response(status=403, text="CSRF check failed: request origin not allowed.")
        return await handler(request)

    async def defaults(request: web.Request, response: web.StreamResponse) -> None:
        for name, value in DEFAULT_HEADERS.items():
            response.headers.setdefault(name, value)

    app = web.Application(middlewares=[sign_in])
    app["allowed_origins"] = set(args.allowed_origin)
    # The dashboard app's state, which Kiro Crew's owner check reads (kiro_crew/dashboard/server.py sets it).
    app["state"] = types.SimpleNamespace(owner_id="")
    app.on_response_prepare.append(defaults)
    registry, kind, make_ctx = build_registry(app, args.registry)
    return app, kind, registry, make_ctx


async def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--app-dir", required=True, help="the app's folder (holds backend/gateway_relay.py)")
    parser.add_argument("--data-dir", required=True, help="the app's data folder (holds state/frame.json)")
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--auth-cookie", default="harness_session=ok")
    parser.add_argument("--allowed-origin", action="append", default=[])
    parser.add_argument("--registry", choices=["auto", "real", "copy"], default="auto")
    parser.add_argument("--test-principals", action="store_true", help="let test headers stand in for other principals")
    args = parser.parse_args()
    install_owner_shim()

    app, kind, registry, make_ctx = make_app(args)
    ctx = make_ctx("vscode-pane", Path(args.data_dir))
    registered = await registry.register_app_routes("vscode-pane", Path(args.app_dir), "backend.gateway_relay:register_routes", ctx)

    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", args.port)
    await site.start()
    port = runner.addresses[0][1]
    print(json.dumps({"event": "listening", "port": port, "registry": kind, "routes": len(registered)}), flush=True)

    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, stop.set)
        except (NotImplementedError, RuntimeError):
            # Windows event loops take no signal handlers; a plain handler wakes this loop instead.
            signal.signal(sig, lambda *_: loop.call_soon_threadsafe(stop.set))
    await stop.wait()
    try:
        module = sys.modules.get("_kirocrew_app_vscode-pane.backend.gateway_relay") or next(
            (m for n, m in sys.modules.items() if n.endswith("backend.gateway_relay") or n.endswith("_backend.gateway_relay")), None
        )
        if module is not None and hasattr(module, "on_shutdown"):
            await module.on_shutdown(ctx)
    finally:
        await runner.cleanup()


if __name__ == "__main__":
    asyncio.run(main())
