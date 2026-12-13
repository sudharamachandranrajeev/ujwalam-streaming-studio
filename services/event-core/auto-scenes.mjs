// SPDX-License-Identifier: GPL-3.0-or-later
// Automatic scenes (D511, show presets S1+S2; docs/plan/2026-12-06-show-presets-auto-scenes.md). Pure: no files, no
// network, no timers. The studio UI server (services/studio-ui/auto-scenes.mjs) feeds it the signals and runs the
// switches it asks for, through the same path as a user click.
//
// States: off-air -> starting -> lobby -> match -> post-match -> lobby ...; brb and ending from any live state.
//   off-air -> starting      the stream went live (live state)
//   starting -> lobby|match  holds.startingSec passed (to match when a match signal came meanwhile), or hook lobby-screen
//   lobby -> match           a matchStart game event (data: kill, death; late by design) or hook match-start, held
//                            holds.matchStartHoldSec
//   match -> post-match      a matchEnd game event (win, loss, mvp), held holds.matchEndHoldSec; the scene with the
//                            post-match role goes on (Post-Match Debrief, theme packs TP2), else the gameplay scene stays
//                            (no scene has the role: skipped, as before)
//   post-match -> lobby      holds.postMatchToLobbySec passed, or hook lobby-screen
//   any live -> brb          mic quiet for brb.quietMinutes AND the game picture still for brb.quietMinutes (the live
//                            clipper's picture-still meter, services/clip/picture_still.py). The mic part needs
//                            brb.mic.quietLevel, which stays null until measured on a stream: until then BRB never fires
//   brb -> back              the mic or the picture moves again, a game event, or a measure BRB needs is lost (the
//                            clipper stopped, the mic feed went away): back to the state before brb. The switch out of
//                            an automatic BRB scene is urgent and passes the master/BRB switches, the brake, moments
//                            and the dwell time; a refused or failed one is tried on every tick until BRB is off air
//                            (only the user's Pause or own scene click holds it)
//   any live -> ending       the user clicked End stream (endRequested)
//   any -> off-air           the stream ended
// The picture-still measure arrives as pictureStillMs on activity(); the hook name picture-still only marks in the data
// whether that detector exists (signals.hooks); hook('picture-still') itself moves nothing.
// Transitions: the machine never picks a transition (each switch plays the target scene's own). Any D511 pool of
// transitions (S3 show presets, not built yet) must pick through poolSafeTransitions(), which drops
// POOL_EXCLUDED_TRANSITIONS (user 2026-12-10: D511 pools never pick "move").
// The state is always tracked; a state's role (stateRole) is switched to only when every gate passes:
//   master switch on, the move's own switch on (moves: starting, match, brb, ending), not paused, a scene has the
//   role, the stream brake allows it, no moment on screen (camera pop, SITREP card, a kill chain within
//   moment.killChainSec), and the last automatic switch is at least holds.minDwellSec old. A switch held back by a
//   moment or the dwell time waits and runs on a later tick; any other gate skips it (logged).
// The user wins: a scene click pauses switching for pause.manualMinutes (manual), Pause stops it until Resume (pause).
// Ending (the user's own End stream click) passes the manual-click pause, the moment guard and the dwell time; only
// Pause, its switch or a missing Ending scene stops it.
// Every decision goes in the log with its time and reason (entries: { at, kind, state, ... }).
//
// Gameplay rotation (D519, values in data/live/auto-scenes.json rotation; the user's picks arrive as ctx.rotation each
// call, so a change in Settings applies on the next tick):
//   Only in the match state, with the move switch rotation on and at least one rotation scene (ctx.rotation.scenes,
//   the ticked scenes). lobby -> match then puts a random rotation scene on air instead of the first gameplay scene.
//   Random: the next switch comes at a random time in [minSec, maxSec] (the injected seeded RNG, opts.rng), to a random
//   rotation scene that is not the one on air (never the same scene twice in a row; one ticked scene: no switch).
//   Fixed timers ({ scene, everySec, forSec }): that scene goes on for forSec every everySec, then rotation goes on.
//   Actions (D494 event names only, from the data): kill streak (minCount kills, each within moment.killChainSec of
//   the last), death, win / MVP: the rule's scene for holdSec, then rotation goes on. A win switches before the
//   post-match state, which then puts on the post-match scene when there is one (else keeps the scene).
//   Motion: picture activity (ctx.rotation.motion.mad, the clipper's picture difference, 0..255) at busyMad or more
//   marks busy play for motion.holdSec: the motion scene (full game) is put on and the random and fixed timers wait.
//   Every rotation, timer and action switch passes the D511 gates: master and rotation switches, Pause, the wait after a
//   scene click, the brake, moments on screen (the kill-streak switch passes its own kill chain) and the minimum dwell.
//   A timer or random switch held by a gate runs on a later tick; an action held by a gate is dropped (logged). A gate
//   that keeps holding is logged once until it changes. BRB and Ending leave the match state, so they always win.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const AUTO_STATES = Object.freeze(['off-air', 'starting', 'lobby', 'match', 'post-match', 'brb', 'ending']);
export const SCENE_ROLES = Object.freeze(['starting', 'lobby', 'gameplay', 'post-match', 'brb', 'ending']);
export const AUTO_MOVES = Object.freeze(['starting', 'match', 'brb', 'ending', 'rotation']);
export const AUTO_HOOKS = Object.freeze(['lobby-screen', 'match-start', 'picture-still']);
export const DEFAULT_AUTO_SCENES_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'live', 'auto-scenes.json');

/** Transition types a D511 pool never picks (user 2026-12-10). */
export const POOL_EXCLUDED_TRANSITIONS = Object.freeze(['move']);
/** The pool entries a D511 random pick may use: entries are type strings or { type, ... }; excluded types are dropped. */
export function poolSafeTransitions(list) {
  const typeOf = (x) => (typeof x === 'string' ? x : x?.type);
  return (Array.isArray(list) ? list : []).filter((x) => typeof typeOf(x) === 'string' && !POOL_EXCLUDED_TRANSITIONS.includes(typeOf(x)));
}

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const EVENT_RE = /^[a-z][a-z0-9-]{0,31}$/;

