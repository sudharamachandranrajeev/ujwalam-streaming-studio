// SPDX-License-Identifier: GPL-3.0-or-later
// Entry point of an installed (or unzipped) Alpha build, run by Ujwalam.cmd or by ujwalam-start.exe (the shortcuts:
// no console window; its output goes to <data>\core\logs\launcher-*.log, UJWALAM_LAUNCH_LOG). Same as `npm run alpha` from a checkout,
// with every path taken from the install dir and the user's data dir instead of the repo:
//   install dir   two levels above this file (holds release.json, bin/ujwalam-host.exe, obs/)
//   data root     UJWALAM_DATA_ROOT, else <install root>\data (the folder picked in the installer: this build's parent
//                 when it holds ujwalam-install.json, the one-folder layout of 1.0.4 on with this build in
//                 <root>\program, D481; or current.txt, 1.0.2/1.0.3 with this build in <root>\<version>), else
//                 %LOCALAPPDATA%\Ujwalam\data. Never inside the install dir: <root>\data sits next to <root>\program,
//                 whose own data\ folder holds the program's data files.
//     core/       event-core data dir (--data-dir): projects/, logs/, flags.local.json, host.json ...
//     host/       host data dir (UJWALAM_HOST_DATA): module config, markers/, recordings/
//     feedback/   feedback captures (--feedback-dir)
//     diag/       diagnostics bundles
//     ujwalam.json  optional user config: { "overlayRoot": "<dir>", "profile": "<file>", "clipRoot": "<dir>",
//                   "updateFolder": "<dir>" } (relative to the data root)
//     profile.local.json  default profile (only when ujwalam.json names none)
//   Overlay root and profile come only from the data root or ujwalam.json, never from the package.
// Usage: Ujwalam.cmd [launcher flags...]   e.g. --mock --no-open --stop-on-stdin, --allow-devices, --live
//        Ujwalam.cmd diag [--out FILE]     diagnostics bundle (tools/diag/bundle.mjs), no host or UI needed
// Node is checked first (release.json nodeMin) and the launcher is loaded only after the check passes.
import { closeSync, constants as fsConstants, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dataRootFor } from '../../services/common/install-root.mjs';

const INSTALL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export function nodeOk(version, min) {
  const p = (v) => String(v).replace(/^v/, '').split(/[.-]/).slice(0, 3).map((x) => Number.parseInt(x, 10) || 0);
  const a = p(version);
  const b = p(min);
  for (let i = 0; i < 3; i++) { if (a[i] > b[i]) return true; if (a[i] < b[i]) return false; }
  return true;
}

/**
 * True while Ujwalam setup (Install-Ujwalam.ps1) installs, repairs, rolls back or uninstalls in this install root: it
 * holds <root>\install.lock open with no sharing (Codex review 2026-11-18). A lock file left by nothing is not "busy".
 */
export function installBusy(root) {
  const f = path.join(root, 'install.lock');
  if (!existsSync(f)) return false;
  try { closeSync(openSync(f, 'r')); return false; } catch (e) { return e.code === 'EBUSY' || e.code === 'EPERM' || e.code === 'EACCES'; }
}

/**
 * The journal of a data move or copy Setup has not finished (tools/package/import-groups.mjs JOURNAL, in the install
 * root next to data\), or null. While it is there the studio must not start: it would make files where the import
 * still has to put the old ones (review M3, D483).
 */
export function importOpen(dataRoot) {
  const f = path.join(path.dirname(path.resolve(dataRoot)), 'ujwalam-import.json');
  return existsSync(f) ? f : null;
}

/** The data root (services/common/install-root.mjs dataRootFor): UJWALAM_DATA_ROOT, else <install root>\data (the
 *  root the user picked in the installer, found from where this build sits: <root>\program or <root>\<version>), else
 *  %LOCALAPPDATA%\Ujwalam\data. */
export function dataRootFrom(env = process.env, install = INSTALL) {
  return dataRootFor(install, env);
}

