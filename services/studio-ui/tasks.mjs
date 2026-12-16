// SPDX-License-Identifier: GPL-3.0-or-later
// What the software is doing, in plain words, for the studio window's task bar (it only informs; it never blocks).
// A task: { id, title, kind, state: running|done|failed|waiting, done, total (null = unknown), stage, note,
// startedAt, updatedAt, stages?, stageText?, unit?, activeAt?, progressAt? } plus, in list(), progress (0..1 | null),
// elapsedMs and etaMs (null = unknown; D311 proposed), silentMs, stalled, stallAfterMs and step (2026-11-10). Two sources: files <dataDir>/tasks/<id>.json written by launcher-side jobs (writeTaskFile,
// atomic), and in-memory tasks of the UI server for its own long actions (createTasks().track). Finished or silent
// tasks are dropped after PRUNE_MS. Text only: no chat text, no viewer names, no paths beyond the clips folder.

import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const TASK_STATES = Object.freeze(['running', 'done', 'failed', 'waiting']);
export const PRUNE_MS = 10 * 60_000;
export const MAX_TASKS = 40;
const ID = /^[A-Za-z0-9._-]{1,80}$/;
const FINISHED = new Set(['done', 'failed']);

const cut = (v, n) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f]/g, ' ').slice(0, n) : null);
const int = (v) => (Number.isFinite(v) && v >= 0 ? Math.floor(v) : null);

// ---- task manager, job side (D442, 2026-11-24) ----
// Every task has a category (the window filters by it). A writer may name it; otherwise it follows the task's kind.
export const TASK_CATEGORIES = Object.freeze(['clips', 'reels', 'long-video', 'posting', 'learning', 'downloads', 'maintenance']);
const KIND_CATEGORY = { clips: 'clips', 'live-clips': 'clips', beatdrop: 'reels', reels: 'reels', montage: 'reels', long: 'long-video',
  upload: 'posting', posting: 'posting', train: 'learning', learning: 'learning', download: 'downloads', downloads: 'downloads' };
