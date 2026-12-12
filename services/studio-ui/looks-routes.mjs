// SPDX-License-Identifier: GPL-3.0-or-later
// Settings > Looks (D517, L0): the shared routes every Looks page uses. POSTs pass the studio server's Origin + CSRF
// checks first. A requested feature: on, no flag. Saving a look applies from the next time it plays (also while live);
// previews and the elements scan never run on air.
//   GET  /ui/api/look-settings                    -> { categories, elementCategories, folder, library: { items, failed }, scan }
//   GET  /ui/api/look-settings/item?category=&id= -> { id, name, controls, defaults, values, overridden, choice, items, preview }
//   POST /ui/api/look-settings/item {op: "save", category, id, params} | {op: "reset", category, id} -> the item as GET
//        params are checked against the function schema (unknown keys, wrong types, out of range, past the flash guard
//        are refused, nothing saved)
//   POST /ui/api/look-settings/choice {category, mode: "fixed"|"random", ticked: [id]} -> { ok, choice }
//   GET  /ui/api/look-settings/preview?category=&id= / POST /ui/api/look-settings/preview {category, id}
//        -> { state: ready|queued|rendering|after-stream|engine-busy|failed|none, text?, note?, fps?, frames?: [data URLs] }
//   GET  /ui/api/look-settings/uses -> D521 imported elements: { entries, triggers, burst, deathRule, ranges }
//   POST /ui/api/look-settings/uses {op: "switch", id, on} | {op: "burst", minViewers} | {op: "death", rule} -> as GET
//   POST /ui/api/look-settings/elements {op: "scan"} | {op: "category", id, category} -> { ok, note?, library }
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { REPO, choiceProblems, itemOf, itemsOf, loadCategories, loadGuards, loadRegistry, paramProblems, readLooks, resolveLook,
  schemaControls, withChoice, withOverride, withoutOverride, writeLooks } from '../looks/overrides.mjs';
import { ELEMENT_CATEGORIES, ITEM_ID, createDropWatch, libraryDir, dropFolder, itemFile, readLibrary, runScan, setCategory } from '../looks/elements.mjs';
import { createPreviewQueue, previewKey } from '../looks/previews.mjs';
import { BURST_RANGE, DEATH_RANGES, loadUses, useEntries, useSettings, withBurst, withDeathRule, withSwitch } from '../looks/element-uses.mjs';

export const LOOKS_ROUTES = Object.freeze(['/ui/api/look-settings', '/ui/api/look-settings/item', '/ui/api/look-settings/choice', '/ui/api/look-settings/preview', '/ui/api/look-settings/elements', '/ui/api/look-settings/uses']);
const FX_TEST_FILE = path.join(REPO, 'data', 'effects', 'fx-test.json');
const STINGERS = path.join(REPO, 'data', 'transitions', 'stingers');
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const ID = /^[a-z0-9][a-z0-9_.-]{0,79}$/;

export const LOOKS_ERROR_TEXT = Object.freeze({
  'bad-params': 'That request was not understood.',
  'unknown-item': 'That look is not in the list any more.',
  'unknown-category': 'That page is not known.',
  invalid: 'That value is not allowed.',
  'on-air': 'Importing runs off air only (no stream and no recording). It starts after the stream.',
  busy: 'An import is already running.',
  'no-python': 'The clip maker is missing, so elements cannot be imported. Run Ujwalam setup and choose Repair.',
});

