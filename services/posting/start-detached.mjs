// SPDX-License-Identifier: GPL-3.0-or-later
// D540 M1 review (2026-12-15): starts the posting tray so that it outlives the process that asks for it. The studio's
// UI server starts the tray when the user turns "Keep posting when Ujwalam is closed" on; the launcher ends the server
// with its whole process tree (taskkill /T /F, services/common/kill-tree.mjs) when the studio closes.
// Round 3: a short-lived go-between alone is not enough. taskkill /T finds children by their recorded parent pid, and
// no Microsoft document says it checks creation times, so a later process of the server's tree that got the ended
// go-between's pid could pull the tray into the tree. The tray program itself does the hand-over instead:
// `ujwalam-posting.exe --detach` starts a new copy of itself with Windows Explorer as its parent
// (PROC_THREAD_ATTRIBUTE_PARENT_PROCESS: Explorer's token and job too) and ends; its exit code says whether that worked
// (0 = started). The new copy waits for an older tray of the same data folder to end (its mutex, about 30 s) and runs.
// No console window (D191).
import { spawn } from 'node:child_process';
import path from 'node:path';

export const DETACH_ARG = '--detach';
/** The hand-over ends within milliseconds; this only caps a hung one (it is not ended: it is the user's program). */
export const DETACH_WAIT_MS = 30 * 1000;

/**
 * Starts the tray program exe through its --detach hand-over. -> Promise of { ok, code, pid } (ok = the hand-over
 * exited with 0: the tray runs under Explorer; pid: the hand-over's, which has ended when ok). Never rejects.
 */
export function startTrayDetached(exe, { spawnImpl = spawn, timers = globalThis, waitMs = DETACH_WAIT_MS } = {}) {
  return new Promise((resolve) => {
    let done = false; let cap = null; let c = null;
    const end = (ok, code) => { if (done) return; done = true; if (cap !== null) timers.clearTimeout(cap); resolve({ ok, code, pid: c?.pid ?? null }); };
    try { c = spawnImpl(exe, [DETACH_ARG], { cwd: path.dirname(exe), stdio: 'ignore', windowsHide: true }); } catch { end(false, null); return; }
    c.once('error', () => end(false, null));
    c.once('exit', (code) => end(code === 0, code));
    cap = timers.setTimeout(() => end(false, null), waitMs);
    cap?.unref?.();
  });
}