export const categoryOf = (t) => (TASK_CATEGORIES.includes(t?.category) ? t.category : KIND_CATEGORY[t?.kind] ?? 'maintenance');
// What a task that did not finish does at the next start: run it, ask the user, or only say so. Default: run (user
// 2026-12-06, D502: unfinished jobs resume by themselves off air, keeping finished work; only Stop, Pause or an own
// "ask"/"notify" choice holds them). Before (2026-11-24) the default was notify, so every carried-over job sat idle.
export const NEXT_START = Object.freeze(['run', 'ask', 'notify']);
export const DEFAULT_NEXT_START = 'run';
// The per-task controls a writer offers (the UI server refuses any other): stop, pause, resume, next (change nextStart),
// front ("Do this next": moves a waiting clip job to the front of the queue without interrupting a running job; D502 Part 2).
export const TASK_CONTROLS = Object.freeze(['stop', 'pause', 'resume', 'next', 'front']);
export const LOG_TAIL_LINES = 8;
const LOG_LINE_MAX = 160;
// D442 log tail (Codex review: the deny-list leaked): an ALLOWLIST. The task shows only typed events the job emits,
// turned into fixed text here: progress (stage, done, total), a safe point, the parts it runs (from its own list)
// and how it ended (known codes, fixed plain-language text). Raw tool output never leaves the launcher: it stays in
// the job's local log file only.
// Codex round 2: a stage is shown only when it is one of the known values, as fixed text (anything else: dropped).
export const LOG_STAGE_TEXT = Object.freeze({
  detect: 'Reading the game screen', candidates: 'Finding the moments', gate: 'Sorting by match', render: 'Making clip videos',
  review: 'Making clips from live saves', validate: 'Checking the clips', publish: 'Saving to your clips folder',
  montage: 'Making the montage', long: 'Making the long video', train: 'Checking the game pack',
});
const PART_NAMES = Object.freeze(['Clip maker (Python)', 'Screen reader (OCR)', 'Video tools (ffmpeg)']);
export const END_TEXT = Object.freeze({
  done: 'Finished', failed: 'Stopped with an error; the full log is on this computer', stopped: 'Stopped by you',
  paused: 'Paused by you', 'paused-live': 'Paused while the stream runs', 'paused-rec': 'Paused while recording',
  'not-started': 'Could not start; it tries again shortly',
});
export const LOG_EVENT_VERSION = 1;
const n = (v) => (Number.isSafeInteger(v) && v >= 0 && v <= 1e6 ? v : null);
const stageText = (s) => (typeof s === 'string' && Object.hasOwn(LOG_STAGE_TEXT, s) ? LOG_STAGE_TEXT[s] : null);
/** A clean, versioned log event { v, type, ... } with known values only, or null. */
export function cleanLogEvent(ev) {
  if (!ev || typeof ev !== 'object' || ev.v !== LOG_EVENT_VERSION) return null;
  if ((ev.type === 'progress' || ev.type === 'safepoint') && stageText(ev.stage)) {
    return { v: LOG_EVENT_VERSION, type: ev.type, stage: ev.stage, done: n(ev.done), ...(ev.type === 'progress' ? { total: n(ev.total) || null } : {}) };
  }
  if (ev.type === 'part' && PART_NAMES.includes(ev.name)) return { v: LOG_EVENT_VERSION, type: 'part', name: ev.name };
  if (ev.type === 'end' && typeof ev.code === 'string' && Object.hasOwn(END_TEXT, ev.code)) return { v: LOG_EVENT_VERSION, type: 'end', code: ev.code };
  return null;
}
/** The fixed text of one allowed event, or null (not shown). */
export function logEventText(ev) {
  const e = cleanLogEvent(ev && typeof ev === 'object' ? { v: LOG_EVENT_VERSION, ...ev } : ev);
  if (!e) return null;
  if (e.type === 'progress') return `${stageText(e.stage)}${e.done === null ? '' : `: ${e.done}${e.total ? ` of ${e.total}` : ''}`}`;
  if (e.type === 'safepoint') return `Safe point: ${stageText(e.stage)}${e.done === null ? '' : ` ${e.done}`}`;
  if (e.type === 'part') return `Running: ${e.name}`;
  return END_TEXT[e.code];
}
/** Adds an allowed event to a job's event list (at most LOG_TAIL_LINES); a repeat of the last one's text is skipped. */
export function pushLogEvent(events, ev) {
  const e = cleanLogEvent({ ...ev, v: LOG_EVENT_VERSION });
  if (!e) return events;
  if (events.length && logEventText(events.at(-1)) === logEventText(e)) return events;
  events.push(e);
  while (events.length > LOG_TAIL_LINES) events.shift();
  return events;
}
// Task files keep the structured events (logEvents); the text tail (logTail) is made from them on every read. A plain
// string tail (older files) is dropped, never shown.
/** D532: a task's work clock from untrusted input, or null: { atMs, ms (work time at atMs), held, startMs, aliveMs,
 *  progressMs, stageMs (work times of the run's start, its last sign of life, its last new work, the stage's start),
 *  typicalMs (the stage's usual work time) }. */
