// Helpers the browser smokes that stand up a whole stack share (scripts/tunnel-smoke.mjs,
// scripts/relay-smoke.mjs): ports, one request with any Host, the listener sweep, polling.
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A request path with the workbench's key masked: the key is a capability and never goes in output. */
export const mask = (s) => String(s).replace(/\/vsc-[A-Za-z0-9_-]+/g, '/vsc-<key>');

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

/** One plain-http request to 127.0.0.1:<port> with any headers (fetch will not set Host). */
export function rawRequest({ port, method = 'GET', path: p, headers = {}, body }) {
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
export function refused(host, port) {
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

/** Poll `fn` until it returns something truthy or `ms` pass; returns the last value. */
export async function until(fn, ms = 15_000, every = 250) {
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

/** `rootPid` and every process below it. */
export function descendantsOf(rootPid) {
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
  while (queue.length) {
    for (const c of kids.get(queue.shift()) || []) {
      if (!out.has(c)) {
        out.add(c);
        queue.push(c);
      }
    }
  }
  return out;
}

/** Listening TCP sockets owned by `pids`, as `{local, pid}`; null when `ss` is not available. */
export function listenersOf(pids) {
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

/** A VS Code server build from `--server-dir`, VSCODE_PANE_SERVER_DIR, dev-config.json or the dev cache; null when none. */
export function findServerDir(root, argValue) {
  let dev = {};
  try {
    dev = JSON.parse(fs.readFileSync(path.join(root, 'dev-config.json'), 'utf8'));
  } catch {
    /* no dev config */
  }
  const cached = [];
  const cacheRoot = path.join(root, '.cache', 'serve-web', 'cli-data', 'serve-web');
  if (fs.existsSync(cacheRoot)) for (const n of fs.readdirSync(cacheRoot)) cached.push(path.join(cacheRoot, n));
  return [argValue('--server-dir'), process.env.VSCODE_PANE_SERVER_DIR, dev.serverDir, ...cached].find((d) => d && fs.existsSync(path.join(d, 'out', 'server-main.js'))) || null;
}

/** The folder whose .cache/smoke-deps holds playwright-core: dev-config.json's smokeDepsRoot, or `root`. */
export function depsRootOf(root) {
  try {
    const dev = JSON.parse(fs.readFileSync(path.join(root, 'dev-config.json'), 'utf8'));
    if (dev.smokeDepsRoot && fs.existsSync(dev.smokeDepsRoot)) return dev.smokeDepsRoot;
  } catch {
    /* no dev config */
  }
  return root;
}
