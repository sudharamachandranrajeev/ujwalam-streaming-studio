// SPDX-License-Identifier: GPL-3.0-or-later
// Looks L2 (D517): Settings > Game effect looks and Camera pop looks. The model the routes, the live effects runtime
// (services/overlay-server/livefx.mjs) and the camera pop sync (services/studio-ui/campop.mjs) share, so what the page
// saves is what plays. The user's values live in the L0 store (settings.json "looks"); presets, guards.json and the
// live-fx data are never changed.
//
// Game effects (category "game-effects"): the 27 effects of data/effects/live-fx.json (each a registry preset), the 3
// looks (registry pool live-fx-looks) and the user's colour sets. Controls come from each function's parameter schema
// (schemaControls). Flash guard: a rate param (FLASH_RATE_KEY) stays at or under guards.json flash.maxPerSecond (L0), and
// a flash strength param (flashPeak) can never go above the value the preset ships with: that value is the one measured
// under the 3 flashes a second limit (tools/live-fx-flash-test.mjs). A look's controls are its seven colour roles, each a
// brand token (overlays use theme tokens only), stored flat as palette_<role>.
//   looks["game-effects"]["<preset id>"].params            the effect's or look's changed values
//   looks["game-effects"]["set-<slug>"].params             a colour set: { name, palette_a ... palette_text }
//   looks["game-effects"]["choice-looks"]                  { mode, ticked: [look or set ids] }
//   looks["game-effects"]["choice-moment"]                 { mode, ticked: [fountain and/or arcs preset ids] }
// No choice stored: the runtime keeps its switches (looks: the switched-on ones; moment: the moment pool).
//
// Camera pops (category "camera-pops"): the 12 pop effects (registry presets cam-pop-*, the host's names in FX_NAMES)
// and the camera frame. Their real numbers live in guards.json rules.campop (motion for grow, effects.<name> for the
// rest); the controls are the schema in data/look-settings/camera-pop-looks.json (ranges keep entrances under 600 ms,
// exits under 400 ms and every brightness change far under 3 a second).
//   looks["camera-pops"]["<preset id>"].params             the pop's changed values
//   looks["camera-pops"].choice                            { mode, ticked: [preset ids of pops the host may pick] }
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { REPO, SETTINGS_FILE, clampValue, cleanLooks, loadGuards, loadRegistry, paramProblems, readLooks, schemaControls } from './overrides.mjs';
import { createPool, mulberry32 } from '../overlay-server/guards.mjs';

export const FX_CATEGORY = 'game-effects';
export const POP_CATEGORY = 'camera-pops';
export const LIVEFX_FILE = path.join(REPO, 'data', 'effects', 'live-fx.json');
export const POP_LOOKS_FILE = path.join(REPO, 'data', 'look-settings', 'camera-pop-looks.json');
export const GUARDS_FILE = path.join(REPO, 'data', 'effects', 'guards.json');
export const ROLES = Object.freeze(['a', 'b', 'c', 'deep', 'hot', 'arc', 'text']);
export const ROLE_LABELS = Object.freeze({ a: 'Main colour 1', b: 'Main colour 2', c: 'Main colour 3', deep: 'Dark end of the glow', hot: 'Warm accent', arc: 'Edge glow', text: 'Text' });
export const SET_PREFIX = 'set-';
export const MAX_SETS = 20;
export const SET_NAME_MAX = 40;
export const CHOICE_LOOKS = 'choice-looks';
export const CHOICE_MOMENT = 'choice-moment';
const FLASH_LEVEL_KEY = /^flash(Peak|Strength|Level)$/i;
const TOKEN = /^--[a-z0-9-]{1,40}$/;
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const readJson = (f) => JSON.parse(readFileSync(f, 'utf8'));
const tokenLabel = (t) => { const s = t.replace(/^--/, '').replace(/-/g, ' '); return s.charAt(0).toUpperCase() + s.slice(1); };

