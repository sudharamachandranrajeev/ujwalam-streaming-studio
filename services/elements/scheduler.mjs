// SPDX-License-Identifier: GPL-3.0-or-later
// Element scheduler (E3, D463): one clock in the overlay server decides what timed elements show, so the H and V pages
// (two browser layers polling elements.json) always agree. Pages only draw `visible` and `rotateIndex`; they keep no
// show or rotate timers of their own.
//
// Slots: a timed element (showEverySec > 0) is a slot of one. A rotation group (instances with the same `group`) is one
// slot whose members take turns, one at a time, in id order. A slot shows a member for its showForSec (or
// GROUP_TURN_SEC for a member without timing), then waits showEverySec (the shortest in the group; 0 = back to back).
// Static elements (not timed, no group) are always visible and claim their screen area.
//
// Regions: before a member shows, its approximate screen rects (placement + APPROX_SIZE) must not overlap a static
// element, another slot's visible member, or a running effect. With guards, the show also takes one stamp from the
// shared effects budget and is a running, non-interruptible play that effects see (they queue or drop, never stack).
// A blocked show waits; after MAX_WAIT it gives up this turn (the next member, or the next cycle) and is counted.
//
// The clock only moves when a page polls (tick() runs per elements.json request): with no page open nothing is shown
// or held. Timed slots that exist at the first tick (startup) wait one showEverySec before their first show; an
// element added later shows at once. Holds in the guards are released when a slot is dropped or rebuilt, an element
// is removed, or the flag goes off (reset()).

export const GROUP_TURN_SEC = 10;
export const MAX_WAIT_MS = 60000;
/** On-event elements (showOn follow | support): at most this many shows wait, each for at most TRIGGER_TTL_MS. */
export const MAX_PENDING = 3;
export const TRIGGER_TTL_MS = 30000;
const EXIT_PAD_MS = 400;

/** Approximate size [w, h] of each kind as fractions of the canvas, at scale 1. Proposed, UNVERIFIED (measured from
 *  the 2026-11-30 headless renders of the bold presets; a style with a larger font is bigger). */
export const APPROX_SIZE = Object.freeze({
  H: { 'counter-row': [0.7, 0.05], 'social-bar': [0.5, 0.05], 'text-label': [0.2, 0.06], 'cta-pill': [0.27, 0.07], sticker: [0.45, 0.07], 'image-badge': [0.08, 0.15],
    'goal-bar': [0.3, 0.08], timer: [0.14, 0.05], ticker: [1, 0.05], 'now-playing': [0.25, 0.05], 'lower-third': [0.4, 0.12], 'event-list': [0.22, 0.22], 'webcam-frame': [0.25, 0.25] },
  V: { 'counter-row': [0.95, 0.03], 'social-bar': [0.8, 0.03], 'text-label': [0.5, 0.04], 'cta-pill': [0.5, 0.04], sticker: [0.82, 0.04], 'image-badge': [0.15, 0.08],
    'goal-bar': [0.6, 0.045], timer: [0.3, 0.03], ticker: [1, 0.03], 'now-playing': [0.6, 0.03], 'lower-third': [0.8, 0.07], 'event-list': [0.5, 0.12], 'webcam-frame': [0.45, 0.14] },
});
const ANCHOR = { tl: [0, 0], tc: [0.5, 0], tr: [1, 0], cl: [0, 0.5], c: [0.5, 0.5], cr: [1, 0.5], bl: [0, 1], bc: [0.5, 1], br: [1, 1] };

/** [x, y, w, h] of an element on one canvas, clipped to the canvas. */
export function approxRect(kind, canvas, pl) {
  const [w0, h0] = APPROX_SIZE[canvas]?.[kind] ?? [0.2, 0.06];
  const s = pl.scale ?? 1;
  const w = Math.min(1, w0 * s);
  const h = Math.min(1, h0 * s);
  const [ax, ay] = ANCHOR[pl.anchor ?? 'tl'] ?? [0, 0];
  const x = Math.min(1 - w, Math.max(0, pl.x - ax * w));
  const y = Math.min(1 - h, Math.max(0, pl.y - ay * h));
  return [x, y, w, h];
}

