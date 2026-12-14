// SPDX-License-Identifier: GPL-3.0-or-later
// D531 clip pipeline reliability (user 2026-12-13: "make sure that this video not made error not happen again at any
// cause. videos needs to processed and needs to be made"). Node stdlib only. Pure helpers used by record-clips.mjs:
//   - failureClass: every failed step is transient (a file in use, a busy lock, a time-out, a kill, the studio closed,
//     a full disk, a graphics driver hiccup: it works when tried again later) or deterministic (bad arguments, a code
//     bug, a codec or pixel format the encoder refuses: the same input fails the same way until the clip maker changes);
//     with the cause in plain words;
//   - retryDue: transient failures are tried again with a growing wait (RETRY_BACKOFF_MS) until the recording's 3-day
//     deadline; a deterministic one once per clip maker version (a new version always gets one more try, also after
//     the deadline);
//   - the recording ledger (<data>/clips/recording-ledger.json): every file a record sink writes is noted the moment it
//     is seen (H and V, by path and file id), so a recording that ends unseen (two recordings back to back inside one
//     status tick, the studio closed or crashed while recording) still gets its clip job at the next tick or start;
//   - writeStepResult: each step leaves <run>/results/<step>.json (made or failed, the reason class, the exact cause).
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const key = (p) => (typeof p === 'string' && p ? path.resolve(p).toLowerCase() : null);
const cut = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

