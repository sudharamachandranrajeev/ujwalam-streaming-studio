// SPDX-License-Identifier: GPL-3.0-or-later
// Lag pause (release 1.0 phase 1, D454): while live, the live clipper (OCR on the GPU, DirectML) and the face worker
// stop when the host reports late or skipped frames, and start again once the stream is smooth. The stream always wins
// over background AI (user, 2026-11-29). Clips from the recording after the stream are not touched.
//
// createLagPause({ cfg?, now? }) -> { feed(outputsStatus, at?) -> 'paused' | 'resumed' | null, stale(at?), reset(), paused(), view() }
//   feed takes the host's outputs.status (every sink has renderLaggedFrames/renderTotalFrames, the compositor's, and
//   encoderSkippedFrames/encoderTotalFrames, the video its rung encodes from). Over the last cfg.windowSec: pause when
//   the render-lagged share or any canvas's encode-skipped share passes cfg.pausePct; resume after cfg.smoothSec in a
//   row under cfg.resumePct, or at once when nothing is live any more. Spans under cfg.minFrames frames are not judged.
//   faceFps() (D470): the face worker rate for the last status (cfg.faceFpsWhileLive while live, else cfg.faceFpsIdle).
// Values: data/outputs/guard/lag-pause.json (with source), never in this file. Pure apart from reading that file.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const LAG_PAUSE_FILE = path.join(REPO, 'data', 'outputs', 'guard', 'lag-pause.json');
export const LAG_PAUSE_REASON = 'paused while the stream catches up: frames were late or skipped, so live clips and face effects wait and start again by themselves once the stream is smooth';

export function loadLagPause(file = LAG_PAUSE_FILE) {
  const j = JSON.parse(readFileSync(file, 'utf8'));
  const num = (k, min, max) => { const v = j[k]; if (typeof v !== 'number' || !(v >= min && v <= max)) throw new Error(`lag-pause: ${k} must be ${min}..${max}`); return v; };
  return Object.freeze({ windowSec: num('windowSec', 2, 300), pausePct: num('pausePct', 0.01, 100), resumePct: num('resumePct', 0, 100), smoothSec: num('smoothSec', 0, 3600), minFrames: num('minFrames', 1, 1e6),
    // D470: face worker frames per second while a stream is live and when not (host face.setRate, 1..30)
    faceFpsWhileLive: num('faceFpsWhileLive', 1, 30), faceFpsIdle: num('faceFpsIdle', 1, 30) });
}

const LIVE = new Set(['live', 'starting', 'retrying']);

/** Counters of one status: { live, lag, rtot, skip: {canvasKey: [skipped, total]} } (pure). */
export function counters(st) {
  const sinks = Array.isArray(st?.sinks) ? st.sinks : [];
  // D486 review L-a: a Twitch speed test (bandwidthTest) reaches no viewer: it is not a live stream here
  const live = sinks.some((s) => s.kind === 'stream' && LIVE.has(s.state) && s.bandwidthTest !== true);
  let lag = 0; let rtot = 0;
  const skip = {};
  for (const s of sinks) {
    if (Number.isFinite(s.renderLaggedFrames) && Number.isFinite(s.renderTotalFrames)) { lag = Math.max(lag, s.renderLaggedFrames); rtot = Math.max(rtot, s.renderTotalFrames); }
    if (Number.isFinite(s.encoderSkippedFrames) && Number.isFinite(s.encoderTotalFrames)) {
      // sinks on the same video share these counters (the same numbers twice change no maximum)
      skip[String(s.id)] = [s.encoderSkippedFrames, s.encoderTotalFrames];
    }
  }
  return { live, lag, rtot, skip };
}

/** The worst share (%) between two counter sets; null when the span is too short to judge (pure). */
export function worstPct(a, b, minFrames) {
  const parts = [];
  const dt = b.rtot - a.rtot;
  if (dt >= minFrames) parts.push(((b.lag - a.lag) / dt) * 100);
  for (const [k, [sk, tot]] of Object.entries(b.skip)) {
    const p = a.skip[k];
    if (!p) continue;
    const d = tot - p[1];
    if (d >= minFrames) parts.push(((sk - p[0]) / d) * 100);
  }
  return parts.length ? Math.max(0, ...parts) : null;
}