/** Paths, environment and launcher argv for an installed run (pure apart from reading ujwalam.json; tested). */
export function installedSpec({ install = INSTALL, dataRoot, userArgs = [], platform = process.platform }) {
  const inside = (p) => { const r = path.relative(install, p); return !r.startsWith('..') && !path.isAbsolute(r); };
  if (inside(dataRoot)) throw new Error('the data root must not be inside the install dir');
  let cfg = {};
  const cfgFile = path.join(dataRoot, 'ujwalam.json');
  if (existsSync(cfgFile)) cfg = JSON.parse(readFileSync(cfgFile, 'utf8'));
  const fromCfg = (k, def) => (typeof cfg[k] === 'string' && cfg[k] && !/^<.*>$/.test(cfg[k]) ? path.resolve(dataRoot, cfg[k]) : def);
  // overlayRoot names the folder that holds overlays/, brand/ and kit/ (host overlayRootProblem). Installs from
  // 2026-11-03 wrote the overlays/ folder itself; that form is read as its parent (D278), the file is not rewritten.
  const named = fromCfg('overlayRoot', path.join(dataRoot, 'overlays'));
  const overlayRoot = path.basename(named).toLowerCase() === 'overlays' && existsSync(named) && !existsSync(path.join(named, 'overlays'))
    ? path.dirname(named) : named;
  const profile = fromCfg('profile', path.join(dataRoot, 'profile.local.json'));
  // clipRoot: developer override, a checkout holding services/clip and its Python venv. Unset: the build's own clip
  // maker and its bundled Python (runtime\python, since 2026-11-19).
  const clipRoot = fromCfg('clipRoot', null);
  // updateFolder: the build folder the studio looks in for a newer package (Update available; the installer writes
  // the folder it installed from). Unset: no update check.
  const updateFolder = fromCfg('updateFolder', null);
  for (const [k, p] of [['overlayRoot', overlayRoot], ['profile', profile]]) {
    if (inside(p)) throw new Error(`${k} must not point into the install dir`);
  }
  const dirs = { core: path.join(dataRoot, 'core'), host: path.join(dataRoot, 'host'), feedback: path.join(dataRoot, 'feedback'), diag: path.join(dataRoot, 'diag') };
  // Bundled ffmpeg/ffprobe (runtime\ffmpeg, 2026-11-19): first on PATH for every child (the clip maker finds them on
  // PATH) and named in FFMPEG/FFPROBE (posting, scene builder, media info). A build without it keeps the PC's PATH.
  const ff = path.join(install, 'runtime', 'ffmpeg');
  const bundledFf = existsSync(path.join(ff, 'ffmpeg.exe'));
  const env = {
    ...(bundledFf ? { PATH: [ff, path.join(install, 'runtime', 'node'), process.env.PATH ?? ''].filter(Boolean).join(path.delimiter), FFMPEG: path.join(ff, 'ffmpeg.exe'), FFPROBE: path.join(ff, 'ffprobe.exe') } : {}),
    // Downloaded models (the studio's download manager, data/downloads/*.json): in the data root, kept across updates.
    UJWALAM_MODELS_DIR: path.join(dataRoot, 'models'),
    // Linux (D529, the Arch package in /opt/ujwalam): the system libobs (prefix /usr) and bin/ujwalam-host.
    UJWALAM_OBS_RUNTIME: platform === 'linux' ? '/usr' : path.join(install, 'obs'),
    UJWALAM_HOST_EXE: path.join(install, 'bin', platform === 'win32' ? 'ujwalam-host.exe' : 'ujwalam-host'),
    UJWALAM_HOST_DATA: dirs.host,
    UJWALAM_OVERLAY_ROOT: overlayRoot,
    ...(clipRoot ? { UJWALAM_CLIP_ROOT: clipRoot } : {}),
    ...(updateFolder ? { UJWALAM_UPDATE_DIR: updateFolder } : {}),
  };
  const has = (f) => userArgs.includes(f);
  const argv = ['--alpha'];
  if (!has('--data-dir')) argv.push('--data-dir', dirs.core);
  if (!has('--feedback-dir')) argv.push('--feedback-dir', dirs.feedback);
  if (!has('--profile')) argv.push('--profile', profile);
  argv.push(...userArgs.filter((a) => a !== '--alpha'));
  return { install, dataRoot, dirs, overlayRoot, profile, clipRoot, updateFolder, env, argv };
}

/** Is a process with this pid running? (EPERM: it runs under another account.) */
export function pidRunning(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
}

/**
 * ujwalam-start.exe (the shortcuts' windowless start, 2026-11-08) writes each run's output to
 * <data>\core\logs\launcher-<UTC time>-p<pid>.log; keep the newest `keep` (names sort by time). A log whose -p<pid> is a
 * running process is kept too (D540 M1: a launcher left running, e.g. one that keeps the studio open for days, still
 * writes it; the start stub opens it with FILE_SHARE_DELETE, so it could be removed under it). A reused pid only keeps
 * an old log until a later start. Returns the removed names.
 */
export function pruneLaunchLogs(dir, keep = 10, { running = pidRunning } = {}) {
  let names;
  try { names = readdirSync(dir).filter((n) => /^launcher-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-p\d+\.log$/.test(n)).sort(); } catch { return []; }
  const old = names.slice(0, Math.max(0, names.length - keep)).filter((n) => !running(Number(/-p(\d+)\.log$/.exec(n)[1])));
  for (const n of old) { try { rmSync(path.join(dir, n), { force: true }); } catch { /* still open: next time */ } }
  return old;
}

