// SPDX-License-Identifier: GPL-3.0-or-later
// D540 M1 review (2026-12-15, round 4): the posting tray started from the studio's UI server must outlive the studio.
// The launcher ends its UI server with the process tree (services/common/kill-tree.mjs) and marks the server with the
// tray's path (child.spareExes, launch.mjs): the tree kill ends the server and its other children but leaves the tray
// program and its monitor running. A second start while a tray of the same data folder runs waits for it (its mutex)
// and takes over only after the first monitor ended.
// Heavy file: it starts real processes in a staged temp folder (the real out/studio/build/ujwalam-posting.exe, a fake
// monitor in place of monitor.mjs: tests/fixtures/posting-detach/monitor.mjs, a fake UI server with one worker child:
// server.mjs); headless (no tray icon), data root in that folder. Processes are identified by pid AND creation time
// AND program path from the process list (kill-tree.mjs processSnapshot), never by a bare pid. Each wait is for a
// file or a process-list state (a signal), polled a capped number of times so a broken run fails instead of hanging.
// Skipped when the studio is not built or off Windows.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { killChildTree, processSnapshot } from '../services/common/kill-tree.mjs';
import { startTrayDetached, trayEnv } from '../services/posting/start-detached.mjs';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIX = path.join(REPO, 'tests', 'fixtures', 'posting-detach');
const TRAY = path.join(REPO, 'out', 'studio', 'build', 'ujwalam-posting.exe');

/** Checks check() every 50 ms until it gives a truthy value; fails after `polls` checks (only a cap). */
async function until(what, check, polls = 1200) {
  for (let i = 0; i < polls; i++) {
    const v = check();
    if (v) return v;
    await delay(50);
  }
  throw new Error(`${what}: not within the cap`);
}
/** The same wait on the process list (one hidden PowerShell call per look, about a second): at most 60 looks. */
const untilProcs = (what, check) => until(what, () => { const s = processSnapshot(); return s && check(s); }, 60);
const events = (f) => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const fileOf = (f) => existsSync(f) && f;
const under = (exe, dir) => !!exe && path.resolve(exe).toLowerCase().startsWith(`${path.resolve(dir).toLowerCase()}${path.sep}`);
/** The entry of process { pid, created } in a list, when it is still that process. */
const same = (list, p) => list.find((x) => x.pid === p.pid && x.created === p.created) ?? null;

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