/** The committed values as a frozen config; throws a plain-words error on a malformed document. */
export function parseAutoScenesConfig(j) {
  const bad = (m) => { throw new Error(`auto-scenes: ${m}`); };
  if (!isPlain(j)) bad('not an object');
  const num = (o, k, min, max, where) => { const v = o?.[k]; if (typeof v !== 'number' || !(v >= min && v <= max)) bad(`${where}.${k} must be ${min}..${max}`); return v; };
  const events = (v, where) => { if (!Array.isArray(v) || v.some((e) => typeof e !== 'string' || !EVENT_RE.test(e))) bad(`${where} must be a list of event names`); return Object.freeze([...v]); };
  if (!isPlain(j.stateRole)) bad('stateRole missing');
  const stateRole = {};
  for (const [s, r] of Object.entries(j.stateRole)) {
    if (!AUTO_STATES.includes(s) || s === 'off-air') bad(`stateRole: unknown state ${s}`);
    if (!SCENE_ROLES.includes(r)) bad(`stateRole.${s}: unknown role ${r}`);
    stateRole[s] = r;
  }
  const h = j.holds;
  const holds = { startingSec: num(h, 'startingSec', 0, 3600, 'holds'), matchStartHoldSec: num(h, 'matchStartHoldSec', 0, 120, 'holds'), matchEndHoldSec: num(h, 'matchEndHoldSec', 0, 120, 'holds'),
    postMatchToLobbySec: num(h, 'postMatchToLobbySec', 0, 600, 'holds'), minDwellSec: num(h, 'minDwellSec', 0, 600, 'holds') };
  const ending = { holdSec: num(j.ending, 'holdSec', 0, 60, 'ending') };
  const pause = { manualMinutes: num(j.pause, 'manualMinutes', 0, 120, 'pause'), minMinutes: num(j.pause, 'minMinutes', 0, 120, 'pause'), maxMinutes: num(j.pause, 'maxMinutes', 1, 240, 'pause') };
  if (pause.minMinutes > pause.maxMinutes || pause.manualMinutes < pause.minMinutes || pause.manualMinutes > pause.maxMinutes) bad('pause: minMinutes <= manualMinutes <= maxMinutes');
  if (!isPlain(j.signals)) bad('signals missing');
  const hooks = {};
  for (const name of AUTO_HOOKS) hooks[name] = j.signals.hooks?.[name]?.available === true;
  const signals = { matchStart: events(j.signals.matchStart?.gameEvents, 'signals.matchStart.gameEvents'), matchEnd: events(j.signals.matchEnd?.gameEvents, 'signals.matchEnd.gameEvents'), hooks };
  const m = j.moment;
  const moment = { cameraPop: m?.cameraPop === true, sitrep: m?.sitrep === true, killChainEvents: events(m?.killChainEvents, 'moment.killChainEvents'), killChainSec: num(m, 'killChainSec', 0, 300, 'moment') };
  const q = j.brb?.mic?.quietLevel;
  if (!(q === null || (typeof q === 'number' && q >= 0 && q <= 1))) bad('brb.mic.quietLevel must be null or 0..1');
  const brb = { quietMinutes: num(j.brb, 'quietMinutes', 0.5, 120, 'brb'), quietLevel: q, needStillPicture: j.brb?.needStillPicture !== false,
    pictureStaleSec: num(j.brb?.picture, 'staleSec', 2, 120, 'brb.picture'), measureLog: j.brb?.measure?.log === true,
    measureKeepDays: num(j.brb?.measure, 'keepDays', 1, 365, 'brb.measure') };
  const allowRoles = j.brake?.allowRoles;
  if (!Array.isArray(allowRoles) || allowRoles.some((r) => !SCENE_ROLES.includes(r))) bad('brake.allowRoles must be roles');
  const brake = { blockAtLevel: num(j.brake, 'blockAtLevel', 1, 3, 'brake'), allowRoles: Object.freeze([...allowRoles]) };
  const poll = { gameMs: num(j.poll, 'gameMs', 250, 60_000, 'poll'), micMs: num(j.poll, 'micMs', 500, 60_000, 'poll') };
  const log = { max: num(j.log, 'max', 10, 5000, 'log') };
  if (!isPlain(j.templateRoles)) bad('templateRoles missing');
  const templateRoles = {};
  for (const [t, r] of Object.entries(j.templateRoles)) {
    // null: a manual-only template (Just Chatting, Co-op Dual Cam, Watch Party; theme packs TP2): no role and no name guess
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(t) || !(r === null || SCENE_ROLES.includes(r))) bad(`templateRoles.${t}`);
    templateRoles[t] = r;
  }
  if (!Array.isArray(j.nameRoles)) bad('nameRoles missing');
  const nameRoles = j.nameRoles.map((x, i) => {
    if (!SCENE_ROLES.includes(x?.role) || !Array.isArray(x.words) || !x.words.length || x.words.some((w) => typeof w !== 'string' || !w.trim())) bad(`nameRoles[${i}]`);
    return Object.freeze({ role: x.role, words: Object.freeze(x.words.map((w) => norm(w)).filter(Boolean)) });
  });
  const rotation = j.rotation === undefined ? null : parseRotation(j.rotation, num, events, bad);
  return Object.freeze({ version: String(j.version ?? ''), status: String(j.status ?? ''), stateRole: Object.freeze(stateRole), holds: Object.freeze(holds), ending: Object.freeze(ending),
    pause: Object.freeze(pause), signals: Object.freeze(signals), moment: Object.freeze(moment), brb: Object.freeze(brb), brake: Object.freeze(brake), poll: Object.freeze(poll),
    log: Object.freeze(log), templateRoles: Object.freeze(templateRoles), nameRoles: Object.freeze(nameRoles), rotation });
}

export const ROTATION_ACTIONS = Object.freeze(['kill-streak', 'death', 'win']);
const TAG_RE = /^[a-z][a-z0-9-]{0,23}$/;

