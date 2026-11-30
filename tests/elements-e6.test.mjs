// SPDX-License-Identifier: GPL-3.0-or-later
// Element library E6 (D463): moving the legacy social ticker and counter layers onto the shared element layer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createProject, newId, validateProject } from '../services/project/index.mjs';
import { loadCatalogue, createInstanceStore, resolveParams, ELEMENTS_OVERLAY, elementsDoc } from '../services/elements/index.mjs';
import { planLegacyMove, moveLegacyLayers, draftFor, scaleFor, TICKER_PRESET, COUNTER_PRESET } from '../services/elements/migrate.mjs';
import { createElementsRoutes, projectLayerOps } from '../services/studio-ui/elements-routes.mjs';

const cat = loadCatalogue();

/** A project shaped like a default scene: chat list, two counters and a ticker on H, one counter and a ticker on V. */
function fixture({ copies = 0 } = {}) {
  const p = createProject({ name: 'T' });
  const main = p.scenes[0];
  main.name = 'Main';
  p.overlays = [
    { id: 'ov-chat', name: 'chat', file: { base: 'overlays', rel: 'chat-list/index.html' } },
    { id: 'ov-counter', name: 'counter', file: { base: 'overlays', rel: 'ujwalam-counter/index.html' } },
    { id: 'ov-ticker', name: 'ticker', file: { base: 'overlays', rel: 'social-ticker/index.html' } },
  ];
  const b = (id, ov, query, canvas, x, y, w, h) => ({ id, type: 'browser', name: id, source: { overlay: ov, ...(query ? { query } : {}), width: Math.round(w), height: Math.round(h) },
    placements: { [canvas]: { visible: true, x, y, width: w, height: h } } });
  main.layers.push(
    b('lyr-chat', 'ov-chat', '', 'h', 18, 220, 342, 362),
    b('lyr-tw', 'ov-counter', 'platform=twitch&counter=followers&label=Twitch&noun=Followers', 'h', 497.28, 0, 449.28, 32.4),
    b('lyr-yt', 'ov-counter', 'platform=youtube&counter=subscribers&label=YouTube&noun=Sub', 'h', 1467, 0, 449, 32),
    b('lyr-tick-h', 'ov-ticker', 'discord=placeholder&twitch=placeholder&youtube=placeholder&kick=placeholder', 'h', 0, 1029.24, 1920, 50.76),
    b('lyr-yt-v', 'ov-counter', 'platform=youtube&counter=subscribers&label=YouTube&noun=Sub', 'v', 607.88, 1389.6, 472.12, 57.6),
    b('lyr-tick-v', 'ov-ticker', 'twitch=placeholder&youtube=placeholder', 'v', 0, 1790.23, 1080, 129.77),
  );
  for (let i = 0; i < copies; i++) {
    const c = structuredClone(main);
    c.id = `${main.id}-copy${i}`; c.name = `Main copy ${i}`;
    for (const l of c.layers) l.id = `${l.id}-c${i}`;
    p.scenes.push(c);
  }
  return p;
}
let n = 0;
const ids = (k) => `${k}-${(n++).toString(16).padStart(8, '0')}`;
const browsers = (doc) => doc.scenes.reduce((s, x) => s + x.layers.filter((l) => l.type === 'browser').length, 0);

test('fixture is a valid project', () => {
  assert.equal(validateProject(fixture({ copies: 2 })).ok, true);
});

