// SPDX-License-Identifier: GPL-3.0-or-later
// Download manager (single-file setup, 2026-11-19; the user: "any downloadable needs to have a download manager within
// the app"). The setup carries everything the studio needs to stream, record and make clips; what it does not carry
// (big optional models) is listed in data/downloads/*.json and fetched here, on the user's click only.
//
//   GET  /ui/api/downloads                       { on, items: [{ id, name, purpose, neededBy, bytes, licence, checked,
//                                                   state, done, total, message }] }
//   POST /ui/api/downloads  { id, action }       action start | pause | resume | cancel; 200 { item } | 409 { error, message }
//
// state: missing | queued | downloading | verifying | paused | ready | failed. One download at a time, at low priority
// for the network (64 KiB reads, no parallel files). Each file goes to <data root>\downloads\partial\<id>\<file>.part
// and resumes from there with an HTTP Range request; a server that ignores Range restarts the file. When a file is
// complete its size and SHA-256 must match the manifest, else it is deleted and fetched once more, then the item
// fails with a plain message. Network errors retry 3 times (2 s, 6 s, 18 s). Cancel stops and deletes the partial
// files; Pause keeps them. Finished files move into <data root>\<dest> (never the install folder), with a
// .ujwalam-download.json marker listing what was checked.
// Never while live: start and resume are refused while the stream or the recording runs (or when that cannot be read),
// and a running download pauses itself when either starts (checked every 2 s; the download is never on the stream's
// path). Only https URLs, except http on 127.0.0.1 (tests).
// D499 (3D snaps, 2026-12-06): an item with `unpack` ({ root, exe, bytes }) is one .zip that is unpacked whole into
// <data root>\<dest>\<root> (Blender for the 3D kill snaps). Free disk space is checked first (the download plus the
// unpacked size). The zip is checked against its SHA-256 before anything reads it; its entry list is checked (every name
// inside <root>, no "..", no drive or absolute path) before Windows' own tar.exe unpacks it, hidden and at below-normal
// priority, into a temp folder next to the target; no link may come out of it; then one rename puts it in place. The
// marker is written last, so a half-unpacked folder never reads as ready. `removable` items offer Remove (one click).
// Optional words from the data: getLabel, removeLabel, readyText, missingText, version.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import { readdir as readdirAsync, rm as rmAsync, stat as statAsync } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setBackgroundPriority } from '../event-core/priority.mjs';
import { extractEntry, readZip } from '../../tools/package/zip.mjs';

export const ROUTE = '/ui/api/downloads';
export const FLAG = 'download-manager';
export const MARKER = '.ujwalam-download.json';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ID_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;
const SAFE_DEST = /^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)*$/;

/** Pure: one manifest item checked; returns a list of problems (empty = fine). */
export function itemProblems(it) {
  const p = [];
  if (!it || typeof it !== 'object') return ['not an object'];
  if (!ID_RE.test(it.id ?? '')) p.push('id');
  for (const k of ['name', 'purpose', 'licence', 'checked']) if (typeof it[k] !== 'string' || !it[k].trim()) p.push(k);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(it.checked ?? '')) p.push('checked (YYYY-MM-DD)');
  if (!SAFE_DEST.test(it.dest ?? '') || String(it.dest).split('/').includes('..')) p.push('dest');
  if (!Array.isArray(it.files) || !it.files.length) p.push('files');
  for (const f of it.files ?? []) {
    const src = f.archive ?? f;
    if (!SAFE_NAME.test(f.name ?? '')) p.push(`file name ${f.name}`);
    if (!/^https:\/\//.test(src.url ?? '')) p.push(`url of ${f.name}`);
    if (!Number.isInteger(src.bytes) || src.bytes <= 0) p.push(`bytes of ${f.name}`);
    if (!SHA_RE.test(src.sha256 ?? '')) p.push(`sha256 of ${f.name}`);
    if (f.archive) {
      if (typeof f.archive.member !== 'string' || !Number.isInteger(f.bytes) || !SHA_RE.test(f.sha256 ?? '')) p.push(`archive member of ${f.name}`);
    }
  }
  if (it.unpack !== undefined) {
    const u = it.unpack;
    if (!u || typeof u !== 'object' || !SAFE_NAME.test(u.root ?? '') || !SAFE_NAME.test(u.exe ?? '') || !Number.isInteger(u.bytes) || u.bytes <= 0) p.push('unpack');
    if (!Array.isArray(it.files) || it.files.length !== 1 || it.files[0]?.archive || !/\.zip$/i.test(it.files[0]?.name ?? '')) p.push('unpack (one .zip file)');
  }
  for (const k of ['getLabel', 'removeLabel', 'readyText', 'missingText', 'version']) if (it[k] !== undefined && (typeof it[k] !== 'string' || !it[k].trim())) p.push(k);
  if (it.removable !== undefined && typeof it.removable !== 'boolean') p.push('removable');
  // Remove deletes the whole dest: at least two levels (models/<x>), never a shared top folder
  if (it.removable === true && String(it.dest ?? '').split('/').length < 2) p.push('dest of a removable item (needs two levels, e.g. models/x)');
  return p;
}

/** Pure: a removable item's dest may not equal, contain or sit inside another item's dest (Remove deletes it whole). */
export function destOverlaps(items) {
  const inside = (a, b) => a === b || a.startsWith(`${b}/`);
  const out = [];
  for (const r of items.filter((x) => x.removable === true)) {
    for (const o of items) if (o !== r && (inside(o.dest, r.dest) || inside(r.dest, o.dest))) out.push(`${r.id} and ${o.id} share ${r.dest}`);
  }
  return out;
}

// ---------------------------------------------------------------- D499: unpacked items

/** Windows' own tar.exe (bsdtar; reads zip), by its full path (never from PATH). Linux (D529): /usr/bin/bsdtar
 *  (libarchive, a pacman dependency on Arch); GNU tar cannot read zip. */
