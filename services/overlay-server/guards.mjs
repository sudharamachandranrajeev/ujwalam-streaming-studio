// SPDX-License-Identifier: GPL-3.0-or-later
// Effect guards (v1 F4/F5): one shared budget for effects and event-driven animated layers. Node stdlib only.
//
//   const guards = createEffectGuards({ config, now, audit, deliver });
//   bridge = createOverlayBridge({ effectGate: guards.gate });          // sync gate: { allow, reason }
//   guards.setDeliver((effect) => bridge.deliverEffect(effect.name));   // used when a queued effect is released
//
// What gate(effect) enforces, in this order (effect = { name, source?, canvas? }):
//   1. unknown effect name                    -> refuse 'unknown-effect' (fail closed: no config, no play)
//   2. the same effect is still running       -> refuse 'busy'            (legacy pages drop while busy)
//   3. per-effect cooldown                    -> refuse 'cooldown'        (legacy counts it from the END of the play)
//   4. shared budget (plays per window)       -> refuse 'budget'
//   5. claimed screen region overlaps a play that is still running:
//        incoming priority higher AND the running one is interruptible -> preempt it (hook onPreempt), go on
//        otherwise the incoming effect's onOverlap: 'drop' -> refuse 'region-busy'; 'queue' -> 'queued'
//        (bounded queue, priority first then arrival order, expires after ttlMs -> dropped 'queue-expired').
//        Effects never stack: an overlapping play is never admitted next to a running one.
//   6. flash safety, per canvas: the flashes the play would add (offsets from its start) plus the flashes already
//        scheduled must stay within maxPerSecond in every windowMs window -> refuse 'flash-limit'.
// Every decision (allow, refuse, queue, release, drop, preempt) is counted, kept in a short ring and sent to the
// audit as a system row with a reason code and numbers only. No chat text, names or ids are ever stored here.
//
// Flash rate: the DECLARED offsets from guards.json ('flashes') are scheduled per canvas as above. On top of that,
// the MEASURED peak from `fx test` (tools/fx-test.mjs: rendered-frame luminance, flash-detect.mjs) is persisted in
// data/effects/flash-measurements.json and applied at start (opts.measurements = loadFlashMeasurements(file)), or
// live through guards.reportMeasuredFlashes({ effect, canvas, flashesPerSecond }). An effect measured above
// maxPerSecond on a canvas is refused 'flash-limit' there. Effects without a measurement rest on the declared
// offsets only, which stay UNVERIFIED.

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

export const REASONS = Object.freeze(['unknown-effect', 'busy', 'cooldown', 'budget', 'region-busy', 'flash-limit', 'queued', 'queue-expired', 'queue-full', 'preempted', 'bad-name', 'element-budget', 'brake']);
// D494 stream brake (setBrake, from the host's overlay.brake): at level 2 the gate refuses 'brake' for an effect marked
// heavy: true in guards.json and for any effect while maxActive plays are already running, and the budget shrinks to
// budgetFactor of maxPerMinute (refused 'budget'). Levels 0 and 1 change nothing here.
export const BRAKE_DEFAULT = Object.freeze({ level: 0, maxActive: 1, budgetFactor: 0.5 });
/** Throws RangeError on a bad brake; returns a clean copy. */
export function validateBrake(b) {
  if (!isObj(b)) throw new RangeError('brake must be an object');
  const out = { ...BRAKE_DEFAULT, level: b.level };
  if (!Number.isInteger(b.level) || b.level < 0 || b.level > 2) throw new RangeError('brake.level must be 0, 1 or 2');
  if (b.maxActive !== undefined) { if (!Number.isInteger(b.maxActive) || b.maxActive < 0 || b.maxActive > 8) throw new RangeError('brake.maxActive must be 0..8'); out.maxActive = b.maxActive; }
  if (b.budgetFactor !== undefined) { if (!num(b.budgetFactor, 0.1, 1)) throw new RangeError('brake.budgetFactor must be 0.1..1'); out.budgetFactor = b.budgetFactor; }
  return out;
}
const TOKEN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const SOURCE_TOKEN = /^[A-Za-z0-9_.:-]{1,32}$/;
const CANVASES = ['h', 'v'];

// ---- seeded RNG and pools ----
/** mulberry32: small, fast, good enough for picking effects. Same seed, same sequence. */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Weighted pick that does not repeat any of the last `noRepeatLast` picks while another choice exists.
 *  items: [{ id, weight > 0 }]. rng: () => [0,1). If every item was used recently the oldest-used rule relaxes:
 *  the most recent pick is still excluded when there are at least two items. history: the picks of an earlier pool over
 *  the same kind of items (oldest first), so a rebuilt pool keeps the no-repeat rule. */
export function createPool({ items, noRepeatLast = 1, rng, history: before = [] }) {
  if (!Array.isArray(items) || !items.length) throw new RangeError('pool needs items');
  for (const it of items) if (typeof it.id !== 'string' || !(it.weight > 0) || !Number.isFinite(it.weight)) throw new RangeError('pool item needs id and weight > 0');
  if (!Number.isInteger(noRepeatLast) || noRepeatLast < 0) throw new RangeError('noRepeatLast must be an integer >= 0');
  const history = (Array.isArray(before) ? before : []).filter((id) => typeof id === 'string').slice(-Math.max(noRepeatLast, 1) * 4);
  return {
    history: () => [...history],
    pick() {
      const recent = new Set(noRepeatLast ? history.slice(-noRepeatLast) : []);
      let pool = items.filter((i) => !recent.has(i.id));
      if (!pool.length) pool = items.length > 1 ? items.filter((i) => i.id !== history[history.length - 1]) : items;
      const total = pool.reduce((s, i) => s + i.weight, 0);
      let r = rng() * total;
      let chosen = pool[pool.length - 1];
      for (const i of pool) { r -= i.weight; if (r < 0) { chosen = i; break; } }
      history.push(chosen.id);
      if (history.length > Math.max(noRepeatLast, 1) * 4) history.splice(0, history.length - Math.max(noRepeatLast, 1) * 4);
      return chosen.id;
    },
  };
}

// ---- config ----
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const num = (v, min, max) => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;

