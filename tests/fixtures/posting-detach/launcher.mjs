// SPDX-License-Identifier: GPL-3.0-or-later
// Test fixture (tests/posting-monitor-detach.test.mjs): stands in for the launcher, as its own Node process. It starts
// the UI server with launch.mjs spawnUiServer, as spawnUi does (server.mjs, staged as services\studio-ui\cli.mjs of
// <R>\data\live\releases\ui-1: a swapped-in release): the launcher-link environment, an IPC channel, and "Keep posting
// when Ujwalam is closed" served by the real serveKeepPosting and keepPostingQueue (the real applyKeepPosting and tray
// start; only the registry is a fake: reg calls are appended to <R>\reg.jsonl, nothing is written on this PC). It writes
// <R>\launcher.json, then waits for the test's <R>\sig\quit file and ends like the launcher closing: the UI server with
// its process tree (killChildTree), then process.exit(0). It also ends when <R> is gone, and after
// UJWALAM_FIXTURE_GUARD_MS (the orphan guard; without it the fixture ends at once).
//   node launcher.mjs <R> <repo>
import { appendFileSync, existsSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const guard = Number(process.env.UJWALAM_FIXTURE_GUARD_MS);
if (!(guard > 0)) process.exit(2);
const [r, repo] = process.argv.slice(2);
const load = (...p) => import(pathToFileURL(path.join(repo, ...p)).href);
const { applyKeepPosting, keepPostingQueue } = await load('services', 'posting', 'monitor-autostart.mjs');
const { killChildTree } = await load('services', 'common', 'kill-tree.mjs');
const { spawnUiServer } = await load('services', 'studio-ui', 'launch.mjs');

const data = path.join(r, 'data');
const rel = path.join(data, 'live', 'releases', 'ui-1');
const reg = async (args) => { appendFileSync(path.join(r, 'reg.jsonl'), `${JSON.stringify(args)}\n`); return { status: 0, stdout: '' }; };
const keepPosting = keepPostingQueue({ root: r, dataDir: data, apply: (a) => applyKeepPosting({ ...a, reg }) });
const server = spawnUiServer({ root: rel, args: [r, repo], keepPosting });
writeFileSync(path.join(r, 'launcher.tmp'), JSON.stringify({ pid: process.pid, serverPid: server.pid }));
renameSync(path.join(r, 'launcher.tmp'), path.join(r, 'launcher.json'));
setInterval(() => {
  if (!existsSync(r)) process.exit(0);
  if (existsSync(path.join(r, 'sig', 'quit'))) { killChildTree(server); process.exit(0); }
}, 50);
setTimeout(() => { killChildTree(server); process.exit(0); }, guard).unref();
