// The launcher's side of the gateway route (backend/lib/relay.mjs, handleRelay in
// backend/launcher.mjs), with a stand-in server build and the mock gateway as in
// test/tunnel-e2e.test.mjs. The route module (backend/gateway_relay.py) is not here
// (test/relay-gateway.test.mjs has it); what it sends is written out by hand, so this is
// also the contract between the two: the frame port, a loopback Host, and the two claim headers.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { startLauncher, raw, upgrade, fixture, readJson } from './support/launcher-fixture.mjs';

const PREFIX = '/api/apps/vscode-pane';
const DASH = 'https://dash.example.com';
const MINT = '/_vscode-cli/mint-key';
const ATTRS = 'SameSite=None; Secure; Partitioned';

/** The two headers the route adds, with the dashboard origin it knows (none when it does not). */
const claim = (origin = DASH) => ({ 'x-vscp-relay': '1', ...(origin ? { 'x-vscp-public-origin': origin } : {}) });

async function start(t) {
  const fx = await fixture(t);
  const l = await startLauncher(t, fx);
  const frame = Number(new URL(l.session.url).port);
  const base = new URL(l.session.url).pathname.replace(/\/$/, ''); // /vsc-<key>
  const host = `127.0.0.1:${frame}`;
  const get = (p, headers = {}) => raw(frame, { path: p, headers: { host, ...headers } });
  const seen = (file = 'last.json') => readJson(path.join(fx.serverDir, file));
  const seenOrNull = (file = 'last.json') => {
    try {
      return fs.readFileSync(path.join(fx.serverDir, file), 'utf8');
    } catch {
      return null;
    }
  };
  return { fx, l, frame, base, host, get, seen, seenOrNull };
}

const cookiesOf = (r) => [].concat(r.headers['set-cookie'] || []);
const hasVscp = (headers) => Object.keys(headers).some((k) => k.startsWith('x-vscp-'));

test('relay: a page that came through the gateway route is one origin with the dashboard, and the server is told the address and path the browser used', async (t) => {
  const { base, get, seen, l } = await start(t);
  assert.deepEqual(l.session.relay, { prefix: PREFIX }, '/api/session says where the route is mounted');

  // The frame port's own page (no claim): a name per webview, cookies at the root, no address told to the server.
  const own = await get(`${base}/`, { 'x-fake-html': '1' });
  assert.equal(own.status, 200);
  assert.match(own.body.toString(), /webviewEndpoint/);
  assert.doesNotMatch(own.body.toString(), /_vscp-kc\.js/);
  assert.ok(cookiesOf(own).some((c) => /^vscode-secret-key-path=\/_vscode-cli\/mint-key; Path=\/;/.test(c)));
  assert.equal(cookiesOf(own).some((c) => c.startsWith('vscp-viewer=')), false, 'no viewer cookie without the claim');
  assert.equal(seen().headers['x-forwarded-host'], undefined);
  assert.equal(seen().headers['x-forwarded-prefix'], undefined);

  // The same page with the claim.
  const page = await get(`${base}/?folder=%2Fw&vscpTab=t0123456789ab`, { 'x-fake-html': '1', ...claim() });
  assert.equal(page.status, 200);
  const html = page.body.toString();
  assert.doesNotMatch(html, /webviewEndpoint/, 'one origin: VS Code\'s own webview host, no <uuid>.localhost names');
  assert.ok(html.includes(`<script defer src="${PREFIX}${base}/_vscp-kc.js"></script></head>`), 'the chat overlay, from under the prefix');
  assert.match(html, /connectionToken/);
  assert.match(html, /kiroCrew\.paneTab&quot;:&quot;t0123456789ab/, 'which page tab this window is');
  const cookies = cookiesOf(page);
  assert.ok(cookies.some((c) => new RegExp(`^vscp-viewer=[A-Za-z0-9_-]{16,}; Path=${PREFIX}/; HttpOnly; ${ATTRS}$`).test(c)), `the viewer cookie, pinned to the app's path: ${cookies}`);
  assert.ok(cookies.includes(`vscode-secret-key-path=${PREFIX}${MINT}; Path=${PREFIX}/; ${ATTRS}`), 'the mint path the browser can reach');
  assert.ok(cookies.some((c) => new RegExp(`^vscode-cli-secret-half=[A-Za-z0-9_-]{43}; HttpOnly; Max-Age=\\d+; Path=${PREFIX}/; ${ATTRS}$`).test(c)));
  assert.equal(cookies.filter((c) => /Path=\/;/.test(c)).length, 0, 'nothing is set at the dashboard\'s root');
  const sent = seen();
  assert.equal(sent.headers['x-forwarded-host'], 'dash.example.com');
  assert.equal(sent.headers['x-forwarded-proto'], 'https');
  assert.equal(sent.headers['x-forwarded-prefix'], `${PREFIX}${base}`);
  assert.equal(hasVscp(sent.headers), false, 'the route\'s own headers stop at the launcher');
  assert.match(sent.headers.cookie, /^vscode-tkn=/, 'the server gets its token and nothing the browser sent');
});

