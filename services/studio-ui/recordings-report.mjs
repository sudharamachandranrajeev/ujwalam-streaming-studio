// SPDX-License-Identifier: GPL-3.0-or-later
// D531 recordings report and health check (user 2026-12-13: "job needs to completed as well. if clips are not processed
// report to user stating the exact clear reason and what and which file is kept and why and the amount of storage cost
// on the disk as well"). Node stdlib only.
//
// Every recording is processed within 3 days of its end (clip-reliability.mjs: retries with a growing wait) and deleted
// at once when everything is made (recording-cleanup.mjs, D530). One that is still not fully made after its 3 days is
// never deleted silently and never kept silently: it is listed, one line per recording, in
//   - <data>/clips/recordings-report.json (written here; read by the UI server for Settings > Storage),
//   - a task bar notice (task id recordings-overdue: how many files are older than 3 days, their GB),
//   - Settings > Storage ("Recordings kept past 3 days", with Try again and Delete now per line).
// Each line: the recording's name and files, which outputs are not made (clips / montage / reels / long video), the plain
// reason, its size in GB, the days kept and what the user can do. Try again queues the missing job (a make request, op
// 'retry'); Delete now deletes its files for good (safe-delete steps; never while live or recording, never while a clip
// job reads it). Keep for labelling stays an explicit user tick (D403).
//
// Health check (on studio start and after each job): every recording past its deadline is processed (deleted) or in a
// report written in the last day, and the cleanup ran in the last 24 h; otherwise a task bar notice says what is wrong.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { safeDeleteFile } from '../common/safe-delete.mjs';
import { DEADLINE_MS } from './clip-reliability.mjs';
import { DELETED_RECORDINGS_LOG, KEPT_WORDS, UNCLIPPED_REASONS, cleanupPlan, fileIdentity, gNameOf, isPartnerName, plainWhy, planBackfill, readCleanupStamp, recName, sessionName, statusActive, vNameOf } from './recording-cleanup.mjs';

export const REPORT_FILE = 'recordings-report.json';
export const HEALTH_FILE = 'health.json';
export const REPORT_TASK_ID = 'recordings-overdue';
export const HEALTH_TASK_ID = 'clips-health';
export const OUTPUTS = Object.freeze(['clips', 'montage', 'reels', 'long video']);
const DAY = 86_400_000;
const VIDEO = /\.(mkv|mp4|mov|flv|ts|m4v)$/i;
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const key = (p) => (typeof p === 'string' && p ? path.resolve(p).toLowerCase() : null);
const gb = (b) => Math.round((Number(b) || 0) / 1024 ** 3 * 100) / 100;
const clipsDir = (dataDir) => path.join(dataDir, 'clips');
const statOf = (f) => { try { const s = statSync(f); return s.isFile() ? s : null; } catch { return null; } };

/** The H recordings at the top of the folder (no V, no clean gameplay file): [{ h, name, size, endMs }]. */
export function hRecordings(folder) {
  let names = []; try { names = readdirSync(folder, { withFileTypes: true }).filter((e) => e.isFile() && VIDEO.test(e.name)).map((e) => e.name); } catch { return []; }
  return names.filter((n) => !isPartnerName(n)).map((n) => { const h = path.join(folder, n); const st = statOf(h); return st ? { h, name: sessionName(n), size: st.size, endMs: st.mtimeMs } : null; }).filter(Boolean);
}
/** The files of one recording that exist: H, its V and its clean gameplay file. [{ file, size }]. */
export function sessionFiles(h, vFile = null) {
  const dir = path.dirname(h); const base = path.basename(h);
  const cands = [h, vFile ?? path.join(dir, vNameOf(base)), gNameOf(base) ? path.join(dir, gNameOf(base)) : null];
  const seen = new Set(); const out = [];
  for (const f of cands) { if (!f || seen.has(key(f))) continue; seen.add(key(f)); const st = statOf(f); if (st) out.push({ file: f, size: st.size }); }
  return out;
}
const outputsFor = (reason, { hasV, longOn, job = null }) => {
  if (reason === 'long-video-not-made') return ['long video'];
  if (reason === 'reels-not-made') return ['montage', 'reels'];
  if (reason === 'kept-for-labelling' || reason === 'file-gone') return [];
  if (reason === 'job-pending' && job?.type === 'long') return ['long video'];
  return ['clips', ...(hasV ? ['montage', 'reels'] : []), ...(longOn ? ['long video'] : [])];
};
const ACTION = {
  soft: (g) => `Press Try again to make what is missing now, or Delete now to free ${g} GB for good.`,
  'kept-for-labelling': (g) => `Untick Keep for labelling in Settings > Clips once it is labelled, or press Delete now to free ${g} GB.`,
  'job-pending': (g) => `Its job is waiting (or the studio asks "Make clips?"). Answer it or press Try again; Delete now frees ${g} GB.`,
  'clips-off': (g) => `Clips are switched off for it. Press Try again to make clips anyway, or Delete now to free ${g} GB.`,
  other: (g) => `Press Try again to make its clips now, or Delete now to free ${g} GB for good.`,
};