export const tarExe = (env = process.env, platform = process.platform) => (platform === 'win32'
  ? path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : '/usr/bin/bsdtar');

/** Pure: a zip entry name that stays inside root/ (forward slashes, no "..", ".", empty part, drive, colon or backslash). */
export function safeEntryName(name, root) {
  if (typeof name !== 'string' || !name || name.length > 400) return false;
  if (/[\\:\0]/.test(name) || name.startsWith('/')) return false;
  const segs = name.replace(/\/$/, '').split('/');
  if (segs.some((x) => x === '' || x === '.' || x === '..')) return false;
  return segs[0] === root;
}

/** Runs tar.exe hidden at below-normal priority; stops it on the signal. -> { code, out, err } | rejects (e.code 'aborted'). */
export function runTar(args, { signal, spawnFn = spawn, tar = tarExe() } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(abortedError()); return; }
    let p;
    try { p = spawnFn(tar, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { reject(e); return; }
    try { if (p.pid) setBackgroundPriority(p.pid); } catch { /* stays at the default */ }
    const out = []; const err = [];
    p.stdout?.on('data', (d) => out.push(d));
    p.stderr?.on('data', (d) => { if (err.length < 64) err.push(d); });
    const onAbort = () => { try { p.kill(); } catch { /* gone */ } };
    signal?.addEventListener('abort', onAbort, { once: true });
    const done = () => signal?.removeEventListener('abort', onAbort);
    p.on('error', (e) => { done(); reject(e); });
    p.on('close', (code) => {
      done();
      if (signal?.aborted) reject(abortedError());
      else resolve({ code, out: Buffer.concat(out).toString('utf8'), err: Buffer.concat(err).toString('utf8') });
    });
  });
}

const unpackError = (why, { keep = true } = {}) => Object.assign(new Error(why), { code: 'unpack', keep });

/**
 * Unpacks a zip (already checked against its SHA-256) into dir/root: the entry list first (every name inside root/,
 * root/exe present), then tar.exe into a temp folder next to the target, no link in the result, then one rename. An old
 * dir/root is moved aside and deleted only after the new one is in place (put back when the rename fails).
 * run: runTar stand-in (tests). Rejects with e.code 'unpack' (e.keep false: the zip itself is unsafe) or 'aborted'.
 */
export async function unpackZip({ zip, dir, root, exe, signal, run = runTar, now = Date.now }) {
  mkdirSync(dir, { recursive: true });
  const tmpDir = path.join(dir, `.unpacking-${process.pid}-${now()}`);
  mkdirSync(tmpDir, { recursive: true });
  try {
    const l = await run(['-tf', zip], { signal });
    if (l.code !== 0) throw unpackError('the downloaded zip could not be read', { keep: false });
    const names = l.out.split(/\r?\n/).filter((n) => n !== '');
    const bad = names.find((n) => !safeEntryName(n, root));
    if (!names.length || bad !== undefined) throw unpackError(`the zip has a file outside the ${root} folder (${JSON.stringify(String(bad ?? '')).slice(0, 80)}); nothing was unpacked`, { keep: false });
    if (!names.includes(`${root}/${exe}`)) throw unpackError(`${exe} is not in the zip`, { keep: false });
    throwIfAborted(signal);
    const x = await run(['-xf', zip, '-C', tmpDir], { signal });
    if (x.code !== 0) throw unpackError(`unpacking stopped (${(x.err.split(/\r?\n/).find((s) => s.trim()) ?? `tar exit ${x.code}`).trim().slice(0, 120)})`);
    // a link (symlink or junction) could point outside the folder: none may come out of the zip
    const link = (await readdirAsync(tmpDir, { withFileTypes: true, recursive: true })).find((d) => d.isSymbolicLink());
    if (link) throw unpackError(`the zip holds a link (${link.name}); nothing was kept`, { keep: false });
    const top = readdirSync(tmpDir);
    if (top.length !== 1 || top[0] !== root) throw unpackError(`the zip did not unpack into one ${root} folder`, { keep: false });
    if (!statSync(path.join(tmpDir, root, exe)).isFile()) throw unpackError(`${exe} is missing after unpacking`);
    throwIfAborted(signal);
    const target = path.join(dir, root);
    const old = existsSync(target) ? path.join(dir, `.old-${process.pid}-${now()}`) : null;
    if (old) { try { renameSync(target, old); } catch (e) { throw unpackError(`the old copy is in use (${e.code ?? e.message}); close what uses it and try again`); } }
    try { renameSync(path.join(tmpDir, root), target); } catch (e) {
      if (old) { try { renameSync(old, target); } catch { /* left aside */ } }
      throw unpackError(`the unpacked folder could not be moved into place (${e.code ?? e.message})`);
    }
    // async deletes (review 2026-12-06): a 1 GB tree removed with rmSync blocked the UI server for seconds
    if (old) await rmAsync(old, { recursive: true, force: true }).catch(() => { /* swept on the next start */ });
  } finally {
    await rmAsync(tmpDir, { recursive: true, force: true }).catch(() => { /* swept on the next start */ });
  }
}

/** Files and bytes of an unpacked tree (async, 64 stats at a time): { files, bytes, links }. */
export async function treeSize(dir) {
  const ents = await readdirAsync(dir, { withFileTypes: true, recursive: true });
  let files = 0; let bytes = 0; let links = 0;
  const list = ents.filter((d) => { if (d.isSymbolicLink()) links++; return d.isFile(); });
  for (let i = 0; i < list.length; i += 64) {
    const sizes = await Promise.all(list.slice(i, i + 64).map((d) => statAsync(path.join(d.parentPath ?? d.path, d.name)).then((s) => s.size)));
    files += sizes.length; bytes += sizes.reduce((a, b) => a + b, 0);
  }
  return { files, bytes, links };
}

