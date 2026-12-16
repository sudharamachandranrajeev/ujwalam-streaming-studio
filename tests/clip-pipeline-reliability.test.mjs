// SPDX-License-Identifier: GPL-3.0-or-later
// D531 clip pipeline reliability (user 2026-12-13: "make sure that this video not made error not happen again at any
// cause"): one test per failure class seen in the 2026-11/12 logs (docs/evidence/2026-12-13-clip-pipeline-reliability.md),
// the 3-day rule (kept and reported, never deleted silently), the recordings report, its buttons and the health check.
// Synthetic files only (no real footage, no ffmpeg here; the media tests are in tests/py/test_clip_pipeline_reliability.py).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEADLINE_MS, RETRY_BACKOFF_MS, failureClass, ledgerDrop, ledgerOrphans, ledgerSee, readLedger, readStepResult, retryDue, transientReason, writeLedger, writeStepResult } from '../services/studio-ui/clip-reliability.mjs';
import { createRecordClips, deterministicFailure, recordingRollover } from '../services/studio-ui/record-clips.mjs';
import { DELETED_RECORDINGS_LOG, appendJobRecord, cleanupPlan, writeCleanupStamp, readCleanupStamp } from '../services/studio-ui/recording-cleanup.mjs';
import { REPORT_TASK_ID, buildRecordingsReport, deleteRecordingNow, healthCheck, readRecordingsReport, refreshReport, reportNotice, writeRecordingsReport } from '../services/studio-ui/recordings-report.mjs';
import { writeMakeRequest } from '../services/studio-ui/clips-again.mjs';
import { writeSettings } from '../services/studio-ui/user-settings.mjs';

const DAY = 86_400_000;
const RUNGS = [{ id: 'rec-h', canvas: 'H' }, { id: 'rec-v', canvas: 'V' }];
const st = (state, { h, v, stream = 'stopped' }) => ({ rungs: RUNGS, sinks: [
  { id: 'rec-h', kind: 'record', rung: 'rec-h', state, path: h }, { id: 'rec-v', kind: 'record', rung: 'rec-v', state, path: v }, { id: 'yt', kind: 'stream', rung: 'rec-h', state: stream }] });
const IDLE = { rungs: RUNGS, sinks: [{ id: 'rec-h', kind: 'record', rung: 'rec-h', state: 'stopped' }] };
const OFF_AIR = { sinks: [{ id: 'rec', kind: 'record', state: 'stopped' }] };
const tick = () => new Promise((r) => setImmediate(r));

function setup() {
  const d = mkdtempSync(path.join(os.tmpdir(), 'ujw-d531-'));
  const root = path.join(d, 'repo');
  mkdirSync(path.join(root, 'services', 'clip'), { recursive: true }); mkdirSync(path.join(root, '.venv', 'Scripts'), { recursive: true });
  writeFileSync(path.join(root, 'services', 'clip', 'clipper.py'), ''); writeFileSync(path.join(root, '.venv', 'Scripts', 'python.exe'), '');
  const rec = path.join(d, 'rec'); mkdirSync(rec);
  const dataDir = path.join(d, 'core'); mkdirSync(dataDir);
  const file = (n, size = 2048) => { const f = path.join(rec, n); writeFileSync(f, Buffer.alloc(size, 1)); return f; };
  const spawned = []; const lines = [];
  const spawnFn = (exe, argv, o) => { const c = new EventEmitter(); c.kill = () => { c.killed = true; setImmediate(() => c.emit('exit', 1)); }; spawned.push({ exe, argv, o, c }); return c; };
  let t = Date.parse('2026-12-09T16:00:00Z');
  return { d, root, rec, dataDir, file, spawned, lines, spawnFn, log: (l) => lines.push(l), now: () => t, advance: (ms) => { t += ms; },
    make: (extra = {}) => createRecordClips({ clipRoot: root, dataDir, log: (l) => lines.push(l), spawnFn, now: () => t, ...extra }) };
}
// the running job is also in the queue: each job once
const jobsFor = (rc, h) => { const s = rc.state(); return [...new Set([s.running, ...s.queued, ...s.asks])].filter((j) => j && path.resolve(j.h ?? '') === path.resolve(h)); };

