// SPDX-License-Identifier: GPL-3.0-or-later
// D540 M1 posting monitor (user 2026-12-15: posting keeps running when the studio is closed; one poster only): the owner
// record (pid + start time + heartbeat, never a bare pid), the stale-record takeover, the studio deferring to the monitor
// and taking over again, the hand-over files, pause/resume, the quit request, the live hold, the pass lock, the
// Settings toggle's registry step (fakes only: nothing is registered on this PC) and the status card's line.
// Review 2026-12-15 (fix first, 12 items): status in both modes and the hand-over halt, the one-way host start check, other
// installed hosts (the tray's process scan), the lock's dead holder by pid + start, the stop that waits for the pass,
// the heartbeat on a clock that never goes back and the re-claim after a gap, the conditional heartbeat write, the quit
// request only while the setting is off, and hand-overs only from the clips root.
// Re-review (round 3): one-way start checks (a slow Node start is never a dead owner or lock holder), every other
// ujwalam-host.exe holds except a repo checkout's, the host's start time from the tray's scan (no PowerShell per tick;
// an unreadable start asked again only after 60 s), and the toggle reports started only when the tray's hand-over says so.
// Third review (round 4): a checkout is proven only by the repo build layout, .git and package.json with no install
// above; the scan line carries the tray's own time; the toggle says "handed over"; the tree kill spares the tray
// (kill-tree.test.mjs).
// Light file: temp dirs, an injected clock and timers, fake pid and start-time tables, a fake spawn; no process is
// started (the real tray outliving the launcher's tree kill: posting-monitor-detach.test.mjs, heavy).
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { PASS_LOCK_NAME, RUN_NOW_NAME, createPostChain, requestRunNow, withScheduleLock } from '../services/posting/auto-chain.mjs';
import { EventEmitter } from 'node:events';
import { KEEP_POSTING_MSG, LAUNCHER_LINK_ENV, RUN_KEY, RUN_VALUE, TRAY_EXE, applyKeepPosting, keepPostingClient, keepPostingQueue, keepPostingWhy, runPointsInto, serveKeepPosting } from '../services/posting/monitor-autostart.mjs';
import { startTrayDetached, trayEnv } from '../services/posting/start-detached.mjs';
import { BEAT_MS, FORWARD_FRESH_MS, INBOX_DIR, NO_START_CHECK, OTHER_HOST, OWNER_NAME, STALE_MS, UNKNOWN_TTL_MS, UNREADABLE, addAfterRun, beatOwner, claimOwner, createCheckoutTest, createStartCheck, hostState, liveView, listAfterRuns, monitorOwns,
  monitorView, otherHosts, ownerVerdict, parseHostsLine, readOwner, readPause, requestQuit, runsRootOf, setPause, takeQuit, writeStudioStatus } from '../services/posting/monitor-owner.mjs';
import { HOSTS_FRESH_MS, REFUSED_NOTICE_MS, STOP_WAIT_MS, TICK_MS, createPostingMonitor, pruneMonitorLogs, studioOpener } from '../services/posting/monitor.mjs';
import { createPostingSwitch, passGuard } from '../services/posting/posting-switch.mjs';
import { monitorLine, postingStatus } from '../services/posting/posting-status.mjs';

const T0 = Date.parse('2026-12-15T12:00:00Z');
const tmp = [];
after(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });
const mk = () => { const d = mkdtempSync(path.join(os.tmpdir(), 'ujw-pmon-')); tmp.push(d); mkdirSync(path.join(d, 'posting'), { recursive: true }); return d; };
/** A clip job's run folder in d's clips root (hand-overs are only taken from there). */
const runIn = (d, name) => { const r = path.join(runsRootOf(d), name); mkdirSync(r, { recursive: true }); return r; };
const ownerFile = (d) => path.join(d, 'posting', OWNER_NAME);