test('plan: one element per legacy layer, at the old spot, with the plain sentence; read only', () => {
  const doc = fixture();
  const before = JSON.stringify(doc);
  const p = planLegacyMove(doc);
  assert.equal(JSON.stringify(doc), before, 'the plan never changes the project');
  assert.equal(p.scenes.length, 1);
  assert.equal(p.scenes[0].layers.length, 5);
  assert.equal(p.elements.length, 5);
  assert.deepEqual(p.browser, { before: 6, after: 3 }, 'chat list + Elements H + Elements V');
  assert.match(p.sentence, /^Replaces 5 old ticker and counter layers in 1 scene with 5 elements on the shared Elements layer \(H and V\), at the same spots and sizes\. The ticker keeps scrolling your handles\. Browser layers: 6 before, 3 after\. A backup of the project is kept\.$/);
  const tw = p.elements.find((e) => e.name === 'lyr-tw');
  assert.equal(tw.preset, COUNTER_PRESET);
  assert.deepEqual(tw.overrides, { items: [{ platform: 'twitch', counter: 'followers', label: 'Twitch', noun: 'Followers' }] });
  assert.deepEqual(tw.placements, { H: { x: 0.259, y: 0, anchor: 'tl', scale: scaleFor(32.4, 'element-counter-row', COUNTER_PRESET) } });
  assert.ok(tw.placements.H.scale > 0.5 && tw.placements.H.scale < 0.9, 'a 32 px counter is drawn smaller than the preset size');
  const tv = p.elements.find((e) => e.name === 'lyr-tick-v');
  assert.equal(tv.preset, TICKER_PRESET);
  assert.equal(tv.function, 'element-ticker', 'the scrolling ticker stays a scrolling ticker');
  assert.deepEqual(tv.overrides, { platforms: ['twitch', 'youtube'] }, 'platforms from the query keys only');
  assert.deepEqual(tv.placements, { V: { x: 0, y: 1, anchor: 'bl', scale: scaleFor(129.77, 'element-ticker', TICKER_PRESET) } });
  assert.ok(tv.placements.V.scale > tw.placements.H.scale, 'the tall V ticker is drawn larger');
  for (const e of p.elements) assert.equal(resolveParams(cat, { ...e, id: 'el-test0000' }).error, undefined, e.name);
  assert.ok(!JSON.stringify(p.elements).includes('placeholder'), 'no handle value is copied into an instance');
});

test('plan: nothing to move gives the plain sentence and no scenes', () => {
  const p = createProject({ name: 'T' });
  const r = planLegacyMove(p);
  assert.equal(r.scenes.length, 0);
  assert.match(r.sentence, /^Nothing to move/);
  assert.deepEqual(moveLegacyLayers(p, ids), { error: 'nothing-to-move' });
});

test('plan: an unreadable counter query moves nothing', () => {
  const doc = fixture();
  doc.scenes[0].layers.find((l) => l.id === 'lyr-tw').source.query = 'platform=myspace&counter=followers';
  const r = planLegacyMove(doc);
  assert.equal(r.scenes.length, 0);
  assert.match(r.sentence, /could not be read/);
});

test('look copies with the same layout move together; a scene with a different spot is left as is', () => {
  const doc = fixture({ copies: 2 });
  doc.scenes[2].layers.find((l) => l.id.startsWith('lyr-tw')).placements.h.x += 50;
  const p = planLegacyMove(doc);
  assert.deepEqual(p.scenes.map((s) => s.id), [doc.scenes[0].id, doc.scenes[1].id]);
  assert.deepEqual(p.skipped, [{ id: doc.scenes[2].id, name: doc.scenes[2].name, why: 'different-layout' }]);
  assert.equal(p.elements.length, 5, 'instances are shared by every scene: made once');
  assert.match(p.sentence, /1 scene is left as is \(a different layout\)\./);
  const r = moveLegacyLayers(doc, ids);
  assert.equal(validateProject(r.project).ok, true);
  assert.deepEqual(r.project.scenes[2], doc.scenes[2], 'the skipped scene is unchanged');
  assert.equal(browsers(r.project), 18 - 10 + 4);
});

