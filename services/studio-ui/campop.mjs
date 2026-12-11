// SPDX-License-Identifier: GPL-3.0-or-later
// Camera pops (D487): keeps the host's camera pop equal to what the switches and the project want, and runs
// "Set from my voice". The host moves the camera layer (app/host/src/studio_campop.cpp); the overlay child decides when
// (services/overlay-server/campop-rule.mjs). Nothing here writes the project file.
//
// Which layer is the camera (data, never a name in code):
//   1. the layer the user picked in Settings > Camera ("Camera layer"), saved per project in
//      <dataDir>/campop.json projects[<project id>].layers; else
//   2. every layer a scene preset marked: a layer whose origin is { importer: 'preset', id: '<preset>/<key>' } where
//      registry/presets/<preset>.json has params.rules [{ type: 'campop', target: { layerKey: <key> } }] (the
//      built-in H and V scenes mark their facecam this way).
// No such layer: the pop has nothing to move and the status says so.
//
// Sync (every status tick, like the transitions): the wanted state is { on, alwaysVisible, layers, motion, info } with
//   on            flag campop (Settings > Camera), alwaysVisible flag campop-always-visible
//   motion        data/effects/guards.json rules.campop.motion (the legacy steps)
//   fx            D491: { enabled: the pop effects switched on (flags campop-fx-<name>), weights, punch, flip, neon, ... }
//                 from guards.json rules.campop.effects (numbers only; neon.color as 0xRRGGBB). None on: the host grows.
//                 The spotlight's dimLayers, the takeover's underLayers and the freeze-zoom's layers (D491 d) are the
//                 game layers (gameLayers below)
//   info          for the overlay child: spikeLevel (the user's voice level, else null = guards.json) and the camera
//                 rectangle per canvas (its project placement) for the Cam-Pop Frame page
// and a key over all of it; host.status campop.key different -> campop.set. A host restart (key "") is set again.
// Off is sent bare ({on:false}); "camera always visible" too ({on, alwaysVisible:true}, D491 c): nothing else in the
// call can make the host refuse them.
// D491: on also needs a decider. host.status campop.decider false (the overlay child is not running, or it cannot read
// the switches) sends on: false, so the camera stays on screen: on 2026-12-05 the installed app hid the camera for a
// whole stream while nothing could pop it in. A host without the field (older) counts as able.
//
// "Set from my voice" (POST /ui/api/campop/voice): reads the host's mic levels (the same meter the voice trigger reads,
// numbers only, no audio) for rules.campop.calibrate.sampleMs while the user talks, and saves
// spikeLevel = fraction x the percentile-th level, clamped to minLevel..maxLevel (UNVERIFIED default: 0.5 x the 75th
// percentile), per project.

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_GUARDS_FILE, loadGuardConfig } from '../overlay-server/index.mjs';
import { campopEnabled, campopWithLooks, createLooksReader, loadCameraPops } from '../looks/effects.mjs';

export const CAMPOP_FILE = 'campop.json';
export const CAMPOP_ROUTES = Object.freeze(['/ui/api/campop', '/ui/api/campop/voice', '/ui/api/campop/layer', '/ui/api/campop/game']);
export const FLAG = 'campop';
export const ALWAYS_FLAG = 'campop-always-visible';
// flag campop-fx-<name> each (D491). spotlight and takeover are not in the random pick: the big-moment trigger (a chat
// message or a kill chain, at most once per cooldown; services/overlay-server/campop-rule.mjs) adds them to a pop.
// freeze (D491 d) neither: a saved kill chain adds it.
export const FX_NAMES = Object.freeze(['grow', 'punch', 'flip', 'neon', 'bounce', 'squash', 'slide', 'spotlight', 'rim', 'tilt', 'takeover', 'freeze']);
const numbersOf = (o, keys) => Object.fromEntries(keys.filter((k) => typeof o?.[k] === 'number' && Number.isFinite(o[k])).map((k) => [k, o[k]]));

/** D491: the fx part of campop.set from the switches and guards.json rules.campop.effects (numbers only).
 *  extra: { audioSource: the mic's project audio source id (voice bounce, rim), dimLayers: the game layer ids (spotlight
 *  dims them; the takeover may cover them) }. */