// ---- failure classes: one per class in the logs -------------------------------------------------------------------
test('D531 failure classes: each logged failure gets its class, kind and plain cause', () => {
  const rows = [
    // 24 Nov: the long video came out yuv444p and the posting check refused it after a full render
    [1, 'long video not made: pixel format yuv444p (want yuv420p)', 'deterministic', 'codec'],
    // 29 Nov: soundtrack.wav still held by a killed encoder process
    [1, "PermissionError: [WinError 32] The process cannot access the file because it is being used by another process: 'x/soundtrack.wav'", 'transient', 'in-use'],
    [1, "subprocess.TimeoutExpired: Command '['enc']' timed out after 600 seconds", 'transient', 'timeout'],
    // 29 Nov: the live review hit the heavy job lock and then said "no detector hits"
    [1, 'ClipError: another heavy clip job is running (detector-pass)', 'transient', 'locked'],
    // 5-6 Dec: --threads 8 refused by argparse
    [2, "usage: clipper.py run [-h]\nclipper.py run: error: argument --threads: invalid choice: '8'", 'deterministic', 'bad-args'],
    // 30 Nov, 5-6 Dec: a code bug
    [1, "Traceback (most recent call last):\nAttributeError: 'Plan' object has no attribute 'row_spans'", 'deterministic', 'code-bug'],
    // a job killed (studio closed, PC asleep): no exit code
    [null, '', 'transient', 'killed'],
    [1, 'RuntimeError: CUDA error: device removed', 'transient', 'gpu'],
    [1, 'OSError: [Errno 28] No space left on device', 'transient', 'disk-full'],
    [1, 'ClipError: the recording is too short', 'transient', 'other'],
  ];
  for (const [code, text, cls, kind] of rows) {
    const c = failureClass(code, text);
    assert.deepEqual([c.cls, c.kind], [cls, kind], text);
    assert.ok(c.cause && !/[A-Z]:\\/.test(c.cause), 'a plain cause, no path');
  }
  // the D502 block on automatic starts: only bad arguments and code bugs (a file in use is no longer blocked)
  assert.equal(deterministicFailure(1, rows[1][1]), false);
  assert.equal(deterministicFailure(2, rows[4][1]), true);
  assert.equal(deterministicFailure(1, rows[5][1]), true);
  assert.equal(deterministicFailure(1, rows[0][1]), false, 'a codec refusal has its own fallback (4:2:0) in the clip maker');
  assert.equal(transientReason('the kills could not be read: another heavy clip job is running'), true);
  assert.equal(transientReason('no detector hits'), false, 'a plain "nothing found" is not tried again');
});

test('D531 retries: a growing wait until 3 days after the recording ended; a deterministic failure waits for a new clip maker', () => {
  const end = Date.parse('2026-12-09T16:39:17Z'); const deadlineMs = end + DEADLINE_MS;
  assert.equal(retryDue(null, { nowMs: end, deadlineMs, ver: 'a' }).why, 'first');
  const e = { tries: 1, atMs: end, ver: 'a', cls: 'transient' };
  assert.equal(retryDue(e, { nowMs: end + RETRY_BACKOFF_MS[0] - 1, deadlineMs, ver: 'a' }).why, 'waiting');
  assert.equal(retryDue(e, { nowMs: end + RETRY_BACKOFF_MS[0], deadlineMs, ver: 'a' }).due, true);
  assert.equal(retryDue({ ...e, tries: 3 }, { nowMs: end + RETRY_BACKOFF_MS[1], deadlineMs, ver: 'a' }).due, false, 'try 3 waits 4 hours');
  assert.equal(retryDue({ ...e, tries: 9, atMs: end + 2 * DAY }, { nowMs: deadlineMs, deadlineMs, ver: 'a' }).why, 'deadline');
  assert.equal(retryDue({ ...e, cls: 'deterministic' }, { nowMs: end + DAY, deadlineMs, ver: 'a' }).why, 'deterministic');
  assert.equal(retryDue({ ...e, cls: 'deterministic' }, { nowMs: end + 9 * DAY, deadlineMs, ver: 'b' }).why, 'new-version', 'a fixed bug re-makes it, even after the 3 days');
  // inside the 3 days a transient cause gets several tries, not 2 (checked every 15 min, as the idle sweep does)
  let n = 1; let at = end;
  for (let now = end + 15 * 60_000; now < deadlineMs; now += 15 * 60_000) {
    if (retryDue({ tries: n, atMs: at, ver: 'a', cls: 'transient' }, { nowMs: now, deadlineMs, ver: 'a' }).due) { n += 1; at = now; }
  }
  assert.ok(n >= 6, `tries inside 3 days: ${n}`);
});