/** Throws RangeError listing every problem. Returns the config (not copied). */
export function validateGuardConfig(c) {
  const errs = [];
  const bad = (m) => errs.push(m);
  if (!isObj(c)) throw new RangeError('guards config must be an object');
  if (c.version !== 1) bad('version must be 1');
  if (!isObj(c.flash) || !num(c.flash.maxPerSecond, 0, 3)) bad('flash.maxPerSecond must be a number from 0 to 3 (the settled limit)');
  if (isObj(c.flash) && !num(c.flash.windowMs, 100, 10_000)) bad('flash.windowMs must be 100..10000');
  if (!isObj(c.budget) || !num(c.budget.maxPerMinute, 1, 10_000) || !num(c.budget.windowMs, 1000, 3_600_000)) bad('budget.maxPerMinute and windowMs are required numbers');
  if (!isObj(c.queue) || !num(c.queue.max, 0, 64) || !num(c.queue.ttlMs, 0, 60_000)) bad('queue.max and ttlMs are required numbers');
  // D522 budget lanes (optional): an effect with lane: '<id>' counts against that lane's own plays-per-window instead of
  // the shared budget, so a busy low-priority layer (Chat Word Slam) never uses up the budget of kill effects or alerts.
  // Everything else (busy, cooldown, regions with priority and preemption, flash safety, brake) stays shared.
  if (c.lanes !== undefined) {
    if (!isObj(c.lanes)) bad('lanes must be an object');
    else for (const [id, l] of Object.entries(c.lanes)) {
      if (!TOKEN.test(id)) bad(`lane id ${id}`);
      if (!isObj(l) || !num(l.maxPerMinute, 1, 10_000) || !num(l.windowMs, 1000, 3_600_000)) bad(`lane ${id}: maxPerMinute and windowMs are required numbers`);
    }
  }
  if (!isObj(c.regions)) bad('regions must be an object');
  else {
    for (const [id, r] of Object.entries(c.regions)) {
      if (!TOKEN.test(id)) bad(`region id ${id}`);
      if (!Array.isArray(r?.rects) || !r.rects.length) { bad(`region ${id}: rects required`); continue; }
      // rectsV (D493, optional): the region's rects on the vertical canvas when they differ from the horizontal ones
      if (r.rectsV !== undefined && (!Array.isArray(r.rectsV) || !r.rectsV.length)) bad(`region ${id}: rectsV must be a non-empty list`);
      for (const q of [...r.rects, ...(Array.isArray(r.rectsV) ? r.rectsV : [])]) if (!Array.isArray(q) || q.length !== 4 || !q.every((n) => num(n, 0, 1)) || q[2] <= 0 || q[3] <= 0 || q[0] + q[2] > 1.0001 || q[1] + q[3] > 1.0001) bad(`region ${id}: bad rect ${JSON.stringify(q)}`);
    }
  }
  if (!isObj(c.effects) || !Object.keys(c.effects).length) bad('effects must be a non-empty object');
  else {
    for (const [id, e] of Object.entries(c.effects)) {
      if (!TOKEN.test(id)) bad(`effect id ${id}`);
      if (!num(e?.durationMs, 1, 600_000)) bad(`effect ${id}: durationMs`);
      if (!num(e?.cooldownMs, 0, 600_000)) bad(`effect ${id}: cooldownMs`);
      if (e?.cooldownFrom !== 'end' && e?.cooldownFrom !== 'start') bad(`effect ${id}: cooldownFrom must be end or start`);
      if (!isObj(c.regions) || !c.regions[e?.region]) bad(`effect ${id}: unknown region ${e?.region}`);
      if (!Number.isInteger(e?.priority) || e.priority < 0 || e.priority > 1000) bad(`effect ${id}: priority`);
      if (e?.onOverlap !== 'drop' && e?.onOverlap !== 'queue') bad(`effect ${id}: onOverlap must be drop or queue`);
      if (typeof e?.interruptible !== 'boolean') bad(`effect ${id}: interruptible must be boolean`);
      if (!Array.isArray(e?.flashes) || !e.flashes.every((n) => num(n, 0, 600_000))) bad(`effect ${id}: flashes must be offsets in ms`);
      if (e?.heavy !== undefined && typeof e.heavy !== 'boolean') bad(`effect ${id}: heavy must be boolean (D494 brake)`);
      if (e?.lane !== undefined && !(isObj(c.lanes) && isObj(c.lanes[e.lane]))) bad(`effect ${id}: unknown lane ${e.lane}`);
    }
  }
  for (const [id, p] of Object.entries(c.pools ?? {})) {
    if (!Array.isArray(p?.items) || !p.items.length) bad(`pool ${id}: items`);
    else for (const i of p.items) if (!isObj(c.effects) || !c.effects[i?.id] || !(i.weight > 0)) bad(`pool ${id}: item ${i?.id} is not a known effect with weight > 0`);
    if (!Number.isInteger(p?.noRepeatLast) || p.noRepeatLast < 0) bad(`pool ${id}: noRepeatLast`);
  }
  if (c.rules !== undefined && !isObj(c.rules)) bad('rules must be an object');
  else if (c.rules?.campop !== undefined) { validateCamPopVoice(c.rules.campop, bad); validateCamPopMotion(c.rules.campop, bad); }
  if (errs.length) throw new RangeError(`invalid guards config: ${errs.join('; ')}`);
  return c;
}

// Project audio source ids (data/schemas/project.schema.json $defs.id).
const AUDIO_ID = /^[a-z][a-z0-9_-]{0,63}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

// rules.campop.voice: the mic spike trigger. audioSource names the project audio source whose meter the host feeds to
// the rule (op "mic" on the overlay child); null or absent = no mic feed. Data, never a device name in engine code.
function validateCamPopVoice(r, bad) {
  if (!isObj(r)) { bad('rules.campop must be an object'); return; }
  const v = r.voice;
  if (!isObj(v)) { bad('rules.campop.voice must be an object'); return; }
  if (typeof v.enabled !== 'boolean') bad('rules.campop.voice.enabled must be boolean');
  if (!num(v.spikeLevel, 0, 1) || v.spikeLevel === 0) bad('rules.campop.voice.spikeLevel must be a linear level above 0, at most 1');
  if (!num(v.holdMs, 0, 60_000)) bad('rules.campop.voice.holdMs must be 0..60000');
  if (v.gapMs !== undefined && !num(v.gapMs, 0, 2000)) bad('rules.campop.voice.gapMs must be 0..2000');
  const a = v.audioSource;
  if (a === undefined || a === null) return;
  if (!isObj(a)) { bad('rules.campop.voice.audioSource must be an object or null'); return; }
  if (typeof a.id !== 'string' || !AUDIO_ID.test(a.id)) bad('rules.campop.voice.audioSource.id must be a project audio source id');
  if (a.status !== 'unverified' && a.status !== 'verified') bad('rules.campop.voice.audioSource.status must be unverified or verified');
  if (typeof a.source !== 'string' || !a.source.trim()) bad('rules.campop.voice.audioSource.source is required');
  if (typeof a.checked !== 'string' || !DATE.test(a.checked) || Number.isNaN(Date.parse(a.checked))) bad('rules.campop.voice.audioSource.checked must be a YYYY-MM-DD date');
}

