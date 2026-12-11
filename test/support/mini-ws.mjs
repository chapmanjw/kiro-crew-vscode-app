// Just enough WebSocket (RFC 6455) for the relay tests, with no dependency: a client that can set any
// header on the handshake (Origin and Cookie included, which the browser's own API and Node's
// built-in client do not let a test do), and an echo server for an http.Server's 'upgrade' event.
// Frames are whole messages (FIN set, no extensions), which is what the gateway route sends.
import http from 'node:http';
import crypto from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const accept = (key) => crypto.createHash('sha1').update(key + GUID).digest('base64');

/** One frame as bytes. A client's frames are masked, a server's are not. */
export function encodeFrame(opcode, payload = Buffer.alloc(0), { mask = false } = {}) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const n = body.length;
  const flag = mask ? 0x80 : 0;
  let head;
  if (n < 126) head = Buffer.from([0x80 | opcode, flag | n]);
  else if (n < 65536) {
    head = Buffer.alloc(4);
    head[0] = 0x80 | opcode;
    head[1] = flag | 126;
    head.writeUInt16BE(n, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x80 | opcode;
    head[1] = flag | 127;
    head.writeBigUInt64BE(BigInt(n), 2);
  }
  if (!mask) return Buffer.concat([head, body]);
  const key = crypto.randomBytes(4);
  const masked = Buffer.alloc(n);
  for (let i = 0; i < n; i++) masked[i] = body[i] ^ key[i % 4];
  return Buffer.concat([head, key, masked]);
}

/** Collects bytes and hands back the whole frames in them: `push(chunk)` returns `[{opcode, payload}]`. */
export function frameReader() {
  let buf = Buffer.alloc(0);
  return {
    push(chunk) {
      buf = Buffer.concat([buf, chunk]);
      const out = [];
      for (;;) {
        if (buf.length < 2) break;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let at = 2;
        if (len === 126) {
          if (buf.length < 4) break;
          len = buf.readUInt16BE(2);
          at = 4;
        } else if (len === 127) {
          if (buf.length < 10) break;
          len = Number(buf.readBigUInt64BE(2));
          at = 10;
        }
        const need = at + (masked ? 4 : 0) + len;
        if (buf.length < need) break;
        let payload = buf.subarray(at + (masked ? 4 : 0), need);
        if (masked) {
          const key = buf.subarray(at, at + 4);
          payload = Buffer.from(payload.map((b, i) => b ^ key[i % 4]));
        } else payload = Buffer.from(payload);
        out.push({ opcode: buf[0] & 0x0f, payload });
        buf = buf.subarray(need);
      }
      return out;
    },
  };
}

/**
 * Answer WebSocket upgrades on `server` by echoing every text and binary message. The first subprotocol
 * the client offered is chosen. A text message `close:<code>` makes the server close with that code, and
 * `server.onUpgrade(req)` (when set) sees each handshake. A request path ending in `/refuse-<status>` is
 * answered with that status instead of a switch, which is what a server does with a handshake it will not take.
 */
