// SPDX-License-Identifier: GPL-3.0-or-later
// Merge look copies into one scene (release 1.0 phase 1, D454). Before D454 a realism look was a copy of a scene
// ("Default HDR vivid", id <scene>-<look id>, every layer id <layer>-copy[-n]); each copy duplicated every browser
// overlay, so 4 look copies of a 29-layer scene meant 80 overlay pages and 85 browser processes while live. A look is now
// a setting of one scene (structure.mjs setSceneLook). This module finds the old copies and removes them.
//
//   planLookMerge(doc, looks?) -> { groups: [{ main: { id, name }, copies: [{ id, name, look, active, differences }] }] }
//     A copy: a scene whose id is <main id>-<look id> or <main id>-<look id>-<n> of a scene in the same project, with a
//     look of the library on its game layers. differences: everything that differs from the main scene besides that
//     look's effects (layers added, missing or changed, layer order, the scene's own transition, music, name aside).
//     They are shown to the user before anything is changed: nothing is dropped silently.
//   mergeLookCopies(doc, looks?) -> { project, removed: [ids], look: { scene, look } | null } | { error }
//     Removes every copy. When the active scene was a copy, the main scene becomes active and gets that copy's look.
//     Refused (error copy-in-use) when another scene or an audio source uses a layer of a copy.
// Pure; the caller writes a backup of the project file first (server.mjs, op scenes.mergeLooks).
import { loadLooks } from './looks.mjs';
import { ownEffects, sceneLook, setSceneLook } from './structure.mjs';
import { validateProject } from './index.mjs';

const escRe = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const baseId = (id) => id.replace(/-copy(?:-\d+)?$/, '');

/** A layer reduced to what the user set, without its id and without look effects (ids of copies mapped back). */
function shape(l, looks) {
  const o = structuredClone(l);
  delete o.id;
  const own = ownEffects(l, looks);
  if (own.length) o.effects = own; else delete o.effects;
  if (o.source?.layer) o.source.layer = baseId(o.source.layer);
  return o;
}

function changedKeys(a, b) {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k])).sort();
}

function differences(main, copy, looks) {
  const out = [];
  const mainById = new Map(main.layers.map((l) => [l.id, l]));
  const seen = new Set();
  for (const l of copy.layers) {
    const src = mainById.get(baseId(l.id));
    if (!src) { out.push({ kind: 'layer-added', layer: l.id, name: l.name, type: l.type }); continue; }
    seen.add(src.id);
    const a = shape(src, looks); const b = shape(l, looks);
    // duplicateScene shows a capture layer of the copy as a duplicate of the original (one device, one source): same layer
    if (src.type === 'capture' && l.type === 'duplicate' && b.source?.layer === src.id) { b.type = a.type; b.source = a.source; }
    const keys = changedKeys(a, b);
    if (keys.length) out.push({ kind: 'layer-changed', layer: src.id, name: src.name, type: src.type, fields: keys });
  }
  for (const l of main.layers) if (!seen.has(l.id)) out.push({ kind: 'layer-missing', layer: l.id, name: l.name, type: l.type });
  const order = (s) => s.layers.map((l) => baseId(l.id)).filter((id) => mainById.has(id) && seen.has(id));
  if (JSON.stringify(order(main)) !== JSON.stringify(order(copy))) out.push({ kind: 'layer-order' });
  if (JSON.stringify(main.transition ?? null) !== JSON.stringify(copy.transition ?? null)) out.push({ kind: 'transition', value: copy.transition ?? null });
  if (JSON.stringify(main.music ?? null) !== JSON.stringify(copy.music ?? null)) out.push({ kind: 'music' });
  return out;
}

export function planLookMerge(doc, looks = loadLooks()) {
  const groups = [];
  const lookIds = looks.map((l) => l.id).sort((a, b) => b.length - a.length).map(escRe).join('|');
  if (!lookIds) return { groups };
  const re = new RegExp(`^(.+?)-(${lookIds})(?:-\\d+)?$`);
  const byId = new Map(doc.scenes.map((s) => [s.id, s]));
  for (const s of doc.scenes) {
    const m = re.exec(s.id);
    const main = m && byId.get(m[1]);
    if (!main || re.test(main.id) && byId.has(re.exec(main.id)[1])) continue;
    const look = sceneLook(doc, s.id, looks);
    if (!look) continue;
    let g = groups.find((x) => x.main.id === main.id);
    if (!g) { g = { main: { id: main.id, name: main.name }, copies: [] }; groups.push(g); }
    g.copies.push({ id: s.id, name: s.name, look, active: doc.activeScene === s.id, differences: differences(main, s, looks) });
  }
  return { groups };
}

export function mergeLookCopies(doc, looks = loadLooks()) {
  const { groups } = planLookMerge(doc, looks);
  const ids = new Set(groups.flatMap((g) => g.copies.map((c) => c.id)));
  if (!ids.size) return { error: 'no-look-copies' };
  const copyLayers = new Set(doc.scenes.filter((s) => ids.has(s.id)).flatMap((s) => s.layers.map((l) => l.id)));
  for (const s of doc.scenes) {
    if (ids.has(s.id)) continue;
    if (s.layers.some((l) => l.type === 'duplicate' && copyLayers.has(l.source?.layer))) return { error: 'copy-in-use', scene: s.id };
  }
  if ((doc.audio?.sources ?? []).some((a) => copyLayers.has(a.layer))) return { error: 'copy-in-use' };
  let project = structuredClone(doc);
  let look = null;
  const active = groups.flatMap((g) => g.copies.map((c) => ({ ...c, main: g.main.id }))).find((c) => c.active);
  project.scenes = project.scenes.filter((s) => !ids.has(s.id));
  if (active) {
    project.activeScene = active.main;
    const r = setSceneLook(project, { scene: active.main, look: active.look }, looks);
    if (!r.error) { project = r.project; look = { scene: active.main, look: active.look, layers: r.layers.map((l) => ({ id: l.id, effects: l.effects ?? [] })) }; }
  }
  const v = validateProject(project);
  if (!v.ok) return { error: 'invalid', errors: v.errors.slice(0, 5) };
  return { project, removed: [...ids], look };
}