// ---------------------------------------------------------------- game effects
/** The game effects page: { effects: [item], looks: [item], moment: [preset ids], tokens: [token names] }.
 *  item: { id (preset id), key (live-fx key, effects only), name, group: 'effect'|'look', fn, preset, base (defaults + preset params) } */
export function loadGameEffects({ registry = null, liveFxFile = LIVEFX_FILE, registryRoot = path.join(REPO, 'registry') } = {}) {
  const reg = registry ?? loadRegistry(registryRoot);
  const cfg = readJson(liveFxFile);
  const itemOf = (id, group, key = null, guard = null) => {
    const preset = reg.presets.get(id);
    const fn = preset ? reg.functions.get(preset.function) ?? null : null;
    if (!preset || !fn) return null;
    return { id, key, guard, name: String(preset.name ?? id), group, fn, preset, base: { ...structuredClone(fn.params?.defaults ?? {}), ...structuredClone(preset.params ?? {}) } };
  };
  const effects = Object.entries(cfg.effects ?? {}).map(([k, e]) => itemOf(e.preset, 'effect', k, e.guard)).filter(Boolean);
  const poolIds = (id) => { try { return readJson(path.join(registryRoot, 'pools', `${id}.json`)).presets.map((x) => x.preset); } catch { return []; } };
  const lookIds = poolIds(cfg.looks?.pool ?? 'live-fx-looks');
  const looks = lookIds.map((id) => itemOf(id, 'look')).filter(Boolean);
  const moment = poolIds(cfg.moment?.pool ?? 'live-fx-moment').filter((id) => effects.some((e) => e.id === id));
  const tokens = [...new Set([...(looks[0]?.fn.themeTokens ?? []), ...looks.flatMap((l) => ROLES.map((r) => l.base.palette?.[r]))].filter((t) => typeof t === 'string' && TOKEN.test(t)))];
  return { effects, looks, moment, tokens, flags: cfg.looks?.flags ?? {} };
}

/** The controls of a game-effect item: the function schema's, with the flash guard applied; a look's: its colour roles. */
export function effectControls(item, model) {
  if (item.group === 'look' || item.group === 'set') {
    return ROLES.map((r) => ({ key: `palette_${r}`, label: ROLE_LABELS[r], kind: 'enum', options: [...model.tokens], labels: model.tokens.map(tokenLabel) }));
  }
  return schemaControls(item.fn).map((c) => {
    if (c.kind === 'number' && FLASH_LEVEL_KEY.test(c.key) && typeof item.base[c.key] === 'number') return { ...c, max: Math.min(c.max, item.base[c.key]), flashGuard: true };
    return c;
  });
}

const flatPalette = (palette) => Object.fromEntries(ROLES.map((r) => [`palette_${r}`, palette?.[r]]));
/** A look's or set's defaults as flat values. */
export function effectDefaults(item) {
  if (item.group === 'look') return flatPalette(item.base.palette);
  if (item.group === 'set') return { ...item.values };
  return { ...item.base };
}

/** The user's colour sets: [{ id, name, group: 'set', values: { palette_* } }] (only complete, valid ones). */
export function colourSets(looks, model) {
  const cat = cleanLooks(looks)[FX_CATEGORY] ?? {};
  const out = [];
  for (const [id, x] of Object.entries(cat)) {
    if (!id.startsWith(SET_PREFIX) || !isPlain(x?.params)) continue;
    const p = x.params;
    if (typeof p.name !== 'string' || !p.name.trim() || [...p.name].length > SET_NAME_MAX) continue;
    if (!ROLES.every((r) => model.tokens.includes(p[`palette_${r}`]))) continue;
    out.push({ id, name: p.name, group: 'set', values: flatPalette(Object.fromEntries(ROLES.map((r) => [r, p[`palette_${r}`]]))) });
  }
  return out.slice(0, MAX_SETS);
}

