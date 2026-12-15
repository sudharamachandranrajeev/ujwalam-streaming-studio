// SPDX-License-Identifier: GPL-3.0-or-later
// Test fixture (tests/posting-monitor-detach.test.mjs): stands in for the studio's UI server. The test copies it into
// a swapped-in release folder (<data>\live\releases\...), so it runs from another folder than the install, like a UI
// server after a service swap. It starts one plain worker child (as the server's own children), asks its launcher
// over the IPC channel to apply "Keep posting when Ujwalam is closed" (monitor-autostart.mjs keepPostingClient, the
// module loaded from the repo given as argument), writes the answer and the worker's pid, then waits to be ended with
// its process tree. It and its worker end by themselves after UJWALAM_FIXTURE_LIFE_MS (set by the test).
//   node server.mjs <dir> <repo>      the server
//   node server.mjs worker <dir>      the worker: runs until <dir> is gone
import { existsSync, renameSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const life = Number(process.env.UJWALAM_FIXTURE_LIFE_MS);
if (!(life > 0)) process.exit(2);
const keep = setInterval(() => {}, 1000);
setTimeout(() => { clearInterval(keep); process.exit(0); }, life).unref(); // never outlives a broken test
if (process.argv[2] === 'worker') {
  const dir = process.argv[3];
  setInterval(() => { if (!existsSync(dir)) process.exit(0); }, 50);
} else {
  const [dir, repo] = process.argv.slice(2);
  const { keepPostingClient } = await import(pathToFileURL(path.join(repo, 'services', 'posting', 'monitor-autostart.mjs')).href);
  const worker = spawn(process.execPath, [fileURLToPath(import.meta.url), 'worker', dir], { stdio: 'ignore', windowsHide: true });
  const r = await keepPostingClient({ timeoutMs: life }).apply({ on: true });
  writeFileSync(path.join(dir, 'server.tmp'), JSON.stringify({ pid: process.pid, workerPid: worker.pid, answer: r }));
  renameSync(path.join(dir, 'server.tmp'), path.join(dir, 'server.json'));
}