function cleanWork(w) {
  if (!w || typeof w !== 'object' || int(w.atMs) === null || int(w.ms) === null) return null;
  return { atMs: int(w.atMs), ms: int(w.ms), held: w.held === true, startMs: int(w.startMs), aliveMs: int(w.aliveMs),
    progressMs: int(w.progressMs), stageMs: int(w.stageMs), typicalMs: int(w.typicalMs) };
}
const cleanEvents = (evs) => (Array.isArray(evs) ? evs.map(cleanLogEvent).filter(Boolean).slice(-LOG_TAIL_LINES) : []);
/** A clean task from untrusted input (a file or a caller), or null. */
export function cleanTask(t, id = t?.id) {
  if (!t || typeof t !== 'object' || typeof id !== 'string' || !ID.test(id)) return null;
  const state = TASK_STATES.includes(t.state) ? t.state : null;
  const title = cut(t.title, 120);
  if (!state || !title) return null;
  const total = int(t.total);
  let done = int(t.done);
  if (done !== null && total !== null && done > total) done = total;
  // Panel detail (2026-11-10): the job's known stages in order, the current stage in plain words, what is counted
  // (frame, clip, MB), when it began working (activeAt; startedAt may be when it was queued) and when its last progress
  // line came (progressAt; null = none yet). Optional: older writers leave them out.
  const stages = Array.isArray(t.stages) ? t.stages.slice(0, 8).map((s) => cut(s, 24)).filter(Boolean) : [];
  return { id, title, kind: cut(t.kind, 24) ?? 'task', state, done, total: total === 0 ? null : total, stage: cut(t.stage, 24),
    note: cut(t.note, 160), startedAt: int(t.startedAt), updatedAt: int(t.updatedAt),
    stages: stages.length ? stages : null, stageText: cut(t.stageText, 60), unit: cut(t.unit, 16), activeAt: int(t.activeAt), progressAt: int(t.progressAt),
    measured: t.measured === false ? false : null, // false = this stage reports no progress while it works
    ...(int(t.queuePos) !== null ? { queuePos: int(t.queuePos) } : {}), // D502 Part 2: waiting queue order for "Do this next"
    // D532: the job's work clock (record-clips.mjs workFields) and, while held, the state words shown instead of "Running"
    ...(cleanWork(t.work) ? { work: cleanWork(t.work) } : {}),
    ...(state === 'running' && cut(t.heldText, 60) ? { heldText: cut(t.heldText, 60) } : {}),
    ...(cut(t.heldFor, 160) ? { heldFor: cut(t.heldFor, 160) } : {}), // "Held 38 min while a full-screen app ran"
    // D502: the process that writes this task (pid + when it started); a reader marks the task ended when it is gone
    ...(Number.isInteger(t.owner?.pid) && t.owner.pid > 0 ? { owner: { pid: t.owner.pid, startMs: int(t.owner.startMs) } } : {}),
    ...controlFields(t) };
}

/** D442 fields of a clean task: category, the controls offered, pause (pausable + plain reason when not, paused,
 *  pausing = asked, waits for the next safe point), nextStart (null = not an unfinished job), question (nextStart "ask":
 *  the task waits for the user's answer), parts running (plain names) and a bounded, sanitised log tail. */
const AGAIN_TEXTS = ['Make clips again', 'Make long video again', 'Make BeatDrop again'];
function controlFields(t) {
  const controls = Array.isArray(t.controls) ? TASK_CONTROLS.filter((c) => t.controls.includes(c)) : [];
  const pausable = t.pausable === true;
  return {
    category: categoryOf(t), controls,
    pausable, pauseReason: pausable ? null : cut(t.pauseReason, 120),
    paused: t.paused === true, pausing: t.pausing === true,
    again: t.again === true && t.state === 'failed', // 2026-11-27: stopped or failed clip task: "Make clips again" (clips-again.mjs)
    // D503: the button's words (a long video: "Make long video again"); only the known texts pass
    againText: t.again === true && t.state === 'failed' && AGAIN_TEXTS.includes(t.againText) ? t.againText : null,
    heldOnAir: t.heldOnAir === true, // 2026-11-26: stopped for the stream or recording; carries on by itself after
    nextStart: NEXT_START.includes(t.nextStart) ? t.nextStart : null,
    question: cut(t.question, 160),
    parts: Array.isArray(t.parts) ? t.parts.slice(0, 6).map((p) => cut(p, 40)).filter(Boolean) : [],
    logEvents: cleanEvents(t.logEvents),
    logTail: cleanEvents(t.logEvents).map(logEventText),
  };
}

export const tasksDir = (dataDir) => path.join(dataDir, 'tasks');

