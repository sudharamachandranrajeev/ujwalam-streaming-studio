// SPDX-License-Identifier: GPL-3.0-or-later
// D540 M1 posting monitor (user 2026-12-15: posting keeps running when the studio is closed; one poster only): the owner
// record (pid + start time + heartbeat, never a bare pid), the stale-record takeover, the studio deferring to the monitor
// and taking over again, the hand-over files, pause/resume, the quit request, the live hold, the pass lock, the
// Settings toggle's registry step (fakes only: nothing is registered on this PC) and the status card's line.
// Light file: temp dirs, an injected clock and timers, fake pid and start-time tables; no process is started.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { PASS_LOCK_NAME, RUN_NOW_NAME, createPostChain, requestRunNow } from '../services/posting/auto-chain.mjs';
import { RUN_KEY, RUN_VALUE, TRAY_EXE, applyKeepPosting, runPointsInto } from '../services/posting/monitor-autostart.mjs';
import { BEAT_MS, FORWARD_FRESH_MS, INBOX_DIR, OWNER_NAME, STALE_MS, UNREADABLE, addAfterRun, beatOwner, claimOwner, createStartCheck, liveView, listAfterRuns, monitorOwns,
  monitorView, ownerVerdict, readOwner, readPause, requestQuit, setPause, takeQuit, writeStudioStatus } from '../services/posting/monitor-owner.mjs';
import { TICK_MS, createPostingMonitor, pruneMonitorLogs, studioOpener } from '../services/posting/monitor.mjs';
import { createPostingSwitch, passGuard } from '../services/posting/posting-switch.mjs';
import { monitorLine, postingStatus } from '../services/posting/posting-status.mjs';

const T0 = Date.parse('2026-12-15T12:00:00Z');
const tmp = [];
after(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });
const mk = () => { const d = mkdtempSync(path.join(os.tmpdir(), 'ujw-pmon-')); tmp.push(d); mkdirSync(path.join(d, 'posting'), { recursive: true }); return d; };
const ownerFile = (d) => path.join(d, 'posting', OWNER_NAME);

/** A fake process table: pid -> start time (ms). A pid not in it has ended; null start = unreadable. */
function procTable(rows = {}) {
  const t = new Map(Object.entries(rows).map(([k, v]) => [Number(k), v]));
  const pidAlive = (pid) => t.has(pid);
  const startCheck = (pid, start, slack = 5000) => {
    if (!t.has(pid) || !Number.isFinite(start)) return 'unknown';
    const s = t.get(pid);
    if (!Number.isFinite(s)) return 'unknown';
    return Math.abs(s - start) <= slack ? 'same' : 'other';
  };
  return { t, pidAlive, startCheck };
}
const clock = (t = T0) => { const c = { t, now: () => c.t }; return c; };
/** Timers the test drives: setInterval only records (the test calls tick itself). */
const fakeTimers = () => { const f = { set: 0, cleared: 0, setInterval: () => { f.set++; return f.set; }, clearInterval: () => { f.cleared++; } }; return f; };
const fakeChain = () => {
  const c = { ticks: [], afterRuns: [], stops: 0, afterRunAnswer: { packaged: 1 } };
  c.tick = async (s) => { c.ticks.push(s); return { ran: true }; };
  c.afterRun = async (runDir, s) => { c.afterRuns.push([runDir, s]); return c.afterRunAnswer; };
  c.stopTasks = () => { c.stops++; };
  c.summary = () => ({ fake: true });
  c.queue = { fake: true };
  return c;
};
const flush = () => new Promise((r) => setImmediate(r));