/** Leftovers of a stopped unpack, replace or remove (.unpacking-*, .old-* in dest; <dest>.removing-* next to it):
 *  deleted in the background. Returns the promise (tests). */
export function sweepLeftovers(dest) {
  const jobs = [];
  const list = (d) => { try { return readdirSync(d); } catch { return []; } };
  for (const n of list(dest)) if (/^\.(unpacking|old)-/.test(n)) jobs.push(path.join(dest, n));
  const base = path.basename(dest);
  for (const n of list(path.dirname(dest))) if (n.startsWith(`${base}.removing-`)) jobs.push(path.join(path.dirname(dest), n));
  return Promise.all(jobs.map((p) => rmAsync(p, { recursive: true, force: true }).catch(() => {})));
}

/** Free bytes on the drive of dir (its nearest existing parent), or null when it cannot be read. */
export function freeBytesAt(dir) {
  let d = path.resolve(dir);
  for (;;) {
    try { const s = statfsSync(d); return Number(s.bavail) * Number(s.bsize); } catch {
      const up = path.dirname(d);
      if (up === d) return null;
      d = up;
    }
  }
}

const sizeText = (b) => (b >= 1073741824 ? `${(b / 1073741824).toFixed(1)} GB` : `${Math.max(1, Math.round(b / 1048576))} MB`);

/** Reads data/downloads/*.json (each { items: [...] }); throws on a bad item (fail closed). */
export function loadItems(repo = REPO) {
  const dir = path.join(repo, 'data', 'downloads');
  const out = [];
  let names = [];
  try { names = readdirSync(dir).filter((n) => /^[a-z0-9-]+\.json$/.test(n)).sort(); } catch { return out; }
  for (const n of names) {
    const j = JSON.parse(readFileSync(path.join(dir, n), 'utf8'));
    for (const it of j.items ?? []) {
      const bad = itemProblems(it);
      if (bad.length) throw new Error(`data/downloads/${n}: item ${it?.id}: bad ${bad.join(', ')}`);
      if (out.some((x) => x.id === it.id)) throw new Error(`data/downloads/${n}: duplicate id ${it.id}`);
      out.push(it);
    }
  }
  const shared = destOverlaps(out);
  if (shared.length) throw new Error(`data/downloads: a removable item's folder is shared (${shared.join('; ')})`);
  return out;
}

export const itemBytes = (it) => it.files.reduce((s, f) => s + (f.archive ? 0 : f.bytes), 0)
  + [...new Map(it.files.filter((f) => f.archive).map((f) => [f.archive.url, f.archive.bytes])).values()].reduce((s, b) => s + b, 0);

/** States of an item that is on its way (D499: unpacking too). */
const BUSY = Object.freeze(['queued', 'downloading', 'verifying', 'unpacking']);
const abortedError = () => Object.assign(new Error('aborted'), { code: 'aborted' });
const throwIfAborted = (signal) => { if (signal?.aborted) throw abortedError(); };

/**
 * SHA-256 of a file, read in 1 MiB chunks. With a signal, it stops between chunks once the signal is aborted and
 * rejects with e.code 'aborted' (Codex review round 2: a long hash ran on after Pause, Cancel or the stream starting).
 * between(): test seam, awaited after each chunk.
 */
export async function sha256File(file, { signal, between } = {}) {
  const h = createHash('sha256');
  const s = createReadStream(file, { highWaterMark: 1 << 20 });
  try {
    for await (const d of s) {
      throwIfAborted(signal);
      h.update(d);
      if (between) await between();
      throwIfAborted(signal);
    }
  } finally { s.destroy(); }
  return h.digest('hex');
}

const sizeOf = (f) => { try { return statSync(f).size; } catch { return -1; } };

const statOf = (f) => { try { const s = statSync(f, { bigint: true }); return { size: Number(s.size), mtimeMs: Math.round(Number(s.mtimeMs)), ino: String(s.ino) }; } catch { return null; } };

/**
 * True when every file of the item is in dest and matches the marker written right after its SHA-256 was checked:
 * the same SHA-256 as the manifest, the same size, modification time and file id. A file changed in place (even with
 * the same length) gets a new modification time, a replaced file a new id, so it no longer counts as ready.
 * (Codex review 2026-11-20: size alone was trusted.) This is the cheap check for the studio's list; it does not prove
 * the content (a same-size restore can keep the time): verifyOnUse() hashes every file before first use.
 */
export function isReady(dataRoot, it) {
  const dest = path.join(dataRoot, ...it.dest.split('/'));
  let m;
  try { m = JSON.parse(readFileSync(path.join(dest, MARKER), 'utf8')); } catch { return false; }
  if (it.unpack) { // D499: the zip's SHA-256 was checked before unpacking; the program file must be the one unpacked then
    const u = m.unpacked;
    const s = statOf(path.join(dest, it.unpack.root, it.unpack.exe));
    return !!u && !!s && u.sha256 === it.files[0].sha256 && u.root === it.unpack.root && u.exe?.size === s.size && u.exe.mtimeMs === s.mtimeMs && u.exe.ino === s.ino;
  }
  return it.files.every((f) => {
    const e = m.files?.[f.name];
    const s = statOf(path.join(dest, f.name));
    return !!e && !!s && e.sha256 === f.sha256 && s.size === f.bytes && e.size === s.size && e.mtimeMs === s.mtimeMs && e.ino === s.ino;
  });
}

// Per process: files whose full SHA-256 matched, keyed by path + size + mtime + id (a change of any of those hashes
// again). Codex review round 2.
const verifiedFiles = new Set();
// D499: unpacked trees whose file count and size were walked, keyed by marker file + its text -> true | false.
const verifiedTrees = new Map();
/** The cached tree check of an unpacked item (no walk): true, false, or undefined when not walked in this process yet. */
export function treeVerdict(dataRoot, it) {
  const mf = path.join(dataRoot, ...it.dest.split('/'), MARKER);
  return verifiedTrees.get(`${mf}|${readMarker(mf)}`);
}

