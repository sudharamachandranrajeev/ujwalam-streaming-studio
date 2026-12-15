// SPDX-License-Identifier: GPL-3.0-or-later
// D540 M1 review (2026-12-15): starts a program that must outlive the process that asks for it. The studio's UI server
// starts the posting tray when the user turns "Keep posting when Ujwalam is closed" on; the launcher ends the server
// with its whole process tree (taskkill /T /F, services/common/kill-tree.mjs) when the studio closes, and a child of the
// server would end with it. So the program is started by a short-lived go-between (this file run by Node), which ends
// at once: the program's parent is then a process that has ended, and no tree kill of the server reaches it.
//   node services/posting/start-detached.mjs <working folder> <program> [args...]
// No console window (D191): the go-between and the program are started hidden.
import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);

/** Starts exe (args) through the go-between. -> the go-between's ChildProcess (it ends at once; nothing to wait for). */
export function startDetached(exe, args = [], { cwd = path.dirname(exe), spawnImpl = spawn, node = process.execPath } = {}) {
  const c = spawnImpl(node, [SELF, cwd, exe, ...args], { cwd, detached: true, stdio: 'ignore', windowsHide: true });
  c.unref?.();
  return c;
}

const isMain = () => { try { return !!process.argv[1] && realpathSync(process.argv[1]) === SELF; } catch { return false; } };
if (isMain()) {
  const [cwd, exe, ...args] = process.argv.slice(2);
  if (!cwd || !exe) process.exit(2);
  try {
    spawn(exe, args, { cwd, detached: true, stdio: 'ignore', windowsHide: true }).on('error', () => process.exit(3)).on('spawn', () => process.exit(0)).unref();
  } catch { process.exit(3); }
}