/** The values a game-effect item plays with: base, the user's override on top, each held to its control (schema, safe
 *  ranges, flash guard). Anything that no longer fits falls back or is clamped. -> { values, overridden, controls } */
export function resolveEffect(item, looks, model, guards = loadGuards()) {
  const controls = effectControls(item, model);
  const values = effectDefaults(item);
  const ov = item.group === 'set' ? {} : cleanLooks(looks)[FX_CATEGORY]?.[item.id]?.params ?? {};
  const overridden = [];
  for (const [k, v] of Object.entries(ov)) {
    const c = controls.find((x) => x.key === k);
    if (!c) continue;
    const x = clampValue(c, v, guards);
    if (x !== undefined) { values[k] = x; overridden.push(k); }
  }
  for (const c of controls) if (c.kind === 'number' && typeof values[c.key] === 'number') values[c.key] = clampValue(c, values[c.key], guards);
  return { values, overridden, controls };
}

/** An effect's params as the runtime sends them (base merged with the resolved values; lists and objects kept). */
export function effectParams(item, looks, model, guards) {
  const { values } = resolveEffect(item, looks, model, guards);
  return { ...structuredClone(item.base), ...values };
}

/** A look or set as { id, palette } (the palette held to tokens the looks know). */
export function lookPalette(id, looks, model) {
  const it = model.looks.find((l) => l.id === id) ?? colourSets(looks, model).find((s) => s.id === id);
  if (!it) return null;
  const { values } = resolveEffect(it, looks, model);
  return { id: it.id, name: it.name, palette: Object.fromEntries(ROLES.map((r) => [r, values[`palette_${r}`]])) };
}

/** The look or moment choice of the game effects page: { mode, ticked } or null (none stored: the switches decide). */
export function fxChoice(looks, key) {
  const ch = cleanLooks(looks)[FX_CATEGORY]?.[key];
  return ch && ch.ticked.length ? ch : null;
}

/** Problems with a new colour set name; [] when fine. */
export function setNameProblems(name, sets) {
  if (typeof name !== 'string') return ['the name must be text'];
  const n = name.trim();
  if (!n) return ['give the set a name'];
  if ([...n].length > SET_NAME_MAX) return [`the name must be at most ${SET_NAME_MAX} characters`];
  if (/[\u0000-\u001f]/.test(n)) return ['the name may not hold control characters'];
  if (sets.length >= MAX_SETS) return [`at most ${MAX_SETS} colour sets`];
  return [];
}
/** "My red set!" -> "set-my-red-set" (+ -2, -3 ... when taken). */
export function setIdOf(name, taken) {
  const slug = String(name).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'colours';
  let id = `${SET_PREFIX}${slug}`;
  for (let i = 2; taken.includes(id); i += 1) id = `${SET_PREFIX}${slug}-${i}`;
  return id;
}

// ---------------------------------------------------------------- previews
// Sample moments for the preview loops (the same as tools/live-fx-flash-test.mjs plan()): what each cue needs besides
// its params and look. Test words and numbers only.
const CAMERA_BOX = { h: [[0.0104, 0.5639, 0.2052, 0.3463]], v: [[0.4, 0.01, 0.48, 0.23]] };
export const PREVIEW_EXTRAS = Object.freeze({
  takeover: { word: 'FRENZY', camera: CAMERA_BOX }, voice: { word: 'DOMINATION' }, hype: { level: 2 }, fountain: {}, arcs: {},
  'kill-slam': { word: 'DOUBLE KILL', points: 200, tier: 2 }, 'spark-hit': { points: 100 }, 'medal-mirror': { medal: 'HEADSHOT' },
  'flame-meter': { streak: 5, shatter: false }, 'streak-ring': { streak: 10 }, 'heat-glow': { streak: 6, level: 0.6 },
  'stats-chip': { kills: 12, deaths: 3, bestStreak: 6 }, 'death-scrim': {}, 'revenge-plate': { label: 'REVENGE' },
  'death-counter': { deaths: 3, fCount: 2 }, 'match-wipe': { outcome: 'win', word: 'VICTORY' },
  'match-summary': { outcome: 'win', kills: 18, deaths: 4, bestStreak: 7, wins: 3, losses: 1 }, 'mvp-crown': { camera: CAMERA_BOX },
  'win-ribbon': { wins: 3, losses: 1, results: ['W', 'L', 'W', 'W'] }, 'reactive-border': { state: 'kill' },
  'ember-atmo': { streak: 5, intensity: 0.5 }, 'lock-victory': { mode: 'victory' },
  'kill-stinger': { group: 'kill', name: 'preview', volume: 0 }, 'chat-predict': { state: 'resolved', outcome: 'win', winPct: 67, lossPct: 33, total: 12 },
  bounty: { state: 'complete', kills: 5, target: 5, boosts: 4 }, clutch: { mode: 'snd', alive: 1, enemies: 3 },
});
/** The cues a preview plays for an effect (with its values) in a look ({ id, palette }); guardMs(name) -> the guard's
 *  duration. -> { cues, everyMs } */