test('D531 step results: each step writes made or failed with its class and plain cause', () => {
  const d = mkdtempSync(path.join(os.tmpdir(), 'ujw-d531-'));
  try {
    const c = failureClass(1, "PermissionError: [WinError 32] in use: 'x'");
    assert.equal(writeStepResult(d, 'long', { status: 'failed', class: c.cls, kind: c.kind, cause: c.cause, code: 1, recording: path.join(d, 'alpha-20261129-121230.mkv'), atMs: 0 }), true);
    assert.deepEqual(readStepResult(d, 'long'), { step: 'long', status: 'failed', class: 'transient', kind: 'in-use', cause: 'a file it needed was in use by another program', code: 1, recording: 'alpha-20261129-121230.mkv', at: '1970-01-01T00:00:00.000Z' });
    assert.equal(writeStepResult(d, 'beatdrop-render', { status: 'made' }), true);
    assert.equal(writeStepResult(d, '../x', { status: 'made' }), false, 'a step name never leaves the folder');
  } finally { rmSync(d, { recursive: true, force: true }); }
});

// ---- every finished recording gets its job ---------------------------------------------------------------------------
test('D531 back to back recordings inside one 5 s tick (9 Dec): the first one gets its job too', async () => {
  const s = setup();
  try {
    writeSettings(s.dataDir, { clips: { recording: 'after', live: 'off' } });
    const h1 = s.file('alpha-20261209-163917.mkv'); const v1 = s.file('alpha-v-20261209-163917.mkv');
    const h2 = s.file('alpha-20261209-163922.mkv'); const v2 = s.file('alpha-v-20261209-163922.mkv');
    assert.deepEqual(recordingRollover(st('live', { h: h1, v: v1 }), st('live', { h: h2, v: v2 })), { h: h1, v: v1 });
    assert.equal(recordingRollover(st('live', { h: h1, v: v1 }), st('live', { h: h1, v: v1 })), null);
    assert.equal(recordingRollover(st('live', { h: h1, v: v1 }), st('stopped', { h: h1, v: v1 })), null, 'a plain stop is finishedRecording\'s');
    const rc = s.make();
    rc.feed(st('live', { h: h1, v: v1 })); s.advance(5000);
    rc.feed(st('live', { h: h2, v: v2 })); // stopped and started again between two ticks
    assert.equal(jobsFor(rc, h1).length, 1, 'the first recording has its job');
    assert.equal(path.resolve(jobsFor(rc, h1)[0].v), path.resolve(v1), 'its own V, by its files, not the newest');
    s.advance(60_000); rc.feed(st('stopped', { h: h2, v: v2 }));
    assert.equal(jobsFor(rc, h2).length, 1, 'and the second one');
    assert.ok(s.lines.some((l) => /alpha-20261209-163917 finished; making clips/.test(l)));
    rc.stop(); await tick();
  } finally { rmSync(s.d, { recursive: true, force: true }); }
});

test('D531 the studio closed while recording (8 Dec): the recording ledger gives it its job at the next start, once', async () => {
  const s = setup();
  try {
    writeSettings(s.dataDir, { clips: { recording: 'after', live: 'off' } });
    const h = s.file('alpha-20261208-170546.mkv'); const v = s.file('alpha-v-20261208-170546.mkv');
    const rc = s.make();
    rc.feed(st('live', { h, v }));
    assert.equal(readLedger(s.dataDir).entries.length, 1, 'noted while it is written');
    rc.stop(); await tick(); // closed: its end is never seen
    s.advance(DAY);
    const rc2 = s.make();
    rc2.feed(IDLE);
    assert.equal(jobsFor(rc2, h).length, 1, 'its job, from the ledger');
    assert.equal(path.resolve(jobsFor(rc2, h)[0].v), path.resolve(v));
    assert.ok(s.lines.some((l) => /ended while Ujwalam was closed/.test(l)));
    assert.equal(readLedger(s.dataDir).entries.length, 0, 'settled');
    rc2.stop(); await tick();
  } finally { rmSync(s.d, { recursive: true, force: true }); }
});

