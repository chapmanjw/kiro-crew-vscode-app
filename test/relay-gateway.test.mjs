// The gateway route module (backend/gateway_relay.py), run for real: a stand-in for the part of the Kiro
// Crew gateway it lives in (scripts/lib/relay-gateway.py: the route table that loads the module, a sign-in, a
// CSRF rule and the gateway's own response headers) in front of a stub of the launcher's frame port. The
// stub records every request it is sent, so each test can say what reached it and what did not.
//
// Needs Python with aiohttp. The Python of a Kiro Crew runtime has it (RELAY_PYTHON for the interpreter,
// RELAY_PYTHONPATH for its site-packages when they are not on its own path); with it the stand-in uses
// Kiro Crew's own route registry, with any other Python a copy of that registry's rules. Without
// one every test here is skipped. The launcher's side is test/relay-e2e.test.mjs.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { ROOT, raw, sleep } from './support/launcher-fixture.mjs';
import { echoUpgrades, wsConnect } from './support/mini-ws.mjs';
import { serializeFrameState } from '../backend/lib/framestate.mjs';
import { MINT_PATH, CLIENT_COOKIE, PATH_COOKIE, VIEWER_COOKIE } from '../backend/lib/secretkey.mjs';

const PREFIX = '/api/apps/vscode-pane';
const KEY = 'AbCdEfGh12345678';
const BASE = `/vsc-${KEY}`;
const DASH = 'https://dash.example.com';
const LOOP = 'http://localhost:5476';
const EVIL = 'https://evil.test';
const SESSION = 'harness_session=ok';
const HALF = crypto.randomBytes(32).toString('base64url');
const VIEWER = 'V'.repeat(32);

// ------------------------------------------------------------------ what it runs on

/** `promise`'s value, or `fallback` when it has not settled in `ms` (a rejection is `fallback` too). The timer does not outlive the wait. */
function within(promise, ms, fallback = null) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    Promise.resolve(promise).then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

/** What is undone when the file's tests end: `[name, async fn]`, last made first undone. */
const cleanups = [];
after(async () => {
  for (const [name, fn] of cleanups.reverse()) {
    const done = await within(fn().then(() => true, () => true), 8000, false);
    if (!done) console.error(`cleanup timed out: ${name}`);
  }
});
const tmpDir = (what = 'data folder') => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vscp-relay-gw-'));
  cleanups.push([what, async () => fs.rmSync(d, { recursive: true, force: true })]);
  return d;
};

const pythonPath = () => process.env.RELAY_PYTHONPATH || process.env.PYTHONPATH || '';
function findPython() {
  for (const py of [process.env.RELAY_PYTHON, 'python3', 'python'].filter(Boolean)) {
    const r = spawnSync(py, ['-c', 'import aiohttp'], { env: { ...process.env, PYTHONPATH: pythonPath() }, encoding: 'utf8' });
    if (r.status === 0) return py;
  }
  return null;
}
let kiroHome = null;
/** The environment for the stand-in gateway: Kiro Crew writes under its home when it is imported, so never the real one. */
function pyEnv() {
  if (!kiroHome) kiroHome = tmpDir('Kiro Crew home stand-in');
  return { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONPATH: pythonPath(), KIROCREW_HOME: kiroHome };
}
const PYTHON = findPython();
const skip = PYTHON ? false : 'needs a Python with aiohttp (RELAY_PYTHON, and RELAY_PYTHONPATH for its packages)';

// ------------------------------------------------------------------ the stub frame port

const DOC = '<!doctype html><title>workbench</title>';
const bigChunk = (i) => Buffer.alloc(64 * 1024, i % 251);
const BIG_CHUNKS = 80; // 5 MiB
const bigHash = () => {
  const h = crypto.createHash('sha256');
  for (let i = 0; i < BIG_CHUNKS; i++) h.update(bigChunk(i));
  return h.digest('hex');
};

