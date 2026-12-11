// The tunnel route in the real launcher (a stand-in server build and the mock gateway,
// as in test/tabs-e2e.test.mjs): the port opens only when asked and only on loopback, it
// answers nothing until an address is saved and then only traffic that names it, the
// workbench is told the address the browser used, the setup checks sit under the key,
// the state survives a restart, and the one line in an installed copy's app.json comes
// and goes with the address. The rules themselves are in test/tunnel.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { ROOT, sleep, startLauncher, raw, upgrade, fixture, readJson, sha } from './support/launcher-fixture.mjs';

const SHARE = 'https://ide.example.com';
const DASH = 'https://dash.example.com';

test('tunnel: off until asked, one port on loopback, nothing served until an address is saved', async (t) => {
  const fx = await fixture(t);
  const before = sha(path.join(ROOT, 'app.json'));
  const l = await startLauncher(t, fx);
  assert.deepEqual(l.session.tunnel, { enabled: false, port: null, origin: null, dashboards: [], manifest: { state: 'off', file: null, error: null }, refusal: null });
  assert.equal(fs.existsSync(path.join(fx.dataDir, 'data', 'state', 'tunnel.json')), false, 'nothing is written until the user asks');

  // Refused input opens nothing.
  for (const body of [{}, { enable: false }, { enable: 'yes' }, { origin: 'http://ide.example.com' }, { origin: 'https://127.0.0.1' }, { dashboard: 'http://dash.example.com' }, { origin: SHARE, dashboard: SHARE }, []]) {
    const r = await l.proxy('POST', '/api/tunnel', body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.ok(r.json.error);
  }
  assert.equal((await l.proxy('GET', '/api/tunnel')).json.enabled, false);

  // Asked to open the port before there is an address: it opens, and answers nothing yet.
  // Asked twice at once (a double click), it is still one port.
  const [early, again] = await Promise.all([l.proxy('POST', '/api/tunnel', { enable: true }), l.proxy('POST', '/api/tunnel', { enable: true })]);
  assert.equal(again.status, 200);
  assert.equal(again.json.port, early.json.port);
  assert.equal(early.status, 200);
  assert.equal(early.json.enabled, true);
  assert.equal(early.json.origin, null);
  assert.ok(early.json.port > 0);
  const baseKey = new URL(l.session.url).pathname.replace(/\/$/, '');
  const none = await raw(early.json.port, { path: `${baseKey}/_vscp-ping`, headers: { host: `localhost:${early.json.port}` } });
  assert.equal(none.status, 503, 'no address saved: nothing is served');
  assert.equal((await l.proxy('GET', '/api/tunnel')).json.refusal, null, 'a request before there is an address to match is not a mismatch worth reporting');
  assert.deepEqual(readJson(path.join(fx.dataDir, 'data', 'state', 'tunnel.json')), { port: early.json.port, origin: null, dashboards: [], managed: null });

  // Asked: the address and the dashboard are kept, on the same port.
  const on = await l.proxy('POST', '/api/tunnel', { origin: 'https://IDE.Example.com/', dashboard: DASH });
  assert.equal(on.json.port, early.json.port);
  assert.equal(on.status, 200);
  assert.equal(on.json.enabled, true);
  assert.ok(Number.isInteger(on.json.port) && on.json.port > 0 && on.json.port !== l.port);
  assert.equal(on.json.origin, SHARE);
  assert.deepEqual(on.json.dashboards, [DASH]);
  assert.equal(on.json.manifest.state, 'not_installed', 'a checkout is never edited');
  assert.equal(sha(path.join(ROOT, 'app.json')), before, 'the checkout\'s app.json is byte for byte what it was');
  assert.deepEqual((await l.proxy('GET', '/api/session')).json.tunnel, on.json);

  // Loopback only: a connection to this machine's own non-loopback address is refused.
  const outside = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal);
  if (outside) {
    const refused = await new Promise((resolve) => {
      const s = net.connect({ host: outside.address, port: on.json.port, timeout: 1500 }, () => {
        s.destroy();
        resolve(false);
      });
      s.on('error', () => resolve(true));
      s.on('timeout', () => {
        s.destroy();
        resolve(true);
      });
    });
    assert.equal(refused, true, `the tunnel's port answers on ${outside.address}`);
  }

  // The state file: owner-only, and nothing secret in it.
  const stateFile = path.join(fx.dataDir, 'data', 'state', 'tunnel.json');
  assert.deepEqual(readJson(stateFile), { port: on.json.port, origin: SHARE, dashboards: [DASH], managed: null });
  if (process.platform !== 'win32') assert.equal(fs.statSync(stateFile).mode & 0o777, 0o600);
});

