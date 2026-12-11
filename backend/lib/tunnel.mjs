// The tunnel route to the workbench (0.7.2).
//
// A dashboard reached at a tunnel's https address has no route to the VS Code
// server: the frame port is the viewer's own 127.0.0.1, and the app's web origin
// is served only for a request that arrives straight from the machine. This route
// is a second HTTPS tunnel that the user runs, in front of a loopback port the
// launcher opens for it (`port` in the state file). The page frames the tunnel's
// address instead of the frame port. Everything here is off until the user saves an
// address in the page. The listener then refuses requests whose Host, Origin or
// X-Forwarded-Host names another address (see below).
//
// What this module holds is the part that can be decided without a socket: which
// addresses are acceptable, the state kept between runs, which requests that port
// answers, and the one line the app adds to its own manifest so that Kiro Crew's
// dashboard may frame the address. The wiring is in backend/launcher.mjs.
//
// The tunnel does the authentication. It must sign the viewer in and admit only
// the owner, because whoever it admits gets VS Code, and VS Code is a terminal that
// runs as the owner. This module cannot verify that. It refuses a Host,
// X-Forwarded-Host or Origin that conflicts with the saved address. A request with a
// loopback Host and neither of the other two headers passes, so these checks do not
// identify the tunnel service. The key path still guards the workbench, and only the
// dashboard pages the owner used may frame it.
import fs from 'node:fs';
import path from 'node:path';

/** Under the key path (`/vsc-<key>/`): a 1x1 image the page loads to learn whether the tunnel answers. Loading it does not show that the viewer is signed in. */
export const PING_NAME = '_vscp-ping';
/** Under the key path: a tiny page that tells its parent (the dashboard) which launcher run answered, to learn whether the dashboard may frame the tunnel. */
export const PROBE_NAME = '_vscp-tunnel-probe';
/** Under the key path: the page the user opens in a tab to sign in to the tunnel. */
export const SIGNIN_NAME = '_vscp-tunnel';

/** The most dashboard addresses kept for `frame-ancestors`. */
export const MAX_DASHBOARDS = 4;
/** Kiro Crew's limit on `ui.frameSources` entries (UIConfig.MAX_FRAME_SOURCES). */
export const MAX_FRAME_SOURCES = 8;

// ---------------------------------------------------------------------------
// Addresses
//
// Kiro Crew admits an origin to the dashboard's frame-src only when it is an exact
// https host that passes `frame_origin_refusal` (kiro_crew/apps/app_hosts.py), and
// it ignores the app's whole list when one entry fails. So the rule below is that
// function's, ported, and test/tunnel.test.mjs checks the two against the gateway's
// own answers for a corpus of addresses. The rule is adapted from Kiro Crew, which is
// Apache-2.0 licensed; see NOTICE.

const LABEL_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
const HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
/** Second-level labels a country-code TLD commonly sells under: `<label>.<two letters>` is a public suffix. */
const CC_SECOND_LEVELS = new Set(['ac', 'co', 'com', 'edu', 'gob', 'go', 'gov', 'ltd', 'mil', 'ne', 'net', 'nic', 'or', 'org', 'plc', 'sch']);
/** Suffixes under which anyone can publish a site; claiming one would match every tenant. */
const PUBLIC_SUFFIXES = new Set([
  'appspot.com', 'azurewebsites.net', 'blogspot.com', 'cloudfront.net', 'firebaseapp.com', 'github.io', 'gitlab.io',
  'herokuapp.com', 'netlify.app', 'ngrok.io', 'pages.dev', 'vercel.app', 'web.app', 'workers.dev',
]);

function isPublicSuffix(host) {
  const labels = host.split('.');
  if (labels.length < 2) return true;
  if (PUBLIC_SUFFIXES.has(host)) return true;
  return labels.length === 2 && labels[1].length === 2 && CC_SECOND_LEVELS.has(labels[0]);
}

/** Why a lower-case ASCII host cannot be a frame source, or null. */
export function hostRefusal(host) {
  const labels = String(host).split('.');
  if (host.length > 253 || labels.some((l) => !LABEL_RE.test(l) || l.length > 63) || !HOST_RE.test(host)) return 'not a host name';
  // No top-level domain is all digits, so a numeric last label is an IP address.
  if (/^[0-9]+$/.test(labels[labels.length - 1])) return 'an IP address, not a host name';
  if (labels[labels.length - 1] === 'localhost') return 'a loopback name';
  if (isPublicSuffix(host)) return 'a public suffix, which would cover every site under it';
  return null;
}

