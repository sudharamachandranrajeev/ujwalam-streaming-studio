// SPDX-License-Identifier: GPL-3.0-or-later
// D540 M1: the Settings toggle "Keep posting when Ujwalam is closed" (flag posting-monitor) on an installed copy.
//   on:  this user's Run key gets "Ujwalam posting" = "<install root>\ujwalam-posting.exe" (starts at sign-in), and the
//        tray program is started now (it does nothing when a monitor already runs).
//   off: the Run value is removed when it starts this copy, and the running monitor is asked to quit.
// The installer (tools/package/ujwalam.iss) writes and removes the same value: a fresh install or an update that finds
// the value turns it on; an update of a copy whose user turned it off leaves it off. A checkout (no install root) is
// never registered: nothing is written to this PC's registry from a dev run or a test (reg and start are seams).
// Round 5 (fourth review): the LAUNCHER applies the toggle, not the UI server. The UI server asks over its IPC
// channel (keepPostingClient -> serveKeepPosting) and the launcher writes the Run value and starts the tray program
// detached (start-detached.mjs) with its own install root (it knows REPO; a UI server swapped in from
// <data>\live\releases\ runs from another folder) and its own data folder. So the tray is no child of the UI server,
// which the launcher ends with its tree. Without a launcher (a UI server run alone) nothing is applied: the toggle is
// saved and the reason is logged. What is reported is that the program was handed the job ("handedOver": Windows
// started it); a tray of the same data folder that still runs keeps the job, and the new one waits for it (the tray's
// mutex). reg.exe runs by its System32 path, never from PATH.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installRootOf, layoutOf } from '../common/install-root.mjs';
import { systemTool } from '../event-core/config.mjs';
import { requestQuit } from './monitor-owner.mjs';
import { startTrayDetached } from './start-detached.mjs';

/** The setting's flag id (data/flags.json, a Settings toggle, on by default: D540). */
export const MONITOR_FLAG = 'posting-monitor';
export const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
export const RUN_VALUE = 'Ujwalam posting';
export const TRAY_EXE = 'ujwalam-posting.exe';

const PROGRAM = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** The one-folder install root this program runs from (1.0.4 on), else null (a checkout or an unzipped build). */
export function installedRoot(program = PROGRAM, { layout = layoutOf } = {}) {
  const r = installRootOf(program);
  return r && layout(r) === 'single' ? r : null;
}

/** The tray program of an install root. */
export const trayExeOf = (root) => path.join(root, TRAY_EXE);

/** The Run value's data for a root. */
export const runCommand = (root) => `"${path.join(root, TRAY_EXE)}"`;