describe('D540 M1 owner record: alive only with a live pid, a matching start and a fresh heartbeat', () => {
  const rec = (o = {}) => ({ pid: 4242, start: T0 - 60e3, token: 'tok', since: T0, beatAt: T0, ...o });
  const verdict = (r, procs, nowMs = T0) => ownerVerdict({ raw: r === undefined ? null : JSON.stringify(r), rec: r }, { nowMs, ...procs });

  test('no record -> none; a live, same-start, fresh record -> alive', () => {
    const p = procTable({ 4242: T0 - 60e3 });
    assert.equal(verdict(undefined, p), 'none');
    assert.equal(verdict(rec(), p), 'alive');
  });
  test('the pid has ended -> stale', () => {
    assert.equal(verdict(rec(), procTable({})), 'stale');
  });
  test('the pid now belongs to a process that started at another time (reused) -> stale, even with a fresh beat', () => {
    assert.equal(verdict(rec(), procTable({ 4242: T0 - 3600e3 })), 'stale');
  });
  test('an unreadable start time with a fresh beat -> alive (only a running monitor writes the beat); old beat -> stale', () => {
    const p = procTable({ 4242: null });
    assert.equal(verdict(rec(), p), 'alive');
    assert.equal(verdict(rec(), p, T0 + STALE_MS + 1), 'stale');
  });
  test('a beat older than STALE_MS, or one far in the future (the clock moved back) -> stale', () => {
    const p = procTable({ 4242: T0 - 60e3 });
    assert.equal(verdict(rec(), p, T0 + STALE_MS), 'alive');
    assert.equal(verdict(rec(), p, T0 + STALE_MS + 1), 'stale');
    assert.equal(verdict(rec({ beatAt: T0 + STALE_MS + 1 }), p), 'stale');
  });
  test('a torn or malformed file -> stale (readOwner gives no record)', () => {
    const d = mk();
    writeFileSync(ownerFile(d), '{"pid":42');
    const o = readOwner(d);
    assert.equal(o.rec, null);
    assert.equal(ownerVerdict(o, { nowMs: T0, ...procTable({ 42: T0 }) }), 'stale');
    writeFileSync(ownerFile(d), JSON.stringify({ pid: '42', start: T0, token: 't', beatAt: T0 }));
    assert.equal(readOwner(d).rec, null);
  });
  test('createStartCheck asks the OS once per pid and start: other is kept, same for 10 minutes, unknown never', () => {
    const c = clock();
    const asked = [];
    const starts = { 7: T0, 8: T0 - 999e3 };
    const sc = createStartCheck({ procStart: (pid) => { asked.push(pid); return starts[pid] ?? null; }, nowMs: c.now });
    assert.equal(sc(7, T0 + 1000), 'same');
    assert.equal(sc(7, T0 + 1000), 'same');
    assert.equal(sc(8, T0), 'other');
    assert.equal(sc(8, T0), 'other');
    assert.equal(sc(9, T0), 'unknown');
    assert.equal(sc(9, T0), 'unknown');
    assert.deepEqual(asked, [7, 8, 9, 9]);
    c.t += 10 * 60e3;
    assert.equal(sc(7, T0 + 1000), 'same');
    assert.equal(sc(8, T0), 'other');
    assert.deepEqual(asked, [7, 8, 9, 9, 7]);
    assert.equal(sc(7, Number.NaN), 'unknown');
  });
});

