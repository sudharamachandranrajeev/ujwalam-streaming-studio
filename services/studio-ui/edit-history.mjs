// SPDX-License-Identifier: GPL-3.0-or-later
// Undo / redo of layer edits (P5b, D238). Node stdlib only.
//
// One entry per applied edit: { method, scene, canvas?, layer, before, after }. method is layers.setPlacement,
// layers.setVisible or layers.move; before/after are the host params for that method minus scene/canvas/layer
// ({ placement } with only the keys the edit changed, { visible }, { index }). Undo re-applies `before`, redo `after`.
// A new edit clears the redo list. The list is in memory only (a restarted studio starts empty) and keeps the newest
// `max` entries.
//
// elements.setPlacements (the Elements panel's Tidy, 2026-12-08) is ONE entry for many elements: { method, label, items:
// [{ elementId, before: { placements }, after: { placements } }] }; undo puts every element back in one step.
// elements.removeCopies (the Elements panel's Remove copies, 2026-12-08) is ONE entry too: { method, label, removed:
// [{ element, index }] } with each removed element whole; undo puts them back at their old places, redo removes them again.
//
// Reading `before` from a layers.list result: beforeOf(method, params, list) returns the layer's current value for
// the keys the edit will change, or null when the layer is not in the list (then nothing is recorded).

export const UNDOABLE = Object.freeze(['layers.setPlacement', 'layers.setVisible', 'layers.move', 'layers.setEffects', 'elements.setPlacement', 'elements.setPlacements', 'elements.removeCopies']);
const PLACEMENT_DEFAULTS = { rotation: 0 };
const CROP_KEYS = ['left', 'top', 'right', 'bottom'];

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The current value of what `params` will change, from a host layers.list result; null when it cannot be read. */
export function beforeOf(method, params, list) {
  const layers = Array.isArray(list?.layers) ? list.layers : null;
  if (!layers) return null;
  const index = layers.findIndex((l) => l?.id === params.layer);
  if (index < 0) return null;
  const l = layers[index];
  if (method === 'layers.setVisible') return typeof l.visible === 'boolean' ? { visible: l.visible } : null;
  if (method === 'layers.move') return { index };
  if (method === 'layers.setEffects') return { effects: Array.isArray(l.effects) ? structuredClone(l.effects) : [] };
  if (method !== 'layers.setPlacement' || !isObj(l.placement) || !isObj(params.placement)) return null;
  const cur = l.placement;
  const placement = {};
  for (const k of Object.keys(params.placement)) {
    if (k === 'crop') {
      if (!isObj(params.placement.crop)) continue;
      const c = isObj(cur.crop) ? cur.crop : {};
      placement.crop = {};
      for (const ck of Object.keys(params.placement.crop)) if (CROP_KEYS.includes(ck)) placement.crop[ck] = Number.isFinite(c[ck]) ? c[ck] : 0;
    } else if (Number.isFinite(cur[k])) placement[k] = cur[k];
    else if (k in PLACEMENT_DEFAULTS) placement[k] = PLACEMENT_DEFAULTS[k];
    else return null; // a key the layer does not report: the old value is unknown, so the edit is not undoable
  }
  return { placement };
}

/** The `after` part of the host params. */
export function afterOf(method, params) {
  if (method === 'layers.setPlacement') return { placement: structuredClone(params.placement) };
  if (method === 'layers.setVisible') return { visible: params.visible };
  if (method === 'layers.move') return { index: params.index };
  if (method === 'layers.setEffects') return { effects: structuredClone(params.effects) };
  return null;
}

