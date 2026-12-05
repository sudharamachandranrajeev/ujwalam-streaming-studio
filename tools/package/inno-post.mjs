// SPDX-License-Identifier: GPL-3.0-or-later
// After-install step of the Inno Setup installer (tools/package/ujwalam.iss, 2026-12-04). Setup copies the program
// into <root>\program and writes <root>\ujwalam-install.json (the one-folder marker, 1.0.4 on, D481), then runs this
// with the build's own Node.js (hidden window):
//   node <root>\program\tools\package\inno-post.mjs --root <root> [--source <dir>] [--setup <setup exe>]
//                                                   [--copy-from <old root>] [--import-from <old root> --mode move|copy
//                                                   --groups id,id] [--resume] [--repair]
// In order, each step logged to <root>\install.log:
//   0. bring data over (D483, 2026-12-05): with --resume, an import an earlier Setup stopped half way (its journal
//      <root>\ujwalam-import.json) is finished first. With --import-from, the items of the groups ticked in the wizard
//      (data/install/import-groups.json) are moved or copied from <old root>\data into <root>\data, only when
//      <root>\data does not exist yet (tools/package/import-groups.mjs runImport: crash-safe per item, journal, every
//      item logged). Then the paths in the brought .json files that pointed at a brought item (or into one) in the old
//      data folder point at the new one; a folder that holds items is repointed only when every item in it was brought
//      (import-groups.mjs repointFilter, review M5); paths to what stayed behind are left as they are; \ and / forms
//      and file:// URLs alike (review LOW c). --repair only notes in the log that the
//      program files were installed again (data\ is never touched by a repair or an update).
//   1. copy settings (only with --copy-from, and only when <root>\data does not exist yet): <old root>\data is copied
//      into <root>\data, files only, links never followed; the old folder is only read. Paths in any .json file of the new
//      data folder (backups excepted) that pointed into the old data folder are pointed at the new one. Stream keys are not files: they stay in Windows
//      Credential Manager under fixed names and keep working.
//   2. one folder (D481): what the 1.0.2/1.0.3 layout left in <root> is removed: the version folders (a version name,
//      directly in <root>, holding release.json; never one Setup runs from) and current.txt, previous.txt,
//      current.txt.new. data\ is never touched. Only when the marker is there, so the start program never loses the
//      version it runs. Each version folder is first renamed to .setup-old-<version> (one rename, retried while a file
//      in it is in use), then deleted. A delete that stops half way leaves .setup-old-<version>: the next Setup run
//      (this step) and the uninstall remove it (review MEDIUM, 2026-12-04). When the rename is still refused (often only
//      a window or command prompt has the folder itself open, D482), the folder is deleted file by file instead,
//      release.json last and only when all else went (a partial result is still a version folder), links removed as
//      links; how much was freed and what is left is logged. An empty version folder left that way is removed by the
//      next run (rmdir: only when empty).
//   3. data\ujwalam.json "updateFolder" = --source (the folder Setup ran from), where the studio looks for newer setups
//      ("Update available"), only when that folder is a build folder of this project: it holds ujwalam-build.json
//      (BUILD_MARKER, written by inno-setup.mjs next to the setups it builds) and that file names --setup (the exe
//      that runs) with its SHA-256. A setup run from anywhere else (Downloads, a USB stick) leaves updateFolder as it
//      was: otherwise any Ujwalam-Setup-<higher>.exe with a .sha256 dropped there would be offered for one-click
//      install (review M2, 2026-12-04). Never a folder inside the install root.
// Exit 0 = done; 2 = bad arguments; 3 = the program folder is incomplete; 4 = the copy or the import could not start
// or stopped (every item is still in the old folder, the new one, or both; nothing else changed);
// 5 = the one-folder marker is missing (nothing of the old layout removed). A folder or file of the old layout that
// cannot be removed, or a failed updateFolder, is logged and is not an error.
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { INSTALL_MARKER, PROGRAM_DIR } from '../../services/common/install-root.mjs';
import { copyTree, loadGroups, pathOfString, repointFilter, runImport } from './import-groups.mjs';
import { parseVersion } from '../../services/common/version.mjs';

const inside = (child, parent) => {
  const r = path.relative(path.resolve(parent), path.resolve(child));
  return r === '' || (!r.startsWith('..') && !path.isAbsolute(r));
};

/** The groups file of this build (<program>\data\install\import-groups.json; the repo's own file in tests). */
export const GROUPS_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'install', 'import-groups.json');

