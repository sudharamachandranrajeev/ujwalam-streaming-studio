// SPDX-License-Identifier: GPL-3.0-or-later
// What Setup brings over from an earlier Ujwalam install, by group (D483, 2026-12-05), and how. The groups and the
// paths in each are data: data/install/import-groups.json (one file for the wizard, the after-install step and the
// uninstaller). Self-contained (Node's own modules only): the wizard runs it from its temporary folder before the
// program is installed, to measure each group.
//   node import-groups.mjs scan   --data <data folder> --groups-file <json> --out <file>
//       writes one line per group "group<TAB>id<TAB>bytes<TAB>files", one per item of the group 'other'
//       "other<TAB>path<TAB>bytes" (at most 20), "pull<TAB>by<TAB>group<TAB>bytes<TAB>items" (see scanLines),
//       "link<TAB>." when the data folder is a link, and "total<TAB>bytes" (UTF-8). Nothing is changed.
//   node import-groups.mjs remove --data <data folder> --groups id,id --groups-file <json> [--log <file>]
//       deletes the items of those groups (the uninstaller's "Remove the data I tick below"); never outside the data
//       folder, links removed as links, never followed; an item a kept group's refs name is kept.
// runImport (called by tools/package/inno-post.mjs) moves or copies the items of the chosen groups from
// <from>\data into <to>\data, one item at a time, with a journal <to>\ujwalam-import.json written before each step:
//   move, same drive: one rename per item (Windows moves a folder whole or not at all).
//   move, other drive (or the rename refused): copy into <item>.copying (each copy gets its file's change time),
//     check that every file is there with the same size and change time, note who made the copy (its file id) in the
//     journal, rename it to <item>, note "copied", then delete from the old folder only the files whose size and change
//     time still match the copy (review M4: a file changed on either side after the copy is kept in both, and logged).
//     A file is in the old folder, the new one, or both; never in neither.
//   copy: like the other-drive move, without the delete. The old folder is not changed.
// A stopped run (power loss, Setup cancelled or killed) is finished by the next run from the journal: a half copy
// (.copying) is deleted and made again, a checked copy goes on to the delete step, a finished rename is noted done.
// Something already in the new data folder that this import did not put there is never overwritten and never counted
// as the import's own (review M3: only a copy with the file id noted in the journal is; anything else is a conflict
// and the old one stays). Links and junctions are never followed: one inside a copied folder is left in the old
// folder, and an old data folder (or install folder) that is itself a link is refused (review LOW d).
// A group may name refs, { file, key } (review HIGH 2): the values of key in that JSON file of the group that name a
// path in the data folder. Ticking the group also brings the items those paths are in (the posting queue's packages
// made from a clip run live in that run's work folder, services/posting/index.mjs packageRun; the ledger names them).
import { appendFileSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** The journal of an import, in the new install root. */
export const JOURNAL = 'ujwalam-import.json';
/** Item states: still to do or stopped half way, and finished. */
export const OPEN_STATES = Object.freeze(['pending', 'moving', 'copying', 'copied']);
export const DONE_STATES = Object.freeze(['done', 'partly', 'conflict', 'failed', 'missing']);

const inside = (child, parent) => {
  const r = path.relative(path.resolve(parent), path.resolve(child));
  return r === '' || (!r.startsWith('..') && !path.isAbsolute(r));
};
const readJson = (f) => { try { return JSON.parse(readFileSync(f, 'utf8').replace(/^\uFEFF/, '')); } catch { return null; } };
const writeJson = (f, v) => { const t = `${f}.new`; writeFileSync(t, `${JSON.stringify(v, null, 2)}\n`); renameSync(t, f); };
const absOf = (base, rel) => path.join(base, ...rel.split('/'));

const segRe = (seg) => new RegExp(`^${seg.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')}$`, 'i');

/** Checks and prepares the groups file's content (pure; tested). Throws on a bad file. */
export function parseGroups(v) {
  if (!v || !Array.isArray(v.groups) || !v.groups.length) throw new Error('import groups: no "groups" list');
  const ids = new Set();
  const groups = v.groups.map((g, i) => {
    if (!g || !/^[a-z]+$/.test(g.id ?? '') || ids.has(g.id)) throw new Error(`import groups: bad or repeated id at ${i}`);
    ids.add(g.id);
    for (const k of ['title', 'explain', 'unticked']) if (typeof g[k] !== 'string' || !g[k]) throw new Error(`import groups: ${g.id} has no ${k}`);
    if (typeof g.default !== 'boolean' || !Array.isArray(g.paths)) throw new Error(`import groups: ${g.id} needs "default" and "paths"`);
    const patterns = g.paths.map((p) => {
      const [rel, type, extra] = String(p).split(':');
      if (extra !== undefined || (type !== undefined && !['file', 'dir'].includes(type)) || !rel || rel.startsWith('/') || rel.split('/').some((s) => !s || s === '.' || s === '..')) {
        throw new Error(`import groups: ${g.id} has a bad path "${p}"`);
      }
      const segs = rel.split('/');
      return { group: g.id, text: p, segs: segs.map(segRe), type: type ?? null, score: segs.length * 1000 + rel.replace(/[*/]/g, '').length };
    });
    if (g.refs !== undefined && !Array.isArray(g.refs)) throw new Error(`import groups: ${g.id} "refs" is not a list`);
    const refs = (g.refs ?? []).map((r) => {
      const ok = r && typeof r.file === 'string' && typeof r.key === 'string' && r.key && !/[*:]/.test(r.file)
        && !r.file.startsWith('/') && !r.file.split('/').some((s) => !s || s === '.' || s === '..');
      if (!ok) throw new Error(`import groups: ${g.id} has a bad ref ${JSON.stringify(r)}`);
      return { file: r.file, key: r.key };
    });
    return { id: g.id, title: g.title, default: g.default, explain: g.explain, unticked: g.unticked, patterns, refs };
  });
  const last = groups.at(-1);
  if (last.id !== 'other' || last.patterns.length) throw new Error('import groups: the last group must be "other" with no paths (everything not in a group)');
  return groups;
}

export const loadGroups = (file) => {
  const v = readJson(file);
  if (!v) throw new Error(`import groups: ${file} cannot be read`);
  return parseGroups(v);
};

const allPatterns = (groups) => groups.flatMap((g) => g.patterns);

/** The group of the path segs (a file or folder) by its own most exact path, or null (pure; tested). */
export function ownGroup(segs, isDir, groups) {
  let best = null;
  for (const p of allPatterns(groups)) {
    if (p.segs.length !== segs.length || (p.type === 'file' && isDir) || (p.type === 'dir' && !isDir)) continue;
    if (!p.segs.every((re, i) => re.test(segs[i]))) continue;
    if (!best || p.score > best.score) best = p;
  }
  return best ? best.group : null;
}

/** True when a path in some group lies deeper inside the folder segs: that folder is split into its parts. */
export function splitsFolder(segs, groups) {
  return allPatterns(groups).some((p) => p.segs.length > segs.length && segs.every((s, i) => p.segs[i].test(s)));
}

function sizeOf(abs, links, rel) {
  const n = { bytes: 0, files: 0 };
  const walk = (d, r) => {
    let es = [];
    try { es = readdirSync(d); } catch { return; }
    for (const name of es) {
      const p = path.join(d, name);
      let st;
      try { st = lstatSync(p); } catch { continue; }
      if (st.isSymbolicLink()) { links.push(`${r}/${name}`); continue; }
      if (st.isDirectory()) walk(p, `${r}/${name}`);
      else if (st.isFile()) { n.bytes += st.size; n.files++; }
    }
  };
  walk(abs, rel);
  return n;
}

/** True when p is a link or junction (lstat; never followed). */
export const isLink = (p) => { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } };

