// SPDX-License-Identifier: GPL-3.0-or-later
// Element library: the Elements panel's Tidy click (2026-12-08) and the counter Add customiser's overrides (1.0.16).
// Pure layout (services/elements/tidy.mjs), the routes (GET overlaps, POST tidy, POST add with overrides, the preview-mode
// answer's boxes) and the one-step undo entry (edit-history elements.setPlacements). Nothing here opens a window or starts a
// child process.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { elementPixelBoxes, elementsDoc, loadCatalogue, resolveParams } from '../services/elements/index.mjs';
import { boxesOverlap, overlapCount, tidyPlan } from '../services/elements/tidy.mjs';
import { createElementsRoutes } from '../services/studio-ui/elements-routes.mjs';
import { createEditHistory } from '../services/studio-ui/edit-history.mjs';

const cat = loadCatalogue();
const SIZES = { H: { width: 1920, height: 1080 }, V: { width: 1080, height: 1920 } };

// The shape of the user's real instances (1.0.16, 2026-12-08): 8 counter rows, 5 sharing one V spot and 3 one H spot.
const H0 = { x: 0.5, y: 0.01, anchor: 'tc', scale: 1 };
const V0 = { x: 0.5, y: 0.09, anchor: 'tc', scale: 1 };
const el = (id, preset, canvases, placements) => ({ id, function: 'element-counter-row', preset, enabled: true, canvases, placements });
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
// The same stacks with elements that really differ (each shows another set of counts), so Tidy spreads them all. The
// user's real doc above has copies (Remove copies, D508): Tidy leaves those alone (tests/elements-copies.test.mjs).
const ITEMS = {
  aaa1: [['youtube', 'subscribers']], aaa2: [['twitch', 'followers']], aaa3: [['kick', 'followers']], aaa4: null,
  aaa5: [['twitch', 'followers'], ['youtube', 'subscribers']], aaa6: [['instagram', 'followers']], aaa7: [['facebook', 'followers']],
  aaa8: [['youtube', 'subscribers'], ['kick', 'followers']],
};
function differDoc() {
  const doc = userDoc();
  for (const e of doc.elements) {
    const items = ITEMS[e.id.slice(-4)];
    if (items) e.overrides = { items: items.map(([platform, counter]) => ({ platform, counter })) };
  }
  return doc;
}
const applyPlan = (doc, cv, plan) => {
  const next = structuredClone(doc);
  for (const m of plan) next.elements.find((e) => e.id === m.id).placements[cv] = m.after;
  return next;
};

test('tidy: stacked counters that differ spread so no two overlap, on H and on V, all on the canvas', () => {
  const doc = differDoc();
  assert.ok(overlapCount(doc, 'V', SIZES, cat) >= 5, 'five counters share one V spot');
  assert.ok(overlapCount(doc, 'H', SIZES, cat) >= 3, 'H has a stack too');
  for (const cv of ['H', 'V']) {
    const plan = tidyPlan(doc, cv, SIZES, cat);
    assert.ok(plan.length > 0, `${cv}: something moves`);
    const after = applyPlan(doc, cv, plan);
    assert.equal(overlapCount(after, cv, SIZES, cat), 0, `${cv}: nothing overlaps after Tidy`);
    const { width: cw, height: ch } = SIZES[cv];
    for (const b of elementPixelBoxes(after, cv, SIZES, cat)) {
      assert.ok(b.x >= 0 && b.y >= 0 && b.x + b.width <= cw + 1 && b.y + b.height <= ch + 1, `${cv} ${b.id} on the canvas: ${JSON.stringify(b)}`);
    }
    for (const m of plan) {
      assert.equal(m.after.anchor, m.before.anchor, 'anchor kept');
      assert.equal(m.after.scale, m.before.scale ?? 1, 'scale kept');
      assert.ok(m.after.x >= 0 && m.after.x <= 1 && m.after.y >= 0 && m.after.y <= 1);
    }
    assert.ok(!plan.some((m) => m.id === 'el-0000aaa1'), `${cv}: the first of a stack keeps its spot`);
    assert.deepEqual(tidyPlan(after, cv, SIZES, cat), [], `${cv}: a second Tidy has nothing to do`);
  }
});

test('tidy: elements that do not overlap never move; hidden elements and other canvases are left alone', () => {
  const doc = { version: 1, elements: [
    el('el-0000bbb1', 'element-counter-single-ring', ['H'], { H: { x: 0.1, y: 0.1, anchor: 'tl', scale: 1 } }),
    el('el-0000bbb2', 'element-counter-single-ring', ['H'], { H: { x: 0.6, y: 0.6, anchor: 'tl', scale: 1 } }),
    { ...el('el-0000bbb3', 'element-counter-single-ring', ['H'], { H: { x: 0.1, y: 0.1, anchor: 'tl', scale: 1 } }), enabled: false },
  ] };
  assert.equal(overlapCount(doc, 'H', SIZES, cat), 0, 'a hidden element does not count');
  assert.deepEqual(tidyPlan(doc, 'H', SIZES, cat), []);
  assert.deepEqual(tidyPlan(doc, 'V', SIZES, cat), [], 'no element on V');
  assert.equal(boxesOverlap({ x: 0, y: 0, width: 10, height: 10 }, { x: 10, y: 0, width: 10, height: 10 }), false, 'touching edges are not an overlap');
  assert.equal(boxesOverlap({ x: 0, y: 0, width: 10, height: 10 }, { x: 5, y: 5, width: 10, height: 10 }), true);
});

