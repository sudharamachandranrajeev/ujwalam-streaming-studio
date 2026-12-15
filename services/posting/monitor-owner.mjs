// SPDX-License-Identifier: GPL-3.0-or-later
// D540 M1 posting monitor: which process runs the posting chain, and the files the studio and the monitor share.
// Every file lives in <dataDir>/posting (dataDir = the event-core data dir, <data root>\core in an install):
//   monitor.json         the monitor's owner record { pid, start, token, since, beatAt }: written by the monitor when it
//                        starts (exclusive create; a stale record is taken over), rewritten every BEAT_MS, removed on
//                        a clean stop. The studio defers to the monitor while ownerVerdict() is 'alive'.
//   monitor-pause.json   { paused, by, atMs }: "Pause posting" (the tray) and the studio's Stop all while the monitor
//                        owns. Only the monitor obeys it; a studio that posts itself (no monitor) never reads it.
//   monitor-quit.json    { atMs }: a quit request (the Settings toggle turned off). Older than the monitor's start: ignored.
//   studio-outputs.json  { atMs, pid, status }: the studio's latest host outputs.status while the monitor owns, so the
//                        monitor holds posting while a stream is live or starting (the host token stays in the studio).
//   monitor-inbox/*.json { runDir, atMs }: a finished clip job the studio hands over (the chain's afterRun).
// Never trust a bare pid (it may be reused): an owner is alive only with a live pid, a heartbeat younger than STALE_MS
// and a process start time that matches the record (checked once per pid and start; unreadable start + fresh beat =
// alive, because only a running monitor writes the beat).
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const OWNER_NAME = 'monitor.json';
export const PAUSE_NAME = 'monitor-pause.json';
export const QUIT_NAME = 'monitor-quit.json';
export const STUDIO_STATUS_NAME = 'studio-outputs.json';
export const INBOX_DIR = 'monitor-inbox';
/** The monitor rewrites its record this often; a record older than STALE_MS is stale (the studio takes over). */
export const BEAT_MS = 30 * 1000;
export const STALE_MS = 3 * BEAT_MS;
/** A recorded start time and the OS start time of the same process differ by less than this (Node start-up). */
export const START_SLACK_MS = 5000;
/** host.json's startedAt is written after the host's own start-up (libobs), so a wider slack. */
export const HOST_START_SLACK_MS = 120 * 1000;
/** The studio forwards its outputs status at most every 2 s; older than this it no longer counts. */
export const FORWARD_FRESH_MS = 20 * 1000;
/** A "same process" start check is asked again after this (a crash and a reused pid are caught by then). */
export const SAME_TTL_MS = 10 * 60 * 1000;
/** The live check's answer when the outputs cannot be read: no sinks array, so liveBlock says unreadable (hold). */
export const UNREADABLE = Object.freeze({ unreadable: true });
/** This process's start time (ms), as auto-chain.mjs records it. */
export const MY_START = Math.round(performance.timeOrigin);

/** Another process's start time (ms) or null (unknown). Windows: one hidden PowerShell call (D191); elsewhere null.
 *  (Moved here from auto-chain.mjs, which imports it, so the monitor's lock module loads without the posting chain.) */