/**
 * The path a JSON string value names, or null: an absolute Windows path with \ or / between folders, or a file:// URL
 * (review LOW c). -> { abs, form: 'back' | 'slash' | 'url' }
 */
export function pathOfString(s) {
  if (typeof s !== 'string' || s.length < 3) return null;
  if (/^file:\/\//i.test(s)) {
    try { return { abs: path.resolve(fileURLToPath(s)), form: 'url' }; } catch { return null; }
  }
  if (!path.isAbsolute(s) || !/^([a-zA-Z]:[\\/]|[\\/]{2}[^\\/])/.test(s)) return null;
  return { abs: path.resolve(s), form: s.includes('\\') ? 'back' : 'slash' };
}

/** The values of key anywhere in v (nested objects and arrays). */
function valuesOf(v, key, out = []) {
  if (Array.isArray(v)) for (const x of v) valuesOf(x, key, out);
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { if (k === key) out.push(x); valuesOf(x, key, out); }
  return out;
}

/** Largest refs file read; a bigger one is not read (nothing extra is brought). */
const REF_MAX_BYTES = 64 * 1048576;

/**
 * The items of other groups that each group's refs name (review HIGH 2): [{ by, rel, group, bytes, files }], one per
 * (by, item). dataDir: the data folder the refs files are in and their paths point into.
 */
