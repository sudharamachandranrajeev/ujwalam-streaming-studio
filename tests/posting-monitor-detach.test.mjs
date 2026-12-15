// SPDX-License-Identifier: GPL-3.0-or-later
// D540 M1 review (2026-12-15, rounds 5 and 6): the posting tray must outlive the studio. The LAUNCHER starts it, never
// the UI server: the UI server asks over its IPC channel and the launcher applies the toggle with its own install root
// and data folder and starts the tray detached as its own child. When the studio closes the launcher ends its UI
// server with the process tree (taskkill /T) and exits; the tray is in neither tree, so it and its monitor keep
// running. A second start while a tray of the same data folder runs waits for it (its mutex) and takes over only after
// the first monitor ended.
// Heavy file: real processes in a staged temp folder: a fake launcher as its own Node process
// (tests/fixtures/posting-detach/launcher.mjs: the real serveKeepPosting, keepPostingQueue, applyKeepPosting and tray
// start, launch.mjs uiServerEnv, a fake registry: nothing is written on this PC), a fake UI server with one worker child
// run from a swapped-in release folder <data>\live\releases\ui-1 (server.mjs), the real
// out/studio/build/ujwalam-posting.exe, and a fake monitor in place of monitor.mjs (monitor.mjs); headless (no tray
// icon), data root in the temp folder. Processes are identified by pid AND creation time AND program path from the
// process list, never by a bare pid. Each wait is for a file or a process-list state (a signal), polled with a cap. The
// fixtures end on the test's signals (quit or stop file, or the temp folder removed); their orphan guard
// (GUARD_MS) is far above the sum of every cap here (WORST_MS, checked below). Skipped when the studio is not built or
// off Windows.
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
import { runCommand } from '../services/posting/monitor-autostart.mjs';
import { startTrayDetached, trayEnv } from '../services/posting/start-detached.mjs';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIX = path.join(REPO, 'tests', 'fixtures', 'posting-detach');
const TRAY = path.join(REPO, 'out', 'studio', 'build', 'ujwalam-posting.exe');
/** Each file wait: at most FILE_POLLS looks, 50 ms apart (about 10 s). */
const FILE_POLLS = 200;
/** Each process-list wait: at most LOOKS PowerShell calls, each stopped after LOOK_TIMEOUT_MS (about 1 s normally). */
const LOOKS = 6;
const LOOK_TIMEOUT_MS = 4_000;
/** The waits this test can make: 7 file waits + 3 in the clean-up; 5 process-list waits + 1 in the clean-up. */
const FILE_WAITS = 10;
const PROC_WAITS = 6;
/** The longest this test can wait in total (all caps reached): 10 x 10 s + 6 x 6 x 4.05 s = about 246 s. */
const WORST_MS = FILE_WAITS * FILE_POLLS * 50 + PROC_WAITS * LOOKS * (LOOK_TIMEOUT_MS + 50);
/** The fixtures' orphan guard (UJWALAM_FIXTURE_GUARD_MS): they end by themselves only after this. */
const GUARD_MS = 10 * 60_000;
assert.ok(WORST_MS * 2 <= GUARD_MS, 'the orphan guard is far above every wait of this test');

/** Every process: { pid, ppid, created (ms), exe }, or null when the list cannot be read. UTF-8 output (a path with
 *  any letter reads right). */
