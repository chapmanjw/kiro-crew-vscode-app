// The tunnel route's rules (backend/lib/tunnel.mjs): which addresses are acceptable
// (checked against Kiro Crew's own answers), the state kept between runs, which
// requests the tunnel's port answers, and the one line the app adds to its own
// app.json. The launcher end to end is test/tunnel-e2e.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import {
  MAX_DASHBOARDS, MAX_FRAME_SOURCES, PING_GIF, hostRefusal, parseShareOrigin, parseDashboardOrigin, parseTunnelState, serializeTunnelState,
  withDashboard, frameAncestorsValue, splitHost, tunnelRequestVerdict, withFrameSources, syncManifest, probePage, signInPage,
} from '../backend/lib/tunnel.mjs';
import { upstreamHeaderPairs } from '../backend/lib/frameproxy.mjs';
import { mintAllowed } from '../backend/lib/secretkey.mjs';
import { createKcProxy } from '../backend/lib/kcproxy.mjs';
import { createGatewayMock } from './support/gateway-mock.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const tmp = (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vscp-tunnel-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};

// -------------------------------------------------------------- addresses

test('parseShareOrigin agrees with Kiro Crew\'s own check on every input in the fixture', () => {
  const doc = JSON.parse(fs.readFileSync(path.join(HERE, 'fixtures', 'frame-origin-differential.json'), 'utf8'));
  assert.ok(doc.rows.length > 100);
  for (const row of doc.rows) {
    const r = parseShareOrigin(row.in);
    assert.equal(r.origin || null, row.out, `${JSON.stringify(row.in)} -> ${r.origin || r.error}`);
    // Never an address the gateway refuses: it would drop the whole ui.frameSources list.
    if (row.out) assert.equal(row.gatewayAcceptsOut, true, `the gateway refuses ${row.out}`);
    // Everything the gateway accepts as typed is accepted, and left as it is.
    if (row.gatewayAcceptsInput) assert.equal(r.origin, row.in);
  }
});

test('parseShareOrigin: what a person pastes, and what is refused with a reason', () => {
  const ok = (v, want) => assert.deepEqual(parseShareOrigin(v), { origin: want }, v);
  ok('https://vscode.example.com', 'https://vscode.example.com');
  ok('vscode.example.com', 'https://vscode.example.com');
  ok('  HTTPS://VSCode.Example.com/  ', 'https://vscode.example.com');
  ok('https://vscode.example.com:443/vsc-key/?folder=%2Fhome', 'https://vscode.example.com');
  const no = (v, re) => assert.match(parseShareOrigin(v).error || 'ACCEPTED', re, v);
  no('', /enter the tunnel/);
  no('http://vscode.example.com', /must be https/);
  no('ftp://vscode.example.com', /not an https address/);
  no('https://vscode.example.com:8443', /cannot name a port/);
  no('vscode.example.com:8443', /cannot name a port/);
  no('https://user:pw@vscode.example.com', /user name or password/);
  no('https://*.example.com', /wildcard/);
  no('https://127.0.0.1', /IP address/);
  no('https://localhost', /not a host name/);
  no('https://ide.localhost', /loopback/);
  no('https://github.io', /public suffix/);
  no('https://co.uk', /public suffix/);
  no('https://[::1]', /not an address|user name/);
  no('https://example.com\\@evil.test', /user name or password/);
  no('https://ex%61mple.com', /not an address/);
  no('https://a b.example.com', /not an address/);
  no(undefined, /must be text/);
  no({ origin: 'https://x.example.com' }, /must be text/);
  no(`https://${'a'.repeat(300)}.example.com`, /not an address/);
  assert.equal(hostRefusal('ide.example.com'), null);
  assert.match(hostRefusal('example'), /not a host name/);
});

test('parseDashboardOrigin: an https origin of a page, with or without a port, and nothing else', () => {
  assert.equal(parseDashboardOrigin('https://dash.example.com'), 'https://dash.example.com');
  assert.equal(parseDashboardOrigin('https://dash.example.com:8443'), 'https://dash.example.com:8443');
  assert.equal(parseDashboardOrigin('https://DASH.example.com:443'), 'https://dash.example.com');
  assert.equal(parseDashboardOrigin('https://dash.example.com/'), 'https://dash.example.com');
  for (const bad of ['http://dash.example.com', 'https://dash.example.com/apps/vscode-pane', 'https://dash.example.com?x', 'https://dash.example.com#x', 'https://u@dash.example.com', 'dash.example.com', '', null, 'https://', 'https://a b.example.com', 'javascript:alert(1)']) {
    assert.equal(parseDashboardOrigin(bad), null, String(bad));
  }
});