function refPulls(dataDir, items, groups) {
  const byRel = new Map(items.map((it) => [it.rel.toLowerCase(), it]));
  const out = []; const seen = new Set();
  for (const g of groups) {
    for (const ref of g.refs ?? []) {
      const f = absOf(dataDir, ref.file);
      let v = null;
      try { if (!isLink(f) && lstatSync(f).size <= REF_MAX_BYTES) v = JSON.parse(readFileSync(f, 'utf8').replace(/^﻿/, '')); } catch { v = null; }
      for (const s of valuesOf(v, ref.key)) {
        const p = pathOfString(s);
        if (!p || !inside(p.abs, dataDir)) continue;
        const segs = path.relative(dataDir, p.abs).split(path.sep).filter(Boolean);
        for (let n = segs.length; n > 0; n--) {
          const it = byRel.get(segs.slice(0, n).join('/').toLowerCase());
          if (!it) continue;
          const k = `${g.id}\t${it.rel}`;
          if (it.group !== g.id && !seen.has(k)) { seen.add(k); out.push({ by: g.id, rel: it.rel, group: it.group, bytes: it.bytes, files: it.files }); }
          break;
        }
      }
    }
  }
  return out;
}

/**
 * The items of the data folder: each { rel ('/' separators), group, dir, bytes, files }, sorted by path. A folder is
 * one item unless a more exact path of some group lies inside it. links: links and junctions (never followed, never
 * brought over); a data folder that is itself a link has no items (links ['.']). pulls: the items of other groups that
 * a group's refs name (brought with that group when it is ticked).
 * -> { items, links, pulls, totals: { <group id>: { bytes, files, items } }, total }
 */
export function scanData(dataDir, groups) {
  const items = []; const links = [];
  if (isLink(dataDir)) links.push('.');
  const walk = (dir, segs, inherited) => {
    let es = [];
    try { es = readdirSync(dir).sort(); } catch { return; }
    for (const name of es) {
      const abs = path.join(dir, name);
      const s = [...segs, name];
      const rel = s.join('/');
      let st;
      try { st = lstatSync(abs); } catch { continue; }
      if (st.isSymbolicLink()) { links.push(rel); continue; }
      const isDir = st.isDirectory();
      if (!isDir && !st.isFile()) continue;
      const g = ownGroup(s, isDir, groups) ?? inherited;
      if (isDir && splitsFolder(s, groups)) { walk(abs, s, g); continue; }
      const n = isDir ? sizeOf(abs, links, rel) : { bytes: st.size, files: 1 };
      items.push({ rel, group: g ?? 'other', dir: isDir, bytes: n.bytes, files: n.files });
    }
  };
  if (!links.length) walk(dataDir, [], null);
  const totals = Object.fromEntries(groups.map((g) => [g.id, { bytes: 0, files: 0, items: 0 }]));
  for (const it of items) { const t = totals[it.group]; t.bytes += it.bytes; t.files += it.files; t.items++; }
  return { items, links, pulls: refPulls(dataDir, items, groups), totals, total: items.reduce((a, it) => a + it.bytes, 0) };
}

