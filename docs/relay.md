# VS Code through the dashboard's own address

A dashboard reached at a tunnel's https address, or at any address that is not a local
port, cannot reach the port that serves VS Code on the machine that runs Kiro Crew.
Since 0.7.3 the app asks the Kiro Crew gateway to carry VS Code. The workbench loads from
the dashboard's own address, under `/api/apps/vscode-pane/`, and travels the way the
dashboard does, through its tunnel or its forward. There is no second tunnel, address
or approval screen to set up.

## What you do

1. Update the app (in the App Store, or **Update** for an app installed from a local path).
2. Approve the trust prompt. The route is a short Python module that Kiro Crew loads into
   the gateway, and Kiro Crew asks before it runs an app's code in its own process.
   Disable and enable alone reuses the installed copy, so use Update after a source change.
   Kiro Crew loads an app's routes when the app is enabled. If the pane still reports no route
   after you approved, turn the app off and on once.
3. Open **Code** at the dashboard's address. The pane says "Finding a route to VS Code..."
   while it checks the route, then shows VS Code. When the route is not available the pane
   says why (see "When the route is not used") and still offers the port forward and the
   tunnel of your own described in [Using the app on a Remote Crew](remote-crew.md) and
   [VS Code through a tunnel of your own](tunnel.md).

## How it works

```
browser --- the dashboard's own address (a tunnel, a forward) ---> Kiro Crew gateway
              GET, POST, WebSocket  /api/apps/vscode-pane/vsc-<key>/...
gateway: signs the browser in, then calls backend/gateway_relay.py
              http://127.0.0.1:<frame port>/vsc-<key>/...      (the launcher)
launcher: the workbench and its WebSocket, as for any other route
```

- `app.json` names the module under `backend.hooks` (`routes` and `on_shutdown`). The
  gateway imports `backend/gateway_relay.py` when the app is enabled and trusted, and asks
  it for routes. The gateway's route table matches one path segment for each `{name}`, so the
  module registers GET and POST at 1 to 24 segments, with and without a trailing slash (96
  routes). VS Code's deepest files sit about 14 segments below the key.
- The module relays `/vsc-<key>/...`, the secret-storage mint route `/_vscode-cli/mint-key`, and the
  launcher's keyless probe `/_vscp-relay-probe`, and answers 404 to every other path.
- It talks only to the launcher's frame port on `127.0.0.1`. It reads the port from
  `data/state/frame.json`, which the launcher writes, again every two seconds and after a
  failed connection. It never takes a host or a port from a request.
- The launcher knows a relayed request by two headers that the module adds:
  `X-Vscp-Relay: 1`, and `X-Vscp-Public-Origin: <dashboard origin>` when the module knows
  it. The browser never sends them, because the module drops every request header it does not
  name. They change how the workbench is presented and never who may use it.
- A relayed workbench page is served as on the app's web origin: one origin with the dashboard,
  no per-webview `<uuid>.localhost` names, and the chat drawn over the Kiro Crew tab by the
  overlay. The launcher tells the VS Code server the address, scheme and path prefix the
  browser used (`X-Forwarded-Host`, `X-Forwarded-Proto`, `X-Forwarded-Prefix`), so the workbench
  connects its WebSocket and loads its files back through the gateway. Its cookies are pinned to
  `/api/apps/vscode-pane/`.
- The pane frames `<dashboard origin>/api/apps/vscode-pane/vsc-<key>/?folder=...&vscpTab=...&vscpOrigin=<dashboard origin>`.
  `vscpOrigin` is how a page opened without a Referer tells the module which dashboard
  address the browser used.
- The Kiro Crew tab is the dashboard's own `/embed/...` page, framed by the overlay in the
  workbench page. The browser has the dashboard's session already, so the launcher's own
  sign-in of the tab is skipped and `GET /vsc-<key>/_vscp-kc/state` reports `connected: true`.

## Which route the page uses

The page chooses once for each launcher run, in this order:

1. The frame port, when the page's hidden probe frame gets an answer from `127.0.0.1:<frame port>`
   (the desktop app, or a browser on the machine that runs Kiro Crew).
2. The app's web origin, for a page at `http://localhost`, `127.0.0.1`, `[::1]` or
   `<name>.localhost` (a Remote Crew through a local forward).
3. The gateway route, for every other address. The page loads
   `/api/apps/vscode-pane/_vscp-relay-probe` and uses the route when this launcher
   run's id comes back.