// -------------------------------------------------------------- state

test('the state file: round trip, and junk reads as nothing saved', () => {
  const st = { port: 40123, origin: 'https://ide.example.com', dashboards: ['https://dash.example.com'], managed: 'https://ide.example.com' };
  assert.deepEqual(parseTunnelState(serializeTunnelState(st)), st);
  const nothing = { port: 0, origin: null, dashboards: [], managed: null };
  for (const junk of ['', 'not json', '[]', 'null', '42', '{"port":"4","origin":4,"dashboards":"x","managed":[]}']) assert.deepEqual(parseTunnelState(junk), nothing, junk);
  // A hand-edited file cannot smuggle in something the rules refuse.
  const bad = parseTunnelState(JSON.stringify({ port: 70000, origin: 'http://ide.example.com', dashboards: ['https://dash.example.com/x', 'https://ok.example.com', 'https://ok.example.com', 5], managed: 'https://localhost' }));
  assert.deepEqual(bad, { port: 0, origin: null, dashboards: ['https://ok.example.com'], managed: null });
  const many = parseTunnelState(JSON.stringify({ dashboards: Array.from({ length: 9 }, (_, i) => `https://d${i}.example.com`) }));
  assert.equal(many.dashboards.length, MAX_DASHBOARDS);
  assert.equal(many.dashboards.at(-1), 'https://d8.example.com', 'the newest are kept');
});

test('withDashboard keeps the newest few, once each; frame-ancestors names them or nothing', () => {
  let d = [];
  for (const o of ['https://a.example.com', 'https://b.example.com', 'https://a.example.com', 'https://c.example.com', 'https://d.example.com', 'https://e.example.com']) d = withDashboard(d, o);
  assert.deepEqual(d, ['https://a.example.com', 'https://c.example.com', 'https://d.example.com', 'https://e.example.com'], 'a repeat moves to the end; the oldest drop out');
  assert.equal(d.length, MAX_DASHBOARDS);
  assert.equal(frameAncestorsValue(['https://a.example.com', 'https://b.example.com']), 'https://a.example.com https://b.example.com');
  assert.equal(frameAncestorsValue([]), "'none'");
});

// -------------------------------------------------------------- which requests are answered

test('splitHost', () => {
  assert.deepEqual(splitHost('LocalHost:4000'), { name: 'localhost', port: '4000' });
  assert.deepEqual(splitHost('127.0.0.1'), { name: '127.0.0.1', port: '' });
  assert.deepEqual(splitHost('[::1]:9'), { name: '[::1]', port: '9' });
  assert.deepEqual(splitHost('ide.example.com:443'), { name: 'ide.example.com', port: '443' });
  assert.deepEqual(splitHost(undefined), { name: '', port: '' });
});

