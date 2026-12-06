// SPDX-License-Identifier: GPL-3.0-or-later
// Stream brake (D494, user plan 2026-12-06): while a stream is live, the launcher feeds every outputs.status (frame
// counters) and host.status (GPU and NVENC load, NVML) here. When the stream is in trouble the brake rises in steps:
//   level 1  background work stops: the live clipper and the face worker (launch.mjs, with the D454 lag pause; clip jobs
//            already wait for the end of the stream, record-clips.mjs)
//   level 2  effects calm down too: the host's overlay.brake tells the overlay guards to admit at most effectsMaxActive
//            plays at once, no effect marked heavy and effectsBudgetFactor of the budget (guards.mjs setBrake), and the
//            overlay pages get a feed frame of type 'brake' { level }
// and comes down one level at a time after stepDownSec healthy in a row (hysteresis: between the trouble and the
// healthy values nothing changes). Off air: level 0 at once.
//
// Network drops (frames the platform never got) are logged only (onDrops): pausing local work cannot help them.
//
// createStreamBrake({ cfg?, now?, onDrops? }) -> { feed(outputs, host, at?) -> null | { from, to, why }, level(), view(), reset() }
//   outputs: the host's outputs.status; host: host.status or null (no load reading: frames only).
//   onDrops(pct, at): once each time the network drop share passes networkDropPct (again after it fell under the resume value).
// createBrakeSender({ overlayBrake, resendMs? }): what the host's overlay.brake was last told (D494 review: -1 at start,
//   so the first tick always sends; a host that kept level 2 from an earlier launcher is set right).
// Values: data/outputs/guard/stream-brake.json (with source and status), never in this file. Pure apart from reading it.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { counters } from './lag-pause.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const STREAM_BRAKE_FILE = path.join(REPO, 'data', 'outputs', 'guard', 'stream-brake.json');
export const BRAKE_REASON = 'paused to protect the stream: it was struggling, so live clips and face effects wait and start again by themselves once it is smooth';
const LIVE = new Set(['live', 'starting', 'retrying']);

export function loadStreamBrake(file = STREAM_BRAKE_FILE) {
  const j = JSON.parse(readFileSync(file, 'utf8'));
  const num = (k, min, max) => { const v = j[k]; if (typeof v !== 'number' || !(v >= min && v <= max)) throw new Error(`stream-brake: ${k} must be ${min}..${max}`); return v; };
  const c = {
    windowSec: num('windowSec', 2, 300), minFrames: num('minFrames', 1, 1e6),
    renderLagPct: num('renderLagPct', 0.01, 100), encoderSkipPct: num('encoderSkipPct', 0.01, 100), networkDropPct: num('networkDropPct', 0.01, 100),
    gpuPct: num('gpuPct', 1, 100), nvencPct: num('nvencPct', 1, 100), loadSec: num('loadSec', 0, 600), escalateSec: num('escalateSec', 0, 3600),
    resumeRenderLagPct: num('resumeRenderLagPct', 0, 100), resumeEncoderSkipPct: num('resumeEncoderSkipPct', 0, 100), resumeNetworkDropPct: num('resumeNetworkDropPct', 0, 100),
    resumeGpuPct: num('resumeGpuPct', 0, 100), resumeNvencPct: num('resumeNvencPct', 0, 100), stepDownSec: num('stepDownSec', 0, 3600),
    effectsMaxActive: num('effectsMaxActive', 0, 8), effectsBudgetFactor: num('effectsBudgetFactor', 0.1, 1),
  };
  for (const [hi, lo] of [['renderLagPct', 'resumeRenderLagPct'], ['encoderSkipPct', 'resumeEncoderSkipPct'], ['networkDropPct', 'resumeNetworkDropPct'], ['gpuPct', 'resumeGpuPct'], ['nvencPct', 'resumeNvencPct']]) {
    if (!(c[lo] < c[hi])) throw new Error(`stream-brake: ${lo} must be under ${hi}`);
  }
  if (!Number.isInteger(c.effectsMaxActive)) throw new Error('stream-brake: effectsMaxActive must be a whole number');
  return Object.freeze(c);
}

