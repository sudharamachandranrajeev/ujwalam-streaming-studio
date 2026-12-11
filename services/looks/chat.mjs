// SPDX-License-Identifier: GPL-3.0-or-later
// Looks L3 (D517): Settings > Chat effect looks. The model the routes and the runtimes share, so what the page saves is
// what plays. The user's values live in the L0 store (settings.json "looks", category "chat-effects"); presets and data
// files are never changed.
//   Chat Spotlight: the 6 styles (registry presets cs-*, function chat-spotlight). Controls from the function schema
//     (style left out: it is the item). The runtime (services/overlay-server/chat-spotlight.mjs) reads the choice and the
//     style's values on every card, so a click plays from the next card, also on air (D332).
//   Chat Storm: the 8 storms (presets chat-storm-*) and the settings every storm shares (preset chat-storm-pool), Chat
//     Charge (preset chat-charge) and its 4 variants. Their controls are data/look-settings/chat-looks.json (the
//     registry functions have no schema yet). Both are L3b ports (pages/ujwalam-chat-storm, ujwalam-chat-charge) that
//     read these options from /_ujwalam/looks.json at most once per play (legacyQuery, services/looks/overlays.mjs
//     pageLooks) and clamp every value again on the page.
//   looks["chat-effects"]["<preset id>"].params        an item's changed values
//   looks["chat-effects"]["choice-spotlight"]          { mode, ticked: [cs-* ids] }
//   looks["chat-effects"]["choice-storm"]              { mode, ticked: [chat-storm-* ids] }
//   looks["chat-effects"]["choice-charge"]             { mode, ticked: [charge-* variant ids] }
// No choice stored: the switches and the shipped mix decide, as before.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { REPO, clampValue, cleanLooks, loadGuards, loadRegistry, schemaControls } from './overrides.mjs';
import { createLooksReader } from './effects.mjs';
import { createPool, mulberry32 } from '../overlay-server/guards.mjs';

export const CHAT_CATEGORY = 'chat-effects';
export const CHAT_LOOKS_FILE = path.join(REPO, 'data', 'look-settings', 'chat-looks.json');
export const CHOICE_SPOTLIGHT = 'choice-spotlight';
export const CHOICE_STORM = 'choice-storm';
export const CHOICE_CHARGE = 'choice-charge';
export const CHAT_GROUPS = Object.freeze({ spotlight: CHOICE_SPOTLIGHT, storm: CHOICE_STORM, charge: CHOICE_CHARGE });
/** The spotlight page's own exit limit (pages/ujwalam-chat-spotlight/spotlight.js EXIT_MAX): a control never offers more. */
export const SPOTLIGHT_EXIT_MAX = 360;
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const readJson = (f) => JSON.parse(readFileSync(f, 'utf8'));

/** A data-file schema ({ key: { type|enum, title, minimum, maximum, query?, labels? } }) as a function for schemaControls. */
export function dataFn(schema) { return { params: { schema: { properties: isPlain(schema) ? schema : {} } } }; }
/** Controls of a data-file schema, with the plain-word labels of an enum. */
export function dataControls(schema) {
  return schemaControls(dataFn(schema)).map((c) => (c.kind === 'enum' && Array.isArray(schema[c.key]?.labels) && schema[c.key].labels.length === c.options.length
    ? { ...c, labels: schema[c.key].labels.map(String) } : c));
}

/** The chat effects page: { spotlight: [item], storms: [item] (the shared one first), charge: item, variants: [{ id, variant, name }] }.
 *  item: { id (preset id), name, group: spotlight|storm-all|storm|charge, help, base, controls, color? (storm) } */
