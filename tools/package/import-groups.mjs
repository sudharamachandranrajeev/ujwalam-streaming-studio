// SPDX-License-Identifier: GPL-3.0-or-later
// What Setup brings over from an earlier Ujwalam install, by group (D483, 2026-12-05), and how. The groups and the
// paths in each are data: data/install/import-groups.json (one file for the wizard, the after-install step and the
// uninstaller). Self-contained (Node's own modules only): the wizard runs it from its temporary folder before the
// program is installed, to measure each group.
//   node import-groups.mjs scan   --data <data folder> --groups-file <json> --out <file>
//       writes one line per group "group<TAB>id<TAB>bytes<TAB>files", one per item of the group 'other'
//       "other<TAB>path<TAB>bytes" (at most 20), and "total<TAB>bytes" (UTF-8). Nothing is changed.
//   node import-groups.mjs remove --data <data folder> --groups id,id --groups-file <json> [--log <file>]
//       deletes the items of those groups (the uninstaller's "Remove the data I tick below"); never outside the data
//       folder, links removed as links, never followed.
// runImport (called by tools/package/inno-post.mjs) moves or copies the items of the chosen groups from
// <from>\data into <to>\data, one item at a time, with a journal <to>\ujwalam-import.json written before each step:
//   move, same drive: one rename per item (Windows moves a folder whole or not at all).
//   move, other drive (or the rename refused): copy into <item>.copying, check that every file is there with the
//     same size, rename it to <item>, note "copied", then delete from the old folder only the files that are in the
//     new one with the same size. A file is in the old folder, the new one, or both; never in neither.
//   copy: like the other-drive move, without the delete. The old folder is not changed.
// A stopped run (power loss, Setup cancelled or killed) is finished by the next run from the journal: a half copy
// (.copying) is deleted and made again, a checked copy goes on to the delete step, a finished rename is noted done.
// Something already in the new data folder that this import did not put there is never overwritten (conflict: the
// old one stays). Links and junctions are never followed: one inside a copied folder is left in the old folder.
import { appendFileSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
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
    return { id: g.id, title: g.title, default: g.default, explain: g.explain, unticked: g.unticked, patterns };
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

/**
 * The items of the data folder: each { rel ('/' separators), group, dir, bytes, files }, sorted by path. A folder is
 * one item unless a more exact path of some group lies inside it. links: links and junctions (never followed, never
 * brought over). -> { items, links, totals: { <group id>: { bytes, files, items } }, total }
 */
export function scanData(dataDir, groups) {
  const items = []; const links = [];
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
  walk(dataDir, [], null);
  const totals = Object.fromEntries(groups.map((g) => [g.id, { bytes: 0, files: 0, items: 0 }]));
  for (const it of items) { const t = totals[it.group]; t.bytes += it.bytes; t.files += it.files; t.items++; }
  return { items, links, totals, total: items.reduce((a, it) => a + it.bytes, 0) };
}

/** The scan as the lines the wizard reads (pure; tested). */
export function scanLines(scan, groups) {
  const out = groups.map((g) => `group\t${g.id}\t${scan.totals[g.id].bytes}\t${scan.totals[g.id].files}`);
  for (const it of scan.items.filter((x) => x.group === 'other').slice(0, 20)) out.push(`other\t${it.rel}\t${it.bytes}`);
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

/** The files of src that are not in dest with the same size (dest a folder or a file like src). */
function missingIn(src, dest, isDir) {
  if (!isDir) {
    try { return lstatSync(src).size === lstatSync(dest).size ? [] : [path.basename(src)]; } catch { return [path.basename(src)]; }
  }
  return filesOf(src).filter(([rel, size]) => {
    try { return lstatSync(absOf(dest, rel)).size !== size; } catch { return true; }
  }).map(([rel]) => rel);
}

/**
 * Copies the tree src into dest (dest must not exist): regular files and folders only; links and junctions are
 * skipped (never followed), so nothing outside src is read. The copy is made in <dest>.copying, checked (every file
 * there with the same size), then renamed to dest: a half copy never takes dest's name. Returns { files, bytes, skipped }.
 */
export function copyTree(src, dest, { copyFile = copyFileSync } = {}) {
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
      else if (st.isFile()) { copyFile(a, b); n.files++; n.bytes += st.size; } else n.skipped.push(a);
    }
  };
  try {
    walk(src, tmp);
    const miss = missingIn(src, tmp, true);
    if (miss.length) throw new Error(`copy check failed: ${miss.length} files differ (${miss.slice(0, 3).join(', ')})`);
    renameSync(tmp, dest); // all or nothing: a half copy never becomes dest
  } catch (e) { rmSync(tmp, { recursive: true, force: true }); throw e; }
  return n;
}

