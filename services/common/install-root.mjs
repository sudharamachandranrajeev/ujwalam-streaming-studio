// SPDX-License-Identifier: GPL-3.0-or-later
// Where an installed Ujwalam lives (Inno Setup installer, 2026-12-04). The one place in JavaScript that knows it;
// Python: services/clip/install_root.py, C++: app/common/install_root.h (same rules, keep them in step).
//
// An install root (from 1.0.4, D481: one folder, updated in place) holds ujwalam-install.json (INSTALL_MARKER, written
// by the setup), the program in <root>\program\ (PROGRAM_DIR, replaced as a whole by each setup), data\ (the user's
// settings and history), ujwalam-start.exe and Ujwalam.cmd. The program has a data\ folder of its own
// (<root>\program\data\), so it cannot sit directly in the root next to the user's data\.
// 1.0.2 and 1.0.3 installed into version folders: <root>\current.txt names the version that runs, <root>\<version>\ is
// the program. Such a root is still found (current.txt) until a 1.0.4 setup has changed it to one folder.
// The user picks the root in the installer; the app finds it from where its own files are: the parent of the folder
// it runs from, when that parent holds ujwalam-install.json or current.txt. %LOCALAPPDATA%\Ujwalam is only the default
// of the old setup (1.0.1 and older), used when a build does not sit in an install root (an unzipped build).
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

/** The marker the setup writes into a one-folder install root (1.0.4 on, D481); its presence is what counts. */
export const INSTALL_MARKER = 'ujwalam-install.json';
/** The program folder inside a one-folder install root (the setup replaces it as a whole on each install). */
export const PROGRAM_DIR = 'program';

/**
 * The layout of the folder root: 'single' (ujwalam-install.json, 1.0.4 on), 'versions' (current.txt, 1.0.2 and 1.0.3
 * not yet changed by a 1.0.4 setup) or null (not an install root). The marker wins when both are there (a setup that
 * stopped half way through the change).
 */
export function layoutOf(root, { isFile = isFileDefault } = {}) {
  if (isFile(path.join(root, INSTALL_MARKER))) return 'single';
  if (isFile(path.join(root, 'current.txt'))) return 'versions';
  return null;
}

/** The install root the build in buildDir sits in (its parent, when that is an install root), else null. */
export function installRootOf(buildDir, { isFile = isFileDefault } = {}) {
  const parent = path.dirname(path.resolve(buildDir));
  return layoutOf(parent, { isFile }) ? parent : null;
}

/**
 * The data folder of the build in buildDir (<root>\program, or <root>\<version> of a not yet changed 1.0.2/1.0.3
 * install): UJWALAM_DATA_ROOT when set; else <install root>\data; else (a build that is not in an install root) the
 * old default %LOCALAPPDATA%\Ujwalam\data. Throws when none can be named.
 */
export function dataRootFor(buildDir, env = process.env, { isFile = isFileDefault } = {}) {
  if (env.UJWALAM_DATA_ROOT) return path.resolve(env.UJWALAM_DATA_ROOT);
  const root = installRootOf(buildDir, { isFile });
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

/**
 * The PowerShell that prints InstallLocation in reg.exe's line format, as UTF-8 (pure; tested). reg.exe prints in the
 * console code page, which loses letters outside it (a folder such as C:\Müller\Ujwalam; review LOW 3).
 */
export function regScript(key = UNINSTALL_KEY) {
  const ps = `Registry::${key.replace(/^HKCU\\/, 'HKEY_CURRENT_USER\\')}`.replace(/'/g, "''");
  return `[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); $v = (Get-ItemProperty -LiteralPath '${ps}' -Name InstallLocation -ErrorAction Stop).InstallLocation; [Console]::Out.Write('    InstallLocation    REG_SZ    ' + $v + [char]10)`;
}

/**
 * Windows PowerShell by its System32 path (D540 M1 review, round 3), never from PATH: SystemRoot must be a local
 * absolute path that agrees with windir, and the file must exist; else this throws. The same rule as
 * services/event-core/config.mjs systemTool, kept here because this file must load on its own (the setup's helpers
 * ship it without the event core).
 */
export function systemPowerShell(env = process.env) {
  const root = env.SystemRoot;
  if (typeof root !== 'string' || !/^[A-Za-z]:[\\/]/.test(root)) throw new Error('SystemRoot is not a local absolute path');
  if (typeof env.windir === 'string' && env.windir && path.win32.resolve(env.windir).toLowerCase() !== path.win32.resolve(root).toLowerCase()) {
    throw new Error('SystemRoot and windir disagree');
  }
  const p = path.win32.join(path.win32.resolve(root), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  if (!statSync(p, { throwIfNoEntry: false })?.isFile()) throw new Error('powershell.exe not found in System32');
  return p;
}

/** Runs a PowerShell command hidden and returns its UTF-8 output, or null when it fails; no valid PowerShell path: null. */
export function runPowerShell(script, { timeout = 15000, exe = systemPowerShell, spawnSyncFn = spawnSync } = {}) {
  let ps;
  try { ps = exe(); } catch { return null; }
  const r = spawnSyncFn(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { encoding: 'utf8', windowsHide: true, timeout });
  return r.status === 0 && !r.error ? r.stdout : null;
}

function regQuery() {
  if (process.platform !== 'win32') return null;
  return runPowerShell(regScript());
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
