// SPDX-License-Identifier: GPL-3.0-or-later
// D540 M1: the Settings toggle "Keep posting when Ujwalam is closed" (flag posting-monitor) on an installed copy.
//   on:  this user's Run key gets "Ujwalam posting" = "<install root>\ujwalam-posting.exe" (starts at sign-in), and the
//        tray program is started now (it does nothing when a monitor already runs).
//   off: the Run value is removed when it starts this copy, and the running monitor is asked to quit.
// The installer (tools/package/ujwalam.iss) writes and removes the same value: a fresh install or an update that finds
// the value turns it on; an update of a copy whose user turned it off leaves it off. A checkout (no install root) is
// never registered: nothing is written to this PC's registry from a dev run or a test (reg and start are seams).
// The tray program is started detached (start-detached.mjs); the launcher's tree kill leaves it alone (by its path,
// trayExeOf). What is reported is that the program was handed the job ("handedOver": Windows started it); a tray of
// the same data folder that still runs keeps the job, and the new one waits for it (the tray's mutex). reg.exe runs
// by its System32 path, never from PATH.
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
