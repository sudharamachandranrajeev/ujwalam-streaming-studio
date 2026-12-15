// SPDX-License-Identifier: GPL-3.0-or-later
// Test fixture (tests/posting-monitor-detach.test.mjs): stands in for services/posting/monitor.mjs inside a staged
// folder <R> (copied to <R>\services\posting\monitor.mjs, next to the real ujwalam-posting.exe). The real tray starts it.
// It appends {"ev":"start",pid,ppid} to <R>\sig\events.jsonl (ppid = the tray) and {"ev":"end",pid} before it ends,
// answers each <R>\sig\ping file with a pong file holding its pid, and on a <R>\sig\stop file removes it and ends with
// exit 0 (the tray then ends too). It also ends when <R> is gone, and after UJWALAM_FIXTURE_LIFE_MS (set by the test,
// the same value its waits are capped by; without it the fixture ends at once).
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const life = Number(process.env.UJWALAM_FIXTURE_LIFE_MS);
if (!(life > 0)) process.exit(2);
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
setTimeout(end, life).unref();
