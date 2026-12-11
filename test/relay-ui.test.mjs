// The gateway route in the page's core module (ui/vscode-pane-core-*.mjs): where it is
// mounted, the URLs under it, what the page's check of it found and what to tell the user.
// The page itself (the check it runs in a browser, and what it frames) is in scripts/relay-smoke.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const coreFile = fs.readdirSync(path.join(ROOT, 'ui')).find((f) => /^vscode-pane-core-.*\.mjs$/.test(f));
const core = await import(pathToFileURL(path.join(ROOT, 'ui', coreFile)).href);
const { relayPrefix, relayUrl, relayProbeUrl, relayVerdict, relayAdvice, frameUrlFor, chooseFrameUrl, tabFrameKey, tabWorkbenchUrl, wantTunnelFor } = core;

const KEY = 'AbCdEf_123-xyz';
const session = (over = {}) => ({
  url: `http://127.0.0.1:41000/vsc-${KEY}/?folder=%2Fhome%2Fme`,
  instance: 'run1',
  relay: { prefix: '/api/apps/vscode-pane' },
  ...over,
});
const loc = { origin: 'https://dash.example.com', protocol: 'https:', host: 'dash.example.com', hostname: 'dash.example.com', port: '' };

test('relayPrefix: where the gateway mounts the app, and only an app path', () => {
  assert.equal(relayPrefix(session()), '/api/apps/vscode-pane');
  for (const p of [undefined, null, '', '/api/apps/', '/api/apps/Vscode', '/api/apps/a/b', '/api/apps/a?x', 'api/apps/a', '/x/apps/a', '//evil.example/api/apps/a', '/api/apps/-a', 5]) {
    assert.equal(relayPrefix(session({ relay: { prefix: p } })), null, String(p));
  }
  assert.equal(relayPrefix(session({ relay: null })), null);
  assert.equal(relayPrefix({}), null);
  assert.equal(relayPrefix(null), null, 'a launcher that has no route to offer');
});

test('relayUrl: the dashboard\'s own origin, the app\'s prefix, the workbench path and query, and the dashboard\'s origin as vscpOrigin', () => {
  const enc = encodeURIComponent(loc.origin);
  assert.equal(relayUrl(session(), session().url, loc), `https://dash.example.com/api/apps/vscode-pane/vsc-${KEY}/?folder=%2Fhome%2Fme&vscpOrigin=${enc}`);
  // A tab's URL keeps its own query and fragment, and the origin is added after them.
  const tab = tabWorkbenchUrl(session().url, 't0123456789ab');
  assert.equal(relayUrl(session(), tab, loc), `https://dash.example.com/api/apps/vscode-pane/vsc-${KEY}/?folder=%2Fhome%2Fme&vscpTab=t0123456789ab&vscpOrigin=${enc}`);
  assert.equal(relayUrl(session(), `http://127.0.0.1:41000/vsc-${KEY}/`, loc), `https://dash.example.com/api/apps/vscode-pane/vsc-${KEY}/?vscpOrigin=${enc}`);
  assert.equal(relayUrl(session(), `http://127.0.0.1:41000/vsc-${KEY}/?a=1#h`, loc), `https://dash.example.com/api/apps/vscode-pane/vsc-${KEY}/?a=1&vscpOrigin=${enc}#h`);
  // A dashboard on a port, or plain http.
  assert.equal(relayUrl(session(), `http://127.0.0.1:41000/vsc-${KEY}/`, { origin: 'http://localhost:5476' }), `http://localhost:5476/api/apps/vscode-pane/vsc-${KEY}/?vscpOrigin=${encodeURIComponent('http://localhost:5476')}`);
  // Nothing to build from.
  assert.equal(relayUrl(session({ relay: null }), session().url, loc), null, 'no route');
  assert.equal(relayUrl(session(), null, loc), null);
  assert.equal(relayUrl(session(), 'not a url', loc), null);
  assert.equal(relayUrl(session(), 'http://127.0.0.1:41000/other/', loc), null, 'not a workbench path');
  assert.equal(relayUrl(session(), `http://127.0.0.1:41000/vsc-${KEY}/x/`, loc), null, 'only the workbench\'s own page');
  for (const o of [undefined, '', 'dash.example.com', 'https://dash.example.com/', 'https://dash.example.com/x', 'javascript:alert(1)']) assert.equal(relayUrl(session(), session().url, { origin: o }), null, String(o));
  assert.equal(relayUrl(session(), session().url, null), null);
});

test('relayProbeUrl: the route\'s own file under the app\'s prefix, which never carries the workbench key', () => {
  assert.equal(relayProbeUrl(session(), loc), 'https://dash.example.com/api/apps/vscode-pane/_vscp-relay-probe');
  assert.ok(!relayProbeUrl(session(), loc).includes(KEY), 'the probe is logged by the gateway, so it must not carry the key');
  assert.equal(relayProbeUrl(session({ relay: null }), loc), null);
  assert.equal(relayProbeUrl(session({ url: null }), loc), null);
  assert.equal(relayProbeUrl(session({ url: 'http://127.0.0.1:41000/' }), loc), null);
  assert.equal(relayProbeUrl(session(), { origin: 'nonsense' }), null);
  assert.equal(relayProbeUrl(session(), null), null);
});