/**
 * Full check before a worker or feature first uses the model in this app run: isReady, then the SHA-256 of every file
 * (cached per process). A mismatch removes the marker, so the item reads as missing and the download is offered again.
 * Resolves true or false; never throws.
 */
export async function verifyOnUse(dataRoot, it, { log = () => {}, between } = {}) {
  const dest = path.join(dataRoot, ...it.dest.split('/'));
  const markerFile = path.join(dest, MARKER);
  const seen = readMarker(markerFile); // the marker this check is about (Codex review round 3)
  if (!isReady(dataRoot, it)) return false;
  if (it.unpack) {
    // D499: the unpacked tree (thousands of files) is not hashed again (the zip was, right before unpacking). Its file
    // count and total size must still equal what the marker recorded: walked once per marker per process, async.
    const key = `${markerFile}|${seen}`;
    if (!verifiedTrees.has(key)) {
      let ok = false;
      try {
        const m = JSON.parse(seen);
        const t = await treeSize(path.join(dest, it.unpack.root));
        ok = t.links === 0 && t.files === m.unpacked.files && t.bytes === m.unpacked.bytes;
      } catch { ok = false; }
      verifiedTrees.set(key, ok);
      if (!ok) {
        if (readMarker(markerFile) === seen) rmSync(markerFile, { force: true });
        log(`downloads: ${it.id} was changed after it was unpacked; it reads as missing until downloaded again`);
      }
    }
    return verifiedTrees.get(key);
  }
  try {
    for (const f of it.files) {
      const p = path.join(dest, f.name);
      const s = statOf(p);
      const key = `${p}|${s?.size}|${s?.mtimeMs}|${s?.ino}`;
      if (verifiedFiles.has(key)) continue;
      if (!s || (await sha256File(p, { between })) !== f.sha256) {
        // Removed only when it is still the marker that was read: a download that finished meanwhile wrote a new one.
        if (seen !== null && readMarker(markerFile) === seen) {
          rmSync(markerFile, { force: true });
          log(`downloads: ${it.id}/${f.name} does not match its checksum; it reads as missing until downloaded again`);
        }
        return false;
      }
      verifiedFiles.add(key);
    }
    return true;
  } catch (e) {
    log(`downloads: ${it.id} could not be checked (${e.message})`);
    return false;
  }
}

const readMarker = (f) => { try { return readFileSync(f, 'utf8'); } catch { return null; } };

/**
 * A worker's model gate (Codex review round 3): check() -> true (usable), false (missing or damaged) or null (being
 * checked; onChange is called when it settles). After a failure it re-arms by itself when the item's ready marker
 * changes (the studio's Downloads page finished it, in its own process), so the worker starts after the download.
 */
export function createModelGate(id, { modelsDir = process.env.UJWALAM_MODELS_DIR, items, log = () => {}, onChange = () => {}, usable = modelUsable } = {}) {
  let state = 'unchecked'; // unchecked | checking | true | false
  let checkedMarker = null; // the ready marker as read right BEFORE the last check (Codex round 4)
  const markerFile = () => {
    if (!modelsDir) return null;
    let list = items;
    try { list ??= loadItems(); } catch { return null; }
    const it = list.find((x) => x.id === id);
    return it ? path.join(path.dirname(path.resolve(modelsDir)), ...it.dest.split('/'), MARKER) : null;
  };
  return {
    check() {
      // Codex round 4: the marker is compared with the one read BEFORE the last check, so a download that finished
      // during a failed check is checked again; and a usable model whose marker changed (replaced) is checked again too.
      if (state === false || state === true) {
        const f = markerFile();
        const now = f ? readMarker(f) : null;
        if (state === false ? now !== null && now !== checkedMarker : now !== checkedMarker) state = 'unchecked';
      }
      if (state === true || state === false) return state;
      if (state === 'checking') return null;
      state = 'checking';
      const f = markerFile();
      checkedMarker = f ? readMarker(f) : null;
      Promise.resolve(usable(id, { modelsDir, items, log })).catch(() => false).then((ok) => {
        state = ok === true;
        onChange(state);
      });
      return null;
    },
  };
}

/**
 * The first-use check for a managed model, for the code that starts a worker: resolves true (checked, or not a managed
 * download here: a checkout keeps its models under data/models), or false (missing or not matching: download it in
 * Settings > Downloads). modelsDir: UJWALAM_MODELS_DIR (<data root>\models), set by the installed launcher.
 */
export async function modelUsable(id, { modelsDir = process.env.UJWALAM_MODELS_DIR, items, log = () => {} } = {}) {
  if (!modelsDir) return true;
  let list = items;
  try { list ??= loadItems(); } catch (e) { log(`downloads: ${e.message}`); return false; }
  const it = list.find((x) => x.id === id);
  if (!it) return true;
  return verifyOnUse(path.dirname(path.resolve(modelsDir)), it, { log });
}

function allowedUrl(u) {
  try {
    const x = new URL(u);
    return x.protocol === 'https:' || (x.protocol === 'http:' && x.hostname === '127.0.0.1');
  } catch { return false; }
}

/**
 * Fetches url into file from its current size (Range). onBytes(n) is called as bytes arrive. Resolves with the final
 * size; rejects with e.code 'aborted' on signal, 'http' on a bad status. Follows up to 5 redirects (https only).
 */
