// SPDX-License-Identifier: GPL-3.0-or-later
// Looks L4 (D517): Settings > Mission and mascot looks. The model the routes and the runtimes share, so what the page
// saves is what plays. The user's values live in the L0 store (settings.json "looks", category "mission"); presets and
// data files (data/overlays/mission-sitrep.json, data/mascots/packs.json) are never changed.
//   Tones and palettes: the 3 tones (presets mission-tone-*) and 3 palettes (mission-palette-*). No controls: the item is
//     the choice. The mission (services/overlay-server/mission.mjs) reads the choice on every page read, so a click shows
//     from the Mission page's next poll, also on air (D332). No choice: the on/off switches and the per-stream pick decide.
//   SITREP lines: one item per game moment (sitrep-<moment>), up to 8 lines each, each a text control held to the same
//     characters the data file allows. The mission's SITREP picks from the user's lines on the next game moment. A list
//     that would not pass the data file's checks (too few lines, a placeholder it does not know) plays the shipped lines.
//   Mascots: the 3 packs (data/mascots/packs.json). Controls: accent and glow, theme tokens only (no free colour). An
//     imported loop (L0 library, category "mascots", an alpha WebM) can stand in for a pack's loops: it is copied into
//     <data>/mascots/<pack>/ under its own name (no existing file is ever replaced). The mascot director reads the choice,
//     the colours and the loop on every page read.
//   looks.mission["<item id>"].params    an item's changed values (sitrep: line1..line8; mascot: accent, glow, loop)
//   looks.mission["choice-tone" | "choice-palette" | "choice-mascot"]   { mode, ticked }
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { REPO, clampValue, cleanLooks, loadGuards, loadRegistry } from './overrides.mjs';
import { createLooksReader } from './effects.mjs';
import { MOMENTS, VARS, DEFAULT_SITREP_FILE } from '../overlay-server/sitrep.mjs';
import { DEFAULT_PACKS_FILE, isSafeMascotFile } from '../overlay-server/mascots.mjs';
import { createPool, mulberry32 } from '../overlay-server/guards.mjs';

export const MISSION_CATEGORY = 'mission';
export const MISSION_GROUPS = Object.freeze({ tone: 'choice-tone', palette: 'choice-palette', mascot: 'choice-mascot' });
export const SITREP_MAX_LINES = 8;
export const SITREP_LINE_MAX = 90;
/** What a SITREP line may hold (the data file's rule, sitrep.mjs TEMPLATE_RE), empty allowed: an unused line. */
export const SITREP_LINE_PATTERN = "^[A-Za-z0-9 .,!?'{}-]{0,90}$";
const PLACEHOLDER = /\{([a-zA-Z]+)\}/g;
const TOKEN = /^--[a-z0-9-]{1,40}$/;
const MOMENT_LABELS = Object.freeze({ firstKill: 'First kill', kill: 'Kill', streak: 'Kill streak', multikill: 'Multi-kill', medal: 'Medal', death: 'Death', mvp: 'MVP', win: 'Match won', loss: 'Match lost' });
const NEED_PLAIN = Object.freeze(['firstKill', 'kill', 'death', 'mvp', 'win', 'loss']); // sitrep.mjs: these need a line with no value
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const readJson = (f) => JSON.parse(readFileSync(f, 'utf8'));
const tokenLabel = (t) => { const s = t.replace(/^--/, '').replace(/-/g, ' '); return s.charAt(0).toUpperCase() + s.slice(1); };
export const sitrepId = (moment) => `sitrep-${moment.toLowerCase()}`;

