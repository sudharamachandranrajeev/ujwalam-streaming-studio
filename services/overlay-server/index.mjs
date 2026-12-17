// SPDX-License-Identifier: GPL-3.0-or-later
// Overlay server: read-only static server for the legacy overlay folder plus the event-core bridge feed. Node stdlib only.
//
//   const s = createOverlayServer({ root, bus });       // bus: event-core bus or createRemoteBus()
//   await s.start();                                     // s.staticPort, s.feedPort
//   s.bridge.publishEffect('gg');                        // fire an overlay effect (day-4 guards hook in via effectGate)
//
// Layer URL for an imported browser layer (host builds it; the layer's own query string is kept as it is):
//   http://127.0.0.1:<staticPort>/overlays/<rel>?<layer query>&<feedQuery(feedPort, scope)>
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFeedServer, createOverlayBridge } from './bridge.mjs';
import { createCamPopRule } from './campop-rule.mjs';
import { createLiveFx, loadLiveFx } from './livefx.mjs';
import { createEffectGuards, loadFlashMeasurements, loadGuardConfig, validateBrake } from './guards.mjs';
import { createStaticServer } from './static.mjs';
import { createMission, loadMissionTheme, missionCentre } from './mission.mjs';
import { createMascotDirector } from './mascots.mjs';
import { createElementPops, ELEMENT_POPS_PATH, ELEMENT_POP_FILE_PATH, USE_EFFECTS } from './element-pops.mjs';
import { createChatSpotlight } from './chat-spotlight.mjs';
import { createWordSlam } from './word-slam.mjs';
import { createLuckyDraw } from './lucky-draw.mjs';
import { createBrbReel } from './brb-reel.mjs';
import { clipsFolder } from '../studio-ui/user-settings.mjs';
import { ELEMENTS_FLAG, RENDERABLE, elementsDoc, loadCatalogue, resolveParams, scheduleEntries } from '../elements/index.mjs';
import { createElementScheduler } from '../elements/scheduler.mjs';
import { MAX_EVENTS, createElementEvents } from '../elements/events.mjs';
import { createOverlayLooks } from '../looks/overlays.mjs';
import { createMissionLooks } from '../looks/mission.mjs';
import { createThemeState, liveThemes, loadAutoThemeConfig } from './overlay-themes.mjs';
import { PACK_CLIPS_FLAG, createPackState, packRootFor } from '../themes/theme-pack-assets.mjs';

export { createFeedServer, createOverlayBridge, chatEnvelope, alertBusEvent, voiceBusEvent, gameBusEvent, maskChatText, MODES } from './bridge.mjs';
export { createStaticServer, OVERLAY_CSP } from './static.mjs';
export { createRemoteBus, createSitrepSpeaker, createMascotSpeaker, readLiveState, rpcCall } from './event-source.mjs';
export { createEffectGuards, createPool, loadFlashMeasurements, loadGuardConfig, mulberry32, saveFlashMeasurement, validateFlashMeasurements, validateGuardConfig, validateBrake, BRAKE_DEFAULT } from './guards.mjs';
export { createCamPopRule, TRIGGER_KINDS } from './campop-rule.mjs';
export { createMission, loadMissionTheme, MANUAL_EFFECTS, MISSION_EFFECTS, ALL_MISSION_FLAGS } from './mission.mjs';
export { createLiveFx, loadLiveFx, bigMoment, readSaveRows, replayPath, REPLAY_PATH, LIVEFX_KEYS } from './livefx.mjs';
export { DEFAULT_KILL_SOUNDS_DIR, KILL_SOUND_EXTS, KILL_SOUND_GROUPS, KILL_SOUNDS_MANIFEST_PATH, KILL_SOUNDS_PATH, isSafeSoundName, listKillSounds, resolveKillSoundFile } from './kill-sounds.mjs';
export { createElementPops, ELEMENT_POPS_PATH, ELEMENT_POP_FILE_PATH, POP_FLAGS, USE_EFFECTS, ALERT_KIND_MAP } from './element-pops.mjs';
export { createMascotDirector, loadMascotPacks, validateMascotPacks, filterViewerName, prepareSpeechText, resolveMascotMediaFile, scanMascotLoops, readMascotPrefs, writeMascotPrefs, MASCOTS_FLAG, MASCOT_MEDIA_PATH, MASCOTS_JSON_PATH, MASCOT_STATES, ROTATION_MODES, DEFAULT_PACKS_FILE } from './mascots.mjs';
export { createWordSlam, loadWordSlamConfig, loadWordSlamStyles, validateWordSlamStyles, DEFAULT_WORD_SLAM_FILE, DEFAULT_WORD_SLAM_PRESETS_DIR } from './word-slam.mjs';
export { createLuckyDraw, loadLuckyDrawConfig, loadLuckyDrawPack, resolveLuckyDrawConfig, validateLuckyDrawPack, DEFAULT_LUCKY_DRAW_FILE } from './lucky-draw.mjs';
export { pickWordSlam, explainWordSlam, resolveWordSlamConfig, findKeyword, scoreToken, capWord } from './word-slam-picker.mjs';
export { createChatSpotlight, loadChatSpotlightConfig, validateChatSpotlightConfig, moderateSpotlightMessage, capText, extractKeyword, classifyRarity, scoreCandidate, readSpotlightPrefs, writeSpotlightPrefs, readSpotlightControl, writeSpotlightControl, readSpotlightRecent, writeSpotlightRecent, SPOTLIGHT_PREFS_FILE, SPOTLIGHT_CTL_FILE, SPOTLIGHT_RECENT_FILE, SPOTLIGHT_MODES, STYLE_MODES, RARITY_TIERS, PLATFORMS, DEFAULT_SPOTLIGHT_FILE, LINKISH, hasPii } from './chat-spotlight.mjs';

/** D495 review: a Mission page counts as drawing for this long after its last mission.json read (it reads every 1 s). */
export const MISSION_PAGE_MS = 5000;
export const DEFAULT_GUARDS_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'effects', 'guards.json');
export const DEFAULT_FLASH_MEASUREMENTS_FILE = path.join(path.dirname(DEFAULT_GUARDS_FILE), 'flash-measurements.json');

