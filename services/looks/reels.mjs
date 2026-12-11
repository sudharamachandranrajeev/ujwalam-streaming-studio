// SPDX-License-Identifier: GPL-3.0-or-later
// Looks L5 (D517): Settings > Reel looks and Settings > Music. The model the routes use and the Node twin of
// services/clip/reel_looks.py (the clip renderer reads the same store from its next reel; same rules, shared fixture
// tests/fixtures/looks-parity.json "reels"). The user's values live in the L0 store (settings.json "looks", categories
// "reel-looks" and "music"); presets and data files are never changed.
//   Choice groups (looks.<category>["choice-<group>"] = { mode, ticked }):
//     reel-looks: transitions (sets of data/clip/look.json), sfx (join sounds), name (2D name styles), name3d (presets
//                 name-3d-*), ko (presets ko-card-*), captions (presets reel-captions-*), hook (presets reel-hook-*),
//                 title3d (presets title-3d-*), extrude (presets title-extrude-*), theme (long-video themes)
//     music:      mode (clip music modes), source (clip music sources), start, brb, end (an imported track per use)
//   Items with controls (looks.<category>["<item id>"].params): the registry presets above and the BeatDrop effect
//   presets (data/clip/beatdrop.json effects), number, on/off and list controls from the function's schema only: no
//   colour, text or file control (colours stay the shipped theme colours, no path is ever typed). Brightness, glow,
//   alpha and rate keys only go calmer than shipped. Plus thumb-picture (the thumbnail's colour lift), sfx-level (join
//   sound volume, quieter only) and per use music volume (vol-start, vol-brb, vol-end, the scene music limits).
//   The Clips page switches stay in charge: a part switched off there (no ticks) stays off whatever is chosen here.
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { REPO, ID_RE, clampValue, cleanLooks, loadGuards, loadRegistry, schemaControls } from './overrides.mjs';

export const REEL_CATEGORY = 'reel-looks';
export const MUSIC_CATEGORY = 'music';
export const LOOK_FILE = path.join(REPO, 'data', 'clip', 'look.json');
export const BEATDROP_FILE = path.join(REPO, 'data', 'clip', 'beatdrop.json');
export const THUMB_FILE = path.join(REPO, 'data', 'clip', 'thumbnail.json');
export const LONG_FILE = path.join(REPO, 'data', 'clip', 'long-video.json');
export const THEMES_DIR = path.join(REPO, 'data', 'clip', 'themes');
/** The join sounds (services/clip/reel_sfx.py _HIT). */
export const SFX_KINDS = Object.freeze(['whoosh', 'soft-whoosh', 'impact', 'riser', 'boom']);
export const MUSIC_USES = Object.freeze(['start', 'brb', 'end']);
/** Scene music volume limits (services/project/scene-music.mjs VOLUME_DB). */
export const MUSIC_VOLUME_DB = Object.freeze([-40, 0]);
export const MUSIC_VOLUME_DEFAULT = -20;
/** Keys that may only go calmer than shipped (max = the shipped value). */
export const CALMER_RE = /^(alpha|pulseAlpha|maxPerSec|glow|glowAlpha|sweepAlpha|opacity|emissionStrength|burstsPerSec|amplitude|shift|splitPx|saturation|brightness)$/;
/** The overlay rule (AGENTS.md): entrances under 600 ms, exits under 400 ms. */
export const OVERLAY_MAX = Object.freeze({ inMs: 599, outMs: 399 });
export const PRESET_GROUPS = Object.freeze({ name3d: 'name-3d-', ko: 'ko-card-', captions: 'reel-captions-', hook: 'reel-hook-', title3d: 'title-3d-', extrude: 'title-extrude-' });
const OPTION_GROUPS = Object.freeze({ transitions: 'tr-', name: 'name-' });
export const REEL_GROUPS = Object.freeze(['transitions', 'sfx', 'name', 'name3d', 'ko', 'captions', 'hook', 'title3d', 'extrude', 'theme']);
export const MUSIC_GROUPS = Object.freeze(['mode', 'source', ...MUSIC_USES]);
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const readJson = (f) => JSON.parse(readFileSync(f, 'utf8'));
const label = (s) => { const t = String(s).replace(/-/g, ' '); return t.charAt(0).toUpperCase() + t.slice(1); };