/** Atomic write of one task file (best effort: the task bar must never break the job). */
export function writeTaskFile(dataDir, task) {
  const c = cleanTask(task);
  if (!c) return false;
  try {
    const dir = tasksDir(dataDir);
    mkdirSync(dir, { recursive: true });
    const f = path.join(dir, `${c.id}.json`);
    writeFileSync(`${f}.tmp`, JSON.stringify(c));
    renameSync(`${f}.tmp`, f);
    return true;
  } catch { return false; }
}

// D442 per-task control requests, UI server -> launcher (another process): one file per request,
// <dataDir>/clips/control/<id>~<atMs>-<seq>.json { op, nextStart?, atMs }, written atomically. The launcher
// (record-clips.mjs) reads and removes them on its status tick and applies them in the order they were asked
// (atMs, then seq), so pause then resume or next then stop all count; a request older than the launcher is dropped.
let controlSeq = 0;
export const controlDir = (dataDir) => path.join(dataDir, 'clips', 'control');

/** A clean control request or null: { op, nextStart (op 'next'), atMs }. */
export function cleanControl(r) {
  if (!r || typeof r !== 'object' || !TASK_CONTROLS.includes(r.op) || !Number.isFinite(r.atMs)) return null;
  if (r.op === 'next' && !NEXT_START.includes(r.nextStart)) return null;
  return { op: r.op, ...(r.op === 'next' ? { nextStart: r.nextStart } : {}), atMs: Math.floor(r.atMs) };
}

export function writeTaskControl(dataDir, id, req) {
  const c = cleanControl(req);
  if (typeof id !== 'string' || !ID.test(id) || !c) return false;
  const dir = controlDir(dataDir);
  mkdirSync(dir, { recursive: true });
  // Codex round 2: a random part makes each request's key unique (a UI server restart starts its seq again)
  const f = path.join(dir, `${id}~${c.atMs}-${String(controlSeq++).padStart(6, '0')}-${randomBytes(3).toString('hex')}.json`);
  writeFileSync(`${f}.tmp`, JSON.stringify(c));
  renameSync(`${f}.tmp`, f);
  return true;
}

/** Reads the waiting control requests without removing them: [{ id, op, nextStart?, atMs, file }], in the order they
 *  were asked. Codex review: the reader removes a request (ackTaskControls) only after its effect is committed to
 *  status.json, so a close in between applies it again at the next start. Unreadable files are removed. */
export function peekTaskControls(dataDir) { return listTaskControls(dataDir).reqs; }
/** Codex round 4: the requests plus whether the folder could be listed (ok) and the keys of every request file
 *  there (keys), so a reader forgets an applied key only once a good listing shows its file gone. No folder: ok. */
export function listTaskControls(dataDir, onBad = null) {
  const dir = controlDir(dataDir);
  let names;
  try { names = readdirSync(dir); } catch (e) { return { ok: e?.code === 'ENOENT', keys: new Set(), reqs: [] }; }
  const keys = new Set();
  for (const nm of names) { const k = /^[A-Za-z0-9._-]{1,80}~(.+)\.json$/.exec(nm); if (k) keys.add(k[1]); }
  const out = [];
  for (const nm of names) {
    if (!nm.endsWith('.json')) continue;
    const m = /^([A-Za-z0-9._-]{1,80})~(\d{1,16})-(\d{1,9})(?:-[0-9a-f]{6})?\.json$/.exec(nm);
    const f = path.join(dir, nm);
    let c = null;
    try { c = cleanControl(JSON.parse(readFileSync(f, 'utf8'))); } catch { c = null; }
    if (c && m) out.push({ id: m[1], ...c, seq: Number(m[3]), key: nm.slice(0, -5).slice(m[1].length + 1), file: f });
    else { try { onBad?.(nm); } catch { /* a logger never stops the read */ } try { rmSync(f, { force: true }); } catch { /* next tick */ } }
  }
  return { ok: true, keys, reqs: out.sort((a, b) => a.atMs - b.atMs || a.seq - b.seq).map(({ seq: _s, ...r }) => r) };
}
/** Removes applied requests (their files). */
export function ackTaskControls(reqs) {
  for (const r of reqs) try { rmSync(r.file, { force: true }); } catch { /* read again next tick; the reader skips a request it applied (its key) */ }
}
/** Reads and removes the waiting requests at once (no state to commit in between). */
export function takeTaskControls(dataDir) {
  const reqs = peekTaskControls(dataDir);
  ackTaskControls(reqs);
  return reqs.map(({ file: _f, key: _k, ...r }) => r);
}