test('move: old layers out, one Elements layer per canvas in; input unchanged; second plan has nothing left', () => {
  const doc = fixture();
  const before = JSON.stringify(doc);
  const r = moveLegacyLayers(doc, ids);
  assert.equal(JSON.stringify(doc), before);
  assert.equal(validateProject(r.project).ok, true);
  const s = r.project.scenes[0];
  assert.deepEqual(s.layers.map((l) => l.name), ['lyr-chat', 'Elements H', 'Elements V'], 'Elements layers where the lowest old layer sat');
  const ov = r.project.overlays.find((o) => o.file.rel === ELEMENTS_OVERLAY);
  assert.ok(ov);
  assert.deepEqual(s.layers.filter((l) => l.source?.overlay === ov.id).map((l) => l.source.query), ['canvas=h', 'canvas=v']);
  assert.equal(r.removed.length, 5);
  assert.equal(r.added.length, 2);
  assert.equal(planLegacyMove(r.project).scenes.length, 0);
  // non-legacy layers keep their order and content
  assert.deepEqual(s.layers.find((l) => l.id === 'lyr-chat'), doc.scenes[0].layers.find((l) => l.id === 'lyr-chat'));
});

test('a scene that already has the Elements layer gets no second one; an element already there is not added twice', () => {
  const doc = fixture();
  const r1 = moveLegacyLayers(doc, ids);
  // put a legacy ticker back next to the Elements layers
  const again = structuredClone(r1.project);
  again.scenes[0].layers.push(structuredClone(doc.scenes[0].layers.find((l) => l.id === 'lyr-tick-h')));
  const have = { elements: r1.elements.map((e, i) => ({ ...e, id: `el-0000000${i}` })) };
  const p = planLegacyMove(again, have);
  assert.equal(p.elements.length, 0);
  assert.equal(p.browser.after, p.browser.before - 1);
  const r2 = moveLegacyLayers(again, ids, have);
  assert.equal(r2.added.length, 0);
});

test('migrated elements draw on the shared page (counter row and social bar, per canvas)', () => {
  const doc = fixture();
  const els = planLegacyMove(doc).elements.map((e, i) => ({ ...e, id: `el-e6aa000${i}` }));
  const counters = { on: true, counters: { twitch: { followers: 12 }, youtube: { subscribers: 34 } } };
  const h = elementsDoc({ catalogue: cat, instances: { version: 1, elements: els }, canvas: 'H', handles: { twitch: 'fixture-twitch', youtube: 'fixture-yt' }, counters });
  assert.deepEqual(h.elements.map((e) => e.kind).sort(), ['counter-row', 'counter-row', 'ticker']);
  assert.deepEqual(h.elements.find((e) => e.kind === 'ticker').items, [{ text: 'fixture-twitch', platform: 'twitch' }, { text: 'fixture-yt', platform: 'youtube' }], 'handles from the profile, at render time');
  assert.equal(h.elements.find((e) => e.kind === 'ticker').mode, 'scroll');
  const v = elementsDoc({ catalogue: cat, instances: { version: 1, elements: els }, canvas: 'V', handles: { twitch: 'fixture-twitch' }, counters });
  assert.deepEqual(v.elements.map((e) => e.kind).sort(), ['counter-row', 'ticker']);
  const none = elementsDoc({ catalogue: cat, instances: { version: 1, elements: els }, canvas: 'V', handles: {}, counters });
  assert.deepEqual(none.elements.map((e) => e.kind), ['counter-row'], 'no handle known: the ticker is not drawn');
});

test('draftFor: hidden legacy layer becomes a disabled element', () => {
  const d = draftFor({ kind: 'counter', canvas: 'h', layer: { name: 'x', source: { query: 'platform=kick&counter=followers' } }, place: { visible: false, x: 0, y: 0, width: 10, height: 10 } }, { width: 1920, height: 1080 });
  assert.equal(d.enabled, false);
});

