// The gateway route (backend/gateway_relay.py), as the launcher sees it.
//
// A dashboard that is not on this machine reaches the workbench through the dashboard
// itself: the app's route module, loaded into the Kiro Crew gateway, relays requests under
// /api/apps/<app>/ to the frame port. Such a request carries two headers of the relay's own:
//
//   X-Vscp-Relay: 1                    this came through the gateway route
//   X-Vscp-Public-Origin: <origin>     the dashboard origin the browser used (when known)
//
// The browser never sends them (the route module drops every header it does not name), and
// a page cannot add a header like these to a request to this port, so a request that has
// them came from a process on this machine. That is the trust the frame port already
// has: whoever can reach it and knows the key path gets the workbench, and the workbench
// asks the browser for nothing but the key.
//
// What the claim changes is how the workbench presents itself, never who may use it. It is
// served as one origin with the dashboard (no per-webview names, the chat drawn over the
// Kiro Crew tab by the overlay), it is told the address and path prefix the browser used
// so its WebSocket and files come back through the gateway, and its cookies are pinned to
// the app's path.

export const RELAY_HEADER = 'x-vscp-relay';
export const PUBLIC_ORIGIN_HEADER = 'x-vscp-public-origin';

const HOST_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*|\[[0-9a-f:]+\])$/;

/**
 * `{origin, host, proto}` for the dashboard origin the route reports (`https://host`,
 * `http://localhost:5476`), or null for anything else. `host` carries the port when
 * there is one, which is what the workbench connects back to.
 */
export function parsePublicOrigin(value) {
  if (typeof value !== 'string' || value.length > 300) return null;
  const m = /^(https?):\/\/([^/?#@\\\s]+)$/i.exec(value.trim());
  if (!m) return null;
  const proto = m[1].toLowerCase();
  const authority = m[2].toLowerCase();
  const p = /^(.*?)(?::(\d{1,5}))?$/.exec(authority);
  const name = p[1];
  const port = p[2] ? Number(p[2]) : 0;
  if (!HOST_RE.test(name) || port > 65535) return null;
  const standard = proto === 'https' ? 443 : 80;
  const host = port && port !== standard ? `${name}:${port}` : name;
  return { origin: `${proto}://${host}`, host, proto };
}

/**
 * What a request to the frame port says about itself: null when it is not a relayed
 * request, else `{prefix, origin, host, proto}`. `prefix` is where the gateway mounts the
 * app's routes (`/api/apps/<app>`), which the workbench's paths sit under for the browser.
 * `origin`, `host` and `proto` are null when the route did not know the dashboard's address.
 */
export function relayClaim(headers, appName) {
  if (!headers || headers[RELAY_HEADER] !== '1') return null;
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(String(appName || ''))) return null;
  const known = parsePublicOrigin(headers[PUBLIC_ORIGIN_HEADER]);
  return { prefix: `/api/apps/${appName}`, origin: known ? known.origin : null, host: known ? known.host : null, proto: known ? known.proto : null };
}
