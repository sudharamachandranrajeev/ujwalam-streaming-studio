// SPDX-License-Identifier: GPL-3.0-or-later
// A fake Speaker.bot WebSocket server for tests (D450). Node stdlib only. Listens on 127.0.0.1 only, records every
// request it gets and answers { id, status: 'ok' } (the real answer shape is UNVERIFIED: Speaker.bot's docs give none).
//
//   const sp = await startMockSpeakerbot();   // sp.url, sp.requests, sp.clientCount(), sp.kill(), await sp.close()

import { createHash } from 'node:crypto';
import { createServer } from 'node:http';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function frame(obj, opcode = 0x1) {
  const payload = Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj));
  let header;
  if (payload.length < 126) header = Buffer.from([0x80 | opcode, payload.length]);
  else { header = Buffer.alloc(4); header[0] = 0x80 | opcode; header[1] = 126; header.writeUInt16BE(payload.length, 2); }
  return Buffer.concat([header, payload]);
}

export function startMockSpeakerbot({ port = 0 } = {}) {
  const requests = [];
  const clients = new Set();
  const server = createServer((req, res) => { res.writeHead(426); res.end('WebSocket only'); });
  server.on('upgrade', (req, sock) => {
    const key = req.headers['sec-websocket-key'];
    if (!key) { sock.destroy(); return; }
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${createHash('sha1').update(key + GUID).digest('base64')}\r\n\r\n`);
    clients.add(sock);
    let buf = Buffer.alloc(0);
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const op = buf[0] & 0x0f; let len = buf[1] & 0x7f; let off = 2;
        if (len === 126) { if (buf.length < 4) break; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) break; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        const masked = buf[1] & 0x80; const maskOff = off; if (masked) off += 4;
        if (buf.length < off + len) break;
        let data = buf.subarray(off, off + len);
        if (masked) { const m = buf.subarray(maskOff, maskOff + 4); data = Buffer.from(data.map((b, i) => b ^ m[i % 4])); }
        buf = buf.subarray(off + len);
        if (op === 8) { try { sock.write(frame('', 0x8)); sock.end(); } catch { /* gone */ } clients.delete(sock); return; }
        if (op === 9) { sock.write(frame(data, 0xa)); continue; }
        if (op !== 1) continue;
        let j = null;
        try { j = JSON.parse(data.toString('utf8')); } catch { j = null; }
        if (!j) continue;
        requests.push(j);
        if (!sock.destroyed) sock.write(frame({ id: j.id, status: 'ok' }));
      }
    });
    sock.on('close', () => clients.delete(sock));
    sock.on('error', () => clients.delete(sock));
  });
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      const p = server.address().port;
      resolve({
        url: `ws://127.0.0.1:${p}/`, port: p, requests,
        clientCount: () => clients.size,
        kill() { for (const s of clients) s.destroy(); clients.clear(); },
        close: () => new Promise((r) => { for (const s of clients) s.destroy(); clients.clear(); server.close(() => r()); }),
      });
    });
  });
}