export function loadChatEffects({ registry = null, file = CHAT_LOOKS_FILE } = {}) {
  const reg = registry ?? loadRegistry();
  const data = readJson(file);
  const fn = reg.functions.get('chat-spotlight');
  const spotlight = [];
  if (fn) {
    const controls = schemaControls(fn).filter((c) => c.key !== 'style')
      .map((c) => (c.key === 'exitMs' ? { ...c, max: Math.min(c.max, SPOTLIGHT_EXIT_MAX) }
        // the spotlight guard books the card's region for the shipped hold (data/effects/guards.json chat-spotlight
        // 6500 ms): a card may be shorter, never longer
        : c.key === 'holdMs' && Number.isInteger(fn.params?.defaults?.holdMs) ? { ...c, max: Math.min(c.max, fn.params.defaults.holdMs) } : c));
    for (const id of fn.params?.schema?.properties?.style?.enum ?? []) {
      const p = reg.presets.get(id);
      if (!p || p.function !== 'chat-spotlight') continue;
      spotlight.push({ id, name: String(p.name ?? id), group: 'spotlight', help: '', controls, base: { ...structuredClone(fn.params.defaults ?? {}), ...structuredClone(p.params ?? {}) } });
    }
  }
  const nameOf = (id, d) => String(reg.presets.get(id)?.name ?? d ?? id).replace(/^Chat Storm: /, '');
  const fromData = (d, group, extra = {}) => ({ id: d.preset, name: nameOf(d.preset, d.name), group, help: String(d.help ?? ''), controls: dataControls(d.schema), base: { ...(isPlain(d.defaults) ? d.defaults : {}) }, schema: d.schema ?? {}, ...extra });
  const storms = [];
  if (data.storm?.all && reg.presets.has(data.storm.all.preset)) storms.push({ ...fromData(data.storm.all, 'storm-all'), name: String(data.storm.all.name) });
  for (const k of data.storm?.kinds ?? []) if (reg.presets.has(k.preset) && /^[a-z]{1,16}$/.test(k.color)) storms.push(fromData(k, 'storm', { color: k.color }));
  const charge = data.charge && reg.presets.has(data.charge.preset) ? { ...fromData(data.charge, 'charge'), name: String(data.charge.name) } : null;
  const variants = (data.charge?.variants ?? []).filter((v) => /^charge-[a-z]{1,16}$/.test(v.id) && /^[a-z]{1,16}$/.test(v.variant)).map((v) => ({ id: v.id, variant: v.variant, name: String(v.name) }));
  return { spotlight, storms, charge, variants, pages: { storm: data.storm?.page ?? 'ujwalam-chat-storm', charge: data.charge?.page ?? 'ujwalam-chat-charge' } };
}

/** Every item of the page (spotlight, storms, charge). */
export const chatItems = (m) => [...m.spotlight, ...m.storms, ...(m.charge ? [m.charge] : [])];

/** The values an item plays with: base, the user's override on top, each held to its control (out of range is clamped,
 *  an unknown key or a bad value is dropped). -> { values, overridden, controls } */
export function resolveWith(item, ov, guards = loadGuards()) {
  const values = { ...item.base };
  const overridden = [];
  for (const [k, v] of Object.entries(isPlain(ov) ? ov : {})) {
    const c = item.controls.find((x) => x.key === k);
    if (!c) continue;
    const x = clampValue(c, v, guards);
    if (x !== undefined) { values[k] = x; overridden.push(k); }
  }
  for (const c of item.controls) if (c.kind === 'number' && typeof values[c.key] === 'number') values[c.key] = clampValue(c, values[c.key], guards);
  return { values, overridden, controls: item.controls };
}
export const resolveChat = (item, looks, guards) => resolveWith(item, cleanLooks(looks)[CHAT_CATEGORY]?.[item.id]?.params, guards);

/** The ids a choice group may tick. */
export function chatKnown(m, group) {
  if (group === 'spotlight') return m.spotlight.map((i) => i.id);
  if (group === 'storm') return m.storms.filter((i) => i.group === 'storm').map((i) => i.id);
  if (group === 'charge') return m.variants.map((v) => v.id);
  return [];
}
/** A stored choice of a group, held to the ids it may tick: { mode, ticked } or null. */
export function chatChoice(looks, m, group) {
  const ch = cleanLooks(looks)[CHAT_CATEGORY]?.[CHAT_GROUPS[group]];
  if (!ch) return null;
  const known = chatKnown(m, group);
  const ticked = ch.ticked.filter((t) => known.includes(t));
  if (!ticked.length) return null;
  return { mode: ch.mode, ticked: ch.mode === 'fixed' ? ticked.slice(0, 1) : ticked };
}