/** One sample (pure): frame counters (lag pause handling), network drops per live stream sink, GPU and NVENC load. */
export function brakeSample(outputs, host) {
  const c = counters(outputs);
  const drop = {};
  for (const s of Array.isArray(outputs?.sinks) ? outputs.sinks : []) {
    if (s.kind === 'stream' && LIVE.has(s.state) && s.bandwidthTest !== true && Number.isFinite(s.droppedFrames) && Number.isFinite(s.totalFrames)) drop[String(s.id)] = [s.droppedFrames, s.totalFrames];
  }
  const g = host?.gpu ?? {};
  const fin = (v) => (Number.isFinite(v) ? v : null);
  return { live: c.live, render: [c.lag, c.rtot], skip: c.skip, drop, gpu: fin(g.gpuPct ?? host?.gpuPct), nvenc: fin(g.encoderPct) };
}

// The share (%) of a counter pair between two samples; null when the span is under minFrames or the counter reset.
const share = (a, b, minFrames) => {
  if (!a || !b) return null;
  const d = b[1] - a[1]; const n = b[0] - a[0];
  return d >= minFrames && n >= 0 ? (n / d) * 100 : null;
};
const worstOf = (am, bm, minFrames) => {
  let w = null;
  for (const [k, v] of Object.entries(bm)) { const p = share(am[k], v, minFrames); if (p !== null) w = Math.max(w ?? 0, p); }
  return w;
};
/** { renderLagPct, encoderSkipPct, networkDropPct } between two samples (pure), each null when not judged. */
export function shares(a, b, minFrames) {
  return { renderLagPct: share(a.render, b.render, minFrames), encoderSkipPct: worstOf(a.skip, b.skip, minFrames), networkDropPct: worstOf(a.drop, b.drop, minFrames) };
}
const r2 = (v) => Math.round(v * 100) / 100;

// The brake as Settings shows it: <data>/live/stream-brake.json, written by the launcher on every change and every tick
// while the brake holds; older than STATE_FRESH_MS (a closed launcher) reads as off.
export const STATE_FRESH_MS = 30_000;
const stateFile = (dataDir) => path.join(dataDir, 'live', 'stream-brake.json');
export function writeBrakeState(dataDir, view, at = Date.now()) {
  try {
    mkdirSync(path.dirname(stateFile(dataDir)), { recursive: true });
    writeFileSync(stateFile(dataDir), JSON.stringify({ level: view.level, since: view.since, why: view.why, atMs: at }));
    return true;
  } catch { return false; }
}
/** { level, since, why } for Settings (level 0 when there is no fresh state). */
export function readBrakeState(dataDir, at = Date.now()) {
  try {
    const j = JSON.parse(readFileSync(stateFile(dataDir), 'utf8'));
    if (!Number.isInteger(j.level) || j.level < 0 || j.level > 2 || !Number.isFinite(j.atMs) || at - j.atMs > STATE_FRESH_MS) return { level: 0, since: null, why: null };
    return { level: j.level, since: Number.isFinite(j.since) ? j.since : null, why: typeof j.why === 'string' ? j.why.slice(0, 64) : null };
  } catch { return { level: 0, since: null, why: null }; }
}

