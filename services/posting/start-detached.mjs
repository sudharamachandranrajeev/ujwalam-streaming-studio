// SPDX-License-Identifier: GPL-3.0-or-later
// D540 M1 review (2026-12-15): starts the posting tray so that it outlives the studio. The studio's UI server starts
// the tray when the user turns "Keep posting when Ujwalam is closed" on; the launcher ends the server with its process
// tree when the studio closes. Round 4: the tray is a plain detached child of the server (its own process group, not
// in Node's kill-on-close job), and the launcher's tree kill leaves the tray program and its descendants alone
// (services/common/kill-tree.mjs, by program path; the launcher marks its UI server with the tray's path).
// The tray gets no session secret: every token, key and the parent-pipe marker of the UI server's environment is
// dropped (the tray and the monitor run long after this studio session ended). No console window (D191).
import { spawn } from 'node:child_process';
import path from 'node:path';

/** The environment for the tray: the UI server's, without its session tokens, keys or the parent-pipe marker. */
export function trayEnv(base = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(base)) {
    if (/TOKEN|KEY|SECRET|PASSWORD/i.test(k) || k === 'UJWALAM_PARENT_PIPE') continue;
    out[k] = v;
  }
  return out;
}

/**
 * Starts the tray program exe, detached. -> Promise of { ok, pid } (ok: Windows started the program; whether it runs
 * or hands over to a tray of the same data folder that already runs is the tray's own business: its mutex). Never
 * rejects.
 */
export function startTrayDetached(exe, { spawnImpl = spawn, env = trayEnv() } = {}) {
  return new Promise((resolve) => {
    let c = null; let done = false;
    const end = (ok) => { if (done) return; done = true; resolve({ ok, pid: ok ? c?.pid ?? null : null }); };
    try {
      c = spawnImpl(exe, [], { cwd: path.dirname(exe), detached: true, stdio: 'ignore', windowsHide: true, env });
    } catch { end(false); return; }
    c.once('error', () => end(false));
    c.once('spawn', () => { try { c.unref(); } catch { /* a fake */ } end(true); });
  });
}