describe('D540 M1 claim: one monitor at a time; a stale record is taken over', () => {
  test('the first claim writes the record; a second monitor is refused while the first is alive', () => {
    const d = mk();
    const p = procTable({ 100: T0 - 1000, 200: T0 });
    assert.deepEqual(claimOwner(d, { token: 'a', pid: 100, start: T0 - 1000, nowMs: T0, ...p }), { ok: true });
    assert.deepEqual(claimOwner(d, { token: 'b', pid: 200, start: T0, nowMs: T0 + 1000, ...p }), { ok: false, reason: 'another-monitor' });
    assert.equal(readOwner(d).rec.token, 'a');
  });
  test('a crashed monitor (pid gone) is taken over; the old one\'s heartbeat then reports it lost the record', () => {
    const d = mk();
    const p = procTable({ 100: T0 - 1000, 200: T0 });
    claimOwner(d, { token: 'a', pid: 100, start: T0 - 1000, nowMs: T0, ...p });
    p.t.delete(100);
    assert.deepEqual(claimOwner(d, { token: 'b', pid: 200, start: T0, nowMs: T0 + 5000, ...p }), { ok: true });
    assert.equal(readOwner(d).rec.token, 'b');
    assert.equal(beatOwner(d, 'a', T0 + 6000), false);
    assert.equal(beatOwner(d, 'b', T0 + 6000), true);
    assert.equal(readOwner(d).rec.beatAt, T0 + 6000);
    assert.deepEqual(readdirSync(path.join(d, 'posting')).filter((n) => n.startsWith(OWNER_NAME)), [OWNER_NAME], 'no aside or temp file left');
  });
  test('a hung monitor (live pid, no beat for STALE_MS) is taken over', () => {
    const d = mk();
    const p = procTable({ 100: T0 - 1000, 200: T0 });
    claimOwner(d, { token: 'a', pid: 100, start: T0 - 1000, nowMs: T0, ...p });
    assert.equal(claimOwner(d, { token: 'b', pid: 200, start: T0, nowMs: T0 + STALE_MS, ...p }).ok, false);
    assert.equal(claimOwner(d, { token: 'b', pid: 200, start: T0, nowMs: T0 + STALE_MS + 1, ...p }).ok, true);
  });
  test('a record whose pid was reused by another program is taken over', () => {
    const d = mk();
    const p = procTable({ 100: T0 - 1000, 200: T0 });
    claimOwner(d, { token: 'a', pid: 100, start: T0 - 1000, nowMs: T0, ...p });
    p.t.set(100, T0 + 30e3); // pid 100 ended and was reused
    assert.equal(claimOwner(d, { token: 'b', pid: 200, start: T0, nowMs: T0 + 40e3, ...p }).ok, true);
  });
});

describe('D540 M1 the studio side: defers while the monitor owns, posts itself otherwise', () => {
  function setup() {
    const d = mk(); const c = clock(); const p = procTable({ 100: T0 - 1000 });
    const chain = fakeChain(); const logs = [];
    const sw = createPostingSwitch({ chain, dataDir: d, nowMs: c.now, log: (s) => logs.push(s), owns: (t) => monitorOwns(d, { nowMs: t, ...p }) });
    return { d, c, p, chain, sw, logs };
  }
  test('no monitor: the studio\'s own chain runs every tick and takes the clip jobs', async () => {
    const { d, chain, sw } = setup();
    assert.deepEqual(await sw.tick({ sinks: [] }), { ran: true });
    await sw.afterRun(path.join(d, 'run1'), { sinks: [] });
    assert.equal(chain.ticks.length, 1);
    assert.equal(chain.afterRuns.length, 1);
    assert.equal(sw.mode(), 'studio');
    assert.equal(existsSync(path.join(d, 'posting', 'studio-outputs.json')), false, 'nothing forwarded');
  });
  test('a monitor owns: no studio pass; the status is forwarded (throttled), the clip job handed over, Stop all pauses the monitor', async () => {
    const { d, c, p, chain, sw, logs } = setup();
    claimOwner(d, { token: 'm', pid: 100, start: T0 - 1000, nowMs: T0, ...p });
    const live = { sinks: [{ id: 'yt', active: true }] };
    assert.deepEqual(await sw.tick(live), { skipped: 'monitor' });
    assert.equal(chain.ticks.length, 0);
    assert.deepEqual(JSON.parse(readFileSync(path.join(d, 'posting', 'studio-outputs.json'), 'utf8')).status, live);
    c.t += 1000;
    await sw.tick({ sinks: [] });
    assert.deepEqual(JSON.parse(readFileSync(path.join(d, 'posting', 'studio-outputs.json'), 'utf8')).status, live, 'within 2 s: not rewritten');
    c.t += 1000;
    await sw.tick({ sinks: [] });
    assert.deepEqual(JSON.parse(readFileSync(path.join(d, 'posting', 'studio-outputs.json'), 'utf8')).status, { sinks: [] });
    const runDir = path.join(d, 'run2');
    assert.deepEqual(await sw.afterRun(runDir, { sinks: [] }), { handedTo: 'monitor' });
    assert.equal(chain.afterRuns.length, 0);
    assert.deepEqual(listAfterRuns(d).map((r) => r.runDir), [runDir]);
    sw.stopTasks();
    assert.equal(chain.stops, 1);
    assert.deepEqual(readPause(d), { paused: true, by: 'studio-stop-all', atMs: c.t });
    assert.ok(logs.some((l) => l.includes('the posting monitor posts')));
  });
  test('the monitor stops beating: after STALE_MS the studio takes over and posts again', async () => {
    const { d, c, p, chain, sw, logs } = setup();
    claimOwner(d, { token: 'm', pid: 100, start: T0 - 1000, nowMs: T0, ...p });
    await sw.tick({ sinks: [] });
    assert.equal(sw.mode(), 'monitor');
    c.t = T0 + STALE_MS;
    await sw.tick({ sinks: [] });
    assert.equal(chain.ticks.length, 0, 'still within STALE_MS');
    c.t = T0 + STALE_MS + 1;
    await sw.tick({ sinks: [] });
    assert.equal(chain.ticks.length, 1);
    assert.equal(sw.mode(), 'studio');
    assert.ok(logs.at(-1).includes('the posting monitor stopped'));
  });
  test('the monitor\'s pid ended (crash): the studio takes over at once', async () => {
    const { d, p, chain, sw } = setup();
    claimOwner(d, { token: 'm', pid: 100, start: T0 - 1000, nowMs: T0, ...p });
    p.t.delete(100);
    await sw.tick({ sinks: [] });
    assert.equal(chain.ticks.length, 1);
  });
});

