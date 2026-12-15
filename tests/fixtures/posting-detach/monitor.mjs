// SPDX-License-Identifier: GPL-3.0-or-later
// Test fixture (tests/posting-monitor-detach.test.mjs): stands in for services/posting/monitor.mjs inside a staged
// folder <R> (copied to <R>\services\posting\monitor.mjs, next to the real ujwalam-posting.exe). The real tray starts it.
// It appends { pid, ppid } to <R>\sig\starts.jsonl (ppid = the tray), answers each <R>\sig\ping file with a pong file
// holding its pid, and on a <R>\sig\stop file removes it and ends with exit 0 (the tray then ends too). Two-minute cap.
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const sig = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'sig');
const f = (n) => path.join(sig, n);
mkdirSync(sig, { recursive: true });
process.stdin.on('data', () => {}); // the tray's "hosts" lines
process.stdin.on('error', () => {});
appendFileSync(f('starts.jsonl'), `${JSON.stringify({ pid: process.pid, ppid: process.ppid })}\n`);
const end = () => process.exit(0);
setInterval(() => {
  if (existsSync(f('stop'))) { rmSync(f('stop'), { force: true }); end(); }
  if (existsSync(f('ping'))) { rmSync(f('ping'), { force: true }); writeFileSync(f('pong'), String(process.pid)); }
}, 50);
setTimeout(end, 120_000).unref();
