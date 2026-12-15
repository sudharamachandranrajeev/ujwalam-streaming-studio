// SPDX-License-Identifier: GPL-3.0-or-later
// D540 M1 review round 6 (fifth review): "Keep posting when Ujwalam is closed" is applied by the launcher, on its event
// loop. So (1) nothing reachable from serveKeepPosting waits on another program (reg.exe with execFile, the tray with
// spawn: a sync spawn would freeze the launcher), (2) changes are applied one at a time, in order, and only the newest
// waiting one is kept, so the Run value always ends as the switch's last position even when reg.exe answers out of
// order, and (3) launch.mjs wires every UI server process to one queue with the launcher's own install root and gives
// it the launcher-link marker the UI server checks.
// node:child_process is imported only to replace its functions with fakes for one test (no process is started; the
// file is classed heavy by tools/run-tests.mjs for that import). Nothing is written to this PC's registry.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { LAUNCHER_LINK_ENV, RUN_KEY, RUN_VALUE, TRAY_EXE, applyKeepPosting, keepPostingClient, keepPostingQueue, runCommand, serveKeepPosting } from '../services/posting/monitor-autostart.mjs';
import { uiKeepPosting, uiServerEnv } from '../services/studio-ui/launch.mjs';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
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

test('round 6: the toggle\'s changes are applied one at a time; the Run value ends as the switch\'s last position, also when reg.exe answers out of order', async (t) => {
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

test('round 6: a change that fails does not stop the next one', async () => {
  let n = 0;
  const queue = keepPostingQueue({ root: 'C:\\X', dataDir: 'C:\\D', apply: async ({ on }) => { if (n++ === 0) throw new Error('reg'); return { applied: true, registered: on, handedOver: on }; } });
  const a = queue.submit(true); const b = queue.submit(true);
  assert.equal((await a).code, 'failed');
  assert.equal((await b).code, 'handed-over');
});

test('round 6: nothing reachable from serveKeepPosting waits on another program (sync spawns replaced by throwing fakes)', async (t) => {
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
    assert.equal(c.opts.timeout, 15000);
  }
  assert.equal(used.spawn.length, 1);
  assert.equal(used.spawn[0].exe, path.join(root, TRAY_EXE));
  assert.equal(used.spawn[0].opts.detached, true);
});

test('round 6: launch.mjs gives every UI server process the launcher-link marker and one queue with the launcher\'s install root', async () => {
  const asked = [];
  const applied = [];
  const queue = uiKeepPosting({ dataDir: 'C:\\D', installed: (repo) => { asked.push(repo); return 'C:\\Install'; }, apply: async (a) => { applied.push(a); return { applied: true, registered: true, handedOver: true }; } });
  assert.deepEqual(asked, [path.resolve(REPO)], 'installedRoot of the launcher\'s own folder');
  assert.equal(queue.root, 'C:\\Install');
  // Two UI server processes (the first and one swapped in): each gets uiServerEnv and is served by the same queue.
  for (const env of [uiServerEnv({ PATH: 'p' }, { UJWALAM_HOST_TOKEN: 't' }), uiServerEnv({}, {})]) {
    assert.equal(env[LAUNCHER_LINK_ENV], '1');
    const { server, child } = ipcPair();
    serveKeepPosting(child, { queue });
    assert.equal((await keepPostingClient({ proc: server, env }).apply({ on: true })).code, 'handed-over');
  }
  assert.deepEqual(applied, [{ on: true, dataDir: 'C:\\D', root: 'C:\\Install' }, { on: true, dataDir: 'C:\\D', root: 'C:\\Install' }]);
  assert.equal(uiServerEnv({ PATH: 'p' }, { X: '1' }).PATH, 'p');
  // spawnUi itself uses these two (its process spawn is not faked here; the source line is the wiring).
  const src = (await import('node:fs')).readFileSync(path.join(REPO, 'services', 'studio-ui', 'launch.mjs'), 'utf8');
  const spawnUi = src.slice(src.indexOf('const spawnUi = (root) => {'), src.indexOf('return c;', src.indexOf('const spawnUi = (root) => {')));
  assert.match(spawnUi, /env: uiServerEnv\(process\.env, \{/);
  assert.match(spawnUi, /serveKeepPosting\(c, \{ queue: keepPosting \}\)/);
  assert.match(src, /const keepPosting = uiKeepPosting\(\{ dataDir \}\);/);
});
