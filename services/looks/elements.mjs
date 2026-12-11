// SPDX-License-Identifier: GPL-3.0-or-later
// Imported elements (D517, L0): the elements drop folder (profile paths.elements, else <dataDir>/elements) and the
// library services/clip/elements_import.py makes in <dataDir>/looks/elements (library.json + items/). The studio reads
// the library, confirms each item's category (a suggestion until the user picks) and starts a scan off air. A scan is
// one job (one heavy job at a time), below-normal priority, about 4 ffmpeg threads, no console window, reported in the
// task manager. Originals are never changed.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { REPO } from './overrides.mjs';

export const IMPORT_SCRIPT = path.join(REPO, 'services', 'clip', 'elements_import.py');
export const ELEMENT_CATEGORIES = Object.freeze(['transitions', 'alerts', 'overlays', 'music']);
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
  const items = (Array.isArray(j?.items) ? j.items : []).filter((x) => isPlain(x) && ITEM_ID.test(String(x.id))).map((x) => ({
    id: x.id, name: String(x.name ?? x.id).slice(0, 80), kind: ['video', 'image', 'audio'].includes(x.kind) ? x.kind : 'image',
    file: typeof x.file === 'string' && /^items\/[A-Za-z0-9._-]+$/.test(x.file) ? x.file : null,
    source: typeof x.source === 'string' ? x.source.slice(0, 200) : '', durationSec: num(x.durationSec), width: num(x.width), height: num(x.height),
    sizeBytes: num(x.sizeBytes), suggested: ELEMENT_CATEGORIES.includes(x.suggested) ? x.suggested : 'overlays',
    category: ELEMENT_CATEGORIES.includes(x.category) ? x.category : null, greenRemoved: x.greenRemoved === true }));
  const failed = Object.entries(isPlain(j?.sources) ? j.sources : {}).filter(([, s]) => s?.state === 'failed')
    .map(([rel, s]) => ({ source: rel.slice(0, 200), note: String(s.note ?? '').slice(0, 160) }));
  return { items, failed };
}

/** Confirms (or changes) an item's category in library.json. -> true, or false for an unknown item. */
export function setCategory(dataDir, id, category) {
  if (!ITEM_ID.test(String(id)) || !ELEMENT_CATEGORIES.includes(category)) return false;
  const f = path.join(libraryDir(dataDir), 'library.json');
  let j;
  try { j = JSON.parse(readFileSync(f, 'utf8')); } catch { return false; }
  const it = (j.items ?? []).find((x) => x?.id === id);
  if (!it) return false;
  it.category = category;
  writeFileSync(`${f}.tmp`, JSON.stringify(j, null, 1));
  renameSync(`${f}.tmp`, f);
  return true;
}

/** The absolute file of an item's output (inside the library folder only), or null. */
export function itemFile(dataDir, item) {
  if (!item?.file) return null;
  const root = libraryDir(dataDir);
  const p = path.resolve(root, item.file);
  return p.startsWith(path.resolve(root) + path.sep) && existsSync(p) ? p : null;
}

/** Runs one scan with python (the clip worker's Python). opts: { dataDir, folder, python, ffmpeg?, ffprobe?, onProgress,
 *  spawnFn }. Resolves { ok, added, failed, skipped, code }. */
export function runScan({ dataDir, folder, python, ffmpeg = process.env.FFMPEG, ffprobe = process.env.FFPROBE, onProgress = () => {}, spawnFn = spawn }) {
  return new Promise((resolve) => {
    const out = libraryDir(dataDir);
    mkdirSync(out, { recursive: true });
    const args = ['-I', IMPORT_SCRIPT, '--folder', folder, '--out', out, '--threads', String(SCAN_THREADS),
      ...(ffmpeg ? ['--ffmpeg', ffmpeg] : []), ...(ffprobe ? ['--ffprobe', ffprobe] : [])];
    let child;
    try { child = spawnFn(python, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { resolve({ ok: false, code: 'not-started' }); return; }
    try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* best effort; the script lowers itself too */ }
    let buf = '', end = null;
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        let ev; try { ev = JSON.parse(line); } catch { continue; }
        if (ev?.type === 'progress') onProgress({ done: num(ev.done), total: num(ev.total) });
        else if (ev?.type === 'end') end = ev;
      }
    });
    child.on('error', () => resolve({ ok: false, code: 'not-started' }));
    child.on('close', (code) => resolve(end?.code === 'done' && code === 0
      ? { ok: true, code: 'done', added: num(end.added) ?? 0, failed: num(end.failed) ?? 0, skipped: num(end.skipped) ?? 0 }
      : { ok: false, code: typeof end?.code === 'string' ? end.code : 'failed' }));
  });
}