function processList() {
  const ps = systemTool('WindowsPowerShell', 'v1.0', 'powershell.exe');
  const cmd = "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); Get-CimInstance Win32_Process | ForEach-Object { $c = if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { '' }; '{0}|{1}|{2}|{3}' -f $_.ProcessId, $_.ParentProcessId, $c, $_.ExecutablePath }";
  const r = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', cmd], { windowsHide: true, encoding: 'utf8', timeout: LOOK_TIMEOUT_MS });
  if (r.status !== 0) return null;
  const out = [];
  for (const line of String(r.stdout).split(/\r?\n/)) {
    const m = /^(\d+)\|(\d+)\|(\d*)\|(.*)$/.exec(line.trim());
    if (m) out.push({ pid: Number(m[1]), ppid: Number(m[2]), created: m[3] ? Number(m[3]) : Number.NaN, exe: m[4] });
  }
  return out.length ? out : null;
}
/** Checks check() until it gives a truthy value; fails after `polls` checks (only a cap). */
async function until(what, check, polls = FILE_POLLS) {
  for (let i = 0; i < polls; i++) {
    const v = check();
    if (v) return v;
    await delay(50);
  }
  throw new Error(`${what}: not within the cap`);
}
const untilProcs = (what, check) => until(what, () => { const s = processList(); return s && check(s); }, LOOKS);
const lines = (f) => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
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
  mkdirSync(path.join(r, 'sig'), { recursive: true });
  copyFileSync(TRAY, path.join(r, 'ujwalam-posting.exe'));
  const node = path.join(r, 'runtime', 'node', 'node.exe');
  try { linkSync(process.execPath, node); } catch { copyFileSync(process.execPath, node); }
  copyFileSync(path.join(FIX, 'monitor.mjs'), path.join(r, 'services', 'posting', 'monitor.mjs'));
  const rel = path.join(r, 'data', 'live', 'releases', 'ui-1');
  mkdirSync(rel, { recursive: true });
  copyFileSync(path.join(FIX, 'server.mjs'), path.join(rel, 'server.mjs'));
  return r;
}

