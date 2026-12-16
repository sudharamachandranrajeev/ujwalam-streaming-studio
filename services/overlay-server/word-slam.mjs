// SPDX-License-Identifier: GPL-3.0-or-later
// Chat Word Slam director (D522, docs/plan/2026-12-13-chat-word-slam.md, WS1-WS3).
//
// One chat message -> at most one word stamped on stream (pages/ujwalam-word-slam, ?canvas=h|v, the same pop on both).
//   - the word comes from word-slam-picker.mjs (fail-closed moderation, the shared blocklist; only that word travels);
//   - pacing as legacy (data/effects/word-slam.json): 4 s per viewer, a queue of 4 (oldest dropped), 900 ms between
//     pops, 2 at once; a queued word older than jobTtlMs is dropped;
//   - every pop asks the shared effect guards for one of the slot effects (word-slam-a / word-slam-b: own regions, low
//     priority 10, own budget lane): a higher-priority effect in the region preempts it (onPreempt -> 'off' frame);
//   - paused while an admitted takeover, clutch, match wipe or replay plays (onDecision; cfg.pauseOn), under stream
//     brake level 2 (onBrake), and while the flag `chat-word-slam` is off (read on every message, so it switches live);
//   - style: seeded weighted pick over the presets (registry/presets/word-slam-*.json), never one of the last 3; per
//     pop a random entrance, particle accent, tilt and jitter inside that preset's safe values;
//   - sound (flag `chat-word-slam-sound`): the frame names a soft kind and volume; only the H page plays it.
//   - removeByMessage / removeByUser take a pop down (and drop queued words) for a deleted message, a timeout or a
//     ban. The event core has no such events yet, so nothing calls them on the live path (gap, D522).
//
// Frames (bridge 'wordslam', effects scope):
//   { op: 'pop', seq, slot, word, keyword, style, entrance, particles, accent, tiltDeg, jitter: { x, y },
//     rects: { h: [x, y, w, h], v: [x, y, w, h] }, holdMs, enterMs, exitMs, sound: { kind, volume } | null }
//   { op: 'off', seq, slot }     one pop down now (preempted, removed)
//   { op: 'clear' }              all pops down now (paused, brake, flag off)
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileBlocklist, loadBlocklistJson } from '../event-core/moderation/index.mjs';
import { createPool, loadGuardConfig, mulberry32 } from './guards.mjs';
import { explainWordSlam, resolveWordSlamConfig } from './word-slam-picker.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const DEFAULT_WORD_SLAM_FILE = path.join(REPO, 'data', 'effects', 'word-slam.json');
export const DEFAULT_WORD_SLAM_PRESETS_DIR = path.join(REPO, 'registry', 'presets');
const DEFAULT_GUARDS = path.join(REPO, 'data', 'effects', 'guards.json');
export const WORD_SLAM_FUNCTION = 'text-slam';

/** data/effects/word-slam.json -> resolved config (RangeError when invalid). */
export function loadWordSlamConfig(file = DEFAULT_WORD_SLAM_FILE) {
  return resolveWordSlamConfig(JSON.parse(readFileSync(file, 'utf8')));
}

/** The text-slam presets (registry/presets/word-slam-*.json) checked against the config's limits:
 *  [{ id, style, weight, entrances, particles, tiltMaxDeg, jitterPct }]. A preset outside the limits throws. */
export function validateWordSlamStyles(presets, cfg) {
  const out = [];
  for (const p of presets) {
    if (p?.function !== WORD_SLAM_FUNCTION) continue;
    const q = p.params ?? {};
    const where = `word-slam preset ${p.id}`;
    if (typeof q.style !== 'string' || !/^[a-z0-9-]{1,40}$/.test(q.style)) throw new RangeError(`${where}: style`);
    if (!(typeof q.weight === 'number' && q.weight > 0 && q.weight <= 10)) throw new RangeError(`${where}: weight 0..10`);
    if (!Array.isArray(q.entrances) || !q.entrances.length || !q.entrances.every((e) => cfg.entrances.includes(e))) throw new RangeError(`${where}: entrances`);
    if (!Array.isArray(q.particles) || !q.particles.length || !q.particles.every((e) => cfg.particles.includes(e))) throw new RangeError(`${where}: particles`);
    if (!(typeof q.tiltMaxDeg === 'number' && q.tiltMaxDeg >= 0 && q.tiltMaxDeg <= cfg.maxTiltDeg)) throw new RangeError(`${where}: tiltMaxDeg 0..${cfg.maxTiltDeg}`);
    if (!(typeof q.jitterPct === 'number' && q.jitterPct >= 0 && q.jitterPct <= cfg.jitterPct)) throw new RangeError(`${where}: jitterPct 0..${cfg.jitterPct}`);
    out.push({ id: p.id, style: q.style, weight: q.weight, entrances: q.entrances.slice(), particles: q.particles.slice(), tiltMaxDeg: q.tiltMaxDeg, jitterPct: q.jitterPct });
  }
  if (!out.length) throw new RangeError('word-slam: no text-slam presets');
  if (new Set(out.map((s) => s.style)).size !== out.length) throw new RangeError('word-slam: two presets share a style');
  return out;
}

