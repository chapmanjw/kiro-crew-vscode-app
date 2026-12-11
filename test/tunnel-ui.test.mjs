// The tunnel route in the page's core module (ui/vscode-pane-core-*.mjs): the URLs on the
// tunnel, the verdict of the page's checks, and the setup panel's content for each step.
// The page itself (the checks it runs in a browser) is in scripts/tunnel-smoke.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const coreFile = fs.readdirSync(path.join(ROOT, 'ui')).find((f) => /^vscode-pane-core-.*\.mjs$/.test(f));
const core = await import(pathToFileURL(path.join(ROOT, 'ui', coreFile)).href);
const { tunnelOrigin, tunnelUrl, tunnelPageUrl, tunnelVerdict, tunnelAdvice, frameUrlFor, chooseFrameUrl } = core;

const KEY = 'AbCdEf_123-xyz';
const session = (over = {}) => ({
  url: `http://127.0.0.1:41000/vsc-${KEY}/?folder=%2Fhome%2Fme`,
  tunnel: { enabled: true, port: 40123, origin: 'https://ide.example.com', dashboards: ['https://dash.example.com'], manifest: { state: 'declared', file: '/apps/vscode-pane/app.json', error: null } },
  ...over,
});

test('tunnelOrigin accepts a bare https origin and nothing else', () => {
  assert.equal(tunnelOrigin(session()), 'https://ide.example.com');
  for (const o of ['http://ide.example.com', 'https://ide.example.com/', 'https://ide.example.com/x', 'https://u@ide.example.com', 'ide.example.com', '', null, 5, 'javascript:alert(1)']) {
    assert.equal(tunnelOrigin(session({ tunnel: { origin: o } })), null, String(o));
  }
  assert.equal(tunnelOrigin(null), null);
  assert.equal(tunnelOrigin({}), null);
  assert.equal(tunnelOrigin({ tunnel: null }), null);
});

test('tunnelUrl keeps the workbench path and query, and the pages are under the key', () => {
  assert.equal(tunnelUrl(session()), `https://ide.example.com/vsc-${KEY}/?folder=%2Fhome%2Fme`);
  assert.equal(tunnelPageUrl(session(), 'ping'), `https://ide.example.com/vsc-${KEY}/_vscp-ping`);
  assert.equal(tunnelPageUrl(session(), 'tunnel-probe'), `https://ide.example.com/vsc-${KEY}/_vscp-tunnel-probe`);
  assert.equal(tunnelPageUrl(session(), 'tunnel'), `https://ide.example.com/vsc-${KEY}/_vscp-tunnel`);
  // Nothing without an address, a workbench URL, or a key path.
  assert.equal(tunnelUrl(session({ tunnel: { origin: null } })), null);
  assert.equal(tunnelUrl(session({ url: null })), null);
  assert.equal(tunnelUrl(session({ url: 'http://127.0.0.1:41000/not-a-key/' })), null);
  assert.equal(tunnelPageUrl(session({ url: 'http://127.0.0.1:41000/' }), 'ping'), null);
  for (const bad of ['', '../x', 'a/b', 'A B', 'ping?x=1']) assert.equal(tunnelPageUrl(session(), bad), null, bad);
  // The frame's URL for the tab, as the page asks for it.
  const tabUrl = `http://127.0.0.1:41000/vsc-${KEY}/?folder=%2Fw%2Fa&vscpTab=t0123456789ab`;
  assert.equal(frameUrlFor(tabUrl, session(), 'tunnel', {}), `https://ide.example.com/vsc-${KEY}/?folder=%2Fw%2Fa&vscpTab=t0123456789ab`);
  assert.equal(frameUrlFor(tabUrl, session({ tunnel: { origin: null } }), 'tunnel', {}), null, 'no address, no frame');
  assert.equal(frameUrlFor(tabUrl, session(), 'frame', {}), tabUrl, 'the other modes are as before');
  assert.equal(chooseFrameUrl(session(), 'tunnel', {}), `https://ide.example.com/vsc-${KEY}/?folder=%2Fhome%2Fme`);
});

test('tunnelVerdict: the checks run in order and the first to fail names the problem', () => {
  assert.equal(tunnelVerdict({ pingOk: false, frame: null }), 'unreachable');
  assert.equal(tunnelVerdict({ pingOk: false, frame: 'ok' }), 'unreachable', 'a frame cannot load what the tunnel did not answer');
  assert.equal(tunnelVerdict({ pingOk: true, frame: 'violation' }), 'needs_approval');
  assert.equal(tunnelVerdict({ pingOk: true, frame: 'timeout' }), 'blocked');
  assert.equal(tunnelVerdict({ pingOk: true, frame: 'ok' }), 'ok');
});