/** Host / element-store params that set `side` ('before' | 'after') of an entry. */
export function paramsOf(entry, side) {
  if (entry.method === 'elements.setPlacement') return { id: entry.elementId, ...structuredClone(entry[side]) };
  return { scene: entry.scene, ...(entry.canvas ? { canvas: entry.canvas } : {}), layer: entry.layer, ...structuredClone(entry[side]) };
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export function createEditHistory({ max = 50 } = {}) {
  let done = [];
  let undone = [];
  return {
    /** Records an applied edit. An edit that changed nothing is not recorded. */
    record(entry) {
      if (entry?.method === 'elements.removeCopies') {
        const removed = Array.isArray(entry.removed) ? entry.removed.filter((x) => isObj(x?.element) && typeof x.element.id === 'string' && x.element.id && Number.isInteger(x.index) && x.index >= 0) : [];
        if (!removed.length) return false;
        done.push({ method: entry.method, label: typeof entry.label === 'string' && entry.label ? entry.label.slice(0, 60) : 'Remove copies', removed: structuredClone(removed) });
        if (done.length > max) done = done.slice(-max);
        undone = [];
        return true;
      }
      if (entry?.method === 'scene.look') {
        // D517 L4 (review MED 3): a scene look is ONE entry: { method, label, scene, items: [{ layer, before: { effects },
        // after: { effects } }] }; undo puts every layer's effects back in one step
        const items = Array.isArray(entry.items) ? entry.items.filter((x) => typeof x?.layer === 'string' && x.layer && Array.isArray(x.before?.effects) && Array.isArray(x.after?.effects) && !same(x.before, x.after)) : [];
        if (typeof entry.scene !== 'string' || !entry.scene || !items.length) return false;
        done.push({ method: entry.method, label: typeof entry.label === 'string' && entry.label ? entry.label.slice(0, 60) : 'Scene look', scene: entry.scene, items: structuredClone(items) });
        if (done.length > max) done = done.slice(-max);
        undone = [];
        return true;
      }
      if (entry?.method === 'elements.setPlacements') {
        const items = Array.isArray(entry.items) ? entry.items.filter((x) => typeof x?.elementId === 'string' && x.elementId && isObj(x.before) && isObj(x.after) && !same(x.before, x.after)) : [];
        if (!items.length) return false;
        done.push({ method: entry.method, label: typeof entry.label === 'string' && entry.label ? entry.label.slice(0, 60) : 'Move elements', items: structuredClone(items) });
        if (done.length > max) done = done.slice(-max);
        undone = [];
        return true;
      }
      if (!UNDOABLE.includes(entry?.method) || !entry.before || !entry.after || same(entry.before, entry.after)) return false;
      if (entry.method === 'elements.setPlacement') {
        if (typeof entry.elementId !== 'string' || !entry.elementId) return false;
        done.push({
          method: entry.method,
          elementId: entry.elementId,
          ...(typeof entry.elementName === 'string' && entry.elementName ? { elementName: entry.elementName } : {}),
          ...(entry.canvas ? { canvas: entry.canvas } : {}),
          before: entry.before,
          after: entry.after,
        });
      } else {
        done.push({ method: entry.method, scene: entry.scene, ...(entry.canvas ? { canvas: entry.canvas } : {}), layer: entry.layer, before: entry.before, after: entry.after });
      }
      if (done.length > max) done = done.slice(-max);
      undone = [];
      return true;
    },
    peekUndo() { return done.at(-1) ?? null; },
    peekRedo() { return undone.at(-1) ?? null; },
    /** Moves the newest edit to the redo list; call after the host applied its `before`. */
    commitUndo() { const e = done.pop(); if (e) undone.push(e); return e ?? null; },
    /** Moves the newest undone edit back; call after the host applied its `after`. */
    commitRedo() { const e = undone.pop(); if (e) done.push(e); return e ?? null; },
    state() {
      const label = (e) => {
        if (!e) return null;
        if (e.method === 'elements.setPlacements' || e.method === 'elements.removeCopies' || e.method === 'scene.look') return e.label;
        if (e.method === 'elements.setPlacement') return `Move/resize ${e.elementName || e.elementId}`;
        return `${e.method === 'layers.setPlacement' ? 'Move/resize' : e.method === 'layers.setVisible' ? (e.after.visible ? 'Show' : 'Hide') : e.method === 'layers.setEffects' ? 'Effects' : 'Reorder'} ${e.layer}`;
      };
      return { undo: done.length, redo: undone.length, nextUndo: label(done.at(-1)), nextRedo: label(undone.at(-1)) };
    },
    clear() { done = []; undone = []; },
  };
}
