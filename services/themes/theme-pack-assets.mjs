// SPDX-License-Identifier: GPL-3.0-or-later
// Theme pack assets (theme packs plan 2026-12-13, TP3 clips, D523): which clip of a theme pack an element, the scene
// transition and the ambient layer use while that theme is on air. Node stdlib only.
//
// Two halves:
//   data/theme-packs/<theme>.json (committed): the binding. Clip ids only, never media, never a path. Per element kind
//     the clip and its role, the stinger windows, the ambient loops and the sounds (none yet). Plain data, checked here.
//   <pack root>/<theme>/manifest.json (local only, never committed): what tools/theme-pack-convert.mjs made on this PC:
//     per clip the file, sha256, length, flash result, visible span and (--measure) the drawn box and the
//     entrance/exit marks; (--prepare) the stinger files and the alpha versions of black-backed loops.
//   The pack root comes from config: paths.theme_packs (absolute) in data/profile.local.json, else
//   <UJWALAM_DATA_ROOT>/theme-packs, else <dataDir>/theme-packs. Never a fixed path.
//
// resolvePack() joins the two. Anything missing (no pack root, no manifest, a clip not converted, a file gone, a sha
// that does not match) leaves that one part on the shared assets and says so in plain words in notes; it never throws
// and never hands a page a clip that is not there. A colour-only theme (no binding file) uses the shared assets.
//
// Trims (AGENTS.md overlay rule, entrances < 600 ms, exits < 400 ms): a bound clip plays its entrance part
// [startMs, holdMs] sped up so it lasts at most enterMs, holds still on the frame at holdMs while the element is up,
// and plays its exit part [exitFromMs, endMs] sped up to at most exitMs. The marks come from the local manifest
// (--measure: where the drawn area first reaches and last leaves its full size), else from the visible span.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const BINDINGS_DIR = path.join(REPO, 'data', 'theme-packs');
export const SCENE_TEMPLATES_DIR = path.join(REPO, 'data', 'scene-templates');
/** Slot roles that put a picture the viewer watches (the game, a shared screen) on the canvas: ambient never covers them. */
export const PICTURE_ROLES = Object.freeze(['game', 'screen']);
export const PROFILE_FILE = path.join(REPO, 'data', 'profile.local.json');
export const CLIP_PATH = '/_ujwalam/theme-pack-clip/';
export const PACK_JSON_PATH = '/_ujwalam/theme-pack.json';
/** The switch for every swap this module drives (off by default, D523 TP3 clips). The pack switches stay as they are. */
export const PACK_CLIPS_FLAG = 'theme-pack-clips';

export const ID_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const ID_MAX = 40;
/** Element kinds a binding may name (the shared element page's kinds and the pages that draw the other kinds). */
export const ELEMENT_KINDS = Object.freeze(['counter-row', 'cta-pill', 'goal-bar', 'lower-third', 'now-playing', 'ticker',
  'alert', 'spotlight', 'poll', 'victory-banner', 'kill-banner', 'mvp-crown', 'webcam-frame', 'speaking-waveform', 'mic-muted']);
/** backplate: under the element's own text, stretched to its box; accent: beside it, its own size, never under text. */
export const ROLES = Object.freeze(['backplate', 'accent']);
export const SOUND_KINDS = Object.freeze(['alert', 'cta', 'goal', 'kill', 'victory', 'transition']);
export const ENTER_MAX_MS = 550; // under the 600 ms entrance rule, as the element page clamps
export const EXIT_MAX_MS = 350;  // under the 400 ms exit rule
export const STINGER_FADE_RANGE = Object.freeze([100, 600]);
export const STINGER_MAX_MS = 4000;
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isId = (v) => typeof v === 'string' && v.length <= ID_MAX && ID_RE.test(v);
const isMs = (v, max = 60_000) => Number.isInteger(v) && v >= 0 && v <= max;

