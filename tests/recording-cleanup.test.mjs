// SPDX-License-Identifier: GPL-3.0-or-later
// D403 Delete clipped recordings (flag delete-processed-recordings): deleted only when every condition holds;
// refused while live or recording, with a job pending, for an unprocessed recording, for a session kept for labelling,
// for a file swapped mid-check, for a path outside the recordings folder, and for a failed job. Temp folders only.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { safeRoot } from './helpers/data-root-guard.mjs';
import { safeDeleteFile } from '../services/common/safe-delete.mjs';
import {
  BACKFILL_LOG, CLEANUP_FLAG, CLIP_RETRY_FILE, CLEANUP_STAMP, DELETED_RECORDINGS_LOG, appendJobRecord, readCleanupStamp, readJobRecords, rebindMoved, softNote, unclippedRecordings, writeClipRetries, backfillVerdict, dryRun, fileIdentity, gNameOf, isPartnerName, planBackfill, recName, vNameOf, cleanupPlan, keptWords, readKeepList, runRecordingCleanup, setKeep, stampStartMs,
} from '../services/studio-ui/recording-cleanup.mjs';
import { loadDefinitions, DEFAULT_FLAGS_FILE } from '../services/flags/index.mjs';

const tmp = [];
// D406: long.json as the clipper writes it (long_video.recording_identity: resolved path; size, ino, mtimeNs).
const longDoc = (status, file) => { const id = fileIdentity(file); return { status, recordingPath: path.resolve(file), recordingId: id ? { size: id.size, ino: id.ino, mtimeNs: id.mtimeNs } : null }; };
const mk = () => { const d = safeRoot(mkdtempSync(path.join(os.tmpdir(), 'ujw-reccl-'))); tmp.push(d); return d; };
after(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });

const OFF_AIR = { sinks: [{ id: 'rec', kind: 'record', state: 'stopped' }, { id: 'yt', kind: 'stream', state: 'stopped' }] };
const T = Date.parse('2026-11-20T10:00:00Z');
const END = Date.parse('2026-11-18T22:00:00Z');

function fixture({ v = true } = {}) {
  const dataDir = mk(); const folder = mk();
  const h = path.join(folder, '2026-11-18 20-00-00 H.mkv'); writeFileSync(h, Buffer.alloc(4096, 1));
  const vf = v ? path.join(folder, '2026-11-18 20-00-00 V.mkv') : null; if (vf) writeFileSync(vf, Buffer.alloc(2048, 2));
  // D531: the recording ended 2026-11-18 22:00 UTC (its last write): its 3 days end 2026-11-21 22:00 UTC
  for (const f of [h, vf].filter(Boolean)) utimesSync(f, END / 1000, END / 1000);
  const job = (over = {}) => appendJobRecord(dataDir, { h, v: vf, type: 'review', kind: 'live', name: '2026-11-18 20-00-00 H', result: 'done', code: 0, reelsNotMade: null, at: '2026-11-18T22:00:00.000Z', ...over });
  const run = (over = {}) => runRecordingCleanup({ dataDir, folder, flagOn: true, status: OFF_AIR, state: {}, nowMs: T, ...over });
  return { dataDir, folder, h, vf, job, run };
}

