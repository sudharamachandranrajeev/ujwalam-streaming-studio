// SPDX-License-Identifier: GPL-3.0-or-later
// D540 M1 review 2 (2026-12-15): the posting tray started from the studio's UI server must outlive the server. The
// launcher ends the server with its whole process tree (taskkill /T /F, services/common/kill-tree.mjs) when the studio
// closes; start-detached.mjs starts the program through a go-between that ends at once, so the program is not in the
// server's tree. Heavy file: it starts real Node processes (a fake server and a fake tray, tests/fixtures/posting-detach).
// Each wait is for a file the fixture writes (a signal), capped so a broken run fails instead of hanging.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { killChildTree } from '../services/common/kill-tree.mjs';
import { startDetached } from '../services/posting/start-detached.mjs';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'posting-detach');
const CAP_MS = 60_000; // only a cap: each wait ends on its file

/** Waits for file f (checked every 50 ms); rejects after CAP_MS. */
async function waitFile(f) {
  const stop = Date.now() + CAP_MS;
  while (!existsSync(f)) {
    if (Date.now() > stop) throw new Error(`no ${path.basename(f)} within the cap`);
    await delay(50);
  }
  return f;
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; } };

test('review 2: startDetached runs the go-between with the program and its arguments, hidden and detached', () => {
  const calls = [];
  const fake = (exe, args, o) => { calls.push({ exe, args, o }); return { unref() { calls.push('unref'); } }; };
  startDetached('C:\\X\\ujwalam-posting.exe', ['a'], { cwd: 'C:\\X', spawnImpl: fake, node: 'C:\\X\\node.exe' });
  assert.equal(calls[0].exe, 'C:\\X\\node.exe');
  assert.equal(path.basename(calls[0].args[0]), 'start-detached.mjs');
  assert.deepEqual(calls[0].args.slice(1), ['C:\\X', 'C:\\X\\ujwalam-posting.exe', 'a']);
  assert.deepEqual({ detached: calls[0].o.detached, stdio: calls[0].o.stdio, windowsHide: calls[0].o.windowsHide, cwd: calls[0].o.cwd }, { detached: true, stdio: 'ignore', windowsHide: true, cwd: 'C:\\X' });
  assert.equal(calls[1], 'unref');
});

test('review 2: a program started through the go-between outlives a tree kill of the process that started it', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ujw-pdetach-'));
  const server = spawn(process.execPath, [path.join(FIX, 'server.mjs'), dir], { cwd: dir, stdio: 'ignore', windowsHide: true });
  let targetPid = null;
  t.after(() => {
    killChildTree(server);
    if (targetPid !== null && !existsSync(path.join(dir, 'bye'))) { try { writeFileSync(path.join(dir, 'stop'), '1'); } catch { /* removed below */ } }
    if (targetPid !== null && alive(targetPid)) { try { process.kill(targetPid); } catch { /* gone */ } }
    rmSync(dir, { recursive: true, force: true });
  });
  const exited = new Promise((r) => server.once('exit', r));
  const info = JSON.parse(readFileSync(await waitFile(path.join(dir, 'target.json')), 'utf8'));
  targetPid = info.pid;
  await waitFile(path.join(dir, 'server.json'));
  assert.notEqual(info.ppid, server.pid, 'the program\'s parent is the go-between, not the server');
  // the launcher's stop: taskkill /T /F of the server
  assert.equal(killChildTree(server), true);
  await exited;
  // the program still answers
  writeFileSync(path.join(dir, 'ping'), '1');
  assert.equal(readFileSync(await waitFile(path.join(dir, 'pong')), 'utf8'), String(info.pid));
  // and ends when asked
  writeFileSync(path.join(dir, 'stop'), '1');
  assert.equal(readFileSync(await waitFile(path.join(dir, 'bye')), 'utf8'), String(info.pid));
});
