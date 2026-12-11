// A stand-in for a tunnel service, for scripts/tunnel-smoke.mjs.
//
// It does what the tunnel in front of a dashboard (or in front of the launcher's
// tunnel port) does, on loopback with a throwaway certificate: one https server that
// answers for several host names, forwards each name to a loopback port, and
//   - rewrites Host to `localhost:<port>`,
//   - leaves the browser's Origin alone,
//   - adds X-Forwarded-Host (the name the browser used) and X-Forwarded-Proto: https,
//   - forwards WebSocket upgrades the same way.
//
// The browser reaches the names through Chrome's --host-resolver-rules (edgeBrowserArgs),
// so https://ide.tun.test (no port) lands on this server. Nothing here listens on any
// address but 127.0.0.1, and nothing is written outside the directory it is given.
//
// For the hosts given to `protect()` it also signs the viewer in the way a tunnel that needs a sign-in does:
//   - a request without the edge's session cookie that is a top-level page load
//     (Sec-Fetch-Dest: document) gets a sign-in page, and its link sets the cookie
//     and sends the browser back to where it was going;
//   - any other request (an image, a frame, a fetch, a WebSocket) is redirected to a
//     sign-in page on another name, which refuses to be framed
//     (X-Frame-Options: SAMEORIGIN), as a corporate sign-in page does.
// `expire()` ends every session at once, as a tunnel's session timing out does.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { execFileSync } from 'node:child_process';

export const SESSION_COOKIE = 'edge_session';
const SIGNIN_HOST = 'signin.tun.test';

export function opensslAvailable() {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** A throwaway self-signed certificate valid for `names`, written under `dir`. */
function makeCertificate(dir, names) {
  const keyFile = path.join(dir, 'edge-key.pem');
  const certFile = path.join(dir, 'edge-cert.pem');
  execFileSync(
    'openssl',
    ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', keyFile, '-out', certFile, '-days', '2',
      '-subj', `/CN=${names[0]}`, '-addext', `subjectAltName=${names.map((n) => `DNS:${n}`).join(',')}`],
    { stdio: 'ignore' },
  );
  return { key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) };
}

