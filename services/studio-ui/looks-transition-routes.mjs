// SPDX-License-Identifier: GPL-3.0-or-later
// Settings > Transition looks (D517 L1): routes and the random pick. Model: services/looks/transitions.mjs. POSTs pass the
// studio server's Origin + CSRF checks first. A click acts, also on air (D332); previews never render on air (L0 queue).
//   GET  /ui/api/look-settings/transitions?canvas=h|v
//        -> { available, canvas, choice: {mode, ticked}, current: {id|null, scene: false}, moveLayers, items: [...] }
//   GET  /ui/api/look-settings/transitions/item?canvas=&id=
//        -> { id, name, help, controls, defaults, values, overridden, current, preview, note? }
//   POST /ui/api/look-settings/transitions/item {op: "save", canvas, id, params} | {op: "reset", canvas, id} -> the item as GET
//        The values are the item's look (settings.json looks.transitions.<id>); when the item is the canvas's
//        "Always this one" it is applied to the project at once through the Transitions panel's own route.
//   POST /ui/api/look-settings/transitions/choice {canvas, mode: "fixed", use?: id} | {canvas, mode: "random", ticked: [id]}
//        -> { ok, choice, current }
//   POST /ui/api/look-settings/transitions/preview {canvas, id} -> the preview state (as /ui/api/look-settings/preview)
// Random: on every scene switch of a canvas in random mode, want() picks the next ticked transition (seeded, no repeat
// of the last, never move) and transitionSync plays it; a scene's own transition still wins.
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { ID_RE, REPO, SETTINGS_FILE, cleanLooks, paramProblems, readLooks, writeLooks } from '../looks/overrides.mjs';
import { importedTransitionClips, itemFile } from '../looks/elements.mjs';
import { previewKey } from '../looks/previews.mjs';
import { CANVASES, CATEGORY, choiceKey, choiceOf, defaultsOf, editBodyOf, itemOfTransition, itemsOf, loadData, pickRandom, resolveItem,
  tickedProblems, transitionOf } from '../looks/transitions.mjs';
import { listStingerPresets } from '../project/stinger-presets.mjs';

export const TRANSITION_LOOK_ROUTES = Object.freeze(['/ui/api/look-settings/transitions', '/ui/api/look-settings/transitions/item',
  '/ui/api/look-settings/transitions/choice', '/ui/api/look-settings/transitions/preview']);
const STINGERS = path.join(REPO, 'data', 'transitions', 'stingers');
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const safe = async (fn, d) => { try { return fn ? await fn() : d; } catch { return d; } };
const TYPES_TTL_MS = 60_000;
const KINDS_STALE_MS = 5 * 60_000;

export const TRANSITION_LOOK_TEXT = Object.freeze({
  'bad-params': 'That request was not understood.',
  'unknown-item': 'That transition is not in the list any more.',
  'no-project': 'Transition looks need the transitions feature and a loaded scene project.',
  invalid: 'That value is not allowed.',
  unavailable: 'This copy of the studio engine cannot play that transition.',
  'not-applied': 'The transition could not be applied.',
});

/** opts: { dataDir, info: async () => transitionInfo(), kinds: async () => the engine's kinds only (read only), apply: async (body) => [code, answer], previews (L0 queue),
 *  moveLayersOn: async () => bool, lumaDir: async () => dir|null, now? } */