test('D531 the ledger maps by file identity: a gone or replaced file never gets a job by its name alone', () => {
  const led = { entries: [] };
  const ids = new Map([['C:/r/a.mkv', { dev: '1', ino: '10' }]]);
  const idOf = (p) => ids.get(p) ?? null;
  assert.equal(ledgerSee(led, { h: 'C:/r/a.mkv', v: null }, { nowMs: 1, idOf }), true);
  assert.equal(ledgerSee(led, { h: 'C:/r/a.mkv', v: 'C:/r/a-v.mkv' }, { nowMs: 2, idOf }), true, 'its V added when it shows up');
  assert.equal(ledgerSee(led, { h: 'C:/r/a.mkv', v: 'C:/r/a-v.mkv' }, { nowMs: 3, idOf }), false, 'nothing new: no write');
  assert.deepEqual(ledgerOrphans(led, null, { idOf }).map((o) => [o.ok, o.why]), [[true, null]]);
  assert.deepEqual(ledgerOrphans(led, 'C:/r/a.mkv', { idOf }), [], 'still being written: not finished');
  ids.set('C:/r/a.mkv', { dev: '1', ino: '11' });
  assert.deepEqual(ledgerOrphans(led, null, { idOf }).map((o) => o.why), ['another-file']);
  ids.delete('C:/r/a.mkv');
  assert.deepEqual(ledgerOrphans(led, null, { idOf }).map((o) => o.why), ['file-gone']);
  const noId = { entries: [{ h: 'C:/r/b.mkv', v: null, ino: null, dev: null }] }; ids.set('C:/r/b.mkv', { dev: '1', ino: '5' });
  assert.deepEqual(ledgerOrphans(noId, null, { idOf }).map((o) => o.why), ['unproven'], 'fail closed');
  assert.equal(ledgerDrop(led, 'C:/r/a.mkv'), true);
  const d = mkdtempSync(path.join(os.tmpdir(), 'ujw-d531-'));
  try {
    assert.equal(writeLedger(d, noId), true); assert.equal(readLedger(d).entries[0].h, 'C:/r/b.mkv');
    writeFileSync(path.join(d, 'clips', 'recording-ledger.json'), '{ broken');
    assert.equal(readLedger(d).bad, true, 'unreadable: kept, never trusted empty');
  } finally { rmSync(d, { recursive: true, force: true }); }
});

// ---- the 3-day rule: report, never a silent delete or keep -------------------------------------------------------
function reportWorld({ endDaysAgo = 4, nowMs = Date.parse('2026-12-13T12:00:00Z') } = {}) {
  const s = setup();
  const h = s.file('alpha-20261205-142056.mkv', 3 * 1024 ** 2); const v = s.file('alpha-v-20261205-142056.mkv', 1024 ** 2);
  const end = nowMs - endDaysAgo * DAY;
  for (const f of [h, v]) utimesSync(f, end / 1000, end / 1000);
  appendJobRecord(s.dataDir, { h, v, type: 'full', kind: 'recording', name: 'alpha-20261205-142056', result: 'failed', code: 2, reelsNotMade: null, at: new Date(end).toISOString() });
  return { ...s, h, v, end, nowMs };
}

