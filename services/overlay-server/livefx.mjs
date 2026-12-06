// SPDX-License-Identifier: GPL-3.0-or-later
// Live game effects (D493, gameplay live-fx plan 2026-12-06, wave 1). Node stdlib only.
//
// Decides which live game effect plays when, in which look, and hands each one to the shared effect guards before the
// page ujwalam-live-fx draws it. Moments come only from events that are live today:
//   - a kill-chain save: the host tells the overlay child {"op":"hype","kind":"kill"} when the live clipper adds its
//     marker (source clip); the clipper's saves.jsonl row (medal labels, replay files) is read right after;
//   - a D489 voice callout word (event-core voice.callout: the matched word only);
//   - chat messages, counted only (never read) for the hype meter.
// Per kill-chain save: the hype meter gains; a big moment (a medal weighing at least the Fury Kill weight of the
// approved clip ranking) plays the takeover, any other save one burst from the moment pool (fountain or arcs); then
// the instant replay of the saved file. Every effect passes the guards (budget, region, queue, flash rule); a queued
// one is sent when the guards release it (deliver), so nothing stacks.
// Looks (effect sets): registry presets of live-fx-look, picked per stream or per moment from the switched-on ones with
// the seeded pool and no repeat of the last one. Each cue carries the look's token names; the page reads the values.
// Frames to the page (bridge bus type 'livefx', effects scope):
//   { seq, effect: 'takeover'|'replay'|'voice'|'hype-level'|'fountain'|'arcs', look: { id, palette }, params, ... }
//   { seq, effect: 'hype-state', look, params, value (0..100), level } | { seq, effect: 'hype-state', off: true }
// The replay file is never named to the page: a random token maps to the file of a saves.jsonl row, and the static
// server serves /_ujwalam/livefx-replay/<token> only through replayFile(token).

import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool, mulberry32 } from './guards.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const DEFAULT_LIVEFX_FILE = path.join(REPO, 'data', 'effects', 'live-fx.json');
export const DEFAULT_REGISTRY = path.join(REPO, 'registry');
export const DEFAULT_RANKING_FILE = path.join(REPO, 'data', 'clip', 'ranking.json');
export const LIVEFX_KEYS = Object.freeze(['takeover', 'replay', 'voice', 'hype', 'fountain', 'arcs']);
export const PALETTE_ROLES = Object.freeze(['a', 'b', 'c', 'deep', 'hot', 'arc', 'text']);
export const REPLAY_PATH = '/_ujwalam/livefx-replay/';
export const REPLAY_TOKEN = /^[a-f0-9]{16}$/;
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
    dir = readdirSync(root, { withFileTypes: true }).filter((x) => x.isDirectory() && existsSync(path.join(root, x.name, 'saves.jsonl')))
      .map((x) => path.join(root, x.name)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0] ?? null;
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
 *  existing file whose name matches the host's replay names; returns its real path or null. */
export function replayPath(row, pattern) {
  const re = new RegExp(pattern);
  const files = Array.isArray(row?.files) ? row.files.filter((f) => isObj(f) && typeof f.path === 'string' && f.path.length < 1024) : [];
  const on = (cv) => files.find((f) => String(f.canvas ?? '').toLowerCase() === cv);
  for (const f of [on('h'), on('v')]) {
    if (!f || !path.isAbsolute(f.path) || !re.test(path.basename(f.path))) continue;
    try { const real = realpathSync(f.path); if (statSync(real).isFile() && re.test(path.basename(real))) return real; } catch { /* gone */ }
  }
  return null;
}

