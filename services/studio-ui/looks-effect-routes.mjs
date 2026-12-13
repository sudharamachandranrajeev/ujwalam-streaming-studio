// SPDX-License-Identifier: GPL-3.0-or-later
// Settings > Game effect looks and Camera pop looks (D517 L2): routes. Model: services/looks/effects.mjs. POSTs pass the
// studio server's Origin + CSRF checks first. A click acts, also on air (D332): the live effects runtime and the camera pop
// sync read the store on their next cue or status tick. Previews never render on air nor beside the studio's engine (L0
// queue). page: "game-effects" | "camera-pops".
//   GET  /ui/api/look-settings/effects?page=
//        game-effects -> { page, effects: [{id, name, changed, preview}], looks: [{id, name, group: look|set, changed, preview}],
//                          moment: [{id, name}], choices: { looks: {mode, ticked}|null, moment: {mode, ticked}|null } }
//        camera-pops  -> { page, items: [{id, name, help, changed, pickable, preview}], choice: {mode, ticked}|null }
//        preview: the card's preview state only ("ready" = cached: one POST .../preview brings its frames, no render)
//   GET  /ui/api/look-settings/effects/item?page=&id= -> { id, name, group, help?, controls, defaults, values, overridden, preview (state only), note? }
//   POST /ui/api/look-settings/effects/item {op: "save"|"reset", page, id, params?} -> the item as GET. Values are checked
//        against the controls (schema, safe ranges, flash guard): out of range is refused, nothing saved.
//   POST /ui/api/look-settings/effects/choice {page, group: "looks"|"moment"|"pops", mode: "fixed"|"random", ticked: [id]}
//        | {page, group, mode: "switches"} (forget the choice: the on/off switches decide again) -> { ok, choice }
//   POST /ui/api/look-settings/effects/sets {op: "save", name, from: look or set id} | {op: "delete", id} -> { ok, looks, id? }
//   POST /ui/api/look-settings/effects/preview {page, id} -> the preview state, with its frames once ready. Previews are
//        asked for by a click only (never all on page open); an effect is always drawn in one fixed look (the first
//        shipped look, as shipped), so a colour change does not make all 27 effect previews again.
import { readFileSync, statSync } from 'node:fs';
import { CHOICE_MODES, ID_RE, cleanLooks, loadGuards, paramProblems, readLooks, writeLooks } from '../looks/overrides.mjs';
import { CHOICE_LOOKS, CHOICE_MOMENT, FX_CATEGORY, GUARDS_FILE, POP_CATEGORY, POP_PICKABLE, ROLES, campopWithLooks, colourSets, effectDefaults,
  fxChoice, loadCameraPops, loadGameEffects, lookPalette, previewCues, resolveEffect, resolvePop, setIdOf, setNameProblems } from '../looks/effects.mjs';
import { previewKey } from '../looks/previews.mjs';
import { liveFxPreviewQuery } from '../looks/host-render.mjs';

export const EFFECT_LOOK_ROUTES = Object.freeze(['/ui/api/look-settings/effects', '/ui/api/look-settings/effects/item',
  '/ui/api/look-settings/effects/choice', '/ui/api/look-settings/effects/sets', '/ui/api/look-settings/effects/preview']);
export const PAGES = Object.freeze([FX_CATEGORY, POP_CATEGORY]);
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const MAX_TICKED = 64;

export const EFFECT_LOOK_TEXT = Object.freeze({
  'bad-params': 'That request was not understood.',
  'unknown-item': 'That look is not in the list any more.',
  'unknown-page': 'That page is not known.',
  invalid: 'That value is not allowed.',
});

