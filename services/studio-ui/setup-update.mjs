// SPDX-License-Identifier: GPL-3.0-or-later
// "Update available" (setup installer, 2026-11-18): the studio offers a newer package from the build folder and installs
// it with one click through the Inno Setup installer (2026-12-04). No polling: the studio asks on start and when the user clicks "Check for
// updates"; while an install runs it re-reads the state until it ends.
//
//   GET  /ui/api/setup/update[?fresh=1]  { installed, current, folder, latest: { version, verified } | null, available,
//                                          installing, last: { ok, code, message, at } | null, reason }
//   POST /ui/api/setup/update  {}        202 { started, version } | 409 { error: live|busy|nothing|not-verified|... , message }
//                                        | 500 { error: not-started, message } (Setup could not be started)
//
// The update folder is data\ujwalam.json "updateFolder" (UJWALAM_UPDATE_DIR, set by run-installed.mjs; the installer
// writes the folder it ran from, tools/package/inno-post.mjs). A package is an Inno Setup installer
// Ujwalam-Setup-<version>.exe (from 1.0.2 on, 2026-12-04); it counts only when its SHA-256 matches the .sha256 file next
// to it (cached by path, size and time). A zip (ujwalam-<version>-win64.zip) is never installed from here any more.
// Install: that installer runs detached (it outlives the studio) with
//   /SILENT /SUPPRESSMSGBOXES /NORESTART /CLOSEAPPLICATIONS /STARTAFTER /DIR="<this install root>"
// It closes Ujwalam, installs the new version into the same folder (the data folder is kept) and starts Ujwalam again.
// From 1.0.4 on (D481) the program sits in <install root>/program and is replaced in place; 1.0.2/1.0.3 version folders
// are changed to that layout by the same installer.
// Never while live or recording (or when that cannot be read).
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { layoutOf } from '../common/install-root.mjs';
import { VERSION_SRC, cmpVersion } from '../common/version.mjs';

export { cmpVersion };
export const ROUTE = '/ui/api/setup/update';
// "X.Y.Z-alpha.N" or, from 1.0.0 on, "X.Y.Z" (services/common/version.mjs)
const ZIP_RE = new RegExp(`^ujwalam-(${VERSION_SRC})-win64\\.zip$`);
const EXE_RE = new RegExp(`^Ujwalam-Setup-(${VERSION_SRC})\\.exe$`);
const HERE_INSTALL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** The newest package in dir by version: { version, zip, single } (single: a setup exe that carries it; preferred at the same version) or null. */
export function newestPackage(dir) {
  let names = [];
  try { names = readdirSync(dir); } catch { return null; }
  let best = null;
  for (const n of names) {
    const m = ZIP_RE.exec(n) ?? EXE_RE.exec(n);
    if (!m) continue;
    const single = EXE_RE.test(n);
    const c = best ? cmpVersion(m[1], best.version) : 1;
    if (c > 0 || (c === 0 && single && !best.single)) best = { version: m[1], zip: path.join(dir, n), single };
  }
  return best;
}

function hashFile(file) {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(file).on('error', reject).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex')));
  });
}

// Inno Setup's exit codes (https://jrsoftware.org/ishelp/ topic "Setup Exit Codes"), in plain words. The studio is
// closed by the installer, so these are seen only when it stops before that.
const INNO_MESSAGES = {
  1: 'The installer could not start.',
  2: 'The update was cancelled before it began.',
  3: 'The installer stopped while getting ready.',
  4: 'The installer stopped during the install.',
  5: 'The update was cancelled.',
  7: 'The installer stopped: Ujwalam could not be closed, or the folder cannot be used. Close Ujwalam and run the installer yourself.',
  8: 'The installer stopped and asks for a restart of the PC.',
};

/** The installer's arguments for an update of the install in root (pure; tested). */
export function innoArgs(root) {
  return ['/SILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/CLOSEAPPLICATIONS', '/STARTAFTER', '/NOCOPY', `/DIR=${root}`];
}

/**
 * opts: { json, log, updateDir, installDir, hostStatus: async () => host.status, spawnImpl, now }.
 * installDir is the running build's folder (<install root>\program, or <install root>\<version> of 1.0.2/1.0.3); a
 * checkout run has no install root.
 * Returns { handle(method, route, res, url) -> Promise<boolean> }.
 */