export function fetchTo(url, file, { signal, onBytes = () => {}, redirects = 5 } = {}) {
  return new Promise((resolve, reject) => {
    if (!allowedUrl(url)) { reject(Object.assign(new Error(`refused URL ${url}`), { code: 'url' })); return; }
    const have = Math.max(0, sizeOf(file));
    const lib = url.startsWith('https:') ? https : http;
    const req = lib.get(url, { headers: { 'User-Agent': 'Ujwalam-download-manager', ...(have ? { Range: `bytes=${have}-` } : {}) }, signal }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        if (redirects <= 0) { reject(Object.assign(new Error('too many redirects'), { code: 'http' })); return; }
        fetchTo(new URL(res.headers.location, url).href, file, { signal, onBytes, redirects: redirects - 1 }).then(resolve, reject);
        return;
      }
      if (res.statusCode === 416 && have) { res.resume(); resolve(have); return; } // already complete
      if (res.statusCode !== 200 && res.statusCode !== 206) { res.resume(); reject(Object.assign(new Error(`the server answered ${res.statusCode}`), { code: 'http', status: res.statusCode })); return; }
      const append = res.statusCode === 206 && have > 0;
      if (!append && have) onBytes(-have); // the server ignored Range: start the file again
      const out = createWriteStream(file, { flags: append ? 'a' : 'w', highWaterMark: 1 << 16 });
      res.on('data', (d) => onBytes(d.length));
      res.pipe(out);
      const fail = (e) => { out.destroy(); reject(e?.name === 'AbortError' || signal?.aborted ? Object.assign(new Error('aborted'), { code: 'aborted' }) : e); };
      res.on('error', fail);
      res.on('aborted', () => fail(Object.assign(new Error('the connection dropped'), { code: 'net' })));
      out.on('error', fail);
      out.on('finish', () => resolve(sizeOf(file)));
    });
    req.on('error', (e) => reject(e?.name === 'AbortError' || signal?.aborted ? Object.assign(new Error('aborted'), { code: 'aborted' }) : e));
  });
}

/**
 * opts: { json, log, dataRoot, repo, items (tests), hostStatus: async () => host.status, isOn: () => flag, now,
 *         retryDelays (tests), watchMs (tests) }.
 * Returns { handle(method, route, res, body) -> Promise<boolean>, list(), run(id) (tests: the running promise) }.
 */