test('tunnelAdvice: what the three checks show at each step, and the one that failed', () => {
  const states = (check, s = session()) => tunnelAdvice(s, check).checks.map((c) => c.state);
  assert.deepEqual(states(null), ['todo', 'todo', 'todo']);
  assert.deepEqual(states('checking'), ['wait', 'todo', 'todo']);
  assert.deepEqual(states('unreachable'), ['fail', 'todo', 'todo']);
  assert.deepEqual(states('needs_approval'), ['ok', 'fail', 'todo']);
  assert.deepEqual(states('blocked'), ['ok', 'ok', 'fail']);
  assert.deepEqual(states('ok'), ['ok', 'ok', 'ok']);
  assert.deepEqual(states('ok', session({ tunnel: { port: 40123, origin: null } })), ['todo', 'todo', 'todo'], 'nothing to check before an address is saved');
  assert.equal(tunnelAdvice(session(), 'unreachable').problem, 'answers');
  assert.equal(tunnelAdvice(session(), 'needs_approval').problem, 'allowed');
  assert.equal(tunnelAdvice(session(), 'blocked').problem, 'loads');
  assert.equal(tunnelAdvice(session(), 'ok').problem, null);
  assert.equal(tunnelAdvice(session(), 'checking').problem, null);
});

test('tunnelAdvice: the port to forward to, in the words the page shows', () => {
  const a = tunnelAdvice(session(), 'unreachable');
  assert.equal(a.port, '40123');
  assert.match(a.intro, /http:\/\/127\.0\.0\.1:40123/);
  assert.match(a.intro, /sign you in and admit only you/);
  assert.match(a.intro, /terminal that runs as you/);
  const [answers] = a.checks;
  assert.match(answers.detail, /Nothing answered at https:\/\/ide\.example\.com/);
  assert.match(answers.detail, /forwards to port 40123/);
  assert.match(answers.detail, /sign in/);
  // No port yet: the placeholder is not a number a person might copy.
  assert.equal(tunnelAdvice(session({ tunnel: { origin: null } }), null).port, '<port>');
});

