// SPDX-License-Identifier: GPL-3.0-or-later
// D540 M1 review (2026-12-15, round 4): the launcher's tree kill of its UI server leaves the posting tray (and what the
// tray started) running, so posting goes on after the studio closed. kill-tree.mjs walks the tree itself from one
// process list: a child only when its parent pid matches AND it was created no earlier than the parent (a recycled pid
// never adopts a process), the spared program by its full path (not by name), taskkill /F only for the pids found.
// Light file: fake process lists and a fake spawnSync (no process is listed, started or ended). The real tray outliving
// the real tree kill: tests/posting-monitor-detach.test.mjs (heavy).
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { killChildTree, killTreeSparing, parseSnapshot, treePlan } from '../services/common/kill-tree.mjs';

const TRAY = 'C:\\Apps\\Ujwalam\\ujwalam-posting.exe';
const NODE = 'C:\\Apps\\Ujwalam\\program\\runtime\\node\\node.exe';
const p = (pid, ppid, created, exe = NODE) => ({ pid, ppid, created, exe });

test('treePlan: the tree below the root, the spared tray and its children left alone, by full path', () => {
  const procs = [
    p(10, 1, 1000), // the UI server (root)
    p(11, 10, 1100), // a worker
    p(12, 11, 1200), // the worker's child
    p(20, 10, 1300, TRAY), // the posting tray
    p(21, 20, 1400), // its monitor
    p(30, 10, 1500, 'C:\\Other\\ujwalam-posting.exe'), // the same name elsewhere: not spared
  ];
  const plan = treePlan([{ pid: 10, created: 1000 }], procs, ['c:\\apps\\UJWALAM\\ujwalam-posting.exe']);
  assert.deepEqual(plan.kill.map((k) => k.pid).sort(), [10, 11, 12, 30]);
  assert.deepEqual(plan.spared, [20]);
});

test('treePlan: a process whose parent pid was recycled is never taken for a child', () => {
  const procs = [
    p(10, 1, 5000), // the root, started at 5000
    p(40, 10, 4000), // parent pid 10 but created before the root: the child of an older process 10
    p(41, 10, 5000), // created at the same ms as the root: a child
    p(42, 10, Number.NaN), // creation time unreadable: never killed
  ];
  assert.deepEqual(treePlan([{ pid: 10, created: 5000 }], procs).kill.map((k) => k.pid).sort(), [10, 41]);
});

test('killTreeSparing: taskkill /F for the found pids only (no /T); a child started during the kill is caught next pass', () => {
  const calls = [];
  const spawnSyncFn = (exe, args) => { calls.push({ exe: path.basename(exe).toLowerCase(), args }); return { status: 0 }; };
  const lists = [
    [p(10, 1, 1000), p(11, 10, 1100), p(20, 10, 1300, TRAY), p(21, 20, 1400)],
    // after the first kill: 11 started 12 meanwhile (its parent 11 is gone); 10's pid went to an unrelated new process
    // whose child 51 must not be touched
    [p(20, 1, 1300, TRAY), p(21, 20, 1400), p(12, 11, 1250), p(10, 1, 9000, 'C:\\X\\other.exe'), p(51, 10, 9100, 'C:\\X\\other.exe')],
    [p(20, 1, 1300, TRAY), p(21, 20, 1400), p(10, 1, 9000, 'C:\\X\\other.exe'), p(51, 10, 9100, 'C:\\X\\other.exe')],
  ];
  let i = 0;
  const ok = killTreeSparing(10, [TRAY], { spawnSyncFn, snapshot: () => lists[i++] });
  assert.equal(ok, true);
  assert.deepEqual(calls.map((c) => c.exe), ['taskkill.exe', 'taskkill.exe']);
  assert.deepEqual(calls[0].args, ['/F', '/PID', '10', '/PID', '11']);
  assert.deepEqual(calls[1].args, ['/F', '/PID', '12']);
  assert.equal(calls.some((c) => c.args.includes('/T')), false);
  assert.equal(calls.some((c) => c.args.includes('20') || c.args.includes('21') || c.args.includes('51')), false);
});

test('killTreeSparing: an unreadable process list -> null (the caller ends the whole tree); a root already gone -> true', () => {
  assert.equal(killTreeSparing(10, [TRAY], { spawnSyncFn: () => ({ status: 0 }), snapshot: () => null }), null);
  assert.equal(killTreeSparing(10, [TRAY], { spawnSyncFn: () => { throw new Error('no call'); }, snapshot: () => [p(5, 1, 1)] }), true);
});

test('killChildTree: the launcher\'s mark (child.spareExes) reaches the walk; without a mark the old taskkill /T stays', { skip: process.platform !== 'win32' && 'Windows behaviour' }, () => {
  const calls = [];
  const spawnSyncFn = (exe, args) => { calls.push(args); return { status: 0 }; };
  const child = { pid: 10, exitCode: null, signalCode: null, spareExes: [TRAY], kill() {} };
  const lists = [[p(10, 1, 1000), p(20, 10, 1300, TRAY)], [p(20, 1, 1300, TRAY)]];
  let i = 0;
  assert.equal(killChildTree(child, { spawnSyncFn, snapshot: () => lists[i++] }), true);
  assert.deepEqual(calls, [['/F', '/PID', '10']]);
  calls.length = 0;
  assert.equal(killChildTree({ pid: 10, exitCode: null, signalCode: null, kill() {} }, { spawnSyncFn }), true);
  assert.deepEqual(calls, [['/T', '/F', '/PID', '10']]);
});

test('parseSnapshot reads the process list lines; an empty list is unreadable', () => {
  assert.deepEqual(parseSnapshot('4|0||\r\n10|1|1000|C:\\A b\\x.exe\r\n'), [{ pid: 4, ppid: 0, created: Number.NaN, exe: '' }, { pid: 10, ppid: 1, created: 1000, exe: 'C:\\A b\\x.exe' }]);
  assert.equal(parseSnapshot(''), null);
});