test('relay: the address the browser used is what the server is told, and an address that makes no sense is not told', async (t) => {
  const { base, get, seen } = await start(t);
  const told = async (origin, extra = {}) => {
    const r = await get(`${base}/`, { 'x-fake-html': '1', ...claim(origin), ...extra });
    assert.equal(r.status, 200, String(origin));
    const h = seen().headers;
    return { host: h['x-forwarded-host'], proto: h['x-forwarded-proto'], prefix: h['x-forwarded-prefix'] };
  };
  assert.deepEqual(await told('http://localhost:5476'), { host: 'localhost:5476', proto: 'http', prefix: `${PREFIX}${base}` });
  assert.deepEqual(await told('https://dash.example.com:8443'), { host: 'dash.example.com:8443', proto: 'https', prefix: `${PREFIX}${base}` });
  assert.deepEqual(await told('HTTPS://Dash.Example.COM'), { host: 'dash.example.com', proto: 'https', prefix: `${PREFIX}${base}` }, 'lower case');
  assert.deepEqual(await told('https://dash.example.com:443'), { host: 'dash.example.com', proto: 'https', prefix: `${PREFIX}${base}` }, 'a default port is not part of the host');
  assert.deepEqual(await told('http://[::1]:5476'), { host: '[::1]:5476', proto: 'http', prefix: `${PREFIX}${base}` });
  // Whatever the route says, the server is not told an address that is not an origin.
  for (const bad of ['javascript:alert(1)', 'https://dash.example.com/x', 'https://u:p@dash.example.com', 'https://dash example.com', 'ftp://dash.example.com', 'https://dash.example.com:99999', 'https://-bad.example.com', 'https://dash.example.com@evil.test', `https://${'a'.repeat(400)}.example`]) {
    assert.deepEqual(await told(bad), { host: undefined, proto: undefined, prefix: undefined }, bad);
  }
  assert.deepEqual(await told(null), { host: undefined, proto: undefined, prefix: undefined }, 'a route that does not know the address says nothing');
  // The address replaces what the request said about itself.
  assert.deepEqual(await told(DASH, { 'x-forwarded-host': 'evil.test', 'x-original-host': 'evil.test', 'x-forwarded-proto': 'http', 'x-forwarded-port': '81' }), { host: 'dash.example.com', proto: 'https', prefix: `${PREFIX}${base}` });
  assert.equal(seen().headers['x-original-host'], undefined);
  assert.equal(seen().headers['x-forwarded-port'], undefined);
});

test('relay: only the header value 1 is a claim, and the claim headers never reach the server', async (t) => {
  const { base, get, seen } = await start(t);
  for (const v of ['0', 'true', '2', 'yes', 'on']) {
    const r = await get(`${base}/`, { 'x-fake-html': '1', 'x-vscp-relay': v, 'x-vscp-public-origin': DASH });
    assert.match(r.body.toString(), /webviewEndpoint/, `x-vscp-relay: ${v} is not a claim`);
    assert.equal(seen().headers['x-forwarded-host'], undefined);
    assert.equal(hasVscp(seen().headers), false);
  }
  // An origin with no relay header is nothing.
  const r = await get(`${base}/`, { 'x-fake-html': '1', 'x-vscp-public-origin': DASH });
  assert.match(r.body.toString(), /webviewEndpoint/);
  // A forwarded prefix from a browser or a process is never passed on, claim or not.
  await get(`${base}/x`, { 'x-forwarded-prefix': '/evil' });
  assert.equal(seen().headers['x-forwarded-prefix'], undefined);
  await get(`${base}/x`, { ...claim(), 'x-forwarded-prefix': '/evil' });
  assert.equal(seen().headers['x-forwarded-prefix'], `${PREFIX}${base}`, 'the launcher\'s own prefix, not the request\'s');
});

