#!/usr/bin/env node
// Real-browser smoke for the gateway route (backend/gateway_relay.py): VS Code through the
// dashboard's own origin, with nothing for the user to set up.
//
// What runs: the real launcher with a real VS Code server build, the mock Kiro Crew gateway
// for chat, the dashboard stand-in with a Content-Security-Policy like the gateway's, and a
// stand-in for the gateway's part (scripts/lib/relay-gateway.py: the route table that loads
// the app's module, a sign-in, a CSRF rule and the gateway's response-header defaults). One
// https name, dash.tun.test, is served by a stand-in tunnel service (scripts/lib/tunnel-edge.mjs)
// that sends /api/apps/vscode-pane/ to the gateway stand-in and everything else to the
// dashboard stand-in, as the real gateway answers both, and that rewrites Host to
// localhost:<port> and says nothing about the name the browser used. Chrome reaches the name
// through a host-resolver rule, so the dashboard is at https://dash.tun.test as a viewer on
// another machine sees it.
//
//   SMOKE_BROWSER=<chrome> [RELAY_PYTHON=<python with aiohttp>] [RELAY_PYTHONPATH=<its site-packages>] \
//     node scripts/relay-smoke.mjs [--server-dir <VS Code server build>] [--keep]
//
// With the gateway's own Python (RELAY_PYTHON and RELAY_PYTHONPATH naming a Kiro Crew
// runtime) the stand-in uses Kiro Crew's own RouteRegistry; with any Python that has aiohttp it
// uses a copy of that registry's rules. Needs openssl, Node 22 or later, a VS Code server
// build, and Chrome or Chromium (SMOKE_BROWSER). Not part of scripts/smoke.mjs.
import fs from 'node:fs';
import os from 'node:os';
import tls from 'node:tls';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { signProxyRequest } from '../backend/lib/auth.mjs';
import { loadPlaywright, findBrowser } from './lib/browser.mjs';
import { createDashboardStandin } from './lib/dashboard-standin.mjs';
import { createEdge, edgeBrowserArgs, opensslAvailable } from './lib/tunnel-edge.mjs';
import { createGatewayMock } from '../test/support/gateway-mock.mjs';
import { secretReadBack } from './lib/secret-checks.mjs';
import { sleep, mask, freePort, rawRequest, until, descendantsOf, listenersOf, findServerDir, depsRootOf } from './lib/smoke-util.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const KEEP = argv.includes('--keep');
const argValue = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : null);

const HOSTS = { dash: 'dash.tun.test', other: 'other.example.test' };
const DASH = `https://${HOSTS.dash}`;
const PREFIX = '/api/apps/vscode-pane';
const AUTH_COOKIE = 'harness_session=ok';

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  -- ${mask(detail)}` : ''}`);
  return !!ok;
}
class Stop extends Error {}
function must(name, ok, detail) {
  if (!check(name, ok, detail)) throw new Stop(name);
}

// ---------------------------------------------------------------- prerequisites

function findPython() {
  for (const py of [process.env.RELAY_PYTHON, 'python3', 'python'].filter(Boolean)) {
    const r = spawnSync(py, ['-c', 'import aiohttp'], { env: { ...process.env, PYTHONPATH: process.env.RELAY_PYTHONPATH || process.env.PYTHONPATH || '' }, encoding: 'utf8' });
    if (r.status === 0) return py;
  }
  return null;
}
const SERVER_DIR = findServerDir(ROOT, argValue);
const CHROME = findBrowser();
const PYTHON = findPython();
if (!SERVER_DIR || !CHROME || !PYTHON || !opensslAvailable()) {
  console.log('Needs a VS Code server build (--server-dir or VSCODE_PANE_SERVER_DIR), Chrome or Chromium (SMOKE_BROWSER), openssl, and a Python with aiohttp (RELAY_PYTHON).');
  console.log(`  server build: ${SERVER_DIR || 'not found'}\n  browser: ${CHROME || 'not found'}\n  python with aiohttp: ${PYTHON || 'not found'}\n  openssl: ${opensslAvailable() ? 'found' : 'not found'}`);
  process.exit(2);
}

// ---------------------------------------------------------------- the run

