// SPDX-License-Identifier: GPL-3.0-or-later
// Bundled CC0 kill sounds (data/audio/kill-sounds/) + optional user override folder (<dataDir>/sounds/kill-sounds/).
// Node stdlib only. Safe basename validation (.ogg/.wav/.mp3 only), no path traversal or symlinks.
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const KILL_SOUND_GROUPS = Object.freeze(['hit', 'kill', 'multi', 'streak', 'death', 'win', 'loss']);
export const KILL_SOUND_EXTS = Object.freeze(['.ogg', '.wav', '.mp3']);
export const KILL_SOUNDS_PATH = '/_ujwalam/kill-sounds/';
export const KILL_SOUNDS_MANIFEST_PATH = '/_ujwalam/kill-sounds/manifest.json';
export const DEFAULT_KILL_SOUNDS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'audio', 'kill-sounds');

// Safe flat basename: starts with alphanumeric, no slashes/colons/NUL/dot-segments, .ogg/.wav/.mp3 only.
const SAFE_SOUND_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,115}\.(ogg|wav|mp3)$/i;
const EXT_PREF = Object.freeze({ '.ogg': 0, '.wav': 1, '.mp3': 2 });

export function overrideDirFor(dataDir) {
  return typeof dataDir === 'string' && dataDir ? path.join(dataDir, 'sounds', 'kill-sounds') : null;
}

export function isSafeSoundName(name) {
  if (typeof name !== 'string' || !name) return false;
  if (name.includes('/') || name.includes('\\') || name.includes(':') || name.includes('\0') || name.includes('..') || name.startsWith('.')) return false;
  return SAFE_SOUND_NAME.test(name);
}

function safeDir(dir) {
  if (typeof dir !== 'string' || !dir) return { ok: false, reason: 'missing' };
  let lst;
  try { lst = lstatSync(dir); } catch { return { ok: false, reason: 'missing' }; }
  if (lst.isSymbolicLink()) return { ok: false, reason: 'symlink' };
  if (!lst.isDirectory()) return { ok: false, reason: 'missing' };
  try { return { ok: true, dirReal: realpathSync(dir) }; } catch { return { ok: false, reason: 'missing' }; }
}

/** Validate and resolve a single flat audio file inside dir, rejecting symlinks and path escapes. */
export function inspectSoundFile(dir, name) {
  if (!isSafeSoundName(name)) return { ok: false, reason: 'invalid' };
  const d = safeDir(dir);
  if (!d.ok) return d;
  const candidate = path.join(d.dirReal, name);
  let lst;
  try { lst = lstatSync(candidate); } catch { return { ok: false, reason: 'missing' }; }
  if (lst.isSymbolicLink()) return { ok: false, reason: 'symlink' };
  if (!lst.isFile()) return { ok: false, reason: 'missing' };
  let real;
  try { real = realpathSync(candidate); } catch { return { ok: false, reason: 'missing' }; }
  if (path.dirname(real) !== d.dirReal) return { ok: false, reason: 'escape' };
  return { ok: true, file: real, size: lst.size, ext: path.extname(real).toLowerCase() };
}

function loadBundledManifest(bundledDir) {
  const m = inspectSoundManifest(bundledDir);
  if (!m) return { checked: null, files: [] };
  const files = (Array.isArray(m.files) ? m.files : []).filter((f) => f && isSafeSoundName(f.name) && KILL_SOUND_GROUPS.includes(f.group));
  return { checked: typeof m.checked === 'string' ? m.checked : null, files };
}

function inspectSoundManifest(bundledDir) {
  const d = safeDir(bundledDir);
  if (!d.ok) return null;
  const mf = path.join(d.dirReal, 'manifest.json');
  try {
    const lst = lstatSync(mf);
    if (lst.isSymbolicLink() || !lst.isFile()) return null;
    const real = realpathSync(mf);
    if (path.dirname(real) !== d.dirReal) return null;
    return JSON.parse(readFileSync(real, 'utf8'));
  } catch { return null; }
}

