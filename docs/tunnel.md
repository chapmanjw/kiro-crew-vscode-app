# VS Code through a tunnel of your own

A dashboard reached at an https address, such as the address of a tunnel in front
of Kiro Crew, has no route to VS Code. The workbench is served from a port on the
machine that runs Kiro Crew, and a browser somewhere else cannot reach that port.
Since 0.7.2 the app can show VS Code through a second https tunnel that you run
for it. The pane walks you through the setup, checks each step, and then works the
way it does over a port forward: files open at a line, the bridge reports the active
editor, secrets persist, and the Kiro Crew tab draws the chat.

Since 0.7.3 the app asks the gateway to carry VS Code through the dashboard's own address
first (see [VS Code through the dashboard's own address](relay.md)), and that needs no
second tunnel. Set up a tunnel of your own only when this Kiro Crew does not load the app's
gateway route. The pane offers it then.

A port forward (`ssh -L`, see [Using the app on a Remote Crew](remote-crew.md)) is
still the simpler and safer choice. Use a tunnel when you cannot forward a port
from the machine you are on.

## Read this first

Whoever the tunnel admits gets VS Code, and VS Code includes a terminal that runs as
you on the machine that hosts Kiro Crew. The app cannot check who your tunnel
admits. Configure the tunnel to sign people in and to admit only you. Do not give it
an address that is open to anyone who has the link.

What the app does to limit the damage:

- Nothing listens until you ask. **Set up a tunnel** opens one port, on `127.0.0.1`
  only.
- The port serves nothing until you save the tunnel's address. After that it refuses traffic whose Host,
  X-Forwarded-Host or Origin names another address (see "Requests the port accepts"). A tunnel that sends
  a loopback Host and neither of the other two passes that check, so stop a tunnel you no longer use;
  replacing its address here does not stop it.
- The workbench sits under a random key in the path (`/vsc-<key>/`), as it does on
  the other routes, so a request that does not know the key reaches nothing.
- The tunnel's responses can be framed only by the dashboard pages you used to save
  the address.

## Requirements

- A Kiro Crew that lets an app list the sites its page may frame (`ui.frameSources`
  in `app.json`). This was written against Kiro Crew 0.13.1.2.
- The dashboard at an https address. A dashboard at `http://localhost:<port>` already
  has a route and does not need this.
- A tunnel service that gives a local port an https address on the standard port,
  signs the viewer in, passes WebSockets, and leaves the browser's `Origin` header
  alone. Any service that does this will do; the app does not depend on one.

## Set up

1. Open **Code** at the https address. The pane says "VS Code cannot load at this
   address". Choose **Set up a tunnel**.
2. The pane shows `http://127.0.0.1:<port>`. Start a tunnel on the machine that runs
   Kiro Crew that forwards an https address to that port, and keep it running. Sign-in
   and access control are the tunnel's job, so admit only yourself.
3. Enter the address the tunnel serves, for example `https://vscode.example.com`, and
   choose **Save address**. A pasted path or `:443` is dropped. The app refuses
   `http`, other ports, IP addresses, wildcards, `localhost` names and shared
   suffixes such as `github.io`, because Kiro Crew would refuse them too, with a
   reason next to the field.
4. The pane runs three checks, in order, and stops at the first that fails.

| Check | What it tests | If it fails |
|---|---|---|
| The tunnel answers | An image from the tunnel loads, so the tunnel is up, points at the port. It does not show that the tunnel signed you in. | **Open the tunnel in a tab** opens the tunnel in a browser tab so you can sign in, because a sign-in page cannot appear inside a frame. Then **Check again**. If something reached the port and was refused, the pane says which header differed (Host, X-Forwarded-Host or Origin). |
| Kiro Crew allows this address | A hidden frame of the tunnel loads, so this dashboard's policy lists the address. | Approve the address on the app's page (below), then **Reload this page**. |
| VS Code loads through the tunnel | The same hidden frame reports that this launcher run answered. | **Reload this page**, or **Open VS Code in a tab**. |

When all three hold, VS Code loads in the pane from the tunnel's address.

## Kiro Crew's approval

Kiro Crew lets a dashboard page frame an https site only when an enabled app lists
the site under `ui.frameSources` in its `app.json` and you have approved it. The
address is yours, so the shared `app.json` cannot name it. The launcher adds it to
the installed copy of its own `app.json`:

- Only an installed copy is edited, one that has the `installed.json` Kiro Crew keeps
  beside it. A checkout of the repository or a test tree is never edited, and the pane
  then tells you which line to add yourself.
- Only this app's own entry is touched, the file is replaced atomically, and the change
  is logged in `data/logs/launcher.log`. Every other key stays where it was.
- Kiro Crew reads the file again on its next pass, within about 15 seconds. It holds
  the address back until you approve it. Open the app in Apps and approve it in the
  section for embedded sites on the app's page. Then reload the dashboard page, because
  the policy is fixed when a page loads.
- An Update replaces `app.json`, which drops the line and your approval with it. The
  launcher writes the line again when it starts, and you approve it again.
- **Turn the tunnel off** and a changed address both take the old line out.

## Daily use

While a tunnel is saved, the menu (the dots in the toolbar) shows whether VS Code is
loading through it. It also offers **Open VS Code in its own tab**, which opens the
workbench from the tunnel in a browser tab of its own, and **Turn the tunnel off**, which
closes the port, forgets the address and the dashboard pages, removes the line the app
added, and returns the pane to the "cannot load" notice.

While VS Code is shown from the tunnel, the pane asks the tunnel every 45 seconds
whether it still answers. After two misses in a row a note appears with **Open the
tunnel in a tab** and **Reload this page**. A tunnel whose sign-in ended needs the
sign-in in a tab, and the note goes away by itself once the tunnel answers again. VS Code
keeps running in the pane meanwhile.

The port is kept in `data/state/tunnel.json`, with the address, the dashboard pages'
addresses, and the address last written to `app.json`. Nothing in it is secret. After a restart or an Update the launcher
opens the same port when it is free, so the tunnel keeps pointing at it. When the port
is taken the launcher takes another one and the pane shows the new number.

## Requests the port accepts

Everything that arrives on the port is tunnel traffic. The launcher checks each request
before it reads anything else:

- With no address saved, it answers 503.
- The `Host` header is a loopback name on this port (the tunnel rewrites it to
  `localhost:<port>`) or the saved address itself, else 421.
- `X-Forwarded-Host`, when the tunnel sends it, is the saved address, else 421.
- `Origin`, when the browser sends one, is the saved address, else 403. A WebSocket
  upgrade and any request that changes something must send it.

Past that, the port serves what the app's web origin serves on a Remote Crew: the
workbench under its key, the secret-storage mint route, the chat overlay's script, and
the Kiro Crew chat for a browser that holds the `vscp-viewer` cookie. It adds three pages
under the key for the checks above. The launcher tells the VS Code server that the
saved address is the host the browser used, so the workbench connects its WebSocket back
through the tunnel and not to the loopback name the tunnel dialled. Its replies carry
`Content-Security-Policy: frame-ancestors <the dashboard pages that were used>`, or
`'none'` before there is one, and at most four dashboard addresses are kept.

## Limits

- Webviews (the Markdown preview, extension webviews) take VS Code's default endpoint,
  `https://*.vscode-cdn.net`, so they need internet access, as on a Remote Crew. The
  Kiro Crew tab is drawn by the same overlay as there.
- The tunnel's own sign-in cookie has to reach the frame. A browser that blocks
  third-party cookies drops it when the dashboard and the tunnel are on different sites
  (different registrable domains), and the first check then fails however often you sign
  in. Two names under one domain are the same site and work. The app's own cookies are
  partitioned and are not affected.
- A dashboard at a plain `http` address that is not a loopback name cannot frame the
  tunnel, because only https pages are recorded as allowed to. The pane says so and
  offers **Open VS Code in its own tab**.
- One tunnel address per app. A second address replaces the first.
- Sign-in cannot happen inside the frame, so a tunnel whose sign-in page refuses to be
  framed needs the tab step above, once, and again when its session ends.
- The route has been exercised with `scripts/tunnel-smoke.mjs`, which stands a small
  tunnel service and a dashboard with a gateway-like policy in front of the real launcher
  and a real VS Code server. It has not been run against a live tunnel service or a live
  Kiro Crew approval screen, so how a particular service treats `Host`, `Origin` and
  WebSockets, and the exact wording of Kiro Crew's approval page, can differ.
- If the pane says nothing answered although the tunnel is up, `data/logs/launcher.log`
  has a line starting `refused tunnel request` or `refused tunnel WebSocket` with the
  headers that were refused.