describe('D540 M1 the monitor: injected clock and timers', () => {
  function setup({ pause = false, on = true } = {}) {
    const d = mk(); const c = clock(); const p = procTable({ 100: T0 - 1000 }); const timers = fakeTimers();
    if (pause) setPause(d, true, 'tray', T0 - 1);
    const chains = []; const tray = []; const logs = []; const state = { on };
    const m = createPostingMonitor({ dataDir: d, nowMs: c.now, timers, tray: (l) => tray.push(l), log: (s) => logs.push(s), isOn: () => state.on,
      makeChain: () => { const ch = fakeChain(); chains.push(ch); return ch; }, token: 'mon', pid: 100, start: T0 - 1000, ...p });
    return { d, c, p, timers, chains, tray, logs, state, m };
  }
  test('start claims the record, sets one interval of TICK_MS, and the first tick runs the chain with the live view', async () => {
    const { d, timers, chains, tray, m } = setup();
    assert.deepEqual(m.start(), { started: true });
    await flush();
    assert.equal(timers.set, 1);
    assert.equal(TICK_MS, 5000);
    assert.equal(readOwner(d).rec.token, 'mon');
    assert.equal(chains.length, 1);
    assert.deepEqual(chains[0].ticks, [{ sinks: [] }], 'no studio, no host: nothing can be live');
    assert.deepEqual(tray, ['state paused=0 Ujwalam posting: on']);
  });
  test('a second monitor is not started while the first is alive', () => {
    const a = setup();
    a.m.start();
    const timers = fakeTimers();
    const b = createPostingMonitor({ dataDir: a.d, nowMs: a.c.now, timers, makeChain: fakeChain, token: 'other', pid: 200, start: T0, pidAlive: () => true, startCheck: a.p.startCheck });
    assert.deepEqual(b.start(), { started: false, reason: 'another-monitor' });
    assert.equal(timers.set, 0);
    return b.done.then((r) => assert.equal(r, 'another-monitor'));
  });
  test('the heartbeat every BEAT_MS keeps the record fresh; the studio keeps deferring', async () => {
    const { d, c, p, m } = setup();
    m.start();
    for (let i = 1; i <= 6; i++) { c.t = T0 + i * BEAT_MS; await m.tick(); }
    assert.equal(readOwner(d).rec.beatAt, T0 + 6 * BEAT_MS);
    assert.equal(monitorOwns(d, { nowMs: c.t + 1000, ...p }), true);
  });
  test('pause stops the chain and no tick runs it; resume makes a new chain; the pause survives a restart', async () => {
    const { d, c, chains, tray, m } = setup();
    m.start(); await flush();
    assert.equal(m.control('pause'), true);
    assert.equal(chains[0].stops, 1);
    assert.equal(readPause(d).paused, true);
    c.t += TICK_MS; await m.tick();
    assert.equal(chains.length, 1);
    assert.equal(chains[0].ticks.length, 1, 'not ticked while paused');
    assert.equal(tray.at(-1), 'state paused=1 Ujwalam posting: paused');
    m.control('resume');
    c.t += TICK_MS; await m.tick();
    assert.equal(chains.length, 2);
    assert.equal(chains[1].ticks.length, 1);
    assert.equal(tray.at(-1), 'state paused=0 Ujwalam posting: on');
    m.control('pause'); m.stop('test');
    const again = setup();
    setPause(again.d, true, 'tray', T0); // the file of a paused monitor
    again.m.start(); await flush();
    assert.equal(again.chains.length, 0);
    assert.equal(again.m.state().paused, true);
  });
  test('the studio\'s Stop all (pause file) is obeyed on the next tick', async () => {
    const { d, c, chains, m } = setup();
    m.start(); await flush();
    setPause(d, true, 'studio-stop-all', c.t);
    c.t += TICK_MS; await m.tick();
    assert.equal(chains[0].stops, 1);
    assert.equal(chains[0].ticks.length, 1);
  });
  test('a quit request after the start ends it and removes the record; an older leftover is ignored', async () => {
    const { d, c, timers, m } = setup();
    requestQuit(d, T0 - 1); // left from before this start
    m.start(); await flush();
    assert.equal(m.state().stopped, false);
    assert.equal(existsSync(path.join(d, 'posting', 'monitor-quit.json')), false, 'leftover removed');
    c.t += TICK_MS;
    requestQuit(d, c.t);
    await m.tick();
    assert.equal(await m.done, 'quit-requested');
    assert.equal(timers.cleared, 1);
    assert.equal(existsSync(ownerFile(d)), false);
  });
  test('the setting turned off: the next heartbeat ends the monitor', async () => {
    const { c, state, m } = setup();
    m.start(); await flush();
    state.on = false;
    c.t += TICK_MS; await m.tick();
    assert.equal(m.state().stopped, false, 'checked on the heartbeat');
    c.t = T0 + BEAT_MS; await m.tick();
    assert.equal(await m.done, 'turned-off');
  });
  test('another monitor took the record (this one hung): the next heartbeat ends this one without removing it', async () => {
    const { d, c, p, m } = setup();
    m.start(); await flush();
    p.t.set(200, T0);
    c.t = T0 + STALE_MS + 1;
    assert.equal(claimOwner(d, { token: 'new', pid: 200, start: T0, nowMs: c.t, ...p }).ok, true);
    await m.tick();
    assert.equal(await m.done, 'lost-owner');
    assert.equal(readOwner(d).rec.token, 'new');
  });
  test('quit from the tray releases the record: the studio posts again at once', async () => {
    const { d, c, p, m } = setup();
    m.start(); await flush();
    m.control('quit');
    assert.equal(await m.done, 'quit');
    assert.equal(monitorOwns(d, { nowMs: c.t, ...p }), false);
    assert.equal(m.control('pause'), false, 'no commands after the end');
  });
  test('a handed-over clip job is given to the chain once and removed; a busy answer keeps it for the next tick', async () => {
    const { d, c, chains, m } = setup();
    const run = path.join(d, 'runA');
    addAfterRun(d, run, T0);
    m.start(); await flush(); await flush();
    assert.deepEqual(chains[0].afterRuns.map((x) => x[0]), [run]);
    assert.deepEqual(listAfterRuns(d), []);
    chains[0].afterRunAnswer = { skipped: 'busy' };
    const runB = path.join(d, 'runB');
    addAfterRun(d, runB, c.t);
    c.t += TICK_MS; await m.tick(); await flush(); await flush();
    assert.deepEqual(listAfterRuns(d).map((r) => r.runDir), [runB], 'kept');
    chains[0].afterRunAnswer = { packaged: 1 };
    c.t += TICK_MS; await m.tick(); await flush(); await flush();
    assert.deepEqual(chains[0].afterRuns.map((x) => x[0]), [run, runB, runB]);
    assert.deepEqual(listAfterRuns(d), []);
  });
  test('a malformed hand-over (relative path) is refused on write and removed on read', () => {
    const d = mk();
    assert.throws(() => addAfterRun(d, 'relative\\dir', T0), /bad run folder/);
    mkdirSync(path.join(d, 'posting', INBOX_DIR), { recursive: true });
    writeFileSync(path.join(d, 'posting', INBOX_DIR, '000000000000001-x.json'), JSON.stringify({ runDir: '..\\up' }));
    assert.deepEqual(listAfterRuns(d), []);
    assert.deepEqual(readdirSync(path.join(d, 'posting', INBOX_DIR)), []);
  });
});

