// SPDX-License-Identifier: GPL-3.0-or-later
// Live game effects (D493, gameplay live-fx plan 2026-12-06, wave 1). Node stdlib only.
//
// Decides which live game effect plays when, in which look, and hands each one to the shared effect guards before the
// page ujwalam-live-fx draws it. Moments come only from events that are live today:
//   - D494 live gameplay events (onGame: the 'game' frame data, about 1-2 s after the moment): a medal plays the moment
//     at once (one per chain), a kill fills the hype meter;
//   - a kill-chain save: the host tells the overlay child {"op":"hype","kind":"kill"} when the live clipper adds its
//     marker (source clip); the clipper's saves.jsonl row (medal labels, replay files) is read right after. With a game
//     moment just played it adds only the replay; without game events it plays the whole moment (the fallback);
//   - a D489 voice callout word (event-core voice.callout: the matched word only);
//   - chat messages, counted only (never read) for the hype meter.
// Per moment: the hype meter gains; a big moment (a medal weighing at least the Fury Kill weight of the
// approved clip ranking) plays the takeover, any other save one burst from the moment pool (fountain or arcs); then
// the instant replay of the saved file. Every effect passes the guards (budget, region, queue, flash rule); a queued
// one is sent when the guards release it (deliver), so nothing stacks.
// Looks (effect sets): registry presets of live-fx-look, picked per stream or per moment from the switched-on ones with
// the seeded pool and no repeat of the last one. Each cue carries the look's token names; the page reads the values.
// Frames to the page (bridge bus type 'livefx', effects scope):
//   { seq, effect: 'takeover'|'replay'|'voice'|'hype-level'|'fountain'|'arcs', look: { id, palette }, params, ... }
//   { seq, effect: 'hype-state', look, params, value (0..100), level } | { seq, effect: 'hype-state', off: true }
// The replay file is never named to the page: a random token maps to the file of a saves.jsonl row (only a file
// directly in the host's replay folder, opts.replayDir), and the static server serves /_ujwalam/livefx-replay/<token>
// only through replayFile(token), for replayFile.tokenMs after the cue.
// Stream brake (D494, onBrake): at level 2 the guards refuse the heavy effects; the hype meter sends no state frames
// (the page also gets the 'brake' frame and pauses its own loops). Every cue carries maxMs, the guard's duration, and
// the page fits its timeline into it, so the guards always cover what is on screen.

