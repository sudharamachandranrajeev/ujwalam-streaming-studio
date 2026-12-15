// SPDX-License-Identifier: GPL-3.0-or-later
// Test fixture (tests/posting-monitor-detach.test.mjs): stands in for the studio's UI server. It starts the posting tray
// the way monitor-autostart.mjs does (start-detached.mjs) and one plain worker child (as the server's own children),
// writes both results, then waits to be ended with its process tree.
//   node server.mjs <dir> <tray exe>      the server
//   node server.mjs worker <dir>          the worker: runs until <dir> is gone (or two minutes)
import { existsSync, renameSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startTrayDetached } from '../../../services/posting/start-detached.mjs';

const keep = setInterval(() => {}, 1000);
setTimeout(() => { clearInterval(keep); process.exit(0); }, 120_000).unref(); // never outlives a broken test
if (process.argv[2] === 'worker') {
  const dir = process.argv[3];
  setInterval(() => { if (!existsSync(dir)) process.exit(0); }, 50);
} else {
  const [dir, exe] = process.argv.slice(2);
  const worker = spawn(process.execPath, [fileURLToPath(import.meta.url), 'worker', dir], { stdio: 'ignore', windowsHide: true });
  const r = await startTrayDetached(exe);
  writeFileSync(path.join(dir, 'server.tmp'), JSON.stringify({ pid: process.pid, ok: r.ok, trayPid: r.pid, workerPid: worker.pid }));
  renameSync(path.join(dir, 'server.tmp'), path.join(dir, 'server.json'));
}