test('relay: the claim reaches the workbench only, on the frame port, to a loopback Host that is not a webview\'s', async (t) => {
  const { fx, l, frame, base, get, seenOrNull } = await start(t);
  const before = seenOrNull();
  for (const h of ['dash.example.com', `evil.test:${frame}`, `abc.localhost:${frame}`, `vscode-pane.apps.localhost:${frame}`, '10.0.0.1']) {
    for (const p of [`${base}/`, `${base}/x`, MINT, `${base}/_vscp-relay-probe`, `${base}/_vscp-kc.js`]) {
      const r = await raw(frame, { method: p === MINT ? 'POST' : 'GET', path: p, headers: { host: h, ...claim() } });
      assert.equal(r.status, 403, `${h} ${p.replace(base, '/vsc-<key>')}`);
      assert.deepEqual(JSON.parse(r.body.toString()), { error: 'bad host' });
    }
  }
  assert.equal(seenOrNull(), before, 'none of it reached the server');

  // Under the key and the mint path only: nothing of the launcher's own.
  for (const p of ['/api/session', '/api/bridge/commands', '/embed/chat/x', '/health', '/', `${base}x/`, '/vsc-wrongkey/_vscp-relay-probe', `${base}/../api/session`, `${base}/%2e%2e/api/session`]) {
    const r = await get(p, claim());
    assert.equal(r.status, 404, p.replace(base, '/vsc-<key>'));
  }

  // The main port does not know the claim: its own rules, signed or nothing.
  const main = (p, headers = {}) => raw(l.port, { path: p, headers: { host: `127.0.0.1:${l.port}`, ...claim(), ...headers } });
  assert.equal((await main(`${base}/_vscp-relay-probe`)).status, 404);
  assert.equal((await main('/api/session')).status, 401, 'the launcher\'s API needs its signature, claim or not');
  assert.equal((await main(`${base}/`)).status, 404, 'the workbench is not served on the API port');
  assert.equal(fs.existsSync(path.join(fx.serverDir, 'upgrade.json')), false);
});

test('relay: the probe, the overlay script, the chat state (for the viewer cookie only) and the key mint', async (t) => {
  const { l, frame, base, host, get } = await start(t);

  // The page's check that the route reaches this launcher: this run's id, on a path with no workbench key.
  const probe = await get('/_vscp-relay-probe', claim());
  assert.equal(probe.status, 200);
  assert.equal(probe.body.toString(), l.session.instance);
  assert.equal(probe.headers['cache-control'], 'no-store');
  assert.notEqual((await get('/_vscp-relay-probe')).body.toString(), l.session.instance, 'without the claim it is not the probe');
  assert.notEqual((await get(`${base}/_vscp-relay-probe`, claim())).body.toString(), l.session.instance, 'the old keyed probe is gone');

  // The overlay script knows where it is mounted.
  const js = await get(`${base}/_vscp-kc.js`, claim());
  assert.equal(js.status, 200);
  assert.match(js.headers['content-type'], /javascript/);
  assert.ok(js.body.toString().includes(`var BASE = ${JSON.stringify(`${PREFIX}${base}`)};`));

  // The chat's state is for the browser that was given the workbench page.
  assert.equal((await get(`${base}/_vscp-kc/state`, claim())).status, 403, 'no viewer cookie');
  assert.equal((await get(`${base}/_vscp-kc/state`, { ...claim(), cookie: `vscp-viewer=${'A'.repeat(32)}` })).status, 403, 'not this launcher\'s cookie');
  const page = await get(`${base}/`, { 'x-fake-html': '1', ...claim() });
  const viewer = cookiesOf(page).find((c) => c.startsWith('vscp-viewer=')).split(';')[0];
  const state = await get(`${base}/_vscp-kc/state`, { ...claim(), cookie: viewer });
  assert.equal(state.status, 200);
  assert.deepEqual(JSON.parse(state.body.toString()), { connected: true, tab: null, embed: '/embed/sessions' }, 'through the route the dashboard\'s own page is the chat, so there is no sign-in to wait for');
  const other = await get(`${base}/_vscp-kc/state?tab=t0123456789ab`, { ...claim(), cookie: viewer });
  assert.equal(JSON.parse(other.body.toString()).tab, null, 'a tab the launcher does not have');

  // The secret-storage key: the client half and the frame's own Origin (what the route sends), nothing else.
  const half = crypto.randomBytes(32).toString('base64url');
  const cookie = `vscode-cli-secret-half=${half}`;
  const mint = (headers) => raw(frame, { method: 'POST', path: MINT, headers: { host, ...headers } });
  const minted = await mint({ ...claim(), cookie, origin: `http://127.0.0.1:${frame}` });
  assert.equal(minted.status, 200);
  assert.equal(minted.body.length, 32);
  assert.ok((await mint({ cookie, origin: `http://127.0.0.1:${frame}` })).body.equals(minted.body), 'the same key as on the frame port itself');
  assert.equal((await mint({ ...claim(), origin: `http://127.0.0.1:${frame}` })).status, 403, 'no client half');
  assert.equal((await mint({ ...claim(), cookie, origin: DASH })).status, 403, 'the dashboard\'s origin is not what the route sends');
  assert.equal((await mint({ ...claim(), cookie, origin: 'https://evil.test' })).status, 403);
  assert.equal((await raw(frame, { path: MINT, headers: { host, ...claim(), cookie } })).status, 405, 'POST only');
});

