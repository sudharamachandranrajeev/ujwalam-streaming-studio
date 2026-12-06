// SPDX-License-Identifier: GPL-3.0-or-later
// D491 d/e review fixes (M3, D491 e MEDIUM): a render stall measured on its own and tied to the time it happened, for
// the camera pop timing tests. libobs's video thread sometimes ticks no frames for a few hundred ms on this laptop; a
// step drawn in no frame is then missing or late. A tick watch polls campop.status {brief: true} (no model lock) next
// to the pop and keeps the host's time (hostMs, now_ms) with its tick count (one per video frame, busy or not). A stall
// window is a span of host time in which the count moved by fewer frames than the time allows. The trace gives every
// applied frame's host time (firstMs + t), so a timing check may be eased only for a frame whose host time falls inside
// or just after such a window, and only by that window's length; never a window over STALL_CAP_MS. Counts, sizes,
// bytes and every other non-timing check are never eased.
export const STALL_CAP_MS = 300;
const FRAME = 1000 / 60;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The spans of host time with missing video ticks, from samples { host, ticks } in time order. Between two samples
// the host should have ticked (host time / frame) frames; the time it did not (more than two frames' worth) is a stall
// in that span. Spans that follow each other are joined (a long stall seen by several samples): { from, to, ms }, ms =
// the frame time missing in from..to.
export function stallWindows(samples) {
  const out = [];
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1], b = samples[i];
    const ms = (b.host - a.host) - (b.ticks - a.ticks) * FRAME;
    if (!(ms > 2 * FRAME)) continue;
    const last = out.at(-1);
    if (last && last.to === a.host) {
      last.to = b.host;
      last.ms += ms;
    } else out.push({ from: a.host, to: b.host, ms });
  }
  for (const w of out) w.ms = Math.round(w.ms);
  return out;
}

// Polls call() (resolving to campop.status {brief: true}) every everyMs until stop(); stop() resolves to the stall
// windows (host ms) and the sample count.
export function watchTicks(call, everyMs = 30) {
  const samples = [];
  let on = true;
  const loop = (async () => {
    while (on) {
      const t0 = Date.now();
      const r = await call();
      samples.push({ host: r.hostMs, ticks: r.ticks });
      const d = everyMs - (Date.now() - t0);
      if (d > 0) await sleep(d);
    }
  })();
  return {
    async stop() {
      on = false;
      await loop;
      return { windows: stallWindows(samples), samples: samples.length };
    },
  };
}

// How late a frame drawn at host time `at` may be: the length of a watched stall window it falls in or just follows
// (within two frames), 0 otherwise; a window longer than STALL_CAP_MS eases nothing.
export function allowance(windows, at) {
  for (const w of windows)
    if (w.ms <= STALL_CAP_MS && at >= w.from && at <= w.to + 2 * FRAME) return w.ms;
  return 0;
}

// True when a watched stall window (at most STALL_CAP_MS) spans host times a..b (give or take a frame): no frame could
// be drawn in it, so a step due only in it may be missing.
export function covers(windows, a, b) {
  return windows.some((w) => w.ms <= STALL_CAP_MS && w.from <= a + FRAME && w.to >= b - FRAME);
}