/** opts: { dataDir, profileFile?, isOnAir: async () => bool, engineBusy?: async () => bool, scanLivePollMs?, tasks?, python?: () => exe|null, previews?, registry?, scan? } */
export function createLooksRoutes(opts) {
  const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
  const err = (res, code, e, extra = {}) => json(res, code, { error: e, text: LOOKS_ERROR_TEXT[e] ?? LOOKS_ERROR_TEXT['bad-params'], ...extra });
  const cats = loadCategories();
  const guards = loadGuards();
  let reg = opts.registry ?? null;
  const registry = () => (reg ??= loadRegistry());
  let fxPages = null;
  const hostFxPages = () => { try { fxPages ??= new Set(Object.keys(JSON.parse(readFileSync(FX_TEST_FILE, 'utf8')).pages ?? {})); } catch { fxPages = new Set(); } return fxPages; };
  const previews = opts.previews ?? createPreviewQueue({ dataDir: opts.dataDir, isOnAir: opts.isOnAir, engineBusy: opts.engineBusy, tasks: opts.tasks ?? null });
  const profile = () => { try { return opts.profileFile && existsSync(opts.profileFile) ? JSON.parse(readFileSync(opts.profileFile, 'utf8')) : null; } catch { return null; } };
  const scanState = { state: 'idle', note: null };

  const catOf = (id) => cats.categories.find((c) => c.id === id) ?? null;
  const libItem = (id) => readLibrary(opts.dataDir).items.find((x) => x.id === id) ?? null;

  /** The preview job of an item, or { none: text } when this part has no renderer for it yet. */
  function jobOf(category, id, params) {
    if (category === 'imported') {
      const it = libItem(id);
      if (!it) return null;
      if (it.kind === 'audio') return { none: 'Music has no picture.' };
      const src = itemFile(opts.dataDir, it);
      return src ? { key: previewKey({ category, id, kind: 'file', source: it.file }), kind: 'file', name: it.name, source: src } : { none: 'The file is missing.' };
    }
    const item = itemOf(registry(), cats, category, id);
    if (!item) return null;
    const sid = item.preset.params?.stingerId;
    if (typeof sid === 'string' && ID.test(sid) && existsSync(path.join(STINGERS, `${sid}-h.webm`))) {
      return { key: previewKey({ category, id, kind: 'file', source: `${sid}-h.webm`, params }), kind: 'file', name: item.name, source: path.join(STINGERS, `${sid}-h.webm`) };
    }
    // the host draws the look as it ships (L2 passes the user's changes in), so the key holds no params and the card says so
    if (hostFxPages().has(id)) return { key: previewKey({ category, id, kind: 'host-fx', effect: id }), kind: 'host-fx', name: item.name, effect: id, shipped: true };
    return { none: 'The preview for this look comes in a later update.' };
  }
  function previewOut(st) {
    const out = { state: st.state, ...(st.text ? { text: st.text } : {}) };
    if (st.loop) {
      out.fps = st.loop.fps;
      out.frames = st.loop.frames.map((f) => `data:image/png;base64,${readFileSync(f).toString('base64')}`);
    }
    return out;
  }
  function previewOf(category, id, ask) {
    const looks = readLooks(opts.dataDir);
    const item = category === 'imported' ? null : itemOf(registry(), cats, category, id);
    const r = item ? resolveLook({ item, looks, guards }) : { params: {}, overridden: [] };
    const j = jobOf(category, id, r.params);
    if (!j) return null;
    if (j.none) return { state: 'none', text: j.none };
    const out = previewOut(ask ? previews.request(j) : previews.status(j.key));
    if (j.shipped && r.overridden.length) out.note = 'The preview shows the look as it ships. Your changes show when it plays.';
    return out;
  }

  function itemView(category, id) {
    const item = itemOf(registry(), cats, category, id);
    if (!item) return null;
    const looks = readLooks(opts.dataDir);
    const r = resolveLook({ item, looks, guards });
    const controls = schemaControls(item.fn);
    return { category, id, name: item.name, controls, defaults: item.preset.params ?? {}, values: r.params, overridden: r.overridden,
      choice: looks[category]?.choice ?? null, preview: previewOf(category, id, false) };
  }

  // D521: what each imported element is used for, its switch, the chat triggers, burst size and death rule numbers.
  // Names only (chat text never reaches here); the face clips are listed for the user's own studio only.
  let usesData = null;
  const usesOf = () => (usesData ??= loadUses());
  function usesView() {
    const u = usesOf();
    const looks = readLooks(opts.dataDir);
    const st = useSettings(looks, u);
    return { entries: useEntries(u, readLibrary(opts.dataDir).items, looks).map(({ file, ...e }) => ({ ...e, label: u.uses[e.use]?.label ?? e.use })),
      uses: Object.entries(u.uses).map(([id, x]) => ({ id, label: x.label, help: x.help ?? '', fullScreen: x.fullScreen === true })),
      modes: (u.modes ?? []).map((m) => m.mode),
      triggers: (u.chatTriggers?.rules ?? []).filter((t) => t.approved === true).map((t) => ({ id: t.id, label: t.label, on: t.enabled === true && !st.off.has(t.id) })),
      burst: st.minViewers, deathRule: { streakMin: st.deathRule.streakMin, quickDeaths: st.deathRule.quickDeaths, quickWithinSec: st.deathRule.quickWithinSec },
      ranges: { burst: BURST_RANGE, ...DEATH_RANGES } };
  }

  const onAir = async () => { try { return (await opts.isOnAir()) !== false; } catch { return true; } }; // unknown = on air
  /** One import at a time, off air only. The state is "running" before the on-air check is awaited, so two quick
   *  clicks start one importer. While it runs, on air is asked every scanLivePollMs: a stream or recording that starts
   *  stops the importer at once (the next import resumes from library.json). runScan also stops it when no progress
   *  comes for a long time or the whole import runs too long. */
  async function startScan() {
    if (scanState.state === 'running') return { ok: false, error: 'busy' };
    scanState.state = 'running'; scanState.note = null;
    const refuse = (error) => { scanState.state = 'idle'; return { ok: false, error }; };
    if (await onAir()) return refuse('on-air');
    const py = opts.python?.() ?? null;
    if (!py && !opts.scan) return refuse('no-python');
    const task = opts.tasks?.start({ title: 'Importing elements', kind: 'import', total: null, stage: null });
    const folder = dropFolder(profile(), opts.dataDir);
    const run = opts.scan ?? runScan;
    const stop = new AbortController();
    let wentLive = false;
    const poll = setInterval(async () => { if (!stop.signal.aborted && await onAir()) { wentLive = true; stop.abort(); } }, opts.scanLivePollMs ?? 5000);
    const end = (note, ok) => { clearInterval(poll); scanState.state = 'idle'; scanState.note = note; if (ok) task?.done(note); else task?.fail(note); watch?.ended(ok); };
    Promise.resolve(run({ dataDir: opts.dataDir, folder, python: py, signal: stop.signal, onProgress: (p) => task?.update({ done: p.done, total: p.total }) }))
      .then((r) => end(r.ok ? `${r.added} new, ${r.failed} could not be read.`
        : wentLive || r.code === 'stopped' ? 'The import paused for the stream. Click Import new files after it to go on.'
          : r.code === 'timeout' ? 'The import took too long and was stopped. Click Import new files to go on.'
            : r.code === 'no-folder' ? 'The elements folder does not exist yet.' : 'The import stopped with an error.', r.ok),
      () => end('The import stopped with an error.', false));
    return { ok: true, note: `Importing from ${folder}` };
  }

  async function handle(method, route, body, res, query = null) {
    if (!LOOKS_ROUTES.includes(route)) return false;
    const q = (k) => (query && typeof query.get === 'function' ? query.get(k) ?? '' : '');
    if (method === 'GET' && route === '/ui/api/look-settings') {
      json(res, 200, { categories: cats.categories.map((c) => ({ id: c.id, title: c.title, built: c.built === true, part: c.part, words: c.words })),
        elementCategories: cats.elementCategories, folder: dropFolder(profile(), opts.dataDir), library: readLibrary(opts.dataDir), scan: { ...scanState } });
      return true;
    }
    if (method === 'GET' && route === '/ui/api/look-settings/uses') { json(res, 200, usesView()); return true; }
    if (method === 'GET' && route === '/ui/api/look-settings/item') {
      const cat = q('category'), id = q('id');
      if (!catOf(cat)) { err(res, 404, 'unknown-category'); return true; }
      const v = itemView(cat, id);
      if (!v) { err(res, 404, 'unknown-item'); return true; }
      json(res, 200, { ...v, items: itemsOf(registry(), cats, cat) });
      return true;
    }
    if (method === 'GET' && route === '/ui/api/look-settings/preview') {
      if (!catOf(q('category'))) { err(res, 404, 'unknown-category'); return true; }
      const p = previewOf(q('category'), q('id'), false);
      if (!p) { err(res, 404, 'unknown-item'); return true; }
      json(res, 200, p);
      return true;
    }
    if (method !== 'POST' || !isPlain(body)) { if (method === 'POST') err(res, 400, 'bad-params'); else return false; return true; }

    if (route === '/ui/api/look-settings/item') {
      const { op, category, id } = body;
      if (!['save', 'reset'].includes(op) || typeof category !== 'string' || typeof id !== 'string') { err(res, 400, 'bad-params'); return true; }
      if (Object.keys(body).some((k) => !['op', 'category', 'id', 'params'].includes(k))) { err(res, 400, 'bad-params'); return true; }
      if (!catOf(category)) { err(res, 404, 'unknown-category'); return true; }
      const item = itemOf(registry(), cats, category, id);
      if (!item) { err(res, 404, 'unknown-item'); return true; }
      const looks = readLooks(opts.dataDir);
      if (op === 'reset') writeLooks(opts.dataDir, withoutOverride(looks, category, id));
      else {
        const problems = paramProblems(schemaControls(item.fn), body.params, guards);
        if (problems.length) { err(res, 400, 'invalid', { problems: problems.slice(0, 10) }); return true; }
        writeLooks(opts.dataDir, withOverride(looks, item, body.params));
      }
      json(res, 200, { ok: true, ...itemView(category, id) });
      return true;
    }
    if (route === '/ui/api/look-settings/choice') {
      const { category } = body;
      if (!catOf(category) || Object.keys(body).some((k) => !['category', 'mode', 'ticked'].includes(k))) { err(res, 400, 'bad-params'); return true; }
      const known = category === 'imported' ? readLibrary(opts.dataDir).items.map((x) => x.id) : itemsOf(registry(), cats, category).map((x) => x.id);
      const problems = choiceProblems({ mode: body.mode, ticked: body.ticked }, known);
      if (problems.length) { err(res, 400, 'invalid', { problems: problems.slice(0, 10) }); return true; }
      const next = writeLooks(opts.dataDir, withChoice(readLooks(opts.dataDir), category, { mode: body.mode, ticked: body.ticked }));
      json(res, 200, { ok: true, choice: next[category].choice });
      return true;
    }
    if (route === '/ui/api/look-settings/preview') {
      if (typeof body.category !== 'string' || typeof body.id !== 'string') { err(res, 400, 'bad-params'); return true; }
      if (!catOf(body.category)) { err(res, 404, 'unknown-category'); return true; }
      const p = previewOf(body.category, body.id, true);
      if (!p) { err(res, 404, 'unknown-item'); return true; }
      json(res, 200, p);
      return true;
    }
    if (route === '/ui/api/look-settings/uses') {
      const u = usesOf();
      const looks = readLooks(opts.dataDir);
      const keys = Object.keys(body).sort().join(',');
      let next = null;
      if (body.op === 'switch' && keys === 'id,on,op' && typeof body.on === 'boolean' && typeof body.id === 'string'
        && (readLibrary(opts.dataDir).items.some((x) => x.id === body.id) || (u.chatTriggers?.rules ?? []).some((t) => t.id === body.id))) next = withSwitch(looks, body.id, body.on);
      else if (body.op === 'burst' && keys === 'minViewers,op') next = withBurst(looks, u, body.minViewers);
      else if (body.op === 'death' && keys === 'op,rule') next = withDeathRule(looks, u, body.rule);
      if (!next) { err(res, 400, 'invalid'); return true; }
      writeLooks(opts.dataDir, next);
      json(res, 200, { ok: true, ...usesView() });
      return true;
    }
    if (route === '/ui/api/look-settings/elements') {
      if (body.op === 'scan' && Object.keys(body).length === 1) {
        const r = await startScan();
        if (!r.ok) { err(res, 409, r.error, { library: readLibrary(opts.dataDir) }); return true; }
        json(res, 200, { ok: true, note: r.note, library: readLibrary(opts.dataDir), scan: { ...scanState } });
        return true;
      }
      if (body.op === 'category' && ITEM_ID.test(String(body.id)) && ELEMENT_CATEGORIES.includes(body.category) && Object.keys(body).length === 3) {
        if (!setCategory(opts.dataDir, body.id, body.category)) { err(res, 404, 'unknown-item'); return true; }
        json(res, 200, { ok: true, library: readLibrary(opts.dataDir) });
        return true;
      }
      err(res, 400, 'bad-params');
      return true;
    }
    return false;
  }
  // elements pack 2 ("more will be uploaded soon"): new drop-folder files are imported on their own, off air, through
  // the same one-job path as the click. opts.autoScanMs: 0 turns it off (tests); default every minute. The folder's
  // fingerprint is kept beside the library only after a clean run (D521 review), so a stopped import is retried.
  const sigFile = path.join(libraryDir(opts.dataDir), 'drop-signature.json');
  const store = { read: () => { try { const v = JSON.parse(readFileSync(sigFile, 'utf8')).signature; return typeof v === 'string' ? v : null; } catch { return null; } },
    write: (v) => { mkdirSync(path.dirname(sigFile), { recursive: true }); writeFileSync(sigFile, JSON.stringify({ signature: v })); } };
  const watch = opts.autoScanMs === 0 ? null : createDropWatch({ folder: () => dropFolder(profile(), opts.dataDir), startScan, isOnAir: onAir, store, everyMs: opts.autoScanMs });
  return { handle, previews, scanState, watch };
}