export function removeTaskFile(dataDir, id) {
  if (!ID.test(id)) return;
  try { rmSync(path.join(tasksDir(dataDir), `${id}.json`), { force: true }); } catch { /* gone */ }
}

/** Task files, newest first; files older than PRUNE_MS (finished or not updated) are deleted. */
export function readTaskFiles(dataDir, nowMs = Date.now()) {
  const dir = tasksDir(dataDir);
  let names;
  try { names = readdirSync(dir); } catch { return []; }
  const out = [];
  for (const n of names) {
    if (!n.endsWith('.json')) continue;
    const id = n.slice(0, -5);
    let t = null;
    try { t = cleanTask(JSON.parse(readFileSync(path.join(dir, n), 'utf8')), id); } catch { t = null; }
    if (!t) continue;
    if (nowMs - (t.updatedAt ?? t.startedAt ?? 0) > PRUNE_MS) { removeTaskFile(dataDir, id); continue; }
    out.push(t);
  }
  return out;
}

// ---- progress, elapsed time and time left (user 2026-11-09, D311 proposed) ----
// Every task in the list carries: progress (0..1, or null = unknown amount of work), elapsedMs (since it started; a
// finished task: up to its last update) and etaMs (time left, or null = unknown). The time left comes only from the
// measured rate of the current stage: (time since the first sample of this stage) * (work left / work done since then).
// No rate yet (fewer than ETA_MIN_MS of samples, no progress since, unknown total, waiting): unknown, never a guess.
export const ETA_MIN_MS = 3000;

/** 0..1 for a task, or null when the amount of work is unknown. A finished "done" task is 1. */
export function progressOf(t) {
  if (t?.state === 'done') return 1;
  if (!Number.isFinite(t?.total) || t.total <= 0 || !Number.isFinite(t?.done)) return null;
  return Math.min(1, Math.max(0, t.done / t.total));
}

/** Time left in ms from a stage's first sample { at, p } and the current progress p at now; null = unknown. */
export function etaFrom(first, p, now) {
  if (!first || !Number.isFinite(p) || !Number.isFinite(first.p) || !Number.isFinite(first.at)) return null;
  const dt = now - first.at;
  const dp = p - first.p;
  if (dt < ETA_MIN_MS || dp <= 0 || p >= 1) return p >= 1 ? 0 : null;
  return Math.round(dt * (1 - p) / dp);
}

/**
 * A rate tracker: timing(task) -> { progress, elapsedMs, etaMs }. One sample per task and stage is kept (the first one
 * seen); it starts again when the stage changes or the progress goes back. Forgotten tasks are dropped by keep(ids).
 */
export function createTiming(now = Date.now) {
  const first = new Map();
  function timing(t) {
    const n = now();
    const p = progressOf(t);
    const start = Number.isFinite(t.startedAt) ? t.startedAt : null;
    const end = t.state === 'done' || t.state === 'failed' ? (t.updatedAt ?? n) : n;
    // D532: a task with a work clock counts only its work time (no queue wait, no hold, no sleep)
    const wt = workAt(t, n);
    const elapsedMs = wt !== null ? wt : start === null ? null : Math.max(0, end - start);
    let etaMs = null;
    if (t.state === 'running' && p !== null) {
      // D532: a new unit is a new count (a BeatDrop's steps, then the seconds of its video), measured on the work clock
      const stage = `${t.stage ?? ''}|${t.unit ?? ''}`;
      const at = wt ?? n;
      let f = first.get(t.id);
      if (!f || f.stage !== stage || p < f.p) { f = { stage, at, p }; first.set(t.id, f); }
      // named steps are not equal in size: their count gives no time left (the stage's usual time below does)
      etaMs = t.unit === 'step' ? null : etaFrom(f, p, at);
    } else first.delete(t.id);
    // D532: no time left from the count yet (or none it can give): the stage's usual work time, less its time so far
    if (t.state === 'running' && etaMs === null && wt !== null && Number.isFinite(t.work.typicalMs) && Number.isFinite(t.work.stageMs)) {
      const left = t.work.typicalMs - (wt - t.work.stageMs);
      etaMs = left > 0 ? Math.round(left) : null; // past its usual time: no made-up number
    }
    return { progress: p, elapsedMs, etaMs };
  }
  function keep(ids) { for (const id of [...first.keys()]) if (!ids.has(id)) first.delete(id); }
  return { timing, keep };
}

