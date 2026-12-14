// SPDX-License-Identifier: GPL-3.0-or-later
// Clips from recordings and streams (D283, D284). The launcher feeds outputs.status every few seconds. What happens
// follows the user's settings (user-settings.mjs, Settings > Clips in the studio window), separately for a plain
// recording and for a live stream (a recording during which a stream ran counts as live):
//   ask   - when it stops, the studio asks "make clips from it?" (status.asks; the answer comes back as
//           <dataDir>/clips/answer.json, written by the UI server)
//   after - when it stops, the whole recording is searched and the best moments are edited into clips
//           (clipper.py run --detect)
//   while - while it runs, the live clipper watches the game and keeps the best moments (replay saves); when it stops
//           those moments are edited into clips (clipper.py live-review --since --until)
//   off   - nothing
// One run at a time, hidden, below-normal priority, never while a stream is live (6 GB VRAM: while live only the
// live-AI sidecar stays loaded): a stream that starts stops the run and it runs again after. A run cut short by
// closing Ujwalam runs again at the next start. State for the UI server: <dataDir>/clips/status.json.
// Output layout (user 2026-11-08, D298 proposed): each run works in <dataDir>/clips/runs/<name> (analysis files, logs,
// render/report JSON, working videos); only finished, validated videos are published to the clips folder from the
// settings (default <dataDir>/clips) as <YYYY-MM-DD>/<game>_<kind>_<stamp>_<label>_<nn>_<canvas>.mp4
// (services/clip/clip_names.py). A whole-recording run also makes kill montages when the V recording exists, and so
// does a review run of a recorded stream (D322 proposed: H and V recordings both there); a review run deletes the live clipper's replay saves it used (host-named intermediates) once every clip rendered.
// Visible state (LC1, D333 proposed): status.json carries liveClipper (is the live clipper process running, why not,
// restarts, moments kept so far while it watches), and the task panel shows it as task "live-clipper" while a stream or
// recording is watched. A finished job whose reels (kill montages + match reels) were not made says why in its task
// note ("Reels not made: <reason>"), from the job itself or the run's render.json montage status.
// LL4 (D342, flag learning-train, off by default): when a stream's clip job ends, a game pack check (type 'train',
// services/clip/pack_tune.py propose) is queued last. It goes through this same queue, so it is one job at a time,
// hidden, below-normal, never started while a stream is live and stopped when one starts; it loads no model. It only
// writes a candidate for the user to approve; it never changes the pack.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { modelUsable } from './downloads.mjs';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PARENT_PIPE_ENV } from '../common/parent-pipe.mjs';
import { findBlender, modelsDirFor } from '../common/blender.mjs';
import { killChildTree } from '../common/kill-tree.mjs';
import { beatdropFolder, clipsFolder, longVideosFolder, readSettings, videoQuality, writeSettings } from './user-settings.mjs';
import { gamePaceText, stagePaceText, stageThreads } from './speed-stages.mjs';
import { DEFAULT_NEXT_START, NEXT_START, ackTaskControls, clipJobTaskId, listTaskControls, loadWatchdog, pushLogEvent, readTaskFiles, SELF_OWNER, removeTaskFile, stallLimitMs, writeTaskFile } from './tasks.mjs';
import { RETAKE_FILE, RETAKE_OPS, knownRuns, pieceBlocks, retakeProblems, runsDir, sourceOf } from './beatdrop-review.mjs';
import { CLEANUP_FLAG, appendJobRecord, cleanupPlan, fileIdentity, longVideoDone, pendingMarker, planBackfill, readClipRetries, readJobRecords, runRecordingCleanup, unclippedRecordings, vNameOf, writeClipRetries } from './recording-cleanup.mjs';
import { ackMakeRequest, againable, againText, jobFromAgain, jobFromRecording, listRecordings, readAgain, removeAgain, takeMakeRequests, writeAgain, REQUEST_MAX_AGE_MS } from './clips-again.mjs';
import { failureClass, ledgerDrop, ledgerOrphans, ledgerSee, readLedger, recordingDeadlineMs, retryDue, transientReason, writeLedger, writeStepResult } from './clip-reliability.mjs';
import { readRecordingsReport, refreshReport } from './recordings-report.mjs';

const ACTIVE = new Set(['starting', 'live', 'reconnecting', 'retrying']);
// D494 Settings > Clips "Process clips while live" (data/flags.json, off by default): the launcher's liveSaves reads it.
export const PROCESS_CLIPS_LIVE_FLAG = 'process-clips-live';
/** The tray's "Stop all" while live or recording (D311 proposed): <dataDir>/clips/<this>, written by the UI server. */
export const STOP_TASKS_FILE = 'stop-tasks.json';

const canvasOf = (status, rungId) => (Array.isArray(status?.rungs) ? status.rungs : []).find((r) => r.id === rungId)?.canvas ?? null;
const sinksOf = (status, kind) => (Array.isArray(status?.sinks) ? status.sinks : []).filter((s) => s.kind === kind && typeof s.id === 'string');
export const isRecording = (status) => sinksOf(status, 'record').some((s) => ACTIVE.has(s.state));
export const isLive = (status) => sinksOf(status, 'stream').some((s) => ACTIVE.has(s.state));
/** Sink states that are known to be off; any other state (reconnecting, a new or unknown one) counts as on air. */
export const OFF_STATES = new Set(['stopped', 'idle', 'offline', 'not-started', 'failed', 'ended']);
/**
 * Codex verify (D414): streaming or recording for background disk work (the auto-post folder scan). isLive or isRecording,
 * or an unreadable status, a malformed sink, or a stream/record sink in any state not known to be off (fail closed).
 */
export function outputsOnAir(status) {
  if (!Array.isArray(status?.sinks)) return true;
  if (isLive(status) || isRecording(status)) return true;
  return status.sinks.some((s) => !s || typeof s !== 'object' || ((s.kind === 'stream' || s.kind === 'record') && (s.active === true || !OFF_STATES.has(s.state))));
}

/** Recordings that ended between two outputs.status answers: { h, v } file paths (v may be null), or null. */
export function finishedRecording(prev, cur) {
  const was = sinksOf(prev, 'record').filter((s) => ACTIVE.has(s.state));
  if (!was.length) return null;
  const now = new Map(sinksOf(cur, 'record').map((s) => [s.id, s]));
  if (was.some((s) => ACTIVE.has(now.get(s.id)?.state))) return null; // still recording (all sinks stop together)
  const files = { h: null, v: null };
  for (const s of was) {
    const p = now.get(s.id)?.path ?? s.path;
    const c = String(canvasOf(cur, s.rung) ?? canvasOf(prev, s.rung) ?? '').toUpperCase();
    if (typeof p === 'string' && p && (c === 'H' || c === 'V') && !files[c.toLowerCase()]) files[c.toLowerCase()] = p;
  }
  return files.h ? files : null;
}

/**
 * D531 (2026-12-09: a recording that stopped and a new one that started 4.4 s later fell inside one 5 s status tick, so
 * the first one never got its clip job): the recording that ended between two ticks while another one already runs.
 * Both answers show a recording running, but with another H file: the earlier files are finished. -> { h, v } or null.
 */
export function recordingRollover(prev, cur) {
  const was = activeRecording(prev); const now = activeRecording(cur);
  if (!was || !now) return null;
  return path.resolve(was.h).toLowerCase() === path.resolve(now.h).toLowerCase() ? null : was;
}

/** D494 review: the files of the recording running now ({ h, v }), or null (no recording, or no H path yet). */
export function activeRecording(cur) {
  const files = { h: null, v: null };
  for (const s of sinksOf(cur, 'record').filter((x) => ACTIVE.has(x.state))) {
    const c = String(canvasOf(cur, s.rung) ?? '').toUpperCase();
    if (typeof s.path === 'string' && s.path && (c === 'H' || c === 'V') && !files[c.toLowerCase()]) files[c.toLowerCase()] = s.path;
  }
  return files.h ? files : null;
}
// D494 review: <dataDir>/clips/<this> names the recording whose kill chains were only marked (or whose clipper was
// paused) while live: { h, v, since, atMs }. Removed once its clip job is queued; at the next start a marker left by a
// close or crash mid-stream queues a full job from that recording (unless it is still recording, or a job record
// exists). Recording cleanup never deletes a recording without a finished clip job (recording-cleanup.mjs rule 3).
export const PENDING_RECORDING_FILE = 'pending-recording.json';

// What to do when the clip maker cannot run. Builds since 2026-11-19 carry their own Python (runtime\python, with the
// clip and face packages and the OCR models), so this only shows for a damaged install or an older build.
export const CLIP_MAKER_FIX = 'Run Ujwalam setup and choose Repair (it puts the clip maker and its Python back)';

/**
 * The Python for the clip and face workers in root: a developer venv (.venv-gpu, then .venv) when present, else the
 * build's bundled one (runtime\python\python.exe; onnxruntime-directml, so GPU). { exe, gpu } or null.
 */
export function pythonIn(root, exists = existsSync) {
  if (!root) return null;
  for (const [rel, gpu] of [[['.venv-gpu', 'Scripts', 'python.exe'], true], [['.venv', 'Scripts', 'python.exe'], false], [['runtime', 'python', 'python.exe'], true]]) {
    const p = path.join(root, ...rel);
    if (exists(p)) return { exe: p, gpu };
  }
  return null;
}

/**
 * Python + clipper in clipRoot, or the plain reason clips cannot be made: { py, script, reason, fix, missing }.
 * missing: null (ready) | 'root' (no clip root set) | 'python' (no .venv-gpu / .venv / runtime\python python.exe) | 'script' (no clipper.py).
 */
export function clipTools({ clipRoot, exists = existsSync }) {
  const no = (missing, reason) => ({ py: null, script: null, reason, fix: CLIP_MAKER_FIX, missing });
  if (!clipRoot) return no('root', 'the clip maker is not set up on this PC');
  const py = pythonIn(clipRoot, exists)?.exe ?? null;
  const script = path.join(clipRoot, 'services', 'clip', 'clipper.py');
  if (!py) return no('python', `the clip maker's Python is missing (no runtime\\python\\python.exe in ${clipRoot})`);
  if (!exists(script)) return no('script', `the clip maker is missing in ${clipRoot} (no services\\clip\\clipper.py)`);
  return { py, script, reason: null, fix: null, missing: null };
}