describe('D540 M1 live hold: the monitor never posts while a stream may be live', () => {
  const p = procTable({ 300: T0 - 600e3 });
  const host = (d, j) => writeFileSync(path.join(d, 'host.json'), typeof j === 'string' ? j : JSON.stringify(j));
  test('a fresh forward from the studio is used as it is (live sinks hold the chain)', () => {
    const d = mk();
    const live = { sinks: [{ id: 'yt', active: true }] };
    writeStudioStatus(d, live, { nowMs: T0 });
    assert.deepEqual(liveView(d, { nowMs: T0 + FORWARD_FRESH_MS, ...p }), live);
  });
  test('no studio and no host: { sinks: [] } (nothing can be live)', () => {
    assert.deepEqual(liveView(mk(), { nowMs: T0, ...p }), { sinks: [] });
  });
  test('a host runs but the forward is old or missing: unreadable (hold)', () => {
    const d = mk();
    host(d, { port: 1, pid: 300, startedAt: new Date(T0 - 600e3).toISOString(), token: null });
    assert.equal(liveView(d, { nowMs: T0, ...p }), UNREADABLE);
    writeStudioStatus(d, { sinks: [] }, { nowMs: T0 });
    assert.equal(liveView(d, { nowMs: T0 + FORWARD_FRESH_MS + 1, ...p }), UNREADABLE);
  });
  test('a torn host.json holds; a host.json of an ended or reused pid does not', () => {
    const d = mk();
    host(d, '{"port":');
    assert.equal(liveView(d, { nowMs: T0, ...p }), UNREADABLE);
    host(d, { port: 1, pid: 301, startedAt: new Date(T0).toISOString() });
    assert.deepEqual(liveView(d, { nowMs: T0, ...p }), { sinks: [] });
    host(d, { port: 1, pid: 300, startedAt: new Date(T0 - 3 * 3600e3).toISOString() });
    assert.deepEqual(liveView(d, { nowMs: T0, ...p }), { sinks: [] });
  });
  test('the monitor passes the hold to the chain and says so in the tray tooltip', async () => {
    const d = mk(); const c = clock(); const chains = []; const tray = [];
    const m = createPostingMonitor({ dataDir: d, nowMs: c.now, timers: fakeTimers(), tray: (l) => tray.push(l), makeChain: () => { const ch = fakeChain(); chains.push(ch); return ch; },
      token: 'mon', pid: 100, start: T0, pidAlive: (pid) => pid === 100 || pid === 300, startCheck: () => 'same' });
    writeStudioStatus(d, { sinks: [{ id: 'yt', active: true }] }, { nowMs: T0 });
    m.start(); await flush();
    assert.deepEqual(chains[0].ticks[0], { sinks: [{ id: 'yt', active: true }] });
    assert.equal(tray.at(-1), 'state paused=0 Ujwalam posting: waiting, a stream is live');
    host(d, { port: 1, pid: 300, startedAt: new Date(T0).toISOString() });
    c.t += FORWARD_FRESH_MS + 1; await m.tick();
    assert.equal(chains[0].ticks[1], UNREADABLE);
    assert.equal(tray.at(-1), 'state paused=0 Ujwalam posting: waiting, the stream state cannot be read');
  });
});