/** The scan as the lines the wizard reads (pure; tested). "pull<TAB>by<TAB>group<TAB>bytes<TAB>items": ticking group
 *  by also brings that much of group (when group itself is not ticked). "link<TAB>." : the data folder is a link. */
export function scanLines(scan, groups) {
  const out = groups.map((g) => `group\t${g.id}\t${scan.totals[g.id].bytes}\t${scan.totals[g.id].files}`);
  for (const it of scan.items.filter((x) => x.group === 'other').slice(0, 20)) out.push(`other\t${it.rel}\t${it.bytes}`);
  const sum = new Map();
  for (const p of scan.pulls ?? []) {
    const k = `${p.by}\t${p.group}`;
    const s = sum.get(k) ?? { bytes: 0, items: 0 };
    s.bytes += p.bytes; s.items++;
    sum.set(k, s);
  }
  for (const [k, s] of sum) out.push(`pull\t${k}\t${s.bytes}\t${s.items}`);
  if (scan.links.includes('.')) out.push('link\t.');
  out.push(`total\t${scan.total}`);
  return out;
}

/** Every regular file under a folder: [rel, size] (links skipped). */
function filesOf(dir) {
  const out = [];
  const walk = (d, r) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(p, r ? `${r}/${e.name}` : e.name);
      else if (st.isFile()) out.push([r ? `${r}/${e.name}` : e.name, st.size]);
    }
  };
  walk(dir, '');
  return out;
}

/** Change times this close count as the same (a copy's time is set through a seconds value, so it may differ by a
 *  fraction of a millisecond). */
const SAME_TIME_NS = 2000000n;

/** True when the files a and b have the same size and change time (review M4: a copy is only "the same" as long as
 *  neither side was written after the copy). */
export function sameCopy(a, b) {
  try {
    const x = lstatSync(a, { bigint: true });
    const y = lstatSync(b, { bigint: true });
    const d = x.mtimeNs > y.mtimeNs ? x.mtimeNs - y.mtimeNs : y.mtimeNs - x.mtimeNs;
    return x.isFile() && y.isFile() && x.size === y.size && d < SAME_TIME_NS;
  } catch { return false; }
}

/** Gives the copy b the change time of a, as it was before the copy (st). Windows' copy usually keeps it already. */
function stampCopy(st, b) {
  const y = lstatSync(b, { bigint: true });
  const d = st.mtimeNs > y.mtimeNs ? st.mtimeNs - y.mtimeNs : y.mtimeNs - st.mtimeNs;
  if (d >= SAME_TIME_NS) utimesSync(b, st.atime, st.mtime);
}

/** The files of src that are not in dest as the same copy (dest a folder or a file like src). */
function missingIn(src, dest, isDir) {
  if (!isDir) return sameCopy(src, dest) ? [] : [path.basename(src)];
  return filesOf(src).filter(([rel]) => !sameCopy(absOf(src, rel), absOf(dest, rel))).map(([rel]) => rel);
}

/** Who a file or folder is: its file id and creation time ('' when it is not there). A rename keeps both. */
export function idOf(p) {
  try { const s = lstatSync(p, { bigint: true }); return `${s.ino}:${s.birthtimeNs}`; } catch { return ''; }
}

/**
 * Copies the tree src into dest (dest must not exist): regular files and folders only; links and junctions are
 * skipped (never followed), so nothing outside src is read. The copy is made in <dest>.copying (each file with its
 * source's change time), checked (every file there with the same size and change time), then renamed to dest: a half
 * copy never takes dest's name. onReady(tmp) runs after the check, right before the rename (the import notes the
 * copy's id there). Returns { files, bytes, skipped }.
 */