function cookieValue(header, name) {
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

/** A request path with the workbench's key masked, for the log. */
const maskKey = (u) => String(u).replace(/\/vsc-[A-Za-z0-9_-]+/, '/vsc-<key>');

/**
 * @param {object} o
 * @param {string} o.dir  where the certificate is written
 * @param {string[]} o.names  every host name the browser will use for this server (the first is the certificate's CN)
 * @param {boolean} [o.forwardedHost]  send X-Forwarded-Host with the name the browser used (default); false for a tunnel that
 *   rewrites Host to localhost:<port> and says nothing else about the name
 */
export async function createEdge({ dir, names, forwardedHost = true }) {
  const allNames = [...new Set([...names, SIGNIN_HOST])];
  const tls = makeCertificate(dir, allNames);
  /** @type {Map<string, () => number>} host -> loopback port to forward to (0 while nothing is behind it) */
  const forwards = new Map();
  /** @type {{host: string, prefix: string, getPort: () => number}[]} paths of a host that go to another port */
  const prefixed = [];
  /** The loopback port a request goes to: a path prefix of its host first, else the host's own, else 0. */
  const portFor = (host, target) => {
    const path = String(target || '').split('?')[0];
    const hit = prefixed.find((p) => p.host === host && path.startsWith(p.prefix));
    if (hit) return hit.getPort();
    return forwards.has(host) ? forwards.get(host)() : 0;
  };
  /** @type {Map<string, (req: http.IncomingMessage) => string>} host -> an html page the edge serves itself */
  const pages = new Map();
  const state = { generation: 1 };
  const protectedHosts = new Set(); // the hosts that need the sign-in
  const log = [];

  const note = (req, status, via) => log.push({ host: String(req.headers.host || ''), method: req.method, url: maskKey(req.url), status, via });
  const hostOf = (req) => String(req.headers.host || '').toLowerCase().replace(/:443$/, '');
  const authed = (req) => !protectedHosts.has(hostOf(req)) || cookieValue(req.headers.cookie, SESSION_COOKIE) === String(state.generation);

  /** The headers sent upstream: what the browser sent, with the tunnel's own rewrites. */
  const upstreamHeaders = (req, host, port) => {
    const h = { ...req.headers, host: `localhost:${port}`, 'x-forwarded-proto': 'https' };
    if (forwardedHost) h['x-forwarded-host'] = host;
    else delete h['x-forwarded-host'];
    delete h['x-original-host'];
    return h;
  };

  function signInPage(host, req) {
    const next = encodeURIComponent(req.url);
    return `<!doctype html><meta charset="utf-8"><title>Sign in</title><body><h1>Sign in to ${host}</h1><p><a id="edge-signin" href="/__edge/signin?next=${next}">Sign in</a></p></body>`;
  }

  /** Answers the edge's own paths and the sign-in rule; true when the request has been dealt with. */
  function ownRequest(req, res, host) {
    const url = new URL(req.url, `https://${host}`);
    if (host === SIGNIN_HOST) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'x-frame-options': 'SAMEORIGIN', 'content-security-policy': "frame-ancestors 'self'" });
      res.end('<!doctype html><title>Sign in</title><h1>Sign in</h1>');
      note(req, 200, 'signin-host');
      return true;
    }
    if (url.pathname === '/__edge/signin') {
      const next = url.searchParams.get('next') || '/';
      const where = /^\/(?!\/)/.test(next) ? next : '/';
      res.writeHead(302, { location: where, 'set-cookie': `${SESSION_COOKIE}=${state.generation}; Path=/; Secure; HttpOnly; SameSite=Lax` });
      res.end();
      note(req, 302, 'signin');
      return true;
    }
    if (pages.has(host)) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(pages.get(host)(req));
      note(req, 200, 'page');
      return true;
    }
    return false;
  }

  const server = https.createServer(tls, (req, res) => {
    const host = hostOf(req);
    if (ownRequest(req, res, host)) return;
    const port = portFor(host, req.url);
    if (!port) {
      res.writeHead(502, { 'content-type': 'text/plain' });
      res.end('nothing is behind this tunnel');
      note(req, 502, 'no-target');
      return;
    }
    if (!authed(req)) {
      if (req.method === 'GET' && req.headers['sec-fetch-dest'] === 'document') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(signInPage(host, req));
        note(req, 200, 'signin-page');
      } else {
        res.writeHead(302, { location: `https://${SIGNIN_HOST}/login`, 'cache-control': 'no-store' });
        res.end();
        note(req, 302, 'signin-redirect');
      }
      return;
    }
    const up = http.request({ host: '127.0.0.1', port, method: req.method, path: req.url, headers: upstreamHeaders(req, host, port) }, (upRes) => {
      res.writeHead(upRes.statusCode, upRes.headers);
      upRes.pipe(res);
      note(req, upRes.statusCode, `127.0.0.1:${port}`);
    });
    up.on('error', () => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
      res.end('bad gateway');
      note(req, 502, `127.0.0.1:${port}`);
    });
    req.pipe(up);
  });

  server.on('upgrade', (req, socket, head) => {
    const host = hostOf(req);
    const port = portFor(host, req.url);
    const refuse = (line) => {
      socket.end(`HTTP/1.1 ${line}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
      note(req, Number(line.slice(0, 3)), 'upgrade');
    };
    if (!port) return refuse('502 Bad Gateway');
    if (!authed(req)) return refuse('401 Unauthorized');
    const upstream = net.connect(port, '127.0.0.1', () => {
      const headers = upstreamHeaders(req, host, port);
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      // rawHeaders keeps the browser's own names and order; the tunnel's rewrites replace the same names.
      const rewritten = new Set(['host', 'x-forwarded-host', 'x-forwarded-proto', 'x-original-host']);
      for (let i = 0; i < req.rawHeaders.length; i += 2) if (!rewritten.has(req.rawHeaders[i].toLowerCase())) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      lines.push(`Host: ${headers.host}`, ...(forwardedHost ? [`X-Forwarded-Host: ${headers['x-forwarded-host']}`] : []), `X-Forwarded-Proto: ${headers['x-forwarded-proto']}`);
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head && head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
      note(req, 101, `127.0.0.1:${port}`);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
    socket.on('close', () => upstream.destroy());
  });

  await new Promise((ok, bad) => {
    server.once('error', bad);
    server.listen(0, '127.0.0.1', ok);
  });
  const port = server.address().port;
  const sockets = new Set();
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });

  return {
    port,
    names: allNames,
    log,
    /**
     * Forward `host` to the loopback port `getPort()` returns (0 while there is none). With a `prefix`, only the
     * paths of that host that begin with it: one origin carried to two backends, as the gateway's own is.
     */
    forward(host, getPort, { prefix = '' } = {}) {
      if (prefix) prefixed.push({ host, prefix, getPort });
      else forwards.set(host, getPort);
    },
    /** Serve `html(req)` for every request to `host`. */
    page(host, html) {
      pages.set(host, html);
    },
    /** Make `host` need the sign-in (or, with `on` false, not). */
    protect(host, on = true) {
      if (on) protectedHosts.add(host);
      else protectedHosts.delete(host);
    },
    /** Ends every session: the next request without a fresh sign-in is treated as not signed in. */
    expire() {
      state.generation += 1;
    },
    /** Requests seen so far whose masked URL contains `part`. */
    seen(part) {
      return log.filter((l) => l.url.includes(part));
    },
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((ok) => server.close(ok));
    },
  };
}

/** Chrome arguments that send the edge's names (port 443) to its loopback port. */
export function edgeBrowserArgs(edge) {
  return [`--host-resolver-rules=${edge.names.map((n) => `MAP ${n} 127.0.0.1:${edge.port}`).join(',')}`];
}