describe('D540 M1 pass lock: two posting processes never run a pass at once', () => {
  test('a pass in progress makes the other guard skip at once with other-sender', async () => {
    const d = mk();
    const g = passGuard(d);
    let release; const held = new Promise((r) => { release = r; });
    const first = g(async () => { await held; return 'first'; });
    await flush();
    assert.equal(existsSync(path.join(d, 'posting', PASS_LOCK_NAME)), true);
    assert.deepEqual(await g(async () => 'second'), { skipped: 'other-sender' });
    release();
    assert.equal(await first, 'first');
    assert.equal(existsSync(path.join(d, 'posting', PASS_LOCK_NAME)), false);
    assert.equal(await g(async () => 'third'), 'third');
  });
  test('a lock held by another live process: other-sender', async () => {
    const d = mk();
    writeFileSync(path.join(d, 'posting', PASS_LOCK_NAME), JSON.stringify({ pid: process.ppid, start: 0, token: 'other', at: T0 }));
    assert.deepEqual(await passGuard(d)(async () => 'ran'), { skipped: 'other-sender' });
  });
  test('Schedule now / Run auto-post now taken on a refused pass is kept for the next tick', async () => {
    const d = mk();
    writeFileSync(path.join(d, 'flags.local.json'), JSON.stringify({ flags: {} }));
    const chain = createPostChain({ dataDir: d, now: () => T0, scanFolder: false, tickEveryMs: 10 * 60e3, passGuard: async () => ({ skipped: 'other-sender' }) });
    requestRunNow(d, T0, { fill: true });
    assert.deepEqual(await chain.tick({ sinks: [] }), { skipped: 'other-sender' });
    const kept = JSON.parse(readFileSync(path.join(d, 'posting', RUN_NOW_NAME), 'utf8'));
    assert.equal(kept.fill, true);
  });
});