export function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (['--resume', '--repair'].includes(k)) { o[k.slice(2)] = true; continue; }
    if (!['--root', '--source', '--setup', '--copy-from', '--import-from', '--mode', '--groups'].includes(k) || argv[i + 1] === undefined) throw new Error(`bad argument ${k}`);
    o[k.slice(2)] = argv[++i];
  }
  if (!o.root) throw new Error('--root is needed');
  if (o.mode !== undefined && !['move', 'copy'].includes(o.mode)) throw new Error('--mode is move or copy');
  if (o['import-from'] && (!o.mode || o.groups === undefined)) throw new Error('--import-from needs --mode and --groups');
  return o;
}

/** The copy of the whole old data folder (--copy-from): import-groups.mjs copyTree (checked, all or nothing). */
export { copyTree };

/**
 * Every string in cfg (nested objects and arrays included) that names a path in oldData now names the same path in
 * newData (pure; tested). Other values are returned as they are. only(rel), when given, limits this to the paths whose
 * part below oldData it accepts (D483: what was brought over; a path to what stayed in the old folder stays).
 */
export function repointConfig(cfg, oldData, newData, only = null) {
  const walk = (v) => {
    if (typeof v === 'string') {
      // \ or / between folders, or a file:// URL (review LOW c): the new path is written in the same form.
      const p = pathOfString(v);
      if (!p || !inside(p.abs, oldData)) return v;
      const rel = path.relative(oldData, p.abs);
      if (only && !only(rel)) return v;
      const n = path.join(newData, rel);
      return p.form === 'url' ? pathToFileURL(n).href : p.form === 'slash' ? n.split(path.sep).join('/') : n;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(cfg);
}

/** Largest .json file repointDataFiles reads; bigger ones are logged and left as they are. */
export const REPOINT_MAX_BYTES = 64 * 1048576;

/**
 * After the copy: every .json file in newData that names a path in oldData is rewritten to name the same path in
 * newData (the post ledger, clip run status and ujwalam.json store absolute paths; review LOW 4, 2026-12-04: 115
 * queued posts still pointed into the old folder after a real move). The backups folder is skipped: those are
 * snapshots of how things were. A file that cannot be read or written is reported and left as it is.
 * Returns { changed: [relative paths], failed: [{ file, why }] }.
 */
export function repointDataFiles(newData, oldData, { only = null } = {}) {
  const out = { changed: [], failed: [] };
  const needle = [oldData, oldData.replaceAll('\\', '\\\\'), oldData.replaceAll('\\', '/'), pathToFileURL(oldData).href].map((s) => s.toLowerCase());
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const f = path.join(dir, e.name);
      if (e.isDirectory()) { if (!(dir === newData && e.name === 'backups')) walk(f); continue; }
      if (!e.isFile() || !e.name.toLowerCase().endsWith('.json')) continue;
      const rel = path.relative(newData, f);
      try {
        if (lstatSync(f).size > REPOINT_MAX_BYTES) { out.failed.push({ file: rel, why: 'too big' }); continue; }
        const text = readFileSync(f, 'utf8');
        const low = text.toLowerCase();
        if (!needle.some((n) => low.includes(n))) continue;
        const v = JSON.parse(text.replace(/^﻿/, ''));
        const next = repointConfig(v, oldData, newData, only);
        if (JSON.stringify(next) === JSON.stringify(v)) continue;
        writeJson(f, next);
        out.changed.push(rel);
      } catch (err) { out.failed.push({ file: rel, why: err.code ?? err.message }); }
    }
  };
  walk(newData);
  return out;
}

const readJson = (f) => { try { return JSON.parse(readFileSync(f, 'utf8').replace(/^﻿/, '')); } catch { return null; } };
const writeJson = (f, v) => { const t = `${f}.new`; writeFileSync(t, `${JSON.stringify(v, null, 2)}\n`); renameSync(t, f); };

/** The build marker inno-setup.mjs writes next to the setups it builds: { setups: { "<exe name>": "<sha256>" } }. */
export const BUILD_MARKER = 'ujwalam-build.json';

function sha256File(file) {
  const h = createHash('sha256');
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    for (let n; (n = readSync(fd, buf, 0, buf.length, null)) > 0;) h.update(buf.subarray(0, n));
  } finally { closeSync(fd); }
  return h.digest('hex');
}