/**
 * The report (reads only). plan: cleanupPlan rows; verdicts: planBackfill verdicts (recordings no job used);
 * settings: { live, recording } clip modes. -> { at, deadlineDays, olderThan3Days, overdue, waiting, lines }.
 * Lines: only recordings past their 3 days that are still on disk (what the user must decide on), oldest first.
 */
export function buildRecordingsReport({ dataDir, folder, nowMs = Date.now(), state = {}, longOn = true, settings = null,
  plan = null, verdicts = null }) {
  const at = new Date(nowMs).toISOString();
  const empty = { at, deadlineDays: DEADLINE_MS / DAY, folderKnown: false, olderThan3Days: { count: 0, gb: 0 }, overdue: { count: 0, gb: 0 }, waiting: { count: 0, gb: 0 }, lines: [] };
  if (typeof folder !== 'string' || !folder || !existsSync(folder)) return empty;
  const rows = plan ?? cleanupPlan({ dataDir, state, folder, longOn, nowMs });
  const vds = verdicts ?? planBackfill({ dataDir, folder, nowMs, longOn }).verdicts;
  const pend = [state.running, ...(state.queued ?? []), ...(state.asks ?? []).map((a) => ({ ...a, asked: true }))].filter(isPlain);
  const jobOf = (h) => pend.find((j) => key(j.h) === key(h)) ?? null;
  const all = hRecordings(folder);
  const covered = new Set(); const lines = []; const waiting = { count: 0, bytes: 0 };
  const push = ({ h, name, vFile = null, code, why, notMade, action, run = null, deadlineMs = null }) => {
    const files = sessionFiles(h, vFile); const bytes = files.reduce((n, f) => n + f.size, 0);
    const st = statOf(h); const endMs = st?.mtimeMs ?? nowMs;
    const dl = deadlineMs ?? endMs + DEADLINE_MS;
    covered.add(key(h));
    if (nowMs < dl) { waiting.count++; waiting.bytes += bytes; return; }
    const g = gb(bytes);
    lines.push({ name, run: run ?? name, files: files.map((f) => ({ name: path.basename(f.file), gb: gb(f.size) })), notMade, reasonCode: code, reason: why,
      gb: g, daysKept: Math.floor((nowMs - endMs) / DAY * 10) / 10, deadline: new Date(dl).toISOString(), action: action(g),
      buttons: code === 'kept-for-labelling' ? ['delete-now'] : ['try-again', 'delete-now'] });
  };
  for (const s of rows) {
    if (!s.reason || !existsSync(s.h)) continue; // goes now, or gone
    const hasV = !!s.vFile && existsSync(s.vFile);
    const job = jobOf(s.h);
    const words = s.reason === s.soft ? `${KEPT_WORDS[s.soft]}${s.softDetail ? `: ${plainWhy(s.softDetail)}` : ''}`
      : s.reason === 'job-pending' && job?.asked ? 'the studio is still asking "Make clips?" for it' : `${KEPT_WORDS[s.reason] ?? s.reason}${s.detail ? ` (${plainWhy(s.detail)})` : ''}`;
    push({ h: s.h, name: s.name, vFile: s.vFile, code: s.reason, why: words, notMade: outputsFor(s.reason, { hasV, longOn, job }), run: s.job?.name ?? s.name,
      action: s.reason === s.soft ? ACTION.soft : ACTION[s.reason] ?? ACTION.other, deadlineMs: s.reason === s.soft ? s.deadlineMs : null });
  }
  const modes = isPlain(settings) ? settings : {};
  for (const v of vds) {
    if (v?.decision !== 'kept' || typeof v.file !== 'string' || isPartnerName(path.basename(v.file)) || covered.has(key(v.file)) || !existsSync(v.file)) continue;
    if (v.reason === 'being-recorded' || v.reason === 'just-recorded') continue; // not finished yet: no deadline runs
    const vf = path.join(path.dirname(v.file), vNameOf(path.basename(v.file)));
    const off = modes.recording === 'off' && modes.live === 'off';
    const job = jobOf(v.file);
    const why = job ? (job.asked ? 'the studio is still asking "Make clips?" for it' : 'its clip job is waiting in the queue')
      : off ? 'clips are switched off, so no clip job was made' : UNCLIPPED_REASONS.has(v.reason) ? 'no clip job has used it yet' : `it is not proven processed (${v.reason})`;
    push({ h: v.file, name: v.session, vFile: existsSync(vf) ? vf : null, code: job ? 'job-pending' : off ? 'clips-off' : 'not-clipped', why,
      notMade: outputsFor('not-clipped', { hasV: existsSync(vf), longOn }), action: job ? ACTION['job-pending'] : off ? ACTION['clips-off'] : ACTION.other });
  }
  // any other H recording (no plan row, no verdict: e.g. a file the backfill could not judge) is still reported
  for (const r of all) {
    if (covered.has(key(r.h))) continue;
    push({ h: r.h, name: r.name, code: 'unknown', why: 'Ujwalam has no record of processing it', notMade: outputsFor('not-clipped', { hasV: existsSync(path.join(folder, vNameOf(path.basename(r.h)))), longOn }), action: ACTION.other });
  }
  // the studio-wide warning: every recording file (H, V, clean gameplay) older than 3 days, whatever the reason
  let oldCount = 0; let oldBytes = 0;
  try {
    for (const e of readdirSync(folder, { withFileTypes: true })) {
      if (!e.isFile() || !VIDEO.test(e.name) || !recName(e.name)) continue;
      const st = statOf(path.join(folder, e.name));
      if (st && nowMs - st.mtimeMs >= DEADLINE_MS) { oldCount++; oldBytes += st.size; }
    }
  } catch { /* counted as none */ }
  lines.sort((a, b) => b.daysKept - a.daysKept || a.name.localeCompare(b.name));
  return { at, deadlineDays: DEADLINE_MS / DAY, folderKnown: true, olderThan3Days: { count: oldCount, gb: gb(oldBytes) },
    overdue: { count: lines.length, gb: Math.round(lines.reduce((n, l) => n + l.gb, 0) * 100) / 100 }, waiting: { count: waiting.count, gb: gb(waiting.bytes) }, lines };
}