/** The live clipper's newest session folder (holds saves.jsonl), or null. */
export function newestSaves(dataDir) {
  const root = path.join(dataDir, 'live-clips');
  try {
    const d = readdirSync(root, { withFileTypes: true }).filter((x) => x.isDirectory() && existsSync(path.join(root, x.name, 'saves.jsonl')))
      .map((x) => path.join(root, x.name)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    return d[0] ?? null;
  } catch { return null; }
}

/** Moments the live clipper kept since an ISO time: rows of the newest session's saves.jsonl with at >= since. */
export function countSaves(dataDir, since, { newest = newestSaves } = {}) {
  const dir = newest(dataDir);
  if (!dir) return 0;
  try {
    return readFileSync(path.join(dir, 'saves.jsonl'), 'utf8').split(/\r?\n/).reduce((n, l) => {
      if (!l.trim()) return n;
      try { const r = JSON.parse(l); return typeof r?.at === 'string' && (!since || r.at >= since) ? n + 1 : n; } catch { return n; }
    }, 0);
  } catch { return 0; }
}

/** The task panel row of the live clipper (id "live-clipper"), or null when there is nothing to show.
 *  lc: { state: 'running' | 'restarting' | 'gave-up' | 'not-started', reason, restarts, maxRestarts } from the launcher;
 *  watching: a stream or recording runs and the clipper is asked to act; since: when that began (ms);
 *  ended: it was watching on the previous tick and is not now (the finished row, once). */
export function liveClipperTask({ lc, watching, ended = false, saves = 0, since = null, now }) {
  const base = { id: 'live-clipper', kind: 'live-clips', startedAt: since ?? now, updatedAt: now };
  const kept = `${saves} moment${saves === 1 ? '' : 's'} kept`;
  if (watching) {
    if (lc?.state === 'running') {
      const re = lc.restarts ? `; restarted ${lc.restarts} time${lc.restarts === 1 ? '' : 's'}` : '';
      return { ...base, title: 'Live clips: watching the game', state: 'running', measured: false, activeAt: since ?? now, note: `${kept} so far${re}` };
    }
    if (lc?.state === 'paused') { // D454 lag pause: the stream first
      return { ...base, title: 'Live clips: paused while the stream catches up', state: 'running', measured: false, activeAt: since ?? now, note: `${kept} so far. Frames were late or skipped, so live clips and face effects wait; they start again by themselves once the stream is smooth` };
    }
    if (lc?.state === 'restarting') {
      return { ...base, title: 'Live clips: restarting the live clipper', state: 'running', measured: false, activeAt: since ?? now, note: `${kept} so far; ${String(lc.reason ?? 'it stopped; restarting').slice(0, 120)} (restart ${lc.restarts ?? 0} of ${lc.maxRestarts ?? '?'})` };
    }
    return { ...base, title: 'Live clips are not being made', state: 'failed', note: String(lc?.reason ?? 'the live clipper is not running').slice(0, 160) };
  }
  if (ended) return { ...base, title: `Live clips: ${kept}`, state: 'done', note: saves ? 'They become clips after the stream' : 'No moment was found' };
  return null;
}

/** Why the reels (kill montages + match reels) of a finished job were not made, or null when they were (or the job
 *  made them with nothing to show). readJson(file) -> object (throws when missing). */
export function reelsNotMade(job, out, { readJson = (f) => JSON.parse(readFileSync(f, 'utf8')), exists = existsSync } = {}) {
  const has = (p) => typeof p === 'string' && p !== '';
  if (job?.type === 'review') {
    if (!has(job.h)) return 'the stream was not recorded';
    if (!has(job.v)) return 'there is no portrait (V) recording of this stream';
    if (!exists(job.h)) return 'the stream recording is missing';
    if (!exists(job.v)) return 'the portrait (V) recording is missing';
    let m = null;
    try { m = readJson(path.join(out, 'render.json'))?.montage ?? null; } catch { m = null; }
    if (!m || typeof m !== 'object') return 'the reel step left no result; see the log';
    return m.status === 'made' ? null : String(m.reason ?? m.status ?? 'unknown').slice(0, 120);
  }
  if (!has(job?.v)) return 'there is no portrait (V) recording';
  // A whole-recording run (clipper.py run --montage) writes montage/render.json, report.json and published.json when
  // the montage step ran; none of them = it stopped early (its reason is only in the log).
  for (const n of ['render.json', 'report.json', 'published.json']) { try { readJson(path.join(out, 'montage', n)); return null; } catch { /* next */ } }
  return 'the reel step did not finish; see the log';
}

/** RS4 (Codex RS verify): the reel styles a finished job's clips used and, per layout, what was not applied, from
 *  <out>/render.json clips[] (style, styleNotApplied). -> { names: [..], notApplied: [plain words] } or null. */
export function clipStyles(out, { readJson = (f) => JSON.parse(readFileSync(f, 'utf8')) } = {}) {
  let rows;
  try { rows = readJson(path.join(out, 'render.json'))?.clips; } catch { return null; }
  if (!Array.isArray(rows)) return null;
  const names = new Set(); const notApplied = new Set();
  for (const r of rows) {
    if (typeof r?.style?.name === 'string' && r.style.name) names.add(r.style.name.slice(0, 40));
    for (const n of Array.isArray(r?.styleNotApplied) ? r.styleNotApplied : []) if (typeof n?.note === 'string') notApplied.add(n.note.slice(0, 160));
  }
  return names.size || notApplied.size ? { names: [...names].slice(0, 5), notApplied: [...notApplied].slice(0, 5) } : null;
}

/** D406: why the long highlights video of a finished job was not made, or null when it was made, or the clipper
 *  decided there is none to make (too short, no moments, switched off), or the job has no H recording (nothing to
 *  make it from and nothing to delete). The clipper writes <out>/long/long.json; none = it stopped before that step. */
export const LONG_STATUS = path.join('long', 'long.json');
export function longNotMade(job, out, { readJson = (f) => JSON.parse(readFileSync(f, 'utf8')), exists = existsSync } = {}) {
  if (job?.type !== 'long') return null;
  if (typeof job.h !== 'string' || !job.h || !exists(job.h)) return null;
  let s = null;
  try { s = readJson(path.join(out, LONG_STATUS)); } catch { s = null; }
  if (!s || typeof s !== 'object') return 'the long video step did not finish; see the log';
  if (s.status === 'made' || s.status === 'skipped' || s.status === 'off') return null;
  return String(s.reason ?? s.status ?? 'unknown').slice(0, 120) || 'failed';
}

/** Python and argv for one job, or { spec: null, reason }. job: { type: 'full'|'review', h?, v?, since?, until?, name }.
 *  out = the run folder in app data (workRoot); outRoot = the clips folder that gets the finished videos only. */
export function clipRunSpec({ clipRoot, dataDir, job, outRoot = clipsFolder(dataDir), workRoot = path.join(dataDir, 'clips', 'runs'), saves = undefined, exists = existsSync, project = null }) {
  const t = clipTools({ clipRoot, exists });
  if (!t.py) return { spec: null, reason: t.reason };
  const out = path.join(workRoot, job.name);
  const st = readSettings(dataDir);
  const defClips = clipsFolder(dataDir, st);
  const bdDir = beatdropFolder(dataDir, st);
  const longDir = longVideosFolder(dataDir, st);
  const sameDir = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
  const customBd = typeof st.folders.beatdrop === 'string' && !sameDir(bdDir, defClips) && !sameDir(bdDir, outRoot) ? bdDir : null;
  const customLong = typeof st.folders.longVideos === 'string' && !sameDir(longDir, defClips) && !sameDir(longDir, outRoot) ? longDir : null;
  if (job.type === 'train') {
    // LL4 (D342): the game pack check reads the local learning store and writes a candidate; no video, no model.
    const tune = path.join(clipRoot, 'services', 'clip', 'pack_tune.py');
    if (!exists(tune)) return { spec: null, reason: 'the game pack check is not in the clip maker folder' };
    return { spec: { exe: t.py, argv: ['-I', tune, '--data-dir', dataDir, 'propose', '--report', path.join(out, TRAIN_REPORT)], out, folder: null }, reason: null };
  }
  const argv = ['-I', t.script, '--data-dir', dataDir];
  const projOf = () => (typeof project === 'string' && project && exists(project) ? ['--project', project] : []);
  if (job.type === 'beatdrop') {
    // BD7b (D420, flag beatdrop): after a full clip job, the moment finder then the BeatDrop render (two steps of one
    // job type: step 'moments', then 'render'); a retake is step 'retake' (clipper beatdrop --retake, the saved plan).
    if (typeof job.h !== 'string' || !job.h || !exists(job.h)) return { spec: null, reason: 'the stream recording is missing' };
    if (job.step === undefined || job.step === 'moments') {
      const mom = path.join(clipRoot, 'services', 'clip', 'moments.py');
      if (!exists(mom)) return { spec: null, reason: 'the moment finder is not in the clip maker folder' };
      const hits = path.join(out, 'detector-hits.jsonl');
      return { spec: { exe: t.py, argv: ['-I', mom, '--recording', job.h, ...(exists(hits) ? ['--hits', hits] : []), '--out', path.join(out, 'moments.json')], out, folder: customBd ?? outRoot }, reason: null };
    }
    argv.push('beatdrop', '--out', out, '--recording', job.h);
    if (typeof job.v === 'string' && job.v && exists(job.v)) argv.push('--v-recording', job.v);
    argv.push('--encoder', 'h264_nvenc', '--publish', outRoot);
    if (customBd) argv.push('--publish-beatdrop', customBd);
    if (job.step === 'retake') {
      if (!RETAKE_OPS.includes(job.retake)) return { spec: null, reason: 'that retake is not known' };
      argv.push('--retake', job.retake);
      if (job.retake === 'swap') {
        if (!Number.isInteger(job.piece) || job.piece < 1) return { spec: null, reason: 'the clip to swap is not known' };
        argv.push('--piece', String(job.piece));
      }
    }
    return { spec: { exe: t.py, argv, out, folder: customBd ?? outRoot }, reason: null };
  }
  if (job.type === 'long') {
    // D406: the long highlights video of the H recording, its own job after the clip job, in the same run folder (the
    // clip job's detector hits are reused). H only; the clipper checks the flag itself and writes <out>/long/long.json.
    if (typeof job.h !== 'string' || !job.h || !exists(job.h)) return { spec: null, reason: 'the stream recording is missing' };
    argv.push('long', '--threads', speedThreads(dataDir), '--encoder', 'h264_nvenc', '--recording', job.h, ...projOf(), '--publish', outRoot, ...(customLong ? ['--publish-long', customLong] : []), '--out', out);
    return { spec: { exe: t.py, argv, out, folder: customLong ?? outRoot }, reason: null };
  }
  // The recording is the H canvas, not clean game footage: the project's game layer tells the detectors where the game
  // is (D235). Without it they scan the full frame and the end-screen boxes (top 3, mode) fall in the wrong place.
  const proj = typeof project === 'string' && project && exists(project) ? ['--project', project] : [];
  if (job.type === 'review') {
    const s = saves === undefined ? newestSaves(dataDir) : saves;
    if (!s) return { spec: null, reason: 'no moments were found while it ran' };
    argv.push('live-review', '--saves', s);
    if (job.since) argv.push('--since', job.since);
    if (job.until) argv.push('--until', job.until);
    // Match gate on the "while" path (D304 proposed): the stream's own H recording, when there is one, gives the
    // matches (detect + segment in live-review); saves in skipped matches are dropped. Without it every save is kept.
    if (typeof job.h === 'string' && job.h && exists(job.h)) {
      argv.push('--recording', job.h, '--threads', speedThreads(dataDir), ...proj);
      // D322 proposed: the kill montages and match reels of the stream's recording, cut from its V recording, after
      // the short clips. --drop-used-saves still deletes only the live clipper's replay saves, never the recordings.
      if (typeof job.v === 'string' && job.v && exists(job.v)) argv.push('--v-recording', job.v, '--montage');
    }
    argv.push('--encoder', 'h264_nvenc', '--publish', outRoot, ...(customLong ? ['--publish-long', customLong] : []), '--drop-used-saves', '--out', out);
  } else {
    if (!job.h) return { spec: null, reason: 'there is no recording to make clips from' };
    argv.push('run', '--detect', '--threads', speedThreads(dataDir), '--encoder', 'h264_nvenc', '--recording', job.h, ...proj);
    if (job.v) argv.push('--v-recording', job.v, '--montage');
    const db = path.join(dataDir, 'event-core.db');
    if (exists(db)) argv.push('--chat-db', db);
    argv.push('--publish', outRoot, ...(customLong ? ['--publish-long', customLong] : []), '--out', out);
  }
  return { spec: { exe: t.py, argv, out, folder: outRoot }, reason: null };
}

/** BD7b: the run folder has detector hits (the full clip job's detect step wrote any). */
export const hasHits = (out, { stat = statSync } = {}) => { try { return stat(path.join(out, 'detector-hits.jsonl')).size > 0; } catch { return false; } };
const beatdropTitle = (j) => (j.step === 'retake' ? `New BeatDrop take from ${j.name ?? 'the stream'}` : `BeatDrop montage from ${j.name ?? 'the stream'}`);

/** Number of finished clips of a run: the videos published to the clips folder (out/published.json and
 *  out/montage/published.json); a run folder without them (older runs) counts out/clips/<id>/*.mp4. */
/** LL4 (D342): the game pack check's run report, in its run folder. */
export const TRAIN_REPORT = 'train.json';
/** The task note of a finished game pack check: what it proposed, or why it proposed nothing. */
export function trainNote(code, out, { readJson = (f) => JSON.parse(readFileSync(f, 'utf8')) } = {}) {
  if (code === 3) return 'Not run: the flag learning-train is off';
  if (code !== 0) return 'Something went wrong; see the log';
  let r = null; try { r = readJson(path.join(out, TRAIN_REPORT)); } catch { return 'Done; no report was written'; }
  if (r?.candidate?.version) return `Game pack ${String(r.candidate.version).slice(0, 20)} proposed (status unverified); it waits for your approval`;
  const why = (Array.isArray(r?.values) ? r.values : []).map((v) => v?.reason).find((x) => typeof x === 'string');
  return `No game pack change${why ? `: ${why.slice(0, 140)}` : ''}`;
}

// D502 (2026-12-06, user: "redundant" jobs): the game pack check was queued after every stream's clip job and ended
// "No game pack change: labels in 0 session(s); 3 or more are needed" each time. It is queued only when it can pass its
// first rule (pack_tune.evaluate_value: HELD_OUT 2 held-out sessions + 1 to train) and the labels changed since the last
// check; otherwise the reason is logged once and no task is made. The learning store layout is pack_tune.py's
// (<dataDir>/learning-store/<session>/labels.jsonl; a session counts when it has a confirmed answer from review).
export const PACK_CHECK_MIN_SESSIONS = 3;
export const PACK_CHECK_FILE = 'pack-check.json'; // <dataDir>/clips/: { sig, at } of the last finished check
const LABEL_SCAN_BYTES = 4 << 20;
export function packCheckWanted(dataDir, { readFile = readFileSync, list = readdirSync, stat = statSync } = {}) {
  const store = path.join(dataDir, 'learning-store');
  let names = [];
  try { names = list(store, { withFileTypes: true }).filter((d) => d.isDirectory() && /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(d.name)).map((d) => d.name).sort(); } catch { names = []; }
  let sessions = 0; const sig = [];
  for (const n of names) {
    const f = path.join(store, n, 'labels.jsonl');
    let st; try { st = stat(f); } catch { continue; }
    if (!st.isFile?.() || st.size <= 0) continue;
    sig.push(`${n}:${st.size}:${Math.floor(st.mtimeMs)}`);
    let text = ''; try { text = String(readFile(f, 'utf8')).slice(0, LABEL_SCAN_BYTES); } catch { continue; }
    if (/"action"\s*:\s*"confirmed"/.test(text) && /"source"\s*:\s*"review"/.test(text)) sessions += 1;
  }
  const key = sig.join('|');
  if (sessions < PACK_CHECK_MIN_SESSIONS) return { ok: false, sig: key, reason: `labels in ${sessions} session(s); ${PACK_CHECK_MIN_SESSIONS} or more are needed` };
  let last = null; try { last = JSON.parse(readFile(path.join(dataDir, 'clips', PACK_CHECK_FILE), 'utf8')); } catch { last = null; }
  if (last && last.sig === key) return { ok: false, sig: key, reason: 'no new labels since the last check' };
  return { ok: true, sig: key, reason: null };
}

// ---- D502 failure fingerprints (2026-12-06: one job failed three times with the same AttributeError on resume and
// "make again"). A failed job leaves exit code + last error line + clip maker version in <dataDir>/clips/failures.json;
// an automatic start (carried over, continued) of the same job with the same fingerprint is not made. The user's own
// click (Make clips again: userStarted) always runs; a new clip maker version clears the match.
export const FAILURES_FILE = 'failures.json';
// D503: argparse names the program as "clipper long" (a subcommand), as in the 2026-12-05 long video log
const ERROR_LINE = /^(?:[A-Za-z_][\w.]*(?:Error|Exception|Interrupt)\b.*|[\w.-]+(?:\.py)?(?: [\w-]+)?: error: .*|error: .*|clipper: error.*|ClipError.*)$/;
/** The last error line of a log text (a Python exception, an argparse error), or null. */
export function lastErrorLine(text) {
  const lines = String(text ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) if (ERROR_LINE.test(lines[i])) return lines[i].slice(0, 300);
  return null;
}
/** The task note of a failed job, in plain words (never a bare "Something went wrong"). */
export function failureNote(code, text) {
  const t = String(text ?? '');
  // argparse: exit 2 with its usage line and an "error:" line (a studio/clip maker mismatch, as on 2026-12-06)
  if (code === 2 && /(^|\n)usage: /.test(t) && /(^|\n)[^\n]*error: /.test(t)) return "The clip maker could not read this job's settings. This is a bug in Ujwalam; the details are in the log.";
  const line = lastErrorLine(t);
  const kind = line ? /^([A-Za-z_][\w.]*(?:Error|Exception))\b/.exec(line)?.[1] : null;
  if (kind && kind !== 'ClipError') return `The clip maker stopped with an error (${kind.split('.').at(-1)}). This is a bug in Ujwalam; the details are in the log.`;
  if (line) return `Not finished: ${line.replace(/^(?:ClipError:|clipper: error:?|error:)\s*/i, '').slice(0, 140)}`;
  return `The clip maker ended with exit code ${code}; the details are in the log.`;
}
/** 2026-12-10 fix C: a BeatDrop that was not made on purpose (too few own kills, no song) says why in its task note:
 *  the clip maker's "beatdrop B1: not made: <reason>" line, or null when the log has none. */
export function notMadeNote(text) {
  const lines = String(text ?? '').split(/\r?\n/).map((l) => l.trim());
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /^beatdrop B1: not made: (.+)$/.exec(lines[i]);
    if (m) return `Not made: ${m[1].slice(0, 150)}`;
  }
  return null;
}
/** The clip maker's version: names, sizes and times of services/clip/*.py (a new install or update changes it). */
export function clipMakerVersion(clipRoot, { list = readdirSync, stat = statSync } = {}) {
  const d = path.join(clipRoot, 'services', 'clip');
  try {
    return list(d).filter((n) => n.endsWith('.py')).sort().map((n) => { const s = stat(path.join(d, n)); return `${n}:${s.size}:${Math.floor(s.mtimeMs)}`; })
      .reduce((h, x) => { for (const c of x) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h; }, 7).toString(16);
  } catch { return 'unknown'; }
}
// D502 review 5: only a failure that is the same each time blocks an automatic retry: an argparse error or a Python
// exception, seen twice in a row with the same exit code, error line and clip maker version. Transient ones (another
// heavy job running, a full disk, out of memory, a graphics driver reset) never block.
// D531: the classes come from clip-reliability.mjs failureClass (a file in use or a PermissionError is transient now: the
// 29 Nov long video was blocked as if it were a bug); only bad arguments and code bugs block an automatic retry.
/** D531: how long a job's detector pass waits for the heavy clip job lock (job options file), in seconds. */
export const HEAVY_WAIT_SEC = 30 * 60;
export function deterministicFailure(code, text) {
  const c = failureClass(code, text);
  return c.cls === 'deterministic' && (c.kind === 'bad-args' || c.kind === 'code-bug');
}
/** Same failure as the stored one: exit code, error line and clip maker version all equal. */
export const sameFailure = (a, b) => !!a && !!b && a.code === b.code && a.line === b.line && a.ver === b.ver;
export const failureKey = (j) => `${j?.type ?? 'full'}|${j?.step ?? ''}|${j?.retake ?? ''}|${j?.name ?? ''}`;
export function readFailures(dataDir) { try { const j = JSON.parse(readFileSync(path.join(dataDir, 'clips', FAILURES_FILE), 'utf8')); return j && typeof j === 'object' && !Array.isArray(j) ? j : {}; } catch { return {}; } }
function writeFailures(dataDir, all) {
  const f = path.join(dataDir, 'clips', FAILURES_FILE);
  const keep = Object.fromEntries(Object.entries(all).sort((a, b) => (b[1]?.atMs ?? 0) - (a[1]?.atMs ?? 0)).slice(0, 100));
  try { mkdirSync(path.dirname(f), { recursive: true }); writeFileSync(`${f}.tmp`, JSON.stringify(keep)); renameSync(`${f}.tmp`, f); } catch { /* next failure */ }
}
/** Keeps the job's failure; repeat = it failed the same way as the one stored (then automatic retries stop). */
export function recordFailure(dataDir, j, fp, note, atMs) {
  const all = readFailures(dataDir); const prev = all[failureKey(j)];
  const repeat = sameFailure(prev?.fp, fp);
  all[failureKey(j)] = { fp, note, atMs, repeat }; writeFailures(dataDir, all); return repeat;
}
export function clearFailure(dataDir, j) { const all = readFailures(dataDir); if (all[failureKey(j)]) { delete all[failureKey(j)]; writeFailures(dataDir, all); } }

// ---- D503 long video retry (2026-12-06: a long video that failed or never finished kept its recording for ever and
// nothing tried it again; 3 recordings waited on the fixed yuv444p, soundtrack and --threads failures) ----
/** <dataDir>/clips/long-retries.json: { [run name]: { ver, tries, atMs } }, the automatic tries per clip maker version. */
export const LONG_RETRY_FILE = 'long-retries.json';
/** Automatic tries of one recording's long video per clip maker version; then the user's "Make long video again". */
export const LONG_AUTO_TRIES = 2;
export function readLongRetries(dataDir) {
  try { const j = JSON.parse(readFileSync(path.join(dataDir, 'clips', LONG_RETRY_FILE), 'utf8')); return j && typeof j === 'object' && !Array.isArray(j) ? j : {}; } catch { return {}; }
}
function writeLongRetries(dataDir, all) {
  const f = path.join(dataDir, 'clips', LONG_RETRY_FILE);
  try { mkdirSync(path.dirname(f), { recursive: true }); writeFileSync(`${f}.tmp`, JSON.stringify(all)); renameSync(`${f}.tmp`, f); return true; } catch { return false; }
}

// ---- D503 one log per step (2026-12-06: every step of a session shared run-<session>.log, so a long video's error line
// was mixed with the clip job's and BeatDrop's, and the failure fingerprint could read another step's error) ----
/** The step part of a job's log name: clips (full), review, long, beatdrop-<moments|render|retake>, check (game pack). */
export function stepOf(job) {
  if (job?.type === 'long') return 'long';
  if (job?.type === 'beatdrop') return `beatdrop-${job.step === 'render' || job.step === 'retake' ? job.step : 'moments'}`;
  if (job?.type === 'train') return 'check';
  if (job?.type === 'review') return 'review';
  return 'clips';
}
/** <dataDir>/clips/run-<session>-<step>.log: each step of a session has its own file (storage.mjs "Old logs" clears them). */
export const runLogName = (job) => `run-${job.name}-${stepOf(job)}.log`;
/** A step log over this size is moved to <log>.1 (one old copy) when the step starts again. */
export const LOG_ROTATE_BYTES = 8 * 1024 * 1024;
const LOG_HEADER = '=== Ujwalam: ';
/** The text after the last start header (the run that just ended); the whole text when it has none. */
export function logSince(text) {
  const t = String(text ?? '');
  const i = t.lastIndexOf(`\n${LOG_HEADER}`);
  return i >= 0 ? t.slice(i + 1) : t;
}
/** Rotates a big step log, then writes the start header. Never throws (the log is a convenience). */
function startStepLog(file, job, atMs) {
  try { if (statSync(file).size > LOG_ROTATE_BYTES) renameSync(file, `${file}.1`); } catch { /* no log yet, or it stays */ }
  try { appendFileSync(file, `${LOG_HEADER}${jobAction(job)} ${job.name}, start ${job.starts ?? 1} at ${new Date(atMs).toISOString()} ===\n`); } catch { /* the child still logs */ }
}

/** D502: what a job does, in the launcher log (clips: <this> <name>). */
export function jobAction(job) {
  if (job?.type === 'train') return 'checking the game pack against the labels for';
  if (job?.type === 'long') return 'making the long highlights video from';
  if (job?.type === 'beatdrop') return job.step === 'render' ? 'making the BeatDrop montage from' : job.step === 'retake' ? 'making a new BeatDrop take from' : 'finding the BeatDrop moments in';
  if (job?.type === 'review') return 'making clips from the live saves of';
  return 'making clips from';
}

export function countClips(out) {
  // D406 (Codex P2): the long highlights video counts too, so a run that made only that still reaches auto-post.
  const pubs = [path.join(out, 'published.json'), path.join(out, 'montage', 'published.json'), path.join(out, 'long', 'published.json')].filter((p) => existsSync(p));
  if (pubs.length) {
    return pubs.reduce((n, p) => { try { const j = JSON.parse(readFileSync(p, 'utf8')); return n + (Array.isArray(j.files) ? j.files.length : 0); } catch { return n; } }, 0);
  }
  try {
    return readdirSync(path.join(out, 'clips'), { withFileTypes: true }).filter((d) => d.isDirectory())
      .reduce((n, d) => n + readdirSync(path.join(out, 'clips', d.name)).filter((f) => f.endsWith('.mp4')).length, 0);
  } catch { return 0; }
}