/**
 * Why folder src is not a build folder for setup (the exe that runs), or null when it is: setup sits in src, and
 * src\ujwalam-build.json names setup's file name with setup's SHA-256.
 */
export function notBuildFolder(src, setup, { hash = sha256File } = {}) {
  if (!setup) return 'Setup did not name its own file';
  if (path.resolve(path.dirname(setup)).toLowerCase() !== path.resolve(src).toLowerCase()) return 'Setup is not in that folder';
  const m = readJson(path.join(src, BUILD_MARKER));
  const want = m && typeof m.setups === 'object' && m.setups ? m.setups[path.basename(setup)] : null;
  if (typeof want !== 'string' || !/^[0-9a-f]{64}$/i.test(want)) return `no ${BUILD_MARKER} naming ${path.basename(setup)} (not a build folder)`;
  let got;
  try { got = hash(setup); } catch (e) { return `Setup could not be read (${e.code ?? e.message})`; }
  return got.toLowerCase() === want.toLowerCase() ? null : `${BUILD_MARKER} names another ${path.basename(setup)} (checksum differs)`;
}

/** The version folders of the 1.0.2/1.0.3 layout in root: a version name, directly in root, holding release.json. */
export function versionFolders(root) {
  let names = [];
  try { names = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return []; }
  return names.filter((n) => parseVersion(n) && existsSync(path.join(root, n, 'release.json')));
}

/** Name prefix of the folders the installer moves aside before deleting them: ujwalam.iss AsideDir
 *  ('.setup-old-program') and the version folders here ('.setup-old-<version>'). */
export const ASIDE_PREFIX = '.setup-old-';
/** Written into a folder when it is moved aside: its change time is the time of the move (Settings > Storage ages
 *  setup leftovers by the newest change in them; a renamed folder keeps its old times). */
export const ASIDE_STAMP = '.setup-moved-aside.txt';
const sleepSync = (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

/** Renames from to to, retrying while a file in it is in use. true when moved. */
export function renameRetry(from, to, { tries = 15, waitMs = 1000, rename = renameSync, sleep = sleepSync } = {}) {
  for (let i = 1; i <= tries; i++) {
    try { rename(from, to); return true; } catch (e) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(e.code) || i === tries) return false;
      sleep(waitMs);
    }
  }
  return false;
}

/** Folders a moved-aside version folder left when its delete stopped half way: .setup-old-<version>, directly in root. */
export function asideLeftovers(root) {
  let es = [];
  try { es = readdirSync(root, { withFileTypes: true }); } catch { return []; }
  return es.filter((e) => e.isDirectory() && e.name.startsWith(ASIDE_PREFIX) && parseVersion(e.name.slice(ASIDE_PREFIX.length))).map((e) => e.name);
}

/** Deletes one file; a read-only file is made writable first. */
function unlinkFile(p) {
  try { unlinkSync(p); } catch (e) {
    if (e.code !== 'EPERM') throw e;
    chmodSync(p, 0o666);
    unlinkSync(p);
  }
}

/** Removes a link or junction itself, never what it points at. */
function unlinkLink(p) {
  try { unlinkSync(p); } catch { rmdirSync(p); }
}

/**
 * D482: deletes what is in dir file by file, for a version folder that cannot be renamed aside although no file in it
 * is open (a directory handle, such as an Explorer window or a command prompt whose working folder is inside, makes
 * Windows refuse the rename while every file can still be deleted). release.json directly in dir goes last, and only
 * when everything else went, so a partial result keeps it and stays a version folder (versionFolders) that the next
 * Setup run, the uninstall and Settings > Storage find. Links and junctions are removed as links, never followed (the
 * DeleteTreeNoLinks rule of ujwalam.iss). The emptied folders are removed, dir too when Windows allows it.
 * opts.unlink deletes one file (tests). -> { freedBytes, freedFiles, leftBytes, leftFiles, dirGone }.
 */