test('tunnel: the port answers only traffic that names the saved address', async (t) => {
  const fx = await fixture(t);
  const l = await startLauncher(t, fx);
  const key = new URL(l.session.url).pathname; // /vsc-<key>/
  const base = key.replace(/\/$/, '');
  const bareHost = (p) => `localhost:${p}`;

  // Before an address is saved the port is not even open.
  const on = (await l.proxy('POST', '/api/tunnel', { origin: SHARE, dashboard: DASH })).json;
  const P = on.port;
  const H = (extra = {}) => ({ host: bareHost(P), ...extra });

  // What the tunnel sends: its own loopback Host, the browser's Origin, X-Forwarded-Host.
  const ping = await raw(P, { path: `${base}/_vscp-ping`, headers: H({ 'x-forwarded-host': 'ide.example.com', 'x-forwarded-proto': 'https' }) });
  assert.equal(ping.status, 200);
  assert.equal(ping.headers['content-type'], 'image/gif');
  assert.equal(ping.body.subarray(0, 6).toString('latin1'), 'GIF89a');
  assert.equal(ping.headers['cache-control'], 'no-store');
  assert.equal(ping.headers['content-security-policy'], `frame-ancestors ${DASH}`);
  assert.equal(ping.headers['x-content-type-options'], 'nosniff');
  assert.equal((await raw(P, { method: 'HEAD', path: `${base}/_vscp-ping`, headers: H() })).status, 200);

  const probe = await raw(P, { path: `${base}/_vscp-tunnel-probe`, headers: H() });
  assert.equal(probe.status, 200);
  assert.match(probe.body.toString(), new RegExp(`vscodePaneProbe:"${l.session.instance}"`));
  assert.match(probe.body.toString(), new RegExp(DASH.replace(/\./g, '\\.')));
  assert.match((await raw(P, { path: `${base}/_vscp-tunnel`, headers: H() })).body.toString(), /tunnel for VS Code works/);

  // Anything that does not name the address is refused, with nothing about why to the sender. The owner's
  // page is told which header differed (session.tunnel.refusal), so a tunnel that answers but is not accepted can be fixed.
  assert.equal((await l.proxy('GET', '/api/tunnel')).json.refusal, null, 'nothing refused so far');
  for (const [what, headers, status, reason, seen] of [
    ['a rebound name', { host: `evil.test:${P}` }, 421, 'host', { host: `evil.test:${P}`, origin: null, forwardedHost: null }],
    ['another port', { host: 'localhost:1' }, 421, 'host', { host: 'localhost:1', origin: null, forwardedHost: null }],
    ['a tunnel for another name', H({ 'x-forwarded-host': 'other.example.com' }), 421, 'forwarded host', { host: bareHost(P), origin: null, forwardedHost: 'other.example.com' }],
    ['another origin', H({ origin: 'https://evil.test' }), 403, 'origin', { host: bareHost(P), origin: 'https://evil.test', forwardedHost: null }],
    ['the dashboard\'s origin', H({ origin: DASH }), 403, 'origin', { host: bareHost(P), origin: DASH, forwardedHost: null }],
    ['the frame port\'s origin', H({ origin: `http://127.0.0.1:${P}` }), 403, 'origin', { host: bareHost(P), origin: `http://127.0.0.1:${P}`, forwardedHost: null }],
    ['a very long origin', H({ origin: `https://${'a'.repeat(300)}.example` }), 403, 'origin', { host: bareHost(P), origin: `https://${'a'.repeat(72)}`, forwardedHost: null }],
  ]) {
    const r = await raw(P, { path: `${base}/_vscp-ping`, headers });
    assert.equal(r.status, status, what);
    assert.equal(r.body.toString(), 'refused', what);
    const told = (await l.proxy('GET', '/api/tunnel')).json.refusal;
    assert.deepEqual({ reason: told.reason, host: told.host, origin: told.origin, forwardedHost: told.forwardedHost, websocket: told.websocket }, { reason, ...seen, websocket: false }, what);
    assert.ok(Math.abs(Date.now() - Date.parse(told.at)) < 60_000, `${what}: when it happened`);
  }

  // Under the key it is the workbench; without it, or anywhere else, nothing.
  assert.equal((await raw(P, { path: '/vsc-wrongkey/_vscp-ping', headers: H() })).status, 404);
  assert.equal((await raw(P, { path: '/embed/chat/x', headers: H() })).status, 404, 'the chat needs the viewer cookie');
  assert.equal((await raw(P, { path: '/api/session', headers: H() })).status, 404, 'the launcher\'s own API is not here');
  assert.equal((await raw(P, { path: '/api/bridge/commands', headers: H() })).status, 404);
  assert.equal((await raw(P, { path: 'http://evil.test/', headers: H() })).status, 400, 'an absolute-form target');

  // The workbench is proxied, told the address the browser used and framed only by the dashboard.
  const wb = await raw(P, { path: `${base}/`, headers: H({ 'x-forwarded-host': 'ide.example.com', 'x-original-host': 'evil.test', cookie: 'mc_token_1=dash-secret' }) });
  assert.equal(wb.status, 200);
  const seen = readJson(path.join(fx.serverDir, 'last.json'));
  assert.equal(seen.headers['x-forwarded-host'], 'ide.example.com');
  assert.equal(seen.headers['x-forwarded-proto'], 'https');
  assert.equal(seen.headers['x-original-host'], undefined);
  assert.match(seen.headers.cookie, /^vscode-tkn=/);
  assert.doesNotMatch(seen.headers.cookie, /mc_token/, 'a dashboard cookie never reaches VS Code');
  // Two policies, as two headers: the browser enforces each, so both have to pass.
  const policies = wb.rawHeaders.filter((v, i) => i % 2 === 0 && v.toLowerCase() === 'content-security-policy').length;
  assert.equal(policies, 2);
  assert.match(wb.headers['content-security-policy'], new RegExp(`default-src 'self', frame-ancestors ${DASH.replace(/\./g, '\\.')}$`));
  // A tunnel that sends no X-Forwarded-Host still gets the right address told to the server.
  await raw(P, { path: `${base}/`, headers: H() });
  assert.equal(readJson(path.join(fx.serverDir, 'last.json')).headers['x-forwarded-host'], 'ide.example.com');

  // The secret-storage key: the address as Origin and the client half, nothing else.
  const half = crypto.randomBytes(32).toString('base64url');
  const mint = (headers) => raw(P, { method: 'POST', path: '/_vscode-cli/mint-key', headers: H({ cookie: `vscode-cli-secret-half=${half}`, ...headers }) });
  const minted = await mint({ origin: SHARE });
  assert.equal(minted.status, 200);
  assert.equal(minted.body.length, 32);
  assert.equal((await mint({})).status, 403, 'no Origin');
  assert.equal((await mint({ origin: 'https://evil.test' })).status, 403);
  assert.equal((await raw(P, { method: 'POST', path: '/_vscode-cli/mint-key', headers: H({ origin: SHARE }) })).status, 403, 'no client half');
  assert.equal((await raw(P, { path: '/_vscode-cli/mint-key', headers: H() })).status, 405);

  // WebSockets: through, with the address as Origin; refused without it or with another.
  const ws = (over) => upgrade(P, { path: `${base}/?reconnectionToken=x`, host: bareHost(P), origin: SHARE, echo: true, ...over });
  const ok = await ws({});
  assert.match(ok.status, /101/);
  assert.match(ok.buf, /echo-me$/, 'bytes go through both ways');
  assert.equal(readJson(path.join(fx.serverDir, 'upgrade.json')).headers['x-forwarded-host'], 'ide.example.com');
  const refusal = async () => (await l.proxy('GET', '/api/tunnel')).json.refusal;
  assert.match((await ws({ origin: undefined })).status, /403/);
  assert.deepEqual({ reason: (await refusal()).reason, websocket: (await refusal()).websocket }, { reason: 'origin missing', websocket: true });
  assert.match((await ws({ origin: 'https://evil.test' })).status, /403/);
  assert.deepEqual({ reason: (await refusal()).reason, origin: (await refusal()).origin }, { reason: 'origin', origin: 'https://evil.test' });
  assert.match((await ws({ origin: DASH })).status, /403/);
  assert.match((await ws({ host: `evil.test:${P}` })).status, /421/);
  assert.deepEqual({ reason: (await refusal()).reason, host: (await refusal()).host, websocket: (await refusal()).websocket }, { reason: 'host', host: `evil.test:${P}`, websocket: true });
  assert.match((await upgrade(P, { path: '/embed/chat/x/ws', host: bareHost(P), origin: SHARE })).status || 'closed', /closed|^$/, 'the chat socket needs the viewer cookie');

  // The frame port is as it was: the tunnel's address is not an origin it accepts.
  const frame = Number(new URL(l.session.url).port);
  assert.match((await upgrade(frame, { path: `${base}/?reconnectionToken=x`, host: `127.0.0.1:${frame}`, origin: SHARE })).status, /403/);
  assert.equal((await raw(frame, { path: `${base}/_vscp-ping`, headers: { host: `127.0.0.1:${frame}` } })).status, 200, 'the workbench path on the frame port is the server\'s, not the tunnel\'s page');
  assert.notEqual((await raw(frame, { path: `${base}/_vscp-ping`, headers: { host: `127.0.0.1:${frame}` } })).headers['content-type'], 'image/gif');
});