const RELAY_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'relay');
export const OWN_OVERLAYS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'pages');
/** The bundled open-licence fonts (data/fonts, OFL only, D344), served at /_fonts/ for the Ujwalam pages (D495). */
export const FONTS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'fonts');
/** Feature flags an overlay page may read live at /_ujwalam/flags.json (D196). Nothing else about flags reaches a page. */
export const OVERLAY_FLAGS = Object.freeze(['test-broadcast', 'chat-layer']);
/** Audience counters (D250): the latest `system.counter` value per platform and counter, served read-only at
 *  /_ujwalam/counters.json while the flag is on ({ on: false } otherwise, so the counter pages show nothing). */
export const COUNTERS_FLAG = 'live-counters';
/** Platforms a count may come from (event-core counters.mjs; instagram and facebook are read from their APIs only). */
export const COUNTER_PLATFORMS = Object.freeze(['twitch', 'youtube', 'kick', 'instagram', 'facebook']);
export function createCounterCache() {
  const latest = {};
  return {
    onEvent(ev) {
      if (!ev || ev.kind !== 'system.counter' || !COUNTER_PLATFORMS.includes(ev.platform)) return;
      if (!['followers', 'subscribers'].includes(ev.counter) || !Number.isInteger(ev.value) || ev.value < 0) return;
      (latest[ev.platform] ??= {})[ev.counter] = ev.value;
    },
    json(flags) {
      let on = false;
      try { on = flags?.isOn(COUNTERS_FLAG) === true; } catch { on = false; }
      return on ? { on: true, counters: structuredClone(latest) } : { on: false };
    },
  };
}
/** Element library (D463): one shared page per canvas reads /_ujwalam/elements.json?canvas=h|v. elements: { instances():
 *  doc, handles(): { <platform>: handle }, catalogue? }; read on every request, so an add in the studio shows on the next
 *  poll. Flag `elements` off, no elements source, or any failure: { on: false } (the page shows nothing).
 *  scheduler (E3): one for both canvases, so timed shows, rotation groups and item rotation stay in step on H and V. */
// D517 L3: looks (Settings > Overlay and alert looks) - { apply(catalogue, instances, images) -> { catalogue, instances, graphics } };
// read on every poll, so a click shows from the next poll, also on air. null: as shipped.
export function elementsJsonFn(elements, flags, counters, scheduler = createElementScheduler(), events = null, now = Date.now, looks = null) {
  let catalogue = elements?.catalogue ?? null;
  // Routine check 2026-12-13 (D527): the scheduler entries and the doc are built again only when an input changed: the
  // element sources (instances, images, now playing: mtime caches; handles: 30 s cache; the looks: one object per
  // settings change) by object identity, the counts and the event list by value, the scheduler's shows by tick result.
  // A doc with a clock in it (a timer, or items that rotate) is built on every request, as before. Same inputs, same
  // doc (tests/elements-json-cache.test.mjs); a miss runs exactly the old code.
  const ids = new WeakMap();
  let nextId = 1;
  const idOf = (v) => {
    if (v === null || v === undefined) return String(v);
    if (typeof v !== 'object' && typeof v !== 'function') return `v${JSON.stringify(v)}`;
    let n = ids.get(v);
    if (!n) { n = nextId++; ids.set(v, n); }
    return `o${n}`;
  };
  const clockOf = new WeakMap(); // instances -> { cat, yes }
  const hasClock = (cat, instances) => {
    if (!instances || typeof instances !== 'object') return true;
    const c = clockOf.get(instances);
    if (c && c.cat === cat) return c.yes;
    let yes = false;
    for (const inst of instances.elements ?? []) {
      if (inst?.enabled === false) continue;
      const kind = RENDERABLE[inst?.function];
      if (kind === 'timer') { yes = true; break; }
      const r = resolveParams(cat, inst);
      if (!r.error && (r.params.style?.layout === 'rotate' || (kind === 'ticker' && r.params.mode === 'rotate'))) { yes = true; break; }
    }
    clockOf.set(instances, { cat, yes });
    return yes;
  };
  let entriesMemo = { key: null, entries: null };
  const docMemo = new Map(); // canvas -> { key, doc }
  return (canvas) => {
    let on = false;
    try { on = flags?.isOn(ELEMENTS_FLAG) === true; } catch { on = false; }
    if (!elements || !on) { scheduler.reset(); return { on: false, canvas: null, elements: [] }; }
    try {
      catalogue ??= loadCatalogue();
      const images = elements.images?.() ?? NO_IMAGES;
      let lk = null;
      if (looks) { try { lk = looks.apply(catalogue, elements.instances(), images); } catch { lk = null; } } // a failing look: as shipped
      const cat = lk ? lk.catalogue : catalogue;
      const instances = lk ? lk.instances : elements.instances();
      const handles = elements.handles?.() ?? NO_HANDLES;
      const nowPlaying = elements.nowPlaying ?? null;
      const cjson = counters.json(flags);
      const live = events ? events.liveSince?.() != null : undefined;
      let inputKey = null;
      if (!hasClock(cat, instances)) {
        let np;
        try { np = typeof nowPlaying === 'function' ? nowPlaying() : nowPlaying; } catch { np = {}; } // a fresh object: a miss
        const ev = events ? JSON.stringify([events.latest?.('follow') ?? null, events.latest?.('support') ?? null, events.recent?.(MAX_EVENTS) ?? null, events.liveSince?.() ?? null]) : '-';
        inputKey = [idOf(cat), idOf(instances), idOf(handles), idOf(images), idOf(np), JSON.stringify(cjson), ev].join('|');
      }
      const entries = inputKey !== null && entriesMemo.key === inputKey ? entriesMemo.entries
        : scheduleEntries({ catalogue: cat, instances, handles, images, events, nowPlaying, now, counters: cjson });
      entriesMemo = inputKey !== null ? { key: inputKey, entries } : { key: null, entries: null };
      const shown = scheduler.tick(entries);
      const docKey = inputKey === null || !(shown instanceof Map) ? null : `${inputKey}|${String(canvas)}|${idOf(lk)}|${JSON.stringify([...shown])}`;
      const memo = docMemo.get(String(canvas));
      if (docKey !== null && memo?.key === docKey) return memo.doc;
      const doc = elementsDoc({ catalogue: cat, instances, canvas, handles, counters: cjson, on, images, schedule: scheduler, events, nowPlaying, now, ...(live !== undefined ? { live } : {}) });
      if (lk && Object.keys(lk.graphics).length) for (const el of doc.elements ?? []) { const g = lk.graphics[el.id]; if (g && el.kind !== 'image-badge') { el.graphic = g.url; el.graphicPlace = g.place; } }
      if (docKey !== null) { docMemo.set(String(canvas), { key: docKey, doc }); if (docMemo.size > 4) docMemo.delete(docMemo.keys().next().value); } else docMemo.delete(String(canvas));
      return doc;
    } catch { return { on: false, canvas: null, elements: [] }; }
  };
}
const NO_IMAGES = new Set();
const NO_HANDLES = Object.freeze({});
/** Gates chat-fired effects (pages at /effects/<name>); read by the server, never sent to a page. */
export const CHAT_EFFECTS_FLAG = 'chat-effects';
/** Camera pop switches (D487; data/flags.json, Settings > Camera, mirrored on the control page). The
 *  master switch and "Camera always visible" decide whether the rule fires at all; one switch per trigger kind of
 *  services/overlay-server/campop-rule.mjs. Read on every decision, so a flip acts at once, also while live. Since
 *  D487 the cam-pop rule no longer follows chat-effects (D204). */