/** The controls a reel preset offers: number, on/off and list from its function schema; calmer keys capped at base. */
export function reelControls(fn, base = {}) {
  return schemaControls(fn).filter((c) => ['number', 'boolean', 'enum'].includes(c.kind)).map((c) => {
    if (c.kind === 'number' && OVERLAY_MAX[c.key] !== undefined && c.max > OVERLAY_MAX[c.key]) c = { ...c, max: Math.max(c.min, OVERLAY_MAX[c.key]) };
    if (c.kind !== 'number' || !CALMER_RE.test(c.key) || typeof base[c.key] !== 'number') return c;
    const max = Math.max(c.min, Math.min(c.max, base[c.key]));
    return { ...c, max, calmer: true };
  });
}

/** The page models. -> { reel: { groups: { <g>: [item] }, effects: [item], extras: [item] }, music: { groups, extras } }
 *  item: { id, name, group, help, base, controls, option? (the id the clip renderer knows), preset? } */
export function loadReelLooks({ registry = null, lookFile = LOOK_FILE, beatdropFile = BEATDROP_FILE, thumbFile = THUMB_FILE, themesDir = THEMES_DIR, longFile = LONG_FILE } = {}) {
  const reg = registry ?? loadRegistry();
  const look = readJson(lookFile);
  const groups = {};
  for (const [g, prefix] of Object.entries(OPTION_GROUPS)) {
    groups[g] = (look.groups?.[g]?.options ?? []).filter((o) => ID_RE.test(`${prefix}${o.id}`))
      .map((o) => ({ id: `${prefix}${o.id}`, option: o.id, name: String(o.label ?? o.id), group: g, help: String(o.about ?? '').slice(0, 200), base: {}, controls: [] }));
  }
  groups.sfx = SFX_KINDS.map((k) => ({ id: `sfx-${k}`, option: k, name: label(k), group: 'sfx', help: '', base: {}, controls: [] }));
  const presetItem = (p, group) => {
    const fn = reg.functions.get(p.function) ?? null;
    const base = { ...structuredClone(fn?.params?.defaults ?? {}), ...structuredClone(p.params ?? {}) };
    return { id: p.id, preset: p.id, option: p.id, name: String(p.name ?? p.id), group, help: String(p.description ?? '').slice(0, 200), base, controls: reelControls(fn, base) };
  };
  for (const [g, prefix] of Object.entries(PRESET_GROUPS)) {
    groups[g] = [...reg.presets.values()].filter((p) => typeof p.id === 'string' && p.id.startsWith(prefix) && ID_RE.test(p.id) && p.family === 'clipping')
      .sort((a, b) => a.id.localeCompare(b.id)).map((p) => presetItem(p, g));
  }
  const longCfg = readJson(longFile);
  const themeIds = Array.isArray(longCfg.theme) ? longCfg.theme : [longCfg.theme];
  let themeFiles = [];
  try { themeFiles = readdirSync(themesDir).filter((f) => f.endsWith('.json')); } catch { themeFiles = []; }
  groups.theme = themeIds.filter((t) => typeof t === 'string' && themeFiles.includes(`${t}.json`) && ID_RE.test(`theme-${t}`)).map((t) => {
    let name = label(t);
    try { const j = readJson(path.join(themesDir, `${t}.json`)); if (j.name || j.title) name = String(j.name ?? j.title).slice(0, 60); } catch { /* the id is the name */ }
    return { id: `theme-${t}`, option: t, name, group: 'theme', help: '', base: {}, controls: [] };
  });
  const bd = readJson(beatdropFile);
  const effects = Object.values(isPlain(bd.effects) ? bd.effects : {}).filter((id) => typeof id === 'string' && reg.presets.has(id))
    .sort().map((id) => presetItem(reg.presets.get(id), 'bdfx'));
  const pic = readJson(thumbFile).picture ?? {};
  const thumb = { id: 'thumb-picture', name: 'Thumbnail picture', group: 'thumb', help: 'The colour of the reel thumbnail frame.',
    base: { saturation: Number(pic.saturation), brightness: Number(pic.brightness), sharpen: Number(pic.sharpen), vignette: !!pic.vignette },
    controls: [
      { key: 'saturation', label: 'Colour', kind: 'number', int: false, min: 0.8, max: Math.max(0.8, Number(pic.saturation)), step: 0.05, calmer: true },
      { key: 'brightness', label: 'Brightness', kind: 'number', int: false, min: -2, max: Math.max(-2, Number(pic.brightness)), step: 0.1, calmer: true },
      { key: 'sharpen', label: 'Sharpen', kind: 'number', int: false, min: 0, max: 1.5, step: 0.05 },
      { key: 'vignette', label: 'Dark corners', kind: 'boolean' }] };
  const sfxLevel = { id: 'sfx-level', name: 'Join sound volume', group: 'sfxlevel', help: 'Quieter only: 0 is as shipped.', base: { gainDb: 0 },
    controls: [{ key: 'gainDb', label: 'Volume change (dB)', kind: 'number', int: true, min: -12, max: 0, step: 1 }] };
  const mgroups = {
    mode: (look.groups?.music?.options ?? []).map((o) => ({ id: `mode-${o.id}`, option: o.id, name: String(o.label ?? o.id), group: 'mode', help: String(o.about ?? '').slice(0, 200), base: {}, controls: [] })),
    source: (look.sources ?? []).map((s) => ({ id: `src-${s.id}`, option: s.id, name: String(s.label ?? s.id), group: 'source', help: '', base: {}, controls: [] })),
  };
  const vols = MUSIC_USES.map((u) => ({ id: `vol-${u}`, name: `${u === 'brb' ? 'BRB' : label(u)} music volume`, group: 'volume', use: u, help: '', base: { volumeDb: MUSIC_VOLUME_DEFAULT },
    controls: [{ key: 'volumeDb', label: 'Volume (dB)', kind: 'number', int: true, min: MUSIC_VOLUME_DB[0], max: MUSIC_VOLUME_DB[1], step: 1 }] }));
  return { reel: { groups, effects, extras: [thumb, sfxLevel] }, music: { groups: mgroups, extras: vols } };
}