// ---- stall warning and step (user 2026-11-10) ----
// A running task that has sent no progress for stallAfterMs (data/studio/tasks.json), or none at all since it began
// working, is marked stalled: the panel warns "it may be stuck" and offers Stop. Only a warning; nothing is stopped.
export const TASKS_CONFIG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'studio', 'tasks.json');

/** { stallAfterMs } from data/studio/tasks.json; stallAfterMs null (no warning) when the file is missing or wrong. */
export function loadTaskConfig(file = TASKS_CONFIG) {
  try {
    const j = JSON.parse(readFileSync(file, 'utf8'));
    return { stallAfterMs: Number.isFinite(j.stallAfterMs) && j.stallAfterMs >= 10_000 ? Math.floor(j.stallAfterMs) : null };
  } catch { return { stallAfterMs: null }; }
}

/** D502: the clip queue's stall watchdog ({ floorMs, gapFactor, maxGapMs }) from data/studio/tasks.json; null (off)
 *  when the file or the block is missing or wrong. */
export function loadWatchdog(file = TASKS_CONFIG) {
  try {
    const w = JSON.parse(readFileSync(file, 'utf8')).watchdog;
    const ok = (v, lo) => Number.isFinite(v) && v >= lo;
    return ok(w?.floorMs, 60_000) && ok(w?.gapFactor, 1) && ok(w?.maxGapMs, w.floorMs) ? { floorMs: w.floorMs, gapFactor: w.gapFactor, maxGapMs: w.maxGapMs } : null;
  } catch { return null; }
}
/** D502: the stall limit of a step: max(floor, gapFactor x the slowest gap seen for it), in ms. */
export const stallLimitMs = (wd, slowestGapMs) => Math.max(wd.floorMs, wd.gapFactor * Math.min(wd.maxGapMs, Number.isFinite(slowestGapMs) ? slowestGapMs : 0));

/** LU2: data/studio/tasks.json as data. Strict (a reload keeps the last good version on any problem): an object whose
 *  stallAfterMs is null (no warning) or an integer of at least 10000 ms. */
export function parseTaskConfig(j) {
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('needs a JSON object');
  const v = j.stallAfterMs;
  if (v === null || v === undefined) return { stallAfterMs: null };
  if (!Number.isInteger(v) || v < 10_000 || v > 24 * 3_600_000) throw new Error('stallAfterMs must be a whole number of ms from 10000 (or null)');
  return { stallAfterMs: v };
}

/** D532: a task's work time at now (ms), or null when it has no work clock. Held: the clock stands still. */
export function workAt(t, now) {
  const w = t?.work;
  if (!w || !Number.isFinite(w.ms)) return null;
  const moving = t.state === 'running' && !w.held && Number.isFinite(w.atMs);
  return Math.max(0, w.ms + (moving ? Math.max(0, now - w.atMs) : 0));
}

/** For a running task: { silentMs, stalled } (silence since the last progress line, else since it began); else nulls.
 *  D532: with a work clock, silentMs is work time since the last new work (a heartbeat is not new work) and stalled
 *  counts from the last sign of life (heartbeats too); a held task has neither. */
