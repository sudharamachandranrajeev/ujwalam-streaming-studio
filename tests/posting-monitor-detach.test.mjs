// SPDX-License-Identifier: GPL-3.0-or-later
// D540 M1 review (2026-12-15, round 5): the posting tray must outlive the studio. The LAUNCHER starts it, never the
// UI server: the UI server asks over its IPC channel (monitor-autostart.mjs keepPostingClient) and the launcher applies
// the toggle with its own install root and data folder (serveKeepPosting) and starts the tray detached as its own
// child. The launcher ends its UI server with the process tree (kill-tree.mjs, taskkill /T); the tray is not in that
// tree, so it and its monitor keep running while the server's other child ends. A second start while a tray of the
// same data folder runs waits for it (its mutex) and takes over only after the first monitor ended.
// Heavy file: real processes in a staged temp folder. This test process plays the launcher (serveKeepPosting with a
// fake registry: nothing is written on this PC); the real out/studio/build/ujwalam-posting.exe; a fake monitor in
// place of monitor.mjs (tests/fixtures/posting-detach/monitor.mjs); a fake UI server with one worker child
// (server.mjs), run from a swapped-in release folder <data>\live\releases\ui-1 (another folder than the install);
// headless (no tray icon), data root in the temp folder. Processes are identified by pid AND creation time AND
// program path from the process list, never by a bare pid. Each wait is for a file or a process-list state (a
// signal), polled with a cap; the fixtures' lifetime and every cap come from LIFE_MS. Skipped when the studio is not
// built or off Windows.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { killChildTree } from '../services/common/kill-tree.mjs';
import { systemTool } from '../services/event-core/config.mjs';
import { applyKeepPosting, runCommand, serveKeepPosting } from '../services/posting/monitor-autostart.mjs';
import { startTrayDetached, trayEnv } from '../services/posting/start-detached.mjs';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIX = path.join(REPO, 'tests', 'fixtures', 'posting-detach');
const TRAY = path.join(REPO, 'out', 'studio', 'build', 'ujwalam-posting.exe');
/** The fixtures end by themselves after this (UJWALAM_FIXTURE_LIFE_MS); no wait of this test is longer. */
const LIFE_MS = 60_000;
const POLLS = LIFE_MS / 50; // file waits: one look every 50 ms
const LOOKS = LIFE_MS / 1000; // process-list waits: one PowerShell call (about a second) per look

/** Every process: { pid, ppid, created (ms), exe }, or null when the list cannot be read. UTF-8 output (a path with
 *  any letter reads right). */
function processList() {
  const ps = systemTool('WindowsPowerShell', 'v1.0', 'powershell.exe');
  const cmd = "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); Get-CimInstance Win32_Process | ForEach-Object { $c = if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { '' }; '{0}|{1}|{2}|{3}' -f $_.ProcessId, $_.ParentProcessId, $c, $_.ExecutablePath }";
  const r = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', cmd], { windowsHide: true, encoding: 'utf8', timeout: LIFE_MS });
  if (r.status !== 0) return null;
  const out = [];
  for (const line of String(r.stdout).split(/\r?\n/)) {
    const m = /^(\d+)\|(\d+)\|(\d*)\|(.*)$/.exec(line.trim());
    if (m) out.push({ pid: Number(m[1]), ppid: Number(m[2]), created: m[3] ? Number(m[3]) : Number.NaN, exe: m[4] });
  }
  return out.length ? out : null;
}
/** Checks check() until it gives a truthy value; fails after `polls` checks (only a cap). */
async function until(what, check, polls = POLLS) {
  for (let i = 0; i < polls; i++) {
    const v = check();
    if (v) return v;
    await delay(50);
  }
  throw new Error(`${what}: not within the cap`);
}
const untilProcs = (what, check) => until(what, () => { const s = processList(); return s && check(s); }, LOOKS);
const events = (f) => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const fileOf = (f) => existsSync(f) && f;
const lower = (p) => path.resolve(p).toLowerCase();
const under = (exe, dir) => !!exe && lower(exe).startsWith(`${lower(dir)}${path.sep}`);
/** The entry of process { pid, created } in a list, when it is still that process. */
const same = (list, p) => list.find((x) => x.pid === p.pid && x.created === p.created) ?? null;