export const CAMPOP_FLAGS = Object.freeze({ master: 'campop', alwaysVisible: 'campop-always-visible', voice: 'campop-voice', chatMessage: 'campop-chat-message', chatBurst: 'campop-chat-burst', random: 'campop-random', spotlight: 'campop-fx-spotlight', takeover: 'campop-fx-takeover', freeze: 'campop-fx-freeze' });
export const CAMPOP_PATH_CANVASES = Object.freeze(['h', 'v']);

/** What the host told the overlay child about the camera pop (op "campop"): the voice threshold the user set and the
 *  camera rectangle per canvas, in canvas pixels, for the Cam-Pop Frame page. Anything malformed is dropped. */
export function parseCamPopInfo(m) {
  const out = { spikeLevel: null, rects: {}, canvases: {} };
  if (!m || typeof m !== 'object') return out;
  if (typeof m.spikeLevel === 'number' && Number.isFinite(m.spikeLevel) && m.spikeLevel > 0 && m.spikeLevel <= 1) out.spikeLevel = m.spikeLevel;
  const fin = (a, n, lo, hi) => Array.isArray(a) && a.length === n && a.every((x) => typeof x === 'number' && Number.isFinite(x) && x >= lo && x <= hi);
  for (const cv of CAMPOP_PATH_CANVASES) {
    if (fin(m.rects?.[cv], 4, -16384, 16384) && m.rects[cv][2] > 0 && m.rects[cv][3] > 0) out.rects[cv] = m.rects[cv].map((x) => Math.round(x * 10) / 10);
    if (fin(m.canvases?.[cv], 2, 1, 16384)) out.canvases[cv] = m.canvases[cv].map(Math.round);
  }
  return out;
}

/** Host camera info -> { h?, v? } normalised [[x, y, w, h]] per canvas, padded by pad x the rect width on every side
 *  (the Cam-Pop Frame draws fangs, drips and fog outside the camera) and clipped to the canvas; null when none. */
export function camPopRegion(info, pad = 0) {
  const out = {};
  for (const cv of CAMPOP_PATH_CANVASES) {
    const r = info?.rects?.[cv];
    const c = info?.canvases?.[cv];
    if (!r || !c) continue;
    const p = r[2] * pad;
    const x0 = Math.max(0, r[0] - p), y0 = Math.max(0, r[1] - p);
    const x1 = Math.min(c[0], r[0] + r[2] + p), y1 = Math.min(c[1], r[1] + r[3] + p);
    if (x1 <= x0 || y1 <= y0) continue;
    const q = (n) => Math.round(n * 1e4) / 1e4;
    out[cv] = [[q(x0 / c[0]), q(y0 / c[1]), Math.min(q((x1 - x0) / c[0]), 1 - q(x0 / c[0])), Math.min(q((y1 - y0) / c[1]), 1 - q(y0 / c[1]))]];
  }
  return Object.keys(out).length ? out : null;
}

/** { <id>: bool } for OVERLAY_FLAGS. flags: { isOn(id) } (services/flags) or nothing (then every flag is off). */
export function overlayFlagState(flags) {
  return Object.fromEntries(OVERLAY_FLAGS.map((id) => { try { return [id, flags?.isOn(id) === true]; } catch { return [id, false]; } }));
}

/** Query parameters that point a legacy overlay at the bridge feed: the ones the pages already have
 *  (sbHost, sbPort, sbPath), plus streamerbot=1 for the pages that load kit/sources/streamerbot.js. */
export function feedQuery(feedPort, scope = 'effects', effect = '') {
  if (!Number.isInteger(feedPort) || feedPort < 1 || feedPort > 65535) throw new RangeError('bad feed port');
  if (effect && !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(effect)) throw new RangeError('bad effect name');
  const p = scope === 'display' ? '/display' : effect ? `/effects/${effect}` : '/';
  return `streamerbot=1&sbHost=127.0.0.1&sbPort=${feedPort}&sbPath=${p}`;
}