export function stallOf(t, now, stallAfterMs) {
  if (t?.state !== 'running') return { silentMs: null, stalled: false };
  const wt = workAt(t, now);
  if (wt !== null) {
    if (t.work.held) return { silentMs: null, stalled: false };
    const quiet = t.work.progressMs ?? t.work.startMs ?? 0;
    const alive = Math.max(quiet, t.work.aliveMs ?? 0);
    return { silentMs: Math.max(0, wt - quiet), stalled: t.measured !== false && Number.isFinite(stallAfterMs) && wt - alive >= stallAfterMs };
  }
  const ref = t.progressAt ?? t.activeAt ?? t.startedAt;
  if (!Number.isFinite(ref)) return { silentMs: null, stalled: false };
  const silentMs = Math.max(0, now - ref);
  // A stage that reports no progress while it works (measured: false: publish, a BeatDrop montage) is never called stuck.
  return { silentMs, stalled: t.measured !== false && Number.isFinite(stallAfterMs) && silentMs >= stallAfterMs };
}

/** { index (1-based), count } of the current stage in the task's known stages, or null. */
export function stepOf(t) {
  if (!Array.isArray(t?.stages) || !t.stage) return null;
  const i = t.stages.indexOf(t.stage);
  return i < 0 ? null : { index: i + 1, count: t.stages.length };
}

// ---- D502 stale tasks (2026-12-06: tasks stayed "running" after the studio restarted or the clip maker was killed) ----
// A writer that names itself (owner: { pid, startMs: its process start }) owns its running and waiting task files. Such
// a file is shown as ended with the reason when its owner process is gone, or when its pid now belongs to this very
// process started at another time (a reused pid). Row age alone never ends a task (D502 review 4: the rows are
// rewritten only on host status ticks, so a host that stops answering for a while must not end live jobs).
export const STALE_NOTE = 'Ended without finishing: the program running it closed or crashed. Unfinished clip work runs again by itself when Ujwalam starts.';
/** An upload task (the posting chain) whose program ended: the poster sends that upload again on its next pass. */
export const UPLOAD_STALE_NOTE = 'Ended without finishing: the program sending it closed or crashed. The poster picks the upload up again by itself.';
export const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; } };
/** This process as a task owner: its pid and its start time (ms, whole). */
export const SELF_OWNER = Object.freeze({ pid: process.pid, startMs: Math.round(performance.timeOrigin) });
/** The task as shown: a running or waiting file task whose owner process is gone is failed. */
export function reconcileTask(t, now, alive = pidAlive, self = SELF_OWNER) {
  // only tasks whose writer says who it is (owner): the clip queue (record-clips.mjs)
  if ((t?.state !== 'running' && t?.state !== 'waiting') || !t.owner?.pid) return t;
  const reused = t.owner.pid === self.pid && Number.isFinite(t.owner.startMs) && t.owner.startMs !== self.startMs;
  if (alive(t.owner.pid) && !reused) return t;
  return { ...t, state: 'failed', stale: true, note: t.kind === 'upload' ? UPLOAD_STALE_NOTE : STALE_NOTE, controls: [] };
}
const RANK = { running: 0, waiting: 1, failed: 2, done: 3 };
const order = (a, b) => RANK[a.state] - RANK[b.state]
  || (a.state === 'waiting' && Number.isInteger(a.queuePos) && Number.isInteger(b.queuePos) ? a.queuePos - b.queuePos : 0)
  || (b.updatedAt ?? 0) - (a.updatedAt ?? 0);

/** opts: { dataDir?, now?, stallAfterMs? (default: data/studio/tasks.json; a number, or a function read on each
 *  list() so a reloaded config applies at once) }. start() returns a handle; track() runs a
 *  function as a task. */