/** opts: { dataDir, previews (L0 queue), registry?, guardsFile? } */
export function createEffectLooks(opts) {
  const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
  const err = (res, code, e, extra = {}) => json(res, code, { error: e, text: EFFECT_LOOK_TEXT[e] ?? EFFECT_LOOK_TEXT['bad-params'], ...extra });
  const guards = loadGuards();
  let fxModel = null, popModel = null, guardJson = { sig: null, j: {} };
  // guards.json read again when it changes (the pop defaults come from it): the pop model is then made again
  const gj = () => {
    const file = opts.guardsFile ?? GUARDS_FILE;
    let sig = null;
    try { const st = statSync(file); sig = `${st.mtimeMs}:${st.size}`; } catch { sig = null; }
    if (sig !== guardJson.sig) { let j = {}; try { j = JSON.parse(readFileSync(file, 'utf8')); } catch { j = {}; } guardJson = { sig, j }; popModel = null; }
    return guardJson.j;
  };
  const fx = () => (fxModel ??= loadGameEffects({ registry: opts.registry ?? null }));
  const pops = () => { const rule = gj().rules?.campop ?? {}; return (popModel ??= loadCameraPops({ registry: opts.registry ?? null, rule })); };
  const guardMs = (name) => gj().effects?.[name]?.durationMs ?? null;

  // ---- items ----
  function fxItem(id, looks) {
    const m = fx();
    return m.effects.find((e) => e.id === id) ?? m.looks.find((l) => l.id === id) ?? (() => {
      const s = colourSets(looks, m).find((x) => x.id === id);
      return s ? { ...s, base: {}, fn: null } : null;
    })();
  }
  const itemOf = (page, id, looks) => (typeof id !== 'string' || !ID_RE.test(id) ? null : page === FX_CATEGORY ? fxItem(id, looks) : pops().items.find((i) => i.id === id) ?? null);
  const resolve = (page, item, looks) => (page === FX_CATEGORY ? resolveEffect(item, looks, fx(), guards) : resolvePop(item, looks, guards));
  const defaultsOf = (page, item) => (page === FX_CATEGORY ? effectDefaults(item) : { ...item.base });
  const changedIds = (page, looks) => Object.keys(cleanLooks(looks)[page] ?? {});

  /** The look every effect preview is drawn in: the first shipped look as shipped (the user's colours have their own cards). */
  function previewLook() {
    const m = fx();
    return (m.looks[0] && lookPalette(m.looks[0].id, {}, m)) ?? { id: 'look', palette: {} };
  }

  // ---- previews ----
  function jobOf(page, item, values, looks) {
    if (page === FX_CATEGORY) {
      const look = item.group === 'effect' ? previewLook() : lookPalette(item.id, looks, fx());
      if (!look) return { none: 'No preview yet.' };
      const { cues, everyMs } = previewCues(item, values, look, guardMs, fx());
      return { key: previewKey({ category: page, id: item.id, kind: 'host-livefx', params: { cues, everyMs } }), kind: 'host-livefx', name: item.name, cues, everyMs };
    }
    if (item.source === 'frame') return { key: previewKey({ category: page, id: item.id, kind: 'host-fx', effect: 'campop' }), kind: 'host-fx', name: item.name, effect: 'campop' };
    const { motion, effects } = campopWithLooks(gj().rules?.campop ?? {}, looks, pops(), guards);
    const mine = item.source === 'motion' ? motion : effects[item.fx];
    return { key: previewKey({ category: page, id: item.id, kind: 'host-campop', effect: item.fx, params: mine ?? {} }), kind: 'host-campop', name: item.name, fx: item.fx, canvas: item.fx === 'takeover' ? 'v' : 'h', effects, motion };
  }
  // frames go out only with the answer to a preview ask; every other answer carries the state alone
  function previewOut(st, frames) {
    const out = { state: st.state, ...(st.text ? { text: st.text } : {}) };
    if (st.loop && frames) { out.fps = st.loop.fps; out.frames = st.loop.frames.map((f) => `data:image/png;base64,${readFileSync(f).toString('base64')}`); }
    return out;
  }
  function previewOf(page, item, values, looks, ask) {
    const j = jobOf(page, item, values, looks);
    if (j.none) return { state: 'none', text: j.none };
    return previewOut(ask ? opts.previews.request({ ...j, slot: `${page}/${item.id}` }) : opts.previews.status(j.key), ask);
  }
  const stateOf = (page, item, looks) => { try { return previewOf(page, item, resolve(page, item, looks).values, looks, false).state; } catch { return 'none'; } };

  function itemView(page, id, looks = readLooks(opts.dataDir)) {
    const item = itemOf(page, id, looks);
    if (!item) return null;
    const r = resolve(page, item, looks);
    const note = item.group === 'set' ? 'A colour set keeps the colours it was saved with. To change it, save a new set and delete this one.'
      : r.controls.some((c) => c.flashGuard) ? 'Flash strength can only go down from the tested value: the 3 flashes a second rule stays kept.' : null;
    return { item, view: { page, id, name: item.name, group: item.group, ...(item.help ? { help: item.help } : {}), controls: item.group === 'set' ? [] : r.controls,
      defaults: defaultsOf(page, item), values: r.values, overridden: r.overridden, ...(note ? { note } : {}) }, values: r.values };
  }

  function pageView(page, looks) {
    const changed = changedIds(page, looks);
    if (page === FX_CATEGORY) {
      const m = fx();
      return { page, effects: m.effects.map((e) => ({ id: e.id, name: e.name, changed: changed.includes(e.id), preview: stateOf(page, e, looks) })),
        looks: [...m.looks.map((l) => ({ id: l.id, name: l.name, group: 'look', changed: changed.includes(l.id), preview: stateOf(page, l, looks) })),
          ...colourSets(looks, m).map((s) => ({ id: s.id, name: s.name, group: 'set', changed: false, preview: stateOf(page, { ...s, base: {}, fn: null }, looks) }))],
        moment: m.moment.map((id) => ({ id, name: m.effects.find((e) => e.id === id)?.name ?? id })),
        choices: { looks: fxChoice(looks, CHOICE_LOOKS), moment: fxChoice(looks, CHOICE_MOMENT) } };
    }
    const ch = cleanLooks(looks)[POP_CATEGORY]?.choice ?? null;
    return { page, items: pops().items.map((i) => ({ id: i.id, name: i.name, help: i.help, changed: changed.includes(i.id), pickable: POP_PICKABLE.includes(i.fx), preview: stateOf(page, i, looks) })),
      choice: ch && ch.ticked.length ? ch : null };
  }

  // ---- store edits ----
  function withValues(looks, page, item, params) {
    const next = structuredClone(cleanLooks(looks));
    const base = defaultsOf(page, item);
    const merged = { ...(next[page]?.[item.id]?.params ?? {}), ...params };
    for (const [k, v] of Object.entries(merged)) if (base[k] === v) delete merged[k];
    next[page] ??= {};
    if (Object.keys(merged).length) next[page][item.id] = { params: merged }; else delete next[page][item.id];
    if (!Object.keys(next[page]).length) delete next[page];
    return next;
  }
  function withoutKey(looks, page, key) {
    const next = structuredClone(cleanLooks(looks));
    if (next[page]) { delete next[page][key]; if (!Object.keys(next[page]).length) delete next[page]; }
    return next;
  }
  const choiceKeyOf = (page, group) => (page === FX_CATEGORY ? (group === 'looks' ? CHOICE_LOOKS : group === 'moment' ? CHOICE_MOMENT : null) : group === 'pops' ? 'choice' : null);
  function knownFor(page, group, looks) {
    if (page === POP_CATEGORY) return pops().items.filter((i) => POP_PICKABLE.includes(i.fx)).map((i) => i.id);
    if (group === 'moment') return fx().moment;
    return [...fx().looks.map((l) => l.id), ...colourSets(looks, fx()).map((s) => s.id)];
  }

  async function handle(method, route, body, res, query = null) {
    if (!EFFECT_LOOK_ROUTES.includes(route)) return false;
    const q = (k) => (query && typeof query.get === 'function' ? query.get(k) ?? '' : '');
    if (method === 'POST' && !isPlain(body)) { err(res, 400, 'bad-params'); return true; }
    if (method !== 'GET' && method !== 'POST') return false;
    const page = method === 'GET' ? q('page') : body.page;
    if (route !== '/ui/api/look-settings/effects/sets' && !PAGES.includes(page)) { err(res, 404, 'unknown-page'); return true; }
    const looks = readLooks(opts.dataDir);

    if (method === 'GET' && route === '/ui/api/look-settings/effects') { json(res, 200, pageView(page, looks)); return true; }
    if (method === 'GET' && route === '/ui/api/look-settings/effects/item') {
      const v = itemView(page, q('id'), looks);
      if (!v) { err(res, 404, 'unknown-item'); return true; }
      json(res, 200, { ...v.view, preview: previewOf(page, v.item, v.values, looks, false) });
      return true;
    }
    if (method !== 'POST') return false;

    if (route === '/ui/api/look-settings/effects/item') {
      const { op, id } = body;
      if (!['save', 'reset'].includes(op) || Object.keys(body).some((k) => !['op', 'page', 'id', 'params'].includes(k))) { err(res, 400, 'bad-params'); return true; }
      const v = itemView(page, id, looks);
      if (!v) { err(res, 404, 'unknown-item'); return true; }
      if (v.item.group === 'set') { err(res, 400, 'invalid', { problems: ['a colour set cannot be changed; save a new one'] }); return true; }
      if (op === 'reset') writeLooks(opts.dataDir, withoutKey(looks, page, id));
      else {
        const problems = paramProblems(v.view.controls, body.params, guards);
        if (problems.length) { err(res, 400, 'invalid', { problems: problems.slice(0, 10) }); return true; }
        writeLooks(opts.dataDir, withValues(looks, page, v.item, body.params));
      }
      const l2 = readLooks(opts.dataDir);
      const nv = itemView(page, id, l2);
      json(res, 200, { ok: true, ...nv.view, preview: previewOf(page, nv.item, nv.values, l2, false) });
      return true;
    }
    if (route === '/ui/api/look-settings/effects/choice') {
      const { group, mode } = body;
      const key = choiceKeyOf(page, group);
      if (!key || Object.keys(body).some((k) => !['page', 'group', 'mode', 'ticked'].includes(k))) { err(res, 400, 'bad-params'); return true; }
      if (mode === 'switches') {
        if (body.ticked !== undefined) { err(res, 400, 'bad-params'); return true; }
        writeLooks(opts.dataDir, withoutKey(looks, page, key));
        json(res, 200, { ok: true, choice: null });
        return true;
      }
      const known = knownFor(page, group, looks);
      const problems = [];
      if (!CHOICE_MODES.includes(mode)) problems.push('mode must be fixed, random or switches');
      if (!Array.isArray(body.ticked) || body.ticked.length > MAX_TICKED) problems.push('ticked must be a short list');
      else {
        for (const t of body.ticked) if (!known.includes(t)) problems.push(`unknown item ${String(t).slice(0, 80)}`);
        if (mode === 'fixed' && body.ticked.length !== 1) problems.push('"Always this one" needs exactly one');
        if (mode === 'random' && body.ticked.length < 1) problems.push('tick at least one');
      }
      if (problems.length) { err(res, 400, 'invalid', { problems: problems.slice(0, 10) }); return true; }
      const next = structuredClone(cleanLooks(looks));
      next[page] ??= {};
      next[page][key] = { mode, ticked: [...new Set(body.ticked)] };
      const saved = writeLooks(opts.dataDir, next);
      json(res, 200, { ok: true, choice: saved[page]?.[key] ?? null });
      return true;
    }
    if (route === '/ui/api/look-settings/effects/sets') {
      const m = fx();
      const sets = colourSets(looks, m);
      if (body.op === 'save' && Object.keys(body).every((k) => ['op', 'name', 'from'].includes(k))) {
        const from = typeof body.from === 'string' ? lookPalette(body.from, looks, m) : null;
        if (!from) { err(res, 404, 'unknown-item'); return true; }
        const problems = setNameProblems(body.name, sets);
        if (problems.length) { err(res, 400, 'invalid', { problems }); return true; }
        const id = setIdOf(body.name.trim(), Object.keys(cleanLooks(looks)[FX_CATEGORY] ?? {}));
        const next = structuredClone(cleanLooks(looks));
        next[FX_CATEGORY] ??= {};
        next[FX_CATEGORY][id] = { params: { name: body.name.trim(), ...Object.fromEntries(ROLES.map((r) => [`palette_${r}`, from.palette[r]])) } };
        writeLooks(opts.dataDir, next);
        json(res, 200, { ok: true, id, ...pageView(FX_CATEGORY, readLooks(opts.dataDir)) });
        return true;
      }
      if (body.op === 'delete' && Object.keys(body).length === 2 && sets.some((s) => s.id === body.id)) {
        let next = withoutKey(looks, FX_CATEGORY, body.id);
        // a deleted set leaves the look choice; an empty choice is forgotten (the switches decide again)
        const ch = next[FX_CATEGORY]?.[CHOICE_LOOKS];
        if (ch) { ch.ticked = ch.ticked.filter((t) => t !== body.id); if (!ch.ticked.length) next = withoutKey(next, FX_CATEGORY, CHOICE_LOOKS); }
        writeLooks(opts.dataDir, next);
        json(res, 200, { ok: true, ...pageView(FX_CATEGORY, readLooks(opts.dataDir)) });
        return true;
      }
      if (body.op === 'delete') { err(res, 404, 'unknown-item'); return true; }
      err(res, 400, 'bad-params');
      return true;
    }
    if (route === '/ui/api/look-settings/effects/preview') {
      const v = typeof body.id === 'string' ? itemView(page, body.id, looks) : null;
      if (!v) { err(res, 404, 'unknown-item'); return true; }
      json(res, 200, previewOf(page, v.item, v.values, looks, true));
      return true;
    }
    return false;
  }
  /** Settings previews while the studio runs (D527): the live effects page with this effect's or look's cues (the user's
   *  saved values, as its preview job), for the browser. id: an item id, or a live effect key (kill-stinger). The kill
   *  stinger is heard here (the headless preview keeps it silent). Camera pops have no page of their own: null. */
  function pageLink(page, id) {
    if (page !== FX_CATEGORY || typeof id !== 'string' || !ID_RE.test(id)) return null;
    const looks = readLooks(opts.dataDir);
    const item = fxItem(id, looks) ?? fx().effects.find((e) => e.key === id);
    if (!item) return null;
    const j = jobOf(page, item, resolve(page, item, looks).values, looks);
    if (j.none || j.kind !== 'host-livefx') return null;
    const cues = j.cues.map((c) => {
      if (c.effect !== 'kill-stinger') return c;
      const { volume: _silent, ...heard } = c;
      return heard;
    });
    return { rel: 'ujwalam-live-fx/index.html', query: liveFxPreviewQuery(cues, 'h', j.everyMs) };
  }
  return { handle, pageLink };
}