/** The page: { tones, palettes, sitrep, mascots, tokens }. item: { id, name, group, help, base, controls, moment?, pack? } */
export function loadMissionLooks({ registry = null, sitrepFile = DEFAULT_SITREP_FILE, packsFile = DEFAULT_PACKS_FILE } = {}) {
  const reg = registry ?? loadRegistry();
  const look = (prefix, group) => [...reg.presets.values()].filter((p) => p.function === 'mission-look' && typeof p.id === 'string' && p.id.startsWith(prefix))
    .map((p) => ({ id: p.id, key: p.id.slice(prefix.length), name: String(p.name ?? p.id).replace(/^Mission (tone|palette): /, ''), group, help: String(p.description ?? '').slice(0, 200), base: {}, controls: [] }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const sr = readJson(sitrepFile);
  const sitrep = MOMENTS.filter((m) => isPlain(sr.moments?.[m]) && Array.isArray(sr.moments[m].lines)).map((m) => {
    const lines = sr.moments[m].lines.slice(0, SITREP_MAX_LINES).map(String);
    const base = Object.fromEntries(Array.from({ length: SITREP_MAX_LINES }, (_, i) => [`line${i + 1}`, lines[i] ?? '']));
    const controls = Array.from({ length: SITREP_MAX_LINES }, (_, i) => ({ key: `line${i + 1}`, label: `Line ${i + 1}`, kind: 'string', minLength: 0, maxLength: SITREP_LINE_MAX, pattern: SITREP_LINE_PATTERN }));
    return { id: sitrepId(m), moment: m, name: MOMENT_LABELS[m] ?? m, group: 'sitrep', help: m === 'streak' || m === 'multikill' || m === 'medal' ? 'Needs a line with a value: {streak}, {tier} or {medal}.' : '', base, controls };
  });
  const pk = readJson(packsFile);
  const packs = Array.isArray(pk.packs) ? pk.packs.filter((p) => isPlain(p) && /^[a-z][a-z0-9-]{0,31}$/.test(p.id)) : [];
  const tokens = [...new Set(packs.flatMap((p) => [p.palette?.accent, p.palette?.glow]).filter((t) => typeof t === 'string' && TOKEN.test(t)))];
  const tokenControl = (key, label) => ({ key, label, kind: 'enum', options: [...tokens], labels: tokens.map(tokenLabel) });
  const mascots = packs.map((p) => ({ id: p.id, pack: p.id, name: String(p.name), group: 'mascot', help: String(p.mood ?? '').slice(0, 60),
    base: { accent: p.palette?.accent ?? '--hud-cyan', glow: p.palette?.glow ?? '--flare' }, controls: [tokenControl('accent', 'Accent colour'), tokenControl('glow', 'Glow colour')] }));
  return { tones: look('mission-tone-', 'tone'), palettes: look('mission-palette-', 'palette'), sitrep, mascots, tokens };
}
export const missionItems = (m) => [...m.tones, ...m.palettes, ...m.sitrep, ...m.mascots];

/** The values an item plays with (base, the user's override held to its control). -> { values, overridden, controls } */
export function resolveMission(item, looks, guards = loadGuards()) {
  const values = { ...item.base };
  const overridden = [];
  const ov = cleanLooks(looks)[MISSION_CATEGORY]?.[item.id]?.params;
  for (const [k, v] of Object.entries(isPlain(ov) ? ov : {})) {
    const c = item.controls.find((x) => x.key === k);
    if (!c) continue;
    const x = clampValue(c, v, guards);
    if (x !== undefined) { values[k] = x; overridden.push(k); }
  }
  return { values, overridden, controls: item.controls };
}

/** Problems with a SITREP line list (the data file's rules for one moment); [] when fine. */
export function sitrepListProblems(moment, lines) {
  const out = [];
  if (lines.length < 2) out.push('keep at least 2 lines');
  for (const l of lines) {
    for (const [, v] of l.matchAll(PLACEHOLDER)) if (!VARS.includes(v)) out.push(`{${v}} is not a value a line can use (use ${VARS.map((x) => `{${x}}`).join(' ')})`);
    if (/[{}]/.test(l.replace(PLACEHOLDER, ''))) out.push('a { or } without its pair');
  }
  if (NEED_PLAIN.includes(moment) && !lines.some((l) => !/[{}]/.test(l))) out.push('keep one line with no {value}, so a line can always play');
  return [...new Set(out)];
}
/** The lines of a values object (line1..line8), empty ones left out. */
export const linesOf = (values) => Array.from({ length: SITREP_MAX_LINES }, (_, i) => values[`line${i + 1}`]).filter((l) => typeof l === 'string' && l.trim()).map((l) => l.trim());
/** The SITREP lines a moment plays with: the user's when changed and valid, else null (the shipped ones). */
export function sitrepLines(item, looks, guards) {
  const r = resolveMission(item, looks, guards);
  if (!r.overridden.length) return null;
  const lines = linesOf(r.values);
  return sitrepListProblems(item.moment, lines).length ? null : lines;
}

/** The ids a choice group may tick. */
export function missionKnown(m, group) {
  if (group === 'tone') return m.tones.map((i) => i.id);
  if (group === 'palette') return m.palettes.map((i) => i.id);
  if (group === 'mascot') return m.mascots.map((i) => i.id);
  return [];
}
/** A stored choice of a group, held to the ids it may tick: { mode, ticked } or null. */
export function missionChoice(looks, m, group) {
  const ch = cleanLooks(looks)[MISSION_CATEGORY]?.[MISSION_GROUPS[group]];
  if (!ch) return null;
  const known = missionKnown(m, group);
  const ticked = ch.ticked.filter((t) => known.includes(t));
  if (!ticked.length) return null;
  return { mode: ch.mode, ticked: ch.mode === 'fixed' ? ticked.slice(0, 1) : ticked };
}
/** The imported loop file a pack wears, or null (the name was checked when it was copied; checked again here). */
export function mascotLoop(looks, packId) {
  const f = cleanLooks(looks)[MISSION_CATEGORY]?.[packId]?.params?.loop;
  return typeof f === 'string' && isSafeMascotFile(f) ? f : null;
}

// ---------------------------------------------------------------- runtime
/** The mission's and the mascot director's view of the page, read from the store on each use (cached by settings.json's
 *  time and size). A failing read never stops either: the answer is then "as shipped" (null). opts: { dataDir | readLooks,
 *  model?, seed? } */
export function createMissionLooks(opts = {}) {
  const read = opts.readLooks ?? createLooksReader(opts.dataDir);
  let model = opts.model ?? null;
  const m = () => (model ??= loadMissionLooks());
  const guards = loadGuards();
  const rng = mulberry32(opts.seed ?? 20261211);
  const linesSeen = new Map(); // moment -> { looks, lines }
  let lookSeen = null;
  const safe = (fn, d) => { try { return fn(); } catch { return d; } };
  const keyOf = (group, id) => id.slice(group === 'tone' ? 'mission-tone-'.length : 'mission-palette-'.length);
  return {
    /** Builds the model now (at start-up, not on the first live read). */
    warm() { safe(() => m(), null); },
    /** The look the Mission page draws: { tone, palette } with the user's choice applied. A random choice keeps the
     *  stream's pick when it is ticked, else takes one of the ticked (seeded). */
    look(current) {
      return safe(() => {
        const looks = read();
        // one pick per change of the store or of the stream's look: the page polls often and must not flicker
        const sig = `${current?.tone}/${current?.palette}`;
        if (lookSeen && lookSeen.looks === looks && lookSeen.sig === sig) return { ...lookSeen.out };
        const out = { ...current };
        for (const [group, k] of [['tone', 'tone'], ['palette', 'palette']]) {
          const ch = missionChoice(looks, m(), group);
          if (!ch) continue;
          const keys = ch.ticked.map((id) => keyOf(group, id));
          if (ch.mode === 'fixed' || !keys.includes(out[k])) out[k] = keys.length === 1 ? keys[0] : createPool({ items: keys.map((id) => ({ id, weight: 1 })), noRepeatLast: 0, rng }).pick();
        }
        lookSeen = { looks, sig, out };
        return { ...out };
      }, { ...current });
    },
    /** The user's SITREP lines for a moment, or null (the shipped ones). */
    sitrepLines(moment) {
      return safe(() => {
        const looks = read();
        const hit = linesSeen.get(moment);
        if (hit && hit.looks === looks) return hit.lines;
        const it = m().sitrep.find((s) => s.moment === moment);
        const lines = it ? sitrepLines(it, looks, guards) : null;
        linesSeen.set(moment, { looks, lines });
        return lines;
      }, null);
    },
    /** The mascot choice ({ mode, ticked: [pack ids] }) or null. */
    mascotChoice() { return safe(() => missionChoice(read(), m(), 'mascot'), null); },
    /** A pack's changed colours ({ accent?, glow? }) or null. */
    mascotPalette(packId) {
      return safe(() => {
        const it = m().mascots.find((x) => x.id === packId);
        if (!it) return null;
        const r = resolveMission(it, read(), guards);
        const out = Object.fromEntries(r.overridden.filter((k) => k === 'accent' || k === 'glow').map((k) => [k, r.values[k]]));
        return Object.keys(out).length ? out : null;
      }, null);
    },
    /** The imported loop file a pack wears, or null. */
    mascotLoop(packId) { return safe(() => mascotLoop(read(), packId), null); },
  };
}
