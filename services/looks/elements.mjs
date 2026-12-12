// SPDX-License-Identifier: GPL-3.0-or-later
// Imported elements (D517, L0): the elements drop folder (profile paths.elements, else <dataDir>/elements) and the
// library services/clip/elements_import.py makes in <dataDir>/looks/elements (library.json + items/). The studio reads
// the library, confirms each item's category (a suggestion until the user picks) and starts a scan off air. A scan is
// one job (one heavy job at a time), below-normal priority, about 4 ffmpeg threads, no console window, reported in the
// task manager. Originals are never changed.
import { spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { REPO } from './overrides.mjs';

export const IMPORT_SCRIPT = path.join(REPO, 'services', 'clip', 'elements_import.py');
export const ELEMENT_CATEGORIES = Object.freeze(['transitions', 'alerts', 'overlays', 'music', 'mascots']); // mascots: D517 L4
export const ITEM_ID = /^imp-[0-9a-f]{12}-\d{1,3}$/;
export const SCAN_THREADS = 4;

export const libraryDir = (dataDir) => path.join(dataDir, 'looks', 'elements');

/** The drop folder: profile paths.elements when it is a full path (not a <placeholder>), else <dataDir>/elements. */
export function dropFolder(profile, dataDir) {
  const p = profile?.paths?.elements;
  if (typeof p === 'string' && path.isAbsolute(p) && !p.startsWith('<')) return p;
  return path.join(dataDir, 'elements');
}

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const num = (v) => (Number.isFinite(v) ? v : null);

/** The library items, cleaned for the studio (no full paths: file names relative to the library folder). */
export function readLibrary(dataDir) {
  let j;
  try { j = JSON.parse(readFileSync(path.join(libraryDir(dataDir), 'library.json'), 'utf8')); } catch { return { items: [], failed: [] }; }
  const picked = readCategories(dataDir);
  const items = (Array.isArray(j?.items) ? j.items : []).filter((x) => isPlain(x) && ITEM_ID.test(String(x.id))).map((x) => ({
    id: x.id, name: String(x.name ?? x.id).slice(0, 80), kind: ['video', 'image', 'audio'].includes(x.kind) ? x.kind : 'image',
    file: typeof x.file === 'string' && /^items\/[A-Za-z0-9._-]+$/.test(x.file) ? x.file : null,
    source: typeof x.source === 'string' ? x.source.slice(0, 200) : '', durationSec: num(x.durationSec), width: num(x.width), height: num(x.height),
    sizeBytes: num(x.sizeBytes), suggested: ELEMENT_CATEGORIES.includes(x.suggested) ? x.suggested : 'overlays',
    category: picked[x.id] ?? (ELEMENT_CATEGORIES.includes(x.category) ? x.category : null), greenRemoved: x.greenRemoved === true,
    flashPerSec: num(x.flashPerSec) }));
  const failed = Object.entries(isPlain(j?.sources) ? j.sources : {}).filter(([, s]) => s?.state === 'failed')
    .map(([rel, s]) => ({ source: rel.slice(0, 200), note: String(s.note ?? '').slice(0, 160) }));
  return { items, failed };
}

/** The user's picks { id: category } from categories.json: the importer never writes this file, so a pick made while
 *  an import runs is never lost when the importer rewrites library.json. */
export function readCategories(dataDir) {
  try {
    const j = JSON.parse(readFileSync(path.join(libraryDir(dataDir), 'categories.json'), 'utf8'));
    return Object.fromEntries(Object.entries(isPlain(j) ? j : {}).filter(([k, v]) => ITEM_ID.test(k) && ELEMENT_CATEGORIES.includes(v)));
  } catch { return {}; }
}

/** Confirms (or changes) an item's category (in categories.json). -> true, or false for an unknown item. */
export function setCategory(dataDir, id, category) {
  if (!ITEM_ID.test(String(id)) || !ELEMENT_CATEGORIES.includes(category)) return false;
  if (!readLibrary(dataDir).items.some((x) => x.id === id)) return false;
  const f = path.join(libraryDir(dataDir), 'categories.json');
  writeFileSync(`${f}.tmp`, JSON.stringify({ ...readCategories(dataDir), [id]: category }, null, 1));
  renameSync(`${f}.tmp`, f);
  return true;
}

/** D517 L1: the imported clips the user put in the Transitions category that have an output file (stinger choices).
 *  Cached per data folder by the times of library.json and categories.json: the live status poll asks for it. */
const clipCache = new Map();
export function importedTransitionClips(dataDir) {
  if (typeof dataDir !== 'string') return [];
  const t = (f) => { try { return statSync(path.join(libraryDir(dataDir), f)).mtimeMs; } catch { return -1; } };
  const key = `${t('library.json')}:${t('categories.json')}`;
  const hit = clipCache.get(dataDir);
  if (hit && hit.key === key) return hit.items;
  let items = [];
  try { items = readLibrary(dataDir).items.filter((x) => x.category === 'transitions' && x.kind === 'video' && x.file && itemFile(dataDir, x)); } catch { items = []; }
  clipCache.set(dataDir, { key, items });
  return items;
}

/** The absolute file of an item's output (inside the library folder only), or null. */
export function itemFile(dataDir, item) {
  if (!item?.file) return null;
  const root = libraryDir(dataDir);
  const p = path.resolve(root, item.file);
  return p.startsWith(path.resolve(root) + path.sep) && existsSync(p) ? p : null;
}

const DROP_EXT = /\.(mp4|mov|webm|mkv|m4v|avi|gif|png|jpe?g|webp|bmp|mp3|wav|ogg|m4a|flac|aac|opus)$/i; // elements_import.py kinds
export const DROP_SIGNATURE_MAX_FILES = 5000;
export const AUTO_SCAN_MS = 60_000;

/** A cheap fingerprint of the drop folder (relative names, sizes and times of the files the importer reads; links,
 *  junctions and dot folders are not followed, as in the importer), or null when the folder is missing. A change
 *  means new or changed files: the studio then imports them on its own (elements pack 2: "more will be uploaded"). */
export function dropSignature(folder) {
  if (typeof folder !== 'string' || !existsSync(folder)) return null;
  const parts = [];
  const walk = (dir, rel) => {
    let ents;
    try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents.sort((a, b) => a.name.localeCompare(b.name))) {
      if (parts.length >= DROP_SIGNATURE_MAX_FILES) return;
      const p = path.join(dir, e.name), r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (e.name.startsWith('.')) continue;
        try { if (lstatSync(p).isSymbolicLink() || realpathSync(p).toLowerCase() !== path.join(realpathSync(dir), e.name).toLowerCase()) continue; } catch { continue; } // junctions
        walk(p, r);
      } else if (e.isFile() && DROP_EXT.test(e.name)) {
        try { const s = statSync(p); parts.push(`${r}|${s.size}|${Math.floor(s.mtimeMs / 1000)}`); } catch { /* gone */ }
      }
    }
  };
  walk(folder, '');
  return parts.join('\n');
}