test('D531 a recording not made after 3 days: one report line (file, what is not made, why, GB, days kept, what to do); not before', () => {
  const w = reportWorld();
  try {
    const plan = cleanupPlan({ dataDir: w.dataDir, folder: w.rec, nowMs: w.nowMs, longOn: true });
    assert.equal(plan[0].overdue, true); assert.equal(plan[0].reason, 'job-failed');
    const r = buildRecordingsReport({ dataDir: w.dataDir, folder: w.rec, nowMs: w.nowMs, longOn: true });
    assert.equal(r.lines.length, 1);
    const l = r.lines[0];
    assert.equal(l.name, 'alpha-20261205-142056');
    assert.deepEqual(l.files.map((f) => f.name), ['alpha-20261205-142056.mkv', 'alpha-v-20261205-142056.mkv']);
    assert.deepEqual(l.notMade, ['clips', 'montage', 'reels', 'long video']);
    assert.match(l.reason, /clip job/);
    assert.equal(l.daysKept, 4);
    assert.deepEqual(l.buttons, ['try-again', 'delete-now']);
    assert.match(l.action, /Try again/);
    assert.deepEqual([r.olderThan3Days.count, r.overdue.count], [2, 1]);
    assert.ok(!JSON.stringify(r).includes(w.rec), 'no folder path in the report');
    // inside its 3 days: waiting, no line
    const r2 = buildRecordingsReport({ dataDir: w.dataDir, folder: w.rec, nowMs: w.end + DAY, longOn: true });
    assert.deepEqual([r2.lines.length, r2.waiting.count], [0, 1]);
  } finally { rmSync(w.d, { recursive: true, force: true }); }
});

test('D531 a recording no job ever used (clips off) is reported too after 3 days; the notice gives the count and GB', () => {
  const s = setup();
  try {
    const nowMs = Date.parse('2026-12-13T12:00:00Z');
    const h = s.file('alpha-20261125-202128.mkv'); const old = nowMs - 18 * DAY; utimesSync(h, old / 1000, old / 1000);
    const r = buildRecordingsReport({ dataDir: s.dataDir, folder: s.rec, nowMs, longOn: false, settings: { recording: 'off', live: 'off' } });
    assert.equal(r.lines.length, 1);
    assert.deepEqual([r.lines[0].reasonCode, r.lines[0].notMade], ['clips-off', ['clips']]);
    const n = reportNotice(r, nowMs);
    assert.deepEqual([n.id, n.category, n.state], [REPORT_TASK_ID, 'maintenance', 'failed']);
    assert.match(n.title, /^1 recording file older than 3 days: [\d.]+ GB kept$/);
    assert.match(n.note, /Settings > Storage: Try again or Delete now\.$/);
    assert.equal(reportNotice({ olderThan3Days: { count: 0, gb: 0 }, lines: [] }, nowMs), null);
  } finally { rmSync(s.d, { recursive: true, force: true }); }
});

test('D531 health check: the cleanup must have run in 24 h and every recording past its deadline must be in the report', () => {
  const w = reportWorld();
  try {
    let h = healthCheck({ report: null, stamp: null, folder: w.rec, nowMs: w.nowMs });
    assert.equal(h.ok, false);
    assert.ok(h.problems.some((p) => /did not run in the last 24 hours: it has not run/.test(p)));
    assert.ok(h.problems.some((p) => /report is missing/.test(p)));
    writeCleanupStamp(w.dataDir, w.nowMs);
    const tasks = new Map();
    const out = refreshReport({ dataDir: w.dataDir, folder: w.rec, nowMs: w.nowMs, longOn: true, flagOn: true, writeTask: (_d, t) => tasks.set(t.id, t), removeTask: (_d, id) => tasks.delete(id) });
    assert.equal(out.health.ok, true, out.health.problems.join(' '));
    assert.ok(tasks.has(REPORT_TASK_ID), 'the task bar notice');
    assert.ok(!tasks.has('clips-health'));
    assert.equal(readRecordingsReport(w.dataDir).lines.length, 1, '<data>/clips/recordings-report.json');
    // a recording past its deadline that the report does not list: a problem
    const r = readRecordingsReport(w.dataDir); writeRecordingsReport(w.dataDir, { ...r, lines: [] });
    h = healthCheck({ report: readRecordingsReport(w.dataDir), stamp: readCleanupStamp(w.dataDir), folder: w.rec, nowMs: w.nowMs });
    assert.ok(h.problems.some((p) => /alpha-20261205-142056 is past its 3 days but neither processed nor reported/.test(p)));
    // the cleanup refused for a day (live each time): said so
    writeCleanupStamp(w.dataDir, w.nowMs + 2 * DAY, 'live-or-recording');
    h = healthCheck({ report: r, stamp: readCleanupStamp(w.dataDir), folder: w.rec, nowMs: w.nowMs + 2 * DAY });
    assert.ok(h.problems.some((p) => /the studio was live or recording each time/.test(p)));
  } finally { rmSync(w.d, { recursive: true, force: true }); }
});