const writeJson = (f, obj) => { try { mkdirSync(path.dirname(f), { recursive: true }); const tmp = `${f}.${process.pid}.tmp`; writeFileSync(tmp, JSON.stringify(obj, null, 1)); renameSync(tmp, f); return true; } catch { return false; } };
const readJson = (f) => { try { const j = JSON.parse(readFileSync(f, 'utf8')); return isPlain(j) ? j : null; } catch { return null; } };
export const writeRecordingsReport = (dataDir, report) => writeJson(path.join(clipsDir(dataDir), REPORT_FILE), { $comment: 'Recordings kept past their 3 days (D531): what is not made, why, size, what to do. Written by the launcher.', ...report });
export const readRecordingsReport = (dataDir) => readJson(path.join(clipsDir(dataDir), REPORT_FILE));

/** The task bar notice for the report (one task, id recordings-overdue), or its removal when nothing is older than 3 days. */
export function reportNotice(report, nowMs) {
  const old = report?.olderThan3Days ?? { count: 0, gb: 0 };
  if (!old.count) return null;
  const first = report.lines?.[0];
  const head = first ? `${first.name}: ${first.notMade.length ? `${first.notMade.join(', ')} not made` : 'kept'} (${first.reason}).` : '';
  const more = report.lines?.length > 1 ? ` ${report.lines.length - 1} more listed.` : '';
  return { id: REPORT_TASK_ID, kind: 'clips', category: 'maintenance', state: 'failed', startedAt: nowMs, updatedAt: nowMs,
    title: `${old.count} recording file${old.count === 1 ? '' : 's'} older than 3 days: ${old.gb} GB kept`,
    note: `${head}${more} Settings > Storage: Try again or Delete now.`.trim() };
}

