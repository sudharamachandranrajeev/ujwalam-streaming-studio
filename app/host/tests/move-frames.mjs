// SPDX-License-Identifier: GPL-3.0-or-later
// Recorded-frame helpers of the Move tests (host-move-d512 MV0/MV1, host-move-mv2 MV2): read a recording back as rgb24
// frames (ffmpeg), find one colour's box in a frame, tell a glide from a cross-fade, write sample PNGs, wait for the
// file sinks. Not a test file (no .test.): the tests import it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

export const FFMPEG = process.env.FFMPEG || 'ffmpeg';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function rgbFrames(file, w, hh) {
  const r = spawnSync(FFMPEG, ['-v', 'error', '-nostdin', '-i', file, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
    { windowsHide: true, maxBuffer: 1 << 30 });
  assert.equal(r.status, 0, String(r.stderr));
  const n = w * hh * 3;
  const out = [];
  for (let o = 0; o + n <= r.stdout.length; o += n) out.push(r.stdout.subarray(o, o + n));
  return out;
}

// One colour's pixels in a frame: count, centre and bounding box (canvas pixels; x0..x1, y0..y1 inclusive).
export function blob(buf, w, hh, isColour) {
  let n = 0, sx = 0, sy = 0, x0 = w, y0 = hh, x1 = -1, y1 = -1;
  for (let y = 0; y < hh; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      if (!isColour(buf[i], buf[i + 1], buf[i + 2])) continue;
      n++; sx += x; sy += y;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
  }
  return n ? { n, cx: sx / n, cy: sy / n, bw: x1 - x0 + 1, bh: y1 - y0 + 1, x0, y0, x1, y1 } : { n: 0 };
}
export const RED = (r, g, b) => r > 110 && g < 90 && b < 90;
export const GREEN = (r, g, b) => g > 110 && r < 90 && b < 90;
export const BLUE = (r, g, b) => b > 110 && r < 90 && g < 90;
export const YELLOW = (r, g, b) => r > 150 && g > 150 && b < 90;

// How a layer went from its start box to its end box over the recorded frames:
//   glide      one box every frame, its centre in small steps along the line from start to end (a matched layer)
//   crossed    one box every frame, but its centre leaves the start-end line: Move paired it with another layer (it
//              heads for that layer's place, and the other layer's box comes back from there after the half-way swap)
//   crossfade  two boxes at once (the old one fading out, the new one in): the bounding box spans both
//   jump       the centre changes in one step with no frame in between
//   other      anything else (logged in full)
export function track(frames, w, hh, isColour, from, to) {
  const b = frames.map((f) => blob(f, w, hh, isColour));
  const start = b[0], end = b.at(-1);
  const cs = { x: from[0] + from[2] / 2, y: from[1] + from[3] / 2 };
  const ce = { x: to[0] + to[2] / 2, y: to[1] + to[3] / 2 };
  const dist = Math.hypot(ce.x - cs.x, ce.y - cs.y);
  const near = (p, q, tol) => p.n > 0 && Math.hypot(p.cx - q.x, p.cy - q.y) <= tol;
  // frames whose box is at neither end: the transition running
  const mid = [];
  for (let i = 0; i < b.length; i++) if (!near(b[i], cs, 3) && !near(b[i], ce, 3)) mid.push(i);
  let maxStep = 0;
  for (let i = 1; i < b.length; i++) {
    if (b[i].n && b[i - 1].n) maxStep = Math.max(maxStep, Math.hypot(b[i].cx - b[i - 1].cx, b[i].cy - b[i - 1].cy));
  }
  const maxW = Math.max(from[2], to[2]) * 1.3, maxH = Math.max(from[3], to[3]) * 1.3;
  const oneBox = mid.every((i) => b[i].n > 0 && b[i].bw <= maxW && b[i].bh <= maxH);
  const twoBoxes = mid.some((i) => b[i].n > 0 && (b[i].bw > maxW || b[i].bh > maxH));
  // progress of each mid frame along the start-end line (0..1)
  const prog = mid.map((i) => (b[i].n ? ((b[i].cx - cs.x) * (ce.x - cs.x) + (b[i].cy - cs.y) * (ce.y - cs.y)) / (dist * dist) : NaN));
  const monotonic = prog.every((p, k) => k === 0 || p >= prog[k - 1] - 0.02);
  // how far a mid frame's centre is off the start-end line (canvas px): position and size ease together, so a matched
  // layer's centre stays on it
  const dev = mid.map((i) => (b[i].n ? Math.abs((b[i].cx - cs.x) * (ce.y - cs.y) - (b[i].cy - cs.y) * (ce.x - cs.x)) / dist : 0));
  const maxDev = dev.length ? Math.max(...dev) : 0;
  let kind = 'other';
  if (!mid.length && near(start, cs, 4) && near(end, ce, 4)) kind = 'jump';
  else if (twoBoxes) kind = 'crossfade';
  else if (oneBox && maxDev > 12) kind = 'crossed';
  else if (oneBox && monotonic && mid.length >= 10 && maxStep <= 0.25 * dist && maxDev <= 6) kind = 'glide';
  return {
    kind, frames: b.length, midFrames: mid.length, firstMid: mid[0] ?? -1, dist: +dist.toFixed(1), maxStep: +maxStep.toFixed(1), maxDev: +maxDev.toFixed(1),
    start: start.n ? [+start.cx.toFixed(1), +start.cy.toFixed(1)] : null, end: end.n ? [+end.cx.toFixed(1), +end.cy.toFixed(1)] : null,
    expected: [[cs.x, cs.y], [ce.x, ce.y]], prog: prog.map((p) => +p.toFixed(2)), mid,
  };
}

/** Sample frames of a recording as PNGs in dir (evidence; never in the repo). No dir: nothing. */
export function savePngs(dir, file, tag, frameIdx) {
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  for (const [label, n] of frameIdx) {
    const r = spawnSync(FFMPEG, ['-v', 'error', '-nostdin', '-y', '-i', file, '-vf', `select=eq(n\\,${n})`, '-frames:v', '1',
      path.join(dir, `${tag}-${label}-f${n}.png`)], { windowsHide: true });
    assert.equal(r.status, 0, String(r.stderr));
  }
}

export async function waitSinks(client, state) {
  let st;
  for (let i = 0; i < 60; i++) {
    st = await client.call('outputs.status');
    if (st.sinks.length && st.sinks.every((s) => s.state === state)) return st;
    await sleep(100);
  }
  throw new Error(`sinks not ${state}: ${JSON.stringify(st.sinks.map((s) => [s.id, s.state]))}`);
}