// ---- failure classes ------------------------------------------------------------------------------------------------
// Each row: [pattern, kind, plain cause]. The first match wins; transient rows come first (a PermissionError is a Python
// exception, but a file in use is not a bug: it was the 29 Nov long video).
const TRANSIENT_ROWS = [
  [/another heavy (?:clip )?job|HeavyJobLock/i, 'locked', 'another heavy clip job was running at the same time'],
  [/being used by another process|WinError 32|WinError 33|PermissionError|EBUSY|Access is denied|EPERM/i, 'in-use', 'a file it needed was in use by another program'],
  [/TimeoutExpired|timed out|did not finish \(timed out/i, 'timeout', 'a step took too long and was stopped'],
  [/No space left|ENOSPC|disk is full/i, 'disk-full', 'the disk was full'],
  [/MemoryError|out of memory|Cannot allocate memory|bad_alloc/i, 'memory', 'the PC ran short of memory'],
  [/device (?:removed|lost|hung)|DXGI_ERROR|CUDA error|nvlddmkm|OpenEncodeSession|NVENC/i, 'gpu', 'the graphics card stopped answering for a moment'],
  [/stopped: on air|not started|BrokenPipeError|parent (?:is )?gone/i, 'on-air', 'it was stopped for a stream, a recording or Ujwalam closing'],
];
const DETERMINISTIC_ROWS = [
  [/pixel format \w+ \(want/i, 'codec', 'the video came out in a picture format the posting check refuses'],
  [/Unknown encoder|Error while opening encoder|incorrect codec parameters|Could not find tag for codec|Invalid argument/i, 'codec', 'the encoder refused the video settings'],
];

/**
 * The class of one failed step. code: the exit code (null = ended by a signal or never exited: killed); text: the
 * step's log since its start (or a reason string). -> { cls: 'transient' | 'deterministic', kind, cause }.
 * kind: locked | in-use | timeout | disk-full | memory | gpu | on-air | killed | bad-args | code-bug | codec | other.
 * An unknown cause counts as transient (tried again later, inside the 3 days): never a silent "kept for ever".
 */
export function failureClass(code, text = '') {
  const t = String(text ?? '');
  for (const [re, kind, cause] of TRANSIENT_ROWS) if (re.test(t)) return { cls: 'transient', kind, cause };
  if (code === null || code === undefined) return { cls: 'transient', kind: 'killed', cause: 'it was ended before it finished (Ujwalam closed, the PC slept or a stream started)' };
  if (code === 2 && /(^|\n)usage: /.test(t)) return { cls: 'deterministic', kind: 'bad-args', cause: "the clip maker could not read the job's settings (a version mismatch)" };
  for (const [re, kind, cause] of DETERMINISTIC_ROWS) if (re.test(t)) return { cls: 'deterministic', kind, cause };
  const lines = t.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const exc = [...lines].reverse().find((l) => /^[A-Za-z_][\w.]*(?:Error|Exception)\b/.test(l));
  if (exc && !/^ClipError\b/.test(exc)) return { cls: 'deterministic', kind: 'code-bug', cause: `a bug in the clip maker (${exc.split(':')[0].split('.').at(-1)})` };
  const last = lines.at(-1);
  return { cls: 'transient', kind: 'other', cause: last ? cut(last.replace(/^(?:ClipError:|clipper[\w -]*: error:?|error:)\s*/i, ''), 140) : `it ended with exit code ${code}` };
}
/** A reason string (long.json, render.json) is transient: tried again by itself. */
export const transientReason = (why) => typeof why === 'string' && why !== '' && failureClass(1, why).cls === 'transient' && failureClass(1, why).kind !== 'other';

// ---- retries until the deadline ---------------------------------------------------------------------------------------
/** The wait after try 1, 2, 3, ... (the last one repeats): 15 min, 1 h, 4 h, 12 h, 24 h. Inside 3 days: up to 6 tries. */
export const RETRY_BACKOFF_MS = Object.freeze([15 * 60_000, 3600_000, 4 * 3600_000, 12 * 3600_000, 24 * 3600_000]);
export const DEADLINE_DAYS = 3;
export const DEADLINE_MS = DEADLINE_DAYS * 86_400_000;
/** The recording's processing deadline: 3 days after it ended (the H file's last write). null when unknown. */
export function recordingDeadlineMs(h, { stat = statSync } = {}) {
  try { const s = stat(h); return Number.isFinite(s.mtimeMs) ? s.mtimeMs + DEADLINE_MS : null; } catch { return null; }
}
/**
 * Is another automatic try due? entry: the stored try record { tries, atMs, ver, cls } (or none = never tried).
 * -> { due, why, nextAtMs }. why: first | new-version | backoff | waiting | deadline | deterministic.
 * A new clip maker version (ver differs) is always due once, deadline or not: a fixed bug re-makes the video.
 */
export function retryDue(entry, { nowMs, deadlineMs = null, ver = null } = {}) {
  const tries = Number.isInteger(entry?.tries) && entry.tries > 0 ? entry.tries : 0;
  if (!tries) return { due: true, why: 'first', nextAtMs: nowMs };
  if (ver && entry.ver && entry.ver !== ver) return { due: true, why: 'new-version', nextAtMs: nowMs };
  if (entry.cls === 'deterministic') return { due: false, why: 'deterministic', nextAtMs: null };
  if (deadlineMs !== null && nowMs >= deadlineMs) return { due: false, why: 'deadline', nextAtMs: null };
  const at = Number.isFinite(entry.atMs) ? entry.atMs : 0;
  const next = at + RETRY_BACKOFF_MS[Math.min(tries - 1, RETRY_BACKOFF_MS.length - 1)];
  if (deadlineMs !== null && next >= deadlineMs) return nowMs >= next ? { due: false, why: 'deadline', nextAtMs: null } : { due: false, why: 'waiting', nextAtMs: next };
  return nowMs >= next ? { due: true, why: 'backoff', nextAtMs: next } : { due: false, why: 'waiting', nextAtMs: next };
}

// ---- step results -----------------------------------------------------------------------------------------------------
export const RESULTS_DIR = 'results';
/**
 * <out>/results/<step>.json: { step, status: made | failed | not-made | stopped | paused, class, kind, cause, code,
 * recording, at }. class/kind/cause are null when made. Never throws (the task note and the log say it too).
 */
export function writeStepResult(out, step, r) {
  if (typeof out !== 'string' || !out || !/^[a-z][\w.-]{0,59}$/.test(String(step))) return false;
  const rec = { step, status: r.status, class: r.class ?? null, kind: r.kind ?? null, cause: r.cause ? cut(r.cause, 300) : null,
    code: Number.isInteger(r.code) ? r.code : null, recording: typeof r.recording === 'string' ? path.basename(r.recording) : null, at: new Date(r.atMs ?? Date.now()).toISOString() };
  try {
    const d = path.join(out, RESULTS_DIR); mkdirSync(d, { recursive: true });
    const f = path.join(d, `${step}.json`); const tmp = `${f}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(rec)); renameSync(tmp, f); return true;
  } catch { return false; }
}
export function readStepResult(out, step) {
  try { const j = JSON.parse(readFileSync(path.join(out, RESULTS_DIR, `${step}.json`), 'utf8')); return isPlain(j) ? j : null; } catch { return null; }
}

// ---- the recording ledger ---------------------------------------------------------------------------------------------
export const LEDGER_FILE = 'recording-ledger.json';
const ledgerPath = (dataDir) => path.join(dataDir, 'clips', LEDGER_FILE);
/** -> { entries: [{ h, v, since, sawLive, dev, ino, seenMs }], bad }. An unreadable file is bad (kept, never trusted empty). */
export function readLedger(dataDir) {
  let raw; try { raw = readFileSync(ledgerPath(dataDir), 'utf8'); } catch { return { entries: [], bad: false }; }
  try {
    const j = JSON.parse(raw);
    const entries = (Array.isArray(j?.entries) ? j.entries : []).filter((e) => isPlain(e) && typeof e.h === 'string' && path.isAbsolute(e.h) && e.h.length < 1024)
      .map((e) => ({ h: e.h, v: typeof e.v === 'string' && path.isAbsolute(e.v) ? e.v : null, since: typeof e.since === 'string' ? e.since.slice(0, 40) : null,
        sawLive: e.sawLive === true, dev: typeof e.dev === 'string' ? e.dev : null, ino: typeof e.ino === 'string' ? e.ino : null, seenMs: Number.isFinite(e.seenMs) ? e.seenMs : null }));
    return { entries, bad: false };
  } catch { return { entries: [], bad: true }; }
}
export function writeLedger(dataDir, ledger) {
  try {
    const f = ledgerPath(dataDir); mkdirSync(path.dirname(f), { recursive: true });
    const tmp = `${f}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ $comment: 'Recordings the studio saw being written (D531): each gets its clip job even when its end was not seen.', entries: ledger.entries }));
    renameSync(tmp, f); return true;
  } catch { return false; }
}
/** The file id of a path as strings ({ dev, ino }), or null. */
export function fileId(p, { stat = statSync } = {}) {
  try { const s = stat(p, { bigint: true }); return s.ino ? { dev: String(s.dev), ino: String(s.ino) } : null; } catch { return null; }
}
/**
 * Notes the recording being written now (active: { h, v }) in the ledger. -> changed (true = write it).
 * The file id is taken once it exists; V is added when it shows up; sawLive sticks.
 */