test('relay: a WebSocket through the route reaches the server with the address and the path, and only with the frame\'s own Origin', async (t) => {
  const { fx, frame, base, host, seen } = await start(t);
  const ws = (over = {}) => upgrade(frame, { path: `${base}/?reconnectionToken=x`, host, origin: `http://127.0.0.1:${frame}`, echo: true, headers: claim(), ...over });

  const ok = await ws();
  assert.match(ok.status, /101/);
  assert.match(ok.buf, /echo-me$/, 'bytes go through both ways');
  const sent = seen('upgrade.json');
  assert.equal(sent.headers['x-forwarded-host'], 'dash.example.com');
  assert.equal(sent.headers['x-forwarded-proto'], 'https');
  assert.equal(sent.headers['x-forwarded-prefix'], `${PREFIX}${base}`);
  assert.equal(hasVscp(sent.headers), false);
  assert.match(sent.headers.cookie, /^vscode-tkn=/);

  // A relayed address on plain http is told as http.
  assert.match((await ws({ headers: claim('http://localhost:5476') })).status, /101/);
  assert.equal(seen('upgrade.json').headers['x-forwarded-host'], 'localhost:5476');
  assert.equal(seen('upgrade.json').headers['x-forwarded-proto'], 'http');

  // Refused as the frame port always refused: another page's origin, a Host that is not loopback, a webview's name.
  const gone = () => fs.rmSync(path.join(fx.serverDir, 'upgrade.json'), { force: true });
  gone();
  assert.match((await ws({ origin: DASH })).status, /403/, 'the dashboard\'s origin: the route sends the frame\'s own');
  assert.match((await ws({ origin: 'https://evil.test' })).status, /403/);
  assert.match((await ws({ host: 'dash.example.com' })).status, /403/);
  assert.match((await ws({ host: `abc.localhost:${frame}` })).status, /403/);
  assert.equal(fs.existsSync(path.join(fx.serverDir, 'upgrade.json')), false, 'none of them reached the server');

  // Outside the key path: closed without an answer.
  assert.doesNotMatch((await ws({ path: '/embed/chat/x/ws' })).status || 'closed', /101/);

  // Without the claim it is the frame port's own socket: nothing about an address or a prefix.
  gone();
  const own = await upgrade(frame, { path: `${base}/?reconnectionToken=x`, host, origin: `http://127.0.0.1:${frame}`, echo: true, headers: { 'x-forwarded-prefix': '/evil' } });
  assert.match(own.status, /101/);
  assert.equal(seen('upgrade.json').headers['x-forwarded-host'], undefined);
  assert.equal(seen('upgrade.json').headers['x-forwarded-prefix'], undefined);
});