4. A tunnel of your own, when one is saved and the gateway route did not work.
5. The notice "VS Code cannot load at this address", with the port forward and the reason
   the gateway route was not used.

## What the module does and does not do

- It relays only for the machine owner's own dashboard session, as Kiro Crew's own owner predicate decides.
  A request made with an app's token, the gateway's internal secret, a Shared Crew teammate's session, or
  any other dashboard session (a messaging allowlist link, for example) is refused (403). VS Code includes
  a terminal, and Kiro Crew keeps its own Terminal from teammates. A dashboard credential in the address
  (`?token=`) is refused (400), so it never reaches the launcher.
- It passes a fixed list of request headers (content negotiation, conditional and range
  requests, `Sec-Fetch-*`, `User-Agent`) and two cookies (`vscode-cli-secret-half` and
  `vscp-viewer`). The dashboard's session cookie, `Authorization`, every `X-KiroCrew-*` header
  and every forwarding header stop at the gateway.
- It lets the launcher set only VS Code's own cookies and the viewer cookie, and rewrites
  each to `Path=/api/apps/vscode-pane/` without a `Domain`.
- It takes the dashboard's address from the request's `Origin`, then its `Referer`, then the
  `vscpOrigin` query value, and accepts it only when it is an origin the gateway allows
  (`allowed_origins`, then the gateway's own origin check). The first source that names an origin
  decides, and a later source does not replace a refused one. A WebSocket or a POST must carry that
  `Origin` header itself. The workbench's own page needs the address and is answered 421 without it.
- It rewrites `Origin` to the launcher's own origin for the launcher, because that is the
  origin the launcher's WebSocket and mint rules accept.
- It sets `X-Frame-Options: SAMEORIGIN` and `Content-Security-Policy: frame-ancestors 'self'` on
  every answer, because a streamed response leaves before the gateway's own header middleware runs and
  the gateway's default policy would stop the workbench from running.
- It never follows a redirect, turns a `Location` that names the launcher into the dashboard's path to
  the same thing, and passes the body as the launcher sent it, compressed or not, sized or chunked.
- It asks a GET again when a pooled connection was closed under it. aiohttp's own retry for an
  idempotent request also applies. It never repeats a POST.
- It opens no listener and starts no process, dials only `127.0.0.1`, and imports the standard library,
  aiohttp and yarl. At request time it also asks two of Kiro Crew's own functions, the owner predicate
  (`kiro_crew.dashboard.handlers.source_providers`) and the origin check (`kiro_crew.dashboard.origin`), and
  it refuses a request when the owner predicate cannot answer. `test/relay.test.mjs` checks that on the source.

## When the route is not used

The pane names the first of these that applies, under the port forward steps:

| The check found | What it means | What to do |
|---|---|---|
| The gateway has no route for VS Code (404) | The app's module is not loaded: the app is not enabled or trusted, or this Kiro Crew does not load app routes. Kiro Crew loads an app's routes when the app is enabled, and does not look again when a trust grant is added later | Update the app, approve its trust prompt, then **Check again**. If there is still no route, turn the app off and on once |
| The gateway refused it (401 or 403) | The browser is signed out, or the credential is not this machine owner's dashboard session (an app's token, a Shared Crew teammate, a messaging allowlist link) | If you are the owner, sign in to the dashboard again, then **Check again**. Teammates and other users cannot use this route |
| The gateway has the route and VS Code does not answer behind it (502 or 503) | The launcher is starting or has stopped | **Check again** in a moment |
| The route answered for an older run | The launcher restarted since the check began | **Check again** |
| The route did not answer | Nothing came back through the dashboard's address | Check the connection, then **Check again** |
| The route answered with something else | An unexpected status | `data/logs/launcher.log` and the gateway log |