export function previewCues(item, values, look, guardMs = () => null, model = null) {
  const lk = { id: String(look.id).replace(/^lfx-look-/, ''), palette: { ...look.palette } };
  let it = item;
  if (item.group !== 'effect') it = model?.effects.find((e) => e.key === 'kill-slam') ?? item; // a look shows on the kill slam
  const params = item.group === 'effect' ? { ...it.base, ...values } : { ...it.base };
  const ms = Number(guardMs(it.guard)) || 2000;
  const extra = PREVIEW_EXTRAS[it.key] ?? {};
  const one = { effect: it.key === 'hype' ? 'hype-level' : it.key, look: lk, params, maxMs: ms, ...extra };
  if (it.key === 'takeover') one.caption = params.caption;
  if (it.key === 'death-scrim') one.word = params.word || 'ELIMINATED';
  const cues = it.key === 'hype' ? [{ effect: 'hype-state', look: lk, params, value: 85, level: 1 }, one] : [one];
  return { cues, everyMs: Math.min(10000, Math.max(2000, ms + 700)) };
}

// ---------------------------------------------------------------- camera pops
export const POP_NAMES = Object.freeze(['grow', 'punch', 'flip', 'neon', 'bounce', 'squash', 'slide', 'spotlight', 'rim', 'tilt', 'takeover', 'freeze']);
/** The pops the host picks among for a pop (services/studio-ui/campop.mjs: spotlight, takeover and freeze are added by big moments). */
export const POP_PICKABLE = Object.freeze(['grow', 'punch', 'flip', 'neon', 'bounce', 'squash', 'slide', 'rim', 'tilt']);

/** The camera pops page: { items: [{ id, name, fx (host name) | null, source: 'motion'|'effects'|'frame', fn, base, help }] }.
 *  rule: guards.json rules.campop (defaults of each pop). */