export function camPopFx(effects, isOn, extra = {}) {
  const e = isPlain(effects) ? effects : {};
  const fx = { enabled: FX_NAMES.filter((n) => isOn(`campop-fx-${n}`)) };
  if (isPlain(e.weights)) fx.weights = numbersOf(e.weights, FX_NAMES);
  fx.punch = numbersOf(e.punch, ['inMs', 'outMs', 'overshoot', 'peakAt', 'shakePct', 'shakeMs', 'shakeHz']);
  fx.flip = numbersOf(e.flip, ['inMs', 'outMs', 'edge', 'swingDeg', 'swingMs', 'decayMs']);
  fx.neon = numbersOf(e.neon, ['rimPct', 'glowPct']);
  if (typeof e.neon?.color === 'string' && /^#[0-9a-f]{6}$/i.test(e.neon.color)) fx.neon.color = parseInt(e.neon.color.slice(1), 16);
  fx.bounce = numbersOf(e.bounce, ['maxPct', 'liftPct', 'floor', 'ceil', 'attackMs', 'releaseMs']);
  if (typeof extra.audioSource === 'string' && LAYER_ID.test(extra.audioSource)) fx.bounce.audioSource = extra.audioSource;
  fx.squash = numbersOf(e.squash, ['inMs', 'outMs', 'wobbleMs', 'amount']);
  fx.slide = numbersOf(e.slide, ['inMs', 'outMs', 'maxGapPct']);
  const games = (Array.isArray(extra.dimLayers) ? extra.dimLayers : []).filter((id) => typeof id === 'string' && LAYER_ID.test(id)).slice(0, 16);
  fx.spotlight = { ...numbersOf(e.spotlight, ['dim', 'inMs', 'outMs', 'cooldownMs']), dimLayers: games };
  fx.rim = numbersOf(e.rim, ['min', 'attackMs', 'releaseMs']);
  fx.tilt = numbersOf(e.tilt, ['inMs', 'outMs', 'yawDeg', 'pitchDeg', 'swayDeg', 'swayMs', 'sheen', 'sheenMs', 'sheenEveryMs']);
  fx.takeover = { ...numbersOf(e.takeover, ['maxPct', 'inMs', 'outMs', 'holdMs', 'cooldownMs']), underLayers: games };
  fx.freeze = { ...numbersOf(e.freeze, ['zoom', 'centerX', 'centerY', 'inMs', 'outMs', 'holdMs', 'cooldownMs']), layers: games };
  return fx;
}

/** D491 b/c: the game layers (the spotlight dims them; the takeover may cover them; D491 d: the freeze-zoom freezes
 *  them), never a camera target. D491 c review fix: only a known game, never "any other video device" (that dimmed
 *  second cameras):
 *    1. the layer the user picked as the game in Settings > Camera (picked: a capture or duplicate layer id that is not
 *       the camera now; D491 d review fix: a pick that has become the camera falls back to 2), else
 *    2. capture layers on the game device (the device bound to the game-capture role, else every capture card), and
 *       layers a scene preset placed as its game (origin preset id '<preset>/game');
 *  plus the duplicates of those. None known: [] (the spotlight dims nothing; Settings > Camera says so). Overlays, alerts
 *  and text are other layer types and are never in the list. */
export function gameLayers(doc, cameraIds = [], picked = null) {
  if (!isPlain(doc) || !Array.isArray(doc.scenes)) return [];
  const devs = Array.isArray(doc.devices) ? doc.devices : [];
  const all = doc.scenes.flatMap((s) => (Array.isArray(s?.layers) ? s.layers : []));
  const ids = new Set();
  if (gamePick(doc, cameraIds, picked) === 'picked') ids.add(picked);
  else {
    const byRole = devs.filter((d) => d?.origin?.id === 'role/game-capture').map((d) => d.id);
    const gameDevs = new Set(byRole.length ? byRole : devs.filter((d) => d?.kind === 'capture-card').map((d) => d.id));
    const presetGame = (l) => l?.origin?.importer === 'preset' && typeof l.origin.id === 'string' && l.origin.id.endsWith('/game');
    for (const l of all) if (CAMERA_TYPES.includes(l?.type) && ((l.type === 'capture' && gameDevs.has(l.source?.device)) || presetGame(l))) ids.add(l.id);
  }
  for (const id of cameraIds) ids.delete(id); // a layer picked as the camera is never the game (nor its duplicates)
  for (let grew = true; grew;) { // duplicates of a game layer (and of those)
    grew = false;
    for (const l of all) if (l?.type === 'duplicate' && ids.has(l.source?.layer) && !ids.has(l.id)) { ids.add(l.id); grew = true; }
  }
  return [...ids].filter((id) => LAYER_ID.test(id ?? '') && !cameraIds.includes(id)).slice(0, 16);
}
/** D491 d (L7): what became of the user's game layer pick: 'none' (no pick), 'picked' (in use), 'camera' (it is the
 *  camera now: the known game layers are used) or 'missing' (no such capture or duplicate layer now: the same). */
export function gamePick(doc, cameraIds = [], picked = null) {
  if (typeof picked !== 'string') return 'none';
  const all = isPlain(doc) && Array.isArray(doc.scenes) ? doc.scenes.flatMap((s) => (Array.isArray(s?.layers) ? s.layers : [])) : [];
  if (!all.some((l) => l?.id === picked && CAMERA_TYPES.includes(l.type))) return 'missing';
  return cameraIds.includes(picked) ? 'camera' : 'picked';
}
export const DEFAULT_PRESETS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'registry', 'presets');
const PRESET_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const LAYER_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const CAMERA_TYPES = ['capture', 'duplicate'];
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const round = (x, n = 1) => Math.round(x * 10 ** n) / 10 ** n;

