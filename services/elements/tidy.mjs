// SPDX-License-Identifier: GPL-3.0-or-later
// Element library: the Elements panel's Tidy click (2026-12-08). Pure layout, no I/O.
//
//   overlapCount(instances, canvas, canvasSizes?, catalogue?) -> n
//     How many enabled elements on that canvas overlap another one (their preview boxes, elementPixelBoxes, intersect by
//     more than 1 px each way). 0: Tidy has nothing to do there.
//   tidyPlan(instances, canvas, canvasSizes?, catalogue?) -> [{ id, before, after }]
//     The elements that move so no two boxes overlap, each with its old and new placement ({ x, y, anchor, scale }).
//     Elements are taken in their list order (oldest first): the first of a stack keeps its spot, each later one that
//     overlaps something already placed moves to the nearest free spot (below or above a placed box first, then beside
//     it, then a coarse scan of the canvas), always fully on the canvas. Anchor and scale never change, only x and y.
//     An element with no free spot left stays where it is.
// Copies (services/elements/copies.mjs: the same count or content as a newer element) are left out of both: Tidy spreads
// only elements that really differ, a copy stays where it is and the panel's Remove copies takes it away.
import { DEFAULT_CANVAS_SIZE, elementPixelBoxes, placementFromPixelBox } from './index.mjs';
import { withoutCopies } from './copies.mjs';

const GAP = 8; // canvas px between spread elements

function dims(canvas, canvasSizes = DEFAULT_CANVAS_SIZE) {
  const cv = String(canvas ?? '').toUpperCase();
  const s = canvasSizes?.[cv] ?? DEFAULT_CANVAS_SIZE[cv];
  return {
    cv,
    cw: Number.isFinite(s?.width) && s.width > 0 ? s.width : (cv === 'V' ? 1080 : 1920),
    ch: Number.isFinite(s?.height) && s.height > 0 ? s.height : (cv === 'V' ? 1920 : 1080),
  };
}

/** true when a and b share more than 1 px in both directions (touching edges do not count). */
export function boxesOverlap(a, b, margin = 0) {
  const ix = Math.min(a.x + a.width, b.x + b.width + margin) - Math.max(a.x, b.x - margin);
  const iy = Math.min(a.y + a.height, b.y + b.height + margin) - Math.max(a.y, b.y - margin);
  return ix > 1 && iy > 1;
}

export function overlapCount(instances, canvas, canvasSizes = DEFAULT_CANVAS_SIZE, catalogue = null) {
  const boxes = elementPixelBoxes(withoutCopies(instances, catalogue), canvas, canvasSizes, catalogue);
  let n = 0;
  for (let i = 0; i < boxes.length; i++) {
    if (boxes.some((b, j) => j !== i && boxesOverlap(boxes[i], b))) n += 1;
  }
  return n;
}

function freeSpot(box, placed, cw, ch) {
  const fits = (x, y) => x >= 0 && y >= 0 && x + box.width <= cw && y + box.height <= ch
    && !placed.some((p) => boxesOverlap({ x, y, width: box.width, height: box.height }, p, GAP - 1));
  const clampX = (x) => Math.min(Math.max(0, x), Math.max(0, cw - box.width));
  const clampY = (y) => Math.min(Math.max(0, y), Math.max(0, ch - box.height));
  const cands = [];
  for (const p of placed) {
    // the same column first (stacked counters spread down, or up near the bottom), then beside it
    cands.push([clampX(box.x), p.y + p.height + GAP], [clampX(box.x), p.y - box.height - GAP]);
    cands.push([p.x + p.width + GAP, clampY(box.y)], [p.x - box.width - GAP, clampY(box.y)]);
  }
  // vertical moves cost a little less than sideways ones: a column of counters stays a column
  const cost = ([x, y]) => Math.hypot((x - box.x) * 1.5, y - box.y);
  let best = null;
  for (const c of cands) if (fits(c[0], c[1]) && (!best || cost(c) < cost(best))) best = c;
  if (best) return best;
  const step = 16;
  for (let y = 0; y + box.height <= ch; y += step) {
    for (let x = 0; x + box.width <= cw; x += step) {
      if (fits(x, y) && (!best || cost([x, y]) < cost(best))) best = [x, y];
    }
  }
  return best;
}

export function tidyPlan(instances, canvas, canvasSizes = DEFAULT_CANVAS_SIZE, catalogue = null) {
  const { cv, cw, ch } = dims(canvas, canvasSizes);
  const byId = new Map((instances?.elements ?? []).map((e) => [e.id, e]));
  const boxes = elementPixelBoxes(withoutCopies(instances, catalogue), cv, canvasSizes, catalogue);
  const placed = [];
  const out = [];
  for (const b of boxes) {
    if (!placed.some((p) => boxesOverlap(b, p))) { placed.push(b); continue; }
    const spot = freeSpot(b, placed, cw, ch);
    if (!spot) { placed.push(b); continue; } // the canvas is full: leave it where it is
    const moved = { ...b, x: Math.round(spot[0]), y: Math.round(spot[1]) };
    const inst = byId.get(b.id);
    const before = structuredClone(inst.placements[cv]);
    const after = placementFromPixelBox(inst, cv, moved, canvasSizes, catalogue);
    if (!after) { placed.push(b); continue; }
    // an axis the move did not change keeps its stored value (no drift from pixel rounding)
    if (moved.x === b.x) after.x = before.x;
    if (moved.y === b.y) after.y = before.y;
    // the stored fractions are rounded to 4 places (under 0.2 px on a 1920 px canvas); the GAP absorbs that
    placed.push(moved);
    if (after.x !== before.x || after.y !== before.y) out.push({ id: b.id, before, after });
  }
  return out;
}
