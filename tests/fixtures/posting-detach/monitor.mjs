// SPDX-License-Identifier: GPL-3.0-or-later
// Test fixture (tests/posting-monitor-detach.test.mjs): stands in for services/posting/monitor.mjs inside a staged
// folder <R> (copied to <R>\services\posting\monitor.mjs, next to the real ujwalam-posting.exe). The real tray starts it.
// It appends {"ev":"start",pid,ppid} to <R>\sig\events.jsonl (ppid = the tray) and {"ev":"end",pid} before it ends,
// answers each <R>\sig\ping file with a pong file holding its pid, and on a <R>\sig\stop file removes it and ends with
// exit 0 (the tray then ends too). It also ends when <R> is gone, and after two minutes.
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const sig = path.join(root, 'sig');
const f = (n) => path.join(sig, n);
mkdirSync(sig, { recursive: true });
process.stdin.on('data', () => {}); // the tray's "hosts" lines
process.stdin.on('error', () => {});
const note = (o) => { try { appendFileSync(f('events.jsonl'), `${JSON.stringify(o)}\n`); } catch { /* the folder is gone */ } };
note({ ev: 'start', pid: process.pid, ppid: process.ppid });
const end = () => { note({ ev: 'end', pid: process.pid }); process.exit(0); };
setInterval(() => {
  if (!existsSync(root)) process.exit(0);
  if (existsSync(f('stop'))) { rmSync(f('stop'), { force: true }); end(); }
  if (existsSync(f('ping'))) { rmSync(f('ping'), { force: true }); writeFileSync(f('pong'), String(process.pid)); }
}, 50);
setTimeout(end, 120_000).unref();