/** Imports new drop-folder files on its own: every everyMs it fingerprints the folder and, when it changed since the
 *  last import started and the studio is off air, calls startScan() (one job at a time, off air only: the same path
 *  as the Import new files click). A scan that did not start or was stopped tries again on the next tick.
 *  opts: { folder: () => path, startScan: async () => { ok }, signature?, everyMs?, setTimer?, clearTimer? }. */
export function createDropWatch(opts) {
  // D521 review: the fingerprint is kept only when an import run ENDS clean (ended(true)); a run stopped by going live,
  // timed out or failed leaves it unset, so the next tick retries. opts.store { read(), write(sig) } keeps it over a
  // restart, so a start with nothing new runs no import pass. opts.isOnAir (async): while on air the folder is not even
  // read (the fingerprint walk is synchronous).
  const sig = opts.signature ?? dropSignature;
  let last = null, busy = false, pending = null, running = false;
  try { last = opts.store?.read() ?? null; } catch { last = null; }
  async function tick() {
    if (busy || running) return { started: false, why: 'busy' };
    busy = true;
    try {
      let air = false;
      try { air = opts.isOnAir ? (await opts.isOnAir()) !== false : false; } catch { air = true; }
      if (air) return { started: false, why: 'on-air' };
      const now = sig(opts.folder());
      if (now === null || now === '' || now === last) return { started: false, why: now === last ? 'unchanged' : 'no-files' };
      pending = now; running = true; // set first: the run may end before startScan's answer arrives
      const r = await opts.startScan();
      if (!r?.ok) { pending = null; running = false; }
      return { started: r?.ok === true, why: r?.ok ? 'changed' : r?.error ?? 'refused' };
    } finally { busy = false; }
  }
  /** The import run that tick started has ended (ok: it finished clean). */
  function ended(ok) {
    running = false;
    if (ok && pending !== null) { last = pending; try { opts.store?.write(last); } catch { /* kept in memory */ } }
    pending = null;
  }
  const setT = opts.setTimer ?? setInterval, clearT = opts.clearTimer ?? clearInterval;
  const t = setT(() => { tick().catch(() => {}); }, opts.everyMs ?? AUTO_SCAN_MS);
  t?.unref?.();
  return { tick, ended, stop: () => clearT(t), forget: () => { last = null; } };
}