test('tunnel: a new address replaces the old one at once; turning it off closes the port and forgets everything', async (t) => {
  const fx = await fixture(t);
  const l = await startLauncher(t, fx);
  const base = new URL(l.session.url).pathname.replace(/\/$/, '');
  const first = (await l.proxy('POST', '/api/tunnel', { origin: SHARE, dashboard: DASH })).json;
  const P = first.port;
  const ping = (origin) => raw(P, { path: `${base}/_vscp-ping`, headers: { host: `localhost:${P}`, ...(origin ? { origin } : {}) } });
  assert.equal((await ping(SHARE)).status, 200);
  assert.equal((await ping('https://evil.test')).status, 403);
  assert.equal((await l.proxy('GET', '/api/tunnel')).json.refusal.reason, 'origin');

  // A held-open socket on the old address goes when the address changes.
  const held = await new Promise((resolve) => {
    const s = net.connect(P, '127.0.0.1', () => {
      s.write(`GET ${base}/?x=1 HTTP/1.1\r\nHost: localhost:${P}\r\nOrigin: ${SHARE}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\n\r\n`);
    });
    let open = false;
    s.on('data', (c) => {
      if (/101/.test(c.toString('latin1'))) {
        open = true;
        resolve({ s, closed: new Promise((r) => s.on('close', () => r(true))) });
      }
    });
    s.on('error', () => {});
    setTimeout(() => !open && resolve(null), 2500);
  });
  assert.ok(held, 'a WebSocket was open on the old address');

  const second = await l.proxy('POST', '/api/tunnel', { origin: 'https://other.example.test' });
  assert.equal(second.json.origin, 'https://other.example.test');
  assert.equal(second.json.refusal, null, 'what was refused for the old address is forgotten with it');
  assert.equal(second.json.port, P, 'the port stays the same, so the tunnel keeps pointing at it');
  assert.deepEqual(second.json.dashboards, [DASH], 'the dashboard stays');
  assert.equal(await Promise.race([held.closed, sleep(2000).then(() => false)]), true, 'the socket for the old address was closed');
  assert.equal((await ping(SHARE)).status, 403);
  assert.equal((await ping('https://other.example.test')).status, 200);

  // The dashboard can be added on its own, and the address cannot be a dashboard's.
  const more = await l.proxy('POST', '/api/tunnel', { dashboard: 'https://dash2.example.com:8443' });
  assert.deepEqual(more.json.dashboards, [DASH, 'https://dash2.example.com:8443']);
  assert.equal((await l.proxy('POST', '/api/tunnel', { origin: 'https://dash2.example.com' })).status, 200, 'a dashboard on another port is another origin');
  assert.equal((await l.proxy('POST', '/api/tunnel', { origin: 'https://dash.example.com' })).status, 400, 'the address of a dashboard that frames it');

  assert.equal((await ping('https://evil.test')).status, 403);
  assert.ok((await l.proxy('GET', '/api/tunnel')).json.refusal, 'refused again');
  const off = await l.proxy('POST', '/api/tunnel/off', {});
  assert.deepEqual(off.json, { enabled: false, port: null, origin: null, dashboards: [], manifest: { state: 'off', file: null, error: null }, refusal: null });
  assert.equal(fs.existsSync(path.join(fx.dataDir, 'data', 'state', 'tunnel.json')), false);
  await assert.rejects(raw(P, { path: `${base}/_vscp-ping`, headers: { host: `localhost:${P}` } }), /ECONNREFUSED/, 'the port is closed');
  assert.equal((await l.proxy('GET', '/api/session')).json.tunnel.enabled, false);
});