/** A staged install: the tray program, Node.js as runtime\node\node.exe and the fake monitor as services\posting\monitor.mjs. */
function stage() {
  const r = mkdtempSync(path.join(os.tmpdir(), 'ujw-pdetach-'));
  mkdirSync(path.join(r, 'runtime', 'node'), { recursive: true });
  mkdirSync(path.join(r, 'services', 'posting'), { recursive: true });
  copyFileSync(TRAY, path.join(r, 'ujwalam-posting.exe'));
  const node = path.join(r, 'runtime', 'node', 'node.exe');
  try { linkSync(process.execPath, node); } catch { copyFileSync(process.execPath, node); }
  copyFileSync(path.join(FIX, 'monitor.mjs'), path.join(r, 'services', 'posting', 'monitor.mjs'));
  return r;
}

test('round 5: the tray the launcher starts for a swapped-in UI server outlives that server\'s tree kill (its other child ends); a second start waits and takes over after the first monitor ended',
  { skip: (process.platform !== 'win32' && 'Windows only') || (!existsSync(TRAY) && 'the studio is not built (out/studio/build/ujwalam-posting.exe)') }, async (t) => {
    const r = stage();
    const data = path.join(r, 'data');
    const rel = path.join(data, 'live', 'releases', 'ui-1');
    mkdirSync(rel, { recursive: true });
    copyFileSync(path.join(FIX, 'server.mjs'), path.join(rel, 'server.mjs'));
    const sig = path.join(r, 'sig');
    const evf = path.join(sig, 'events.jsonl');
    const env = { ...process.env, UJWALAM_DATA_ROOT: data, UJWALAM_HEADLESS: '1', UJWALAM_FIXTURE_LIFE_MS: String(LIFE_MS) };
    const exe = path.join(r, 'ujwalam-posting.exe');
    const ours = []; // { pid, created } of every tray and monitor this test caused (from the process list)

    // The launcher's side (this process): the toggle with the launcher's install root and data folder, a fake registry.
    const regCalls = [];
    const reg = (a) => { regCalls.push(a); return { status: 0, stdout: '' }; };
    let trayStart = null;
    const apply = (a) => applyKeepPosting({ ...a, reg, start: async (e) => { trayStart = await startTrayDetached(e, { env: trayEnv(env) }); return trayStart.ok; } });
    const server = spawn(process.execPath, [path.join(rel, 'server.mjs'), r, REPO], { cwd: rel, env: { ...env, UJWALAM_PARENT_PIPE: '1' }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true });
    serveKeepPosting(server, { root: r, dataDir: data, apply });
    t.after(async () => {
      killChildTree(server); // a ChildProcess this test holds: its pid is still ours until it is reaped
      // Ask every monitor still running to end (the stop file), a capped number of times; each one ends its tray.
      for (let i = 0; i < 3; i++) {
        const ev = events(evf);
        if (!ev.some((e) => e.ev === 'start' && !ev.some((x) => x.ev === 'end' && x.pid === e.pid))) break;
        writeFileSync(path.join(sig, 'stop'), '1');
        await until('a monitor takes the stop file', () => !existsSync(path.join(sig, 'stop'))).catch(() => {});
      }
      await untilProcs('our trays and monitors end', (s) => ours.every((p) => !same(s, p))).catch(() => {});
      // Last resort: end only what is provably ours (the same pid and creation time, a program inside the stage).
      const s = processList() ?? [];
      for (const p of ours) { const x = same(s, p); if (x && under(x.exe, r)) killChildTree({ pid: x.pid, exitCode: null, signalCode: null, kill() {} }); }
      rmSync(r, { recursive: true, force: true, maxRetries: 5 });
    });
    const exited = new Promise((res) => server.once('exit', res));

    // 1. The UI server (run from the release folder) asked; the launcher registered its own install's tray program and
    // started it, detached, as its own child.
    const sj = JSON.parse(readFileSync(await until('server.json', () => fileOf(path.join(r, 'server.json'))), 'utf8'));
    assert.equal(sj.answer.code, 'handed-over', 'the launcher started the tray program');
    assert.equal(sj.answer.ok, true);
    assert.deepEqual(regCalls.map((a) => a[0]), ['add']);
    assert.equal(regCalls[0][regCalls[0].indexOf('/d') + 1], runCommand(r), 'the launcher\'s install, not the release folder');
    const first = await until('the first monitor', () => events(evf).find((e) => e.ev === 'start'));
    assert.equal(first.ppid, trayStart.pid, 'the tray the launcher started runs the monitor');
    const before = await untilProcs('the tree in the process list', (s) => s.some((x) => x.pid === first.pid) && s);
    const tray1 = before.find((x) => x.pid === first.ppid);
    const mon1 = before.find((x) => x.pid === first.pid);
    const worker = before.find((x) => x.pid === sj.workerPid && x.ppid === server.pid);
    assert.ok(tray1 && mon1 && worker, 'tray, monitor and worker listed');
    ours.push(tray1, mon1);
    assert.equal(lower(tray1.exe), lower(exe));
    assert.equal(tray1.ppid, process.pid, 'the tray is the launcher\'s child');
    assert.notEqual(tray1.ppid, server.pid, 'not the UI server\'s');

    // 2. The launcher's stop: killChildTree of its UI server (taskkill /T).
    assert.equal(killChildTree(server), true);
    await exited;
    const after = await untilProcs('the worker ends', (s) => !same(s, worker) && s);
    assert.ok(same(after, tray1) && same(after, mon1), 'the tray and its monitor outlived the tree kill');
    writeFileSync(path.join(sig, 'ping'), '1');
    assert.equal(readFileSync(await until('pong', () => fileOf(path.join(sig, 'pong'))), 'utf8'), String(first.pid));

    // 3. A second start (the switch turned off and on again) while the first tray runs: Windows starts it; it waits for
    // the first one's mutex and starts its monitor only after the first monitor ended.
    const again = await startTrayDetached(exe, { env: trayEnv(env) });
    assert.equal(again.ok, true);
    writeFileSync(path.join(sig, 'stop'), '1'); // the first monitor ends with 0, so the first tray ends
    const second = await until('the second monitor', () => events(evf).filter((e) => e.ev === 'start')[1]);
    const ev = events(evf);
    const iEnd1 = ev.findIndex((e) => e.ev === 'end' && e.pid === first.pid);
    const iStart2 = ev.findIndex((e) => e.ev === 'start' && e.pid === second.pid);
    assert.ok(iEnd1 >= 0 && iStart2 > iEnd1, 'the second monitor started after the first one ended');
    assert.equal(ev.slice(0, iStart2).filter((e) => e.ev === 'start').length, 1, 'no other start before it');
    assert.equal(second.ppid, again.pid, 'the second tray runs it');
    const listed = await untilProcs('the second tray and monitor listed', (s) => s.some((x) => x.pid === second.pid) && s);
    const tray2 = listed.find((x) => x.pid === second.ppid);
    const mon2 = listed.find((x) => x.pid === second.pid);
    assert.ok(tray2 && mon2 && under(tray2.exe, r));
    ours.push(tray2, mon2);
    await untilProcs('the first tray ends', (s) => !same(s, tray1));

    // 4. The second monitor ends with 0: its tray ends too.
    await until('the stop file taken', () => !existsSync(path.join(sig, 'stop')));
    writeFileSync(path.join(sig, 'stop'), '1');
    await untilProcs('the second tray and monitor end', (s) => !same(s, tray2) && !same(s, mon2));
  });