export function createStreamBrake({ cfg = loadStreamBrake(), now = Date.now, onDrops = null } = {}) {
  const hist = []; // [{ at, s }]
  let level = 0; let since = null; let why = null;
  let troubleFrom = null; let healthyFrom = null; let gpuHighFrom = null; let nvencHighFrom = null;
  let last = null; // the last judged values, for view()
  let dropsHigh = false; // network drops over networkDropPct (logged once until they fall under resumeNetworkDropPct)
  const set = (to, at, reason) => {
    const from = level;
    level = to; since = to ? (from ? since : at) : null; why = to ? reason : null;
    healthyFrom = null;
    if (to === 0) troubleFrom = null;
    else troubleFrom = at; // a new level counts its own trouble time before the next step up
    return { from, to, why: reason };
  };
  const self = {
    feed(outputs, host, at = now()) {
      const s = brakeSample(outputs, host);
      if (!s.live) {
        hist.length = 0; gpuHighFrom = nvencHighFrom = null; last = null; dropsHigh = false;
        return level ? set(0, at, 'off air') : null;
      }
      // a restarted host, a new start or a gap in the samples (a stream that started while nothing fed the brake, D494
      // review): start the window and the load timers again
      const prevAt = hist.length ? hist[hist.length - 1].at : null;
      if (hist.length && (s.render[1] < hist[hist.length - 1].s.render[1] || at - prevAt > cfg.windowSec * 2000)) { hist.length = 0; gpuHighFrom = nvencHighFrom = null; }
      hist.push({ at, s });
      while (hist.length > 1 && at - hist[1].at >= cfg.windowSec * 1000) hist.shift();
      const first = hist[0];
      const sh = at - first.at >= cfg.windowSec * 1000 * 0.8 ? shares(first.s, s, cfg.minFrames) : { renderLagPct: null, encoderSkipPct: null, networkDropPct: null };
      gpuHighFrom = s.gpu !== null && s.gpu >= cfg.gpuPct ? (gpuHighFrom ?? at) : null;
      nvencHighFrom = s.nvenc !== null && s.nvenc >= cfg.nvencPct ? (nvencHighFrom ?? at) : null;
      last = { ...Object.fromEntries(Object.entries(sh).map(([k, v]) => [k, v === null ? null : r2(v)])), gpuPct: s.gpu, nvencPct: s.nvenc };
      // what is wrong now, in plain lower-case words (they go into the host log and the load log)
      const bad = [];
      if (sh.renderLagPct !== null && sh.renderLagPct > cfg.renderLagPct) bad.push(`late frames ${r2(sh.renderLagPct)}%`);
      if (sh.encoderSkipPct !== null && sh.encoderSkipPct > cfg.encoderSkipPct) bad.push(`skipped frames ${r2(sh.encoderSkipPct)}%`);
      // network drops: logged only (D494 review: the brake pauses local work, which cannot help the network)
      if (sh.networkDropPct !== null && sh.networkDropPct > cfg.networkDropPct && !dropsHigh) { dropsHigh = true; try { onDrops?.(r2(sh.networkDropPct), at); } catch { /* a log, never in the way */ } }
      else if (sh.networkDropPct !== null && sh.networkDropPct < cfg.resumeNetworkDropPct) dropsHigh = false;
      if (gpuHighFrom !== null && at - gpuHighFrom >= cfg.loadSec * 1000) bad.push(`gpu ${Math.round(s.gpu)}%`);
      if (nvencHighFrom !== null && at - nvencHighFrom >= cfg.loadSec * 1000) bad.push(`nvenc ${Math.round(s.nvenc)}%`);
      const healthy = !bad.length
        && (sh.renderLagPct === null || sh.renderLagPct < cfg.resumeRenderLagPct)
        && (sh.encoderSkipPct === null || sh.encoderSkipPct < cfg.resumeEncoderSkipPct)
        && (s.gpu === null || s.gpu < cfg.resumeGpuPct) && (s.nvenc === null || s.nvenc < cfg.resumeNvencPct);
      if (bad.length) {
        healthyFrom = null;
        const reason = bad.join(', ').slice(0, 64);
        if (level === 0) return set(1, at, reason);
        troubleFrom ??= at;
        if (level === 1 && at - troubleFrom >= cfg.escalateSec * 1000) return set(2, at, reason);
        return null;
      }
      troubleFrom = null;
      if (!level) return null;
      if (!healthy) { healthyFrom = null; return null; } // in between: hold the level
      healthyFrom ??= at;
      if (at - healthyFrom >= cfg.stepDownSec * 1000) return set(level - 1, at, level - 1 ? why : 'smooth again');
      return null;
    },
    level: () => level,
    /** What Settings and the logs show: { level, since, why, values } (values: the last judged shares and loads). */
    view: () => ({ level, since, why, values: last }),
    /** The brake for the host's overlay.brake at this level (data values, never constants here). */
    overlayBrake: (lv = level, reason = why) => ({ level: lv, maxActive: cfg.effectsMaxActive, budgetFactor: cfg.effectsBudgetFactor, ...(reason ? { reason: String(reason).toLowerCase().replace(/[^a-z0-9 ,._%-]/g, '').slice(0, 64) } : {}) }),
    reset: () => (level ? set(0, now(), 'reset') : null),
  };
  return self;
}

export function createBrakeSender({ overlayBrake, resendMs = 30_000 }) {
  let sent = -1; let sentAt = 0;
  const due = (level, at) => !(level === sent && (level === 0 || at - sentAt < resendMs));
  return {
    /** -1 until the host took a level from this launcher. */
    sent: () => sent,
    due,
    /** Sends when due (a change, a first send, or level > 0 again after resendMs); a failed call is tried next time. */
    async send(call, level, at) {
      if (!due(level, at)) return false;
      await call('overlay.brake', overlayBrake(level));
      sent = level; sentAt = at;
      return true;
    },
    /** The studio is stopping: level 0 to the host (it keeps a brake line for its overlay child). */
    async release(call) { await call('overlay.brake', { level: 0 }); sent = 0; },
  };
}