test('round 4: the tray outlives the launcher\'s tree kill of its UI server (its other child ends); a second start waits and takes over after the first monitor ended',
  { skip: (process.platform !== 'win32' && 'Windows only') || (!existsSync(TRAY) && 'the studio is not built (out/studio/build/ujwalam-posting.exe)') }, async (t) => {
    const r = stage();
    const sig = path.join(r, 'sig');
    const evf = path.join(sig, 'events.jsonl');
    const env = { ...process.env, UJWALAM_DATA_ROOT: path.join(r, 'data'), UJWALAM_HEADLESS: '1' };
    const exe = path.join(r, 'ujwalam-posting.exe');
    const ours = []; // { pid, created } of every tray and monitor this test caused (from the process list)
    const server = spawn(process.execPath, [path.join(FIX, 'server.mjs'), r, exe], { cwd: r, env, stdio: 'ignore', windowsHide: true });
    t.after(async () => {
      killChildTree(server); // a ChildProcess this test holds: its pid is still ours until it is reaped
      // Ask every monitor still running to end (the stop file), a capped number of times; each one ends its tray.
      for (let i = 0; i < 3; i++) {
        const ev = events(evf);
        const running = ev.filter((e) => e.ev === 'start' && !ev.some((x) => x.ev === 'end' && x.pid === e.pid));
        if (!running.length) break;
        writeFileSync(path.join(sig, 'stop'), '1');
        await until('a monitor takes the stop file', () => !existsSync(path.join(sig, 'stop')), 200).catch(() => {});
      }
      await untilProcs('our trays and monitors end', (s) => ours.every((p) => !same(s, p))).catch(() => {});
      // Last resort: end only what is provably ours (the same pid and creation time, a program inside the stage).
      const s = processSnapshot() ?? [];
      for (const p of ours) { const x = same(s, p); if (x && under(x.exe, r)) killChildTree({ pid: x.pid, exitCode: null, signalCode: null, kill() {} }); }
      rmSync(r, { recursive: true, force: true, maxRetries: 5 });
    });
    const exited = new Promise((res) => server.once('exit', res));

    // 1. The fake UI server started the tray (detached) and a worker.
    const sj = JSON.parse(readFileSync(await until('server.json', () => fileOf(path.join(r, 'server.json'))), 'utf8'));
    assert.equal(sj.ok, true, 'Windows started the tray program');
    const first = await until('the first monitor', () => events(evf).find((e) => e.ev === 'start'));
    assert.equal(first.ppid, sj.trayPid, 'the tray the server started runs the monitor');
    const before = await untilProcs('the tree in the process list', (s) => s.some((x) => x.pid === first.pid) && s);
    const tray1 = before.find((x) => x.pid === first.ppid);
    const mon1 = before.find((x) => x.pid === first.pid);
    const worker = before.find((x) => x.pid === sj.workerPid && x.ppid === server.pid);
    assert.ok(tray1 && mon1 && worker, 'tray, monitor and worker listed');
    ours.push(tray1, mon1);
    assert.equal(path.resolve(tray1.exe).toLowerCase(), path.resolve(exe).toLowerCase());
    assert.equal(tray1.ppid, server.pid, 'the tray is a child of the server (so the tree kill must spare it)');

    // 2. The launcher's stop: killChildTree of its UI server, which the launcher marks with the tray's path.
    server.spareExes = [exe];
    assert.equal(killChildTree(server), true);
    await exited;
    const after = await untilProcs('the worker ends', (s) => !same(s, worker) && s);
    assert.ok(same(after, tray1) && same(after, mon1), 'the tray and its monitor outlived the tree kill');
    writeFileSync(path.join(sig, 'ping'), '1');
    assert.equal(readFileSync(await until('pong', () => fileOf(path.join(sig, 'pong'))), 'utf8'), String(first.pid));

    // 3. A second start (the switch turned off and on again) while the first tray runs: Windows starts it; it waits for
    // the first one's mutex and starts its monitor only after the first monitor ended.
    const again = await startTrayDetached(exe, { spawnImpl: (e, a, o) => spawn(e, a, { ...o, windowsHide: true }), env: trayEnv(env) });
    assert.equal(again.ok, true);
    const tray2 = (await untilProcs('the second tray listed', (s) => s.find((x) => x.pid === again.pid && under(x.exe, r))));
    ours.push(tray2);
    writeFileSync(path.join(sig, 'stop'), '1'); // the first monitor ends with 0, so the first tray ends
    const second = await until('the second monitor', () => events(evf).filter((e) => e.ev === 'start')[1]);
    const ev = events(evf);
    const iEnd1 = ev.findIndex((e) => e.ev === 'end' && e.pid === first.pid);
    const iStart2 = ev.findIndex((e) => e.ev === 'start' && e.pid === second.pid);
    assert.ok(iEnd1 >= 0 && iStart2 > iEnd1, 'the second monitor started after the first one ended');
    assert.equal(ev.slice(0, iStart2).filter((e) => e.ev === 'start').length, 1, 'no other start before it');
    assert.equal(second.ppid, again.pid, 'the second tray runs it');
    const mon2 = (await untilProcs('the second monitor listed', (s) => s.find((x) => x.pid === second.pid)));
    ours.push(mon2);
    await untilProcs('the first tray ends', (s) => !same(s, tray1));

    // 4. The second monitor ends with 0: its tray ends too.
    await until('the stop file taken', () => !existsSync(path.join(sig, 'stop')));
    writeFileSync(path.join(sig, 'stop'), '1');
    await untilProcs('the second tray and monitor end', (s) => !same(s, tray2) && !same(s, mon2));
  });
