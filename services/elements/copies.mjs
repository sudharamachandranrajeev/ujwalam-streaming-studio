// SPDX-License-Identifier: GPL-3.0-or-later
// Element library: which elements are copies of another (2026-12-08, user: "flag counters that are copies, one click
// removes them"). Pure, no I/O.
//
//   findCopies(instances, catalogue?) -> [{ id, of }]   id: the copy, of: the element it copies (the one that stays)
//   copyKey(inst, catalogue?) -> string | null          what an element shows, without its look and its place
//
// Two elements are copies when they show the same thing in the same rotation group:
//   - same function and same group (a rotation group takes turns, so a copy there is a different slot),
//   - same content: the resolved params (function defaults <- preset <- overrides) minus `style` (the look) and minus
//     `missing` / `noteText` (what an empty count shows). For a counter row the content is only the SET of
//     platform.counter pairs its items show: the order of the items and their label / noun words are look too, so a
//     "YouTube 1.2K Subs" pill and a plain "1.2K" ring of the same YouTube count are copies.
//   - placements, canvases-as-places, the preset name and the element name never count.
// The newest element (last in instances.json) of each set stays. An older one is a copy only when the one that stays
// is on every canvas the older one is on (removing it never takes a count off a canvas) and the one that stays is not
// hidden while the older one is shown (removing it never hides a count). An element whose params do not resolve is
// never a copy and is never kept for one.
// Without a catalogue the content is the preset id plus the overrides minus style (a stricter test: two presets of
// the same count are then not copies).

import { resolveParams } from './index.mjs';

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const LOOK_KEYS = new Set(['style', 'missing', 'noteText']);

/** JSON with object keys sorted, so two equal values always give the same text. */
function stable(v) {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (isPlain(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
  return JSON.stringify(v ?? null);
}

function content(params) {
  const out = {};
  for (const [k, v] of Object.entries(params ?? {})) if (!LOOK_KEYS.has(k)) out[k] = v;
  return out;
}

export function copyKey(inst, catalogue = null) {
  if (!isPlain(inst) || typeof inst.function !== 'string') return null;
  let body;
  if (catalogue) {
    const r = resolveParams(catalogue, inst);
    if (r.error) return null;
    body = content(r.params);
  } else {
    body = { preset: inst.preset, ...content(inst.overrides) };
  }
  if (inst.function === 'element-counter-row' && Array.isArray(body.items)) {
    body.items = [...new Set(body.items.map((it) => `${it?.platform}.${it?.counter}`))].sort();
  }
  return `${inst.function}|${inst.group ?? ''}|${stable(body)}`;
}

export function findCopies(instances, catalogue = null) {
  const list = Array.isArray(instances?.elements) ? instances.elements : [];
  const kept = new Map(); // key -> [kept elements, newest first]
  const out = [];
  for (let i = list.length - 1; i >= 0; i--) {
    const e = list[i];
    const key = copyKey(e, catalogue);
    if (key === null) continue;
    const cvs = Array.isArray(e.canvases) ? e.canvases : [];
    const shown = e.enabled !== false;
    const keeper = (kept.get(key) ?? []).find((k) => cvs.every((c) => k.canvases?.includes(c)) && (k.enabled !== false || !shown));
    if (keeper) { out.push({ id: e.id, of: keeper.id }); continue; }
    kept.set(key, [...(kept.get(key) ?? []), e]);
  }
  return out.reverse(); // in file order
}

/** The instances without the copies (Tidy spreads only elements that really differ). */
export function withoutCopies(instances, catalogue = null) {
  const ids = new Set(findCopies(instances, catalogue).map((c) => c.id));
  if (!ids.size) return instances;
  return { ...instances, elements: (instances?.elements ?? []).filter((e) => !ids.has(e.id)) };
}