/** Every item of a page (for item lookups). */
export function pageItems(m, page) {
  const p = page === REEL_CATEGORY ? m.reel : m.music;
  return [...Object.values(p.groups).flat(), ...(p.effects ?? []), ...p.extras];
}

/** The values an item plays with: base + the user's override held to its controls. -> { values, overridden, controls } */
export function resolveReelItem(category, item, looks, guards = loadGuards()) {
  const values = { ...item.base };
  const overridden = [];
  const ov = cleanLooks(looks)[category]?.[item.id]?.params;
  for (const [k, v] of Object.entries(isPlain(ov) ? ov : {})) {
    const c = item.controls.find((x) => x.key === k);
    if (!c) continue;
    const x = clampValue(c, v, guards);
    if (x !== undefined) { values[k] = x; overridden.push(k); }
  }
  return { values, overridden, controls: item.controls };
}

/** A stored choice held to the ids the group may tick: { mode, ticked } or null. imported: ids allowed for a use. */
export function groupChoice(looks, category, group, known) {
  const ch = cleanLooks(looks)[category]?.[`choice-${group}`];
  if (!ch) return null;
  const ticked = ch.ticked.filter((t) => known.includes(t));
  if (!ticked.length) return null;
  return { mode: ch.mode, ticked: ch.mode === 'fixed' ? ticked.slice(0, 1) : ticked };
}