test('store.addPlaced is all or nothing; removeMany undoes', () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'ujw-e6-'));
  try {
    const store = createInstanceStore({ dataDir, catalogue: cat });
    const els = planLegacyMove(fixture()).elements;
    assert.equal(store.addPlaced([...els, { ...els[0], preset: 'no-such-preset' }]).error, 'unknown-preset');
    assert.equal(store.read().elements.length, 0);
    const r = store.addPlaced(els);
    assert.equal(r.elements.length, 5);
    assert.deepEqual(store.read().elements[0].placements, els[0].placements);
    store.removeMany(r.elements.map((e) => e.id).slice(0, 2));
    assert.equal(store.read().elements.length, 3);
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

function harness(lives, { failBackup = false } = {}) {
  const base = fixture();
  const st = { saved: null, backups: 0 };
  const host = { calls: [], async call(m, p) { this.calls.push([m, p]); if (m === 'host.status') return { live: lives.length ? lives.shift() : false }; return {}; } };
  const ops = projectLayerOps({ projectSync: { status: () => ({ file: 'f.json' }), reload() {} }, host, loadProject: () => ({ project: structuredClone(st.saved ?? base) }),
    saveProject: (_f, p) => { st.saved = p; }, validateProject, addLayerParams: async (_h, p) => p, newId,
    backup: () => { if (failBackup) throw new Error('disk'); st.backups += 1; return 'projects/_old/f.before-elements-move-x.json'; } });
  return { base, st, host, ops };
}
const routeCall = (routes) => async (method, route, body) => {
  let out = null;
  const handled = await routes.handle(method, route, body, {}, (_res, status, j) => { out = { status, j }; });
  return handled ? out : null;
};

test('route: plan is read only; Move runs on the click, backs up, writes instances, tells the host', async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'ujw-e6-'));
  try {
    const { st, host, ops } = harness([false, false]);
    const call = routeCall(createElementsRoutes({ dataDir, catalogue: cat, handles: () => ({}), ...ops }));
    const plan = await call('GET', '/ui/api/elements/move-plan', {});
    assert.equal(plan.status, 200);
    assert.equal(plan.j.elements, 5);
    assert.equal(st.saved, null, 'GET changes nothing');
    assert.equal((await call('POST', '/ui/api/elements/move-legacy', { force: true })).status, 400);
    const r = await call('POST', '/ui/api/elements/move-legacy', {});
    assert.equal(r.status, 200, JSON.stringify(r.j));
    assert.equal(r.j.backup, 'f.before-elements-move-x.json');
    assert.equal(st.backups, 1);
    assert.equal(createInstanceStore({ dataDir, catalogue: cat }).read().elements.length, 5);
    assert.equal(host.calls.filter(([m]) => m === 'layers.remove').length, 5);
    assert.equal(host.calls.filter(([m]) => m === 'layers.addFromProject').length, 2);
    assert.equal((await call('GET', '/ui/api/elements/move-plan', {})).j.scenes.length, 0, 'nothing left to offer');
    assert.deepEqual((await call('POST', '/ui/api/elements/move-legacy', {})).j, { error: 'nothing-to-move' });
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test('route: refused while live; going live between the checks undoes the instances; backup failure stops', async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'ujw-e6-'));
  try {
    let h = harness([true]);
    let call = routeCall(createElementsRoutes({ dataDir, catalogue: cat, handles: () => ({}), ...h.ops }));
    assert.deepEqual((await call('POST', '/ui/api/elements/move-legacy', {})).j, { error: 'live-locked' });
    h = harness([false, true]);
    call = routeCall(createElementsRoutes({ dataDir, catalogue: cat, handles: () => ({}), ...h.ops }));
    assert.deepEqual((await call('POST', '/ui/api/elements/move-legacy', {})).j, { error: 'live-locked' });
    assert.equal(h.st.saved, null);
    assert.equal(createInstanceStore({ dataDir, catalogue: cat }).read().elements.length, 0, 'instances undone');
    h = harness([false, false], { failBackup: true });
    call = routeCall(createElementsRoutes({ dataDir, catalogue: cat, handles: () => ({}), ...h.ops }));
    assert.deepEqual((await call('POST', '/ui/api/elements/move-legacy', {})).j, { error: 'backup-failed' });
    assert.equal(h.st.saved, null);
    assert.equal(createInstanceStore({ dataDir, catalogue: cat }).read().elements.length, 0);
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test('M1: a scene left as is that already has an Elements layer blocks the move and is named', () => {
  const doc = fixture({ copies: 1 });
  const other = doc.scenes[1];
  other.name = 'Other';
  other.layers.find((l) => l.id.startsWith('lyr-tw')).placements.h.x += 50;
  const withEl = moveLegacyLayers(fixture(), ids).project; // borrow an Elements overlay + layer
  doc.overlays.push(withEl.overlays.find((o) => o.file.rel === ELEMENTS_OVERLAY));
  other.layers.push(structuredClone(withEl.scenes[0].layers.find((l) => l.name === 'Elements H')));
  const p = planLegacyMove(doc);
  assert.equal(p.scenes.length, 0);
  assert.match(p.sentence, /^Nothing moved: scene Other keeps its own layout but already has an Elements layer/);
  assert.deepEqual(moveLegacyLayers(doc, ids), { error: 'nothing-to-move' });
});

test('S1: Elements layers keep the old z order (below a layer that was above the old ones)', () => {
  const doc = fixture();
  const s = doc.scenes[0];
  s.layers.push({ id: 'lyr-fx', type: 'browser', name: 'lyr-fx', source: { overlay: 'ov-chat', width: 10, height: 10 }, placements: { h: { visible: true, x: 0, y: 0, width: 10, height: 10 } } });
  const r = moveLegacyLayers(doc, ids);
  assert.deepEqual(r.project.scenes[0].layers.map((l) => l.name), ['lyr-chat', 'Elements H', 'Elements V', 'lyr-fx']);
});

test('S2: live starting during the save leaves the host scenes alone and says so', async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'ujw-e6-'));
  try {
    const { st, host, ops } = harness([false, false, true]);
    const call = routeCall(createElementsRoutes({ dataDir, catalogue: cat, handles: () => ({}), ...ops }));
    const r = await call('POST', '/ui/api/elements/move-legacy', {});
    assert.equal(r.status, 200);
    assert.ok(st.saved);
    assert.match(r.j.note, /after the next start/);
    assert.equal(host.calls.filter(([m]) => m === 'layers.remove' || m === 'layers.addFromProject').length, 0);
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test('L3: host gone at the second check reads host-unavailable', async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'ujw-e6-'));
  try {
    const h = harness([false]);
    const orig = h.host.call.bind(h.host);
    let n = 0;
    h.host.call = async (m, p) => { if (m === 'host.status' && ++n === 2) throw new Error('gone'); return orig(m, p); };
    const call = routeCall(createElementsRoutes({ dataDir, catalogue: cat, handles: () => ({}), ...h.ops }));
    assert.deepEqual((await call('POST', '/ui/api/elements/move-legacy', {})).j, { error: 'host-unavailable' });
    assert.equal(createInstanceStore({ dataDir, catalogue: cat }).read().elements.length, 0);
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test('browser-count tool: static counts after merge and move', async () => {
  const { prepare, browserLayers } = await import('../tools/soak/browser-count.mjs');
  const doc = fixture({ copies: 1 });
  assert.equal(browserLayers(doc).total, 12);
  const r = prepare(doc, { mergeLooks: false, moveElements: true });
  assert.equal(browserLayers(r.project).total, 6);
  assert.equal(r.elements.length, 5);
  assert.deepEqual(prepare(createProject({ name: 'T' }), { mergeLooks: true, moveElements: true }).steps, [], 'nothing to do is not an error');
});

test('route: flag off refuses the move', async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'ujw-e6-'));
  try {
    const { ops } = harness([false, false]);
    const call = routeCall(createElementsRoutes({ dataDir, catalogue: cat, flags: { isOn: () => false }, handles: () => ({}), ...ops }));
    assert.deepEqual(await call('POST', '/ui/api/elements/move-legacy', {}), { status: 404, j: { error: 'elements-off' } });
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});