const qv = (c, v) => (c.kind === 'boolean' ? (v ? '1' : '0') : String(v));
/** The page options of a page that reads them from its address (chat-storm, chat-charge): { option: text }. The
 *  strength, flash, edge and rest numbers of the shared storm item and the charge are always written, held to their
 *  calmer-only limits, so an address cannot ask for a stronger flash than shipped (the overlay server replaces any it
 *  brings); the rest only when the user changed or chose it. */
export function legacyQuery(folder, looks, m, guards = loadGuards()) {
  const out = {};
  const add = (item, always = false) => {
    if (!item) return;
    const { values, overridden } = resolveChat(item, looks, guards);
    const keys = always ? item.controls.filter((c) => c.kind === 'number' || c.kind === 'integer').map((c) => c.key) : [];
    for (const k of new Set([...keys, ...overridden])) {
      const c = item.controls.find((x) => x.key === k);
      const opt = item.schema?.[k]?.query;
      if (c && typeof opt === 'string' && /^[A-Za-z]{1,24}$/.test(opt)) out[opt] = qv(c, values[k]);
    }
  };
  if (folder === m.pages.storm) {
    for (const s of m.storms) add(s, s.group === 'storm-all');
    const ch = chatChoice(looks, m, 'storm');
    if (ch) out.color = ch.ticked.map((id) => m.storms.find((s) => s.id === id)?.color).filter(Boolean).join(',');
  } else if (folder === m.pages.charge) {
    add(m.charge, true);
    const ch = chatChoice(looks, m, 'charge');
    if (ch) out.variants = ch.ticked.map((id) => m.variants.find((v) => v.id === id)?.variant).filter(Boolean).join(',');
  }
  return out;
}

// ---------------------------------------------------------------- runtime
/** The Chat Spotlight runtime's view of the page: read from the store on every card (cached by settings.json's time and
 *  size), so a change plays from the next card, also on air. A failing read never stops the spotlight: the answer is
 *  then "as shipped" (null). opts: { dataDir | readLooks, model?, rng? } */
export function createChatLooks(opts = {}) {
  const read = opts.readLooks ?? createLooksReader(opts.dataDir);
  let model = opts.model ?? null;
  const m = () => (model ??= loadChatEffects());
  const guards = loadGuards();
  const rng = opts.rng ?? mulberry32(opts.seed ?? 20261211);
  let pool = { sig: null, pool: null };
  const safe = (fn, d) => { try { return fn(); } catch { return d; } };
  return {
    /** Builds the model now (at start-up, not on the first live card). */
    warm() { safe(() => m(), null); },
    /** The style for the next card, or null (no choice: the spotlight's own style mode decides). enabled: the style ids
     *  switched on; a random choice keeps to the ticked ones that are switched on (all ticked when none of them is). */
    spotlightStyle(enabled = null) {
      return safe(() => {
        const ch = chatChoice(read(), m(), 'spotlight');
        if (!ch) return null;
        if (ch.mode === 'fixed') return ch.ticked[0];
        const on = Array.isArray(enabled) ? ch.ticked.filter((t) => enabled.includes(t)) : [];
        const ids = on.length ? on : ch.ticked;
        if (ids.length === 1) return ids[0];
        const sig = ids.join(',');
        if (pool.sig !== sig) pool = { sig, pool: createPool({ items: ids.map((id) => ({ id, weight: 1 })), noRepeatLast: 1, rng }) };
        return pool.pool.pick();
      }, null);
    },
    /** A style's changed values for the card ({ enterMs?, exitMs?, holdMs?, keywordSlam?, showHoldBar? }), or null when the
     *  user changed nothing on it. */
    spotlightParams(styleId) {
      return safe(() => {
        const looks = read();
        if (!cleanLooks(looks)[CHAT_CATEGORY]?.[styleId]) return null;
        const it = m().spotlight.find((s) => s.id === styleId);
        if (!it) return null;
        const r = resolveChat(it, looks, guards);
        return r.overridden.length ? Object.fromEntries(r.overridden.map((k) => [k, r.values[k]])) : null;
      }, null);
    },
    /** The page options for a legacy effect page folder ({} when none or on any error). */
    legacyQuery(folder) { return safe(() => legacyQuery(folder, read(), m(), guards), {}); },
  };
}
