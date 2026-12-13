// SPDX-License-Identifier: GPL-3.0-or-later
// Automatic scenes (D511, show presets S1+S2): the studio UI server side of services/event-core/auto-scenes.mjs. It
// reads the signals, feeds the state machine on every status tick and runs the switches it asks for. Nothing here goes
// live: it only switches scenes while the user's own stream runs.
//
// Signals (all existing; nothing guessed):
//   live           host.status live (the status tick)
//   game events    D494 live gameplay events, read from the overlay child's stats (host overlay.stats game.recent,
//                  app/host/overlay/child.mjs) every poll.gameMs while live; each event once (event, status, atMs, seq)
//   camera pop     host.status campop.up (D487/D491: a pop or takeover moving the camera now)
//   SITREP         overlay.stats sitrep.up (D500: a briefing/debrief card or a SITREP line on screen)
//   stream brake   <dataDir>/live/stream-brake.json (D494, readBrakeState)
//   mic            campop.voiceLevels (the voice trigger's meter, levels only) every poll.micMs, only when the data sets
//                  brb.mic.quietLevel (null in the committed data: BRB does not fire on the mic yet)
//   picture        <dataDir>/live/picture-still.state.json (D511 BRB, written by the live clipper's picture-still meter,
//                  services/clip/picture_still.py: stillMs, numbers only), read every tick while the data marks the
//                  picture-still hook available and the BRB switch is on; a file older than brb.picture.staleSec is
//                  "no measure" (the clipper is not scanning)
//   hooks          lobby-screen, match-start: hook(name) for detectors that do not exist yet; refused while the data
//                  marks them available false
// BRB measurement log (D511, brb.measure.log): while live with automatic scenes and the BRB switch on, every poll.micMs
// one line in <dataDir>/live/brb-measure/<date>.jsonl { at, state, mic: { n, min, p50, p90, max } | null, picture:
// { stillMs, mad } | null }: the mic meter's levels over time next to the picture measure, so the mic quiet level can be
// measured on the next stream (numbers only; no audio, no chat, no names). Files older than brb.measure.keepDays go.
// Mic quiet time counts only across measured polls: the mic not wanted, a missed or empty read, or a gap over two polls
// starts it over.
// Switching: the first scene (project order) with the state's role, through opts.activate = the user click path in
// server.mjs (the scene's own transition is set first). A scene already on air is not activated again.
// Roles: per scene, the user's pick in Settings > Show, else the guess from the scene template or the name; picks are
// saved per project in <dataDir>/auto-scenes.json { version: 1, pauseMinutes?, projects: { <project id>: { roles:
// { <scene id>: role | null } } } } (null: the user said "no role").
// End stream (move ending): Stop / End all while live with an Ending scene: the Ending scene goes on air, the stream
// stops ending.holdSec later (endRequested). A second Stop / End all click in that time stops at once.
// Log: every decision in memory (GET /ui/api/auto-scenes, last 60) and in <dataDir>/live/auto-scenes/<date>.jsonl
// (scene ids, roles, reasons and times; never chat text or names).
//
// Routes:
//   GET  /ui/api/auto-scenes          { on, moves, roles, scenes: [{ id, name, role, from, guess }], view, pauseMinutes,
//                                       pauseRange, hooks, endingHoldSec, config: { version, status }, log, error }
//   POST /ui/api/auto-scenes/role     { scene, role: <role> | null | 'auto' }   one scene's role ('auto': the guess)
//   POST /ui/api/auto-scenes/pause    {}   Pause automatic scenes (until Resume, or the stream ends)
//   POST /ui/api/auto-scenes/resume   {}   Resume (also ends the pause after a scene click)
//   POST /ui/api/auto-scenes/settings { pauseMinutes }   minutes a scene click pauses switching
//   POST /ui/api/auto-scenes/just-chatting {}   theme packs TP2/TP4 (D523): put the Just Chatting scene on air, only
//        while live in the lobby state (the user's decision: Just Chatting is manual and only from the Lobby). It is the
//        user's click: it goes through the click path and pauses automatic scenes like any scene click. The scene: the
//        first made from the just-chatting template (origin sc-just-chatting-), else the first named "Just chatting".
//   POST /ui/api/auto-scenes/rotation { minSec?, maxSec?, scenes?, timers?, actions?, motion? }   D519 gameplay rotation:
//        the random range (all projects), and per project the ticked scenes, the fixed timers [{ scene, everySec,
//        forSec }], the action rules { <kill-streak|death|win>: { on?, scene?: id | null (the tag's scene), holdSec? } }
//        and the motion rule { on?, scene? }. Saved in <dataDir>/auto-scenes.json; the next tick uses them (no restart).
// Gameplay rotation (D519): every tick the machine gets ctx.rotation { scenes, minSec, maxSec, timers, actions, motion }
// resolved here: ticked scenes (default: the scenes added from the gameplay-rotation pack, by their tag), each action's
// scene (the user's pick, else the first scene with the rule's tag), and motion.mad from the picture-still state (read
// while the rotation switch is on and the data marks picture-still available). A switch with a scene id runs that scene.

