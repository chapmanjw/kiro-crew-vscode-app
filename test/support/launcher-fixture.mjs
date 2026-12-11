// What the tests that start the real launcher against a stand-in VS Code server share
// (test/tunnel-e2e.test.mjs, test/relay-e2e.test.mjs): a server build that records what it is
// sent and echoes a WebSocket (and, for a request with an x-fake-html header, answers a page with the
// workbench's configuration marker), the mock gateway, the launcher started in its own data folder,
// one request with any Host and headers, and a WebSocket upgrade by hand.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { signProxyRequest } from '../../backend/lib/auth.mjs';
import { createGatewayMock } from './gateway-mock.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/** A stand-in server build: answers every request, records what it was sent, accepts and echoes a WebSocket. */
export function fakeServerBuild(dir) {
  fs.mkdirSync(path.join(dir, 'out'), { recursive: true });
  const exe = path.join(dir, process.platform === 'win32' ? 'node.exe' : 'node');
  try {
    fs.linkSync(process.execPath, exe);
  } catch {
    fs.copyFileSync(process.execPath, exe);
  }
  fs.writeFileSync(
    path.join(dir, 'out', 'server-main.js'),
    `const http=require('http'),fs=require('fs'),path=require('path'),crypto=require('crypto');
const port=Number(process.argv[process.argv.indexOf('--port')+1]);
const dir=path.join(__dirname,'..');
fs.writeFileSync(path.join(dir,'bridge.json'),JSON.stringify({url:process.env.KIROCREW_VSCODE_BRIDGE_URL,secret:process.env.KIROCREW_VSCODE_BRIDGE_SECRET}));
const rec=(f,q)=>fs.writeFileSync(path.join(dir,f),JSON.stringify({url:q.url,headers:q.headers}));
const html='<!doctype html><html><head><title>wb</title></head><body><meta id="vscode-workbench-web-configuration" data-settings="{&quot;remoteAuthority&quot;:&quot;stub&quot;}"><script src="/vsc-STUB/stable-x/static/out/vs/code/browser/workbench/workbench.js"></script></body></html>';
const srv=http.createServer((q,s)=>{rec('last.json',q);if(q.headers['x-fake-html']){s.writeHead(200,{'content-type':'text/html','content-security-policy':"default-src 'self'"});return s.end(html);}s.writeHead(200,{'content-type':'text/plain','content-security-policy':"default-src 'self'"});s.end('{}');});
srv.on('upgrade',(q,sock)=>{rec('upgrade.json',q);const acc=crypto.createHash('sha1').update(q.headers['sec-websocket-key']+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');sock.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: '+acc+'\\r\\n\\r\\n');sock.on('data',d=>sock.write(d));sock.on('error',()=>{});});
srv.listen(port,'127.0.0.1');`,
  );
}

/** A launcher run in its own data dir. `appRoot` is where the launcher file lives (the checkout, or a copy of it). */
export async function startLauncher(t, { dataDir, serverDir, appRoot = ROOT, mock, secret }) {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(appRoot, 'backend', 'launcher.mjs')], {
    env: {
      ...process.env,
      PORT: String(port),
      KIROCREW_PROXY_SECRET: secret,
      KIROCREW_APP_NAME: 'vscode-pane',
      KIROCREW_GATEWAY_ORIGIN: mock.origin,
      KIROCREW_HOME: path.join(dataDir, 'no-kiro-crew-home'),
      VSCODE_PANE_DATA_DIR: path.join(dataDir, 'data'),
      VSCODE_PANE_SERVER_DIR: serverDir,
      VSCODE_PANE_WORKSPACE: dataDir,
      VSCODE_PANE_NO_DOWNLOAD: '1',
    },
    stdio: 'ignore',
    windowsHide: true,
  });
  const base = `http://127.0.0.1:${port}`;
  const proxy = async (method, p, body) => {
    const buf = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body));
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = signProxyRequest({ secret, ts, method, target: p, body: buf });
    const r = await fetch(base + p, { method, headers: { 'x-kirocrew-proxy': sig, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body === undefined ? undefined : buf });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  const stop = async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      for (let i = 0; i < 100 && child.exitCode === null; i++) await sleep(50);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  };
  t.after(stop);
  let s = null;
  for (let i = 0; i < 300 && !(s && s.ready); i++) {
    s = (await proxy('GET', '/api/session').catch(() => ({ json: null }))).json;
    if (!(s && s.ready)) await sleep(50);
  }
  assert.ok(s && s.ready, 'the stand-in server is up');
  return { port, proxy, session: s, stop, child };
}

/** One HTTP request with any Host and headers (fetch will not set Host). */
export function raw(port, { method = 'GET', path: p = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, rawHeaders: res.rawHeaders, body: Buffer.concat(chunks) }));
    });
    r.on('error', reject);
    r.end(body);
  });
}

/** A WebSocket upgrade by hand: the status line, and whether the server's echo came back. */
export function upgrade(port, { path: p, host, origin, echo = false, headers = {} }) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1', () => {
      const lines = [`GET ${p} HTTP/1.1`, `Host: ${host}`, 'Upgrade: websocket', 'Connection: Upgrade', 'Sec-WebSocket-Version: 13', `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}`];
      if (origin) lines.push(`Origin: ${origin}`);
      for (const [k, v] of Object.entries(headers)) lines.push(`${k}: ${v}`);
      s.write(`${lines.join('\r\n')}\r\n\r\n`);
    });
    let buf = '';
    let sent = false;
    const done = () => {
      s.destroy();
      resolve({ status: buf.split('\r\n')[0], buf });
    };
    s.on('data', (c) => {
      buf += c.toString('latin1');
      if (!echo || !/\r\n\r\n/.test(buf)) {
        if (!echo || /^HTTP\/1.1 (4|5)/.test(buf)) return done();
        return undefined;
      }
      if (!sent) {
        sent = true;
        s.write('echo-me');
        return undefined;
      }
      if (buf.endsWith('echo-me')) return done();
      return undefined;
    });
    s.on('error', done);
    s.on('close', done);
    setTimeout(done, 3000);
  });
}

export async function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vscp-tunnel-e2e-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const serverDir = path.join(dataDir, 'server');
  fakeServerBuild(serverDir);
  const secret = crypto.randomBytes(16).toString('hex');
  const mock = createGatewayMock({ appName: 'vscode-pane', secret });
  mock.origin = await mock.listen();
  t.after(() => mock.close());
  return { dataDir, serverDir, secret, mock };
}

export const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
export const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
