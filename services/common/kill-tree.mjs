// SPDX-License-Identifier: GPL-3.0-or-later
// Ends a child process AND everything it started (user 2026-11-09, D311 proposed). On Windows child.kill() ends only
// the one process (TerminateProcess): a clip job's Python ends, its ffmpeg children run on, hidden, after Ujwalam
// closed. taskkill /T /F ends the whole tree. taskkill is run by its absolute System32 path (never from PATH), with
// no console window (D191). Elsewhere the child is sent SIGKILL (its group when it leads one).
// D540 M1 review (2026-12-15, round 4): a tree kill can spare programs (spare: their full paths). The posting tray is
// started by the studio's UI server and must outlive the studio, so the launcher marks its UI server with the tray's
// path (child.spareExes). Then this file walks the tree itself from one process list (pid, parent pid, creation time,
// program path): a process is a child only when its parent pid matches AND it was created no earlier than that parent
// (a recycled parent pid never adopts anything), a spared program and everything below it are left alone, and
// taskkill /F runs only for the pids found, without /T. A child started while the kill runs is caught by a second
// look (at most 3). When the process list cannot be read, the whole tree is ended as before (taskkill /T).
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { systemTool } from '../event-core/config.mjs';

/** Every process: "pid|parent pid|creation ms since 1970 (UTC)|program path" per line (Win32_Process). */
export const SNAPSHOT_PS = "Get-CimInstance Win32_Process | ForEach-Object { $c = if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { '' }; '{0}|{1}|{2}|{3}' -f $_.ProcessId, $_.ParentProcessId, $c, $_.ExecutablePath }";

/** -> [{ pid, ppid, created (ms | NaN), exe }] from SNAPSHOT_PS output; null when it holds no process. */
export function parseSnapshot(text) {
  const out = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = /^(\d+)\|(\d+)\|(\d*)\|(.*)$/.exec(line.trim());
    if (m) out.push({ pid: Number(m[1]), ppid: Number(m[2]), created: m[3] ? Number(m[3]) : Number.NaN, exe: m[4] });
  }
  return out.length ? out : null;
}