/**
 * The health check. report: the last report (or null); stamp: readCleanupStamp; folder: the recordings folder.
 * -> { ok, problems: [plain words] }. flagOn false (the user keeps every recording): nothing to check.
 */
export function healthCheck({ report, stamp, folder, nowMs = Date.now(), flagOn = true }) {
  if (!flagOn) return { ok: true, problems: [] };
  const problems = [];
  if (!stamp?.lastRanMs || nowMs - stamp.lastRanMs > DAY) {
    const why = stamp?.refused === 'live-or-recording' ? 'the studio was live or recording each time' : stamp?.refused ? `it was refused (${stamp.refused})` : 'it has not run';
    problems.push(`The recording cleanup did not run in the last 24 hours: ${why}.`);
  }
  const reportAt = Date.parse(report?.at ?? '');
  if (!Number.isFinite(reportAt) || nowMs - reportAt > DAY) problems.push('The recordings report is missing or more than a day old.');
  else if (typeof folder === 'string' && folder) {
    const listed = new Set((report.lines ?? []).map((l) => String(l.name).toLowerCase()));
    for (const r of hRecordings(folder)) {
      // past its deadline already when the report was written, yet not listed: neither processed nor reported
      if (r.endMs + DEADLINE_MS <= reportAt && !listed.has(r.name.toLowerCase())) problems.push(`${r.name} is past its 3 days but neither processed nor reported.`);
    }
  }
  return { ok: problems.length === 0, problems: problems.slice(0, 10) };
}
export const writeHealth = (dataDir, h, nowMs) => writeJson(path.join(clipsDir(dataDir), HEALTH_FILE), { at: new Date(nowMs).toISOString(), ...h });
export function healthNotice(h, nowMs) {
  if (h.ok) return null;
  return { id: HEALTH_TASK_ID, kind: 'clips', category: 'maintenance', state: 'failed', startedAt: nowMs, updatedAt: nowMs,
    title: 'Clip processing check: something needs a look', note: h.problems.join(' ').slice(0, 160) };
}
/** Report + notice + health in one go (the launcher calls it after each cleanup pass). Never throws. */
export function refreshReport({ dataDir, folder, nowMs = Date.now(), state = {}, longOn = true, settings = null, flagOn = true, writeTask = null, removeTask = null, log = () => {} }) {
  let report = null;
  try {
    report = buildRecordingsReport({ dataDir, folder, nowMs, state, longOn, settings });
    if (!writeRecordingsReport(dataDir, report)) log('clips: the recordings report could not be saved');
  } catch (e) { log(`clips: the recordings report failed (${String(e?.message ?? e).slice(0, 80)})`); }
  const n = report ? reportNotice(report, nowMs) : null;
  // the task bar notice only while Delete clipped recordings is on (off: the user keeps every recording on purpose)
  try { if (n && flagOn && writeTask) writeTask(dataDir, n); else if (report && removeTask) removeTask(dataDir, REPORT_TASK_ID); } catch { /* the file has it */ }
  const h = healthCheck({ report: readRecordingsReport(dataDir), stamp: readCleanupStamp(dataDir), folder, nowMs, flagOn });
  writeHealth(dataDir, h, nowMs);
  try { const hn = healthNotice(h, nowMs); if (hn && writeTask) writeTask(dataDir, hn); else if (!hn && removeTask) removeTask(dataDir, HEALTH_TASK_ID); } catch { /* health.json has it */ }
  if (!h.ok) log(`clips: health check: ${h.problems.join(' ')}`);
  return { report, health: h };
}