test('tunnelRequestVerdict: nothing before an address is saved, then only traffic that names that address', () => {
  const cfg = { origin: 'https://ide.example.com', port: 40123 };
  const get = (over = {}) => ({ method: 'GET', host: 'localhost:40123', origin: undefined, xForwardedHost: undefined, upgrade: false, ...over });
  const v = (req, c = cfg) => tunnelRequestVerdict(req, c);
  // Fail closed.
  assert.deepEqual(v(get(), { origin: null, port: 40123 }), { ok: false, status: 503, reason: 'no tunnel address is saved' });
  assert.equal(v(get(), null).ok, false);
  // What the tunnel sends: a loopback Host it dialled, the browser's Origin, X-Forwarded-Host.
  assert.deepEqual(v(get({ origin: 'https://ide.example.com', xForwardedHost: 'ide.example.com' })), { ok: true });
  assert.deepEqual(v(get()), { ok: true }, 'a navigation carries no Origin');
  for (const host of ['localhost:40123', 'LOCALHOST:40123', '127.0.0.1:40123', '127.0.0.1', '[::1]:40123', 'ide.example.com', 'ide.example.com:443']) assert.equal(v(get({ host })).ok, true, host);
  // A page that rebinds its own name to 127.0.0.1, another port, another tunnel.
  for (const host of ['evil.test:40123', 'localhost:9999', '127.0.0.1:1', 'ide.example.com:8443', 'sub.localhost:40123', 'other.example.com', '', undefined]) {
    assert.deepEqual(v(get({ host })), { ok: false, status: 421, reason: 'host' }, String(host));
  }
  // X-Forwarded-Host, when sent, is the address (a tunnel for another name pointed at this port).
  assert.deepEqual(v(get({ xForwardedHost: 'other.example.com' })), { ok: false, status: 421, reason: 'forwarded host' });
  assert.equal(v(get({ xForwardedHost: 'ide.example.com, proxy.test' })).ok, true, 'the first hop counts');
  assert.equal(v(get({ xForwardedHost: 'proxy.test, ide.example.com' })).ok, false);
  // Origin: the address, case aside; any other is refused, 'null' included.
  assert.equal(v(get({ origin: 'HTTPS://IDE.EXAMPLE.COM' })).ok, true);
  for (const origin of ['https://evil.test', 'http://ide.example.com', 'https://ide.example.com:8443', 'null', 'https://ide.example.com.evil.test', 'https://dash.example.com']) {
    assert.deepEqual(v(get({ origin })), { ok: false, status: 403, reason: 'origin' }, origin);
  }
  // A WebSocket upgrade, and anything that changes something, must carry it.
  assert.deepEqual(v(get({ upgrade: true })), { ok: false, status: 403, reason: 'origin missing' });
  assert.equal(v(get({ upgrade: true, origin: 'https://ide.example.com' })).ok, true);
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
    assert.equal(v(get({ method })).ok, false, method);
    assert.equal(v(get({ method, origin: 'https://ide.example.com' })).ok, true, `${method} with the Origin`);
  }
  for (const method of ['GET', 'HEAD', 'OPTIONS']) assert.equal(v(get({ method })).ok, true, method);
});

// -------------------------------------------------------------- the line in app.json

const MANIFEST = `${JSON.stringify({ name: 'vscode-pane', version: '1.0.0', ui: { entry: 'x.mjs', pages: [{ route: '/apps/vscode-pane' }] }, backend: { port: 'auto' } }, null, 2)}\n`;

test('withFrameSources: adds, removes, keeps everything else where it is, and says when nothing changed', () => {
  const add = withFrameSources(MANIFEST, { add: 'https://ide.example.com' });
  assert.equal(add.changed, true);
  const m = JSON.parse(add.text);
  assert.deepEqual(m.ui.frameSources, ['https://ide.example.com']);
  assert.deepEqual(Object.keys(m), ['name', 'version', 'ui', 'backend'], 'key order kept');
  assert.deepEqual(Object.keys(m.ui), ['entry', 'pages', 'frameSources']);
  assert.ok(add.text.endsWith('\n') && !add.text.endsWith('\n\n'));
  assert.deepEqual(JSON.parse(MANIFEST).ui.pages, m.ui.pages);
  // Again: nothing to do, the text is returned as it was.
  const again = withFrameSources(add.text, { add: 'https://ide.example.com' });
  assert.deepEqual(again, { text: add.text, changed: false });
  // A change of address takes the old line out and no other.
  const other = JSON.parse(withFrameSources(withFrameSources(MANIFEST, { add: 'https://keep.example.com' }).text, { add: 'https://a.example.com' }).text);
  assert.deepEqual(other.ui.frameSources, ['https://keep.example.com', 'https://a.example.com']);
  const swapped = withFrameSources(JSON.stringify(other), { add: 'https://b.example.com', remove: 'https://a.example.com' });
  assert.deepEqual(JSON.parse(swapped.text).ui.frameSources, ['https://keep.example.com', 'https://b.example.com']);
  // Turning it off removes the entry and the empty list, and the file is what it was.
  const back = withFrameSources(add.text, { remove: 'https://ide.example.com' });
  assert.equal(back.changed, true);
  assert.deepEqual(JSON.parse(back.text), JSON.parse(MANIFEST));
  assert.equal(back.text, MANIFEST, 'byte for byte');
  // Nothing declared and nothing asked: untouched, even without a ui section.
  assert.deepEqual(withFrameSources('{"name":"x"}', {}), { text: '{"name":"x"}', changed: false });
  const noUi = JSON.parse(withFrameSources('{"name":"x"}', { add: 'https://ide.example.com' }).text);
  assert.deepEqual(noUi, { name: 'x', ui: { frameSources: ['https://ide.example.com'] } });
  // Replacing the same address is not a removal.
  assert.equal(withFrameSources(add.text, { add: 'https://ide.example.com', remove: 'https://ide.example.com' }).changed, false);
});