export function createTasks({ dataDir = null, now = Date.now, stallAfterMs = loadTaskConfig().stallAfterMs, alive = pidAlive } = {}) {
  const stallMs = typeof stallAfterMs === 'function' ? stallAfterMs : () => stallAfterMs;
  const mem = new Map();
  const clock = createTiming(now);
  let seq = 0;
  const prune = () => {
    const t = now();
    for (const [id, x] of mem) if (t - x.updatedAt > PRUNE_MS) mem.delete(id);
    while (mem.size > MAX_TASKS) mem.delete(mem.keys().next().value);
  };
  function start({ title, kind = 'task', total = null, stage = null, note = null }) {
    const id = `ui-${now().toString(36)}-${(seq++).toString(36)}`;
    const t = now();
    // D442: the UI server's own actions run inside it in one go; they cannot be paused or stopped one by one.
    const rec = { ...controlFields({ kind, pauseReason: 'It runs inside the studio and takes only a moment' }), id, title: cut(title, 120) ?? 'Working', kind: cut(kind, 24) ?? 'task', state: 'running', done: total === null ? null : 0, total: int(total), stage: cut(stage, 24), note: cut(note, 160), startedAt: t, updatedAt: t, activeAt: t, progressAt: null };
    mem.set(id, rec);
    prune();
    const set = (p) => { Object.assign(rec, p, { updatedAt: now() }); };
    return {
      id,
      update: (p = {}) => set({ ...(p.done !== undefined || p.stage !== undefined ? { progressAt: now() } : {}), ...(p.done !== undefined ? { done: int(p.done) } : {}), ...(p.total !== undefined ? { total: int(p.total) } : {}),
        ...(p.stage !== undefined ? { stage: cut(p.stage, 24) } : {}), ...(p.note !== undefined ? { note: cut(p.note, 160) } : {}), ...(p.title ? { title: cut(p.title, 120) } : {}) }),
      done: (note = null) => set({ state: 'done', note: cut(note, 160), ...(rec.total !== null ? { done: rec.total } : {}) }),
      fail: (note = null) => set({ state: 'failed', note: cut(note, 160) }),
    };
  }
  /** Runs fn(handle) as a task. A result with ok === false, or a thrown error, marks it failed (the error is rethrown). */
  async function track(spec, fn) {
    const h = start(spec);
    try {
      const r = await fn(h);
      if (r && typeof r === 'object' && r.failed === true) h.fail(r.note ?? 'Did not finish'); else h.done(spec.doneNote ?? null);
      return r;
    } catch (e) { h.fail('Did not finish'); throw e; }
  }
  /** All tasks: running first, then waiting, then the newest finished. */
  function list() {
    prune();
    const all = [...mem.values()].map((x) => ({ ...x }));
    if (dataDir) all.push(...readTaskFiles(dataDir, now()).map((t) => reconcileTask(t, now(), alive))); // D502
    const n = now();
    const stallAfterMs = stallMs();
    const out = all.sort(order).slice(0, MAX_TASKS).map((t) => ({ stages: null, stageText: null, unit: null, activeAt: null, progressAt: null, measured: null, ...t,
      ...clock.timing(t), ...stallOf(t, n, stallAfterMs), stallAfterMs, step: stepOf(t) }));
    clock.keep(new Set(out.map((t) => t.id)));
    return out;
  }
  return { start, track, list, isFinished: (t) => FINISHED.has(t.state) };
}

/** D442: the task id of a clip-queue job (record-clips writes it; the control route checks requests against it). */
export const clipJobTaskId = (j) => `${j.type === 'long' ? 'long' : j.type === 'beatdrop' ? 'beatdrop' : 'clip'}-${String(j.name ?? 'run').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 60)}-${j.jobId ?? 'x'}`;
/** Codex round 3: the task ids of the jobs the launcher has running or queued now (its clips/status.json). A task row
 *  left over from a job that is gone is not one of them. Unreadable: none. */
export function currentClipTaskIds(dataDir) {
  try {
    const s = JSON.parse(readFileSync(path.join(dataDir, 'clips', 'status.json'), 'utf8'));
    return new Set([s?.running, ...(Array.isArray(s?.queued) ? s.queued : [])]
      .filter((j) => j && typeof j === 'object' && typeof j.jobId === 'string' && /^[0-9a-f]{8}$/.test(j.jobId)).map(clipJobTaskId));
  } catch { return new Set(); }
}