// SPDX-License-Identifier: GPL-3.0-or-later
// Element library: copies (D508, 2026-12-08). findCopies (pure), Tidy leaving copies alone, the Remove copies route
// (one click, no confirm, one undo entry), the store's restore (what Ctrl+Z runs) and the edit-history entry. Nothing here
// opens a window or starts a child process.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInstanceStore, loadCatalogue } from '../services/elements/index.mjs';
import { copyKey, findCopies, withoutCopies } from '../services/elements/copies.mjs';
import { overlapCount, tidyPlan } from '../services/elements/tidy.mjs';
import { createElementsRoutes } from '../services/studio-ui/elements-routes.mjs';
import { createEditHistory } from '../services/studio-ui/edit-history.mjs';

const cat = loadCatalogue();
const SIZES = { H: { width: 1920, height: 1080 }, V: { width: 1080, height: 1920 } };
const H0 = { x: 0.5, y: 0.01, anchor: 'tc', scale: 1 };
const V0 = { x: 0.5, y: 0.09, anchor: 'tc', scale: 1 };
const el = (id, preset, canvases, placements, extra = {}) => ({ id, function: 'element-counter-row', preset, enabled: true, canvases, placements, ...extra });

// The shape of the user's real instances (1.0.16, 2026-12-08), as in tests/elements-tidy.test.mjs.
function userDoc() {
  return { version: 1, elements: [
    el('el-0000aaa1', 'element-counter-single-ring', ['H', 'V'], { H: H0, V: V0 }),
    el('el-0000aaa2', 'element-counter-single-ring', ['H', 'V'], { H: H0, V: V0 }),
    el('el-0000aaa3', 'element-counter-single-badge', ['H', 'V'], { H: H0, V: V0 }),
    el('el-0000aaa4', 'element-counter-glass-pills', ['H', 'V'], { H: { x: 0.4604, y: 0.0537, anchor: 'tc', scale: 1 }, V: V0 }),
    el('el-0000aaa5', 'element-counter-bold-outline', ['H', 'V'], { H: { x: 0.5219, y: 0.0259, anchor: 'tc', scale: 1 }, V: V0 }),
    el('el-0000aaa6', 'element-counter-single-plain', ['H', 'V'], { H: { x: 0.5714, y: 0.0787, anchor: 'tc', scale: 1 }, V: V0 }),
    el('el-0000aaa7', 'element-counter-single-badge', ['H'], { H: { x: 0.7094, y: 0.087, anchor: 'tc', scale: 1 } }),
    el('el-0000aaa8', 'element-counter-single-ring', ['H', 'V'], { H: { x: 0.5, y: 0.15, anchor: 'tc', scale: 1 }, V: { x: 0.5, y: 0.16, anchor: 'tc', scale: 1 } }),
  ] };
}

test('findCopies: the user\'s doc - same counts in another look are copies; the newest that covers every canvas stays', () => {
  // aaa1, aaa2 copy aaa8 (YouTube ring); aaa3 (Twitch, H+V) copies aaa6 (Twitch plain, H+V), not aaa7 (H only);
  // aaa4 (3 pills) copies aaa5 (3 outlined): the same three counts. aaa7 stays: aaa6 is older.
  assert.deepEqual(findCopies(userDoc(), cat), [
    { id: 'el-0000aaa1', of: 'el-0000aaa8' }, { id: 'el-0000aaa2', of: 'el-0000aaa8' },
    { id: 'el-0000aaa3', of: 'el-0000aaa6' }, { id: 'el-0000aaa4', of: 'el-0000aaa5' },
  ]);
  assert.deepEqual(withoutCopies(userDoc(), cat).elements.map((e) => e.id), ['el-0000aaa5', 'el-0000aaa6', 'el-0000aaa7', 'el-0000aaa8']);
});