/** The pack root folder. opts: { profileFile?, env?, dataDir? } -> absolute path or null. */
export function packRootFor({ profileFile = PROFILE_FILE, env = process.env, dataDir = null } = {}) {
  try {
    const p = JSON.parse(readFileSync(profileFile, 'utf8'))?.paths?.theme_packs;
    if (typeof p === 'string' && path.isAbsolute(p)) return path.resolve(p);
  } catch { /* no profile: next */ }
  if (typeof env?.UJWALAM_DATA_ROOT === 'string' && path.isAbsolute(env.UJWALAM_DATA_ROOT)) return path.join(path.resolve(env.UJWALAM_DATA_ROOT), 'theme-packs');
  if (typeof dataDir === 'string' && path.isAbsolute(dataDir)) return path.join(path.resolve(dataDir), 'theme-packs');
  return null;
}

/** Problems with a parsed binding file, plain words ([] when it is well formed). */
export function bindingProblems(b) {
  if (!isPlain(b)) return ['the file is not a JSON object'];
  const out = [];
  if (b.version !== 1) out.push('version must be 1');
  if (!isId(b.theme)) out.push('theme must be a theme id');
  if (!isPlain(b.elements)) out.push('elements must be an object');
  else {
    for (const [kind, e] of Object.entries(b.elements)) {
      const p = `elements.${kind.slice(0, 30)}`;
      if (!ELEMENT_KINDS.includes(kind)) { out.push(`${p}: unknown element kind`); continue; }
      if (!isPlain(e) || !isId(e.clip)) { out.push(`${p}.clip must be a clip id`); continue; }
      if (!ROLES.includes(e.role)) out.push(`${p}.role must be ${ROLES.join(' or ')}`);
      for (const k of ['enterMs', 'exitMs']) if (e[k] !== undefined && !(isMs(e[k]) && e[k] >= 100 && e[k] <= (k === 'enterMs' ? ENTER_MAX_MS : EXIT_MAX_MS))) out.push(`${p}.${k} must be 100..${k === 'enterMs' ? ENTER_MAX_MS : EXIT_MAX_MS}`);
      if (e.opacity !== undefined && !(typeof e.opacity === 'number' && e.opacity > 0 && e.opacity <= 1)) out.push(`${p}.opacity must be above 0 and at most 1`);
    }
  }
  if (!Array.isArray(b.stingers)) out.push('stingers must be a list');
  else b.stingers.forEach((s, i) => {
    const p = `stingers[${i}]`;
    if (!isPlain(s) || !isId(s.clip)) { out.push(`${p}.clip must be a clip id`); return; }
    if (!isMs(s.inMs) || !isMs(s.outMs) || s.outMs <= s.inMs || s.outMs - s.inMs > STINGER_MAX_MS) out.push(`${p}: inMs < outMs, at most ${STINGER_MAX_MS} ms apart`);
    for (const k of ['fadeInMs', 'fadeOutMs']) if (!(isMs(s[k]) && s[k] >= STINGER_FADE_RANGE[0] && s[k] <= STINGER_FADE_RANGE[1])) out.push(`${p}.${k} must be ${STINGER_FADE_RANGE.join('..')}`);
    if (!isMs(s.pointMs) || !(s.pointMs >= (s.fadeInMs ?? 0) && s.pointMs <= (s.outMs - s.inMs) - (s.fadeOutMs ?? 0))) out.push(`${p}.pointMs must fall where the clip is fully opaque (after the fade in, before the fade out)`);
    if (!['crop', 'shared'].includes(s.v)) out.push(`${p}.v must be crop or shared`);
  });
  if (!Array.isArray(b.ambient)) out.push('ambient must be a list');
  else b.ambient.forEach((a, i) => {
    if (!isPlain(a) || !isId(a.clip)) out.push(`ambient[${i}].clip must be a clip id`);
    else if (!(typeof a.opacity === 'number' && a.opacity > 0 && a.opacity <= 1)) out.push(`ambient[${i}].opacity must be above 0 and at most 1`);
  });
  // ambientScenes: the scene templates (data/scene-templates/<id>.json) the ambient loops may play in
  if (b.ambientScenes !== undefined && !(Array.isArray(b.ambientScenes) && b.ambientScenes.length <= 12 && b.ambientScenes.every(isId))) out.push('ambientScenes must be a list of at most 12 scene template ids');
  if (Array.isArray(b.ambient) && b.ambient.length && !(Array.isArray(b.ambientScenes) && b.ambientScenes.length)) out.push('ambientScenes must name the scenes the ambient loops play in');
  if (!isPlain(b.sounds)) out.push('sounds must be an object (empty: the shared sounds)');
  else for (const [k, v] of Object.entries(b.sounds)) if (!SOUND_KINDS.includes(k) || !isId(v)) out.push(`sounds.${k.slice(0, 30)} must be a known sound kind and a sound id`);
  return out;
}

