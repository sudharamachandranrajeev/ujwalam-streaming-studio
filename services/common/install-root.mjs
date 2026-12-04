// SPDX-License-Identifier: GPL-3.0-or-later
// Where an installed Ujwalam lives (Inno Setup installer, 2026-12-04). The one place in JavaScript that knows it;
// Python: services/clip/install_root.py, C++: app/common/install_root.h (same rules, keep them in step).
//
// An install root holds current.txt (the version that runs), the version folders <root>\<version>\, data\ (the user's
// settings and history), ujwalam-start.exe and Ujwalam.cmd. The user picks the root in the installer; the app finds it
// from where its own files are: a version folder's parent that holds current.txt. %LOCALAPPDATA%\Ujwalam is only the
// default of the old setup (1.0.1 and older), used when a build does not sit in an install root (an unzipped build).
// A repo checkout never uses any of this: it runs from the repo with its own --data-dir.
//
// Tools that must know whether the user's studio runs (live-check, CI guards, the install guard) look in every known
// root: the one the Inno installer recorded (HKCU uninstall key <APP_ID>_is1, value InstallLocation; read only) and
// the old default.
import { spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';

/** Inno Setup AppId (tools/package/ujwalam.iss writes {{5846DED5-...}): never change it, upgrades find the install by it. */
export const APP_ID = '{5846DED5-EBCD-485F-80F5-D54947A72EB1}';
export const UNINSTALL_KEY = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${APP_ID}_is1`;

const isFileDefault = (p) => { try { return statSync(p).isFile(); } catch { return false; } };

/** The old setup's root, %LOCALAPPDATA%\Ujwalam, or null when LOCALAPPDATA is not set. */
export function legacyRoot(env = process.env) {
  return env.LOCALAPPDATA ? path.join(path.resolve(env.LOCALAPPDATA), 'Ujwalam') : null;
}

/** The install root a version folder sits in (its parent, when that holds current.txt), else null. */
export function installRootOf(versionDir, { isFile = isFileDefault } = {}) {
  const parent = path.dirname(path.resolve(versionDir));
  return isFile(path.join(parent, 'current.txt')) ? parent : null;
}

/**
 * The data folder of the build in versionDir: UJWALAM_DATA_ROOT when set; else <install root>\data; else (a build
 * that is not in an install root) the old default %LOCALAPPDATA%\Ujwalam\data. Throws when none can be named.
 */
export function dataRootFor(versionDir, env = process.env, { isFile = isFileDefault } = {}) {
  if (env.UJWALAM_DATA_ROOT) return path.resolve(env.UJWALAM_DATA_ROOT);
  const root = installRootOf(versionDir, { isFile });
  if (root) return path.join(root, 'data');
  const legacy = legacyRoot(env);
  if (!legacy) throw new Error('LOCALAPPDATA is not set; set UJWALAM_DATA_ROOT');
  return path.join(legacy, 'data');
}

/** Parses `reg query <key> /v InstallLocation` output: the folder (no trailing backslash) or null. */
export function parseRegInstallLocation(text) {
  const m = /^\s*InstallLocation\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/m.exec(String(text ?? ''));
  if (!m || !m[1]) return null;
  const p = m[1].replace(/[\\/]+$/, '');
  return path.isAbsolute(p) ? path.resolve(p) : null;
}

function regQuery() {
  if (process.platform !== 'win32') return null;
  const r = spawnSync('reg.exe', ['query', UNINSTALL_KEY, '/v', 'InstallLocation'], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  return r.status === 0 && !r.error ? r.stdout : null;
}

/** The root the Inno installer recorded (read only), or null when there is none. */
export function registeredRoot({ query = regQuery } = {}) {
  try { return parseRegInstallLocation(query()); } catch { return null; }
}

/**
 * Every root an installed Ujwalam may run from: the registered one, then the old default. Unique (case-insensitive),
 * no existence check unless onlyExisting.
 */
export function installRoots({ env = process.env, query = regQuery, onlyExisting = false, exists = existsSync } = {}) {
  const out = [];
  for (const r of [registeredRoot({ query }), legacyRoot(env)]) {
    if (!r || out.some((o) => o.toLowerCase() === r.toLowerCase())) continue;
    if (onlyExisting && !exists(r)) continue;
    out.push(r);
  }
  return out;
}

/** The root of roots that contains file (case-insensitive, by path), or null. */
export function rootOf(file, roots) {
  if (!file) return null;
  const f = path.resolve(String(file)).toLowerCase();
  return roots.find((r) => f.startsWith(path.resolve(r).toLowerCase() + path.sep)) ?? null;
}