export function emptyInPlace(dir, { unlink = unlinkFile } = {}) {
  const n = { freedBytes: 0, freedFiles: 0, leftBytes: 0, leftFiles: 0, dirGone: false };
  const del = (p, size) => {
    try { unlink(p); n.freedBytes += size; n.freedFiles++; return true; } catch { n.leftBytes += size; n.leftFiles++; return false; }
  };
  const walk = (d, top) => {
    let es = [];
    try { es = readdirSync(d); } catch { n.leftFiles++; return; }
    for (const name of es) {
      if (top && name === 'release.json') continue;
      const p = path.join(d, name);
      let st;
      try { st = lstatSync(p); } catch { n.leftFiles++; continue; }
      if (st.isSymbolicLink()) { // junctions read as links too (lstat)
        try { unlinkLink(p); } catch { n.leftFiles++; } continue; }
      if (st.isDirectory()) { walk(p, false); try { rmdirSync(p); } catch { /* something in it is left (counted) */ } continue; }
      del(p, st.size);
    }
  };
  walk(dir, true);
  const rel = path.join(dir, 'release.json');
  if (existsSync(rel)) {
    let size = 0;
    try { size = lstatSync(rel).size; } catch { /* counted below */ }
    if (n.leftFiles === 0) del(rel, size);
    else { n.leftBytes += size; n.leftFiles++; }
  }
  if (n.leftFiles === 0) { try { rmdirSync(dir); } catch { /* an empty folder is left: Windows removes it once nothing has it open */ } }
  n.dirGone = !existsSync(dir);
  return n;
}

/** Empty folders with a version name directly in root: what emptyInPlace leaves while a window has the folder open. */
export function emptyVersionFolders(root) {
  let es = [];
  try { es = readdirSync(root, { withFileTypes: true }); } catch { return []; }
  return es.filter((e) => e.isDirectory() && parseVersion(e.name)).map((e) => e.name).filter((name) => {
    try { return readdirSync(path.join(root, name)).length === 0; } catch { return false; }
  });
}

const mib = (b) => `${(b / 1048576).toFixed(1)} MiB`;

/** The files of the 1.0.2/1.0.3 layout in the install root, removed once it is one folder. */
export const OLD_LAYOUT_FILES = ['current.txt', 'previous.txt', 'current.txt.new'];