/** opts: { root, bus?, staticPort?, feedPort?, guards?, flashMeasurements?, audit?, now?, effectGate?, extraOrigins?, csp?, log?, flags?, elements?, onCamPop?,
 *  liveFx?, dataDir?, replayDir?, mission?: false | { theme?, dataDir?, sitrep? }, speak? }.
 *  mission (D495): the military mission theme's state (services/overlay-server/mission.mjs); on unless false.
 *  speak({ text, atMs }) -> promise of { ok, reason } (D500): reads a SITREP line aloud through the event core's
 *  Speaker.bot link (the overlay child's speech.sitrep call); without it the SITREP voice is off.
 *  liveFx (D493): true (data/effects/live-fx.json and the registry), a loadLiveFx() bundle, or nothing (off). Its
 *  effects pass the same gate as every other effect; dataDir is where the live clipper's saves.jsonl rows are read;
 *  replayDir (absolute, the host's <recordings>/replay) the only folder instant replays are served from.
 *  flags: { isOn(id) } read on every /_ujwalam/flags.json request, so a flip on the control page reaches the pages live.
 *  guards: true (data/effects/guards.json), a file path, or a parsed config object; it builds the effect guards and
 *  the cam-pop rule and plugs them in. Without guards the gate allows everything (tests only). */