export const PROGRESS_STAGES = Object.freeze(['detect', 'candidates', 'render', 'validate', 'review', 'gate', 'publish', 'montage', 'long', 'train', 'moments']);
/** D502: what a progress count may count besides the stage's usual unit (clip_common.PROGRESS_UNITS). */
export const PROGRESS_UNITS = Object.freeze(['frame', 'clip', 'reel', 'second', 'file', 'match', 'step', 'part']);
const PROGRESS_RE = /^ujwalam-progress\s+(\{.*\})\s*$/;
const STAGE_TITLE = { detect: 'Finding the best moments in', candidates: 'Choosing the best moments in', render: 'Editing clips from', validate: 'Checking the clips from', review: 'Reviewing the moments in', gate: 'Checking the match results of',
  publish: 'Saving the clips from', montage: 'Making the kill montage from', long: 'Making the long highlights video from', train: 'Checking the game pack against', moments: 'Finding the BeatDrop moments in' };
// Task panel (2026-11-10): each stage in plain words, what its done/total counts (null = only a percent shown), and
// whether it reports progress while it works. publish writes one line when it starts and none after (clipper.py), so
// its silence is not counted by the stall warning (measured: false; tasks.mjs stallOf). montage (2026-12-06: a stuck
// kill montage showed "how much is left is not known" for hours) writes one line per reel, done of planned, so it is
// measured; a BeatDrop job's montage is one reel made in one piece and stays unmeasured (stageWords).
const STAGE_TEXT = { detect: ['Reading the game screen', 'frame'], candidates: ['Choosing the best moments', null], gate: ['Sorting clips by match', 'match'],
  render: ['Making clip videos', 'clip'], validate: ['Checking the clip files', 'clip'], review: ['Making clip videos from live saves', 'clip'],
  publish: ['Copying the finished clips to your clips folder', 'file'], // D502: one line per file (clip_publish)
  montage: ['Making the kill montage', 'reel'],
  long: ['Making the long highlights video', 'part'], // D502: parts done of all, seconds of each part while it renders
  train: ['Testing a game pack update on held-out streams', null, false],
  moments: ['Reading the stream recording', 'frame'] };
/** The stages a job goes through, in order (clipper.py cmd_run: detect, candidates, gate, render, validate, publish,
 *  then the montage when the V recording exists; live-review: detect and gate over the stream's own recording when
 *  there is one, then review and publish, then the montage when the V recording exists too, D322 proposed). */
export function jobStages(job) {
  if (job?.type === 'train') return ['train'];
  if (job?.type === 'beatdrop') return job.step === undefined || job.step === 'moments' ? ['moments'] : ['montage']; // BD7b; D502: the moment finder is its own measured stage
  if (job?.type === 'long') return ['long']; // D406: its own job (detect only when the clip job left no hits)
  if (job?.type === 'review') {
    const h = typeof job.h === 'string' && job.h;
    if (!h) return ['review', 'publish'];
    return ['detect', 'gate', 'review', 'publish', ...(typeof job.v === 'string' && job.v ? ['montage'] : [])];
  }
  return ['detect', 'candidates', 'gate', 'render', 'validate', 'publish', ...(job?.v ? ['montage'] : [])];
}
/** { stageText, unit, measured } of a progress stage for a job (a review's gate sorts saves, counted as one step). */
export function stageWords(stage, job) {
  const [text, unit, measured = true] = STAGE_TEXT[stage] ?? [null, null];
  if (stage === 'gate' && job?.type === 'review') return { stageText: 'Sorting saves by match', unit: null, measured: true };
  // D502: the BeatDrop montage is measured. D532: each of its lines names its own unit (its steps, then the seconds of
  // each video made), so the stage has no default unit: a line without one is never shown as "0 of 1 seconds"
  if (stage === 'montage' && job?.type === 'beatdrop') return { stageText: 'Making the BeatDrop montage', unit: null, measured: true };
  return { stageText: text, unit, measured };
}

/** One clipper stderr line -> { stage, done, total, note[, unit][, beat] } or null. Defensive: anything else is ignored,
 *  lengths capped. D532: a count whose amount is not known yet (total 0, or the old "0 of 1" start line without a unit)
 *  has no total and no done, so the task says "Working on this step", never "0 of 1"; beat: a heartbeat (alive, no new
 *  work: clip_common.heartbeat_line). */
export function parseProgress(line) {
  if (typeof line !== 'string' || line.length > 2000) return null;
  const m = PROGRESS_RE.exec(line.trim());
  if (!m) return null;
  let j; try { j = JSON.parse(m[1]); } catch { return null; }
  if (!j || typeof j !== 'object' || !PROGRESS_STAGES.includes(j.stage)) return null;
  const n = (v) => (Number.isFinite(v) && v >= 0 && v <= 1e6 ? Math.floor(v) : null);
  const unit = PROGRESS_UNITS.includes(j.unit) ? j.unit : null;
  let total = n(j.total) || null;
  let done = n(j.done); if (done !== null && total !== null && done > total) done = total;
  if (!unit && done === 0 && total === 1) total = null; // an older clip maker's "starting" line, not a count of one
  if (total === null && !done) done = null;
  const note = typeof j.note === 'string' ? j.note.replace(/[\x00-\x1f]/g, ' ').replace(/[A-Za-z]:[\x5c/]\S*/g, '').trim().slice(0, 160) : null;
  return { stage: j.stage, done, total, note: note || null, ...(unit ? { unit } : {}), ...(j.beat === true ? { beat: true } : {}) };
}

// ---- D532 work clock (2026-12-14: a BeatDrop card said "Running", "Elapsed 1:34:10" and "0 of 1 seconds" while it
// had waited most of that time for a full-screen app). A job's work time counts only while its clip maker may work:
// not while it is held (a full-screen game or app, presenting, battery, Clip speed Paused), not while the laptop
// sleeps, never the time it waited in the queue. Elapsed, the time left, "Last progress" and the stall watchdog all
// use it. It carries over the job's steps (BeatDrop: moments, then the montage) and its restarts (after a stream).
export const HELD_PACE = /^(hold|paused)/;
/** The plain words a held task shows as its state (TaskCenter.qml stateWord). */
export const HELD_TEXT = Object.freeze({ 'hold-fullscreen': 'Waiting: a game is full screen', 'hold-presentation': 'Waiting: you are presenting',
  'hold-busy': 'Waiting: a full-screen app is running', 'hold-battery': 'Waiting: the PC is on battery', 'hold-paused': 'Paused: Clip speed is set to Paused' });
/** A pace id -> the held state words, or null when the job may work. game (D532): the full-screen game's program,
 *  named after the words ("Waiting: a game is full screen (game.exe)"). */
export const heldTextOf = (pace, game) => (HELD_PACE.test(String(pace ?? ''))
  ? `${HELD_TEXT[pace] ?? 'Waiting'}${typeof game === 'string' && game ? ` (${game.slice(0, 60)})` : ''}` : null);
/** How a hold reads in the held-time summary ("Held 38 min while a full-screen app ran"). */
export const HELD_WHY = Object.freeze({ 'hold-fullscreen': 'while a game was full screen', 'hold-presentation': 'while you presented',
  'hold-busy': 'while a full-screen app ran', 'hold-battery': 'while the PC was on battery', 'hold-paused': 'while Clip speed was Paused' });
/** A run of the job starts at t: earlier steps' work time and held time are kept (baseMs, heldBy); per-run marks start fresh. */
export function workStart(job, t) {
  const baseMs = Math.max(0, Number.isFinite(job.work?.baseMs) ? job.work.baseMs : 0);
  const heldBy = { ...(job.work?.heldBy ?? {}) };
  job.work = { baseMs, heldBy, runAt: t, heldMs: 0, heldSince: null, heldPace: null, startMs: baseMs, aliveMs: baseMs, progressMs: null, stage: null, stageMs: baseMs, stages: {} };
}
/** The job's held time by kind at t, the open hold included: { 'hold-busy': ms, ... }. */
export function heldByAt(job, t) {
  const w = job?.work; const out = { ...(w?.heldBy ?? {}) };
  if (w && Number.isFinite(w.heldSince) && w.heldPace) out[w.heldPace] = (out[w.heldPace] ?? 0) + Math.max(0, t - w.heldSince);
  return out;
}
/** D532: "Held 38 min while a full-screen app ran" (each kind of at least 30 s), or null. */
export function heldNoteOf(job, t) {
  const parts = Object.entries(heldByAt(job, t)).filter(([, ms]) => ms >= 30_000).sort((a, b) => b[1] - a[1])
    .map(([p, ms]) => `${Math.max(1, Math.round(ms / 60_000))} min ${HELD_WHY[p] ?? 'while held'}`);
  return parts.length ? `Held ${parts.join(', ')}` : null;
}
/** The job's work time at t (ms). */
export function workNow(job, t) {
  const w = job?.work;
  if (!w) return 0;
  if (!Number.isFinite(w.runAt)) return w.baseMs ?? 0;
  return Math.max(0, w.baseMs + (t - w.runAt) - w.heldMs - (Number.isFinite(w.heldSince) ? Math.max(0, t - w.heldSince) : 0));
}
/** The job's pace from t on: a hold (HELD_PACE) stops the work clock, anything else runs it. A change from one hold to
 *  another keeps the clock stopped and starts counting the new kind. */
export function workHold(job, pace, t) {
  const w = job?.work; if (!w || !Number.isFinite(w.runAt)) return;
  const hold = HELD_PACE.test(String(pace ?? '')) ? pace : null;
  if (hold === w.heldPace && (hold === null) === !Number.isFinite(w.heldSince)) return;
  if (Number.isFinite(w.heldSince)) {
    const ms = Math.max(0, t - w.heldSince);
    w.heldMs += ms; if (w.heldPace) w.heldBy[w.heldPace] = (w.heldBy[w.heldPace] ?? 0) + ms;
    w.heldSince = null; w.heldPace = null;
  }
  if (hold) { w.heldSince = t; w.heldPace = hold; }
}
/** Time that was not work (the laptop asleep) is left out of the job's work time. */
export function workSkip(job, ms) {
  const w = job?.work; if (w && Number.isFinite(w.runAt) && !Number.isFinite(w.heldSince) && ms > 0) w.heldMs += ms;
}
/** A progress line's stage at work time ms: the time of the stage it leaves is added to this run's stage times (the
 *  run's first stage counts from the run's start: getting ready is part of it). */
export function workStage(job, stage, ms) {
  const w = job?.work; if (!w || w.stage === stage) return;
  if (w.stage) { w.stages[w.stage] = (w.stages[w.stage] ?? 0) + Math.max(0, ms - w.stageMs); w.stageMs = ms; }
  w.stage = stage;
}
/** The run ends at t: its stage times (closed) are returned and its work time becomes the next run's base. */
export function workEnd(job, t) {
  const w = job?.work; if (!w) return {};
  const ms = workNow(job, t);
  if (w.stage) workStage(job, null, ms);
  const stages = w.stages ?? {};
  job.work = { baseMs: ms, heldBy: heldByAt(job, t) };
  return stages;
}
/** The median of a list of numbers, or null. */
export const median = (xs) => { const s = (xs ?? []).filter(Number.isFinite).sort((a, b) => a - b); return s.length ? s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2 : null; };

/** D502 review 5: starts without a finish before a job waits for the user, and its task note. */
export const MAX_STARTS = 3;
export const HELD_STARTS_NOTE = 'Held: it started 3 times and Ujwalam closed or crashed each time before it finished. Press Resume to try again.';
/** D502 watchdog: the slowest progress gaps of the last \keep\ runs per `<job type>:<stage>` (old runs fall out). */
export const GAP_RUNS = 10;
export function mergeGaps(gaps, run, keep = GAP_RUNS) {
  const out = { ...gaps };
  for (const [k, ms] of Object.entries(run ?? {})) if (Number.isFinite(ms) && ms > 0) out[k] = [...(out[k] ?? []), ms].slice(-keep);
  return out;
}
/** D502: a clip maker `ujwalam-warn {"code","reason"}` line (a backup method was used) -> { code, reason } or null. */
const WARN_RE = /^ujwalam-warn\s+(\{.*\})\s*$/;
export function parseWarn(line) {
  if (typeof line !== 'string' || line.length > 1000) return null;
  const m = WARN_RE.exec(line.trim()); if (!m) return null;
  let j; try { j = JSON.parse(m[1]); } catch { return null; }
  if (!j || typeof j.code !== 'string' || typeof j.reason !== 'string') return null;
  const clean = (s, n) => s.replace(/[\x00-\x1f]/g, ' ').replace(/[A-Za-z]:[\x5c/]\S*/g, '').trim().slice(0, n);
  return { code: clean(j.code, 32), reason: clean(j.reason, 140) };
}
/** D502: the task line for the backup methods a job used (null = none). */
export const backupNote = (warns) => (Array.isArray(warns) && warns.length ? `Made with the slower backup method: ${[...new Set(warns.map((w) => w.reason))].join('; ')}` : null);

// ---- task manager, job side (D442) ----
/** The task manager category of a clip queue job. */
export const jobCategory = (j) => (j?.type === 'train' ? 'learning' : j?.type === 'long' ? 'long-video' : j?.type === 'beatdrop' ? 'reels' : 'clips');
/** { pausable, reason }: a job pauses only at a safe point (clip jobs between pieces, the long video between batches). */
export function pauseInfo(job) {
  if (job?.type === 'beatdrop') return { pausable: false, reason: 'The BeatDrop montage is made in one piece: it can be stopped, not paused' };
  if (job?.type === 'train') return { pausable: false, reason: 'The game pack check has no point where it can wait: it can be stopped, not paused' };
  return { pausable: true, reason: null };
}
// Codex review: a progress line is not a durable checkpoint. The clipper prints a distinct safe point line only after
// the work's record is committed (clip_common.safepoint_line: the detect checkpoint, a clip's done-row manifest, a
// long-video part manifest); a pause ends the job only on that line.
const SAFEPOINT_RE = /^ujwalam-safepoint (\{.{1,200}\})$/;
const SAFE_STAGES = new Set(['detect', 'render', 'review', 'montage']); // montage: after a reel's done-row (2026-12-06)
/** One clipper stderr line -> { stage, done } when it is a safe point line, else null. */
export function parseSafepoint(line) {
  const m = typeof line === 'string' ? SAFEPOINT_RE.exec(line.trim()) : null;
  if (!m) return null;
  let j; try { j = JSON.parse(m[1]); } catch { return null; }
  return j && typeof j.stage === 'string' && Number.isSafeInteger(j.done) ? { stage: j.stage, done: j.done } : null;
}
// Job pacing (2026-11-27, clip_common.pace_line): `ujwalam-pace {"pace":"<pace>"}` when the clip work changes pace;
// shown on the running task in plain words.
/** --threads for the clipper: the chosen speed stage's threads (D462; the job's CPU cap does the limiting). */
export function speedThreads(dataDir) {
  let sp = null;
  try { sp = readSettings(dataDir).clips?.speed ?? null; } catch { sp = null; }
  return String(stageThreads(sp));
}
// Speed stages (D462): the pace is a stage id of data/clip/speed-stages.json or a hold, with an optional plain-words
// note (the time estimate, a bottleneck warning, or "Slowed to Light: the PC is short of memory").
const PACE_RE = /^ujwalam-pace (\{.{1,400}\})$/;
export const PACE_TEXT = Object.freeze({ full: 'Full speed (you are away)',
  'hold-fullscreen': 'Paused while a game is full screen', 'hold-presentation': 'Paused while you present',
  'hold-busy': 'Paused while a full-screen app runs', 'hold-battery': 'Paused on battery',
  'hold-paused': 'Paused: Clip speed is set to Paused' });
/** The plain words for a pace id (a hold, an old pace or a speed stage), or null. */
export function paceText(pace) {
  return Object.hasOwn(PACE_TEXT, pace) ? PACE_TEXT[pace] : stagePaceText(pace);
}
function paceJson(line) {
  const m = typeof line === 'string' ? PACE_RE.exec(line.trim()) : null;
  if (!m) return null;
  let j; try { j = JSON.parse(m[1]); } catch { return null; }
  return j && typeof j.pace === 'string' && paceText(j.pace) ? j : null;
}
/** One clipper stderr line -> the pace id when it is a pace line, else null. */
export function parsePace(line) {
  return paceJson(line)?.pace ?? null;
}
/** One pace line -> its note (estimate, warning, slow-down reason) or null. */
export function parsePaceNote(line) {
  const n = paceJson(line)?.note;
  return typeof n === 'string' && n ? n.slice(0, 200) : null;
}
/** D532: one pace line -> the full-screen game that set the pace (its program file name), or null. */
export function parsePaceGame(line) {
  const g = paceJson(line)?.game;
  return typeof g === 'string' && g ? g.slice(0, 60) : null;
}
/** Is this safe point one where this job may be ended for a pause? */
export function isSafePoint(sp, job) {
  if (!sp || !pauseInfo(job).pausable || !(Number(sp.done) >= 1)) return false;
  if (job.type === 'long') return sp.stage === 'long' || sp.stage === 'detect';
  return SAFE_STAGES.has(sp.stage);
}
const VIDEO_STAGES = new Set(['render', 'review', 'validate', 'publish', 'montage', 'long']);
/** The parts of a running job, in plain names. */
export const partsOf = (stage) => ['Clip maker (Python)', ...(stage === 'detect' ? ['Screen reader (OCR)'] : VIDEO_STAGES.has(stage) ? ['Video tools (ffmpeg)'] : [])];
export const ASK_TEXT = 'This did not finish last time. Run it now?';

const FRESH_MS = 1000;
/** A stream sink that is on or in a state not known to be off, or no readable sinks (fail closed). */
const streamOn = (st) => !Array.isArray(st?.sinks) || st.sinks.some((s) => !s || typeof s !== 'object' || (s.kind === 'stream' && (s.active === true || !OFF_STATES.has(s.state))));
/** Work that never runs beside a recording: the long video, BeatDrop, and every continuation (carried over, resumed,
 *  interrupted). */