/** A fake process table: pid -> start time (ms). A pid not in it has ended; null start = unreadable. */
function procTable(rows = {}) {
  const t = new Map(Object.entries(rows).map(([k, v]) => [Number(k), v]));
  const pidAlive = (pid) => t.has(pid);
  const startCheck = (pid, start, slack = 5000) => {
    if (!t.has(pid) || !Number.isFinite(start)) return 'unknown';
    const s = t.get(pid);
    if (!Number.isFinite(s)) return 'unknown';
    return s - start > slack ? 'other' : 'same';
  };
  return { t, pidAlive, startCheck };
}
/** A wall clock (t) and a clock that never goes back (m), moved by the test. */
const clock = (t = T0) => { const c = { t, m: 0, now: () => c.t, mono: () => c.m, add: (ms) => { c.t += ms; c.m += ms; } }; return c; };
/** Timers the test drives: setInterval only records (the test calls tick itself); setTimeout keeps its callback for fire(). */
const fakeTimers = () => {
  const f = { set: 0, cleared: 0, timeouts: [], setInterval: () => { f.set++; return f.set; }, clearInterval: () => { f.cleared++; },
    setTimeout: (fn, ms) => { f.timeouts.push({ fn, ms, live: true }); return f.timeouts.length; }, clearTimeout: (id) => { if (f.timeouts[id - 1]) f.timeouts[id - 1].live = false; },
    fire: () => { for (const x of f.timeouts) if (x.live) { x.live = false; x.fn(); } } };
  return f;
};
const fakeChain = () => {
  const c = { ticks: [], afterRuns: [], observed: [], pauses: [], stops: 0, afterRunAnswer: { packaged: 1 }, tickAnswer: () => ({ ran: true }) };
  c.tick = async (s) => { c.ticks.push(s); return c.tickAnswer(s); };
  c.afterRun = async (runDir, s) => { c.afterRuns.push([runDir, s]); return c.afterRunAnswer; };
  c.observe = (s) => { c.observed.push(s); };
  c.pausePasses = (on) => { c.pauses.push(on); };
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
  test('the pid now belongs to a process created after the recorded start (reused) -> stale, even with a fresh beat', () => {
    assert.equal(verdict(rec(), procTable({ 4242: T0 - 30e3 })), 'stale');
  });
  test('round 3: a slow Node start (OS start well before the recorded timeOrigin) is the same process -> alive', () => {
    assert.equal(verdict(rec(), procTable({ 4242: T0 - 60e3 - 30e3 })), 'alive');
    assert.equal(verdict(rec(), procTable({ 4242: T0 - 60e3 - 3600e3 })), 'alive');
    const real = createStartCheck({ procStart: () => T0 - 60e3 - 30e3, nowMs: () => T0 });
    assert.equal(verdict(rec(), { pidAlive: () => true, startCheck: real }), 'alive', 'the real start check too');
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
  test('createStartCheck asks the OS once per pid and start: other is kept, same for 10 minutes, unknown for 60 s', () => {
    const c = clock();
    const asked = [];
    const starts = { 7: T0, 8: T0 + 999e3 };
    const sc = createStartCheck({ procStart: (pid) => { asked.push(pid); return starts[pid] ?? null; }, nowMs: c.now });
    assert.equal(sc(7, T0 + 1000), 'same');
    assert.equal(sc(7, T0 + 1000), 'same');
    assert.equal(sc(8, T0), 'other');
    assert.equal(sc(8, T0), 'other');
    assert.equal(sc(9, T0), 'unknown');
    assert.equal(sc(9, T0), 'unknown');
    assert.deepEqual(asked, [7, 8, 9]);
    c.t += UNKNOWN_TTL_MS - 1;
    assert.equal(sc(9, T0), 'unknown');
    assert.deepEqual(asked, [7, 8, 9], 'unknown is kept for UNKNOWN_TTL_MS');
    c.t += 1;
    assert.equal(sc(9, T0), 'unknown');
    assert.deepEqual(asked, [7, 8, 9, 9]);
    c.t = T0 + 10 * 60e3;
    assert.equal(sc(7, T0 + 1000), 'same');
    assert.equal(sc(8, T0), 'other');
    assert.deepEqual(asked, [7, 8, 9, 9, 7]);
    assert.equal(sc(7, Number.NaN), 'unknown');
  });
});

describe('D540 M1 review 7: the heartbeat write is conditional', () => {
  test('a torn or missing record is a retry, never a loss; only another token is a loss; the write keeps the record whole', () => {
    const d = mk(); const p = procTable({ 100: T0 });
    assert.equal(claimOwner(d, { token: 'a', pid: 100, start: T0, nowMs: T0, ...p }).ok, true);
    writeFileSync(ownerFile(d), '{"pid":10');
    assert.equal(beatOwner(d, 'a', T0 + 1000), 'retry');
    assert.equal(readFileSync(ownerFile(d), 'utf8'), '{"pid":10', 'a torn record is not overwritten by a beat');
    rmSync(ownerFile(d));
    assert.equal(beatOwner(d, 'a', T0 + 1000), 'retry');
    assert.equal(existsSync(ownerFile(d)), false, 'a missing record is not written back by a beat');
    assert.equal(claimOwner(d, { token: 'a', pid: 100, start: T0, nowMs: T0 + 1500, ...p }).ok, true);
    assert.equal(beatOwner(d, 'a', T0 + 2000), 'ok');
    assert.equal(readOwner(d).rec.beatAt, T0 + 2000);
    assert.deepEqual(readdirSync(path.join(d, 'posting')).filter((n) => n.includes('.tmp')), [], 'no temp file left');
  });
  test('the studio side never asks Windows for a start time (NO_START_CHECK): a live pid and a fresh beat own', () => {
    const d = mk(); const p = procTable({ 4242: T0 });
    claimOwner(d, { token: 'm', pid: 4242, start: T0, nowMs: T0, ...p });
    assert.equal(NO_START_CHECK(4242, T0), 'unknown');
    assert.equal(monitorOwns(d, { nowMs: T0 + 1000, pidAlive: p.pidAlive }), true);
    assert.equal(monitorOwns(d, { nowMs: T0 + STALE_MS + 1, pidAlive: p.pidAlive }), false, 'an old beat does not');
    assert.equal(monitorOwns(d, { nowMs: T0 + 1000, pidAlive: () => false }), false, 'an ended pid does not');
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
    assert.equal(beatOwner(d, 'a', T0 + 6000), 'lost');
    assert.equal(beatOwner(d, 'b', T0 + 6000), 'ok');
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
    await sw.afterRun(runIn(d, 'run1'), { sinks: [] });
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
    const runDir = runIn(d, 'run2');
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
  test('review 1: the monitor takes over during a studio pass: the pass is told to stop, and each status still reaches the chain', async () => {
    const { d, p, chain, sw } = setup();
    let release; const held = new Promise((r) => { release = r; });
    chain.tickAnswer = () => held.then(() => ({ ran: true }));
    const pass = sw.tick({ sinks: [] }); // a studio pass, still running
    await flush();
    assert.deepEqual(chain.pauses, [false]);
    claimOwner(d, { token: 'm', pid: 100, start: T0 - 1000, nowMs: T0, ...p });
    const live = { sinks: [{ id: 'yt', active: true }] };
    assert.deepEqual(await sw.tick(live), { skipped: 'monitor' });
    assert.deepEqual(chain.pauses, [false, true], 'the pass in progress stops at its next step');
    assert.deepEqual(chain.observed, [live], 'the pass still ending sees the stream that went live');
    await sw.afterRun(runIn(d, 'run3'), { sinks: [] });
    assert.deepEqual(chain.observed.at(-1), { sinks: [] });
    release();
    assert.deepEqual(await pass, { ran: true });
    assert.equal(chain.ticks.length, 1, 'no new studio pass');
    p.t.delete(100); // the monitor ended: the studio posts again
    await sw.tick({ sinks: [] });
    assert.deepEqual(chain.pauses, [false, true, false]);
    assert.equal(chain.ticks.length, 2);
  });
  test('review 1: on the real chain, pausePasses stops a pass at its next step and lets it run again after', async () => {
    const d = mk();
    writeFileSync(path.join(d, 'flags.local.json'), JSON.stringify({ flags: { posting: true, 'auto-post': true } }));
    let reads = 0;
    const chain = createPostChain({ dataDir: d, now: () => T0, scanFolder: false, tickEveryMs: 0, rulesSource: { get: () => { reads++; return { rules: [] }; } } });
    chain.pausePasses(true);
    chain.observe({ sinks: [] });
    assert.deepEqual(await chain.tick({ sinks: [] }), { skipped: 'stopped' });
    assert.equal(reads, 0, 'nothing of the pass ran');
    chain.pausePasses(false);
    assert.deepEqual(await chain.tick({ sinks: [] }), { skipped: 'no-rules' });
    assert.equal(reads, 1);
  });
  test('the switch refuses a chain without observe and pausePasses', () => {
    assert.throws(() => createPostingSwitch({ chain: { tick() {}, afterRun() {}, stopTasks() {} }, dataDir: mk() }), /observe and pausePasses/);
  });
});

describe('D540 M1 the monitor: injected clock and timers', () => {
  function setup({ pause = false, on = true, tickAnswer = null } = {}) {
    const d = mk(); const c = clock(); const p = procTable({ 100: T0 - 1000 }); const timers = fakeTimers();
    if (pause) setPause(d, true, 'tray', T0 - 1);
    const chains = []; const tray = []; const logs = []; const state = { on };
    const m = createPostingMonitor({ dataDir: d, nowMs: c.now, mono: c.mono, timers, tray: (l) => tray.push(l), log: (s) => logs.push(s), isOn: () => state.on,
      makeChain: () => { const ch = fakeChain(); if (tickAnswer) ch.tickAnswer = tickAnswer; chains.push(ch); return ch; }, token: 'mon', pid: 100, start: T0 - 1000, ...p });
    m.control(`hosts @${c.t}`); // the tray's scan: no host runs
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
    for (let i = 1; i <= 6; i++) { c.t = T0 + i * BEAT_MS; c.m = i * BEAT_MS; m.control(`hosts @${c.t}`); await m.tick(); }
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
  test('a quit request after the start ends it (the setting is off) and removes the record; an older leftover is ignored', async () => {
    const { d, c, timers, state, m } = setup();
    requestQuit(d, T0 - 1); // left from before this start
    m.start(); await flush();
    assert.equal(m.state().stopped, false);
    assert.equal(existsSync(path.join(d, 'posting', 'monitor-quit.json')), false, 'leftover removed');
    c.add(TICK_MS);
    requestQuit(d, c.t);
    state.on = false;
    await m.tick();
    assert.equal(await m.done, 'quit-requested');
    assert.equal(timers.cleared, 1);
    assert.equal(existsSync(ownerFile(d)), false);
  });
  test('review 11: a quit request while the setting is on again (a quick off-on) is dropped, not obeyed', async () => {
    const { d, c, m } = setup();
    m.start(); await flush();
    c.add(TICK_MS);
    requestQuit(d, c.t);
    await m.tick();
    assert.equal(m.state().stopped, false);
    assert.equal(existsSync(path.join(d, 'posting', 'monitor-quit.json')), false, 'taken and dropped');
  });
  test('the setting turned off: the next heartbeat ends the monitor', async () => {
    const { c, state, m } = setup();
    m.start(); await flush();
    state.on = false;
    c.add(TICK_MS); await m.tick();
    assert.equal(m.state().stopped, false, 'checked on the heartbeat');
    c.t = T0 + BEAT_MS; c.m = BEAT_MS; await m.tick();
    assert.equal(await m.done, 'turned-off');
  });
  test('another monitor took the record (this one hung): the next heartbeat ends this one without removing it', async () => {
    const { d, c, p, m } = setup();
    m.start(); await flush();
    p.t.set(200, T0);
    c.t = T0 + STALE_MS + 1; c.m = BEAT_MS; // this one was held up: its own clock saw one beat interval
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
    const run = runIn(d, 'runA');
    addAfterRun(d, run, T0);
    m.start(); await flush(); await flush();
    assert.deepEqual(chains[0].afterRuns.map((x) => x[0]), [run]);
    assert.deepEqual(listAfterRuns(d), []);
    chains[0].afterRunAnswer = { skipped: 'busy' };
    const runB = runIn(d, 'runB');
    addAfterRun(d, runB, c.t);
    c.add(TICK_MS); await m.tick(); await flush(); await flush();
    assert.deepEqual(listAfterRuns(d).map((r) => r.runDir), [runB], 'kept');
    chains[0].afterRunAnswer = { packaged: 1 };
    c.add(TICK_MS); await m.tick(); await flush(); await flush();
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
  test('review 12: a hand-over outside the clips root (or through .. out of it, or missing) is refused and removed', () => {
    const d = mk();
    const inside = runIn(d, 'ok-run');
    const outside = path.join(d, 'elsewhere'); mkdirSync(outside);
    assert.throws(() => addAfterRun(d, outside, T0), /bad run folder/);
    assert.throws(() => addAfterRun(d, path.join(runsRootOf(d), '..', '..', 'elsewhere'), T0), /bad run folder/);
    assert.throws(() => addAfterRun(d, path.join(runsRootOf(d), 'no-such-run'), T0), /bad run folder/);
    assert.throws(() => addAfterRun(d, runsRootOf(d), T0), /bad run folder/, 'the root itself is not a run');
    mkdirSync(path.join(d, 'posting', INBOX_DIR), { recursive: true });
    writeFileSync(path.join(d, 'posting', INBOX_DIR, '000000000000001-a.json'), JSON.stringify({ runDir: outside }));
    writeFileSync(path.join(d, 'posting', INBOX_DIR, '000000000000002-b.json'), JSON.stringify({ runDir: inside }));
    assert.deepEqual(listAfterRuns(d).map((r) => r.runDir), [inside]);
    assert.deepEqual(readdirSync(path.join(d, 'posting', INBOX_DIR)), ['000000000000002-b.json']);
  });
});

describe('D540 M1 review: the monitor\'s stop, heartbeat clock and refused-lock notice', () => {
  function setup({ tickAnswer = null } = {}) {
    const d = mk(); const c = clock(); const p = procTable({ 100: T0 - 1000 }); const timers = fakeTimers();
    const chains = []; const tray = []; const logs = [];
    const m = createPostingMonitor({ dataDir: d, nowMs: c.now, mono: c.mono, timers, tray: (l) => tray.push(l), log: (s) => logs.push(s),
      makeChain: () => { const ch = fakeChain(); if (tickAnswer) ch.tickAnswer = tickAnswer; chains.push(ch); return ch; }, token: 'mon', pid: 100, start: T0 - 1000, ...p });
    m.control(`hosts @${c.t}`);
    const next = async (ms) => { c.add(ms); m.control(`hosts @${c.t}`); await m.tick(); await flush(); };
    return { d, c, p, timers, chains, tray, logs, m, next };
  }
  test('review 4: a stop tells the pass in progress to stop and waits for it before the record goes', async () => {
    let release; const held = new Promise((r) => { release = r; });
    const { d, timers, chains, logs, m } = setup({ tickAnswer: () => held.then(() => ({ ran: true })) });
    m.start(); await flush();
    assert.equal(m.state().passes, 1);
    assert.equal(m.control('quit'), true);
    await flush();
    assert.equal(chains[0].stops, 1, 'the pass is told to stop');
    assert.equal(existsSync(ownerFile(d)), true, 'the record stays while the pass runs (the studio does not start a second pass)');
    assert.equal(timers.timeouts[0].ms, STOP_WAIT_MS);
    release();
    assert.equal(await m.done, 'quit');
    assert.equal(existsSync(ownerFile(d)), false);
    assert.equal(timers.timeouts.filter((x) => x.live).length, 0, 'the wait limit was cleared');
    assert.equal(logs.some((l) => l.includes('did not stop within')), false);
  });
  test('review 4: a pass that does not stop is waited for STOP_WAIT_MS, then the monitor ends anyway', async () => {
    const { d, timers, logs, m } = setup({ tickAnswer: () => new Promise(() => {}) });
    m.start(); await flush();
    m.control('quit'); await flush();
    assert.equal(existsSync(ownerFile(d)), true);
    timers.fire(); // STOP_WAIT_MS later
    assert.equal(await m.done, 'quit');
    assert.equal(existsSync(ownerFile(d)), false);
    assert.ok(logs.some((l) => l.includes(`did not stop within ${STOP_WAIT_MS / 1000} s`)));
  });
  test('review 4: the pass lock refused for REFUSED_NOTICE_MS: one notice, a tooltip; a real pass clears it', async () => {
    const { chains, tray, m, next } = setup({ tickAnswer: () => ({ skipped: 'other-sender' }) });
    const notices = () => tray.filter((l) => l.startsWith('notice ')).length;
    m.start(); await flush();
    await next(REFUSED_NOTICE_MS - 1);
    assert.equal(notices(), 0);
    await next(1);
    assert.equal(notices(), 1);
    assert.equal(m.state().refused, true);
    await next(TICK_MS);
    assert.equal(notices(), 1, 'said once');
    assert.equal(tray.at(-1), 'state paused=0 Ujwalam posting: waiting, another Ujwalam holds the posting lock');
    chains[0].tickAnswer = () => ({ ran: true });
    await next(TICK_MS);
    assert.equal(m.state().refused, false);
    await next(TICK_MS);
    assert.equal(tray.at(-1), 'state paused=0 Ujwalam posting: on');
  });
  test('review 6: the wall clock moved back an hour: the heartbeat goes on by the clock that never goes back', async () => {
    const { d, c, chains, m } = setup();
    m.start(); await flush();
    c.t -= 3600e3; c.m += BEAT_MS; m.control(`hosts @${c.t}`);
    await m.tick(); await flush();
    assert.equal(readOwner(d).rec.beatAt, c.t, 'the beat is written with the wall clock of now');
    assert.equal(m.state().stopped, false);
    assert.equal(chains[0].ticks.length, 2);
    assert.equal(monitorOwns(d, { nowMs: c.t + 1000, pidAlive: () => true }), true, 'the studio keeps deferring');
  });
  test('review 6: a gap longer than STALE_MS (sleep): the record is claimed again before the chain runs, or the monitor stops when another owns it', async () => {
    const { d, c, p, chains, logs, m, next } = setup();
    m.start(); await flush();
    rmSync(ownerFile(d)); // gone while this one slept
    await next(STALE_MS + 1);
    assert.equal(readOwner(d).rec.token, 'mon');
    assert.ok(logs.some((l) => l.includes('claimed again after a gap')));
    assert.equal(chains[0].ticks.length, 2);
    // asleep again; meanwhile another monitor (alive) took the stale record
    p.t.set(200, T0);
    c.add(STALE_MS + 1);
    assert.equal(claimOwner(d, { token: 'new', pid: 200, start: T0, nowMs: c.t, ...p }).ok, true);
    m.control(`hosts @${c.t}`); await m.tick();
    assert.equal(await m.done, 'lost-owner');
    assert.equal(chains[0].ticks.length, 2, 'the chain did not run after the gap');
    assert.equal(readOwner(d).rec.token, 'new', 'the other monitor\'s record is kept');
  });
  test('review 7: a torn record without a gap: the monitor goes on (the beat is tried again)', async () => {
    const { d, m, next } = setup();
    m.start(); await flush();
    writeFileSync(ownerFile(d), '{"pid":10');
    await next(BEAT_MS);
    assert.equal(m.state().stopped, false);
  });
});

describe('D540 M1 live hold: the monitor never posts while a stream may be live', () => {
  const p = procTable({ 300: T0 - 600e3 });
  const host = (d, j) => writeFileSync(path.join(d, 'host.json'), typeof j === 'string' ? j : JSON.stringify(j));
  const inst = path.join('C:\\', 'Apps', 'Ujwalam', 'program', 'bin', 'ujwalam-host.exe');
  const h300 = { pid: 300, start: T0 - 600e3, exe: inst }; // this data folder's own host, as the tray's scan lists it
  const noCheckout = () => false;
  test('a fresh forward from the studio is used as it is (live sinks hold the chain)', () => {
    const d = mk();
    const live = { sinks: [{ id: 'yt', active: true }] };
    writeStudioStatus(d, live, { nowMs: T0 });
    assert.deepEqual(liveView(d, { nowMs: T0 + FORWARD_FRESH_MS, hosts: [], ...p }), live);
  });
  test('no studio and no host: { sinks: [] } (nothing can be live)', () => {
    assert.deepEqual(liveView(mk(), { nowMs: T0, hosts: [], ...p }), { sinks: [] });
  });
  test('a host runs but the forward is old or missing: unreadable (hold)', () => {
    const d = mk();
    host(d, { port: 1, pid: 300, startedAt: new Date(T0 - 600e3).toISOString(), token: null });
    assert.equal(liveView(d, { nowMs: T0, hosts: [h300], hostsAtMs: T0, isCheckout: noCheckout, ...p }), UNREADABLE);
    writeStudioStatus(d, { sinks: [] }, { nowMs: T0 });
    assert.equal(liveView(d, { nowMs: T0 + FORWARD_FRESH_MS + 1, hosts: [h300], hostsAtMs: T0, isCheckout: noCheckout, ...p }), UNREADABLE);
  });
  test('a torn host.json holds; a host.json of an ended or reused pid does not', () => {
    const d = mk();
    host(d, '{"port":');
    assert.equal(liveView(d, { nowMs: T0, hosts: [], ...p }), UNREADABLE);
    host(d, { port: 1, pid: 301, startedAt: new Date(T0).toISOString() });
    assert.deepEqual(liveView(d, { nowMs: T0, hosts: [], ...p }), { sinks: [] });
    host(d, { port: 1, pid: 300, startedAt: new Date(T0 - 900e3).toISOString() }); // pid 300 is no host now (the scan)
    assert.deepEqual(liveView(d, { nowMs: T0, hosts: [], hostsAtMs: T0, ...p }), { sinks: [] });
  });
  test('round 3: the host\'s start time comes from the tray\'s scan; no start check (PowerShell) is asked', () => {
    const d = mk();
    const ask = () => { throw new Error('liveView must not ask for a start time'); };
    writeStudioStatus(d, { sinks: [] }, { nowMs: T0 });
    host(d, { port: 1, pid: 300, startedAt: new Date(T0 - 600e3 + 30e3).toISOString() }); // written 30 s after the start
    assert.deepEqual(liveView(d, { nowMs: T0, hosts: [h300], hostsAtMs: T0, isCheckout: noCheckout, ...p, startCheck: ask }), { sinks: [] }, 'own host: the forward counts');
    host(d, { port: 1, pid: 300, startedAt: new Date(T0 - 600e3 - 60e3).toISOString() }); // the scan's pid 300 started after it: reused
    const reused = liveView(d, { nowMs: T0 + FORWARD_FRESH_MS + 1, hosts: [h300], hostsAtMs: T0, isCheckout: noCheckout, ...p, startCheck: ask });
    assert.equal(reused, OTHER_HOST, 'pid 300 is another ujwalam-host.exe now: it holds as another host');
    assert.equal(liveView(d, { nowMs: T0 + FORWARD_FRESH_MS + 1, hosts: [{ pid: 300, start: null, exe: inst }], hostsAtMs: T0, isCheckout: noCheckout, ...p, startCheck: ask }), UNREADABLE, 'no start in the scan: own host, no forward: hold');
    assert.equal(liveView(d, { nowMs: T0 + FORWARD_FRESH_MS + 1, hosts: [], hostsAtMs: T0 - 600e3 - 90e3, ...p, startCheck: ask }), UNREADABLE, 'a scan older than host.json: hold');
    assert.equal(liveView(d, { nowMs: T0 + FORWARD_FRESH_MS + 1, hosts: [], hostsAtMs: T0 - 600e3 - 60e3 + 5000, ...p, startCheck: ask }), UNREADABLE, 'a scan that arrived within 5 s of the host\'s start: hold');
    assert.deepEqual(liveView(d, { nowMs: T0 + FORWARD_FRESH_MS + 1, hosts: [], hostsAtMs: T0 - 600e3 - 60e3 + 5001, ...p, startCheck: ask }), { sinks: [] }, 'a later scan without it: the pid is no host');
  });
  test('review 10: the host start check is one-way: a host.json written long after the start (slow start-up) still holds', () => {
    const d = mk();
    host(d, { port: 1, pid: 300, startedAt: new Date(T0 - 600e3 + 10 * 60e3).toISOString() }); // written 10 min after the start
    assert.equal(hostState(d, p), 'running');
    assert.equal(liveView(d, { nowMs: T0, hosts: [h300], hostsAtMs: T0, isCheckout: noCheckout, ...p }), UNREADABLE);
    host(d, { port: 1, pid: 300, startedAt: new Date(T0 - 600e3 - 6000).toISOString() }); // the process started 6 s after it: another
    assert.equal(hostState(d, p), 'none');
  });
  test('round 3: every other host holds (any folder, unknown installs too); only a repo checkout\'s does not; an unreadable path or no scan holds', () => {
    const d = mk();
    const checkouts = new Set([path.join('C:\\', 'repo', 'out', 'host', 'build', 'ujwalam-host.exe')]);
    const isCheckout = (exe) => checkouts.has(exe);
    const other = { pid: 777, start: T0 - 5000, exe: path.join('E:\\', 'Portable', 'U', 'program', 'bin', 'ujwalam-host.exe') };
    const dev = { pid: 778, start: T0 - 5000, exe: [...checkouts][0] };
    assert.equal(liveView(d, { nowMs: T0, hosts: [other], isCheckout, ...p }), OTHER_HOST, 'a host in a folder no install list knows: hold');
    assert.deepEqual(liveView(d, { nowMs: T0, hosts: [dev], isCheckout, ...p }), { sinks: [] });
    assert.equal(liveView(d, { nowMs: T0, hosts: [{ pid: 779, start: null, exe: '' }], isCheckout, ...p }), UNREADABLE);
    assert.equal(liveView(d, { nowMs: T0, hosts: null, isCheckout, ...p }), UNREADABLE, 'no fresh scan: hold');
    // this data folder's own host is judged by host.json and the forward, not as another copy
    host(d, { port: 1, pid: 300, startedAt: new Date(T0 - 600e3).toISOString() });
    writeStudioStatus(d, { sinks: [] }, { nowMs: T0 });
    assert.deepEqual(liveView(d, { nowMs: T0, hosts: [h300], hostsAtMs: T0, isCheckout, ...p }), { sinks: [] });
    assert.equal(otherHosts([h300, other], { ownPid: 300, isCheckout }), 'running');
    assert.equal(otherHosts([h300], { ownPid: 300, isCheckout }), 'none');
  });
  test('round 4: a checkout is proven only by the repo build layout, .git and package.json, with no install above', () => {
    const base = mk();
    const at = (...p) => path.join(base, ...p);
    const host = (...p) => { const f = at(...p, 'ujwalam-host.exe'); mkdirSync(path.dirname(f), { recursive: true }); writeFileSync(f, ''); return f; };
    const repo = (dir, { git = 'dir', name = 'ujwalam' } = {}) => {
      mkdirSync(at(dir), { recursive: true });
      if (git === 'dir') mkdirSync(at(dir, '.git'), { recursive: true }); else if (git === 'file') writeFileSync(at(dir, '.git'), 'gitdir: x\n');
      if (name !== null) writeFileSync(at(dir, 'package.json'), JSON.stringify({ name }));
    };
    repo('repo'); repo('wt', { git: 'file' }); repo('other', { name: 'something-else' }); repo('nogit', { git: null });
    mkdirSync(at('high', '.git'), { recursive: true }); // a .git higher up (a dotfiles repo at the profile, C:\.git)
    repo(path.join('inst', 'program')); writeFileSync(at('inst', 'ujwalam-install.json'), '{}'); // a repo inside an install
    const isCheckout = createCheckoutTest();
    assert.equal(isCheckout(host('repo', 'out', 'host', 'build')), true);
    assert.equal(isCheckout(host('wt', 'out', 'host', 'build')), true, 'a git worktree');
    assert.equal(isCheckout(host('repo', 'out', 'build')), true);
    assert.equal(isCheckout(host('high', 'x', 'out', 'host', 'build')), false, 'a .git at a higher level never exempts');
    assert.equal(isCheckout(host('high', 'Ujwalam', 'program', 'bin')), false, 'an install-like folder under a .git');
    assert.equal(isCheckout(host('repo', 'portable', 'bin')), false, 'not the build layout');
    assert.equal(isCheckout(host('repo', 'out', 'host', 'Release')), false, 'not a build folder');
    assert.equal(isCheckout(host('other', 'out', 'host', 'build')), false, 'package.json of another project');
    assert.equal(isCheckout(host('nogit', 'out', 'host', 'build')), false, 'no .git');
    assert.equal(isCheckout(host('inst', 'program', 'out', 'host', 'build')), false, 'an install marker above');
    assert.equal(isCheckout(path.join(at('repo', 'out', 'host', 'build'), 'other.exe')), false, 'another program');
    assert.equal(otherHosts([{ pid: 5, start: T0, exe: host('high', 'x', 'out', 'host', 'build') }], { isCheckout }), 'running');
    assert.equal(otherHosts([{ pid: 6, start: T0, exe: host('repo', 'out', 'host', 'build') }], { isCheckout }), 'none');
  });
  test('round 4: the scan counts only while the tray\'s own stamp is near the wall clock; a line without one holds', async () => {
    const d = mk(); const c = clock(); const chains = [];
    const m = createPostingMonitor({ dataDir: d, nowMs: c.now, mono: c.mono, timers: fakeTimers(), makeChain: () => { const ch = fakeChain(); chains.push(ch); return ch; },
      token: 'mon', pid: 100, start: T0, pidAlive: (pid) => pid === 100, startCheck: () => 'same', isCheckout: () => false });
    m.control(`hosts @${c.t}`);
    m.start(); await flush();
    assert.deepEqual(chains[0].ticks[0], { sinks: [] });
    m.control(`hosts @${c.t - HOSTS_FRESH_MS - 1}`); await m.tick();
    assert.equal(chains[0].ticks[1], UNREADABLE, 'a scan the tray took over 30 s ago: hold');
    m.control('hosts'); await m.tick();
    assert.equal(chains[0].ticks[2], UNREADABLE, 'no stamp: hold');
    m.control(`hosts @${c.t + 1000}`); await m.tick();
    assert.deepEqual(chains[0].ticks[3], { sinks: [] });
    m.stop();
  });
  test('review 3: the tray\'s scan line', () => {
    assert.deepEqual(parseHostsLine(`hosts @${T0}`), { atMs: T0, list: [] });
    assert.deepEqual(parseHostsLine(`hosts @${T0} ?`), { atMs: T0, list: null });
    assert.deepEqual(parseHostsLine(`hosts @${T0} 12*1700000000000*C:\\A b\\ujwalam-host.exe|13**`), { atMs: T0, list: [{ pid: 12, start: 1700000000000, exe: 'C:\\A b\\ujwalam-host.exe' }, { pid: 13, start: null, exe: '' }] });
    assert.deepEqual(parseHostsLine(`hosts @${T0} x*1*C:\\a`), { atMs: T0, list: null }, 'a malformed entry: unreadable (hold)');
    assert.equal(parseHostsLine('hosts'), null, 'no stamp: unreadable');
    assert.equal(parseHostsLine('hosts 12*1*C:\\a'), null);
    assert.equal(parseHostsLine('pause'), null);
  });
  test('the monitor passes the hold to the chain and says so in the tray tooltip', async () => {
    const d = mk(); const c = clock(); const chains = []; const tray = [];
    const other = path.join('D:\\', 'Other', 'Ujwalam', 'program', 'bin', 'ujwalam-host.exe');
    const m = createPostingMonitor({ dataDir: d, nowMs: c.now, mono: c.mono, timers: fakeTimers(), tray: (l) => tray.push(l), makeChain: () => { const ch = fakeChain(); chains.push(ch); return ch; },
      token: 'mon', pid: 100, start: T0, pidAlive: (pid) => pid === 100 || pid === 300, startCheck: () => 'same', isCheckout: () => false });
    m.control(`hosts @${c.t}`);
    writeStudioStatus(d, { sinks: [{ id: 'yt', active: true }] }, { nowMs: T0 });
    m.start(); await flush();
    assert.deepEqual(chains[0].ticks[0], { sinks: [{ id: 'yt', active: true }] });
    assert.equal(tray.at(-1), 'state paused=0 Ujwalam posting: waiting, a stream is live');
    host(d, { port: 1, pid: 300, startedAt: new Date(T0).toISOString() });
    c.add(FORWARD_FRESH_MS + 1); await m.tick();
    assert.equal(chains[0].ticks[1], UNREADABLE);
    assert.equal(tray.at(-1), 'state paused=0 Ujwalam posting: waiting, the stream state cannot be read');
    m.control(`hosts @${c.t} 900*${T0}*${other}`);
    c.add(TICK_MS); await m.tick();
    assert.equal(chains[0].ticks[2], OTHER_HOST);
    assert.equal(tray.at(-1), 'state paused=0 Ujwalam posting: waiting, another Ujwalam is open');
    c.add(HOSTS_FRESH_MS + 1); await m.tick();
    assert.equal(chains[0].ticks[3], UNREADABLE, 'the scan is old: hold');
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
  test('a lock held by another live process (fake pid, same start): other-sender', async () => {
    const d = mk();
    writeFileSync(path.join(d, 'posting', PASS_LOCK_NAME), JSON.stringify({ pid: 4242, start: T0, token: 'other', at: T0 }));
    const asked = [];
    const g = passGuard(d, { pidAlive: (pid) => pid === 4242, procStart: async (pid) => { asked.push(pid); return T0 + 1000; } });
    assert.deepEqual(await g(async () => 'ran'), { skipped: 'other-sender' });
    assert.deepEqual(asked, [4242]);
  });
  test('review 4: a lock whose pid now belongs to a process started at another time (reused) is a dead holder\'s: taken over', async () => {
    const d = mk();
    writeFileSync(path.join(d, 'posting', PASS_LOCK_NAME), JSON.stringify({ pid: 4242, start: T0, token: 'old', at: T0 }));
    const g = passGuard(d, { pidAlive: (pid) => pid === 4242, procStart: async () => T0 + 3600e3 });
    assert.equal(await g(async () => 'ran'), 'ran');
    assert.equal(existsSync(path.join(d, 'posting', PASS_LOCK_NAME)), false, 'released after the pass');
    writeFileSync(path.join(d, 'posting', PASS_LOCK_NAME), JSON.stringify({ pid: 4242, start: T0, token: 'old', at: T0 }));
    assert.deepEqual(await passGuard(d, { pidAlive: () => true, procStart: async () => null })(async () => 'ran'), { skipped: 'other-sender' }, 'start unreadable: never taken over');
    assert.equal(await withScheduleLock(d, async () => 'ran', { waitMs: 0, lockName: PASS_LOCK_NAME, pidAlive: () => false }), 'ran', 'pid gone: taken over');
  });
  test('round 3: a holder whose OS start is well before its recorded start (a slow Node start) is alive: never taken over', async () => {
    const d = mk();
    writeFileSync(path.join(d, 'posting', PASS_LOCK_NAME), JSON.stringify({ pid: 4242, start: T0, token: 'slow', at: T0 }));
    let ran = false;
    const g = passGuard(d, { pidAlive: (pid) => pid === 4242, procStart: async () => T0 - 30e3 });
    assert.deepEqual(await g(async () => { ran = true; return 'ran'; }), { skipped: 'other-sender' });
    assert.equal(ran, false);
    assert.equal(JSON.parse(readFileSync(path.join(d, 'posting', PASS_LOCK_NAME), 'utf8')).token, 'slow', 'the holder\'s lock is kept');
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
  test('a checkout (no install root) is never registered', async () => {
    const r = fakeReg();
    assert.deepEqual(await applyKeepPosting({ on: true, root: null, reg: r.reg, start: () => { throw new Error('no'); } }), { applied: false, why: 'not-installed' });
    assert.deepEqual(r.calls, []);
  });
  test('on: the Run value points at the tray program, which is started', async () => {
    const r = fakeReg(); const started = [];
    const out = await applyKeepPosting({ on: true, root, reg: r.reg, start: async (e) => { started.push(e); return true; }, exists: () => true });
    assert.deepEqual(out, { applied: true, registered: true, handedOver: true });
    assert.deepEqual(r.calls, [['add', RUN_KEY, '/v', RUN_VALUE, '/t', 'REG_SZ', '/d', `"${path.join(root, TRAY_EXE)}"`, '/f']]);
    assert.deepEqual(started, [path.join(root, TRAY_EXE)]);
  });
  test('round 4: handedOver is reported only when Windows started the tray program', async () => {
    const r = fakeReg();
    assert.equal((await applyKeepPosting({ on: true, root, reg: r.reg, start: async () => false, exists: () => true })).handedOver, false);
    assert.equal((await applyKeepPosting({ on: true, root, reg: r.reg, start: async () => { throw new Error('x'); }, exists: () => true })).handedOver, false);
    assert.equal((await applyKeepPosting({ on: true, root, reg: r.reg, start: () => undefined, exists: () => true })).handedOver, false, 'no answer is no hand-over');
  });
  test('round 4: startTrayDetached starts the program detached, hidden, without the session\'s secrets (fake spawn)', async () => {
    const runs = [];
    const fake = (how) => (exe, args, opts) => {
      const c = new EventEmitter(); c.pid = 4321; c.unref = () => runs.push('unref'); runs.push({ exe, args, opts });
      queueMicrotask(() => c.emit(how === 'error' ? 'error' : 'spawn', new Error('ENOENT')));
      return c;
    };
    const exe = path.join(root, TRAY_EXE);
    const env = { PATH: 'p', UJWALAM_HOST_TOKEN: 't', UJWALAM_UI_LAUNCH_KEY: 'k', UJWALAM_PARENT_PIPE: '1', UJWALAM_DATA_ROOT: 'd', MY_SECRET: 's' };
    assert.deepEqual(await startTrayDetached(exe, { spawnImpl: fake('spawn'), env: trayEnv(env) }), { ok: true, pid: 4321 });
    assert.deepEqual(runs[0], { exe, args: [], opts: { cwd: root, detached: true, stdio: 'ignore', windowsHide: true, env: { PATH: 'p', UJWALAM_DATA_ROOT: 'd' } } });
    assert.equal(runs[1], 'unref');
    assert.deepEqual(await startTrayDetached(exe, { spawnImpl: fake('error') }), { ok: false, pid: null });
    assert.deepEqual(await startTrayDetached(exe, { spawnImpl: () => { throw new Error('spawn'); } }), { ok: false, pid: null });
  });
  test('off: the value is removed only when it starts this copy; the running monitor is asked to quit', async () => {
    const d = mk();
    const mine = fakeReg(`\r\nHKEY_CURRENT_USER\\${RUN_KEY.slice(5)}\r\n    Ujwalam posting    REG_SZ    "${path.join(root, TRAY_EXE)}"\r\n`);
    assert.deepEqual(await applyKeepPosting({ on: false, dataDir: d, root, reg: mine.reg, nowMs: T0 }), { applied: true, registered: false, removed: true });
    assert.deepEqual(mine.calls.map((c) => c[0]), ['query', 'delete']);
    assert.equal(takeQuit(d, T0), true);
    const other = fakeReg(`    Ujwalam posting    REG_SZ    "D:\\Elsewhere\\${TRAY_EXE}"\r\n`);
    assert.equal((await applyKeepPosting({ on: false, root, reg: other.reg, nowMs: T0 })).removed, false);
    assert.deepEqual(other.calls.map((c) => c[0]), ['query']);
    assert.equal(runPointsInto('nothing', root), false);
  });
  const LINKED = { [LAUNCHER_LINK_ENV]: '1' }; // the marker a launcher puts in its UI server processes' environment
  /** A launcher and one UI server process joined by a fake IPC channel (messages pass on a microtask, like the real one). */
  const ipcPair = () => {
    const server = new EventEmitter(); const child = new EventEmitter();
    server.connected = true; child.connected = true;
    server.send = (m) => { queueMicrotask(() => child.emit('message', structuredClone(m))); return true; };
    child.send = (m) => { queueMicrotask(() => server.emit('message', structuredClone(m))); return true; };
    return { server, child };
  };
  test('round 5: the launcher applies the toggle with its own install root and data folder, for every UI server process (also one swapped in from <data>\\live\\releases)', async () => {
    const asked = [];
    const apply = async (a) => { asked.push(a); return a.on ? { applied: true, registered: true, handedOver: true } : { applied: true, registered: false, removed: true }; };
    const data = path.join('C:\\', 'D');
    const queue = keepPostingQueue({ root, dataDir: data, apply }); // one per launcher, shared by its UI server processes
    for (const from of [root, path.join(data, 'live', 'releases', 'ui-2'), null]) {
      const { server, child } = ipcPair();
      child.root = from; // where that UI server's code runs from: never used for the toggle
      serveKeepPosting(child, { queue });
      const link = keepPostingClient({ proc: server, env: LINKED });
      assert.deepEqual(await link.apply({ on: true }), { applied: true, registered: true, handedOver: true, ok: true, code: 'handed-over' });
      assert.deepEqual(await link.apply({ on: false }), { applied: true, registered: false, removed: true, ok: true, code: 'off' });
    }
    assert.deepEqual(asked, [1, 2, 3].flatMap(() => [{ on: true, dataDir: data, root }, { on: false, dataDir: data, root }]));
  });
  test('round 5: the launcher\'s answers: not started, not installed, a failed apply, a bad request', async () => {
    const answers = [{ applied: true, registered: true, handedOver: false }, { applied: false, why: 'not-installed' }];
    const { server, child } = ipcPair();
    serveKeepPosting(child, { queue: keepPostingQueue({ root: null, dataDir: 'C:\\D', apply: async () => { const a = answers.shift(); if (!a) throw new Error('reg'); return a; } }) });
    const link = keepPostingClient({ proc: server, env: LINKED });
    assert.deepEqual(await link.apply({ on: true }), { applied: true, registered: true, handedOver: false, ok: false, code: 'not-started' });
    assert.deepEqual(await link.apply({ on: true }), { applied: false, why: 'not-installed', ok: false, code: 'not-installed' });
    assert.deepEqual(await link.apply({ on: true }), { applied: false, why: 'failed', ok: false, code: 'failed' });
    const got = [];
    server.on('message', (m) => got.push(m));
    server.send({ t: KEEP_POSTING_MSG, id: 99, op: 'apply', on: 'yes' });
    server.send({ t: KEEP_POSTING_MSG, id: 100, op: 'start-anything', on: true });
    server.send({ t: 'ujwalam-update', id: 101, op: 'apply', on: true }); // another message type: not answered here
    await flush();
    assert.deepEqual(got.map((m) => [m.id, m.ok, m.code]), [[99, false, 'bad-request'], [100, false, 'bad-request']]);
  });
  test('round 5: a UI server without a launcher applies nothing and says why; a launcher that does not answer is reported', async () => {
    assert.deepEqual(await keepPostingClient({ proc: {}, env: LINKED }).apply({ on: true }), { applied: false, why: 'no-launcher', ok: false, code: 'no-launcher' });
    const closed = new EventEmitter(); closed.send = () => { throw new Error('closed'); }; closed.connected = false;
    assert.equal((await keepPostingClient({ proc: closed, env: LINKED }).apply({ on: true })).why, 'no-launcher');
    const silent = new EventEmitter(); silent.connected = true; let sent = 0; silent.send = () => { sent++; return true; }; // never answers
    assert.equal((await keepPostingClient({ proc: silent, env: {} }).apply({ on: true })).why, 'no-launcher', 'an open channel without the launcher marker is no launcher');
    assert.equal(sent, 0);
    assert.equal((await keepPostingClient({ proc: silent, env: LINKED, timeoutMs: 1 }).apply({ on: true })).why, 'no-answer');
    assert.match(keepPostingWhy('no-launcher'), /no launcher/);
    assert.match(keepPostingWhy('odd'), /not applied \(odd\)/);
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
  test('Open dashboard: a studio start that fails later (spawn error) is logged, and the monitor goes on', () => {
    const d = mk(); const logs = [];
    const child = new EventEmitter(); child.unref = () => {};
    const root = mk(); writeFileSync(path.join(root, 'ujwalam-start.exe'), '');
    const open = studioOpener({ root, dataDir: d, nowMs: () => T0, spawnImpl: () => child, pidAlive: () => false, startCheck: () => 'unknown', log: (l) => logs.push(l) });
    assert.equal(open(), null);
    assert.equal(child.listenerCount('error'), 1, 'an error handler, so the error does not throw');
    child.emit('error', Object.assign(new Error('x'), { code: 'EACCES' }));
    assert.deepEqual(logs, ['posting monitor: Ujwalam did not start (EACCES)']);
  });
  test('pruneMonitorLogs keeps the newest five', () => {
    const d = mk();
    for (let i = 1; i <= 7; i++) writeFileSync(path.join(d, `posting-monitor-2026-12-0${i}T10-00-00-p1.log`), '');
    writeFileSync(path.join(d, 'other.log'), '');
    assert.deepEqual(pruneMonitorLogs(d, 5), ['posting-monitor-2026-12-01T10-00-00-p1.log', 'posting-monitor-2026-12-02T10-00-00-p1.log']);
    assert.deepEqual(readdirSync(d).filter((n) => n.endsWith('.log')).length, 6, 'five monitor logs and the other log');
  });
});