export function copyTree(src, dest, { copyFile = copyFileSync, onReady = null } = {}) {
  if (existsSync(dest)) throw new Error(`${dest} exists already`);
  const tmp = `${dest}.copying`;
  rmSync(tmp, { recursive: true, force: true });
  const n = { files: 0, bytes: 0, skipped: [] };
  const walk = (from, to) => {
    mkdirSync(to, { recursive: true });
    for (const e of readdirSync(from, { withFileTypes: true })) {
      const a = path.join(from, e.name);
      const b = path.join(to, e.name);
      const st = lstatSync(a, { bigint: true });
      if (st.isSymbolicLink()) { n.skipped.push(a); continue; } // junctions read as links too
      if (st.isDirectory()) walk(a, b);
      else if (st.isFile()) { copyFile(a, b); stampCopy(st, b); n.files++; n.bytes += Number(st.size); } else n.skipped.push(a);
    }
  };
  try {
    walk(src, tmp);
    const miss = missingIn(src, tmp, true);
    if (miss.length) throw new Error(`copy check failed: ${miss.length} files differ (${miss.slice(0, 3).join(', ')})`);
    if (onReady) onReady(tmp);
    renameSync(tmp, dest); // all or nothing: a half copy never becomes dest
  } catch (e) { rmSync(tmp, { recursive: true, force: true }); throw e; }
  return n;
}

function copyFileChecked(src, dest, { copyFile = copyFileSync, onReady = null } = {}) {
  if (existsSync(dest)) throw new Error(`${dest} exists already`);
  const tmp = `${dest}.copying`;
  try {
    const st = lstatSync(src, { bigint: true });
    copyFile(src, tmp);
    stampCopy(st, tmp);
    if (!sameCopy(src, tmp)) throw new Error('copy check failed: the size or change time differs');
    if (onReady) onReady(tmp);
    renameSync(tmp, dest);
  } catch (e) { rmSync(tmp, { force: true }); throw e; }
  return { files: 1, bytes: lstatSync(dest).size, skipped: [] };
}

/**
 * The delete step of a move: removes from src only the files whose copy in dest has the same size and change time,
 * then the folders that are empty. Links are left. A file changed on either side after the copy is kept in both
 * (changed). -> { left: files left in src, changed: [rel] }
 */
function deleteMoved(src, dest, isDir, { unlink = unlinkSync } = {}) {
  const out = { left: 0, changed: [] };
  const one = (p, q, rel) => {
    if (!sameCopy(p, q)) { out.left++; if (existsSync(q)) out.changed.push(rel); return; }
    try { unlink(p); } catch { out.left++; }
  };
  if (!isDir) { one(src, dest, path.basename(src)); return out; }
  const walk = (d, r) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      const rel = r ? `${r}/${e.name}` : e.name;
      const st = lstatSync(p);
      if (st.isSymbolicLink()) { out.left++; continue; }
      if (st.isDirectory()) { walk(p, rel); try { rmdirSync(p); } catch { /* something is left in it (counted) */ } continue; }
      one(p, absOf(dest, rel), rel);
    }
  };
  walk(src, '');
  if (!out.left) { try { rmdirSync(src); } catch { /* removed once nothing holds it open */ } }
  return out;
}

const sleepSync = (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

/** Renames from to to; retried a few times while a file in it is in use. false when Windows refuses (or another drive). */
function tryRename(from, to, { rename = renameSync, sleep = sleepSync, tries = 3, waitMs = 500 } = {}) {
  for (let i = 1; i <= tries; i++) {
    try { rename(from, to); return true; } catch (e) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(e.code) || i === tries) return false;
      sleep(waitMs);
    }
  }
  return false;
}

const mib = (b) => `${(b / 1048576).toFixed(1)} MiB`;

/** A pending import in root (its journal), or null. */
export function pendingImport(root) {
  const j = readJson(path.join(path.resolve(root), JOURNAL));
  return j && Array.isArray(j.items) ? j : null;
}

/**
 * Brings the chosen groups over (o: { to, from, mode: 'move'|'copy', groups: [id], defs (parseGroups), resume }).
 * With a journal in to: finishes that import first (only with resume; else it is kept and nothing is done). A new
 * import needs from, and to\data must not exist yet. ops: { rename, copyFile, unlink, sleep, hook } (tests; hook(step,
 * item) runs between steps, outside any error handling, so a throw there stops the run like a power loss).
 * The journal also lists what is not brought (notBrought: unticked items and links) for repointFilter.
 * -> null (nothing to do) or { from, to, fromData, toData, mode, items, notBrought, brought: [rel], left, journalKept }.
 */
