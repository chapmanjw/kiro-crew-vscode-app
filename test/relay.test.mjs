// The rules the launcher applies to a request the gateway route relayed (backend/lib/relay.mjs),
// the small options the route added to the proxy and the cookies, and the names the route module
// (backend/gateway_relay.py) and the launcher have to agree on. The launcher end to end is
// test/relay-e2e.test.mjs; the module itself, with Python, is test/relay-gateway.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { RELAY_HEADER, PUBLIC_ORIGIN_HEADER, parsePublicOrigin, relayClaim } from '../backend/lib/relay.mjs';
import { upstreamHeaderPairs } from '../backend/lib/frameproxy.mjs';
import { secretCookies, viewerCookieHeader, MINT_PATH, PATH_COOKIE, CLIENT_COOKIE, VIEWER_COOKIE, encodeKeyPart } from '../backend/lib/secretkey.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('parsePublicOrigin: a scheme and a host, nothing else, in the form the workbench connects back to', () => {
  const ok = (v) => parsePublicOrigin(v);
  assert.deepEqual(ok('https://dash.example.com'), { origin: 'https://dash.example.com', host: 'dash.example.com', proto: 'https' });
  assert.deepEqual(ok('http://localhost:5476'), { origin: 'http://localhost:5476', host: 'localhost:5476', proto: 'http' });
  assert.deepEqual(ok('  HTTPS://Dash.Example.COM:8443 '), { origin: 'https://dash.example.com:8443', host: 'dash.example.com:8443', proto: 'https' }, 'case and spaces');
  assert.equal(ok('https://dash.example.com:443').host, 'dash.example.com', 'the scheme\'s own port is not part of the host');
  assert.equal(ok('http://dash.example.com:80').host, 'dash.example.com');
  assert.equal(ok('https://dash.example.com:80').host, 'dash.example.com:80', 'another scheme\'s port is');
  assert.deepEqual(ok('http://[::1]:5476'), { origin: 'http://[::1]:5476', host: '[::1]:5476', proto: 'http' });
  assert.deepEqual(ok('http://127.0.0.1:41000'), { origin: 'http://127.0.0.1:41000', host: '127.0.0.1:41000', proto: 'http' });
  for (const bad of [
    undefined, null, 5, {}, '', ' ', 'dash.example.com', '//dash.example.com', 'ftp://dash.example.com', 'javascript:alert(1)', 'https:///x', 'https://',
    'https://dash.example.com/', 'https://dash.example.com/x', 'https://dash.example.com?x=1', 'https://dash.example.com#x', 'https://u@dash.example.com', 'https://u:p@dash.example.com',
    'https://dash.example.com\\@evil.example', 'https://dash example.com', 'https://dash.example.com:99999', 'https://dash.example.com:', 'https://-a.example.com', 'https://a-.example.com',
    'https://a..example.com', 'https://under_score.example.com', 'https://[::1', 'https://::1', 'https://dash.example.com\r\nX: y', `https://${'a'.repeat(300)}.example.com`,
  ]) {
    assert.equal(parsePublicOrigin(bad), null, JSON.stringify(bad));
  }
});

test('relayClaim: only the header value 1, for an app name that can be a path, with whatever address parses', () => {
  assert.equal(RELAY_HEADER, 'x-vscp-relay');
  assert.equal(PUBLIC_ORIGIN_HEADER, 'x-vscp-public-origin');
  const withOrigin = relayClaim({ 'x-vscp-relay': '1', 'x-vscp-public-origin': 'https://dash.example.com:8443' }, 'vscode-pane');
  assert.deepEqual(withOrigin, { prefix: '/api/apps/vscode-pane', origin: 'https://dash.example.com:8443', host: 'dash.example.com:8443', proto: 'https' });
  assert.deepEqual(relayClaim({ 'x-vscp-relay': '1' }, 'vscode-pane'), { prefix: '/api/apps/vscode-pane', origin: null, host: null, proto: null });
  assert.deepEqual(relayClaim({ 'x-vscp-relay': '1', 'x-vscp-public-origin': 'nonsense' }, 'vscode-pane'), { prefix: '/api/apps/vscode-pane', origin: null, host: null, proto: null }, 'the claim stands, the address does not');
  for (const v of [undefined, '', '0', 'true', '2', 'yes', ' 1', '1 ', ['1']]) assert.equal(relayClaim({ 'x-vscp-relay': v }, 'vscode-pane'), null, JSON.stringify(v));
  assert.equal(relayClaim({}, 'vscode-pane'), null);
  assert.equal(relayClaim(null, 'vscode-pane'), null);
  assert.equal(relayClaim({ 'x-vscp-public-origin': 'https://dash.example.com' }, 'vscode-pane'), null, 'an address alone is not a claim');
  for (const app of ['', undefined, null, 'A', '../x', 'a/b', 'a b', '-a', 'a?b']) assert.equal(relayClaim({ 'x-vscp-relay': '1' }, app), null, String(app));
});