/** The process list (Windows; PowerShell by its System32 path, hidden). -> parseSnapshot's answer, null when unreadable. */
export function processSnapshot({ spawnSyncFn = spawnSync } = {}) {
  let ps;
  try { ps = systemTool('WindowsPowerShell', 'v1.0', 'powershell.exe'); } catch { return null; }
  const r = spawnSyncFn(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', SNAPSHOT_PS], { windowsHide: true, timeout: 20_000, encoding: 'utf8' });
  return r?.status === 0 && !r.error ? parseSnapshot(r.stdout) : null;
}

const norm = (p) => path.win32.resolve(String(p)).toLowerCase();

/**
 * Is c a child of parent { pid, created }? Its parent pid matches, it was created no earlier than the parent, and the
 * pid's current owner (if another process has it now) was not created before c (else c is that one's child).
 */
function childOf(c, parent, byPid) {
  if (c.ppid !== parent.pid || c.pid === parent.pid) return false;
  if (!Number.isFinite(c.created) || !Number.isFinite(parent.created) || c.created < parent.created) return false;
  const cur = byPid.get(parent.pid);
  return !(cur && cur.created !== parent.created && cur.created <= c.created);
}

/**
 * The processes to end below (and including) the roots, from one process list. roots: [{ pid, created }]; spare:
 * program paths left alone with everything below them. -> { kill: [{ pid, created }], spared: [pid] }.
 */
export function treePlan(roots, procs, spare = []) {
  const keep = new Set(spare.map(norm));
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const kill = []; const spared = []; const seen = new Set();
  const queue = [...roots];
  for (const r of roots) { seen.add(`${r.pid}:${r.created}`); kill.push(r); }
  while (queue.length) {
    const p = queue.shift();
    for (const c of procs) {
      const k = `${c.pid}:${c.created}`;
      if (seen.has(k) || !childOf(c, p, byPid)) continue;
      seen.add(k);
      if (c.exe && keep.has(norm(c.exe))) { spared.push(c.pid); continue; }
      kill.push({ pid: c.pid, created: c.created }); queue.push(c);
    }
  }
  return { kill, spared };
}

/** taskkill /F for these pids only (no /T), in batches. */
function taskkillPids(pids, spawnSyncFn) {
  let exe;
  try { exe = systemTool('taskkill.exe'); } catch { return false; }
  for (let i = 0; i < pids.length; i += 32) {
    const args = ['/F'];
    for (const pid of pids.slice(i, i + 32)) args.push('/PID', String(pid));
    spawnSyncFn(exe, args, { windowsHide: true, timeout: 15_000, encoding: 'utf8' });
  }
  return true;
}

/**
 * Ends pid and its descendants except the spared programs and what runs below them (Windows). -> true when nothing
 * of the tree is left, false when it could not be ended; null when the process list could not be read (the caller
 * ends the whole tree instead).
 */
export function killTreeSparing(pid, spare, { spawnSyncFn = spawnSync, snapshot = () => processSnapshot({ spawnSyncFn }) } = {}) {
  let procs = snapshot();
  if (!procs) return null;
  const root = procs.find((p) => p.pid === pid);
  if (!root) return true; // already gone
  const ended = [];
  let roots = [{ pid: root.pid, created: root.created }];
  for (let pass = 0; pass < 3 && roots.length; pass++) {
    const { kill } = treePlan(roots, procs, spare);
    if (!taskkillPids(kill.map((k) => k.pid), spawnSyncFn)) return false;
    ended.push(...kill);
    procs = snapshot();
    if (!procs) return false;
    const byPid = new Map(procs.map((p) => [p.pid, p]));
    // A process of the tree still there (the same pid AND creation time), or a child one of them started meanwhile.
    const known = new Set(ended.map((k) => `${k.pid}:${k.created}`));
    const left = ended.filter((k) => byPid.get(k.pid)?.created === k.created);
    const late = procs.filter((c) => !known.has(`${c.pid}:${c.created}`) && ended.some((k) => childOf(c, k, byPid)) && !(c.exe && spare.map(norm).includes(norm(c.exe))));
    roots = [...left, ...late.map((c) => ({ pid: c.pid, created: c.created }))];
  }
  return roots.length === 0;
}

/**
 * Ends pid and its descendants. Returns true when the tree was ended (or was already gone), false when it could not
 * be ended. spare: program paths to leave running with their descendants (Windows; killTreeSparing). opts: { platform,
 * spawnSyncFn, kill, snapshot } for tests.
 */
export function killTree(pid, { platform = process.platform, spawnSyncFn = spawnSync, kill = process.kill.bind(process), spare = [], snapshot } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (platform === 'win32' && spare.length) {
    const r = killTreeSparing(pid, spare, { spawnSyncFn, ...(snapshot ? { snapshot } : {}) });
    if (r !== null) return r;
  }
  if (platform === 'win32') {
    let exe;
    try { exe = systemTool('taskkill.exe'); } catch { exe = null; }
    if (exe) {
      const r = spawnSyncFn(exe, ['/T', '/F', '/PID', String(pid)], { windowsHide: true, timeout: 15_000, encoding: 'utf8' });
      // 0: ended; 128: no such process (already gone). Anything else: try the plain kill below.
      if (r?.status === 0 || r?.status === 128) return true;
    }
  }
  try { kill(platform === 'win32' ? pid : -pid, 'SIGKILL'); return true; } catch (e) {
    if (e?.code === 'ESRCH') return true;
    try { kill(pid, 'SIGKILL'); return true; } catch (e2) { return e2?.code === 'ESRCH'; }
  }
}

/**
 * Whether a ChildProcess has exited. Node sets exitCode OR signalCode when it reaps the process, before 'exit' fires; a
 * child ended by a signal (child.kill()) has exitCode null and signalCode set. Until then libuv holds the process
 * handle open, so Windows cannot give its PID to another process: the PID is only targeted while it is still ours.
 */
export const hasExited = (child) => (child.exitCode !== null && child.exitCode !== undefined) || (child.signalCode !== null && child.signalCode !== undefined);

/** killTree for a ChildProcess that may already have exited; never throws. An exited child's PID is never targeted
 *  (it may belong to another process by now). child.spareExes (set by the launcher on its UI server): programs the
 *  tree kill leaves running (the posting tray). */
export function killChildTree(child, opts) {
  if (!child || hasExited(child)) return true;
  if (!Number.isInteger(child.pid)) { try { child.kill(); } catch { /* gone */ } return true; }
  const spare = opts?.spare ?? (Array.isArray(child.spareExes) ? child.spareExes : []);
  const ok = killTree(child.pid, { ...opts, spare });
  if (!ok) { try { child.kill(); } catch { /* gone */ } }
  return ok;
}