export function runImport(o, log = () => {}, ops = {}) {
  const toRoot = path.resolve(o.to);
  const jf = path.join(toRoot, JOURNAL);
  let j = pendingImport(toRoot);
  if (j) {
    if (!o.resume) { log(`an earlier Setup did not finish bringing data over from ${j.from}: kept as it is (run Setup again to finish it)`); return null; }
    log(`finishing what an earlier Setup started: bringing data over from ${j.from} (${j.mode})`);
  } else {
    if (!o.from) return null;
    const fromRoot = path.resolve(o.from);
    const mode = o.mode === 'copy' ? 'copy' : 'move';
    if (inside(toRoot, fromRoot) || inside(fromRoot, toRoot)) { log(`nothing brought over: ${fromRoot} and ${toRoot} overlap`); return null; }
    const fromData = path.join(fromRoot, 'data');
    if (existsSync(path.join(toRoot, 'data'))) { log(`nothing brought over: ${path.join(toRoot, 'data')} exists already (kept as it is)`); return null; }
    if (!existsSync(fromData)) { log(`nothing brought over: ${fromData} does not exist`); return null; }
    // Review LOW d: a link is never followed, also at the top (its target may be anywhere).
    for (const p of [fromRoot, fromData]) if (isLink(p)) { log(`nothing brought over: ${p} is a link or junction (never followed); run Setup again and pick the folder it points at`); return null; }
    const known = new Set(o.defs.map((g) => g.id));
    const groups = [...new Set(o.groups ?? [])].filter((g) => known.has(g));
    const scan = scanData(fromData, o.defs);
    // Review HIGH 2: what a ticked group's refs name in an unticked group comes along (once), noted with by.
    const pulled = new Map();
    for (const p of scan.pulls) if (groups.includes(p.by) && !groups.includes(p.group) && !pulled.has(p.rel)) pulled.set(p.rel, p.by);
    const chosen = scan.items.filter((it) => groups.includes(it.group) || pulled.has(it.rel));
    j = { version: 1, from: fromRoot, to: toRoot, mode, groups, started: new Date().toISOString(),
      items: chosen.map((it) => ({ rel: it.rel, group: it.group, ...(pulled.has(it.rel) ? { by: pulled.get(it.rel) } : {}), dir: it.dir, bytes: it.bytes, state: 'pending' })),
      notBrought: [...scan.items.filter((it) => !chosen.includes(it)).map((it) => it.rel), ...scan.links.filter((l) => l !== '.')] };
    log(`bringing data over from ${fromData} (${mode === 'move' ? 'move' : 'copy'}): ${groups.join(', ') || 'no groups'}; ${j.items.length} items, ${mib(j.items.reduce((a, x) => a + x.bytes, 0))}`);
    const title = (id) => o.defs.find((g) => g.id === id)?.title ?? id;
    for (const [rel, by] of pulled) log(`brought with ${title(by)} (its list uses files in it): ${rel} (${title(scan.items.find((x) => x.rel === rel).group)})`);
    for (const g of o.defs.filter((x) => !groups.includes(x.id) && scan.totals[x.id].items)) {
      const stay = scan.items.filter((it) => it.group === g.id && !pulled.has(it.rel));
      if (stay.length) log(`left in the old folder (not ticked): ${g.title}, ${stay.length} items, ${mib(stay.reduce((a, x) => a + x.bytes, 0))}`);
    }
    for (const l of scan.links) log(`link left in the old folder (never followed): ${l}`);
    writeJson(jf, j); // before anything moves
  }
  const fromData = path.join(j.from, 'data');
  const toData = path.join(j.to, 'data');
  mkdirSync(toData, { recursive: true });
  const save = () => writeJson(jf, j);
  const hook = ops.hook ?? (() => {});
  for (const it of j.items) {
    if (DONE_STATES.includes(it.state)) continue;
    const S = absOf(fromData, it.rel);
    const T = absOf(toData, it.rel);
    // Review M3: T is this import's own only when it is the copy whose id the journal noted right before its rename.
    // Anything else at T (the studio started while the import was half done, another program) is a conflict.
    const ours = typeof it.made === 'string' && it.made !== '' && idOf(T) === it.made;
    const set = (state) => { it.state = state; save(); };
    const end = (state, why) => { it.state = state; if (why) it.why = why; save(); log(`${state}: ${it.rel}${why ? ` (${why})` : ''}`); };
    const copyOne = () => {
      const opts = { ...ops, onReady: (tmp) => { it.made = idOf(tmp); save(); } };
      return it.dir ? copyTree(S, T, opts) : copyFileChecked(S, T, opts);
    };
    if (it.state === 'copying') rmSync(`${T}.copying`, { recursive: true, force: true }); // a half copy of a stopped run
    if (!existsSync(S)) { end(existsSync(T) ? 'done' : 'missing', existsSync(T) ? null : 'not in the old folder any more'); continue; }
    if (existsSync(T) && !ours) { end('conflict', 'the new data folder has it already; the old one is kept in the old folder'); continue; }
    mkdirSync(path.dirname(T), { recursive: true });
    if (j.mode === 'copy') {
      if (existsSync(T)) { end('done'); continue; } // this import's own checked copy (ours above)
      set('copying');
      try { copyOne(); } catch (e) { end('failed', `${e.code ?? e.message}; the old folder is unchanged`); continue; }
      hook('copied', it);
      end('done');
      continue;
    }
    if (!existsSync(T)) {
      set('moving');
      hook('moving', it);
      if (tryRename(S, T, ops)) { end('done'); continue; }
      // Another drive, or Windows refused the rename (a file in use): copy, check, then delete what was copied.
      set('copying');
      try { copyOne(); } catch (e) { end('failed', `${e.code ?? e.message}; kept in the old folder`); continue; }
      hook('copied', it);
      set('copied');
      hook('deleting', it);
    }
    const n = deleteMoved(S, T, it.dir, ops);
    for (const rel of n.changed.slice(0, 20)) log(`kept in both (changed after the copy): ${it.dir ? `${it.rel}/${rel}` : it.rel}`);
    if (n.changed.length > 20) log(`kept in both (changed after the copy): ${n.changed.length - 20} more in ${it.rel}`);
    if (n.left) end('partly', `${n.left} files are still in the old folder (${n.changed.length} changed after the copy, the rest in use or links); the new folder has its own copy of each`);
    else end('done');
  }
  // The folders the moved items were in, when they are empty now (never the old data folder itself).
  if (j.mode === 'move') {
    for (const it of j.items) {
      for (let d = path.dirname(absOf(fromData, it.rel)); inside(d, fromData) && path.resolve(d) !== path.resolve(fromData); d = path.dirname(d)) {
        try { rmdirSync(d); } catch { break; }
      }
    }
  }
  const count = (s) => j.items.filter((x) => x.state === s).length;
  const brought = j.items.filter((x) => x.state === 'done' || x.state === 'partly').map((x) => x.rel);
  const open = j.items.filter((x) => OPEN_STATES.includes(x.state)).length;
  log(`data brought over: ${count('done')} done, ${count('partly')} partly (copies in both), ${count('conflict')} kept because the new folder had them, ${count('failed')} failed (still in the old folder), ${count('missing')} missing`);
  if (!open) rmSync(jf, { force: true });
  return { from: j.from, to: j.to, fromData, toData, mode: j.mode, items: j.items, notBrought: Array.isArray(j.notBrought) ? j.notBrought : [], brought, left: count('failed') + count('conflict') + count('partly'), journalKept: open > 0 };
}