import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AUTO_HOOKS, AUTO_MOVES, ROTATION_ACTIONS, SCENE_ROLES, createAutoMachine, loadAutoScenesConfig, resolveRoles, rotationTag, sceneForRole } from '../event-core/auto-scenes.mjs';
import { readBrakeState } from './stream-brake.mjs';

export const AUTO_SCENES_FILE = 'auto-scenes.json';
export const AUTO_SCENES_FLAG = 'auto-scenes';
export const MOVE_FLAGS = Object.freeze({ starting: 'auto-scenes-starting', match: 'auto-scenes-match', brb: 'auto-scenes-brb', ending: 'auto-scenes-ending', rotation: 'auto-scenes-rotation' });
export const AUTO_SCENES_ROUTES = Object.freeze(['/ui/api/auto-scenes', '/ui/api/auto-scenes/role', '/ui/api/auto-scenes/pause', '/ui/api/auto-scenes/resume', '/ui/api/auto-scenes/settings', '/ui/api/auto-scenes/rotation', '/ui/api/auto-scenes/just-chatting']);
const JUST_CHATTING_RE = /^sc-just-chatting-[0-9a-f]{6,64}$/;
/** D523: after this long in the lobby the on-air bar suggests Just Chatting once (agent default, plan 2026-12-13). */
export const JUST_CHATTING_SUGGEST_MS = 5 * 60_000;
/** The Just Chatting scene of a project: from its template first, else by name; null when there is none. */
export function justChattingScene(scenes) {
  const list = (Array.isArray(scenes) ? scenes : []).filter((x) => typeof x?.id === 'string');
  const tpl = list.find((x) => (x.origin?.importer === 'scene-package' && typeof x.origin.id === 'string' && JUST_CHATTING_RE.test(x.origin.id)) || JUST_CHATTING_RE.test(x.id));
  if (tpl) return tpl.id;
  return list.find((x) => String(x.name ?? '').toLowerCase().replace(/\((h|v)\)/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim() === 'just chatting')?.id ?? null;
}
const SCENE_ID = /^[a-z][a-z0-9_-]{0,63}$/;
const EVENT_RE = /^[a-z][a-z0-9-]{0,31}$/;
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function readAutoScenesFile(dataDir) {
  try {
    const j = JSON.parse(readFileSync(path.join(dataDir, AUTO_SCENES_FILE), 'utf8'));
    return isPlain(j) && isPlain(j.projects) ? j : { version: 1, projects: {} };
  } catch { return { version: 1, projects: {} }; }
}
function writeAutoScenesFile(dataDir, j) {
  mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, AUTO_SCENES_FILE);
  writeFileSync(`${file}.tmp`, `${JSON.stringify(j, null, 2)}\n`);
  renameSync(`${file}.tmp`, file);
}

/** New D494 game events in overlay.stats game.recent, oldest first, each once (key seq:atMs kept in seen, at most 256).
 *  first: the first read after going live only marks what is there (events from before are not replayed). */
export function newGameEvents(game, seen, { first = false } = {}) {
  const list = Array.isArray(game?.recent) ? game.recent : [];
  const out = [];
  for (const e of list) {
    if (!isPlain(e) || typeof e.event !== 'string' || !EVENT_RE.test(e.event) || !Number.isFinite(e.seq) || !Number.isFinite(e.atMs)) continue;
    const k = `${e.seq}:${e.atMs}`;
    if (seen.has(k)) continue;
    seen.add(k);
    if (!first) out.push({ event: e.event, status: e.status === 'verified' ? 'verified' : 'unverified', atMs: e.atMs, seq: e.seq });
  }
  while (seen.size > 256) seen.delete(seen.values().next().value);
  return out;
}

export const PICTURE_STILL_FILE = path.join('live', 'picture-still.state.json'); // the live state, not the data/live config

/** The live clipper's picture-still state (<dataDir>/live/picture-still.state.json) -> { stillMs, mad } while it is at most
 *  staleMs old, else null. stillMs: a whole number of ms (0 = the picture moves) or null (the meter is starting over). */
export function readPictureStill(dataDir, nowMs, staleMs) {
  if (typeof dataDir !== 'string') return null;
  try {
    const j = JSON.parse(readFileSync(path.join(dataDir, PICTURE_STILL_FILE), 'utf8'));
    if (!isPlain(j) || j.v !== 1 || !Number.isFinite(j.atMs) || nowMs - j.atMs > staleMs || j.atMs - nowMs > staleMs) return null;
    const stillMs = Number.isSafeInteger(j.stillMs) && j.stillMs >= 0 ? j.stillMs : null;
    return { stillMs, mad: typeof j.mad === 'number' && Number.isFinite(j.mad) ? j.mad : null };
  } catch { return null; }
}