test('findCopies: what makes two elements different', () => {
  const a = el('el-0000bbb1', 'element-counter-single-ring', ['H'], { H: H0 });
  const b = el('el-0000bbb2', 'element-counter-single-ring', ['H'], { H: { ...H0, y: 0.5 } });
  assert.deepEqual(findCopies({ elements: [a, b] }, cat), [{ id: 'el-0000bbb1', of: 'el-0000bbb2' }], 'place does not count');
  // style, label / noun words and the missing note are look, not content
  const styled = { ...a, overrides: { style: { sizePx: 60 }, missing: 'dash', items: [{ platform: 'youtube', counter: 'subscribers', label: 'YT', noun: 'Fans' }] } };
  assert.equal(copyKey(styled, cat), copyKey(b, cat));
  // other counts, another group, or the keeper hidden while the old one shows: not copies
  const other = { ...a, overrides: { items: [{ platform: 'instagram', counter: 'followers' }] } };
  assert.deepEqual(findCopies({ elements: [other, b] }, cat), []);
  assert.deepEqual(findCopies({ elements: [{ ...a, group: 'rot' }, b] }, cat), []);
  assert.deepEqual(findCopies({ elements: [a, { ...b, enabled: false }] }, cat), [], 'removing a would hide the count');
  assert.deepEqual(findCopies({ elements: [{ ...a, enabled: false }, b] }, cat), [{ id: 'el-0000bbb1', of: 'el-0000bbb2' }], 'a hidden old one is a copy');
  // the keeper must be on every canvas of the old one
  assert.deepEqual(findCopies({ elements: [{ ...a, canvases: ['H', 'V'], placements: { H: H0, V: V0 } }, b] }, cat), []);
  // an element that does not resolve is never a copy and never kept
  const broken = { ...a, preset: 'element-counter-nope' };
  assert.equal(copyKey(broken, cat), null);
  assert.deepEqual(findCopies({ elements: [broken, { ...broken, id: 'el-0000bbb3' }] }, cat), []);
  assert.deepEqual(findCopies(null, cat), []);
  // no catalogue: preset + overrides (stricter)
  assert.deepEqual(findCopies({ elements: [a, b] }), [{ id: 'el-0000bbb1', of: 'el-0000bbb2' }]);
  assert.deepEqual(findCopies({ elements: [{ ...a, preset: 'element-counter-single-plain' }, b] }), []);
});

test('tidy: copies are not moved and do not count as overlaps', () => {
  const doc = { version: 1, elements: [1, 2, 3].map((i) => el(`el-0000ccc${i}`, 'element-counter-single-ring', ['H'], { H: H0 })) };
  assert.equal(overlapCount(doc, 'H', SIZES, cat), 0, 'three copies stacked: nothing to tidy');
  assert.deepEqual(tidyPlan(doc, 'H', SIZES, cat), []);
  doc.elements.push(el('el-0000ccc4', 'element-counter-single-plain', ['H'], { H: H0 })); // Twitch: differs
  assert.equal(overlapCount(doc, 'H', SIZES, cat), 2, 'the kept ring and the Twitch counter');
  const plan = tidyPlan(doc, 'H', SIZES, cat);
  assert.ok(plan.length === 1 && !['el-0000ccc1', 'el-0000ccc2'].includes(plan[0].id), JSON.stringify(plan));
});

function routeCall(routes) {
  return async (method, route, body) => {
    let status = 0, out = null;
    await routes.handle(method, route, body, null, (_res, s, b) => { status = s; out = b; });
    return { status, body: out };
  };
}
function dataDirWith(doc) {
  const dir = mkdtempSync(path.join(tmpdir(), 'ujw-copies-'));
  mkdirSync(path.join(dir, 'elements'), { recursive: true });
  writeFileSync(path.join(dir, 'elements', 'instances.json'), JSON.stringify(doc));
  return dir;
}

