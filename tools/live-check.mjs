#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Is the user's installed studio live or recording right now? Agents run this before any heavy step (builds, tests,
// CI, model loads, ffmpeg): a stream on air must never compete with agent work for the CPU or GPU (2026-11-18: agent
// tests and builds during a live stream lined up with 183 capture-audio restarts).
//   node tools/live-check.mjs        exit 0 = off air, exit 1 = live or recording (sinks listed), exit 2 = unknown
// Rule (same as services/clip/clip_common.py on_air()): no installed host process (an ujwalam-host.exe under a known
// install root: the folder the installer recorded, or the old %LOCALAPPDATA%\Ujwalam) = off air. For each running
// installed host, its own log in <its root>\data\host\logs (host-<start time>.log, named at the host's start): each sink's last
// "live" / "stopped" / "failed" / "dropped" line; "dropped" (retrying) stays live; a live sink counts however old the
// log is, until the host's "exit" line. Unknown (exit 2): an ujwalam-host.exe whose path or start time cannot be read
// (an elevated host), the process list failing, or a running host whose log is missing or unreadable. Read only;
// prints sink ids and states, nothing else from the log.
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installRoots, rootOf } from '../services/common/install-root.mjs';

export const LOG_BIND_SEC = 120;

export function sinkStates(text) {
  const state = new Map();
  for (const m of text.matchAll(/\[host\] sink (\S+) (live|stopped|failed|dropped)\b/g)) state.set(m[1], m[2]);
  return state;
}

export function liveSinks(text) {
  return [...sinkStates(text)].filter(([, s]) => s === 'live' || s === 'dropped').map(([id]) => id);
}

/** The host wrote its "exit" line: the process that owned this log has ended. */
export const hostExited = (text) => /\[host\] exit\b/.test(text);

/** Seconds since 1970 of a UTC "YYYY-MM-DDTHH-MM-SS" stamp (the host's log names, hlog::utc_now), or null. */
export function utcStampSec(s) {
  const m = /^(\d{4})-(\d\d)-(\d\d)T(\d\d)-(\d\d)-(\d\d)$/.exec(s);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) / 1000 : null;
}

/** The log of the host started at startSec: the newest host-<UTC stamp>.log within LOG_BIND_SEC of the start, or
 *  null. Astra review: the name is UTC; reading it as local time missed every log by an hour in summer time. */
export function logForStart(names, startSec) {
  let best = null;
  for (const f of names) {
    const m = /^host-(.+)\.log$/.exec(f);
    const t = m && utcStampSec(m[1]);
    if (t !== null && t !== undefined && Math.abs(t - startSec) <= LOG_BIND_SEC && (!best || t > best.t)) best = { t, f };
  }
  return best && best.f;
}

/** { code, line }. hosts: start times (s) of running installed hosts, [] for none, null when unknown.
 *  readLog(startSec): that host's log text, or null when it has none or cannot be read. */
export function decide(hosts, readLog) {
  if (hosts === null) return { code: 2, line: 'live-check: the studio host process could not be checked; unknown' };
  if (!hosts.length) return { code: 0, line: 'live-check: off air' };
  const live = [];
  for (const start of hosts) {
    const text = readLog(start);
    if (text === null) return { code: 2, line: 'live-check: the studio host runs and its log cannot be read; unknown' };
    if (!hostExited(text)) live.push(...liveSinks(text));
  }
  return live.length ? { code: 1, line: `live-check: LIVE (${live.join(', ')}); do no heavy work` }
    : { code: 0, line: 'live-check: off air (studio open, nothing live)' };
}

/** "exe|start" lines -> [{ start, root }] of the hosts under one of roots; null when a line cannot be read (pure). */
export function hostsFromLines(text, roots) {
  const out = [];
  for (const line of String(text).split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
    const [exe, stamp] = line.split('|');
    if (!exe) return null; // an ujwalam-host.exe whose path cannot be read: maybe the user's
    const root = rootOf(exe, roots);
    if (!root) continue; // a dev or test host from a repo checkout
    if (!/^\d+$/.test(stamp ?? '')) return null; // the start time cannot be read: maybe the user's host
    out.push({ start: Number(stamp), root });
  }
  return out;
}

/** Running installed hosts [{ start (s since 1970, UTC), root (its install root) }], by path, never by name alone:
 *  under any known install root (services/common/install-root.mjs installRoots: the folder the installer recorded,
 *  and the old %LOCALAPPDATA%\Ujwalam). null when any ujwalam-host.exe cannot be resolved or the process list fails.
 *  Codex: the start comes as epoch seconds from Process.StartTime (a FILETIME), never as a local clock stamp, which
 *  repeats an hour each autumn. */
export function installedHosts(roots = installRoots()) {
  if (process.platform !== 'win32' || !roots.length) return null;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "Get-CimInstance Win32_Process -Filter \"Name='ujwalam-host.exe'\" | ForEach-Object { $t = try { [DateTimeOffset]::new([Diagnostics.Process]::GetProcessById($_.ProcessId).StartTime.ToUniversalTime()).ToUnixTimeSeconds() } catch { '' }; '{0}|{1}' -f $_.ExecutablePath, $t }"],
  { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  if (r.status !== 0 || r.error) return null;
  return hostsFromLines(r.stdout, roots);
}

/** The log text of one running host ({ start, root }): <root>\data\host\logs\host-<start>.log, or null. */
export function readHostLog(h) {
  const dir = path.join(h.root, 'data', 'host', 'logs');
  try {
    const f = logForStart(readdirSync(dir), h.start);
    return f ? readFileSync(path.join(dir, f), 'utf8') : null;
  } catch { return null; } // missing folder, or the file went between the listing and the read
}

function main() {
  const { code, line } = decide(installedHosts(), readHostLog);
  console.log(line);
  return code;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main();