// D487: rules.campop.motion (how the host grows and shrinks the camera layer) and rules.campop.calibrate ("Set from my
// voice"). Both optional; the ranges here are the ones the host accepts in campop.set (app/host/src/campop.h).
function validateCamPopMotion(r, bad) {
  if (!isObj(r)) return;
  const m = r.motion;
  if (m !== undefined) {
    if (!isObj(m)) bad('rules.campop.motion must be an object');
    else {
      if (!num(m.fromScale, 0.05, 1)) bad('rules.campop.motion.fromScale must be 0.05..1');
      if (!Number.isInteger(m.steps) || m.steps < 1 || m.steps > 60) bad('rules.campop.motion.steps must be an integer 1..60');
      if (!num(m.inMs, 0, 2000) || !num(m.outMs, 0, 2000)) bad('rules.campop.motion.inMs and outMs must be 0..2000');
      if (m.anchor !== 'centre') bad('rules.campop.motion.anchor must be centre');
    }
  }
  if (r.cap !== undefined) { // D487 review: the longest a pop stays up with extends, then a forced rest
    if (!isObj(r.cap) || !Number.isInteger(r.cap.maxUpMs) || r.cap.maxUpMs < 1000 || r.cap.maxUpMs > 120_000) bad('rules.campop.cap.maxUpMs must be an integer 1000..120000');
    else if (!Number.isInteger(r.cap.restMs) || r.cap.restMs < 0 || r.cap.restMs > 120_000) bad('rules.campop.cap.restMs must be an integer 0..120000');
  }
  if (r.regionPad !== undefined && !num(r.regionPad, 0, 0.5)) bad('rules.campop.regionPad must be 0..0.5');
  validateCamPopEffects(r.effects, bad, r.regionPad, isObj(r.cap) ? r.cap.maxUpMs : undefined);
  const k = r.calibrate;
  if (k !== undefined) {
    if (!isObj(k)) bad('rules.campop.calibrate must be an object');
    else {
      if (!Number.isInteger(k.sampleMs) || k.sampleMs < 2000 || k.sampleMs > 30_000) bad('rules.campop.calibrate.sampleMs must be 2000..30000');
      if (!num(k.percentile, 1, 99)) bad('rules.campop.calibrate.percentile must be 1..99');
      if (!num(k.fraction, 0.05, 1)) bad('rules.campop.calibrate.fraction must be 0.05..1');
      if (!num(k.minLevel, 0.001, 1) || !num(k.maxLevel, 0.001, 1) || k.minLevel > k.maxLevel) bad('rules.campop.calibrate.minLevel and maxLevel must be 0.001..1, min <= max');
    }
  }
}