test('upstreamHeaderPairs through the route: the address, proto and prefix replace what the request said; the route\'s own headers stop here', () => {
  const raw = ['Host', '127.0.0.1:41000', 'X-Vscp-Relay', '1', 'X-Vscp-Public-Origin', 'https://dash.example.com', 'x-vscp-other', 'y', 'X-Forwarded-Prefix', '/evil', 'X-Forwarded-Host', 'proxy.internal', 'X-Original-Host', 'evil.example', 'X-Forwarded-Port', '8080', 'Accept', '*/*', 'Cookie', 'a=b'];
  const map = (pairs) => Object.fromEntries(pairs.map(([k, v]) => [k.toLowerCase(), v]));
  const count = (pairs, name) => pairs.filter(([k]) => k.toLowerCase() === name).length;
  const relayed = upstreamHeaderPairs(raw, 'tok', { forwardedHost: 'dash.example.com', forwardedPrefix: '/api/apps/vscode-pane/vsc-K1' });
  const h = map(relayed);
  assert.equal(h['x-forwarded-host'], 'dash.example.com');
  assert.equal(h['x-forwarded-proto'], 'https');
  assert.equal(h['x-forwarded-prefix'], '/api/apps/vscode-pane/vsc-K1');
  for (const name of ['x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-prefix']) assert.equal(count(relayed, name), 1, name);
  assert.equal(h['x-original-host'], undefined);
  assert.equal(h['x-forwarded-port'], undefined);
  assert.equal(Object.keys(h).some((k) => k.startsWith('x-vscp-')), false);
  assert.equal(h.cookie, 'vscode-tkn=tok');
  assert.equal(h.accept, '*/*');

  // Plain http, as a dashboard on a loopback address is.
  assert.equal(map(upstreamHeaderPairs(raw, 'tok', { forwardedHost: 'localhost:5476', forwardedProto: 'http', forwardedPrefix: '/api/apps/vscode-pane/vsc-K1' }))['x-forwarded-proto'], 'http');

  // Without an address there is no prefix to tell, and the route's headers and a stray prefix still do not pass.
  const bare = map(upstreamHeaderPairs(raw, 'tok', { forwardedPrefix: '/api/apps/vscode-pane/vsc-K1' }));
  assert.equal(bare['x-forwarded-prefix'], undefined);
  assert.equal(bare['x-forwarded-host'], 'proxy.internal', 'as before: with no tunnel or route the headers pass as they were');
  assert.equal(Object.keys(bare).some((k) => k.startsWith('x-vscp-')), false);

  // What cannot be a path prefix is refused, because the workbench builds every URL it hands out from it.
  for (const bad of ['//x', '/a/../b', '/a/./b', '/..', '/a?b', '/a#b', '/a b', '/a\\b', 'a/b', '/a/', '/', '/a\r\nX: y', '/a;b', '/%2e%2e/x', '/é']) {
    assert.throws(() => upstreamHeaderPairs(raw, 'tok', { forwardedHost: 'dash.example.com', forwardedPrefix: bad }), /unsafe forwarded prefix/, JSON.stringify(bad));
  }
  assert.throws(() => upstreamHeaderPairs(raw, 'tok', { forwardedHost: 'dash.example.com', forwardedProto: 'ftp' }), /unsafe forwarded proto/);
  assert.throws(() => upstreamHeaderPairs(raw, 'tok', { forwardedHost: 'dash.example.com', forwardedProto: 'https\r\nX: y' }), /unsafe forwarded proto/);
  // Dots inside a name are fine.
  assert.equal(map(upstreamHeaderPairs(raw, 'tok', { forwardedHost: 'dash.example.com', forwardedPrefix: '/api/apps/vscode-pane/vsc-a.b_c-d' }))['x-forwarded-prefix'], '/api/apps/vscode-pane/vsc-a.b_c-d');
});

test('the cookies behind the route are pinned to the app\'s path, and nothing unsafe can be a path', () => {
  const half = crypto.randomBytes(32);
  const prefix = '/api/apps/vscode-pane/';
  const [p, c] = secretCookies(half, { mintPath: `/api/apps/vscode-pane${MINT_PATH}`, cookiePath: prefix });
  assert.equal(p, `${PATH_COOKIE}=/api/apps/vscode-pane/_vscode-cli/mint-key; Path=${prefix}; SameSite=None; Secure; Partitioned`);
  assert.equal(c, `${CLIENT_COOKIE}=${encodeKeyPart(half)}; HttpOnly; Max-Age=34560000; Path=${prefix}; SameSite=None; Secure; Partitioned`);
  // The default is the root, as before.
  assert.equal(secretCookies(half)[0], `${PATH_COOKIE}=${MINT_PATH}; Path=/; SameSite=None; Secure; Partitioned`);
  assert.equal(secretCookies(half, {})[1], `${CLIENT_COOKIE}=${encodeKeyPart(half)}; HttpOnly; Max-Age=34560000; Path=/; SameSite=None; Secure; Partitioned`);

  const secret = 'A'.repeat(32);
  assert.equal(viewerCookieHeader(secret, { path: prefix }), `${VIEWER_COOKIE}=${secret}; Path=${prefix}; HttpOnly; SameSite=None; Secure; Partitioned`);
  assert.equal(viewerCookieHeader(secret), `${VIEWER_COOKIE}=${secret}; Path=/; HttpOnly; SameSite=None; Secure; Partitioned`);

  for (const bad of ['', 'a', 'api/apps', '/a b', '/a;b', '/a,b', '/a\r\nSet-Cookie: x=y', '/é', '/a=b']) {
    assert.throws(() => secretCookies(half, { cookiePath: bad }), /unsafe cookie path/, `cookiePath ${JSON.stringify(bad)}`);
    assert.throws(() => secretCookies(half, { mintPath: bad }), /unsafe cookie path/, `mintPath ${JSON.stringify(bad)}`);
    assert.throws(() => viewerCookieHeader(secret, { path: bad }), /unsafe cookie path/, `viewer path ${JSON.stringify(bad)}`);
  }
});

