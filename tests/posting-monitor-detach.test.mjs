// SPDX-License-Identifier: GPL-3.0-or-later
// D540 M1 review (2026-12-15, round 3): the posting tray started from the studio's UI server must outlive the server.
// The launcher ends the server with its whole process tree (taskkill /T /F, services/common/kill-tree.mjs) when the
// studio closes. The real ujwalam-posting.exe (out/studio/build) starts itself again through its --detach hand-over,
// with Windows Explorer as its parent, and the hand-over's exit code says whether that worked (start-detached.mjs).
// A second start while a tray of the same data folder runs waits for it (its mutex) and then takes over.
// Heavy file: it starts real processes in a staged temp folder (the tray program, a fake monitor in place of
// monitor.mjs: tests/fixtures/posting-detach/monitor.mjs, and a fake UI server: server.mjs); headless (no tray icon),
// data root in that folder. Each wait is for a file or a process end (a signal), polled every 50 ms a capped number of
// times so a broken run fails instead of hanging. Skipped when the studio is not built.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { killChildTree } from '../services/common/kill-tree.mjs';
import { startTrayDetached } from '../services/posting/start-detached.mjs';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIX = path.join(REPO, 'tests', 'fixtures', 'posting-detach');
const TRAY = path.join(REPO, 'out', 'studio', 'build', 'ujwalam-posting.exe');
const POLLS = 1200; // 50 ms apart: only a cap (about a minute); each wait ends on its signal

/** Checks check() every 50 ms until it gives a truthy value; fails after POLLS checks. */
async function until(what, check) {
  for (let i = 0; i < POLLS; i++) {
    const v = check();
    if (v) return v;
    await delay(50);
  }
  throw new Error(`${what}: not within the cap`);
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; } };
const lines = (f) => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const fileOf = (f) => existsSync(f) && f;

/** A staged folder: the tray program, Node.js as runtime\node\node.exe and the fake monitor as services\posting\monitor.mjs. */
function stage() {
  const r = mkdtempSync(path.join(os.tmpdir(), 'ujw-pdetach-'));
  mkdirSync(path.join(r, 'runtime', 'node'), { recursive: true });
  mkdirSync(path.join(r, 'services', 'posting'), { recursive: true });
  mkdirSync(path.join(r, 'data'), { recursive: true });
  copyFileSync(TRAY, path.join(r, 'ujwalam-posting.exe'));
  const node = path.join(r, 'runtime', 'node', 'node.exe');
  try { linkSync(process.execPath, node); } catch { copyFileSync(process.execPath, node); }
  copyFileSync(path.join(FIX, 'monitor.mjs'), path.join(r, 'services', 'posting', 'monitor.mjs'));
  return r;
}

test('round 3: the tray started through its --detach hand-over outlives a tree kill of the server; a second start waits for it and takes over', { skip: !existsSync(TRAY) && 'the studio is not built (out/studio/build/ujwalam-posting.exe)' }, async (t) => {
  const r = stage();
  const sig = path.join(r, 'sig');
  const starts = path.join(sig, 'starts.jsonl');
  const env = { ...process.env, UJWALAM_DATA_ROOT: path.join(r, 'data'), UJWALAM_HEADLESS: '1' };
  const exe = path.join(r, 'ujwalam-posting.exe');
  const started = []; // tray and monitor pids this test caused
  const server = spawn(process.execPath, [path.join(FIX, 'server.mjs'), r, exe], { cwd: r, env, stdio: 'ignore', windowsHide: true });
  t.after(async () => {
    killChildTree(server);
    for (const pid of started) if (alive(pid)) { try { process.kill(pid); } catch { /* gone */ } }
    await until('leftover processes end', () => started.every((pid) => !alive(pid))).catch(() => {});
    rmSync(r, { recursive: true, force: true, maxRetries: 5 });
  });
  const exited = new Promise((res) => server.once('exit', res));

  // 1. The server's hand-over ended with exit 0 (server.json is written only after its end).
  const sj = JSON.parse(readFileSync(await until('server.json', () => fileOf(path.join(r, 'server.json'))), 'utf8'));
  assert.deepEqual({ ok: sj.ok, code: sj.code }, { ok: true, code: 0 }, 'the hand-over reports the tray started');
  assert.equal(Number.isInteger(sj.detachPid), true);
  const first = await until('the first monitor', () => lines(starts)[0]);
  started.push(first.ppid, first.pid);
  assert.notEqual(first.ppid, sj.pid, 'the tray is not the server');
  assert.notEqual(first.ppid, sj.detachPid, 'the tray is a new copy, not the ended hand-over');

  // 2. The launcher's stop: taskkill /T /F of the server. The tray and its monitor keep running.
  assert.equal(killChildTree(server), true);
  await exited;
  writeFileSync(path.join(sig, 'ping'), '1');
  assert.equal(readFileSync(await until('pong', () => fileOf(path.join(sig, 'pong'))), 'utf8'), String(first.pid));
  assert.equal(alive(first.ppid), true, 'the tray outlived the tree kill');

  // 3. A second start (the toggle turned off and on again) while the first tray runs: its hand-over succeeds; the new
  // tray waits for the first one's mutex and runs once the first ends.
  const again = await startTrayDetached(exe, { spawnImpl: (e, a, o) => spawn(e, a, { ...o, env, windowsHide: true }) });
  assert.deepEqual({ ok: again.ok, code: again.code }, { ok: true, code: 0 });
  assert.equal(lines(starts).length, 1, 'the second tray waits: no second monitor yet');
  writeFileSync(path.join(sig, 'stop'), '1'); // the first monitor ends with 0, so the first tray ends
  const second = await until('the second monitor', () => lines(starts)[1]);
  started.push(second.ppid, second.pid);
  assert.notEqual(second.ppid, first.ppid, 'another tray runs the second monitor');
  await until('the first tray ends', () => !alive(first.ppid));

  // 4. The second monitor ends with 0: its tray ends too.
  await until('the stop file taken', () => !existsSync(path.join(sig, 'stop')));
  writeFileSync(path.join(sig, 'stop'), '1');
  await until('the second tray ends', () => !alive(second.ppid) && !alive(second.pid));
});