describe('recording cleanup (D403)', () => {
  test('the flag is ON by default, labelled in plain words', () => {
    const f = loadDefinitions(DEFAULT_FLAGS_FILE).find((d) => d.id === CLEANUP_FLAG);
    assert.equal(f.default, true); assert.equal(f.label, 'Delete clipped recordings'); assert.equal(f.page, 'clips');
  });

  test('every condition holds: H and V deleted, logged with size and file id, one task line per batch', async () => {
    const x = fixture(); x.job();
    const tasks = [];
    const r = await x.run({ writeTask: (_d, t) => tasks.push(t) });
    assert.equal(r.ran, true);
    assert.deepEqual(r.deleted.map((d) => path.basename(d.file)).sort(), ['2026-11-18 20-00-00 H.mkv', '2026-11-18 20-00-00 V.mkv']);
    assert.ok(!existsSync(x.h) && !existsSync(x.vf));
    const log = readFileSync(path.join(x.dataDir, 'clips', DELETED_RECORDINGS_LOG), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(log.length, 2);
    for (const e of log) { assert.ok(e.size > 0); assert.match(e.fileId, /^\d+:\d+$/); assert.equal(e.reason, 'clipped-and-reviewed'); assert.equal(e.at, new Date(T).toISOString()); }
    assert.equal(tasks.length, 1); assert.match(tasks[0].title, /^Deleted 2 recordings, freed [\d.]+ GB$/);
    // A second pass finds nothing more to do.
    assert.equal((await x.run()).deleted.length, 0);
  });

  test('refused while live or recording, with an unknown state, or with the flag off', async () => {
    const x = fixture(); x.job();
    for (const [status, why] of [
      [{ sinks: [{ id: 'yt', kind: 'stream', state: 'live' }] }, 'live-or-recording'],
      [{ sinks: [{ id: 'rec', kind: 'record', state: 'live' }] }, 'live-or-recording'],
      [{ sinks: [{ id: 'yt', kind: 'stream', state: 'starting' }] }, 'live-or-recording'],
      [null, 'state-unknown'],
    ]) { const r = await x.run({ status }); assert.equal(r.refused, why); assert.equal(r.deleted.length, 0); }
    assert.equal((await x.run({ flagOn: false })).refused, 'flag-off');
    assert.ok(existsSync(x.h) && existsSync(x.vf));
  });

  test('a clip job running, queued or waiting for its answer keeps the recording', async () => {
    const x = fixture(); x.job();
    for (const state of [{ running: { h: x.h } }, { queued: [{ h: x.h, v: x.vf }] }, { asks: [{ h: x.h }] }, { queued: [{ v: x.vf }] }]) {
      const r = await x.run({ state });
      assert.deepEqual(r.kept.map((k) => k.reason), ['job-pending']); assert.equal(r.deleted.length, 0);
    }
    assert.ok(existsSync(x.h));
  });

  test('D503: one log line per kept recording per change of its reason, in plain words; kept again for the same reason: no line', async () => {
    const x = fixture(); x.job({ result: 'failed', code: 1 });
    const lines = []; const log = (l) => lines.push(l);
    await x.run({ log }); await x.run({ log });
    // D531: tried again by itself until 3 days after the recording ended, then the user is asked
    assert.deepEqual(lines.filter((l) => /kept recording/.test(l)), ['clips: kept recording 2026-11-18 20-00-00 H: Its clip job did not finish well yet: Ujwalam tries again by itself until Sat 21 Nov, then asks you.']);
    x.job({ at: '2026-11-19T01:00:00.000Z', reelsNotMade: 'the reel step did not finish; see the log' });
    await x.run({ log });
    // D531: the day its 3 days end (counted from the end of the recording), never a delete day
    assert.match(lines.filter((l) => /kept recording/.test(l)).at(-1), /^clips: kept recording 2026-11-18 20-00-00 H: Reels not made yet: Ujwalam tries again by itself until Sat 21 Nov, then asks you\. Why: the reel step did not finish; see the log$/);
    assert.equal(keptWords('long-video-not-made', 'the long video failed: the parts did not join'), 'its long video is not made (the long video failed: the parts did not join)');
    assert.equal(keptWords('some-new-reason'), 'some-new-reason', 'an unknown reason is shown as it is (still kept)');
  });

  test('D503 review 1: a name stamp in the autumn repeated hour starts at its earlier reading; a plain one is exact', () => {
    // a fake zone: UTC+2 until 2025-10-26 01:00 UTC, then UTC+1 (local 02:00-02:59 happens twice)
    const shift = Date.UTC(2025, 9, 26, 1, 0, 0);
    const offsetAt = (ms) => (ms < shift ? -120 : -60); // getTimezoneOffset sign: minutes behind UTC
    assert.equal(stampStartMs('alpha-20251026-023000', offsetAt), Date.UTC(2025, 9, 26, 0, 30, 0), 'twice: the earlier one');
    assert.equal(stampStartMs('alpha-20251026-043000', offsetAt), Date.UTC(2025, 9, 26, 3, 30, 0));
    assert.equal(stampStartMs('alpha-20251025-120000', offsetAt), Date.UTC(2025, 9, 25, 10, 0, 0));
    assert.equal(stampStartMs('no-stamp', offsetAt), null);
  });

  test('D503: a later finished whole-recording clip job supersedes an earlier failed review; a later failed review still keeps it', async () => {
    const x = fixture(); x.job({ type: 'review', result: 'failed', code: 1, at: '2026-11-18T22:00:00.000Z' }); x.job({ type: 'full', at: '2026-11-19T01:00:00.000Z' });
    assert.equal(cleanupPlan({ dataDir: x.dataDir }).find((s) => s.h === x.h).reason, null, 'the full job made clips from the whole recording after the review failed');
    const y = fixture(); y.job({ type: 'full', at: '2026-11-18T22:00:00.000Z' }); y.job({ type: 'review', result: 'failed', code: 1, at: '2026-11-19T01:00:00.000Z' });
    assert.equal(cleanupPlan({ dataDir: y.dataDir }).find((s) => s.h === y.h).reason, 'job-failed');
    const z = fixture(); z.job({ type: 'review', result: 'failed', code: 1, at: '2026-11-18T22:00:00.000Z' }); z.job({ type: 'full', result: 'failed', code: 2, at: '2026-11-19T01:00:00.000Z' });
    assert.equal(cleanupPlan({ dataDir: z.dataDir }).find((s) => s.h === z.h).reason, 'job-failed', 'a failed full job supersedes nothing');
  });

  test('a recording with no clip job (unprocessed) is never touched; a failed or reel-less last job keeps it', async () => {
    const x = fixture();
    let r = await x.run();
    assert.deepEqual([r.deleted.length, r.kept.length], [0, 0]);
    x.job({ result: 'failed', code: 1 });
    r = await x.run(); assert.deepEqual(r.kept.map((k) => k.reason), ['job-failed']);
    x.job({ at: '2026-11-19T01:00:00.000Z', reelsNotMade: 'the reel step did not finish; see the log' });
    r = await x.run(); assert.deepEqual(r.kept.map((k) => k.reason), ['reels-not-made']);
    // A full run done and a later review that failed: the review's latest result counts.
    const y = fixture(); y.job({ type: 'full' }); y.job({ type: 'review', result: 'failed', code: 2, at: '2026-11-19T00:00:00.000Z' });
    r = await y.run(); assert.deepEqual(r.kept.map((k) => k.reason), ['job-failed']);
    assert.ok(existsSync(x.h) && existsSync(y.h));
  });

  test('Codex D406 P1: with the long video on, a record without longNotMade (made before D406) is no proof: long.json must say made or too short', async () => {
    const x = fixture(); x.job(); // an old record: no longNotMade field
    let r = await x.run({ longOn: true });
    assert.deepEqual(r.kept.map((k) => k.reason), ['long-video-not-made']); assert.equal(r.deleted.length, 0);
    const dir = path.join(x.dataDir, 'clips', 'runs', '2026-11-18 20-00-00 H', 'long'); mkdirSync(dir, { recursive: true });
    for (const status of ['off', 'failed']) {
      writeFileSync(path.join(dir, 'long.json'), JSON.stringify(longDoc(status, x.h)));
      r = await x.run({ longOn: true }); assert.deepEqual(r.kept.map((k) => k.reason), ['long-video-not-made'], status);
    }
    assert.equal(cleanupPlan({ dataDir: x.dataDir, longOn: true, nowMs: T })[0].reason, 'long-video-not-made', 'the Settings list says so too');
    writeFileSync(path.join(dir, 'long.json'), JSON.stringify(longDoc('skipped', x.h)));
    r = await x.run({ longOn: true }); assert.equal(r.deleted.length, 2, 'too short counts as done');
    // made, on another session; and with the flag off the old record still counts (D403)
    const y = fixture(); y.job({ longNotMade: null });
    assert.deepEqual((await y.run({ longOn: true })).kept.map((k) => k.reason), ['long-video-not-made'], 'null is no proof either');
    const yd = path.join(y.dataDir, 'clips', 'runs', '2026-11-18 20-00-00 H', 'long'); mkdirSync(yd, { recursive: true });
    writeFileSync(path.join(yd, 'long.json'), JSON.stringify(longDoc('made', y.h)));
    assert.equal((await y.run({ longOn: true })).deleted.length, 2);
    const z = fixture(); z.job();
    assert.equal((await z.run({ longOn: false })).deleted.length, 2);
  });

  test('Codex D406 re-review: a later long video (made, for this recording) supersedes a stale longNotMade of the clip job; one of another recording does not', async () => {
    const x = fixture(); x.job({ longNotMade: 'the long video step did not finish; see the log' });
    const dir = path.join(x.dataDir, 'clips', 'runs', '2026-11-18 20-00-00 H', 'long'); mkdirSync(dir, { recursive: true });
    // Codex D406 P1: the same file name in another folder, the same path with another file, or a missing field: kept
    const other = mk(); const twin = path.join(other, path.basename(x.h)); writeFileSync(twin, Buffer.alloc(4096, 1));
    const forFile = longDoc('made', x.h);
    for (const doc of [longDoc('made', twin), { ...forFile, recordingPath: twin }, { ...forFile, recordingId: { ...forFile.recordingId, ino: '1' } },
      { ...forFile, recordingId: { ...forFile.recordingId, mtimeNs: '1' } }, { status: 'made', recordingPath: x.h }, { status: 'made', recording: path.basename(x.h) }]) {
      writeFileSync(path.join(dir, 'long.json'), JSON.stringify(doc));
      const r0 = await x.run({ longOn: true }); assert.deepEqual(r0.kept.map((k) => k.reason), ['long-video-not-made'], JSON.stringify(doc));
    }
    let r;
    writeFileSync(path.join(dir, 'long.json'), JSON.stringify(longDoc('made', x.h)));
    r = await x.run({ longOn: true }); assert.equal(r.deleted.length, 2, 'the current long.json wins over the stale record');
  });

  test('D406: the recording waits for its long highlights video; a failed one keeps it; once made it goes', async () => {
    const x = fixture();
    x.job({ longNotMade: 'the long video step did not finish; see the log' });
    let r = await x.run(); assert.deepEqual(r.kept.map((k) => k.reason), ['long-video-not-made']); assert.equal(r.deleted.length, 0);
    x.job({ at: '2026-11-19T01:00:00.000Z', longNotMade: 'part 1 did not render: boom' });
    r = await x.run(); assert.deepEqual(r.kept.map((k) => k.reason), ['long-video-not-made']);
    assert.ok(existsSync(x.h) && existsSync(x.vf));
    // H only (no V): the long video still decides (it never depends on V)
    const y = fixture({ v: false }); y.job({ longNotMade: 'failed' });
    r = await y.run(); assert.deepEqual(r.kept.map((k) => k.reason), ['long-video-not-made']);
    x.job({ at: '2026-11-19T02:00:00.000Z', longNotMade: null });
    r = await x.run(); assert.equal(r.deleted.length, 2, 'made: the latest job decides');
    // the field is strict: anything but a string or null is no proof; older records without it still count
    assert.equal(cleanupPlan({ dataDir: y.dataDir, records: [{ h: y.h, hId: fileIdentity(y.h), v: null, vId: null, type: 'full', kind: null, name: 'n', result: 'done', code: 0, reelsNotMade: null, longNotMade: 3, at: '2026-11-18T22:00:00Z' }] }).length, 0);
  });

  test('Keep for labelling: a ticked session is kept; untick and it goes; an unreadable list keeps everything', async () => {
    const x = fixture(); x.job();
    assert.deepEqual(setKeep(x.dataDir, '2026-11-18 20-00-00 H', true), ['2026-11-18 20-00-00 h']);
    let r = await x.run(); assert.deepEqual(r.kept.map((k) => k.reason), ['kept-for-labelling']);
    assert.equal(cleanupPlan({ dataDir: x.dataDir })[0].reason, 'kept-for-labelling');
    writeFileSync(path.join(x.dataDir, 'clips', 'keep-for-labelling.json'), '{ broken');
    assert.equal(readKeepList(x.dataDir).all, true);
    r = await x.run(); assert.deepEqual(r.kept.map((k) => k.reason), ['kept-for-labelling']);
    assert.throws(() => setKeep(x.dataDir, 'a', true), (e) => e.code === 'keep-unreadable');
    unlinkSync(path.join(x.dataDir, 'clips', 'keep-for-labelling.json'));
    setKeep(x.dataDir, '2026-11-18 20-00-00 H', false);
    r = await x.run(); assert.equal(r.deleted.length, 2);
    assert.throws(() => setKeep(x.dataDir, '..\\x', true), (e) => e.code === 'bad-name');
  });

  test('a path outside the recordings folder is refused (also through a junction), and nothing outside is touched', async () => {
    const x = fixture({ v: false });
    const elsewhere = mk(); const out = path.join(elsewhere, 'other H.mkv'); writeFileSync(out, 'x');
    appendJobRecord(x.dataDir, { h: out, v: null, type: 'full', kind: 'recording', name: 'other H', result: 'done', code: 0, reelsNotMade: null, at: '2026-11-18T22:00:00.000Z' });
    let r = await x.run();
    assert.deepEqual(r.kept.map((k) => k.reason), ['not-in-folder']); assert.ok(existsSync(out));
    // a junction inside the folder that leads out
    const j = path.join(x.folder, 'link'); let made = true;
    try { (await import('node:fs')).symlinkSync(elsewhere, j, 'junction'); } catch { made = false; }
    if (made) {
      const via = path.join(j, 'other H.mkv');
      appendJobRecord(x.dataDir, { h: via, v: null, type: 'full', kind: 'recording', name: 'other H', result: 'done', code: 0, reelsNotMade: null, at: '2026-11-18T22:00:00.000Z' });
      r = await x.run();
      assert.ok(r.kept.some((k) => k.file === via && ['outside-folder', 'link'].includes(k.reason)), JSON.stringify(r.kept));
      assert.ok(existsSync(out));
    }
  });

  test('a file swapped mid-check is kept (identity checked right before the delete)', async () => {
    const x = fixture({ v: false }); x.job();
    const swap = (o) => safeDeleteFile({ ...o, beforeUnlink: async () => { unlinkSync(x.h); writeFileSync(x.h, Buffer.alloc(9000, 7)); } });
    const r = await x.run({ deleteImpl: swap });
    assert.deepEqual(r.kept.map((k) => k.reason), ['file-changed']); assert.equal(r.deleted.length, 0);
    assert.equal(readFileSync(x.h).length, 9000, 'the new file is still there');
    // swapped after the move into the holding folder: put back, not deleted
    const y = fixture({ v: false }); y.job();
    const swap2 = (o) => safeDeleteFile({ ...o, beforeDelete: async (held) => { unlinkSync(held); writeFileSync(held, 'other'); } });
    const r2 = await y.run({ deleteImpl: swap2 });
    assert.deepEqual(r2.kept.map((k) => k.reason), ['file-changed']); assert.ok(existsSync(y.h));
  });

  test('a file held open by another program without delete sharing is kept (file-in-use)', async () => {
    const x = fixture({ v: false }); x.job();
    // Simulated: Node cannot open a file without delete sharing, so the rename refusal is injected.
    const r = await x.run({ deleteImpl: async () => ({ deleted: false, reason: 'file-in-use' }) });
    assert.deepEqual(r.kept.map((k) => k.reason), ['file-in-use']); assert.ok(existsSync(x.h));
  });

  test('Windows: a real program holding the file open (no delete sharing) -> file-in-use, file kept', { skip: process.platform !== 'win32' }, async () => {
    const x = fixture({ v: false }); x.job();
    const { spawn } = await import('node:child_process');
    const ready = path.join(x.dataDir, 'held.txt');
    const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `$f=[IO.File]::Open('${x.h.replace(/'/g, "''")}','Open','Read','Read'); Set-Content -LiteralPath '${ready.replace(/'/g, "''")}' 1; Start-Sleep -Seconds 20; $f.Close()`],
    { windowsHide: true, stdio: 'ignore' });
    try {
      for (let k = 0; k < 150 && !existsSync(ready); k++) await new Promise((r) => setTimeout(r, 100));
      assert.ok(existsSync(ready), 'the holder started');
      const r = await x.run();
      assert.deepEqual(r.kept.map((k) => k.reason), ['file-in-use']); assert.ok(existsSync(x.h));
    } finally { ps.kill(); }
  });

  test('the folder must exist; a missing V file is skipped and H still goes', async () => {
    const x = fixture(); x.job(); unlinkSync(x.vf);
    assert.equal((await x.run({ folder: path.join(x.folder, 'nope') })).refused, 'no-recordings-folder');
    const r = await x.run(); assert.deepEqual(r.deleted.map((d) => d.file), [x.h]);
  });
});