/** True when a scene template shows the game or a shared screen (any slot with a picture role) on either canvas.
 * A template that is missing or does not read counts as showing one (ambient stays off: fail closed). */
export function sceneShowsPicture(id, dir = SCENE_TEMPLATES_DIR) {
  if (!isId(id)) return true;
  try {
    const t = JSON.parse(readFileSync(path.join(dir, `${id}.json`), 'utf8'));
    const slots = [...(Array.isArray(t?.slots?.h) ? t.slots.h : []), ...(Array.isArray(t?.slots?.v) ? t.slots.v : [])];
    return slots.some((sl) => PICTURE_ROLES.includes(sl?.role));
  } catch { return true; }
}

/** data/theme-packs/<theme>.json -> { binding } | { binding: null, note } (no file: a colour-only theme). */
export function loadBinding(theme, dir = BINDINGS_DIR) {
  if (!isId(theme)) return { binding: null, note: null };
  const file = path.join(dir, `${theme}.json`);
  if (!existsSync(file)) return { binding: null, note: null };
  let b;
  try { b = JSON.parse(readFileSync(file, 'utf8')); } catch { return { binding: null, note: `The ${theme} pack list does not read, so the shared look is used.` }; }
  const p = bindingProblems(b);
  if (!p.length && b.theme !== theme) p.push(`theme must be ${theme}`);
  if (p.length) return { binding: null, note: `The ${theme} pack list has a mistake (${p[0]}), so the shared look is used.` };
  return { binding: b };
}

/** Every binding file's theme id (sorted). */
export function listBindings(dir = BINDINGS_DIR) {
  try { return readdirSync(dir).map((n) => /^([a-z0-9-]+)\.json$/.exec(n)?.[1]).filter(isId).sort(); } catch { return []; }
}

// sha256 of a file, cached by size and change time (a pack is checked once, not on every request)
const SHA_CACHE = new Map();
export function fileSha(file) {
  const st = statSync(file);
  const key = `${file}|${st.size}|${st.mtimeMs}`;
  const hit = SHA_CACHE.get(file);
  if (hit?.key === key) return hit.sha;
  const sha = createHash('sha256').update(readFileSync(file)).digest('hex');
  SHA_CACHE.set(file, { key, sha });
  if (SHA_CACHE.size > 256) SHA_CACHE.delete(SHA_CACHE.keys().next().value);
  return sha;
}