/**
 * Review M5: which paths into the old data folder may point at the new one after an import (pure; tested). rel (below
 * the old data folder, \ or /): a brought item (done, partly) or a path inside one; or a folder that holds items when
 * every item under it was brought (none failed, in conflict, missing, still open, not ticked or a link). Anything
 * else keeps pointing at the old folder, where it still is.
 */
export function repointFilter(items, notBrought = []) {
  const low = (s) => s.split(/[\\/]+/).filter(Boolean).join('/').toLowerCase();
  const yes = items.filter((x) => x.state === 'done' || x.state === 'partly').map((x) => low(x.rel));
  const no = [...items.filter((x) => x.state !== 'done' && x.state !== 'partly').map((x) => x.rel), ...notBrought].map(low);
  return (rel) => {
    const r = low(rel);
    const within = (x) => r === x || r.startsWith(`${x}/`);
    if (yes.some(within)) return true;
    if (no.some(within)) return false;
    const under = (x) => r === '' || x.startsWith(`${r}/`);
    return yes.some(under) && !no.some(under);
  };
}

/**
 * The uninstaller's "Remove the data I tick below": deletes the items of the groups ids in dataDir. Never outside
 * dataDir, never dataDir itself; links inside are removed as links. -> { removed, bytes, left: [rel] }
 */