export function createSetupUpdate(opts) {
  const { json } = opts;
  const log = opts.log ?? (() => {});
  const now = opts.now ?? (() => Date.now());
  const spawnImpl = opts.spawnImpl ?? spawn;
  const installDir = path.resolve(opts.installDir ?? HERE_INSTALL);
  const root = path.dirname(installDir);
  const updateDir = typeof opts.updateDir === 'string' && opts.updateDir ? path.resolve(opts.updateDir) : null;
  const sums = new Map(); // zip path -> { key, ok }
  let installing = null; // { version, started }
  let checking = false; // a POST between its first check and the start
  let last = null;

  const current = () => {
    try { return JSON.parse(readFileSync(path.join(installDir, 'release.json'), 'utf8')).version ?? null; } catch { return null; }
  };
  // An install root of either layout (ujwalam-install.json or current.txt) around a build with release.json.
  const installed = () => !!layoutOf(root) && existsSync(path.join(installDir, 'release.json'));

  async function verified(zip, fresh) {
    let st;
    try { st = statSync(zip); } catch { return false; }
    const key = `${st.size}:${st.mtimeMs}`;
    const hit = sums.get(zip);
    if (!fresh && hit && hit.key === key) return hit.ok;
    let ok = false;
    try {
      const want = readFileSync(`${zip}.sha256`, 'utf8').trim().slice(0, 64).toLowerCase();
      ok = /^[0-9a-f]{64}$/.test(want) && (await hashFile(zip)) === want;
    } catch { ok = false; }
    sums.set(zip, { key, ok });
    return ok;
  }

  async function state(fresh) {
    const base = { installed: installed(), current: current(), folder: updateDir, latest: null, available: false, installing: installing?.version ?? null, last };
    if (!base.installed) return { ...base, reason: 'not-installed' };
    if (!updateDir) return { ...base, reason: 'no-update-folder' };
    const pkg = newestPackage(updateDir);
    if (!pkg) return { ...base, reason: 'no-package' };
    const newer = !base.current || cmpVersion(pkg.version, base.current) > 0;
    if (!newer) return { ...base, latest: { version: pkg.version, verified: null }, reason: 'up-to-date' };
    const ok = await verified(pkg.zip, fresh);
    if (!ok) return { ...base, latest: { version: pkg.version, verified: false }, reason: 'not-verified' };
    // Only the installer exe installs (2026-12-04); a newer zip alone is reported, not installed.
    const exe = pkg.single ? pkg.zip : null;
    if (!exe) return { ...base, latest: { version: pkg.version, verified: true }, reason: 'no-setup' };
    return { ...base, latest: { version: pkg.version, verified: true }, available: true, reason: null, zip: pkg.zip, exe };
  }

  // Live or recording, or unknown: refuse (fail closed).
  async function onAir() {
    try {
      const hs = await opts.hostStatus();
      return !hs || hs.live === true || hs.recording === true || hs.starting === true;
    } catch { return true; }
  }

  // Starts the installer; throws when it cannot be started (the caller clears `installing`). Detached: it closes this
  // studio (and this server) on its way, so it must not be a child that dies with it. Its working folder is the
  // setup's own folder, never this server's (<root>\program): Windows refuses to rename a folder that is a running
  // process's working folder, and Setup renames program\ aside before it copies the new files (D481, review HIGH).
  function runSetup(exe, version) {
    const c = spawnImpl(exe, innoArgs(root), { windowsHide: true, detached: true, stdio: 'ignore', cwd: path.dirname(exe) });
    if (!c || typeof c.on !== 'function') throw new Error('the installer did not start');
    try { os.setPriority(c.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* it still runs */ }
    const done = (code) => {
      if (!installing) return;
      const ok = code === 0;
      const m = INNO_MESSAGES[code];
      last = { ok, code, version, at: now(),
        message: ok ? `Ujwalam ${version} is installed.` : `${m ?? 'The update stopped.'} (code ${code})`, lines: [] };
      log(`setup update ${version}: exit ${code}`);
      installing = null;
    };
    c.on('error', () => done(-1));
    c.on('exit', (code) => done(code ?? -1));
    c.unref?.();
  }

  async function handle(method, route, res, url) {
    if (route !== ROUTE) return false;
    if (method === 'GET') {
      const s = await state(url?.searchParams?.get('fresh') === '1');
      delete s.zip;
      delete s.exe;
      json(res, 200, s);
      return true;
    }
    if (method !== 'POST') return false;
    if (installing || checking) { json(res, 409, { error: 'busy', message: 'An update is already being installed.' }); return true; }
    const liveMsg = { error: 'live', message: 'Stop the stream and the recording first; the update installs when nothing is on air.' };
    checking = true;
    let s;
    try {
      if (await onAir()) { json(res, 409, liveMsg); return true; }
      s = await state(true);
      // Checking the package takes a while: asked again right before Setup starts (Codex review 2026-11-18). The
      // installer closes the studio, so it must never start while live or recording.
      if (s.available && await onAir()) { json(res, 409, liveMsg); return true; }
    } finally { checking = false; }
    if (!s.available) {
      const message = s.reason === 'not-verified' ? 'The package in the build folder does not match its checksum file; build it again.'
        : s.reason === 'no-setup' ? 'The installer (Ujwalam-Setup-<version>.exe) is not in the build folder; build the package again.'
          : 'There is no newer package in the build folder.';
      json(res, 409, { error: s.reason ?? 'nothing', message });
      return true;
    }
    installing = { version: s.latest.version, started: now() };
    last = null;
    try {
      runSetup(s.exe, s.latest.version);
    } catch (e) {
      // Not started (Setup missing, blocked or quarantined meanwhile): nothing is installing.
      installing = null;
      last = { ok: false, code: -1, version: s.latest.version, at: now(), message: `Ujwalam setup could not be started (${e.code ?? e.message}); nothing was changed.`, lines: [] };
      log(`setup update ${s.latest.version}: not started (${e.message})`);
      json(res, 500, { error: 'not-started', message: last.message });
      return true;
    }
    json(res, 202, { started: true, version: s.latest.version, message: `Installing Ujwalam ${s.latest.version}: Ujwalam closes now and opens again by itself when the update is done (about a minute). Your settings are kept.` });
    return true;
  }

  return { handle, state };
}