test('tunnel: the port and the address survive a restart of the launcher', async (t) => {
  const fx = await fixture(t);
  const a = await startLauncher(t, fx);
  const on = (await a.proxy('POST', '/api/tunnel', { origin: SHARE, dashboard: DASH })).json;
  await a.stop();
  const b = await startLauncher(t, fx);
  const tun = (await b.proxy('GET', '/api/tunnel')).json;
  assert.equal(tun.enabled, true, 'the port is open again with no one asking');
  assert.equal(tun.port, on.port, 'the same port, so the tunnel need not change');
  assert.equal(tun.origin, SHARE);
  assert.deepEqual(tun.dashboards, [DASH]);
  const base = new URL(b.session.url).pathname.replace(/\/$/, '');
  assert.equal((await raw(tun.port, { path: `${base}/_vscp-ping`, headers: { host: `localhost:${tun.port}` } })).status, 200);
});

/** A copy of the launcher's files with an installed.json beside them: what Kiro Crew keeps under apps/<name>. */
function installedCopy(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vscp-installed-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const d of ['backend', 'extension']) fs.cpSync(path.join(ROOT, d), path.join(dir, d), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'app.json'), path.join(dir, 'app.json'));
  fs.writeFileSync(path.join(dir, 'installed.json'), '{"name":"vscode-pane"}');
  return dir;
}