export function createLagPause({ cfg = loadLagPause(), now = Date.now } = {}) {
  const hist = []; // [{ at, c }]
  let paused = false; let since = null; let smoothFrom = null; let lastPct = null; let lastAt = null; let live = false;
  const self = {
    feed(st, at = now()) {
      lastAt = at;
      const c = counters(st);
      live = c.live;
      if (!c.live) {
        hist.length = 0;
        if (paused) { paused = false; since = null; smoothFrom = null; return 'resumed'; }
        return null;
      }
      // a restarted host or a new start resets the counters: start the window again
      if (hist.length && (c.rtot < hist[hist.length - 1].c.rtot)) hist.length = 0;
      hist.push({ at, c });
      while (hist.length > 1 && at - hist[1].at >= cfg.windowSec * 1000) hist.shift();
      const first = hist[0];
      if (at - first.at < cfg.windowSec * 1000 * 0.8) return null;
      const p = worstPct(first.c, c, cfg.minFrames);
      lastPct = p;
      if (p === null) return null;
      if (!paused && p > cfg.pausePct) { paused = true; since = at; smoothFrom = null; return 'paused'; }
      if (paused) {
        if (p > cfg.resumePct) { smoothFrom = null; return null; }
        smoothFrom ??= at;
        if (at - smoothFrom >= cfg.smoothSec * 1000) { paused = false; since = null; smoothFrom = null; return 'resumed'; }
      }
      return null;
    },
    /** D454 review: no status for longer than 1.5 windows (host restarting or unreachable), or the studio stops: the
     *  pause ends, so a pause and the stopped workers never stick. 'resumed' when it was paused. */
    stale(at = now()) { return paused && lastAt !== null && at - lastAt > cfg.windowSec * 1500 ? self.feed({ sinks: [] }, at) : null; },
    reset() { return self.feed({ sinks: [] }); },
    paused: () => paused,
    /** D470: the face worker rate (frames per second) for the last status: faceFpsWhileLive while live, else faceFpsIdle. */
    faceFps: () => (live ? cfg.faceFpsWhileLive : cfg.faceFpsIdle),
    view: () => ({ paused, since, worstPct: lastPct === null ? null : Math.round(lastPct * 100) / 100 }),
  };
  return self;
}

/**
 * D470 review: keeps the host face link at the wanted rate without piling up calls. tick(fps, at) is called with every
 * stream status; it sends face.setRate when the wanted rate changed (or the last send failed), and every checkSec asks
 * face.status and sends again when the host reports a different interval (a restarted host starts at its default). At
 * most one call is in flight; a tick during it does nothing. call(method, params) -> Promise (one reused client).
 */
export function createFaceRateSync({ call, checkSec = 30, now = Date.now }) {
  let sent = null; let pending = false; let checkedAt = null;
  const intervalOf = (fps) => Math.min(1000, Math.max(33, Math.round(1000 / fps)));
  const run = (p) => { pending = true; return p.catch(() => { sent = null; }).finally(() => { pending = false; }); };
  return {
    tick(fps, at = now()) {
      if (!fps || pending) return null;
      if (fps !== sent) { checkedAt = at; return run(call('face.setRate', { fps }).then(() => { sent = fps; })); }
      if (checkedAt !== null && at - checkedAt < checkSec * 1000) return null;
      checkedAt = at;
      return run(call('face.status', {}).then((s) => {
        if (s?.on === true && Number.isFinite(s.intervalMs) && s.intervalMs !== intervalOf(fps)) {
          return call('face.setRate', { fps }).then(() => { sent = fps; });
        }
        return undefined;
      }));
    },
    sent: () => sent,
    pending: () => pending,
  };
}