export function ledgerSee(ledger, active, { nowMs, live = false, sinceIso = null, idOf = fileId } = {}) {
  if (!active?.h) return false;
  let e = ledger.entries.find((x) => key(x.h) === key(active.h));
  let changed = false;
  if (!e) { e = { h: active.h, v: active.v ?? null, since: sinceIso, sawLive: !!live, dev: null, ino: null, seenMs: nowMs }; ledger.entries.push(e); changed = true; }
  if (active.v && !e.v) { e.v = active.v; changed = true; }
  if (live && !e.sawLive) { e.sawLive = true; changed = true; }
  if (!e.ino) { const id = idOf(active.h); if (id) { e.dev = id.dev; e.ino = id.ino; changed = true; } }
  return changed;
}
/** Removes the entry of one H file. -> changed. */
export function ledgerDrop(ledger, h) {
  const n = ledger.entries.length;
  ledger.entries = ledger.entries.filter((x) => key(x.h) !== key(h));
  return ledger.entries.length !== n;
}
/**
 * Entries whose recording is not being written now (it ended unseen: the studio closed or crashed while recording, or a
 * tick was missed). Each with its verdict: { entry, ok, why } — ok only when the file at that path is still the very
 * file that was written (same file id; a file merely of the same name is never taken).
 */
export function ledgerOrphans(ledger, activeH, { idOf = fileId } = {}) {
  return ledger.entries.filter((e) => key(e.h) !== key(activeH)).map((e) => {
    const now = idOf(e.h);
    if (!now) return { entry: e, ok: false, why: 'file-gone' };
    // fail closed: with no file id noted there is no proof it is the same file (the unclipped sweep and the report still see it)
    if (!e.ino) return { entry: e, ok: false, why: 'unproven' };
    if (now.ino !== e.ino || (e.dev && now.dev !== e.dev)) return { entry: e, ok: false, why: 'another-file' };
    return { entry: e, ok: true, why: null };
  });
}