describe('recordings with no clip job: their clips decide (user 2026-11-20: "Delete if clips exist")', () => {
  // Fixtures in the real layout (names only): alpha-<ts>.mkv (H), alpha-v-<ts>.mkv (V), a replay/ subfolder; clips in
  // <clips>/<YYYY-MM-DD>/<game>_<kind>_<YYYYMMDD-HHMMSS>_..._v.mp4.
  const local = (y, mo, d, h, mi) => new Date(y, mo - 1, d, h, mi).getTime();
  const rec = (folder, name, endMs, n = 3000) => { const f = path.join(folder, name); writeFileSync(f, Buffer.alloc(n, 5)); utimesSync(f, endMs / 1000, endMs / 1000); return f; };
  const clip = (root, day, stamp) => { mkdirSync(path.join(root, day), { recursive: true }); writeFileSync(path.join(root, day, `codm_short_${stamp}_kills-3_01_v.mp4`), 'clip'); };
  const runFiles = (dataDir, stem, { recording = `${stem}.mkv`, ok = false, createdAt = new Date(2026, 10, 6).toISOString(), published = null } = {}) => {
    const run = path.join(dataDir, 'clips', 'runs', stem); mkdirSync(run, { recursive: true });
    writeFileSync(path.join(run, 'render.json'), JSON.stringify({ tool: 'clipper', recording, clips: [], createdAt }));
    writeFileSync(path.join(run, 'report.json'), JSON.stringify({ results: [{ id: 'c01', file: 'stream-v.mp4', ok }] }));
    if (published) writeFileSync(path.join(run, 'published.json'), JSON.stringify({ files: published.map((file) => ({ file })) }));
    else rmSync(path.join(run, 'published.json'), { force: true });
  };
  const verdicts = (dataDir) => readFileSync(path.join(dataDir, 'clips', BACKFILL_LOG), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).map((l) => [path.basename(l.file), l.decision, l.reason]);
  function world() {
    const dataDir = mk(); const folder = mk(); const clipsRoot = mk();
    const f = {
      h: rec(folder, 'alpha-20261101-200000.mkv', local(2026, 11, 1, 22, 0), 5000), v: rec(folder, 'alpha-v-20261101-200000.mkv', local(2026, 11, 1, 22, 0), 4000),
      noClips: rec(folder, 'alpha-20261102-200000.mkv', local(2026, 11, 2, 22, 0)), noClipsV: rec(folder, 'alpha-v-20261102-200000.mkv', local(2026, 11, 2, 22, 0)),
      vOnly: rec(folder, 'alpha-v-20261103-200000.mkv', local(2026, 11, 3, 22, 0)),
      kept: rec(folder, 'alpha-20261104-200000.mkv', local(2026, 11, 4, 22, 0)), keptV: rec(folder, 'alpha-v-20261104-200000.mkv', local(2026, 11, 4, 22, 0)),
      old: rec(folder, 'practice-h-1.mkv', local(2026, 11, 5, 22, 0)), // an older record-clips run (run folder rule)
    };
    mkdirSync(path.join(folder, 'replay'), { recursive: true }); f.replay = path.join(folder, 'replay', 'replay-h-20261101-201000.mkv'); writeFileSync(f.replay, 'r');
    clip(clipsRoot, '2026-11-01', '20261101-203000'); clip(clipsRoot, '2026-11-01', '20261101-213000');
    clip(clipsRoot, '2026-11-02', '20261102-233000'); // after that recording ended: outside its window
    clip(clipsRoot, '2026-11-04', '20261104-201500');
    clip(clipsRoot, '2026-11-05', '20261105-120000'); // made by the practice run; outside every alpha window
    runFiles(dataDir, 'practice-h-1', { ok: true, published: ['2026-11-05/codm_short_20261105-120000_kills-3_01_v.mp4'] });
    return { dataDir, folder, clipsDirOf: () => clipsRoot, f };
  }

  test('names: H and V of a session; clip times; V name of an H', () => {
    assert.deepEqual(recName('alpha-v-20261101-200000.mkv'), { prefix: 'alpha', v: true, g: false, stamp: '20261101-200000' });
    assert.equal(vNameOf('alpha-20261101-200000.mkv'), 'alpha-v-20261101-200000.mkv');
    assert.equal(vNameOf('practice.mkv'), 'practice-v.mkv');
  });

  test('D413 names: the clean gameplay file of a session is a partner, never an H recording', () => {
    assert.deepEqual(recName('alpha-g-20261101-200000.mkv'), { prefix: 'alpha', v: false, g: true, stamp: '20261101-200000' });
    assert.equal(gNameOf('alpha-20261101-200000.mkv'), 'alpha-g-20261101-200000.mkv');
    assert.equal(gNameOf('practice-h-20261101-200000.mkv'), 'practice-g-20261101-200000.mkv', 'the host swaps -h for -g');
    for (const n of ['alpha-v-20261101-200000.mkv', 'alpha-g-20261101-200000.mkv', 'practice.mkv']) assert.equal(gNameOf(n), null, n);
    assert.equal(isPartnerName('alpha-g-20261101-200000.mkv'), true);
    assert.equal(isPartnerName('alpha-v-20261101-200000.mkv'), true);
    assert.equal(isPartnerName('alpha-20261101-200000.mkv'), false);
    assert.equal(isPartnerName('dragon-gate-20261101-200000.mkv'), false, 'a name that only ends in g is an H recording');
  });

  test('D413: a clean gameplay file goes with its deleted H (now or in a later pass), stays with a kept H, and is never an H session', async () => {
    const w = world(); setKeep(w.dataDir, 'alpha-20261104-200000', true);
    const g1 = rec(w.folder, 'alpha-g-20261101-200000.mkv', local(2026, 11, 1, 22, 0), 6000); // H proven
    const g2 = rec(w.folder, 'alpha-g-20261102-200000.mkv', local(2026, 11, 2, 22, 0), 6000); // H kept (no clips)
    const g4 = rec(w.folder, 'alpha-g-20261104-200000.mkv', local(2026, 11, 4, 22, 0), 6000); // H kept for labelling
    const rows = dryRun({ dataDir: w.dataDir, folder: w.folder, clipsDirOf: w.clipsDirOf, nowMs: T });
    const row = (f) => rows.find((r) => r.file === f);
    assert.equal(row(g1).action, 'delete'); assert.equal(row(g1).size, 6000);
    assert.equal(row(g2).action, 'clip', 'D530: its H gets its first clip job; the clean file goes with it later'); assert.equal(row(g4).action, 'keep');
    for (const g of [g1, g2, g4]) assert.ok(existsSync(g), 'dry run deletes nothing');
    const r = await runRecordingCleanup({ dataDir: w.dataDir, folder: w.folder, flagOn: true, status: OFF_AIR, nowMs: T, clipsDirOf: w.clipsDirOf });
    assert.deepEqual(r.deleted.map((d) => path.basename(d.file)).sort(),
      ['alpha-20261101-200000.mkv', 'alpha-g-20261101-200000.mkv', 'alpha-v-20261101-200000.mkv', 'practice-h-1.mkv']);
    assert.ok(!existsSync(g1)); assert.ok(existsSync(g2)); assert.ok(existsSync(g4));
    assert.ok(!verdicts(w.dataDir).some(([n]) => /-g-/.test(n)), 'a clean gameplay file never gets a verdict of its own');
    const log = readFileSync(path.join(w.dataDir, 'clips', DELETED_RECORDINGS_LOG), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(log.find((l) => path.basename(l.file) === 'alpha-g-20261101-200000.mkv').reason, 'clean-gameplay-of-deleted');
    // a clean file that turns up after its H was deleted (e.g. in use at the first pass) goes in a later pass
    const late = rec(w.folder, 'alpha-g-20261101-200000.mkv', local(2026, 11, 1, 22, 0), 100);
    const r2 = await runRecordingCleanup({ dataDir: w.dataDir, folder: w.folder, flagOn: true, status: OFF_AIR, nowMs: T, clipsDirOf: w.clipsDirOf });
    assert.deepEqual(r2.deleted.map((d) => path.basename(d.file)), ['alpha-g-20261101-200000.mkv']); assert.ok(!existsSync(late));
    // refused while recording: nothing at all is deleted
    rec(w.folder, 'alpha-g-20261101-200000.mkv', local(2026, 11, 1, 22, 0), 100);
    const r3 = await runRecordingCleanup({ dataDir: w.dataDir, folder: w.folder, flagOn: true, status: { sinks: [{ id: 'record-clean', kind: 'record', state: 'live' }] }, nowMs: T, clipsDirOf: w.clipsDirOf });
    assert.equal(r3.refused, 'live-or-recording'); assert.ok(existsSync(late));
  });

  test('D413 review M5: a settled clean gameplay file with no H recording goes (with its sync file); a fresh one, one with an H, or one kept for labelling stays', async () => {
    const w = world();
    const orphan = rec(w.folder, 'alpha-g-20261103-200000.mkv', local(2026, 11, 3, 22, 0), 700); // no alpha-20261103-200000.*
    const orphanSync = path.join(w.folder, 'alpha-g-20261103-200000.sync.json'); writeFileSync(orphanSync, '{}');
    const orphanH = rec(w.folder, 'practice-g-20261106-200000.mkv', local(2026, 11, 6, 22, 0), 700); // practice-h-<ts> exists
    rec(w.folder, 'practice-h-20261106-200000.mkv', local(2026, 11, 6, 22, 0), 700);
    const fresh = rec(w.folder, 'alpha-g-20261107-200000.mkv', T - 60_000, 700); // still settling
    const kept = rec(w.folder, 'solo-g-20261108-200000.mkv', local(2026, 11, 8, 22, 0), 700);
    setKeep(w.dataDir, 'solo-20261108-200000', true); // second review N3: the list holds H session names
    const keptH = rec(w.folder, 'duo-g-20261109-200000.mkv', local(2026, 11, 9, 22, 0), 700);
    setKeep(w.dataDir, 'duo-h-20261109-200000', true); // the -h- spelling of the session
    const rows = dryRun({ dataDir: w.dataDir, folder: w.folder, clipsDirOf: w.clipsDirOf, nowMs: T });
    assert.equal(rows.find((r) => r.file === orphan).action, 'delete');
    assert.notEqual(rows.find((r) => r.file === orphanH)?.action, 'delete', 'its H is there: the H decides');
    assert.ok(!rows.some((r) => r.file === fresh));
    const r = await runRecordingCleanup({ dataDir: w.dataDir, folder: w.folder, flagOn: true, status: OFF_AIR, nowMs: T, clipsDirOf: w.clipsDirOf });
    assert.ok(r.deleted.some((d) => d.file === orphan)); assert.ok(!existsSync(orphan)); assert.ok(!existsSync(orphanSync), 'its sync file goes with it');
    assert.ok(existsSync(orphanH)); assert.ok(existsSync(fresh)); assert.ok(existsSync(kept), 'Keep for labelling (its H session name) still applies');
    assert.ok(existsSync(keptH), 'and with the -h- session name');
    assert.deepEqual(rows.filter((x) => x.file === kept || x.file === keptH).map((x) => x.action), ['keep', 'keep'], 'the dry run says kept');
    const log = readFileSync(path.join(w.dataDir, 'clips', DELETED_RECORDINGS_LOG), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(log.find((l) => l.file === orphan).reason, 'clean-gameplay-without-h');
  });

  test('dry run lists what would go and what stays, with sizes and reasons, and changes nothing', () => {
    const w = world(); setKeep(w.dataDir, 'alpha-20261104-200000', true);
    const before = readdirSync(w.dataDir, { recursive: true }).sort();
    const rows = dryRun({ dataDir: w.dataDir, folder: w.folder, clipsDirOf: w.clipsDirOf, nowMs: T });
    assert.deepEqual(rows.map((r) => [path.basename(r.file), r.action]), [
      ['alpha-20261101-200000.mkv', 'delete'], ['alpha-20261102-200000.mkv', 'clip'], ['alpha-20261104-200000.mkv', 'keep'],
      ['alpha-v-20261101-200000.mkv', 'delete'], ['alpha-v-20261102-200000.mkv', 'clip'], ['alpha-v-20261103-200000.mkv', 'keep'],
      ['alpha-v-20261104-200000.mkv', 'keep'], ['practice-h-1.mkv', 'delete']]);
    assert.equal(rows.find((r) => r.file === w.f.h).size, 5000);
    assert.equal(rows.find((r) => r.file === w.f.vOnly).reason, 'v-without-h');
    assert.equal(rows.find((r) => r.file === w.f.kept).reason, 'kept-for-labelling');
    assert.match(rows.find((r) => r.file === w.f.noClips).reason, /^no clip job has used it \(no-clips-in-its-time-window\): Ujwalam makes its clips by itself/, 'D530');
    assert.ok(!rows.some((r) => r.file.includes('replay')), 'the replay folder is not looked at');
    assert.deepEqual(readdirSync(w.dataDir, { recursive: true }).sort(), before, 'nothing written');
    for (const x of Object.values(w.f)) assert.ok(existsSync(x));
  });

  test('the first pass proves by clips in the window (or an old run), deletes H and V, keeps the rest, logs every verdict', async () => {
    const w = world(); setKeep(w.dataDir, 'alpha-20261104-200000', true);
    const tasks = [];
    const r = await runRecordingCleanup({ dataDir: w.dataDir, folder: w.folder, flagOn: true, status: OFF_AIR, nowMs: T, clipsDirOf: w.clipsDirOf, writeTask: (_d, t) => tasks.push(t) });
    assert.deepEqual(r.deleted.map((d) => path.basename(d.file)).sort(), ['alpha-20261101-200000.mkv', 'alpha-v-20261101-200000.mkv', 'practice-h-1.mkv']);
    assert.deepEqual(verdicts(w.dataDir), [
      ['alpha-20261101-200000.mkv', 'proven', 'clips-exist (2 clips in its time window)'], ['alpha-v-20261101-200000.mkv', 'proven', 'clips-exist (2 clips in its time window) (V of a proven H)'],
      ['alpha-20261102-200000.mkv', 'kept', 'no-clips-in-its-time-window'], ['alpha-v-20261102-200000.mkv', 'kept', 'its H is kept (no-clips-in-its-time-window)'],
      ['alpha-20261104-200000.mkv', 'proven', 'clips-exist (1 clip in its time window)'], ['alpha-v-20261104-200000.mkv', 'proven', 'clips-exist (1 clip in its time window) (V of a proven H)'],
      ['practice-h-1.mkv', 'proven', 'clips-exist'], ['alpha-v-20261103-200000.mkv', 'kept', 'v-without-h']]);
    assert.match(tasks[0].title, /^Deleted 3 recordings, freed [\d.]+ GB$/);
    for (const x of [w.f.noClips, w.f.noClipsV, w.f.vOnly, w.f.kept, w.f.keptV, w.f.replay]) assert.ok(existsSync(x));
    // a second pass adds no verdict lines for what it kept again
    await runRecordingCleanup({ dataDir: w.dataDir, folder: w.folder, flagOn: true, status: OFF_AIR, nowMs: T, clipsDirOf: w.clipsDirOf });
    assert.equal(verdicts(w.dataDir).length, 8);
  });

  test('from now on: a session still being written, just ended, or while the live clipper runs is kept; once settled it goes', async () => {
    const w = world();
    const end = Date.now() - 60_000; utimesSync(w.f.h, end / 1000, end / 1000); // "just ended" (inside the settle time)
    const opts = { dataDir: w.dataDir, folder: w.folder, flagOn: true, clipsDirOf: w.clipsDirOf };
    const writing = { sinks: [{ id: 'rec', kind: 'record', state: 'stopped', path: w.f.old }] };
    let r = await runRecordingCleanup({ ...opts, status: writing, nowMs: Date.now(), clipperBusy: true });
    assert.equal(r.deleted.length, 0, 'clipper running: nothing proven');
    r = await runRecordingCleanup({ ...opts, status: writing, nowMs: Date.now() });
    assert.ok(existsSync(w.f.h) && existsSync(w.f.v), 'just ended: kept');
    assert.ok(existsSync(w.f.old), 'the file an output names: kept');
    const plan = planBackfill({ dataDir: w.dataDir, folder: w.folder, clipsDirOf: w.clipsDirOf, nowMs: Date.now(), writing: [w.f.old] });
    assert.ok(plan.verdicts.some((v) => v.file === w.f.old && v.reason === 'being-recorded'));
    assert.ok(plan.verdicts.some((v) => v.file === w.f.h && v.reason === 'just-recorded'));
    // settled: the window is [name time, last write], so the clips of 1 Nov still count only if the end covers them
    utimesSync(w.f.h, local(2026, 11, 1, 22, 0) / 1000, local(2026, 11, 1, 22, 0) / 1000);
    r = await runRecordingCleanup({ ...opts, status: OFF_AIR, nowMs: Date.now() });
    assert.ok(r.deleted.some((d) => d.file === w.f.h));
  });

  test('a run folder that names another file proves nothing', () => {
    const w = world();
    runFiles(w.dataDir, 'practice-h-1', { recording: 'other.mkv', ok: true });
    assert.equal(backfillVerdict({ dataDir: w.dataDir, file: w.f.old, mtimeMs: Date.now(), clipsDirOf: w.clipsDirOf }).reason, 'run-is-for-another-file');
  });

  test('D406 backfill, D531: with the long video on, a proven recording gets its job record; a long video still not made after 3 days keeps and reports it, never deletes it', async () => {
    const w = world(); setKeep(w.dataDir, 'alpha-20261104-200000', true);
    const opts = { dataDir: w.dataDir, folder: w.folder, flagOn: true, status: OFF_AIR, nowMs: T, clipsDirOf: w.clipsDirOf, longOn: true };
    const plan = planBackfill({ ...opts });
    assert.equal(plan.verdicts.find((v) => v.file === w.f.h).reason, 'clips-exist (2 clips in its time window); long video not made (no long video yet)');
    assert.ok(plan.records.some((r) => r.h === w.f.h), 'D530: the record is written, so its long video gets the tries and the 3 days');
    let r = await runRecordingCleanup(opts);
    assert.equal(r.deleted.length, 0, 'never on the first pass');
    assert.deepEqual(cleanupPlan({ dataDir: w.dataDir, folder: w.folder, longOn: true, nowMs: T }).find((s) => s.h === w.f.h).reason, 'long-video-not-made');
    const long = (stem, status) => { const d = path.join(w.dataDir, 'clips', 'runs', stem, 'long'); mkdirSync(d, { recursive: true }); writeFileSync(path.join(d, 'long.json'), JSON.stringify(longDoc(status, path.join(w.folder, `${stem}.mkv`)))); };
    long('alpha-20261101-200000', 'failed'); long('practice-h-1', 'skipped');
    r = await runRecordingCleanup(opts);
    assert.deepEqual(r.deleted.map((d) => path.basename(d.file)), ['practice-h-1.mkv'], 'too short (skipped) counts as done');
    assert.ok(existsSync(w.f.h) && existsSync(w.f.v), 'a failed long video keeps the recording');
    for (const days of [3, 30]) {
      r = await runRecordingCleanup({ ...opts, nowMs: T + days * 86_400_000 });
      assert.equal(r.deleted.length, 0, `D531: never deleted while not made (${days} days later)`);
    }
    const row = cleanupPlan({ dataDir: w.dataDir, folder: w.folder, longOn: true, nowMs: T }).find((s) => s.h === w.f.h);
    assert.equal(row.overdue, true, 'ended 1 Nov: past its 3 days on 20 Nov');
    assert.equal(row.deadlineMs, local(2026, 11, 1, 22, 0) + 3 * 86_400_000);
    assert.match(row.note, /^Long video not made in 3 days: kept, not deleted\. Press Try again or Delete now \(Settings > Storage\)\./);
    assert.ok(existsSync(w.f.h) && existsSync(w.f.v) && existsSync(w.f.kept), 'Keep for labelling still wins after any number of days');
    // the flag off: the long video plays no part (the D403 behaviour)
    const w2 = world();
    assert.equal(planBackfill({ dataDir: w2.dataDir, folder: w2.folder, clipsDirOf: w2.clipsDirOf, nowMs: T, longOn: false }).verdicts.find((v) => v.file === w2.f.h).decision, 'proven');
  });

  test('the command line dry run prints and changes nothing', async () => {
    const w = world();
    const { execFileSync } = await import('node:child_process');
    const out = execFileSync(process.execPath, [path.resolve('services/studio-ui/recording-cleanup.mjs'), '--dry-run', '--data', w.dataDir, '--recordings', w.folder], { encoding: 'utf8', windowsHide: true });
    assert.match(out, /would delete \d+ file\(s\)/); assert.match(out, /Nothing was changed/);
    assert.ok(!existsSync(path.join(w.dataDir, 'clips', BACKFILL_LOG)));
  });
  test('Codex round 2: an old run made before the file now at that name proves nothing; published paths must be clips inside the clips folder', () => {
    const w = world();
    runFiles(w.dataDir, 'practice-h-1', { ok: true, createdAt: new Date(2026, 10, 4).toISOString() }); // before the file's last write (5 Nov)
    assert.equal(backfillVerdict({ dataDir: w.dataDir, file: w.f.old, mtimeMs: new Date(2026, 10, 5, 22).getTime(), clipsDirOf: w.clipsDirOf }).reason, 'run-older-than-file');
    const outside = mk(); writeFileSync(path.join(outside, 'x.mp4'), 'x');
    const root = w.clipsDirOf();
    mkdirSync(path.join(root, 'adir'), { recursive: true });
    runFiles(w.dataDir, 'practice-h-1', { ok: false, published: ['../' + path.basename(outside) + '/x.mp4', path.join(outside, 'x.mp4'), 'adir', '2026-11-01/missing.mp4'] });
    assert.equal(backfillVerdict({ dataDir: w.dataDir, file: w.f.old, mtimeMs: new Date(2026, 10, 5, 22).getTime(), clipsDirOf: w.clipsDirOf }).reason, 'no-clips');
    runFiles(w.dataDir, 'practice-h-1', { ok: false, published: ['2026-11-01/codm_short_20261101-203000_kills-3_01_v.mp4'] });
    assert.equal(backfillVerdict({ dataDir: w.dataDir, file: w.f.old, mtimeMs: new Date(2026, 10, 5, 22).getTime(), clipsDirOf: w.clipsDirOf }).reason, 'clips-exist');
  });
  test('Codex round 3: a clip belongs to one recording only; equal starts are ambiguous; report ok alone or a run made before the last write proves nothing', () => {
    const w = world();
    const mt = (h, m) => new Date(2026, 10, 10, h, m).getTime();
    const A = path.join(w.folder, 'alpha-20261110-200000.mkv'); const B = path.join(w.folder, 'alpha-20261110-210000.mkv');
    const wins = [{ file: A, start: mt(20, 0), end: mt(23, 0) }, { file: B, start: mt(21, 0), end: mt(22, 0) }];
    // a clip at 21:30 is in both windows: it belongs to B (latest start), so A is not proven by it
    assert.equal(backfillVerdict({ dataDir: w.dataDir, file: A, mtimeMs: mt(23, 0), clipsDirOf: w.clipsDirOf, times: [mt(21, 30)], windows: wins }).proven, false);
    assert.equal(backfillVerdict({ dataDir: w.dataDir, file: B, mtimeMs: mt(22, 0), clipsDirOf: w.clipsDirOf, times: [mt(21, 30)], windows: wins }).proven, true);
    const C = path.join(w.folder, 'other-20261110-200000.mkv');
    assert.equal(backfillVerdict({ dataDir: w.dataDir, file: A, mtimeMs: mt(23, 0), clipsDirOf: w.clipsDirOf, times: [mt(20, 30)], windows: [...wins, { file: C, start: mt(20, 0), end: mt(23, 0) }] }).reason, 'ambiguous-window');
    const old = new Date(2026, 10, 5, 22).getTime();
    runFiles(w.dataDir, 'practice-h-1', { ok: true }); // report ok, no clip of the run left
    assert.equal(backfillVerdict({ dataDir: w.dataDir, file: w.f.old, mtimeMs: old, clipsDirOf: w.clipsDirOf }).reason, 'no-clips');
    runFiles(w.dataDir, 'practice-h-1', { ok: true, createdAt: new Date(old - 60 * 1000).toISOString(), published: ['2026-11-05/codm_short_20261105-120000_kills-3_01_v.mp4'] });
    assert.equal(backfillVerdict({ dataDir: w.dataDir, file: w.f.old, mtimeMs: old, clipsDirOf: w.clipsDirOf }).reason, 'run-older-than-file', 'no slack');
  });
});

describe('Codex round 2: identity from the job start, identity required, the gate right before the rename', () => {
  test('a file replaced while its job ran gives no record; a job record keeps the start identity', () => {
    const x = fixture({ v: false });
    const start = fileIdentity(x.h);
    writeFileSync(x.h, Buffer.alloc(5000, 3));
    appendJobRecord(x.dataDir, { h: x.h, hId: start, v: null, type: 'full', kind: 'recording', name: 'n', result: 'done', code: 0, reelsNotMade: null, at: '2026-11-18T22:00:00.000Z' });
    assert.ok(!existsSync(path.join(x.dataDir, 'clips', 'jobs.jsonl')));
    appendJobRecord(x.dataDir, { h: x.h, hId: null, v: null, type: 'full', kind: 'recording', name: 'n', result: 'done', code: 0, reelsNotMade: null, at: '2026-11-18T22:00:00.000Z' });
    assert.ok(!existsSync(path.join(x.dataDir, 'clips', 'jobs.jsonl')), 'no start identity: no record');
  });

  test('safe delete refuses a missing required identity; the gate (state and Keep for labelling) runs right before the rename', async () => {
    const x = fixture({ v: false }); x.job();
    assert.equal((await safeDeleteFile({ file: x.h, folder: x.folder, hash: false, expectId: null, requireId: true })).reason, 'no-identity');
    // ticked Keep for labelling after the plan, before the rename
    let r = await x.run({ deleteImpl: (o) => safeDeleteFile({ ...o, beforeUnlink: async () => { setKeep(x.dataDir, '2026-11-18 20-00-00 H', true); } }) });
    assert.deepEqual(r.kept.map((k) => k.reason), ['kept-for-labelling']); assert.ok(existsSync(x.h));
    setKeep(x.dataDir, '2026-11-18 20-00-00 H', false);
    // a recording starts after the plan, before the rename
    let live = false;
    r = await x.run({ recheck: () => ({ status: live ? { sinks: [{ id: 'rec', kind: 'record', state: 'live' }] } : OFF_AIR, state: {} }),
      deleteImpl: (o) => safeDeleteFile({ ...o, beforeUnlink: async () => { live = true; } }) });
    assert.equal(r.stopped, 'live-or-recording'); assert.ok(existsSync(x.h));
    // an async recheck is not trusted
    r = await x.run({ recheck: async () => ({ status: OFF_AIR, state: {} }) });
    assert.equal(r.stopped, 'state-unknown'); assert.ok(existsSync(x.h));
  });
});
describe('Codex round 1: identity, strict lines, re-checks mid-batch, V only with the deciding jobs', () => {
  test('a file replaced at the same path after it was clipped is kept; a forged or loose line proves nothing', async () => {
    const x = fixture({ v: false }); x.job();
    writeFileSync(x.h, Buffer.alloc(4096, 9)); // same name and size, new content and time
    const t = new Date(Date.now() + 5000); (await import('node:fs')).utimesSync(x.h, t, t);
    let r = await x.run(); assert.deepEqual(r.kept.map((k) => k.reason), ['file-changed-since-clipped']); assert.ok(existsSync(x.h));
    const y = fixture({ v: false });
    const forged = [
      { h: y.h, v: null, type: 'full', name: 'n', kind: null, result: 'done', code: 0, reelsNotMade: null, at: '2026-11-18T22:00:00Z' }, // no identity
      { h: y.h, hId: { size: '4096', dev: '1', ino: '2', mtimeNs: '3' }, v: null, vId: null, type: 'full', name: 'n', kind: null, result: 'done', code: 0, reelsNotMade: null, at: '2026-11-18T22:00:00Z', extra: 1 },
      { h: 'relative.mkv', hId: { size: '1', dev: '1', ino: '2', mtimeNs: '3' }, v: null, vId: null, type: 'full', name: 'n', kind: null, result: 'done', code: 0, reelsNotMade: null, at: '2026-11-18T22:00:00Z' },
    ];
    mkdirSync(path.join(y.dataDir, 'clips'), { recursive: true });
    writeFileSync(path.join(y.dataDir, 'clips', 'jobs.jsonl'), `${forged.map((l) => JSON.stringify(l)).join('\n')}\n`);
    r = await y.run(); assert.equal(r.deleted.length, 0); assert.ok(existsSync(y.h));
    // a well-formed line with a made-up identity is not the file there now
    const okShape = { ...forged[1] }; delete okShape.extra;
    writeFileSync(path.join(y.dataDir, 'clips', 'jobs.jsonl'), `${JSON.stringify(okShape)}\n`);
    r = await y.run(); assert.deepEqual(r.kept.map((k) => k.reason), ['file-changed-since-clipped']); assert.ok(existsSync(y.h));
  });

  test('a recording or a clip job that starts mid-batch stops it; later files are kept', async () => {
    for (const [later, why] of [[{ status: { sinks: [{ id: 'rec', kind: 'record', state: 'live' }] }, state: {} }, 'live-or-recording'],
      [{ status: OFF_AIR, state: { queued: [{ h: 'C:/r/new.mkv', name: 'new' }] } }, 'jobs-changed']]) {
      const x = fixture(); x.job();
      let calls = 0;
      const r = await x.run({ recheck: () => (++calls === 1 ? { status: OFF_AIR, state: {} } : later) });
      assert.equal(r.deleted.length, 1, why); assert.equal(r.stopped, why);
      assert.deepEqual(r.kept.map((k) => k.reason), [why]);
      assert.ok(existsSync(x.vf), 'the V file was kept');
    }
  });

  test('a failed H+V run then a finished H-only run deletes H only; V needs every deciding job to list it', async () => {
    const x = fixture(); x.job({ type: 'full', result: 'failed', code: 1 });
    x.job({ type: 'full', v: null, at: '2026-11-19T01:00:00.000Z' });
    let r = await x.run();
    assert.deepEqual(r.deleted.map((d) => d.file), [x.h]); assert.ok(existsSync(x.vf));
    const y = fixture(); y.job({ type: 'full' }); y.job({ type: 'review', v: null, at: '2026-11-19T01:00:00.000Z' });
    r = await y.run();
    assert.deepEqual(r.deleted.map((d) => d.file), [y.h]); assert.ok(existsSync(y.vf));
    assert.ok(r.kept.some((k) => k.reason === 'v-not-in-every-latest-job'));
  });
});
describe('D530: moved recordings, tries and the 3 days (user 2026-12-13: "delete recordings as soon as the clips, reels and montages are processed")', () => {
  const DAY = 86_400_000;
  // a job record that names the folder the recording was in before it moved (the file now lives in x.folder)
  const movedRecord = (x, over = {}) => {
    const old = path.join(mk(), 'old place');
    const line = { h: path.join(old, path.basename(x.h)), hId: fileIdentity(x.h), v: path.join(old, path.basename(x.vf)), vId: fileIdentity(x.vf), type: 'full', kind: 'recording', name: '2026-11-18 20-00-00 H', result: 'done', code: 0, reelsNotMade: null, at: '2026-11-18T22:00:00.000Z', ...over };
    mkdirSync(path.join(x.dataDir, 'clips'), { recursive: true });
    writeFileSync(path.join(x.dataDir, 'clips', 'jobs.jsonl'), `${JSON.stringify(line)}\n`, { flag: 'a' });
    return line;
  };

  test('a job record from before the folder moved finds its file by its identity; a file merely named the same does not', async () => {
    const x = fixture(); const line = movedRecord(x);
    assert.deepEqual(readJobRecords(x.dataDir, x.folder).map((r) => [r.h, r.v]), [[x.h, x.vf]]);
    assert.deepEqual(readJobRecords(x.dataDir, null).map((r) => r.h), [line.h], 'no folder: as written');
    const r = await x.run();
    assert.deepEqual(r.deleted.map((d) => d.file).sort(), [x.h, x.vf].sort(), 'deleted where it is now, through safe delete');
    // another file with the same name (other content, other identity): not this record's
    const y = fixture(); const other = { ...movedRecord(y), hId: { size: '4096', dev: '1', ino: '2', mtimeNs: '3' } };
    assert.equal(rebindMoved([other], y.folder)[0].h, other.h);
    writeFileSync(path.join(y.dataDir, 'clips', 'jobs.jsonl'), `${JSON.stringify(other)}\n`);
    assert.equal((await y.run()).deleted.length, 0); assert.ok(existsSync(y.h));
    // a record whose old path still exists is never moved
    assert.equal(rebindMoved([{ ...line, h: x.folder }], mk())[0].h, x.folder);
  });

  test('a long.json written before the folder moved still proves the long video (same identity)', async () => {
    const x = fixture(); movedRecord(x);
    const dir = path.join(x.dataDir, 'clips', 'runs', '2026-11-18 20-00-00 H', 'long'); mkdirSync(dir, { recursive: true });
    const doc = longDoc('made', x.h);
    writeFileSync(path.join(dir, 'long.json'), JSON.stringify({ ...doc, recordingPath: path.join(mk(), 'gone', path.basename(x.h)) }));
    assert.equal((await x.run({ longOn: true })).deleted.length, 2);
    // the old path is still there (a different file): not proof
    const y = fixture(); y.job();
    const yd = path.join(y.dataDir, 'clips', 'runs', '2026-11-18 20-00-00 H', 'long'); mkdirSync(yd, { recursive: true });
    const twin = path.join(mk(), path.basename(y.h)); writeFileSync(twin, 'x');
    writeFileSync(path.join(yd, 'long.json'), JSON.stringify({ ...longDoc('made', y.h), recordingPath: twin }));
    assert.deepEqual((await y.run({ longOn: true })).kept.map((k) => k.reason), ['long-video-not-made']);
  });

  test('D531 reels not made: kept on every pass, reported past its 3 days (counted from the end of the recording), never deleted by the cleanup', async () => {
    const dataDir = mk(); const folder = mk();
    const put = (n, size) => { const f = path.join(folder, n); writeFileSync(f, Buffer.alloc(size, 1)); return f; };
    const h = put('alpha-20261118-200000.mkv', 4096); const v = put('alpha-v-20261118-200000.mkv', 2048);
    const g = put('alpha-g-20261118-200000.mkv', 1024); const sync = put('alpha-g-20261118-200000.sync.json', 2);
    for (const f of [h, v, g]) utimesSync(f, END / 1000, END / 1000);
    appendJobRecord(dataDir, { h, v, type: 'full', kind: 'recording', name: 'alpha-20261118-200000', result: 'done', code: 0, reelsNotMade: 'the reel step did not finish', at: '2026-11-18T22:00:00.000Z' });
    const run = (nowMs) => runRecordingCleanup({ dataDir, folder, flagOn: true, status: OFF_AIR, state: {}, nowMs });
    let r = await run(T);
    assert.deepEqual(r.kept.map((k) => k.reason), ['reels-not-made']);
    assert.match(r.kept[0].detail, /the reel step did not finish/);
    const p = cleanupPlan({ dataDir, folder, nowMs: T + DAY });
    assert.equal(p[0].deadlineMs, END + 3 * DAY, 'counted from the end of the recording');
    assert.equal(p[0].overdue, false); assert.equal(p[0].deleteAtMs, null, 'no delete day any more');
    assert.match(p[0].note, /^Reels not made yet: Ujwalam tries again by itself until Sat 21 Nov, then asks you\. Why: the reel step did not finish$/);
    for (const days of [2, 3, 10]) { r = await run(T + days * DAY); assert.equal(r.deleted.length, 0, `kept ${days} days later`); }
    assert.ok([h, v, g, sync].every((f) => existsSync(f)), 'nothing deleted: H, V, clean gameplay and its sync file are all kept');
    const late = cleanupPlan({ dataDir, folder, nowMs: END + 3 * DAY });
    assert.equal(late[0].overdue, true, 'past its deadline: overdue (reported)');
    assert.match(late[0].note, /^Reels not made in 3 days: kept, not deleted\. Press Try again or Delete now \(Settings > Storage\)\. Why: the reel step did not finish$/);
    assert.ok(!existsSync(path.join(dataDir, 'clips', DELETED_RECORDINGS_LOG)), 'no delete was logged');
  });

  test('D531 each pass stamps the cleanup (the health check reads it); a refused pass says why', async () => {
    const x = fixture(); x.job({ reelsNotMade: 'first' });
    await x.run();
    assert.deepEqual(readCleanupStamp(x.dataDir), { lastTryMs: T, lastRanMs: T, refused: null });
    await x.run({ nowMs: T + DAY, status: { sinks: [{ id: 'rec', kind: 'record', state: 'live' }] } });
    assert.deepEqual(readCleanupStamp(x.dataDir), { lastTryMs: T + DAY, lastRanMs: T, refused: 'live-or-recording' });
    writeFileSync(path.join(x.dataDir, 'clips', CLEANUP_STAMP), '{ broken');
    assert.deepEqual(readCleanupStamp(x.dataDir), { lastTryMs: null, lastRanMs: null, refused: null }, 'unreadable: no proof the cleanup ran');
  });

  test('D531 a failed clip job: kept while it is tried again, kept and reported after its 3 days, never deleted; Keep for labelling wins', async () => {
    const x = fixture(); x.job({ type: 'full', result: 'failed', code: 2 });
    let r = await x.run({ nowMs: T + 30 * DAY });
    assert.deepEqual(r.kept.map((k) => k.reason), ['job-failed']);
    assert.match(cleanupPlan({ dataDir: x.dataDir, folder: x.folder, nowMs: T })[0].note, /^Its clip job did not finish well yet: Ujwalam tries again by itself until Sat 21 Nov, then asks you\.$/);
    writeClipRetries(x.dataDir, { '2026-11-18 20-00-00 h': { tries: 5, atMs: T } });
    r = await x.run({ nowMs: T + 30 * DAY }); assert.deepEqual(r.kept.map((k) => k.reason), ['job-failed'], 'any number of tries: still kept');
    assert.equal(cleanupPlan({ dataDir: x.dataDir, folder: x.folder, nowMs: T + 30 * DAY })[0].overdue, true);
    setKeep(x.dataDir, '2026-11-18 20-00-00 H', true);
    r = await x.run({ nowMs: T + 30 * DAY }); assert.deepEqual(r.kept.map((k) => k.reason), ['kept-for-labelling']);
    setKeep(x.dataDir, '2026-11-18 20-00-00 H', false);
    r = await x.run({ nowMs: T + 60 * DAY });
    assert.equal(r.deleted.length, 0); assert.ok(existsSync(x.h) && existsSync(x.vf));
    assert.ok(existsSync(path.join(x.dataDir, 'clips', CLIP_RETRY_FILE)));
  });

  test('the automatic cleanup logs to storage/cleared.jsonl as "recordings"; the Storage page\'s own clear does not log twice', async () => {
    const x = fixture(); x.job();
    await x.run();
    const lines = readFileSync(path.join(x.dataDir, 'storage', 'cleared.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.length, 1);
    assert.deepEqual([lines[0].category, lines[0].removed, lines[0].auto], ['recordings', 2, true]);
    assert.ok(lines[0].freedBytes > 0); assert.match(lines[0].message, /^Freed [\d.]+ GB \(raw recordings\)$/);
    const y = fixture(); y.job();
    await y.run({ clearedLog: false });
    assert.ok(!existsSync(path.join(y.dataDir, 'storage', 'cleared.jsonl')));
  });

  test('unclippedRecordings: settled H recordings no clip job used, oldest first, with their V; not the ones written now or proven', () => {
    const f = (n) => path.join('C:/r', n);
    const verdicts = [
      { file: f('alpha-20261209-163917.mkv'), decision: 'kept', reason: 'no-clips-in-its-time-window', session: 'alpha-20261209-163917', size: 3 },
      { file: f('alpha-20261125-202128.mkv'), decision: 'kept', reason: 'no-run-folder', session: 'alpha-20261125-202128', size: 1 },
      { file: f('alpha-v-20261125-202128.mkv'), decision: 'kept', reason: 'its H is kept (no-run-folder)', session: 'alpha-20261125-202128' },
      { file: f('alpha-20261213-190109.mkv'), decision: 'kept', reason: 'being-recorded', session: 'alpha-20261213-190109' },
      { file: f('alpha-20261212-190109.mkv'), decision: 'kept', reason: 'just-recorded', session: 'alpha-20261212-190109' },
      { file: f('alpha-20261211-190109.mkv'), decision: 'proven', reason: 'clips-exist', session: 'alpha-20261211-190109' },
      { file: f('alpha-g-20261125-202128.mkv'), decision: 'kept', reason: 'no-clips', session: 'alpha-20261125-202128' },
    ];
    const has = new Set([path.resolve(f('alpha-v-20261125-202128.mkv'))]);
    assert.deepEqual(unclippedRecordings({ verdicts, exists: (p) => has.has(path.resolve(p)) }), [
      { h: f('alpha-20261125-202128.mkv'), v: path.join('C:/r', 'alpha-v-20261125-202128.mkv'), name: 'alpha-20261125-202128', size: 1 },
      { h: f('alpha-20261209-163917.mkv'), v: null, name: 'alpha-20261209-163917', size: 3 }]);
  });

  test('D530 the 3-day note says the clipper reason without a file path', () => {
    const n = softNote('long-video-not-made', { detail: "the long video failed: PermissionError: the file is in use: 'X:\\\\placeholder\\\\rec.mkv'", deadlineMs: Date.parse('2026-12-16T12:00:00Z') });
    assert.match(n, /^Long video not made yet: Ujwalam tries again by itself until Wed 16 Dec, then asks you\. Why: the long video failed: PermissionError: the file is in use: the file$/);
    const cut = softNote('long-video-not-made', { detail: "in use: 'X:\\\\placeholder\\\\a-very-long-folder", deadlineMs: Date.parse('2026-12-16T12:00:00Z'), overdue: true });
    assert.match(cut, /^Long video not made in 3 days: kept, not deleted\./);
    assert.ok(cut.endsWith('Why: in use: the file'), 'a path cut short by the clipper is still left out');
  });
});