import { createHash, randomBytes } from 'node:crypto';
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool, mulberry32 } from './guards.mjs';
import { KILL_SOUNDS_PATH, listKillSounds } from './kill-sounds.mjs';
import { createEffectLooks } from '../looks/effects.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const DEFAULT_LIVEFX_FILE = path.join(REPO, 'data', 'effects', 'live-fx.json');
export const DEFAULT_REGISTRY = path.join(REPO, 'registry');
export const DEFAULT_RANKING_FILE = path.join(REPO, 'data', 'clip', 'ranking.json');
export const LIVEFX_KEYS = Object.freeze([
  'takeover', 'replay', 'voice', 'hype', 'fountain', 'arcs',
  'kill-slam', 'spark-hit', 'medal-mirror',
  'flame-meter', 'streak-ring', 'heat-glow', 'stats-chip',
  'death-scrim', 'revenge-plate', 'death-counter',
  'match-wipe', 'match-summary', 'mvp-crown', 'win-ribbon',
  'reactive-border', 'ember-atmo', 'lock-victory',
  'kill-stinger', 'chat-predict', 'bounty', 'clutch',
]);
export const PALETTE_ROLES = Object.freeze(['a', 'b', 'c', 'deep', 'hot', 'arc', 'text']);
export const REPLAY_PATH = '/_ujwalam/livefx-replay/';
export const REPLAY_TOKEN = /^[a-f0-9]{16}$/;
export const MAX_PREDICT_VOTERS = 2000;
const SAFE_SOUND_URL = /^\/_ujwalam\/kill-sounds\/[A-Za-z0-9][A-Za-z0-9._-]{0,115}\.(ogg|wav|mp3)$/i;
const ID = /^[a-z0-9][a-z0-9-]{0,47}$/;
const GUARD = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const TOKEN_NAME = /^--[a-z0-9-]{1,40}$/;
const WORD = /^[A-Z0-9][A-Z0-9 '-]{0,31}$/;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Throws RangeError listing every problem. Returns the config. */
export function validateLiveFxConfig(c) {
  const errs = [];
  const bad = (m) => errs.push(m);
  if (!isObj(c)) throw new RangeError('live-fx: not an object');
  if (c.version !== 1) bad('version must be 1');
  if (!Number.isInteger(c.seed)) bad('seed must be an integer');
  if (!isObj(c.flags) || !ID.test(c.flags.master ?? '') || !ID.test(c.flags.perMoment ?? '')) bad('flags.master and flags.perMoment must be flag ids');
  if (!isObj(c.effects)) bad('effects must be an object');
  else for (const k of LIVEFX_KEYS) {
    const e = c.effects[k];
    if (!isObj(e) || !ID.test(e.flag ?? '') || !ID.test(e.preset ?? '') || !GUARD.test(e.guard ?? '')) bad(`effects.${k} needs flag, preset and guard`);
  }
  if (!isObj(c.looks) || !ID.test(c.looks.pool ?? '') || !isObj(c.looks.flags) || !Object.keys(c.looks.flags).length) bad('looks needs pool and flags');
  else for (const [p, f] of Object.entries(c.looks.flags)) if (!ID.test(p) || !ID.test(f)) bad(`looks.flags.${p}`);
  if (!isObj(c.moment) || !ID.test(c.moment.pool ?? '')) bad('moment.pool');
  if (!isObj(c.bigMoment) || typeof c.bigMoment.detector !== 'string' || typeof c.bigMoment.atLeast !== 'string') bad('bigMoment needs detector and atLeast');
  if (!isObj(c.saves) || !(c.saves.pollMs >= 20 && c.saves.pollMs <= 2000) || !(c.saves.waitMs >= 0 && c.saves.waitMs <= 30_000)) bad('saves.pollMs 20..2000 and waitMs 0..30000');
  if (!isObj(c.replayFile) || typeof c.replayFile.pattern !== 'string' || !(Number.isInteger(c.replayFile.keep) && c.replayFile.keep >= 1 && c.replayFile.keep <= 32)) bad('replayFile needs pattern and keep 1..32');
  else { try { new RegExp(c.replayFile.pattern); } catch { bad('replayFile.pattern is not a regular expression'); } }
  if (!(c.hypeStateMs >= 50 && c.hypeStateMs <= 5000)) bad('hypeStateMs 50..5000');
  if (isObj(c.replayFile) && !(Number.isInteger(c.replayFile.tokenMs) && c.replayFile.tokenMs >= 5000 && c.replayFile.tokenMs <= 600_000)) bad('replayFile.tokenMs 5000..600000');
  if (!isObj(c.game) || !(c.game.chainMs >= 1000 && c.game.chainMs <= 120_000) || !(c.game.coverMs >= c.game.chainMs && c.game.coverMs <= 300_000)) bad('game.chainMs 1000..120000 and coverMs chainMs..300000');
  if (isObj(c.game) && c.game.deathFWindowMs !== undefined && !(c.game.deathFWindowMs >= 1000 && c.game.deathFWindowMs <= 60_000)) bad('game.deathFWindowMs 1000..60000');
  if (isObj(c.game) && c.game.streakMilestones !== undefined && (!Array.isArray(c.game.streakMilestones) || !c.game.streakMilestones.every((n) => Number.isInteger(n) && n >= 2 && n <= 100))) bad('game.streakMilestones ints 2..100');
  if (errs.length) throw new RangeError(`live-fx: ${errs.join('; ')}`);
  return c;
}

/** Preset params checked against the function's params schema (numbers in range, strings and lists not too long). */
export function checkParams(params, schema, where) {
  const props = schema?.properties ?? {};
  for (const [k, v] of Object.entries(params)) {
    const s = props[k];
    if (!s) throw new RangeError(`${where}: unknown param ${k}`);
    if (s.type === 'integer' || s.type === 'number') {
      if (typeof v !== 'number' || !Number.isFinite(v) || (s.type === 'integer' && !Number.isInteger(v)) || v < s.minimum || v > s.maximum) throw new RangeError(`${where}: ${k} out of range`);
    } else if (s.type === 'string') {
      if (typeof v !== 'string' || v.length > (s.maxLength ?? 200) || (s.pattern && !new RegExp(s.pattern).test(v))) throw new RangeError(`${where}: ${k} must be a short string`);
    } else if (s.type === 'array') {
      if (!Array.isArray(v) || v.length > (s.maxItems ?? 16) || !v.every((x) => typeof x === 'string' && x.length <= (s.items?.maxLength ?? 80))) throw new RangeError(`${where}: ${k} must be a short list of strings`);
    } else if (s.type === 'object') {
      if (!isObj(v)) throw new RangeError(`${where}: ${k} must be an object`);
      for (const r of s.required ?? []) if (!(r in v)) throw new RangeError(`${where}: ${k}.${r} missing`);
      checkParams(v, s, `${where}.${k}`);
    }
  }
  return params;
}

/** The config with its registry presets (function defaults + preset params), pools and the clip ranking weights. */
export function loadLiveFx({ file = DEFAULT_LIVEFX_FILE, registry = DEFAULT_REGISTRY, rankingFile = DEFAULT_RANKING_FILE } = {}) {
  const config = validateLiveFxConfig(JSON.parse(readFileSync(file, 'utf8')));
  const read = (dir, id) => JSON.parse(readFileSync(path.join(registry, dir, `${id}.json`), 'utf8'));
  const presets = new Map();
  const preset = (id) => {
    if (presets.has(id)) return presets.get(id);
    if (!ID.test(id)) throw new RangeError(`live-fx: bad preset id ${id}`);
    const p = read('presets', id);
    const fn = read('functions', p.function);
    const params = checkParams({ ...structuredClone(fn.params?.defaults ?? {}), ...structuredClone(p.params ?? {}) }, fn.params?.schema, `preset ${id}`);
    const out = { id, function: fn.id, name: p.name, params };
    presets.set(id, out);
    return out;
  };
  for (const k of LIVEFX_KEYS) preset(config.effects[k].preset);
  const pool = (id) => {
    const p = read('pools', id);
    return { id, noRepeatLastN: p.noRepeatLastN, items: p.presets.map((x) => ({ id: x.preset, weight: x.weight })) };
  };
  const looks = pool(config.looks.pool);
  for (const it of looks.items) {
    const p = preset(it.id);
    if (!isObj(p.params.palette) || !PALETTE_ROLES.every((r) => TOKEN_NAME.test(p.params.palette[r] ?? ''))) throw new RangeError(`live-fx: look ${it.id} needs a token for every role`);
    if (!config.looks.flags[it.id]) throw new RangeError(`live-fx: look ${it.id} has no switch in looks.flags`);
  }
  const moment = pool(config.moment.pool);
  const burstKeys = new Map(LIVEFX_KEYS.map((k) => [config.effects[k].preset, k]));
  for (const it of moment.items) if (!['fountain', 'arcs'].includes(burstKeys.get(it.id))) throw new RangeError(`live-fx: moment pool item ${it.id} is not a burst effect`);
  let weights = {};
  try { weights = JSON.parse(readFileSync(rankingFile, 'utf8')).detectorWeights ?? {}; } catch { weights = {}; }
  return { config, presets, looks, moment, weights };
}

/** The strongest medal of a saves.jsonl row that counts as a big moment, { label, weight, word }, or null. The word is
 *  the medal name in capitals without a trailing "KILL" (the lab's FURY, FRENZY, MERCILESS). */
export function bigMoment(row, weights, rule) {
  const min = weights?.[`${rule.detector}:${rule.atLeast}`];
  if (!(typeof min === 'number' && min > 0) || !Array.isArray(row?.labels)) return null;
  let best = null;
  for (const l of row.labels) {
    if (typeof l !== 'string') continue;
    const w = weights[`${rule.detector}:${l}`];
    if (typeof w === 'number' && w >= min && (!best || w > best.weight)) best = { label: l, weight: w };
  }
  if (!best) return null;
  const word = best.label.toUpperCase().replace(/[^A-Z0-9 '-]/g, '').replace(/\s+KILL$/, '').trim().slice(0, 24);
  return WORD.test(word) ? { ...best, word } : null;
}

// ---- saves.jsonl (the live clipper's rows; read only, the tail only) ----
const TAIL_BYTES = 65_536;
/** Rows of the newest <dataDir>/live-clips/<session>/saves.jsonl (its last 64 KB), oldest first. */
export function readSaveRows(dataDir) {
  if (typeof dataDir !== 'string' || !dataDir) return [];
  const root = path.join(dataDir, 'live-clips');
  let dir = null;
  try {
    // the newest session = the newest saves.jsonl (a folder's time does not change when the file in it grows); same
    // time: the later folder name
    dir = readdirSync(root, { withFileTypes: true }).filter((x) => x.isDirectory() && existsSync(path.join(root, x.name, 'saves.jsonl')))
      .map((x) => ({ dir: path.join(root, x.name), name: x.name, t: statSync(path.join(root, x.name, 'saves.jsonl')).mtimeMs }))
      .sort((a, b) => b.t - a.t || (a.name < b.name ? 1 : a.name > b.name ? -1 : 0))[0]?.dir ?? null;
  } catch { return []; }
  if (!dir) return [];
  let fd = null;
  try {
    fd = openSync(path.join(dir, 'saves.jsonl'), 'r');
    const size = fstatSync(fd).size;
    const from = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.alloc(size - from);
    readSync(fd, buf, 0, buf.length, from);
    const lines = buf.toString('utf8').split(/\r?\n/);
    if (from > 0) lines.shift(); // a cut first line
    return lines.flatMap((l) => {
      if (!l.trim()) return [];
      try { const r = JSON.parse(l); return isObj(r) && typeof r.at === 'string' ? [r] : []; } catch { return []; }
    });
  } catch { return []; } finally { if (fd !== null) closeSync(fd); }
}

/** The replay file of a row for the picture-in-picture: the horizontal one (16:9 box), else the vertical one. Only an
 *  existing file whose name matches the host's replay names and whose real path (links resolved) sits directly in the
 *  real replay folder (replayDir, absolute); returns that real path or null. No replayDir: null (nothing is served). */
export function replayPath(row, pattern, replayDir) {
  if (typeof replayDir !== 'string' || !path.isAbsolute(replayDir)) return null;
  let realDir;
  try { realDir = realpathSync(replayDir); } catch { return null; }
  const same = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
  const re = new RegExp(pattern);
  const files = Array.isArray(row?.files) ? row.files.filter((f) => isObj(f) && typeof f.path === 'string' && f.path.length < 1024) : [];
  const on = (cv) => files.find((f) => String(f.canvas ?? '').toLowerCase() === cv);
  for (const f of [on('h'), on('v')]) {
    if (!f || !path.isAbsolute(f.path) || !re.test(path.basename(f.path))) continue;
    try {
      const real = realpathSync(f.path);
      if (statSync(real).isFile() && re.test(path.basename(real)) && same(path.dirname(real), realDir)) return real;
    } catch { /* gone */ }
  }
  return null;
}

/**
 * opts: { bundle (loadLiveFx()), flagOn(id) -> bool, gate(effect) -> { allow, reason }, publish(frame), dataDir?,
 *         replayDir? (absolute: the host's <recordings>/replay), guardMs?(guardName) -> the guard's durationMs,
 *         now?, setTimer?, clearTimer?, seed?, readRows?(dataDir) (test seam), log?,
 *         camera?() -> { h: [[x, y, w, h]], v: [...] } | null (the camera box per canvas, 0..1; the takeover leaves it clear),
 *         looks?: false | { params(presetId, base), palette(lookId, palette), pickLook(), momentOrder() } (D517 L2, Settings >
 *           Game effect looks: default createEffectLooks({ dataDir }); read on every cue, so a change plays from the next
 *           one, also on air; false = the shipped values only) }
 * Returns { onHype(kind), onGame(gameData), onBrake(level), onEvent(busEvent), onVoice(word), onChat(), onLiveState(live),
 *           deliver(guardName) -> bool, owns(guardName), replayFile(token), hype(), stop(), stats() }.
 */
export function createLiveFx(opts) {
  const { config, presets, looks, moment, weights } = opts.bundle;
  const now = opts.now ?? Date.now;
  const setTimer = opts.setTimer ?? ((fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; });
  const clearTimer = opts.clearTimer ?? clearTimeout;
  const log = opts.log ?? (() => {});
  const readRows = opts.readRows ?? readSaveRows;
  const rng = mulberry32(opts.seed ?? config.seed);
  const on = (id) => { try { return opts.flagOn(id) === true; } catch { return false; } };
  const master = () => on(config.flags.master);
  const fxOn = (k) => master() && on(config.effects[k].flag);
  // D517 L2: the user's values (Settings > Game effect looks) over the preset's, held to the schema and flash guard
  const userLooks = opts.looks === false ? null : opts.looks ?? (typeof opts.dataDir === 'string' ? createEffectLooks({ dataDir: opts.dataDir }) : null);
  userLooks?.warm?.(); // the page's model is read now, not on the first live cue
  const params = (k) => {
    const base = presets.get(config.effects[k].preset).params;
    if (!userLooks) return base;
    try { return userLooks.params(config.effects[k].preset, base) ?? base; } catch { return base; }
  };
  const guardNames = new Map(LIVEFX_KEYS.map((k) => [config.effects[k].guard, k]));
  const pending = new Map();      // guard name -> frame waiting for the guards to release it
  const replays = new Map();      // token -> { file (real path), at } (newest config.replayFile.keep, each tokenMs)
  const timers = new Set();
  const stats = { moments: 0, big: 0, noRow: 0, game: 0, replayOnly: 0, sent: {}, refused: {}, queued: 0 };
  let seq = 0;
  let streamLook = null;
  let lastLook = null;
  let lastRowAt = '';
  let stopped = false;
  let brake = 0;                  // D494 stream brake level
  const game = {
    lastKillAt: -Infinity, lastKillSlamAt: -Infinity, lastFrameAt: -Infinity,
    lastRevengeAt: -Infinity, lastMomentAt: -Infinity, lastStingerAt: -Infinity,
    chainAt: -Infinity, chain: null,
  };
  const session = {
    kills: 0, deaths: 0, wins: 0, losses: 0,
    streak: 0, bestStreak: 0,
    matchKills: 0, matchDeaths: 0, matchBestStreak: 0,
    results: [], lastDeathAt: -Infinity, fCount: 0,
    lastFSentAt: -Infinity, fTimer: null,
    lastStatsSentAt: -Infinity, lastFlameSentAt: -Infinity,
    clutch: null,
  };
  const predict = {
    win: 0, loss: 0, voters: new Set(), salt: randomBytes(8).toString('hex'),
    shown: false, lastSentAt: -Infinity, timer: null,
  };
  const bounty = {
    boosts: 0, completed: false,
    shown: false, lastSentAt: -Infinity, timer: null,
  };
  const stingerPools = new Map();
  let cachedSounds = null;
  function getKillSounds() {
    if (opts.killSounds) return opts.killSounds;
    if (!cachedSounds) cachedSounds = listKillSounds({ dataDir: opts.dataDir });
    return cachedSounds;
  }
  function pickStinger(group, tier = null) {
    const groups = getKillSounds()?.groups;
    const list = Array.isArray(groups?.[group]) ? groups[group] : [];
    if (!list.length) return null;
    let entry = null;
    if (group === 'multi' && Number.isInteger(tier)) {
      const want = `multi-${Math.max(2, Math.min(4, tier))}.`;
      entry = list.find((f) => typeof f.name === 'string' && f.name.toLowerCase().startsWith(want)) ?? null;
    }
    if (!entry) {
      const key = `${group}:${list.map((f) => f.name).join(',')}`;
      if (!stingerPools.has(key)) {
        stingerPools.set(key, createPool({
          items: list.map((f) => ({ id: f.name, weight: 1 })),
          noRepeatLast: Math.min(1, Math.max(0, list.length - 1)),
          rng,
        }));
      }
      const picked = stingerPools.get(key).pick();
      entry = list.find((f) => f.name === picked) ?? list[0];
    }
    if (!entry || typeof entry.url !== 'string' || !entry.url.startsWith(KILL_SOUNDS_PATH) || !SAFE_SOUND_URL.test(entry.url)) return null;
    return { group, name: entry.name, url: entry.url };
  }
  function viewerKey(ev) {
    if (!ev || typeof ev !== 'object') return null;
    const u = ev.user;
    if (isObj(u)) {
      if (typeof u.pseudoId === 'string' && u.pseudoId.trim()) return `pseudo:${u.pseudoId.trim()}`;
      const plat = typeof ev.platform === 'string' && ev.platform.trim() ? ev.platform.trim().toLowerCase() : '';
      if (typeof u.platformUserId === 'string' && u.platformUserId.trim()) return `p:${plat}:${u.platformUserId.trim()}`;
      if (typeof u.displayName === 'string' && u.displayName.trim()) return `n:${plat}:${u.displayName.trim().toLowerCase()}`;
    }
    for (const cand of [ev.userId, ev.viewerId, ev.authorId, typeof u === 'string' ? u : null, ev.author]) {
      if (typeof cand === 'string' && cand.trim()) return `s:${cand.trim().toLowerCase()}`;
    }
    return null;
  }
  function sendKillStinger(group, lk, tier = null) {
    if (!fxOn('kill-stinger') || brake >= 2) return false;
    const p = params('kill-stinger');
    const cd = p.cooldownMs ?? 450;
    const t = now();
    if (t - game.lastStingerAt < cd) return false;
    const s = pickStinger(group, tier);
    if (!s) return false;
    game.lastStingerAt = t;
    const maxMs = opts.guardMs?.(config.effects['kill-stinger'].guard) ?? null;
    send({
      effect: 'kill-stinger', group: s.group, name: s.name, url: s.url,
      volume: Math.min(0.55, Math.max(0, p.volume ?? 0.3)),
      look: lk, params: structuredClone(p), ...(Number.isFinite(maxMs) && maxMs > 0 ? { maxMs } : {}),
    });
    return true;
  }
  function predictPayload(extra = {}) {
    const total = predict.win + predict.loss;
    const winPct = total > 0 ? Math.round((predict.win / total) * 100) : 0;
    const lossPct = total > 0 ? 100 - winPct : 0;
    return { winPct, lossPct, total, win: predict.win, loss: predict.loss, ...extra };
  }
  function sendPredictState() {
    if (!fxOn('chat-predict') || brake >= 2) return false;
    const emit = () => {
      predict.lastSentAt = now();
      predict.shown = true;
      const maxMs = opts.guardMs?.(config.effects['chat-predict'].guard) ?? null;
      send({
        effect: 'chat-predict', state: 'open', ...predictPayload(),
        look: currentLook(), params: structuredClone(params('chat-predict')),
        ...(Number.isFinite(maxMs) && maxMs > 0 ? { maxMs } : {}),
      });
    };
    const wait = config.hypeStateMs - (now() - predict.lastSentAt);
    if (wait <= 0) { emit(); return true; }
    if (!predict.timer) {
      predict.timer = later(() => {
        predict.timer = null;
        if (brake < 2 && fxOn('chat-predict') && (predict.win + predict.loss) > 0) emit();
      }, wait);
    }
    return true;
  }
  function resetPredict() {
    if (predict.timer) { clearTimer(predict.timer); timers.delete(predict.timer); predict.timer = null; }
    predict.win = 0; predict.loss = 0; predict.voters.clear();
    predict.salt = randomBytes(8).toString('hex');
    predict.lastSentAt = -Infinity; predict.shown = false;
  }
  function sendBountyState() {
    if (!fxOn('bounty') || brake >= 2 || bounty.completed) return false;
    const emit = () => {
      bounty.lastSentAt = now();
      bounty.shown = true;
      const p = params('bounty');
      const target = p.targetKills ?? 5;
      const maxMs = opts.guardMs?.(config.effects['bounty'].guard) ?? null;
      send({
        effect: 'bounty', state: 'active', kills: session.matchKills, target, boosts: bounty.boosts,
        look: currentLook(), params: structuredClone(p),
        ...(Number.isFinite(maxMs) && maxMs > 0 ? { maxMs } : {}),
      });
    };
    const wait = config.hypeStateMs - (now() - bounty.lastSentAt);
    if (wait <= 0) { emit(); return true; }
    if (!bounty.timer) {
      bounty.timer = later(() => {
        bounty.timer = null;
        if (brake < 2 && fxOn('bounty') && !bounty.completed) emit();
      }, wait);
    }
    return true;
  }
  function resetBounty() {
    if (bounty.timer) { clearTimer(bounty.timer); timers.delete(bounty.timer); bounty.timer = null; }
    bounty.boosts = 0; bounty.completed = false;
    bounty.lastSentAt = -Infinity; bounty.shown = false;
  }
  function clearClutch(always = false) {
    if (session.clutch || always) {
      session.clutch = null;
      send({ effect: 'clutch', off: true });
    }
  }
  const milestones = new Set(config.game.streakMilestones ?? [3, 5, 7, 10, 15, 20, 25, 30]);
  const cleanWord = (raw, fallback) => {
    const w = typeof raw === 'string' ? raw.toUpperCase().replace(/[^A-Z0-9 '-]/g, '').trim().slice(0, 24) : '';
    return WORD.test(w) ? w : fallback;
  };
  const sessionPayload = () => ({
    kills: session.kills, deaths: session.deaths, wins: session.wins, losses: session.losses,
    streak: session.streak, bestStreak: session.bestStreak,
  });
  const cameraBox = () => { try { return opts.camera?.() ?? null; } catch { return null; } };
  const killPools = new Map();
  const framePools = new Map();
  function pickFrom(map, keys, noRepeat = 1) {
    if (!keys.length) return [];
    const k = keys.join(',');
    if (!map.has(k)) map.set(k, createPool({ items: keys.map((id) => ({ id, weight: 1 })), noRepeatLast: Math.min(noRepeat, Math.max(0, keys.length - 1)), rng }));
    const first = map.get(k).pick();
    return [first, ...keys.filter((x) => x !== first)];
  }
  function sendStatsChip(lk, force = false) {
    if (!fxOn('stats-chip')) return false;
    const t = now();
    if (!force && t - session.lastStatsSentAt < config.hypeStateMs) return false;
    session.lastStatsSentAt = t;
    const maxMs = opts.guardMs?.(config.effects['stats-chip'].guard) ?? null;
    send({ effect: 'stats-chip', look: lk, params: structuredClone(params('stats-chip')), ...(Number.isFinite(maxMs) && maxMs > 0 ? { maxMs } : {}), ...sessionPayload() });
    return true;
  }
  function sendFlameMeter(extra, lk, force = false) {
    if (!fxOn('flame-meter')) return false;
    const t = now();
    if (!force && t - session.lastFlameSentAt < config.hypeStateMs) return false;
    session.lastFlameSentAt = t;
    const maxMs = opts.guardMs?.(config.effects['flame-meter'].guard) ?? null;
    send({ effect: 'flame-meter', look: lk, params: structuredClone(params('flame-meter')), ...(Number.isFinite(maxMs) && maxMs > 0 ? { maxMs } : {}), ...extra });
    return true;
  }
  function playRevenge(label, lk) {
    const t = now();
    if (t - game.lastRevengeAt < 3000) return 'dedup';
    game.lastRevengeAt = t;
    if (!fxOn('revenge-plate')) return 'none';
    return cue('revenge-plate', { label: cleanWord(label, 'REVENGE') }, lk);
  }
  // the newest row already there at start is old: only rows after it are moments
  for (const r of readRows(opts.dataDir)) if (r.at > lastRowAt) lastRowAt = r.at;

  const later = (fn, ms) => { const t = setTimer(() => { timers.delete(t); if (!stopped) fn(); }, ms); timers.add(t); return t; };
  const send = (frame) => {
    const f = { seq: ++seq, ...frame };
    stats.sent[f.effect] = (stats.sent[f.effect] ?? 0) + 1;
    try { opts.publish(f); } catch (e) { log(`live-fx: publish failed (${e?.message ?? e})`); }
    return f;
  };

  // ---- looks ----
  const lookPools = new Map(); // switched-on set -> pool (its no-repeat history stays while the set does not change)
  function pickLook() {
    // D517 L2: the page's choice ("Always this one" or "Random from the ticked", looks and colour sets) wins; none: the switches
    let chosen = null;
    try { chosen = userLooks?.pickLook() ?? null; } catch { chosen = null; }
    if (chosen) return { id: chosen.id, params: { palette: chosen.palette } };
    const enabled = looks.items.filter((i) => on(config.looks.flags[i.id]));
    const items = enabled.length ? enabled : [looks.items[0]];
    const key = items.map((i) => i.id).join(',');
    if (!lookPools.has(key)) lookPools.set(key, createPool({ items, noRepeatLast: looks.noRepeatLastN, rng }));
    return presets.get(lookPools.get(key).pick());
  }
  // a built-in look with the user's colour changes; a colour set carries its own palette
  const lookOut = (l) => {
    let palette = { ...l.params.palette };
    if (userLooks && /^lfx-look-/.test(l.id)) { try { palette = { ...(userLooks.palette(l.id, palette) ?? palette) }; } catch { /* the shipped colours */ } }
    return { id: l.id.replace(/^lfx-look-/, ''), palette };
  };
  let lookSig = '';
  // a changed look choice on the page applies from the next cue, also mid-stream
  function lookChoiceChanged() {
    let sig = '';
    try { sig = userLooks?.lookKey?.() ?? ''; } catch { sig = ''; }
    if (sig !== lookSig) { lookSig = sig; streamLook = null; lastLook = null; }
  }
  function look() {
    lookChoiceChanged();
    let l;
    if (on(config.flags.perMoment)) l = pickLook();
    else l = streamLook ??= pickLook();
    lastLook = l;
    return lookOut(l);
  }
  const currentLook = () => { lookChoiceChanged(); return lookOut(lastLook ?? streamLook ?? (streamLook = pickLook())); };

  // ---- one effect through the guards ----
  function cue(key, extra, lk) {
    const name = config.effects[key].guard;
    let maxMs = null;
    try { maxMs = opts.guardMs?.(name) ?? null; } catch { maxMs = null; }
    const frame = { effect: key === 'hype' ? 'hype-level' : key, look: lk, params: structuredClone(params(key)), ...(Number.isFinite(maxMs) && maxMs > 0 ? { maxMs } : {}), ...extra };
    let v;
    try { v = opts.gate({ name, source: 'livefx' }) ?? { allow: true }; } catch { v = { allow: false, reason: 'gate-error' }; }
    if (v.allow) { send(frame); return 'shown'; }
    if (v.reason === 'queued') { pending.set(name, frame); stats.queued++; return 'queued'; }
    stats.refused[v.reason ?? 'refused'] = (stats.refused[v.reason ?? 'refused'] ?? 0) + 1;
    return String(v.reason ?? 'refused');
  }

  // ---- hype meter (one state for both canvases) ----
  const hp = { v: 0, level: 1, lastTick: 0, timer: null, shown: false, lastSent: -1, lastSentAt: 0 };
  // force: send now (a kill, a level-up, the meter emptied); otherwise at most one frame per hypeStateMs (chat floods)
  function hypeState(force = false, kill = false) {
    if (brake >= 2) return; // D494: no meter frames while the stream brake calms the effects
    if (!fxOn('hype')) {
      if (hp.shown) { hp.shown = false; send({ effect: 'hype-state', off: true }); }
      return;
    }
    const p = params('hype');
    const value = Math.round(Math.max(0, Math.min(100, (hp.v / p.levelAt) * 100)) * 10) / 10;
    const t = now();
    if (!force && (value === hp.lastSent || t - hp.lastSentAt < config.hypeStateMs)) return;
    if (value === 0 && !hp.shown) return;
    hp.lastSent = value; hp.lastSentAt = t; hp.shown = value > 0;
    send({ effect: 'hype-state', look: currentLook(), params: structuredClone(p), value, level: hp.level, ...(kill ? { kill: true } : {}) });
  }
  function hypeTick() {
    hp.timer = null;
    const t = now();
    const dt = Math.max(0, (t - hp.lastTick) / 1000);
    hp.lastTick = t;
    if (!fxOn('hype')) { hp.v = 0; hypeState(true); return; }
    hp.v = Math.max(0, hp.v - params('hype').decayPerSec * dt);
    hypeState(hp.v === 0);
    if (hp.v > 0) hp.timer = later(hypeTick, config.hypeStateMs);
  }
  function hypeAdd(d, kill = false) {
    if (!fxOn('hype') || !(d > 0)) return;
    const p = params('hype');
    hp.v += d;
    let up = false;
    if (hp.v >= p.levelAt) {
      hp.v = p.resetTo;
      hp.level += 1;
      up = true;
      cue('hype', { level: hp.level }, currentLook());
    }
    hypeState(kill || up, kill);
    if (!hp.timer) { hp.lastTick = now(); hp.timer = later(hypeTick, config.hypeStateMs); }
  }

  // ---- a moment: the takeover (big medal) or one burst ----
  const ok = (r) => r === 'shown' || r === 'queued';
  function playTakeover(big, lk) {
    stats.big++;
    const camera = cameraBox();
    return cue('takeover', { word: big.word, caption: params('takeover').caption, ...(camera ? { camera } : {}) }, lk);
  }
  function playBurst(lk) {
    // one burst from the moment pool; the other one when the guards refuse it (busy region), never both at once
    // D517 L2: the page's choice of burst ("Always this one": only it; random: the ticked ones) when there is one
    let order = null;
    try { order = userLooks?.momentOrder() ?? null; } catch { order = null; }
    if (!order) {
      order = [momentPool.pick()];
      for (const it of moment.items) if (!order.includes(it.id)) order.push(it.id);
    }
    for (const pid of order) {
      const key = config.effects.fountain.preset === pid ? 'fountain' : 'arcs';
      if (!fxOn(key)) continue;
      const res = cue(key, {}, lk);
      if (ok(res)) return res;
    }
    return 'refused';
  }
  function playReplay(row, lk) {
    if (!row || !fxOn('replay')) return;
    const file = replayPath(row, config.replayFile.pattern, opts.replayDir);
    if (!file) return;
    const token = randomBytes(8).toString('hex');
    replays.set(token, { file, at: now() });
    while (replays.size > config.replayFile.keep) replays.delete(replays.keys().next().value);
    later(() => replays.delete(token), config.replayFile.tokenMs);
    const back = [row.anchorBack, row.endBack].find((x) => typeof x === 'number' && Number.isFinite(x) && x >= 0) ?? 0;
    cue('replay', { src: `${REPLAY_PATH}${token}`, backSec: Math.round(back * 100) / 100 }, lk);
  }
  // a kill-chain save without game events (the fallback): the whole moment from its row
  function playMoment(row, lk) {
    stats.moments++;
    const big = row && fxOn('takeover') ? bigMoment(row, weights, config.bigMoment) : null;
    if (!big || !ok(playTakeover(big, lk))) playBurst(lk);
    playReplay(row, lk);
  }
  const momentPool = createPool({ items: moment.items, noRepeatLast: moment.noRepeatLastN, rng });
  const freshMs = 120_000;
  function takeRow() {
    const rows = readRows(opts.dataDir).filter((r) => r.at > lastRowAt);
    if (!rows.length) return null;
    const row = rows[rows.length - 1];
    for (const r of rows) if (r.at > lastRowAt) lastRowAt = r.at;
    const at = Date.parse(row.at);
    return Number.isFinite(at) && Math.abs(now() - at) <= freshMs ? row : null;
  }

  return {
    onHype(kind) {
      if (kind !== 'kill' || stopped || !master()) return false;
      const t0 = now();
      // D494 game events already played this chain's moment (and filled the meter): the save adds only its replay
      const covered = t0 - game.lastMomentAt <= config.game.coverMs;
      if (t0 - game.lastKillAt > config.game.coverMs) hypeAdd(params('hype').killAdd, true);
      const lk = covered && game.chain?.look ? game.chain.look : look();
      const wait = () => {
        const row = takeRow();
        if (row || now() - t0 >= config.saves.waitMs) {
          if (!row) stats.noRow++;
          if (covered) { stats.replayOnly++; playReplay(row, lk); } else playMoment(row, lk);
          return;
        }
        later(wait, config.saves.pollMs);
      };
      wait();
      return true;
    },
    /** D494 + D504 wave 3a: live gameplay events (the bridge's checked 'game' frame data).
     *  Handles kill, multikill, medal, death, revenge, win, loss, mvp and tracks session stats. */
    onGame(d) {
      if (stopped || !master() || !isObj(d) || typeof d.event !== 'string') return false;
      const t = now();
      if (d.event === 'kill') {
        if (d.count !== undefined && d.count !== null && !(Number.isInteger(d.count) && d.count >= 1)) return false;
        if (t - game.lastKillAt < 400 && !Number.isInteger(d.count)) return 'dedup';
        game.lastKillAt = t;
        // D510: a count source (BR HUD kill counter) gives the match's own kills; a count not above the last one is
        // a new match, so the streak and the match stats start again. Without a count, one event = one kill.
        let add = 1;
        if (Number.isInteger(d.count)) {
          add = d.count - session.matchKills;
          if (add <= 0) {
            session.streak = 0; session.matchKills = 0; session.matchDeaths = 0; session.matchBestStreak = 0;
            resetBounty();
            add = d.count;
          }
          add = Math.max(1, Math.min(add, 3));
        }
        session.kills += add;
        session.matchKills = Number.isInteger(d.count) ? d.count : session.matchKills + 1;
        session.streak += add;
        if (session.streak > session.bestStreak) session.bestStreak = session.streak;
        if (session.streak > session.matchBestStreak) session.matchBestStreak = session.streak;
        hypeAdd(params('hype').killAdd, true);
        const lk = currentLook();
        // Routine HUD state updates (lightweight, never burn the shared 30/min budget)
        sendFlameMeter({ streak: session.streak, shatter: false }, lk);
        sendStatsChip(lk);
        // Pick 1 primary kill accent per kill via seeded pool (fallback to the other if refused)
        const killKeys = ['kill-slam', 'spark-hit'].filter((k) => fxOn(k));
        for (const k of pickFrom(killPools, killKeys)) {
          const extra = k === 'kill-slam'
            ? { word: cleanWord(d.label, 'ELIMINATION'), streak: session.streak, points: 100 }
            : { points: 100 };
          const res = cue(k, extra, lk);
          if (ok(res)) { if (k === 'kill-slam') game.lastKillSlamAt = t; break; }
        }
        // Streak milestone badge (rare) + F1 kill/streak audio stinger
        const isMilestone = milestones.has(session.streak);
        if (fxOn('streak-ring') && isMilestone) cue('streak-ring', { streak: session.streak }, lk);
        sendKillStinger(isMilestone ? 'streak' : 'kill', lk);
        // G4/G5 match kill-target bounty
        if (fxOn('bounty') && !bounty.completed) {
          const target = params('bounty').targetKills ?? 5;
          if (session.matchKills >= target) {
            bounty.completed = true;
            if (bounty.timer) { clearTimer(bounty.timer); timers.delete(bounty.timer); bounty.timer = null; }
            bounty.shown = true;
            cue('bounty', { state: 'complete', kills: session.matchKills, target, boosts: bounty.boosts }, lk);
          } else if (bounty.boosts > 0) {
            sendBountyState();
          }
        }
        // At most 1 frame/edge accent, paced every 2.5 s so 10 kills stay well inside the 30/min budget
        if (t - game.lastFrameAt >= 2500) {
          const frameKeys = [];
          if (fxOn('reactive-border')) frameKeys.push('reactive-border');
          if (fxOn('lock-victory')) frameKeys.push('lock-victory');
          if (fxOn('ember-atmo') && session.streak >= (params('ember-atmo').minStreak ?? 2)) frameKeys.push('ember-atmo');
          if (fxOn('heat-glow') && session.streak >= (params('heat-glow').minStreak ?? 3)) frameKeys.push('heat-glow');
          for (const fk of pickFrom(framePools, frameKeys, Math.max(1, frameKeys.length - 1))) {
            const extra = fk === 'reactive-border' ? { state: 'kill' }
              : fk === 'lock-victory' ? { mode: 'lock' }
              : fk === 'ember-atmo' ? { streak: session.streak, intensity: Math.min(1, session.streak / 10) }
              : { streak: session.streak, level: Math.min(1, session.streak / 10) };
            const res = cue(fk, extra, lk);
            if (ok(res)) { game.lastFrameAt = t; break; }
            if (res === 'region-busy' || res === 'brake' || res === 'budget') break;
          }
        }
        stats.game++;
        return true;
      }
      if (d.event === 'multikill') {
        const tier = Number.isInteger(d.tier) && d.tier >= 2 ? d.tier : 2;
        // Avoid double-adding hype when multikill follows kill within 2 s
        if (t - game.lastKillAt > 2000) hypeAdd(params('hype').killAdd, true);
        game.lastKillAt = t;
        const lk = currentLook();
        const word = cleanWord(d.label, `${tier}X MULTI KILL`);
        if (fxOn('kill-slam')) {
          if (t - game.lastKillSlamAt < (opts.guardMs?.(config.effects['kill-slam'].guard) ?? 1700)) {
            // Upgrade the active kill-slam plate in place instead of colliding as busy
            const maxMs = opts.guardMs?.(config.effects['kill-slam'].guard) ?? null;
            send({ effect: 'kill-slam', upgrade: true, word, tier, streak: session.streak, points: tier * 100, look: lk,
              params: structuredClone(params('kill-slam')), ...(Number.isFinite(maxMs) && maxMs > 0 ? { maxMs } : {}) });
          } else if (ok(cue('kill-slam', { word, tier, streak: session.streak, points: tier * 100 }, lk))) {
            game.lastKillSlamAt = t;
          }
        } else if (fxOn('spark-hit')) {
          cue('spark-hit', { points: tier * 100 }, lk);
        }
        sendKillStinger('multi', lk, tier);
        stats.game++;
        return true;
      }
      if (d.event === 'death') {
        if (t - session.lastDeathAt < 1500) return 'dedup';
        const hadStreak = session.streak;
        session.deaths++;
        session.matchDeaths++;
        session.streak = 0;
        session.lastDeathAt = t;
        session.fCount = 0;
        const lk = currentLook();
        // Immediate state updates (never dropped as busy even right after a kill)
        if (hadStreak > 0) sendFlameMeter({ streak: 0, prevStreak: hadStreak, shatter: true }, lk, true);
        if (hadStreak > 0) send({ effect: 'heat-glow', off: true });
        sendStatsChip(lk, true);
        if (fxOn('death-scrim')) cue('death-scrim', { word: params('death-scrim').word || 'ELIMINATED' }, lk);
        if (fxOn('death-counter')) cue('death-counter', { deaths: session.deaths, fCount: 0 }, lk);
        if (fxOn('reactive-border')) cue('reactive-border', { state: 'death' }, lk);
        sendKillStinger('death', lk);
        if (session.clutch) clearClutch();
        stats.game++;
        return true;
      }
      if (d.event === 'revenge') {
        const r = playRevenge(d.label, currentLook());
        stats.game++;
        return ok(r) || r === 'dedup' ? r : true;
      }
      if (d.event === 'win' || d.event === 'loss') {
        const won = d.event === 'win';
        if (won) session.wins++; else session.losses++;
        session.results.push(won ? 'W' : 'L');
        if (session.results.length > 10) session.results.shift();
        const lk = look();
        const matchSnap = {
          outcome: won ? 'win' : 'loss',
          kills: session.matchKills,
          deaths: session.matchDeaths,
          bestStreak: session.matchBestStreak,
          wins: session.wins,
          losses: session.losses,
        };
        sendStatsChip(lk, true);
        if (fxOn('match-wipe')) cue('match-wipe', { outcome: won ? 'win' : 'loss', word: won ? 'VICTORY' : 'DEFEAT' }, lk);
        if (fxOn('match-summary')) cue('match-summary', matchSnap, lk);
        if (fxOn('win-ribbon')) cue('win-ribbon', { wins: session.wins, losses: session.losses, results: session.results.slice() }, lk);
        if (won && fxOn('lock-victory')) cue('lock-victory', { mode: 'victory' }, lk);
        else if (fxOn('reactive-border')) cue('reactive-border', { state: won ? 'win' : 'death' }, lk);
        sendKillStinger(won ? 'win' : 'loss', lk);
        if (fxOn('chat-predict') && (predict.win + predict.loss) > 0) {
          if (predict.timer) { clearTimer(predict.timer); timers.delete(predict.timer); predict.timer = null; }
          cue('chat-predict', { state: 'resolved', outcome: won ? 'win' : 'loss', ...predictPayload() }, lk);
        }
        resetPredict();
        resetBounty();
        if (session.clutch) clearClutch();
        session.matchKills = 0;
        session.matchDeaths = 0;
        session.matchBestStreak = 0;
        session.streak = 0;
        stats.game++;
        return true;
      }
      if (d.event === 'clutch') {
        if (d.off === true) { clearClutch(true); stats.game++; return true; }
        const mode = typeof d.mode === 'string' ? d.mode.toLowerCase() : '';
        const enemies = Number.isInteger(d.enemies) ? d.enemies : 0;
        if (mode !== 'snd' || d.alive !== 1 || enemies < 1 || enemies > 10) {
          if (session.clutch) clearClutch();
          return false;
        }
        if (!fxOn('clutch') || brake >= 2) return false;
        const lk = currentLook();
        if (session.clutch) {
          // Mid-clutch enemy count update (e.g. 1v3 -> 1v2 -> 1v1): update in place instead of colliding as busy
          session.clutch = { enemies };
          const maxMs = opts.guardMs?.(config.effects.clutch.guard) ?? null;
          send({
            effect: 'clutch', upgrade: true, mode: 'snd', alive: 1, enemies, look: lk,
            params: structuredClone(params('clutch')), ...(Number.isFinite(maxMs) && maxMs > 0 ? { maxMs } : {}),
          });
          stats.game++;
          return 'updated';
        }
        const r = cue('clutch', { mode: 'snd', alive: 1, enemies }, lk);
        if (ok(r)) session.clutch = { enemies };
        stats.game++;
        return ok(r) ? r : true;
      }
      if (d.event === 'mvp') {
        const lk = currentLook();
        const camera = cameraBox();
        let r = 'none';
        if (fxOn('mvp-crown')) r = cue('mvp-crown', { ...(camera ? { camera } : {}) }, lk);
        stats.game++;
        return ok(r) ? r : true;
      }
      if (d.event !== 'medal' || typeof d.label !== 'string') return false;
      // M3 "Revenge" medal: route directly to revenge-plate without queuing behind a 3050 ms fountain
      if (/revenge/i.test(d.label)) {
        const r = playRevenge(d.label, currentLook());
        stats.game++;
        return r;
      }
      if (!game.chain || t - game.chainAt > config.game.chainMs) game.chain = { look: look(), takeover: false, burst: false };
      game.chainAt = t;
      const c = game.chain;
      const big = fxOn('takeover') ? bigMoment({ labels: [d.label] }, weights, config.bigMoment) : null;
      let r = 'none';
      if (big && !c.takeover) { stats.moments++; r = playTakeover(big, c.look); if (ok(r)) c.takeover = true; }
      if (!ok(r) && !c.burst && !c.takeover) { stats.moments++; r = playBurst(c.look); if (ok(r)) c.burst = true; }
      if (!big && fxOn('medal-mirror')) cue('medal-mirror', { medal: cleanWord(d.label, 'MEDAL') }, c.look);
      if (ok(r)) game.lastMomentAt = t;
      stats.game++;
      return r;
    },
    /** D494 stream brake level 0..2 (the guards refuse heavy effects at 2; hide shown meter and heat glow). */
    onBrake(level) {
      if (!Number.isInteger(level) || level < 0 || level > 2) return false;
      const was = brake;
      brake = level;
      if (was < 2 && level >= 2) {
        if (hp.shown) { hp.shown = false; send({ effect: 'hype-state', off: true }); }
        send({ effect: 'heat-glow', off: true });
        send({ effect: 'kill-stinger', off: true });
        if (predict.shown) { predict.shown = false; send({ effect: 'chat-predict', off: true }); }
        if (bounty.shown) { bounty.shown = false; send({ effect: 'bounty', off: true }); }
        clearClutch(true);
      } else if (was >= 2 && level < 2) {
        hypeState(true);
      }
      return true;
    },
    onVoice(raw) {
      const word = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
      if (stopped || !fxOn('voice') || !WORD.test(word)) return false;
      return cue('voice', { word }, look());
    },
    onChat(ev) {
      if (stopped) return;
      hypeAdd(params('hype').chatAdd);
      // C5: count chat "F" messages briefly after death (boolean match only; throttled to 1 frame per hypeStateMs)
      if (master() && brake < 2 && fxOn('death-counter') && ev && typeof ev.text === 'string' &&
          now() - session.lastDeathAt <= (config.game.deathFWindowMs ?? 12000) && /^\s*f+\s*$/i.test(ev.text)) {
        session.fCount++;
        const t = now();
        const wait = config.hypeStateMs - (t - session.lastFSentAt);
        if (wait <= 0) {
          session.lastFSentAt = t;
          send({ effect: 'death-f', deaths: session.deaths, fCount: session.fCount, look: currentLook() });
        } else if (!session.fTimer) {
          session.fTimer = later(() => {
            session.fTimer = null;
            if (brake < 2 && fxOn('death-counter')) {
              session.lastFSentAt = now();
              send({ effect: 'death-f', deaths: session.deaths, fCount: session.fCount, look: currentLook() });
            }
          }, wait);
        }
      }
      // G1: read-only chat prediction (!win / !loss; boolean regex only, 1 vote per ephemeral viewer hash per match)
      if (master() && brake < 2 && fxOn('chat-predict') && ev && typeof ev.text === 'string') {
        const m = /^\s*!(win|loss)\b/i.exec(ev.text);
        if (m) {
          const vk = viewerKey(ev);
          if (vk) {
            const h = createHash('sha256').update(`${predict.salt}:${vk}`).digest('hex').slice(0, 16);
            if (!predict.voters.has(h) && predict.voters.size < MAX_PREDICT_VOTERS) {
              predict.voters.add(h);
              if (m[1].toLowerCase() === 'win') predict.win++; else predict.loss++;
              sendPredictState();
            }
          }
        }
      }
      // G4/G5: read-only !bounty hype boost (boolean match only; zero chat text or viewer names stored/echoed)
      if (master() && brake < 2 && fxOn('bounty') && !bounty.completed && ev && typeof ev.text === 'string' && /^\s*!bounty\b/i.test(ev.text)) {
        bounty.boosts++;
        sendBountyState();
      }
    },
    onLiveState(live) {
      if (typeof live !== 'boolean') return;
      streamLook = null; lastLook = null; // a new stream gets its own look
      pending.clear();
      if (hp.timer) { clearTimer(hp.timer); timers.delete(hp.timer); hp.timer = null; }
      if (session.fTimer) { clearTimer(session.fTimer); timers.delete(session.fTimer); session.fTimer = null; }
      resetPredict();
      resetBounty();
      hp.v = 0; hp.level = 1; hp.shown = false; hp.lastSent = -1;
      session.kills = 0; session.deaths = 0; session.wins = 0; session.losses = 0;
      session.streak = 0; session.bestStreak = 0;
      session.matchKills = 0; session.matchDeaths = 0; session.matchBestStreak = 0;
      session.results = []; session.lastDeathAt = -Infinity; session.fCount = 0;
      session.lastFSentAt = -Infinity; session.lastStatsSentAt = -Infinity; session.lastFlameSentAt = -Infinity;
      session.clutch = null;
      game.lastKillAt = -Infinity; game.lastKillSlamAt = -Infinity; game.lastFrameAt = -Infinity;
      game.lastRevengeAt = -Infinity; game.lastStingerAt = -Infinity;
      // Always send off: true cleanup frames even under brake level 2
      send({ effect: 'hype-state', off: true });
      send({ effect: 'stats-chip', off: true });
      send({ effect: 'flame-meter', off: true });
      send({ effect: 'heat-glow', off: true });
      send({ effect: 'kill-stinger', off: true });
      send({ effect: 'chat-predict', off: true });
      send({ effect: 'bounty', off: true });
      send({ effect: 'clutch', off: true });
    },
    /** D504: a preempted live effect must stop drawing on the page immediately. */
    onPreempt(p) {
      const name = typeof p === 'string' ? p : p?.name ?? p?.effect;
      if (typeof name !== 'string') return false;
      pending.delete(name);
      const key = guardNames.get(name);
      if (!key) return false;
      send({ effect: key === 'hype' ? 'hype-level' : key, off: true });
      return true;
    },
    /** A queued live effect dropped by the guards is forgotten. */
    dropped(name) { return typeof name === 'string' && pending.delete(name); },
    /** Event-core bus handler (chat., voice., system.livestate). Never throws. */
    onEvent(ev) {
      try {
        if (ev?.kind === 'chat.message') this.onChat(ev);
        else if (ev?.kind === 'voice.callout') this.onVoice(ev.word);
        else if (ev?.kind === 'system.livestate') this.onLiveState(ev.live);
      } catch { /* a bad event never stops the feed */ }
    },
    owns: (name) => guardNames.has(name),
    /** The guards released a queued live effect: send its frame. */
    deliver(name) {
      const f = pending.get(name);
      if (!f) return false;
      pending.delete(name);
      send(f);
      return true;
    },
    replayFile(token) {
      if (typeof token !== 'string' || !REPLAY_TOKEN.test(token)) return null;
      const r = replays.get(token);
      if (!r) return null;
      if (now() - r.at > config.replayFile.tokenMs) { replays.delete(token); return null; }
      try { return statSync(r.file).isFile() ? r.file : null; } catch { return null; }
    },
    hype: () => ({ value: hp.v, level: hp.level }),
    session: () => structuredClone(session),
    stats: () => structuredClone(stats),
    stop() { stopped = true; for (const t of timers) clearTimer(t); timers.clear(); replays.clear(); pending.clear(); },
  };
}
