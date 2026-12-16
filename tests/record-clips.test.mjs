// SPDX-License-Identifier: GPL-3.0-or-later
// Clips from recordings and streams (D283, D284): stopped recordings, the user's choices (ask / after / while / off,
// for recordings and for streams), the clipper argv, live pause, the answer to "make clips?", requeue after a restart.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CAPTIONS_SKIPPED, CLIP_MAKER_FIX, clipRunSpec, clipTools, countClips, countSaves, createRecordClips, finishedRecording, PENDING_RECORDING_FILE, isLive, jobStages, failureNote, notMadeNote, jobAction, lastErrorLine, liveClipperTask, longNotMade, packCheckWanted, parsePace, parseWarn, readFailures, GAP_RUNS, mergeGaps, deterministicFailure, recordFailure, HELD_STARTS_NOTE, parseProgress, reelsNotMade, stageWords, trainNote, runLogName, logSince, LOG_ROTATE_BYTES, LONG_RETRY_FILE, readLongRetries, heldNoteOf, heldTextOf, median, workEnd, workHold, workNow, workSkip, workStage, workStart } from '../services/studio-ui/record-clips.mjs';
import { folderProblem, readSettings, settingsProblems, writeSettings } from '../services/studio-ui/user-settings.mjs';
import { appendJobRecord, cleanupPlan, fileIdentity } from '../services/studio-ui/recording-cleanup.mjs';

const RUNGS = [{ id: 'rec-h', canvas: 'H' }, { id: 'rec-v', canvas: 'V' }];
const st = (state, { stream = 'stopped', h = 'C:/r/practice-h-1.mkv', v = 'C:/r/practice-v-1.mkv' } = {}) => ({
  rungs: RUNGS,
  sinks: [
    { id: 'practice-h', kind: 'record', rung: 'rec-h', state, path: h },
    { id: 'practice-v', kind: 'record', rung: 'rec-v', state, path: v },
    { id: 'yt', kind: 'stream', rung: 'rec-h', state: stream },
  ],
});

// D442 (Codex review): a task id ends in its job's own id (8 hex), so tests find the task by its name part.
const readTask = (dataDir, prefix) => { const dir = path.join(dataDir, 'tasks'); const all = readdirSync(dir).filter((x) => new RegExp(`^${prefix.replace(/[.]/g, '\\.')}-[0-9a-f]{8}\\.json$`).test(x)).map((x) => JSON.parse(readFileSync(path.join(dir, x), 'utf8'))); if (!all.length) throw new Error(`no task ${prefix}`); return all.sort((a, b) => a.updatedAt - b.updatedAt).at(-1); }; // the newest job of that name

test('finishedRecording: active then stopped gives the H and V files; anything else gives null', () => {
  assert.deepEqual(finishedRecording(st('live'), st('stopped')), { h: 'C:/r/practice-h-1.mkv', v: 'C:/r/practice-v-1.mkv' });
  assert.equal(finishedRecording(null, st('stopped')), null);
  assert.equal(finishedRecording(st('stopped'), st('stopped')), null);
  assert.equal(finishedRecording(st('live'), st('live')), null);
  assert.equal(finishedRecording(st('live', { h: null }), st('stopped', { h: null })), null, 'no H file: nothing to clip');
  assert.equal(isLive(st('stopped', { stream: 'retrying' })), true);
  assert.equal(isLive(st('stopped')), false);
});

// --- ui settings (D290) ---
test('settings ui.motion (D290): system | on | off, written and read back; absent until chosen; bad values refused', () => {
  const d = mkdtempSync(path.join(os.tmpdir(), 'ujw-set-ui-'));
  try {
    assert.equal(readSettings(d).ui, undefined, 'nothing chosen: no ui block');
    assert.deepEqual(settingsProblems({ ui: { motion: 'off' } }), []);
    assert.deepEqual(settingsProblems({ ui: { motion: 'system' } }), []);
    assert.deepEqual(settingsProblems({ ui: { motion: 'fast' } }), ['ui.motion must be one of system, on, off']);
    assert.match(settingsProblems({ ui: { shine: 1 } })[0], /unknown ui setting shine/);
    assert.match(settingsProblems({ ui: 'off' })[0], /ui must be an object/);
    writeSettings(d, { ui: { motion: 'off' } });
    assert.deepEqual(readSettings(d).ui, { motion: 'off' });
    writeSettings(d, { clips: { live: 'while' } });
    assert.deepEqual(readSettings(d).ui, { motion: 'off' }, 'a clips change keeps the ui choice');
    writeFileSync(path.join(d, 'settings.json'), JSON.stringify({ ui: { motion: 'wild' } }));
    assert.equal(readSettings(d).ui, undefined, 'an invalid value in the file is ignored');
  } finally { rmSync(d, { recursive: true, force: true }); }
});
// --- end ui settings ---

