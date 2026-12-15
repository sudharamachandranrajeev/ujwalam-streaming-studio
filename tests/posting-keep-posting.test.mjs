// SPDX-License-Identifier: GPL-3.0-or-later
// D540 M1 review round 6 (fifth review): "Keep posting when Ujwalam is closed" is applied by the launcher, on its event
// loop. So (1) nothing reachable from serveKeepPosting waits on another program (reg.exe with execFile, the tray with
// spawn: a sync spawn would freeze the launcher), (2) changes are applied one at a time, in order, and only the newest
// waiting one is kept, so the Run value always ends as the switch's last position even when reg.exe answers out of
// order, and (3) launch.mjs spawnUiServer starts every UI server process with the launcher-link marker and serves it
// from one queue with the launcher's own install root (round 7: its behaviour through a fake spawn, not its source).
// node:child_process is imported only to replace its functions with fakes for one test (no process is started; the
// file is classed heavy by tools/run-tests.mjs for that import). Nothing is written to this PC's registry. Windows only
// (reg.exe and the Run key, like the product).
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mock, test } from 'node:test';
import { APPLY_WORST_MS, KEEP_POSTING_ANSWER_MS, LAUNCHER_LINK_ENV, REG_TIMEOUT_MS, RUN_KEY, RUN_VALUE, TRAY_EXE, applyKeepPosting, keepPostingClient, keepPostingQueue, runCommand, serveKeepPosting } from '../services/posting/monitor-autostart.mjs';
import { spawnUiServer, uiKeepPosting } from '../services/studio-ui/launch.mjs';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const WIN = { skip: process.platform !== 'win32' && 'Windows only (reg.exe, the Run key)' };
const flush = () => new Promise((r) => setImmediate(r));
const mk = (t) => { const d = mkdtempSync(path.join(os.tmpdir(), 'ujw-keep-')); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
const queryOut = (v) => (v ? `\r\nHKEY_CURRENT_USER\\${RUN_KEY.slice(5)}\r\n    ${RUN_VALUE}    REG_SZ    ${v}\r\n` : '');

/** A launcher and one UI server process joined by a fake IPC channel (messages pass on a microtask, like the real one). */
const ipcPair = () => {
  const server = new EventEmitter(); const child = new EventEmitter();
  server.connected = true; child.connected = true;
  server.send = (m) => { queueMicrotask(() => child.emit('message', structuredClone(m))); return true; };
  child.send = (m) => { queueMicrotask(() => server.emit('message', structuredClone(m))); return true; };
  return { server, child };
};

/**
 * A fake registry whose calls stay open until the test answers them; an answer takes effect when it is given (like
 * reg.exe finishing). answer('last') answers the newest open call first: out of order when several are open.
 */
function slowRegistry() {
  const state = { value: null }; const open = []; let calls = 0; let mostOpen = 0;
  const reg = (args) => new Promise((resolve) => {
    calls++;
    open.push(() => {
      if (args[0] === 'add') { state.value = args[args.indexOf('/d') + 1]; resolve({ status: 0, stdout: '' }); }
      else if (args[0] === 'delete') { state.value = null; resolve({ status: 0, stdout: '' }); }
      else resolve(state.value ? { status: 0, stdout: queryOut(state.value) } : { status: 1, stdout: '' });
    });
    mostOpen = Math.max(mostOpen, open.length);
  });
  return { state, reg, open, stats: () => ({ calls, mostOpen }) };
}

test('round 6: the toggle\'s changes are applied one at a time; the Run value ends as the switch\'s last position, also when reg.exe answers out of order', WIN, async (t) => {
  for (const flips of [[true, false, true, false], [true, false, true], [false, true], [true, true, false, true]]) {
    const root = mk(t); writeFileSync(path.join(root, TRAY_EXE), '');
    const r = slowRegistry();
    const queue = keepPostingQueue({ root, dataDir: root, apply: (a) => applyKeepPosting({ ...a, reg: r.reg, start: async () => true }) });
    const answers = flips.map((on) => queue.submit(on)); // the user flicks the switch quickly
    let settled = false; Promise.all(answers).then(() => { settled = true; });
    for (let i = 0; i < 100 && !settled; i++) {
      await flush();
      const next = r.open.pop(); // the newest open call first
      if (next) next();
    }
    assert.equal(settled, true, 'every change answered');
    const got = await Promise.all(answers);
    const last = flips.at(-1);
    assert.equal(r.state.value, last ? runCommand(root) : null, `the Run value follows the last position (${flips.join(',')})`);
    assert.equal(r.stats().mostOpen, 1, 'never two registry calls at once');
    assert.equal(got[0].code, flips[0] ? 'handed-over' : 'off', 'the first change ran');
    assert.equal(got.at(-1).code, last ? 'handed-over' : 'off', 'the newest change ran last');
    for (const g of got.slice(1, -1)) assert.equal(g.code, 'superseded', 'a change replaced while it waited is not applied');
  }
});

test('round 6: a change that fails does not stop the next one', WIN, async () => {
  let n = 0;
  const queue = keepPostingQueue({ root: 'C:\\X', dataDir: 'C:\\D', apply: async ({ on }) => { if (n++ === 0) throw new Error('reg'); return { applied: true, registered: on, handedOver: on }; } });
  const a = queue.submit(true); const b = queue.submit(true);
  assert.equal((await a).code, 'failed');
  assert.equal((await b).code, 'handed-over');
});

test('round 6: nothing reachable from serveKeepPosting waits on another program (sync spawns replaced by throwing fakes)', WIN, async (t) => {
  const root = mk(t); const data = mk(t); writeFileSync(path.join(root, TRAY_EXE), '');
  const real = { ...childProcess };
  const used = { sync: [], execFile: [], spawn: [] };
  let value = null;
  for (const name of ['spawnSync', 'execSync', 'execFileSync']) childProcess[name] = (...a) => { used.sync.push(name); throw new Error(`${name} on the launcher loop: ${a[0]}`); };
  childProcess.execFile = (exe, args, opts, cb) => {
    used.execFile.push({ exe, args, opts });
    if (args[0] === 'add') value = args[args.indexOf('/d') + 1];
    if (args[0] === 'delete') value = null;
    const err = args[0] === 'query' && !value ? Object.assign(new Error('not found'), { code: 1 }) : null;
    setImmediate(() => cb(err, args[0] === 'query' ? queryOut(value) : '', ''));
    return new EventEmitter();
  };
  childProcess.spawn = (exe, args, opts) => {
    used.spawn.push({ exe, args, opts });
    const c = new EventEmitter(); c.pid = 777; c.unref = () => {};
    setImmediate(() => c.emit('spawn'));
    return c;
  };
  syncBuiltinESMExports();
  t.after(() => { Object.assign(childProcess, real); syncBuiltinESMExports(); });

  const { server, child } = ipcPair();
  serveKeepPosting(child, { queue: keepPostingQueue({ root, dataDir: data }) }); // the real applyKeepPosting, regExe and tray start
  const link = keepPostingClient({ proc: server, env: { [LAUNCHER_LINK_ENV]: '1' } });
  const on = await link.apply({ on: true });
  const off = await link.apply({ on: false });
  assert.deepEqual(used.sync, [], 'no sync spawn');
  assert.equal(on.code, 'handed-over');
  assert.equal(on.registered, true);
  assert.equal(off.code, 'off');
  assert.equal(off.removed, true);
  assert.deepEqual(used.execFile.map((c) => c.args[0]), ['add', 'query', 'delete']);
  for (const c of used.execFile) {
    assert.equal(c.exe.toLowerCase(), path.join(process.env.SystemRoot, 'System32', 'reg.exe').toLowerCase(), 'reg.exe by its System32 path');
    assert.equal(c.opts.windowsHide, true);
    assert.equal(c.opts.timeout, REG_TIMEOUT_MS);
  }
  assert.equal(used.spawn.length, 1);
  assert.equal(used.spawn[0].exe, path.join(root, TRAY_EXE));
  assert.equal(used.spawn[0].opts.detached, true);
});

test('round 7: launch.mjs spawnUiServer starts each UI server process (the first and one swapped in) with the launcher-link marker and serves it from the one queue of the launcher\'s install root', WIN, async () => {
  const asked = [];
  const applied = [];
  const keepPosting = uiKeepPosting({ dataDir: 'C:\\D', installed: (repo) => { asked.push(repo); return 'C:\\Install'; }, apply: async (a) => { applied.push(a); return { applied: true, registered: true, handedOver: true }; } });
  assert.deepEqual(asked, [path.resolve(REPO)], 'installedRoot of the launcher\'s own folder');
  const spawned = [];
  for (const root of [REPO, path.join('C:\\Data', 'live', 'releases', 'ui-2')]) {
    const { server, child } = ipcPair();
    const c = spawnUiServer({ root, args: ['--x'], extraEnv: { UJWALAM_HOST_TOKEN: 't' }, keepPosting, base: { PATH: 'p' },
      spawnImpl: (exe, argv, opts) => { spawned.push({ exe, argv, opts }); return child; } });
    assert.equal(c, child, 'the UI server process is returned');
    const { exe, argv, opts } = spawned.at(-1);
    assert.equal(exe, process.execPath);
    assert.deepEqual(argv, [path.join(root, 'services', 'studio-ui', 'cli.mjs'), '--x'], 'the UI server of that folder');
    assert.equal(opts.windowsHide, true);
    assert.deepEqual(opts.stdio, ['pipe', 'pipe', 'inherit', 'ipc'], 'the parent pipe and the IPC channel');
    assert.deepEqual(opts.env, { PATH: 'p', [LAUNCHER_LINK_ENV]: '1', UJWALAM_HOST_TOKEN: 't' }, 'the base, the marker, the extras');
    // The UI server's side, with the environment it was given: its change is answered by the launcher's queue.
    const answer = await keepPostingClient({ proc: server, env: opts.env }).apply({ on: true });
    assert.equal(answer.code, 'handed-over');
  }
  assert.deepEqual(applied, [{ on: true, dataDir: 'C:\\D', root: 'C:\\Install' }, { on: true, dataDir: 'C:\\D', root: 'C:\\Install' }], 'both with the launcher\'s install root, never the release folder');
});

test('round 7: a UI server waits KEEP_POSTING_ANSWER_MS for the launcher, at least two of the longest apply (one running, then its own); REG_TIMEOUT_MS sets both', WIN, async () => {
  assert.equal(APPLY_WORST_MS, 2 * REG_TIMEOUT_MS, 'off: query, then delete');
  assert.ok(KEEP_POSTING_ANSWER_MS >= 2 * APPLY_WORST_MS);
  mock.timers.enable({ apis: ['setTimeout'] }); // a fake clock: nothing waits for real
  try {
    const silent = new EventEmitter(); silent.connected = true; silent.send = () => true; // a launcher that never answers
    let got = null;
    keepPostingClient({ proc: silent, env: { [LAUNCHER_LINK_ENV]: '1' } }).apply({ on: true }).then((r) => { got = r; });
    mock.timers.tick(KEEP_POSTING_ANSWER_MS - 1);
    await flush();
    assert.equal(got, null, 'still waiting just before the default');
    mock.timers.tick(1);
    await flush();
    assert.equal(got?.code, 'no-answer', 'no answer at the default');
  } finally { mock.timers.reset(); }
});