/** registry preset id -> the layer keys its campop rules target (cached per process; presets ship with the app). */
export function presetCamPopKeys(presetsDir = DEFAULT_PRESETS_DIR) {
  const cache = new Map();
  return (id) => {
    if (!PRESET_ID.test(id)) return [];
    if (!cache.has(id)) {
      let keys = [];
      try {
        const p = JSON.parse(readFileSync(path.join(presetsDir, `${id}.json`), 'utf8'));
        keys = (Array.isArray(p?.params?.rules) ? p.params.rules : []).filter((r) => r?.type === 'campop' && typeof r.target?.layerKey === 'string').map((r) => r.target.layerKey);
      } catch { keys = []; }
      cache.set(id, keys);
    }
    return cache.get(id);
  };
}

/** Project doc -> { layers: [ids], rects: { h|v: [x, y, w, h] }, canvases: { h|v: [w, h] }, from: 'choice'|'preset'|'none' }.
 *  choice: the user's picked layer ids (only those that exist in the project). */
export function camPopTargets(doc, keysOf, choice = null) {
  const out = { layers: [], rects: {}, canvases: {}, from: 'none' };
  if (!isPlain(doc) || !Array.isArray(doc.scenes)) return out;
  for (const c of Array.isArray(doc.canvases) ? doc.canvases : []) {
    if ((c?.id === 'h' || c?.id === 'v') && Number.isFinite(c.width) && Number.isFinite(c.height)) out.canvases[c.id] = [Math.round(c.width), Math.round(c.height)];
  }
  const all = doc.scenes.flatMap((s) => (Array.isArray(s?.layers) ? s.layers : []));
  const exists = new Set(all.map((l) => l?.id));
  const picked = Array.isArray(choice) ? choice.filter((id) => typeof id === 'string' && exists.has(id)) : [];
  if (picked.length) { out.layers = [...new Set(picked)]; out.from = 'choice'; } else {
    for (const l of all) {
      if (l?.origin?.importer !== 'preset' || typeof l.origin.id !== 'string') continue;
      const cut = l.origin.id.lastIndexOf('/');
      if (cut <= 0) continue;
      if (keysOf(l.origin.id.slice(0, cut)).includes(l.origin.id.slice(cut + 1)) && LAYER_ID.test(l.id ?? '') && !out.layers.includes(l.id)) out.layers.push(l.id);
    }
    if (out.layers.length) out.from = 'preset';
  }
  for (const l of all) {
    if (!out.layers.includes(l.id) || !isPlain(l.placements)) continue;
    for (const cv of ['h', 'v']) {
      const p = l.placements[cv];
      if (out.rects[cv] || !isPlain(p) || ![p.x, p.y, p.width, p.height].every(Number.isFinite) || p.width <= 0 || p.height <= 0) continue;
      out.rects[cv] = [round(p.x), round(p.y), round(p.width), round(p.height)];
    }
  }
  return out;
}