// D491: rules.campop.effects (the pop effects the host draws; ranges = the ones campop.set accepts, studio_campop.cpp).
// Entrances stay under 600 ms and exits under 400 ms (the overlay motion rule), each block has a source and a status.
const HEX = /^#[0-9a-f]{6}$/i;
export const CAMPOP_FX = Object.freeze(['grow', 'punch', 'flip', 'neon', 'bounce', 'squash', 'slide', 'rim', 'tilt']); // the random pick (spotlight, takeover: the big-moment trigger)
// D491 review fix: every effect that moves or grows the camera stays inside the camera region the guards claim
// (rules.campop.regionPad of the camera width on each side): punch (overshoot - 1) / 2 + shakePct, bounce maxPct / 2 +
// liftPct, squash amount / 2, slide maxGapPct (the farthest an item slides from; farther ones grow instead). rim and tilt
// draw inside the camera's own box (no reach); the takeover (V only) covers nothing but the game by design (host).
// D491 d review fix (M2): a spotlight, takeover or freeze can only start again on the pop it runs on when its cooldown
// is shorter than that pop: the spotlight's cooldown is at least the longest pop (cap.maxUpMs), the takeover's and the
// freeze's are longer than their own in + hold + out. (The host keeps the level of one that still shows anyway.)
function validateCamPopEffects(e, bad, regionPad, maxUpMs) {
  if (e === undefined) return;
  if (!isObj(e)) { bad('rules.campop.effects must be an object'); return; }
  const src = (k) => {
    if (!isObj(e[k])) { bad(`rules.campop.effects.${k} must be an object`); return false; }
    if (typeof e[k].source !== 'string' || !e[k].source.trim()) bad(`rules.campop.effects.${k}.source is required`);
    if (e[k].status !== 'unverified' && e[k].status !== 'verified') bad(`rules.campop.effects.${k}.status must be unverified or verified`);
    return true;
  };
  const ms = (k, o, lo, hi) => { if (!Number.isInteger(o) || o < lo || o > hi) bad(`rules.campop.effects.${k} must be an integer ${lo}..${hi}`); };
  const pad = typeof regionPad === 'number' ? regionPad : 0.18;
  const reach = (k, r) => { if (!(r <= pad + 1e-9)) bad(`rules.campop.effects.${k} reaches ${Math.round(r * 1000) / 10} % past the camera, beyond rules.campop.regionPad (${pad * 100} %)`); };
  if (src('punch')) {
    const p = e.punch;
    ms('punch.inMs', p.inMs, 1, 599); ms('punch.outMs', p.outMs, 0, 399); ms('punch.shakeMs', p.shakeMs, 0, 2000);
    if (!num(p.overshoot, 1, 1.25)) bad('rules.campop.effects.punch.overshoot must be 1..1.25');
    if (!num(p.peakAt, 0.1, 0.9)) bad('rules.campop.effects.punch.peakAt must be 0.1..0.9');
    if (!num(p.shakePct, 0, 6)) bad('rules.campop.effects.punch.shakePct must be 0..6');
    if (!num(p.shakeHz, 0, 30)) bad('rules.campop.effects.punch.shakeHz must be 0..30');
  }
  if (src('flip')) {
    const f = e.flip;
    ms('flip.inMs', f.inMs, 1, 599); ms('flip.outMs', f.outMs, 0, 399); ms('flip.swingMs', f.swingMs, 0, 5000); ms('flip.decayMs', f.decayMs, 1, 20000);
    if (!num(f.edge, 0.01, 1)) bad('rules.campop.effects.flip.edge must be 0.01..1');
    if (!num(f.swingDeg, 0, 10)) bad('rules.campop.effects.flip.swingDeg must be 0..10');
  }
  if (src('neon')) {
    const n = e.neon;
    if (typeof n.color !== 'string' || !HEX.test(n.color)) bad('rules.campop.effects.neon.color must be #rrggbb');
    if (typeof n.colorToken !== 'string' || !/^--[a-z0-9-]+$/.test(n.colorToken)) bad('rules.campop.effects.neon.colorToken must be a brand token name');
    if (!num(n.rimPct, 0, 10)) bad('rules.campop.effects.neon.rimPct must be 0..10');
    if (!num(n.glowPct, 0, 20)) bad('rules.campop.effects.neon.glowPct must be 0..20');
  }
  if (e.bounce !== undefined && src('bounce')) {
    const b = e.bounce;
    ms('bounce.attackMs', b.attackMs, 1, 2000); ms('bounce.releaseMs', b.releaseMs, 1, 5000);
    if (!num(b.maxPct, 0, 10)) bad('rules.campop.effects.bounce.maxPct must be 0..10');
    if (!num(b.liftPct, 0, 5)) bad('rules.campop.effects.bounce.liftPct must be 0..5');
    if (!num(b.floor, 0, 1) || !num(b.ceil, 0, 1) || !(b.ceil > b.floor)) bad('rules.campop.effects.bounce floor..ceil must be 0..1 with ceil above floor');
    reach('bounce', (b.maxPct ?? 0) / 200 + (b.liftPct ?? 0) / 100);
  }
  if (e.squash !== undefined && src('squash')) {
    const q = e.squash;
    ms('squash.inMs', q.inMs, 1, 599); ms('squash.outMs', q.outMs, 0, 399); ms('squash.wobbleMs', q.wobbleMs, 50, 2000);
    if (!num(q.amount, 0, 0.4)) bad('rules.campop.effects.squash.amount must be 0..0.4');
    reach('squash', (q.amount ?? 0) / 2);
  }
  if (e.slide !== undefined && src('slide')) {
    const l = e.slide;
    ms('slide.inMs', l.inMs, 1, 599); ms('slide.outMs', l.outMs, 0, 399);
    if (!num(l.maxGapPct, 0, 50)) bad('rules.campop.effects.slide.maxGapPct must be 0..50');
    reach('slide', (l.maxGapPct ?? 0) / 100);
  }
  if (e.spotlight !== undefined && src('spotlight')) {
    const s = e.spotlight;
    ms('spotlight.inMs', s.inMs, 0, 599); ms('spotlight.outMs', s.outMs, 0, 399); ms('spotlight.cooldownMs', s.cooldownMs, 10000, 3600000);
    if (Number.isInteger(maxUpMs) && Number.isInteger(s.cooldownMs) && s.cooldownMs < maxUpMs) bad('rules.campop.effects.spotlight.cooldownMs must be at least rules.campop.cap.maxUpMs (one spotlight per pop)');
    if (!num(s.dim, 0, 0.8)) bad('rules.campop.effects.spotlight.dim must be 0..0.8');
    // D491 c: the trigger is every chat message and every saved kill chain (user rule 2026-12-05); no burst window
    if (s.chatBurst !== undefined) bad('rules.campop.effects.spotlight.chatBurst is gone (D491 c: every chat message is a big moment)');
  }
  if (e.rim !== undefined && src('rim')) {
    const r = e.rim;
    ms('rim.attackMs', r.attackMs, 1, 2000); ms('rim.releaseMs', r.releaseMs, 1, 5000);
    if (!num(r.min, 0, 1)) bad('rules.campop.effects.rim.min must be 0..1');
  }
  if (e.tilt !== undefined && src('tilt')) {
    const t = e.tilt;
    ms('tilt.inMs', t.inMs, 1, 599); ms('tilt.outMs', t.outMs, 0, 399); ms('tilt.swayMs', t.swayMs, 0, 10000);
    ms('tilt.sheenMs', t.sheenMs, 0, 3000); ms('tilt.sheenEveryMs', t.sheenEveryMs, 1000, 20000);
    if (!num(t.yawDeg, 0, 30)) bad('rules.campop.effects.tilt.yawDeg must be 0..30');
    if (!num(t.pitchDeg, 0, 15)) bad('rules.campop.effects.tilt.pitchDeg must be 0..15');
    if (!num(t.swayDeg, 0, 10)) bad('rules.campop.effects.tilt.swayDeg must be 0..10');
    if (!num(t.sheen, 0, 0.6)) bad('rules.campop.effects.tilt.sheen must be 0..0.6');
    if (Number.isInteger(t.sheenMs) && Number.isInteger(t.sheenEveryMs) && t.sheenMs > t.sheenEveryMs) bad('rules.campop.effects.tilt.sheenMs must not be longer than sheenEveryMs');
  }
  if (e.takeover !== undefined && src('takeover')) {
    const k = e.takeover;
    ms('takeover.inMs', k.inMs, 0, 599); ms('takeover.outMs', k.outMs, 0, 399); ms('takeover.holdMs', k.holdMs, 0, 30000);
    ms('takeover.cooldownMs', k.cooldownMs, 10000, 3600000);
    if (!num(k.maxPct, 10, 100)) bad('rules.campop.effects.takeover.maxPct must be 10..100');
    if ([k.inMs, k.holdMs, k.outMs, k.cooldownMs].every(Number.isInteger) && k.cooldownMs <= k.inMs + k.holdMs + k.outMs) bad('rules.campop.effects.takeover.cooldownMs must be longer than inMs + holdMs + outMs');
  }
  if (e.freeze !== undefined && src('freeze')) { // D491 d freeze-zoom
    const z = e.freeze;
    ms('freeze.inMs', z.inMs, 0, 599); ms('freeze.outMs', z.outMs, 0, 399); ms('freeze.holdMs', z.holdMs, 0, 5000);
    ms('freeze.cooldownMs', z.cooldownMs, 10000, 3600000);
    if (!num(z.zoom, 1, 1.6)) bad('rules.campop.effects.freeze.zoom must be 1..1.6');
    if (!num(z.centerX, 0, 1) || !num(z.centerY, 0, 1)) bad('rules.campop.effects.freeze.centerX and centerY must be 0..1');
    if ([z.inMs, z.holdMs, z.outMs, z.cooldownMs].every(Number.isInteger) && z.cooldownMs <= z.inMs + z.holdMs + z.outMs) bad('rules.campop.effects.freeze.cooldownMs must be longer than inMs + holdMs + outMs');
  }
  if (isObj(e.punch)) reach('punch', ((e.punch.overshoot ?? 1) - 1) / 2 + (e.punch.shakePct ?? 0) / 100);
  if (e.weights !== undefined) {
    if (!isObj(e.weights)) bad('rules.campop.effects.weights must be an object');
    else for (const [k, w] of Object.entries(e.weights)) if (!CAMPOP_FX.includes(k) || !num(w, 0, 100)) bad(`rules.campop.effects.weights.${k} must be a known effect with weight 0..100`);
  }
}

