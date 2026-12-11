#!/usr/bin/env node
// Real-browser smoke for the VS Code tunnel route (backend/lib/tunnel.mjs).
//
// What runs: the real launcher with a real VS Code server build, the mock Kiro Crew
// gateway, the dashboard stand-in with a Content-Security-Policy like the gateway's,
// and a stand-in tunnel service (scripts/lib/tunnel-edge.mjs) that gives the
// dashboard and the VS Code tunnel https names of their own. Chrome reaches those
// names through a host-resolver rule, so the dashboard is at https://dash.tun.test and
// the VS Code tunnel at https://ide.tun.test, as a viewer on another machine sees them.
//
//   SMOKE_BROWSER=<chrome> node scripts/tunnel-smoke.mjs [--server-dir <VS Code server build>] [--keep]
//
// It walks the user's path: the notice at an address with no route to VS Code, "Set up
// a tunnel", the address, the tunnel asking for a sign-in, the approval Kiro Crew needs
// before the dashboard may frame the address, and then the workbench in the pane,
// working as it does over a port forward: files, the bridge, secrets and the Kiro Crew
// tab. It ends with the tunnel turned off. Every listener it starts is on 127.0.0.1.
//
// Needs openssl (a throwaway certificate), Node 22 or later, a VS Code server build,
// and Chrome or Chromium (SMOKE_BROWSER). Not part of scripts/smoke.mjs.
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { signProxyRequest } from '../backend/lib/auth.mjs';
import { loadPlaywright, findBrowser } from './lib/browser.mjs';
import { createDashboardStandin } from './lib/dashboard-standin.mjs';
import { createEdge, edgeBrowserArgs, opensslAvailable } from './lib/tunnel-edge.mjs';
import { createGatewayMock } from '../test/support/gateway-mock.mjs';
import { secretReadBack } from './lib/secret-checks.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const KEEP = argv.includes('--keep');
const argValue = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : null);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The names the browser uses. The dashboard and the tunnel share a registrable domain, as two
// names under one tunnel service do; the "other site" is not under it.
const HOSTS = { dash: 'dash.tun.test', ide: 'ide.tun.test', other: 'other.example.test' };
const DASH = `https://${HOSTS.dash}`;
const IDE = `https://${HOSTS.ide}`;

const mask = (s) => String(s).replace(/\/vsc-[A-Za-z0-9_-]+/g, '/vsc-<key>');
const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  -- ${mask(detail)}` : ''}`);
  return !!ok;
}
class Stop extends Error {}
/** A check the rest of the run depends on: when it fails the run stops there. */
function must(name, ok, detail) {
  if (!check(name, ok, detail)) throw new Stop(name);
}
/** Poll `fn` until it returns something truthy or `ms` pass; returns the last value. */
async function until(fn, ms = 15_000, every = 250) {
  const t0 = Date.now();
  for (;;) {
    let v;
    try {
      v = await fn();
    } catch {
      v = null;
    }
    if (v || Date.now() - t0 > ms) return v;
    await sleep(every);
  }
}

// ---------------------------------------------------------------- prerequisites

function findServerDir() {
  let dev = {};
  try {
    dev = JSON.parse(fs.readFileSync(path.join(ROOT, 'dev-config.json'), 'utf8'));
  } catch {
    /* no dev config */
  }
  const cached = [];
  const cacheRoot = path.join(ROOT, '.cache', 'serve-web', 'cli-data', 'serve-web');
  if (fs.existsSync(cacheRoot)) for (const n of fs.readdirSync(cacheRoot)) cached.push(path.join(cacheRoot, n));
  return [argValue('--server-dir'), process.env.VSCODE_PANE_SERVER_DIR, dev.serverDir, ...cached].find((d) => d && fs.existsSync(path.join(d, 'out', 'server-main.js'))) || null;
}
const SERVER_DIR = findServerDir();
const CHROME = findBrowser();
if (!SERVER_DIR || !CHROME || !opensslAvailable()) {
  console.log('Needs a VS Code server build (--server-dir or VSCODE_PANE_SERVER_DIR), Chrome or Chromium (SMOKE_BROWSER) and openssl.');
  console.log(`  server build: ${SERVER_DIR || 'not found'}\n  browser: ${CHROME || 'not found'}\n  openssl: ${opensslAvailable() ? 'found' : 'not found'}`);
  process.exit(2);
}
let depsRoot = ROOT;
try {
  const dev = JSON.parse(fs.readFileSync(path.join(ROOT, 'dev-config.json'), 'utf8'));
  if (dev.smokeDepsRoot && fs.existsSync(dev.smokeDepsRoot)) depsRoot = dev.smokeDepsRoot;
} catch {
  /* no dev config */
}