const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vscp-relay-smoke-'));
const dataDir = path.join(runDir, 'data');
const workspace = path.join(runDir, 'workspace');
fs.mkdirSync(workspace, { recursive: true });
const target = path.join(workspace, 'hello.txt');
fs.writeFileSync(target, 'one\ntwo\nthree\nfour\n');
const SECRET = crypto.randomBytes(24).toString('hex');
let PORT = 0;
let hostPort = 0;
let relayPort = 0;
/** Where the edge sends /api/apps/vscode-pane/: the gateway stand-in, or (for the "no route" run) the dashboard stand-in, which has none. */
let relayTarget = () => relayPort;

/** The dashboard's Content-Security-Policy as the gateway sends it (kiro_crew/dashboard/server.py _BASE_CSP). */
function dashboardCsp() {
  const loopback = 'http://127.0.0.1:* http://localhost:* http://0.0.0.0:* https://127.0.0.1:* https://localhost:* https://0.0.0.0:*';
  return [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' https://cdn.tailwindcss.com https://cdn.jsdelivr.net https://cdnjs.cloudflare.com https://esm.sh",
    "style-src 'self' 'unsafe-inline' https://cdn.tailwindcss.com https://cdn.jsdelivr.net https://esm.sh",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data: https://esm.sh",
    "connect-src 'self' ws://localhost:* ws://127.0.0.1:* https://esm.sh",
    "media-src 'self' blob:",
    "worker-src 'self' blob:",
    `frame-src 'self' blob: https://*.cloudfront.net ${loopback}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'self'",
  ].join('; ');
}

console.log(`run dir ${runDir}\nserver build ${SERVER_DIR}`);
let gatewayMock;
let edge;
let hostServer;
let launcher;
let relayGateway;
let browser;
let relayLog = '';
const launcherLogFile = () => {
  try {
    return fs.readFileSync(path.join(dataDir, 'logs', 'launcher.log'), 'utf8');
  } catch {
    return '';
  }
};

async function api(method, p, json) {
  const body = json === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(json));
  const ts = String(Math.floor(Date.now() / 1000));
  const headers = { 'x-kirocrew-proxy': signProxyRequest({ secret: SECRET, ts, method, target: p, body }) };
  if (body.length) {
    headers['content-type'] = 'application/json';
    headers['content-length'] = body.length;
  }
  const r = await rawRequest({ port: PORT, method, path: p, headers, body: body.length ? body : undefined });
  let parsed = null;
  try {
    parsed = JSON.parse(r.body);
  } catch {
    /* not json */
  }
  return { ...r, json: parsed };
}

/** One request to the edge by name over TLS (the way a browser's reaches it), with any headers; `{status, head, body}`. */
function viaEdge({ path: p, method = 'GET', headers = {}, upgrade = false }) {
  return new Promise((resolve) => {
    const sock = tls.connect({ host: '127.0.0.1', port: edge.port, servername: HOSTS.dash, rejectUnauthorized: false }, () => {
      const lines = [`${method} ${p} HTTP/1.1`, `Host: ${HOSTS.dash}`, 'Connection: close', ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`)];
      if (upgrade) lines.push('Upgrade: websocket', 'Connection: Upgrade', 'Sec-WebSocket-Version: 13', `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}`);
      sock.write(`${lines.join('\r\n')}\r\n\r\n`);
    });
    let buf = '';
    const done = () => {
      sock.destroy();
      const [head, ...rest] = buf.split('\r\n\r\n');
      resolve({ status: Number((/^HTTP\/1\.1 (\d{3})/.exec(buf) || [])[1] || 0), head, body: rest.join('\r\n\r\n') });
    };
    sock.on('data', (c) => {
      buf += c.toString('latin1');
      if (upgrade && /\r\n\r\n/.test(buf)) done();
    });
    sock.on('error', done);
    sock.on('close', done);
    setTimeout(done, 5000);
  });
}