export function loadGuardConfig(file) {
  return validateGuardConfig(JSON.parse(readFileSync(file, 'utf8')));
}

// ---- measured flash rates (fx test, data/effects/flash-measurements.json) ----
// { version: 1, definition, measurements: { <effect>: { h?: rec, v?: rec } } }, rec = { flashesPerSecond, frames, fps,
// date (YYYY-MM-DD), method ('host' | 'video' | 'frames'), pass, ... }. Written only by tools/fx-test.mjs --write.

/** Throws RangeError listing every problem. Returns the object (not copied). */
export function validateFlashMeasurements(m) {
  const errs = [];
  const bad = (s) => errs.push(s);
  if (!isObj(m)) throw new RangeError('flash measurements: not an object');
  if (m.version !== 1) bad('version must be 1');
  if (!isObj(m.measurements)) bad('measurements must be an object');
  for (const [effect, per] of Object.entries(isObj(m.measurements) ? m.measurements : {})) {
    if (!TOKEN.test(effect)) bad(`measurements: bad effect name ${effect.slice(0, 32)}`);
    if (!isObj(per)) { bad(`measurements.${effect} must be an object`); continue; }
    for (const [canvas, rec] of Object.entries(per)) {
      const at = `measurements.${effect}.${canvas}`;
      if (!CANVASES.includes(canvas)) { bad(`${at}: canvas must be h or v`); continue; }
      if (!isObj(rec)) { bad(`${at} must be an object`); continue; }
      if (!num(rec.flashesPerSecond, 0, 1000)) bad(`${at}.flashesPerSecond must be a number 0..1000`);
      if (!Number.isInteger(rec.frames) || rec.frames < 1) bad(`${at}.frames must be a positive integer (evidence)`);
      if (!num(rec.fps, 1, 1000)) bad(`${at}.fps must be 1..1000`);
      if (typeof rec.date !== 'string' || !DATE.test(rec.date) || Number.isNaN(Date.parse(rec.date))) bad(`${at}.date must be YYYY-MM-DD`);
      if (!['host', 'video', 'frames'].includes(rec.method)) bad(`${at}.method must be host, video or frames`);
    }
  }
  if (errs.length) throw new RangeError(`flash measurements: ${errs.join('; ')}`);
  return m;
}

/** The measurements file, validated; an absent file is an empty set (nothing measured yet). */
export function loadFlashMeasurements(file) {
  if (!existsSync(file)) return { version: 1, measurements: {} };
  return validateFlashMeasurements(JSON.parse(readFileSync(file, 'utf8')));
}