describe('D540 M1 the Settings toggle on an installed copy (fake registry and start: nothing is written on this PC)', () => {
  const root = path.join('C:\\', 'X', 'Ujwalam');
  const fakeReg = (queryOut = '') => { const calls = []; return { calls, reg: (a) => { calls.push(a); return a[0] === 'query' ? { status: queryOut ? 0 : 1, stdout: queryOut } : { status: 0, stdout: '' }; } }; };
  test('a checkout (no install root) is never registered', () => {
    const r = fakeReg();
    assert.deepEqual(applyKeepPosting({ on: true, root: null, reg: r.reg, start: () => { throw new Error('no'); } }), { applied: false, why: 'not-installed' });
    assert.deepEqual(r.calls, []);
  });
  test('on: the Run value points at the tray program, which is started', () => {
    const r = fakeReg(); const started = [];
    const out = applyKeepPosting({ on: true, root, reg: r.reg, start: (e) => started.push(e), exists: () => true });
    assert.deepEqual(out, { applied: true, registered: true, started: true });
    assert.deepEqual(r.calls, [['add', RUN_KEY, '/v', RUN_VALUE, '/t', 'REG_SZ', '/d', `"${path.join(root, TRAY_EXE)}"`, '/f']]);
    assert.deepEqual(started, [path.join(root, TRAY_EXE)]);
  });
  test('off: the value is removed only when it starts this copy; the running monitor is asked to quit', () => {
    const d = mk();
    const mine = fakeReg(`\r\nHKEY_CURRENT_USER\\${RUN_KEY.slice(5)}\r\n    Ujwalam posting    REG_SZ    "${path.join(root, TRAY_EXE)}"\r\n`);
    assert.deepEqual(applyKeepPosting({ on: false, dataDir: d, root, reg: mine.reg, nowMs: T0 }), { applied: true, registered: false, removed: true });
    assert.deepEqual(mine.calls.map((c) => c[0]), ['query', 'delete']);
    assert.equal(takeQuit(d, T0), true);
    const other = fakeReg(`    Ujwalam posting    REG_SZ    "D:\\Elsewhere\\${TRAY_EXE}"\r\n`);
    assert.equal(applyKeepPosting({ on: false, root, reg: other.reg, nowMs: T0 }).removed, false);
    assert.deepEqual(other.calls.map((c) => c[0]), ['query']);
    assert.equal(runPointsInto('nothing', root), false);
  });
});