/**
 * The tunnel's address as `{origin}` (`https://<host>`, nothing else), or
 * `{error}` saying what is wrong. Takes what a person pastes: with or without
 * `https://`, with a trailing path (dropped). Refuses http, a port other than 443,
 * user info, a wildcard, an IP address, a loopback name and a public suffix.
 */
export function parseShareOrigin(input) {
  if (typeof input !== 'string') return { error: 'the address must be text' };
  const raw = input.trim();
  if (!raw) return { error: 'enter the tunnel\'s address, for example https://vscode.example.com' };
  if (raw.length > 300 || /[\s\u0000-\u001f]/.test(raw)) return { error: 'that is not an address' };
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(raw);
  if (scheme && scheme[1].toLowerCase() !== 'https') {
    return { error: scheme[1].toLowerCase() === 'http' ? 'the address must be https; the tunnel serves VS Code over https' : 'that is not an https address' };
  }
  if (raw.includes('*')) return { error: 'a wildcard cannot be used; give the one address the tunnel serves' };
  // Host, then at most the standard port, then an ignored tail (a pasted path, query or fragment).
  // No backslash, percent escape, user info or bracketed IP: those are how a pasted string can name a
  // different host from the one it looks like.
  const m = /^(?:https:\/\/)?([^\s/?#\\@%*:[\]]+)(?::(\d+))?([/?#].*)?$/i.exec(raw);
  if (!m) return { error: /@/.test(raw) ? 'the address cannot contain a user name or password' : 'that is not an address' };
  if (m[2] && m[2] !== '443') return { error: 'the address cannot name a port; Kiro Crew admits only https addresses on the standard port' };
  let host;
  try {
    host = new URL(`https://${m[1]}`).hostname;
  } catch {
    return { error: 'that is not an address' };
  }
  const refusal = hostRefusal(host);
  if (refusal) return { error: `${host} is ${refusal}` };
  return { origin: `https://${host}` };
}

/**
 * An https origin of a dashboard page (`https://host` or `https://host:port`) for
 * `frame-ancestors`, or null. Loopback names and IP addresses are allowed here:
 * this is the page that frames the tunnel, not an address Kiro Crew admits.
 */
export function parseDashboardOrigin(input) {
  if (typeof input !== 'string' || input.length > 300) return null;
  let u;
  try {
    u = new URL(input.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.pathname !== '/' || u.search || u.hash) return null;
  if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(u.hostname)) return null;
  return u.origin;
}

// ---------------------------------------------------------------------------
// The state kept between runs: data/state/tunnel.json. Nothing in it is secret.

/**
 * `{port, origin, dashboards, managed}`: the loopback port the tunnel forwards to
 * (0 when none yet), the saved address (null when none), the dashboard origins that
 * may frame it, and the address this app last wrote into its manifest (so a change
 * or turning the route off can take that entry out again and no other).
 */
export function parseTunnelState(text) {
  let v = null;
  try {
    v = JSON.parse(text || 'null');
  } catch {
    v = null;
  }
  const o = v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  const origin = typeof o.origin === 'string' ? parseShareOrigin(o.origin).origin || null : null;
  const managed = typeof o.managed === 'string' ? parseShareOrigin(o.managed).origin || null : null;
  const dashboards = [];
  for (const d of Array.isArray(o.dashboards) ? o.dashboards : []) {
    const p = parseDashboardOrigin(d);
    if (p && !dashboards.includes(p)) dashboards.push(p);
  }
  return {
    port: Number.isInteger(o.port) && o.port > 0 && o.port < 65536 ? o.port : 0,
    origin,
    dashboards: dashboards.slice(-MAX_DASHBOARDS),
    managed,
  };
}

export function serializeTunnelState(st) {
  return `${JSON.stringify({ port: st.port || 0, origin: st.origin || null, dashboards: st.dashboards || [], managed: st.managed || null }, null, 2)}\n`;
}

/** `dashboards` with `origin` added as the newest, at most MAX_DASHBOARDS kept. */
export function withDashboard(dashboards, origin) {
  const next = dashboards.filter((d) => d !== origin);
  next.push(origin);
  return next.slice(-MAX_DASHBOARDS);
}

/** The `frame-ancestors` value for the tunnel's own responses: the dashboards that may frame it, or nothing. */
export function frameAncestorsValue(dashboards) {
  return dashboards.length ? dashboards.join(' ') : "'none'";
}

// ---------------------------------------------------------------------------
// Which requests the tunnel's port answers

const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

/** `host[:port]` as `{name, port}` (name lower-cased, `[::1]` kept bracketed); port is '' when none. */
export function splitHost(header) {
  const m = /^(\[[0-9a-f:]+\]|[^:]*)(?::(\d{1,5}))?$/i.exec(String(header || '').trim());
  return m ? { name: m[1].toLowerCase(), port: m[2] || '' } : { name: '', port: '' };
}

/**
 * Whether the tunnel's port answers this request, before anything is read from
 * it. `req` is `{method, host, origin, xForwardedHost, upgrade}` (header values);
 * `cfg` is `{origin, port}`: the saved address and this port.
 *
 * The tunnel in front of the port is the only thing that should reach it, and it
 * forwards with a loopback Host (or the address's own), leaves the browser's Origin
 * alone and may add X-Forwarded-Host. So:
 *   - nothing is answered until an address is saved;
 *   - the Host is a loopback name on this port, or the address itself, which stops
 *     a page that rebinds its own name to 127.0.0.1;
 *   - X-Forwarded-Host, when the tunnel sends it, is the address;
 *   - an Origin, when the browser sends one, is the address; a WebSocket upgrade
 *     and any request that changes something must send it.
 * A page on another site cannot forge an Origin, and cannot learn the key path.
 */
export function tunnelRequestVerdict(req, cfg) {
  if (!cfg || !cfg.origin) return { ok: false, status: 503, reason: 'no tunnel address is saved' };
  const shareHost = cfg.origin.slice('https://'.length);
  const host = splitHost(req.host);
  const loopback = LOOPBACK_NAMES.has(host.name) && (host.port === '' || host.port === String(cfg.port));
  const named = host.name === shareHost && (host.port === '' || host.port === '443');
  if (!loopback && !named) return { ok: false, status: 421, reason: 'host' };
  if (req.xForwardedHost !== undefined && req.xForwardedHost !== '') {
    const first = splitHost(String(req.xForwardedHost).split(',')[0]);
    if (first.name !== shareHost) return { ok: false, status: 421, reason: 'forwarded host' };
  }
  const origin = typeof req.origin === 'string' ? req.origin.trim().toLowerCase() : undefined;
  if (origin !== undefined && origin !== cfg.origin) return { ok: false, status: 403, reason: 'origin' };
  const reads = ['GET', 'HEAD', 'OPTIONS'].includes(String(req.method || '').toUpperCase());
  if (origin === undefined && (req.upgrade || !reads)) return { ok: false, status: 403, reason: 'origin missing' };
  return { ok: true };
}

// ---------------------------------------------------------------------------
// The one line this app adds to its own manifest.
//
// The dashboard may frame an https origin only when an enabled app lists it in
// `ui.frameSources` and the owner has approved it on the app's page (Kiro Crew,
// apps/frame_sources.py). The origin is the user's own, so the shared app.json
// cannot name it. The launcher adds it to the installed copy of app.json. Kiro
// Crew re-reads the file within about 15 seconds and holds the address until the
// owner approves it, so approval stays with the owner. An Update replaces the
// file; the launcher writes the line again when it starts, and the owner approves
// it again.

/**
 * `app.json` text with `ui.frameSources` changed: `remove` taken out, `add` put in.
 * Other entries (and every other key, in its place) are kept. `{text, changed}`, or
 * `{error}` when the file is not a JSON object or the list would pass Kiro Crew's limit.
 */
export function withFrameSources(manifestText, { add = null, remove = null } = {}) {
  let m;
  try {
    m = JSON.parse(manifestText);
  } catch {
    return { error: 'app.json is not valid JSON' };
  }
  if (!m || typeof m !== 'object' || Array.isArray(m)) return { error: 'app.json is not a JSON object' };
  const ui = m.ui;
  if (ui !== undefined && (!ui || typeof ui !== 'object' || Array.isArray(ui))) return { error: 'app.json has a ui section that is not an object' };
  const before = ui && Array.isArray(ui.frameSources) ? ui.frameSources.filter((e) => typeof e === 'string') : [];
  if (ui && ui.frameSources !== undefined && !Array.isArray(ui.frameSources)) return { error: 'ui.frameSources in app.json is not a list' };
  let list = before.filter((e) => e !== remove || e === add);
  if (add && !list.includes(add)) list = [...list, add];
  if (list.length > MAX_FRAME_SOURCES) return { error: `ui.frameSources would have ${list.length} entries and Kiro Crew allows ${MAX_FRAME_SOURCES}` };
  const same = list.length === before.length && list.every((e, i) => e === before[i]);
  if (same) return { text: manifestText, changed: false };
  const next = { ...m, ui: { ...(ui || {}) } };
  if (list.length) next.ui.frameSources = list;
  else delete next.ui.frameSources;
  return { text: `${JSON.stringify(next, null, 2)}${/\n$/.test(manifestText) ? '\n' : ''}`, changed: true, added: !!add && !before.includes(add) };
}

/**
 * Apply withFrameSources to `<appRoot>/app.json` of an INSTALLED copy: one that
 * Kiro Crew keeps `installed.json` beside. A checkout (the smoke, the tests, a
 * clone being developed) is never edited. `{state, changed, file, error?}` where
 * state is 'declared' (the file lists `add`, or no longer lists `remove`),
 * 'not_installed', 'unreadable' or 'refused'.
 */
export function syncManifest(appRoot, { add = null, remove = null } = {}) {
  const file = path.join(appRoot, 'app.json');
  if (!fs.existsSync(path.join(appRoot, 'installed.json'))) return { state: 'not_installed', changed: false, file };
  let text;
  try {
    if (!fs.lstatSync(file).isFile()) return { state: 'unreadable', changed: false, file, error: 'app.json is not a regular file' };
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    return { state: 'unreadable', changed: false, file, error: e.code || e.message };
  }
  const r = withFrameSources(text, { add, remove });
  if (r.error) return { state: 'refused', changed: false, file, error: r.error };
  if (!r.changed) return { state: 'declared', changed: false, file };
  try {
    atomicWrite(file, r.text, fs.statSync(file).mode & 0o777);
  } catch (e) {
    return { state: 'unreadable', changed: false, file, error: e.code || e.message };
  }
  return { state: 'declared', changed: true, file, added: !!r.added };
}

/**
 * Replace `file` with `text` through a temporary directory that this call makes itself, so a symlink
 * or leftover at a predictable name is neither written through nor removed. The rename is atomic.
 */
export function atomicWrite(file, text, mode) {
  const dir = fs.mkdtempSync(path.join(path.dirname(file), '.vscp-write-'));
  try {
    const tmp = path.join(dir, 'new');
    fs.writeFileSync(tmp, text, { mode, flag: 'wx' });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** The 1x1 transparent GIF the ping answers with. */
export const PING_GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

/**
 * The probe page: it tells its parent (the dashboard page framing it) which
 * launcher run answered. `runId` is a base64url string. The message goes to the
 * origins that may frame the page and to no one else.
 */
export function probePage(runId, dashboards) {
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(runId)) throw new Error('bad run id');
  const targets = JSON.stringify(dashboards.filter((d) => parseDashboardOrigin(d) === d));
  return `<!doctype html><meta charset="utf-8"><title>VS Code tunnel</title><script>var t=${targets.replace(/</g, '\\u003c')};for(var i=0;i<t.length;i++){try{parent.postMessage({vscodePaneProbe:${JSON.stringify(runId)},via:'tunnel'},t[i])}catch(e){}}</script>`;
}

/** The page the user opens in a tab to sign in to the tunnel: it only has to load. */
export function signInPage() {
  return '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>VS Code tunnel</title>'
    + '<body style="font:15px system-ui;max-width:34em;margin:3em auto;padding:0 1em;line-height:1.5">'
    + '<h1 style="font-size:1.2em">The tunnel for VS Code works</h1>'
    + '<p>The tunnel reached VS Code. This page cannot tell who your tunnel lets in: open this address in a signed-out or private window and check that the tunnel refuses it. Then close this tab and choose Check again in Kiro Crew.</p></body>';
}