/** Mic meter levels -> { n, min, p50, p90, max } (6 decimals), or null for none. */
export function levelSummary(levels) {
  const xs = (Array.isArray(levels) ? levels : []).filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b);
  if (!xs.length) return null;
  const q = (p) => xs[Math.min(xs.length - 1, Math.floor(p * xs.length))];
  const r = (v) => Math.round(v * 1e6) / 1e6;
  return { n: xs.length, min: r(xs[0]), p50: r(q(0.5)), p90: r(q(0.9)), max: r(xs[xs.length - 1]) };
}

/** opts: { host: { call }, flags?: { isOn }, dataDir?, projectFile: () => string | null, json, activate: async ({ scene })
 *  => result, log?, now?, cfg?, configFile?, setTimer?, clearTimer? } */
export function createAutoScenes(opts) {
  const now = opts.now ?? Date.now;
  const setTimer = opts.setTimer ?? setTimeout;
  const clearTimer = opts.clearTimer ?? clearTimeout;
  const say = opts.log ?? (() => {});
  const flagOn = (id) => { try { return opts.flags?.isOn(id) === true; } catch { return false; } };
  let cfg = null; let cfgError = null;
  try { cfg = opts.cfg ?? loadAutoScenesConfig(opts.configFile); } catch (e) { cfgError = String(e?.message ?? e).slice(0, 200); say(`[studio-ui] auto-scenes: off (${cfgError})`); }
  const userPauseMinutes = () => (typeof opts.dataDir === 'string' ? readAutoScenesFile(opts.dataDir).pauseMinutes : undefined);
  const machine = cfg ? createAutoMachine({ cfg, now, pauseMinutes: userPauseMinutes }) : null;
  let proj = { file: null, mtimeMs: -1, doc: null };
  let started = false;
  let lastHs = null;
  const seen = new Set();
  let gameFirst = true;
  let lastGameAt = -Infinity;
  let sitrepUp = false;
  let lastMad = null; // D519: the picture difference of the last read (motion), null = no measure
  let lastMicAt = -Infinity;
  let micQuietSince = null; let micRead = false;
  let measurePrunedDay = null;
  let endTimer = null; let endAtMs = null; let endRun = null;
  let busy = null; // one sync at a time (a slow host call never stacks ticks)

  function project() {
    const file = opts.projectFile?.() ?? null;
    if (typeof file !== 'string') return null;
    try {
      const m = statSync(file).mtimeMs;
      if (file !== proj.file || m !== proj.mtimeMs) proj = { file, mtimeMs: m, doc: JSON.parse(readFileSync(file, 'utf8')) };
    } catch { /* unreadable: keep the last value */ }
    return proj.file === file ? proj.doc : null;
  }
  const savedRoles = (doc) => {
    if (typeof opts.dataDir !== 'string' || typeof doc?.id !== 'string') return {};
    const per = readAutoScenesFile(opts.dataDir).projects[doc.id];
    return isPlain(per?.roles) ? per.roles : {};
  };
  const rows = () => { const doc = project(); return cfg ? resolveRoles(doc?.scenes, savedRoles(doc), cfg) : []; };
  function context(hs, r = rows()) {
    const live = hs?.live === true;
    return {
      master: flagOn(AUTO_SCENES_FLAG),
      moves: Object.fromEntries(AUTO_MOVES.map((m) => [m, flagOn(MOVE_FLAGS[m])])),
      roles: new Set(r.map((x) => x.role).filter(Boolean)),
      brake: live && typeof opts.dataDir === 'string' ? readBrakeState(opts.dataDir, now()).level : 0,
      moment: { cameraPop: hs?.campop?.up === true, sitrep: sitrepUp },
      rotation: rotation(project(), lastMad),
    };
  }

  // ---- D519 gameplay rotation: the user's picks resolved against the project's scenes ----
  /** -> { minSec, maxSec, scenes, timers, actions, motion, list } (list: every scene with its tag and tick, for Settings). */
  let rotMemo = { doc: undefined, mtimeMs: undefined, val: null };
  /** rotation(doc, mad) cached per project document and settings file change (the poll runs every 2 s). */
  function rotation(doc, mad = null) {
    let mtimeMs = null;
    try { if (typeof opts.dataDir === 'string') mtimeMs = statSync(path.join(opts.dataDir, AUTO_SCENES_FILE)).mtimeMs; } catch { /* no file yet */ }
    if (rotMemo.doc !== doc || rotMemo.mtimeMs !== mtimeMs || !rotMemo.val) rotMemo = { doc, mtimeMs, val: rotationNow(doc) };
    const v = rotMemo.val;
    return { ...v, motion: { ...v.motion, mad } };
  }
  function rotationNow(doc, mad = null) {
    const R = cfg?.rotation;
    if (!R) return { scenes: [], timers: [], actions: {}, motion: { on: false, scene: null, mad: null }, list: [] };
    const file = typeof opts.dataDir === 'string' ? readAutoScenesFile(opts.dataDir) : { projects: {} };
    const per = isPlain(file.projects?.[doc?.id]?.rotation) ? file.projects[doc.id].rotation : {};
    const all = (Array.isArray(doc?.scenes) ? doc.scenes : []).filter((x) => typeof x?.id === 'string')
      .map((x) => ({ id: x.id, name: String(x.name ?? x.id), tag: rotationTag(x, cfg) }));
    const has = (id) => typeof id === 'string' && all.some((x) => x.id === id);
    const ofTag = (tag) => all.find((x) => x.tag === tag)?.id ?? null;
    const ticked = Array.isArray(per.scenes) ? per.scenes.filter(has) : all.filter((x) => x.tag).map((x) => x.id);
    const g = isPlain(file.rotation) ? file.rotation : {};
    const actions = {};
    for (const a of R.actions) {
      const u = isPlain(per.actions?.[a.id]) ? per.actions[a.id] : {};
      actions[a.id] = { on: typeof u.on === 'boolean' ? u.on : a.on, scene: has(u.scene) ? u.scene : ofTag(a.tag), picked: has(u.scene), holdSec: typeof u.holdSec === 'number' ? u.holdSec : a.holdSec };
    }
    const um = isPlain(per.motion) ? per.motion : {};
    const motion = { on: typeof um.on === 'boolean' ? um.on : R.motion.on, scene: has(um.scene) ? um.scene : ofTag(R.motion.tag), picked: has(um.scene), mad };
    const timers = (Array.isArray(per.timers) ? per.timers : []).filter((x) => isPlain(x) && has(x.scene)).map((x) => ({ scene: x.scene, everySec: x.everySec, forSec: x.forSec }));
    return { minSec: typeof g.minSec === 'number' ? g.minSec : R.minSec, maxSec: typeof g.maxSec === 'number' ? g.maxSec : R.maxSec, scenes: ticked, timers, actions, motion,
      list: all.map((x) => ({ ...x, on: ticked.includes(x.id) })) };
  }
  function writeLog(entries) {
    if (!entries.length || typeof opts.dataDir !== 'string') return;
    try {
      const dir = path.join(opts.dataDir, 'live', 'auto-scenes');
      mkdirSync(dir, { recursive: true });
      appendFileSync(path.join(dir, `${new Date(now()).toISOString().slice(0, 10)}.jsonl`), entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
    } catch { /* the memory log still has them */ }
  }
  /** Logs the entries and runs the switches they ask for. -> 'switched' when the last switch ran, 'onair' when its scene
   *  was on air already, else null. */
  async function apply(entries) {
    writeLog(entries);
    let done = null;
    for (const e of entries) {
      if (e.kind !== 'switch') continue;
      done = null;
      const id = typeof e.scene === 'string' ? (project()?.scenes ?? []).find((x) => x?.id === e.scene)?.id ?? null : sceneForRole(rows(), e.role);
      if (!id) { writeLog(machine.failed(e.role, 'no scene has this role now')); continue; }
      const on = Array.isArray(lastHs?.canvases) && lastHs.canvases.some((c) => c?.active === id);
      if (on) { writeLog(machine.record({ kind: 'onair', role: e.role, scene: id, why: 'the scene is on air already' })); done = 'onair'; continue; }
      try {
        await opts.activate({ scene: id });
        writeLog(machine.record({ kind: 'switched', role: e.role, scene: id }));
        done = 'switched';
      } catch (err) {
        writeLog(machine.failed(e.role, err?.code ?? err?.message ?? 'error'));
      }
    }
    return done;
  }

  async function step(hs) {
    const live = hs?.live === true;
    lastHs = hs;
    if (!started) {
      started = true;
      if (live) await apply(machine.live(true, context(hs), { resumed: true }));
      gameFirst = true;
      return;
    }
    await apply(machine.live(live, context(hs)));
    if (!live) {
      if (seen.size || !gameFirst) { seen.clear(); gameFirst = true; }
      sitrepUp = false; micQuietSince = null; micRead = false;
      return;
    }
    const t = now();
    // Nothing to switch (automatic scenes off, or no project scenes): no host reads at all; the state is still kept.
    const acting = flagOn(AUTO_SCENES_FLAG) && rows().length > 0;
    if (!acting) { sitrepUp = false; micRead = false; }
    // D494 game events and the SITREP flag (overlay child stats), every poll.gameMs
    if (acting && t - lastGameAt >= cfg.poll.gameMs) {
      lastGameAt = t;
      let st = null;
      try { st = await opts.host.call('overlay.stats', {}); } catch { st = null; }
      sitrepUp = st?.sitrep?.up === true;
      const evs = newGameEvents(st?.game, seen, { first: gameFirst });
      if (st) gameFirst = false;
      for (const ev of evs) await apply(machine.game(ev, context(hs)));
    }
    // BRB: the mic (only with a quiet level set in the data) and the measurement log, both from one meter read every
    // poll.micMs while the BRB switch is on
    const brbOn = flagOn(MOVE_FLAGS.brb);
    const micWanted = acting && typeof cfg.brb.quietLevel === 'number' && brbOn;
    const logWanted = acting && cfg.brb.measureLog && brbOn;
    const rotOn = acting && flagOn(MOVE_FLAGS.rotation) && cfg.rotation?.motion.busyMad != null; // D519 motion reads the same meter
    const picture = (brbOn || rotOn) && cfg.signals.hooks['picture-still'] ? readPictureStill(opts.dataDir, t, cfg.brb.pictureStaleSec * 1000) : null;
    lastMad = rotOn && typeof picture?.mad === 'number' ? picture.mad : null;
    let micQuietMs = null;
    // quiet time only counts across measured polls: not wanted, a missed or empty read, or a gap starts it over
    if (!micWanted) { micQuietSince = null; micRead = false; }
    if ((micWanted || logWanted) && t - lastMicAt >= cfg.poll.micMs) {
      const gap = t - lastMicAt > 2 * cfg.poll.micMs;
      lastMicAt = t;
      let lv = null;
      try { lv = await opts.host.call('campop.voiceLevels', { ms: cfg.poll.micMs }); } catch { lv = null; }
      const sum = levelSummary(lv?.levels);
      if (micWanted) {
        if (gap) micQuietSince = null;
        if (sum) {
          micRead = true;
          if (sum.max >= cfg.brb.quietLevel) micQuietSince = null; else micQuietSince ??= t;
        } else { micRead = false; micQuietSince = null; }
      }
      if (logWanted) writeMeasure({ at: new Date(t).toISOString(), state: machine.view().state, mic: sum, picture });
    }
    if (micWanted && micRead) micQuietMs = micQuietSince === null ? 0 : t - micQuietSince;
    const ctx = context(hs);
    await apply(machine.activity({ micQuietMs, pictureStillMs: brbOn ? picture?.stillMs ?? null : null }, ctx));
    await apply(machine.tick(ctx));
  }

  /** One line of the BRB measurement log (numbers only). A failed write is dropped (the next poll writes again). Once a
   *  day the files older than brb.measure.keepDays are deleted (only <date>.jsonl names in that folder). */
  function writeMeasure(row) {
    if (typeof opts.dataDir !== 'string') return;
    const day = row.at.slice(0, 10);
    const dir = path.join(opts.dataDir, 'live', 'brb-measure');
    try {
      mkdirSync(dir, { recursive: true });
      appendFileSync(path.join(dir, `${day}.jsonl`), `${JSON.stringify(row)}\n`);
    } catch { /* dropped */ }
    if (day !== measurePrunedDay) {
      measurePrunedDay = day;
      const oldest = new Date(Date.parse(`${day}T00:00:00Z`) - cfg.brb.measureKeepDays * 86_400_000).toISOString().slice(0, 10);
      try {
        for (const f of readdirSync(dir)) {
          const m = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(f);
          if (m && m[1] < oldest) { try { unlinkSync(path.join(dir, f)); } catch { /* next day */ } }
        }
      } catch { /* next day */ }
    }
  }

  /** Status tick (hs = host.status). Never throws; one at a time. */
  async function sync(hs) {
    if (!machine || !isPlain(hs) || busy) return;
    busy = step(hs).catch((e) => say(`[studio-ui] auto-scenes: ${String(e?.message ?? e).slice(0, 120)}`)).finally(() => { busy = null; });
    await busy;
  }

  /** The user clicked a scene (the /ui/api/host scenes.activate route, after the host took it). */
  function manual(sceneId) {
    if (!machine || typeof sceneId !== 'string') return;
    const role = rows().find((r) => r.id === sceneId)?.role ?? null;
    writeLog(machine.manual(role, null, sceneId));
  }

  /** A detector hook (AUTO_HOOKS) for a future detector. Ignored (logged) while the data marks it unavailable. */
  async function hook(name) {
    if (!machine || !AUTO_HOOKS.includes(name)) return;
    await apply(machine.hook(name, context(lastHs)));
  }

  /** Stop / End all while live. run: the stop itself (the click's own path). -> null (stop now, as before) or the
   *  answer for the click: the Ending scene is on air and run() follows ending.holdSec later. */
  async function endRequested(run) {
    if (!machine || !flagOn(AUTO_SCENES_FLAG) || !flagOn(MOVE_FLAGS.ending)) return null;
    if (endTimer) {
      clearTimer(endTimer); endTimer = null; endAtMs = null; endRun = null;
      writeLog(machine.record({ kind: 'end', why: 'End stream clicked again: the stream stops now' }));
      return null;
    }
    if (lastHs?.live !== true) return null;
    const r = machine.endRequested(context(lastHs));
    // only a real switch holds the stop: an Ending scene the user put on air already has been seen, so Stop stops now
    const switched = r.switched ? (await apply(r.entries)) === 'switched' : (writeLog(r.entries), false);
    if (!switched) return null;
    const holdMs = Math.round(cfg.ending.holdSec * 1000);
    endAtMs = now() + holdMs;
    endRun = run;
    endTimer = setTimer(async () => {
      endTimer = null; endAtMs = null; endRun = null;
      if (lastHs?.live !== true) { writeLog(machine.record({ kind: 'end', why: 'the stream had already stopped' })); return; }
      writeLog(machine.record({ kind: 'end', why: `the Ending scene ran ${cfg.ending.holdSec} s: stopping the stream` }));
      try { await run(); } catch (e) {
        writeLog(machine.record({ kind: 'failed', why: `the stop after the Ending scene failed (${String(e?.code ?? e?.message ?? 'error').slice(0, 60)})` }));
        say('[studio-ui] WARNING: auto-scenes: the stop after the Ending scene failed; the stream may still be live');
      }
    }, holdMs);
    const sec = cfg.ending.holdSec;
    return { verdict: 'allow', ending: { holdMs, stopsAtMs: endAtMs }, warning: `Ending scene on air. The stream stops in ${sec} seconds. Click Stop again to stop now.` };
  }

  /** For the status snapshot (numbers and ids only). */
  function view() {
    if (!machine) return null;
    const v = machine.view();
    const justChatting = justChattingScene(project()?.scenes);
    return { state: v.state, paused: v.paused, userPaused: v.userPaused, pausedUntilMs: v.pausedUntilMs, onAirRole: v.onAirRole, endingStopsAtMs: endAtMs,
      justChatting, suggestJustChatting: justChatting !== null && v.state === 'lobby' && now() - v.sinceMs >= JUST_CHATTING_SUGGEST_MS };
  }
  /** What is on screen now that automatic changes must not cut into (theme packs TP4 reads it). */
  const moment = () => ({ cameraPop: lastHs?.campop?.up === true, sitrep: sitrepUp });

  async function handle(method, route, body, res) {
    if (!AUTO_SCENES_ROUTES.includes(route)) return false;
    const { json } = opts;
    if (!machine) { json(res, 503, { error: 'auto-scenes-unavailable', detail: cfgError }); return true; }
    if (method === 'GET' && route === '/ui/api/auto-scenes') {
      const file = typeof opts.dataDir === 'string' ? readAutoScenesFile(opts.dataDir) : {};
      const pm = typeof file.pauseMinutes === 'number' && file.pauseMinutes >= cfg.pause.minMinutes && file.pauseMinutes <= cfg.pause.maxMinutes ? file.pauseMinutes : cfg.pause.manualMinutes;
      json(res, 200, {
        on: flagOn(AUTO_SCENES_FLAG),
        moves: Object.fromEntries(AUTO_MOVES.map((m) => [m, { on: flagOn(MOVE_FLAGS[m]), flag: MOVE_FLAGS[m] }])),
        roles: SCENE_ROLES, scenes: rows(), view: view(), pauseMinutes: pm, pauseRange: { min: cfg.pause.minMinutes, max: cfg.pause.maxMinutes },
        hooks: cfg.signals.hooks, endingHoldSec: cfg.ending.holdSec, config: { version: cfg.version, status: cfg.status }, log: machine.log().slice(-60), error: null,
        rotation: rotationView(),
      });
      return true;
    }
    if (method !== 'POST') return false;
    if (route === '/ui/api/auto-scenes/pause' || route === '/ui/api/auto-scenes/resume') {
      if (!isPlain(body) || Object.keys(body).length) { json(res, 400, { error: 'bad-params' }); return true; }
      writeLog(route.endsWith('/pause') ? machine.pause() : machine.resume());
      json(res, 200, { ok: true, view: view() });
      return true;
    }
    if (typeof opts.dataDir !== 'string') { json(res, 409, { error: 'no-data-dir' }); return true; }
    if (route === '/ui/api/auto-scenes/settings') {
      const v = body?.pauseMinutes;
      if (!isPlain(body) || Object.keys(body).some((k) => k !== 'pauseMinutes') || typeof v !== 'number' || !Number.isInteger(v) || v < cfg.pause.minMinutes || v > cfg.pause.maxMinutes) { json(res, 400, { error: 'bad-params' }); return true; }
      const j = readAutoScenesFile(opts.dataDir);
      j.pauseMinutes = v;
      try { writeAutoScenesFile(opts.dataDir, j); rotMemo.val = null; } catch { json(res, 500, { error: 'not-saved' }); return true; }
      json(res, 200, { ok: true, pauseMinutes: v });
      return true;
    }
    if (route === '/ui/api/auto-scenes/rotation') return rotationRoute(body, res);
    if (route === '/ui/api/auto-scenes/just-chatting') {
      if (!isPlain(body) || Object.keys(body).length) { json(res, 400, { error: 'bad-params' }); return true; }
      if (lastHs?.live !== true || machine.view().state !== 'lobby') { json(res, 409, { error: 'not-in-lobby', text: 'Just Chatting can be switched to from the Lobby while live.' }); return true; }
      const id = justChattingScene(project()?.scenes);
      if (!id) { json(res, 404, { error: 'no-scene', text: 'Add the Just Chatting scene first (Scene builder > Scene templates).' }); return true; }
      try { await opts.activate({ scene: id }); } catch (e) { json(res, 502, { error: 'not-switched', detail: String(e?.code ?? e?.message ?? 'error').slice(0, 80) }); return true; }
      manual(id);
      json(res, 200, { ok: true, scene: id, view: view() });
      return true;
    }
    if (route === '/ui/api/auto-scenes/role') {
      const doc = project();
      if (typeof doc?.id !== 'string') { json(res, 409, { error: 'no-project' }); return true; }
      if (!isPlain(body) || Object.keys(body).some((k) => k !== 'scene' && k !== 'role') || typeof body.scene !== 'string' || !SCENE_ID.test(body.scene)
        || !(body.role === null || body.role === 'auto' || SCENE_ROLES.includes(body.role))) { json(res, 400, { error: 'bad-params' }); return true; }
      if (!(Array.isArray(doc.scenes) && doc.scenes.some((s) => s?.id === body.scene))) { json(res, 404, { error: 'no-scene' }); return true; }
      const j = readAutoScenesFile(opts.dataDir);
      const per = { ...(isPlain(j.projects[doc.id]) ? j.projects[doc.id] : {}) };
      const roles = { ...(isPlain(per.roles) ? per.roles : {}) };
      if (body.role === 'auto') delete roles[body.scene]; else roles[body.scene] = body.role;
      per.roles = roles;
      j.projects[doc.id] = per;
      try { writeAutoScenesFile(opts.dataDir, j); rotMemo.val = null; } catch { json(res, 500, { error: 'not-saved' }); return true; }
      writeLog(machine.record({ kind: 'role', scene: body.scene, role: body.role, why: 'set in Settings > Show' }));
      json(res, 200, { ok: true, scenes: rows() });
      return true;
    }
    return false;
  }

  /** D519: the rotation settings and their limits for Settings > Show. */
  function rotationView() {
    const R = cfg.rotation;
    if (!R) return null;
    const r = rotation(project(), lastMad);
    return { on: flagOn(MOVE_FLAGS.rotation), flag: MOVE_FLAGS.rotation, minSec: r.minSec, maxSec: r.maxSec, limits: R.limits, timerLimits: R.timers, holdLimits: R.holdLimits,
      scenes: r.list, timers: r.timers,
      actions: R.actions.map((a) => ({ id: a.id, label: a.label, events: a.events, minCount: a.minCount, tag: a.tag, ...r.actions[a.id] })),
      motion: { tag: R.motion.tag, busyMad: R.motion.busyMad, ...r.motion }, view: machine.view().rotation };
  }

  /** POST /ui/api/auto-scenes/rotation: validates every part before saving any (400 bad-params, 404 no-scene). */
  function rotationRoute(body, res) {
    const { json } = opts;
    const R = cfg.rotation;
    if (!R) { json(res, 409, { error: 'no-rotation-data' }); return true; }
    const KEYS = ['minSec', 'maxSec', 'scenes', 'timers', 'actions', 'motion'];
    const bad = () => { json(res, 400, { error: 'bad-params' }); return true; };
    if (!isPlain(body) || !Object.keys(body).length || Object.keys(body).some((k) => !KEYS.includes(k))) return bad();
    const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
    const j = readAutoScenesFile(opts.dataDir);
    const g = { ...(isPlain(j.rotation) ? j.rotation : {}) };
    for (const k of ['minSec', 'maxSec']) if (k in body) { if (!int(body[k], R.limits.minSec, R.limits.maxSec)) return bad(); g[k] = body[k]; }
    if ((g.minSec ?? R.minSec) > (g.maxSec ?? R.maxSec)) { json(res, 400, { error: 'bad-range', text: 'The shortest time must not be longer than the longest time.' }); return true; }
    const perKeys = ['scenes', 'timers', 'actions', 'motion'].filter((k) => k in body);
    let doc = null; let per = null;
    if (perKeys.length) {
      doc = project();
      if (typeof doc?.id !== 'string') { json(res, 409, { error: 'no-project' }); return true; }
      const ids = new Set((Array.isArray(doc.scenes) ? doc.scenes : []).map((x) => x?.id));
      const sceneOk = (v) => typeof v === 'string' && SCENE_ID.test(v);
      const p0 = isPlain(j.projects[doc.id]) ? j.projects[doc.id] : {};
      per = { ...(isPlain(p0.rotation) ? p0.rotation : {}) };
      if ('scenes' in body) {
        const v = body.scenes;
        if (!Array.isArray(v) || v.length > 64 || !v.every(sceneOk) || new Set(v).size !== v.length) return bad();
        if (v.some((x) => !ids.has(x))) { json(res, 404, { error: 'no-scene' }); return true; }
        per.scenes = [...v];
      }
      if ('timers' in body) {
        const v = body.timers; const T = R.timers;
        if (!Array.isArray(v) || v.length > T.max) return bad();
        for (const x of v) {
          if (!isPlain(x) || Object.keys(x).some((k) => !['scene', 'everySec', 'forSec'].includes(k)) || !sceneOk(x.scene)
            || !int(x.everySec, T.everyMinSec, T.everyMaxSec) || !int(x.forSec, T.forMinSec, T.forMaxSec)) return bad();
          if (x.forSec >= x.everySec) { json(res, 400, { error: 'bad-timer', text: 'A timer must show its scene for less time than it waits between showings.' }); return true; }
          if (!ids.has(x.scene)) { json(res, 404, { error: 'no-scene' }); return true; }
        }
        per.timers = v.map((x) => ({ scene: x.scene, everySec: x.everySec, forSec: x.forSec }));
      }
      if ('actions' in body) {
        const v = body.actions;
        if (!isPlain(v) || Object.keys(v).some((k) => !ROTATION_ACTIONS.includes(k) || !R.actions.some((a) => a.id === k))) return bad();
        const acts = { ...(isPlain(per.actions) ? per.actions : {}) };
        for (const [id, a] of Object.entries(v)) {
          if (!isPlain(a) || Object.keys(a).some((k) => !['on', 'scene', 'holdSec'].includes(k))) return bad();
          if ('on' in a && typeof a.on !== 'boolean') return bad();
          if ('holdSec' in a && !int(a.holdSec, R.holdLimits.minSec, R.holdLimits.maxSec)) return bad();
          if ('scene' in a && !(a.scene === null || sceneOk(a.scene))) return bad();
          if (typeof a.scene === 'string' && !ids.has(a.scene)) { json(res, 404, { error: 'no-scene' }); return true; }
          const next = { ...(isPlain(acts[id]) ? acts[id] : {}), ...a };
          if (next.scene === null) delete next.scene; // null: the scene with the rule's tag
          acts[id] = next;
        }
        per.actions = acts;
      }
      if ('motion' in body) {
        const a = body.motion;
        if (!isPlain(a) || Object.keys(a).some((k) => !['on', 'scene'].includes(k)) || ('on' in a && typeof a.on !== 'boolean') || ('scene' in a && !(a.scene === null || sceneOk(a.scene)))) return bad();
        if (typeof a.scene === 'string' && !ids.has(a.scene)) { json(res, 404, { error: 'no-scene' }); return true; }
        const next = { ...(isPlain(per.motion) ? per.motion : {}), ...a };
        if (next.scene === null) delete next.scene;
        per.motion = next;
      }
      j.projects[doc.id] = { ...p0, rotation: per };
    }
    if ('minSec' in body || 'maxSec' in body) j.rotation = g;
    try { writeAutoScenesFile(opts.dataDir, j); rotMemo.val = null; } catch { json(res, 500, { error: 'not-saved' }); return true; }
    writeLog(machine.record({ kind: 'rotation', why: `set in Settings > Show: ${Object.keys(body).join(', ')}` }));
    json(res, 200, { ok: true, rotation: rotationView() });
    return true;
  }

  /** Server closing: a stop held for the Ending scene runs now (the user's click asked for it); never throws. */
  async function close() {
    if (!endTimer) return;
    clearTimer(endTimer); endTimer = null; endAtMs = null;
    const run = endRun; endRun = null;
    writeLog(machine.record({ kind: 'end', why: 'the studio server is closing: the stream stops now' }));
    try { await run?.(); } catch { /* the quit flow stops the streams too */ }
  }

  return { sync, manual, hook, endRequested, view, moment, handle, close, machine: () => machine, rows };
}