test('tunnel: an installed copy\'s app.json lists the address while it is saved, and is written again after an Update', async (t) => {
  const fx = await fixture(t);
  const appRoot = installedCopy(t);
  const manifest = path.join(appRoot, 'app.json');
  const shipped = fs.readFileSync(manifest, 'utf8');
  const a = await startLauncher(t, { ...fx, appRoot });
  assert.equal(a.session.tunnel.manifest.state, 'off');
  assert.equal(fs.readFileSync(manifest, 'utf8'), shipped, 'untouched until an address is saved');

  const on = (await a.proxy('POST', '/api/tunnel', { origin: SHARE, dashboard: DASH })).json;
  assert.deepEqual([on.manifest.state, on.manifest.file], ['declared', manifest]);
  assert.deepEqual(readJson(manifest).ui.frameSources, [SHARE]);
  assert.equal(readJson(path.join(fx.dataDir, 'data', 'state', 'tunnel.json')).managed, SHARE);
  // Only that line changed.
  const edited = readJson(manifest);
  delete edited.ui.frameSources;
  assert.deepEqual(edited, JSON.parse(shipped));

  // Another address: the old line goes, the new one comes.
  await a.proxy('POST', '/api/tunnel', { origin: 'https://other.example.test' });
  assert.deepEqual(readJson(manifest).ui.frameSources, ['https://other.example.test']);

  // An Update puts the shipped file back; the next start writes the line again.
  await a.stop();
  fs.writeFileSync(manifest, shipped);
  const b = await startLauncher(t, { ...fx, appRoot });
  assert.deepEqual(readJson(manifest).ui.frameSources, ['https://other.example.test']);
  assert.equal(b.session.tunnel.manifest.state, 'declared');

  // Off: the line is taken out and the file is what it was shipped as.
  await b.proxy('POST', '/api/tunnel/off', {});
  assert.equal(fs.readFileSync(manifest, 'utf8'), shipped);
});