test('settings: defaults ask/ask, plain folders only, bad values refused, merge on write', () => {
  const d = mkdtempSync(path.join(os.tmpdir(), 'ujw-set-'));
  try {
    const gate = { top3: true, minKills: null }; // D286 proposed defaults (tests/user-settings-match-gate.test.mjs)
    assert.deepEqual(readSettings(d), { exists: false, clips: { recording: 'ask', live: 'ask', recordLive: true, cleanGameplay: true, cleanGameplayPauseLive: true, matchGate: gate }, folders: { recordings: null, clips: null } });
    assert.deepEqual(settingsProblems({ clips: { recordLive: 'yes' } }), ['clips.recordLive must be true or false'], 'LC2: a plain on/off');
    assert.deepEqual(settingsProblems({ clips: { recordLive: false } }), []);
    assert.deepEqual(settingsProblems({ clips: { goEasy: 'on' } }), ['clips.goEasy must be true or false'], 'job pacing switch');
    assert.deepEqual(settingsProblems({ clips: { goEasy: false } }), []);
    assert.deepEqual(settingsProblems({ clips: { recording: 'sometimes' } }), ['clips.recording must be one of ask, after, while, off']);
    assert.match(settingsProblems({ folders: { clips: 'relative\\x' } })[0], /full path/);
    assert.match(settingsProblems({ folders: { clips: path.join(d, 'app', 'clips') } }, { forbidden: [path.join(d, 'app')] })[0], /may not be inside/);
    assert.match(settingsProblems({ colour: 1 })[0], /unknown setting/);
    assert.equal(folderProblem(null), null, 'null = the default folder');
    writeSettings(d, { clips: { live: 'while' } });
    const clips = path.join(d, 'my clips');
    writeSettings(d, { folders: { clips } });
    assert.deepEqual(readSettings(d), { exists: true, clips: { recording: 'ask', live: 'while', recordLive: true, cleanGameplay: true, cleanGameplayPauseLive: true, matchGate: gate }, folders: { recordings: null, clips } });
    writeSettings(d, { clips: { recordLive: false } });
    assert.equal(readSettings(d).clips.recordLive, false, 'LC2: off is kept');
    assert.equal(readSettings(d).clips.live, 'while', 'and the other clip choices with it');
    assert.ok(existsSync(clips), 'the chosen folder is made');
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('clipRunSpec: whole recording (after) and moments found while it ran (while)', () => {
  const root = 'C:/clip';
  const has = (set) => (p) => set.some((x) => path.resolve(p) === path.resolve(x));
  const script = path.join(root, 'services', 'clip', 'clipper.py');
  const gpu = path.join(root, '.venv-gpu', 'Scripts', 'python.exe');
  assert.match(clipRunSpec({ clipRoot: null, dataDir: 'D', job: { type: 'full', h: 'a', name: 'a' } }).reason, /not set up/);
  assert.match(clipRunSpec({ clipRoot: root, dataDir: 'D', job: { type: 'full', h: 'a', name: 'a' }, exists: has([script]) }).reason, /missing/);
  // no Python in the root (a damaged install; builds carry runtime\python since 2026-11-19): plain reason, a fix, which part
  const noPy = clipTools({ clipRoot: root, exists: has([script]) });
  assert.deepEqual([noPy.py, noPy.missing, noPy.fix], [null, 'python', CLIP_MAKER_FIX]);
  assert.match(noPy.reason, /Python is missing \(no runtime\\python\\python\.exe in /);
  // the bundled Python is used when there is no developer venv; a venv wins in a checkout
  const bundled = path.join(root, 'runtime', 'python', 'python.exe');
  assert.equal(clipTools({ clipRoot: root, exists: has([script, bundled]) }).py, bundled);
  assert.equal(clipTools({ clipRoot: root, exists: has([script, bundled, gpu]) }).py, gpu);
  assert.deepEqual([clipTools({ clipRoot: root, exists: has([gpu]) }).missing, clipTools({ clipRoot: null }).missing, clipTools({ clipRoot: root, exists: has([script, gpu]) }).missing], ['script', 'root', null]);
  const r = clipRunSpec({ clipRoot: root, dataDir: 'D', outRoot: 'E:/clips', job: { type: 'full', h: 'C:/r/h.mkv', v: 'C:/r/v.mkv', name: 'h' }, exists: has([script, gpu]) });
  assert.equal(r.spec.exe, gpu);
  assert.deepEqual(r.spec.argv, ['-I', script, '--data-dir', 'D', 'run', '--detect', '--threads', '4', '--encoder', 'h264_nvenc',
    '--recording', 'C:/r/h.mkv', '--v-recording', 'C:/r/v.mkv', '--montage', '--publish', 'E:/clips', '--out', path.join('D', 'clips', 'runs', 'h')]);
  assert.equal(r.spec.out, path.join('D', 'clips', 'runs', 'h'), 'the run works in app data');
  assert.equal(r.spec.folder, 'E:/clips', 'only finished videos go to the clips folder');
  const noV = clipRunSpec({ clipRoot: root, dataDir: 'D', outRoot: 'E:/clips', job: { type: 'full', h: 'C:/r/h.mkv', name: 'h' }, exists: has([script, gpu]) });
  assert.ok(!noV.spec.argv.includes('--montage'), 'no V recording: no montage');
  const job = { type: 'review', since: '2026-11-08T10:00:00.000Z', until: '2026-11-08T11:00:00.000Z', name: 'live-1' };
  assert.match(clipRunSpec({ clipRoot: root, dataDir: 'D', job, saves: null, exists: has([script, gpu]) }).reason, /no moments/);
  const rv = clipRunSpec({ clipRoot: root, dataDir: 'D', outRoot: 'E:/clips', job, saves: 'D/live-clips/s1', exists: has([script, gpu]) });
  assert.deepEqual(rv.spec.argv.slice(4), ['live-review', '--saves', 'D/live-clips/s1', '--since', job.since, '--until', job.until, '--encoder', 'h264_nvenc',
    '--publish', 'E:/clips', '--drop-used-saves', '--out', path.join('D', 'clips', 'runs', 'live-1')]);
  // D304 proposed: a stream that was recorded gives live-review its H recording, so the match gate applies.
  const withRec = clipRunSpec({ clipRoot: root, dataDir: 'D', outRoot: 'E:/clips', job: { ...job, h: 'C:/r/h.mkv', v: 'C:/r/v.mkv' }, saves: 'D/live-clips/s1', exists: has([script, gpu, 'C:/r/h.mkv']) });
  assert.deepEqual(withRec.spec.argv.slice(4), ['live-review', '--saves', 'D/live-clips/s1', '--since', job.since, '--until', job.until,
    '--recording', 'C:/r/h.mkv', '--threads', '4', '--encoder', 'h264_nvenc', '--publish', 'E:/clips', '--drop-used-saves', '--out', path.join('D', 'clips', 'runs', 'live-1')]);
  assert.ok(!withRec.spec.argv.includes('--montage'), 'a V recording that is gone: no montage');
  // D322 proposed (user 2026-11-10: no montage clips from a recorded stream): H and V there -> montage after the shorts.
  const withV = clipRunSpec({ clipRoot: root, dataDir: 'D', outRoot: 'E:/clips', job: { ...job, h: 'C:/r/h.mkv', v: 'C:/r/v.mkv' }, saves: 'D/live-clips/s1', exists: has([script, gpu, 'C:/r/h.mkv', 'C:/r/v.mkv']) });
  assert.deepEqual(withV.spec.argv.slice(4), ['live-review', '--saves', 'D/live-clips/s1', '--since', job.since, '--until', job.until,
    '--recording', 'C:/r/h.mkv', '--threads', '4', '--v-recording', 'C:/r/v.mkv', '--montage', '--encoder', 'h264_nvenc', '--publish', 'E:/clips',
    '--drop-used-saves', '--out', path.join('D', 'clips', 'runs', 'live-1')]);
  const vOnly = clipRunSpec({ clipRoot: root, dataDir: 'D', outRoot: 'E:/clips', job: { ...job, h: 'C:/r/h.mkv', v: 'C:/r/v.mkv' }, saves: 'D/live-clips/s1', exists: has([script, gpu, 'C:/r/v.mkv']) });
  assert.ok(!vOnly.spec.argv.includes('--montage'), 'no H recording: no detector hits, no montage');
  const goneRec = clipRunSpec({ clipRoot: root, dataDir: 'D', outRoot: 'E:/clips', job: { ...job, h: 'C:/r/h.mkv' }, saves: 'D/live-clips/s1', exists: has([script, gpu]) });
  assert.ok(!goneRec.spec.argv.includes('--recording'), 'a recording that is gone: no gate input, every save kept');
  // 2026-11-10: the H recording is a canvas; the project's game layer places the detector boxes (D235).
  const P = 'D/projects/alpha.project.json';
  const withProj = clipRunSpec({ clipRoot: root, dataDir: 'D', outRoot: 'E:/clips', job: { ...job, h: 'C:/r/h.mkv' }, saves: 'D/live-clips/s1', project: P, exists: has([script, gpu, 'C:/r/h.mkv', P]) });
  assert.deepEqual(withProj.spec.argv.slice(withProj.spec.argv.indexOf('--recording'), withProj.spec.argv.indexOf('--encoder')), ['--recording', 'C:/r/h.mkv', '--threads', '4', '--project', P]);
  const fullProj = clipRunSpec({ clipRoot: root, dataDir: 'D', outRoot: 'E:/clips', job: { type: 'full', h: 'C:/r/h.mkv', name: 'h' }, project: P, exists: has([script, gpu, P]) });
  assert.deepEqual(fullProj.spec.argv.slice(fullProj.spec.argv.indexOf('--recording'), fullProj.spec.argv.indexOf('--publish')), ['--recording', 'C:/r/h.mkv', '--project', P]);
  const noProj = clipRunSpec({ clipRoot: root, dataDir: 'D', outRoot: 'E:/clips', job: { type: 'full', h: 'C:/r/h.mkv', name: 'h' }, project: P, exists: has([script, gpu]) });
  assert.ok(!noProj.spec.argv.includes('--project'), 'a missing project file is not passed');
});

function setup() {
  const d = mkdtempSync(path.join(os.tmpdir(), 'ujw-rc-'));
  const root = path.join(d, 'repo');
  mkdirSync(path.join(root, 'services', 'clip'), { recursive: true });
  mkdirSync(path.join(root, '.venv', 'Scripts'), { recursive: true });
  writeFileSync(path.join(root, 'services', 'clip', 'clipper.py'), '');
  writeFileSync(path.join(root, '.venv', 'Scripts', 'python.exe'), '');
  const rec = path.join(d, 'rec');
  mkdirSync(rec);
  const h = path.join(rec, 'practice-h-1.mkv'); const v = path.join(rec, 'practice-v-1.mkv');
  writeFileSync(h, ''); writeFileSync(v, '');
  const dataDir = path.join(d, 'core');
  mkdirSync(dataDir);
  const spawned = [];
  const spawnFn = (exe, argv, o) => { const c = new EventEmitter(); c.kill = () => { c.killed = true; setImmediate(() => c.emit('exit', 1)); }; spawned.push({ exe, argv, o, c }); return c; };
  const lines = [];
  let t = Date.parse('2026-11-08T10:00:00Z');
  return {
    d, root, h, v, dataDir, spawned, spawnFn, lines, log: (l) => lines.push(l),
    now: () => t, advance: (ms) => { t += ms; },
    status: () => JSON.parse(readFileSync(path.join(dataDir, 'clips', 'status.json'), 'utf8')),
    worker: () => JSON.parse(readFileSync(path.join(dataDir, 'clips', 'live-worker.json'), 'utf8')),
    S: (state, o = {}) => st(state, { h, v, ...o }),
  };
}
const tick = () => new Promise((r) => setImmediate(r));
const make = (s) => createRecordClips({ clipRoot: s.root, dataDir: s.dataDir, log: s.log, spawnFn: s.spawnFn, now: s.now });
/** D442: sets the next-start choice of every unfinished job in status.json (as the control route would). */
/** D502: one learning-store session with (or without) a confirmed answer from review (pack_tune.py's layout). */
const labelSession = (dataDir, name, confirmed = true) => {
  const d = path.join(dataDir, 'learning-store', name); mkdirSync(d, { recursive: true });
  writeFileSync(path.join(d, 'labels.jsonl'), JSON.stringify({ action: confirmed ? 'confirmed' : 'skipped', source: 'review', ref: { item: 'i1', value: 'VICTORY' }, at: '2026-12-06T10:00:00Z' }) + '\n');
};
const setNext = (s, v) => { const f = path.join(s.dataDir, 'clips', 'status.json'); const j = JSON.parse(readFileSync(f, 'utf8')); for (const q of [j.running, ...(j.queued ?? [])]) if (q) { q.nextStart = v; q.nextStartChosen = true; } writeFileSync(f, JSON.stringify(j)); }; // the user's own Next start choice

test('after: a stopped recording is clipped whole, hidden, then counted; off: nothing', async () => {
  const s = setup();
  try {
    writeSettings(s.dataDir, { clips: { recording: 'off', live: 'off' } });
    const rc = make(s);
    rc.feed(s.S('live')); rc.feed(s.S('stopped'));
    assert.equal(s.spawned.length, 0, 'off: nothing');
    writeSettings(s.dataDir, { clips: { recording: 'after' } });
    rc.feed(s.S('live')); s.advance(8 * 60000); rc.feed(s.S('stopped'));
    assert.equal(s.spawned.length, 1);
    assert.equal(s.spawned[0].o.windowsHide, true);
    assert.ok(s.spawned[0].argv.includes('--detect'));
    assert.equal(s.status().running.minutes, 8);
    const out = path.join(s.dataDir, 'clips', 'runs', 'practice-h-1');
    assert.equal(s.spawned[0].argv[s.spawned[0].argv.indexOf('--out') + 1], out);
    mkdirSync(path.join(out, 'clips', 'c01'), { recursive: true });
    writeFileSync(path.join(out, 'clips', 'c01', 'stream-v.mp4'), '');
    assert.equal(countClips(out), 1, 'older run folder: the rendered videos');
    writeFileSync(path.join(out, 'published.json'), JSON.stringify({ files: [{ file: 'a' }, { file: 'b' }] }));
    mkdirSync(path.join(out, 'montage'));
    writeFileSync(path.join(out, 'montage', 'published.json'), JSON.stringify({ files: [{ file: 'm' }] }));
    assert.equal(countClips(out), 3, 'published videos (short clips + montages)');
    mkdirSync(path.join(out, 'long')); writeFileSync(path.join(out, 'long', 'long.json'), JSON.stringify({ status: 'made' })); // D406
    s.spawned[0].c.emit('exit', 0);
    assert.equal(s.status().state, 'idle');
    assert.deepEqual(s.status().last, { name: 'practice-h-1', kind: 'recording', result: 'done', code: 0, clips: 3, out, folder: path.join(s.dataDir, 'clips') });
  } finally { rmSync(s.d, { recursive: true, force: true }); }
});

test('ask: a question per recording; yes + remember sets "after"; no makes nothing', async () => {
  const s = setup();
  try {
    const rc = make(s); // no settings file: ask
    rc.feed(s.S('live')); rc.feed(s.S('stopped'));
    assert.equal(s.spawned.length, 0);
    const [ask] = s.status().asks;
    assert.equal(ask.kind, 'recording');
    writeFileSync(path.join(s.dataDir, 'clips', 'answer.json'), JSON.stringify({ id: ask.id, make: true, remember: true }));
    rc.feed(s.S('stopped'));
    assert.equal(s.spawned.length, 1, 'yes: clips are made');
    assert.equal(readSettings(s.dataDir).clips.recording, 'after', 'remember: from now on automatically');
    assert.equal(s.status().asks.length, 0);
    assert.ok(!existsSync(path.join(s.dataDir, 'clips', 'answer.json')), 'the answer is used once');
    // a stream: asked about separately (live setting), "no" makes nothing
    s.spawned[0].c.emit('exit', 0);
    rc.feed(s.S('live', { stream: 'live' })); rc.feed(s.S('stopped'));
    const [a2] = s.status().asks;
    assert.equal(a2.kind, 'live', 'a recording during a stream counts as live');
    writeFileSync(path.join(s.dataDir, 'clips', 'answer.json'), JSON.stringify({ id: a2.id, make: false }));
    rc.feed(s.S('stopped'));
    assert.equal(s.spawned.length, 1);
    assert.equal(readSettings(s.dataDir).clips.live, 'ask', 'not remembered');
  } finally { rmSync(s.d, { recursive: true, force: true }); }
});

test('ask: a clip look chosen for this one recording reaches the clipper (UJWALAM_CLIP_LOOK); nothing is saved (D411)', async () => {
  const s = setup();
  try {
    const rc = make(s);
    rc.feed(s.S('live')); rc.feed(s.S('stopped'));
    const [ask] = s.status().asks;
    const look = { music: 'drop', transitions: 'off', name: 'corner-tag' };
    writeFileSync(path.join(s.dataDir, 'clips', 'answer.json'), JSON.stringify({ id: ask.id, make: true, look }));
    rc.feed(s.S('stopped'));
    assert.equal(s.spawned.length, 1);
    assert.deepEqual(JSON.parse(s.spawned[0].o.env.UJWALAM_CLIP_LOOK), look);
    assert.equal('look' in readSettings(s.dataDir).clips, false, 'the one-clip choice is not saved');
    s.spawned[0].c.emit('exit', 0);
    rc.feed(s.S('live')); rc.feed(s.S('stopped'));
    const [a2] = s.status().asks;
    writeFileSync(path.join(s.dataDir, 'clips', 'answer.json'), JSON.stringify({ id: a2.id, make: true }));
    rc.feed(s.S('stopped'));
    assert.equal(s.spawned[1].o.env.UJWALAM_CLIP_LOOK, undefined, 'without a choice: the settings decide');
  } finally { rmSync(s.d, { recursive: true, force: true }); }
});

test('while: the moment watcher is on only while recording or live; the moments are edited when it stops', async () => {
  const s = setup();
  try {
    writeSettings(s.dataDir, { clips: { recording: 'while', live: 'off' } });
    const saves = path.join(s.dataDir, 'live-clips', '20261108-100000');
    mkdirSync(saves, { recursive: true });
    writeFileSync(path.join(saves, 'saves.jsonl'), '');
    const rc = make(s);
    rc.feed(s.S('stopped'));
    assert.equal(s.worker().on, false);
    rc.feed(s.S('live'));
    assert.equal(s.worker().on, true, 'recording: watching');
    rc.feed(s.S('live', { stream: 'live' }));
    assert.equal(s.worker().on, false, 'live setting is off: not watching while live');
    s.advance(60000);
    rc.feed(s.S('stopped'));
    assert.equal(s.spawned.length, 0, 'the recording ran during a stream: the live setting (off) applies');
    rc.feed(s.S('live')); s.advance(60000); rc.feed(s.S('stopped'));
    assert.equal(s.spawned.length, 1);
    const a = s.spawned[0].argv;
    assert.equal(a[a.indexOf('--saves') + 1], saves);
    assert.equal(a[a.indexOf('--until') + 1], new Date(s.now()).toISOString());
    // a stream with no recording and live = while: its moments become clips when it ends
    s.spawned[0].c.emit('exit', 0);
    writeSettings(s.dataDir, { clips: { live: 'while' } });
    const noRec = { rungs: RUNGS, sinks: [{ id: 'yt', kind: 'stream', rung: 'rec-h', state: 'live' }] };
    rc.feed(noRec);
    assert.equal(s.worker().on, true);
    rc.feed({ ...noRec, sinks: [{ ...noRec.sinks[0], state: 'stopped' }] });
    assert.equal(s.spawned.length, 2);
    assert.match(s.spawned[1].argv.at(-1), /live-\d{8}-\d{6}$/);
  } finally { rmSync(s.d, { recursive: true, force: true }); }
});

test('D494: with no live feature needing saves, a recorded stream (clips while live) gets a full job from the recording after it', async () => {
  const s = setup();
  try {
    writeSettings(s.dataDir, { clips: { recording: 'off', live: 'while' } });
    let saves = false;
    const rc = createRecordClips({ clipRoot: s.root, dataDir: s.dataDir, log: s.log, spawnFn: s.spawnFn, now: s.now, liveSaves: () => saves });
    rc.feed(s.S('live', { stream: 'live' }));
    assert.deepEqual([s.worker().on, s.worker().saves], [true, false], 'the worker is told to mark only');
    assert.equal(s.spawned.length, 0, 'nothing heavy while live');
    s.advance(60000); rc.feed(s.S('stopped'));
    assert.equal(s.spawned.length, 1);
    assert.ok(s.spawned[0].argv.includes('--detect'), 'a full job over the recording');
    assert.ok(!s.spawned[0].argv.includes('live-review'));
    assert.equal(s.worker().saves, false, 'the field is written also when the worker is off');
    s.spawned[0].c.emit('exit', 0);
    // "Process clips while live" (or kill snaps) on: the old way, saves while live and a review job after
    saves = true;
    rc.feed(s.S('stopped'));
    assert.equal(s.worker().saves, true, 'a changed value is written even while the worker is off');
    rc.feed(s.S('live', { stream: 'live' }));
    s.advance(60000); rc.feed(s.S('stopped'));
    assert.equal(s.spawned.length, 1, 'no saves were made: a review job has nothing to edit (as before)');
    assert.match(s.lines.at(-2), /editing the moments found into clips/, 'review of the live saves as before');
  } finally { rmSync(s.d, { recursive: true, force: true }); }
});

test('D494 review: a clipper paused while live and recorded (lag pause or stream brake) gives a full job from the recording', async () => {
  const s = setup();
  try {
    writeSettings(s.dataDir, { clips: { recording: 'off', live: 'while' } });
    let lc = { state: 'running', flagOn: true };
    const rc = createRecordClips({ clipRoot: s.root, dataDir: s.dataDir, log: s.log, spawnFn: s.spawnFn, now: s.now, liveSaves: () => true, liveClipper: () => lc });
    rc.feed(s.S('live', { stream: 'live' }));
    assert.equal(existsSync(path.join(s.dataDir, 'clips', PENDING_RECORDING_FILE)), false, 'saves on, clipper running: nothing pending');
    lc = { state: 'paused', flagOn: true }; // the brake paused it: kills in this stretch are not saved
    s.advance(5000); rc.feed(s.S('live', { stream: 'live' }));
    assert.equal(JSON.parse(readFileSync(path.join(s.dataDir, 'clips', PENDING_RECORDING_FILE), 'utf8')).h, s.h);
    lc = { state: 'running', flagOn: true };
    s.advance(60000); rc.feed(s.S('stopped'));
    assert.equal(s.spawned.length, 1);
    assert.ok(s.spawned[0].argv.includes('--detect'), 'a full job over the recording, not a review of the saves');
    assert.equal(existsSync(path.join(s.dataDir, 'clips', PENDING_RECORDING_FILE)), false, 'settled once the job is queued');
  } finally { rmSync(s.d, { recursive: true, force: true }); }
});

test('D494 review: a close or crash mid deferred stream: the next start makes clips from that recording; cleanup keeps it', async () => {
  const s = setup();
  try {
    writeSettings(s.dataDir, { clips: { recording: 'off', live: 'while' } });
    const first = createRecordClips({ clipRoot: s.root, dataDir: s.dataDir, log: s.log, spawnFn: s.spawnFn, now: s.now, liveSaves: () => false });
    first.feed(s.S('live', { stream: 'live' }));
    assert.ok(existsSync(path.join(s.dataDir, 'clips', PENDING_RECORDING_FILE)));
    // the studio closes mid-stream (no stop seen); the recording ends without it
    s.advance(60000);
    const next = createRecordClips({ clipRoot: s.root, dataDir: s.dataDir, log: s.log, spawnFn: s.spawnFn, now: s.now, liveSaves: () => false });
    next.feed(s.S('stopped'));
    assert.match(s.lines.find((l) => /ended while Ujwalam was closed/.test(l)) ?? '', /making clips from its recording/);
    assert.equal(s.spawned.length, 1);
    assert.ok(s.spawned[0].argv.includes('--detect'), 'a full job');
    assert.equal(existsSync(path.join(s.dataDir, 'clips', PENDING_RECORDING_FILE)), false);
    // Delete clipped recordings: no finished job for it, and its job pending: never in the delete plan
    assert.ok(!cleanupPlan({ dataDir: s.dataDir, state: next.state() }).some((p) => p.h === s.h && p.reason === null));
    // a third start makes no second job (the marker is gone)
    s.spawned[0].c.emit('exit', 1); await tick();
    const third = createRecordClips({ clipRoot: s.root, dataDir: s.dataDir, log: s.log, spawnFn: s.spawnFn, now: s.now, liveSaves: () => false });
    third.feed(s.S('stopped'));
    assert.equal(s.lines.filter((l) => /ended while Ujwalam was closed/.test(l)).length, 1);
  } finally { rmSync(s.d, { recursive: true, force: true }); }
});

test('D494 review: a launcher restart beside a running recording carries the deferred stream on; clips off leaves no marker', async () => {
  const s = setup();
  try {
    writeSettings(s.dataDir, { clips: { recording: 'off', live: 'while' } });
    const first = createRecordClips({ clipRoot: s.root, dataDir: s.dataDir, log: s.log, spawnFn: s.spawnFn, now: s.now, liveSaves: () => false });
    first.feed(s.S('live', { stream: 'live' }));
    const next = createRecordClips({ clipRoot: s.root, dataDir: s.dataDir, log: s.log, spawnFn: s.spawnFn, now: s.now, liveSaves: () => false });
    s.advance(5000); next.feed(s.S('live', { stream: 'live' }));
    assert.equal(s.spawned.length, 0, 'still recording: no job yet');
    assert.ok(existsSync(path.join(s.dataDir, 'clips', PENDING_RECORDING_FILE)), 'the marker stays');
    s.advance(60000); next.feed(s.S('stopped'));
    assert.equal(s.spawned.length, 1);
    assert.ok(s.spawned[0].argv.includes('--detect'));
    assert.equal(s.lines.filter((l) => /ended while Ujwalam was closed/.test(l)).length, 0);
    s.spawned[0].c.emit('exit', 0); await tick();
    // clips off for streams: no marker (nothing would make clips from the recording)
    writeSettings(s.dataDir, { clips: { recording: 'off', live: 'off' } });
    next.feed(s.S('live', { stream: 'live' }));
    assert.equal(existsSync(path.join(s.dataDir, 'clips', PENDING_RECORDING_FILE)), false);
  } finally { rmSync(s.d, { recursive: true, force: true }); }
});

test('a stream that starts pauses the run; it runs again after; closing Ujwalam keeps it for the next start', async () => {
  const s = setup();
  try {
    writeSettings(s.dataDir, { clips: { recording: 'after', live: 'off' } });
    const rc = make(s);
    rc.feed(s.S('live')); rc.feed(s.S('stopped'));
    assert.equal(s.spawned.length, 1);
    rc.feed(s.S('stopped', { stream: 'live' }));
    assert.equal(s.spawned[0].c.killed, true, 'live: stopped (VRAM)');
    await tick(); await tick();
    rc.feed(s.S('stopped', { stream: 'live' }));
    assert.equal(s.spawned.length, 1, 'nothing while live');
    rc.feed(s.S('stopped'));
    assert.equal(s.spawned.length, 2, 'runs again after the stream');
    rc.stop();
    await tick(); await tick();
    assert.equal(s.status().running.h, s.h, 'the killed run stays in the status');
    assert.equal(s.worker().on, false);
    const rc2 = make(s);
    assert.ok(s.lines.some((l) => /1 unfinished clip job\(s\).*1 run again, 0 wait until you start them/.test(l)), s.lines.join('\n'));
    rc2.feed(s.S('stopped'));
    assert.equal(s.spawned.length, 3, 'D502: an unfinished job resumes by itself (default run, user 2026-12-06)');
    rc2.stop(); await tick(); await tick();
    setNext(s, 'notify'); // the user's own choice in the task still holds it
    const rc3 = make(s);
    rc3.feed(s.S('stopped'));
    assert.equal(s.spawned.length, 3, 'next start "notify" chosen by the user: it waits until you start it');
    rc3.stop(); await tick(); await tick();
    // a status saved by an older Ujwalam: "notify" was only the old default (no nextStartChosen): it runs (D502 migration)
    const f = path.join(s.dataDir, 'clips', 'status.json'); const old = JSON.parse(readFileSync(f, 'utf8'));
    for (const q of [old.running, ...(old.queued ?? [])]) if (q) { q.nextStart = 'notify'; delete q.nextStartChosen; }
    writeFileSync(f, JSON.stringify(old));
    const rc4 = make(s);
    rc4.feed(s.S('stopped'));
    assert.equal(s.spawned.length, 4, 'an old saved default no longer holds the job');
    rc4.stop();
  } finally { rmSync(s.d, { recursive: true, force: true }); }
});

test('start-up time: a job left from the last session waits resumeHoldMs; a job of this session does not', async () => {
  const s = setup();
  try {
    writeSettings(s.dataDir, { clips: { recording: 'after', live: 'off' } });
    const rc = make(s);
    rc.feed(s.S('live')); rc.feed(s.S('stopped'));
    assert.equal(s.spawned.length, 1);
    rc.stop();
    await tick(); await tick();
    setNext(s, 'run'); // D442: these jobs were set to run again by themselves
    const rc2 = createRecordClips({ clipRoot: s.root, dataDir: s.dataDir, log: s.log, spawnFn: s.spawnFn, now: s.now, resumeHoldMs: 60_000 });
    rc2.feed(s.S('stopped'));
    assert.equal(s.spawned.length, 1, 'held while the studio opens');
    s.advance(30_000); rc2.feed(s.S('stopped'));
    assert.equal(s.spawned.length, 1, 'still held at 30 s');
    s.advance(30_000); rc2.feed(s.S('stopped'));
    assert.equal(s.spawned.length, 2, 'runs once the hold is over');
    rc2.stop();
  } finally { rmSync(s.d, { recursive: true, force: true }); }
});

test('start-up time: a job of this session starts at once even with a held job ahead of it (Codex 2026-11-19)', async () => {
  const s = setup();
  try {
    writeSettings(s.dataDir, { clips: { recording: 'after', live: 'off' } });
    const rc = make(s);
    rc.feed(s.S('live')); rc.feed(s.S('stopped'));
    assert.equal(s.spawned.length, 1);
    rc.stop();
    await tick(); await tick();
    setNext(s, 'run'); // D442: these jobs were set to run again by themselves
    const rc2 = createRecordClips({ clipRoot: s.root, dataDir: s.dataDir, log: s.log, spawnFn: s.spawnFn, now: s.now, resumeHoldMs: 60_000 });
    rc2.feed(s.S('stopped'));
    assert.equal(s.spawned.length, 1, 'the old job is held');
    rc2.feed(s.S('live')); rc2.feed(s.S('stopped'));
    assert.equal(s.spawned.length, 2, "the new recording's job is not blocked by the held one");
    rc2.stop();
  } finally { rmSync(s.d, { recursive: true, force: true }); }
});

test('no clip maker: reported in plain words, nothing spawned', () => {
  const s = setup();
  try {
    writeSettings(s.dataDir, { clips: { recording: 'after' } });
    const rc = createRecordClips({ clipRoot: null, dataDir: s.dataDir, log: s.log, spawnFn: s.spawnFn, now: s.now });
    rc.feed(s.S('live')); rc.feed(s.S('stopped'));
    assert.equal(s.spawned.length, 0);
    assert.equal(s.status().available, false);
    assert.equal(s.status().last.result, 'not-made');
    assert.match(s.status().last.reason, /not set up on this PC/);
  } finally { rmSync(s.d, { recursive: true, force: true }); }
});

test('job pacing: parsePace takes only known paces', () => {
  assert.equal(parsePace('ujwalam-pace {"pace":"hold-battery"}'), 'hold-battery');
  assert.equal(parsePace('ujwalam-pace {"pace":"warp"}'), null);
  assert.equal(parsePace('ujwalam-pace {nope'), null);
  assert.equal(parsePace('ujwalam-progress {"pace":"full"}'), null);
});

test('parseProgress: only well-formed ujwalam-progress lines count; lengths capped, paths dropped', () => {
  assert.deepEqual(parseProgress('ujwalam-progress {"stage":"render","done":3,"total":7,"note":"clip 3"}'), { stage: 'render', done: 3, total: 7, note: 'clip 3' });
  assert.equal(parseProgress('ujwalam-progress {"stage":"bogus","done":1,"total":2}'), null);
  assert.equal(parseProgress('ujwalam-progress {not json'), null);
  assert.equal(parseProgress('some other line'), null);
  assert.equal(parseProgress(`ujwalam-progress ${'x'.repeat(3000)}`), null);
  assert.equal(parseProgress('ujwalam-progress {"stage":"detect","done":9,"total":4}').done, 4, 'done never above total');
  assert.equal(parseProgress('ujwalam-progress {"stage":"detect","done":-1,"total":"a"}').done, null);
  const line = (note) => 'ujwalam-progress ' + JSON.stringify({ stage: 'gate', note });
  assert.equal(parseProgress(line('n'.repeat(400))).note.length, 160);
  assert.equal(parseProgress(line('see D:\\recordings\\a.mp4 now')).note, 'see  now', 'a Windows path is dropped');
});

test('task panel: the stages of each job type in order, and their plain words', () => {
  assert.deepEqual(jobStages({ type: 'full', h: 'a.mkv' }), ['detect', 'candidates', 'gate', 'render', 'validate', 'publish']);
  assert.deepEqual(jobStages({ type: 'full', h: 'a.mkv', v: 'b.mkv' }), ['detect', 'candidates', 'gate', 'render', 'validate', 'publish', 'montage'], 'a V recording adds the montage');
  assert.deepEqual(jobStages({ type: 'review', h: 'a.mkv' }), ['detect', 'gate', 'review', 'publish'], 'the stream recording gives the matches');
  assert.deepEqual(jobStages({ type: 'review' }), ['review', 'publish']);
  assert.deepEqual(jobStages({ type: 'review', h: 'a.mkv', v: 'b.mkv' }), ['detect', 'gate', 'review', 'publish', 'montage'], 'D322: a recorded stream adds the montage');
  assert.deepEqual(jobStages({ type: 'review', v: 'b.mkv' }), ['review', 'publish'], 'no H recording: no montage');
  assert.deepEqual(stageWords('detect', { type: 'full' }), { stageText: 'Reading the game screen', unit: 'frame', measured: true });
  assert.deepEqual(stageWords('gate', { type: 'full' }), { stageText: 'Sorting clips by match', unit: 'match', measured: true });
  assert.deepEqual(stageWords('gate', { type: 'review' }), { stageText: 'Sorting saves by match', unit: null, measured: true });
  assert.deepEqual(stageWords('render', {}), { stageText: 'Making clip videos', unit: 'clip', measured: true });
  assert.deepEqual(stageWords('montage', { type: 'review' }), { stageText: 'Making the kill montage', unit: 'reel', measured: true }, '2026-12-06: one line per reel');
  assert.deepEqual(stageWords('montage', { type: 'full' }), { stageText: 'Making the kill montage', unit: 'reel', measured: true });
  assert.deepEqual(stageWords('montage', { type: 'beatdrop' }), { stageText: 'Making the BeatDrop montage', unit: null, measured: true }, 'D532: each BeatDrop line names its unit (steps, then seconds); no default "seconds"');
  assert.deepEqual(stageWords('moments', { type: 'beatdrop' }), { stageText: 'Reading the stream recording', unit: 'frame', measured: true }, 'D502: the moment finder counts frames');
  assert.deepEqual(jobStages({ type: 'beatdrop' }), ['moments']); assert.deepEqual(jobStages({ type: 'beatdrop', step: 'render' }), ['montage']);
  assert.deepEqual(parseProgress('ujwalam-progress {"stage":"montage","done":41,"total":56,"note":"reel 3 of 9","unit":"second"}'), { stage: 'montage', done: 41, total: 56, note: 'reel 3 of 9', unit: 'second' });
  assert.equal(parseProgress('ujwalam-progress {"stage":"montage","done":1,"total":2,"unit":"C:/x"}').unit, undefined, 'only known units');
  assert.deepEqual(parseProgress('ujwalam-progress {"stage":"montage","done":3,"total":9,"note":"reel 3 of 9 done"}'), { stage: 'montage', done: 3, total: 9, note: 'reel 3 of 9 done' });
  assert.deepEqual(stageWords('publish', {}), { stageText: 'Copying the finished clips to your clips folder', unit: 'file', measured: true }, 'D502: one line per file');
  assert.equal(parseProgress('ujwalam-progress {"stage":"montage","done":0,"total":1,"note":"making the kill montage"}').stage, 'montage');
  assert.deepEqual(stageWords('long', {}), { stageText: 'Making the long highlights video', unit: 'part', measured: true }, 'D502: parts of all, seconds of each part');
  assert.equal(parseProgress('ujwalam-progress {"stage":"long","done":0,"total":1,"note":"making the long highlights video"}').stage, 'long');
});

test('task panel: the kill montage counts reels (2026-12-06), so a silent one is called stuck; a silent detect is', async () => {
  const s = setup();
  const { PassThrough } = await import('node:stream');
  const spawnFn = (exe, argv, o) => { const c = new EventEmitter(); c.stderr = new PassThrough(); c.kill = () => {}; s.spawned.push({ exe, argv, o, c }); return c; };
  const task = () => readTask(s.dataDir, 'clip-practice-h-1');
  try {
    writeSettings(s.dataDir, { clips: { recording: 'after', live: 'off' } });
    const rc = createRecordClips({ clipRoot: s.root, dataDir: s.dataDir, log: s.log, spawnFn, now: s.now });
    rc.feed(s.S('live')); rc.feed(s.S('stopped'));
    const { stallOf } = await import('../services/studio-ui/tasks.mjs');
    s.advance(10 * 60_000);
    assert.equal(stallOf(task(), s.now(), 180_000).stalled, true, 'no line at all for 10 min: stuck');
    s.spawned[0].c.stderr.write('ujwalam-progress {"stage":"montage","done":3,"total":9,"note":"reel 3 of 9 done"}\n'); await tick();
    assert.deepEqual([task().stageText, task().unit, task().measured], ['Making the kill montage', 'reel', null], 'measured (null = not false)');
    assert.equal(stallOf(task(), s.now(), 180_000).stalled, false, 'a reel just finished');
    s.advance(20 * 60_000);
    assert.deepEqual(stallOf(task(), s.now(), 180_000), { silentMs: 20 * 60_000, stalled: true }, '20 min without a reel: the stall warning shows');
  } finally { rmSync(s.d, { recursive: true, force: true }); }
});

test('D502: a backup method is never silent: the running task and the finished row say "Made with the slower backup method"; in-reel seconds show', async () => {
  const s = setup();
  const { PassThrough } = await import('node:stream');
  const spawnFn = (exe, argv, o) => { const c = new EventEmitter(); c.stderr = new PassThrough(); c.kill = () => {}; s.spawned.push({ exe, argv, o, c }); return c; };
  const task = () => readTask(s.dataDir, 'clip-practice-h-1');
  try {
    writeSettings(s.dataDir, { clips: { recording: 'after', live: 'off' } });
    const rc = createRecordClips({ clipRoot: s.root, dataDir: s.dataDir, log: s.log, spawnFn, now: s.now });
    rc.feed(s.S('live')); rc.feed(s.S('stopped'));
    s.spawned[0].c.stderr.write('ujwalam-progress {"stage":"montage","done":41,"total":56,"note":"reel 3 of 9","unit":"second"}\n'); await tick();
    assert.deepEqual([task().stageText, task().unit, task().done, task().total, task().note], ['Making the kill montage', 'second', 41, 56, 'reel 3 of 9']);
    s.spawned[0].c.stderr.write('ujwalam-warn {"code":"cpu-encoder","reason":"the graphics card encoder did not finish a video, so it was made on the processor"}\n'); await tick();
    assert.equal(task().note, 'Made with the slower backup method: the graphics card encoder did not finish a video, so it was made on the processor');
    assert.ok(s.lines.some((l) => /backup method used: the graphics card encoder/.test(l)));
    s.spawned[0].c.emit('exit', 0);
    assert.match(task().note, /^0 clips made\..*Made with the slower backup method: the graphics card encoder/);
    assert.equal(parseWarn('ujwalam-warn {"code":"x","reason":"D:/clips/run/file.mp4 failed"}').reason, 'failed', 'no paths');
    assert.equal(parseWarn('ujwalam-warn not json'), null);
  } finally { rmSync(s.d, { recursive: true, force: true }); }
});

test('D502 watchdog: a silent measured step is ended and run again on the safe path; a second stall fails it, files kept; holds are never stalls', async () => {
  const s = setup();
  const { PassThrough } = await import('node:stream');
  const spawnFn = (exe, argv, o) => { const c = new EventEmitter(); c.stderr = new PassThrough(); c.kill = () => {}; s.spawned.push({ exe, argv, o, c }); return c; };
  const killed = [];
  const killTreeFn = (c) => { killed.push(c); setImmediate(() => c.emit('exit', 1)); };
  const task = () => readTask(s.dataDir, 'clip-practice-h-1');
  const watchdog = { floorMs: 10 * 60_000, gapFactor: 3, maxGapMs: 2 * 3600_000 };
  try {
    writeSettings(s.dataDir, { clips: { recording: 'after', live: 'off' } });
    const rc = createRecordClips({ clipRoot: s.root, dataDir: s.dataDir, log: s.log, spawnFn, killTreeFn, now: s.now, watchdog });
    rc.feed(s.S('live')); rc.feed(s.S('stopped'));
    // the studio feeds a status about every second; the test steps 10 s at a time (a longer jump is sleep, review 2)
    const run = async (ms) => { for (let left = ms; left > 0; left -= 10_000) { s.advance(Math.min(10_000, left)); rc.feed(s.S('stopped')); } await tick(); await tick(); };
    const first = s.spawned[0];
    assert.ok(first.argv.includes('h264_nvenc') && !first.o.env.UJWALAM_SAFE_PATH, 'a normal run first');
    // a hold is never a stall: 30 min held for a full-screen game
    first.c.stderr.write('ujwalam-pace {"pace":"hold-fullscreen"}\n'); await tick();
    await run(30 * 60_000);
    assert.equal(killed.length, 0, 'held: not a stall');
    first.c.stderr.write('ujwalam-pace {"pace":"balanced"}\n'); await tick(); // the hold ends (clip_common: a pace line per change)
    // progress, then two lines 2 min apart: the limit is max(10 min, 3 x 2 min) = 10 min
    first.c.stderr.write('ujwalam-progress {"stage":"detect","done":100,"total":1000}\n'); await tick();
    await run(2 * 60_000);
    first.c.stderr.write('ujwalam-progress {"stage":"detect","done":200,"total":1000}\n'); await tick();
    await run(9 * 60_000);
    assert.equal(killed.length, 0, '9 min of silence: under the 10 min limit');
    await run(2 * 60_000);
    assert.equal(killed.length, 1, '11 min of silence: ended');
    assert.ok(s.lines.some((l) => /no progress for 10 min in "Reading the game screen".*starting it again on the safe path/.test(l)), s.lines.join('\n'));
    rc.feed(s.S('stopped')); await tick();
    assert.equal(s.spawned.length, 2, 'started again');
    const second = s.spawned[1];
    assert.deepEqual(second.argv, first.argv, 'the same argv: the resume keys still match the finished rows (D502 review 1)');
    assert.equal(second.o.env.UJWALAM_SAFE_PATH, '1', 'the decode side: no GPU decoder');
    assert.match(task().note, /^Recovered: No progress for 10 min while reading the game screen; started again the safe way/);
    const gaps = JSON.parse(readFileSync(path.join(s.dataDir, 'clips', 'progress-gaps.json'), 'utf8'));
    assert.deepEqual(gaps['full:detect'], [2 * 60_000], 'the slowest gap of the run is kept for the next session (one entry per run)');
    // the second stall on the safe path ends the job with a plain reason
    await run(11 * 60_000);
    assert.equal(killed.length, 2);
    assert.equal(task().state, 'failed');
    assert.match(task().note, /^Stopped: no progress for 10 min while reading the game screen, also on the safe path\. Finished clips are kept\./);
    assert.equal(s.spawned.length, 2, 'not started a third time');
    await run(10_000);
    assert.equal(s.spawned.length, 2, 'not started a third time on the next tick either');
  } finally { rmSync(s.d, { recursive: true, force: true }); }
});

// D502 review: a running job for the watchdog tests (status fed every 10 s by run(ms))
async function watchdogRig(extra = {}) {
  const s = setup();
  const { PassThrough } = await import('node:stream');
  const spawnFn = (exe, argv, o) => { const c = new EventEmitter(); c.stderr = new PassThrough(); c.kill = () => {}; s.spawned.push({ exe, argv, o, c }); return c; };
  const killed = [];
  const exitCode = { v: 1 };
  const killTreeFn = (c) => { killed.push(c); setImmediate(() => c.emit('exit', exitCode.v)); };
  writeSettings(s.dataDir, { clips: { recording: 'after', live: 'off' } });
  const watchdog = { floorMs: 10 * 60_000, gapFactor: 3, maxGapMs: 2 * 3600_000 };
  const rc = createRecordClips({ clipRoot: s.root, dataDir: s.dataDir, log: s.log, spawnFn, killTreeFn, now: s.now, watchdog, ...extra });
  const run = async (ms) => { for (let left = ms; left > 0; left -= 10_000) { s.advance(Math.min(10_000, left)); rc.feed(s.S('stopped')); } await tick(); await tick(); };
  const line = async (i, l) => { s.spawned[i].c.stderr.write(`${l}\n`); await tick(); };
  return { s, rc, run, line, killed, exitCode };
}

test('D502 review 2: the laptop asleep is not silence; a gap across the sleep is not kept; gaps of old runs fall out', async () => {
  const { s, rc, run, line, killed } = await watchdogRig();
  try {
    rc.feed(s.S('live')); rc.feed(s.S('stopped'));
    await line(0, 'ujwalam-progress {"stage":"detect","done":1,"total":9}');
    await run(5 * 60_000);
    s.advance(60 * 60_000); // asleep for an hour: no status ticks
    await run(10_000);
    assert.equal(killed.length, 0, 'the hour asleep is not counted');
    await line(0, 'ujwalam-progress {"stage":"detect","done":2,"total":9}');
    await run(9 * 60_000);
    assert.equal(killed.length, 0, 'counted from the wake-up');
    s.spawned[0].c.emit('exit', 0); await tick();
    const gf = path.join(s.dataDir, 'clips', 'progress-gaps.json');
    assert.equal(existsSync(gf) ? JSON.parse(readFileSync(gf, 'utf8'))['full:detect'] : undefined, undefined, 'the gap across the sleep is not kept');
  } finally { rmSync(s.d, { recursive: true, force: true }); }
  // old runs fall out: the last 10 runs are kept, an older huge gap is gone
  let g = { 'full:detect': [3_600_000] };
  for (let i = 0; i < GAP_RUNS; i++) g = mergeGaps(g, { 'full:detect': 60_000 + i });
  assert.equal(g['full:detect'].length, GAP_RUNS);
  assert.equal(Math.max(...g['full:detect']), 60_000 + GAP_RUNS - 1, 'the one slow night is gone after 10 runs');
});
test('D502 review 7: a job that ends by itself (exit 0) right after its stall kill counts as done, not as a stall', async () => {
  const { s, rc, run, line, killed, exitCode } = await watchdogRig();
  const task = () => readTask(s.dataDir, 'clip-practice-h-1');
  try {
    rc.feed(s.S('live')); rc.feed(s.S('stopped'));
    await line(0, 'ujwalam-progress {"stage":"detect","done":1,"total":9}');
    exitCode.v = 0;
    await run(11 * 60_000);
    assert.equal(killed.length, 1);
    assert.equal(task().state, 'done');
    assert.doesNotMatch(String(task().note), /Recovered|Stopped/);
    assert.equal(s.spawned.length, 1);
  } finally { rmSync(s.d, { recursive: true, force: true }); }
});

// ---- D532 task progress (2026-12-14: a BeatDrop card said "Running", "0 of 1 seconds" and "Elapsed 1:34:10" while it
// had waited most of that time for a full-screen app) ----
test('D532: a count not known yet is never "0 of 1"; a real count of one stays; a heartbeat is marked', () => {
  const L = (o) => `ujwalam-progress ${JSON.stringify(o)}`;
  assert.deepEqual(parseProgress(L({ stage: 'montage', done: 0, total: 0, note: 'planning the kill montage' })), { stage: 'montage', done: null, total: null, note: 'planning the kill montage' });
  assert.deepEqual(parseProgress(L({ stage: 'montage', done: 0, total: 1, note: 'making the BeatDrop montage' })), { stage: 'montage', done: null, total: null, note: 'making the BeatDrop montage' }, 'an older clip maker\'s start line');
  assert.deepEqual(parseProgress(L({ stage: 'montage', done: 0, total: 1, note: '1 reel(s) planned', unit: 'reel' })), { stage: 'montage', done: 0, total: 1, note: '1 reel(s) planned', unit: 'reel' }, 'a count of one with its unit');
  assert.deepEqual(parseProgress(L({ stage: 'render', done: 1, total: 1 })), { stage: 'render', done: 1, total: 1, note: null }, 'one of one done');
  assert.deepEqual(parseProgress(L({ stage: 'montage', done: 3, total: 10, note: 'Planning the cuts: brightness check 37', unit: 'step' })), { stage: 'montage', done: 3, total: 10, note: 'Planning the cuts: brightness check 37', unit: 'step' });
  assert.equal(parseProgress(L({ stage: 'montage', done: 3, total: 10, note: 'x, 2 min so far', unit: 'step', beat: true })).beat, true);
  assert.equal(parseProgress(L({ stage: 'montage', done: 3, total: 10, beat: 'yes' })).beat, undefined, 'only true');
});

test('D532 work clock: holds and sleep are not work; it carries over the job\'s runs; stage times close at the end', () => {
  const j = {};
  workStart(j, 0);
  workStage(j, 'detect', workNow(j, 0));
  assert.equal(workNow(j, 60_000), 60_000);
  workHold(j, 'hold-busy', 60_000);
  assert.equal(workNow(j, 660_000), 60_000, 'held 10 min: the clock stands still');
  workHold(j, 'hold-busy', 700_000); // a second line of the same hold changes nothing
  assert.equal(heldNoteOf(j, 700_000), 'Held 11 min while a full-screen app ran', 'the open hold counts');
  workHold(j, 'hold-fullscreen', 720_000); // another kind of hold: still held, counted apart
  workHold(j, 'balanced', 780_000);
  assert.equal(workNow(j, 840_000), 120_000);
  assert.equal(heldNoteOf(j, 840_000), 'Held 11 min while a full-screen app ran, 1 min while a game was full screen');
  workSkip(j, 3_600_000);
  assert.equal(workNow(j, 4_440_000), 120_000, 'an hour asleep is not work (and not a hold)');
  workStage(j, 'render', workNow(j, 4_440_000));
  assert.deepEqual(workEnd(j, 4_500_000), { detect: 120_000, render: 60_000 });
  assert.deepEqual(j.work, { baseMs: 180_000, heldBy: { 'hold-busy': 660_000, 'hold-fullscreen': 60_000 } });
  workStart(j, 5_000_000);
  assert.equal(workNow(j, 5_010_000), 190_000, 'the next run (BeatDrop: the montage after the moments) carries on');
  assert.equal(heldNoteOf(j, 5_010_000), 'Held 11 min while a full-screen app ran, 1 min while a game was full screen', 'held time carries on too');
  assert.equal(heldNoteOf({ work: { heldBy: { 'hold-busy': 20_000 } } }, 0), null, 'under 30 s: not worth a line');
  assert.deepEqual([median([3, 1, 2]), median([4, 1, 2, 3]), median([])], [2, 2.5, null]);
  assert.deepEqual([heldTextOf('hold-busy'), heldTextOf('hold-fullscreen'), heldTextOf('hold-paused'), heldTextOf('balanced'), heldTextOf(undefined)],
    ['Waiting: a full-screen app is running', 'Waiting: a game is full screen', 'Paused: Clip speed is set to Paused', null, null]);
});

test('D532: a held job shows the hold as its state; Elapsed, Last progress and the stall count only work time; a heartbeat is not progress; stage times are kept', async () => {
  const { s, rc, run, line, killed } = await watchdogRig();
  const { createTasks } = await import('../services/studio-ui/tasks.mjs');
  const row = () => createTasks({ dataDir: s.dataDir, now: s.now, stallAfterMs: 180_000 }).list().find((x) => x.id.startsWith('clip-practice-h-1-'));
  try {
    rc.feed(s.S('live')); rc.feed(s.S('stopped'));
    await run(60_000);
    await line(0, 'ujwalam-progress {"stage":"detect","done":10,"total":100,"note":"scanning"}');
    const at = s.now();
    await run(60_000);
    // clip_common.heartbeat_line: alive, no new work
    await line(0, 'ujwalam-progress {"stage":"detect","done":10,"total":100,"note":"scanning, 2 min so far","beat":true}');
    let r = row();
    assert.deepEqual([r.elapsedMs, r.silentMs, r.stalled, r.progressAt], [120_000, 60_000, false, at], 'Last progress: the real line, not the heartbeat');
    // held for 30 min by a full-screen app: the state says so, the clocks stand still, no stall
    await line(0, 'ujwalam-pace {"pace":"hold-busy"}');
    await run(30 * 60_000);
    r = row();
    assert.deepEqual([r.heldText, r.elapsedMs, r.silentMs, r.stalled, r.measured], ['Waiting: a full-screen app is running', 120_000, null, false, null]);
    assert.equal(r.heldFor, 'Held 30 min while a full-screen app ran', 'the card counts the held time');
    assert.equal(killed.length, 0);
    await line(0, 'ujwalam-pace {"pace":"balanced"}');
    await run(60_000);
    r = row();
    assert.deepEqual([r.heldText ?? null, r.elapsedMs, r.silentMs], [null, 180_000, 120_000]);
    s.spawned[0].c.emit('exit', 0); await tick();
    r = row();
    assert.deepEqual([r.state, r.elapsedMs], ['done', 180_000], 'Took: the work time, not the 33 min on the wall clock');
    assert.match(r.note, /Held 30 min while a full-screen app ran$/, 'the finished summary says how long it was held');
    assert.equal(r.heldFor, 'Held 30 min while a full-screen app ran');
    assert.deepEqual(JSON.parse(readFileSync(path.join(s.dataDir, 'clips', 'stage-times.json'), 'utf8')), { 'full:detect': [180_000] }, 'the stage\'s work time for the next time-left hint');
  } finally { rmSync(s.d, { recursive: true, force: true }); }
});

test('D502 watchdog: off without its config; stallLimitMs and loadWatchdog', async () => {
  const { stallLimitMs, loadWatchdog } = await import('../services/studio-ui/tasks.mjs');
  const wd = loadWatchdog();
  assert.deepEqual(wd, { floorMs: 600_000, gapFactor: 3, maxGapMs: 7_200_000 }, 'data/studio/tasks.json');
  assert.equal(stallLimitMs(wd, undefined), 600_000);
  assert.equal(stallLimitMs(wd, 5 * 60_000), 15 * 60_000);
  assert.equal(stallLimitMs(wd, 10 * 3600_000), 6 * 3600_000, 'a gap is capped at maxGapMs');
  assert.equal(loadWatchdog(path.join(os.tmpdir(), 'no-such-tasks.json')), null);
});
test('tasks: a queued run shows as waiting while the stream is live, then running', () => {
  const s = setup();
  const task = () => readTask(s.dataDir, 'clip-practice-h-1');
  try {
    writeSettings(s.dataDir, { clips: { recording: 'after', live: 'after' } });
    const rc = make(s);
    rc.feed(s.S('live', { stream: 'live' })); rc.feed(s.S('stopped', { stream: 'live' }));
    assert.equal(s.spawned.length, 0, 'nothing runs while the stream is live');
    assert.deepEqual([task().state, task().note], ['waiting', 'Waiting until the stream ends']);
    rc.feed(s.S('stopped'));
    assert.equal(s.spawned.length, 1);
    assert.deepEqual([task().state, task().title], ['running', 'Finding the best moments in practice-h-1']);
  } finally { rmSync(s.d, { recursive: true, force: true }); }
});

test('tasks: stderr progress lines drive the task title and bar; exit makes it done or failed', async () => {
  const s = setup();
  const { PassThrough } = await import('node:stream');
  const spawnFn = (exe, argv, o) => { const c = new EventEmitter(); c.stderr = new PassThrough(); c.kill = () => { c.killed = true; setImmediate(() => c.emit('exit', 1)); }; s.spawned.push({ exe, argv, o, c }); return c; };
  const task = () => readTask(s.dataDir, 'clip-practice-h-1');
  try {
    writeSettings(s.dataDir, { clips: { recording: 'after', live: 'off' } });
    const rc = createRecordClips({ clipRoot: s.root, dataDir: s.dataDir, log: s.log, spawnFn, now: s.now });
    rc.feed(s.S('live')); const t0 = s.now(); rc.feed(s.S('stopped'));
    // Task panel (2026-11-10): before any progress line the task says "Starting", knows its 5 steps, and has no
    // progressAt (the stall warning then measures from activeAt).
    assert.deepEqual([task().stage, task().stageText, task().unit, task().stages, task().activeAt, task().progressAt],
      ['detect', 'Reading the game screen (getting ready)', 'frame', ['detect', 'candidates', 'gate', 'render', 'validate', 'publish', 'montage'], t0, null]); // D502: never a bare "Starting"
    const err = s.spawned[0].c.stderr;
    s.advance(5000);
    err.write('warming up\nujwalam-progress {"stage":"detect","done":40,"total":100,"note":"scanning"}\n');
    await tick();
    assert.deepEqual([task().stage, task().done, task().total, task().note], ['detect', 40, 100, 'scanning']);
    assert.deepEqual([task().stageText, task().unit, task().progressAt], ['Reading the game screen', 'frame', t0 + 5000]);
    err.write('ujwalam-progress {"stage":"rend'); await tick();
    err.write('er","done":2,"total":7}\nnot a progress line\n'); await tick();
    assert.equal(task().title, 'Editing clips from practice-h-1');
    assert.deepEqual([task().stageText, task().unit], ['Making clip videos', 'clip']);
    assert.equal(task().state, 'running');
    // job pacing (2026-11-27): a pace line shows in plain words; a held job is never called stuck
    err.write('ujwalam-pace {"pace":"gentle"}\n'); await tick();
    assert.equal(task().note, 'Gentle speed while you use the PC');
    err.write('ujwalam-pace {"pace":"hold-fullscreen"}\n'); await tick();
    // D532: held is the task's state (TaskCenter.qml stateWord), its work clock stands still; the count stays measured
    assert.deepEqual([task().note, task().measured, task().heldText, task().work.held], ['Paused while a game is full screen', null, 'Waiting: a game is full screen', true]);
    err.write('ujwalam-pace {"pace":"full"}\n'); await tick();
    assert.deepEqual([task().note, task().measured, task().heldText, task().work.held], ['Full speed (you are away)', null, undefined, false]);
    s.spawned[0].c.emit('exit', 1);
    assert.equal(task().state, 'failed');
    assert.match(task().title, /did not finish/);
    assert.match(readFileSync(path.join(s.dataDir, 'clips', 'run-practice-h-1-clips.log'), 'utf8'), /warming up/, 'stderr still reaches the log (D503: the step\'s own log)');
  } finally { rmSync(s.d, { recursive: true, force: true }); }
});

test('D300: a finished clip job hands its run folder to the post chain; every status feeds its tick; a failed job does not', async () => {
  const s = setup();
  try {
    writeSettings(s.dataDir, { clips: { recording: 'after', live: 'off' } });
    const after = []; const ticks = [];
    const postChain = { afterRun: (dir, status) => { after.push({ dir, live: isLive(status) }); return Promise.resolve(); }, tick: (status) => { ticks.push(status); return Promise.resolve(); } };
    const rc = createRecordClips({ clipRoot: s.root, dataDir: s.dataDir, log: s.log, spawnFn: s.spawnFn, now: s.now, postChain });
    rc.feed(s.S('live')); s.advance(60000); rc.feed(s.S('stopped'));
    assert.ok(ticks.length >= 2, 'each status feeds the chain tick');
    const out = path.join(s.dataDir, 'clips', 'runs', 'practice-h-1');
    mkdirSync(path.join(out, 'clips', 'a'), { recursive: true }); writeFileSync(path.join(out, 'clips', 'a', 'x.mp4'), 'v');
    s.spawned[0].c.emit('exit', 0);
    assert.deepEqual(after, [{ dir: out, live: false }]);
    // a failed job posts nothing
    rc.feed(s.S('live')); rc.feed(s.S('stopped'));
    s.spawned[1].c.emit('exit', 1);
    assert.equal(after.length, 1);
  } finally { rmSync(s.d, { recursive: true, force: true }); }
});

// --- LC1 (D333 proposed): live clipper state, moments kept, reels not made ---
test('countSaves: rows of the newest session since a time; nothing yet = 0', () => {
  const d = mkdtempSync(path.join(os.tmpdir(), 'ujw-lc1-'));
  try {
    assert.equal(countSaves(d, null), 0);
    const s = path.join(d, 'live-clips', '20261110-100000');
    mkdirSync(s, { recursive: true });
    writeFileSync(path.join(s, 'saves.jsonl'), ['{"v":1,"at":"2026-11-10T09:59:00.000Z"}', '{"v":1,"at":"2026-11-10T10:01:00.000Z"}', 'not json', '', '{"v":1,"at":"2026-11-10T10:02:00.000Z"}'].join('\n'));
    assert.equal(countSaves(d, '2026-11-10T10:00:00.000Z'), 2);
    assert.equal(countSaves(d, null), 3);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('liveClipperTask: running while watched (never "stuck"), the reason when it is not running, a finished row once', () => {
  const lc = { state: 'running', reason: null, restarts: 0, maxRestarts: 5 };
  const r = liveClipperTask({ lc, watching: true, saves: 2, since: 1000, now: 5000 });
  assert.deepEqual([r.id, r.kind, r.state, r.title, r.note, r.measured], ['live-clipper', 'live-clips', 'running', 'Live clips: watching the game', '2 moments kept so far', false]);
  assert.equal(liveClipperTask({ lc: { ...lc, restarts: 1 }, watching: true, saves: 1, since: 1, now: 2 }).note, '1 moment kept so far; restarted 1 time');
  const no = liveClipperTask({ lc: { state: 'not-started', reason: 'the game layer has no capture device (devices are off or none is chosen)' }, watching: true, now: 1 });
  assert.deepEqual([no.state, no.title, no.note], ['failed', 'Live clips are not being made', 'the game layer has no capture device (devices are off or none is chosen)']);
  assert.equal(liveClipperTask({ lc: null, watching: true, now: 1 }).note, 'the live clipper is not running');
  const re = liveClipperTask({ lc: { state: 'restarting', reason: 'it stopped (exit 1); restarting in 10 s', restarts: 5, maxRestarts: 5 }, watching: true, saves: 2, since: 1, now: 2 });
  assert.deepEqual([re.state, re.title, re.note], ['running', 'Live clips: restarting the live clipper', '2 moments kept so far; it stopped (exit 1); restarting in 10 s (restart 5 of 5)']);
  assert.equal(liveClipperTask({ lc: { state: 'gave-up', reason: 'it stopped (exit 1) and was restarted 5 times; restart Ujwalam to try again' }, watching: true, now: 1 }).state, 'failed');
  const end = liveClipperTask({ lc, watching: false, ended: true, saves: 3, since: 1, now: 9 });
  assert.deepEqual([end.state, end.title, end.note], ['done', 'Live clips: 3 moments kept', 'They become clips after the stream']);
  assert.equal(liveClipperTask({ lc, watching: false, ended: true, saves: 0, now: 9 }).note, 'No moment was found');
  assert.equal(liveClipperTask({ lc, watching: false, ended: false, now: 1 }), null, 'nothing to show when nothing is watched');
});

test('reelsNotMade: why the kill montages and match reels were not made, from the job or render.json', () => {
  const files = {};
  const readJson = (f) => { if (!Object.hasOwn(files, f)) throw new Error('missing'); return files[f]; };
  const exists = () => true;
  const out = path.join('C:', 'runs', 'x');
  const rv = { type: 'review', h: 'C:/r/a.mkv', v: 'C:/r/a-v.mkv' };
  assert.equal(reelsNotMade({ type: 'review' }, out, { readJson, exists }), 'the stream was not recorded');
  assert.equal(reelsNotMade({ type: 'review', h: 'C:/r/a.mkv' }, out, { readJson, exists }), 'there is no portrait (V) recording of this stream');
  assert.equal(reelsNotMade(rv, out, { readJson, exists: (p) => p !== rv.v }), 'the portrait (V) recording is missing');
  assert.equal(reelsNotMade(rv, out, { readJson, exists }), 'the reel step left no result; see the log');
  files[path.join(out, 'render.json')] = { montage: { status: 'skipped', reason: 'no kills were found in the recording' } };
  assert.equal(reelsNotMade(rv, out, { readJson, exists }), 'no kills were found in the recording');
  files[path.join(out, 'render.json')] = { montage: { status: 'failed' } };
  assert.equal(reelsNotMade(rv, out, { readJson, exists }), 'failed');
  files[path.join(out, 'render.json')] = { montage: { status: 'made' } };
  assert.equal(reelsNotMade(rv, out, { readJson, exists }), null);
  assert.equal(reelsNotMade({ type: 'full', h: 'a' }, out, { readJson, exists }), 'there is no portrait (V) recording');
  assert.equal(reelsNotMade({ type: 'full', h: 'a', v: 'b' }, out, { readJson, exists }), 'the reel step did not finish; see the log');
  files[path.join(out, 'montage', 'report.json')] = {};
  assert.equal(reelsNotMade({ type: 'full', h: 'a', v: 'b' }, out, { readJson, exists }), null);
});

test('LC1: status.json and the task panel show the live clipper while a stream is watched; a review without V says "Reels not made"', async () => {
  const s = setup();
  try {
    writeSettings(s.dataDir, { clips: { recording: 'off', live: 'while' } });
    const saves = path.join(s.dataDir, 'live-clips', '20261108-100000');
    mkdirSync(saves, { recursive: true });
    writeFileSync(path.join(saves, 'saves.jsonl'), '');
    const lc = { state: 'running', reason: null, restarts: 0, maxRestarts: 5, flagOn: false };
    const rc = createRecordClips({ clipRoot: s.root, dataDir: s.dataDir, log: s.log, spawnFn: s.spawnFn, now: s.now, liveClipper: () => lc });
    const taskFile = path.join(s.dataDir, 'tasks', 'live-clipper.json');
    const task = () => JSON.parse(readFileSync(taskFile, 'utf8'));
    rc.feed(s.S('stopped'));
    assert.equal(existsSync(taskFile), false, 'not live: no row');
    assert.equal(s.status().liveClipper.watching, false);
    // live and recording H only (no V recording), so the reels cannot be made after
    const live = (state) => ({ rungs: RUNGS, sinks: [{ id: 'practice-h', kind: 'record', rung: 'rec-h', state, path: s.h }, { id: 'yt', kind: 'stream', rung: 'rec-h', state }] });
    rc.feed(live('live'));
    assert.deepEqual([task().state, task().note], ['running', '0 moments kept so far']);
    s.advance(30000);
    writeFileSync(path.join(saves, 'saves.jsonl'), `${JSON.stringify({ v: 1, at: new Date(s.now()).toISOString() })}\n`);
    rc.feed(live('live'));
    assert.equal(task().note, '1 moment kept so far');
    const v = s.status().liveClipper;
    assert.deepEqual([v.state, v.watching, v.saves, v.restarts], ['running', true, 1, 0]);
    lc.state = 'not-started'; lc.reason = 'the game layer has no capture device (devices are off or none is chosen)';
    rc.feed(live('live'));
    assert.deepEqual([task().state, task().title, task().note], ['failed', 'Live clips are not being made', lc.reason]);
    lc.state = 'running'; lc.reason = null;
    s.advance(30000);
    rc.feed(live('stopped'));
    assert.deepEqual([task().state, task().title], ['done', 'Live clips: 1 moment kept']);
    // the review job: H only, so no --montage, and the finished task says why the reels were not made
    assert.equal(s.spawned.length, 1);
    assert.equal(s.spawned[0].argv.includes('--montage'), false);
    const lout = path.join(s.dataDir, 'clips', 'runs', 'practice-h-1', 'long'); // D406: the long video was made
    mkdirSync(lout, { recursive: true }); writeFileSync(path.join(lout, 'long.json'), JSON.stringify({ status: 'made' }));
    s.spawned[0].c.emit('exit', 0);
    const done = readTask(s.dataDir, 'clip-practice-h-1');
    assert.equal(done.state, 'done');
    assert.equal(done.note, '0 clips made. Reels not made: there is no portrait (V) recording of this stream');
    assert.equal(s.status().last.reelsNotMade, 'there is no portrait (V) recording of this stream');
    assert.ok(s.lines.some((l) => /reels not made from practice-h-1/.test(l)));
  } finally { rmSync(s.d, { recursive: true, force: true }); }
});

test('LL4 (D342): after a stream clip job the game pack check runs last, hidden and below normal, only with learning-train on, never while live', async () => {
  const s = setup();
  try {
    writeFileSync(path.join(s.root, 'services', 'clip', 'pack_tune.py'), '');
    writeSettings(s.dataDir, { clips: { recording: 'after', live: 'after' } });
    let on = false;
    for (const n of [1, 2, 3]) labelSession(s.dataDir, `s${n}`); // D502: the check is queued only when it can pass (3 sessions)
    const rc = createRecordClips({ clipRoot: s.root, dataDir: s.dataDir, log: s.log, spawnFn: s.spawnFn, now: s.now, trainFlag: () => on });
    const stream = () => { rc.feed(s.S('live', { stream: 'live' })); s.advance(60000); rc.feed(s.S('stopped')); };
    // flag off (the default): the stream's clips are made, no check follows
    stream();
    assert.equal(s.spawned.length, 1);
    s.spawned[0].c.emit('exit', 0);
    assert.equal(s.spawned.length, 1, 'flag off: no game pack check');
    // a plain recording (not a stream) never queues the check
    on = true;
    rc.feed(s.S('live')); rc.feed(s.S('stopped'));
    s.spawned[1].c.emit('exit', 0);
    assert.equal(s.spawned.length, 2, 'recording only: no game pack check');
    // flag on, a stream: the check follows its clip job, last in the queue
    stream();
    assert.equal(s.spawned.length, 3);
    s.spawned[2].c.emit('exit', 1);
    assert.equal(s.spawned.length, 4, 'after the stream clip job (done or failed)');
    const t = s.spawned[3];
    assert.equal(t.o.windowsHide, true);
    assert.equal(t.argv[1], path.join(s.root, 'services', 'clip', 'pack_tune.py'));
    assert.deepEqual(t.argv.slice(2, 5), ['--data-dir', s.dataDir, 'propose']);
    assert.equal(s.status().running.type, 'train');
    // a stream that starts stops it (nothing extra while live); it runs again after the stream
    rc.feed(s.S('stopped', { stream: 'live' }));
    assert.equal(t.c.killed, true, 'live: the check is stopped');
    await tick(); await tick();
    rc.feed(s.S('stopped', { stream: 'live' }));
    assert.equal(s.spawned.length, 4, 'nothing starts while live');
    rc.feed(s.S('stopped'));
    assert.equal(s.spawned.length, 5, 'the check runs again after the stream');
    const again = s.spawned[4];
    const out = again.argv[again.argv.indexOf('--report') + 1];
    mkdirSync(path.dirname(out), { recursive: true });
    writeFileSync(out, JSON.stringify({ candidate: { id: '20261111-200000-0.8.1', version: '0.8.1' }, values: [] }));
    again.c.emit('exit', 0);
    const task = readTask(s.dataDir, `clip-${path.basename(path.dirname(out))}`);
    assert.deepEqual([task.state, task.title], ['done', 'Game pack check done']);
    assert.match(task.note, /Game pack 0\.8\.1 proposed \(status unverified\); it waits for your approval/);
    assert.equal(s.status().last.kind, 'live', 'the check does not replace the last clip run');
    // closing Ujwalam during a check keeps it for the next start (D502: only with labels new since the last check)
    stream();
    s.spawned.at(-1).c.emit('exit', 0);
    assert.notEqual(s.status().running?.type, 'train', 'D502: the same labels do not queue another check');
    assert.ok(s.lines.some((l) => /no game pack check queued: no new labels since the last check/.test(l)));
    labelSession(s.dataDir, 's4');
    stream();
    s.spawned.at(-1).c.emit('exit', 0);
    assert.equal(s.status().running.type, 'train');
    rc.stop();
    await tick(); await tick();
    const rc2 = createRecordClips({ clipRoot: s.root, dataDir: s.dataDir, log: s.log, spawnFn: s.spawnFn, now: s.now, trainFlag: () => on }); // D502: runs again by itself
    const n = s.spawned.length;
    rc2.feed(s.S('stopped'));
    assert.equal(s.spawned.length, n + 1);
    assert.ok(s.spawned.at(-1).argv.includes('propose'));
  } finally { rmSync(s.d, { recursive: true, force: true }); }
});

test('D502: no game pack check task without enough labelled sessions; the reason is logged once; a carried-over one is dropped', async () => {
  const s = setup();
  try {
    writeFileSync(path.join(s.root, 'services', 'clip', 'pack_tune.py'), '');
    writeSettings(s.dataDir, { clips: { recording: 'after', live: 'after' } });
    labelSession(s.dataDir, 's1'); labelSession(s.dataDir, 's2', false); // one with a confirmed review answer, one without
    assert.deepEqual(packCheckWanted(s.dataDir), { ok: false, sig: packCheckWanted(s.dataDir).sig, reason: 'labels in 1 session(s); 3 or more are needed' });
    const rc = createRecordClips({ clipRoot: s.root, dataDir: s.dataDir, log: s.log, spawnFn: s.spawnFn, now: s.now, trainFlag: () => true });
    for (let i = 0; i < 2; i++) { rc.feed(s.S('live', { stream: 'live' })); s.advance(60000); rc.feed(s.S('stopped')); s.spawned.at(-1).c.emit('exit', 0); }
    assert.equal(s.spawned.length, 2, 'two stream clip jobs, no check');
    assert.ok(!s.spawned.some((x) => x.argv.includes('propose')));
    assert.ok(!readdirSync(path.join(s.dataDir, 'tasks')).some((n) => n.startsWith('clip-pack-check')), 'no task row');
    assert.equal(s.lines.filter((l) => /no game pack check queued: labels in 1 session\(s\); 3 or more are needed/.test(l)).length, 1, 'logged once');
    rc.stop(); await tick();
    // a status from an older Ujwalam with a queued check: not run, no task
    const f = path.join(s.dataDir, 'clips', 'status.json'); const st = JSON.parse(readFileSync(f, 'utf8'));
    st.queued = [{ type: 'train', kind: 'train', name: 'pack-check-x', jobId: 'abcdef01' }]; writeFileSync(f, JSON.stringify(st));
    const rc2 = createRecordClips({ clipRoot: s.root, dataDir: s.dataDir, log: s.log, spawnFn: s.spawnFn, now: s.now, trainFlag: () => true });
    rc2.feed(s.S('stopped'));
    assert.equal(s.spawned.length, 2);
    assert.ok(s.lines.some((l) => /game pack check from the last session is not run: labels in 1 session/.test(l)));
    rc2.stop();
  } finally { rmSync(s.d, { recursive: true, force: true }); }
});

test('LL4 (D342): trainNote and the check spec in plain words', () => {
  const read = (j) => () => j;
  assert.equal(trainNote(3, 'x'), 'Not run: the flag learning-train is off');
  assert.equal(trainNote(1, 'x'), 'Something went wrong; see the log');
  assert.equal(trainNote(0, 'x', { readJson: () => { throw new Error('none'); } }), 'Done; no report was written');
  assert.equal(trainNote(0, 'x', { readJson: read({ candidate: null, values: [{ status: 'insufficient', reason: 'labels in 1 session(s); 3 or more are needed (2 held out, at least 1 to train)' }] }) }),
    'No game pack change: labels in 1 session(s); 3 or more are needed (2 held out, at least 1 to train)');
  const s = setup();
  try {
    const job = { type: 'train', kind: 'train', name: 'pack-check-1' };
    assert.equal(clipRunSpec({ clipRoot: s.root, dataDir: s.dataDir, job }).reason, 'the game pack check is not in the clip maker folder');
    assert.deepEqual(jobStages(job), ['train']);
    assert.equal(stageWords('train', job).measured, false, 'one quiet step: never called stuck');
  } finally { rmSync(s.d, { recursive: true, force: true }); }
});

test('speech model (Codex review round 2): checked before the job; missing or damaged skips only the captions, the job runs and says so', async () => {
  for (const ok of [false, true]) {
    const s = setup();
    try {
      writeSettings(s.dataDir, { clips: { recording: 'after' } });
      let checks = 0;
      let answer;
      const rc = createRecordClips({ clipRoot: s.root, dataDir: s.dataDir, log: s.log, spawnFn: s.spawnFn, now: s.now, captionsModel: () => { checks += 1; return new Promise((r) => { answer = r; }); } });
      rc.feed(s.S('live')); s.advance(60000); rc.feed(s.S('stopped'));
      assert.equal(s.spawned.length, 0, 'waits for the check');
      answer(ok);
      await tick(); await tick();
      assert.equal(s.spawned.length, 1, 'the job runs either way');
      assert.equal(checks, 1);
      const env = s.spawned[0].o.env;
      assert.equal(env.UJWALAM_REEL_CAPTIONS, ok ? undefined : 'off');
      assert.equal(s.lines.some((l) => l.includes(CAPTIONS_SKIPPED)), !ok);
      assert.match(CAPTIONS_SKIPPED, /Settings > Downloads/);
      const task = () => { const dir = path.join(s.dataDir, 'tasks'); return readdirSync(dir).map((n) => JSON.parse(readFileSync(path.join(dir, n), 'utf8'))).find((x) => x.kind === 'clips'); };
      assert.equal(task().note, ok ? null : CAPTIONS_SKIPPED, 'task bar while running');
      s.spawned[0].c.emit('exit', 0);
      assert.equal(task().note.includes(CAPTIONS_SKIPPED), !ok, `task bar when done: ${JSON.stringify(task())}`);
    } finally { rmSync(s.d, { recursive: true, force: true }); }
  }
});
test('speech model: each clip job checks again, so captions come back once the model is downloaded', async () => {
  const s = setup();
  try {
    writeSettings(s.dataDir, { clips: { recording: 'after' } });
    const answers = [false, true];
    const rc = createRecordClips({ clipRoot: s.root, dataDir: s.dataDir, log: s.log, spawnFn: s.spawnFn, now: s.now, captionsModel: () => answers.shift() });
    rc.feed(s.S('live')); s.advance(60000); rc.feed(s.S('stopped'));
    assert.equal(s.spawned[0].o.env.UJWALAM_REEL_CAPTIONS, 'off');
    s.spawned[0].c.emit('exit', 0);
    rc.feed(s.S('live', { h: path.join(path.dirname(s.h), 'practice-h-2.mkv') }));
    writeFileSync(path.join(path.dirname(s.h), 'practice-h-2.mkv'), '');
    s.advance(60000); rc.feed(s.S('stopped', { h: path.join(path.dirname(s.h), 'practice-h-2.mkv') }));
    assert.equal(s.spawned.length, 2);
    assert.equal(s.spawned[1].o.env.UJWALAM_REEL_CAPTIONS, undefined, 'the second job has captions');
  } finally { rmSync(s.d, { recursive: true, force: true }); }
});
test('D403: each finished job is recorded (jobs.jsonl); the recording cleanup runs once at start-up and after each job, off air and idle only', async () => {
  const s = setup();
  try {
    writeSettings(s.dataDir, { clips: { recording: 'after', live: 'off' } });
    const calls = [];
    const cleanupImpl = async (o) => { calls.push({ folder: o.folder, flagOn: o.flagOn, running: o.state.running, queued: o.state.queued.length }); return { ran: true, deleted: [], kept: [] }; };
    let flag = true;
    const rc = createRecordClips({ clipRoot: s.root, dataDir: s.dataDir, log: s.log, spawnFn: s.spawnFn, now: s.now, recordingsFolder: () => path.dirname(s.h), cleanupFlag: () => flag, cleanupImpl });
    rc.feed(s.S('live')); // recording: no start-up pass while recording
    await tick();
    assert.equal(calls.length, 0);
    rc.feed(s.S('stopped')); await tick();
    // the job started at this feed, so the start-up pass waits until no job runs
    assert.equal(s.spawned.length, 1); assert.equal(calls.length, 0);
    s.spawned[0].c.emit('exit', 0); await tick();
    assert.equal(calls.length, 1, 'after the job');
    assert.deepEqual(calls[0], { folder: path.dirname(s.h), flagOn: true, running: null, queued: 0 });
    const recs = readFileSync(path.join(s.dataDir, 'clips', 'jobs.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(recs.length, 1);
    assert.deepEqual({ h: recs[0].h, v: recs[0].v, type: recs[0].type, result: recs[0].result, code: recs[0].code }, { h: s.h, v: s.v, type: 'full', result: 'done', code: 0 });
    flag = false;
    rc.feed(s.S('live')); rc.feed(s.S('stopped')); s.spawned[1].c.emit('exit', 1); await tick();
    assert.equal(calls.length, 1, 'flag off: no pass');
    const recs2 = readFileSync(path.join(s.dataDir, 'clips', 'jobs.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(recs2[1].result, 'failed');
    // A fresh start, off air and idle: one start-up pass.
    flag = true;
    const calls2 = [];
    const rc2 = createRecordClips({ clipRoot: s.root, dataDir: s.dataDir, log: s.log, spawnFn: s.spawnFn, now: s.now, recordingsFolder: path.dirname(s.h), cleanupFlag: () => true, cleanupImpl: async (o) => { calls2.push(o); return { deleted: [] }; } });
    rc2.feed(s.S('stopped')); await tick(); rc2.feed(s.S('stopped')); await tick();
    assert.equal(calls2.length, 1, 'once at start-up');
    rc2.stop(); rc.stop();
  } finally { rmSync(s.d, { recursive: true, force: true }); }
});
test('Codex round 4: polls during a model check start no second check (P3); a check that ends after going live starts nothing until off air (P1)', async () => {
  const s = setup();
  try {
    writeSettings(s.dataDir, { clips: { recording: 'after', live: 'off' } });
    let checks = 0; let answer;
    const rc = createRecordClips({ clipRoot: s.root, dataDir: s.dataDir, log: s.log, spawnFn: s.spawnFn, now: s.now, captionsModel: () => { checks += 1; return new Promise((r) => { answer = r; }); } });
    rc.feed(s.S('live')); s.advance(60000); rc.feed(s.S('stopped'));
    rc.feed(s.S('stopped')); rc.feed(s.S('stopped'));
    assert.equal(checks, 1, 'one check while it runs');
    rc.feed(s.S('stopped', { stream: 'live' })); // back on air before the check ends
    answer(true); await tick(); await tick();
    assert.equal(s.spawned.length, 0, 'no job starts while live');
    rc.feed(s.S('stopped')); await tick();
    assert.equal(s.spawned.length >= 1, true, 'starts once off air');
    rc.stop();
  } finally { rmSync(s.d, { recursive: true, force: true }); }
});
test('D406 longNotMade: only for a long job; null when made, too short or switched off; the reason when it failed or never ran', () => {
  const out = 'D:/runs/x';
  const long = path.join(out, 'long', 'long.json');
  let doc = null;
  const readJson = (f) => { if (path.resolve(f) !== path.resolve(long) || !doc) throw new Error('missing'); return doc; };
  const exists = () => true;
  const job = { type: 'long', h: 'C:/r/a.mkv' };
  assert.equal(longNotMade(job, out, { readJson, exists }), 'the long video step did not finish; see the log');
  doc = { status: 'failed', reason: 'part 2 did not render: boom' };
  assert.equal(longNotMade(job, out, { readJson, exists }), 'part 2 did not render: boom');
  for (const status of ['made', 'skipped', 'off']) { doc = { status, reason: 'x' }; assert.equal(longNotMade(job, out, { readJson, exists }), null, status); }
  doc = null;
  for (const type of ['full', 'review', 'train']) assert.equal(longNotMade({ type, h: 'C:/r/a.mkv' }, out, { readJson, exists }), null, type);
  assert.equal(longNotMade({ type: 'long', h: 'C:/r/a.mkv' }, out, { readJson, exists: () => false }), null, 'the recording is gone');
});

test('D406 clipRunSpec: the long job runs `clipper long` on the H recording into the clip job\'s run folder; no H, no job', () => {
  const root = 'C:/clip'; const script = path.join(root, 'services', 'clip', 'clipper.py');
  const py = path.join(root, '.venv', 'Scripts', 'python.exe');
  const has = (l) => (p) => [py, ...l].some((x) => path.resolve(x) === path.resolve(p));
  const r = clipRunSpec({ clipRoot: root, dataDir: 'D', outRoot: 'E:/clips', job: { type: 'long', h: 'C:/r/h.mkv', name: 'h' }, exists: has([script, 'C:/r/h.mkv']) });
  assert.deepEqual(r.spec.argv.slice(4), ['long', '--threads', '4', '--encoder', 'h264_nvenc', '--recording', 'C:/r/h.mkv', '--publish', 'E:/clips', '--out', path.join('D', 'clips', 'runs', 'h')]);
  assert.equal(clipRunSpec({ clipRoot: root, dataDir: 'D', job: { type: 'long', h: 'C:/r/h.mkv', name: 'h' }, exists: has([script]) }).spec, null);
  assert.deepEqual(jobStages({ type: 'long', h: 'a.mkv' }), ['long']);
});

const makeLong = (s, extra = {}) => createRecordClips({ clipRoot: s.root, dataDir: s.dataDir, log: s.log, spawnFn: s.spawnFn, now: s.now, longFlag: () => true, ...extra });

test('D406: the long video is its own job after the clip job; it waits while recording or live, and is killed (whole tree) when either starts', async () => {
  const s = setup();
  try {
    writeSettings(s.dataDir, { clips: { recording: 'after', live: 'off' } });
    const killed = [];
    const rc = makeLong(s, { killTreeFn: (c) => { killed.push(c); c.kill(); } });
    rc.feed(s.S('live')); rc.feed(s.S('stopped'));
    assert.equal(s.spawned.length, 1);
    assert.equal(s.spawned[0].argv.includes('long'), false, 'the clip job itself has no long step');
    rc.feed(s.S('live')); // a new recording starts while the clip job runs: clip stages carry on (unchanged)
    assert.equal(killed.length, 0, 'a plain recording does not stop the clip stages');
    s.spawned[0].c.emit('exit', 0); await tick();
    assert.equal(s.spawned.length, 1, 'the long job waits while the recording runs');
    assert.equal(s.status().queued.filter((j) => j.type === 'long').length, 1);
    const waiting = readTask(s.dataDir, 'long-practice-h-1');
    assert.equal(waiting.note, 'Waiting until the recording ends');
    rc.feed(s.S('stopped', { h: 'C:/other/x-h.mkv', v: null })); // that recording stops (no file: no new clip job)
    const longs = s.spawned.filter((x) => x.argv.includes('long'));
    assert.equal(longs.length, 1, 'off air and no recording: the long job starts');
    rc.feed(s.S('live', { h: 'C:/other/y-h.mkv' })); // a recording starts: the long job stops
    assert.deepEqual(killed, [longs[0].c]);
    await tick(); await tick();
    assert.equal(s.spawned.filter((x) => x.argv.includes('long')).length, 1, 'nothing starts again while recording');
    rc.feed(s.S('stopped', { h: 'C:/other/y-h.mkv' }));
    rc.feed(s.S('stopped', { h: 'C:/other/y-h.mkv' }));
    // Codex round 2: the long job's exit runs dispatch, so the x-h clip job (allowed beside a plain recording) started
    // then; the long job, a continuation, waits for idle outputs and its turn
    const xh = s.spawned.find((x) => /x-h/.test(x.argv.join(' ')));
    if (xh) { xh.c.emit('exit', 0); await tick(); rc.feed(s.S('stopped', { h: 'C:/other/y-h.mkv' })); }
    const again = s.spawned.filter((x) => x.argv.includes('long'));
    assert.equal(again.length, 2, 'it runs again once off air');
    rc.feed(s.S('stopped', { stream: 'live', h: 'C:/other/y-h.mkv' }));
    assert.deepEqual(killed, [longs[0].c, again[1].c], 'a stream that starts stops it too');
    rc.stop();
  } finally { rmSync(s.d, { recursive: true, force: true }); }
});

test('D406: a long video alone reaches auto-post (countClips counts long/published.json); a failed one says why and posts nothing', async () => {
  const s = setup();
  try {
    writeSettings(s.dataDir, { clips: { recording: 'after', live: 'off' } });
    const runs = [];
    const rc = makeLong(s, { postChain: { afterRun: (out) => { runs.push(out); }, tick: () => {} } });
    rc.feed(s.S('live')); rc.feed(s.S('stopped'));
    s.spawned[0].c.emit('exit', 0); await tick();
    assert.equal(runs.length, 0, 'the clip job made nothing');
    const out = path.join(s.dataDir, 'clips', 'runs', 'practice-h-1');
    rc.feed(s.S('stopped'));
    const long = s.spawned.find((x) => x.argv.includes('long'));
    assert.ok(long);
    mkdirSync(path.join(out, 'long'), { recursive: true });
    writeFileSync(path.join(out, 'long', 'long.json'), JSON.stringify({ status: 'made' }));
    writeFileSync(path.join(out, 'long', 'published.json'), JSON.stringify({ files: [{ file: 'codm_long-highlights_x_kills-9_01_h.mp4' }] }));
    assert.equal(countClips(out), 1);
    long.c.emit('exit', 0); await tick();
    assert.deepEqual(runs, [out]);
    const task = readTask(s.dataDir, 'long-practice-h-1');
    assert.deepEqual([task.state, task.title], ['done', 'Long highlights video done for practice-h-1']);
    // the job records stay the clip job's only (the cleanup reads long.json itself)
    const recs = readFileSync(path.join(s.dataDir, 'clips', 'jobs.jsonl'), 'utf8').trim().split('\n');
    assert.equal(recs.length, 1);
    rc.feed(s.S('live')); rc.feed(s.S('stopped'));
    s.spawned.at(-1).c.emit('exit', 0); await tick(); rc.feed(s.S('stopped'));
    const before = runs.length; // the second clip job's run folder holds the first long video: packaged again, deduplicated there
    writeFileSync(path.join(out, 'long', 'long.json'), JSON.stringify({ status: 'failed', reason: 'the parts did not join' }));
    s.spawned.at(-1).c.emit('exit', 1); await tick();
    // two long jobs of one name: two tasks (Codex review 10); the second one's says why it was not made
    const dir2 = path.join(s.dataDir, 'tasks');
    const longs2 = readdirSync(dir2).filter((x) => /^long-practice-h-1-[0-9a-f]{8}\.json$/.test(x)).map((x) => JSON.parse(readFileSync(path.join(dir2, x), 'utf8')));
    assert.equal(longs2.length, 2);
    assert.ok(longs2.some((t2) => t2.state === 'failed' && t2.note === 'Not made: the parts did not join'));
    assert.equal(runs.length, before, 'a failed long video posts nothing');
    rc.stop();
  } finally { rmSync(s.d, { recursive: true, force: true }); }
});

test('D503: one log per step (run-<session>-<step>.log); a step reads only its own start for the failure; a big log is rotated', async () => {
  const s = setup();
  try {
    writeSettings(s.dataDir, { clips: { recording: 'after', live: 'off' } });
    const rc = makeLong(s);
    rc.feed(s.S('live')); rc.feed(s.S('stopped'));
    const clipsDir = path.join(s.dataDir, 'clips');
    const clipLog = path.join(clipsDir, 'run-practice-h-1-clips.log');
    assert.ok(existsSync(clipLog), 'the clip job writes its own log');
    assert.match(readFileSync(clipLog, 'utf8'), /^=== Ujwalam: making clips from practice-h-1, start 1 at /m, 'each start has a header line');
    // the clip job's own crash text is in its log; it ends well anyway
    writeFileSync(clipLog, "Traceback\nAttributeError: 'NoneType' object has no attribute 'get'\n", { flag: 'a' });
    s.spawned[0].c.emit('exit', 0); await tick();
    rc.feed(s.S('stopped'));
    const long = s.spawned.find((x) => x.argv.includes('long'));
    assert.ok(long, 'the long job runs');
    const longLog = path.join(clipsDir, 'run-practice-h-1-long.log');
    assert.ok(existsSync(longLog), 'the long video writes its own log, never the clip job\'s');
    writeFileSync(longLog, 'usage: clipper long [-h] --out OUT\nclipper long: error: argument --threads: invalid choice: \'8\' (choose from \'1\', \'2\', \'3\', \'4\')\n', { flag: 'a' });
    long.c.emit('exit', 2); await tick();
    const fp = Object.values(readFailures(s.dataDir)).map((f) => f.fp.line);
    assert.deepEqual(fp, ["clipper long: error: argument --threads: invalid choice: '8' (choose from '1', '2', '3', '4')"], 'the long step\'s own error line, not the clip job\'s');
    assert.match(readFileSync(clipLog, 'utf8'), /AttributeError/, 'the clip job\'s log is untouched by the long step');
    rc.stop();
  } finally { rmSync(s.d, { recursive: true, force: true }); }
});

test('D503: runLogName and logSince: the step names; the tail after the last start header only', () => {
  assert.equal(runLogName({ type: 'full', name: 'a-1' }), 'run-a-1-clips.log');
  assert.equal(runLogName({ type: 'review', name: 'a-1' }), 'run-a-1-review.log');
  assert.equal(runLogName({ type: 'long', name: 'a-1' }), 'run-a-1-long.log');
  assert.equal(runLogName({ type: 'beatdrop', name: 'a-1' }), 'run-a-1-beatdrop-moments.log');
  assert.equal(runLogName({ type: 'beatdrop', step: 'retake', name: 'a-1' }), 'run-a-1-beatdrop-retake.log');
  assert.equal(runLogName({ type: 'train', name: 'pack-check-1' }), 'run-pack-check-1-check.log');
  const text = '=== Ujwalam: x, start 1 at t ===\nValueError: old\n=== Ujwalam: x, start 2 at t ===\nok\n';
  assert.equal(logSince(text), '=== Ujwalam: x, start 2 at t ===\nok\n');
  assert.equal(logSince('no header\n'), 'no header\n');
});

test('D503: a step log over the size limit is rotated to .log.1 at the next start (one old copy kept)', async () => {
  const s = setup();
  try {
    writeSettings(s.dataDir, { clips: { recording: 'after', live: 'off' } });
    mkdirSync(path.join(s.dataDir, 'clips'), { recursive: true });
    const f = path.join(s.dataDir, 'clips', 'run-practice-h-1-clips.log');
    writeFileSync(f, Buffer.alloc(LOG_ROTATE_BYTES + 1, 0x61));
    const rc = make(s);
    rc.feed(s.S('live')); rc.feed(s.S('stopped'));
    assert.ok(existsSync(`${f}.1`), 'the old log is kept once');
    assert.ok(readFileSync(f, 'utf8').length < 1000, 'the new log starts small');
    rc.stop();
  } finally { rmSync(s.d, { recursive: true, force: true }); }
});

test('D503, D531: a long video not made is tried again by itself (off air, idle, lowest priority) with a growing wait (15 min, then 1 h, ...), a new clip maker version at once; the card offers Make long video again', async () => {
  const s = setup();
  try {
    writeSettings(s.dataDir, { clips: { recording: 'after', live: 'off' } });
    writeFileSync(s.h, 'h'); writeFileSync(s.v, 'v');
    appendJobRecord(s.dataDir, { h: s.h, v: s.v, type: 'full', kind: 'recording', name: 'practice-h-1', result: 'done', code: 0, reelsNotMade: null, at: '2026-11-08T09:00:00.000Z' });
    const longs = () => s.spawned.filter((x) => x.argv.includes('long'));
    // the long video switched off: never tried
    const off = makeLong(s, { longFlag: () => false }); off.feed(s.S('stopped')); off.stop(); await tick();
    assert.equal(longs().length, 0, 'flag off: no retry');
    const rc = makeLong(s);
    rc.feed(s.S('stopped', { stream: 'live' }));
    assert.equal(longs().length, 0, 'live: no retry');
    rc.feed(s.S('stopped'));
    assert.equal(longs().length, 1, 'off air and idle: the long video is tried again');
    const run = s.status().running;
    assert.deepEqual([run.type, run.autoRetry, run.name], ['long', true, 'practice-h-1']);
    assert.ok(s.lines.some((l) => /trying the long highlights video of practice-h-1 again by itself \(try 1\): the long video is not made yet/.test(l)));
    longs()[0].c.emit('exit', 1); await tick();
    rc.feed(s.S('stopped'));
    assert.equal(longs().length, 1, 'not again at once: the next idle check');
    s.advance(15 * 60000); rc.feed(s.S('stopped'));
    assert.equal(longs().length, 2, 'the second try');
    longs()[1].c.emit('exit', 1); await tick();
    s.advance(15 * 60000); rc.feed(s.S('stopped'));
    s.advance(15 * 60000); rc.feed(s.S('stopped'));
    assert.equal(longs().length, 2, 'D531: after the second try the next one waits 1 hour');
    const last = readTask(s.dataDir, 'long-practice-h-1');
    assert.equal(last.state, 'failed');
    assert.match(last.note, /^Tried 2 times by itself\. Not made: the long video step did not finish/);
    assert.deepEqual([last.again, last.againText], [true, 'Make long video again']);
    assert.equal(JSON.parse(readFileSync(path.join(s.dataDir, 'clips', LONG_RETRY_FILE), 'utf8'))['practice-h-1'].tries, 2);
    rc.stop(); await tick();
    // a new clip maker version (an update with a fix) may try again; a made video clears the count
    writeFileSync(path.join(s.root, 'services', 'clip', 'clipper.py'), '# fixed\n');
    const rc2 = makeLong(s); rc2.feed(s.S('stopped'));
    assert.equal(longs().length, 3, 'a new version: tried again');
    const out = path.join(s.dataDir, 'clips', 'runs', 'practice-h-1', 'long'); mkdirSync(out, { recursive: true });
    const id = fileIdentity(s.h);
    writeFileSync(path.join(out, 'long.json'), JSON.stringify({ status: 'made', recordingPath: path.resolve(s.h), recordingId: { size: id.size, ino: id.ino, mtimeNs: id.mtimeNs } }));
    const posted = [];
    longs()[2].c.emit('exit', 0); await tick();
    assert.equal(JSON.parse(readFileSync(path.join(s.dataDir, 'clips', LONG_RETRY_FILE), 'utf8'))['practice-h-1'], undefined, 'made for this recording: the count is cleared');
    rc2.stop(); await tick();
    assert.deepEqual(posted, []);
  } finally { rmSync(s.d, { recursive: true, force: true }); }
});

test('D503 review 2/3/5: the count clears only when the cleanup would see the video made; an automatic retry never posts; a "make clips?" question holds it', async () => {
  const s = setup();
  try {
    writeSettings(s.dataDir, { clips: { recording: 'after', live: 'off' } });
    writeFileSync(s.h, 'h');
    appendJobRecord(s.dataDir, { h: s.h, v: null, type: 'full', kind: 'recording', name: 'practice-h-1', result: 'done', code: 0, reelsNotMade: null, at: '2026-11-08T09:00:00.000Z' });
    const longs = () => s.spawned.filter((x) => x.argv.includes('long'));
    const out = path.join(s.dataDir, 'clips', 'runs', 'practice-h-1', 'long');
    const posted = [];
    const rc = makeLong(s, { postChain: { afterRun: (o) => { posted.push(o); }, tick: () => {} } });
    rc.feed(s.S('stopped'));
    assert.equal(longs().length, 1);
    // the clipper says "off" (the flag read off on its side): longNotMade calls that done, the cleanup does not
    mkdirSync(out, { recursive: true }); writeFileSync(path.join(out, 'long.json'), JSON.stringify({ status: 'off' }));
    longs()[0].c.emit('exit', 0); await tick();
    assert.equal(readLongRetries(s.dataDir)['practice-h-1'].tries, 1, 'off: the count stays');
    // made, but for another file identity: still not proof
    s.advance(15 * 60000); rc.feed(s.S('stopped'));
    assert.equal(longs().length, 2);
    writeFileSync(path.join(out, 'long.json'), JSON.stringify({ status: 'made', recordingPath: path.resolve(s.h), recordingId: { size: '1', ino: '1', mtimeNs: '1' } }));
    mkdirSync(path.join(s.dataDir, 'clips', 'runs', 'practice-h-1', 'long'), { recursive: true });
    writeFileSync(path.join(out, 'published.json'), JSON.stringify({ files: [{ file: 'x_long_h.mp4' }] }));
    longs()[1].c.emit('exit', 0); await tick();
    assert.equal(readLongRetries(s.dataDir)['practice-h-1'].tries, 2, 'identity mismatch: the count stays');
    assert.deepEqual(posted, [], 'an automatic retry never posts; the user can post it by hand');
    s.advance(15 * 60000); rc.feed(s.S('stopped'));
    assert.equal(longs().length, 2, 'D531: the third try waits 1 hour after the second');
    rc.stop(); await tick();
    // a pending "make clips?" question: no retry at all
    writeFileSync(path.join(s.root, 'services', 'clip', 'clipper.py'), '# v2');
    const rc2 = makeLong(s);
    rc2.feed(s.S('live')); rc2.feed(s.S('stopped')); // a recording ended with mode "after": a clip job queued
    writeSettings(s.dataDir, { clips: { recording: 'ask', live: 'off' } });
    s.spawned.at(-1).c.emit('exit', 0); await tick();
    rc2.stop(); await tick();
    const rc3 = makeLong(s, { recordingsFolder: null });
    rc3.feed(s.S('live')); rc3.feed(s.S('stopped')); // ask: a question waits
    assert.equal(rc3.state().asks.length, 1);
    const before = longs().length;
    s.advance(15 * 60000); rc3.feed(s.S('stopped'));
    assert.equal(longs().length, before, 'a question waiting for this recording: no automatic retry of it (D531: other recordings are not held)');
    rc3.stop();
  } finally { rmSync(s.d, { recursive: true, force: true }); }
});

test('D406: with the flag off no long job is queued', async () => {
  const s = setup();
  try {
    writeSettings(s.dataDir, { clips: { recording: 'after', live: 'off' } });
    const rc = makeLong(s, { longFlag: () => false });
    rc.feed(s.S('live')); rc.feed(s.S('stopped'));
    s.spawned[0].c.emit('exit', 0); await tick(); rc.feed(s.S('stopped'));
    assert.equal(s.spawned.length, 1);
    rc.stop();
  } finally { rmSync(s.d, { recursive: true, force: true }); }
});

test('clipStyles: the reel styles a job used and the plain-word notes per layout, from render.json (RS4)', async () => {
  const { clipStyles } = await import('../services/studio-ui/record-clips.mjs');
  const rows = { clips: [{ style: { name: 'Warm' }, styleNotApplied: [{ layout: 'v-crop', note: 'style not applied: v-crop (crop)' }] }, { style: { name: 'Warm' } }, { style: null }] };
  assert.deepEqual(clipStyles('o', { readJson: () => rows }), { names: ['Warm'], notApplied: ['style not applied: v-crop (crop)'] });
  assert.equal(clipStyles('o', { readJson: () => ({ clips: [{ style: null }] }) }), null);
  assert.equal(clipStyles('o', { readJson: () => { throw new Error('missing'); } }), null);
});

// ---- D502: failures in plain words, failure fingerprints, the job's own action in the log ----
test('D502 failureNote: argparse errors and Python crashes are named in plain words; lastErrorLine finds the last one', () => {
  const argparse = 'usage: clipper.py run [-h] ...\nclipper.py run: error: argument --threads: invalid choice: \'8\' (choose from 1, 2, 3, 4)\n';
  assert.equal(failureNote(2, argparse), "The clip maker could not read this job's settings. This is a bug in Ujwalam; the details are in the log.");
  const crash = 'Traceback (most recent call last):\n  File "clipper.py", line 9\nAttributeError: \'NoneType\' object has no attribute \'get\'\n';
  assert.equal(lastErrorLine(crash), "AttributeError: 'NoneType' object has no attribute 'get'");
  assert.equal(failureNote(1, crash), 'The clip maker stopped with an error (AttributeError). This is a bug in Ujwalam; the details are in the log.');
  assert.equal(failureNote(1, 'clipper: error: the recording has no sound\n'), 'Not finished: the recording has no sound');
  assert.equal(failureNote(1, ''), 'The clip maker ended with exit code 1; the details are in the log.');
  assert.doesNotMatch(failureNote(1, ''), /Something went wrong/);
});

test('fix C 2026-12-10 notMadeNote: a BeatDrop not made on purpose says why in its task note', () => {
  const log = 'beatdrop B1: 2 verified own kill(s) in this recording\nbeatdrop B1: not made: only 2 own kills found in this recording; a BeatDrop needs at least 4\n';
  assert.equal(notMadeNote(log), 'Not made: only 2 own kills found in this recording; a BeatDrop needs at least 4');
  assert.equal(notMadeNote('clipper: error: the recording has no sound\n'), null);
  assert.equal(notMadeNote(''), null);
  assert.ok(notMadeNote(`beatdrop B1: not made: ${'x'.repeat(400)}`).length <= 160);
});

test('D502 jobAction: the launcher log names what each job does', () => {
  assert.equal(jobAction({ type: 'long' }), 'making the long highlights video from');
  assert.equal(jobAction({ type: 'beatdrop', step: 'render' }), 'making the BeatDrop montage from');
  assert.equal(jobAction({ type: 'beatdrop' }), 'finding the BeatDrop moments in');
  assert.equal(jobAction({ type: 'full' }), 'making clips from');
});

test('D502 failure fingerprint: a job that failed the same way twice is not started again by itself; the user can; a new version can (review 5)', async () => {
  const s = setup();
  try {
    writeSettings(s.dataDir, { clips: { recording: 'after', live: 'off' } });
    const rc = make(s);
    rc.feed(s.S('live')); rc.feed(s.S('stopped'));
    assert.equal(s.spawned.length, 1);
    assert.ok(s.lines.some((l) => /^clips: making clips from /.test(l)));
    const logFile = readdirSync(path.join(s.dataDir, 'clips')).find((n) => /^run-.*\.log$/.test(n));
    const crash = "Traceback (most recent call last):\nAttributeError: 'NoneType' object has no attribute 'get'\n";
    writeFileSync(path.join(s.dataDir, 'clips', logFile), crash);
    s.spawned[0].c.emit('exit', 1);
    const failed = readdirSync(path.join(s.dataDir, 'tasks')).map((n) => JSON.parse(readFileSync(path.join(s.dataDir, 'tasks', n), 'utf8'))).find((x) => x.state === 'failed');
    assert.match(failed.note, /stopped with an error \(AttributeError\)\. This is a bug in Ujwalam/);
    assert.equal(failed.again, true, 'Make clips again stays for the user');
    const rec0 = Object.values(readFailures(s.dataDir))[0];
    assert.deepEqual([rec0.fp.code, rec0.fp.line, rec0.repeat], [1, "AttributeError: 'NoneType' object has no attribute 'get'", false]);
    rc.stop(); await tick();
    const name = Object.keys(readFailures(s.dataDir))[0].split('|')[3];
    const f = path.join(s.dataDir, 'clips', 'status.json');
    const carry = (job) => { const st = JSON.parse(readFileSync(f, 'utf8')); st.running = job; st.queued = []; writeFileSync(f, JSON.stringify(st)); };
    const job = { type: 'full', kind: 'recording', h: s.h, name, jobId: 'abcdef02' };
    // once: an automatic retry still runs (one failure may be chance); it fails the same way: now a repeat
    carry(job);
    const rc2 = make(s); rc2.feed(s.S('stopped'));
    assert.equal(s.spawned.length, 2, 'one failure: the automatic retry runs');
    writeFileSync(path.join(s.dataDir, 'clips', logFile), crash);
    s.spawned[1].c.emit('exit', 1);
    assert.equal(Object.values(readFailures(s.dataDir))[0].repeat, true, 'the same failure twice');
    rc2.stop(); await tick();
    carry({ ...job, jobId: 'abcdef03' });
    const rc3 = make(s); rc3.feed(s.S('stopped'));
    assert.equal(s.spawned.length, 2, 'the same failure twice: no automatic start');
    assert.ok(s.lines.some((l) => /not run again by itself: it failed last time with the same clip maker \(exit 1: AttributeError/.test(l)));
    rc3.stop(); await tick();
    // A: a job the user started (Make clips again / Resume) that was cut short by a restart runs again by itself
    carry({ ...job, jobId: 'abcdef04', userStarted: true });
    const rc4 = make(s); rc4.feed(s.S('stopped'));
    assert.equal(s.spawned.length, 3, 'the user started it: a restart mid-run is not blocked');
    assert.deepEqual(readFailures(s.dataDir), {}, 'the user start cleared the stored failure');
    rc4.stop(); await tick();
    // a new clip maker version (an update): it may run again by itself
    for (let k = 0; k < 2; k++) recordFailure(s.dataDir, job, { code: 1, line: "AttributeError: 'NoneType' object has no attribute 'get'", ver: 'x' }, 'n', 1);
    carry({ ...job, jobId: 'abcdef05' });
    writeFileSync(path.join(s.root, 'services', 'clip', 'clipper.py'), '# fixed\n');
    const rc5 = make(s); rc5.feed(s.S('stopped'));
    assert.equal(s.spawned.length, 4, 'a new version clears the match');
    s.spawned[3].c.emit('exit', 0);
    assert.deepEqual(readFailures(s.dataDir), {}, 'a finished run clears the fingerprint');
    rc5.stop();
  } finally { rmSync(s.d, { recursive: true, force: true }); }
});

test('D502 review 5 B: transient failures (busy, disk full, out of memory, driver reset) never block; ClipError is not a bug', () => {
  for (const text of ["PermissionError: [WinError 32] The process cannot access the file because it is being used by another process: 'x'", 'HeavyJobLock: another heavy job is running', 'OSError: [Errno 28] No space left on device', 'MemoryError', 'RuntimeError: CUDA error: device removed', 'ValueError: x\nnvlddmkm reset'])
    assert.equal(deterministicFailure(1, text), false, text);
  assert.equal(deterministicFailure(2, 'usage: clipper.py run\nclipper.py: error: argument --threads: invalid choice'), true);
  assert.equal(deterministicFailure(1, "AttributeError: 'NoneType' object has no attribute 'get'"), true);
  assert.equal(deterministicFailure(1, 'ClipError: the recording is missing'), false, 'a plain stop reason, not a code bug');
  assert.equal(deterministicFailure(1, 'no error line at all'), false);
});

test('D502 review 5: a job that started 3 times without a finish waits for the user, with a plain note; a clean close is not counted', async () => {
  const s = setup();
  try {
    writeSettings(s.dataDir, { clips: { recording: 'after', live: 'off' } });
    mkdirSync(path.join(s.dataDir, 'clips'), { recursive: true });
    writeFileSync(path.join(s.dataDir, 'clips', 'status.json'), JSON.stringify({ running: { type: 'full', kind: 'recording', h: s.h, name: 'practice-h-1', jobId: 'abcdef06', starts: 3 }, queued: [] }));
    const rc = make(s); rc.feed(s.S('stopped'));
    assert.equal(s.spawned.length, 0, 'held');
    const row = readTask(s.dataDir, 'clip-practice-h-1');
    assert.equal(row.note, HELD_STARTS_NOTE);
    assert.ok(row.controls.includes('resume'));
    assert.ok(s.lines.some((l) => /started 3 times without finishing; it waits until you press Resume/.test(l)));
    rc.stop();
    writeFileSync(path.join(s.dataDir, 'clips', 'status.json'), JSON.stringify({ running: { type: 'full', kind: 'recording', h: s.h, name: 'practice-h-1', jobId: 'abcdef07', starts: 1 }, queued: [] }));
    const rc2 = make(s); rc2.feed(s.S('stopped'));
    assert.equal(s.spawned.length, 1);
    rc2.stop();
    assert.equal(JSON.parse(readFileSync(path.join(s.dataDir, 'clips', 'status.json'), 'utf8')).running.starts, 1, 'the closed run is not counted');
  } finally { rmSync(s.d, { recursive: true, force: true }); }
});

test('D502 review 10: a saved "ask" stays the user choice after an update; only the old default "notify" becomes "run"', () => {
  const s = setup();
  try {
    writeSettings(s.dataDir, { clips: { recording: 'after', live: 'off' } });
    mkdirSync(path.join(s.dataDir, 'clips'), { recursive: true });
    const st = path.join(s.dataDir, 'clips', 'status.json');
    writeFileSync(st, JSON.stringify({ running: { type: 'full', kind: 'recording', h: s.h, name: 'practice-h-1', jobId: 'abcdef08', nextStart: 'ask' }, queued: [] }));
    const rc = make(s); rc.feed(s.S('stopped'));
    assert.equal(s.spawned.length, 0, 'ask: waits for the user');
    rc.stop();
    writeFileSync(st, JSON.stringify({ running: { type: 'full', kind: 'recording', h: s.h, name: 'practice-h-1', jobId: 'abcdef09', nextStart: 'notify' }, queued: [] }));
    const rc2 = make(s); rc2.feed(s.S('stopped'));
    assert.equal(s.spawned.length, 1, 'the old default notify: runs');
    rc2.stop();
  } finally { rmSync(s.d, { recursive: true, force: true }); }
});

test('D530: a finished recording no clip job used gets one by itself (off air, idle, lowest priority; D531: retried with a growing wait); a "no" answer and clips off stop it', async () => {
  const s = setup();
  try {
    writeSettings(s.dataDir, { clips: { recording: 'after', live: 'while' } });
    const rec = path.dirname(s.h);
    const end = new Date(2026, 10, 1, 22, 0).getTime() / 1000;
    const H = path.join(rec, 'alpha-20261101-200000.mkv'); const V = path.join(rec, 'alpha-v-20261101-200000.mkv');
    for (const f of [H, V]) { writeFileSync(f, Buffer.alloc(3000, 5)); utimesSync(f, end, end); }
    for (const f of [s.h, s.v]) utimesSync(f, end, end);
    const fulls = () => s.spawned.filter((x) => x.argv.includes('run') && x.argv.includes(H));
    const rc = makeLong(s, { recordingsFolder: () => rec, longFlag: () => false });
    rc.feed(s.S('stopped', { stream: 'live' }));
    assert.equal(fulls().length, 0, 'live: nothing');
    rc.feed(s.S('stopped'));
    assert.equal(fulls().length, 1, 'off air and idle: its first clip job');
    const run = s.status().running;
    assert.deepEqual([run.type, run.autoRetry, run.name, path.resolve(run.v)], ['full', true, 'alpha-20261101-200000', path.resolve(V)]);
    assert.ok(s.lines.some((l) => /making clips from alpha-20261101-200000 by itself \(try 1\): no clip job had used this recording/.test(l)));
    assert.equal(JSON.parse(readFileSync(path.join(s.dataDir, 'clips', 'clip-retries.json'), 'utf8'))['alpha-20261101-200000'].tries, 1, 'counted before it runs');
    // a recording starts: the automatic job is paused (never beside a recording) and waits until it ends
    rc.feed(s.S('live'));
    await tick();
    assert.equal(fulls()[0].c.killed, true, 'paused for the recording');
    rc.stop(); await tick();
  } finally { rmSync(s.d, { recursive: true, force: true }); }
});

test('D530, D531: a failed clip job is tried again by itself with a growing wait; clips off for streams: no try at all', async () => {
  const s = setup();
  try {
    writeSettings(s.dataDir, { clips: { recording: 'after', live: 'while' } });
    const rec = path.dirname(s.h);
    writeFileSync(s.h, 'h'); writeFileSync(s.v, 'v');
    appendJobRecord(s.dataDir, { h: s.h, v: s.v, type: 'full', kind: 'recording', name: 'practice-h-1', result: 'failed', code: 2, reelsNotMade: null, at: '2026-11-08T09:00:00.000Z' });
    const fulls = () => s.spawned.filter((x) => x.argv.includes('run') && x.argv.includes(s.h));
    writeSettings(s.dataDir, { clips: { live: 'off' } });
    const off = makeLong(s, { recordingsFolder: () => rec, longFlag: () => false }); off.feed(s.S('stopped')); off.stop(); await tick();
    assert.equal(fulls().length, 0, 'clips off: no automatic clip job');
    writeSettings(s.dataDir, { clips: { live: 'while' } });
    const rc = makeLong(s, { recordingsFolder: () => rec, longFlag: () => false });
    rc.feed(s.S('stopped'));
    assert.equal(fulls().length, 1, 'the first try');
    assert.ok(s.lines.some((l) => /making clips from practice-h-1 again by itself \(try 1\)/.test(l)));
    fulls()[0].c.emit('exit', 1); await tick();
    s.advance(15 * 60000); rc.feed(s.S('stopped'));
    assert.equal(fulls().length, 2, 'the second try');
    fulls()[1].c.emit('exit', 1); await tick();
    s.advance(15 * 60000); rc.feed(s.S('stopped'));
    s.advance(15 * 60000); rc.feed(s.S('stopped'));
    assert.equal(fulls().length, 2, 'D531: the third try waits 1 hour after the second');
    const p = cleanupPlan({ dataDir: s.dataDir, folder: rec, nowMs: s.now() }).find((x) => x.name === 'practice-h-1');
    assert.equal(p.tries, 2); assert.equal(p.reason, 'job-failed');
    assert.match(p.note, /^Its clip job did not finish well yet: Ujwalam tries again by itself until \w{3} \d{1,2} \w{3}, then asks you\.$/);
    rc.stop(); await tick();
  } finally { rmSync(s.d, { recursive: true, force: true }); }
});
