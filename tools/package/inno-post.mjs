// SPDX-License-Identifier: GPL-3.0-or-later
// After-install step of the Inno Setup installer (tools/package/ujwalam.iss, 2026-12-04). Setup copies the files, then
// runs this with the build's own Node.js (hidden window):
//   node <root>\<version>\tools\package\inno-post.mjs --root <root> --version <version> [--source <dir>]
//                                                     [--setup <setup exe>] [--copy-from <old root>]
// In order, each step logged to <root>\install.log:
//   1. copy settings (only with --copy-from, and only when <root>\data does not exist yet): <old root>\data is copied
//      into <root>\data, files only, links never followed; the old folder is only read. Paths in any .json file of the new
//      data folder (backups excepted) that pointed into the old data folder are pointed at the new one. Stream keys are not files: they stay in Windows
//      Credential Manager under fixed names and keep working.
//   2. current.txt names <version>; the version it replaces is kept and named in previous.txt.
//   3. older version folders (a version name with release.json in it) other than these two are removed.
//   4. data\ujwalam.json "updateFolder" = --source (the folder Setup ran from), where the studio looks for newer setups
//      ("Update available"), only when that folder is a build folder of this project: it holds ujwalam-build.json
//      (BUILD_MARKER, written by inno-setup.mjs next to the setups it builds) and that file names --setup (the exe
//      that runs) with its SHA-256. A setup run from anywhere else (Downloads, a USB stick) leaves updateFolder as it
//      was: otherwise any Ujwalam-Setup-<higher>.exe with a .sha256 dropped there would be offered for one-click
//      install (review M2, 2026-12-04). Never a folder inside the install root.
// Exit 0 = done; 2 = bad arguments; 3 = the version folder is incomplete; 4 = the copy failed (nothing else changed);
// 5 = current.txt could not be written. A failed prune or updateFolder is logged and is not an error.
import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseVersion } from '../../services/common/version.mjs';

const inside = (child, parent) => {
  const r = path.relative(path.resolve(parent), path.resolve(child));
  return r === '' || (!r.startsWith('..') && !path.isAbsolute(r));
};

export function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (!['--root', '--version', '--source', '--setup', '--copy-from'].includes(k) || argv[i + 1] === undefined) throw new Error(`bad argument ${k}`);
    o[k.slice(2)] = argv[++i];
  }
  if (!o.root || !o.version) throw new Error('--root and --version are needed');
  if (!parseVersion(o.version)) throw new Error(`not a version: ${o.version}`);
  return o;
}

/**
 * Copies the tree src into dest (dest must not exist): regular files and folders only; links and junctions are
 * skipped (never followed), so nothing outside src is read. Returns { files, bytes, skipped }.
 */
export function copyTree(src, dest) {
  if (existsSync(dest)) throw new Error(`${dest} exists already`);
  const tmp = `${dest}.copying`;
  rmSync(tmp, { recursive: true, force: true });
  const n = { files: 0, bytes: 0, skipped: [] };
  const walk = (from, to) => {
    mkdirSync(to, { recursive: true });
    for (const e of readdirSync(from, { withFileTypes: true })) {
      const a = path.join(from, e.name);
      const b = path.join(to, e.name);
      const st = lstatSync(a);
      if (st.isSymbolicLink()) { n.skipped.push(a); continue; } // junctions read as links too
      if (st.isDirectory()) walk(a, b);
      else if (st.isFile()) { copyFileSync(a, b); n.files++; n.bytes += st.size; } else n.skipped.push(a);
    }
  };
  try {
    walk(src, tmp);
    renameSync(tmp, dest); // all or nothing: a half copy never becomes the data folder
  } catch (e) { rmSync(tmp, { recursive: true, force: true }); throw e; }
  return n;
}

/**
 * Every string in cfg (nested objects and arrays included) that names a path in oldData now names the same path in
 * newData (pure; tested). Other values are returned as they are.
 */
export function repointConfig(cfg, oldData, newData) {
  const walk = (v) => {
    if (typeof v === 'string') return path.isAbsolute(v) && inside(v, oldData) ? path.join(newData, path.relative(oldData, v)) : v;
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
export function repointDataFiles(newData, oldData) {
  const out = { changed: [], failed: [] };
  const needle = [oldData, oldData.replaceAll('\\', '\\\\')].map((s) => s.toLowerCase());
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
        const next = repointConfig(v, oldData, newData);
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

/** The version folders in root (a version name holding release.json). */
export function versionFolders(root) {
  let names = [];
  try { names = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return []; }
  return names.filter((n) => parseVersion(n) && existsSync(path.join(root, n, 'release.json')));
}

export function postInstall(o, log = () => {}) {
  const root = path.resolve(o.root);
  const verDir = path.join(root, o.version);
  if (!existsSync(path.join(verDir, 'release.json'))) { log(`STOP: ${verDir} has no release.json`); return 3; }
  const data = path.join(root, 'data');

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

  // 2. current.txt / previous.txt
  const curFile = path.join(root, 'current.txt');
  let prev = null;
  try { prev = readFileSync(curFile, 'utf8').split(/\r?\n/)[0].trim(); } catch { /* first install */ }
  try {
    if (prev && prev !== o.version && parseVersion(prev) && existsSync(path.join(root, prev, 'release.json'))) {
      writeFileSync(path.join(root, 'previous.txt'), `${prev}\n`);
      log(`previous.txt: ${prev}`);
    }
    writeFileSync(`${curFile}.new`, `${o.version}\n`);
    renameSync(`${curFile}.new`, curFile);
    log(`current.txt: ${o.version}`);
  } catch (e) { log(`STOP: current.txt could not be written (${e.code ?? e.message})`); return 5; }

  // 3. prune
  let keepPrev = null;
  try { keepPrev = readFileSync(path.join(root, 'previous.txt'), 'utf8').split(/\r?\n/)[0].trim(); } catch { /* none */ }
  for (const v of versionFolders(root)) {
    if (v === o.version || v === keepPrev) continue;
    try { rmSync(path.join(root, v), { recursive: true, force: true, maxRetries: 3 }); log(`removed old version folder ${v}`); } catch (e) { log(`old version folder ${v} kept (${e.code ?? e.message})`); }
  }

  // 4. update folder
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
  log(`install ${o.version} into ${path.resolve(o.root)}`);
  process.exit(postInstall(o, log));
}