/** A stand-in for the launcher's frame port: records every request, answers what the tests ask for. */
async function startStub(label = "") {
  const state = { dropNext: 0 };
  const log = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      log.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
      if (state.dropNext > 0 && req.url.startsWith(BASE)) {
        state.dropNext--;
        req.socket.destroy(); // a connection that was closed under the route
        return;
      }
      respond(req, res, Buffer.concat(chunks));
    });
  });
  echoUpgrades(server);
  server.onUpgrade = (req) => log.push({ method: 'UPGRADE', url: req.url, headers: req.headers, body: Buffer.alloc(0) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  function respond(req, res, body) {
    const u = new URL(req.url, 'http://stub');
    const p = u.pathname;
    const send = (status, headers, payload = '') => {
      const b = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
      res.writeHead(status, { 'content-length': b.length, ...headers });
      res.end(b);
    };
    if (p === MINT_PATH) {
      if (req.method !== 'POST') return send(405, { 'content-type': 'application/json' }, '{"error":"method not allowed"}');
      return send(200, { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' }, Buffer.alloc(32, 7));
    }
    if (p !== BASE && !p.startsWith(`${BASE}/`)) return send(404, { 'content-type': 'application/json' }, '{"error":"not found"}');
    const rest = p.slice(BASE.length);
    switch (rest) {
      case '':
      case '/':
        return send(
          200,
          {
            'content-type': 'text/html; charset=utf-8',
            'content-security-policy': "default-src 'self'; frame-src 'self'",
            'x-frame-options': 'DENY',
            'strict-transport-security': 'max-age=31536000',
            server: 'stub',
            'x-powered-by': 'stub',
            'clear-site-data': '"cache", "storage"',
            'service-worker-allowed': '/',
            'cache-control': 'no-store',
            'set-cookie': [
              `${CLIENT_COOKIE}=${HALF}; HttpOnly; Max-Age=34560000; Path=/; SameSite=None; Secure; Partitioned`,
              `${PATH_COOKIE}=${MINT_PATH}; Path=/; SameSite=None; Secure; Partitioned`,
              `${VIEWER_COOKIE}=${VIEWER}; Path=/; HttpOnly; SameSite=None; Secure; Partitioned`,
              'vscode-other=1; Domain=example.com; Path=/x; Max-Age=5',
              'Vscode.Theme=dark; Path=/',
              'dashboard_session=evil; Path=/; HttpOnly',
              'mc_token_1=evil; Path=/',
              'vscp-viewerX=evil; Path=/',
            ],
          },
          DOC,
        );
      case '/big': {
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': BIG_CHUNKS * 64 * 1024 });
        let i = 0;
        const next = () => {
          while (i < BIG_CHUNKS) if (!res.write(bigChunk(i++))) return res.once('drain', next);
          return res.end();
        };
        return next();
      }
      case '/big-chunked': {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        let i = 0;
        const next = () => {
          while (i < BIG_CHUNKS) if (!res.write(bigChunk(i++))) return res.once('drain', next);
          return res.end();
        };
        return next();
      }
      case '/gz': {
        const z = zlib.gzipSync(Buffer.from('compressed body'));
        return send(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip', vary: 'Accept-Encoding' }, z);
      }
      case '/range':
        if (req.headers.range === 'bytes=0-9') return send(206, { 'content-type': 'text/plain', 'content-range': 'bytes 0-9/100', 'accept-ranges': 'bytes' }, '0123456789');
        return send(200, { 'content-type': 'text/plain', 'accept-ranges': 'bytes' }, '0123456789'.repeat(10));
      case '/cond':
        if (req.headers['if-none-match'] === '"v1"') {
          res.writeHead(304, { etag: '"v1"', 'cache-control': 'max-age=60' });
          return res.end();
        }
        return send(200, { 'content-type': 'text/plain', etag: '"v1"', 'cache-control': 'max-age=60' }, 'the body');
      case '/redirect-abs':
        return send(302, { location: `http://127.0.0.1:${port}${BASE}/next?x=1` });
      case '/redirect-localhost':
        return send(302, { location: `http://localhost:${port}${BASE}/next` });
      case '/redirect-mint':
        return send(307, { location: `http://127.0.0.1:${port}${MINT_PATH}` });
      case '/redirect-rel':
        return send(302, { location: 'next?x=1' });
      case '/redirect-root':
        return send(302, { location: `${PREFIX}${BASE}/next` });
      case '/redirect-foreign':
        return send(302, { location: 'https://foreign.test/x' });
      case '/truncated':
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': 100_000 });
        res.write(Buffer.alloc(1000, 1));
        return setTimeout(() => res.socket.destroy(), 50);
      case '/error500':
        return send(500, { 'content-type': 'text/plain' }, 'boom');
      case '/echo':
        return send(200, { 'content-type': 'application/json' }, JSON.stringify({ method: req.method, type: req.headers['content-type'] || null, body: body.toString('latin1') }));
      default:
        return send(200, { 'content-type': 'text/plain' }, `ok:${rest}`);
    }
  }

  const stub = {
    port,
    log,
    state,
    /** The requests recorded since the last call. */
    take: () => log.splice(0, log.length),
    close: () =>
      new Promise((r) => {
        server.closeAllConnections?.();
        server.close(r);
      }),
  };
  cleanups.push([`stub ${label} ${port}`, () => stub.close()]);
  return stub;
}

// ------------------------------------------------------------------ the stand-in gateway

async function startGateway({ dataDir, allowed = [DASH, LOOP], registry = process.env.RELAY_REGISTRY || 'auto', realPrincipals = false }) {
  const child = spawn(
    PYTHON,
    [path.join(ROOT, 'scripts', 'lib', 'relay-gateway.py'), '--app-dir', ROOT, '--data-dir', dataDir, '--auth-cookie', SESSION, ...(realPrincipals ? [] : ['--test-principals']), '--registry', registry, ...allowed.flatMap((o) => ['--allowed-origin', o])],
    { env: pyEnv(), stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let stderr = '';
  child.stderr.on('data', (c) => {
    stderr += c.toString();
  });
  const info = await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error(`the stand-in gateway did not start: ${stderr}`)), 30_000);
    child.stdout.on('data', (c) => {
      buf += c.toString();
      const line = buf.split('\n').find((l) => l.startsWith('{'));
      if (line) {
        clearTimeout(timer);
        resolve(JSON.parse(line));
      }
    });
    child.on('exit', (code) => reject(new Error(`the stand-in gateway exited (${code}): ${stderr}`)));
  });
  const exited = new Promise((r) => child.on('exit', (code, signal) => r({ code, signal })));
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode) return;
    child.kill('SIGTERM');
    const done = await within(exited, 5000);
    if (!done) child.kill('SIGKILL');
  };
  cleanups.push([`gateway ${info.port}`, stop]);
  return { ...info, child, exited, stop, stderr: () => stderr };
}

/** A data folder the way the launcher keeps it: state/frame.json names the frame port. */
function dataDirFor(port) {
  const dir = tmpDir();
  fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
  if (port) fs.writeFileSync(path.join(dir, 'state', 'frame.json'), serializeFrameState({ port }));
  return dir;
}

async function setup(opts = {}) {
  const stub = await startStub("shared");
  const dataDir = dataDirFor(stub.port);
  const gw = await startGateway({ dataDir, ...opts });
  /** One request through the gateway, signed in unless `cookie` says otherwise. */
  const call = (p, { method = 'GET', headers = {}, body, cookie = SESSION } = {}) => raw(gw.port, { method, path: `${PREFIX}${p}`, headers: { ...(cookie ? { cookie } : {}), ...headers }, body });
  const ws = (p, { headers = {}, protocols = [], cookie = SESSION } = {}) => wsConnect({ port: gw.port, path: `${PREFIX}${p}`, protocols, headers: { ...(cookie ? { cookie } : {}), ...headers } });
  return { stub, dataDir, gw, call, ws };
}

const env = PYTHON ? await setup() : null;
const jsonOf = (r) => JSON.parse(r.body.toString());
const setCookies = (r) => [].concat(r.headers['set-cookie'] || []);
const cookieNames = (r) => setCookies(r).map((c) => c.split('=')[0]).sort();