export function postInstall(o, log = () => {}, { retry = {}, empty: emptyOpts = {} } = {}) {
  const root = path.resolve(o.root);
  const prog = path.join(root, PROGRAM_DIR);
  if (!existsSync(path.join(prog, 'release.json'))) { log(`STOP: ${prog} has no release.json`); return 3; }
  const data = path.join(root, 'data');
  if (o.repair) log('repair: the program files were installed again; data\\ is not changed');

  // 0. bring data over (D483)
  if (o.resume || o['import-from']) {
    let r;
    try {
      const defs = loadGroups(o.groupsFile ?? GROUPS_FILE);
      const groups = String(o.groups ?? '').split(',').map((s) => s.trim()).filter(Boolean);
      r = runImport({ to: root, from: o['import-from'], mode: o.mode, groups, defs, resume: !!o.resume }, log, o.importOps);
    } catch (e) { log(`STOP: bringing data over stopped (${e.code ?? e.message}); every item is in the old folder, the new one, or both; run Setup again to finish`); return 4; }
    if (r && r.brought.length) {
      const rp = repointDataFiles(r.toData, r.fromData, { only: repointFilter(r.items, r.notBrought) });
      if (rp.changed.length) log(`paths into the old data folder now point at the new one in ${rp.changed.length} files: ${rp.changed.join(', ')}`);
      for (const x of rp.failed) log(`WARNING: ${x.file} not checked for old paths (${x.why})`);
    }
    if (r?.journalKept) log('some items are not finished; run Setup again to finish bringing them over');
  }

  // 1. copy settings
  if (o['copy-from']) {
    const old = path.resolve(o['copy-from']);
    const oldData = path.join(old, 'data');
    if (inside(root, old) || inside(old, root)) log(`settings not copied: ${old} and ${root} overlap`);
    else if (existsSync(data)) log(`settings not copied: ${data} exists already (kept as it is)`);
    else if (!existsSync(oldData)) log(`settings not copied: ${oldData} does not exist`);
    else {
      try {
        const n = copyTree(oldData, data);
        log(`settings copied from ${oldData}: ${n.files} files, ${(n.bytes / 1048576).toFixed(1)} MiB${n.skipped.length ? `; ${n.skipped.length} links skipped` : ''}`);
        const r = repointDataFiles(data, oldData);
        if (r.changed.length) log(`paths into the old data folder now point at the new one in ${r.changed.length} files: ${r.changed.join(', ')}`);
        for (const x of r.failed) log(`WARNING: ${x.file} not checked for old paths (${x.why})`);
      } catch (e) { log(`STOP: settings could not be copied (${e.code ?? e.message}); the old folder is unchanged`); return 4; }
    }
  }

  // 2. one folder: remove the version-folder layout (1.0.2/1.0.3)
  if (!existsSync(path.join(root, INSTALL_MARKER))) { log(`STOP: ${INSTALL_MARKER} is missing; the old version folders are kept`); return 5; }
  const setup = o.setup ? path.resolve(o.setup) : null;
  // rm never follows a link or junction inside (it removes the link itself).
  const removeAside = (name) => {
    try { rmSync(path.join(root, name), { recursive: true, force: true, maxRetries: 3 }); return true; } catch (e) {
      log(`${name} not fully removed (${e.code ?? e.message}); the next Setup run or the uninstall removes it`);
      return false;
    }
  };
  for (const n of asideLeftovers(root)) if (removeAside(n)) log(`removed ${n} (left by an earlier Setup)`);
  for (const n of emptyVersionFolders(root)) { try { rmdirSync(path.join(root, n)); log(`removed the empty old version folder ${n}`); } catch { /* still open in a window */ } }
  for (const v of versionFolders(root)) {
    if (setup && inside(setup, path.join(root, v))) { log(`old version folder ${v} kept: Setup runs from it`); continue; }
    const aside = `${ASIDE_PREFIX}${v}`;
    if (existsSync(path.join(root, aside))) { log(`old version folder ${v} kept: ${aside} is still there`); continue; }
    if (!renameRetry(path.join(root, v), path.join(root, aside), retry)) {
      // D482: the rename is refused also when only the folder itself is open (an Explorer window, a command prompt in
      // it) while every file can be deleted: delete it file by file, release.json last.
      const r = emptyInPlace(path.join(root, v), emptyOpts);
      if (r.dirGone) log(`removed old version folder ${v} file by file (its folder could not be renamed): freed ${mib(r.freedBytes)} in ${r.freedFiles} files`);
      else if (r.leftFiles === 0) log(`old version folder ${v} emptied file by file: freed ${mib(r.freedBytes)} in ${r.freedFiles} files; the empty folder is left while a window has it open (removed by the next Setup run or Settings > Storage)`);
      else log(`old version folder ${v} could not be renamed; deleted file by file: freed ${mib(r.freedBytes)} in ${r.freedFiles} files, left ${mib(r.leftBytes)} in ${r.leftFiles} files or folders in use (removed by the next Setup run, the uninstall or Settings > Storage)`);
      continue;
    }
    try { writeFileSync(path.join(root, aside, ASIDE_STAMP), `${new Date().toISOString()}\n`); } catch { /* the age falls back to the files' times */ }
    if (removeAside(aside)) log(`removed old version folder ${v}`);
  }
  for (const f of OLD_LAYOUT_FILES) {
    if (!existsSync(path.join(root, f))) continue;
    try { rmSync(path.join(root, f), { force: true }); log(`removed ${f}`); } catch (e) { log(`${f} kept (${e.code ?? e.message})`); }
  }

  // 3. update folder
  if (o.source) {
    const src = path.resolve(o.source);
    const why = inside(src, root) ? 'Setup ran from inside the install folder' : notBuildFolder(src, o.setup);
    if (why) log(`updateFolder not changed: ${why}`);
    else {
      try {
        mkdirSync(data, { recursive: true });
        const cfgFile = path.join(data, 'ujwalam.json');
        const cfg = existsSync(cfgFile) ? readJson(cfgFile) : {};
        if (cfg && typeof cfg === 'object' && !Array.isArray(cfg)) {
          if (cfg.updateFolder !== src) { writeJson(cfgFile, { ...cfg, updateFolder: src }); log(`updateFolder: ${src}`); }
        } else log('updateFolder not set: data\\ujwalam.json is not a JSON object (left as it is)');
      } catch (e) { log(`updateFolder not set (${e.code ?? e.message})`); }
    }
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let o;
  try { o = parseArgs(process.argv.slice(2)); } catch (e) { console.error(`[inno-post] ${e.message}`); process.exit(2); }
  const logFile = path.join(path.resolve(o.root), 'install.log');
  const log = (s) => { const l = `${new Date().toISOString()} [inno-post] ${s}`; console.log(l); try { appendFileSync(logFile, `${l}\n`); } catch { /* console only */ } };
  const rel = readJson(path.join(path.resolve(o.root), PROGRAM_DIR, 'release.json'));
  log(`install ${rel?.version ?? '(no version)'} into ${path.resolve(o.root)}`);
  process.exit(postInstall(o, log));
}