/** The ids a choice of the parity rule maps to (prefix taken off; unknown left out); null = no choice. Raw store: no
 *  model needed, so Node and Python give the same answer from the same store. */
function mapped(looks, category, group, prefix) {
  const ch = cleanLooks(looks)[category]?.[`choice-${group}`];
  if (!ch) return null;
  const ids = ch.ticked.filter((t) => t.startsWith(prefix)).map((t) => t.slice(prefix.length));
  if (!ids.length) return null;
  return { mode: ch.mode, ids: ch.mode === 'fixed' ? ids.slice(0, 1) : ids };
}

/** The clip look (services/clip/clip_look.py effective) with the Looks choices laid over it, as reel_looks.py
 *  apply_clip_look. A part switched off on the Clips page (no ticks) stays off; ids the part does not know are left out. */
export function applyClipLook(clipLook, looks) {
  const out = structuredClone(clipLook);
  const lay = (part, ticksKey, ch, allowLock = true) => {
    const gv = out[part];
    if (!ch || !isPlain(gv) || !Array.isArray(gv[ticksKey]) || !gv[ticksKey].length) return;
    const ids = ch.ids.filter((x) => KNOWN_IDS[part].includes(x));
    if (!ids.length) return;
    gv[ticksKey] = ids;
    if (allowLock && 'lock' in gv) gv.lock = ch.mode === 'fixed' ? ids[0] : null;
  };
  lay('transitions', 'styles', mapped(looks, REEL_CATEGORY, 'transitions', 'tr-'));
  lay('name', 'styles', mapped(looks, REEL_CATEGORY, 'name', 'name-'));
  lay('cards', 'styles', mapped(looks, REEL_CATEGORY, 'ko', 'ko-card-'), false);
  lay('music', 'modes', mapped(looks, MUSIC_CATEGORY, 'mode', 'mode-'));
  const src = mapped(looks, MUSIC_CATEGORY, 'source', 'src-');
  if (src && isPlain(out.music) && Array.isArray(out.music.sources) && out.music.sources.length) {
    const ids = src.ids.filter((x) => KNOWN_IDS.sources.includes(x));
    if (ids.length) out.music.sources = ids;
  }
  return out;
}
/** The option ids each clip look part knows (data/clip/look.json), read once. */
export const KNOWN_IDS = (() => {
  try {
    const j = readJson(LOOK_FILE);
    const ids = (g) => (j.groups?.[g]?.options ?? []).map((o) => o.id);
    return Object.freeze({ transitions: ids('transitions'), name: ids('name'), cards: ids('cards'), music: ids('music'), sources: (j.sources ?? []).map((s) => s.id) });
  } catch { return Object.freeze({ transitions: [], name: [], cards: [], music: [], sources: [] }); }
})();

/** The join sounds a reel uses (reel_looks.py sfx_kinds): the set's own sounds kept to the ticked ones; none left or
 *  no choice -> the set's own. */
export function sfxKinds(setSfx, looks) {
  const ch = mapped(looks, REEL_CATEGORY, 'sfx', 'sfx-');
  if (!ch) return [...setSfx];
  const keep = setSfx.filter((k) => ch.ids.includes(k));
  if (keep.length) return keep;
  return ch.mode === 'fixed' && SFX_KINDS.includes(ch.ids[0]) ? setSfx.map(() => ch.ids[0]) : [...setSfx];
}

/** The preset ids a preset group keeps (reel_looks.py preset_choice): the ticked ones that are in `known`; null = all. */
export function presetChoice(looks, group, known) {
  const ch = mapped(looks, REEL_CATEGORY, group, '');
  if (!ch) return null;
  const ids = ch.ids.filter((x) => known.includes(x));
  return ids.length ? { mode: ch.mode, ids } : null;
}