/** reg.exe (System32), hidden. -> { status, stdout }; status null when it could not run. */
export function regExe(args) {
  let exe;
  try { exe = systemTool('reg.exe'); } catch { return { status: null, stdout: '' }; }
  const r = spawnSync(exe, args, { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  return { status: r.error ? null : r.status, stdout: String(r.stdout ?? '') };
}

/** Does the Run value start this root's tray program? (reg query output; a path reg cannot print reads as no.) */
export function runPointsInto(stdout, root) {
  const m = /^\s*Ujwalam posting\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/m.exec(String(stdout ?? ''));
  if (!m) return false;
  const exe = m[1].replace(/^"|"$/g, '').replace(/".*$/, '');
  return path.resolve(exe).toLowerCase() === path.join(root, TRAY_EXE).toLowerCase();
}

/** -> Promise of true when Windows started the tray program. */
const startTray = async (exe) => (await startTrayDetached(exe)).ok;

/**
 * -> Promise of { applied: false, why: 'not-installed' | 'no-tray-exe' } | { applied: true, registered: bool,
 * handedOver?: bool }. handedOver: true only when start(exe) reported that the program was started (not that it
 * posts: an older tray of the same data folder may still hold the job for up to 30 s). Never rejects: a failed
 * registry write is reported (the toggle itself is saved either way).
 */
export async function applyKeepPosting({ on, dataDir, root = installedRoot(), reg = regExe, start = startTray, exists = existsSync, nowMs = Date.now() }) {
  if (!root) return { applied: false, why: 'not-installed' };
  const exe = trayExeOf(root);
  if (on) {
    if (!exists(exe)) return { applied: false, why: 'no-tray-exe' };
    const w = reg(['add', RUN_KEY, '/v', RUN_VALUE, '/t', 'REG_SZ', '/d', runCommand(root), '/f']);
    let handedOver = false;
    try { handedOver = (await start(exe)) === true; } catch { handedOver = false; }
    return { applied: true, registered: w.status === 0, handedOver };
  }
  const q = reg(['query', RUN_KEY, '/v', RUN_VALUE]);
  let removed = false;
  if (q.status === 0 && runPointsInto(q.stdout, root)) removed = reg(['delete', RUN_KEY, '/v', RUN_VALUE, '/f']).status === 0;
  try { if (dataDir) requestQuit(dataDir, nowMs); } catch { /* the monitor also checks the setting on its heartbeat */ }
  return { applied: true, registered: false, removed };
}

/** The IPC message type between the launcher and its UI server processes for the toggle. */
export const KEEP_POSTING_MSG = 'ujwalam-keep-posting';

/** One short code for applyKeepPosting's answer (the IPC reply and the log). */
export function keepPostingCode(r, on) {
  if (!r?.applied) return typeof r?.why === 'string' ? r.why : 'failed';
  return on ? (r.handedOver ? 'handed-over' : 'not-started') : 'off';
}

/**
 * Launcher: applies the toggle for a UI server process on its IPC channel ({ t, id, op: 'apply', on }), with the
 * launcher's install root and data folder (never the asking process's). Reply: { t, id, ok, code, ...answer }; ok: on
 * and the tray handed over, or off applied.
 */
export function serveKeepPosting(child, { root, dataDir, apply = applyKeepPosting }) {
  child.on('message', (m) => {
    if (m?.t !== KEEP_POSTING_MSG || !Number.isInteger(m.id)) return;
    const reply = (r) => { try { if (child.connected) child.send({ t: KEEP_POSTING_MSG, id: m.id, ...r }); } catch { /* the UI server times out */ } };
    if (m.op !== 'apply' || typeof m.on !== 'boolean') { reply({ ok: false, code: 'bad-request', applied: false, why: 'bad-request' }); return; }
    Promise.resolve().then(() => apply({ on: m.on, dataDir, root })).then((r) => {
      const code = keepPostingCode(r, m.on);
      reply({ ...r, ok: code === 'handed-over' || code === 'off', code });
    }, () => reply({ ok: false, code: 'failed', applied: false, why: 'failed' }));
  });
}

/**
 * UI server: the toggle applied by the launcher over this process's IPC channel. -> { apply({ on }) -> Promise of the
 * launcher's answer }; without a launcher link (a UI server run alone) apply answers { applied: false, why:
 * 'no-launcher' }. Never rejects; no answer within timeoutMs reads as { applied: false, why: 'no-answer' }.
 */
export function keepPostingClient({ proc = process, timeoutMs = 60_000 } = {}) {
  const linked = () => typeof proc.send === 'function' && proc.connected === true;
  let seq = 0;
  const waiting = new Map();
  if (typeof proc.on === 'function') {
    proc.on('message', (m) => {
      if (m?.t !== KEEP_POSTING_MSG || !waiting.has(m.id)) return;
      const done = waiting.get(m.id); waiting.delete(m.id); done(m);
    });
  }
  return {
    apply({ on }) {
      return new Promise((resolve) => {
        if (!linked()) { resolve({ applied: false, why: 'no-launcher', ok: false, code: 'no-launcher' }); return; }
        const id = ++seq;
        const t = setTimeout(() => { waiting.delete(id); resolve({ applied: false, why: 'no-answer', ok: false, code: 'no-answer' }); }, timeoutMs);
        waiting.set(id, (m) => { clearTimeout(t); const { t: _t, id: _id, ...r } = m; resolve(r); });
        try { proc.send({ t: KEEP_POSTING_MSG, id, op: 'apply', on: on === true }); } catch { clearTimeout(t); waiting.delete(id); resolve({ applied: false, why: 'no-launcher', ok: false, code: 'no-launcher' }); }
      });
    },
  };
}

/** The log line's text for an answer that applied nothing. */
export const keepPostingWhy = (why) => ({
  'not-installed': 'not an installed copy: nothing registered, the tray program not started',
  'no-tray-exe': 'the tray program is missing from the install: nothing registered',
  'no-launcher': 'no launcher (the UI server runs alone): nothing registered, the tray program not started',
  'no-answer': 'the launcher did not answer: nothing known about the sign-in start or the tray program',
}[why] ?? `not applied (${why})`);