/** The camera layer choices for Settings: capture and duplicate layers, by name, one row per layer id. */
export function cameraChoices(doc) {
  if (!isPlain(doc) || !Array.isArray(doc.scenes)) return [];
  const rows = [];
  for (const s of doc.scenes) for (const l of Array.isArray(s?.layers) ? s.layers : []) {
    if (CAMERA_TYPES.includes(l?.type) && LAYER_ID.test(l.id ?? '') && !rows.some((r) => r.id === l.id)) rows.push({ id: l.id, name: String(l.name ?? l.id).slice(0, 60), scene: String(s.name ?? s.id).slice(0, 60) });
  }
  return rows;
}

/** Mic levels (0..1) read while the user talked -> the voice threshold, or { error } when nothing usable was heard. */
export function levelsToThreshold(levels, cal) {
  const xs = (Array.isArray(levels) ? levels : []).filter((x) => typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= 1).sort((a, b) => a - b);
  const need = Math.floor(cal.sampleMs / 50 / 2); // at least half of the samples the pump should have read
  if (xs.length < need) return { error: 'too-few-samples', samples: xs.length };
  const at = xs[Math.min(xs.length - 1, Math.floor((cal.percentile / 100) * xs.length))];
  if (!(at >= cal.minLevel)) return { error: 'too-quiet', samples: xs.length, level: round(at, 4) };
  const spikeLevel = round(Math.min(cal.maxLevel, Math.max(cal.minLevel, cal.fraction * at)), 4);
  return { spikeLevel, level: round(at, 4), samples: xs.length };
}

export function readCamPopFile(dataDir) {
  try {
    const j = JSON.parse(readFileSync(path.join(dataDir, CAMPOP_FILE), 'utf8'));
    return isPlain(j) && isPlain(j.projects) ? j : { version: 1, projects: {} };
  } catch { return { version: 1, projects: {} }; }
}

function writeCamPopFile(dataDir, j) {
  mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, CAMPOP_FILE);
  writeFileSync(`${file}.tmp`, `${JSON.stringify(j, null, 2)}\n`);
  renameSync(`${file}.tmp`, file);
}

/** opts: { host: { call(method, params) }, flags?: { isOn(id) }, dataDir?, projectFile: () => string|null, json,
 *  guardsFile?, presetsDir?, sleep?, now?, looks?: false | () => looks (D517 L2: Settings > Camera pop looks; default the
 *  data folder's settings.json, read when it changes; the next status tick sends the new values, also on air) } */