async function cleanup() {
  try {
    if (browser) await browser.close();
  } catch {
    /* already gone */
  }
  for (const child of [relayGateway, launcher]) {
    if (!child || !child.pid) continue;
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      /* gone */
    }
  }
  await sleep(1500);
  for (const child of [relayGateway, launcher]) {
    if (!child || !child.pid) continue;
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      /* gone */
    }
  }
  try {
    if (hostServer) await new Promise((ok) => { hostServer.closeAllConnections?.(); hostServer.close(ok); });
  } catch {
    /* closed */
  }
  try {
    if (edge) await edge.close();
  } catch {
    /* closed */
  }
  try {
    if (gatewayMock) await gatewayMock.close();
  } catch {
    /* closed */
  }
}
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => cleanup().finally(() => process.exit(130)));

try {
  // ------------------------------------------------------------ services
  gatewayMock = createGatewayMock({ appName: 'vscode-pane', secret: SECRET, defaultPermission: false });
  const gatewayOrigin = await gatewayMock.listen();
  PORT = await freePort();
  hostPort = await freePort();
  edge = await createEdge({ dir: runDir, names: [HOSTS.dash, HOSTS.other], forwardedHost: false });
  edge.forward(HOSTS.dash, () => hostPort);
  edge.forward(HOSTS.dash, () => relayTarget(), { prefix: `${PREFIX}/` });

  fs.mkdirSync(dataDir, { recursive: true });
  launcher = spawn(process.execPath, [path.join(ROOT, 'backend', 'launcher.mjs')], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      KIROCREW_SPAWNED: '1',
      KIROCREW_SPAWN_INSTANCE: `smoke${crypto.randomBytes(4).toString('hex')}`,
      KIROCREW_PROXY_SECRET: SECRET,
      KIROCREW_APP_NAME: 'vscode-pane',
      KIROCREW_GATEWAY_ORIGIN: gatewayOrigin,
      KIROCREW_HOME: path.join(runDir, 'no-kiro-crew-home'),
      VSCODE_PANE_DATA_DIR: dataDir,
      VSCODE_PANE_WORKSPACE: workspace,
      VSCODE_PANE_SERVER_DIR: SERVER_DIR,
      VSCODE_PANE_NO_DOWNLOAD: '1',
    },
    stdio: ['ignore', 'ignore', 'ignore'],
    detached: true,
  });

  let session = null;
  for (const t0 = Date.now(); Date.now() - t0 < 180_000;) {
    session = (await api('GET', '/api/session').catch(() => ({ json: null }))).json;
    if (session && (session.ready || session.status === 'error')) break;
    await sleep(500);
  }
  must('the launcher is ready with a real VS Code server', !!session && session.ready, session && `${session.status} ${session.message || ''} ${session.error || ''}`);
  const wbUrl = new URL(session.url);
  const keyPath = wbUrl.pathname.replace(/\/$/, '');
  check('the launcher names the gateway route for the page', session.relay && session.relay.prefix === PREFIX, JSON.stringify(session.relay));

  // The gateway stand-in loads the module the way the gateway does, from the app's own folder.
  relayGateway = spawn(PYTHON, ['-B', path.join(ROOT, 'scripts', 'lib', 'relay-gateway.py'), '--app-dir', ROOT, '--data-dir', dataDir, '--allowed-origin', DASH, '--auth-cookie', AUTH_COOKIE], {
    env: { ...process.env, PYTHONPATH: process.env.RELAY_PYTHONPATH || process.env.PYTHONPATH || '', PYTHONDONTWRITEBYTECODE: '1', KIROCREW_HOME: path.join(runDir, 'gateway-home') },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  relayGateway.stderr.on('data', (d) => (relayLog += d));
  const listening = await new Promise((resolve) => {
    let buf = '';
    const timer = setTimeout(() => resolve(null), 20_000);
    relayGateway.stdout.on('data', (d) => {
      buf += d;
      const line = buf.split('\n').find((l) => l.startsWith('{'));
      if (line) {
        clearTimeout(timer);
        resolve(JSON.parse(line));
      }
    });
    relayGateway.on('exit', () => resolve(null));
  });
  must('the gateway stand-in loads the app\'s module and serves its routes', !!listening && listening.routes === 96, JSON.stringify(listening) || relayLog.slice(-300));
  relayPort = listening.port;
  console.log(`      route table: ${listening.registry === 'real' ? 'Kiro Crew\'s own RouteRegistry' : 'a copy of its rules'}`);

  hostServer = createDashboardStandin({ repoRoot: ROOT, launcherPort: PORT, secret: SECRET, recentDirs: [workspace], chatCwd: workspace, mintLink: () => gatewayMock.mintLink() });
  hostServer.csp = dashboardCsp;
  await new Promise((ok) => hostServer.listen(hostPort, '127.0.0.1', ok));

  const pw = await loadPlaywright(depsRootOf(ROOT));
  browser = await pw.chromium.launchPersistentContext(path.join(runDir, 'browser-profile'), {
    executablePath: CHROME,
    headless: true,
    viewport: { width: 1400, height: 900 },
    ignoreHTTPSErrors: true,
    args: edgeBrowserArgs(edge),
  });
  // The dashboard's own sign-in, as the gateway's cookie is. SameSite=None only so the cross-site frame check below
  // reaches the route's own refusal to be framed; the gateway's own cookie is Lax and would not be sent at all.
  await browser.addCookies([{ name: 'harness_session', value: 'ok', domain: HOSTS.dash, path: '/', secure: true, httpOnly: true, sameSite: 'None' }]);
  const shot = async (page, name) => {
    await page.screenshot({ path: path.join(runDir, `${name}.png`) }).catch(() => {});
  };

  // ------------------------------------------------------------ the dashboard is at an address with no route of its own
  const page = browser.pages()[0] || (await browser.newPage());
  const pageErrors = [];
  const policyNotes = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  page.on('console', (m) => {
    if (/Content Security Policy|Refused to/i.test(m.text())) policyNotes.push(m.text().slice(0, 240));
  });
  // The frame port is this machine's own 127.0.0.1 here, which would answer: a viewer on another machine gets nothing, so make it so.
  await page.route('**/_vscp-probe', (route) => route.abort('connectionrefused'));

  // First with the gateway having no route for the app (the module not loaded: an app not yet trusted, say).
  relayTarget = () => hostPort;
  await page.goto(`${DASH}/apps/vscode-pane`);
  const problem = page.locator('[data-testid="vscode-pane-relay-problem"]');
  await problem.waitFor({ timeout: 60_000 }).catch(() => {});
  check('with no route in the gateway the pane says so, and offers the port forward', (await problem.getAttribute('data-status').catch(() => '')) === 'missing' && /no route for VS Code/.test((await problem.innerText().catch(() => '')) || '') && (await page.locator('[data-testid="vscode-pane-unreachable"]').count()) === 1, (await problem.innerText().catch(() => '')) || '');
  check('and creates no VS Code frame', (await page.locator('iframe[title="VS Code"]').count()) === 0);
  await shot(page, '1-no-route');

  // The route appears (the gateway loaded the module); Check again finds it, with nothing else done.
  relayTarget = () => relayPort;
  const routedFrom = edge.log.length; // what the edge carries from here is the route's
  await page.locator('[data-testid="vscode-pane-unreachable-again"]').click();

  // ------------------------------------------------------------ the workbench in the pane, through the dashboard
  const iframe = page.locator('iframe[title="VS Code"]');
  await iframe.waitFor({ state: 'attached', timeout: 90_000 }).catch(() => {});
  const src = (await iframe.first().getAttribute('src').catch(() => '')) || '';
  must('the pane frames the workbench from the dashboard\'s own origin, under the app\'s route', src.startsWith(`${DASH}${PREFIX}/vsc-`) && src.includes(`vscpOrigin=${encodeURIComponent(DASH)}`), src);
  const frame = page.frameLocator('iframe[title="VS Code"]');
  const workbenchUp = await frame.locator('.monaco-workbench').waitFor({ timeout: 150_000 }).then(() => true, () => false);
  must('VS Code\'s workbench renders in the pane', workbenchUp, `${policyNotes.slice(-2).join(' | ')} ${pageErrors.slice(0, 2).join('; ')}`);
  await shot(page, '2-workbench');
  const wbFrame = page.frames().find((f) => f.url().startsWith(`${DASH}${PREFIX}/vsc-`));
  const settingsText = wbFrame ? await wbFrame.evaluate(() => (document.getElementById('vscode-workbench-web-configuration') || {}).getAttribute?.('data-settings') || '').catch(() => '') : '';
  let settings = {};
  try {
    settings = JSON.parse(settingsText);
  } catch {
    /* reported below */
  }
  check('the workbench was told the dashboard\'s name and the path it is served under, though Host said localhost', settings.remoteAuthority === HOSTS.dash && settings.serverBasePath === `${PREFIX}${keyPath}`, `${settings.remoteAuthority} ${settings.serverBasePath}`);
  check('its WebSocket went through the route', edge.log.some((l) => l.status === 101 && l.url.startsWith(`${PREFIX}/vsc-<key>/`)));
  const carried = edge.log.slice(routedFrom);
  check('the dashboard\'s own pages never went to the route, and the route\'s never to the dashboard', carried.filter((l) => l.url.startsWith(PREFIX)).every((l) => l.via === `127.0.0.1:${relayPort}`) && carried.filter((l) => !l.url.startsWith(PREFIX) && l.via.startsWith('127.0.0.1:')).every((l) => l.via === `127.0.0.1:${hostPort}`));

  // Files, the bridge and state work as they do locally.
  let st = null;
  for (const t0 = Date.now(); Date.now() - t0 < 90_000;) {
    st = (await api('GET', '/api/state')).json;
    if (st && st.connected && st.extension) break;
    await sleep(1000);
  }
  check('the bridge extension connected and said hello', !!(st && st.connected && st.extension), st && JSON.stringify(st.extension));
  const open = await api('POST', '/api/open', { path: target, line: 3, column: 2 });
  check('Kiro Crew can open a file in VS Code at a line', open.status === 200 && open.json && open.json.ok, JSON.stringify(open.json));
  let active = null;
  for (const t0 = Date.now(); Date.now() - t0 < 20_000;) {
    st = (await api('GET', '/api/state')).json;
    active = st && st.activeEditor;
    if (active && active.path && active.path.toLowerCase() === target.toLowerCase() && active.selection && active.selection.startLine === 3) break;
    await sleep(500);
  }
  check('and VS Code reports that file as the active editor at that line', !!active && active.path.toLowerCase() === target.toLowerCase() && active.selection && active.selection.startLine === 3, active && `${path.basename(active.path)}:${active.selection && active.selection.startLine}`);
  const tabText = ((await frame.locator('.tabs-container .tab.active').first().textContent({ timeout: 10_000 }).catch(() => '')) || '').trim();
  check('the editor tab is open in the pane', /hello\.txt/i.test(tabText), tabText);

  // Cookies: VS Code's own, pinned to the app's path, so nothing it sets reaches the rest of the dashboard.
  const secretValue = `relay-secret-${crypto.randomBytes(6).toString('hex')}`;
  const setSecret = await api('POST', '/api/secret-probe', { op: 'set', value: secretValue });
  const getSecret = await api('POST', '/api/secret-probe', { op: 'get' });
  check('a secret stored through VS Code\'s secret storage reads back', !!(setSecret.json && setSecret.json.ok && getSecret.json && getSecret.json.value === secretValue));
  // (The dashboard's own cookies, the sign-in and the stand-in's session, are Path=/ and not what is under test.)
  const appJar = (await browser.cookies(`${DASH}${PREFIX}/`)).filter((c) => c.name !== 'harness_session' && c.name !== 'standin_session');
  const rootJar = (await browser.cookies(`${DASH}/`)).map((c) => c.name);
  const pathCookie = appJar.find((c) => c.name === 'vscode-secret-key-path');
  check('VS Code\'s cookies are scoped to the app\'s path, Secure and partitioned', appJar.length >= 3 && appJar.every((c) => c.path === `${PREFIX}/` && c.secure) && appJar.some((c) => c.name === 'vscp-viewer' && c.httpOnly) && !!pathCookie && appJar.filter((c) => c.name.startsWith('vscode-')).every((c) => c.sameSite === 'None' && c.partitionKey), JSON.stringify(appJar.map((c) => ({ n: c.name, p: c.path, s: c.sameSite }))));
  check('the secret key mint path in the cookie is the route\'s', !!pathCookie && pathCookie.value === `${PREFIX}/_vscode-cli/mint-key`, pathCookie && pathCookie.value);
  check('no cookie of VS Code\'s is sent to the dashboard\'s other pages', rootJar.every((n) => n === 'harness_session' || n === 'standin_session'), rootJar.join(','));
  const helloBefore = st && st.extension && st.extension.at;
  await page.click('[data-testid="vscode-pane-menu-button"]');
  await page.click('[data-testid="vscode-pane-reload"]');
  let reloaded = null;
  for (const t0 = Date.now(); Date.now() - t0 < 90_000;) {
    reloaded = (await api('GET', '/api/state').catch(() => ({ json: null }))).json;
    if (reloaded && reloaded.extension && Date.parse(reloaded.extension.at) > Date.parse(helloBefore)) break;
    await sleep(1000);
  }
  check('Reload this tab restarts VS Code in the pane and the bridge reconnects', !!(reloaded && reloaded.extension && Date.parse(reloaded.extension.at) > Date.parse(helloBefore)));
  await secretReadBack({ api, check, value: secretValue, label: 'after VS Code reloads in the pane' });

  // The Kiro Crew tab: the chat is the dashboard's own page, drawn over the tab by the overlay, no sign-in to wait for.
  await page.click('[data-testid="vscode-pane-menu-button"]');
  await page.click('[data-testid="vscode-pane-crew-reveal"]');
  const overlay = await until(async () => {
    const f = page.frames().find((x) => x.url().startsWith(`${DASH}${PREFIX}/vsc-`));
    if (!f) return null;
    return f.evaluate(() => {
      const b = document.querySelector('[data-vscp-kc-overlay]');
      const i = b && b.querySelector('iframe');
      const w = [...document.querySelectorAll('iframe.webview')].find((x) => /extensionid=kiro-crew\.kiro-crew-bridge/i.test(x.getAttribute('src') || ''));
      if (!b || !i || !w || getComputedStyle(b).display === 'none') return null;
      const r = b.getBoundingClientRect();
      const q = w.getBoundingClientRect();
      return { src: i.getAttribute('src'), script: [...document.scripts].map((s) => s.getAttribute('src') || '').find((s) => /_vscp-kc\.js$/.test(s)), same: Math.abs(r.left - q.left) < 2 && Math.abs(r.top - q.top) < 2 && Math.abs(r.width - q.width) < 2 && Math.abs(r.height - q.height) < 2 };
    }).catch(() => null);
  }, 60_000, 500);
  check('the Kiro Crew tab\'s view is covered by the dashboard\'s own chat page, sized to the view', !!overlay && /^\/embed\//.test(overlay.src || '') && overlay.same, JSON.stringify(overlay));
  check('the overlay script came through the route', !!overlay && overlay.script === `${PREFIX}${keyPath}/_vscp-kc.js`, overlay && overlay.script);
  const chatText = await until(async () => {
    const f = page.frames().find((x) => x.url().startsWith(`${DASH}/embed/`));
    return f ? f.evaluate(() => (document.body && document.body.innerText) || '').then((t) => (/stand-in dashboard embed/.test(t) ? t : '')).catch(() => '') : '';
  }, 30_000, 500);
  check('that page is the dashboard\'s, on its own origin, not the launcher\'s', /stand-in dashboard embed: \/embed\//.test(chatText || ''), (chatText || '').slice(0, 80));
  check('no Kiro Crew tunnel sign-in was minted for it', hostServer.mints.length === 0, String(hostServer.mints.length));
  await shot(page, '3-overlay');

  // ------------------------------------------------------------ what the route refuses
  const keyed = `${PREFIX}${keyPath}/`;
  const noSignIn = await viaEdge({ path: keyed });
  check('without the dashboard\'s sign-in the route answers 401, as the gateway does', noSignIn.status === 401, String(noSignIn.status));
  const signedIn = { cookie: AUTH_COOKIE };
  check('a path that is not the workbench\'s is not served', (await viaEdge({ path: `${PREFIX}/token`, headers: signedIn })).status === 404 && (await viaEdge({ path: `${PREFIX}/vsc-short/`, headers: signedIn })).status === 404 && (await viaEdge({ path: `${PREFIX}${keyPath}/../x`, headers: signedIn })).status === 404);
  check('the launcher\'s own API is not reachable through it', (await viaEdge({ path: `${PREFIX}/api/session`, headers: signedIn })).status === 404);
  check('the workbench document needs the dashboard\'s address (421 without it)', (await viaEdge({ path: keyed, headers: signedIn })).status === 421);
  check('and is served with it, framed by the dashboard only', await (async () => {
    const r = await viaEdge({ path: `${keyed}?vscpOrigin=${encodeURIComponent(DASH)}`, headers: signedIn });
    return r.status === 200 && /x-frame-options: SAMEORIGIN/i.test(r.head) && /frame-ancestors 'self'/i.test(r.head) && !/default-src 'self'; script-src 'self' 'unsafe-inline' https:\/\/esm\.sh/.test(r.head);
  })());
  check('an address the gateway does not allow is not taken (421)', (await viaEdge({ path: `${keyed}?vscpOrigin=${encodeURIComponent('https://evil.example')}`, headers: signedIn })).status === 421);
  check('a WebSocket from another origin is refused', (await viaEdge({ path: `${keyed}?reconnectionToken=x`, upgrade: true, headers: { ...signedIn, Origin: 'https://evil.example' } })).status === 403);
  check('a WebSocket with no Origin is refused', (await viaEdge({ path: `${keyed}?reconnectionToken=x`, upgrade: true, headers: signedIn })).status === 403);
  check('a POST from another origin is refused', (await viaEdge({ path: `${PREFIX}/_vscode-cli/mint-key`, method: 'POST', headers: { ...signedIn, Origin: 'https://evil.example', 'Content-Length': '0' } })).status === 403);

  // Another site that learned the key cannot frame it.
  edge.page(HOSTS.other, () => `<!doctype html><title>other site</title><iframe id="f" src="${DASH}${keyed}?vscpOrigin=${encodeURIComponent(DASH)}" style="width:300px;height:100px"></iframe>`);
  const other = await browser.newPage();
  await other.goto(`https://${HOSTS.other}/`);
  await sleep(4000);
  const shownThere = other.frames().filter((f) => f !== other.mainFrame()).some((f) => f.url().startsWith(DASH));
  check('a page on another site cannot frame the workbench (X-Frame-Options and frame-ancestors name only the dashboard)', !shownThere, other.frames().map((f) => f.url().replace(/vsc-[^/?]+/, 'vsc-<key>').slice(0, 60)).join(' '));
  await other.close();

  // ------------------------------------------------------------ nothing listens beyond loopback
  const pids = descendantsOf(process.pid);
  const rows = listenersOf(pids);
  if (rows === null) console.log('SKIP  listener sweep: `ss` is not available');
  else {
    const wide = rows.filter((r) => !/^(127\.0\.0\.1|\[::1\]):\d+$/.test(r.local));
    check('every port this run listened on is on 127.0.0.1', rows.length > 0 && wide.length === 0, `${rows.length} listeners; not loopback: ${wide.map((r) => r.local).join(', ') || 'none'}`);
  }
  check('the launcher\'s own tunnel route was never needed or opened', !((await api('GET', '/api/session')).json || {}).tunnel.enabled);
  check('the launcher refused nothing it should have served', !/refused WebSocket upgrade|refused secret key mint/.test(launcherLogFile()), (launcherLogFile().match(/refused [^\n]*/g) || []).slice(0, 2).join(' | '));
} catch (e) {
  if (!(e instanceof Stop)) {
    console.log(`ERROR  ${e && e.stack ? e.stack : e}`);
    results.push({ name: 'run completed without an error', ok: false });
  }
} finally {
  const failed = results.filter((r) => !r.ok);
  if (failed.length) {
    console.log('--- edge log tail');
    for (const l of (edge ? edge.log : []).slice(-25)) console.log(`${l.method} ${l.host}${l.url} ${l.status} ${l.via}`);
    console.log('--- gateway stand-in stderr tail');
    console.log(mask(relayLog.split('\n').slice(-15).join('\n')));
    console.log('--- launcher log tail');
    console.log(mask(launcherLogFile().split('\n').slice(-25).join('\n')));
  }
  await cleanup();
  console.log(`${results.length - failed.length}/${results.length} checks passed`);
  for (const f of failed) console.log(`  FAILED: ${f.name}`);
  if (!KEEP && !failed.length) fs.rmSync(runDir, { recursive: true, force: true });
  else console.log(`kept ${runDir}`);
  process.exit(failed.length ? 1 : 0);
}