export function osProcStart(pid) {
  if (process.platform !== 'win32') return null;
  try {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${Number(pid)} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`],
      { windowsHide: true, encoding: 'utf8', timeout: 10000 });
    const t = Date.parse(String(r.stdout ?? '').trim());
    return r.status === 0 && Number.isFinite(t) ? t : null;
  } catch { return null; }
}

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const dirOf = (dataDir) => path.join(dataDir, 'posting');
const fileOf = (dataDir, name) => path.join(dirOf(dataDir), name);
const readRaw = (f) => { try { return readFileSync(f, 'utf8'); } catch { return null; } };
const parse = (raw) => { try { return JSON.parse(raw); } catch { return null; } };
export const pidAliveOs = (pid) => { if (!Number.isInteger(pid) || pid <= 0) return false; try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; } };

function writeAtomic(f, obj) {
  mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmp, JSON.stringify(obj));
  try { renameSync(tmp, f); } catch (e) { try { rmSync(tmp, { force: true }); } catch { /* gone */ } throw e; }
}
/** Exclusive create with the whole content (temp file + hard link: EEXIST = someone else has it). */
function createExclusive(f, obj) {
  mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmp, JSON.stringify(obj));
  try { linkSync(tmp, f); } finally { try { rmSync(tmp, { force: true }); } catch { /* removed later */ } }
}

/**
 * A start-time check with memory: (pid, recordedStart, slack) -> 'same' | 'other' | 'unknown'. procStart(pid) is the
 * OS start time in ms (null = unreadable; one hidden PowerShell call on Windows, so answers are kept: 'other' for good,
 * 'same' for SAME_TTL_MS, 'unknown' never). This process is answered from MY_START.
 */
export function createStartCheck({ procStart = osProcStart, nowMs = Date.now } = {}) {
  const memo = new Map();
  return (pid, start, slack = START_SLACK_MS) => {
    if (!Number.isFinite(start)) return 'unknown';
    if (pid === process.pid) return Math.abs(MY_START - start) <= slack ? 'same' : 'other';
    const k = `${pid}:${start}:${slack}`;
    const m = memo.get(k);
    if (m && (m.v === 'other' || nowMs() - m.at < SAME_TTL_MS)) return m.v;
    const t = procStart(pid);
    if (!Number.isFinite(t)) return 'unknown';
    const v = Math.abs(t - start) <= slack ? 'same' : 'other';
    if (memo.size > 64) memo.clear();
    memo.set(k, { v, at: nowMs() });
    return v;
  };
}
let sharedCheck = null;
/** One start check per process (keeps its answers between calls). */
export const defaultStartCheck = () => (sharedCheck ??= createStartCheck());

const recordOk = (r) => isPlain(r) && Number.isInteger(r.pid) && r.pid > 0 && Number.isFinite(r.start) && typeof r.token === 'string' && r.token && Number.isFinite(r.beatAt);

/** -> { raw, rec } (rec null when absent or not a valid record). */
export function readOwner(dataDir) {
  const raw = readRaw(fileOf(dataDir, OWNER_NAME));
  const rec = raw === null ? null : parse(raw);
  return { raw, rec: recordOk(rec) ? rec : null };
}

/**
 * The owner record's state: 'none' (no file), 'alive' or 'stale'. Stale: unreadable or torn, the pid is gone, the
 * heartbeat is older than STALE_MS (or more than STALE_MS in the future: a clock moved back), or the pid now belongs to
 * a process that started at another time (pid reused).
 */
export function ownerVerdict({ raw, rec }, { nowMs, pidAlive = pidAliveOs, startCheck = defaultStartCheck() }) {
  if (raw === null) return 'none';
  if (!rec) return 'stale';
  if (!pidAlive(rec.pid)) return 'stale';
  if (Math.abs(nowMs - rec.beatAt) > STALE_MS) return 'stale';
  return startCheck(rec.pid, rec.start, START_SLACK_MS) === 'other' ? 'stale' : 'alive';
}

/** True while a posting monitor owns posting (the studio then defers its chain to it). */
export function monitorOwns(dataDir, { nowMs = Date.now(), pidAlive = pidAliveOs, startCheck = defaultStartCheck() } = {}) {
  return ownerVerdict(readOwner(dataDir), { nowMs, pidAlive, startCheck }) === 'alive';
}

/**
 * The monitor's claim at its start. -> { ok: true } | { ok: false, reason: 'another-monitor' | 'claim-lost' }.
 * No file: exclusive create. A stale record: renamed aside (one renamer wins), checked to be the record judged (else
 * it is put back and the claim refused), then exclusive create. Two monitors that both judge the same stale record:
 * one rename wins; the other refuses.
 */
export function claimOwner(dataDir, { token, pid = process.pid, start = MY_START, nowMs, pidAlive = pidAliveOs, startCheck = defaultStartCheck() }) {
  const f = fileOf(dataDir, OWNER_NAME);
  const body = { pid, start, token, since: nowMs, beatAt: nowMs };
  try { createExclusive(f, body); return { ok: true }; } catch (e) { if (e?.code !== 'EEXIST') throw e; }
  const seen = readOwner(dataDir);
  if (ownerVerdict(seen, { nowMs, pidAlive, startCheck }) === 'alive') return { ok: false, reason: 'another-monitor' };
  const aside = `${f}.${String(token).replace(/[^A-Za-z0-9-]/g, '').slice(0, 40)}.old`;
  try { renameSync(f, aside); } catch { return { ok: false, reason: 'claim-lost' }; }
  if (readRaw(aside) !== seen.raw) {
    // Another claimant's fresh record was moved: put it back (exclusive), refuse.
    try { linkSync(aside, f); } catch { /* a third create won; that one holds */ }
    try { rmSync(aside, { force: true }); } catch { /* gone */ }
    return { ok: false, reason: 'claim-lost' };
  }
  try { rmSync(aside, { force: true }); } catch { /* left; harmless */ }
  try { createExclusive(f, body); return { ok: true }; } catch { return { ok: false, reason: 'claim-lost' }; }
}

/** The heartbeat: rewrites the record with beatAt = nowMs while it is still this token's. -> false when it is not. */
export function beatOwner(dataDir, token, nowMs) {
  const { rec } = readOwner(dataDir);
  if (!rec || rec.token !== token) return false;
  writeAtomic(fileOf(dataDir, OWNER_NAME), { ...rec, beatAt: nowMs });
  return true;
}

/** Removes the record when it is this token's (a clean stop). */
export function releaseOwner(dataDir, token) {
  const { rec } = readOwner(dataDir);
  if (rec?.token === token) { try { rmSync(fileOf(dataDir, OWNER_NAME), { force: true }); } catch { /* stale later */ } }
}

/** -> { paused, by, atMs }; an unreadable file reads as not paused. */
export function readPause(dataDir) {
  const j = parse(readRaw(fileOf(dataDir, PAUSE_NAME)));
  return { paused: j?.paused === true, by: typeof j?.by === 'string' ? j.by : null, atMs: Number.isFinite(j?.atMs) ? j.atMs : null };
}
export function setPause(dataDir, paused, by, nowMs) {
  writeAtomic(fileOf(dataDir, PAUSE_NAME), { paused: paused === true, by: String(by).slice(0, 40), atMs: nowMs });
}

/** A quit request for the running monitor (the Settings toggle turned off). */
export function requestQuit(dataDir, nowMs) { writeAtomic(fileOf(dataDir, QUIT_NAME), { atMs: nowMs }); }
/** -> true once for a request made at or after sinceMs (the file is removed); an older leftover is removed. */
export function takeQuit(dataDir, sinceMs) {
  const f = fileOf(dataDir, QUIT_NAME);
  if (!existsSync(f)) return false;
  const j = parse(readRaw(f));
  try { rmSync(f, { force: true }); } catch { return false; }
  return Number.isFinite(j?.atMs) && j.atMs >= sinceMs;
}

/** The studio's forward of its outputs status. */
export function writeStudioStatus(dataDir, status, { nowMs, pid = process.pid }) {
  writeAtomic(fileOf(dataDir, STUDIO_STATUS_NAME), { atMs: nowMs, pid, status });
}
export function readStudioStatus(dataDir) {
  const j = parse(readRaw(fileOf(dataDir, STUDIO_STATUS_NAME)));
  return isPlain(j) && Number.isFinite(j.atMs) ? { atMs: j.atMs, status: j.status } : null;
}

export const RUN_DIR_MAX = 1024;
/** The studio hands a finished clip job to the monitor. */
export function addAfterRun(dataDir, runDir, nowMs) {
  if (typeof runDir !== 'string' || !path.isAbsolute(runDir) || runDir.length > RUN_DIR_MAX) throw new Error('bad run folder');
  const name = `${String(nowMs).padStart(15, '0')}-${randomUUID().slice(0, 8)}.json`;
  writeAtomic(path.join(dirOf(dataDir), INBOX_DIR, name), { runDir, atMs: nowMs });
}
/** The waiting hand-overs, oldest first: [{ file, runDir }]. A malformed one is removed. */
export function listAfterRuns(dataDir) {
  const dir = path.join(dirOf(dataDir), INBOX_DIR);
  let names = [];
  try { names = readdirSync(dir).filter((n) => n.endsWith('.json')).sort(); } catch { return []; }
  const out = [];
  for (const n of names) {
    const file = path.join(dir, n);
    const j = parse(readRaw(file));
    if (!isPlain(j) || typeof j.runDir !== 'string' || !path.isAbsolute(j.runDir) || j.runDir.length > RUN_DIR_MAX) { try { rmSync(file, { force: true }); } catch { /* next time */ } continue; }
    out.push({ file, runDir: j.runDir });
  }
  return out;
}
export const doneAfterRun = (file) => { try { rmSync(file, { force: true }); } catch { /* tried again: afterRun skips packaged files */ } };

/**
 * The studio's libobs host: 'none' (no host.json, or its process is gone or is another process now), 'running', or
 * 'unreadable' (a host.json that cannot be read: hold).
 */
export function hostState(dataDir, { pidAlive = pidAliveOs, startCheck = defaultStartCheck() } = {}) {
  const raw = readRaw(path.join(dataDir, 'host.json'));
  if (raw === null) return 'none';
  const j = parse(raw);
  if (!isPlain(j) || !Number.isInteger(j.pid) || j.pid <= 0) return 'unreadable';
  if (!pidAlive(j.pid)) return 'none';
  const at = Date.parse(j.startedAt ?? '');
  return Number.isFinite(at) && startCheck(j.pid, at, HOST_START_SLACK_MS) === 'other' ? 'none' : 'running';
}

/**
 * The monitor's outputs status for the chain (the same shape as the host's outputs.status):
 *   - the studio's forward when it is fresh (FORWARD_FRESH_MS): its real sinks;
 *   - else no host runs: nothing can be live ({ sinks: [] });
 *   - else (a host runs but no fresh forward, or host.json unreadable): UNREADABLE, so the chain holds (fail closed).
 */
export function liveView(dataDir, { nowMs, pidAlive = pidAliveOs, startCheck = defaultStartCheck() }) {
  const fwd = readStudioStatus(dataDir);
  if (fwd && nowMs - fwd.atMs >= 0 && nowMs - fwd.atMs <= FORWARD_FRESH_MS && isPlain(fwd.status)) return fwd.status;
  return hostState(dataDir, { pidAlive, startCheck }) === 'none' ? { sinks: [] } : UNREADABLE;
}

/** For the status card: { running, paused, since } (running = an alive owner record). */
export function monitorView(dataDir, { nowMs = Date.now(), pidAlive = pidAliveOs, startCheck = defaultStartCheck() } = {}) {
  const o = readOwner(dataDir);
  const running = ownerVerdict(o, { nowMs, pidAlive, startCheck }) === 'alive';
  return { running, paused: readPause(dataDir).paused, since: running ? (o.rec.since ?? null) : null };
}