// ---------------------------------------------------------------- helpers

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function rawRequest({ port, method = 'GET', path: p, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers, timeout: 15_000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    if (body) req.write(body);
    req.end();
  });
}

/** True when nothing accepts a connection at host:port. */
function refused(host, port) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    s.setTimeout(2000, () => {
      s.destroy();
      resolve(true);
    });
    s.on('connect', () => {
      s.destroy();
      resolve(false);
    });
    s.on('error', () => resolve(true));
  });
}

function descendantsOf(rootPid) {
  const r = spawnSync('ps', ['-e', '-o', 'pid=,ppid='], { encoding: 'utf8' });
  const kids = new Map();
  for (const line of String(r.stdout || '').split('\n')) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (!pid) continue;
    if (!kids.has(ppid)) kids.set(ppid, []);
    kids.get(ppid).push(pid);
  }
  const out = new Set([rootPid]);
  const queue = [rootPid];
  while (queue.length) for (const c of kids.get(queue.shift()) || []) if (!out.has(c)) {
    out.add(c);
    queue.push(c);
  }
  return out;
}

/** Listening TCP sockets owned by `pids`, as `{local, pid}`; null when `ss` is not available. */
function listenersOf(pids) {
  const r = spawnSync('ss', ['-ltnpH'], { encoding: 'utf8' });
  if (r.error || r.status !== 0) return null;
  const rows = [];
  for (const line of r.stdout.split('\n')) {
    if (!line.trim()) continue;
    const local = line.trim().split(/\s+/)[3];
    for (const m of line.matchAll(/pid=(\d+)/g)) if (pids.has(Number(m[1]))) rows.push({ local, pid: Number(m[1]) });
  }
  return rows;
}

// ---------------------------------------------------------------- the run

const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vscp-tunnel-smoke-'));
const dataDir = path.join(runDir, 'data');
const workspace = path.join(runDir, 'workspace');
fs.mkdirSync(workspace, { recursive: true });
const target = path.join(workspace, 'hello.txt');
fs.writeFileSync(target, 'one\ntwo\nthree\nfour\n');
const SECRET = crypto.randomBytes(24).toString('hex');
let PORT = 0;
let hostPort = 0;
let tunnelPort = 0;
const approved = new Set(); // the origins Kiro Crew has let this dashboard frame (the owner's approval)

/** The dashboard's Content-Security-Policy as the gateway sends it (kiro_crew/dashboard/server.py _BASE_CSP), with the origins the owner has approved. */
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
    `frame-src 'self' blob: https://*.cloudfront.net ${loopback}${[...approved].map((o) => ` ${o}`).join('')}`,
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
let browser;
let launcherLog = '';
const sampleFiles = [];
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