// D530: a job Ujwalam made by itself (autoRetry: a clip job tried again, a recording's first clip job, a long video tried
// again) waits for idle outputs too: it is the lowest priority work.
const needsIdle = (j) => j.type === 'long' || j.type === 'beatdrop' || j.resumed === true || j.userStarted === true || j.continuation === true || j.autoRetry === true;
const stamp = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
const iso = (ms) => new Date(ms).toISOString();
// look: FX (D411) clip look for this job only. D442: paused, nextStart; jobId (unique task id); stopReq and pauseAt (the
// user's stop or pause, kept in status.json before the child is signalled, so a close in between keeps them); continuation.
// applied: the keys of the control requests already applied to this job (Codex round 2: one that is read again is skipped).
const JOB_KEYS = ['type', 'kind', 'h', 'v', 'since', 'until', 'name', 'minutes', 'look', 'step', 'retake', 'piece', 'paused', 'nextStart', 'nextStartChosen', 'jobId', 'stopReq', 'pauseAt', 'continuation', 'applied', 'packSig', 'safePath', 'recovered', 'userStarted', 'starts', 'heldNote', 'autoRetry'];
const newJobId = () => randomBytes(4).toString('hex');
const pickJob = (j) => Object.fromEntries(JOB_KEYS.filter((k) => j[k] !== undefined).map((k) => [k, j[k]]));

/**
 * The honest state of the clip queue for status.json (2026-11-26: it said "running" while the job was paused for the
 * stream or waited for the user): { state, stateText }.
 *   running: a job is working now | paused: the job is stopped while the stream or recording runs and carries on after
 *   waiting: every queued job waits for the user (paused by them, or unfinished from last time) | queued | idle
 */
export function clipsState({ current = null, halted = false, queue = [], liveNow = false, recNow = false } = {}) {
  if (current && !halted) {
    if (current.pausedForLive === true) return { state: 'paused', stateText: liveNow ? 'Paused while the stream runs' : 'Paused while recording' };
    return { state: 'running', stateText: 'Making clips' };
  }
  if (queue.length) {
    const held = queue.filter((q) => q.paused === true || q.awaitStart === true).length;
    if (held === queue.length) return { state: 'waiting', stateText: held === 1 ? 'A clip job waits for you: press Start or Resume' : `${held} clip jobs wait for you: press Start or Resume` };
    // nothing may start while live (and work that needs idle outputs waits for the recording): paused, not queued
    if (liveNow) return { state: 'paused', stateText: 'Waits until the stream ends' };
    if (recNow && queue.every((q) => q.paused === true || q.awaitStart === true || needsIdle(q))) return { state: 'paused', stateText: 'Waits until the recording ends' };
    return { state: 'queued', stateText: 'Waiting for its turn' };
  }
  return { state: 'idle', stateText: null };
}

// D502 Part 2: clip jobs always run at Below normal priority (never above Below normal, so a job never competes with the stream).
export const classOf = () => os.constants.priority.PRIORITY_BELOW_NORMAL;

/** The queue and the child. feed(status) is called with each outputs.status. */
// The speech model for reel captions, checked before the first clip job of each app run (Codex review round 2): an
// installed build (UJWALAM_MODELS_DIR set) hashes it once (downloads.mjs modelUsable); a checkout keeps its own models.
// true/false, or a promise of either.
const speechModelUsable = () => (process.env.UJWALAM_MODELS_DIR ? modelUsable('speech-captions') : true);
export const CAPTIONS_SKIPPED = 'Captions skipped: download the speech model in Settings > Downloads.';

/** D499: the clip worker's Blender (BeatDrop 3D titles and kill effects): the one lookup order of services/common/blender.mjs,
 *  handed over as UJWALAM_BLENDER (read first by services/clip/beatdrop_title3d.py). {} when it is set already or none is found. */
export function blenderEnv(dataDir, { env = process.env, find = findBlender } = {}) {
  if (env.UJWALAM_BLENDER) return {};
  try { const b = find({ env, modelsDir: modelsDirFor({ env, dataDir }) }); return b ? { UJWALAM_BLENDER: b } : {}; } catch { return {}; }
}