test('tunnelAdvice: a recent refusal is named under the first check; an old, future or unknown one is not', () => {
  const now = Date.parse('2026-01-01T12:00:00Z');
  const refusal = (over) => ({ reason: 'host', host: 'evil.test:40123', origin: null, forwardedHost: null, websocket: false, at: '2026-01-01T11:58:00Z', ...over });
  const detail = (r) => tunnelAdvice(session({ tunnel: { ...session().tunnel, refusal: r } }), 'unreachable', now).checks[0].detail;
  const base = detail(null);
  assert.doesNotMatch(base, /Something reached/);
  assert.equal(base, base.trim(), 'no trailing space when there is nothing to add');
  assert.equal(detail(undefined), base);
  assert.match(detail(refusal()), /^Nothing answered at https:\/\/ide\.example\.com\..* Something reached port 40123 and was refused: its Host header was "evil\.test:40123", and the port takes only localhost:40123 or ide\.example\.com\.$/);
  assert.match(detail(refusal({ reason: 'forwarded host', forwardedHost: 'inner.example' })), /said the browser used the host "inner\.example" \(X-Forwarded-Host\), and the saved address is ide\.example\.com\. Save the address the tunnel serves\./);
  assert.match(detail(refusal({ reason: 'origin', origin: 'https://other.example' })), /the browser's Origin was "https:\/\/other\.example", and the saved address is https:\/\/ide\.example\.com\./);
  assert.match(detail(refusal({ reason: 'origin missing', websocket: true })), /a WebSocket arrived with no Origin header/);
  assert.match(detail(refusal({ reason: 'origin missing' })), /a request that changes something arrived with no Origin header/);
  assert.match(detail(refusal({ host: null })), /its Host header was missing/);
  // Not worth saying: ten minutes old, from the future (a clock that disagrees), not understood, or with no address saved.
  for (const r of [refusal({ at: '2026-01-01T11:49:00Z' }), refusal({ at: '2026-01-01T12:05:00Z' }), refusal({ at: 'yesterday' }), refusal({ reason: 'something new' }), { host: 'x' }, 'nope']) {
    assert.equal(detail(r), base, JSON.stringify(r));
  }
  assert.doesNotMatch(tunnelAdvice(session({ tunnel: { ...session().tunnel, origin: null, refusal: refusal() } }), 'unreachable', now).checks[0].detail, /Something reached/);
  // The other two checks are not about it.
  const all = tunnelAdvice(session({ tunnel: { ...session().tunnel, refusal: refusal() } }), 'needs_approval', now).checks;
  assert.doesNotMatch(all[1].detail + all[2].detail, /Something reached/);
});

test('tunnelAdvice: a page that is not at an https address is told to use a tab of its own', () => {
  const loads = (dashboards) => tunnelAdvice(session({ tunnel: { ...session().tunnel, dashboards } }), 'blocked').checks[2];
  const https = loads(['https://dash.example.com']);
  assert.equal(https.state, 'fail');
  assert.match(https.detail, /Reload this page/, 'an https page is told to reload');
  const none = loads([]);
  assert.equal(none.state, 'fail');
  assert.match(none.detail, /only inside pages at an https address, and this page is not at one/);
  assert.match(none.detail, /own tab/);
  assert.doesNotMatch(none.detail, /Reload this page/);
});

test('tunnelAdvice: what to do about the approval depends on how app.json was handled', () => {
  const detail = (manifest) => tunnelAdvice(session({ tunnel: { ...session().tunnel, manifest } }), 'needs_approval').checks[1].detail;
  const asked = detail({ state: 'declared', file: '/apps/vscode-pane/app.json' });
  assert.match(asked, /about 15 seconds/);
  assert.match(asked, /Embedded sites/);
  assert.match(asked, /reload this page/);
  const checkout = detail({ state: 'not_installed', file: '/work/app.json' });
  assert.match(checkout, /not installed in Kiro Crew/);
  assert.match(checkout, /Add "https:\/\/ide\.example\.com" to ui\.frameSources in \/work\/app\.json/);
  const refused = detail({ state: 'refused', file: '/apps/vscode-pane/app.json', error: 'app.json is not valid JSON' });
  assert.match(refused, /could not add the address/);
  assert.match(refused, /not valid JSON/);
  assert.match(refused, /yourself/);
  assert.match(detail({ state: 'unreadable', file: '/a/app.json', error: 'EACCES' }), /EACCES/);
  // The manifest note stays out of the other checks' texts.
  const all = tunnelAdvice(session(), 'unreachable').checks;
  assert.doesNotMatch(all[0].detail + all[2].detail, /frameSources|Embedded sites/);
});

test('the panel\'s words name no particular tunnel product', () => {
  const words = JSON.stringify([tunnelAdvice(session(), 'unreachable'), tunnelAdvice(session(), 'needs_approval'), tunnelAdvice(session(), 'blocked')]);
  for (const product of [/cloudflare/i, /tailscale/i, /ngrok/i, /localtunnel/i, /zrok/i]) assert.doesNotMatch(words, product);
});

test('the page opens browser tabs only through openInBrowserTab; its own openTab opens VS Code tabs and takes an object', () => {
  // Inside the page component `openTab(body)` is the launcher call that opens a VS Code tab. It once shadowed
  // the helper that opens a URL in a browser tab, so two buttons (the menu's "Open VS Code in its own tab" and the
  // warning's "Open the tunnel in a tab") called it with a URL and did nothing. Only a real browser showed it.
  const pageFile = fs.readdirSync(path.join(ROOT, 'ui')).find((f) => /^vscode-pane-\d.*\.mjs$/.test(f));
  const src = fs.readFileSync(path.join(ROOT, 'ui', pageFile), 'utf8');
  const calls = [...src.matchAll(/\bopenTab\(\s*([^)\s][^)]{0,40})/g)].map((m) => m[1]);
  assert.ok(calls.length > 0, 'the page still opens VS Code tabs');
  for (const first of calls) assert.match(first, /^\{/, `openTab(${first}...) is not given a body object`);
  assert.equal((src.match(/\bwindow\.open\(/g) || []).length, 1, 'one place opens a browser tab');
  assert.match(src, /function openInBrowserTab\(url\) \{\n\s*if \(url\) window\.open\(/);
  for (const use of ['tunnelPageUrl(session, \'tunnel\')', 'tunnelUrl(session)', 'tunnelUrl({ ...session']) assert.ok(src.includes(`openInBrowserTab(${use}`), use);
});
