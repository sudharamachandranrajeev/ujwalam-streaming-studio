// SPDX-License-Identifier: GPL-3.0-or-later
// Test fixture (tests/posting-monitor-detach.test.mjs): stands in for the studio's UI server. The fake launcher
// (launcher.mjs) runs it from a swapped-in release folder (staged as <data>\live\releases\ui-1\services\studio-ui\
// cli.mjs), another folder than the install, like a UI server after a service swap. It starts one plain worker child (as the server's own children), asks its
// launcher over the IPC channel to apply "Keep posting when Ujwalam is closed" (monitor-autostart.mjs
// keepPostingClient, the module loaded from the repo given as argument), writes the answer and the worker's pid, then
// waits to be ended with its process tree. It and its worker also end when <dir> is gone, and after
// UJWALAM_FIXTURE_GUARD_MS (the orphan guard, set by the test; without it they end at once).
//   node server.mjs <dir> <repo>      the server
//   node server.mjs worker <dir>      the worker
import { existsSync, renameSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const guard = Number(process.env.UJWALAM_FIXTURE_GUARD_MS);
if (!(guard > 0)) process.exit(2);
setTimeout(() => process.exit(0), guard).unref();
const dir = process.argv[2] === 'worker' ? process.argv[3] : process.argv[2];
setInterval(() => { if (!existsSync(dir)) process.exit(0); }, 50);
if (process.argv[2] !== 'worker') {
  const repo = process.argv[3];
  const { keepPostingClient } = await import(pathToFileURL(path.join(repo, 'services', 'posting', 'monitor-autostart.mjs')).href);
  const worker = spawn(process.execPath, [fileURLToPath(import.meta.url), 'worker', dir], { stdio: 'ignore', windowsHide: true });
  const r = await keepPostingClient({ timeoutMs: guard }).apply({ on: true });
  writeFileSync(path.join(dir, 'server.tmp'), JSON.stringify({ pid: process.pid, workerPid: worker.pid, answer: r }));
  renameSync(path.join(dir, 'server.tmp'), path.join(dir, 'server.json'));
}