/** D519 rotation values (data/live/auto-scenes.json rotation). */
function parseRotation(r, num, events, bad) {
  if (!isPlain(r)) bad('rotation must be an object');
  const limits = { minSec: num(r.limits, 'minSec', 1, 600, 'rotation.limits'), maxSec: num(r.limits, 'maxSec', 10, 7200, 'rotation.limits') };
  const minSec = num(r, 'minSec', limits.minSec, limits.maxSec, 'rotation');
  const maxSec = num(r, 'maxSec', limits.minSec, limits.maxSec, 'rotation');
  if (minSec > maxSec) bad('rotation: minSec <= maxSec');
  const t = r.timers;
  const timers = { max: num(t, 'max', 0, 20, 'rotation.timers'), everyMinSec: num(t, 'everyMinSec', 5, 3600, 'rotation.timers'), everyMaxSec: num(t, 'everyMaxSec', 5, 7200, 'rotation.timers'),
    forMinSec: num(t, 'forMinSec', 1, 600, 'rotation.timers'), forMaxSec: num(t, 'forMaxSec', 1, 3600, 'rotation.timers') };
  const holdLimits = { minSec: num(r.holdLimits, 'minSec', 1, 60, 'rotation.holdLimits'), maxSec: num(r.holdLimits, 'maxSec', 1, 600, 'rotation.holdLimits') };
  if (!isPlain(r.templates)) bad('rotation.templates missing');
  const templates = {};
  for (const [id, tag] of Object.entries(r.templates)) {
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(id) || typeof tag !== 'string' || !TAG_RE.test(tag)) bad(`rotation.templates.${id}`);
    templates[id] = tag;
  }
  if (!Array.isArray(r.actions)) bad('rotation.actions missing');
  const actions = r.actions.map((a, i) => {
    if (!isPlain(a) || !ROTATION_ACTIONS.includes(a.id) || typeof a.label !== 'string' || !a.label.trim() || typeof a.tag !== 'string' || !TAG_RE.test(a.tag)) bad(`rotation.actions[${i}]`);
    const minCount = a.minCount === undefined ? 1 : num(a, 'minCount', 1, 20, `rotation.actions[${i}]`);
    const evs = events(a.events, `rotation.actions[${i}].events`);
    if (a.weights !== undefined && !isPlain(a.weights)) bad(`rotation.actions[${i}].weights`);
    const weights = Object.fromEntries(Object.keys(a.weights ?? {}).map((k) => {
      if (!evs.includes(k)) bad(`rotation.actions[${i}].weights.${k}: not one of its events`);
      return [k, num(a.weights, k, 1, 20, `rotation.actions[${i}].weights`)];
    }));
    return Object.freeze({ id: a.id, label: a.label, events: evs, weights: Object.freeze(weights), minCount, tag: a.tag,
      holdSec: num(a, 'holdSec', holdLimits.minSec, holdLimits.maxSec, `rotation.actions[${i}]`), on: a.on !== false });
  });
  if (new Set(actions.map((a) => a.id)).size !== actions.length) bad('rotation.actions: one rule per id');
  const m = r.motion;
  if (!isPlain(m) || typeof m.tag !== 'string' || !TAG_RE.test(m.tag)) bad('rotation.motion');
  const busyMad = m.busyMad;
  if (!(busyMad === null || (typeof busyMad === 'number' && busyMad > 0 && busyMad <= 255))) bad('rotation.motion.busyMad must be null or 0..255');
  const motion = { on: m.on !== false, tag: m.tag, busyMad, holdSec: num(m, 'holdSec', 0, 120, 'rotation.motion') };
  const actionFloorSec = r.actionFloorSec === undefined ? 4 : num(r, 'actionFloorSec', 1, 60, 'rotation');
  return Object.freeze({ minSec, maxSec, actionFloorSec, limits: Object.freeze(limits), timers: Object.freeze(timers), holdLimits: Object.freeze(holdLimits), templates: Object.freeze(templates),
    actions: Object.freeze(actions), motion: Object.freeze(motion) });
}