// ------------------------------------------------------------------ the tests

test('the route table: GET and POST at every depth the workbench uses, nothing at any other', { skip }, async () => {
  const { call, stub, gw } = env;
  assert.equal(gw.routes, 96, '24 depths, with and without a trailing slash, two methods');
  assert.ok(['real', 'copy'].includes(gw.registry));
  stub.take();
  const deep = (n) => `${BASE}/${Array.from({ length: n - 1 }, (_, i) => `s${i}`).join('/')}`;
  assert.equal((await call(`${BASE}/`, { headers: { origin: DASH } })).status, 200);
  assert.equal((await call(BASE, { headers: { origin: DASH } })).status, 200, 'without the trailing slash');
  assert.equal((await call(deep(2))).status, 200);
  assert.equal((await call(`${deep(15)}/`)).status, 200, 'the deepest of VS Code\'s own files are about 14 below the key');
  assert.equal((await call(deep(24))).status, 200, 'the last depth');
  assert.equal((await call(`${deep(24)}/`)).status, 200);
  assert.equal(stub.take().length, 6);
  assert.equal((await call(deep(25))).status, 404, 'one deeper is not a route');
  assert.equal(stub.take().length, 0);
  // Other methods and other paths are not routes.
  for (const method of ['PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
    const r = await call(`${BASE}/x`, { method, headers: { origin: DASH } });
    assert.ok([404, 405].includes(r.status), `${method} ${r.status}`);
  }
  assert.equal(stub.take().length, 0, 'none of those reached the launcher');
});

test('only the machine owner\'s own dashboard session: an app\'s token, the internal secret, a teammate or a claimless caller is refused alone', { skip }, async () => {
  const { call, stub } = env;
  stub.take();
  assert.equal((await call(`${BASE}/`, { cookie: null, headers: { origin: DASH } })).status, 401, 'the gateway\'s own gate comes first');
  for (const principal of ['app', 'non-dashboard', 'internal', 'claimless', 'teammate', 'allowlist']) {
    const r = await call(`${BASE}/`, { headers: { origin: DASH, 'x-test-principal': principal } });
    assert.equal(r.status, 403, principal);
    assert.match(r.body.toString(), /not available to this credential/, principal);
    assert.equal(stub.take().length, 0, `${principal}: nothing reaches the launcher`);
  }
  assert.equal((await call(`${BASE}/`, { headers: { origin: DASH } })).status, 200);
  assert.equal(stub.take().length, 1);
});

// The owner predicate is Kiro Crew's own function; it can be checked here only where the package imports.
const hasOwnerPredicate = !!PYTHON && spawnSync(PYTHON, ['-B', '-c', 'from kiro_crew.dashboard.handlers import source_providers'], { env: pyEnv(), encoding: 'utf8' }).status === 0;

test('the machine owner\'s session passes Kiro Crew\'s real host-owner predicate, which runs unshimmed here', { skip: skip || (hasOwnerPredicate ? false : 'needs Kiro Crew importable (RELAY_PYTHONPATH)') }, async () => {
  // Every other test runs the same owner check through the stand-in with its request headers. This one runs with none, so the
  // real predicate decides the owner's request alone, as the
  // gateway does. The function reads the dashboard app's state, and an error there is a refusal, so the owner would be locked out.
  const gw = await startGateway({ dataDir: dataDirFor(env.stub.port), realPrincipals: true });
  try {
    env.stub.take();
    const r = await raw(gw.port, { path: `${PREFIX}/_vscp-relay-probe`, headers: { cookie: SESSION, origin: DASH } });
    assert.notEqual(r.status, 403, `refused: ${r.body.toString()}`);
    assert.equal(r.status, 404, 'the stub launcher has no such file, so the probe reached the launcher');
    assert.equal(env.stub.take().length, 1);
  } finally {
    await gw.stop();
  }
});

test('which paths are relayed: the workbench\'s key path and the key mint, and nothing that climbs out of them', { skip }, async () => {
  const { call, stub } = env;
  stub.take();
  const refused = [
    '/', '/x', '/embed/chat/x', '/api/session', '/_vscode-cli/other', '/_vscode-cli/', '/vsc-short/x', '/vsc-/x', `/vsc-${'a'.repeat(129)}/x`, '/vsc-bad.key!/x', '/vsc/x', '/x/vsc-AbCdEfGh12345678/',
    `${BASE}/../x`, `${BASE}/./x`, `${BASE}/%2e%2e/x`, `${BASE}/%2E%2E/x`, `${BASE}/%2e/x`, `${BASE}/a%2fb`, `${BASE}/a%2Fb`, `${BASE}/a%5cb`, `${BASE}/a%5Cb`, `${BASE}/a%00b`, `${BASE}/a%0d%0ab`, `${BASE}/a%7fb`, `${BASE}/a\\b`,
  ];
  for (const p of refused) {
    const r = await call(p, { headers: { origin: DASH } });
    assert.ok([404, 400].includes(r.status), `${p}: ${r.status}`);
  }
  assert.equal(stub.take().length, 0, `none of ${refused.length} paths reached the launcher`);
  // What is relayed keeps its path and query as the browser sent them.
  for (const target of [
    `${BASE}/stable-abc/static/a%20b.js?x=1&y=%2F`,
    `${BASE}/vscode-remote-resource?path=%2Fhome%2Fme%2Fa%20b.txt&tkn=x`,
    `${BASE}/?folder=%2Fw&ew=true&q=a%26b%3Dc%2Bd+e%25`,
    `${BASE}/x?q=a|b{c}d^e`,
    `${BASE}/%E2%82%AC/x?q=%E2%82%AC`,
  ]) {
    const r = await call(target, { headers: { origin: DASH } });
    assert.equal(r.status, 200, target);
    assert.equal(stub.take()[0].url, target, 'the browser\'s own encoding, not another');
  }
  const minted = await call(MINT_PATH, { method: 'POST', cookie: `${SESSION}; ${CLIENT_COOKIE}=${HALF}`, headers: { origin: DASH } });
  assert.equal(minted.status, 200);
  assert.equal(minted.body.length, 32);
  assert.equal(stub.take()[0].url, MINT_PATH);
  // A key the launcher does not know is the launcher's 404, not the module's.
  const other = await call('/vsc-OtherKey123456789/x', { headers: { origin: DASH } });
  assert.equal(other.status, 404);
  assert.equal(stub.take().length, 1);
});

test('what the launcher is sent: a short list of headers and two cookies, and where it is', { skip }, async () => {
  const { call, stub } = env;
  stub.take();
  const r = await call(`${BASE}/x.js`, {
    cookie: `${SESSION}; mc_token_1=dash-secret; ${CLIENT_COOKIE}=${HALF}; other=1; ${VIEWER_COOKIE}=${VIEWER}; ${CLIENT_COOKIE}x=no`,
    headers: {
      origin: DASH,
      referer: `${DASH}/apps/vscode-pane`,
      authorization: 'Bearer dashboard-secret',
      'x-kirocrew-proxy': 'sig',
      'x-kirocrew-app-token': 'tok',
      'x-forwarded-for': '203.0.113.9',
      'x-forwarded-host': 'evil.test',
      'x-forwarded-prefix': '/evil',
      'x-original-host': 'evil.test',
      forwarded: 'for=203.0.113.9',
      'x-vscp-relay': '0',
      'x-vscp-public-origin': EVIL,
      'x-real-ip': '203.0.113.9',
      accept: 'text/javascript',
      'accept-language': 'en-US',
      'accept-encoding': 'identity',
      'user-agent': 'a-browser/1.0',
      'if-none-match': '"abc"',
      'sec-fetch-site': 'same-origin',
      range: 'bytes=0-4',
    },
  });
  assert.equal(r.status, 200);
  const [seen] = stub.take();
  assert.equal(seen.method, 'GET');
  const h = seen.headers;
  assert.equal(h.host, `127.0.0.1:${stub.port}`);
  assert.equal(h['x-vscp-relay'], '1', 'the module\'s own claim, whatever the browser sent');
  assert.equal(h['x-vscp-public-origin'], DASH, 'the module\'s own finding, whatever the browser sent');
  assert.equal(h.cookie, `${CLIENT_COOKIE}=${HALF}; ${VIEWER_COOKIE}=${VIEWER}`, 'the two cookies, in the order sent, and nothing else');
  assert.equal(h.origin, `http://127.0.0.1:${stub.port}`, 'the launcher is told its own origin, not the dashboard\'s');
  for (const [name, value] of [['accept', 'text/javascript'], ['accept-language', 'en-US'], ['accept-encoding', 'identity'], ['user-agent', 'a-browser/1.0'], ['if-none-match', '"abc"'], ['sec-fetch-site', 'same-origin'], ['range', 'bytes=0-4']]) {
    assert.equal(h[name], value, name);
  }
  for (const name of ['authorization', 'x-kirocrew-proxy', 'x-kirocrew-app-token', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-prefix', 'x-original-host', 'forwarded', 'x-real-ip', 'referer', 'mc_token_1']) {
    assert.equal(h[name], undefined, `${name} stops at the gateway`);
  }
  assert.equal(Object.keys(h).filter((k) => k.startsWith('x-kirocrew')).length, 0);
  assert.ok(!JSON.stringify(h).includes('dash-secret') && !JSON.stringify(h).includes('dashboard-secret') && !JSON.stringify(h).includes(SESSION), 'no credential of the dashboard\'s anywhere');

  // No Origin from the browser, none made up for the launcher.
  await call(`${BASE}/y.js`, { headers: { accept: '*/*' } });
  assert.equal(stub.take()[0].headers.origin, undefined);
  // No cookies it may pass: none passed.
  await call(`${BASE}/y.js`, { cookie: `${SESSION}; other=1` });
  assert.equal(stub.take()[0].headers.cookie, undefined);
});

test('the dashboard\'s address: from the Origin, the Referer or the query, only when the gateway allows it, and the first that names one decides', { skip }, async () => {
  const { call, stub } = env;
  stub.take();
  const doc = (headers = {}, query = '') => call(`${BASE}/${query}`, { headers });
  const told = () => stub.take()[0].headers['x-vscp-public-origin'];

  // Each source, and what is sent on.
  assert.equal((await doc({ origin: DASH })).status, 200);
  assert.equal(told(), DASH);
  assert.equal((await doc({ referer: `${DASH}/apps/vscode-pane?tab=1` })).status, 200);
  assert.equal(told(), DASH);
  assert.equal((await doc({}, `?vscpOrigin=${encodeURIComponent(DASH)}&folder=%2Fw`)).status, 200);
  assert.equal(told(), DASH);
  assert.equal((await doc({ origin: LOOP })).status, 200);
  assert.equal(told(), LOOP);
  assert.equal((await doc({ origin: 'HTTPS://Dash.Example.com:443' })).status, 200);
  assert.equal(told(), DASH, 'in its plain form');
  // Origin before Referer before the query.
  assert.equal((await doc({ origin: LOOP, referer: `${DASH}/x` }, `?vscpOrigin=${encodeURIComponent(DASH)}`)).status, 200);
  assert.equal(told(), LOOP);
  assert.equal((await doc({ origin: 'null', referer: `${DASH}/x` })).status, 200, 'an Origin that names nothing is passed over for a document');
  assert.equal(told(), DASH);

  // An origin the gateway does not allow is no address, and a later source does not take its place.
  for (const [what, headers, query] of [
    ['a foreign Origin', { origin: EVIL }, ''],
    ['a foreign Origin and an allowed Referer', { origin: EVIL, referer: `${DASH}/x` }, ''],
    ['a foreign Origin and an allowed query value', { origin: EVIL }, `?vscpOrigin=${encodeURIComponent(DASH)}`],
    ['a foreign Referer', { referer: `${EVIL}/x` }, ''],
    ['a foreign Referer and an allowed query value', { referer: `${EVIL}/x` }, `?vscpOrigin=${encodeURIComponent(DASH)}`],
    ['a foreign query value', {}, `?vscpOrigin=${encodeURIComponent(EVIL)}`],
    ['another port of the dashboard\'s host', { origin: 'https://dash.example.com:8443' }, ''],
    ['the same host on http', { origin: 'http://dash.example.com' }, ''],
    ['a query value that is not an origin', {}, `?vscpOrigin=${encodeURIComponent('javascript:alert(1)')}`],
    ['an origin with a login', { origin: 'https://u:p@dash.example.com' }, ''],
    ['nothing at all', {}, ''],
  ]) {
    const r = await doc(headers, query);
    assert.equal(r.status, 421, what);
    assert.match(r.body.toString(), /address is not known/);
  }
  assert.equal(stub.take().length, 0, 'none of them reached the launcher');

  // A file does not need the address; it is not told one it was not given or may not have.
  assert.equal((await call(`${BASE}/a.js`)).status, 200);
  assert.equal(told(), undefined);
  assert.equal((await call(`${BASE}/a.js`, { headers: { origin: EVIL } })).status, 200);
  assert.equal(told(), undefined);
});

test('the response: the workbench\'s own headers, cookies only for the app\'s path, and only the dashboard may frame it', { skip }, async () => {
  const { call, stub } = env;
  stub.take();
  const r = await call(`${BASE}/`, { headers: { origin: DASH } });
  assert.equal(r.status, 200);
  assert.equal(r.body.toString(), DOC);
  assert.equal(r.headers['content-length'], String(Buffer.byteLength(DOC)));
  assert.match(r.headers['content-type'], /^text\/html/);
  // Two policies, so both have to pass: the workbench's own, and the module's.
  const csp = r.rawHeaders.filter((v, i) => i % 2 === 0 && v.toLowerCase() === 'content-security-policy');
  assert.equal(csp.length, 2, `both policies, as two headers: ${r.headers['content-security-policy']}`);
  assert.match(r.headers['content-security-policy'], /default-src 'self'; frame-src 'self'/);
  assert.match(r.headers['content-security-policy'], /frame-ancestors 'self'/);
  assert.doesNotMatch(r.headers['content-security-policy'], /esm\.sh|script-src/, 'the dashboard\'s own policy is not put on the workbench');
  assert.equal(r.headers['x-frame-options'], 'SAMEORIGIN');
  assert.equal(r.headers['strict-transport-security'], undefined);
  assert.equal(r.headers['x-powered-by'], undefined);
  assert.equal(r.headers['clear-site-data'], undefined, 'a workbench cannot clear the dashboard\'s site data');
  assert.equal(r.headers['service-worker-allowed'], undefined, 'nor claim a service worker scope on the dashboard');
  assert.notEqual(r.headers.server, 'stub');
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.equal(r.headers['x-content-type-options'], 'nosniff');

  // Cookies: VS Code's own and the viewer cookie, pinned to this app's path, without a Domain.
  assert.deepEqual(cookieNames(r), [CLIENT_COOKIE, PATH_COOKIE, VIEWER_COOKIE, 'Vscode.Theme', 'vscode-other'].sort());
  for (const c of setCookies(r)) {
    assert.equal((c.match(/;\s*Path=/gi) || []).length, 1, c);
    assert.match(c, new RegExp(`; Path=${PREFIX}/(;|$)`), c);
    assert.doesNotMatch(c, /Domain=/i, c);
  }
  const half = setCookies(r).find((c) => c.startsWith(`${CLIENT_COOKIE}=`));
  assert.equal(half, `${CLIENT_COOKIE}=${HALF}; HttpOnly; Max-Age=34560000; SameSite=None; Secure; Partitioned; Path=${PREFIX}/`);
  const other = setCookies(r).find((c) => c.startsWith('vscode-other='));
  assert.equal(other, `vscode-other=1; Max-Age=5; Path=${PREFIX}/`, 'the workbench\'s own Domain and Path are replaced');
  assert.ok(!setCookies(r).some((c) => /dashboard_session|mc_token|vscp-viewerX/.test(c)), 'a cookie that is not the workbench\'s never reaches the dashboard\'s origin');

  // Only the workbench's page says it may not be framed; a file under it carries the same headers.
  const file = await call(`${BASE}/a.js`);
  assert.equal(file.headers['x-frame-options'], 'SAMEORIGIN');
  assert.match(file.headers['content-security-policy'], /frame-ancestors 'self'/);

  // Whatever status the launcher gives is the status given.
  const boom = await call(`${BASE}/error500`);
  assert.equal(boom.status, 500);
  assert.equal(boom.body.toString(), 'boom');
  assert.equal((await call('/vsc-OtherKey123456789/x')).status, 404);
  // The module's own refusals are framed by nobody and cached by nobody.
  const refusal = await call('/x');
  assert.equal(refusal.status, 404);
  assert.equal(refusal.headers['x-frame-options'], 'SAMEORIGIN');
  assert.equal(refusal.headers['cache-control'], 'no-store');
  assert.match(refusal.headers['content-security-policy'], /frame-ancestors 'self'/);
});

test('redirects are not followed, and an address of the launcher\'s own becomes the dashboard\'s path to it', { skip }, async () => {
  const { call, stub } = env;
  stub.take();
  const at = async (p) => {
    const r = await call(`${BASE}/${p}`);
    stub.take();
    return { status: r.status, location: r.headers.location };
  };
  assert.deepEqual(await at('redirect-abs'), { status: 302, location: `${PREFIX}${BASE}/next?x=1` });
  assert.deepEqual(await at('redirect-localhost'), { status: 302, location: `${PREFIX}${BASE}/next` });
  assert.deepEqual(await at('redirect-mint'), { status: 307, location: `${PREFIX}${MINT_PATH}` });
  assert.deepEqual(await at('redirect-rel'), { status: 302, location: 'next?x=1' }, 'a relative address is the workbench\'s own doing');
  assert.deepEqual(await at('redirect-root'), { status: 302, location: `${PREFIX}${BASE}/next` }, 'a path that already has the prefix is left alone');
  assert.deepEqual(await at('redirect-foreign'), { status: 302, location: 'https://foreign.test/x' });
});

test('big bodies go through whole, sized or chunked, and compressed ones are not touched', { skip }, async () => {
  const { call, stub } = env;
  stub.take();
  const want = bigHash();
  const sized = await call(`${BASE}/big`);
  assert.equal(sized.status, 200);
  assert.equal(sized.body.length, BIG_CHUNKS * 64 * 1024);
  assert.equal(sized.headers['content-length'], String(BIG_CHUNKS * 64 * 1024));
  assert.equal(crypto.createHash('sha256').update(sized.body).digest('hex'), want);
  const chunked = await call(`${BASE}/big-chunked`);
  assert.equal(chunked.status, 200);
  assert.equal(chunked.headers['content-length'], undefined);
  assert.equal(chunked.headers['transfer-encoding'], 'chunked');
  assert.equal(crypto.createHash('sha256').update(chunked.body).digest('hex'), want);
  const gz = await call(`${BASE}/gz`, { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(gz.headers['content-encoding'], 'gzip');
  assert.equal(gz.headers.vary, 'Accept-Encoding');
  assert.equal(zlib.gunzipSync(gz.body).toString(), 'compressed body', 'the bytes are the launcher\'s, not decoded and encoded again');
  stub.take();
});

test('Range and conditional requests are the launcher\'s to answer', { skip }, async () => {
  const { call, stub } = env;
  stub.take();
  const part = await call(`${BASE}/range`, { headers: { range: 'bytes=0-9' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers['content-range'], 'bytes 0-9/100');
  assert.equal(part.headers['accept-ranges'], 'bytes');
  assert.equal(part.body.toString(), '0123456789');
  assert.equal((await call(`${BASE}/range`)).body.length, 100);
  const fresh = await call(`${BASE}/cond`);
  assert.equal(fresh.status, 200);
  assert.equal(fresh.headers.etag, '"v1"');
  const same = await call(`${BASE}/cond`, { headers: { 'if-none-match': '"v1"' } });
  assert.equal(same.status, 304);
  assert.equal(same.body.length, 0);
  assert.equal(same.headers.etag, '"v1"');
  assert.equal((await call(`${BASE}/cond`)).status, 200, 'and the connection is still good for the next');
  stub.take();
});

test('a POST: the key mint with the browser\'s own Origin and the client half, and a body that arrives whole', { skip }, async () => {
  const { call, stub } = env;
  stub.take();
  const mint = (over = {}) => call(MINT_PATH, { method: 'POST', cookie: `${SESSION}; ${CLIENT_COOKIE}=${HALF}`, headers: { origin: DASH }, ...over });
  const ok = await mint();
  assert.equal(ok.status, 200);
  assert.ok(ok.body.equals(Buffer.alloc(32, 7)));
  const [seen] = stub.take();
  assert.equal(seen.method, 'POST');
  assert.equal(seen.headers.origin, `http://127.0.0.1:${stub.port}`, 'the launcher\'s own origin: what its mint rule accepts');
  assert.equal(seen.headers.cookie, `${CLIENT_COOKIE}=${HALF}`);
  assert.equal(seen.headers['x-vscp-public-origin'], DASH);
  // Refused before the launcher: no Origin, another page's, a gateway that is not signed in.
  assert.equal((await mint({ headers: {} })).status, 403, 'no Origin: refused by the gateway\'s own rule');
  assert.equal((await mint({ headers: { origin: EVIL } })).status, 403);
  assert.equal((await mint({ headers: { origin: 'null' } })).status, 403);
  assert.equal((await mint({ cookie: null })).status, 401);
  assert.equal(stub.take().length, 0);
  // A body is not cut and keeps its type.
  const payload = JSON.stringify({ text: 'a'.repeat(200_000) });
  const echoed = await call(`${BASE}/echo`, { method: 'POST', headers: { origin: DASH, 'content-type': 'application/json' }, body: payload });
  assert.equal(echoed.status, 200);
  assert.deepEqual(jsonOf(echoed), { method: 'POST', type: 'application/json', body: payload });
  stub.take();
});

test('a connection that closed under the route: a read is asked again, a write is not repeated', { skip }, async () => {
  const { call, stub } = env;
  stub.take();
  stub.state.dropNext = 1;
  const read = await call(`${BASE}/dropped-once`);
  assert.equal(read.status, 200, 'a GET has no effect to repeat');
  assert.equal(stub.take().length, 2, 'asked twice');
  stub.state.dropNext = 1;
  const write = await call(`${BASE}/echo`, { method: 'POST', headers: { origin: DASH, 'content-type': 'text/plain' }, body: 'once' });
  assert.equal(write.status, 502);
  assert.match(write.body.toString(), /not answering/);
  assert.equal(stub.take().length, 1, 'a POST is sent once');
  assert.equal((await call(`${BASE}/after`)).status, 200, 'and the route is fine afterwards');
  stub.take();
});

test('a response cut short is cut short for the browser too, and the route carries on', { skip }, async () => {
  const { call, gw, stub } = env;
  stub.take();
  const outcome = await new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: gw.port, path: `${PREFIX}${BASE}/truncated`, headers: { cookie: SESSION } }, (res) => {
      let got = 0;
      res.on('data', (c) => {
        got += c.length;
      });
      res.on('end', () => resolve({ complete: true, got }));
      res.on('aborted', () => resolve({ complete: false, got }));
      res.on('error', () => resolve({ complete: false, got }));
      res.on('close', () => resolve({ complete: res.complete, got }));
    });
    req.on('error', () => resolve({ complete: false, got: 0 }));
    req.setTimeout(10_000, () => req.destroy());
    req.end();
  });
  assert.equal(outcome.complete, false, 'the browser is not told a part is the whole');
  assert.ok(outcome.got < 100_000);
  assert.equal((await call(`${BASE}/after-truncated`)).status, 200);
  stub.take();
});

test('a WebSocket through the route: messages both ways, the subprotocol, big messages, and a close from either side', { skip }, async () => {
  const { ws, stub } = env;
  stub.take();
  const open = await ws(`${BASE}/?reconnectionToken=abc&reconnection=false`, { protocols: ['vscode', 'other'], headers: { origin: DASH, host: 'dash.example.com', 'user-agent': 'a-browser/1.0' }, cookie: `${SESSION}; ${VIEWER_COOKIE}=${VIEWER}; ${CLIENT_COOKIE}=${HALF}; mc_token_1=secret` });
  assert.equal(open.status, 101);
  assert.equal(open.headers['sec-websocket-protocol'], 'vscode');
  const s = open.ws;
  s.send('hello');
  assert.deepEqual(await s.next(), { text: true, data: Buffer.from('hello') });
  s.send(Buffer.from([1, 2, 3, 255]));
  const bin = await s.next();
  assert.equal(bin.text, false);
  assert.deepEqual([...bin.data], [1, 2, 3, 255]);
  const big = crypto.randomBytes(300_000);
  s.send(big);
  const echoedBig = await s.next();
  assert.ok(echoedBig.data.equals(big), 'a 300 kB message, whole');
  s.send('x'.repeat(70_000));
  assert.equal((await s.next()).data.length, 70_000);

  const [seen] = stub.take();
  assert.equal(seen.method, 'UPGRADE');
  assert.equal(seen.url, `${BASE}/?reconnectionToken=abc&reconnection=false`);
  const h = seen.headers;
  assert.equal(h.origin, `http://127.0.0.1:${stub.port}`, 'the launcher\'s own origin, which is what its WebSocket rule accepts');
  assert.equal(h.host, `127.0.0.1:${stub.port}`);
  assert.equal(h['x-vscp-relay'], '1');
  assert.equal(h['x-vscp-public-origin'], DASH);
  assert.equal(h.cookie, `${VIEWER_COOKIE}=${VIEWER}; ${CLIENT_COOKIE}=${HALF}`);
  assert.equal(h['user-agent'], 'a-browser/1.0');
  assert.match(h['sec-websocket-protocol'], /vscode/);
  assert.equal(h.authorization, undefined);

  // The server closes: the browser sees its code.
  s.send('close:4001');
  assert.deepEqual(await s.closed, { code: 4001 });

  // The browser closes: the handshake completes.
  const second = (await ws(`${BASE}/?x=1`, { headers: { origin: DASH } })).ws;
  second.send('ping');
  assert.equal((await second.next()).data.toString(), 'ping');
  second.close(1000);
  assert.deepEqual(await second.closed, { code: 1000 });
  stub.take();
});

test('a WebSocket is the browser\'s own Origin or nothing, and the launcher\'s refusal is passed on', { skip }, async () => {
  const { ws, stub } = env;
  stub.take();
  const refused = async (what, { path: p = `${BASE}/?x=1`, headers = {}, cookie = SESSION, status }) => {
    const r = await ws(p, { headers, cookie });
    assert.equal(r.status, status, what);
    assert.equal(r.ws, undefined, what);
  };
  await refused('no Origin', { status: 403 });
  await refused('another page\'s Origin', { headers: { origin: EVIL }, status: 403 });
  await refused('an Origin that names nothing, with the dashboard as Referer', { headers: { origin: 'null', referer: `${DASH}/apps/vscode-pane` }, status: 403 });
  await refused('only a Referer', { headers: { referer: `${DASH}/apps/vscode-pane` }, status: 403 });
  await refused('only the query value', { path: `${BASE}/?vscpOrigin=${encodeURIComponent(DASH)}`, status: 403 });
  await refused('not signed in', { headers: { origin: DASH }, cookie: null, status: 401 });
  await refused('an app\'s token', { headers: { origin: DASH, 'x-test-principal': 'app' }, status: 403 });
  await refused('a path that is not the workbench\'s', { path: '/embed/chat/x/ws', headers: { origin: DASH }, status: 404 });
  await refused('a path that climbs', { path: `${BASE}/%2e%2e/x`, headers: { origin: DASH }, status: 404 });
  assert.equal(stub.take().length, 0, 'none of them reached the launcher');

  // The launcher says no: the same status (or a bad gateway when it did not even refuse properly).
  await refused('a handshake the launcher refuses', { path: `${BASE}/refuse-403`, headers: { origin: DASH }, status: 403 });
  await refused('a handshake that is answered with a page', { path: `${BASE}/refuse-200`, headers: { origin: DASH }, status: 502 });
  stub.take();
  const ok = await ws(`${BASE}/ok`, { headers: { origin: LOOP } });
  assert.equal(ok.status, 101, 'any origin the gateway allows');
  assert.equal(stub.take()[0].headers['x-vscp-public-origin'], LOOP);
  ok.ws.destroy();
});

test('the launcher is not there, then is again: a clear answer, and the route finds it as soon as it can', { skip }, async () => {
  const stub = await startStub("not-there");
  const dataDir = dataDirFor(0); // no frame.json yet
  const gw = await startGateway({ dataDir });
  const call = (p, o = {}) => raw(gw.port, { method: 'GET', path: `${PREFIX}${p}`, headers: { cookie: SESSION, origin: DASH, ...(o.headers || {}) } });
  const file = path.join(dataDir, 'state', 'frame.json');

  const none = await call(`${BASE}/a.js`);
  assert.equal(none.status, 502);
  assert.match(none.body.toString(), /not running/);
  for (const [what, text] of [['not json', '{ nope'], ['a list', '[1]'], ['no port', '{}'], ['a text port', '{"port":"41000"}'], ['a boolean port', '{"port":true}'], ['a privileged port', '{"port":80}'], ['a port out of range', '{"port":70000}']]) {
    fs.writeFileSync(file, text);
    assert.equal((await call(`${BASE}/a.js`)).status, 502, what);
  }
  assert.equal(stub.take().length, 0);

  // The file names a port nothing listens on.
  const closed = await new Promise((resolve) => {
    const s = http.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
  fs.writeFileSync(file, serializeFrameState({ port: closed }));
  const down = await call(`${BASE}/a.js`);
  assert.equal(down.status, 502);
  assert.match(down.body.toString(), /not answering/);
  assert.doesNotMatch(down.body.toString(), new RegExp(KEY), 'the key is not in what is said');

  // It comes up (the file says where): the next request finds it, with no wait.
  fs.writeFileSync(file, serializeFrameState({ port: stub.port }));
  assert.equal((await call(`${BASE}/a.js`)).status, 200);
  assert.equal(stub.take().length, 1);

  // It moves to another port (the old one is closed): at most one request is lost.
  const next = await startStub("next");
  fs.writeFileSync(file, serializeFrameState({ port: next.port }));
  await stub.close();
  const results = [];
  for (let i = 0; i < 3 && results.at(-1) !== 200; i++) results.push((await call(`${BASE}/a.js`)).status);
  assert.equal(results.at(-1), 200, `found again: ${results}`);
  assert.ok(results.length <= 2, `after at most one failure: ${results}`);
  assert.equal(next.take().length, 1);
  // The gateway never logged the key.
  assert.doesNotMatch(gw.stderr(), new RegExp(KEY));
});

test('stopping the gateway closes the workbench\'s open sockets with "going away", and the process ends', { skip: skip || (process.platform === 'win32' ? 'SIGTERM ends a process at once on Windows' : false) }, async () => {
  const stub = await startStub("stopping");
  const gw = await startGateway({ dataDir: dataDirFor(stub.port) });
  const open = await wsConnect({ port: gw.port, path: `${PREFIX}${BASE}/?x=1`, headers: { cookie: SESSION, origin: DASH } });
  assert.equal(open.status, 101);
  open.ws.send('still here');
  assert.equal((await open.ws.next()).data.toString(), 'still here');
  gw.child.kill('SIGTERM');
  assert.deepEqual(await within(open.ws.closed, 8000, 'still open'), { code: 1001 });
  const end = await within(gw.exited, 8000);
  assert.ok(end, 'the process ended');
  assert.equal(end.code, 0);
  assert.doesNotMatch(gw.stderr(), /Traceback/, gw.stderr());
});

test('the probe is relayed on a path with no workbench key, and nothing is added to it', { skip }, async () => {
  const { call, stub } = env;
  stub.take();
  const r = await call('/_vscp-relay-probe', { headers: { origin: DASH } });
  assert.equal(r.status, 404, 'the stand-in launcher has no such file; the point is that it is asked');
  assert.equal(stub.take()[0].url, '/_vscp-relay-probe', 'the probe reaches the launcher without the key');
});

test('a dashboard credential in the address is refused before anything is relayed', { skip }, async () => {
  const { call, stub } = env;
  stub.take();
  const r = await call(`${BASE}/x?token=accepted-dashboard-credential`, { headers: { origin: DASH } });
  assert.equal(r.status, 400);
  assert.equal(stub.take().length, 0, 'the launcher never sees the credential');
  assert.equal((await call(`${BASE}/x?folder=%2Fw`, { headers: { origin: DASH } })).status, 200, 'other parameters pass');
  stub.take();
});

test('a malformed or port-zero dashboard address is no address (421), never a server error', { skip }, async () => {
  const { call, stub } = env;
  stub.take();
  for (const v of ['http://[::1', 'https://dash.example.com:0', 'https://dash.example.com:99999']) {
    const r = await call(`${BASE}/?vscpOrigin=${encodeURIComponent(v)}`, { headers: {} });
    assert.equal(r.status, 421, v);
  }
  assert.equal(stub.take().length, 0);
});

test('a request with upgrade headers that is not a handshake is refused before the launcher is dialled', { skip }, async () => {
  const { gw, stub } = env;
  stub.take();
  const r = await raw(gw.port, { path: `${PREFIX}${BASE}/?x=1`, headers: { cookie: SESSION, origin: DASH, upgrade: 'websocket', connection: 'Upgrade' } });
  assert.equal(r.status, 400);
  assert.equal(stub.take().length, 0, 'the launcher was never dialled');
});

test('a WebSocket handshake answered with a redirect is not followed: the target never sees a connection', { skip }, async () => {
  const { ws, stub } = env;
  stub.take();
  let connections = 0;
  const target = http.createServer((q, s) => s.end('followed'));
  target.on('connection', () => {
    connections++;
  });
  await new Promise((ok) => target.listen(0, '127.0.0.1', ok));
  cleanups.push(['redirect target', () => new Promise((ok) => {
    target.closeAllConnections?.();
    target.close(ok);
  })]);
  const r = await ws(`${BASE}/redirect-to-${target.address().port}`, { headers: { origin: DASH } });
  assert.equal(r.status, 502, 'the relay answers for the launcher it could not follow');
  assert.equal(connections, 0, 'the redirect target was never dialled');
  stub.take();
});

test('with the copy of the registry\'s rules as with Kiro Crew\'s own, when both are available', { skip }, async () => {
  const stub = await startStub("copy");
  const gw = await startGateway({ dataDir: dataDirFor(stub.port), registry: 'copy' });
  assert.equal(gw.registry, 'copy');
  assert.equal(gw.routes, 96);
  const call = (p, headers = {}) => raw(gw.port, { path: `${PREFIX}${p}`, headers: { cookie: SESSION, ...headers } });
  assert.equal((await call(`${BASE}/`, { origin: DASH })).status, 200);
  assert.equal((await call(`${BASE}/${'s/'.repeat(22)}x`)).status, 200, '24 segments');
  assert.equal((await call(`${BASE}/${'s/'.repeat(23)}x`)).status, 404, '25 segments');
  assert.equal((await call(`/x`)).status, 404);
  assert.equal((await call(`${BASE}/`)).status, 421);
});