/**
 * opts: { bundle (loadLiveFx()), flagOn(id) -> bool, gate(effect) -> { allow, reason }, publish(frame), dataDir?,
 *         now?, setTimer?, clearTimer?, seed?, readRows?(dataDir) (test seam), log?,
 *         camera?() -> { h: [[x, y, w, h]], v: [...] } | null (the camera box per canvas, 0..1; the takeover leaves it clear) }
 * Returns { onHype(kind), onEvent(busEvent), onVoice(word), onChat(), onLiveState(live), deliver(guardName) -> bool,
 *           owns(guardName), replayFile(token), hype(), stop(), stats() }.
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
  const params = (k) => presets.get(config.effects[k].preset).params;
  const guardNames = new Map(LIVEFX_KEYS.map((k) => [config.effects[k].guard, k]));
  const pending = new Map();      // guard name -> frame waiting for the guards to release it
  const replays = new Map();      // token -> real path (newest config.replayFile.keep)
  const timers = new Set();
  const stats = { moments: 0, big: 0, noRow: 0, sent: {}, refused: {}, queued: 0 };
  let seq = 0;
  let streamLook = null;
  let lastLook = null;
  let lastRowAt = '';
  let stopped = false;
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
    const enabled = looks.items.filter((i) => on(config.looks.flags[i.id]));
    const items = enabled.length ? enabled : [looks.items[0]];
    const key = items.map((i) => i.id).join(',');
    if (!lookPools.has(key)) lookPools.set(key, createPool({ items, noRepeatLast: looks.noRepeatLastN, rng }));
    return presets.get(lookPools.get(key).pick());
  }
  function look() {
    let l;
    if (on(config.flags.perMoment)) l = pickLook();
    else l = streamLook ??= pickLook();
    lastLook = l;
    return { id: l.id.replace(/^lfx-look-/, ''), palette: { ...l.params.palette } };
  }
  const currentLook = () => { const l = lastLook ?? streamLook ?? (streamLook = pickLook()); return { id: l.id.replace(/^lfx-look-/, ''), palette: { ...l.params.palette } }; };

  // ---- one effect through the guards ----
  function cue(key, extra, lk) {
    const name = config.effects[key].guard;
    const frame = { effect: key === 'hype' ? 'hype-level' : key, look: lk, params: structuredClone(params(key)), ...extra };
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

  // ---- a kill-chain save ----
  function playMoment(row, lk) {
    stats.moments++;
    const big = row && fxOn('takeover') ? bigMoment(row, weights, config.bigMoment) : null;
    let r = null;
    if (big) {
      stats.big++;
      let camera = null;
      try { camera = opts.camera?.() ?? null; } catch { camera = null; }
      r = cue('takeover', { word: big.word, caption: params('takeover').caption, ...(camera ? { camera } : {}) }, lk);
    }
    if (!big || (r !== 'shown' && r !== 'queued')) {
      // one burst from the moment pool; the other one when the guards refuse it (busy region), never both at once
      const order = [momentPool.pick()];
      for (const it of moment.items) if (!order.includes(it.id)) order.push(it.id);
      for (const pid of order) {
        const key = config.effects.fountain.preset === pid ? 'fountain' : 'arcs';
        if (!fxOn(key)) continue;
        const res = cue(key, {}, lk);
        if (res === 'shown' || res === 'queued') break;
      }
    }
    if (row && fxOn('replay')) {
      const file = replayPath(row, config.replayFile.pattern);
      if (file) {
        const token = randomBytes(8).toString('hex');
        replays.set(token, file);
        while (replays.size > config.replayFile.keep) replays.delete(replays.keys().next().value);
        const back = [row.anchorBack, row.endBack].find((x) => typeof x === 'number' && Number.isFinite(x) && x >= 0) ?? 0;
        cue('replay', { src: `${REPLAY_PATH}${token}`, backSec: Math.round(back * 100) / 100 }, lk);
      }
    }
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
      hypeAdd(params('hype').killAdd, true);
      const lk = look();
      const t0 = now();
      const wait = () => {
        const row = takeRow();
        if (row || now() - t0 >= config.saves.waitMs) { if (!row) stats.noRow++; playMoment(row, lk); return; }
        later(wait, config.saves.pollMs);
      };
      wait();
      return true;
    },
    onVoice(raw) {
      const word = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
      if (stopped || !fxOn('voice') || !WORD.test(word)) return false;
      return cue('voice', { word }, look());
    },
    onChat() { if (!stopped) hypeAdd(params('hype').chatAdd); },
    onLiveState(live) {
      if (typeof live !== 'boolean') return;
      streamLook = null; lastLook = null; // a new stream gets its own look
      hp.v = 0; hp.level = 1;
      hypeState(true);
    },
    /** Event-core bus handler (chat., voice., system.livestate). Never throws. */
    onEvent(ev) {
      try {
        if (ev?.kind === 'chat.message') this.onChat();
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
      const p = replays.get(token);
      if (!p) return null;
      try { return statSync(p).isFile() ? p : null; } catch { return null; }
    },
    hype: () => ({ value: hp.v, level: hp.level }),
    stats: () => structuredClone(stats),
    stop() { stopped = true; for (const t of timers) clearTimer(t); timers.clear(); },
  };
}