test('D531 Delete now: never while live or recording or while a clip job reads it; otherwise H and V go for good, logged as deleted by you', async () => {
  const w = reportWorld();
  try {
    writeRecordingsReport(w.dataDir, buildRecordingsReport({ dataDir: w.dataDir, folder: w.rec, nowMs: w.nowMs, longOn: true }));
    const base = { dataDir: w.dataDir, folder: w.rec, name: 'alpha-20261205-142056', nowMs: w.nowMs };
    assert.equal((await deleteRecordingNow({ ...base, status: { sinks: [{ kind: 'record', state: 'live' }] } })).refused, 'live-or-recording');
    assert.equal((await deleteRecordingNow({ ...base, status: null })).refused, 'state-unknown');
    assert.equal((await deleteRecordingNow({ ...base, status: OFF_AIR, state: { running: { h: w.h } } })).refused, 'job-running');
    assert.equal((await deleteRecordingNow({ ...base, name: '../x', status: OFF_AIR })).refused, 'bad-name');
    assert.equal((await deleteRecordingNow({ ...base, status: OFF_AIR, recheck: () => ({ status: { sinks: [{ kind: 'stream', state: 'live' }] }, state: {} }) })).ok, false, 'a stream that starts stops it');
    assert.ok(existsSync(w.h) && existsSync(w.v));
    const r = await deleteRecordingNow({ ...base, status: OFF_AIR, recheck: () => ({ status: OFF_AIR, state: {} }) });
    assert.equal(r.ok, true); assert.equal(r.deleted.length, 2); assert.ok(r.freedBytes >= 4 * 1024 ** 2);
    assert.ok(!existsSync(w.h) && !existsSync(w.v));
    const log = readFileSync(path.join(w.dataDir, 'clips', DELETED_RECORDINGS_LOG), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(log.map((l) => l.reason), ['deleted-by-you', 'deleted-by-you']);
    assert.equal(readRecordingsReport(w.dataDir).lines.length, 0, 'its line goes at once');
  } finally { rmSync(w.d, { recursive: true, force: true }); }
});

test('D531 Try again: a report line queues its missing job (the clip job, or only the long video)', async () => {
  const w = reportWorld();
  try {
    writeSettings(w.dataDir, { clips: { recording: 'after', live: 'off' } });
    writeRecordingsReport(w.dataDir, buildRecordingsReport({ dataDir: w.dataDir, folder: w.rec, nowMs: w.nowMs, longOn: true }));
    assert.equal(writeMakeRequest(w.dataDir, { op: 'retry', name: 'alpha-20261205-142056', atMs: w.now() }), true);
    const rc = w.make({ recordingsFolder: () => w.rec });
    rc.feed(IDLE);
    const j = jobsFor(rc, w.h);
    assert.equal(j.length, 1);
    assert.deepEqual([j[0].type, j[0].userStarted, path.resolve(j[0].v)], ['full', true, path.resolve(w.v)]);
    rc.stop(); await tick();
    // only the long video missing: its long video job
    const r = readRecordingsReport(w.dataDir); writeRecordingsReport(w.dataDir, { ...r, lines: [{ ...r.lines[0], notMade: ['long video'] }] });
    writeMakeRequest(w.dataDir, { op: 'retry', name: 'alpha-20261205-142056', atMs: w.now() });
    const rc2 = w.make({ recordingsFolder: () => w.rec, longFlag: () => true });
    rc2.feed(IDLE);
    assert.ok(jobsFor(rc2, w.h).some((x) => x.type === 'long'));
    rc2.stop(); await tick();
  } finally { rmSync(w.d, { recursive: true, force: true }); }
});