test('round 6: the tray the launcher starts for a swapped-in UI server outlives the launcher (it ends its UI server\'s tree, then exits); a second start waits and takes over after the first monitor ended',
  { skip: (process.platform !== 'win32' && 'Windows only') || (!existsSync(TRAY) && 'the studio is not built (out/studio/build/ujwalam-posting.exe)') }, async (t) => {
    const r = stage();
    const sig = path.join(r, 'sig');
    const evf = path.join(sig, 'events.jsonl');
    const env = { ...process.env, UJWALAM_DATA_ROOT: path.join(r, 'data'), UJWALAM_HEADLESS: '1', UJWALAM_FIXTURE_GUARD_MS: String(GUARD_MS) };
    const exe = path.join(r, 'ujwalam-posting.exe');
    const ours = []; // { pid, created } of every tray and monitor this test caused (from the process list)
    const launcher = spawn(process.execPath, [path.join(FIX, 'launcher.mjs'), r, REPO], { cwd: r, env, stdio: 'ignore', windowsHide: true });
    let launcherExit = null;
    launcher.once('exit', (code) => { launcherExit = { code }; });
    t.after(async () => {
      if (launcherExit === null) writeFileSync(path.join(sig, 'quit'), '1'); // it ends its UI server's tree and exits
      // Ask every monitor still running to end (the stop file), a capped number of times; each one ends its tray.
      for (let i = 0; i < 3; i++) {
        const ev = lines(evf);
        if (!ev.some((e) => e.ev === 'start' && !ev.some((x) => x.ev === 'end' && x.pid === e.pid))) break;
        writeFileSync(path.join(sig, 'stop'), '1');
        await until('a monitor takes the stop file', () => !existsSync(path.join(sig, 'stop'))).catch(() => {});
      }
      await untilProcs('our trays and monitors end', (s) => ours.every((p) => !same(s, p))).catch(() => {});
      // Last resort: end only what is provably ours (the same pid and creation time, a program inside the stage).
      const s = processList() ?? [];
      for (const p of ours) { const x = same(s, p); if (x && under(x.exe, r)) killChildTree({ pid: x.pid, exitCode: null, signalCode: null, kill() {} }); }
      killChildTree(launcher); // a ChildProcess this test holds (already exited: nothing is targeted)
      rmSync(r, { recursive: true, force: true, maxRetries: 5 }); // the fixtures left also end on this
    });

    // 1. The fake launcher started the UI server from the release folder; the server asked over IPC; the launcher
    // registered its own install's tray program (not the release folder) and started it as its own child.
    const lj = JSON.parse(readFileSync(await until('launcher.json', () => fileOf(path.join(r, 'launcher.json'))), 'utf8'));
    assert.equal(lj.pid, launcher.pid);
    const sj = JSON.parse(readFileSync(await until('server.json', () => fileOf(path.join(r, 'server.json'))), 'utf8'));
    assert.equal(sj.answer.code, 'handed-over', 'the launcher started the tray program');
    assert.equal(sj.answer.ok, true);
    const regs = lines(path.join(r, 'reg.jsonl'));
    assert.deepEqual(regs.map((a) => a[0]), ['add']);
    assert.equal(regs[0][regs[0].indexOf('/d') + 1], runCommand(r), 'the launcher\'s install, not the release folder');
    const first = await until('the first monitor', () => lines(evf).find((e) => e.ev === 'start'));
    const before = await untilProcs('the tree in the process list', (s) => s.some((x) => x.pid === first.pid) && s);
    const L = before.find((x) => x.pid === lj.pid);
    const S = before.find((x) => x.pid === sj.pid && x.ppid === lj.pid);
    const W = before.find((x) => x.pid === sj.workerPid && x.ppid === sj.pid);
    const tray1 = before.find((x) => x.pid === first.ppid);
    const mon1 = before.find((x) => x.pid === first.pid);
    assert.ok(L && S && W && tray1 && mon1, 'launcher, UI server, worker, tray and monitor listed');
    ours.push(tray1, mon1);
    assert.equal(lower(tray1.exe), lower(exe));
    assert.equal(tray1.ppid, L.pid, 'the tray is the launcher\'s child, not the UI server\'s');

    // 2. The studio closes: the launcher ends its UI server with the tree and exits.
    writeFileSync(path.join(sig, 'quit'), '1');
    await until('the launcher exits', () => launcherExit);
    assert.equal(launcherExit.code, 0);
    const after = await untilProcs('launcher, UI server and worker gone', (s) => !same(s, L) && !same(s, S) && !same(s, W) && s);
    assert.ok(same(after, tray1) && same(after, mon1), 'the tray and its monitor outlived the launcher and the tree kill');
    writeFileSync(path.join(sig, 'ping'), '1');
    assert.equal(readFileSync(await until('pong', () => fileOf(path.join(sig, 'pong'))), 'utf8'), String(first.pid));
    assert.equal(lines(evf).some((e) => e.ev === 'end'), false, 'no monitor ended');

    // 3. A second start (the switch turned off and on again) while the first tray runs: Windows starts it; it waits for
    // the first one's mutex and starts its monitor only after the first monitor ended.
    const again = await startTrayDetached(exe, { env: trayEnv(env) });
    assert.equal(again.ok, true);
    writeFileSync(path.join(sig, 'stop'), '1'); // the first monitor ends with 0, so the first tray ends
    const second = await until('the second monitor', () => lines(evf).filter((e) => e.ev === 'start')[1]);
    const ev = lines(evf);
    const iEnd1 = ev.findIndex((e) => e.ev === 'end' && e.pid === first.pid);
    const iStart2 = ev.findIndex((e) => e.ev === 'start' && e.pid === second.pid);
    assert.ok(iEnd1 >= 0 && iStart2 > iEnd1, 'the second monitor started after the first one ended');
    assert.equal(ev[iEnd1].why, 'stop', 'the first monitor ended on the test\'s stop, not its guard');
    assert.equal(ev.slice(0, iStart2).filter((e) => e.ev === 'start').length, 1, 'no other start before it');
    assert.equal(second.ppid, again.pid, 'the second tray runs it');
    const listed = await untilProcs('the second tray and monitor listed', (s) => s.some((x) => x.pid === second.pid) && s);
    const tray2 = listed.find((x) => x.pid === second.ppid);
    const mon2 = listed.find((x) => x.pid === second.pid);
    assert.ok(tray2 && mon2 && under(tray2.exe, r));
    ours.push(tray2, mon2);
    await untilProcs('the first tray ends', (s) => !same(s, tray1));

    // 4. The second monitor ends with 0 on the stop file: its tray ends too.
    await until('the stop file taken', () => !existsSync(path.join(sig, 'stop')));
    writeFileSync(path.join(sig, 'stop'), '1');
    await untilProcs('the second tray and monitor end', (s) => !same(s, tray2) && !same(s, mon2));
    const end2 = lines(evf).find((e) => e.ev === 'end' && e.pid === second.pid);
    assert.equal(end2?.why, 'stop', 'the second monitor ended on the test\'s stop, not its guard');
  });
