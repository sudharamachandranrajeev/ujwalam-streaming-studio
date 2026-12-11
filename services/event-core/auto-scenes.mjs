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
//   match -> post-match      a matchEnd game event (win, loss, mvp), held holds.matchEndHoldSec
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

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const AUTO_STATES = Object.freeze(['off-air', 'starting', 'lobby', 'match', 'post-match', 'brb', 'ending']);
export const SCENE_ROLES = Object.freeze(['starting', 'lobby', 'gameplay', 'brb', 'ending']);
export const AUTO_MOVES = Object.freeze(['starting', 'match', 'brb', 'ending']);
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
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(t) || !SCENE_ROLES.includes(r)) bad(`templateRoles.${t}`);
    templateRoles[t] = r;
  }
  if (!Array.isArray(j.nameRoles)) bad('nameRoles missing');
  const nameRoles = j.nameRoles.map((x, i) => {
    if (!SCENE_ROLES.includes(x?.role) || !Array.isArray(x.words) || !x.words.length || x.words.some((w) => typeof w !== 'string' || !w.trim())) bad(`nameRoles[${i}]`);
    return Object.freeze({ role: x.role, words: Object.freeze(x.words.map((w) => norm(w)).filter(Boolean)) });
  });
  return Object.freeze({ version: String(j.version ?? ''), status: String(j.status ?? ''), stateRole: Object.freeze(stateRole), holds: Object.freeze(holds), ending: Object.freeze(ending),
    pause: Object.freeze(pause), signals: Object.freeze(signals), moment: Object.freeze(moment), brb: Object.freeze(brb), brake: Object.freeze(brake), poll: Object.freeze(poll),
    log: Object.freeze(log), templateRoles: Object.freeze(templateRoles), nameRoles: Object.freeze(nameRoles) });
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
  const ids = [scene?.origin?.importer === 'scene-package' ? scene.origin.id : null, scene?.id].filter((x) => typeof x === 'string');
  let best = null;
  for (const t of Object.keys(cfg.templateRoles)) {
    if (ids.some((id) => id.startsWith(`sc-${t}-`)) && (!best || t.length > best.length)) best = t;
  }
  if (best) return { role: cfg.templateRoles[best], from: 'template' };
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
  };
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
  function trySwitch(role, move, reason, ctx, urgent = false, back = false) {
    s.waiting = null;
    if (!role) return false;
    if (role === s.onAirRole) { note({ kind: 'skip', role, move, reason, why: `the ${role} scene is already on` }); return false; }
    // Leaving BRB undoes an automatic switch, so the master and BRB switches, the brake, moments and the dwell time do not
    // hold it: BRB must never stay on air after the streamer is back. Only the user's own Pause holds it.
    if (!back && ctx?.master !== true) { note({ kind: 'skip', role, move, reason, why: 'automatic scenes are off' }); return false; }
    if (!back && ctx?.moves?.[move] !== true) { note({ kind: 'skip', role, move, reason, why: `the ${move} switch is off` }); return false; }
    if (s.userPaused) { note({ kind: 'skip', role, move, reason, why: 'paused (Pause automatic scenes)' }); return false; }
    const user = move === 'ending'; // the user's own End stream click
    if (!user && now() < s.pausedUntil) { note({ kind: 'skip', role, move, reason, why: `paused after your scene click until ${iso(s.pausedUntil)}` }); return false; }
    if (!rolesOf(ctx).has(role)) { note({ kind: 'skip', role, move, reason, why: `no scene has the role ${role}` }); return false; }
    const brake = Number.isInteger(ctx?.brake) ? ctx.brake : 0;
    if (!back && brake >= cfg.brake.blockAtLevel && !cfg.brake.allowRoles.includes(role)) { note({ kind: 'skip', role, move, reason, why: `the stream brake holds (level ${brake})` }); return false; }
    if (!urgent && !user && !back) {
      const m = momentOf(ctx);
      const dwell = now() - s.lastSwitchAt < cfg.holds.minDwellSec * 1000 ? `the last automatic switch was under ${cfg.holds.minDwellSec} s ago` : null;
      if (m || dwell) { s.waiting = { role, move, reason, why: m ?? dwell }; note({ kind: 'wait', role, move, reason, why: m ?? dwell }); return false; }
    }
    if (role === 'brb') s.brbUp = true;
    else if (s.brbUp) { s.brbUp = false; s.leftBrbTo = role; }
    else s.leftBrbTo = null;
    s.onAirRole = role;
    s.lastSwitchAt = now();
    note({ kind: 'switch', role, move, reason });
    return true;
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
    note({ kind: 'state', from, to, reason });
    if (switchTo) trySwitch(cfg.stateRole[to] ?? null, move, reason, ctx, urgent);
    else s.waiting = null;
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
        s.matchOpen = false; s.prev = null; s.quietSince = null; s.onAirRole = null; s.lastSwitchAt = -Infinity;
        s.brbUp = false; s.leftBrbTo = null; s.backWhy = null;
        if (resumed) enter('lobby', 'already live when the studio started', 'match', ctx, { switchTo: false });
        else enter('starting', 'the stream went live', 'starting', ctx, { urgent: true });
      } else if (!isLive && live()) {
        enter('off-air', 'the stream ended', null, ctx, { switchTo: false });
        if (s.userPaused || s.pausedUntil > now()) note({ kind: 'resume', why: 'the pause ends with the stream' });
        s.userPaused = false; s.pausedUntil = 0; s.onAirRole = null; s.prev = null; s.brbUp = false; s.leftBrbTo = null;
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
        if (!m && !dwell) trySwitch(w.role, w.move, `${w.reason} (after: ${w.why})`, ctx);
      }
      return take();
    },
    /** The user clicked a scene (role: that scene's role or null): automatic switching pauses for the set minutes. */
    manual(role, ctx) {
      if (!live()) return take(); // off air the user is setting up: Go live still starts with Starting soon
      s.pausedUntil = now() + pauseMs();
      s.waiting = null; s.pending = null;
      s.onAirRole = SCENE_ROLES.includes(role) ? role : null;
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
      note({ kind: 'failed', role, why: String(why).slice(0, 120) }); return take(); },
    /** A decision made by the caller (e.g. 'switched' with the scene id, 'skip' already on air), logged the same way. */
    record(e) {
      if (isPlain(e) && (e.kind === 'switched' || e.kind === 'onair') && e.role === s.leftBrbTo) s.leftBrbTo = null; // BRB is off air now
      note(isPlain(e) ? { kind: String(e.kind ?? 'note').slice(0, 16), ...Object.fromEntries(Object.entries(e).filter(([k]) => k !== 'kind' && k !== 'at' && k !== 'state')) } : { kind: 'note' }); return take(); },
    view() {
      return { state: s.state, sinceMs: s.since, paused: paused(), userPaused: s.userPaused, pausedUntilMs: s.pausedUntil > now() ? s.pausedUntil : null,
        onAirRole: s.onAirRole, brbOnAir: s.brbUp, pending: s.pending ? { to: s.pending.to, dueAtMs: s.pending.dueAt } : null, waiting: s.waiting ? { role: s.waiting.role, why: s.waiting.why } : null };
    },
    log: () => log.slice(),
  };
}