test('frameUrlFor and chooseFrameUrl in relay mode; the other modes are as before', () => {
  const enc = encodeURIComponent(loc.origin);
  const tabUrl = `http://127.0.0.1:41000/vsc-${KEY}/?folder=%2Fw%2Fa&vscpTab=t0123456789ab`;
  assert.equal(frameUrlFor(tabUrl, session(), 'relay', loc), `https://dash.example.com/api/apps/vscode-pane/vsc-${KEY}/?folder=%2Fw%2Fa&vscpTab=t0123456789ab&vscpOrigin=${enc}`);
  assert.equal(chooseFrameUrl(session(), 'relay', loc), `https://dash.example.com/api/apps/vscode-pane/vsc-${KEY}/?folder=%2Fhome%2Fme&vscpOrigin=${enc}`);
  assert.equal(frameUrlFor(tabUrl, session({ relay: null }), 'relay', loc), null, 'no route, no frame');
  assert.equal(chooseFrameUrl(session({ relay: null }), 'relay', loc), null);
  assert.equal(frameUrlFor(tabUrl, session(), 'frame', loc), tabUrl);
  assert.equal(chooseFrameUrl(session(), 'frame', loc), session().url);
  assert.equal(frameUrlFor(tabUrl, session(), 'none', loc), null);
  assert.equal(chooseFrameUrl(session(), 'none', loc), null);
  assert.equal(chooseFrameUrl(null, 'relay', loc), null);
  assert.equal(chooseFrameUrl(session({ url: null }), 'relay', loc), null);
});

test('a tab\'s frame is loaded again when it moves between the route and another way', () => {
  const k = (mode) => tabFrameKey({ id: 't0123456789ab', nonce: 0, instance: 'run1', generation: 1, mode });
  assert.notEqual(k('relay'), k('frame'));
  assert.notEqual(k('relay'), k('origin'));
  assert.notEqual(k('relay'), k('tunnel'));
  assert.equal(k('relay'), k('relay'));
});

test('wantTunnelFor: the saved tunnel is tried only after the route has been checked and found not to work', () => {
  const base = { reachBase: 'none', relayGood: false, relayPending: false, tunnel: { enabled: true }, tunnelAddr: 'https://ide.example.test' };
  assert.equal(wantTunnelFor(base), true);
  assert.equal(wantTunnelFor({ ...base, relayPending: true }), false, 'while the route is being checked the tunnel gets no request');
  assert.equal(wantTunnelFor({ ...base, relayGood: true }), false, 'a working route is used');
  assert.equal(wantTunnelFor({ ...base, reachBase: 'frame' }), false, 'a frame port that answers needs no tunnel');
  assert.equal(wantTunnelFor({ ...base, tunnel: { enabled: false } }), false);
  assert.equal(wantTunnelFor({ ...base, tunnelAddr: null }), false);
});

test('relayVerdict: this run\'s id coming back is the only success, and every other answer has its own word', () => {
  assert.equal(relayVerdict({ status: 200, body: 'run1' }, 'run1'), 'ok');
  assert.equal(relayVerdict({ status: 200, body: ' run1\n' }, 'run1'), 'ok');
  assert.equal(relayVerdict({ status: 200, body: 'run0' }, 'run1'), 'stale', 'an older run answered');
  assert.equal(relayVerdict({ status: 200, body: '<!doctype html>' }, 'run1'), 'stale', 'a page that is not the launcher\'s');
  assert.equal(relayVerdict({ status: 200, body: '' }, 'run1'), 'stale');
  assert.equal(relayVerdict({ status: 200, body: '' }, ''), 'stale', 'no id to compare with is not a match');
  assert.equal(relayVerdict({ status: 200, body: 'run1' }, undefined), 'stale');
  assert.equal(relayVerdict({ status: 404 }, 'run1'), 'missing');
  assert.equal(relayVerdict({ status: 401 }, 'run1'), 'refused');
  assert.equal(relayVerdict({ status: 403 }, 'run1'), 'refused');
  assert.equal(relayVerdict({ status: 502 }, 'run1'), 'down');
  assert.equal(relayVerdict({ status: 503 }, 'run1'), 'down');
  assert.equal(relayVerdict({ status: 0 }, 'run1'), 'silent');
  assert.equal(relayVerdict(null, 'run1'), 'silent');
  assert.equal(relayVerdict({}, 'run1'), 'silent');
  assert.equal(relayVerdict({ status: 'x' }, 'run1'), 'silent');
  assert.equal(relayVerdict({ status: 500 }, 'run1'), 'error');
  assert.equal(relayVerdict({ status: 421 }, 'run1'), 'error');
});

test('relayAdvice: one sentence for each reason the route is not in use, and none when it is', () => {
  for (const v of ['missing', 'refused', 'down', 'stale', 'silent', 'error']) {
    const text = relayAdvice(v);
    assert.match(text, /\.$/, v);
    assert.ok(text.length > 20 && text.length < 400, `${v}: ${text.length}`);
  }
  assert.match(relayAdvice('missing'), /trust/i, 'the usual reason: the app\'s module is not loaded until it is trusted');
  assert.match(relayAdvice('missing'), /turn the app off and on/, 'Kiro Crew does not look again when a trust grant comes after the app was enabled');
  assert.match(relayAdvice('refused'), /sign in/i);
  assert.match(relayAdvice('refused'), /machine owner's own dashboard session/, 'a teammate or allowlist session is told it cannot use the route');
  assert.equal(relayAdvice('ok'), '');
  assert.equal(relayAdvice(null), '');
  assert.equal(relayAdvice(undefined), '');
  // The words the page shows carry no address, key or secret.
  for (const v of ['missing', 'refused', 'down', 'stale', 'silent', 'error']) assert.doesNotMatch(relayAdvice(v), /vsc-|https?:|127\.0\.0\.1/, v);
});