test('withFrameSources refuses what it cannot edit safely', () => {
  assert.match(withFrameSources('not json', { add: 'https://a.example.com' }).error, /not valid JSON/);
  assert.match(withFrameSources('[]', { add: 'https://a.example.com' }).error, /not a JSON object/);
  assert.match(withFrameSources('{"ui":[]}', { add: 'https://a.example.com' }).error, /ui section/);
  assert.match(withFrameSources('{"ui":{"frameSources":"https://a.example.com"}}', { add: 'https://b.example.com' }).error, /not a list/);
  const full = JSON.stringify({ ui: { frameSources: Array.from({ length: MAX_FRAME_SOURCES }, (_, i) => `https://s${i}.example.com`) } });
  assert.match(withFrameSources(full, { add: 'https://one-more.example.com' }).error, /allows 8/);
  assert.equal(withFrameSources(full, { add: 'https://s3.example.com' }).changed, false, 'already listed: no new entry');
});

test('syncManifest edits an installed copy and never a checkout', (t) => {
  const root = tmp(t);
  fs.writeFileSync(path.join(root, 'app.json'), MANIFEST);
  // A checkout: no installed.json, so nothing is written.
  assert.deepEqual(syncManifest(root, { add: 'https://ide.example.com' }), { state: 'not_installed', changed: false, file: path.join(root, 'app.json') });
  assert.equal(fs.readFileSync(path.join(root, 'app.json'), 'utf8'), MANIFEST);
  // An installed copy.
  fs.writeFileSync(path.join(root, 'installed.json'), '{}');
  fs.chmodSync(path.join(root, 'app.json'), 0o640);
  const first = syncManifest(root, { add: 'https://ide.example.com' });
  assert.deepEqual([first.state, first.changed], ['declared', true]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'app.json'), 'utf8')).ui.frameSources, ['https://ide.example.com']);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(root, 'app.json')).mode & 0o777, 0o640, 'the file keeps its mode');
  assert.deepEqual(fs.readdirSync(root).sort(), ['app.json', 'installed.json'], 'no temporary file is left');
  assert.deepEqual(syncManifest(root, { add: 'https://ide.example.com' }).changed, false, 'the second call has nothing to do');
  const gone = syncManifest(root, { remove: 'https://ide.example.com' });
  assert.deepEqual([gone.state, gone.changed], ['declared', true]);
  assert.equal(fs.readFileSync(path.join(root, 'app.json'), 'utf8'), MANIFEST);
  // A manifest that cannot be edited is reported and left alone.
  fs.writeFileSync(path.join(root, 'app.json'), 'oops');
  const bad = syncManifest(root, { add: 'https://ide.example.com' });
  assert.equal(bad.state, 'refused');
  assert.match(bad.error, /not valid JSON/);
  assert.equal(fs.readFileSync(path.join(root, 'app.json'), 'utf8'), 'oops');
  // A symlink or a missing file is not followed or created.
  fs.rmSync(path.join(root, 'app.json'));
  assert.equal(syncManifest(root, { add: 'https://ide.example.com' }).state, 'unreadable');
  fs.writeFileSync(path.join(root, 'real.json'), MANIFEST);
  fs.symlinkSync(path.join(root, 'real.json'), path.join(root, 'app.json'));
  assert.equal(syncManifest(root, { add: 'https://ide.example.com' }).state, 'unreadable');
  assert.equal(fs.readFileSync(path.join(root, 'real.json'), 'utf8'), MANIFEST, 'the target of the link is untouched');
});

// -------------------------------------------------------------- the pages the launcher answers with