test('routes: GET counts copies; Remove copies takes them out in one click (one undo entry); undo puts them back in place; redo again', async () => {
  const dir = dataDirWith(userDoc());
  try {
    const removedCalls = [];
    const routes = createElementsRoutes({ dataDir: dir, catalogue: cat, handles: () => ({}), canvasSizes: () => SIZES, onElementsRemoved: (x) => removedCalls.push(x) });
    const call = routeCall(routes);
    const g = await call('GET', '/ui/api/elements');
    assert.deepEqual(g.body.copies, { count: 4, counters: 4, ids: ['el-0000aaa1', 'el-0000aaa2', 'el-0000aaa3', 'el-0000aaa4'] });
    assert.equal((await call('POST', '/ui/api/elements/remove-copies', { yes: true })).status, 400, 'no params, no confirm');

    const before = structuredClone(routes.store.read());
    const r = await call('POST', '/ui/api/elements/remove-copies', {});
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body, { ok: true, removed: 4, counters: 4 });
    assert.deepEqual(routes.store.read().elements.map((e) => e.id), ['el-0000aaa5', 'el-0000aaa6', 'el-0000aaa7', 'el-0000aaa8']);
    assert.equal(removedCalls.length, 1, 'one undo entry for the click');
    assert.equal(removedCalls[0].label, 'Remove 4 copies');
    assert.deepEqual(removedCalls[0].removed.map((x) => [x.element.id, x.index]), [['el-0000aaa1', 0], ['el-0000aaa2', 1], ['el-0000aaa3', 2], ['el-0000aaa4', 3]]);
    assert.deepEqual((await call('GET', '/ui/api/elements')).body.copies, { count: 0, counters: 0, ids: [] });
    const again = await call('POST', '/ui/api/elements/remove-copies', {});
    assert.deepEqual([again.status, again.body.error], [409, 'no-copies']);

    // what server.mjs runs on Ctrl+Z / Ctrl+Y through the edit history
    const h = createEditHistory();
    assert.equal(h.record({ method: 'elements.removeCopies', ...removedCalls[0] }), true);
    assert.deepEqual(h.state(), { undo: 1, redo: 0, nextUndo: 'Remove 4 copies', nextRedo: null });
    assert.deepEqual(await routes.restoreElements(h.peekUndo().removed), { ok: true, restored: 4 });
    h.commitUndo();
    assert.deepEqual(routes.store.read(), before, 'undo put every element back whole, in its old place');
    assert.deepEqual(await routes.removeElements(h.peekRedo().removed.map((x) => x.element.id)), { ok: true });
    h.commitRedo();
    assert.equal(routes.store.read().elements.length, 4);
    // a second redo of ids that are gone is refused (server.mjs then clears the history)
    assert.deepEqual(await routes.removeElements(['el-0000aaa1']), { error: 'unknown-element' });
    assert.deepEqual(await routes.removeElements([]), { error: 'bad-params' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('routes: Remove copies is refused while flag elements is off', async () => {
  const dir = dataDirWith(userDoc());
  try {
    const call = routeCall(createElementsRoutes({ dataDir: dir, catalogue: cat, flags: { isOn: () => false }, handles: () => ({}) }));
    const r = await call('POST', '/ui/api/elements/remove-copies', {});
    assert.deepEqual([r.status, r.body.error], [404, 'elements-off']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('store.restore: puts elements back at their indexes; refuses bad, duplicate or unknown-preset entries without writing', () => {
  const dir = dataDirWith(userDoc());
  try {
    const store = createInstanceStore({ dataDir: dir, catalogue: cat });
    const all = store.read().elements;
    store.removeMany(['el-0000aaa2', 'el-0000aaa7']);
    assert.deepEqual(store.restore([{ element: all[6], index: 6 }, { element: all[1], index: 1 }]), { ok: true, restored: 2 });
    assert.deepEqual(store.read().elements.map((e) => e.id), all.map((e) => e.id));
    const now = structuredClone(store.read());
    assert.deepEqual(store.restore([{ element: all[0], index: 0 }]), { error: 'element-exists' });
    assert.deepEqual(store.restore([]), { error: 'bad-params' });
    assert.deepEqual(store.restore([{ element: all[0], index: -1 }]), { error: 'bad-params' });
    assert.deepEqual(store.restore([{ element: { ...all[0], id: 'el-0000eee1', preset: 'element-counter-nope' }, index: 0 }]), { error: 'bad-params' });
    assert.deepEqual(store.read(), now, 'nothing written');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('edit history: a Remove copies entry needs whole elements with indexes', () => {
  const h = createEditHistory();
  assert.equal(h.record({ method: 'elements.removeCopies', label: 'Remove 1 copy', removed: [] }), false);
  assert.equal(h.record({ method: 'elements.removeCopies', label: 'Remove 1 copy', removed: [{ element: { id: '' }, index: 0 }] }), false);
  assert.equal(h.record({ method: 'elements.removeCopies', label: 'Remove 1 copy', removed: [{ element: { id: 'el-0000aaa1' }, index: 0 }] }), true);
  assert.equal(h.state().nextUndo, 'Remove 1 copy');
});