test('tidy: a stack near the bottom spreads upwards and stays on the canvas', () => {
  const low = { x: 0.5, y: 0.99, anchor: 'bc', scale: 1 };
  const pf = ['twitch', 'youtube', 'kick', 'instagram'];
  const doc = { version: 1, elements: [1, 2, 3, 4].map((i) => ({ ...el(`el-0000ccc${i}`, 'element-counter-single-ring', ['H'], { H: low }),
    overrides: { items: [{ platform: pf[i - 1], counter: pf[i - 1] === 'youtube' ? 'subscribers' : 'followers' }] } })) };
  const plan = tidyPlan(doc, 'H', SIZES, cat);
  assert.equal(plan.length, 3);
  const after = applyPlan(doc, 'H', plan);
  assert.equal(overlapCount(after, 'H', SIZES, cat), 0);
  for (const m of plan) assert.ok(m.after.y < low.y, 'moved up');
});

// ---- routes -----------------------------------------------------------------------------------------------------------

function routeCall(routes) {
  return async (method, route, body) => {
    let status = 0, out = null;
    await routes.handle(method, route, body, null, (_res, s, b) => { status = s; out = b; });
    return { status, body: out };
  };
}
function dataDirWith(doc) {
  const dir = mkdtempSync(path.join(tmpdir(), 'ujw-tidy-'));
  if (doc) {
    mkdirSync(path.join(dir, 'elements'), { recursive: true });
    writeFileSync(path.join(dir, 'elements', 'instances.json'), JSON.stringify(doc));
  }
  return dir;
}