export function createTransitionLooks(opts) {
  const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
  const err = (res, code, e, extra = {}) => json(res, code, { error: e, text: TRANSITION_LOOK_TEXT[e] ?? TRANSITION_LOOK_TEXT['bad-params'], ...extra });
  const imported = () => importedTransitionClips(opts.dataDir); // cached by the library files' times
  const envOf = (info) => ({ kinds: info.kinds ?? [], stingers: info.stingers ?? [], imported: imported(), wipes: info.wipes ?? [], fadeEasing: !!info.easing });
  const itemList = (env) => itemsOf(env);
  const canvasOf = (v) => (CANVASES.includes(v) ? v : null);

  /** The canvas's project transition and which item it is. */
  function currentOf(info, canvas, items) {
    const t = (info.canvases ?? []).find((c) => c.id === canvas)?.transition ?? { type: 'cut', durationMs: 0 };
    const m = itemOfTransition(t, items);
    return { transition: t, id: m?.id ?? null, values: m?.values ?? {}, mirror: t.mirror === true };
  }
  /** An item's view on a canvas: its look values; the canvas's own values when it is the fixed one in the project. */
  function itemView(info, env, items, canvas, id, looks = readLooks(opts.dataDir)) {
    const item = items.find((x) => x.id === id);
    if (!item) return null;
    const r = resolveItem(item, looks, env);
    const choice = choiceOf(looks, canvas);
    const cur = currentOf(info, canvas, items);
    const isCurrent = choice.mode === 'fixed' && cur.id === id;
    const values = isCurrent ? { ...r.values, ...cur.values } : r.values;
    return { item, view: { id, name: item.name, help: item.help, group: item.group, available: item.available, ...(item.reason ? { reason: item.reason } : {}),
      randomOk: item.randomOk, controls: r.controls, defaults: defaultsOf(item, env), values, overridden: r.overridden, current: isCurrent,
      ...(item.group === 'stinger' ? { note: 'A built-in stinger keeps its own cut point: the picture is fully covered there.' } : {}) } };
  }

  // ---- previews ----
  async function jobOf(env, item, values, canvas) {
    if (item.group === 'stinger') {
      const src = path.join(STINGERS, `${item.stinger}-${canvas}.webm`);
      return existsSync(src) ? { key: previewKey({ category: CATEGORY, id: item.id, kind: 'file', source: `${item.stinger}-${canvas}.webm` }), kind: 'file', name: item.name, source: src } : { none: 'The file is missing.' };
    }
    if (item.group === 'imported') {
      const it = imported().find((x) => x.id === item.element);
      const src = it ? itemFile(opts.dataDir, it) : null;
      return src ? { key: previewKey({ category: CATEGORY, id: item.id, kind: 'file', source: it.file }), kind: 'file', name: item.name, source: src } : { none: 'The file is missing.' };
    }
    const spec = transitionOf(item, values, canvas);
    let lumaFile = null;
    if (spec.type === 'wipe') {
      const dir = await safe(opts.lumaDir, null);
      const f = dir && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(String(spec.pattern)) ? path.join(dir, `${spec.pattern}.png`) : null;
      if (!f || !existsSync(f)) return { none: 'The wipe pictures were not found on this computer, so this preview cannot be drawn. The wipe itself still works.' };
      lumaFile = f;
    }
    return { key: previewKey({ category: CATEGORY, id: item.id, kind: 'transition', source: canvas, params: spec }), kind: 'transition', name: item.name, spec, canvas, lumaFile };
  }
  function previewOut(st) {
    const out = { state: st.state, ...(st.text ? { text: st.text } : {}) };
    if (st.loop) { out.fps = st.loop.fps; out.frames = st.loop.frames.map((f) => `data:image/png;base64,${readFileSync(f).toString('base64')}`); }
    return out;
  }
  async function previewOf(env, item, values, canvas, ask) {
    const j = await jobOf(env, item, values, canvas);
    if (j.none) return { state: 'none', text: j.none };
    const out = previewOut(ask ? opts.previews.request(j) : opts.previews.status(j.key));
    if (item.type === 'move') out.note = 'Move glides the layers that are in both scenes. The test cards have none, so the preview shows a fade.';
    return out;
  }

  // ---- the store ----
  function withValues(looks, item, env, params) {
    const next = structuredClone(cleanLooks(looks));
    const base = defaultsOf(item, env);
    const merged = { ...(next[CATEGORY]?.[item.id]?.params ?? {}), ...params };
    for (const [k, v] of Object.entries(merged)) if (base[k] === v) delete merged[k];
    next[CATEGORY] ??= {};
    if (Object.keys(merged).length) next[CATEGORY][item.id] = { params: merged }; else delete next[CATEGORY][item.id];
    if (!Object.keys(next[CATEGORY]).length) delete next[CATEGORY];
    return next;
  }
  function withChoice(looks, canvas, choice) {
    const next = structuredClone(cleanLooks(looks));
    next[CATEGORY] ??= {};
    next[CATEGORY][choiceKey(canvas)] = { mode: choice.mode, ticked: [...new Set(choice.ticked)] };
    return next;
  }
  async function applyItem(item, values, canvas) {
    const [code, out] = await opts.apply(editBodyOf(item, values, canvas));
    return code === 200 ? null : (out?.error === 'type-unavailable' ? 'unavailable' : 'not-applied');
  }

  async function handle(method, route, body, res, query = null) {
    if (!TRANSITION_LOOK_ROUTES.includes(route)) return false;
    const q = (k) => (query && typeof query.get === 'function' ? query.get(k) ?? '' : '');
    if (method === 'POST' && !isPlain(body)) { err(res, 400, 'bad-params'); return true; }
    if (method !== 'GET' && method !== 'POST') return false;
    const canvas = canvasOf(method === 'GET' ? q('canvas') : body.canvas);
    if (!canvas) { err(res, 400, 'bad-params'); return true; }
    const info = await opts.info();
    if (!info?.available) { err(res, 409, 'no-project'); return true; }
    const env = envOf(info), items = itemList(env);
    const looks = readLooks(opts.dataDir);

    if (method === 'GET' && route === '/ui/api/look-settings/transitions') {
      const cur = currentOf(info, canvas, items);
      json(res, 200, { available: true, canvas, choice: choiceOf(looks, canvas), current: { id: cur.id, mirror: cur.mirror },
        moveLayers: (await safe(opts.moveLayersOn, false)) === true,
        items: items.map((x) => ({ id: x.id, name: x.name, help: x.help, group: x.group, available: x.available, randomOk: x.randomOk, ...(x.reason ? { reason: x.reason } : {}) })) });
      return true;
    }
    if (method === 'GET' && route === '/ui/api/look-settings/transitions/item') {
      const v = ID_RE.test(q('id')) ? itemView(info, env, items, canvas, q('id'), looks) : null;
      if (!v) { err(res, 404, 'unknown-item'); return true; }
      json(res, 200, { ...v.view, preview: await previewOf(env, v.item, v.view.values, canvas, false) });
      return true;
    }
    if (method !== 'POST') return false;

    if (route === '/ui/api/look-settings/transitions/item') {
      const { op, id } = body;
      if (!['save', 'reset'].includes(op) || typeof id !== 'string' || Object.keys(body).some((k) => !['op', 'canvas', 'id', 'params'].includes(k))) { err(res, 400, 'bad-params'); return true; }
      const v = itemView(info, env, items, canvas, id, looks);
      if (!v) { err(res, 404, 'unknown-item'); return true; }
      let next;
      if (op === 'reset') {
        next = structuredClone(cleanLooks(looks));
        if (next[CATEGORY]) { delete next[CATEGORY][id]; if (!Object.keys(next[CATEGORY]).length) delete next[CATEGORY]; }
      } else {
        const problems = paramProblems(v.view.controls, body.params);
        if (problems.length) { err(res, 400, 'invalid', { problems: problems.slice(0, 10) }); return true; }
        next = withValues(looks, v.item, env, body.params);
      }
      // the canvas's "Always this one": applied to the project at once (the project keeps the canvas's own values)
      if (v.view.current) {
        const values = op === 'reset' ? defaultsOf(v.item, env) : { ...v.view.values, ...body.params };
        const bad = await applyItem(v.item, values, canvas);
        if (bad) { err(res, 409, bad); return true; }
      }
      writeLooks(opts.dataDir, next);
      const info2 = v.view.current ? await opts.info() : info;
      const nv = itemView(info2, env, items, canvas, id);
      json(res, 200, { ok: true, ...nv.view, preview: await previewOf(env, nv.item, nv.view.values, canvas, false) });
      return true;
    }
    if (route === '/ui/api/look-settings/transitions/choice') {
      const { mode } = body;
      if (Object.keys(body).some((k) => !['canvas', 'mode', 'use', 'ticked'].includes(k))) { err(res, 400, 'bad-params'); return true; }
      const prev = choiceOf(looks, canvas);
      if (mode === 'fixed') {
        if (body.ticked !== undefined) { err(res, 400, 'bad-params'); return true; }
        if (body.use !== undefined) {
          const item = typeof body.use === 'string' ? items.find((x) => x.id === body.use) : null;
          if (!item) { err(res, 404, 'unknown-item'); return true; }
          if (!item.available) { err(res, 409, 'unavailable'); return true; }
          const bad = await applyItem(item, resolveItem(item, looks, env).values, canvas);
          if (bad) { err(res, 409, bad); return true; }
        }
        writeLooks(opts.dataDir, withChoice(looks, canvas, { mode: 'fixed', ticked: prev.ticked }));
      } else if (mode === 'random') {
        if (body.use !== undefined) { err(res, 400, 'bad-params'); return true; }
        const ticked = body.ticked === undefined ? prev.ticked : body.ticked;
        const problems = tickedProblems(ticked, items);
        if (!problems.length && !ticked.length) problems.push('tick at least one transition');
        if (problems.length) { err(res, 400, 'invalid', { problems: problems.slice(0, 10) }); return true; }
        writeLooks(opts.dataDir, withChoice(looks, canvas, { mode: 'random', ticked }));
        runtime.forget(canvas);
      } else { err(res, 400, 'bad-params'); return true; }
      const info2 = await opts.info();
      json(res, 200, { ok: true, choice: choiceOf(readLooks(opts.dataDir), canvas), current: { id: currentOf(info2, canvas, items).id } });
      return true;
    }
    if (route === '/ui/api/look-settings/transitions/preview') {
      const v = typeof body.id === 'string' ? itemView(info, env, items, canvas, body.id, looks) : null;
      if (!v) { err(res, 404, 'unknown-item'); return true; }
      json(res, 200, await previewOf(env, v.item, v.view.values, canvas, true));
      return true;
    }
    return false;
  }

  // ---- the random pick (transitionSync asks on every status poll; reading is cached by the settings file's time) ----
  const runtime = (() => {
    let seen = { mtimeMs: -1, looks: {} };
    let kinds = null, kindsAt = -Infinity, kindsOkAt = -Infinity, kindsBusy = false;
    const state = {}; // canvas -> { pick: { id, transition }, active, history, refused: Set of item ids }
    const nowOf = opts.now ?? Date.now;
    const looksNow = () => {
      try { const m = statSync(path.join(opts.dataDir, SETTINGS_FILE)).mtimeMs; if (m !== seen.mtimeMs) seen = { mtimeMs: m, looks: readLooks(opts.dataDir) }; }
      catch { seen = { mtimeMs: -1, looks: {} }; }
      return seen.looks;
    };
    // the engine's list (read only: opts.kinds, no project read), at most once a minute, never waited for. A list that
    // could not be read again for KINDS_STALE_MS (an engine restart) is dropped: every type counts again until it is in.
    const refreshKinds = () => {
      if (kindsBusy || nowOf() - kindsAt < TYPES_TTL_MS) return;
      kindsBusy = true;
      Promise.resolve().then(() => (opts.kinds ?? opts.info)())
        .then((i) => { if (i?.available) { kinds = i; kindsOkAt = nowOf(); } else throw new Error('none'); })
        .catch(() => { if (nowOf() - kindsOkAt > KINDS_STALE_MS) kinds = null; })
        .finally(() => { kindsBusy = false; kindsAt = nowOf(); });
    };
    const pickFor = (canvas, st, looks, env) => {
      const ch = choiceOf(looks, canvas);
      const ticked = ch.ticked.filter((id) => !st.refused.has(id));
      if (!ticked.length) return null;
      const l = { ...looks, [CATEGORY]: { ...(looks[CATEGORY] ?? {}), [choiceKey(canvas)]: { mode: 'random', ticked } } };
      return pickRandom({ looks: l, canvas, items: itemsOf(env), env, seed: nowOf() ^ (canvas === 'v' ? 0x9e3779b9 : 0), history: st.history });
    };
    let lastEnv = null;
    const envNow = () => {
      refreshKinds();
      // before the engine's list is in: every type and built-in stinger counts as available (a refused one is dropped)
      const info = kinds ?? { kinds: loadData().easing.kinds.map((k) => ({ ...k, available: true })), stingers: listStingerPresets(), wipes: [] };
      return (lastEnv = { kinds: info.kinds ?? [], stingers: info.stingers ?? [], imported: imported(), wipes: info.wipes ?? [], fadeEasing: !!info.easing });
    };
    return {
      forget(canvas) { delete state[canvas]; },
      /** The transition a random canvas plays now, or null (fixed: the project's). switching: a switch of this canvas is
       *  about to run; a changed active scene (a switch made elsewhere) also picks: the pick made now plays at the next switch. */
      want(canvas, active, switching) {
        const looks = looksNow();
        if (choiceOf(looks, canvas).mode !== 'random') { delete state[canvas]; return null; }
        const env = envNow();
        const st = state[canvas] ??= { pick: null, active, history: [], refused: new Set() };
        if (!st.pick || switching || st.active !== active) {
          const p = pickFor(canvas, st, looks, env);
          if (p) { st.pick = p; st.history = [...st.history, p.id].slice(-4); }
        }
        st.active = active;
        return st.pick?.transition ?? null;
      },
      /** The engine refused the canvas's random pick: that item is left out of this canvas's mix (until the mix is
       *  saved again) and another one is picked now. -> the new transition, or null (none left). */
      refused(canvas) {
        const st = state[canvas];
        if (!st?.pick) return null;
        st.refused.add(st.pick.id);
        st.pick = null;
        const p = pickFor(canvas, st, looksNow(), lastEnv ?? envNow());
        if (p) { st.pick = p; st.history = [...st.history, p.id].slice(-4); }
        return st.pick?.transition ?? null;
      },
    };
  })();

  return { handle, want: runtime.want, refused: runtime.refused, forget: runtime.forget };
}