export function createRecordClips({ clipRoot, dataDir, project = null, log, spawnFn = spawn, now = Date.now, postChain = null, killTreeFn = killChildTree, liveClipper = null, trainFlag = () => false, resumeHoldMs = 0, captionsModel = speechModelUsable,
  // D403: the recordings folder in use (string or () => string) and the flag check for Delete clipped recordings.
  recordingsFolder = null, cleanupFlag = () => false, cleanupImpl = runRecordingCleanup, tidy = null,
  // D502: the stall watchdog ({ floorMs, gapFactor, maxGapMs } or null = off; default data/studio/tasks.json).
  watchdog = loadWatchdog(),
  // D406: the flag long-highlights-video (a recording with no clip job waits for its long video while it is on).
  longFlag = () => false,
  // BD7b (D420): the flag beatdrop (a montage after each full clip job; retakes).
  beatdropFlag = () => false,
  // Codex review: a job starts only on an outputs status at most this old (one tick); unknown or older: it waits.
  statusMaxAgeMs = 5000,
  // Codex round 2 (main session): freshStatus() -> a promise of outputs.status asked right before each spawn; a job starts
  // only when it answers within FRESH_MS that no stream runs (and, for work that waits for idle outputs, no recording
  // either). Any error or unknown state: no start. The spawn itself is the residual window; the next tick's
  // pausedForLive kill is the backstop. null: no extra check (tests).
  freshStatus = null,
  // D494: true when a live feature needs the live clipper's replay saves while a stream runs (the "Process clips while
  // live" switch, or kill snaps). False: the clipper only marks kill chains while live and recorded (live_worker.py),
  // and a recorded stream with clips "while live" gets a full clip job from the recording after it. Default: old way.
  liveSaves = () => true }) {
  const stateDir = path.join(dataDir, 'clips');
  const statusFile = path.join(stateDir, 'status.json');
  const answerFile = path.join(stateDir, 'answer.json');
  const workerFile = path.join(stateDir, 'live-worker.json');
  const stopFile = path.join(stateDir, STOP_TASKS_FILE);
  const createdAt = now();
  const queue = []; let asks = [];
  let prev = null; let child = null; let current = null; let last = null; let stopped = false;
  let halted = false; let lastStatus = null; let progress = null; let liveNow = false; let recNow = false; let recStart = null; let recSawLive = false; let liveStart = null; let liveHadRecording = false; let workerOn = null;
  // Live clipper view (LC1): liveClipper() -> { state, reason, restarts, maxRestarts, flagOn } from the launcher.
  let checkingModel = false; let statusAt = null; let airNow = true; let launching = false; let writeOk = true; let fresh = null; // fresh: { st, at } the last fresh outputs reply
  let watchSince = null; let watching = false; let watchEnded = false; let savesNow = 0;
  let savesOn = null; let recDeferred = false; // D494: the last "saves" written; this recording had a deferred stretch
  const savesWanted = () => { try { return liveSaves() !== false; } catch { return true; } };
  // D494 review: the pending-recording marker (PENDING_RECORDING_FILE); bootPending: the one found at start, settled on
  // the first status (still recording it: carried on; else a full job from it).
  const pendingFile = path.join(stateDir, PENDING_RECORDING_FILE);
  let pendingWritten = false;
  let bootPending = (() => {
    try {
      const j = JSON.parse(readFileSync(pendingFile, 'utf8'));
      const abs = (p) => typeof p === 'string' && p.length < 1024 && path.isAbsolute(p);
      return abs(j?.h) && (j.v === null || j.v === undefined || abs(j.v)) ? { h: j.h, v: j.v ?? null, since: typeof j.since === 'string' ? j.since : null } : null;
    } catch { return null; }
  })();
  const dropPending = () => { pendingWritten = false; try { rmSync(pendingFile, { force: true }); } catch { /* next finish or start */ } };
  // D531 recording ledger (clip-reliability.mjs): every recording seen being written, until its job is queued (or asked,
  // or clips are off for it). bootLedger: settled on the first status (the ones not running now ended while closed).
  const ledger = readLedger(dataDir);
  let bootLedger = true;
  const saveLedger = () => { if (!ledger.bad && !writeLedger(dataDir, ledger)) logOnceEarly('ledger', 'clips: the recording ledger could not be saved; tried again next tick'); };
  const earlyLogs = new Set();
  const logOnceEarly = (k, msg) => { if (earlyLogs.has(k)) return; earlyLogs.add(k); log(msg); };
  const samePath = (a, b) => typeof a === 'string' && typeof b === 'string' && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

  // D502: the clip maker version (once per launcher: an update restarts it) and the end of a job's log (its error line)
  const OWNER = SELF_OWNER; // D502 review 4: the process start, so a reused pid is told apart
  let makerVerCache = null;
  const makerVer = () => (makerVerCache ??= clipMakerVersion(clipRoot));
  // D502 stall watchdog: the slowest gap between two progress lines per "<job type>:<stage>" of each of the last
  // GAP_RUNS runs (<dataDir>/clips/progress-gaps.json; old runs fall out, so one slow night does not raise the limit
  // for ever) sets each step's stall limit (tasks.mjs stallLimitMs). A run's gaps are kept when it ends.
  const gapsFile = path.join(dataDir, 'clips', 'progress-gaps.json');
  let gaps = (() => {
    try {
      const j = JSON.parse(readFileSync(gapsFile, 'utf8'));
      if (!j || typeof j !== 'object' || Array.isArray(j)) return {};
      // older files kept one number per key
      return Object.fromEntries(Object.entries(j).map(([k, v]) => [k, (Array.isArray(v) ? v : [v]).filter((x) => Number.isFinite(x) && x > 0).slice(-GAP_RUNS)]));
    } catch { return {}; }
  })();
  const noteGap = (job, key, ms) => { if (watchdog && ms > ((job.runGaps ??= {})[key] ?? 0)) job.runGaps[key] = Math.min(watchdog.maxGapMs, Math.round(ms)); };
  const keepGaps = (job) => {
    const run = job?.runGaps; if (job) delete job.runGaps;
    if (!watchdog || !run || !Object.keys(run).length) return;
    gaps = mergeGaps(gaps, run, GAP_RUNS);
    try { mkdirSync(path.dirname(gapsFile), { recursive: true }); writeFileSync(`${gapsFile}.tmp`, JSON.stringify(gaps)); renameSync(`${gapsFile}.tmp`, gapsFile); } catch { /* kept in memory */ }
  };
  const slowestGap = (j, key) => Math.max(0, ...(gaps[key] ?? []), j.runGaps?.[key] ?? 0);
  // D532: how long each "<job type>:<stage>" took in work time, last GAP_RUNS finished runs (<dataDir>/clips/stage-times.json).
  // Their median is the time-left hint of a step whose own count cannot give one (a BeatDrop's named steps, or before
  // the first count has moved). Only runs that finished in one go are kept (no restart, no resume, no safe path).
  const stageTimesFile = path.join(dataDir, 'clips', 'stage-times.json');
  let stageTimes = (() => {
    try {
      const j = JSON.parse(readFileSync(stageTimesFile, 'utf8'));
      if (!j || typeof j !== 'object' || Array.isArray(j)) return {};
      return Object.fromEntries(Object.entries(j).filter(([, v]) => Array.isArray(v)).map(([k, v]) => [k, v.filter((x) => Number.isFinite(x) && x > 0).slice(-GAP_RUNS)]));
    } catch { return {}; }
  })();
  const keepStageTimes = (job, stages) => {
    const run = Object.fromEntries(Object.entries(stages ?? {}).map(([st, ms]) => [`${job.type ?? 'full'}:${st}`, Math.round(ms)]));
    if (!Object.keys(run).length) return;
    stageTimes = mergeGaps(stageTimes, run, GAP_RUNS);
    try { mkdirSync(path.dirname(stageTimesFile), { recursive: true }); writeFileSync(`${stageTimesFile}.tmp`, JSON.stringify(stageTimes)); renameSync(`${stageTimesFile}.tmp`, stageTimesFile); } catch { /* kept in memory */ }
  };
  const typicalMs = (j, stage) => { const m = median(stageTimes[`${j.type ?? 'full'}:${stage}`]); return m === null ? null : Math.round(m); };
  // D502 review 2: the laptop asleep (or the studio frozen) is not silence: a jump between two status ticks restarts
  // the silence count and the gap across it is never kept
  const TICK_JUMP_MS = 30_000;
  let lastTickAt = null;
  const tickClock = () => {
    const t = now(); const gap = lastTickAt === null ? 0 : t - lastTickAt; lastTickAt = t;
    if (gap <= TICK_JUMP_MS || !current) return;
    workSkip(current, gap); // D532: asleep is not work time
    if (current.progressAt) current.progressAt = t; else if (current.activeAt) current.activeAt = t;
    current.lastStage = null; // the next progress line starts a new gap
    if (current.pauseAt && current.pauseAskedAt) current.pauseAskedAt = t;
  };
  /** The running job's stall: { silentMs, limitMs, stage, words, pause } when it is past its limit, else null. Holds
   *  (live, Paused, full-screen game, presentation, battery), a stop in flight and unmeasured steps are never stalls. A
   *  pause asked for that did not reach a safe point within the limit is one (pause: true; D502 review 6). D532: the
   *  silence is work time since the last sign of life (a progress line or a heartbeat), so a hold never adds to it. */
  const stallNow = () => {
    const j = current;
    if (!watchdog || !child || !j || j.pausedForLive || j.pausing || j.stopReq || j.stallKill || HELD_PACE.test(String(j.pace ?? ''))) return null;
    const stage = progress?.stage ?? jobStages(j)[0];
    const words = stageWords(stage, j);
    const limitMs = stallLimitMs(watchdog, slowestGap(j, `${j.type ?? 'full'}:${stage}`));
    if (j.pauseAt) {
      const since = now() - (j.pauseAskedAt ?? now());
      return since >= limitMs ? { silentMs: since, limitMs, stage, words, pause: true } : null;
    }
    if (words.measured === false || !Number.isFinite(j.work?.aliveMs)) return null;
    const silentMs = workNow(j, now()) - j.work.aliveMs;
    return silentMs >= limitMs ? { silentMs, limitMs, stage, words } : null;
  };
  const watchdogTick = () => {
    tickClock();
    const s = stallNow();
    if (!s) return;
    const mins = Math.round(s.silentMs / 60_000);
    if (s.pause) {
      // the pause asked for never met a safe point: the job is ended now and parked as paused (its finished work stays)
      current.pausing = true;
      log(`clips: ${current.name}: no safe point for ${mins} min after the pause was asked for; pausing it now`);
      killTreeFn(child); return;
    }
    current.stallKill = { ...s, mins };
    log(`clips: ${current.name}: no progress for ${mins} min in "${s.words.stageText ?? s.stage}" (limit ${Math.round(s.limitMs / 60_000)} min); ending it${current.safePath ? ' (second stall)' : ' and starting it again on the safe path'}`);
    killTreeFn(child);
  };
  // D503: the end of this run's own log (after its start header), so an earlier start's error line is never read
  const logTail = (f) => { try { const b = readFileSync(f); return logSince(b.subarray(Math.max(0, b.length - 16384)).toString('utf8')); } catch { return ''; } };
  // A run cut short by closing Ujwalam (or queued, or still to be answered) comes back at the next start.
  const stoppedAtClose = []; // stopped by the user just before the close: their tasks say so below
  const pendingAtStart = listTaskControls(dataDir).reqs; // in the order asked
  try {
    const old = JSON.parse(readFileSync(statusFile, 'utf8'));
    last = old.last ?? null;
    // D442: each job's next-start choice: "run" comes back as before (after resumeHoldMs); "notify" (default) and "ask"
    // wait until the user starts it ("ask" also puts its question in the task); a job paused by the user stays paused.
    for (const j of [old.running, ...(old.queued ?? [])]) {
      if (j?.type === 'train' && j.stopReq !== true) {
        // D502: a game pack check left from the last session comes back only when it can pass now; else no task
        const pc = packCheckWanted(dataDir);
        if (!pc.ok) {
          log(`clips: the game pack check from the last session is not run: ${pc.reason}`);
          if (typeof j.jobId === 'string') removeTaskFile(dataDir, clipJobTaskId(j));
          continue;
        }
      }
      if (j && (j.type === 'review' || j.type === 'train' || (typeof j.h === 'string' && existsSync(j.h)))) {
        // D502: only a choice the user made (Next start in the task) holds a job; a saved default (the old "notify") runs
        // D502 review 10: 'ask' was never a default, so a saved 'ask' is the user's choice too; only the old default
        // 'notify' (and anything unknown) becomes the new default
        const nextStart = (j.nextStartChosen === true && NEXT_START.includes(j.nextStart)) || j.nextStart === 'ask' ? j.nextStart : DEFAULT_NEXT_START;
        const job = { ...pickJob(j), nextStart, resumed: true };
        if (!(typeof j.jobId === 'string' && /^[0-9a-f]{8}$/.test(j.jobId))) {
          // an older status: the job gets an id; its old task row (named after the job alone) is retired (Codex round 2)
          job.jobId = newJobId();
          removeTaskFile(dataDir, `${j.type === 'long' ? 'long' : j.type === 'beatdrop' ? 'beatdrop' : 'clip'}-${String(j.name ?? 'run').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 70)}`);
        }
        // Codex review: a stop asked for before the close is done now; a pause asked for stands
        if (j.stopReq === true) { delete job.stopReq; stoppedAtClose.push(job); continue; }
        // Codex rounds 3-4: a Next start asked before the close (any saved choice, run included) is applied before the
        // wait is derived; its key is kept so the first dispatch skips it
        for (const r of pendingAtStart) {
          if (r.op !== 'next' || r.id !== clipJobTaskId(job)) continue;
          job.nextStart = r.nextStart; job.nextStartChosen = true; if (r.key) job.applied = [...(job.applied ?? []), r.key];
        }
        if (j.paused === true || j.pauseAt === true) { job.paused = true; delete job.pauseAt; } else { delete job.paused; if (job.nextStart !== 'run') job.awaitStart = true; }
        // D502 review 5: a job that started MAX_STARTS times and never finished (Ujwalam closed or crashed each time, so
        // it may be what crashes it) waits for the user instead of starting for ever
        if ((job.starts ?? 0) >= MAX_STARTS && !job.paused) {
          job.paused = true; job.heldNote = HELD_STARTS_NOTE;
          log(`clips: ${job.name} started ${job.starts} times without finishing; it waits until you press Resume`);
        }
        queue.push(job);
      }
    }
    asks = (old.asks ?? []).filter((a) => a && typeof a.id === 'string' && typeof a.h === 'string' && existsSync(a.h));
    if (queue.length) {
      const wait = queue.filter((j) => j.awaitStart || j.paused).length;
      log(`clips: ${queue.length} unfinished clip job(s) from the last session: ${queue.length - wait} run again, ${wait} wait until you start them`);
    }
  } catch { /* no status yet */ }

  // Task bar (tasks.mjs): one task file per clip job, rewritten with every status write (that also keeps it fresh).
  // Codex review: the job's own id makes it unique (two jobs from one recording name, a retake beside its montage).
  const taskId = clipJobTaskId;
  // D442: the task manager fields of a queue job (category, controls, pause, next start, question, log tail).
  const ctl = (j) => {
    const pi = pauseInfo(j);
    const held = j.paused === true || j.awaitStart === true;
    // 2026-11-26: a job stopped for the stream or recording carries on by itself afterwards: Stop only (no Pause, no Resume)
    const onAir = j === current && j.pausedForLive === true && !held;
    return { category: jobCategory(j), controls: ['stop', ...(pi.pausable && !held && !onAir ? ['pause'] : []), ...((held || j.pauseAt) && !onAir ? ['resume'] : []), 'next', ...(j !== current && !held && !onAir ? ['front'] : [])], heldOnAir: onAir,
      pausable: pi.pausable, pauseReason: pi.reason, paused: j.paused === true, pausing: j.pauseAt === true && !j.paused,
      nextStart: NEXT_START.includes(j.nextStart) ? j.nextStart : DEFAULT_NEXT_START,
      question: j.awaitStart === true && !j.paused && j.nextStart === 'ask' ? ASK_TEXT : null, logEvents: j.logEvents ?? [] };
  };
  /** D532: a task's work clock as of now: { work: { atMs, ms, held, startMs, aliveMs, progressMs, stageMs, typicalMs },
   *  heldFor: "Held 38 min while a full-screen app ran" or null } (heldFor, not the job's own heldNote: that is a pause
   *  note). */
  const workFields = (j, stage) => {
    if (!j.work) return {};
    const t = now(); const w = j.work; const running = Number.isFinite(w.runAt);
    return { heldFor: heldNoteOf(j, t), work: { atMs: t, ms: Math.round(workNow(j, t)), held: running && Number.isFinite(w.heldSince),
      ...(running ? { startMs: w.startMs, aliveMs: w.aliveMs, progressMs: w.progressMs, stageMs: w.stage === stage || w.stage === null ? w.stageMs : null, typicalMs: stage ? typicalMs(j, stage) : null } : {}) } };
  };
  const taskFor = (j, p) => {
    const nm = j.type === 'train' ? 'your answers from the streams' : j.name ?? 'the stream';
    // D502: owner = this launcher; a reader shows the row as ended when this process is gone (tasks.mjs reconcileTask)
    const base = { id: taskId(j), kind: 'clips', startedAt: j.taskStart ?? now(), updatedAt: now(), owner: OWNER, ...ctl(j) };
    if (j === current && !j.pausedForLive) {
      const st = p?.stage ?? jobStages(j)[0];
      // No progress line yet: the stage is the first one expected, with no count (the panel says "Starting").
      // D502: never a bare "Starting": before the first progress line the step's own words say it is getting ready
      const first = stageWords(st, j);
      const words = p ? { ...first, ...(p.unit ? { unit: p.unit } : {}), ...(p.stage === 'moments' && p.unit === 'second' ? { stageText: 'Listening to the sound of the recording' } : {}) }
        : { ...first, stageText: `${first.stageText ?? 'Working'} (getting ready)`, measured: true };
      return { ...base, title: j.type === 'beatdrop' ? beatdropTitle(j) : `${STAGE_TITLE[st]} ${nm}`, state: 'running', stage: st, done: p?.done ?? null, total: p?.total ?? null, note: p?.note ?? null,
        ...(p?.note ? {} : { note: j.captionsOk === false ? CAPTIONS_SKIPPED : null }),
        // job pacing: slow or paused shows over the progress note; full speed only when there is no other note
        // D532: a pace set by a full-screen game names it ("Gentle: a game is full screen (game.exe)")
        ...(j.pace && j.paceGame && gamePaceText(j.pace, j.paceGame) ? { note: `${gamePaceText(j.pace, j.paceGame)}${j.paceNote ? `. ${j.paceNote}` : ''}` }
          : j.pace && j.pace !== 'full' && j.paceNote ? { note: `${paceText(j.pace)}. ${j.paceNote}` }
          : j.pace && j.pace !== 'full' ? { note: paceText(j.pace) } : j.pace === 'full' && !p?.note && j.captionsOk !== false ? { note: PACE_TEXT.full } : {}),
        ...(j.pauseAt ? { note: 'Pausing at the next safe point' } : {}),
        ...(backupNote(j.warns) && !j.pauseAt ? { note: backupNote(j.warns) } : {}),
        ...(j.recovered && !j.pauseAt ? { note: `Recovered: ${j.recovered}`.slice(0, 160) } : {}), // D502 watchdog
        stages: jobStages(j), ...words, activeAt: j.activeAt ?? null, progressAt: j.progressAt ?? null, parts: partsOf(p ? st : null),
        // D532: held shows as the task's state (not "Running"); the work clock (tasks.mjs workAt) gives Elapsed, the
        // time left and "Last progress" without the held time
        heldText: heldTextOf(j.pace, j.paceGame), ...workFields(j, st) };
    }
    const qPos = queue.indexOf(j);
    return { ...base, ...(qPos >= 0 ? { queuePos: qPos } : {}), title: j.type === 'train' ? 'Game pack check' : j.type === 'beatdrop' ? beatdropTitle(j) : j.type === 'long' ? `Long highlights video from ${nm}` : `Clips from ${nm}`, state: 'waiting', stage: null, done: null, total: null,
      note: j === current ? (liveNow ? 'Paused while the stream runs' : 'Paused while recording')
        : j.paused ? (j.heldNote ?? 'Paused by you; press Resume to continue')
        : j.awaitStart ? (j.nextStart === 'ask' ? ASK_TEXT : 'Did not finish last time; it waits until you start it')
        : liveNow ? 'Waiting until the stream ends'
        : ((j.type === 'long' || j.type === 'beatdrop') || j.resumed || j.userStarted || j.continuation) && recNow ? 'Waiting until the recording ends' : 'Waiting for its turn' };
  };
  const writeTasks = () => {
    if (halted) return; // stopped by the user: the task files say so; the jobs run again at the next start
    for (const j of queue) { j.taskStart ??= now(); writeTaskFile(dataDir, taskFor(j, progress)); }
  };
  const lcState = () => { try { return typeof liveClipper === 'function' ? liveClipper() : null; } catch { return null; } };
  const writeLiveTask = (lc) => {
    const t = liveClipperTask({ lc, watching, ended: watchEnded, saves: savesNow, since: watchSince, now: now() });
    if (t) writeTaskFile(dataDir, t);
    watchEnded = false;
  };
  // Codex round 3: a finished row is published only after the status that no longer holds the job is committed (write)
  let finished = [];
  // 2026-11-27: a clip job that ended stopped or failed keeps "Make clips again" (clips-again.mjs): its job is saved by the task id.
  const finishTask = (j, ok, note) => {
    // D502: a job made with a backup method says so on its finished row too (after its own note)
    const bn = [j.recovered && ok ? `Recovered: ${j.recovered}` : null, backupNote(j.warns)].filter(Boolean).join('. ') || null;
    const row = finishRow(j, ok, bn && ok ? `${note ? `${note}. ` : ''}${bn}`.slice(0, 160) : note);
    if (!ok && againable(j) && writeAgain(dataDir, row.id, j, now())) { row.again = true; row.againText = againText(j); }
    finished.push(row);
  };
  // D532: the finished row says how long the job was held, after its own note ("Saved to your clips folder. Held 38 min
  // while a full-screen app ran")
  const finishRow = (j, ok, note0) => { const hn = j.work ? heldNoteOf(j, now()) : null; const note = hn ? `${note0 ? `${note0}. ` : ''}${hn}` : note0; return { id: taskId(j), kind: 'clips', category: jobCategory(j), logEvents: j.logEvents ?? [], title: j.type === 'beatdrop' ? (ok ? `${beatdropTitle(j)} done` : `${beatdropTitle(j)} not made`) : j.type === 'train' ? (ok ? 'Game pack check done' : 'Game pack check did not finish') : j.type === 'long' ? (ok ? `Long highlights video done for ${j.name}` : `Long highlights video from ${j.name} not made`) : ok ? `Clips ready from ${j.name}` : `Clips from ${j.name} did not finish`, state: ok ? 'done' : 'failed', note, startedAt: j.taskStart ?? now(), updatedAt: now(), ...workFields(j, null) }; }; // D532: Took = work time
  for (const j of stoppedAtClose) finishTask(j, false, 'Stopped by you');
  // D502 stale rows: a clip task left running or waiting by the last launcher whose job is not queued now (its recording
  // is gone, a check that cannot pass, a crash between writes) is ended with the reason, never left running.
  {
    const live = new Set([...queue, ...stoppedAtClose].map(taskId));
    for (const t of readTaskFiles(dataDir, now())) {
      if (t.kind !== 'clips' || (t.state !== 'running' && t.state !== 'waiting') || live.has(t.id) || !/^(clip|long|beatdrop)-/.test(t.id)) continue;
      writeTaskFile(dataDir, { ...t, state: 'failed', controls: [], updatedAt: now(), note: 'Ended when Ujwalam closed; this job is not waiting any more (its files are gone or it is not needed).' });
      log(`clips: task ${t.id} was left ${t.state} by the last session; marked ended`);
    }
  }
  const trainOn = () => { try { return trainFlag() === true; } catch { return false; } };

  const write = () => {
    const s = readSettings(dataDir);
    const t = clipTools({ clipRoot });
    const lc = lcState();
    const liveClipperOut = lc ? { ...lc, watching, since: watchSince === null ? null : iso(watchSince), saves: savesNow } : null;
    const out = { liveClipper: liveClipperOut, at: iso(now()), ...clipsState({ current, halted, queue, liveNow, recNow }), available: !!t.py, reason: t.reason, fix: t.fix, missing: t.missing,
      settings: s.clips, folder: clipsFolder(dataDir, s),
      running: current ? pickJob(current) : null, queued: queue.filter((q) => q !== current).map(pickJob), asks, last,
      // D442: unfinished jobs that wait for the user (the studio's notice at start)
      waitingForYou: queue.filter((q) => q !== current && (q.paused === true || q.awaitStart === true)).length };
    try {
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(`${statusFile}.tmp`, JSON.stringify(out, null, 2));
      renameSync(`${statusFile}.tmp`, statusFile);
      writeOk = true;
    } catch { writeOk = false; return false; } // the UI's view and the user's requested state: nothing starts until it is saved
    // Codex round 3: the task rows follow the committed status, never the other way round
    writeTasks();
    if (!halted) writeLiveTask(lc);
    const f = finished; finished = [];
    for (const r of f) writeTaskFile(dataDir, r);
    return true;
  };
  const setWorker = (on, saves = true) => {
    // Rewritten every tick while on (the worker ignores a file older than 30 s, so a crashed launcher stops it).
    // D494 "saves": whether the worker saves replays while a stream runs (rewritten too when only that changed).
    if (!on && workerOn === false && saves === savesOn) return;
    workerOn = on; savesOn = saves;
    try { mkdirSync(stateDir, { recursive: true }); writeFileSync(workerFile, JSON.stringify({ on, saves, atMs: now() })); } catch { /* next tick */ }
    if (on !== workerOn) log(`clips: watching for moments ${on ? 'on' : 'off'}`);
  };
  // Codex round 3: a start that failed: the job stays queued and is tried again; its task says so (a typed event)
  const launchFailed = (job, e) => {
    log(`clips: ${job?.name ?? 'a job'} could not start (${String(e?.code ?? e?.message ?? 'error').slice(0, 60)}); it is tried again`);
    if (job) pushLogEvent(job.logEvents ??= [], { type: 'end', code: 'not-started' });
    try { write(); } catch { /* next tick */ }
  };
  const add = (job, why) => {
    job.nextStart ??= DEFAULT_NEXT_START; job.jobId ??= newJobId();
    queue.push(job); log(`clips: ${why}`);
  };
  // D502 Part 2: the options file the clipper reads (clip_common.job_options): video quality from Settings > Clips.
  const optionsFile = (j) => path.join(stateDir, `job-options-${j.jobId ?? 'job'}.json`);
  const writeOptions = (j) => {
    const f = optionsFile(j);
    let q = 'high';
    try { q = videoQuality(readSettings(dataDir)); } catch { q = 'high'; }
    try {
      // D531: heavyWaitSec: a detector pass waits this long for another heavy clip job (clipper.py cmd_detect)
      writeFileSync(`${f}.tmp`, JSON.stringify({ quality: q, heavyWaitSec: HEAVY_WAIT_SEC }));
      renameSync(`${f}.tmp`, f);
      j.optsDirty = false;
    } catch {
      j.optsDirty = true;
      try { rmSync(`${f}.tmp`, { force: true }); } catch { /* nothing to clean */ }
    }
    return f;
  };
  const start = () => {
    if (child || stopped || launching || !queue.length || !writeOk) return; // Codex round 2: not before a status commit
    // Codex review (launch gate): only on an outputs status read this tick; a stream or recording state that is not
    // known (no status yet, host not answering) or older than one tick starts nothing.
    if (statusAt === null || now() - statusAt > statusMaxAgeMs || liveNow) return;
    // Start-up time (2026-11-19): a job carried over from the last session waits resumeHoldMs after this start, so its
    // ffmpeg and Python do not compete with the studio opening. A job of this session starts at once, also when held
    // jobs are ahead of it in the queue (Codex: no head-of-line block); the held ones keep their order after the hold.
    // D406 (Codex P1): the long highlights video never starts while a recording runs (live never reaches start()).
    // D442: a job paused by the user, or carried over with next start "notify"/"ask", waits until the user starts it;
    // carried-over or user-started work never starts while a recording runs (live never reaches start()).
    const held = (j) => j.paused === true || j.awaitStart === true
      || (j.resumed === true && !j.userStarted && now() - createdAt < resumeHoldMs) || (needsIdle(j) && airNow);
    // Codex review rounds 1-2: the long video, BeatDrop and every continuation wait until the outputs are known to be
    // off (outputsOnAir: a stopping, starting, reconnecting or unknown recording counts as busy)
    // D530: work Ujwalam made by itself (autoRetry) goes last: any other job that may start goes first
    let at = queue.findIndex((j) => !held(j) && j.autoRetry !== true);
    if (at < 0) at = queue.findIndex((j) => !held(j));
    if (at < 0) return;
    const job = queue[at];
    if (at > 0) { queue.splice(at, 1); queue.unshift(job); }
    // D502: an automatic start (carried over or continued, not the user's click) of a job that failed the same way with
    // this clip maker version is not made; the task says why and keeps Make clips again for the user
    if (job.userStarted !== true && (job.resumed === true || job.continuation === true || job.autoRetry === true)) {
      const f = readFailures(dataDir)[failureKey(job)];
      if (f?.repeat === true && f.fp?.ver === makerVer()) {
        queue.shift();
        finishTask(job, false, `Not run again by itself: it failed the same way twice. ${String(f.note ?? '').slice(0, 110)}`);
        log(`clips: ${job.name} not run again by itself: it failed last time with the same clip maker (exit ${f.fp.code}: ${String(f.fp.line ?? 'no error line').slice(0, 120)})`);
        write(); dispatch(); return;
      }
    }
    // The speech model check (captions): a failure skips only the captions step, the job still runs.
    if (job.type !== 'train' && job.type !== 'long' && job.type !== 'beatdrop' && job.captionsOk === undefined) {
      const settle = (ok) => { job.captionsOk = ok === true; if (!job.captionsOk) log(`clips: ${CAPTIONS_SKIPPED}`); };
      // Codex round 4 (P3): while a check runs, a poll does not start another one (each call hashes the model).
      if (checkingModel) return;
      let r;
      try { r = captionsModel(); } catch { r = false; }
      if (r !== true && r !== false) {
        checkingModel = true;
        // Codex round 4 (P1): the check can end after the stream went live; the job then waits for the off-air start.
        Promise.resolve(r).catch(() => false).then((ok) => { checkingModel = false; settle(ok); write(); if (!stopped) dispatch(); })
          .catch((e) => launchFailed(job, e));
        return;
      }
      settle(r);
    }
    const { spec, reason } = clipRunSpec({ clipRoot, dataDir, job, project });
    if (!spec) {
      queue.shift(); last = { name: job.name, kind: job.kind, result: 'not-made', reason, clips: 0 };
      finishTask(job, false, reason);
      log(`clips: none made for ${job.name}: ${reason}`); write(); dispatch(); return;
    }
    // Codex round 4: the fresh reply is checked against the job picked now (after the controls were applied): a job
    // that waits for idle outputs needs no recording either; any other only no stream
    if (freshStatus && fresh && now() - fresh.at < FRESH_MS) {
      const st = fresh.st; fresh = null;
      if (streamOn(st) || (needsIdle(job) && outputsOnAir(st))) { log(`clips: ${job.name} waits (the outputs are on)`); return; }
    } else if (freshStatus) {
      launching = true;
      const t0 = now();
      Promise.resolve().then(() => freshStatus()).then((st) => st, () => null).then((st) => {
        launching = false;
        if (!st || now() - t0 >= FRESH_MS || streamOn(st)) {
          log(`clips: ${job.name} waits (the outputs are on, or their state is not known right now)`); return; // next tick
        }
        if (stopped || child) return;
        // Codex round 3: the controls that came during the wait are applied, the job is picked again and every gate
        // is checked again (dispatch); the reply counts for FRESH_MS and is checked against the job picked then
        fresh = { st, at: t0 }; dispatch();
      }).catch((e) => { launching = false; launchFailed(job, e); });
      return;
    }
    const logFile = path.join(stateDir, runLogName(job)); // D503: this step's own log
    let fd = null; let me = null;
    try {
      mkdirSync(spec.out, { recursive: true });
      mkdirSync(stateDir, { recursive: true });
      startStepLog(logFile, { ...job, starts: (job.starts ?? 0) + 1 }, now());
      fd = openSync(logFile, 'a');
      current = job;
      // Codex round 2: the files' identity when the job starts reading them; the finish record needs the same files.
      job.hId = typeof job.h === 'string' && job.h ? fileIdentity(job.h) : null; job.vId = typeof job.v === 'string' && job.v ? fileIdentity(job.v) : null;
      progress = null; delete job.pace;
      job.activeAt = now(); job.progressAt = null; // the stall warning measures silence from here (tasks.mjs stallOf)
      workStart(job, now()); // D532: the work clock runs from here (earlier steps' work time kept)
      // stdin: the parent pipe (D234): when the launcher is gone (even hard-killed) the clipper ends itself and its ffmpeg
      // children (clip_common.end_tree_when_parent_gone), so nothing runs on unseen after Ujwalam closed (D311 proposed).
      // D502 review 5: the user's own start clears the stored failure; every start is counted until the job's exit is seen
      if (job.userStarted === true) clearFailure(dataDir, job);
      job.starts = (job.starts ?? 0) + 1;
      const optsFile = writeOptions(job); // D496: this job's priority and quality, read by the clipper (clip_common.job_options)
      child = spawnFn(spec.exe, spec.argv, { stdio: ['pipe', fd, 'pipe'], windowsHide: true, cwd: clipRoot, env: { ...process.env, [PARENT_PIPE_ENV]: '1', ...blenderEnv(dataDir), ...(optsFile ? { UJWALAM_JOB_OPTIONS: optsFile } : {}), ...(job.captionsOk === false ? { UJWALAM_REEL_CAPTIONS: 'off' } : {}), ...(job.look ? { UJWALAM_CLIP_LOOK: JSON.stringify(job.look) } : {}), ...(job.safePath ? { UJWALAM_SAFE_PATH: '1' } : {}) } });
      child.stdin?.on?.('error', () => {});
      // Codex round 4: a spawn that fails later (a missing program) says so here; the job stays queued
      me = child;
      child.on?.('error', (e) => {
        if (child !== me) return;
        child = null; current = null; progress = null;
        launchFailed(job, e);
      });
    } catch (e) {
      // Codex round 3: a start that fails (folder, log file, spawn) leaves the job queued; it is tried again
      current = null; child = null;
      launchFailed(job, e);
      return;
    } finally { if (fd !== null) { try { closeSync(fd); } catch { /* closed */ } } }
    // stderr: copied to the log and scanned for `ujwalam-progress {...}` lines (the task bar's progress).
    let pending = ''; let lastWrite = 0;
    child.stderr?.on?.('data', (chunk) => {
      try { appendFileSync(logFile, chunk); } catch { /* the log is a convenience */ }
      pending += String(chunk);
      let i;
      while ((i = pending.indexOf(String.fromCharCode(10))) >= 0) {
        const line = pending.slice(0, i); pending = pending.slice(i + 1);
        // D442 log tail: typed events only (tasks.mjs pushLogEvent); the raw line stays in the local log file.
        const p = parseProgress(line);
        const sp = p ? null : parseSafepoint(line);
        const pc = p || sp ? null : parsePace(line);
        const wn = p || sp || pc ? null : parseWarn(line);
        if (wn) { (job.warns ??= []).push(wn); job.warns = job.warns.slice(-8); log(`clips: ${job.name}: backup method used: ${wn.reason}`); if (writeOk) writeTasks(); continue; } // D502: never silent
        // held: never called stuck. D532: a pace line is not progress: it starts or ends a hold on the work clock
        if (pc) { job.pace = pc; job.paceNote = parsePaceNote(line); job.paceGame = parsePaceGame(line); workHold(job, pc, now()); if (writeOk) writeTasks(); continue; }
        if (p) {
          const t = now(); const wt = workNow(job, t);
          // D502: the slowest gap between two progress lines of one step, per job type (the watchdog's limit). D532: in
          // work time, from the last sign of life (a heartbeat counts: the watchdog's silence starts there too)
          if (job.lastStage === p.stage && Number.isFinite(job.work?.aliveMs)) noteGap(job, `${job.type ?? 'full'}:${p.stage}`, wt - job.work.aliveMs);
          job.lastStage = p.stage;
          workStage(job, p.stage, wt);
          // D532: "Last progress" moves only on new work (a new count, step or note); a heartbeat says it is alive
          const fresh = !p.beat && (!progress || ['stage', 'done', 'total', 'unit', 'note'].some((k) => progress[k] !== p[k]));
          if (job.work) { job.work.aliveMs = wt; if (fresh) job.work.progressMs = wt; }
          if (fresh) job.progressAt = t;
          progress = p;
          pushLogEvent(job.logEvents ??= [], { type: 'progress', stage: p.stage, done: p.done, total: p.total });
          for (const name of partsOf(p.stage)) if (!(job.partsSeen ??= []).includes(name)) { job.partsSeen.push(name); pushLogEvent(job.logEvents, { type: 'part', name }); }
        } else if (sp) {
          pushLogEvent(job.logEvents ??= [], { type: 'safepoint', stage: sp.stage, done: sp.done });
          // D442: a pause asked for ends the job's whole tree at the next safe point; it stays in the queue, paused.
          if (job.pauseAt && !job.pausing && job === current && child && isSafePoint(sp, job)) { job.pausing = true; log(`clips: pausing ${job.name} (safe point: ${sp.stage})`); killTreeFn(child); }
        }
      }
      if (pending.length > 4000) pending = '';
      if (progress && writeOk && now() - lastWrite >= 0) { lastWrite = now(); writeTasks(); } // Codex round 3: rows follow a committed status
    });
    try { os.setPriority(child.pid, classOf()); } catch { /* a fake child has no pid */ }
    log(`clips: ${jobAction(job)} ${job.name} (log ${logFile})`); // D502: the job's own action, not always "making clips"
    write();
    child.once('exit', (code) => {
      if (child !== me) return; // Codex round 4: its spawn failed ('error'), already handled
      try { rmSync(optionsFile(job), { force: true }); } catch { /* a small file; the next job writes its own */ }
      if (stopped) return; // Ujwalam closing: the status keeps this job, so the next start runs it again
      const done = current; child = null; current = null;
      const drop = () => { const i = queue.indexOf(done); if (i >= 0) queue.splice(i, 1); };
      delete done.partsSeen;
      keepGaps(done); // D502: this run's slowest gaps join the last runs'
      // D532: the run's work time carries on to the job's next run; a run that finished in one go keeps its stage times
      const runStages = workEnd(done, now());
      if (code === 0 && !done.stopReq && !done.pausing && !done.pausedForLive && !done.stallKill && !done.safePath && !done.continuation && !done.resumed) keepStageTimes(done, runStages);
      done.starts = 0; // D502 review 5: it finished this start (whatever the outcome)
      // D502 review 7: a stall kill counts only when the job did not end by itself (exit 0 = done) and nothing else
      // (stream, pause, stop) ended it; the mark never outlives this exit
      const stall = done.stallKill && code !== 0 && !done.pausedForLive && !done.pausing && !done.stopReq ? done.stallKill : null;
      delete done.stallKill;
      if (done.stopReq) { delete done.pausedForLive; delete done.pausing; drop(); progress = null; pushLogEvent(done.logEvents ??= [], { type: 'end', code: 'stopped' }); finishTask(done, false, 'Stopped by you'); log(`clips: ${done.name} stopped by you`); write(); dispatch(); return; }
      if (stall) {
        // D502 watchdog: the first stall runs the job again on the safe path (finished work stays in its run folder:
        // kept reels, cached analysis); a second stall ends it with a plain reason, keeping every finished file.
        const st = stall; progress = null;
        const what = st.words.stageText ?? 'this step';
        if (!done.safePath) {
          done.safePath = true; done.continuation = true;
          done.recovered = `No progress for ${st.mins} min while ${what.toLowerCase()}; started again the safe way (the processor instead of the graphics card). Finished work is kept.`;
          pushLogEvent(done.logEvents ??= [], { type: 'end', code: 'failed' });
          log(`clips: ${done.name}: running again on the safe path after the stall`);
          write(); dispatch(); return;
        }
        drop();
        const note = `Stopped: no progress for ${st.mins} min while ${what.toLowerCase()}, also on the safe path. Finished clips are kept.`;
        pushLogEvent(done.logEvents ??= [], { type: 'end', code: 'failed' });
        finishTask(done, false, note);
        log(`clips: ${done.name} ended after a second stall (${st.stage}); finished files kept in ${spec.out}`);
        write(); dispatch(); return;
      }
      if (done.pausedForLive) {
        delete done.pausedForLive; delete done.pausing;
        // Codex review: an interrupted job is a continuation: it waits until neither a stream nor a recording runs.
        done.continuation = true;
        if (done.pauseAt) { delete done.pauseAt; done.paused = true; } // D442: the user's pause stands after the stream
        pushLogEvent(done.logEvents ??= [], { type: 'end', code: liveNow ? 'paused-live' : 'paused-rec' });
        log(`clips: ${done.name} paused for the ${liveNow ? 'stream' : 'recording'}; it continues after`); write();
        dispatch(); return; // Codex round 2: the controls and Stop all are applied here too; the gates decide what may start
      }
      // D442: paused by the user at a safe point (kept in the queue). Codex review: the state asked for last wins, so
      // a resume that came while the pause's kill was in flight (pauseAt cleared) lets it run again.
      if (done.pausing) {
        delete done.pausing; progress = null;
        if (done.pauseAt) { delete done.pauseAt; done.paused = true; pushLogEvent(done.logEvents ??= [], { type: 'end', code: 'paused' }); log(`clips: ${done.name} paused by you`); } else done.continuation = true;
        write(); dispatch(); return;
      }
      drop(); progress = null;
      pushLogEvent(done.logEvents ??= [], { type: 'end', code: code === 0 ? 'done' : 'failed' });
      // D502: a failure says why in plain words and leaves its fingerprint (exit code, last error line, clip maker version)
      const tail = code === 0 ? '' : logTail(logFile);
      const failNote = code === 0 ? null : failureNote(code, tail);
      if (code === 0) clearFailure(dataDir, done);
      else if (!(done.type === 'train' && code === 3) && deterministicFailure(code, tail)) recordFailure(dataDir, done, { code, line: lastErrorLine(tail), ver: makerVer() }, failNote, now());
      if (done.type === 'train') {
        const note = code !== 0 && code !== 3 ? failNote : trainNote(code, spec.out);
        // D502: the labels this check read; the same labels do not queue another check
        if (code === 0 && typeof done.packSig === 'string') { try { writeFileSync(path.join(stateDir, PACK_CHECK_FILE), JSON.stringify({ sig: done.packSig, at: iso(now()) })); } catch { /* checked again next time */ } }
        log(`clips: game pack check ${code === 0 ? 'done' : `ended (exit ${code})`}: ${note}`);
        finishTask(done, code === 0, note);
        write(); dispatch(); return;
      }
      if (done.type === 'beatdrop') {
        // BD7b (D420): moments, then the render (its source recorded for retakes); no job record, no auto-post here.
        if (done.step === undefined || done.step === 'moments') {
          if (code === 0) {
            try { mkdirSync(spec.out, { recursive: true }); writeFileSync(path.join(spec.out, 'beatdrop-source.json'), JSON.stringify({ h: done.h, v: done.v ?? null })); } catch { /* retakes then say the source is unknown */ }
            // D502 review 8: the render step starts fresh: no safe path, recovery note or stall mark of the moment finder
            const { safePath: _sp, recovered: _rc, stallKill: _sk, ...next } = done;
            queue.unshift({ ...next, step: 'render' });
            log(`clips: moments found in ${done.name}; making its BeatDrop montage next`);
          } else { log(`clips: BeatDrop moments of ${done.name} failed (exit ${code}); see ${logFile}`); finishTask(done, false, `The BeatDrop moments could not be found. ${failNote}`); }
          write(); dispatch(); return;
        }
        const what = done.step === 'retake' ? 'retake' : 'montage';
        { const bc = code === 0 ? null : failureClass(code, tail); writeStepResult(spec.out, stepOf(done), { status: code === 0 ? 'made' : 'failed', ...(bc ? { class: bc.cls, kind: bc.kind, cause: notMadeNote(tail) ?? `${bc.cause}. ${failNote}` } : {}), code, recording: done.h, atMs: now() }); }
        log(code === 0 ? `clips: BeatDrop ${what} of ${done.name} done` : `clips: BeatDrop ${what} of ${done.name} not made (exit ${code}); see ${logFile}`);
        finishTask(done, code === 0, code === 0 ? 'Saved to your clips folder' : (notMadeNote(tail) ?? failNote));
        write(); cleanupSoon('the BeatDrop montage finished'); dispatch(); return; // D530: the cleanup is asked before the next job starts
      }
      if (done.type === 'long') {
        // D406: no job record (the recording cleanup reads <out>/long/long.json itself); posted like any finished video.
        const long = longNotMade(done, spec.out);
        // D531: the class of a long video not made (a file in use, a busy lock, a time-out: tried again by itself)
        const lc = long ? failureClass(code === 0 ? 1 : code, `${long}\n${code === 0 ? '' : tail}`) : null;
        writeStepResult(spec.out, 'long', { status: long ? 'failed' : 'made', ...(lc ? { class: lc.cls, kind: lc.kind, cause: `${lc.cause}: ${long}` } : {}), code, recording: done.h, atMs: now() });
        if (long) log(`clips: long highlights video not made from ${done.name}: ${long} (${lc.cls}: ${lc.cause})`);
        else log(`clips: long highlights video of ${done.name} done`);
        // D503: made (or none to make): the automatic try count goes; the last automatic try says how many were made
        const tries = readLongRetries(dataDir);
        // review 2: cleared only on the cleanup's own proof (made or skipped for this very recording); "off" or a long.json
        // of another file identity keeps the count, so the tries stay bounded
        if (tries[done.name] && longVideoDone(dataDir, done.name, done.h).done) { delete tries[done.name]; writeLongRetries(dataDir, tries); }
        const auto = long && done.autoRetry === true && tries[done.name]?.tries >= LONG_AUTO_TRIES ? `Tried ${tries[done.name].tries} times by itself. ` : '';
        finishTask(done, !long, long ? `${auto}Not made: ${long}` : 'Saved to your clips folder');
        // review 3: an automatic retry never posts by itself (the user can post the video by hand)
        if (!long && done.autoRetry !== true && countClips(spec.out) > 0 && postChain) void Promise.resolve(postChain.afterRun(spec.out, lastStatus)).catch(() => {});
        write(); cleanupSoon('the long highlights video finished'); dispatch(); return; // D530
      }
      const n = code === 0 ? countClips(spec.out) : 0;
      const reels = code === 0 ? reelsNotMade(done, spec.out) : null;
      const styles = code === 0 ? clipStyles(spec.out) : null;
      last = { name: done.name, kind: done.kind, result: code === 0 ? 'done' : 'failed', code, clips: n, out: spec.out, folder: spec.folder, ...(reels ? { reelsNotMade: reels } : {}), ...(styles ? { styles } : {}) };
      if (reels) log(`clips: reels not made from ${done.name}: ${reels}`);
      // D403: what this job did with which files (the recording cleanup reads it).
      appendJobRecord(dataDir, { h: done.h ?? null, hId: done.hId ?? null, v: done.v ?? null, ...(done.v ? { vId: done.vId ?? null } : {}), type: done.type, kind: done.kind ?? null, name: done.name, result: code === 0 ? 'done' : 'failed', code, reelsNotMade: reels ?? null, at: iso(now()) });
      // D531: the step's structured result (made or failed, the class, the exact cause in plain words)
      const fc = code === 0 ? (reels ? failureClass(1, reels) : null) : failureClass(code, tail);
      writeStepResult(spec.out, stepOf(done), { status: code === 0 ? (reels ? 'not-made' : 'made') : 'failed', ...(fc ? { class: fc.cls, kind: fc.kind, cause: code === 0 ? `reels: ${reels}` : `${fc.cause}. ${failNote ?? ''}` } : {}), code, recording: done.h, atMs: now() });
      log(code === 0 ? `clips: ${n} clip(s) made from ${done.name} in ${spec.folder}` : `clips: making clips from ${done.name} failed (exit ${code}, ${fc.cls}: ${fc.cause}); see ${logFile}${fc.cls === 'transient' ? '; Ujwalam tries it again by itself' : ''}`);
      const capNote = done.captionsOk === false ? `${CAPTIONS_SKIPPED} ` : ''; // first: the task note is cut at 160
      finishTask(done, code === 0, code === 0 ? `${capNote}${n} clip${n === 1 ? '' : 's'} made${reels ? `. Reels not made: ${reels}` : ''}` : `${capNote}${failNote}`);
      // D300: package + auto-approve + private upload (flags posting + auto-post; each step fails closed while live).
      if (code === 0 && n > 0 && postChain) void Promise.resolve(postChain.afterRun(spec.out, lastStatus)).catch(() => {});
      // D406: the long highlights video of the H recording, its own job (off air, no recording running: Codex P1).
      if (code === 0 && typeof done.h === 'string' && done.h && existsSync(done.h) && longOnSafe() && !queue.some((q) => q.type === 'long' && q.h === done.h)) {
        add({ type: 'long', kind: done.kind, h: done.h, v: done.v ?? undefined, name: done.name }, `clips from ${done.name} done; making its long highlights video next`);
      }
      // BD7b (D420): the BeatDrop montage after a full clip job, when the flag is on and the run has detector hits.
      // 2026-11-27 (BeatDrop never ran): the trigger was 'full' only, but the default-chosen mode "while" queues 'review' jobs
      // (live-review with --recording runs the same detect step and writes detector-hits.jsonl), so no BeatDrop was ever queued.
      const bdKind = done.type === 'full' || (done.type === 'review' && typeof done.h === 'string' && done.h);
      if (code === 0 && bdKind && typeof done.h === 'string' && done.h && beatdropOnSafe() && !hasHits(spec.out)) log(`clips: no BeatDrop montage for ${done.name}: the run has no detector hits`);
      if (code === 0 && bdKind && typeof done.h === 'string' && done.h && existsSync(done.h) && beatdropOnSafe() && hasHits(spec.out) && !queue.some((q) => q.type === 'beatdrop' && q.name === done.name)) {
        add({ type: 'beatdrop', kind: done.kind, h: done.h, v: done.v ?? undefined, name: done.name }, `clips from ${done.name} done; making its BeatDrop montage next`);
      }
      // LL4 (D342): after a stream's clip job, the game pack check runs last (flag learning-train, off by default).
      // D502: only when the check can pass its first rule and the labels changed; else the reason once, no task
      if (done.kind === 'live' && trainOn() && !queue.some((q) => q.type === 'train')) {
        const pc = packCheckWanted(dataDir);
        if (pc.ok) add({ type: 'train', kind: 'train', name: `pack-check-${stamp(now())}`, packSig: pc.sig }, 'stream clips done; checking the game pack against the labels (runs last)');
        else logOnce(`pack:${pc.reason}`, `clips: no game pack check queued: ${pc.reason}`);
      }
      write();
      cleanupSoon('a clip job finished'); // D530: asked before the next job starts (it ran only once the queue was empty)
      dispatch();
    });
  };
  // D403 Delete clipped recordings: once at start-up (first status) and after each clip job, off air only, when no
  // clip job runs. It runs in the launcher on a later turn (setImmediate) and reads no file contents (file id checks).
  // Also every CLEANUP_EVERY_MS while off air and idle, so a live-clipper session (no clip job) goes once it has settled.
  const CLEANUP_EVERY_MS = 15 * 60 * 1000;
  let cleaning = false; let lastCleanAt = null;
  const flagOnSafe = () => { try { return cleanupFlag() === true; } catch { return false; } };
  // Fail closed: an unreadable long-video flag counts as on (the recording waits; it is never deleted early).
  const beatdropOnSafe = () => { try { return beatdropFlag() === true; } catch { return false; } };
  const longOnSafe = () => { try { return longFlag() !== false; } catch { return true; } };
  const cleanupSoon = (why) => {
    if (cleaning || stopped || halted || child || liveNow || !lastStatus) return;
    // D469 ST3: the storage manager's automatic tidy runs in the same off-air slot, after the recording cleanup (its own
    // flag storage-auto-tidy; it checks live, recording and clip jobs itself). Not on the periodic idle check.
    const tidyNow = typeof tidy === 'function' && why !== 'an idle check';
    const recOn = flagOnSafe();
    // D531: the recordings report is written even while Delete clipped recordings is off (what is not made, and why)
    if (!recOn && !tidyNow) { lastCleanAt = now(); setImmediate(reportNow); return; }
    cleaning = true; lastCleanAt = now();
    const runTidy = () => (tidyNow ? Promise.resolve().then(() => tidy(why)).catch((e) => log(`clips: storage tidy failed (${String(e?.code ?? e?.message ?? 'error').slice(0, 60)}); nothing more removed`)) : null);
    if (!recOn) { setImmediate(() => { reportNow(); Promise.resolve(runTidy()).finally(() => { cleaning = false; }); }); return; }
    setImmediate(() => {
      const folder = typeof recordingsFolder === 'function' ? recordingsFolder() : recordingsFolder;
      Promise.resolve(cleanupImpl({ dataDir, folder, flagOn: flagOnSafe(), status: lastStatus, state: { running: current, queued: [...queue], asks: [...asks] }, nowMs: now(), log, writeTask: writeTaskFile, clipperBusy: watching, longOn: longOnSafe(),
        // Codex round 1: read again right before each file's delete (a stream, recording or clip job that starts stops the batch).
        recheck: () => ({ status: lastStatus, state: { running: current, queued: [...queue], asks: [...asks] } }) }))
        .then((r) => { if (r?.deleted?.length) log(`clips: recording cleanup after ${why}: ${r.deleted.length} file(s) deleted`); return r; })
        .catch((e) => { log(`clips: recording cleanup failed (${String(e?.code ?? e?.message ?? 'error').slice(0, 60)}); recordings kept`); return null; })
        // D531: the recordings report, its task bar notice and the health check, after every pass that could look
        .then((r) => { if (r?.refused !== 'live-or-recording' && r?.refused !== 'state-unknown') reportNow(); })
        .then(runTidy)
        .finally(() => { cleaning = false; });
    });
  };
  // D531: report + notice + health check (recordings-report.mjs). Never while a recording is written (its file grows).
  const reportNow = () => {
    if (recNow || liveNow) return;
    let st = null; try { st = readSettings(dataDir).clips; } catch { st = null; }
    try { refreshReport({ dataDir, folder: recFolder(), nowMs: now(), state: { running: current, queued: [...queue], asks: [...asks] }, longOn: longOnSafe(), settings: st, flagOn: flagOnSafe(), writeTask: writeTaskFile, removeTask: removeTaskFile, log }); } catch { /* next pass */ }
  };
  // D531: the try records of one recording's automatic tries (clip-retries.json / long-retries.json): due by retryDue
  // (a growing wait until 3 days after the recording ended; a deterministic failure once per clip maker version)
  const failedDeterministic = (name, types) => types.some((type) => { const f = readFailures(dataDir)[failureKey({ type, name })]; return f?.fp?.ver === makerVer(); });
  const askedFor = (h) => asks.some((a) => samePath(a.h, h));
  // D503 long video retry: on the idle cadence, off air, nothing running or queued, the long video switched on (an
  // unreadable flag: no retry), each recording whose long video was not made (cleanupPlan: long-video-not-made, its clip
  // jobs done, its H file still there) is queued again at the lowest priority. D531: a passing cause is tried again with
  // a growing wait until 3 days after the recording ended, a deterministic one once per clip maker version (before: at
  // most LONG_AUTO_TRIES times per clip maker version). The D502 failure fingerprint, safe path and watchdog apply as to
  // any automatic start.
  let lastLongAt = null;
  const longRetrySweep = () => {
    // D531: an unanswered "make clips?" question no longer stops every other recording's retries (it kept 4 recordings)
    if (stopped || halted || child || current || launching || queue.length || liveNow || recNow || airNow) return;
    if (now() - createdAt < resumeHoldMs) return;
    let on = false; try { on = longFlag() === true; } catch { on = false; }
    if (!on || (lastLongAt !== null && now() - lastLongAt < CLEANUP_EVERY_MS)) return;
    lastLongAt = now();
    let plan = [];
    try { plan = cleanupPlan({ dataDir, folder: recFolder(), state: { running: current, queued: [...queue], asks: [...asks] }, longOn: true, nowMs: now() }); } catch { return; }
    const tries = readLongRetries(dataDir); const ver = makerVer();
    for (const p of plan) {
      if (p.reason !== 'long-video-not-made' || !p.job?.name || !existsSync(p.h) || askedFor(p.h)) continue;
      // D531: transient causes are tried again with a growing wait until the 3 days are over; a deterministic one (or a
      // code bug the failure fingerprint saw) once per clip maker version
      const cls = transientReason(p.detail) || !p.detail ? 'transient' : failureClass(1, p.detail).cls;
      const entry = tries[p.job.name];
      const due = retryDue(entry ? { ...entry, cls: entry.ver === ver && failedDeterministic(p.job.name, ['long']) ? 'deterministic' : entry.cls } : null, { nowMs: now(), deadlineMs: recordingDeadlineMs(p.h), ver });
      if (!due.due) continue;
      const t = entry?.ver === ver ? entry.tries : 0;
      tries[p.job.name] = { ver, tries: t + 1, atMs: now(), cls };
      if (!writeLongRetries(dataDir, tries)) return; // an uncounted try could repeat for ever: none
      add({ type: 'long', kind: p.job.kind ?? 'recording', h: p.h, ...(p.vFile && existsSync(p.vFile) ? { v: p.vFile } : {}), name: p.job.name, autoRetry: true, nextStart: 'run' },
        `trying the long highlights video of ${p.job.name} again by itself (try ${t + 1}${due.why === 'new-version' ? ', new clip maker' : ''}): ${p.detail ?? 'not made'}`);
      return; // one at a time: the next one at the next idle check
    }
  };
  // D530 (user 2026-12-13: "clip the unclipped ones, then delete"; "retry a failed clip job automatically up to 2 times"):
  // on the same idle cadence and under the same gates as the long video retry (off air, no recording, nothing running,
  // queued or asked, after the start-up hold), one whole-recording clip job at the lowest priority (autoRetry) for
  //   1. a recording whose deciding clip job failed (cleanupPlan soft reason job-failed, nothing else keeping it), or
  //   2. a finished recording no clip job ever used (unclippedRecordings: settled, not written, not the pending one),
  //   3. D531: a recording whose reels were not made for a passing cause (a busy lock, a file in use),
  // tried again per recording with a growing wait until 3 days after it ended (D531, clip-reliability.mjs retryDue;
  // before: at most CLIP_AUTO_TRIES times; <dataDir>/clips/clip-retries.json, counted before it is queued: an uncounted
  // try could repeat for ever). Never when clips are off for streams or recordings, never for a recording the user said
  // no to. The D502 failure fingerprint, safe path and watchdog apply as to any automatic start; the recording cleanup
  // then deletes it once its jobs finish well (D531: or keeps and reports it after its 3 days).
  let lastClipSweepAt = null;
  const recFolder = () => { try { const f = typeof recordingsFolder === 'function' ? recordingsFolder() : recordingsFolder; return typeof f === 'string' && f ? f : null; } catch { return null; } };
  const clipRetrySweep = () => {
    if (stopped || halted || child || current || launching || queue.length || liveNow || recNow || airNow) return; // D531: asks never block
    if (now() - createdAt < resumeHoldMs) return;
    if (lastClipSweepAt !== null && now() - lastClipSweepAt < CLEANUP_EVERY_MS) return;
    lastClipSweepAt = now();
    let s; try { s = readSettings(dataDir); } catch { return; }
    if (s.clips.live === 'off' || s.clips.recording === 'off') return;
    const folder = recFolder(); if (!folder || !existsSync(folder)) return;
    const tries = readClipRetries(dataDir);
    const lower = (n) => String(n).toLowerCase();
    const triesFor = (n) => { const t = tries[lower(n)]?.tries; return Number.isInteger(t) && t > 0 ? t : 0; };
    // D531: due by retryDue (a growing wait until 3 days after the recording ended; a new clip maker version always
    // gets one more try; a code bug or bad arguments seen with this version wait for the next version)
    const ver = makerVer();
    const due = (name, h) => {
      const e = tries[lower(name)];
      const det = failedDeterministic(name, ['full', 'review']);
      return retryDue(e ? { ...e, ver: e.ver ?? null, cls: det && (!e.ver || e.ver === ver) ? 'deterministic' : 'transient' } : null, { nowMs: now(), deadlineMs: recordingDeadlineMs(h), ver }).due;
    };
    const cands = [];
    try {
      for (const p of cleanupPlan({ dataDir, folder, state: { running: current, queued: [...queue], asks: [...asks] }, longOn: longOnSafe(), nowMs: now(), clipTries: tries })) {
        if (p.hard || !existsSync(p.h) || askedFor(p.h)) continue;
        // a failed clip job, or reels not made for a passing cause (a busy lock, a file in use: 2026-11-29)
        const reelsAgain = p.soft === 'reels-not-made' && transientReason(p.softDetail);
        if (p.soft !== 'job-failed' && !reelsAgain) continue;
        if (!due(p.name, p.h)) continue;
        cands.push({ why: reelsAgain ? 'reels' : 'failed', h: p.h, v: p.vFile && existsSync(p.vFile) ? p.vFile : null, name: p.name, kind: p.job?.kind === 'live' ? 'live' : 'recording', tries: p.tries ?? triesFor(p.name) });
      }
    } catch { /* none from the plan this time */ }
    try {
      const marker = pendingMarker(dataDir);
      const bf = planBackfill({ dataDir, folder, nowMs: now(), clipperBusy: watching, longOn: longOnSafe() });
      for (const u of marker.all ? [] : unclippedRecordings({ verdicts: bf.verdicts })) {
        const lk = (p) => (p ? path.resolve(p).toLowerCase() : null);
        if (marker.keys.has(lk(u.h)) || (u.v && marker.keys.has(lk(u.v)))) continue; // the pending one gets its job at start
        if (tries[lower(u.name)]?.declined === true || askedFor(u.h) || !due(u.name, u.h)) continue;
        cands.push({ why: 'unclipped', h: u.h, v: u.v, name: u.name, kind: 'recording', tries: triesFor(u.name) });
      }
    } catch { /* none this time */ }
    const c = cands[0]; if (!c) return;
    const t0 = tries[lower(c.name)];
    const n = t0?.ver && t0.ver !== ver ? 1 : c.tries + 1; // a new clip maker counts its tries from 1
    tries[lower(c.name)] = { tries: n, atMs: now(), why: c.why, ver };
    if (!writeClipRetries(dataDir, tries)) return; // an uncounted try could repeat for ever: none
    add({ type: 'full', kind: c.kind, h: c.h, ...(c.v ? { v: c.v } : {}), name: c.name, until: iso(now()), autoRetry: true, nextStart: 'run' },
      c.why === 'failed' ? `making clips from ${c.name} again by itself (try ${n}): its last clip job did not finish well`
        : c.why === 'reels' ? `making clips from ${c.name} again by itself (try ${n}): its reels were not made for a passing cause`
          : `making clips from ${c.name} by itself (try ${n}): no clip job had used this recording`);
  };
  // Stop the tasks only (the tray's Stop all while a stream or recording runs, so the studio and host stay): the clip
  // job's whole tree ends now, the queue is kept for the next start (as when Ujwalam closes), each task says so, and
  // nothing new starts in this session. A request older than this launcher is a leftover and is dropped.
  const readStop = () => {
    let r = null;
    try { r = JSON.parse(readFileSync(stopFile, 'utf8')); } catch { return; }
    try { rmSync(stopFile, { force: true }); } catch { /* read again next tick */ }
    if (halted || !(Number(r?.atMs) >= createdAt)) return;
    halted = true; stopped = true;
    if (child) killTreeFn(child);
    for (const j of queue) writeTaskFile(dataDir, finishRow(j, false, 'Stopped by you; it runs again at the next start')); // the queue is kept
    log(`clips: stopped by you (${queue.length} job(s) run again at the next start)`);
    postChain?.stopTasks?.();
  };
  // D442: per-task controls from the task manager (<dataDir>/clips/control/<task id>.json, written by the UI server).
  // stop: the job's whole tree ends now (or a waiting job leaves the queue); it does not run again.
  // pause: a waiting job is paused at once; the running one at its next safe point (isSafePoint). A job with no safe
  // point (pauseInfo) is not paused. resume: a paused or waiting-for-you job may run again (never while live or
  // recording: held()). next: its next-start choice (run | ask | notify), kept in status.json.
  // Codex review: the requests are applied in order, the state they ask for is committed to status.json, and only then
  // are their files removed and the running child signalled (a close in between keeps the intent: stopReq, pauseAt).
  // A request whose job has gone (or from an earlier launcher) is dropped. A resume clears a pause still in flight.
  const seenLogs = new Set(); // a dropped request is logged once, not on every tick
  const logOnce = (k, msg) => { if (seenLogs.has(k)) return; seenLogs.add(k); log(msg); };
  const readControls = () => {
    const listed = listTaskControls(dataDir, (nm) => logOnce(`bad:${nm}`, `clips: control file ${nm} is not a valid request; removed`)); const reqs = listed.reqs;
    // Codex rounds 3-4: a job keeps an applied request's key while its file is there (a delete that failed); it drops
    // it only once a good listing shows the file gone (a listing that failed keeps every key)
    if (listed.ok) for (const q of queue) if (Array.isArray(q.applied)) { q.applied = q.applied.filter((k) => listed.keys.has(k)); if (!q.applied.length) delete q.applied; }
    if (!reqs.length) return;
    // Codex round 2: staged: on a failed status commit every change is undone (nothing starts, nothing is signalled)
    const snap = queue.map((j) => [j, { ...j }]); const qSnap = [...queue];
    let kill = false; const fLen = finished.length;
    for (const r of reqs) {
      const j = queue.find((q) => taskId(q) === r.id);
      if (!j) { log(`clips: task ${r.id}: ${r.op} ignored (it is not waiting or running)`); continue; }
      // Codex round 2: a request from before this launcher counts for a job carried over (it was asked for that job and
      // the close came first); for a job of this session it is a leftover. One applied already (its key) is skipped.
      if (!(r.atMs >= createdAt) && !j.resumed) { logOnce(`stale:${r.key ?? r.id}`, `clips: task ${r.id}: ${r.op} from an earlier launcher ignored`); continue; }
      if (r.key && (j.applied ?? []).includes(r.key)) continue;
      if (r.key) j.applied = [...(j.applied ?? []), r.key];
      if (halted && r.op !== 'next') continue; // Stop all: nothing more runs in this session
      if (r.op === 'next') { j.nextStart = r.nextStart; j.nextStartChosen = true; }
      else if (r.op === 'front') {
        // D502 Part 2 "Do this next": moves a waiting job to the front of the queue, behind the running job; never stops a running job.
        if (j !== current) {
          const i = queue.indexOf(j);
          if (i >= 0) { queue.splice(i, 1); const at = current && child && queue.includes(current) ? queue.indexOf(current) + 1 : 0; queue.splice(at, 0, j); }
        }
      } else if (r.op === 'stop') {
        if (j === current && child) { j.stopReq = true; kill = true; } else {
          queue.splice(queue.indexOf(j), 1);
          finishTask(j, false, 'Stopped by you'); // published with the commit below
        }
      } else if (r.op === 'pause') {
        if (!pauseInfo(j).pausable) { log(`clips: ${j.name} cannot be paused: ${pauseInfo(j).reason}`); continue; }
        if (j === current && child) { j.pauseAt = true; j.pauseAskedAt = now(); } else j.paused = true; // D502 review 6: when it was asked
      } else if (r.op === 'resume') {
        delete j.paused; delete j.awaitStart; delete j.pauseAt; delete j.heldNote; j.starts = 0; j.userStarted = true;
      }
      log(`clips: ${j.name}: ${r.op}${r.op === 'next' ? ` ${r.nextStart}` : ''} (asked by you)`);
    }
    if (!write()) {
      // not committed: undone; the requests stay and are applied again once the status can be saved
      for (const [j, was] of snap) { for (const k of Object.keys(j)) delete j[k]; Object.assign(j, was); }
      queue.splice(0, queue.length, ...qSnap);
      finished.length = fLen;
      logOnce(`write:${reqs.map((q) => q.key ?? q.id).join(',')}`, `clips: ${reqs.length} task request(s) not applied: the status could not be saved; tried again next tick`);
      return;
    }
    ackTaskControls(reqs);
    if (kill && child && current?.stopReq) killTreeFn(child);
  };
  // Codex review: the one place a job is picked: Stop all and the task controls are applied first, then a job starts
  // (start() itself refuses on a stale or live status).
  // A job whose options file could not be written is tried again here, every tick, until it is (then the task stops saying "Applying...").
  const retryOptions = () => { if (current && child && current.optsDirty) { writeOptions(current); if (!current.optsDirty && writeOk) writeTasks(); } };
  const dispatch = () => { readStop(); readControls(); retryOptions(); start(); };
  // BD7b (D420): a retake asked in the studio (beatdrop-review.mjs writes <dataDir>/clips/retake.json); checked again here.
  const readRetake = () => {
    let r = null;
    const f = path.join(stateDir, RETAKE_FILE);
    let raw = null;
    try { raw = readFileSync(f, 'utf8'); } catch { return; } // none waiting
    try { r = JSON.parse(raw); } catch { r = null; } // unreadable: removed below, so it never blocks the next request
    // Codex BD7b: the request file goes only after the job is in status.json (the review route, another process,
    // reads either one as busy), so the card never sees a gap and says the take is done. A file that could not be
    // removed is read again next tick: it was taken already, so it is not queued twice.
    const key = r !== null ? JSON.stringify([r.run, r.op, r.piece, r.atMs]) : null; // the whole request, not its time alone (Codex)
    try { if (key !== null && key !== lastRetake) { lastRetake = key; takeRetake(r); } } finally { try { rmSync(f, { force: true }); } catch { /* read again next tick */ } }
  };
  let lastRetake = null;
  const takeRetake = (r) => {
    if (halted || !beatdropOnSafe() || !(Number(r?.atMs) >= createdAt)) return;
    const runs = knownRuns(dataDir);
    let pieces = 0;
    try { pieces = pieceBlocks(JSON.parse(readFileSync(path.join(runsDir(dataDir), String(r?.run), 'beatdrop', 'clips', 'B1', 'beatdrop-plan.json'), 'utf8'))).blocks.length; } catch { pieces = 0; }
    const { atMs: _at, ...req } = r ?? {}; // atMs is the queue's own field, not part of the request (Codex BD7b P1)
    if (retakeProblems(req, { runs, pieces }).length) { log('clips: a BeatDrop retake request was not valid; ignored'); return; }
    const src = sourceOf(dataDir, r.run);
    if (!src || !existsSync(src.h)) { log(`clips: BeatDrop retake of ${r.run}: the recording is gone; not made`); return; }
    if (queue.some((q) => q.type === 'beatdrop' && q.name === r.run)) return;
    add({ type: 'beatdrop', step: 'retake', kind: 'recording', h: src.h, v: src.v ?? undefined, name: r.run, retake: r.op, ...(r.op === 'swap' ? { piece: r.piece } : {}) }, `BeatDrop retake (${r.op}) of ${r.run}`);
    write();
  };
  // 2026-11-27 Make clips again: requests from the UI server (<dataDir>/clips/make/*.json): a stopped or failed task by its id,
  // or a recording by its name. The same queue as every other job (needsIdle and outputsOnAir decide when it starts); one
  // for the same name and type already queued or running is not added twice. The request file goes once the job is queued.
  const readMake = () => {
    for (const r of takeMakeRequests(dataDir)) {
      const drop = (why) => { if (why) log(`clips: make clips again: ${why}`); ackMakeRequest(r); };
      if (now() - r.atMs > REQUEST_MAX_AGE_MS) { drop('a request from long ago was ignored'); continue; }
      let job = null; let problem = null;
      if (r.op === 'again') {
        const got = jobFromAgain(readAgain(dataDir, r.id));
        job = got.job ?? null; problem = got.problem ?? null;
      } else if (r.op === 'retry') {
        // D531 Try again on a report line: the missing part's job, and the automatic tries start again
        const got = jobFromReport(r.name);
        job = got.job; problem = got.problem;
      } else {
        const folder = typeof recordingsFolder === 'function' ? recordingsFolder() : recordingsFolder;
        const item = listRecordings({ folder, dataDir, limit: 200 }).find((x) => x.name === r.name);
        job = item ? jobFromRecording(item, { nowMs: now() }) : null; problem = job ? null : 'that recording is not in the recordings folder, or it already has finished clips';
      }
      if (!job) { drop(problem); continue; }
      if (queue.some((q) => q.name === job.name && q.type === job.type)) { drop(`${job.name} is already queued`); if (r.op === 'again') { removeAgain(dataDir, r.id); removeTaskFile(dataDir, r.id); } continue; }
      add(job, `${job.type === 'long' ? 'making the long highlights video again' : 'making clips again'} from ${job.name} (you asked)`);
      if (r.op === 'retry') asks = asks.filter((a) => !samePath(a.h, job.h)); // D531: Try again answers its "make clips?" too
      if (r.op === 'again') { removeAgain(dataDir, r.id); removeTaskFile(dataDir, r.id); }
      write();
      ackMakeRequest(r);
    }
  };
  // D531: the job of a recordings report line (Try again): only the long video missing = its long video job; anything
  // else = a whole-recording clip job. The automatic try counts and failure fingerprints of that recording are cleared.
  const jobFromReport = (name) => {
    const line = (readRecordingsReport(dataDir)?.lines ?? []).find((l) => typeof l?.name === 'string' && l.name.toLowerCase() === String(name).toLowerCase());
    const folder = recFolder();
    if (!line || !folder) return { job: null, problem: 'that recording is not in the report any more' };
    const h = path.join(folder, line.files?.[0]?.name ?? '');
    if (!line.files?.length || path.dirname(h) !== path.resolve(folder) || !existsSync(h)) return { job: null, problem: 'that recording is not in the recordings folder' };
    const vf = path.join(folder, vNameOf(line.files[0].name));
    const v = !samePath(vf, h) && existsSync(vf) ? vf : null;
    const run = typeof line.run === 'string' && /^[^\\/:*?"<>|]{1,200}$/.test(line.run) ? line.run : line.name;
    const t = readClipRetries(dataDir); delete t[String(line.name).toLowerCase()]; writeClipRetries(dataDir, t);
    const lt = readLongRetries(dataDir); if (lt[run]) { delete lt[run]; writeLongRetries(dataDir, lt); }
    for (const type of ['full', 'review', 'long']) clearFailure(dataDir, { type, name: run });
    const longOnly = Array.isArray(line.notMade) && line.notMade.length === 1 && line.notMade[0] === 'long video';
    return { job: longOnly ? { type: 'long', kind: 'recording', h, ...(v ? { v } : {}), name: run, userStarted: true, nextStart: 'run' }
      : { type: 'full', kind: 'recording', h, ...(v ? { v } : {}), name: line.name, until: iso(now()), userStarted: true, nextStart: 'run' }, problem: null };
  };
  const readAnswer = (s) => {
    let a = null;
    try { a = JSON.parse(readFileSync(answerFile, 'utf8')); } catch { return; }
    try { rmSync(answerFile, { force: true }); } catch { /* read again next tick */ }
    const ask = asks.find((x) => x.id === a?.id);
    if (!ask) return;
    asks = asks.filter((x) => x !== ask);
    if (a.make === true) add({ ...pickJob(ask), ...(a.look && typeof a.look === 'object' && !Array.isArray(a.look) ? { look: a.look } : {}) },`making clips from ${ask.name} (you said yes)`);
    else {
      log(`clips: not making clips from ${ask.name} (you said no)`);
      // D530: the first-clip-job sweep never makes clips the user said no to
      const t = readClipRetries(dataDir); t[String(ask.name).toLowerCase()] = { ...(t[String(ask.name).toLowerCase()] ?? {}), declined: true, atMs: now() }; writeClipRetries(dataDir, t);
    }
    if (a.remember === true) {
      const mode = a.make === true ? 'after' : 'off';
      writeSettings(dataDir, { clips: { ...s.clips, [ask.kind]: mode } });
      log(`clips: from now on ${ask.kind === 'live' ? 'streams' : 'recordings'}: ${mode}`);
    }
    write();
  };

  return {
    /** status: one outputs.status answer; atMs: when the host gave it (default now). */
    feed(status, atMs = now()) {
      const t = now(); const s = readSettings(dataDir);
      statusAt = Number.isFinite(atMs) ? atMs : null;
      const live = isLive(status); const rec = isRecording(status);
      liveNow = live; recNow = rec; airNow = outputsOnAir(status);
      // D494 review: a marker from the last session is settled on the first status: the same recording still running
      // (the launcher restarted beside a running host) carries on as deferred; otherwise its clips come now.
      if (bootPending) {
        const bp = bootPending; bootPending = null;
        if (rec && samePath(activeRecording(status)?.h, bp.h)) {
          const since = Date.parse(bp.since ?? '');
          recStart = Number.isFinite(since) ? since : t; recSawLive = true; recDeferred = true; pendingWritten = true;
        } else {
          const known = queue.some((j) => samePath(j.h, bp.h)) || asks.some((a) => samePath(a.h, bp.h)) || readJobRecords(dataDir).some((r) => samePath(r.h, bp.h));
          if (!known && existsSync(bp.h) && s.clips.live !== 'off') {
            const name = path.basename(bp.h).replace(/\.[^.]+$/, '');
            const job = { type: 'full', kind: 'live', h: bp.h, v: bp.v && existsSync(bp.v) ? bp.v : null, ...(bp.since ? { since: bp.since } : {}), until: iso(t), name, minutes: null };
            if (s.clips.live === 'ask') { asks.push({ ...job, id: `${name}-${t}` }); log(`clips: the last stream ${name} ended while Ujwalam was closed; asking whether to make clips`); }
            else add({ ...job, resumed: true }, `the last stream ${name} ended while Ujwalam was closed; making clips from its recording`);
          }
          dropPending();
        }
      }
      if (rec && recStart === null) { recStart = t; recSawLive = false; recDeferred = false; }
      if (rec && live) recSawLive = true;
      if (live && liveStart === null) { liveStart = t; liveHadRecording = false; }
      if (live && rec) liveHadRecording = true;
      // D494: kill chains only marked while live and recorded (the worker saves no replay), unless a live feature needs
      // the saves, or clips are off for streams (then nothing would make clips from the recording: the old way stays).
      const saves = savesWanted() || s.clips.live === 'off';
      if (live && rec && !saves) recDeferred = true;
      // D494 review: a clipper paused while live and recorded (lag pause or stream brake) misses kills: the recording
      // gives the clips after the stream too.
      if (live && rec && lcState()?.state === 'paused') recDeferred = true;
      if (rec && recDeferred && !pendingWritten && s.clips.live !== 'off') {
        const a = activeRecording(status);
        if (a) {
          try { mkdirSync(stateDir, { recursive: true }); writeFileSync(pendingFile, JSON.stringify({ h: a.h, v: a.v, since: iso(recStart ?? t), atMs: t })); pendingWritten = true; } catch { /* next tick */ }
        }
      }
      setWorker((live && s.clips.live === 'while') || (rec && !live && s.clips.recording === 'while'), saves);
      // The clipper acts while asked (setWorker) or while its flag is on; it is "watching" only during a stream or
      // recording (that is when moments can be kept).
      const nowWatching = (live || rec) && (workerOn === true || lcState()?.flagOn === true);
      if (nowWatching && !watching) { watchSince = t; savesNow = 0; }
      if (!nowWatching && watching) watchEnded = true;
      watching = nowWatching;
      if (watching || watchEnded) savesNow = countSaves(dataDir, iso(watchSince ?? t));

      // D531: two recordings back to back inside one tick: the earlier one is finished too (recordingRollover)
      const roll = recordingRollover(prev, status);
      const f = finishedRecording(prev, status) ?? roll;
      // D531: the ledger notes the recording written now (H and V, by path and file id) before anything else
      const act = activeRecording(status);
      if (bootLedger) {
        bootLedger = false;
        let changed = false;
        for (const o of ledgerOrphans(ledger, act?.h ?? null)) {
          const e = o.entry;
          if (samePath(e.h, f?.h)) continue; // ended between the last two ticks: handled below
          changed = ledgerDrop(ledger, e.h) || changed;
          if (!o.ok) { log(`clips: a recording noted while it was written is ${o.why === 'file-gone' ? 'gone' : o.why === 'unproven' ? 'not provably the same file' : 'replaced by another file'}; no clip job from the ledger (the unclipped check still sees it) (${path.basename(e.h)})`); continue; }
          const known = queue.some((j) => samePath(j.h, e.h)) || asks.some((a) => samePath(a.h, e.h)) || readJobRecords(dataDir).some((r) => samePath(r.h, e.h));
          if (known) continue;
          const kind = e.sawLive ? 'live' : 'recording'; const mode = s.clips[kind];
          if (mode === 'off') { log(`clips: ${path.basename(e.h)} ended while Ujwalam was closed; clips are off for ${kind === 'live' ? 'streams' : 'recordings'}`); continue; }
          const name = path.basename(e.h).replace(/\.[^.]+$/, '');
          const job = { type: 'full', kind, h: e.h, v: e.v && existsSync(e.v) ? e.v : null, ...(e.since ? { since: e.since } : {}), until: iso(t), name, minutes: null };
          if (mode === 'ask') { asks.push({ ...job, id: `${name}-${t}` }); log(`clips: ${kind} ${name} ended while Ujwalam was closed; asking whether to make clips`); }
          else add({ ...job, resumed: true }, `${kind} ${name} ended while Ujwalam was closed (or its end was not seen); making clips from its recording`);
        }
        if (changed) saveLedger();
      }
      if (act && ledgerSee(ledger, act, { nowMs: t, live, sinceIso: iso(recStart ?? t) })) saveLedger();
      if (f) {
        const kind = recSawLive || live ? 'live' : 'recording';
        const mode = s.clips[kind];
        const name = path.basename(f.h).replace(/\.[^.]+$/, '');
        const minutes = recStart === null ? null : Math.round((t - recStart) / 60000);
        const job = { kind, h: f.h, v: f.v, since: recStart === null ? undefined : iso(recStart), until: iso(t), name, minutes };
        if (mode === 'after') add({ ...job, type: 'full' }, `${kind} ${name} finished; making clips`);
        // D494: kill chains were only marked while live (no replay saves to edit): the clips come from the recording
        else if (mode === 'while' && recDeferred) add({ ...job, type: 'full' }, `${kind} ${name} finished; clip work waited for the end of the stream, making clips from the recording`);
        else if (mode === 'while') add({ ...job, type: 'review' }, `${kind} ${name} finished; editing the moments found into clips`);
        else if (mode === 'ask') { asks.push({ ...job, type: 'full', id: `${name}-${t}` }); log(`clips: ${kind} ${name} finished; asking whether to make clips`); }
        recStart = null; recSawLive = false; recDeferred = false;
        dropPending(); // D494 review: its job is queued (or asked, or clips are off for it)
        if (roll) { recStart = t; recSawLive = live; } // D531: the next recording already runs
        write();
        if (ledgerDrop(ledger, f.h)) saveLedger(); // D531: only once its job is in status.json
      }
      if (!live && liveStart !== null) {
        // A stream without a recording: only moments found while live can become clips.
        if (!liveHadRecording && !rec && s.clips.live === 'while') add({ type: 'review', kind: 'live', since: iso(liveStart), until: iso(t), name: `live-${stamp(liveStart)}` }, 'stream ended; editing the moments found into clips');
        liveStart = null;
      }
      prev = status; lastStatus = status;
      readAnswer(s);
      readRetake();
      readMake();
      // a stream that started stops the running job first, then the controls and the next job (dispatch)
      if (live && child && current && !current.pausedForLive) { current.pausedForLive = true; killTreeFn(child); } // the whole tree: ffmpeg must not encode while live
      // D406 (Codex P1): the long highlights video also stops (whole tree) when a recording starts; it runs again after.
      // Only that job: the other clip stages keep running beside a plain local recording, as before.
      // D530: so does a job Ujwalam made by itself (autoRetry): it never runs beside a recording.
      if (rec && child && current && (current.type === 'long' || current.type === 'beatdrop' || current.autoRetry === true) && !current.pausedForLive) { current.pausedForLive = true; killTreeFn(child); }
      dispatch();
      watchdogTick(); // D502: a measured step with no progress past its limit is ended and run again on the safe path
      if (!live && !rec && (lastCleanAt === null || now() - lastCleanAt >= CLEANUP_EVERY_MS)) cleanupSoon(lastCleanAt === null ? 'start-up' : 'an idle check');
      if (!live && !rec) { const before = queue.length; longRetrySweep(); if (queue.length === before) clipRetrySweep(); if (queue.length > before) { write(); dispatch(); } } // D503, D530
      if (postChain) void Promise.resolve(postChain.tick(status)).catch(() => {}); // retries of queued uploads; the chain itself refuses while a stream is live
      write();
    },
    stop() {
      // D502 review 5: closing Ujwalam is not a crash: the running job's start is not counted
      if (current) { current.starts = Math.max(0, (current.starts ?? 1) - 1); try { write(); } catch { /* the next start counts it */ } }
      stopped = true; if (child) killTreeFn(child); try { writeFileSync(workerFile, JSON.stringify({ on: false, atMs: now() })); } catch { /* gone */ } },
    state: () => ({ running: current, queued: [...queue], asks: [...asks], last }),
    /** The running clip job's process (tests, and the launcher's stray check), or null. */
    child: () => child,
  };
}