export function createCamPop(opts) {
  const { json } = opts;
  const keysOf = presetCamPopKeys(opts.presetsDir);
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const flagOn = (id) => { try { return opts.flags?.isOn(id) === true; } catch { return false; } };
  let guards = { mtimeMs: -1, rule: null };
  let proj = { file: null, mtimeMs: -1, doc: null };
  let side = { mtimeMs: -1, value: { version: 1, projects: {} } };
  let calibrating = false;
  let lastSet = { key: null, error: null };
  let decider = null; // host.status campop.decider: true | false | null (not known yet, or an older host)
  // D517 L2: the user's pop values and choice (Settings > Camera pop looks) over guards.json rules.campop
  const readUserLooks = opts.looks === false ? null : opts.looks ?? (typeof opts.dataDir === 'string' ? createLooksReader(opts.dataDir) : null);
  let popModel = null, popRule = null; // the page's model, made again when guards.json's rule changes (rule() re-reads it on a new mtime)
  function withUserLooks(r) {
    if (!readUserLooks || !r) return r;
    try {
      const looks = readUserLooks();
      if (!looks?.['camera-pops']) return r;
      if (!popModel || popRule !== r) { popModel = loadCameraPops({ rule: r }); popRule = r; }
      const { motion, effects } = campopWithLooks(r, looks, popModel);
      return { ...r, motion, effects, userLooks: looks };
    } catch { return r; } // a broken look never stops the pops: the shipped values play
  }

  function rule() {
    const file = opts.guardsFile ?? DEFAULT_GUARDS_FILE;
    try {
      const m = statSync(file).mtimeMs;
      if (m !== guards.mtimeMs) guards = { mtimeMs: m, rule: loadGuardConfig(file).rules?.campop ?? null };
    } catch { /* keep the last good one */ }
    return guards.rule;
  }
  function project() {
    const file = opts.projectFile?.() ?? null;
    if (typeof file !== 'string') return null;
    try {
      const m = statSync(file).mtimeMs;
      if (file !== proj.file || m !== proj.mtimeMs) proj = { file, mtimeMs: m, doc: JSON.parse(readFileSync(file, 'utf8')) };
    } catch { /* unreadable: keep the last value */ }
    return proj.file === file ? proj.doc : null;
  }
  function sidecar() {
    if (typeof opts.dataDir !== 'string') return side.value;
    const file = path.join(opts.dataDir, CAMPOP_FILE);
    try {
      const m = existsSync(file) ? statSync(file).mtimeMs : 0;
      if (m !== side.mtimeMs) side = { mtimeMs: m, value: readCamPopFile(opts.dataDir) };
    } catch { /* keep */ }
    return side.value;
  }
  const mine = (doc) => (typeof doc?.id === 'string' && isPlain(sidecar().projects[doc.id]) ? sidecar().projects[doc.id] : {});

  function want() {
    const r = withUserLooks(rule());
    const doc = project();
    const per = mine(doc);
    const t = camPopTargets(doc, keysOf, per.layers);
    const m = r?.motion ?? {};
    const motion = { fromScale: m.fromScale ?? 0.72, steps: m.steps ?? 6, inMs: m.inMs ?? 360, outMs: m.outMs ?? 300, anchor: 'centre' };
    const spikeLevel = typeof per.spikeLevel === 'number' && per.spikeLevel > 0 && per.spikeLevel <= 1 ? per.spikeLevel : null;
    const fx = camPopFx(r?.effects, flagOn, { audioSource: r?.voice?.audioSource?.id, dimLayers: gameLayers(doc, t.layers, per.game) });
    if (r?.userLooks && popModel) { try { fx.enabled = campopEnabled(fx.enabled, r.userLooks, popModel); } catch { /* the switches decide */ } }
    const p = { on: flagOn(FLAG) && decider !== false, alwaysVisible: flagOn(ALWAYS_FLAG), layers: t.layers, motion, fx, info: { spikeLevel, rects: t.rects, canvases: t.canvases } };
    return { params: p, from: t.from, key: JSON.stringify(p) }; // the whole state: sync() sends only its short hash
  }

  /** Status tick: hs = host.status. Sets the host when its key differs (older host without campop: nothing). */
  async function sync(hs) {
    if (!isPlain(hs?.campop)) return;
    decider = typeof hs.campop.decider === 'boolean' ? hs.campop.decider : null;
    const w = want();
    const key = String(hashKey(w.key));
    if (hs.campop.key === key) return;
    // D491 review fix: off is sent bare, so nothing else in the call can make the host refuse it; D491 c: "camera always
    // visible" too (the host shows the camera at full size for both)
    const send = !w.params.on ? { on: false } : w.params.alwaysVisible ? { on: true, alwaysVisible: true } : w.params;
    try { await opts.host.call('campop.set', { ...send, key }); lastSet = { key, error: null }; } catch (e) { lastSet = { key, error: String(e?.message ?? e).slice(0, 200) }; }
  }

  async function handle(method, route, body, res) {
    if (!CAMPOP_ROUTES.includes(route)) return false;
    if (method === 'GET' && route === '/ui/api/campop') {
      const w = want();
      const doc = project();
      const per = mine(doc);
      let host = null;
      try { host = await opts.host.call('campop.status', {}); } catch { host = null; }
      const r = rule();
      json(res, 200, {
        on: w.params.on, alwaysVisible: w.params.alwaysVisible, layers: w.params.layers, from: w.from, decider,
        choices: cameraChoices(doc), chosen: Array.isArray(per.layers) ? per.layers : [],
        // D491 c: the game layer (spotlight, takeover): choices = capture and duplicate layers that are not the camera;
        // gameChosen = the user's pick or null (the known game layers); gameLayers = how many the spotlight dims (0: none)
        gameChoices: cameraChoices(doc).filter((c) => !w.params.layers.includes(c.id)), gameChosen: typeof per.game === 'string' ? per.game : null,
        gameLayers: (w.params.fx?.spotlight?.dimLayers ?? []).length,
        // D491 d (L7): 'camera' = the picked game layer is the camera now, so the found game layers are used
        gamePick: gamePick(doc, w.params.layers, per.game),
        spikeLevel: w.params.info.spikeLevel, defaultSpikeLevel: r?.voice?.spikeLevel ?? null, setAt: per.setAt ?? null,
        sampleMs: r?.calibrate?.sampleMs ?? 10000, calibrating,
        host: host ? { up: host.up === true, phase: host.phase, starts: host.starts ?? 0, extends: host.extends ?? 0, busyTicks: host.busyTicks ?? 0 } : null,
        error: lastSet.error,
      });
      return true;
    }
    if (method !== 'POST') return false;
    if (typeof opts.dataDir !== 'string') { json(res, 409, { error: 'no-data-dir' }); return true; }
    const doc = project();
    if (typeof doc?.id !== 'string') { json(res, 409, { error: 'no-project' }); return true; }
    if (route === '/ui/api/campop/layer') { // { layer: id | null } (null: back to the scene's own camera layer)
      if (!isPlain(body) || Object.keys(body).some((k) => k !== 'layer') || !(body.layer === null || (typeof body.layer === 'string' && LAYER_ID.test(body.layer)))) { json(res, 400, { error: 'bad-params' }); return true; }
      if (body.layer !== null && !cameraChoices(doc).some((c) => c.id === body.layer)) { json(res, 404, { error: 'no-layer' }); return true; }
      const j = readCamPopFile(opts.dataDir);
      const per = { ...(isPlain(j.projects[doc.id]) ? j.projects[doc.id] : {}) };
      if (body.layer === null) delete per.layers; else per.layers = [body.layer];
      j.projects[doc.id] = per;
      try { writeCamPopFile(opts.dataDir, j); } catch { json(res, 500, { error: 'not-saved' }); return true; }
      json(res, 200, { ok: true, layers: camPopTargets(doc, keysOf, per.layers).layers });
      return true;
    }
    if (route === '/ui/api/campop/game') { // { layer: id | null } (null: back to the known game layers) D491 c
      if (!isPlain(body) || Object.keys(body).some((k) => k !== 'layer') || !(body.layer === null || (typeof body.layer === 'string' && LAYER_ID.test(body.layer)))) { json(res, 400, { error: 'bad-params' }); return true; }
      const cams = want().params.layers;
      if (body.layer !== null && !cameraChoices(doc).some((c) => c.id === body.layer && !cams.includes(c.id))) { json(res, 404, { error: 'no-layer' }); return true; }
      const j = readCamPopFile(opts.dataDir);
      const per = { ...(isPlain(j.projects[doc.id]) ? j.projects[doc.id] : {}) };
      if (body.layer === null) delete per.game; else per.game = body.layer;
      j.projects[doc.id] = per;
      try { writeCamPopFile(opts.dataDir, j); } catch { json(res, 500, { error: 'not-saved' }); return true; }
      json(res, 200, { ok: true, gameLayers: gameLayers(doc, cams, per.game) });
      return true;
    }
    if (route === '/ui/api/campop/voice') { // {} -> listens sampleMs, then { ok, spikeLevel, level, samples } | 422 { error }
      if (!isPlain(body) || Object.keys(body).length) { json(res, 400, { error: 'bad-params' }); return true; }
      if (calibrating) { json(res, 409, { error: 'busy' }); return true; }
      const cal = rule()?.calibrate;
      if (!cal) { json(res, 409, { error: 'no-calibration-data' }); return true; }
      calibrating = true;
      try {
        await sleep(cal.sampleMs);
        let lv;
        try { lv = await opts.host.call('campop.voiceLevels', { ms: cal.sampleMs }); } catch { json(res, 409, { error: 'no-mic-feed' }); return true; }
        const r = levelsToThreshold(lv?.levels, cal);
        if (r.error) { json(res, 422, r); return true; }
        const j = readCamPopFile(opts.dataDir);
        const per = { ...(isPlain(j.projects[doc.id]) ? j.projects[doc.id] : {}), spikeLevel: r.spikeLevel, setAt: new Date(now()).toISOString(), samples: r.samples };
        j.projects[doc.id] = per;
        try { writeCamPopFile(opts.dataDir, j); } catch { json(res, 500, { error: 'not-saved' }); return true; }
        json(res, 200, { ok: true, ...r });
        return true;
      } finally { calibrating = false; }
    }
    return false;
  }

  return { sync, handle, want, status: () => ({ ...lastSet, calibrating }) };
}

// FNV-1a over the wanted state: host.status carries a short key, not the whole state.
function hashKey(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return `k${h.toString(16)}`;
}