test('the probe page tells only the dashboards that may frame it, and the ping is a real GIF', () => {
  const html = probePage('AbC_123-xyz', ['https://dash.example.com', 'https://d2.example.com:8443']);
  assert.match(html, /vscodePaneProbe:"AbC_123-xyz"/);
  assert.match(html, /via:'tunnel'/);
  assert.match(html, /\["https:\/\/dash\.example\.com","https:\/\/d2\.example\.com:8443"\]/);
  assert.doesNotMatch(html, /postMessage\([^)]*'\*'/, 'never to every origin');
  assert.match(probePage('AbC_123-xyz', []), /var t=\[\];/);
  // Anything that is not a dashboard origin is dropped, and the run id is a plain token.
  assert.match(probePage('AbC_123-xyz', ['</script><script>alert(1)</script>', 'https://ok.example.com']), /var t=\["https:\/\/ok\.example\.com"\];/);
  for (const bad of ['', 'a"b', 'x'.repeat(65), 'a b', '</script>']) assert.throws(() => probePage(bad, []), /bad run id/, bad);
  assert.equal(PING_GIF.subarray(0, 6).toString('latin1'), 'GIF89a');
  assert.match(signInPage(), /Check again/);
});

test('the tunnel\'s sign-in page does not claim an authentication it cannot observe', () => {
  assert.match(signInPage(), /cannot tell who your tunnel lets in/);
  assert.doesNotMatch(signInPage(), /You are signed in/);
});

test('withFrameSources and syncManifest say whether this call added the line; atomicWrite leaves no temporary folder or link target behind', (t) => {
  const r = withFrameSources(MANIFEST, { add: 'https://ide.example.com' });
  assert.equal(r.added, true);
  assert.equal(withFrameSources(r.text, { add: 'https://ide.example.com' }).added, undefined, 'a line already there is not this call\'s');
  const root = tmp(t);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'installed.json'), '{}');
  fs.writeFileSync(path.join(root, 'app.json'), MANIFEST);
  const sentinel = path.join(root, 'sentinel.txt');
  fs.writeFileSync(sentinel, 'keep');
  if (process.platform !== 'win32') fs.symlinkSync(sentinel, path.join(root, `.app.json.${process.pid}.tmp`));
  const first = syncManifest(root, { add: 'https://ide.example.com' });
  assert.equal(first.added, true);
  assert.equal(syncManifest(root, { add: 'https://ide.example.com' }).added, undefined);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep', 'a link at the old predictable name is never written through');
  assert.deepEqual(fs.readdirSync(root).filter((n) => n.startsWith('.vscp-write-')), [], 'the temporary folder is gone');
  assert.match(fs.readFileSync(path.join(root, 'app.json'), 'utf8'), /ide\.example\.com/);
});

// -------------------------------------------------------------- the pieces of the proxy the route changes

test('upstreamHeaderPairs on the tunnel: the address the browser used replaces whatever the tunnel sent', () => {
  const raw = ['Host', 'localhost:40123', 'X-Forwarded-Host', 'proxy.test', 'X-Original-Host', 'evil.test', 'x-forwarded-proto', 'http', 'X-Forwarded-Port', '8080', 'Origin', 'https://ide.example.com', 'Cookie', 'a=b', 'Accept', '*/*'];
  const plain = Object.fromEntries(upstreamHeaderPairs(raw, 'tok').map(([k, v]) => [k.toLowerCase(), v]));
  assert.equal(plain['x-forwarded-host'], 'proxy.test', 'without a tunnel the headers pass as they were');
  const t = upstreamHeaderPairs(raw, 'tok', { forwardedHost: 'ide.example.com' });
  const h = Object.fromEntries(t.map(([k, v]) => [k.toLowerCase(), v]));
  assert.equal(h['x-forwarded-host'], 'ide.example.com');
  assert.equal(h['x-forwarded-proto'], 'https');
  assert.equal(h['x-original-host'], undefined, 'x-original-host would win over x-forwarded-host in the server');
  assert.equal(h['x-forwarded-port'], undefined);
  assert.equal(t.filter(([k]) => k.toLowerCase() === 'x-forwarded-host').length, 1);
  assert.equal(h.origin, 'https://ide.example.com');
  assert.equal(h.cookie, 'vscode-tkn=tok', 'the browser\'s cookies never reach the server');
  assert.throws(() => upstreamHeaderPairs(raw, 'tok', { forwardedHost: 'a b' }), /unsafe forwarded host/);
  assert.throws(() => upstreamHeaderPairs(raw, 'tok', { forwardedHost: 'a.example.com\r\nX: y' }), /unsafe forwarded host/);
});