async function cleanup() {
  try {
    if (browser) await browser.close();
  } catch {
    /* already gone */
  }
  if (launcher && launcher.pid) {
    try {
      process.kill(-launcher.pid, 'SIGTERM');
    } catch {
      /* gone */
    }
    await sleep(1500);
    try {
      process.kill(-launcher.pid, 'SIGKILL');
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
  edge = await createEdge({ dir: runDir, names: [HOSTS.dash, HOSTS.ide, HOSTS.other] });
  edge.forward(HOSTS.dash, () => hostPort);
  edge.forward(HOSTS.ide, () => tunnelPort);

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
      // Never the real Kiro Crew home: the launcher's local sign-in reads gateway secrets from it.
      KIROCREW_HOME: path.join(runDir, 'no-kiro-crew-home'),
      VSCODE_PANE_DATA_DIR: dataDir,
      VSCODE_PANE_WORKSPACE: workspace,
      VSCODE_PANE_SERVER_DIR: SERVER_DIR,
      VSCODE_PANE_NO_DOWNLOAD: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  launcher.stdout.on('data', (d) => (launcherLog += d));
  launcher.stderr.on('data', (d) => (launcherLog += d));

  let session = null;
  for (const t0 = Date.now(); Date.now() - t0 < 180_000;) {
    session = (await api('GET', '/api/session').catch(() => ({ json: null }))).json;
    if (session && (session.ready || session.status === 'error')) break;
    await sleep(500);
  }
  must('the launcher is ready with a real VS Code server', !!session && session.ready, session && `${session.status} ${session.message || ''} ${session.error || ''}`);
  const wbUrl = new URL(session.url);
  const framePort = Number(wbUrl.port);
  const keyPath = wbUrl.pathname.replace(/\/$/, '');
  check('the tunnel is off to start with: no port, no address, nothing written', session.tunnel && session.tunnel.enabled === false && session.tunnel.port === null && session.tunnel.origin === null && !fs.existsSync(path.join(dataDir, 'state', 'tunnel.json')), JSON.stringify(session.tunnel));
  const manifestBefore = crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, 'app.json'))).digest('hex');

  hostServer = createDashboardStandin({ repoRoot: ROOT, launcherPort: PORT, secret: SECRET, recentDirs: [workspace], chatCwd: workspace, mintLink: () => gatewayMock.mintLink() });
  hostServer.csp = dashboardCsp;
  await new Promise((ok) => hostServer.listen(hostPort, '127.0.0.1', ok));

  const pw = await loadPlaywright(depsRoot);
  browser = await pw.chromium.launchPersistentContext(path.join(runDir, 'browser-profile'), {
    executablePath: CHROME,
    headless: true,
    viewport: { width: 1400, height: 900 },
    ignoreHTTPSErrors: true, // the edge's certificate is a throwaway
    args: edgeBrowserArgs(edge),
  });
  const shot = async (page, name) => {
    const file = path.join(runDir, `${name}.png`);
    await page.screenshot({ path: file }).catch(() => {});
    sampleFiles.push(file);
  };

  // ------------------------------------------------------------ the dashboard at an address with no route to VS Code
  const page = browser.pages()[0] || (await browser.newPage());
  const pageErrors = [];
  const policyNotes = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  page.on('console', (m) => {
    if (/Content Security Policy|Refused to/i.test(m.text())) policyNotes.push(m.text().slice(0, 240));
  });
  // The frame port is the viewer's own 127.0.0.1 here, which is this machine: the probe would succeed and hide
  // the very situation under test, a viewer on another machine, so it is made to fail.
  await page.route('**/_vscp-probe', (route) => route.abort('connectionrefused'));
  // The lapse check below needs the tunnel asked every 1.5 s instead of every 45 s.
  await page.addInitScript(() => {
    window.__vscodePaneTunnelPingMs = 1500;
    // What the page opened in tabs, for the failure report.
    window.__opened = [];
    const open = window.open.bind(window);
    window.open = (...a) => {
      window.__opened.push(String(a[0]).replace(/\/vsc-[A-Za-z0-9_-]+/, '/vsc-<key>'));
      return open(...a);
    };
  });
  edge.protect(HOSTS.ide); // the VS Code tunnel wants a sign-in; the dashboard's own tunnel has already signed this viewer in
  await page.goto(`${DASH}/apps/vscode-pane`);
  const origin = await page.evaluate(() => location.origin);
  must('the dashboard page is at the tunnel\'s https address, not a local port', origin === DASH, origin);

  const notice = page.locator('[data-testid="vscode-pane-unreachable"]');
  await notice.waitFor({ timeout: 60_000 }).catch(() => {});
  const noticeText = (await notice.innerText().catch(() => '')) || '';
  must('with no route to VS Code the pane says so, naming this address, and offers to set up a tunnel',
    /cannot load at this address/.test(noticeText) && noticeText.includes(HOSTS.dash) && (await page.locator('[data-testid="vscode-pane-tunnel-set-up"]').count()) === 1, noticeText.slice(0, 200));
  check('the port forward stays on offer next to it', /ssh -L/.test(noticeText));
  check('no VS Code frame exists yet (it would only show a connection error)', (await page.locator('iframe[title="VS Code"]').count()) === 0);
  await shot(page, '1-notice');

  // ------------------------------------------------------------ set up
  // Changing one's mind: Back closes the port that "Set up a tunnel" opened, and the notice returns.
  await page.locator('[data-testid="vscode-pane-tunnel-set-up"]').click();
  const firstTarget = page.locator('[data-testid="vscode-pane-tunnel-target"]');
  await firstTarget.waitFor({ timeout: 20_000 }).catch(() => {});
  const firstPort = Number((/:(\d+)$/.exec((await firstTarget.textContent().catch(() => '')) || '') || [])[1] || 0);
  check('"Set up a tunnel" opens a port the panel names', firstPort > 0 && !(await refused('127.0.0.1', firstPort)), String(firstPort));
  await page.locator('[data-testid="vscode-pane-tunnel-back"]').click();
  const noticeBack = await notice.waitFor({ timeout: 20_000 }).then(() => true, () => false);
  const closedAgain = await until(() => refused('127.0.0.1', firstPort), 10_000, 250);
  check('Back with no address saved closes that port and returns to the notice', noticeBack && !!closedAgain && ((await api('GET', '/api/tunnel')).json || {}).enabled === false);
  await page.locator('[data-testid="vscode-pane-tunnel-set-up"]').click();
  const targetEl = page.locator('[data-testid="vscode-pane-tunnel-target"]');
  await targetEl.waitFor({ timeout: 20_000 }).catch(() => {});
  const targetText = (await targetEl.textContent().catch(() => '')) || '';
  const portMatch = /^http:\/\/127\.0\.0\.1:(\d+)$/.exec(targetText.trim());
  must('"Set up a tunnel" opens a port and names it: http://127.0.0.1:<port>', !!portMatch, targetText);
  tunnelPort = Number(portMatch[1]);
  session = (await api('GET', '/api/session')).json;
  check('that is the port the launcher reports, and it is not one of its other ports', session.tunnel.enabled && session.tunnel.port === tunnelPort && ![PORT, framePort, hostPort, edge.port].includes(tunnelPort), JSON.stringify(session.tunnel));
  const external = Object.values(os.networkInterfaces()).flat().filter((a) => a && !a.internal && a.family === 'IPv4').map((a) => a.address);
  const reachable = [];
  for (const addr of external) if (!(await refused(addr, tunnelPort))) reachable.push(addr);
  check('the port accepts connections on loopback only', !(await refused('127.0.0.1', tunnelPort)) && reachable.length === 0, `other interfaces checked: ${external.length}; answering: ${reachable.join(', ') || 'none'}`);
  const none = await rawRequest({ port: tunnelPort, path: `${keyPath}/_vscp-ping`, headers: { host: `localhost:${tunnelPort}` } });
  check('with no address saved the port serves nothing (503)', none.status === 503, String(none.status));
  const logMark = launcherLogFile().length; // what the launcher refuses from here on would be the tunnel's own traffic
  check('opening the port did not touch the checkout\'s app.json', crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, 'app.json'))).digest('hex') === manifestBefore);
  await shot(page, '2-setup');

  // An address that cannot work is refused with the reason, and nothing is saved.
  const input = page.locator('[data-testid="vscode-pane-tunnel-input"]');
  const save = page.locator('[data-testid="vscode-pane-tunnel-save"]');
  const errorText = async () => (await page.locator('[data-testid="vscode-pane-tunnel-error"]').innerText({ timeout: 5000 }).catch(() => '')) || '';
  await input.fill('http://ide.tun.test');
  await save.click();
  const httpErr = await until(errorText, 8000);
  check('an http address is refused with the reason', /https/i.test(httpErr || ''), httpErr);
  await input.fill('https://ide.tun.test:8443');
  await save.click();
  const portErr = await until(async () => { const t = await errorText(); return t && t !== httpErr ? t : t && /port/i.test(t) ? t : ''; }, 8000);
  check('an address with another port is refused with the reason', /port/i.test(portErr || ''), portErr);
  check('neither was saved', ((await api('GET', '/api/tunnel')).json || {}).origin === null);

  // ------------------------------------------------------------ save the address; the tunnel wants a sign-in
  await input.fill(`${HOSTS.ide.toUpperCase()}/some/pasted/path`);
  await save.click();
  const answersFail = page.locator('[data-testid="vscode-pane-tunnel-checks"] li[data-check="answers"][data-state="fail"]');
  await answersFail.waitFor({ timeout: 40_000 }).catch(() => {});
  session = (await api('GET', '/api/session')).json;
  check('the pasted address is kept as https://ide.tun.test, with the dashboard page that was used', session.tunnel.origin === IDE && session.tunnel.dashboards.length === 1 && session.tunnel.dashboards[0] === DASH, JSON.stringify(session.tunnel));
  const states = await page.locator('[data-testid="vscode-pane-tunnel-checks"] li').evaluateAll((els) => els.map((e) => `${e.dataset.check}:${e.dataset.state}`));
  check('the first check fails while the tunnel wants a sign-in, and the others wait', states.join(' ') === 'answers:fail allowed:todo loads:todo', states.join(' '));
  const problem = (await page.locator('[data-testid="vscode-pane-tunnel-problem"]').innerText().catch(() => '')) || '';
  check('it says what to do: check the port and sign in in a tab', /forwards to port/.test(problem) && problem.includes(String(tunnelPort)) && /sign in/i.test(problem), problem);
  check('the tunnel\'s port answered nothing to the browser while it was not signed in (the sign-in is the tunnel\'s, not the launcher\'s)', edge.seen('/_vscp-ping').every((l) => l.status !== 200));
  await shot(page, '3-sign-in-needed');
  // Something that reaches the port with the wrong Host is refused, and the panel says which header it was.
  const refusedAt = await rawRequest({ port: tunnelPort, path: `${keyPath}/_vscp-ping`, headers: { host: 'evil.example' } });
  const refusedText = await until(async () => {
    const t = (await page.locator('[data-testid="vscode-pane-tunnel-problem"]').innerText().catch(() => '')) || '';
    return /Something reached port/.test(t) ? t : '';
  }, 20_000, 500);
  check('a request the port refused is named under the failed check, with the header that differed', refusedAt.status === 421 && /Something reached port \d+ and was refused: its Host header was "evil\.example"/.test(refusedText || ''), `${refusedAt.status}: ${(refusedText || '').slice(-140)}`);

  // Sign in in a tab of its own: a sign-in cannot happen inside a frame.
  const signIn = async (click) => {
    const tabPromise = browser.waitForEvent('page', { timeout: 20_000 });
    tabPromise.catch(() => {});
    let clickError = null;
    await click().catch((e) => {
      clickError = String(e.message).split('\n').slice(0, 8).join(' | ');
    });
    const tab = await tabPromise.catch(async (e) => {
      const opened = await page.evaluate(() => window.__opened).catch(() => null);
      throw new Error(`${String(e.message).split('\n')[0]}; click: ${clickError || 'done'}; the page asked to open ${JSON.stringify(opened)}; the tunnel saw ${edge.seen('_vscp-tunnel').length} sign-in page requests`);
    });
    await tab.waitForLoadState('domcontentloaded').catch(() => {});
    const link = tab.locator('#edge-signin');
    const shown = await link.waitFor({ timeout: 10_000 }).then(() => true, () => false);
    if (shown) await link.click();
    await tab.waitForLoadState('domcontentloaded').catch(() => {});
    const text = await until(async () => { const t = await tab.locator('body').innerText().catch(() => ''); return /works/.test(t) ? t : ''; }, 10_000);
    const url = tab.url();
    await tab.close().catch(() => {});
    return { shown, text: text || '', url };
  };
  const first = await signIn(() => page.locator('[data-testid="vscode-pane-tunnel-open-signin"]').click({ timeout: 8000 }));
  check('"Open the tunnel in a tab" opens a tab on the tunnel, which asks for the sign-in', first.shown);
  check('after the sign-in that tab is the launcher\'s page saying the tunnel works', /The tunnel for VS Code works/.test(first.text) && first.url.startsWith(`${IDE}${keyPath}/_vscp-tunnel`), `${first.text.slice(0, 60)} @ ${first.url}`);

  // ------------------------------------------------------------ Kiro Crew has not allowed the address yet
  await page.locator('[data-testid="vscode-pane-tunnel-again"]').click();
  const allowedFail = page.locator('[data-testid="vscode-pane-tunnel-checks"] li[data-check="allowed"][data-state="fail"]');
  await allowedFail.waitFor({ timeout: 40_000 }).catch(() => {});
  const states2 = await page.locator('[data-testid="vscode-pane-tunnel-checks"] li').evaluateAll((els) => els.map((e) => `${e.dataset.check}:${e.dataset.state}`));
  check('signed in, the tunnel answers; the dashboard\'s policy does not yet allow framing it', states2.join(' ') === 'answers:ok allowed:fail loads:todo', `${states2.join(' ')}; ${policyNotes.slice(-1).join('')}`);
  const problem2 = (await page.locator('[data-testid="vscode-pane-tunnel-problem"]').innerText().catch(() => '')) || '';
  check('it tells the owner where to approve it (Embedded sites on the app\'s page)', /Embedded sites/.test(problem2) && problem2.includes(IDE), problem2);
  check('and, for a copy that is not installed, to add the address to ui.frameSources itself', /not installed/.test(problem2) && /ui\.frameSources/.test(problem2), problem2.slice(0, 200));
  check('the checkout\'s app.json is still untouched', crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, 'app.json'))).digest('hex') === manifestBefore);
  await shot(page, '4-needs-approval');

  // The owner approves the address on the app's page; the dashboard's next page load carries it in frame-src.
  approved.add(IDE);
  await page.locator('[data-testid="vscode-pane-tunnel-reload"]').click();

  // ------------------------------------------------------------ the workbench in the pane, over the tunnel
  const iframe = page.locator('iframe[title="VS Code"]');
  await iframe.waitFor({ state: 'attached', timeout: 90_000 }).catch(() => {});
  const src = (await iframe.first().getAttribute('src').catch(() => '')) || '';
  must('once approved, the pane frames the workbench from the tunnel\'s address', src.startsWith(`${IDE}${keyPath}/`), src);
  check('with no VS Code frame before that, and no notice now', (await page.locator('[data-testid="vscode-pane-unreachable"]').count()) === 0 && (await page.locator('[data-testid="vscode-pane-tunnel-setup"]').count()) === 0);
  const frame = page.frameLocator('iframe[title="VS Code"]');
  const workbenchUp = await frame.locator('.monaco-workbench').waitFor({ timeout: 150_000 }).then(() => true, () => false);
  must('VS Code\'s workbench renders in the pane through the tunnel', workbenchUp, `${policyNotes.slice(-2).join(' | ')} ${pageErrors.slice(0, 2).join('; ')}`);
  await shot(page, '5-workbench');
  const wbFrame = page.frames().find((f) => f.url().startsWith(`${IDE}${keyPath}/`));
  const settings = wbFrame ? await wbFrame.evaluate(() => (document.getElementById('vscode-workbench-web-configuration') || {}).getAttribute?.('data-settings') || '').catch(() => '') : '';
  check('the workbench was told the address the browser used (remoteAuthority), not the loopback Host the tunnel dialled', /"remoteAuthority":"ide\.tun\.test"/.test(settings), (/"remoteAuthority":"[^"]*"/.exec(settings) || [''])[0]);
  check('its WebSocket went through the tunnel\'s port', edge.log.some((l) => l.via === 'upgrade' || (l.status === 101 && l.host === HOSTS.ide)));

  // Reaching the bridge, files and state works as over a port forward.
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

  // Secrets: the cookies that carry the key must work in a frame on the tunnel's https origin.
  const secretValue = `tunnel-secret-${crypto.randomBytes(6).toString('hex')}`;
  const setSecret = await api('POST', '/api/secret-probe', { op: 'set', value: secretValue });
  const getSecret = await api('POST', '/api/secret-probe', { op: 'get' });
  check('a secret stored through VS Code\'s secret storage reads back', !!(setSecret.json && setSecret.json.ok && getSecret.json && getSecret.json.value === secretValue), JSON.stringify({ set: setSecret.json && setSecret.json.ok, get: getSecret.json && getSecret.json.value === secretValue }));
  const jar = (await browser.cookies(`${IDE}/`)).filter((c) => c.name.startsWith('vscode-'));
  check('its key cookies are Secure, SameSite=None and partitioned, as a frame needs', jar.length === 2 && jar.every((c) => c.secure && c.sameSite === 'None' && c.partitionKey), JSON.stringify(jar.map((c) => ({ n: c.name, s: c.sameSite, p: c.partitionKey }))));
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

  // The Kiro Crew tab: the page signs it in with a link the dashboard mints, and the chat is drawn over its view.
  const kc = await until(async () => { const s = (await api('GET', '/api/session')).json; return s && s.kc && s.kc.connected ? s.kc : null; }, 60_000, 500);
  check('the Kiro Crew tab is signed in (the page minted a link with the dashboard\'s own session)', !!kc, JSON.stringify(kc && { connected: kc.connected }));
  await page.click('[data-testid="vscode-pane-menu-button"]');
  await page.click('[data-testid="vscode-pane-crew-reveal"]');
  const overlay = await until(async () => {
    const f = page.frames().find((x) => x.url().startsWith(`${IDE}${keyPath}/`));
    if (!f) return null;
    return f.evaluate(() => {
      const b = document.querySelector('[data-vscp-kc-overlay]');
      const i = b && b.querySelector('iframe');
      const w = [...document.querySelectorAll('iframe.webview')].find((x) => /extensionid=kiro-crew\.kiro-crew-bridge/i.test(x.getAttribute('src') || ''));
      if (!b || !i || !w || getComputedStyle(b).display === 'none') return null;
      const r = b.getBoundingClientRect();
      const q = w.getBoundingClientRect();
      return { src: i.getAttribute('src'), same: Math.abs(r.left - q.left) < 2 && Math.abs(r.top - q.top) < 2 && Math.abs(r.width - q.width) < 2 && Math.abs(r.height - q.height) < 2 };
    }).catch(() => null);
  }, 60_000, 500);
  check('the Kiro Crew tab\'s view is covered by the chat, framed from the tunnel\'s own origin and sized to the view', !!overlay && /^\/embed\//.test(overlay.src || '') && overlay.same, JSON.stringify(overlay));
  const chatText = await until(async () => {
    const f = page.frames().find((x) => x.url().startsWith(`${IDE}/embed/`));
    return f ? f.evaluate(() => (document.body && document.body.innerText) || '').then((t) => (/Kiro Crew mock dashboard/.test(t) ? t : '')).catch(() => '') : '';
  }, 30_000, 500);
  check('the dashboard\'s chat page renders there, reached through the tunnel', /Kiro Crew mock dashboard/.test(chatText || ''), (chatText || '').slice(0, 60));
  await shot(page, '6-chat-overlay');

  // The menu reports the route, and offers the workbench in a tab of its own.
  await page.click('[data-testid="vscode-pane-menu-button"]');
  const stateLine = (await page.locator('[data-testid="vscode-pane-tunnel-state"]').innerText({ timeout: 5000 }).catch(() => '')) || '';
  check('the menu says VS Code is loading through the tunnel, and offers a tab of its own and turning it off',
    /through the tunnel at ide\.tun\.test/.test(stateLine) && (await page.locator('[data-testid="vscode-pane-tunnel-open"]').count()) === 1 && (await page.locator('[data-testid="vscode-pane-tunnel-turn-off"]').count()) === 1, stateLine);
  await page.keyboard.press('Escape');

  // ------------------------------------------------------------ another site cannot frame the tunnel
  // (The edge's sign-in is off for this: the question is the launcher's own frame-ancestors, not the edge's cookie.)
  edge.protect(HOSTS.ide, false);
  edge.page(HOSTS.other, () => `<!doctype html><title>other site</title><script>window.__msgs=[];addEventListener('message',function(e){window.__msgs.push(e.origin)})</script><iframe id="f" src="${IDE}${keyPath}/_vscp-tunnel-probe" style="width:300px;height:100px"></iframe>`);
  const other = await browser.newPage();
  await other.goto(`https://${HOSTS.other}/`);
  await sleep(4000);
  const otherFrames = other.frames().filter((f) => f !== other.mainFrame());
  const otherMsgs = await other.evaluate(() => window.__msgs).catch(() => null);
  const shownThere = otherFrames.some((f) => f.url().startsWith(IDE));
  check('a page on another site that learned the key cannot frame the tunnel (frame-ancestors lists only the dashboard)', !shownThere && Array.isArray(otherMsgs) && otherMsgs.length === 0, `frames ${otherFrames.map((f) => f.url().replace(/vsc-[^/]+/, 'vsc-<key>').slice(0, 60))}; messages ${JSON.stringify(otherMsgs)}`);
  await other.close();
  edge.protect(HOSTS.ide);

  // ------------------------------------------------------------ the tunnel's sign-in lapses
  const lapse = page.locator('[data-testid="vscode-pane-tunnel-lapse"]');
  check('no warning while the tunnel answers', (await lapse.count()) === 0);
  edge.expire();
  const lapsed = await lapse.waitFor({ timeout: 40_000 }).then(() => true, () => false);
  check('when the tunnel stops answering (its sign-in ended) the pane says so, with a way to sign in again', lapsed && /stopped answering/.test((await lapse.innerText().catch(() => '')) || ''));
  await shot(page, '7-lapse');
  const again = await signIn(() => page.locator('[data-testid="vscode-pane-tunnel-lapse-signin"]').click({ timeout: 8000 }));
  check('signing in again in a tab works', /The tunnel for VS Code works/.test(again.text), again.text.slice(0, 60));
  const cleared = await lapse.waitFor({ state: 'detached', timeout: 40_000 }).then(() => true, () => false);
  check('and the warning goes away by itself once the tunnel answers again', cleared);
  check('the workbench in the pane was not reloaded by any of that', (await page.locator('iframe[title="VS Code"]').count()) === 1);

  // The menu's "Open VS Code in its own tab": the same workbench address on the tunnel, loaded by a browser tab of its own.
  await page.click('[data-testid="vscode-pane-menu-button"]');
  const [own] = await Promise.all([browser.waitForEvent('page', { timeout: 20_000 }), page.click('[data-testid="vscode-pane-tunnel-open"]')]).catch(() => [null]);
  if (own) await own.waitForLoadState('domcontentloaded').catch(() => {});
  const ownUrl = own ? own.url() : '';
  const ownUp = own ? await own.locator('.monaco-workbench').waitFor({ timeout: 90_000 }).then(() => true, () => false) : false;
  check('"Open VS Code in its own tab" opens the workbench from the tunnel in a tab of its own', !!own && ownUrl.startsWith(`${IDE}${keyPath}/`) && /[?&]vscpTab=/.test(ownUrl) && ownUp, ownUrl);
  if (own) await own.close().catch(() => {});

  // ------------------------------------------------------------ turn it off
  await page.click('[data-testid="vscode-pane-menu-button"]');
  await page.click('[data-testid="vscode-pane-tunnel-turn-off"]');
  const closed = await until(() => refused('127.0.0.1', tunnelPort), 15_000, 300);
  check('"Turn the tunnel off" closes the port', !!closed);
  session = (await api('GET', '/api/session')).json;
  check('and forgets the address, the dashboard pages and the state file', session.tunnel.enabled === false && session.tunnel.origin === null && session.tunnel.dashboards.length === 0 && !fs.existsSync(path.join(dataDir, 'state', 'tunnel.json')), JSON.stringify(session.tunnel));
  const backToNotice = await notice.waitFor({ timeout: 30_000 }).then(() => true, () => false);
  check('the pane is back to the notice, with the tunnel offered again', backToNotice && (await page.locator('[data-testid="vscode-pane-tunnel-set-up"]').count()) === 1);
  check('the checkout\'s app.json was never edited by any of this', crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, 'app.json'))).digest('hex') === manifestBefore);

  // (The one request this run sent with a wrong Host, to see the panel name it, is not the tunnel's own.)
  const refusals = launcherLogFile().slice(logMark).split('\n').filter((l) => /refused tunnel/.test(l) && !/host=evil\.example\b/.test(l));
  check('the launcher refused none of the tunnel\'s own traffic (Host, Origin and X-Forwarded-Host were what it expects)', refusals.length === 0, refusals.slice(0, 3).join(' | '));

  // ------------------------------------------------------------ nothing listens beyond loopback
  const pids = descendantsOf(launcher.pid);
  pids.add(process.pid);
  const rows = listenersOf(pids);
  if (rows === null) console.log('SKIP  listener sweep: `ss` is not available');
  else {
    const wide = rows.filter((r) => !/^(127\.0\.0\.1|\[::1\]):\d+$/.test(r.local));
    check('every port this run listened on is on 127.0.0.1', rows.length > 0 && wide.length === 0, `${rows.length} listeners; not loopback: ${wide.map((r) => r.local).join(', ') || 'none'}`);
  }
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
    console.log('--- launcher log tail');
    console.log(mask(launcherLogFile().split('\n').slice(-30).join('\n')));
    console.log(mask(launcherLog.split('\n').slice(-10).join('\n')));
  }
  await cleanup();
  console.log(`${results.length - failed.length}/${results.length} checks passed`);
  for (const f of failed) console.log(`  FAILED: ${f.name}`);
  if (sampleFiles.length) console.log(`screenshots in ${runDir}`);
  if (!KEEP && !failed.length) fs.rmSync(runDir, { recursive: true, force: true });
  else console.log(`kept ${runDir}`);
  process.exit(failed.length ? 1 : 0);
}