export function echoUpgrades(server) {
  server.on('upgrade', (req, socket, head) => {
    if (server.onUpgrade) server.onUpgrade(req);
    const refuse = /\/refuse-(\d{3})(?:\?|$)/.exec(req.url);
    if (refuse) {
      socket.end(`HTTP/1.1 ${refuse[1]} Refused\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      return;
    }
    // A handshake answered with a redirect to another loopback port (the test checks that port is never dialled).
    const redirect = /\/redirect-to-(\d{1,5})(?:\?|$)/.exec(req.url);
    if (redirect) {
      socket.end(`HTTP/1.1 307 Temporary Redirect\r\nLocation: http://127.0.0.1:${redirect[1]}/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      return;
    }
    const offered = String(req.headers['sec-websocket-protocol'] || '').split(',').map((s) => s.trim()).filter(Boolean);
    socket.write(
      ['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Accept: ${accept(req.headers['sec-websocket-key'])}`, ...(offered.length ? [`Sec-WebSocket-Protocol: ${offered[0]}`] : []), '', ''].join('\r\n'),
    );
    const reader = frameReader();
    const handle = (frames) => {
      for (const f of frames) {
        if (f.opcode === 1 || f.opcode === 2) {
          const text = f.opcode === 1 ? f.payload.toString() : '';
          const m = /^close:(\d{4})$/.exec(text);
          if (m) {
            const code = Buffer.alloc(2);
            code.writeUInt16BE(Number(m[1]));
            socket.write(encodeFrame(8, code));
          } else socket.write(encodeFrame(f.opcode, f.payload));
        } else if (f.opcode === 9) socket.write(encodeFrame(10, f.payload));
        else if (f.opcode === 8) socket.end(encodeFrame(8, f.payload.subarray(0, 2)));
      }
    };
    if (head && head.length) handle(reader.push(head));
    socket.on('data', (c) => handle(reader.push(c)));
    // An http.Server keeps its sockets half open: finish ours when the other side has finished.
    socket.on('end', () => socket.end());
    socket.on('error', () => {});
  });
}

/**
 * Open a WebSocket to 127.0.0.1:`port`. Resolves with `{status, headers}` and a `ws` client when the server
 * switched protocols, or with `{status, headers, body}` when it answered the handshake with a page (a refusal).
 * `headers` may set Host, Origin, Cookie and anything else.
 */
export function wsConnect({ port, path, headers = {}, protocols = [] }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
        ...(protocols.length ? { 'Sec-WebSocket-Protocol': protocols.join(', ') } : {}),
        ...headers,
      },
    });
    const timer = setTimeout(() => req.destroy(new Error('no answer to the WebSocket handshake')), 10_000);
    req.on('upgrade', (res, socket, head) => {
      clearTimeout(timer);
      resolve({ status: res.statusCode, headers: res.headers, ws: client(socket, head) });
    });
    req.on('response', (res) => {
      clearTimeout(timer);
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    req.end();
  });
}

function client(socket, head) {
  const reader = frameReader();
  const messages = [];
  let wake = null;
  let closed = null;
  let sentClose = false;
  let closeWake;
  const closedPromise = new Promise((r) => {
    closeWake = r;
  });
  const settle = (code) => {
    if (closed) return;
    closed = { code };
    closeWake(closed);
    if (wake) wake();
  };
  const handle = (frames) => {
    for (const f of frames) {
      if (f.opcode === 1 || f.opcode === 2) messages.push({ text: f.opcode === 1, data: f.payload });
      else if (f.opcode === 9) socket.write(encodeFrame(10, f.payload, { mask: true }));
      else if (f.opcode === 8) {
        const code = f.payload.length >= 2 ? f.payload.readUInt16BE(0) : 1005;
        if (!sentClose) {
          sentClose = true;
          socket.write(encodeFrame(8, f.payload.subarray(0, 2), { mask: true }));
        }
        settle(code);
      }
    }
    if (wake) wake();
  };
  if (head && head.length) handle(reader.push(head));
  socket.on('data', (c) => handle(reader.push(c)));
  socket.on('error', () => settle(1006));
  socket.on('close', () => settle(1006));
  return {
    send: (data) => socket.write(encodeFrame(Buffer.isBuffer(data) ? 2 : 1, data, { mask: true })),
    /** The next message as `{text, data}`; rejects when the socket closes first or nothing comes in `ms`. */
    next: (ms = 8000) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          wake = null;
          reject(new Error('no WebSocket message arrived'));
        }, ms);
        const look = () => {
          if (messages.length) {
            clearTimeout(timer);
            wake = null;
            resolve(messages.shift());
          } else if (closed) {
            clearTimeout(timer);
            wake = null;
            reject(new Error(`the WebSocket closed (${closed.code})`));
          }
        };
        wake = look;
        look();
      }),
    /** Start the close handshake. */
    close: (code = 1000) => {
      if (sentClose) return;
      sentClose = true;
      const c = Buffer.alloc(2);
      c.writeUInt16BE(code);
      socket.write(encodeFrame(8, c, { mask: true }));
    },
    /** Resolves with `{code}` once the close handshake is done or the connection drops (1006). */
    closed: closedPromise,
    destroy: () => socket.destroy(),
  };
}