export function loadWordSlamStyles(cfg, dir = DEFAULT_WORD_SLAM_PRESETS_DIR) {
  const files = readdirSync(dir).filter((f) => /^word-slam-[a-z0-9-]+\.json$/.test(f)).sort();
  return validateWordSlamStyles(files.map((f) => JSON.parse(readFileSync(path.join(dir, f), 'utf8'))), cfg);
}

const pickOf = (rng, xs) => xs[Math.min(xs.length - 1, Math.floor(rng() * xs.length))];
const round = (n, d = 3) => Math.round(n * 10 ** d) / 10 ** d;

/**
 * opts: { config?, configFile?, styles? (validated list), presetsDir?, blocklist? (raw json), guardsConfig?,
 *         flagOn(id) -> bool, gate({ name, source }) -> { allow, reason? }, publish(frame), now?, setTimer?, clearTimer?,
 *         rng?, log? }
 */
export function createWordSlam(opts = {}) {
  const cfg = opts.config ? resolveWordSlamConfig(opts.config) : loadWordSlamConfig(opts.configFile);
  const styles = opts.styles ? validateWordSlamStyles(opts.styles, cfg) : loadWordSlamStyles(cfg, opts.presetsDir);
  const bl = compileBlocklist(opts.blocklist ?? loadBlocklistJson().json);
  const guardsCfg = opts.guardsConfig ?? loadGuardConfig(DEFAULT_GUARDS);
  const now = opts.now ?? Date.now;
  const setTimer = opts.setTimer ?? ((fn, ms) => { const h = setTimeout(fn, ms); h.unref?.(); return h; });
  const clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h));
  const rng = opts.rng ?? mulberry32(cfg.seed);
  const flagOn = (id) => { try { return opts.flagOn?.(id) === true; } catch { return false; } };
  const publish = (f) => { try { opts.publish?.(f); } catch (e) { opts.log?.(`word-slam: publish (${e?.message ?? e})`); } };

  const slots = cfg.slots.slice(0, cfg.maxConcurrent);
  const slotRects = {};
  for (const s of slots) {
    const def = guardsCfg.effects?.[s];
    const reg = def ? guardsCfg.regions?.[def.region] : null;
    if (!reg?.rects?.[0]) throw new RangeError(`word-slam: guards effect ${s} or its region is missing`);
    slotRects[s] = { h: reg.rects[0].slice(), v: (reg.rectsV ?? reg.rects)[0].slice() };
  }
  const pool = createPool({ items: styles.map((s) => ({ id: s.style, weight: s.weight })), noRepeatLast: Math.min(cfg.noRepeatStyles, styles.length - 1), rng });
  const byStyle = new Map(styles.map((s) => [s.style, s]));

  const queue = [];               // { job, at, msgId, userKey }
  const userLast = new Map();     // userKey -> time of their last accepted word
  const active = new Map();       // slot -> { seq, until, msgId, userKey }
  let lastPopAt = -Infinity;
  let pausedUntil = 0;
  let brakeLevel = 0;
  let seq = 0;
  let timer = null;
  let stopped = false;
  const stats = { received: 0, accepted: 0, shown: 0, dropped: {}, refused: {}, preempted: 0, paused: 0, removed: 0 };
  const count = (o, k) => { o[k] = (o[k] ?? 0) + 1; };

  const on = () => flagOn(cfg.flags.master);
  const paused = (t) => t < pausedUntil || brakeLevel >= 2;

  function prune(t) {
    for (const [s, a] of active) if (t >= a.until) active.delete(s);
    while (queue.length && t - queue[0].at > cfg.jobTtlMs) { queue.shift(); count(stats.dropped, 'stale'); }
    if (userLast.size > 2000) for (const [k, at] of userLast) if (t - at >= cfg.perUserCooldownMs) userLast.delete(k);
  }

  function clearAll(reason) {
    if (queue.length) { for (let i = 0; i < queue.length; i++) count(stats.dropped, reason); queue.length = 0; }
    if (active.size) { active.clear(); publish({ op: 'clear' }); }
  }

  function schedule(ms) {
    if (stopped || timer) return;
    timer = setTimer(() => { timer = null; drain(); }, Math.max(1, ms));
  }

  function frameFor(slot, job, t) {
    const style = byStyle.get(pool.pick());
    const keyword = job.kind === 'keyword';
    const tilt = keyword ? Math.max(-style.tiltMaxDeg, Math.min(style.tiltMaxDeg, job.tilt)) : (rng() * 2 - 1) * style.tiltMaxDeg;
    const j = style.jitterPct / 100;
    const sound = flagOn(cfg.flags.sound) && brakeLevel < 2 ? { kind: keyword ? job.sound : pickOf(rng, cfg.sound.kinds), volume: cfg.sound.volume } : null;
    seq += 1;
    return {
      op: 'pop', seq, slot, word: job.text, keyword,
      style: style.style, entrance: pickOf(rng, style.entrances), particles: pickOf(rng, style.particles),
      accent: keyword ? job.accent : pickOf(rng, cfg.palette),
      tiltDeg: round(tilt, 2), jitter: { x: round((rng() * 2 - 1) * j), y: round((rng() * 2 - 1) * j) },
      rects: { h: slotRects[slot].h.slice(), v: slotRects[slot].v.slice() },
      holdMs: cfg.holdMs, enterMs: cfg.enterMs, exitMs: cfg.exitMs, sound,
    };
  }

  function drain() {
    if (stopped) return;
    const t = now();
    prune(t);
    if (!on()) { clearAll('flag-off'); return; }
    if (paused(t)) { clearAll('paused'); return; }
    while (queue.length) {
      const wait = lastPopAt + cfg.cooldownMs - t;
      if (wait > 0) { schedule(wait); return; }
      const free = slots.filter((s) => !active.has(s));
      if (!free.length) { schedule(Math.min(...[...active.values()].map((a) => a.until - t))); return; }
      let shown = false;
      for (const slot of free) {
        let v;
        try { v = opts.gate ? opts.gate({ name: slot, source: 'chat' }) : { allow: true }; } catch { v = { allow: false, reason: 'gate-error' }; }
        if (!v?.allow) { count(stats.refused, v?.reason ?? 'refused'); continue; }
        const item = queue.shift();
        const f = frameFor(slot, item.job, t);
        active.set(slot, { seq: f.seq, until: t + cfg.holdMs + 1, msgId: item.msgId, userKey: item.userKey }); // + 1: the guards count the end ms as busy
        lastPopAt = t;
        stats.shown += 1;
        publish(f);
        shown = true;
        break;
      }
      if (!shown) { schedule(cfg.retryMs); return; }
    }
  }

  function onChat(ev) {
    if (stopped || ev?.kind !== 'chat.message') return null;
    stats.received += 1;
    const t = now();
    prune(t);
    if (!on()) { count(stats.dropped, 'flag-off'); clearAll('flag-off'); return null; }
    if (paused(t)) { count(stats.dropped, 'paused'); return null; }
    const uid = ev.user?.pseudoId ?? ev.user?.platformUserId;
    const userKey = uid ? `${String(ev.platform ?? '')}:${String(uid)}` : null;
    if (userKey && t - (userLast.get(userKey) ?? -Infinity) < cfg.perUserCooldownMs) { count(stats.dropped, 'user-cooldown'); return null; }
    const { job, reason } = explainWordSlam(ev, { cfg, blocklist: bl, rng });
    if (!job) { count(stats.dropped, reason); return null; }
    if (userKey) userLast.set(userKey, t);
    stats.accepted += 1;
    queue.push({ job, at: t, msgId: ev.id ?? null, userKey });
    while (queue.length > cfg.queueMax) { queue.shift(); count(stats.dropped, 'queue-full'); }
    drain();
    return job;
  }

  /** Guards onPreempt: a slot taken by a higher-priority effect comes down now. */
  function onPreempt(p) {
    const a = active.get(p?.name);
    if (!a) return;
    active.delete(p.name);
    stats.preempted += 1;
    publish({ op: 'off', seq: a.seq, slot: p.name });
  }

  /** Pause for ms (pops down, queue emptied). */
  function pauseFor(ms) {
    if (!(ms > 0)) return;
    pausedUntil = Math.max(pausedUntil, now() + ms);
    stats.paused += 1;
    clearAll('paused');
  }

  /** Guards onDecision: an admitted (or released) big moment pauses Word Slam for that effect's length. */
  function onDecision(row) {
    if (!row || (row.verdict !== 'allow' && row.verdict !== 'release')) return;
    if (!cfg.pauseOn.includes(row.effect)) return;
    pauseFor(guardsCfg.effects?.[row.effect]?.durationMs ?? 0);
  }

  function onBrake(level) {
    brakeLevel = Number.isInteger(level) ? level : 0;
    if (brakeLevel >= 2) clearAll('brake');
  }

  function removeWhere(test) {
    let n = 0;
    for (let i = queue.length - 1; i >= 0; i--) if (test(queue[i])) { queue.splice(i, 1); n++; }
    for (const [slot, a] of [...active]) if (test(a)) { active.delete(slot); publish({ op: 'off', seq: a.seq, slot }); n++; }
    stats.removed += n;
    return n;
  }
  /** A deleted message: its queued word and its pop go. Returns how many were removed. */
  const removeByMessage = (id) => (id ? removeWhere((x) => x.msgId === id) : 0);
  /** A timeout or ban: that viewer's queued words and pops go. userKey = '<platform>:<pseudoId>'. */
  const removeByUser = (userKey) => (userKey ? removeWhere((x) => x.userKey === userKey) : 0);

  function stop() {
    stopped = true;
    if (timer) { clearTimer(timer); timer = null; }
    queue.length = 0;
    active.clear();
  }

  return {
    onChat, onPreempt, onDecision, onBrake, pauseFor, removeByMessage, removeByUser, stop, drain,
    state: () => ({ queued: queue.length, active: [...active.keys()], pausedUntil, brake: brakeLevel, on: on() }),
    stats: () => JSON.parse(JSON.stringify(stats)),
    styles: () => styles.map((s) => s.style),
  };
}