The module's own answers, which a browser tab opened by hand can show, are 400 (a dashboard credential in
the address, or a WebSocket request that is not a handshake), 403 (a credential other than the machine
owner's dashboard session, or a missing or unaccepted `Origin`), 404 (not a workbench path), 421 ("the
dashboard's address is not known": the page was opened outside the dashboard, or the dashboard's address
is not one Kiro Crew allows), 502 ("VS Code is not running" when `frame.json` has no port, "VS Code is not
answering" when the port does not answer), and 503 ("VS Code is stopping" while the gateway unloads the module).

## What it trades

- The workbench shares the dashboard's origin. On the other routes the workbench has an origin of its
  own, so script in it cannot call the dashboard's API with your session. Here it can, and the browser
  storage is shared as well. VS Code's server and extensions already run as you on this machine, so the
  practical gain for script that gets into the page is small. The change is that the browser no longer
  keeps the two apart.
- The machine owner's dashboard session gets VS Code, and VS Code includes a terminal that runs as you on the
  machine that hosts Kiro Crew. The route refuses an app's token, the gateway's internal secret and a Shared
  Crew teammate, a messaging allowlist link, or any other session that is not the owner's, as Kiro Crew's own
  owner predicate decides. Beyond that the gateway's sign-in and the key in the path are the whole gate. Admit only
  people you would give that terminal to.
- Python from the app runs inside the gateway process, with its permissions. The module is the one file
  `backend/gateway_relay.py`. Read it before you approve the trust prompt.
- The module trusts whatever listens on the port named in `data/state/frame.json`. The file keeps that port
  while the launcher is stopped, so on a machine shared with other accounts, a process of another account
  that takes the port in the meantime receives the workbench's cookies and answers under the dashboard's
  address. Kiro Crew's own app proxy trusts its apps' ports the same way. The relay does not check the
  listener's identity.
- An Update replaces the module, and Kiro Crew asks for trust again.
- It needs a Kiro Crew that loads app route modules (`backend.hooks.routes`). This was written against
  Kiro Crew 0.15.0.2 and has run in 0.15.0.4. An older one ignores the `hooks` entry in `app.json`, and
  the pane then says the gateway has no route.
- The workbench's key is part of every path it is served under, and Kiro Crew writes each routed path to
  its security event log (`security_events.jsonl`). Kiro Crew agents can read that log, and the frame port
  is in `data/state/frame.json`. With both, a process on this machine can open the workbench and its terminal
  without a dashboard sign-in or a Kiro Crew approval, until the launcher next restarts. The probe no longer
  carries the key, but routed workbench paths do. This is open; `docs/known-limits.md` lists it.
- The gateway's separate entry port, which a reverse proxy can use and which serves the Crew API
  alone, does not carry the route. A dashboard reached that way has to use a port forward or a tunnel
  of your own.

## Tests

- `test/relay.test.mjs` and `test/relay-ui.test.mjs` cover the rules: the claim headers, the address
  check, the forwarded headers, the cookie paths, the page's URLs and verdicts, and what the module may
  import and dial.
- `test/relay-e2e.test.mjs` runs the real launcher against a stand-in server build with the module's two
  headers written by hand.
- `test/relay-gateway.test.mjs` runs `backend/gateway_relay.py` in a stand-in for the gateway
  (`scripts/lib/relay-gateway.py`) in front of a stub launcher: headers and cookies in and out,
  paths, the address rules, redirects, big and compressed bodies, ranges, POST, WebSockets, failures and
  recovery, and shutdown. It needs Python with aiohttp (`RELAY_PYTHON`, and `RELAY_PYTHONPATH` for its
  packages). With the Python of a Kiro Crew runtime the stand-in uses Kiro Crew's own route registry,
  with another it uses a copy of that registry's rules. Without Python the tests are skipped.
- `scripts/relay-smoke.mjs` runs the whole path in headless Chrome: the real launcher and VS Code
  server, the route module in the stand-in gateway, and a stand-in tunnel service that gives the dashboard
  an https name, rewrites `Host` and sends nothing about the name the browser used.

## Checked so far

The tests and `scripts/relay-smoke.mjs` run the route against Kiro Crew's own route registry (0.15.0.2
and 0.15.0.4) and stand-ins for the rest of the gateway. On 2026-12-11 it also ran in a live Kiro Crew
0.15.0.4 behind a tunnel. The workbench loaded from the tunnel's address, the Explorer listed the
machine's files, which needs the WebSocket, and the Kiro Crew tab showed the session list. That covers
the gateway's middleware chain, a WebSocket upgrade through the catch-all route, the tunnel's address
being accepted as the dashboard's origin, the tunnel's handling of `Upgrade`, `Origin` and `Host`, and the
gateway loading the module after an Update. It did not show a file opened at a line from Kiro Crew or a
secret that survives a reload, which only the stand-in run has covered. That live run came before the owner check was added. The owner check has run
only in the stand-in gateway, where Kiro Crew's own owner predicate decides, and not in a live dashboard.