/** Insert or replace one measurement and write the file (temp file, then rename). Returns the whole object. */
export function saveFlashMeasurement(file, { effect, canvas, record, definition }) {
  const m = existsSync(file) ? validateFlashMeasurements(JSON.parse(readFileSync(file, 'utf8'))) : { version: 1, measurements: {} };
  if (definition) m.definition = definition;
  (m.measurements[effect] ??= {})[canvas] = record;
  validateFlashMeasurements(m);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(m, null, 2)}\n`);
  renameSync(tmp, file);
  return m;
}

// ---- geometry ----
const overlap = (a, b) => a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3];
const regionsOverlap = (ra, rb) => ra.some((a) => rb.some((b) => overlap(a, b)));

/** Largest number of times inside any window of `windowMs` (a window starts at one of the times). */
export function maxInWindow(times, windowMs) {
  const t = [...times].sort((a, b) => a - b);
  let best = 0;
  let j = 0;
  for (let i = 0; i < t.length; i++) {
    while (t[i] - t[j] >= windowMs) j++;
    best = Math.max(best, i - j + 1);
  }
  return best;
}

/** opts: { config, now?, audit?, deliver?, onPreempt?, onDecision?, setTimer?, clearTimer?, seed?, ringSize? }
 *  audit: anything with recordSystem({subtype, source, verdict, reason, detail}) (the event-core audit). */
export function createEffectGuards(opts) {
  let cfg = validateGuardConfig(opts.config);
  const now = opts.now ?? Date.now;
  const setTimer = opts.setTimer ?? ((fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; });
  const clearTimer = opts.clearTimer ?? clearTimeout;
  const ringSize = opts.ringSize ?? 200;
  let deliver = opts.deliver ?? null;
  const rng = mulberry32(opts.seed ?? cfg.seed ?? 1);
  const makePools = (c) => new Map(Object.entries(c.pools ?? {}).map(([id, p]) => [id, createPool({ items: p.items, noRepeatLast: p.noRepeatLast, rng })]));
  let pools = makePools(cfg);

  const active = [];                    // admitted plays: { id, name, start, end, priority, interruptible, rects: { h, v } }
  const lastEnd = new Map();            // effect -> end of its last admitted play
  const budgetStamps = [];              // start times of admitted plays inside the budget window
  const laneStamps = new Map();         // D522: lane id -> start times of its admitted plays inside the lane window
  const flashTimes = { h: [], v: [] };  // scheduled flash instants per canvas
  const measured = new Map();           // `${effect}:${canvas}` -> measured flashes per second (from fx test)
  const queue = [];                     // { effect, queuedAt, seq }
  // Element shows (E3): hold screen rects per canvas only. Own budget, never the effects budget.
  const elementPlays = [];              // { id, end, rects: [{ canvas: 'h'|'v', r }] }
  const elementStamps = [];
  const elementBudget = { maxPerMinute: 12, windowMs: 60000, ...(opts.elementBudget ?? {}) };
  const ftOwner = new Map();            // flash instant -> play (only to cut a preempted play's later flashes)
  let seq = 0;
  let playId = 0;
  let timer = null;
  let extendCount = 0;                  // D487: plays lengthened by extend()
  let brake = { ...BRAKE_DEFAULT };     // D494: the stream brake (setBrake)
  const regionOverride = new Map();     // D487 review: region id -> { h?, v? } rects measured from the project
  // A region's rects per canvas: the override for that canvas when set, else guards.json (normalised; rectsV on the
  // vertical canvas when the region has them, D493).
  const regionRects = (id) => {
    const o = regionOverride.get(id);
    const base = cfg.regions[id]?.rects ?? [];
    return { h: o?.h ?? base, v: o?.v ?? cfg.regions[id]?.rectsV ?? base };
  };
  // Two holds meet when they share a canvas and their rects on that canvas overlap.
  const meets = (ra, ca, rb, cb) => ca.some((c) => cb.includes(c) && regionsOverlap(ra[c], rb[c]));

  function reportMeasuredFlashes({ effect, canvas, flashesPerSecond }) {
    if (!cfg.effects[effect] || !CANVASES.includes(canvas) || !num(flashesPerSecond, 0, 1000)) throw new RangeError('bad measurement');
    measured.set(`${effect}:${canvas}`, flashesPerSecond);
  }
  // Persisted fx test results (opts.measurements = loadFlashMeasurements(...)): applied at start. An effect that is
  // not in this config is skipped (it can never pass the gate anyway).
  if (opts.measurements) {
    validateFlashMeasurements(opts.measurements);
    for (const [effect, per] of Object.entries(opts.measurements.measurements)) {
      if (!cfg.effects[effect]) continue;
      for (const [canvas, rec] of Object.entries(per)) reportMeasuredFlashes({ effect, canvas, flashesPerSecond: rec.flashesPerSecond });
    }
  }

  const stats = { allowed: 0, refused: 0, queued: 0, released: 0, dropped: 0, preempted: 0, byReason: {}, byEffect: {} };
  const ring = [];

  function count(name, key) {
    const e = (stats.byEffect[name] ??= { allowed: 0, refused: 0, queued: 0, released: 0, dropped: 0, preempted: 0 });
    e[key]++;
  }

  function record(verdict, effect, reason, extra = {}) {
    const key = { allow: 'allowed', refuse: 'refused', queue: 'queued', release: 'released', drop: 'dropped', preempt: 'preempted' }[verdict];
    stats[key]++;
    if (reason) stats.byReason[reason] = (stats.byReason[reason] ?? 0) + 1;
    count(effect.name, key);
    const row = { at: now(), effect: effect.name, source: effect.source, verdict, reason: reason ?? null, ...extra };
    ring.push(row);
    if (ring.length > ringSize) ring.shift();
    try {
      opts.audit?.recordSystem({
        subtype: 'effect-guard', source: 'rule', verdict, reason: reason ?? undefined,
        detail: { effect: effect.name, origin: effect.source, ...extra },
      });
    } catch { /* the audit never blocks the gate */ }
    try { opts.onDecision?.(row); } catch { /* observer bug */ }
  }

  function prune(t) {
    for (let i = active.length - 1; i >= 0; i--) if (active[i].end < t) active.splice(i, 1);
    while (budgetStamps.length && t - budgetStamps[0] >= cfg.budget.windowMs) budgetStamps.shift();
    for (const [id, st] of laneStamps) {
      const w = cfg.lanes?.[id]?.windowMs ?? 0;
      while (st.length && t - st[0] >= w) st.shift();
    }
    for (const c of CANVASES) while (flashTimes[c].length && flashTimes[c][0] < t - cfg.flash.windowMs) flashTimes[c].shift();
    for (let i = elementPlays.length - 1; i >= 0; i--) if (elementPlays[i].end < t) elementPlays.splice(i, 1);
    while (elementStamps.length && t - elementStamps[0] >= elementBudget.windowMs) elementStamps.shift();
  }

  // An element show on one of these canvases meets these rects (an H effect only checks H rects).
  const elementMeets = (rects, canvases, t) => elementPlays.some((p) => t <= p.end && p.rects.some((x) => canvases.includes(x.canvas) && regionsOverlap(rects[x.canvas], [x.r])));

  function normalise(e) {
    const name = String(e?.name ?? '').toLowerCase();
    const source = SOURCE_TOKEN.test(String(e?.source ?? '')) ? String(e.source) : 'unknown';
    const canvases = e?.canvas === 'h' || e?.canvas === 'v' ? [e.canvas] : CANVASES;
    // D521 review: a play may carry its own measured flash rate (an imported clip: flashesPerSec from the import); it is
    // scheduled as evenly spaced flash instants over the play, so it counts toward the per-canvas limit with the rest.
    const fr = Number(e?.flashesPerSec);
    return { name, source, canvases, flashRate: Number.isFinite(fr) && fr > 0 ? Math.min(fr, 1000) : 0 };
  }
  /** Flash offsets (ms from the start) a play adds: the declared ones, plus evenly spaced ones for a measured rate (the
   *  play's own; or, for an effect that declares no offsets, its fx-test peak on its canvases - a declared schedule
   *  already stands for what the fx-test peak measured, so the two are never added up). */
  function flashOffsets(def, effect) {
    const peak = def.flashes.length ? 0 : Math.max(0, ...effect.canvases.map((c) => measured.get(`${effect.name}:${c}`) ?? 0));
    const rate = Math.max(effect.flashRate ?? 0, peak);
    if (!(rate > 0)) return def.flashes;
    const step = 1000 / rate;
    const extra = [];
    for (let o = 0; o < def.durationMs && extra.length < 600; o += step) extra.push(Math.round(o));
    return [...def.flashes, ...extra].sort((a, b) => a - b);
  }

  /** Pure check against current state. Returns { ok:true, preempt: [plays], flashes } or { ok:false, reason, mode }. */
  function evaluate(effect, t, { allowQueue }) {
    const def = cfg.effects[effect.name];
    if (!TOKEN.test(effect.name) || !def) return { ok: false, reason: TOKEN.test(effect.name) ? 'unknown-effect' : 'bad-name', mode: 'refuse' };
    if (active.some((p) => p.name === effect.name && t <= p.end)) return { ok: false, reason: 'busy', mode: 'refuse' };
    const le = lastEnd.get(effect.name);
    if (le !== undefined) {
      const from = def.cooldownFrom === 'end' ? le : le - def.durationMs;
      if (t - from < def.cooldownMs) return { ok: false, reason: 'cooldown', mode: 'refuse' };
    }
    if (brake.level >= 2) { // D494: calm effects while the stream is in trouble (never queued: the moment passes)
      if (def.heavy === true) return { ok: false, reason: 'brake', mode: 'refuse' };
      if (active.filter((p) => t <= p.end).length >= brake.maxActive) return { ok: false, reason: 'brake', mode: 'refuse' };
    }
    const lane = def.lane !== undefined ? cfg.lanes?.[def.lane] : null;
    const laneMax = lane ? lane.maxPerMinute : cfg.budget.maxPerMinute;
    const maxBudget = brake.level >= 2 ? Math.max(1, Math.floor(laneMax * brake.budgetFactor)) : laneMax;
    if ((lane ? laneStamps.get(def.lane)?.length ?? 0 : budgetStamps.length) >= maxBudget) return { ok: false, reason: 'budget', mode: 'refuse' };
    const rects = regionRects(def.region);
    const running = active.filter((p) => t <= p.end && meets(rects, effect.canvases, p.rects, p.canvases));
    if (elementMeets(rects, effect.canvases, t)) return def.onOverlap === 'queue' && allowQueue ? { ok: false, reason: 'queued', mode: 'queue' } : { ok: false, reason: 'region-busy', mode: 'refuse' };
    const preempt = [];
    for (const p of running) {
      if (def.priority > p.priority && p.interruptible) preempt.push(p);
      else return def.onOverlap === 'queue' && allowQueue ? { ok: false, reason: 'queued', mode: 'queue' } : { ok: false, reason: 'region-busy', mode: 'refuse' };
    }
    // Flash safety on the schedule that would exist after this play (preempted plays' later flashes are cut).
    const cut = new Set(preempt.map((p) => p.id));
    const flashes = flashOffsets(def, effect).map((o) => t + o);
    const rate = Math.max(effect.flashRate ?? 0, ...effect.canvases.map((c) => measured.get(`${effect.name}:${c}`) ?? 0), 0);
    if (rate > cfg.flash.maxPerSecond) return { ok: false, reason: 'flash-limit', mode: 'refuse' };
    for (const c of effect.canvases) {
      const kept = flashTimes[c].filter((ft) => !cut.has(ftOwner.get(ft)?.id) || ft <= t);
      if (flashes.length && maxInWindow([...kept, ...flashes], cfg.flash.windowMs) > cfg.flash.maxPerSecond) return { ok: false, reason: 'flash-limit', mode: 'refuse' };
    }
    return { ok: true, preempt, flashes };
  }

  function admit(effect, t, ev) {
    const def = cfg.effects[effect.name];
    for (const p of ev.preempt) {
      p.end = t;
      for (const c of CANVASES) flashTimes[c] = flashTimes[c].filter((ft) => !(ft > t && ftOwner.get(ft)?.id === p.id));
      lastEnd.set(p.name, t);
      record('preempt', { name: p.name, source: effect.source }, 'preempted', { by: effect.name });
      try { opts.onPreempt?.({ name: p.name, by: effect.name }); } catch { /* hook bug */ }
    }
    const play = { id: ++playId, name: effect.name, start: t, end: t + def.durationMs, priority: def.priority, interruptible: def.interruptible, rects: regionRects(def.region), canvases: effect.canvases };
    active.push(play);
    lastEnd.set(effect.name, play.end);
    if (def.lane !== undefined && cfg.lanes?.[def.lane]) { if (!laneStamps.has(def.lane)) laneStamps.set(def.lane, []); laneStamps.get(def.lane).push(t); } else budgetStamps.push(t);
    for (const c of effect.canvases) for (const ft of ev.flashes) { flashTimes[c].push(ft); ftOwner.set(ft, play); }
    if (ftOwner.size > 512) for (const k of [...ftOwner.keys()].slice(0, 256)) ftOwner.delete(k);
  }

  function gate(raw) {
    const t = now();
    prune(t);
    const effect = normalise(raw);
    const ev = evaluate(effect, t, { allowQueue: true });
    if (ev.ok) { admit(effect, t, ev); record('allow', effect, null); return { allow: true }; }
    if (ev.mode === 'queue') {
      if (queue.some((q) => q.effect.name === effect.name)) { record('refuse', effect, 'busy'); return { allow: false, reason: 'busy' }; }
      if (queue.length >= cfg.queue.max) { record('drop', effect, 'queue-full'); return { allow: false, reason: 'queue-full' }; }
      queue.push({ effect, queuedAt: t, seq: ++seq });
      record('queue', effect, 'queued', { queueLength: queue.length });
      schedule(t);
      return { allow: false, reason: 'queued' };
    }
    record('refuse', effect, ev.reason);
    return { allow: false, reason: ev.reason };
  }

  /** Try to release queued effects (priority first, then arrival order). Call from a timer or a test. */
  function tick() {
    const t = now();
    prune(t);
    queue.sort((a, b) => cfg.effects[b.effect.name].priority - cfg.effects[a.effect.name].priority || a.seq - b.seq);
    for (let i = 0; i < queue.length;) {
      const q = queue[i];
      if (t - q.queuedAt > cfg.queue.ttlMs) { queue.splice(i, 1); record('drop', q.effect, 'queue-expired'); continue; }
      const ev = evaluate(q.effect, t, { allowQueue: false });
      if (ev.ok) {
        queue.splice(i, 1);
        admit(q.effect, t, ev);
        record('release', q.effect, null, { waitedMs: t - q.queuedAt });
        try { deliver?.(q.effect); } catch { /* a delivery bug must not stop the queue */ }
        continue;
      }
      if (ev.reason === 'budget' || ev.reason === 'unknown-effect' || ev.reason === 'bad-name' || ev.reason === 'brake') { queue.splice(i, 1); record('drop', q.effect, ev.reason); continue; }
      i++;
    }
    if (queue.length) schedule(t);
  }

  function schedule(t) {
    if (timer) { clearTimer(timer); timer = null; }
    if (!queue.length) return;
    const next = [...active.map((p) => p.end + 1), ...elementPlays.map((p) => p.end + 1), ...[...lastEnd.values()].map((e) => e + 1), t + 250].filter((x) => x > t);
    const at = Math.min(...next, t + 250);
    timer = setTimer(() => { timer = null; tick(); }, Math.max(1, at - t));
  }

  return {
    gate,
    tick,
    setDeliver(fn) { deliver = fn; },
    /** Weighted, seeded, no-repeat pick from a configured pool. Returns an effect name; run it through gate() as usual. */
    pick(poolId) {
      const p = pools.get(poolId);
      if (!p) throw new RangeError(`unknown pool ${String(poolId).slice(0, 32)}`);
      return p.pick();
    },
    /** The measured peak flashes/s of an effect on a canvas (fx test, rendered-frame luminance). Above the limit the
     *  gate refuses the effect with 'flash-limit' on that canvas (and on 'both' when either canvas is over). */
    reportMeasuredFlashes,
    /** { '<effect>:<canvas>': flashesPerSecond } currently applied. */
    measuredFlashes: () => Object.fromEntries(measured),
    stats: () => JSON.parse(JSON.stringify({ ...stats, active: active.length, queued_now: queue.length, budgetUsed: budgetStamps.length, laneUsed: Object.fromEntries([...laneStamps].map(([id, st]) => [id, st.length])), brake: brake.level })),
    /** D494: the stream brake ({ level 0..2, maxActive?, budgetFactor? }; validateBrake). Applies from the next gate()
     *  call; plays already running end as scheduled. Returns the brake now in force. */
    setBrake(b) { brake = validateBrake(b); return { ...brake }; },
    get brake() { return { ...brake }; },
    recent: () => ring.map((r) => ({ ...r })),
    get config() { return cfg; },
    /**
     * LU2 (D324): apply a new config while running (also while live). Validated first: an invalid config throws and
     * the old one stays. What is running keeps its state: plays already admitted end as they were scheduled (their
     * regions and flash instants stay counted), the budget window and the flash windows carry over, so a reload can
     * never open a gap in the flash limit or the budget. Queued effects that the new config no longer knows are
     * dropped on the next tick ('unknown-effect'). Pools restart from the new items (same seeded RNG).
     * measurements: optional new flash measurements (validated; replace the old ones).
     */
    setConfig(next, measurements) {
      const c = validateGuardConfig(next);
      if (measurements !== undefined && measurements !== null) validateFlashMeasurements(measurements);
      cfg = c;
      pools = makePools(c);
      if (measurements !== undefined && measurements !== null) {
        measured.clear();
        for (const [effect, per] of Object.entries(measurements.measurements)) {
          if (!cfg.effects[effect]) continue;
          for (const [canvas, rec] of Object.entries(per)) reportMeasuredFlashes({ effect, canvas, flashesPerSecond: rec.flashesPerSecond });
        }
      }
      if (queue.length) schedule(now());
      return cfg;
    },
    /** Element library (E3): a timed element show holds screen rects ([{ canvas: 'H'|'V', r: [x, y, w, h] }]) for
     *  durationMs. It takes no effects-budget stamp: elements have their own budget (opts.elementBudget, default 12 per
     *  minute). { ok: true, id } or { ok: false, reason: 'element-budget' | 'region-busy' }. While held, an effect on
     *  that canvas whose region meets the rects queues or drops (never stacks). Free it early with release(id). */
    reserve({ name, rects, durationMs }) {
      const t = now();
      prune(t);
      const el = { name: `element:${String(name).slice(0, 24)}`, source: 'element' };
      const rs = (rects ?? []).map((x) => ({ canvas: String(x.canvas).toLowerCase(), r: x.r })).filter((x) => CANVASES.includes(x.canvas));
      if (elementStamps.length >= elementBudget.maxPerMinute) { record('refuse', el, 'element-budget'); return { ok: false, reason: 'element-budget' }; }
      const busy = active.some((p) => t <= p.end && rs.some((x) => (p.canvases ?? CANVASES).includes(x.canvas) && regionsOverlap([x.r], p.rects[x.canvas])));
      if (busy) { record('refuse', el, 'region-busy'); return { ok: false, reason: 'region-busy' }; }
      const id = ++playId;
      elementPlays.push({ id, end: t + durationMs, rects: rs });
      elementStamps.push(t);
      record('allow', el, null);
      return { ok: true, id };
    },
    /** D487 camera pop: a trigger while the pop is still up lengthens it instead of being dropped. The running play of
     *  `name` then ends no earlier than now + ms. No budget stamp and no flashes are added (it is the same play); its
     *  region stays claimed until the new end, so other effects still never stack on it. false when it is not running. */
    extend(name, ms) {
      const t = now();
      prune(t);
      const n = String(name ?? '').toLowerCase();
      const p = active.find((x) => x.name === n && t <= x.end);
      if (!p || !num(ms, 1, 600_000)) return false;
      if (t + ms > p.end) { p.end = t + ms; lastEnd.set(n, p.end); }
      extendCount++;
      if (queue.length) schedule(t);
      return true;
    },
    /** How many plays extend() lengthened (D487). */
    extended: () => extendCount,
    /** D487 review: the rects a region claims, per canvas, measured from the project (normalised 0..1 [x, y, w, h]),
     *  in place of guards.json for that canvas; null or a missing canvas falls back to guards.json. Plays already
     *  running keep the rects they were admitted with. Throws on a bad rect. */
    setRegionRects(id, byCanvas) {
      if (!cfg.regions[id]) throw new RangeError('unknown region');
      if (byCanvas === null || byCanvas === undefined) { regionOverride.delete(id); return; }
      const o = {};
      for (const c of CANVASES) {
        const rs = byCanvas[c];
        if (rs === undefined || rs === null) continue;
        if (!Array.isArray(rs) || !rs.length || !rs.every((q) => Array.isArray(q) && q.length === 4 && q.every((n) => num(n, 0, 1)) && q[2] > 0 && q[3] > 0 && q[0] + q[2] <= 1.0001 && q[1] + q[3] <= 1.0001)) throw new RangeError(`bad rects for ${c}`);
        o[c] = rs.map((q) => [...q]);
      }
      if (Object.keys(o).length) regionOverride.set(id, o); else regionOverride.delete(id);
    },
    regionRects,
    /** Frees an element hold from reserve() at once (element hidden, removed, or the flag off). Unknown id: no-op. */
    release(id) {
      const i = elementPlays.findIndex((p) => p.id === id);
      if (i < 0) return false;
      elementPlays.splice(i, 1);
      if (queue.length) schedule(now());
      return true;
    },
    elementHolds: () => elementPlays.length,
    stop() { if (timer) clearTimer(timer); timer = null; },
  };
}