export function createOverlayServer(opts) {
  let guards = null;
  let rule = null;
  let mission = null; // D495, set below once the bridge exists
  let liveFx = null;  // D493 + D504, set below once the bridge exists
  let chatSpotlight = null; // D507, set below once the bridge exists
  let wordSlam = null; // D522, set below once the bridge exists
  let luckyDraw = null; // D526, set below once the bridge exists
  if (opts.guards) {
    const config = typeof opts.guards === 'object' ? opts.guards : loadGuardConfig(opts.guards === true ? DEFAULT_GUARDS_FILE : opts.guards);
    // Measured flash rates (fx test): flashMeasurements is a file path, a parsed object, or false for none; by default
    // the repo file is used with guards: true (the live path), and none with a config object or file (tests).
    const fm = opts.flashMeasurements ?? (opts.guards === true ? DEFAULT_FLASH_MEASUREMENTS_FILE : false);
    const measurements = fm === false ? null : typeof fm === 'object' ? fm : loadFlashMeasurements(fm);
    // D495 + D504: a preempted effect is told to its director so the page stops drawing it;
    // a dropped queued effect is forgotten so it never delivers later.
    guards = createEffectGuards({ config, now: opts.now, audit: opts.audit, measurements,
      onPreempt: (p) => { mission?.onPreempt(p); liveFx?.onPreempt(p); chatSpotlight?.onPreempt(p); wordSlam?.onPreempt(p); luckyDraw?.onPreempt(p); },
      onDecision: (row) => {
        if (row.verdict === 'drop') { mission?.dropped(row.effect); liveFx?.dropped(row.effect); chatSpotlight?.dropped(row.effect); }
        wordSlam?.onDecision(row); // D522: an admitted takeover, clutch, match wipe or replay pauses Word Slam
      } });
  }
  // Flag `chat-effects` (D149, D204): chat-fired effects run only while it is on; it is read on every decision, so a
  // flip on the control page acts at once, also while live. No flags object: off.
  const flagOn = (id) => { try { return opts.flags?.isOn(id) === true; } catch { return false; } };
  const chatFx = () => flagOn(CHAT_EFFECTS_FLAG);
  // D487 camera pop: the master switch on and "Camera always visible" off; each trigger kind has its own switch.
  const camPopOn = () => flagOn(CAMPOP_FLAGS.master) && !flagOn(CAMPOP_FLAGS.alwaysVisible);
  let camPopInfo = parseCamPopInfo(null);
  let camPopMotion = null; // guards rules.campop.motion fields, so the frame page grows and shrinks with the camera
  const now = opts.now ?? Date.now;
  const pop = { seq: 0, start: 0, until: 0, restUntil: 0, capped: 0 }; // the pop the guards admitted, its start and end (ms)
  let camPopFire = null; // the camera pop's own fire (below): a manual fire of that effect takes the same path
  const baseGate = guards ? guards.gate : opts.effectGate;
  const effectGate = (e) => (e?.source === 'chat' && !chatFx() ? { allow: false, reason: 'flag-off' } : (baseGate ? baseGate(e) : { allow: true }));
  const bridge = createOverlayBridge({ effectGate, log: opts.log });
  // D493 live game effects: their queued cues are held by the live-fx module (the guards release names only)
  if (opts.liveFx) {
    try {
      liveFx = createLiveFx({ bundle: opts.liveFx === true ? loadLiveFx() : opts.liveFx, flagOn, gate: effectGate, publish: (f) => bridge.publishLiveFx(f),
        dataDir: opts.dataDir, replayDir: opts.replayDir, now: opts.now, log: opts.log, camera: () => camPopRegion(camPopInfo, 0.04),
        guardMs: (name) => guards?.config?.effects?.[name]?.durationMs ?? null });
    } catch (e) { opts.log?.(`live game effects off (${String(e?.message ?? e).slice(0, 200)})`); liveFx = null; }
  }
  // User 2026-12-06 on air: "don't see any live effect". Once a minute, what changed in the live-fx counts: moments,
  // cues sent per effect, refused per guard reason (numbers only; no line when nothing happened).
  let liveFxLogTimer = null;
  if (liveFx && typeof opts.log === 'function') {
    let last = liveFx.stats();
    const diff = (a = {}, b = {}) => Object.entries(a).map(([k, n]) => [k, n - (b[k] ?? 0)]).filter(([, n]) => n > 0);
    const list = (xs) => xs.map(([k, n]) => `${k} ${n}`).join(', ');
    liveFxLogTimer = setInterval(() => {
      try {
        const s = liveFx.stats();
        const head = ['moments', 'game', 'big', 'replayOnly', 'noRow', 'queued'].map((k) => [k, (s[k] ?? 0) - (last[k] ?? 0)]).filter(([, n]) => n > 0);
        const sent = diff(s.sent, last.sent); const refused = diff(s.refused, last.refused);
        last = s;
        if (!head.length && !sent.length && !refused.length) return;
        opts.log(`live-fx: last 60 s: ${head.length ? list(head) : 'no moments'}; sent: ${sent.length ? list(sent) : 'none'}; refused: ${refused.length ? list(refused) : 'none'}`);
      } catch { /* logging never stops the effects */ }
    }, 60_000);
    liveFxLogTimer.unref?.();
  }
  if (guards) {
    // D495: a released mission effect is recorded for the Mission page first, then sent like any other
    guards.setDeliver((e) => {
      if (liveFx?.owns(e.name)) return liveFx.deliver(e.name);
      if (chatSpotlight?.owns(e.name)) return chatSpotlight.deliver(e.name);
      if (mission?.owns(e.name)) mission.delivered(e.name);
      return bridge.deliverEffect(e.name);
    });
    if (guards.config.rules?.campop) {
      // An admitted pop (or a trigger that lengthens the running one, guards.extend) is told to the host through
      // opts.onCamPop({ phase: 'start' | 'extend', source, durationMs }); the host moves the camera layer itself.
      // D487 review: extends stop at cap.maxUpMs from the pop's start; a pop that reached the cap is followed by
      // cap.restMs with no pop, so the camera region frees up for other effects and element shows on a busy chat.
      const fire = (e) => {
        if (!camPopOn()) return { ok: false, reason: 'flag-off' };
        const durationMs = guards.config.effects[e.name]?.durationMs ?? 0;
        const cap = guards.config.rules?.campop?.cap;
        const t = now();
        if (t < pop.until) { // up: lengthen it, never past the cap
          if (guards.config.rules?.campop?.extendWhileUp !== true) return { ok: false, reason: 'busy' };
          const end = Math.min(t + durationMs, cap ? pop.start + cap.maxUpMs : Infinity);
          if (cap && end >= pop.start + cap.maxUpMs) pop.restUntil = pop.start + cap.maxUpMs + cap.restMs;
          if (end <= pop.until) { pop.capped++; return { ok: false, reason: 'max-up' }; }
          if (!guards.extend(e.name, end - t)) return { ok: false, reason: 'busy' };
          pop.until = end;
          try { opts.onCamPop?.({ phase: 'extend', source: e.source, durationMs: end - t }); } catch { /* the pop stands */ }
          return { ok: true, extended: true };
        }
        if (t < pop.restUntil) return { ok: false, reason: 'rest' };
        const r = bridge.publishEffect(e.name, { source: e.source });
        if (r.ok) {
          pop.seq++; pop.start = t; pop.until = t + durationMs;
          try { opts.onCamPop?.({ phase: 'start', source: e.source, durationMs }); } catch { /* the pop stands */ }
        }
        return r;
      };
      camPopFire = fire;
      const m = guards.config.rules.campop.motion;
      if (m) camPopMotion = { fromScale: m.fromScale, steps: m.steps, inMs: m.inMs, outMs: m.outMs };
      rule = createCamPopRule({ config: guards.config.rules.campop, fire, now: opts.now, enabled: (k) => camPopOn() && flagOn(CAMPOP_FLAGS[k]), spikeLevel: () => camPopInfo.spikeLevel, log: opts.log });
    }
  }
  // Cam-Pop Frame page (D487): /_ujwalam/campop.json?canvas=h|v -> { on, rect: [x, y, w, h] | null, canvas: [w, h] | null,
  // motion: { fromScale, steps, inMs, outMs } | null, pop: { seq, elapsedMs, remainingMs } | null }. Numbers only; the
  // rect comes from the host (the camera layer's placement at full size).
  function camPopJson(canvas) {
    const cv = CAMPOP_PATH_CANVASES.includes(canvas) ? canvas : 'h';
    const on = camPopOn();
    const t = now();
    const left = pop.until - t;
    const up = on && pop.seq > 0 && left > 0;
    return { on, rect: camPopInfo.rects[cv] ?? null, canvas: camPopInfo.canvases[cv] ?? null, motion: camPopMotion,
      pop: up ? { seq: pop.seq, elapsedMs: Math.round(t - pop.start), remainingMs: Math.round(left) } : null };
  }
  // D495 military mission theme: mission state for the Mission page, fed by game events, chat commands and the live
  // state; its effects (mil-*) go through the same guarded publishEffect. A bad theme file leaves it off (logged).
  // D495 review: mil-* effects fire only while a Mission page draws them (it read mission.json with fx=1 within
  // MISSION_PAGE_MS), so the theme never holds screen regions or budget when no scene has a Mission layer.
  let missionPageAt = -Infinity;
  // D517 L4: the user's mission and mascot looks (Settings > Mission and mascot looks), read on each use
  const missionLooks = opts.missionLooks === false ? null : (opts.missionLooks ?? (typeof opts.dataDir === 'string' && opts.dataDir ? createMissionLooks({ dataDir: opts.dataDir }) : null));
  missionLooks?.warm?.();
  if (opts.mission !== false) {
    try {
      const theme = opts.mission?.theme ?? loadMissionTheme();
      mission = createMission({ theme, flags: opts.flags, now: opts.now, log: opts.log, dataDir: opts.mission?.dataDir ?? opts.dataDir,
        liveSince: typeof opts.liveSince === 'function' ? opts.liveSince() ?? undefined : opts.liveSince ?? undefined,
        pageLive: () => now() - missionPageAt <= MISSION_PAGE_MS,
        publish: (name, meta) => bridge.publishEffect(name, meta),
        // D500 SITREP: the voice goes to the event core's Speaker.bot link (opts.speak, the overlay child's RPC); the
        // corner line knows a card's length from the guards
        speak: typeof opts.speak === 'function' ? opts.speak : undefined, sitrep: opts.mission?.sitrep,
        effectMs: (name) => guards?.config?.effects?.[name]?.durationMs ?? null, looks: missionLooks });
      // the mission regions follow the theme's boxes on each canvas (guards.json holds the H boxes)
      const box = (cv, key) => (key === 'centre' ? missionCentre(theme.canvases[cv].game) : theme.canvases[cv][key]);
      for (const [region, key] of [['mission-corner', 'corner'], ['mission-game', 'game'], ['mission-centre', 'centre']]) {
        if (guards?.config.regions[region]) guards.setRegionRects(region, { h: [box('h', key)], v: [box('v', key)] });
      }
    } catch (e) { mission = null; opts.log?.(`mission theme off: ${e?.message ?? e}`); }
  }
  let mascots = null;
  if (opts.mascots !== false) {
    try {
      mascots = createMascotDirector({
        ...(typeof opts.mascots === 'object' ? opts.mascots : {}),
        dataDir: opts.mascots?.dataDir ?? opts.dataDir,
        flags: opts.flags,
        looks: missionLooks,
        guards,
        speak: typeof opts.speakMascot === 'function' ? opts.speakMascot : opts.mascots?.speak,
        now: opts.now,
        log: opts.log,
      });
    } catch (e) { mascots = null; opts.log?.(`mascots off: ${e?.message ?? e}`); }
  }
  // D521 imported element pops: the user's ticked clips on game events, alerts, chat bursts and the Mode title button,
  // through the shared guards (budget, regions clear of the HUD, cooldowns). Off without a data dir (no library).
  let elementPops = null;
  if (opts.elementPops !== false && typeof opts.dataDir === 'string' && opts.dataDir && guards) {
    try {
      elementPops = createElementPops({ ...(typeof opts.elementPops === 'object' ? opts.elementPops : {}), dataDir: opts.dataDir, flagOn, now: opts.now,
        publish: (name, meta) => bridge.publishEffect(name, meta), camera: () => { const r = camPopRegion(camPopInfo, 0); return r ? { h: r.h?.[0] ?? null, v: r.v?.[0] ?? null } : null; }, log: opts.log });
      const place = (use) => elementPops.placeOf(use);
      for (const [use, name] of Object.entries(USE_EFFECTS)) {
        const region = guards.config.effects[name]?.region;
        const r = place(use);
        if (region && region !== 'full' && region !== 'camera' && r) guards.setRegionRects(region, { h: [r.h], v: [r.v] });
      }
    } catch (e) { elementPops = null; opts.log?.(`element pops off: ${e?.message ?? e}`); }
  }
  // D511 BRB highlights: the BRB page's clip, text and socials (brb-reel.mjs; the user's own reels in the clips folder,
  // the handles from the local profile). Off without a data dir (no clips folder to read).
  let brbReel = null;
  if (opts.brbReel !== false && typeof opts.dataDir === 'string') {
    brbReel = createBrbReel({ ...(typeof opts.brbReel === 'object' ? opts.brbReel : {}), flagOn: (id) => opts.flags?.isOn(id) === true,
      clipsFolder: () => clipsFolder(opts.dataDir), handles: () => opts.elements?.handles?.() ?? {}, now: opts.now, log: opts.log });
  }
  if (opts.chatSpotlight !== false) {
    try {
      chatSpotlight = createChatSpotlight({
        ...(typeof opts.chatSpotlight === 'object' ? opts.chatSpotlight : {}),
        dataDir: opts.chatSpotlight?.dataDir ?? opts.dataDir,
        flags: opts.flags,
        gate: baseGate ?? opts.effectGate,
        extend: guards ? (name, ms) => guards.extend(name, ms) : null,
        publish: (f) => bridge.publishSpotlight(f),
        now: opts.now,
        log: opts.log,
      });
    } catch (e) { chatSpotlight = null; opts.log?.(`chat-spotlight off: ${e?.message ?? e}`); }
  }
  // D522 Chat Word Slam: needs the guards (its slots, regions and budget lane live there); without them it stays off.
  if (opts.wordSlam !== false && guards) {
    try {
      wordSlam = createWordSlam({
        ...(typeof opts.wordSlam === 'object' ? opts.wordSlam : {}),
        guardsConfig: guards.config,
        flagOn,
        gate: baseGate,
        publish: (f) => bridge.publishWordSlam(f),
        now: opts.now,
        log: opts.log,
      });
    } catch (e) { wordSlam = null; opts.log?.(`word-slam off: ${e?.message ?? e}`); }
  }
  // D526 CODM lucky draw: needs the guards (its cards, region and budget lane live there); without them it stays off.
  // Points are kept in <dataDir>/lucky-draw/points.json; the live platforms come from the studio (live-platforms.mjs).
  if (opts.luckyDraw !== false && guards) {
    try {
      luckyDraw = createLuckyDraw({
        ...(typeof opts.luckyDraw === 'object' ? opts.luckyDraw : {}),
        guardsConfig: guards.config,
        flagOn,
        gate: baseGate,
        publish: (f) => bridge.publishLuckyDraw(f),
        dataDir: typeof opts.dataDir === 'string' && opts.dataDir ? opts.dataDir : undefined,
        now: opts.now,
        log: opts.log,
      });
    } catch (e) { luckyDraw = null; opts.log?.(`lucky-draw off: ${e?.message ?? e}`); }
  }
  const counters = createCounterCache();
  // E3: element shows share the effects budget and region checks (guards.reserve).
  const elementScheduler = createElementScheduler({ now: opts.now, guards });
  // E3/E5: follow and support events feed the latest-viewer labels, the event list and on-event element shows.
  // opts.liveSince: when the stream went live, if it already was at start (ms or null); keeps uptime over a restart
  const elementEvents = createElementEvents({ now: opts.now, liveSince: typeof opts.liveSince === 'function' ? opts.liveSince() : opts.liveSince ?? null });
  const onAlert = (e) => { const t = elementEvents.onEvent(e); if (t) elementScheduler.trigger(t); };
  // D517 L3: the user's chat and overlay looks (Settings > Chat effect looks, Overlay and alert looks)
  const overlayLooks = opts.overlayLooks === false ? null : (opts.overlayLooks ?? (typeof opts.dataDir === 'string' && opts.dataDir ? createOverlayLooks({ dataDir: opts.dataDir, imagesDir: opts.elements?.imagesDir }) : null));
  overlayLooks?.warm?.();
  // TP4: the live overlay theme. The studio UI server writes it (<dataDir>/live/overlay-theme.json); this server only
  // reads it for /_ujwalam/theme.json. The CSS holds the packs and the studio colour themes (brand themes are in tokens.css).
  let themeCfg = null;
  try { themeCfg = loadAutoThemeConfig(); } catch (e) { opts.log?.(`theme list: brand themes off (${e?.message ?? e})`); }
  const themeList = () => liveThemes({ packDir: opts.overlayThemesDir, cfg: themeCfg });
  const theme = createThemeState({ dataDir: opts.dataDir, list: () => themeList().list });
  // D523 TP3 clips: the live pack's clips (flag theme-pack-clips). The pack folder comes from config (packRootFor);
  // opts.themePack: { packRoot?, bindingsDir? } for tests.
  const packState = createPackState({ theme: () => theme.json().theme, on: () => flagOn(PACK_CLIPS_FLAG), now: opts.now,
    packRoot: opts.themePack?.packRoot ?? packRootFor({ dataDir: opts.dataDir }), ...(opts.themePack?.bindingsDir ? { bindingsDir: opts.themePack.bindingsDir } : {}) });
  const stat = createStaticServer({ root: opts.root, themeJson: () => theme.json(), themePackJson: () => packState.json(), themePackClip: (t, n) => packState.clipFile(t, n), overlayThemesCss: () => themeList().css, looksJson: overlayLooks ? (page) => overlayLooks.pageLooks(page) : null, port: opts.staticPort ?? 0, csp: opts.csp, extraMounts: { '/_ujwalam': RELAY_DIR, ...(existsSync(FONTS_DIR) ? { '/_fonts': FONTS_DIR } : {}) }, ownOverlays: OWN_OVERLAYS_DIR, flagsJson: () => overlayFlagState(opts.flags), countersJson: () => counters.json(opts.flags), elementsJson: elementsJsonFn(opts.elements, opts.flags, counters, elementScheduler, elementEvents, opts.now, overlayLooks), elementImagesDir: opts.elements?.imagesDir, campopJson: (cv) => camPopJson(cv), missionJson: (cv, q) => { if (q?.fx) missionPageAt = now(); return mission ? mission.json(cv) : { on: false }; }, mascotsJson: (cv) => (mascots ? mascots.json(cv) : { on: false }), livefxReplay: (token) => liveFx?.replayFile(token) ?? null, brbJson: (cv, q) => (brbReel ? brbReel.json(cv, q) : { on: false }), brbClip: (token) => brbReel?.file(token) ?? null, elementPopsJson: (cv) => (elementPops ? elementPops.json(cv) : { on: false, plays: [] }), elementPopFile: (token) => elementPops?.file(token) ?? null, dataDir: opts.dataDir, killSounds: opts.killSounds, killSoundsDir: opts.killSoundsDir, killSoundsOverrideDir: opts.killSoundsOverrideDir });
  const feed = createFeedServer({ bridge, port: opts.feedPort ?? 0, allowedOrigins: opts.extraOrigins ?? [] });
  let detach = null;
  let detachRule = null;
  let detachCounters = null;
  let detachAlerts = null;
  let detachMission = null;
  let detachLiveFx = null;
  let detachMascots = null;
  let detachSpotlight = null;
  let detachPops = null;
  let detachWordSlam = null;
  let detachLuckyDraw = null;
  return {
    bridge,
    counters,
    guards,
    elementScheduler,
    elementEvents,
    rule,
    mission,
    liveFx,
    mascots,
    chatSpotlight,
    elementPops,
    luckyDraw,
    theme,
    /** D521: the Mode title button (host effect.fire 'el-mode-title' with meta.mode, or the control page). */
    modeTitle(mode) { return elementPops ? elementPops.modeTitle(mode) : { ok: false, reason: 'off' }; },
    /** D487: what the host says about the camera pop (op "campop" on the child): { spikeLevel?, rects?, canvases? }. */
    setCamPopInfo(m) {
      camPopInfo = parseCamPopInfo(m);
      // D487 review: the camera region is the real camera rect per canvas (padded for the frame), not guards.json's.
      const region = guards?.config.effects.campop?.region;
      if (region) guards.setRegionRects(region, camPopRegion(camPopInfo, guards.config.rules?.campop?.regionPad ?? 0));
      return camPopInfo;
    },
    camPopJson,
    /** Fire an effect by name (host effect.fire). The camera pop effect goes through the camera pop's own fire, so a
     *  manual pop also moves the host's camera layer and the Cam-Pop Frame (flags, cap and rest apply); others go to
     *  bridge.publishEffect. */
    fireEffect(name, meta = {}) {
      if (camPopFire && name === guards.config.rules.campop.effect) return camPopFire({ name, source: typeof meta.source === 'string' ? meta.source.slice(0, 40) : 'manual' });
      if (elementPops && name === USE_EFFECTS['mode-title']) return elementPops.modeTitle(meta.mode ?? null); // D521
      if (elementPops && Object.values(USE_EFFECTS).includes(name)) return elementPops.fire(name);
      if (mission?.handles(name)) return mission.fire(name, meta); // D495: opens a vote or prediction, briefs the match
      return bridge.publishEffect(name, meta);
    },
    /** D494: a live gameplay event (host game.event, op "game" on the child) to the feeds as frame type 'game'.
     *  Returns the frame data, or null when a field is wrong (bridge.gameBusEvent). */
    gameEvent(ev) {
      const d = bridge.publishGame(ev);
      if (d && mission) { try { mission.onGame(d); } catch (e) { opts.log?.(`mission: ${e?.message ?? e}`); } } // D495
      if (d && liveFx) { try { liveFx.onGame(d); } catch (e) { opts.log?.(`live-fx: game event (${e?.message ?? e})`); } } // D493
      if (d && mascots) { try { mascots.onGame(d); } catch (e) { opts.log?.(`mascots: game event (${e?.message ?? e})`); } }
      if (d && elementPops) { try { elementPops.onGame(d); } catch (e) { opts.log?.(`element pops: game event (${e?.message ?? e})`); } } // D521
      if (d && chatSpotlight) { try { chatSpotlight.onGame(d); } catch (e) { opts.log?.(`chat-spotlight: game event (${e?.message ?? e})`); } }
      if (d && luckyDraw) { try { luckyDraw.onGame(d); } catch (e) { opts.log?.(`lucky-draw: game event (${e?.message ?? e})`); } } // D526
      return d;
    },
    /** D494: the stream brake (host overlay.brake, op "brake" on the child): the effect guards calm down at level 2
     *  and the feeds get frame type 'brake' { level }. Throws RangeError on a bad brake. */
    setBrake(b) {
      const v = guards ? guards.setBrake(b) : validateBrake(b);
      bridge.publishBrake(v.level);
      mission?.onBrake(v.level);
      liveFx?.onBrake(v.level); // D493: no hype meter frames at level 2
      mascots?.onBrake(v.level);
      chatSpotlight?.onBrake(v.level);
      wordSlam?.onBrake(v.level);
      luckyDraw?.onBrake(v.level);
      return v;
    },
    get staticPort() { return stat.port; },
    get feedPort() { return feed.port; },
    async start() {
      await stat.listen();
      for (const host of ['127.0.0.1', 'localhost']) feed.allowOrigin(`http://${host}:${stat.port}`);
      await feed.listen();
      if (opts.bus) detach = bridge.attach(opts.bus);
      if (opts.bus) detachCounters = opts.bus.subscribe({ name: 'counter-cache', kinds: ['system.counter'], handler: (e) => counters.onEvent(e) });
      if (opts.bus) detachAlerts = opts.bus.subscribe({ name: 'element-events', kinds: ['alert.', 'system.livestate'], handler: onAlert });
      if (opts.bus && mission) {
        detachMission = opts.bus.subscribe({ name: 'mission', kinds: ['chat.', 'alert.redemption', 'system.livestate'], handler: (e) => {
          try {
            if (e?.kind === 'chat.message') mission.onChat(e);
            else if (e?.kind === 'alert.redemption') mission.onAlert(e);
            else if (e?.kind === 'system.livestate') mission.onLive(e.live);
          } catch (err) { opts.log?.(`mission: ${err?.message ?? err}`); }
        } });
      }
      if (opts.bus && liveFx) detachLiveFx = opts.bus.subscribe({ name: 'live-fx', kinds: ['chat.', 'voice.', 'system.livestate'], handler: (e) => liveFx.onEvent(e) });
      if (opts.bus && elementPops) detachPops = opts.bus.subscribe({ name: 'element-pops', kinds: ['chat.message', 'alert.'], handler: (e) => { try { if (e?.kind === 'chat.message') elementPops.onChat(e); else elementPops.onAlert(e); } catch (err) { opts.log?.(`element pops: ${err?.message ?? err}`); } } });
      if (opts.bus && mascots) detachMascots = opts.bus.subscribe({ name: 'mascots', kinds: ['chat.message'], handler: (e) => { try { mascots.onChat(e); } catch (err) { opts.log?.(`mascots: ${err?.message ?? err}`); } } });
      if (opts.bus && chatSpotlight) {
        detachSpotlight = opts.bus.subscribe({ name: 'chat-spotlight', kinds: ['chat.message', 'system.livestate'], handler: (e) => {
          try {
            if (e?.kind === 'chat.message') chatSpotlight.onChat(e);
            else if (e?.kind === 'system.livestate') chatSpotlight.onLiveState(e.live);
          } catch (err) { opts.log?.(`chat-spotlight: ${err?.message ?? err}`); }
        } });
      }
      if (opts.bus && wordSlam) detachWordSlam = opts.bus.subscribe({ name: 'word-slam', kinds: ['chat.message'], handler: (e) => { try { wordSlam.onChat(e); } catch (err) { opts.log?.(`word-slam: ${err?.message ?? err}`); } } });
      if (opts.bus && luckyDraw) {
        detachLuckyDraw = opts.bus.subscribe({ name: 'lucky-draw', kinds: ['chat.message', 'system.livestate'], handler: (e) => {
          try {
            if (e?.kind === 'chat.message') luckyDraw.onChat(e);
            else if (e?.kind === 'system.livestate') luckyDraw.onLiveState(e.live);
          } catch (err) { opts.log?.(`lucky-draw: ${err?.message ?? err}`); }
        } });
      }
      if (opts.bus && rule) { detachRule = opts.bus.subscribe({ name: 'campop-rule', kinds: ['chat.'], handler: () => rule.onChat() }); rule.start(); }
      opts.bus?.start?.();
      return { staticPort: stat.port, feedPort: feed.port };
    },
    /**
     * LU2 (D324): effect presets (data/effects/guards.json) and flash measurements reload while running. Returns
     * { ok, why? }: an invalid file keeps the running config. Without guards (tests) there is nothing to reload.
     * The cam-pop rule takes the new rules.campop when both old and new configs have one (adding or removing the
     * rule needs a restart: it subscribes to the bus at start).
     */
    reloadGuards(config, measurements) {
      if (!guards) return { ok: false, why: 'no guards' };
      try { guards.setConfig(config, measurements); } catch (e) { return { ok: false, why: String(e?.message ?? e).slice(0, 200) }; }
      if (rule && guards.config.rules?.campop) rule.setConfig(guards.config.rules.campop);
      return { ok: true };
    },
    async stop() { opts.bus?.stop?.(); detach?.(); detachRule?.(); detachCounters?.(); detachAlerts?.(); detachMission?.(); detachLiveFx?.(); detachMascots?.(); detachSpotlight?.(); detachPops?.(); detachWordSlam?.(); wordSlam?.stop(); detachLuckyDraw?.(); luckyDraw?.stop(); if (liveFxLogTimer) clearInterval(liveFxLogTimer); liveFx?.stop(); mascots?.stop(); chatSpotlight?.stop(); rule?.stop(); guards?.stop(); await feed.close(); await stat.close(); },
  };
}
