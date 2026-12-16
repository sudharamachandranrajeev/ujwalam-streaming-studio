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
// and a process start time that does not prove another process (checked once per pid and start; unreadable start +
// fresh beat = alive, because only a running monitor writes the beat). The start check is one-way (review 2026-12-15,
// round 3): a recorded start is Node's own clock origin, which comes some time after Windows created the process (a slow
// Node start-up); a reused pid always belongs to a process created later, so only an OS start well AFTER the recorded
// one proves another process. The studio side (monitorOwns, monitorView: the launcher's
// tick and the status card) never asks Windows for a start time (review 2026-12-15: no blocking PowerShell call
// there): a live pid with a fresh beat is enough, because only a running monitor writes the beat.
import { execFile, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { layoutOf } from '../common/install-root.mjs';
import { systemTool } from '../event-core/config.mjs';

export const OWNER_NAME = 'monitor.json';
export const PAUSE_NAME = 'monitor-pause.json';
export const QUIT_NAME = 'monitor-quit.json';
export const STUDIO_STATUS_NAME = 'studio-outputs.json';
export const INBOX_DIR = 'monitor-inbox';
/** The monitor rewrites its record this often; a record older than STALE_MS is stale (the studio takes over). */
export const BEAT_MS = 30 * 1000;
export const STALE_MS = 3 * BEAT_MS;
/** An OS start time this much later than a recorded start proves another process (a reused pid). */
export const START_SLACK_MS = 5000;
/** The studio forwards its outputs status at most every 2 s; older than this it no longer counts. */
export const FORWARD_FRESH_MS = 20 * 1000;
/** A "same process" start check is asked again after this (a crash and a reused pid are caught by then). */
export const SAME_TTL_MS = 10 * 60 * 1000;
/** An unreadable start time is asked again only after this (one hidden PowerShell call per answer, never per tick). */
export const UNKNOWN_TTL_MS = 60 * 1000;
/** The live check's answer when the outputs cannot be read: no sinks array, so liveBlock says unreadable (hold). */
export const UNREADABLE = Object.freeze({ unreadable: true });
/** The live check's answer while another installed Ujwalam's host runs (its stream state is not readable here: hold). */
export const OTHER_HOST = Object.freeze({ unreadable: true, otherHost: true });
/** This process's start time (ms), as auto-chain.mjs records it. */
export const MY_START = Math.round(performance.timeOrigin);

const procStartArgs = (pid) => ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${Number(pid)} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`];
const powershellExe = () => systemTool('WindowsPowerShell', 'v1.0', 'powershell.exe');

/** Another process's start time (ms) or null (unknown). Windows: one hidden PowerShell call (D191), by its System32
 *  path; elsewhere null. Blocks: only for the monitor's own checks, never on the studio's tick (osProcStartAsync).
 *  (Moved here from auto-chain.mjs, which imports it, so the monitor's lock module loads without the posting chain.) */
export function osProcStart(pid) {
  if (process.platform !== 'win32' || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    const r = spawnSync(powershellExe(), procStartArgs(pid), { windowsHide: true, encoding: 'utf8', timeout: 10000 });
    const t = Date.parse(String(r.stdout ?? '').trim());
    return r.status === 0 && Number.isFinite(t) ? t : null;
  } catch { return null; }
}

/** osProcStart without blocking the event loop (the posting lock's dead-holder check runs on the studio's tick). */
export function osProcStartAsync(pid) {
  if (process.platform !== 'win32' || !Number.isInteger(pid) || pid <= 0) return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      execFile(powershellExe(), procStartArgs(pid), { windowsHide: true, encoding: 'utf8', timeout: 10000 }, (err, stdout) => {
        const t = Date.parse(String(stdout ?? '').trim());
        resolve(!err && Number.isFinite(t) ? t : null);
      });
    } catch { resolve(null); }
  });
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

/** 'same' | 'other' for an OS start time t and a recorded start (Node's clock origin, or host.json's startedAt: both
 *  taken some time after the process was created). One-way: only a process created AFTER the recorded start (beyond
 *  slack) is provably another one (a reused pid); any earlier creation may be a slow start-up of the same process. */
export const startVerdict = (t, start, slack = START_SLACK_MS) => (t - start > slack ? 'other' : 'same');

/**
 * A start-time check with memory: (pid, recordedStart, slack) -> 'same' | 'other' | 'unknown'. procStart(pid) is the
 * OS start time in ms (null = unreadable; one hidden PowerShell call on Windows, so answers are kept: 'other' for good,
 * 'same' for SAME_TTL_MS, 'unknown' for UNKNOWN_TTL_MS). This process is answered from MY_START.
 */
export function createStartCheck({ procStart = osProcStart, nowMs = Date.now } = {}) {
  const memo = new Map();
  return (pid, start, slack = START_SLACK_MS) => {
    if (!Number.isFinite(start)) return 'unknown';
    if (pid === process.pid) return startVerdict(MY_START, start, slack);
    const k = `${pid}:${start}:${slack}`;
    const m = memo.get(k);
    if (m && (m.v === 'other' || nowMs() - m.at < (m.v === 'same' ? SAME_TTL_MS : UNKNOWN_TTL_MS))) return m.v;
    const t = procStart(pid);
    const v = Number.isFinite(t) ? startVerdict(t, start, slack) : 'unknown';
    if (memo.size > 64) memo.clear();
    memo.set(k, { v, at: nowMs() });
    return v;
  };
}
let sharedCheck = null;
/** One start check per process (keeps its answers between calls). The monitor's side only. */
export const defaultStartCheck = () => (sharedCheck ??= createStartCheck());
/** The studio's side: no start time is asked (a live pid and a fresh beat; see the header). */
export const NO_START_CHECK = () => 'unknown';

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

/** True while a posting monitor owns posting (the studio then defers its chain to it). Studio side: no start check. */
export function monitorOwns(dataDir, { nowMs = Date.now(), pidAlive = pidAliveOs, startCheck = NO_START_CHECK } = {}) {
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

/**
 * The heartbeat: rewrites the record with beatAt = nowMs while it is still this token's.
 * -> 'ok' | 'lost' (a readable record with another token: another monitor took over) | 'retry' (the file is missing,
 * torn or cannot be read or written now: tried again on the next tick; the monitor claims again after STALE_MS).
 * Conditional write: the new record goes to a temp file, the record is read again and the temp file is renamed over it
 * only when it still carries this token (a takeover in between wins).
 */
export function beatOwner(dataDir, token, nowMs) {
  const f = fileOf(dataDir, OWNER_NAME);
  const { raw, rec } = readOwner(dataDir);
  if (raw === null || !rec) return 'retry';
  if (rec.token !== token) return 'lost';
  const tmp = `${f}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try { writeFileSync(tmp, JSON.stringify({ ...rec, beatAt: nowMs })); } catch { try { rmSync(tmp, { force: true }); } catch { /* gone */ } return 'retry'; }
  const again = readOwner(dataDir);
  if (again.rec?.token !== token) {
    try { rmSync(tmp, { force: true }); } catch { /* removed later */ }
    return again.rec ? 'lost' : 'retry';
  }
  try { renameSync(tmp, f); return 'ok'; } catch { try { rmSync(tmp, { force: true }); } catch { /* gone */ } return 'retry'; }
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
/** Where the clip jobs' run folders live (record-clips.mjs clipRunSpec workRoot: <dataDir>\clips\runs\<job>). */
export const runsRootOf = (dataDir) => path.join(dataDir, 'clips', 'runs');
/** A hand-over names a run folder inside this data folder's clips\runs, after links are resolved (review 2026-12-15:
 *  the inbox is a file other programs could write; the chain packages only what lies under the clips root). */
export function runDirOk(dataDir, runDir) {
  if (typeof runDir !== 'string' || !path.isAbsolute(runDir) || runDir.length > RUN_DIR_MAX) return false;
  try {
    const root = realpathSync(runsRootOf(dataDir));
    const real = realpathSync(runDir);
    const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
    return norm(real).startsWith(norm(root) + path.sep);
  } catch { return false; }
}
/** The studio hands a finished clip job to the monitor. */
export function addAfterRun(dataDir, runDir, nowMs) {
  if (!runDirOk(dataDir, runDir)) throw new Error('bad run folder');
  const name = `${String(nowMs).padStart(15, '0')}-${randomUUID().slice(0, 8)}.json`;
  writeAtomic(path.join(dirOf(dataDir), INBOX_DIR, name), { runDir, atMs: nowMs });
}
/** The waiting hand-overs, oldest first: [{ file, runDir }]. A malformed one, or one outside the clips root, is removed. */
export function listAfterRuns(dataDir) {
  const dir = path.join(dirOf(dataDir), INBOX_DIR);
  let names = [];
  try { names = readdirSync(dir).filter((n) => n.endsWith('.json')).sort(); } catch { return []; }
  const out = [];
  for (const n of names) {
    const file = path.join(dir, n);
    const j = parse(readRaw(file));
    if (!isPlain(j) || !runDirOk(dataDir, j.runDir)) { try { rmSync(file, { force: true }); } catch { /* next time */ } continue; }
    out.push({ file, runDir: j.runDir });
  }
  return out;
}
export const doneAfterRun = (file) => { try { rmSync(file, { force: true }); } catch { /* tried again: afterRun skips packaged files */ } };

/**
 * This data folder's libobs host (host.json, written by ujwalam-host.exe itself): { state: 'none' | 'running' |
 * 'unreadable', pid }. One-way start check (fail closed): only a process created after host.json's startedAt is
 * provably not that host. scan (the monitor): { list, atMs } from the tray's process scan; the host's start time comes
 * from it (no PowerShell call); a live pid that is no ujwalam-host.exe in a scan that arrived more than
 * START_SLACK_MS after host.json's startedAt is another program now. Without a scan (the studio's Open dashboard click): startCheck.
 */
function hostOf(dataDir, { pidAlive, startCheck, scan = null }) {
  const raw = readRaw(path.join(dataDir, 'host.json'));
  if (raw === null) return { state: 'none', pid: null };
  const j = parse(raw);
  if (!isPlain(j) || !Number.isInteger(j.pid) || j.pid <= 0) return { state: 'unreadable', pid: null };
  if (!pidAlive(j.pid)) return { state: 'none', pid: null };
  const at = Date.parse(j.startedAt ?? '');
  const none = { state: 'none', pid: null }; const running = { state: 'running', pid: j.pid };
  if (scan && Array.isArray(scan.list)) {
    const e = scan.list.find((h) => h?.pid === j.pid);
    if (e) return Number.isFinite(e.start) && Number.isFinite(at) && startVerdict(e.start, at) === 'other' ? none : running;
    // Missing from the scan: another program now, but only when the scan surely came after the host started (atMs:
    // the tray's own UTC clock, read just before it listed the processes; START_SLACK_MS is the margin).
    return Number.isFinite(at) && Number.isFinite(scan.atMs) && scan.atMs - at > START_SLACK_MS ? none : running;
  }
  return Number.isFinite(at) && startCheck(j.pid, at, START_SLACK_MS) === 'other' ? none : running;
}

/**
 * The studio's libobs host: 'none' (no host.json, or its process is gone or is another process now), 'running', or
 * 'unreadable' (a host.json that cannot be read: hold).
 */
export function hostState(dataDir, { pidAlive = pidAliveOs, startCheck = defaultStartCheck() } = {}) {
  return hostOf(dataDir, { pidAlive, startCheck }).state;
}

/** The host program's file name: the tray's process scan lists every process of this name (monitor.mjs). */
export const HOST_EXE_NAME = 'ujwalam-host.exe';

/**
 * The tray's process scan line (ujwalam-posting.exe sends one every 10 s), stamped with the tray's UTC clock (ms since
 * 1970) taken before the scan:
 *   "hosts @<ms>"                            no host process runs
 *   "hosts @<ms> <pid>*<startMs>*<exe>|..."  each running ujwalam-host.exe (exe empty: its path could not be read)
 *   "hosts @<ms> ?"                          the process list could not be read
 * -> { atMs, list: [{ pid, start, exe }] | null (unreadable) } | null (no line of this shape, or no time: unreadable).
 * '*' and '|' cannot occur in a Windows path.
 */
export function parseHostsLine(line) {
  const h = /^hosts @(\d{1,16})(?: (.*))?$/.exec(String(line ?? ''));
  if (!h) return null;
  const atMs = Number(h[1]);
  const body = h[2] ?? '';
  if (body === '?') return { atMs, list: null };
  if (body === '') return { atMs, list: [] };
  const list = [];
  for (const part of body.split('|')) {
    const m = /^(\d{1,10})\*(\d{0,16})\*(.*)$/.exec(part);
    if (!m) return { atMs, list: null };
    list.push({ pid: Number(m[1]), start: m[2] ? Number(m[2]) : null, exe: m[3] });
  }
  return { atMs, list };
}

/**
 * True only when exe is proven to be a repo checkout's build (a developer's or an agent's test, as tools/live-check.mjs
 * leaves those out); anything else holds posting. Proof (review 2026-12-15, round 4; a .git folder alone is not, it may
 * be a dotfiles repo at the profile or C:\.git):
 *   - no install root above it (layoutOf: ujwalam-install.json or current.txt in any folder above);
 *   - the repo build layout <repo>\out\<...>\build\ujwalam-host.exe (at most 4 folders between out and build);
 *   - <repo>\.git (a folder, or a worktree's file) AND <repo>\package.json whose name is "ujwalam".
 * Answers are kept per folder (a few file checks once per host path).
 */
export function createCheckoutTest({ exists = existsSync, readText = (f) => readFileSync(f, 'utf8'), layout = layoutOf } = {}) {
  const memo = new Map();
  const isFile = (f) => exists(f);
  const prove = (exe) => {
    const p = path.resolve(String(exe));
    if (path.basename(p).toLowerCase() !== HOST_EXE_NAME) return false;
    const build = path.dirname(p);
    if (path.basename(build).toLowerCase() !== 'build') return false;
    for (let d = build, i = 0; i < 64; i++) {
      if (layout(d, { isFile })) return false; // inside an install
      const up = path.dirname(d);
      if (up === d) break;
      d = up;
    }
    let out = path.dirname(build);
    for (let i = 0; i < 5 && path.basename(out).toLowerCase() !== 'out'; i++) {
      const up = path.dirname(out);
      if (up === out) return false;
      out = up;
    }
    if (path.basename(out).toLowerCase() !== 'out') return false;
    const repo = path.dirname(out);
    if (!exists(path.join(repo, '.git'))) return false;
    try { return JSON.parse(readText(path.join(repo, 'package.json')))?.name === 'ujwalam'; } catch { return false; }
  };
  return (exe) => {
    const k = path.resolve(String(exe)).toLowerCase();
    if (memo.has(k)) return memo.get(k);
    const v = prove(exe);
    if (memo.size > 64) memo.clear();
    memo.set(k, v);
    return v;
  };
}
let sharedCheckout = null;
const defaultCheckoutTest = () => (sharedCheckout ??= createCheckoutTest());

/**
 * Other Ujwalam hosts (review 2026-12-15: a stream from another copy of Ujwalam must hold posting too). list: the
 * tray's scan, or null (none fresh). -> 'none' | 'running' | 'unknown'. Round 3: EVERY running ujwalam-host.exe holds
 * except this data folder's own host (ownPid, judged by liveView from host.json and the studio's forward) and a host
 * proven to run from a repo checkout (isCheckout: a .git folder above it). A host whose path cannot be read (an
 * elevated one) may be the user's: 'unknown' (hold).
 */
export function otherHosts(list, { ownPid = null, isCheckout = defaultCheckoutTest() } = {}) {
  if (!Array.isArray(list)) return 'unknown';
  let out = 'none';
  for (const h of list) {
    if (ownPid !== null && h?.pid === ownPid) continue;
    if (!h?.exe) return 'unknown';
    if (!isCheckout(h.exe)) out = 'running';
  }
  return out;
}

/**
 * The monitor's outputs status for the chain (the same shape as the host's outputs.status):
 *   - no fresh process scan: UNREADABLE (hold);
 *   - another Ujwalam host runs (any but this data folder's and a repo checkout's): OTHER_HOST (hold); a host whose
 *     path cannot be read: UNREADABLE (hold);
 *   - else the studio's forward when it is fresh (FORWARD_FRESH_MS): its real sinks;
 *   - else no host of this data folder runs: nothing can be live ({ sinks: [] });
 *   - else (a host runs but no fresh forward, or host.json unreadable): UNREADABLE, so the chain holds (fail closed).
 * hosts: the tray's latest scan while fresh (parseHostsLine), else null; hostsAtMs: when the tray took it (its UTC
 * stamp).
 * No PowerShell call: the host's start time comes from the scan.
 */
export function liveView(dataDir, { nowMs, pidAlive = pidAliveOs, hosts = null, hostsAtMs = null, isCheckout }) {
  if (!Array.isArray(hosts)) return UNREADABLE;
  const own = hostOf(dataDir, { pidAlive, scan: { list: hosts, atMs: hostsAtMs } });
  const other = otherHosts(hosts, { ownPid: own.state === 'running' ? own.pid : null, ...(isCheckout ? { isCheckout } : {}) });
  if (other === 'running') return OTHER_HOST;
  if (other === 'unknown') return UNREADABLE;
  const fwd = readStudioStatus(dataDir);
  if (fwd && nowMs - fwd.atMs >= 0 && nowMs - fwd.atMs <= FORWARD_FRESH_MS && isPlain(fwd.status)) return fwd.status;
  return own.state === 'none' ? { sinks: [] } : UNREADABLE;
}

/** For the status card: { running, paused, since } (running = an alive owner record). Studio side: no start check. */
export function monitorView(dataDir, { nowMs = Date.now(), pidAlive = pidAliveOs, startCheck = NO_START_CHECK } = {}) {
  const o = readOwner(dataDir);
  const running = ownerVerdict(o, { nowMs, pidAlive, startCheck }) === 'alive';
  return { running, paused: readPause(dataDir).paused, since: running ? (o.rec.since ?? null) : null };
}