function copyFileChecked(src, dest, { copyFile = copyFileSync } = {}) {
  if (existsSync(dest)) throw new Error(`${dest} exists already`);
  const tmp = `${dest}.copying`;
  try {
    copyFile(src, tmp);
    if (lstatSync(tmp).size !== lstatSync(src).size) throw new Error('copy check failed: the size differs');
    renameSync(tmp, dest);
  } catch (e) { rmSync(tmp, { force: true }); throw e; }
  return { files: 1, bytes: lstatSync(dest).size, skipped: [] };
}

/**
 * The delete step of a move: removes from src only the files that are in dest with the same size, then the folders
 * that are empty. Links are left. -> number of files left in src.
 */
function deleteMoved(src, dest, isDir, { unlink = unlinkSync } = {}) {
  if (!isDir) {
    if (missingIn(src, dest, false).length) return 1;
    try { unlink(src); return 0; } catch { return 1; }
  }
  let left = 0;
  const walk = (d, r) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      const rel = r ? `${r}/${e.name}` : e.name;
      const st = lstatSync(p);
      if (st.isSymbolicLink()) { left++; continue; }
      if (st.isDirectory()) { walk(p, rel); try { rmdirSync(p); } catch { /* something is left in it (counted) */ } continue; }
      let same = false;
      try { same = lstatSync(absOf(dest, rel)).size === st.size; } catch { same = false; }
      if (!same) { left++; continue; }
      try { unlink(p); } catch { left++; }
    }
  };
  walk(src, '');
  if (!left) { try { rmdirSync(src); } catch { /* removed once nothing holds it open */ } }
  return left;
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
 * -> null (nothing to do) or { from, to, fromData, toData, mode, items, brought: [rel], left, journalKept }.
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
    const known = new Set(o.defs.map((g) => g.id));
    const groups = [...new Set(o.groups ?? [])].filter((g) => known.has(g));
    const scan = scanData(fromData, o.defs);
    j = { version: 1, from: fromRoot, to: toRoot, mode, groups, started: new Date().toISOString(),
      items: scan.items.filter((it) => groups.includes(it.group)).map((it) => ({ rel: it.rel, group: it.group, dir: it.dir, bytes: it.bytes, state: 'pending' })) };
    log(`bringing data over from ${fromData} (${mode === 'move' ? 'move' : 'copy'}): ${groups.join(', ') || 'no groups'}; ${j.items.length} items, ${mib(j.items.reduce((a, x) => a + x.bytes, 0))}`);
    for (const g of o.defs.filter((x) => !groups.includes(x.id) && scan.totals[x.id].items)) log(`left in the old folder (not ticked): ${g.title}, ${scan.totals[g.id].items} items, ${mib(scan.totals[g.id].bytes)}`);
    for (const l of scan.links) log(`link left in the old folder (never followed): ${l}`);
    writeJson(jf, j); // before anything moves
  }
  const fromData = path.join(j.from, 'data');
  const toData = path.join(j.to, 'data');
  mkdirSync(toData, { recursive: true });
  const save = () => writeJson(jf, j);
  const hook = ops.hook ?? (() => {});
  const copyOne = (S, T, it) => (it.dir ? copyTree(S, T, ops) : copyFileChecked(S, T, ops));
  for (const it of j.items) {
    if (DONE_STATES.includes(it.state)) continue;
    const S = absOf(fromData, it.rel);
    const T = absOf(toData, it.rel);
    const ours = ['moving', 'copying', 'copied'].includes(it.state);
    const set = (state) => { it.state = state; save(); };
    const end = (state, why) => { it.state = state; if (why) it.why = why; save(); log(`${state}: ${it.rel}${why ? ` (${why})` : ''}`); };
    if (it.state === 'copying') rmSync(`${T}.copying`, { recursive: true, force: true }); // a half copy of a stopped run
    if (!existsSync(S)) { end(existsSync(T) ? 'done' : 'missing', existsSync(T) ? null : 'not in the old folder any more'); continue; }
    if (existsSync(T) && !ours) { end('conflict', 'the new data folder has it already; the old one is kept in the old folder'); continue; }
    mkdirSync(path.dirname(T), { recursive: true });
    if (j.mode === 'copy') {
      if (existsSync(T)) { end('done'); continue; } // a checked copy only ever takes T's name
      set('copying');
      try { copyOne(S, T, it); } catch (e) { end('failed', `${e.code ?? e.message}; the old folder is unchanged`); continue; }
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
      try { copyOne(S, T, it); } catch (e) { end('failed', `${e.code ?? e.message}; kept in the old folder`); continue; }
      hook('copied', it);
      set('copied');
      hook('deleting', it);
    }
    const left = deleteMoved(S, T, it.dir, ops);
    if (left) end('partly', `${left} files could not be removed from the old folder; the new folder has a copy of each`);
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
  return { from: j.from, to: j.to, fromData, toData, mode: j.mode, items: j.items, brought, left: count('failed') + count('conflict') + count('partly'), journalKept: open > 0 };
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
  for (const it of scan.items.filter((x) => want.has(x.group))) {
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
