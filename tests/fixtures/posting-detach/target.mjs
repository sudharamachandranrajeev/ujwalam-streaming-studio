// SPDX-License-Identifier: GPL-3.0-or-later
// Test fixture (tests/posting-monitor-detach.test.mjs): stands in for the posting tray. Writes its pid and parent pid,
// answers each "ping" file with a "pong" file, and ends when a "stop" file appears (or after two minutes).
//   node target.mjs <dir>
import { existsSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const dir = process.argv[2];
const f = (n) => path.join(dir, n);
writeFileSync(f('target.tmp'), JSON.stringify({ pid: process.pid, ppid: process.ppid }));
renameSync(f('target.tmp'), f('target.json'));
const end = () => { try { writeFileSync(f('bye'), String(process.pid)); } catch { /* the test cleans up */ } process.exit(0); };
setInterval(() => {
  if (existsSync(f('stop'))) end();
  if (existsSync(f('ping'))) { rmSync(f('ping'), { force: true }); writeFileSync(f('pong'), String(process.pid)); }
}, 50);
setTimeout(end, 120_000).unref();