test('routes: GET gives overlaps per canvas; POST tidy moves them in one batch (one undo entry), then refuses with nothing-to-tidy', async () => {
  const dir = dataDirWith(differDoc());
  try {
    const batches = [];
    const hostCalls = [];
    const routes = createElementsRoutes({ dataDir: dir, catalogue: cat, handles: () => ({}), canvasSizes: () => SIZES,
      onPlacementBatch: (b) => batches.push(b), host: { call: async (m, p) => { hostCalls.push([m, p]); return {}; } } });
    const call = routeCall(routes);
    const g = await call('GET', '/ui/api/elements');
    assert.equal(g.status, 200);
    assert.ok(g.body.overlaps.H >= 3 && g.body.overlaps.V >= 5, JSON.stringify(g.body.overlaps));
    assert.equal((await call('POST', '/ui/api/elements/tidy', { extra: 1 })).status, 400, 'no params');

    // element edit mode on V: a tidy re-sends V's boxes so the preview shows the new spots at once
    await call('POST', '/ui/api/elements/preview-mode', { canvas: 'V', active: true });
    hostCalls.length = 0;
    const before = structuredClone(routes.store.read());
    const t = await call('POST', '/ui/api/elements/tidy', {});
    assert.equal(t.status, 200, JSON.stringify(t.body));
    assert.ok(t.body.moved > 0 && t.body.canvases.V >= 4 && t.body.canvases.H >= 1, JSON.stringify(t.body));
    const after = routes.store.read();
    assert.equal(overlapCount(after, 'H', SIZES, cat), 0);
    assert.equal(overlapCount(after, 'V', SIZES, cat), 0);
    assert.equal(batches.length, 1, 'one batch for the whole click');
    assert.equal(batches[0].label, 'Tidy elements');
    assert.equal(batches[0].items.length, t.body.moved);
    const vSync = hostCalls.find(([m, p]) => m === 'preview.setElementBoxes' && p.canvas === 'V' && p.active);
    assert.ok(vSync, 'the active canvas got its new boxes');
    assert.deepEqual(vSync[1].boxes, elementPixelBoxes(after, 'V', SIZES, cat));

    const again = await call('POST', '/ui/api/elements/tidy', {});
    assert.equal(again.status, 409);
    assert.equal(again.body.error, 'nothing-to-tidy');
    assert.deepEqual((await call('GET', '/ui/api/elements')).body.overlaps, { H: 0, V: 0 });

    // undo of the batch (what server.mjs runs on Ctrl+Z): every element back in one step
    const undo = await routes.applyStoredPlacements(batches[0].items.map((x) => ({ elementId: x.elementId, placements: x.before.placements })));
    assert.deepEqual(undo, { ok: true });
    assert.deepEqual(routes.store.read(), before, 'undo restored every placement');
    assert.deepEqual(await routes.applyStoredPlacements([{ elementId: 'el-ffffffff', placements: { H: H0 } }]), { error: 'unknown-element' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('routes: tidy is refused while flag elements is off', async () => {
  const dir = dataDirWith(userDoc());
  try {
    const call = routeCall(createElementsRoutes({ dataDir: dir, catalogue: cat, flags: { isOn: () => false }, handles: () => ({}) }));
    const r = await call('POST', '/ui/api/elements/tidy', {});
    assert.equal(r.status, 404);
    assert.equal(r.body.error, 'elements-off');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('routes: the preview-mode answer has the same boxes the host got (catalogue-aware sizes)', async () => {
  // the answer used to size boxes without the catalogue (a guess from the preset name); today's presets give the same
  // count either way, so this guards against a future preset whose item count the name does not tell
  const doc = { version: 1, elements: [{ ...el('el-0000ddd1', 'element-counter-single-ring', ['H'], { H: H0 }) }] };
  const dir = dataDirWith(doc);
  try {
    let sent = null;
    const call = routeCall(createElementsRoutes({ dataDir: dir, catalogue: cat, handles: () => ({}), canvasSizes: () => SIZES,
      host: { call: async (m, p) => { if (m === 'preview.setElementBoxes') sent = p; return { elementId: null }; } } }));
    const r = await call('POST', '/ui/api/elements/preview-mode', { canvas: 'H', active: true });
    assert.equal(r.status, 200);
    assert.ok(sent, 'host got boxes');
    assert.deepEqual(r.body.boxes, sent.boxes);
    assert.deepEqual(r.body.boxes, elementPixelBoxes(doc, 'H', SIZES, cat));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- the counter Add customiser (1.0.16): what ElementsPanel.buildCounterOverrides sends --------------------------------

test('add with the customiser overrides: saved in instances.json, resolved, and rendered on the element page', async () => {
  const dir = dataDirWith(null);
  try {
    const call = routeCall(createElementsRoutes({ dataDir: dir, catalogue: cat, handles: () => ({}) }));
    // YouTube + Kick, custom noun, mono, 44 px, dash: the panel's body for that choice
    const overrides = {
      items: [{ platform: 'youtube', counter: 'subscribers', label: 'YouTube', noun: 'Fans' }, { platform: 'kick', counter: 'followers', label: 'Kick', noun: 'Fans' }],
      missing: 'dash',
      style: { colourMode: 'mono', sizePx: 44 },
    };
    const r = await call('POST', '/ui/api/elements/add', { function: 'element-counter-row', preset: 'element-counter-glass-pills', canvases: ['H'], overrides });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const saved = JSON.parse(readFileSync(path.join(dir, 'elements', 'instances.json'), 'utf8')).elements[0];
    assert.deepEqual(saved.overrides, overrides, 'overrides saved as sent');
    const p = resolveParams(cat, saved).params;
    assert.deepEqual(p.items, overrides.items);
    assert.equal(p.missing, 'dash');
    assert.equal(p.style.colourMode, 'mono');
    assert.equal(p.style.sizePx, 44);
    const page = elementsDoc({ catalogue: cat, instances: { version: 1, elements: [saved] }, canvas: 'h', counters: { youtube: { subscribers: 12 } } });
    const shown = page.elements.find((e) => e.id === saved.id);
    assert.ok(shown, JSON.stringify(page));
    assert.deepEqual(shown.items.map((i) => [i.platform, i.label, i.noun]), [['youtube', 'YouTube', 'Fans'], ['kick', 'Kick', 'Fans']], 'the page renders the chosen platforms, label and noun');
    assert.equal(shown.missing, 'dash');
    assert.equal(shown.style.colourMode, 'mono');
    assert.equal(shown.style.sizePx, 44);
    // a bad customiser value is refused and nothing is written
    const bad = await call('POST', '/ui/api/elements/add', { function: 'element-counter-row', preset: 'element-counter-glass-pills', canvases: ['H'],
      overrides: { items: [{ platform: 'myspace', counter: 'followers' }] } });
    assert.equal(bad.status, 409);
    assert.equal(JSON.parse(readFileSync(path.join(dir, 'elements', 'instances.json'), 'utf8')).elements.length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- one undo step --------------------------------------------------------------------------------------------------

test('edit history: a Tidy batch is ONE entry with its own label; undo and redo move it whole; empty batches are not recorded', () => {
  const h = createEditHistory();
  assert.equal(h.record({ method: 'elements.setPlacements', label: 'Tidy elements', items: [] }), false);
  const items = [
    { elementId: 'el-0000aaa2', before: { placements: { V: V0 } }, after: { placements: { V: { ...V0, y: 0.12 } } } },
    { elementId: 'el-0000aaa3', before: { placements: { V: V0 } }, after: { placements: { V: { ...V0, y: 0.15 } } } },
  ];
  assert.equal(h.record({ method: 'elements.setPlacements', label: 'Tidy elements', items }), true);
  assert.deepEqual(h.state(), { undo: 1, redo: 0, nextUndo: 'Tidy elements', nextRedo: null });
  assert.equal(h.peekUndo().items.length, 2);
  h.commitUndo();
  assert.deepEqual(h.state(), { undo: 0, redo: 1, nextUndo: null, nextRedo: 'Tidy elements' });
  h.commitRedo();
  assert.equal(h.state().undo, 1);
});