/** A seeded random source (mulberry32): () => [0, 1). The same seed gives the same picks (tests, logs). */
export function seededRandom(seed) {
  let a = (Number(seed) >>> 0) || 0x9e3779b9;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = a;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

/** The rotation tag of a scene added from a rotation template, or null: a pack scene (origin scene-pack
 *  <pack>/<template>) or a scene template scene (origin scene-package sc-<template>-<hex digest>, e.g. Gameplay Minimal,
 *  theme packs TP2). */
export function rotationTag(scene, cfg) {
  const o = scene?.origin;
  if (!cfg?.rotation || typeof o?.id !== 'string') return null;
  if (o.importer === 'scene-pack') return cfg.rotation.templates[o.id.slice(o.id.indexOf('/') + 1)] ?? null;
  const m = o.importer === 'scene-package' ? /^sc-([a-z][a-z0-9-]{0,63})-[0-9a-f]{6,64}$/.exec(o.id) : null;
  return m && Object.hasOwn(cfg.rotation.templates, m[1]) ? cfg.rotation.templates[m[1]] : null;
}

export function loadAutoScenesConfig(file = DEFAULT_AUTO_SCENES_FILE) {
  return parseAutoScenesConfig(JSON.parse(readFileSync(file, 'utf8')));
}

// ---- scene roles ----

/** Lower case words separated by single spaces; "(H)" / "(V)" canvas tags dropped. */
function norm(s) {
  return String(s).toLowerCase().replace(/\((h|v)\)/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();
}

/** The role a scene most likely plays: { role, from: 'template' | 'name' } or { role: null, from: null }.
 *  scene: { id, name, origin? }. 1. A scene made from a scene template (scenario or mission) knows it: origin
 *  { importer: 'scene-package', id: 'sc-<template>-<digest>' } (services/scene-builder/scenarios.mjs), or that id as the
 *  scene id, mapped by templateRoles. 2. Else the scene name read against nameRoles (whole words, first rule wins). */
export function guessRole(scene, cfg) {
  // a scene pack scene (D516/D519, origin scene-pack <pack>/<template>) reads as sc-<template>-
  const packId = scene?.origin?.importer === 'scene-pack' && typeof scene.origin.id === 'string' ? `sc-${scene.origin.id.slice(scene.origin.id.indexOf('/') + 1)}-` : null;
  const ids = [scene?.origin?.importer === 'scene-package' ? scene.origin.id : null, packId, scene?.id].filter((x) => typeof x === 'string');
  let best = null;
  for (const t of Object.keys(cfg.templateRoles)) {
    if (ids.some((id) => id.startsWith(`sc-${t}-`)) && (!best || t.length > best.length)) best = t;
  }
  if (best) return { role: cfg.templateRoles[best], from: cfg.templateRoles[best] === null ? null : 'template' };
  const name = ` ${norm(scene?.name ?? '')} `;
  if (name.trim()) {
    for (const r of cfg.nameRoles) if (r.words.some((w) => name.includes(` ${w} `))) return { role: r.role, from: 'name' };
  }
  return { role: null, from: null };
}

/** Every scene with its role: the user's pick (saved[sceneId]: a role, or null = "no role") wins over the guess.
 *  scenes: [{ id, name, origin? }] in project order. -> [{ id, name, role, from: 'user' | 'template' | 'name' | null, guess }] */
export function resolveRoles(scenes, saved, cfg) {
  const s = isPlain(saved) ? saved : {};
  return (Array.isArray(scenes) ? scenes : []).filter((x) => typeof x?.id === 'string').map((x) => {
    const g = guessRole(x, cfg);
    if (Object.hasOwn(s, x.id) && (s[x.id] === null || SCENE_ROLES.includes(s[x.id]))) return { id: x.id, name: String(x.name ?? x.id), role: s[x.id], from: 'user', guess: g.role };
    return { id: x.id, name: String(x.name ?? x.id), role: g.role, from: g.from, guess: g.role };
  });
}

/** The scene to switch to for a role: the first one in project order, or null. */
export function sceneForRole(rows, role) {
  return (Array.isArray(rows) ? rows : []).find((r) => r.role === role)?.id ?? null;
}

// ---- the state machine ----

/** opts: { cfg, now?: () => ms, pauseMinutes?: () => number (the user's setting; default cfg.pause.manualMinutes) }.
 *  Every input takes ctx: { master, moves: { starting, match, brb, ending }, roles: Set | [] (roles that have a scene),
 *  brake: 0..2, moment: { cameraPop, sitrep } } and returns the new log entries. A 'switch' entry ({ kind: 'switch',
 *  role, move }) asks the caller to switch to that role's scene now. */
export function createAutoMachine(opts) {
  const cfg = opts.cfg;
  const now = opts.now ?? Date.now;
  const pauseMs = () => {
    const v = opts.pauseMinutes?.();
    const m = typeof v === 'number' && v >= cfg.pause.minMinutes && v <= cfg.pause.maxMinutes ? v : cfg.pause.manualMinutes;
    return m * 60_000;
  };
  const s = {
    state: 'off-air', since: now(), prev: null, pending: null, waiting: null,
    pausedUntil: 0, userPaused: false, onAirRole: null, lastSwitchAt: -Infinity,
    matchOpen: false, lastChainAt: -Infinity, quietSince: null,
    brbUp: false, leftBrbTo: null, backWhy: null, // the automatic BRB scene is on air / the role it was left for / why
    onAirScene: null, // the scene id on air when known (rotation switches, the runner's record, a scene click)
  };
  const rng = typeof opts.rng === 'function' ? opts.rng : seededRandom(now());
  const freshRot = () => ({ startedAt: now(), nextAt: null, hold: null, timerDue: {}, lastScene: null, lastWhy: null, back: false, chainKills: 0, chainLastAt: -Infinity, busyUntil: -Infinity });
  s.rot = freshRot();
  const log = [];
  let out = [];
  const iso = (t) => new Date(t).toISOString();
  function note(e) {
    const entry = { at: iso(now()), state: s.state, ...e };
    log.push(entry);
    if (log.length > cfg.log.max) log.splice(0, log.length - cfg.log.max);
    out.push(entry);
    return entry;
  }
  const take = () => { const r = out; out = []; return r; };
  const rolesOf = (ctx) => (ctx?.roles instanceof Set ? ctx.roles : new Set(Array.isArray(ctx?.roles) ? ctx.roles : []));
  const live = () => s.state !== 'off-air';
  const paused = () => s.userPaused || now() < s.pausedUntil;
  const chainOn = () => now() - s.lastChainAt < cfg.moment.killChainSec * 1000;

  /** The moment on screen that holds a switch back, or null. */
  function momentOf(ctx) {
    if (cfg.moment.cameraPop && ctx?.moment?.cameraPop === true) return 'a camera pop is on screen';
    if (cfg.moment.sitrep && ctx?.moment?.sitrep === true) return 'a SITREP card is on screen';
    if (chainOn()) return 'a kill chain is running';
    return null;
  }

  /** Switch to role for move, through the gates. reason: why the state moved. urgent: go-live and End stream (no
   *  moment or dwell wait). back: the way out of an automatic BRB scene that is on air (leaveBrb). */
  function trySwitch(role, move, reason, ctx, urgent = false, back = false, scene = null) {
    s.waiting = null;
    if (!role) return false;
    if (scene ? scene === s.onAirScene : role === s.onAirRole) { note({ kind: 'skip', role, move, reason, why: `the ${role} scene is already on` }); return false; }
    // Leaving BRB undoes an automatic switch, so the master and BRB switches, the brake, moments and the dwell time do not
    // hold it: BRB must never stay on air after the streamer is back. Only the user's own Pause holds it.
    if (!back && ctx?.master !== true) { note({ kind: 'skip', role, move, reason, why: 'automatic scenes are off' }); return false; }
    if (!back && ctx?.moves?.[move] !== true) { note({ kind: 'skip', role, move, reason, why: `the ${move} switch is off` }); return false; }
    if (s.userPaused) { note({ kind: 'skip', role, move, reason, why: 'paused (Pause automatic scenes)' }); return false; }
    const user = move === 'ending'; // the user's own End stream click
    if (!user && now() < s.pausedUntil) { note({ kind: 'skip', role, move, reason, why: `paused after your scene click until ${iso(s.pausedUntil)}` }); return false; }
    if (!scene && !rolesOf(ctx).has(role)) { note({ kind: 'skip', role, move, reason, why: `no scene has the role ${role}` }); return false; }
    const brake = Number.isInteger(ctx?.brake) ? ctx.brake : 0;
    if (!back && brake >= cfg.brake.blockAtLevel && !cfg.brake.allowRoles.includes(role)) { note({ kind: 'skip', role, move, reason, why: `the stream brake holds (level ${brake})` }); return false; }
    if (!urgent && !user && !back) {
      const m = momentOf(ctx);
      const dwell = role !== 'brb' && now() - s.lastSwitchAt < cfg.holds.minDwellSec * 1000 ? `the last automatic switch was under ${cfg.holds.minDwellSec} s ago` : null;
      if (m || dwell) { s.waiting = { role, move, reason, why: m ?? dwell, scene }; note({ kind: 'wait', role, move, reason, why: m ?? dwell, ...(scene ? { scene } : {}) }); return false; }
    }
    if (role === 'brb') s.brbUp = true;
    else if (s.brbUp) { s.brbUp = false; s.leftBrbTo = role; }
    else s.leftBrbTo = null;
    s.onAirRole = role;
    s.onAirScene = scene;
    s.lastSwitchAt = now();
    if (scene) s.rot.lastScene = scene;
    note({ kind: 'switch', role, move, reason, ...(scene ? { scene } : {}) });
    return true;
  }

  // ---- D519 gameplay rotation ----
  const R = () => cfg.rotation;
  const rotOf = (ctx) => (isPlain(ctx?.rotation) ? ctx.rotation : {});
  const rotScenes = (ctx) => (Array.isArray(rotOf(ctx).scenes) ? rotOf(ctx).scenes.filter((x) => typeof x === 'string') : []);
  /** Rotation runs: data present, match state, the rotation switch on, a rotation scene. */
  const rotActive = (ctx) => !!R() && s.state === 'match' && ctx?.moves?.rotation === true && rotScenes(ctx).length > 0;
  const rangeOf = (ctx) => {
    const r = rotOf(ctx); const L = R().limits;
    const ok = (v) => typeof v === 'number' && Number.isFinite(v) && v >= L.minSec && v <= L.maxSec;
    let lo = ok(r.minSec) ? r.minSec : R().minSec; let hi = ok(r.maxSec) ? r.maxSec : R().maxSec;
    if (lo > hi) [lo, hi] = [R().minSec, R().maxSec];
    return { lo, hi };
  };
  const randMs = (ctx) => { const { lo, hi } = rangeOf(ctx); return Math.round((lo + rng() * (hi - lo)) * 1000); };
  /** A random rotation scene, never the one on air (or the last rotation pick when the scene on air is not known). */
  function pickScene(ctx) {
    const not = s.onAirScene ?? s.rot.lastScene;
    const c = rotScenes(ctx).filter((x) => x !== not);
    return c.length ? c[Math.min(c.length - 1, Math.floor(rng() * c.length))] : null;
  }
  /** The D511 gates for a rotation, timer or action switch: null when it may run, else { why, wait } (wait: it may run
   *  later, a moment or the dwell time). */
  function rotGate(ctx, { passChain = false, floor = false } = {}) {
    if (ctx?.master !== true) return { why: 'automatic scenes are off', wait: false };
    if (ctx?.moves?.rotation !== true) return { why: 'the rotation switch is off', wait: false };
    if (s.userPaused) return { why: 'paused (Pause automatic scenes)', wait: false };
    if (now() < s.pausedUntil) return { why: `paused after your scene click until ${iso(s.pausedUntil)}`, wait: false };
    const brake = Number.isInteger(ctx?.brake) ? ctx.brake : 0;
    if (brake >= cfg.brake.blockAtLevel && !cfg.brake.allowRoles.includes('gameplay')) return { why: `the stream brake holds (level ${brake})`, wait: false };
    if (cfg.moment.cameraPop && ctx?.moment?.cameraPop === true) return { why: 'a camera pop is on screen', wait: true };
    if (cfg.moment.sitrep && ctx?.moment?.sitrep === true) return { why: 'a SITREP card is on screen', wait: true };
    if (!passChain && chainOn()) return { why: 'a kill chain is running', wait: true };
    const dwellSec = floor ? R().actionFloorSec : cfg.holds.minDwellSec;
    if (now() - s.lastSwitchAt < dwellSec * 1000) return { why: `the last automatic switch was under ${dwellSec} s ago`, wait: true };
    return null;
  }
  /** One rotation, timer or action switch through the gates. by: random | timer | motion | <action id>. A held switch
   *  is logged once until the reason changes (the timers ask again on every tick). -> 'switched' | 'on' | null */
  function rotSwitch(scene, by, reason, ctx, gateOpts) {
    if (scene === s.onAirScene) return 'on';
    const g = rotGate(ctx, gateOpts);
    if (g) {
      const action = ROTATION_ACTIONS.includes(by);
      const key = `${by}:${g.why}`;
      if (action || s.rot.lastWhy !== key) note({ kind: action ? 'skip' : g.wait ? 'wait' : 'skip', role: 'gameplay', move: 'rotation', by, scene, reason, why: action ? `${g.why} (an action is not run late)` : g.why });
      s.rot.lastWhy = key;
      return null;
    }
    s.rot.lastWhy = null;
    s.rot.back = false;
    if (s.brbUp) { s.brbUp = false; s.leftBrbTo = 'gameplay'; } else s.leftBrbTo = null;
    s.onAirRole = 'gameplay'; s.onAirScene = scene; s.rot.lastScene = scene; s.lastSwitchAt = now();
    note({ kind: 'switch', role: 'gameplay', move: 'rotation', by, scene, reason });
    return 'switched';
  }
  /** A D494 game event in the match state: the kill-streak count and the action rules. */
  function rotGame(name, why, ctx) {
    if (!R() || s.state !== 'match') return;
    const t = now();
    // a death or a match end ends the streak and the kill-chain moment (kill, kill, death, kill is no streak)
    if (R().actions.some((a) => a.id === 'death' && a.events.includes(name)) || cfg.signals.matchEnd.includes(name)) {
      s.rot.chainKills = 0; s.rot.chainLastAt = -Infinity; s.lastChainAt = -Infinity;
    }
    let fire = null;
    for (const a of R().actions) {
      if (!a.events.includes(name)) continue;
      if (a.minCount > 1) {
        const was = t - s.rot.chainLastAt < cfg.moment.killChainSec * 1000 ? s.rot.chainKills : 0;
        s.rot.chainKills = was + (a.weights[name] ?? 1); // a multikill counts as two kills
        s.rot.chainLastAt = t;
        if (!(was < a.minCount && s.rot.chainKills >= a.minCount)) continue; // once per streak
      }
      fire = a; break;
    }
    if (!fire || !rotActive(ctx)) return;
    const rule = isPlain(rotOf(ctx).actions?.[fire.id]) ? rotOf(ctx).actions[fire.id] : {};
    if (rule.on === false) { note({ kind: 'skip', move: 'rotation', by: fire.id, reason: why, why: `the ${fire.label} switch is off` }); return; }
    const scene = typeof rule.scene === 'string' ? rule.scene : null;
    if (!scene) { note({ kind: 'skip', move: 'rotation', by: fire.id, reason: why, why: `no scene for ${fire.label}` }); return; }
    const L = R().holdLimits;
    const holdSec = typeof rule.holdSec === 'number' && rule.holdSec >= L.minSec && rule.holdSec <= L.maxSec ? rule.holdSec : fire.holdSec;
    const label = fire.minCount > 1 ? `${fire.label}: ${fire.minCount} kills within ${cfg.moment.killChainSec} s` : `${fire.label}: ${why}`;
    const r = rotSwitch(scene, fire.id, label, ctx, { passChain: fire.minCount > 1, floor: true });
    if (r) s.rot.hold = { what: fire.id, label: fire.label, until: t + holdSec * 1000 };
  }
  /** Timers, motion and the random switch, on every tick in the match state. */
  function rotTick(ctx) {
    if (!rotActive(ctx) || s.pending || s.waiting) return;
    if (ctx?.master !== true) return; // nothing to decide while automatic scenes are off
    const t = now();
    const mot = R().motion; const m = rotOf(ctx).motion ?? {};
    const motionOn = mot.on && m.on !== false;
    if (!motionOn) s.rot.busyUntil = -Infinity; // the motion rule is off: never busy
    else if (mot.busyMad !== null && typeof m.mad === 'number' && m.mad >= mot.busyMad) {
      if (t >= s.rot.busyUntil) note({ kind: 'rotation', why: `lots of motion on screen (picture difference ${m.mad} at or over ${mot.busyMad}): the timers wait` });
      s.rot.busyUntil = t + mot.holdSec * 1000;
    }
    const busy = t < s.rot.busyUntil;
    if (s.rot.hold) {
      if (t < s.rot.hold.until) return;
      note({ kind: 'rotation', by: s.rot.hold.what, why: `the ${s.rot.hold.label} hold ended: rotation goes on` });
      s.rot.hold = null;
      s.rot.back = true; // the switch after a hold uses the short floor, not the minimum dwell (a "for N s" stays N s)
      if (!busy) s.rot.nextAt = t; // the next rotation switch is due now; busy: back to the full game below
    }
    const { hi } = rangeOf(ctx);
    if (s.rot.nextAt === null) s.rot.nextAt = t + randMs(ctx);
    else if (s.rot.nextAt > t + hi * 1000) s.rot.nextAt = t + randMs(ctx); // the range was made shorter: a new time in it
    if (busy) {
      const scene = typeof m.scene === 'string' ? m.scene : null;
      if (scene && scene !== s.onAirScene) rotSwitch(scene, 'motion', 'lots of motion on screen: the full game', ctx, { floor: s.rot.back });
      else if (scene) s.rot.back = false;
      return; // busy play: no switch away, the timers wait
    }
    const timers = Array.isArray(rotOf(ctx).timers) ? rotOf(ctx).timers : [];
    const keys = new Set(timers.map((x, i) => `${i}:${x?.scene}:${x?.everySec}:${x?.forSec}`));
    for (const k of Object.keys(s.rot.timerDue)) if (!keys.has(k)) delete s.rot.timerDue[k]; // a timer edited live starts over
    for (let i = 0; i < timers.length; i++) {
      const x = timers[i];
      if (!isPlain(x) || typeof x.scene !== 'string' || !(x.everySec > 0) || !(x.forSec > 0)) continue;
      const key = `${i}:${x.scene}:${x.everySec}:${x.forSec}`;
      s.rot.timerDue[key] ??= t + x.everySec * 1000;
      if (t < s.rot.timerDue[key]) continue;
      const r = rotSwitch(x.scene, 'timer', `fixed timer: every ${x.everySec} s for ${x.forSec} s`, ctx);
      if (!r) return; // held: try again on the next tick
      s.rot.timerDue[key] = t + x.everySec * 1000;
      s.rot.hold = { what: 'timer', label: 'fixed timer', until: t + x.forSec * 1000 };
      return;
    }
    if (t < s.rot.nextAt) return;
    const scene = pickScene(ctx);
    if (!scene) {
      if (s.rot.lastWhy !== 'one') { s.rot.lastWhy = 'one'; note({ kind: 'skip', move: 'rotation', by: 'random', why: 'the rotation needs two or more ticked scenes' }); }
      s.rot.nextAt = t + randMs(ctx);
      return;
    }
    const { lo } = rangeOf(ctx);
    if (rotSwitch(scene, 'random', `random time (${lo}-${hi} s)`, ctx, { floor: s.rot.back })) s.rot.nextAt = t + randMs(ctx);
  }

  /** The role to leave an on-air BRB scene for: the state's role, else lobby, else gameplay (the first with a scene). */
  function backRole(ctx) {
    const have = rolesOf(ctx);
    return [cfg.stateRole[s.state], 'lobby', 'gameplay'].find((r) => r && r !== 'brb' && have.has(r)) ?? cfg.stateRole[s.state] ?? 'lobby';
  }
  /** Out of BRB into state to. While the automatic BRB scene is on air the switch is urgent and passes the gates
   *  (trySwitch back); a refused one is tried again on every tick until BRB is off air (s.brbUp). */
  function leaveBrb(to, reason, ctx) {
    s.prev = null; s.quietSince = null;
    if (!s.brbUp) { enter(to, reason, 'brb', ctx); return; } // the BRB scene never went on air: the normal path
    enter(to, reason, 'brb', ctx, { switchTo: false });
    s.backWhy = reason;
    trySwitch(backRole(ctx), 'brb', reason, ctx, true, true);
  }

  function enter(to, reason, move, ctx, { switchTo = true, urgent = false } = {}) {
    const from = s.state;
    s.pending = null;
    s.state = to;
    s.since = now();
    if (to !== from) s.rot = { ...freshRot(), lastScene: s.rot.lastScene }; // rotation starts over in each match
    note({ kind: 'state', from, to, reason });
    // D519: into a match with the rotation on, a random rotation scene instead of the first gameplay scene
    const scene = switchTo && to === 'match' && rotActive(ctx) && cfg.stateRole.match === 'gameplay' ? pickScene(ctx) ?? rotScenes(ctx)[0] : null;
    if (switchTo) trySwitch(cfg.stateRole[to] ?? null, move, reason, ctx, urgent, false, scene);
    else s.waiting = null;
    if (scene && s.onAirScene === scene) s.rot.nextAt = now() + randMs(ctx);
  }
  /** A state change after a hold (no flapping on one misread frame); a newer proposal replaces it. */
  function propose(to, reason, move, holdSec, ctx) {
    if (holdSec <= 0) { enter(to, reason, move, ctx); return; }
    if (s.pending?.to === to) return;
    s.pending = { to, reason, move, dueAt: now() + holdSec * 1000 };
    note({ kind: 'hold', to, reason, why: `held ${holdSec} s before the switch` });
  }

  return {
    /** The live state from the status tick. resumed: already live when the studio started (no Starting soon). */
    live(isLive, ctx, { resumed = false } = {}) {
      if (isLive && !live()) {
        s.matchOpen = false; s.prev = null; s.quietSince = null; s.onAirRole = null; s.onAirScene = null; s.lastSwitchAt = -Infinity;
        s.brbUp = false; s.leftBrbTo = null; s.backWhy = null;
        if (resumed) enter('lobby', 'already live when the studio started', 'match', ctx, { switchTo: false });
        else enter('starting', 'the stream went live', 'starting', ctx, { urgent: true });
      } else if (!isLive && live()) {
        enter('off-air', 'the stream ended', null, ctx, { switchTo: false });
        if (s.userPaused || s.pausedUntil > now()) note({ kind: 'resume', why: 'the pause ends with the stream' });
        s.userPaused = false; s.pausedUntil = 0; s.onAirRole = null; s.onAirScene = null; s.prev = null; s.brbUp = false; s.leftBrbTo = null;
      }
      return take();
    },
    /** A live gameplay event (D494: { event, status, atMs, seq }). Names map to signals by data (signals.*). */
    game(ev, ctx) {
      const name = typeof ev?.event === 'string' ? ev.event : '';
      if (!live() || !EVENT_RE.test(name)) return take();
      const why = `${name} seen (${ev.status === 'verified' ? 'verified' : 'unverified'} detector)`;
      if (cfg.moment.killChainEvents.includes(name)) s.lastChainAt = now();
      if (s.state === 'brb') { leaveBrb(s.prev ?? 'lobby', `back from BRB: ${why}`, ctx); return take(); }
      rotGame(name, why, ctx); // D519 actions (match state only)
      if (cfg.signals.matchEnd.includes(name)) {
        s.matchOpen = false;
        if (s.state === 'match') propose('post-match', why, 'match', cfg.holds.matchEndHoldSec, ctx);
        else if (s.pending?.to === 'match') { s.pending = null; note({ kind: 'state', from: s.state, to: s.state, reason: `${why}: the held match switch is dropped` }); }
      } else if (cfg.signals.matchStart.includes(name)) {
        s.matchOpen = true;
        if (s.state === 'lobby') propose('match', why, 'match', cfg.holds.matchStartHoldSec, ctx);
      }
      return take();
    },
    /** A detector hook (AUTO_HOOKS). One that is not available in the data is logged and ignored. */
    hook(name, ctx) {
      if (!AUTO_HOOKS.includes(name)) return take();
      if (!cfg.signals.hooks[name]) { note({ kind: 'skip', reason: `hook ${name}`, why: 'this hook has no detector yet (available false)' }); return take(); }
      if (!live()) return take();
      if (name === 'lobby-screen') {
        s.matchOpen = false;
        if (s.state === 'starting') enter('lobby', 'the lobby screen', 'starting', ctx);
        else if (s.state === 'post-match' || s.state === 'match') propose('lobby', 'the lobby screen', 'match', cfg.holds.matchEndHoldSec, ctx);
      } else if (name === 'match-start') {
        s.matchOpen = true;
        if (s.state === 'lobby' || s.state === 'post-match') propose('match', 'a match started', 'match', cfg.holds.matchStartHoldSec, ctx);
      }
      return take();
    },
    /** Away signals from the tick: micQuietMs (how long the mic has been quiet, null = not read), and the picture as
     *  pictureStillMs (how long the game picture has been still, 0 = it moves, null = no measure) or, older callers,
     *  pictureStill (true = still long enough / false = moves / null). BRB needs the mic quiet AND the picture still for
     *  brb.quietMinutes (needStillPicture) or the mic alone. In BRB, a measure that BRB needs and that is lost (null)
     *  brings the stream back, as a moving mic or picture does: BRB never holds on a missing measure. */
    activity({ micQuietMs = null, pictureStill = null, pictureStillMs = null } = {}, ctx) {
      if (!live() || s.state === 'starting' || s.state === 'ending') return take();
      const needMs = cfg.brb.quietMinutes * 60_000;
      let still = pictureStill === true ? true : pictureStill === false ? false : null; // true | 'short' | false | null
      if (typeof pictureStillMs === 'number' && Number.isFinite(pictureStillMs)) still = pictureStillMs >= needMs ? true : pictureStillMs <= 0 ? false : 'short';
      const quiet = typeof micQuietMs === 'number' && micQuietMs >= needMs;
      const away = quiet && (cfg.brb.needStillPicture ? still === true : still !== false);
      if (s.state === 'brb') {
        let why = null;
        if (typeof micQuietMs === 'number' && micQuietMs === 0) why = 'back from BRB: the mic is active';
        // a still time under the BRB time means the picture moved since BRB began (the tick may miss the moving sample)
        else if (still === false || (still === 'short' && cfg.brb.needStillPicture)) why = 'back from BRB: the picture moves';
        else if (micQuietMs === null) why = 'back from BRB: the mic is not read any more';
        else if (cfg.brb.needStillPicture && still === null) why = 'back from BRB: the picture is not measured any more';
        if (why) leaveBrb(s.prev ?? 'lobby', why, ctx);
      } else if (away) {
        s.prev = s.state;
        enter('brb', `the mic was quiet for ${cfg.brb.quietMinutes} min${cfg.brb.needStillPicture ? ' and the picture was still' : ''}`, 'brb', ctx);
      }
      return take();
    },
    /** Timers: held state changes, Starting soon time, post-match time, a switch waiting for a moment to pass. */
    tick(ctx) {
      const t = now();
      if (s.pending && t >= s.pending.dueAt) { const p = s.pending; s.pending = null; enter(p.to, p.reason, p.move, ctx); }
      if (s.state === 'starting' && t - s.since >= cfg.holds.startingSec * 1000) {
        enter(s.matchOpen ? 'match' : 'lobby', `Starting soon ran ${cfg.holds.startingSec} s${s.matchOpen ? ' and a match is on' : ''}`, 'starting', ctx);
      } else if (s.state === 'post-match' && t - s.since >= cfg.holds.postMatchToLobbySec * 1000) {
        enter('lobby', `the result showed ${cfg.holds.postMatchToLobbySec} s`, 'match', ctx);
      } else if (s.brbUp && s.state !== 'brb' && s.state !== 'ending' && !s.userPaused && t >= s.pausedUntil && rolesOf(ctx).has(backRole(ctx))) {
        // the BRB scene is still on air after BRB ended (a refused or failed switch): try again on every tick
        trySwitch(backRole(ctx), 'brb', `${s.backWhy ?? 'back from BRB'} (again: the BRB scene is still on air)`, ctx, true, true);
      } else if (s.waiting) {
        const w = s.waiting;
        const m = w.move !== 'ending' ? momentOf(ctx) : null;
        const dwell = t - s.lastSwitchAt < cfg.holds.minDwellSec * 1000;
        if (!m && !dwell) trySwitch(w.role, w.move, `${w.reason} (after: ${w.why})`, ctx, false, false, w.scene ?? null);
      }
      if (s.state === 'match') rotTick(ctx); // D519
      return take();
    },
    /** The user clicked a scene (role: that scene's role or null; sceneId: the scene): automatic switching pauses for
     *  the set minutes. */
    manual(role, ctx, sceneId = null) {
      if (!live()) return take(); // off air the user is setting up: Go live still starts with Starting soon
      s.pausedUntil = now() + pauseMs();
      s.waiting = null; s.pending = null;
      s.onAirRole = SCENE_ROLES.includes(role) ? role : null;
      s.onAirScene = typeof sceneId === 'string' ? sceneId : null;
      s.rot.hold = null;
      s.brbUp = false; s.leftBrbTo = null; // the user's own pick is never forced off air
      note({ kind: 'pause', why: `you picked a scene${role ? ` (${role})` : ''}: automatic switching waits until ${iso(s.pausedUntil)}` });
      void ctx;
      return take();
    },
    pause() { if (!s.userPaused) { s.userPaused = true; s.waiting = null; note({ kind: 'pause', why: 'Pause automatic scenes' }); } return take(); },
    resume() {
      if (s.userPaused || s.pausedUntil > now()) { s.userPaused = false; s.pausedUntil = 0; note({ kind: 'resume', why: 'Resume automatic scenes' }); }
      return take();
    },
    /** The user clicked End stream. -> { switched, entries }: switched true when the Ending scene was asked for. */
    endRequested(ctx) {
      if (!live() || s.state === 'ending') return { switched: false, entries: take() };
      enter('ending', 'you clicked End stream', 'ending', ctx);
      const entries = take();
      return { switched: entries.some((e) => e.kind === 'switch'), entries };
    },
    /** A switch that the host refused: the scene on air is not known any more. */
    failed(role, why) {
      if (s.leftBrbTo === role && !s.brbUp && s.onAirRole === role) { s.brbUp = true; s.onAirRole = 'brb'; } // still BRB on air: tick tries again
      else if (s.onAirRole === role) { s.onAirRole = null; if (role === 'brb') s.brbUp = false; }
      s.onAirScene = null;
      note({ kind: 'failed', role, why: String(why).slice(0, 120) }); return take(); },
    /** A decision made by the caller (e.g. 'switched' with the scene id, 'skip' already on air), logged the same way. */
    record(e) {
      if (isPlain(e) && (e.kind === 'switched' || e.kind === 'onair') && e.role === s.leftBrbTo) s.leftBrbTo = null; // BRB is off air now
      if (isPlain(e) && (e.kind === 'switched' || e.kind === 'onair') && typeof e.scene === 'string') s.onAirScene = e.scene;
      note(isPlain(e) ? { kind: String(e.kind ?? 'note').slice(0, 16), ...Object.fromEntries(Object.entries(e).filter(([k]) => k !== 'kind' && k !== 'at' && k !== 'state')) } : { kind: 'note' }); return take(); },
    view() {
      return { state: s.state, sinceMs: s.since, paused: paused(), userPaused: s.userPaused, pausedUntilMs: s.pausedUntil > now() ? s.pausedUntil : null,
        onAirRole: s.onAirRole, onAirScene: s.onAirScene, brbOnAir: s.brbUp, pending: s.pending ? { to: s.pending.to, dueAtMs: s.pending.dueAt } : null, waiting: s.waiting ? { role: s.waiting.role, why: s.waiting.why } : null,
        rotation: s.state === 'match' ? { nextAtMs: s.rot.nextAt, hold: s.rot.hold ? { what: s.rot.hold.what, untilMs: s.rot.hold.until } : null, busy: now() < s.rot.busyUntil } : null };
    },
    log: () => log.slice(),
  };
}