export function removeGroups(dataDir, ids, defs, log = () => {}) {
  const base = path.resolve(dataDir);
  const want = new Set(ids);
  const scan = scanData(base, defs);
  const out = { removed: 0, bytes: 0, left: [] };
  // What a kept group's list uses (refs: the posting queue's packages in a clip work folder) is kept with it.
  const used = new Map(scan.pulls.filter((p) => !want.has(p.by)).map((p) => [p.rel, p.by]));
  for (const it of scan.items.filter((x) => want.has(x.group))) {
    if (used.has(it.rel)) { out.left.push(it.rel); log(`kept: ${it.rel} (${defs.find((g) => g.id === used.get(it.rel))?.title ?? used.get(it.rel)}, which is kept, uses files in it)`); continue; }
    const p = absOf(base, it.rel);
    if (!inside(p, base) || path.resolve(p) === base || it.rel.split('/').includes('..')) { out.left.push(it.rel); continue; }
    try { rmSync(p, { recursive: true, force: true, maxRetries: 2 }); out.removed++; out.bytes += it.bytes; } catch (e) { out.left.push(it.rel); log(`not removed: ${it.rel} (${e.code ?? e.message})`); }
    for (let d = path.dirname(p); inside(d, base) && path.resolve(d) !== base; d = path.dirname(d)) { try { rmdirSync(d); } catch { break; } }
  }
  log(`removed ${out.removed} items (${mib(out.bytes)}) of ${[...want].join(', ')}${out.left.length ? `; ${out.left.length} left` : ''}`);
  return out;
}

function cliArgs(argv) {
  const o = { cmd: argv[0] };
  for (let i = 1; i < argv.length; i++) {
    const k = argv[i];
    if (!['--data', '--groups-file', '--out', '--groups', '--log'].includes(k) || argv[i + 1] === undefined) throw new Error(`bad argument ${k}`);
    o[k.slice(2)] = argv[++i];
  }
  if (!['scan', 'remove'].includes(o.cmd) || !o.data || !o['groups-file']) throw new Error('usage: scan|remove --data <dir> --groups-file <json> ...');
  if (o.cmd === 'scan' && !o.out) throw new Error('scan needs --out');
  if (o.cmd === 'remove' && !o.groups) throw new Error('remove needs --groups');
  return o;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let o;
  try { o = cliArgs(process.argv.slice(2)); } catch (e) { console.error(`[import-groups] ${e.message}`); process.exit(2); }
  const log = (s) => { const l = `${new Date().toISOString()} [import-groups] ${s}`; console.log(l); if (o.log) { try { appendFileSync(o.log, `${l}\n`); } catch { /* console only */ } } };
  try {
    const defs = loadGroups(o['groups-file']);
    if (o.cmd === 'scan') writeFileSync(o.out, `${scanLines(scanData(path.resolve(o.data), defs), defs).join('\r\n')}\r\n`);
    else removeGroups(o.data, o.groups.split(',').map((s) => s.trim()).filter(Boolean), defs, log);
  } catch (e) { log(`STOP: ${e.message}`); process.exit(1); }
}