/** <packRoot>/<theme>/manifest.json -> Map clip id -> clip record, or a note. */
export function loadManifest(packRoot, theme) {
  if (typeof packRoot !== 'string' || !path.isAbsolute(packRoot)) return { clips: null, note: 'No theme pack folder is set (paths.theme_packs), so the shared look is used.' };
  const dir = path.join(packRoot, theme);
  let m;
  try { m = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8')); } catch { return { clips: null, note: `The ${theme} pack folder or its list is missing on this PC, so the shared look is used.` }; }
  if (!isPlain(m) || !Array.isArray(m.clips)) return { clips: null, note: `The ${theme} pack list on this PC does not read, so the shared look is used.` };
  const clips = new Map();
  for (const c of m.clips) if (isPlain(c) && isId(c.id) && typeof c.file === 'string') clips.set(c.id, c);
  return { clips, dir };
}

/** A local file of a clip record (its main file or a prepared variant), checked: plain name inside the pack folder,
 *  present, the recorded sha256. -> absolute path or null. */
export function checkedFile(dir, rec, { sha = true } = {}) {
  if (!isPlain(rec) || typeof rec.file !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,90}\.webm$/.test(rec.file)) return null;
  const f = path.join(dir, rec.file);
  try {
    if (!statSync(f).isFile()) return null;
    if (sha && typeof rec.sha256 === 'string' && /^[0-9a-f]{64}$/.test(rec.sha256) && fileSha(f) !== rec.sha256) return null;
  } catch { return null; }
  return f;
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const RATE_MAX = 16; // the fastest a clip part is played (the element page clamps to the same)
/** The trim of one bound clip from its manifest record (pure). -> { startMs, holdMs, exitFromMs, endMs, enterMs,
 *  exitMs, enterRate, exitRate }. Entrance and exit parts are sped up (rate >= 1) so they fit the limits. */
export function trimOf(rec, { enterMs = ENTER_MAX_MS, exitMs = EXIT_MAX_MS } = {}) {
  const dur = Number.isFinite(rec?.durationMs) ? rec.durationMs : 0;
  const vis = isPlain(rec?.visibleMs) ? rec.visibleMs : {};
  let startMs = clamp(Number.isFinite(vis.first) ? vis.first : 0, 0, dur);
  let endMs = clamp(Number.isFinite(vis.last) ? vis.last : dur, startMs, dur);
  const mk = isPlain(rec?.marks) ? rec.marks : {};
  // no measured marks: the entrance is the first third of the visible span at most 1.2 s, the exit the last 0.8 s
  const holdMs = clamp(Number.isFinite(mk.fullFromMs) ? mk.fullFromMs : Math.min(startMs + 1200, startMs + (endMs - startMs) / 3), startMs, endMs);
  const exitFromMs = clamp(Number.isFinite(mk.fullToMs) ? mk.fullToMs : Math.max(holdMs, endMs - 800), holdMs, endMs);
  const enter = clamp(Math.round(enterMs), 100, ENTER_MAX_MS);
  const exit = clamp(Math.round(exitMs), 100, EXIT_MAX_MS);
  // a part too long even at the top rate is shortened instead (the entrance starts later, the exit ends sooner), so the
  // time on screen never goes over the limit
  if (holdMs - startMs > enter * RATE_MAX) startMs = holdMs - enter * RATE_MAX;
  if (endMs - exitFromMs > exit * RATE_MAX) endMs = exitFromMs + exit * RATE_MAX;
  const rate = (span, lim) => (span <= lim ? 1 : Math.min(RATE_MAX, Math.ceil((span / lim) * 100) / 100));
  const enterRate = rate(holdMs - startMs, enter);
  const exitRate = rate(endMs - exitFromMs, exit);
  return { startMs, holdMs, exitFromMs, endMs, enterMs: Math.min(enter, Math.ceil((holdMs - startMs) / enterRate) || enter), exitMs: Math.min(exit, Math.ceil((endMs - exitFromMs) / exitRate) || exit), enterRate, exitRate };
}

// A clip record's own sha256 is the hash of its source video (the converter's duplicate check), not of the made file:
// the main file is checked by name and presence only; a prepared variant carries the hash of the file itself.
const mainOrVariant = (r, v) => (v === r ? { file: r.file } : v);
const clipUrl = (theme, file) => `${CLIP_PATH}${theme}/${file}`;
const boxOf = (rec) => {
  const b = rec?.box;
  return Array.isArray(b) && b.length === 4 && b.every((v) => typeof v === 'number' && v >= 0 && v <= 1) && b[2] > 0 && b[3] > 0 ? b.map((v) => Math.round(v * 10000) / 10000) : null;
};

/**
 * Joins the binding and the local manifest for one theme.
 * opts: { packRoot, bindingsDir?, sha? (default true) } -> {
 *   theme, pack: bool (a binding exists), elements: { kind: { clip, url, role, box, opacity, blend, ...trim } },
 *   stinger: { clip, pointMs, h: { file, name, sha256, pointMs } | null, v: same | null } | null (at least one canvas),
 *   ambient: [{ clip, url, opacity }],
 *   sounds: { kind: id } (none: the shared sounds), notes: [plain words] }
 * A part that cannot be used is left out (the shared asset plays) and named in notes. Never throws.
 */
export function resolvePack(theme, { packRoot = null, bindingsDir = BINDINGS_DIR, templatesDir = SCENE_TEMPLATES_DIR, sha = true } = {}) {
  const out = { theme: isId(theme) ? theme : null, pack: false, elements: {}, stinger: null, ambient: [], ambientScenes: [], sounds: {}, notes: [] };
  if (!out.theme) return out;
  let lb;
  try { lb = loadBinding(theme, bindingsDir); } catch (e) { lb = { binding: null, note: `The ${theme} pack list did not read (${String(e?.message ?? e).slice(0, 60)}), so the shared look is used.` }; }
  if (lb.note) out.notes.push(lb.note);
  const b = lb.binding;
  if (!b) return out; // a colour-only theme: shared assets, nothing to say
  out.pack = true;
  let man;
  try { man = loadManifest(packRoot, theme); } catch { man = { clips: null, note: `The ${theme} pack list on this PC did not read, so the shared look is used.` }; }
  if (!man.clips) { out.notes.push(man.note); return out; }
  const missing = [];
  const rec = (id) => man.clips.get(id) ?? null;
  const usable = (r) => r && r.flash?.pass === true;
  for (const [kind, e] of Object.entries(b.elements)) {
    const r = rec(e.clip);
    if (!usable(r)) { missing.push(e.clip); continue; }
    // a black-backed clip (blend screen) needs its alpha version on a transparent page
    const v = r.blend === 'screen' ? r.variants?.alpha : r;
    const f = v ? checkedFile(man.dir, mainOrVariant(r, v), { sha }) : null;
    if (!f) { missing.push(e.clip); continue; }
    out.elements[kind] = { clip: e.clip, url: clipUrl(theme, v.file), role: e.role, box: boxOf(r), opacity: e.opacity ?? 1, ...trimOf(r, e) };
  }
  // A made stinger plays on a canvas only when the converter passed it there: its cut point is under the fully covered
  // frames (opaqueAtPoint) and it is under the flash limit. The cut point is the pointMs the converter wrote into that
  // made file's entry: the binding's point, as the converter checked it on that file (it does not pick its own point,
  // and it leaves pointMs out when the frame there is not fully covered). An entry without it never falls back to the
  // binding's value.
  const passed = (v) => v && v.opaqueAtPoint === true && v.flash?.pass === true && isMs(v.pointMs);
  const CANVAS = { h: ['stingerH', 'landscape'], v: ['stingerV', 'portrait'] };
  for (const s of b.stingers) {
    const r = rec(s.clip);
    if (!usable(r)) { missing.push(s.clip); continue; }
    const side = {};
    for (const [cv, [key, word]] of Object.entries(CANVAS)) {
      side[cv] = null;
      if (cv === 'v' && s.v !== 'crop') continue;
      const v = r.variants?.[key] ?? null;
      const f = v ? checkedFile(man.dir, v, { sha }) : null;
      if (!f) out.notes.push(`The ${theme} ${word} stinger is not made on this PC, so the ${word} canvas keeps its own transition.`);
      else if (!passed(v)) out.notes.push(`The ${theme} ${word} stinger did not pass its check (the cut is not fully covered, or it flashes too much), so the ${word} canvas keeps its own transition.`);
      else side[cv] = { file: f, name: v.file, sha256: v.sha256 ?? null, pointMs: v.pointMs };
    }
    if (!side.h && !side.v) continue;
    out.stinger = { clip: s.clip, pointMs: (side.h ?? side.v).pointMs, h: side.h, v: side.v };
    break; // the first usable one plays (a pack lists them best first)
  }
  if (b.stingers.length && !out.stinger) out.notes.push(`No ${theme} stinger is ready on this PC, so the canvas keeps its own transition.`);
  if (!b.stingers.length) out.notes.push(`The ${theme} pack has no stinger, so the canvas keeps its own transition.`);
  for (const a of b.ambient) {
    const r = rec(a.clip);
    const v = usable(r) ? (r.blend === 'screen' ? r.variants?.alpha : r) : null;
    const f = v ? checkedFile(man.dir, mainOrVariant(r, v), { sha }) : null;
    if (!f) { missing.push(a.clip); continue; }
    out.ambient.push({ clip: a.clip, url: clipUrl(theme, v.file), opacity: a.opacity });
  }
  // the loops play only in scenes without the game or a shared screen (the binding names them; checked against the
  // scene templates so a list can never put ambient over the game picture)
  const scenes = Array.isArray(b.ambientScenes) ? b.ambientScenes : [];
  out.ambientScenes = scenes.filter((id) => !sceneShowsPicture(id, templatesDir));
  if (out.ambientScenes.length < scenes.length) out.notes.push(`The ${theme} ambient loops stay off in ${scenes.filter((id) => !out.ambientScenes.includes(id)).join(', ')}: that scene shows the game or a shared screen (or its template is missing).`);
  out.sounds = { ...b.sounds }; // none listed: the shared sounds play (no pack has sound files yet)
  if (missing.length) out.notes.push(`${missing.length} ${theme} clip${missing.length === 1 ? ' is' : 's are'} not ready on this PC (${[...new Set(missing)].slice(0, 4).join(', ')}${missing.length > 4 ? ', ...' : ''}); the shared look is used for ${missing.length === 1 ? 'it' : 'them'}.`);
  return out;
}

/** The file behind /_ujwalam/theme-pack-clip/<theme>/<file> for a resolved pack (only a url it handed out), or null. */
export function clipFileFor(resolved, theme, name, packRoot) {
  if (!resolved || resolved.theme !== theme || !isId(theme) || typeof name !== 'string' || typeof packRoot !== 'string') return null;
  const url = clipUrl(theme, name);
  const known = Object.values(resolved.elements).some((e) => e.url === url) || resolved.ambient.some((a) => a.url === url);
  if (!known || !/^[a-z0-9][a-z0-9._-]{0,90}\.webm$/.test(name)) return null;
  const f = path.join(packRoot, theme, name);
  return path.dirname(f) === path.join(packRoot, theme) ? f : null;
}

/**
 * The live pack for a server: resolves the theme on air at most once per `ttlMs` (and at once when the theme or the
 * switch changes), so the pages' polls never hash files. opts: { theme: () => id | null, on: () => bool, packRoot,
 * bindingsDir?, now?, ttlMs? } -> { current() (resolved or null), json() (pageJson), clipFile(theme, name) (path | null) }.
 */
export function createPackState({ theme, on, packRoot, bindingsDir = BINDINGS_DIR, now = Date.now, ttlMs = 10_000 } = {}) {
  let cache = null; // { key, at, resolved }
  const safe = (fn, fb) => { try { return fn(); } catch { return fb; } };
  function current() {
    const t = safe(() => theme?.(), null);
    const isOn = safe(() => on?.() === true, false);
    const key = `${t}|${isOn}`;
    if (!cache || cache.key !== key || now() - cache.at >= ttlMs) {
      const resolved = t && isOn ? resolvePack(t, { packRoot, bindingsDir }) : null;
      const same = cache && JSON.stringify(cache.resolved) === JSON.stringify(resolved) && cache.theme === t;
      cache = { key, at: now(), theme: t, resolved, on: isOn, rev: (cache?.rev ?? 0) + (same ? 0 : 1) };
    }
    return cache;
  }
  return {
    current: () => { const c = current(); return c.on ? c.resolved : null; },
    json: () => { const c = current(); return pageJson(c.resolved ?? { theme: c.theme, pack: false, notes: [] }, { on: c.on, rev: c.rev }); },
    clipFile: (t, name) => { const c = current(); return c.on ? clipFileFor(c.resolved, t, name, packRoot) : null; },
  };
}

/** What a page reads at /_ujwalam/theme-pack.json (no file paths). on: the clips switch is on and the theme is a pack. */
export function pageJson(resolved, { on = false, rev = 0 } = {}) {
  if (!on || !resolved?.pack) return { on: false, theme: resolved?.theme ?? null, rev, elements: {}, ambient: [], ambientScenes: [], sounds: {}, notes: resolved?.notes ?? [] };
  return { on: true, theme: resolved.theme, rev, elements: resolved.elements, ambient: resolved.ambient, ambientScenes: resolved.ambientScenes ?? [], sounds: resolved.sounds, notes: resolved.notes };
}