export function createDownloads(opts) {
  const { json, dataRoot } = opts;
  const log = opts.log ?? (() => {});
  const isOn = opts.isOn ?? (() => true);
  const delays = opts.retryDelays ?? [2000, 6000, 18000];
  const watchMs = opts.watchMs ?? 2000;
  let items;
  let loadError = null;
  try {
    items = opts.items ?? loadItems(opts.repo ?? REPO);
    const shared = destOverlaps(items);
    if (shared.length) throw new Error(`a removable item's folder is shared (${shared.join('; ')})`);
  } catch (e) { items = []; loadError = e.message; log(`downloads: ${e.message}`); }
  const st = new Map(); // id -> { state, done, total, message, ctrl, promise }
  const queue = [];
  let running = null;
  const background = new Set(); // D499: deletes running after an answer (tests wait for them: settled())
  const later = (p) => { background.add(p); p.finally(() => background.delete(p)); return p; };

  const partialDir = (it) => path.join(dataRoot, 'downloads', 'partial', it.id);
  const destDir = (it) => path.join(dataRoot, ...it.dest.split('/'));
  // D499: an unpack that failed (the checked zip kept) says so after a restart too, not "Paused at 100 %"
  const failNote = (it) => path.join(partialDir(it), 'unpack-failed.json');
  const readFailNote = (it) => { try { return JSON.parse(readFileSync(failNote(it), 'utf8')).message ?? null; } catch { return null; } };
  // leftovers of a stopped unpack, replace or remove from an earlier run
  for (const it of items) if (it.unpack || it.removable) later(sweepLeftovers(destDir(it)));
  const sources = (it) => { // what is fetched: plain files, and each archive once
    const m = new Map();
    for (const f of it.files) {
      const s = f.archive ?? f;
      if (!m.has(s.url)) m.set(s.url, { url: s.url, bytes: s.bytes, sha256: s.sha256, name: f.archive ? `archive-${s.sha256.slice(0, 12)}.zip` : f.name });
    }
    return [...m.values()];
  };
  const partialBytes = (it) => sources(it).reduce((s, x) => s + Math.max(0, Math.min(x.bytes, sizeOf(path.join(partialDir(it), `${x.name}.part`)))) + (sizeOf(path.join(partialDir(it), x.name)) === x.bytes ? x.bytes : 0), 0);

  function view(it) {
    const s = st.get(it.id);
    const total = itemBytes(it);
    const ready = !s?.state || s.state === 'ready' ? isReady(dataRoot, it) : false;
    const failed = !s?.state && !ready && it.unpack ? readFailNote(it) : null;
    const state = s?.state && s.state !== 'ready' ? s.state : ready ? 'ready' : failed ? 'failed' : partialBytes(it) > 0 ? 'paused' : 'missing';
    return {
      id: it.id, name: it.name, purpose: it.purpose, neededBy: it.neededBy ?? null, bytes: total, licence: it.licence, checked: it.checked,
      state, done: state === 'ready' ? total : s?.done ?? partialBytes(it), total, message: s?.message ?? failed ?? null,
      // D499: the size on disk once unpacked (the button shows it), and the item's own words
      diskBytes: it.unpack ? it.unpack.bytes : total, version: it.version ?? null, removable: it.removable === true,
      getLabel: it.getLabel ?? null, removeLabel: it.removeLabel ?? null, readyText: it.readyText ?? null, missingText: it.missingText ?? null,
    };
  }
  const list = () => items.map(view);

  async function onAir() {
    try {
      const hs = await opts.hostStatus();
      return !hs || hs.live === true || hs.recording === true || hs.starting === true;
    } catch { return true; }
  }

  const sleep = (ms, signal) => new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => { clearTimeout(t); reject(Object.assign(new Error('aborted'), { code: 'aborted' })); }, { once: true });
  });

  async function fetchSource(it, s, src, ctrl) {
    const dir = partialDir(it);
    const done = path.join(dir, src.name);
    if (sizeOf(done) === src.bytes) {
      // Fetched and checked in an earlier run: checked again now, since it may have changed while it waited (Codex
      // review 2026-11-20). A mismatch is deleted and fetched again.
      s.state = 'verifying';
      const same = (await sha256File(done, { signal: ctrl.signal, between: opts.hashBetween })) === src.sha256;
      s.state = 'downloading';
      if (same) return done;
      s.done -= src.bytes;
      rmSync(done, { force: true });
      log(`downloads: ${it.id}/${src.name} changed since it was checked; fetching it again`);
    }
    const part = path.join(dir, `${src.name}.part`);
    for (let pass = 0; pass < 2; pass++) { // a checksum miss: delete and fetch once more
      let tries = 0;
      for (;;) {
        try {
          if (sizeOf(part) > src.bytes) rmSync(part, { force: true });
          if (sizeOf(part) < src.bytes) await fetchTo(src.url, part, { signal: ctrl.signal, onBytes: (n) => { s.done += n; } });
          break;
        } catch (e) {
          if (e.code === 'aborted' || e.code === 'url' || (e.code === 'http' && e.status && e.status < 500 && e.status !== 408 && e.status !== 429)) throw e;
          if (tries >= delays.length) throw e;
          s.message = `Connection problem (${e.message}); trying again in ${Math.round(delays[tries] / 1000)} s.`;
          await sleep(delays[tries++], ctrl.signal);
          s.message = null;
        }
      }
      s.state = 'verifying';
      const ok = sizeOf(part) === src.bytes && (await sha256File(part, { signal: ctrl.signal, between: opts.hashBetween })) === src.sha256;
      throwIfAborted(ctrl.signal);
      if (ok) { renameSync(part, done); s.state = 'downloading'; return done; }
      s.done -= Math.max(0, sizeOf(part));
      rmSync(part, { force: true });
      s.state = 'downloading';
      log(`downloads: ${it.id}/${src.name} did not match its checksum (pass ${pass + 1})`);
    }
    throw Object.assign(new Error(`${src.name} did not match its checksum after two downloads; nothing was kept. Try again later.`), { code: 'sha' });
  }

  // Every step checks the signal: an abort at any point leaves the item paused or cancelled, never ready.
  // D499: the checked zip is unpacked whole (unpackZip), then the marker names the program file as it was unpacked.
  async function installUnpacked(it, zip, signal) {
    const dest = destDir(it);
    const { root, exe } = it.unpack;
    rmSync(failNote(it), { force: true });
    // checked once more right before tar reads it: the file checked is the file unpacked (as install() does for files)
    if (sizeOf(zip) !== it.files[0].bytes || (await sha256File(zip, { signal, between: opts.hashBetween })) !== it.files[0].sha256) {
      rmSync(zip, { force: true });
      throw Object.assign(new Error(`${it.files[0].name} changed after it was checked; it was deleted. Click Try again to fetch it again.`), { code: 'sha' });
    }
    await unpackZip({ zip, dir: dest, root, exe, signal, run: opts.tarRun ?? runTar, now: opts.now ?? Date.now });
    const s = statOf(path.join(dest, root, exe));
    const tree = await treeSize(path.join(dest, root)); // what the first-use check compares (verifyOnUse)
    const marker = { id: it.id, checked: new Date(opts.now?.() ?? Date.now()).toISOString(), version: it.version ?? null, files: {},
      unpacked: { root, sha256: it.files[0].sha256, files: tree.files, bytes: tree.bytes, exe: { path: `${root}/${exe}`, size: s.size, mtimeMs: s.mtimeMs, ino: s.ino } } };
    const mf = path.join(dest, MARKER);
    writeFileSync(`${mf}.new`, `${JSON.stringify(marker, null, 2)}\n`);
    renameSync(`${mf}.new`, mf);
    rmSync(partialDir(it), { recursive: true, force: true });
    // anything else in dest (an older version's folder after a version bump) goes, in the background
    for (const n of readdirSync(dest)) if (n !== root && n !== MARKER) later(rmAsync(path.join(dest, n), { recursive: true, force: true }).catch(() => {}));
  }

  async function install(it, got, signal) {
    if (it.unpack) { await installUnpacked(it, got.get(it.files[0].url), signal); return; }
    const dest = destDir(it);
    mkdirSync(dest, { recursive: true });
    const marker = { id: it.id, checked: new Date(opts.now?.() ?? Date.now()).toISOString(), files: {} };
    // Every file is checked first and only then are they all moved into place, with no wait in between (Codex review
    // round 3: an abort between moves left a half-moved item that was fetched again on resume).
    const moves = [];
    for (const f of it.files) {
      throwIfAborted(signal);
      const target = path.join(dest, f.name);
      if (f.archive) {
        const zip = got.get(f.archive.url);
        const e = readZip(zip).find((x) => x.name === f.archive.member);
        if (!e) throw Object.assign(new Error(`${f.name} is not in the downloaded archive`), { code: 'sha' });
        const data = extractEntry(zip, e);
        if (data.length !== f.bytes || createHash('sha256').update(data).digest('hex') !== f.sha256) throw Object.assign(new Error(`${f.name} in the archive did not match its checksum`), { code: 'sha' });
        throwIfAborted(signal);
        writeFileSync(`${target}.new`, data);
        moves.push([`${target}.new`, target, f]);
      } else {
        // Checked once more right before it is moved into place: the file checked is the file used.
        const from = got.get(f.url);
        if (sizeOf(from) !== f.bytes || (await sha256File(from, { signal, between: opts.hashBetween })) !== f.sha256) {
          rmSync(from, { force: true });
          throw Object.assign(new Error(`${f.name} changed after it was checked; it was deleted. Click Download to fetch it again.`), { code: 'sha' });
        }
        moves.push([from, target, f]);
      }
    }
    throwIfAborted(signal);
    // Codex round 4: all or nothing. The old marker and the old files move aside into a staging folder first, then the
    // new files move in. Any failure (on Windows: a file another program holds open) moves back what was moved, so the
    // old set and its marker stay whole; the new files stay in the partial folder for the next try.
    const move = opts.renameFn ?? renameSync;
    const stage = path.join(dest, `.replacing-${process.pid}-${Date.now()}`);
    mkdirSync(stage, { recursive: true });
    const aside = []; const placed = [];
    const markerFile = path.join(dest, MARKER);
    try {
      if (existsSync(markerFile)) { move(markerFile, path.join(stage, MARKER)); aside.push([markerFile, path.join(stage, MARKER)]); }
      moves.forEach(([, target], k) => {
        if (existsSync(target)) { const to = path.join(stage, String(k)); move(target, to); aside.push([target, to]); }
      });
      for (const [from, target] of moves) { move(from, target); placed.push([from, target]); }
    } catch (e) {
      for (const [from, target] of placed.reverse()) { try { renameSync(target, from); } catch { /* left as it is */ } }
      for (const [orig, to] of aside.reverse()) { try { renameSync(to, orig); } catch { /* left in the staging folder */ } }
      try { rmSync(stage, { recursive: true, force: true }); } catch { /* empty or held */ }
      throw Object.assign(new Error(`a file could not be replaced (${e.code ?? e.message}); the model was left as it was. Close what uses it and click Download again.`), { code: 'in-use' });
    }
    for (const [, target, f] of moves) {
      const st2 = statOf(target);
      marker.files[f.name] = { sha256: f.sha256, size: st2.size, mtimeMs: st2.mtimeMs, ino: st2.ino };
    }
    writeFileSync(markerFile, `${JSON.stringify(marker, null, 2)}\n`);
    try { rmSync(stage, { recursive: true, force: true }); } catch { /* removed on the next install */ }
    rmSync(partialDir(it), { recursive: true, force: true });
  }

  async function runOne(it) {
    const s = st.get(it.id);
    const ctrl = new AbortController();
    s.ctrl = ctrl;
    s.state = 'downloading';
    s.message = null;
    s.done = partialBytes(it);
    s.total = itemBytes(it);
    mkdirSync(partialDir(it), { recursive: true });
    // Live or recording starts: pause (the partial files stay; the user resumes after the stream).
    const watch = setInterval(async () => { if (await onAir() && !ctrl.signal.aborted) { s.why = 'live'; ctrl.abort(); } }, watchMs);
    try {
      const got = new Map();
      for (const src of sources(it)) got.set(src.url, await fetchSource(it, s, src, ctrl));
      s.state = it.unpack ? 'unpacking' : 'verifying';
      await install(it, got, ctrl.signal);
      throwIfAborted(ctrl.signal);
      s.state = 'ready';
      s.message = null;
      log(`downloads: ${it.id} ready`);
    } catch (e) {
      if (e.code === 'aborted') {
        if (s.why === 'cancel') {
          rmSync(partialDir(it), { recursive: true, force: true });
          s.state = 'missing'; s.done = 0; s.message = 'Cancelled; the partial download was deleted.';
        } else {
          s.state = 'paused';
          s.message = s.why === 'live' ? 'Paused because the stream or a recording started. Resume it when you are off air.' : 'Paused.';
        }
      } else if (e.code === 'unpack') {
        // D499: an unsafe zip is deleted; any other unpack failure keeps the checked zip, so Try again does not download it again
        if (!e.keep) rmSync(partialDir(it), { recursive: true, force: true });
        s.state = 'failed'; s.done = e.keep ? s.done : 0;
        s.message = `${it.name} could not be unpacked: ${e.message}. ${e.keep ? 'The download is kept' : 'Nothing was kept'}; click Try again.`;
        if (e.keep) { try { writeFileSync(failNote(it), `${JSON.stringify({ message: s.message })}\n`); } catch { /* shown as paused after a restart */ } }
        log(`downloads: ${it.id} unpack failed (${e.message})`);
      } else {
        s.state = 'failed';
        s.message = e.code === 'sha' || e.code === 'in-use' ? e.message : `The download stopped: ${e.message}. Click ${it.getLabel ? 'Try again' : 'Resume'} to try again; what is already downloaded is kept.`;
        log(`downloads: ${it.id} failed (${e.code ?? ''} ${e.message})`);
      }
    } finally {
      clearInterval(watch);
      s.ctrl = null;
      s.why0 = s.why;
      s.why = null;
    }
  }

  // Live, recording or unknown: every waiting item is paused too, not only the running one (Codex review 2026-11-20:
  // the next item used to start the moment the stream did).
  function pauseQueue(why) {
    for (const q of queue.splice(0)) {
      const s = st.get(q.id);
      s.state = 'paused';
      s.message = why === 'live' ? 'Paused because the stream or a recording started. Resume it when you are off air.' : 'Paused.';
      s.promise = null;
    }
  }

  // The host status is read before every start; nothing starts while it says live or recording, or cannot be read.
  function pump() {
    if (running || !queue.length) return;
    const it = queue.shift();
    running = it.id;
    const s = st.get(it.id);
    const p = (async () => {
      if (await onAir()) {
        s.state = 'paused';
        s.message = 'Paused because the stream or a recording started. Resume it when you are off air.';
        pauseQueue('live');
        return;
      }
      if (s.state !== 'queued') return; // paused or cancelled while the status was read
      await runOne(it);
      if (s.state === 'paused' && s.why0 === 'live') pauseQueue('live');
    })().finally(() => { running = null; pump(); });
    s.promise = p;
  }

  async function act(id, action) {
    const it = items.find((x) => x.id === id);
    if (!it) return [404, { error: 'unknown', message: 'There is no such download.' }];
    const s = st.get(id) ?? { state: null, done: 0, total: itemBytes(it), message: null };
    st.set(id, s);
    const cur = view(it).state;
    if (action === 'start' || action === 'resume') {
      if (!isOn()) return [409, { error: 'off', message: 'The download manager is switched off (Settings > Advanced).' }];
      if (cur === 'ready') return [200, { item: view(it) }];
      if (cur === 'removing') return [409, { error: 'busy', message: 'It is being removed; try again in a moment.' }];
      if (BUSY.includes(cur)) return [200, { item: view(it) }];
      if (await onAir()) {
        return [409, { error: 'live', message: it.getLabel ? `${it.getLabel} waits for the stream to end: downloads never run while the stream or a recording is on, so they never slow it down. Click it again after the stream.`
          : 'Downloads wait until the stream and the recording have stopped, so they never slow the stream down.' }];
      }
      if (s.state === 'removing') return [409, { error: 'busy', message: 'It is being removed; try again in a moment.' }];
      if (BUSY.includes(s.state)) return [200, { item: view(it) }]; // started by another click during the wait
      // D499: free space first: what is still to download plus the unpacked size, with 5 % to spare; an old unpacked
      // copy stays until the new one is in place, so its size is not counted as free
      const need = Math.round((Math.max(0, itemBytes(it) - partialBytes(it)) + (it.unpack?.bytes ?? 0)) * 1.05)
        + (it.unpack && existsSync(path.join(destDir(it), it.unpack.root)) ? it.unpack.bytes : 0);
      const free = (opts.freeBytes ?? freeBytesAt)(dataRoot);
      if (Number.isFinite(free) && free < need) {
        return [409, { error: 'space', message: `Not enough free space for ${it.name}: it needs ${sizeText(need)} and the drive with Ujwalam's data has ${sizeText(free)} free. Free some space (Settings > Storage) and try again.` }];
      }
      s.state = 'queued'; s.message = null;
      queue.push(it);
      pump();
      return [200, { item: view(it) }];
    }
    if (action === 'pause' || action === 'cancel') {
      const q = queue.indexOf(it);
      if (q >= 0) queue.splice(q, 1);
      if (s.ctrl) { s.why = action; s.ctrl.abort(); await s.promise?.catch(() => {}); } else if (action === 'cancel') {
        rmSync(partialDir(it), { recursive: true, force: true });
        s.state = cur === 'ready' ? null : 'missing'; s.done = 0; s.message = cur === 'ready' ? null : 'Cancelled; the partial download was deleted.';
      } else if (cur === 'queued') { s.state = 'paused'; s.message = 'Paused.'; }
      return [200, { item: view(it) }];
    }
    if (action === 'remove') { // D499: one click frees the space of a removable item; the folder moves aside first, then goes
      if (!it.removable) return [400, { error: 'bad-action', message: 'This download cannot be removed here.' }];
      if (BUSY.includes(cur) || cur === 'removing') return [409, { error: 'busy', message: 'Wait for the download to finish, or click Cancel first.' }];
      // 'removing' before the wait: a Start clicked meanwhile is refused (review 2026-12-06)
      const before = { state: s.state, message: s.message };
      s.state = 'removing'; s.message = null;
      const undo = (r) => { s.state = before.state; s.message = before.message; return r; };
      if (await onAir()) return undo([409, { error: 'live', message: 'Removing waits until the stream and the recording have stopped.' }]);
      // A 3D snap being rendered holds blender.exe open, so Windows refuses the rename below (in-use). A kill whose
      // render fails because Blender went away stays queued (services/posting/kill-snaps.mjs render3d).
      const dest = destDir(it);
      if (existsSync(dest)) {
        const aside = `${dest}.removing-${process.pid}-${opts.now?.() ?? Date.now()}`;
        try { (opts.renameFn ?? renameSync)(dest, aside); } catch (e) {
          return undo([409, { error: 'in-use', message: `${it.name} is in use right now (${e.code ?? 'busy'}), probably by a snap being made. Try again when it has finished.` }]);
        }
        // the answer comes now; the 1 GB delete runs on in the background (async: the server never waits on it)
        later(rmAsync(aside, { recursive: true, force: true }).catch((e) => log(`downloads: ${it.id} removed, but some files stay in ${path.basename(aside)} (${e.code ?? e.message}); deleted at the next start`)));
      }
      rmSync(partialDir(it), { recursive: true, force: true });
      st.set(id, { state: null, done: 0, total: itemBytes(it), message: 'Removed; the space is free again.' });
      log(`downloads: ${it.id} removed`);
      return [200, { item: view(it) }];
    }
    return [400, { error: 'bad-action', message: 'Unknown action.' }];
  }

  async function handle(method, route, res, body) {
    if (route !== ROUTE) return false;
    if (method === 'GET') { json(res, 200, { on: isOn(), items: list(), ...(loadError ? { error: loadError } : {}) }); return true; }
    if (method !== 'POST') return false;
    if (!body || typeof body.id !== 'string' || typeof body.action !== 'string' || Object.keys(body).some((k) => k !== 'id' && k !== 'action')) { json(res, 400, { error: 'bad-params' }); return true; }
    const [code, out] = await act(body.id, body.action);
    json(res, code, out);
    return true;
  }

  // verified(id): the full check before first use in this run (verifyOnUse); false also for an unknown id.
  const verified = async (id) => {
    const it = items.find((x) => x.id === id);
    if (!it || BUSY.includes(st.get(id)?.state)) return false; // a download is on its way
    return verifyOnUse(dataRoot, it, { log });
  };
  return { handle, list, act, verified, promise: (id) => st.get(id)?.promise, settled: () => Promise.all([...background]), ready: (id) => { const it = items.find((x) => x.id === id); return !!it && isReady(dataRoot, it); } };
}