test('tunnel: a line the owner already had in app.json is not this app\'s, so Off leaves it there', async (t) => {
  const fx = await fixture(t);
  const appRoot = installedCopy(t);
  const manifest = path.join(appRoot, 'app.json');
  const doc = readJson(manifest);
  doc.ui = { ...(doc.ui || {}), frameSources: [SHARE] };
  fs.writeFileSync(manifest, JSON.stringify(doc, null, 2));
  const l = await startLauncher(t, { ...fx, appRoot });
  const on = (await l.proxy('POST', '/api/tunnel', { origin: SHARE, dashboard: DASH })).json;
  assert.equal(on.manifest.state, 'declared');
  assert.equal(readJson(path.join(fx.dataDir, 'data', 'state', 'tunnel.json')).managed, null, 'the owner\'s line is not claimed');
  await l.proxy('POST', '/api/tunnel/off', {});
  assert.deepEqual(readJson(manifest).ui.frameSources, [SHARE], 'Off leaves the owner\'s line');
});

test('tunnel: an Off that cannot take the line out says so, keeps the record that names it, and a later Off finishes the job', async (t) => {
  const fx = await fixture(t);
  const appRoot = installedCopy(t);
  const manifest = path.join(appRoot, 'app.json');
  const l = await startLauncher(t, { ...fx, appRoot });
  await l.proxy('POST', '/api/tunnel', { origin: SHARE, dashboard: DASH });
  assert.deepEqual(readJson(manifest).ui.frameSources, [SHARE]);
  const stateFile = path.join(fx.dataDir, 'data', 'state', 'tunnel.json');
  const savedManifest = fs.readFileSync(manifest, 'utf8');
  fs.writeFileSync(manifest, '{ not json'); // an edit that cannot succeed, on every platform and for every user
  try {
    const off = await l.proxy('POST', '/api/tunnel/off', {});
    assert.equal(off.status, 500);
    assert.notEqual(off.json.manifest.state, 'off', 'the failure is reported, not reported as off');
    assert.equal(readJson(stateFile).managed, SHARE, 'the record that names the line is kept');
    assert.equal(fs.readFileSync(manifest, 'utf8'), '{ not json', 'the unreadable manifest is left as it was');
    fs.writeFileSync(manifest, savedManifest);
    const again = await l.proxy('POST', '/api/tunnel/off', {});
    assert.equal(again.status, 200);
    assert.equal(readJson(manifest).ui.frameSources, undefined, 'the line is taken out');
    assert.equal(fs.existsSync(stateFile), false);
  } finally {
    fs.writeFileSync(manifest, savedManifest);
  }
});

test('tunnel: a manifest that cannot be edited is reported, and the route still works', async (t) => {
  const fx = await fixture(t);
  const appRoot = installedCopy(t);
  fs.writeFileSync(path.join(appRoot, 'app.json'), '{ not json');
  const l = await startLauncher(t, { ...fx, appRoot });
  const on = (await l.proxy('POST', '/api/tunnel', { origin: SHARE })).json;
  assert.equal(on.enabled, true);
  assert.equal(on.manifest.state, 'refused');
  assert.match(on.manifest.error, /not valid JSON/);
  assert.equal(fs.readFileSync(path.join(appRoot, 'app.json'), 'utf8'), '{ not json');
});