function scanOverrideDir(overrideDir) {
  const d = safeDir(overrideDir);
  if (!d.ok) return [];
  let entries;
  try { entries = readdirSync(d.dirReal, { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const e of entries) {
    if (e.isSymbolicLink() || !e.isFile() || !isSafeSoundName(e.name)) continue;
    const info = inspectSoundFile(d.dirReal, e.name);
    if (info.ok) out.push({ name: e.name, file: info.file, ext: info.ext });
  }
  return out.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.name.localeCompare(b.name));
}

function groupForName(name) {
  const low = name.toLowerCase();
  for (const g of KILL_SOUND_GROUPS) {
    if (low.startsWith(`${g}-`) || low.startsWith(`${g}.`)) return g;
  }
  return null;
}

const stemOf = (name) => name.slice(0, -path.extname(name).length).toLowerCase();

/** List available kill sounds by group, applying optional user overrides from <dataDir>/sounds/kill-sounds/. */
export function listKillSounds({ bundledDir = DEFAULT_KILL_SOUNDS_DIR, overrideDir = null, dataDir = null } = {}) {
  const bundled = loadBundledManifest(bundledDir);
  const ovDir = overrideDir ?? overrideDirFor(dataDir);
  const overrides = scanOverrideDir(ovDir);

  const byName = new Map();
  const byStem = new Map();
  for (const ov of overrides) {
    byName.set(ov.name.toLowerCase(), ov);
    const stem = stemOf(ov.name);
    const prev = byStem.get(stem);
    if (!prev || (EXT_PREF[ov.ext] ?? 9) < (EXT_PREF[prev.ext] ?? 9)) byStem.set(stem, ov);
  }

  const used = new Set();
  const groups = Object.fromEntries(KILL_SOUND_GROUPS.map((g) => [g, []]));
  for (const entry of bundled.files) {
    const ov = byName.get(entry.name.toLowerCase()) ?? byStem.get(stemOf(entry.name));
    if (ov) {
      used.add(ov.name.toLowerCase());
      groups[entry.group].push({ name: ov.name, group: entry.group, source: 'override', replaces: entry.name, url: `${KILL_SOUNDS_PATH}${ov.name}` });
    } else {
      groups[entry.group].push({ ...entry, source: 'bundled', url: `${KILL_SOUNDS_PATH}${entry.name}` });
    }
  }
  for (const ov of overrides) {
    if (used.has(ov.name.toLowerCase())) continue;
    const g = groupForName(ov.name);
    if (g) groups[g].push({ name: ov.name, group: g, source: 'override', url: `${KILL_SOUNDS_PATH}${ov.name}` });
  }
  const files = KILL_SOUND_GROUPS.flatMap((g) => groups[g]);
  return { checked: bundled.checked, groups, files };
}

/** Resolve one kill sound file by basename, preferring user override over the bundled CC0 pack. */
export function resolveKillSoundFile(name, { bundledDir = DEFAULT_KILL_SOUNDS_DIR, overrideDir = null, dataDir = null } = {}) {
  if (!isSafeSoundName(name)) return { ok: false, status: 404, reason: 'invalid' };
  const ovDir = overrideDir ?? overrideDirFor(dataDir);
  if (ovDir) {
    const ov = inspectSoundFile(ovDir, name);
    if (ov.ok) return { ok: true, source: 'override', ...ov };
    if (ov.reason === 'symlink' || ov.reason === 'escape') return { ok: false, status: 403, reason: ov.reason };
  }
  const bundled = loadBundledManifest(bundledDir);
  if (!bundled.files.some((f) => f.name === name)) return { ok: false, status: 404, reason: 'missing' };
  const bun = inspectSoundFile(bundledDir, name);
  if (bun.ok) return { ok: true, source: 'bundled', ...bun };
  if (bun.reason === 'symlink' || bun.reason === 'escape') return { ok: false, status: 403, reason: bun.reason };
  return { ok: false, status: 404, reason: 'missing' };
}