test('mintAllowed on the tunnel: the address as Origin, a client half, nothing else', () => {
  const base = { method: 'POST', host: 'localhost:40123', listenPort: 1, clientHalf: Buffer.alloc(32), isLoopbackHost: () => true, tunnelOrigin: 'https://ide.example.com' };
  assert.deepEqual(mintAllowed({ ...base, origin: 'https://ide.example.com' }), { ok: true });
  assert.deepEqual(mintAllowed({ ...base, origin: 'HTTPS://IDE.EXAMPLE.COM' }), { ok: true });
  assert.equal(mintAllowed({ ...base, origin: undefined }).status, 403, 'a missing Origin is refused');
  assert.equal(mintAllowed({ ...base, origin: 'https://evil.test' }).status, 403);
  assert.equal(mintAllowed({ ...base, origin: 'http://127.0.0.1:1' }).status, 403, 'the frame port\'s origin is not the tunnel\'s');
  assert.equal(mintAllowed({ ...base, origin: 'https://ide.example.com', clientHalf: null }).status, 403);
  assert.equal(mintAllowed({ ...base, method: 'GET', origin: 'https://ide.example.com' }).status, 405);
  // Without a tunnel the old rules stand.
  assert.equal(mintAllowed({ ...base, tunnelOrigin: null, origin: 'https://ide.example.com' }).status, 403);
  assert.deepEqual(mintAllowed({ ...base, tunnelOrigin: null, origin: 'http://127.0.0.1:1' }), { ok: true });
});

test('the Kiro Crew chat on the tunnel: served for the address\'s Origin only', async (t) => {
  const mock = createGatewayMock({ secret: 's' });
  const gw = new URL(await mock.listen());
  const dir = tmp(t);
  const kc = createKcProxy({ gatewayPort: Number(gw.port), stateFile: path.join(dir, 'kc.json'), frameAncestors: () => ['https://ide.example.com', 'https://dash.example.com'] });
  await kc.listen();
  const shared = http.createServer((q, s) => kc.serveShared(q, s, 'https://ide.example.com'));
  const plain = http.createServer((q, s) => kc.serveShared(q, s));
  await new Promise((ok) => shared.listen(0, '127.0.0.1', ok));
  await new Promise((ok) => plain.listen(0, '127.0.0.1', ok));
  t.after(async () => {
    shared.close();
    plain.close();
    await kc.close();
    await mock.close();
  });
  const get = (port, headers, method = 'GET', p = '/api/auth/me') => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    r.on('error', reject);
    r.end();
  });
  // The mock gateway answers 401 to a request with no session; what these checks tell apart is
  // the launcher's gate (403 or 421) from a request that was passed on.
  const passed = (status) => status !== 403 && status !== 421;
  const sp = shared.address().port;
  assert.equal(passed(await get(sp, { host: `localhost:${sp}`, origin: 'https://ide.example.com' })), true, 'the address as Origin');
  assert.equal(passed(await get(sp, { host: `localhost:${sp}` })), true, 'a navigation has none');
  assert.equal(await get(sp, { host: `localhost:${sp}`, origin: 'https://evil.test' }), 403);
  assert.equal(await get(sp, { host: `localhost:${sp}`, origin: `http://localhost:${sp}` }), 403, 'the Host is not the origin here');
  assert.equal(await get(sp, { host: `localhost:${sp}` }, 'POST', '/api/auth/logout'), 403, 'a change with no Origin');
  assert.equal(passed(await get(sp, { host: `localhost:${sp}`, origin: 'https://ide.example.com' }, 'POST', '/api/auth/logout')), true);
  // The web origin's rule is unchanged: the Origin is http://<Host>.
  const pp = plain.address().port;
  assert.equal(passed(await get(pp, { host: 'vscode-pane.apps.localhost:7', origin: 'http://vscode-pane.apps.localhost:7' })), true);
  assert.equal(await get(pp, { host: 'vscode-pane.apps.localhost:7', origin: 'https://ide.example.com' }), 403);
});