/**
 * The start-up clip maker check (the zip ships no Python, D283): one plain line when clips cannot be made, else null.
 * t = record-clips.mjs clipTools() for the folder the launcher will use (clipRoot from ujwalam.json, else the install).
 */
export function clipMakerNote(t) {
  if (!t || t.py) return null;
  return `[ujwalam] Clips can't be made on this PC yet: ${t.reason}.${t.fix ? ` ${t.fix}.` : ''} Everything else works.`;
}

export async function main(args = process.argv.slice(2)) {
  let release;
  try { release = JSON.parse(readFileSync(path.join(INSTALL, 'release.json'), 'utf8')); } catch { console.log('[ujwalam] release.json missing: run Ujwalam.cmd from an installed or unzipped build'); return 2; }
  if (!nodeOk(process.versions.node, release.nodeMin)) {
    console.log(`[ujwalam] Node.js ${release.nodeMin} or newer is needed (found ${process.versions.node}). Install it from nodejs.org; nothing was started.`);
    return 9;
  }
  if (installBusy(path.dirname(INSTALL))) {
    console.log('[ujwalam] Ujwalam setup is installing, updating, repairing or rolling back right now. Nothing was started: open Ujwalam again when setup has finished.');
    return 14;
  }
  let dataRoot;
  try { dataRoot = dataRootFrom(); } catch (e) { console.log(`[ujwalam] ${e.message}`); return 2; }
  const journal = importOpen(dataRoot);
  if (journal) {
    console.log(`[ujwalam] Setup has not finished bringing your data over (${journal} is still there). Nothing was started: run Ujwalam Setup again and leave "Finish bringing the data over" ticked, then open Ujwalam.`);
    return 16;
  }
  if (process.env.UJWALAM_LAUNCH_LOG) pruneLaunchLogs(path.dirname(process.env.UJWALAM_LAUNCH_LOG));
  if (args[0] === 'diag') {
    const spec = installedSpec({ dataRoot, userArgs: [] });
    const { main: diag } = await import(pathToFileURL(path.join(INSTALL, 'tools', 'diag', 'bundle.mjs')).href);
    const has = (f) => args.includes(f);
    return diag([
      '--data-dir', spec.dirs.core, '--host-data', spec.dirs.host, '--profile', spec.profile, '--release', path.join(INSTALL, 'release.json'),
      ...(has('--out') ? [] : ['--out', path.join(spec.dirs.diag, `ujwalam-diag-${new Date().toISOString().replace(/[:.]/g, '-')}.zip`)]),
      ...args.slice(1),
    ]);
  }
  let spec;
  try { spec = installedSpec({ dataRoot, userArgs: args }); } catch (e) { console.log(`[ujwalam] ${e.message}`); return 2; }
  for (const d of Object.values(spec.dirs)) mkdirSync(d, { recursive: true });
  if (!existsSync(spec.profile)) {
    // The alpha project needs the profile's placeholder values; the package never carries a filled-in one. First start
    // on a new PC (Sandbox check 2026-11-24: the shortcut started nothing and said nothing, the message went to a log
    // with no window): the build's example (placeholders only) becomes the user's profile, never overwriting one.
    const example = path.join(INSTALL, 'data', 'profile.example.json');
    try {
      mkdirSync(path.dirname(spec.profile), { recursive: true });
      copyFileSync(example, spec.profile, fsConstants.COPYFILE_EXCL);
      console.log(`[ujwalam] first start: made ${spec.profile} from the example (placeholder values; fill in your own any time, it stays on this PC)`);
    } catch (e) {
      if (!existsSync(spec.profile)) {
        console.log(`[ujwalam] no profile at ${spec.profile} and the example could not be copied (${e.message}). Copy ${example} there,`);
        console.log('[ujwalam] or name another file with --profile. Nothing was started.');
        return 2;
      }
    }
  }
  Object.assign(process.env, spec.env);
  console.log(`[ujwalam] ${release.version} from ${spec.install}; data ${spec.dataRoot}; overlays ${existsSync(spec.overlayRoot) ? spec.overlayRoot : 'off (no overlay folder)'}; profile ${existsSync(spec.profile) ? 'found' : 'none'}`);
  try {
    const { clipTools } = await import(pathToFileURL(path.join(INSTALL, 'services', 'studio-ui', 'record-clips.mjs')).href);
    const note = clipMakerNote(clipTools({ clipRoot: spec.clipRoot ?? INSTALL })); // the launcher's CLIP_ROOT rule
    if (note) console.log(note);
  } catch { /* the check only informs; the launcher reports clips itself */ }
  const { main: launch } = await import(pathToFileURL(path.join(INSTALL, 'services', 'studio-ui', 'launch.mjs')).href);
  return launch(spec.argv);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(await main());