export function loadCameraPops({ registry = null, file = POP_LOOKS_FILE, rule = null, guardsFile = GUARDS_FILE } = {}) {
  const reg = registry ?? loadRegistry();
  const data = readJson(file);
  const r = rule ?? (() => { try { return readJson(guardsFile).rules?.campop ?? {}; } catch { return {}; } })();
  const items = [];
  for (const d of data.items ?? []) {
    const preset = reg.presets.get(d.preset);
    if (!preset) continue;
    const props = isPlain(d.schema) ? d.schema : {};
    const src = d.source === 'motion' ? r.motion : d.source === 'effects' ? r.effects?.[d.fx] : null;
    const base = {};
    for (const k of Object.keys(props)) if (src && (typeof src[k] === 'number' || typeof src[k] === 'string')) base[k] = src[k];
    items.push({ id: d.preset, name: String(d.name ?? preset.name ?? d.preset), fx: d.fx ?? null, source: d.source, help: String(d.help ?? ''),
      group: 'pop', fn: { params: { schema: { properties: props } } }, base });
  }
  const tokenHex = Object.fromEntries(Object.entries(isPlain(data.tokenHex) ? data.tokenHex : {}).filter(([t, h]) => TOKEN.test(t) && /^#[0-9a-f]{6}$/i.test(h)));
  return { items, tokenHex };
}

/** The values a pop plays with -> { values, overridden, controls } (the same rules as resolveEffect). */
export function resolvePop(item, looks, guards = loadGuards()) {
  // a colour is a theme token (no free hex: the flash rule was measured with the shipped colour's family of tokens)
  const controls = schemaControls(item.fn).map((c) => (c.kind === 'enum' && c.options.every((o) => typeof o === 'string' && TOKEN.test(o)) ? { ...c, labels: c.options.map(tokenLabel) } : c));
  const values = { ...item.base };
  const ov = cleanLooks(looks)[POP_CATEGORY]?.[item.id]?.params ?? {};
  const overridden = [];
  for (const [k, v] of Object.entries(ov)) {
    const c = controls.find((x) => x.key === k);
    if (!c) continue;
    const x = clampValue(c, v, guards);
    if (x !== undefined) { values[k] = x; overridden.push(k); }
  }
  for (const c of controls) if (c.kind === 'number' && typeof values[c.key] === 'number') values[c.key] = clampValue(c, values[c.key], guards);
  return { values, overridden, controls };
}

/** rules.campop with the user's pop values on top: { motion, effects } (new objects; guards.json is not changed). */
export function campopWithLooks(rule, looks, model, guards = loadGuards()) {
  const motion = { ...(rule?.motion ?? {}) };
  const effects = structuredClone(rule?.effects ?? {});
  for (const it of model.items) {
    if (it.source === 'frame') continue;
    const { values, overridden } = resolvePop(it, looks, guards);
    if (!overridden.length) continue;
    const changed = Object.fromEntries(overridden.map((k) => [k, values[k]])); // only the user's keys: the rest stays guards.json's
    if (it.source === 'motion') Object.assign(motion, changed);
    else if (it.source === 'effects' && it.fx) effects[it.fx] = { ...(effects[it.fx] ?? {}), ...changed };
  }
  // the host draws the neon edge in a hex colour: the chosen token's (tokenHex); an unknown token keeps guards.json's
  const hex = model.tokenHex?.[effects.neon?.colorToken];
  if (effects.neon && hex) effects.neon.color = hex;
  return { motion, effects };
}

/** The pops the host may pick: the switched-on ones narrowed by the page's choice (fixed: that one; random: the ticked
 *  ones). A choice that leaves none switched on is ignored (the switches decide, as before). */
export function campopEnabled(enabled, looks, model) {
  const ch = cleanLooks(looks)[POP_CATEGORY]?.choice;
  if (!ch || !ch.ticked.length) return enabled;
  const names = ch.ticked.map((id) => model.items.find((i) => i.id === id)?.fx).filter((n) => POP_PICKABLE.includes(n));
  const keep = (ch.mode === 'fixed' ? names.slice(0, 1) : names);
  const big = enabled.filter((n) => !POP_PICKABLE.includes(n));
  const picked = enabled.filter((n) => POP_PICKABLE.includes(n) && keep.includes(n));
  return picked.length ? [...picked, ...big] : enabled;
}

// ---------------------------------------------------------------- the store, read by the runtimes
/** () => looks, re-read only when settings.json changes (cheap enough for every cue and status tick). */
export function createLooksReader(dataDir) {
  let seen = { mtimeMs: -2, looks: {} };
  return () => {
    if (typeof dataDir !== 'string' || !dataDir) return {};
    try {
      const st = statSync(path.join(dataDir, SETTINGS_FILE));
      const m = `${st.mtimeMs}:${st.size}`; // two saves in the same millisecond still differ in size (almost always)
      if (m !== seen.mtimeMs) seen = { mtimeMs: m, looks: readLooks(dataDir) };
    } catch { seen = { mtimeMs: -1, looks: {} }; }
    return seen.looks;
  };
}

/** The live effects runtime's view of the page (services/overlay-server/livefx.mjs): params per preset, the look to
 *  play and the burst pool, from the store on every call (changes play from the next cue, also on air, D332).
 *  opts: { dataDir | readLooks () => looks, model? (loadGameEffects()), rng? } */
export function createEffectLooks(opts = {}) {
  const read = opts.readLooks ?? createLooksReader(opts.dataDir);
  let model = opts.model ?? null;
  const m = () => (model ??= loadGameEffects());
  const guards = loadGuards();
  const rng = opts.rng ?? mulberry32(opts.seed ?? 20261211);
  const pools = new Map(); // choice key -> { sig: ticked, pool } (its no-repeat history stays while the ticked set does not change)
  const safe = (fn, d) => { try { return fn(); } catch { return d; } };
  function pick(key, ch, noRepeatLast = 1) {
    if (ch.mode === 'fixed') return ch.ticked[0];
    const sig = ch.ticked.join(',');
    if (pools.get(key)?.sig !== sig) pools.set(key, { sig, pool: createPool({ items: ch.ticked.map((id) => ({ id, weight: 1 })), noRepeatLast: Math.min(noRepeatLast, ch.ticked.length - 1), rng }) });
    return pools.get(key).pool.pick();
  }
  return {
    /** Builds the model now (at start-up, not on the first live cue). */
    warm() { safe(() => m(), null); },
    /** For tests: how many pools are kept (one per choice at most). */
    poolCount: () => pools.size,
    /** base: the preset's params as loaded; -> the params with the user's values (base when none or on any error). */
    params(presetId, base) {
      return safe(() => {
        const looks = read();
        if (!cleanLooks(looks)[FX_CATEGORY]?.[presetId]) return base;
        const it = m().effects.find((e) => e.id === presetId);
        if (!it) return base;
        return { ...base, ...resolveEffect(it, looks, m(), guards).values };
      }, base);
    },
    /** The palette of a built-in look with the user's colour changes ({...palette} when none). */
    palette(lookId, palette) {
      return safe(() => {
        const looks = read();
        if (!cleanLooks(looks)[FX_CATEGORY]?.[lookId]) return palette;
        const l = lookPalette(lookId, looks, m());
        return l ? l.palette : palette;
      }, palette);
    },
    /** The look the page chose: { id, palette } or null (no choice: the switches decide). */
    pickLook() {
      return safe(() => {
        const looks = read();
        const ch = fxChoice(looks, CHOICE_LOOKS);
        if (!ch) return null;
        const known = [...m().looks.map((l) => l.id), ...colourSets(looks, m()).map((s) => s.id)];
        const ticked = ch.ticked.filter((id) => known.includes(id));
        if (!ticked.length) return null;
        return lookPalette(pick(CHOICE_LOOKS, { mode: ch.mode, ticked }), looks, m());
      }, null);
    },
    /** A key of the look choice (changes when the page's choice or colour sets change). */
    lookKey() { return safe(() => { const c = cleanLooks(read())[FX_CATEGORY] ?? {}; return JSON.stringify([c[CHOICE_LOOKS] ?? null, Object.keys(c).filter((k) => k.startsWith(SET_PREFIX))]); }, ''); },
    /** The burst order for a moment: [preset ids] (first = play; the rest = tried when refused), or null (no choice). */
    momentOrder() {
      return safe(() => {
        const ch = fxChoice(read(), CHOICE_MOMENT);
        if (!ch) return null;
        const ticked = ch.ticked.filter((id) => m().moment.includes(id));
        if (!ticked.length) return null;
        const first = pick(CHOICE_MOMENT, { mode: ch.mode, ticked });
        return ch.mode === 'fixed' ? [first] : [first, ...ticked.filter((x) => x !== first)];
      }, null);
    },
  };
}

export { paramProblems };