/**
 * Delete now (the user's click on a report line): the recording's H, V and clean gameplay files (and its time-base
 * file) for good, through the safe-delete steps. Refused while live or recording (or the state is unknown) and while a
 * clip job reads it. Each file: one line in deleted-recordings.jsonl, reason deleted-by-you.
 * -> { ok, refused?, deleted: [{ file, size }], kept: [{ file, reason }], freedBytes }.
 */
export async function deleteRecordingNow({ dataDir, folder, name, status, state = {}, recheck = null, nowMs = Date.now(), deleteImpl = safeDeleteFile }) {
  const res = { ok: false, deleted: [], kept: [], freedBytes: 0 };
  if (typeof name !== 'string' || !/^[^\\/:*?"<>|\x00-\x1f]{1,200}$/.test(name)) return { ...res, refused: 'bad-name' };
  if (typeof folder !== 'string' || !folder || !existsSync(folder)) return { ...res, refused: 'no-recordings-folder' };
  if (!isPlain(status)) return { ...res, refused: 'state-unknown' };
  if (statusActive(status)) return { ...res, refused: 'live-or-recording' };
  const rec = hRecordings(folder).find((r) => r.name.toLowerCase() === name.toLowerCase());
  if (!rec) return { ...res, refused: 'no-recording' };
  const files = sessionFiles(rec.h);
  const running = isPlain(state.running) ? [key(state.running.h), key(state.running.v)] : [];
  if (files.some((f) => running.includes(key(f.file)))) return { ...res, refused: 'job-running' };
  const gate = () => {
    if (typeof recheck !== 'function') return null;
    let now; try { now = recheck(); } catch { return 'state-unknown'; }
    if (!isPlain(now?.status)) return 'state-unknown';
    if (statusActive(now.status)) return 'live-or-recording';
    const r = isPlain(now.state?.running) ? [key(now.state.running.h), key(now.state.running.v)] : [];
    return files.some((f) => r.includes(key(f.file))) ? 'job-running' : null;
  };
  const logFile = path.join(clipsDir(dataDir), DELETED_RECORDINGS_LOG);
  const g = gNameOf(path.basename(rec.h));
  const sync = g ? path.join(folder, g).replace(/\.[A-Za-z0-9]+$/, '.sync.json') : null; // the clean gameplay file's time base
  for (const f of [...files, ...(sync && existsSync(sync) ? [{ file: sync }] : [])]) {
    const r = await deleteImpl({ file: f.file, folder, hash: false, expectId: fileIdentity(f.file), requireId: true, gate });
    if (!r.deleted) { res.kept.push({ file: f.file, reason: r.reason }); continue; }
    res.deleted.push({ file: f.file, size: r.size }); res.freedBytes += Number(r.size) || 0;
    try { mkdirSync(path.dirname(logFile), { recursive: true }); appendFileSync(logFile, `${JSON.stringify({ file: f.file, size: r.size, fileId: r.id ? `${r.id.dev}:${r.id.ino}` : null, reason: 'deleted-by-you', session: rec.name, at: new Date(nowMs).toISOString() })}\n`); } catch { /* gone either way */ }
  }
  // the report line goes at once (the next pass writes the whole report again)
  const rep = readRecordingsReport(dataDir);
  if (rep && res.deleted.length) {
    const { $comment: _c, ...body } = rep;
    writeRecordingsReport(dataDir, { ...body, lines: (body.lines ?? []).filter((l) => String(l.name).toLowerCase() !== rec.name.toLowerCase()) });
  }
  return { ...res, ok: res.deleted.length > 0 && res.kept.length === 0 };
}