describe('D540 M1 the status card line and the tray helpers', () => {
  test('monitorLine: on, paused, not running, setting off', () => {
    assert.match(monitorLine({ on: true, running: true, paused: false }), /^Posting monitor: on\./);
    assert.match(monitorLine({ on: true, running: true, paused: true }), /Resume posting/);
    assert.match(monitorLine({ on: true, running: false, paused: false }), /only while Ujwalam is open/);
    assert.match(monitorLine({ on: false, running: false, paused: false }), /^Keep posting when Ujwalam is closed is off/);
  });
  test('postingStatus: the monitor fields; the closed line is dropped when the monitor ran through the close', () => {
    const d = mk();
    mkdirSync(path.join(d, 'logs'), { recursive: true });
    writeFileSync(path.join(d, 'logs', 'studio-exits.jsonl'), `${JSON.stringify({ at: new Date(T0 - 5 * 3600e3).toISOString() })}\n`);
    const base = { nowMs: T0, timeZone: 'UTC', startedAt: T0 - 60e3 };
    const off = postingStatus(d, { ...base, monitorView: () => ({ running: false, paused: false, since: null }) });
    assert.deepEqual(off.monitor, { on: true, running: false, paused: false });
    assert.match(off.closedText, /^Posting pauses while Ujwalam is closed/);
    const ran = postingStatus(d, { ...base, monitorView: () => ({ running: true, paused: false, since: T0 - 9 * 3600e3 }) });
    assert.deepEqual(ran.monitor, { on: true, running: true, paused: false });
    assert.equal(ran.closedText, '');
    assert.equal(postingStatus(d, { ...base, monitorView: () => ({ running: true, paused: false, since: T0 - 3600e3 }) }).closedText, off.closedText, 'started after the close: the line stays');
    const v = monitorView(d, { nowMs: T0, pidAlive: () => false, startCheck: () => 'unknown' });
    assert.deepEqual(v, { running: false, paused: false, since: null });
  });
  test('Open dashboard: says the studio is open, else starts ujwalam-start.exe of the install root (fake spawn)', () => {
    const d = mk(); const spawned = [];
    const spawnImpl = (exe, args, o) => { spawned.push([exe, o.windowsHide, o.detached]); return { unref() {} }; };
    const root = mk(); writeFileSync(path.join(root, 'ujwalam-start.exe'), '');
    const open = studioOpener({ root, dataDir: d, nowMs: () => T0, spawnImpl, pidAlive: () => false, startCheck: () => 'unknown' });
    assert.equal(open(), null);
    assert.deepEqual(spawned, [[path.join(root, 'ujwalam-start.exe'), true, true]]);
    writeStudioStatus(d, { sinks: [] }, { nowMs: T0 });
    assert.equal(open(), 'Ujwalam is already open.');
    assert.equal(studioOpener({ root: null, dataDir: mk(), nowMs: () => T0, spawnImpl, pidAlive: () => false })(), 'Open Ujwalam from the Start menu.');
    assert.equal(spawned.length, 1);
  });
  test('pruneMonitorLogs keeps the newest five', () => {
    const d = mk();
    for (let i = 1; i <= 7; i++) writeFileSync(path.join(d, `posting-monitor-2026-12-0${i}T10-00-00-p1.log`), '');
    writeFileSync(path.join(d, 'other.log'), '');
    assert.deepEqual(pruneMonitorLogs(d, 5), ['posting-monitor-2026-12-01T10-00-00-p1.log', 'posting-monitor-2026-12-02T10-00-00-p1.log']);
    assert.deepEqual(readdirSync(d).filter((n) => n.endsWith('.log')).length, 6, 'five monitor logs and the other log');
  });
});