const overlap = (a, b) => a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3];
// Rects are per canvas: an H rect only meets H rects.
const meets = (ra, rb) => ra.some((a) => rb.some((b) => a.canvas === b.canvas && overlap(a.r, b.r)));

/**
 * createElementScheduler({ now?, guards? }) -> { tick(entries), visible(id), rotateIndex(id, rotateSec, n), stats() }
 * entries: [{ id, kind, group?, timed, showEverySec, showForSec, exitMs, rects: [{ canvas, r }] }] for every enabled,
 * drawable instance (both canvases). guards: the overlay server's effect guards (reserve()); none in unit tests.
 */
export function createElementScheduler({ now = Date.now, guards = null } = {}) {
  const epoch = now();
  const slots = new Map(); // key -> { sig, members, every, index, current, shownAt, until, nextAt, waitSince, rects }
  let statics = [];
  let lastShown = new Map(); // id -> visible
  let started = false;
  const free = (slot) => { if (slot?.hold != null) { try { guards?.release?.(slot.hold); } catch { /* guards bug */ } slot.hold = null; } };
  const stats = { shown: 0, waited: 0, skipped: 0, byReason: {} };
  // last trigger per kind: an event that came before its element's slot existed (no page poll yet, or a latest-viewer
  // label that had nothing to show) still gives that element its show when the slot appears within TRIGGER_TTL_MS
  const lastTrigger = new Map();

  function slotsFrom(entries) {
    const want = new Map();
    for (const e of entries) {
      if (e.showOn) want.set(`t:${e.id}`, [e]);
      else if (e.group) (want.get(`g:${e.group}`) ?? want.set(`g:${e.group}`, []).get(`g:${e.group}`)).push(e);
      else if (e.timed) want.set(`e:${e.id}`, [e]);
    }
    return want;
  }

  function blocked(slot, m, t) {
    const rects = m.rects;
    if (statics.some((s) => meets(rects, s.rects))) return 'static-element';
    for (const o of slots.values()) if (o !== slot && o.current && meets(rects, o.rects)) return 'element-busy';
    if (guards?.reserve) {
      const turn = slot.until - t;
      const r = guards.reserve({ name: m.id, rects, durationMs: Math.max(1, turn) + EXIT_PAD_MS });
      if (!r.ok) return r.reason;
      slot.hold = r.id;
    }
    return null;
  }

  function step(slot, t) {
    if (slot.trigger) {
      slot.pending = slot.pending.filter((at) => t - at <= TRIGGER_TTL_MS);
      if (!slot.current) slot.nextAt = slot.pending.length ? Math.min(slot.nextAt, t) : Infinity;
    }
    if (slot.current && t >= slot.until) {
      slot.current = null;
      slot.hold = null; // the hold runs out by itself after the exit
      slot.rects = [];
      slot.nextAt = slot.trigger ? (slot.pending.length ? t : Infinity) : slot.every > 0 ? slot.shownAt + slot.every * 1000 : t;
    }
    if (slot.current || t < slot.nextAt || !slot.members.length) return;
    const m = slot.members[slot.index % slot.members.length];
    const turnMs = (m.timed || m.showOn ? m.showForSec : GROUP_TURN_SEC) * 1000;
    slot.until = t + turnMs;
    const why = blocked(slot, m, t);
    if (!why) {
      slot.current = m;
      slot.rects = m.rects;
      slot.shownAt = t;
      slot.index += 1;
      slot.waitSince = null;
      if (slot.trigger) slot.pending.shift();
      stats.shown += 1;
      return;
    }
    stats.byReason[why] = (stats.byReason[why] ?? 0) + 1;
    if (slot.waitSince === null) { slot.waitSince = t; stats.waited += 1; }
    const limit = slot.trigger ? TRIGGER_TTL_MS : slot.every > 0 ? Math.min(MAX_WAIT_MS, slot.every * 500) : Math.min(MAX_WAIT_MS, turnMs);
    if (t - slot.waitSince >= limit) {
      stats.skipped += 1;
      slot.index += 1;
      if (slot.trigger) slot.pending.shift();
      slot.nextAt = slot.every > 0 ? slot.waitSince + slot.every * 1000 : t;
      slot.waitSince = null;
    }
  }

  /** Brings every slot up to `now`. Call once per elements.json request (cheap; idempotent at one instant). */
  function tick(entries) {
    const t = now();
    statics = entries.filter((e) => !e.group && !e.timed && !e.showOn);
    const want = slotsFrom(entries);
    for (const key of [...slots.keys()]) if (!want.has(key)) { free(slots.get(key)); slots.delete(key); }
    for (const [key, members] of want) {
      members.sort((a, b) => (a.id < b.id ? -1 : 1));
      const sig = members.map((m) => `${m.id}:${m.showOn ?? ''}:${m.timed || m.showOn ? `${m.showEverySec}/${m.showForSec}` : '-'}:${JSON.stringify(m.rects)}`).join('|');
      const timedEvery = members.filter((m) => m.timed).map((m) => m.showEverySec);
      const every = timedEvery.length === members.length ? Math.min(...timedEvery) : 0;
      const old = slots.get(key);
      if (old && old.sig === sig) { old.members = members; continue; }
      // New or changed slot, from the first member: at startup a timed slot waits one cycle; later it shows at once.
      free(old);
      const trigger = key.startsWith('t:') ? members[0].showOn : null;
      const nextAt = trigger ? Infinity : !started && every > 0 ? t + every * 1000 : t;
      slots.set(key, { key, sig, members, every: trigger ? 0 : every, index: 0, current: null, shownAt: t, until: t, nextAt, waitSince: null, rects: [], hold: null,
        trigger, pending: old?.trigger === trigger ? (old.pending ?? []) : (trigger && lastTrigger.has(trigger) && t - lastTrigger.get(trigger) <= TRIGGER_TTL_MS ? [lastTrigger.get(trigger)] : []) });
    }
    started = true;
    for (const s of slots.values()) step(s, t);
    const shown = new Map();
    for (const e of entries) {
      const key = e.showOn ? `t:${e.id}` : e.group ? `g:${e.group}` : `e:${e.id}`;
      const s = slots.get(key);
      shown.set(e.id, s ? s.current?.id === e.id : true);
    }
    lastShown = shown;
    return shown;
  }

  /** Flag off or source gone: drop every slot and free its hold. The next tick starts again (as at startup). */
  function reset() {
    for (const s of slots.values()) free(s);
    slots.clear();
    statics = [];
    lastShown = new Map();
    started = false;
  }

  /** An event (follow | support) arrived: every element that shows on it gets one more show (at most MAX_PENDING
   *  waiting, each dropped after TRIGGER_TTL_MS). It shows on the next poll, through the same region and budget checks. */
  function trigger(kind) {
    const t = now();
    lastTrigger.set(kind, t);
    let n = 0;
    for (const s of slots.values()) {
      if (s.trigger !== kind) continue;
      if (s.pending.length < MAX_PENDING) s.pending.push(t);
      n += 1;
    }
    return n;
  }

  return {
    tick,
    reset,
    trigger,
    /** true / false for a scheduled element after the last tick; undefined for an unknown id. */
    visible: (id) => lastShown.get(id),
    /** Shared item rotation (layout rotate): the same index on H and V, from the scheduler's start. */
    rotateIndex(id, rotateSec, n) {
      if (!(n > 1)) return 0;
      return Math.floor((now() - epoch) / (rotateSec * 1000)) % n;
    },
    stats: () => JSON.parse(JSON.stringify({ ...stats, slots: slots.size, statics: statics.length })),
  };
}