test('the route module opens no listener, starts no process, dials only loopback, and imports only what the gateway ships', () => {
  const py = fs.readFileSync(path.join(ROOT, 'backend', 'gateway_relay.py'), 'utf8');
  const code = py.replace(/"""[\s\S]*?"""/g, '').replace(/^\s*#.*$/gm, '');
  const names = (re) => [...new Set([...code.matchAll(re)].map((m) => (m[1] || m[2]).split('.')[0]))].sort();
  assert.deepEqual(names(/^(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/gm), ['__future__', 'aiohttp', 'asyncio', 'json', 'logging', 'pathlib', 're', 'time', 'typing', 'urllib', 'yarl']);
  // The two imports made inside functions, each used when Kiro Crew is there: the gateway's own origin check and the owner predicate.
  assert.deepEqual([...code.matchAll(/^[ \t]+(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/gm)].map((m) => m[1] || m[2]), ['kiro_crew.dashboard.origin', 'kiro_crew.dashboard.handlers']);
  for (const [what, banned] of [
    ['a listener', /\b(?:TCPSite|UnixSite|SockSite|AppRunner|create_server|start_server|start_unix_server|serve_forever)\b|\.listen\(|\.bind\(/],
    ['a wildcard address', /0\.0\.0\.0|\[::\]|"::"/],
    ['a process or dynamic code', /\b(?:subprocess|importlib|pickle|marshal|ctypes|__import__)\b|\bos\.(?:system|popen|exec\w*|spawn\w*)\b|(?<![.\w])(?:eval|exec|compile)\(/],
    ['a file written', /\.write_text\(|\.write_bytes\(|open\([^)]*['"][wa+]/],
  ]) assert.doesNotMatch(code, banned, what);
  // Every address it dials is the launcher's, on this machine.
  const dialled = [...code.matchAll(/(?:\bhttps?|\bwss?|\{scheme\}):\/\/(127\.0\.0\.1:\{port\}|[^/"'\s{]+)/g)].map((m) => m[1]);
  assert.ok(dialled.length >= 2, 'the check sees the places it dials');
  assert.deepEqual([...new Set(dialled)], ['127.0.0.1:{port}'], 'only the launcher\'s frame port on loopback');
});

test('the route module and the launcher agree on the app\'s name, the claim headers, the mint path, the cookie names and the hooks', () => {
  const py = fs.readFileSync(path.join(ROOT, 'backend', 'gateway_relay.py'), 'utf8');
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8'));
  assert.match(py, new RegExp(`^APP_NAME = "${manifest.name}"$`, 'm'));
  assert.match(py, /^PREFIX = f"\/api\/apps\/\{APP_NAME\}"$/m);
  assert.match(py, new RegExp(`^MINT_PATH = "${MINT_PATH}"$`, 'm'));
  // Header names are written in their usual capitals in the module; HTTP does not care.
  const lower = py.toLowerCase();
  assert.ok(lower.includes(`"${RELAY_HEADER}"`), 'the claim header');
  assert.ok(lower.includes(`"${PUBLIC_ORIGIN_HEADER}"`), 'the address header');
  assert.match(py, new RegExp(`"${CLIENT_COOKIE}"`));
  assert.match(py, new RegExp(`"${VIEWER_COOKIE}"`));
  assert.match(PATH_COOKIE, /^vscode[-.]/, 'the pattern of the cookies the module lets the workbench set');
  assert.ok(py.includes('vscode[-.][A-Za-z0-9_.-]*|vscp-viewer'), 'the cookie names the module lets through');

  // The manifest names the two hooks, and the module defines them.
  const hooks = manifest.backend.hooks;
  assert.deepEqual(Object.keys(hooks).sort(), ['on_shutdown', 'routes']);
  for (const ref of Object.values(hooks)) {
    const [mod, fn] = ref.split(':');
    const file = path.join(ROOT, `${mod.replace(/\./g, '/')}.py`);
    assert.ok(fs.existsSync(file), `${ref}: ${file}`);
    assert.match(fs.readFileSync(file, 'utf8'), new RegExp(`^(?:async )?def ${fn}\\(`, 'm'), ref);
  }
  assert.equal(manifest.backend.webOrigin, true, 'the web origin stays: it is what a dashboard on this machine\'s loopback uses');
});