/** Stops a child and what it started (the importer's ffmpeg would run on after python alone is killed). */
export function killTree(child, real = true) {
  if (real && process.platform === 'win32' && child?.pid) {
    try { spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on?.('error', () => {}); return; } catch { /* fall back */ }
  }
  try { child?.kill(); } catch { /* gone */ }
}

export const SCAN_IDLE_MS = 20 * 60_000; // one file (a 10-minute video) gets this long with no progress line
export const SCAN_MAX_MS = 3 * 60 * 60_000;

/** Runs one scan with python (the clip worker's Python). opts: { dataDir, folder, python, ffmpeg?, ffprobe?, onProgress,
 *  signal?, idleMs?, maxMs?, spawnFn }. The child is killed when signal aborts (code 'stopped'), when no progress line
 *  comes for idleMs or the whole scan passes maxMs (code 'timeout'); the next scan resumes from library.json.
 *  Resolves { ok, added, failed, skipped, code }. */
export function runScan({ dataDir, folder, python, ffmpeg = process.env.FFMPEG, ffprobe = process.env.FFPROBE, onProgress = () => {}, signal = null,
  idleMs = SCAN_IDLE_MS, maxMs = SCAN_MAX_MS, spawnFn = spawn }) {
  return new Promise((resolve) => {
    const out = libraryDir(dataDir);
    mkdirSync(out, { recursive: true });
    const args = ['-I', IMPORT_SCRIPT, '--folder', folder, '--out', out, '--threads', String(SCAN_THREADS),
      ...(ffmpeg ? ['--ffmpeg', ffmpeg] : []), ...(ffprobe ? ['--ffprobe', ffprobe] : [])];
    let child;
    try { child = spawnFn(python, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { resolve({ ok: false, code: 'not-started' }); return; }
    if (child.pid) try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* best effort; the script lowers itself too */ }
    let buf = '', end = null, killedFor = null, idle = null;
    // a test's fake child is only told to stop (no taskkill on a pid that is not ours)
    const kill = (why) => { if (!killedFor) killedFor = why; killTree(child, spawnFn === spawn); };
    const resetIdle = () => { clearTimeout(idle); idle = setTimeout(() => kill('timeout'), idleMs); };
    const whole = setTimeout(() => kill('timeout'), maxMs);
    const onAbort = () => kill('stopped');
    if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true });
    const finish = (r) => { clearTimeout(idle); clearTimeout(whole); signal?.removeEventListener('abort', onAbort); resolve(r); };
    resetIdle();
    child.stdout.on('data', (d) => {
      resetIdle();
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        let ev; try { ev = JSON.parse(line); } catch { continue; }
        if (ev?.type === 'progress') onProgress({ done: num(ev.done), total: num(ev.total) });
        else if (ev?.type === 'end') end = ev;
      }
    });
    child.on('error', () => finish({ ok: false, code: killedFor ?? 'not-started' }));
    child.on('close', (code) => finish(killedFor ? { ok: false, code: killedFor } : end?.code === 'done' && code === 0
      ? { ok: true, code: 'done', added: num(end.added) ?? 0, failed: num(end.failed) ?? 0, skipped: num(end.skipped) ?? 0 }
      : { ok: false, code: typeof end?.code === 'string' ? end.code : 'failed' }));
  });
}
