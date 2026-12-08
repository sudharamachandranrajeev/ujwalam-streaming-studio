// SPDX-License-Identifier: GPL-3.0-or-later
// Mouse editing on the preview (P5, D230) against a real host (libobs, headless, no devices, no outputs, no windows).
// preview.editSim (--test-hooks) runs the same editor calls the preview window procedure makes for a mouse press,
// move and release in a preview of the given client size, so the hit test, drag maths, snapping, the commit through
// layer_set_placement and the edit log are all checked without a window. Real mouse use on a screen is not tested here.
//   node --test app/host/tests/host-preview-edit.test.mjs   (needs the built host and the OBS runtime)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import path from 'node:path';
import { launchHost, stopHost } from '../lib/launch.mjs';
import { loadIntoHost } from '../lib/project.mjs';
import { REPO_ROOT } from '../lib/config.mjs';

const OUT = path.join(REPO_ROOT, 'out', 'host', 'tests');
let h;
let c;

// H 1280x720 shown in a 704x464 client: 32 lpx overscan margin on every side leaves 640x400 -> scale 0.5,
// letterbox 20 px top and bottom (view at x=32, y=52). Screen = canvas / 2 + (32, 52).
const VIEW = { canvas: 'H', width: 704, height: 464 };
const scr = (x, y) => ({ x: x / 2 + 32, y: y / 2 + 52 });
const sim = (steps) => c.call('preview.editSim', { ...VIEW, steps });
const at = (event, x, y, mods = {}) => ({ event, ...scr(x, y), ...mods });
const placement = async (id) => (await c.call('layers.list', { scene: 'main', canvas: 'H' })).layers.find((l) => l.id === id).placement;

const PROJECT = {
  version: 1, id: 'preview-edit', name: 'Preview edit', activeScene: 'main',
  canvases: [{ id: 'h', width: 1280, height: 720, fps: 30 }, { id: 'v', width: 720, height: 1280, fps: 30 }],
  devices: [], overlays: [], outputs: [],
  scenes: [{
    id: 'main', name: 'Main', layers: [ // bottom to top
      { id: 'bg', type: 'color', name: 'Bg', source: { color: '#202020' },
        placements: { h: { visible: true, x: 0, y: 0, width: 1280, height: 720 }, v: { visible: true, x: 0, y: 0, width: 720, height: 1280 } } },
      { id: 'box', type: 'color', name: 'Box', source: { color: '#00ff00' },
        placements: { h: { visible: true, x: 100, y: 100, width: 200, height: 100 }, v: { visible: true, x: 50, y: 50, width: 300, height: 300 } } },
      { id: 'turned', type: 'color', name: 'Turned', source: { color: '#0000ff' },
        placements: { h: { visible: true, x: 600, y: 300, width: 200, height: 100, rotation: 90 } } },
      { id: 'hidden', type: 'color', name: 'Hidden', source: { color: '#ff0000' },
        placements: { h: { visible: false, x: 0, y: 0, width: 1280, height: 720 } } }
    ]
  }],
  audio: { tracks: [{ id: 't1', name: 'Track 1' }], sources: [] }
};

before(async () => {
  mkdirSync(OUT, { recursive: true });
  h = await launchHost({ dataDir: mkdtempSync(path.join(OUT, 'pedit-')), extraArgs: ['--test-hooks', '--headless'], env: { UJWALAM_HEADLESS: '1' } });
  c = h.client;
});

after(async () => {
  if (!h) return;
  const r = await stopHost(h);
  assert.equal(r.code, 0, 'host exits 0');
});

test('flag off by default: no selection, no edit; test-format project: nothing to select', async () => {
  const st = await c.call('host.status');
  assert.equal(st.previewEditing, false, 'mouse editing starts off (flag preview-edit default false)');
  assert.equal(st.previewEditSeq, 0);
  assert.equal(st.previewSnap, false, 'snapping starts off (D335 F10: an option the user turns on)');
  assert.deepEqual(st.previewSelection, { seq: 0, seqs: { H: 0, V: 0 }, dragging: { H: false, V: false }, H: null, V: null });
  let r = await sim([at('down', 960, 540), at('move', 1000, 560), at('up', 1000, 560)]);
  assert.deepEqual(r.steps.map((s) => s.used), [false, false, false], 'every event ignored while off');
  assert.equal(r.seq, 0);
  await c.call('preview.setEditing', { enabled: true });
  r = await sim([at('down', 960, 540), at('up', 960, 540)]);
  assert.equal(r.steps[0].layer, null, 'the default test-format project has no project placements to edit');
});

test('click selects the topmost visible layer (rotation respected, hidden skipped); empty canvas clears', async () => {
  await loadIntoHost(c, PROJECT);
  await c.call('preview.setEditing', { enabled: true });
  await c.call('preview.setSnap', { enabled: true }); // the D272 snap tests below need it on
  let r = await sim([at('down', 200, 150), at('up', 200, 150)]);
  assert.deepEqual([r.view.x, r.view.y], [32, 52], '32 lpx overscan + letterbox as draw_cb draws it');
  assert.equal(r.steps[0].layer, 'box', 'box, not the hidden full-canvas layer above it');
  assert.equal(r.steps[0].mode, 'move');
  assert.equal(r.steps[1].mode, 'none');
  assert.equal(r.seq, 0, 'a click without a move is not an edit');
  // turned: 200x100 at (600,300) turned 90 degrees about its centre (700,350) covers x 650..750, y 250..450
  r = await sim([at('down', 700, 430), at('up', 700, 430)]);
  assert.equal(r.steps[0].layer, 'turned', 'inside the turned box (outside its unturned box)');
  const t = await placement('turned'); // its centre is 10 px from the canvas centre line: a click must not snap it
  assert.deepEqual({ x: t.x, y: t.y }, { x: 600, y: 300 }, 'a click never moves or snaps a layer');
  r = await sim([at('down', 780, 350), at('up', 780, 350)]);
  assert.equal(r.steps[0].layer, 'bg', 'inside the unturned box but outside the turned one');
  r = await c.call('preview.editSim', { ...VIEW, steps: [{ event: 'down', x: 352, y: 5 }, { event: 'up', x: 352, y: 5 }] });
  assert.equal(r.steps[0].layer, null, 'a click on the letterbox (no layer) clears the selection');
  assert.equal(r.steps[0].used, true);
});

test('drag moves, snaps to the canvas edge (Alt: no snap), commits once through setPlacement', async () => {
  const before = await placement('box');
  let r = await sim([at('down', 200, 150), at('move', 250, 175), at('move', 300, 200), at('up', 300, 200)]);
  assert.equal(r.steps[0].layer, 'box');
  assert.deepEqual(r.steps[2].placement, { x: 200, y: 150, width: 200, height: 100 }, 'live move while dragging');
  assert.equal(r.seq, 1, 'one edit for the whole gesture');
  const p = await placement('box');
  assert.deepEqual({ x: p.x, y: p.y, width: p.width, height: p.height }, { x: 200, y: 150, width: 200, height: 100 });
  assert.equal(p.rotation ?? 0, before.rotation ?? 0);
  const v = (await c.call('layers.list', { scene: 'main', canvas: 'V' })).layers.find((l) => l.id === 'box').placement;
  assert.deepEqual({ x: v.x, y: v.y }, { x: 50, y: 50 }, 'the V placement is untouched (placement is per canvas)');
  const e = await c.call('preview.edits', { since: 0 });
  assert.equal(e.seq, 1);
  assert.equal(e.truncated, false);
  assert.deepEqual(e.edits, [{ seq: 1, canvas: 'H', scene: 'main', layer: 'box', placement: { x: 200, y: 150, width: 200, height: 100 },
    before: { x: before.x, y: before.y, width: before.width, height: before.height } }], 'before = the rectangle when the press began (undo, D238)');
  assert.equal((await c.call('host.status')).previewEditSeq, 1);

  // left edge 200 -> 10 (within 8 screen px = 16 canvas px of 0): snaps to 0; with Alt it stays at 10
  r = await sim([at('down', 300, 200), at('move', 110, 200, { alt: true }), at('up', 110, 200, { alt: true })]);
  assert.equal((await placement('box')).x, 10, 'Alt: no snap');
  r = await sim([at('down', 110, 200), at('move', 100, 200), at('move', 102, 200), at('up', 102, 200)]);
  assert.equal((await placement('box')).x, 0, 'snapped to the left canvas edge');
  assert.equal(r.seq, 3);
  assert.deepEqual((await c.call('preview.edits', { since: 2 })).edits.map((x) => x.seq), [3]);
});

test('corner drag resizes with the aspect kept (Shift: free); the opposite corner stays put', async () => {
  // box is (0,150) 200x100; bottom-right corner at (200,250)
  let r = await sim([at('down', 200, 250), at('move', 300, 250), at('up', 300, 250)]);
  assert.equal(r.steps[0].mode, 'resize');
  let p = await placement('box');
  assert.deepEqual({ x: p.x, y: p.y, width: p.width, height: p.height }, { x: 0, y: 150, width: 300, height: 150 }, 'aspect 2:1 kept');
  r = await sim([at('down', 300, 300), at('move', 400, 300, { shift: true }), at('up', 400, 300, { shift: true })]);
  p = await placement('box');
  assert.deepEqual({ x: p.x, y: p.y, width: p.width, height: p.height }, { x: 0, y: 150, width: 400, height: 150 }, 'Shift: free');
  // top-left corner (0,150) dragged to (100,200): bottom-right (400,300) fixed, aspect 400:150 kept
  r = await sim([at('down', 0, 150), at('move', 100, 200, { alt: true }), at('up', 100, 200, { alt: true })]);
  p = await placement('box');
  assert.equal(p.x + p.width, 400, 'right edge fixed');
  assert.equal(p.y + p.height, 300, 'bottom edge fixed');
  assert.ok(Math.abs(p.width / p.height - 400 / 150) < 0.02, `aspect kept: ${p.width}x${p.height}`);
});

test('rotate handle turns the layer about its centre (Shift: 15 degree steps); the edit is the rotation alone (D255)', async () => {
  const b = await placement('box');
  const mx = b.x + b.width / 2, my = b.y + b.height / 2;
  const seq0 = (await c.call('host.status')).previewEditSeq;
  await sim([at('down', mx, my), at('up', mx, my)]); // select it
  // handle: 24 screen px = 48 canvas px above the top edge's middle; dragged to the right of the centre = +90
  let r = await sim([at('down', mx, b.y - 48), at('move', mx + 100, my - 2), at('move', mx + 100, my), at('up', mx + 100, my)]);
  assert.equal(r.steps[0].mode, 'rotate');
  let p = await placement('box');
  assert.equal(p.rotation, 90);
  assert.deepEqual({ x: p.x, y: p.y, width: p.width, height: p.height }, { x: b.x, y: b.y, width: b.width, height: b.height }, 'position and size stay');
  const e = (await c.call('preview.edits', { since: seq0 })).edits;
  assert.deepEqual(e.map((x) => [x.placement, x.before]), [[{ rotation: 90 }, { rotation: b.rotation ?? 0 }]], 'one edit, rotation only (undo restores it)');
  // the handle turned with the box: now right of the centre. Shift: about 50 degrees back lands on 45
  const a = (40 * Math.PI) / 180;
  r = await sim([at('down', mx + b.height / 2 + 48, my), at('move', mx + 100 * Math.sin(a), my - 100 * Math.cos(a), { shift: true }),
    at('up', mx + 100 * Math.sin(a), my - 100 * Math.cos(a), { shift: true })]);
  assert.equal(r.steps[0].mode, 'rotate');
  assert.equal((await placement('box')).rotation, 45, 'Shift: 15 degree steps');
  // back upright, so the later tests see an unturned box
  const hx = mx + 48 * Math.SQRT1_2 + (b.height / 2) * Math.SQRT1_2, hy = my - 48 * Math.SQRT1_2 - (b.height / 2) * Math.SQRT1_2;
  await sim([at('down', hx, hy), at('move', mx, my - 100, { shift: true }), at('up', mx, my - 100, { shift: true })]);
  assert.equal((await placement('box')).rotation, 0);
});

test('Alt + edge drag crops that side: the box edge follows, the scale stays, the opposite edge stays put (D256)', async () => {
  const L = (await c.call('layers.list', { scene: 'main', canvas: 'H' })).layers.find((l) => l.id === 'box');
  const b = L.placement;
  assert.ok(L.width > 0 && L.height > 0, `source size known: ${L.width}x${L.height}`);
  const k = L.width / b.width; // source px per canvas px (no crop yet)
  const seq0 = (await c.call('host.status')).previewEditSeq;
  const my = b.y + b.height / 2;
  await sim([at('down', b.x + b.width / 2, my), at('up', b.x + b.width / 2, my)]); // select it
  let r = await sim([at('down', b.x, my, { alt: true }), at('move', b.x + 40, my + 6, { alt: true }), at('up', b.x + 40, my + 6, { alt: true })]);
  assert.equal(r.steps[0].mode, 'crop');
  let p = await placement('box');
  const left = Math.round(40 * k);
  assert.deepEqual(p.crop, { left, top: 0, right: 0, bottom: 0 }, 'cut by the same share as the box edge moved');
  assert.equal(p.x + p.width, b.x + b.width, 'right edge stays put');
  assert.deepEqual([p.y, p.height], [b.y, b.height], 'a side crop leaves the height alone');
  assert.ok(Math.abs(p.x - (b.x + left / k)) <= 1, `left edge follows the cut: ${p.x}`);
  const e = (await c.call('preview.edits', { since: seq0 })).edits;
  assert.equal(e.length, 1);
  assert.deepEqual(e[0].before.crop, { left: 0, top: 0, right: 0, bottom: 0 }, 'undo puts the crop back');
  // dragged back out past the source edge: the crop stops at 0 and the box at the full picture
  r = await sim([at('down', p.x, my, { alt: true }), at('move', p.x - 200, my, { alt: true }), at('up', p.x - 200, my, { alt: true })]);
  p = await placement('box');
  assert.equal(p.crop.left, 0);
  assert.deepEqual([p.x, p.width], [b.x, b.width]);
  // without Alt the same press is the edge handle (resize that side, D330), not a crop
  r = await sim([at('down', p.x + 2, my), at('up', p.x + 2, my)]);
  assert.equal(r.steps[0].mode, 'resize');
  assert.deepEqual((await placement('box')).crop, { left: 0, top: 0, right: 0, bottom: 0 }, 'a click on the edge cuts nothing');
});

test('edge handle stretches that side alone (aspect free), snaps the moving edge, the opposite side stays put (D330)', async () => {
  await c.call('layers.setPlacement', { scene: 'main', canvas: 'H', layer: 'box',
    placement: { x: 300, y: 500, width: 200, height: 100, rotation: 0, crop: { left: 0, top: 0, right: 0, bottom: 0 } } });
  await sim([at('down', 400, 550), at('up', 400, 550)]); // select box
  const seq0 = (await c.call('host.status')).previewEditSeq;
  // hover cursors over the selected box (WM_SETCURSOR): corner, edges, inside, rotate handle, outside
  const hv = await sim([at('hover', 500, 600), at('hover', 300, 500), at('hover', 500, 550), at('hover', 400, 600),
    at('hover', 400, 550), at('hover', 400, 500 - 48), at('hover', 1000, 100)]);
  assert.deepEqual(hv.steps.map((s) => s.cursor), ['nwse', 'nwse', 'we', 'ns', 'move', 'rotate', 'arrow']);
  assert.equal(hv.seq, seq0, 'hovering changes nothing');
  // right edge (x 500) dragged 60 px right: width 260, height and left edge unchanged
  let r = await sim([at('down', 500, 550), at('move', 560, 552), at('up', 560, 552)]);
  assert.equal(r.steps[0].mode, 'resize');
  let p = await placement('box');
  assert.deepEqual([p.x, p.y, p.width, p.height], [300, 500, 260, 100], 'only the width changed');
  // bottom edge (y 600) dragged up 40 px: height 60, top stays
  r = await sim([at('down', 430, 600), at('move', 431, 560), at('up', 431, 560)]);
  p = await placement('box');
  assert.deepEqual([p.x, p.y, p.width, p.height], [300, 500, 260, 60], 'only the height changed');
  // left edge (x 300) dragged to x 6: snaps to the canvas edge (0); the right edge (560) stays
  r = await sim([at('down', 300, 530), at('move', 6, 530), at('up', 6, 530)]);
  assert.deepEqual(r.steps[1].snap, { x: 0, y: null }, 'guide line on the snapped edge');
  p = await placement('box');
  assert.deepEqual([p.x, p.width, p.height], [0, 560, 60], 'left edge snapped to 0, right edge fixed');
  // past the opposite edge: the box keeps at least 1 px
  r = await sim([at('down', 560, 530), at('move', -100, 530, { alt: true }), at('up', -100, 530, { alt: true })]);
  assert.equal(r.steps[0].mode, 'resize', 'Alt pressed after the press does not turn a resize into a crop');
  p = await placement('box');
  assert.deepEqual([p.x, p.width], [0, 1]);
  const e = (await c.call('preview.edits', { since: seq0 })).edits;
  assert.equal(e.length, 4, 'one edit per gesture');
  assert.deepEqual(e[0].before, { x: 300, y: 500, width: 200, height: 100 }, 'undo restores the rectangle');
});

test('lost capture puts the layer back; switching the flag off clears the selection and ignores the mouse', async () => {
  const before = await placement('box');
  const seq0 = (await c.call('host.status')).previewEditSeq;
  let r = await sim([at('down', before.x + 20, before.y + 20), at('move', before.x + 220, before.y + 120), { event: 'cancel' }]);
  assert.equal(r.seq, seq0, 'a cancelled drag is not an edit');
  const p = await placement('box');
  assert.deepEqual({ x: p.x, y: p.y }, { x: before.x, y: before.y }, 'back where the drag began');
  r = await sim([at('down', before.x + 20, before.y + 20)]);
  assert.equal(r.steps[0].mode, 'move');
  await c.call('preview.setEditing', { enabled: false });
  r = await sim([at('move', before.x + 200, before.y + 20), at('up', before.x + 200, before.y + 20)]);
  assert.deepEqual(r.steps.map((s) => [s.used, s.layer]), [[false, null], [false, null]], 'off mid-drag: nothing moves');
  assert.equal((await placement('box')).x, before.x);
  assert.equal((await c.call('host.status')).previewEditing, false);
});

test('moves and resizes snap to other layers\' edges and centres too (Alt: no snap); the guide shows while dragging (D272)', async () => {
  await c.call('preview.setEditing', { enabled: true });
  const put = (pl) => c.call('layers.setPlacement', { scene: 'main', canvas: 'H', layer: 'box',
    placement: { width: 200, height: 100, rotation: 0, crop: { left: 0, top: 0, right: 0, bottom: 0 }, ...pl } });
  // turned covers x 650..750 (centre 700), y 250..450: its guides; bg covers the canvas (same as the canvas guides)
  await put({ x: 300, y: 500 });
  await sim([at('down', 400, 550), at('up', 400, 550)]); // select box
  // bottom-right corner (500,600) to x 695 (Shift: free): 5 px from turned's centre line 700
  let r = await sim([at('down', 500, 600), at('move', 695, 600, { shift: true }), at('up', 695, 600, { shift: true })]);
  assert.equal(r.steps[0].mode, 'resize');
  assert.deepEqual(r.steps[1].snap, { x: 700, y: null }, 'guide line on the turned layer\'s centre while dragging');
  assert.equal(r.steps[2].snap, undefined, 'no guide after the release');
  let p = await placement('box');
  assert.deepEqual([p.x, p.width, p.height], [300, 400, 100], 'right edge snapped to the other layer\'s centre');

  await put({ x: 300, y: 500 });
  // drag by +457: left edge 757, 7 px right of turned's right edge 750
  r = await sim([at('down', 400, 550), at('move', 857, 550), at('up', 857, 550)]);
  assert.deepEqual(r.steps[1].snap, { x: 750, y: null });
  assert.equal((await placement('box')).x, 750, 'left edge snapped against the other layer\'s right edge');
  await put({ x: 300, y: 500 });
  await sim([at('down', 400, 550), at('move', 857, 550, { alt: true }), at('up', 857, 550, { alt: true })]);
  assert.equal((await placement('box')).x, 757, 'Alt: no snap');
});

// ---- D335 (user report 2026-11-10, F8-F10) ----
const putBox = (pl) => c.call('layers.setPlacement', { scene: 'main', canvas: 'H', layer: 'box',
  placement: { width: 200, height: 100, rotation: 0, crop: { left: 0, top: 0, right: 0, bottom: 0 }, ...pl } });

test('F8: the layer selected in the list (preview.select) moves even under a topmost layer; a press outside it re-selects the topmost', async () => {
  await c.call('preview.setEditing', { enabled: true });
  // box (600,300) 200x100 lies under turned (covers x 650..750, y 250..450): (700,350) is inside both, turned on top
  await putBox({ x: 600, y: 300 });
  assert.equal((await c.call('preview.select', { canvas: 'H', layer: null })).layer, null, 'start with nothing selected');
  const s0 = (await c.call('host.status')).previewSelection.seq;
  let r = await sim([at('down', 700, 350), at('up', 700, 350)]);
  assert.equal(r.steps[0].layer, 'turned', 'nothing selected yet: the topmost layer is picked');
  assert.equal((await c.call('host.status')).previewSelection.seq, s0 + 1, 'a click that picks a layer moves the seq');
  const sel = await c.call('preview.select', { canvas: 'H', layer: 'box' });
  assert.equal(sel.layer, 'box');
  let st = await c.call('host.status');
  assert.deepEqual(st.previewSelection.H, { scene: 'main', layer: 'box' });
  assert.equal(st.previewSelection.seq, s0 + 1, 'a selection the studio sent does not move the seq (no echo)');
  const turned0 = await placement('turned');
  const seq0 = st.previewEditSeq;
  r = await sim([at('down', 700, 350), at('move', 740, 360), at('up', 740, 360)]);
  assert.equal(r.steps[0].layer, 'box', 'the press inside the selected layer acts on it, not on the layer above');
  assert.equal(r.steps[0].mode, 'move');
  const b = await placement('box');
  assert.deepEqual([b.x, b.y], [640, 310], 'the selected layer moved');
  assert.deepEqual(await placement('turned'), turned0, 'the topmost layer stayed put');
  assert.equal(r.seq, seq0 + 1, 'one edit');
  // a press inside turned but outside box (box now y 310..410): the topmost there (turned) is selected
  r = await sim([at('down', 700, 440), at('up', 700, 440)]);
  assert.equal(r.steps[0].layer, 'turned');
  st = await c.call('host.status');
  assert.deepEqual(st.previewSelection.H, { scene: 'main', layer: 'turned' });
  assert.equal(st.previewSelection.seq, s0 + 2, 'the studio list follows this click');
  // the selected layer's handles win too: with box selected again, a press on its bottom-right corner (840,410), which
  // lies over bg, resizes box instead of selecting bg.
  await c.call('preview.select', { canvas: 'H', layer: 'box' });
  r = await sim([at('down', 840, 410), at('up', 840, 410)]);
  assert.deepEqual([r.steps[0].layer, r.steps[0].mode], ['box', 'resize']);
});

test('F8: preview.select is checked: hidden, unknown, wrong canvas, editing off; null clears', async () => {
  await assert.rejects(c.call('preview.select', { canvas: 'H', layer: 'hidden' }), /not a visible layer/, 'hidden layer');
  await assert.rejects(c.call('preview.select', { canvas: 'H', layer: 'nope' }), /not a visible layer/);
  await assert.rejects(c.call('preview.select', { canvas: 'V', layer: 'turned' }), /not a visible layer/, 'turned has no V placement');
  await assert.rejects(c.call('preview.select', { canvas: 'X', layer: 'box' }));
  await assert.rejects(c.call('preview.select', {}));
  const v = await c.call('preview.select', { canvas: 'V', layer: 'box' });
  assert.equal(v.layer, 'box', 'per canvas');
  const n = await c.call('preview.select', { canvas: 'V', layer: null });
  assert.equal(n.layer, null, 'null clears');
  await c.call('preview.setEditing', { enabled: false });
  await assert.rejects(c.call('preview.select', { canvas: 'H', layer: 'box' }), /editing is off/);
  assert.deepEqual((await c.call('host.status')).previewSelection.H, null, 'off: no selection');
  await c.call('preview.setEditing', { enabled: true });
});

test('F8 (Codex review): the selection seq is per canvas; a held press shows as dragging and refuses preview.select', async () => {
  await c.call('preview.select', { canvas: 'V', layer: null });
  let st = (await c.call('host.status')).previewSelection;
  const { H: h0, V: v0 } = st.seqs;
  // a click on the V preview (its centre: bg) picks a layer on V only: H's seq stays, so H's list does not follow
  const vsim = (steps) => c.call('preview.editSim', { canvas: 'V', width: 640, height: 400, steps });
  await vsim([{ event: 'down', x: 320, y: 200 }, { event: 'up', x: 320, y: 200 }]);
  st = (await c.call('host.status')).previewSelection;
  assert.deepEqual(st.V, { scene: 'main', layer: 'bg' });
  assert.deepEqual([st.seqs.H, st.seqs.V], [h0, v0 + 1], 'only V moved');
  assert.deepEqual(st.dragging, { H: false, V: false });
  // a press held on H: dragging.H, and the studio's preview.select on H is refused until the release
  await putBox({ x: 600, y: 300 });
  await c.call('preview.select', { canvas: 'H', layer: 'box' });
  await sim([at('down', 650, 320)]);
  st = (await c.call('host.status')).previewSelection;
  assert.deepEqual(st.dragging, { H: true, V: false });
  await assert.rejects(c.call('preview.select', { canvas: 'H', layer: 'turned' }), /drag is running/);
  await sim([at('up', 650, 320)]);
  st = (await c.call('host.status')).previewSelection;
  assert.equal(st.dragging.H, false, 'released');
  assert.equal((await c.call('preview.select', { canvas: 'H', layer: 'turned' })).layer, 'turned', 'the retry after the release is taken');
});

test('F10: snap off = the layer goes exactly where it is dropped (Alt does nothing special); on = D272 snapping', async () => {
  await putBox({ x: 300, y: 500 });
  await c.call('preview.select', { canvas: 'H', layer: 'box' });
  await c.call('preview.setSnap', { enabled: false });
  assert.equal((await c.call('host.status')).previewSnap, false);
  // left edge 300 -> 10 (within 16 canvas px of the canvas edge): stays at 10
  let r = await sim([at('down', 400, 550), at('move', 110, 550), at('up', 110, 550)]);
  assert.equal(r.steps[1].snap, undefined, 'no guide line');
  assert.equal((await placement('box')).x, 10, 'snap off: no snap');
  // an edge resize near another layer's centre line (turned, x 700): no snap either
  await putBox({ x: 300, y: 500 });
  r = await sim([at('down', 500, 550), at('move', 695, 550), at('up', 695, 550)]);
  assert.equal(r.steps[0].mode, 'resize');
  assert.equal((await placement('box')).width, 395, 'snap off: the edge stays where it was dropped');
  await c.call('preview.setSnap', { enabled: true });
  await putBox({ x: 300, y: 500 });
  r = await sim([at('down', 400, 550), at('move', 110, 550), at('up', 110, 550)]);
  assert.equal((await placement('box')).x, 0, 'snap on: snapped to the canvas edge');
  await putBox({ x: 300, y: 500 });
  await sim([at('down', 400, 550), at('move', 110, 550, { alt: true }), at('up', 110, 550, { alt: true })]);
  assert.equal((await placement('box')).x, 10, 'snap on + Alt: no snap');
  await assert.rejects(c.call('preview.setSnap', {}));
});

test('F9: a drag applies to libobs at most once per interval with the newest point; the release applies the final rectangle as one edit', async (t) => {
  await putBox({ x: 300, y: 500 });
  await c.call('preview.select', { canvas: 'H', layer: 'box' });
  const moves = (n, x0) => Array.from({ length: n }, (_, i) => at('move', x0 + i + 1, 550));
  // 1 s interval: the first move past the 3 px drag threshold (6 canvas px here) goes out at once, the rest wait;
  // libobs still has that first point after the call
  let r = await c.call('preview.editSim', { ...VIEW, applyEveryMs: 1000, steps: [at('down', 400, 550), ...moves(20, 400)] });
  assert.equal(r.applies, 1, 'one apply for 20 moves');
  assert.deepEqual(r.steps.at(-1).placement, { x: 320, y: 500, width: 200, height: 100 }, 'the drawn selection follows every move');
  assert.equal((await placement('box')).x, 306, 'libobs: the first point only, so far');
  r = await c.call('preview.editSim', { ...VIEW, applyEveryMs: 1000, steps: [{ event: 'flush' }] });
  assert.equal(r.applies, 0, 'the drag timer waits for the interval');
  r = await c.call('preview.editSim', { ...VIEW, applyEveryMs: 0, steps: [{ event: 'flush' }] });
  assert.equal(r.applies, 1, 'the drag timer sends the waiting point once the interval passed');
  assert.equal((await placement('box')).x, 320);
  const seq0 = (await c.call('host.status')).previewEditSeq;
  r = await c.call('preview.editSim', { ...VIEW, applyEveryMs: 1000, steps: [...moves(10, 420), at('up', 430, 550)] });
  assert.equal(r.applies, 1, 'only the release applies inside the interval');
  assert.equal((await placement('box')).x, 330, 'the final rectangle');
  const e = (await c.call('preview.edits', { since: seq0 })).edits;
  assert.equal(e.length, 1, 'exactly one edit for the gesture');
  assert.deepEqual(e[0].placement, { x: 330, y: 500, width: 200, height: 100 });
  assert.deepEqual(e[0].before, { x: 300, y: 500, width: 200, height: 100 });
  // a cancelled coalesced drag puts back what libobs got
  await sim([at('down', 430, 550), at('move', 480, 560), at('move', 500, 570), { event: 'cancel' }]);
  assert.equal((await placement('box')).x, 330, 'cancel: back where the drag began');

  // Timing (evidence numbers, host side, headless): 200 moves applied each time (before D335) and coalesced (16 ms)
  const run = async (ms) => {
    await putBox({ x: 300, y: 500 });
    await c.call('preview.select', { canvas: 'H', layer: 'box' });
    const out = await c.call('preview.editSim', { ...VIEW, applyEveryMs: ms, steps: [at('down', 400, 550), ...moves(200, 400).map((s, i) => ({ ...s, y: scr(0, 550 + (i % 7)).y })), at('up', 600, 556)] });
    return { applies: out.applies, elapsedMs: Math.round(out.elapsedMs * 10) / 10, x: (await placement('box')).x };
  };
  const every = await run(0), coalesced = await run(16);
  t.diagnostic(`F9 timing: apply on every move: ${JSON.stringify(every)}; coalesced 16 ms: ${JSON.stringify(coalesced)}`);
  assert.ok(every.applies >= 190, `before: one apply per move past the drag threshold (${every.applies})`);
  assert.ok(coalesced.applies < every.applies, `coalesced: fewer applies (${coalesced.applies})`);
  assert.equal(coalesced.x, every.x, 'same final position');
});

test('F9: handle sizes follow the window DPI (100 / 125 / 150 %)', async () => {
  await putBox({ x: 300, y: 500 });
  // 7 client px right of and below the bottom-right corner (500,600): 9.9 client px away (~9.9 lpx at 96 dpi -> misses
  // 8 lpx handle; 9.9 / 1.25 = 7.92 lpx <= 8 at 120 dpi -> hits; 9.9 / 1.5 = 6.6 lpx <= 8 at 144 dpi -> hits).
  const press = async (dpi) => {
    await c.call('preview.select', { canvas: 'H', layer: 'box' });
    const v = (await c.call('preview.editSim', { ...VIEW, dpi, steps: [] })).view;
    const px = v.x + (500 / 1280) * v.width + 7, py = v.y + (600 / 720) * v.height + 7;
    const r = await c.call('preview.editSim', { ...VIEW, dpi, steps: [{ event: 'down', x: px, y: py }, { event: 'up', x: px, y: py }] });
    return [r.steps[0].layer, r.steps[0].mode];
  };
  assert.deepEqual(await press(96), ['bg', 'move'], '100 %: outside the handle');
  assert.deepEqual(await press(120), ['box', 'resize'], '125 %: the corner handle');
  assert.deepEqual(await press(144), ['box', 'resize'], '150 %: the corner handle');
  const v144 = (await c.call('preview.editSim', { ...VIEW, dpi: 144, steps: [] })).view;
  const hx = v144.x + (500 / 1280) * v144.width + 7, hy = v144.y + (600 / 720) * v144.height + 7;
  const hv = await c.call('preview.editSim', { ...VIEW, dpi: 144, steps: [{ event: 'hover', x: hx, y: hy }] });
  assert.equal(hv.steps[0].cursor, 'nwse', 'the hover cursor uses the same size');
  await assert.rejects(c.call('preview.editSim', { ...VIEW, dpi: 20, steps: [] }));
});

test('Phase 3: overscan keeps full-canvas corner, edge and rotate handles inside the viewport', async () => {
  await c.call('preview.setEditing', { enabled: true });
  await c.call('layers.setPlacement', { scene: 'main', canvas: 'H', layer: 'bg',
    placement: { x: 0, y: 0, width: 1280, height: 720, rotation: 0 } });
  await c.call('preview.select', { canvas: 'H', layer: 'bg' });
  // Rotate handle sits 24 lpx above top edge center (x=640, y=-48 canvas -> screen (352, 28) inside 704x464).
  const rotPt = scr(640, -48);
  assert.ok(rotPt.y >= 4 && rotPt.x >= 4 && rotPt.x <= VIEW.width && rotPt.y <= VIEW.height,
    `rotate handle inside viewport: ${JSON.stringify(rotPt)}`);
  const hv = await sim([at('hover', 0, 0), at('hover', 1280, 720), at('hover', 640, -48)]);
  assert.deepEqual(hv.steps.map((s) => s.cursor), ['nwse', 'nwse', 'rotate']);
  const r = await sim([at('down', 640, -48), at('move', 740, 360), at('up', 740, 360)]);
  assert.equal(r.steps[0].mode, 'rotate', 'full-canvas rotate handle is clickable');
  assert.equal((await placement('bg')).rotation, 90);
  await c.call('layers.setPlacement', { scene: 'main', canvas: 'H', layer: 'bg', placement: { rotation: 0 } });
});

test('Phase 3: Editor::down preserves selection when non-blocking preview_items returns busy', async () => {
  await c.call('preview.setEditing', { enabled: true });
  await putBox({ x: 300, y: 200 });
  await c.call('preview.select', { canvas: 'H', layer: 'box' });
  const beforeSeq = (await c.call('host.status')).previewSelection.seq;
  // Click empty top-left overscan with busy: true (runs down on the preview UI thread while busy is simulated).
  const r = await c.call('preview.editSim', { ...VIEW, steps: [{ event: 'down', x: 5, y: 5, busy: true }] });
  assert.equal(r.steps[0].used, false, 'busy press is ignored');
  assert.equal(r.steps[0].layer, 'box', 'existing selection stays intact');
  const st = await c.call('host.status');
  assert.equal(st.previewSelection.H?.layer, 'box');
  assert.equal(st.previewSelection.seq, beforeSeq, 'selection seq did not advance');
});

test('Phase 3: aspect-locked corner drag smoothly shrinks inward in all directions', async () => {
  await c.call('preview.setEditing', { enabled: true });
  await putBox({ x: 100, y: 100, width: 400, height: 200 });
  await c.call('preview.select', { canvas: 'H', layer: 'box' });
  // Dragging bottom-right corner inward horizontally only (500,300 -> 300,300) must shrink (formerly stalled at 400x200).
  await sim([at('down', 500, 300), at('move', 300, 300, { alt: true }), at('up', 300, 300, { alt: true })]);
  let p = await placement('box');
  assert.deepEqual([p.x, p.y, p.width, p.height], [100, 100, 200, 100], 'horizontal inward corner shrink');
  // Dragging bottom-right corner inward vertically only (300,200 -> 300,150) must shrink too.
  await sim([at('down', 300, 200), at('move', 300, 150, { alt: true }), at('up', 300, 150, { alt: true })]);
  p = await placement('box');
  assert.deepEqual([p.x, p.y, p.width, p.height], [100, 100, 100, 50], 'vertical inward corner shrink');
  // Top-left corner dragged far past bottom-right clamps cleanly above 1 px with opposite corner anchored.
  await sim([at('down', 100, 100), at('move', 500, 500, { alt: true }), at('up', 500, 500, { alt: true })]);
  p = await placement('box');
  assert.ok(p.width >= 1 && p.height >= 1, `clamped above minimum size: ${p.width}x${p.height}`);
  assert.ok(Math.abs(p.x + p.width - 200) < 0.01 && Math.abs(p.y + p.height - 150) < 0.01, 'opposite corner stays put');
});

test('Phase 3: locked layers are skipped in preview_items and preview.select (JSON and live toggle)', async () => {
  const lockedDoc = structuredClone(PROJECT);
  lockedDoc.scenes[0].layers[1].locked = true; // box locked in project JSON
  await loadIntoHost(c, lockedDoc);
  await c.call('preview.setEditing', { enabled: true });
  let list = await c.call('layers.list', { scene: 'main', canvas: 'H' });
  assert.equal(list.layers.find((l) => l.id === 'box').locked, true);
  assert.equal(list.layers.find((l) => l.id === 'bg').locked, false);
  await assert.rejects(c.call('preview.select', { canvas: 'H', layer: 'box' }), /not a visible layer/, 'locked layer refused by preview.select');
  let r = await sim([at('down', 150, 150), at('up', 150, 150)]);
  assert.equal(r.steps[0].layer, 'bg', 'click passes through locked box to bg');
  // Unlocking restores selection and preview mouse editing.
  await c.call('layers.setLocked', { scene: 'main', canvas: 'H', layer: 'box', locked: false });
  assert.equal((await c.call('preview.select', { canvas: 'H', layer: 'box' })).layer, 'box');
  // Re-locking clears the active preview selection and passes clicks through again.
  await c.call('layers.setLocked', { scene: 'main', canvas: 'H', layer: 'box', locked: true });
  assert.equal((await c.call('host.status')).previewSelection.H, null, 'locking cleared selection box');
  r = await sim([at('down', 150, 150), at('up', 150, 150)]);
  assert.equal(r.steps[0].layer, 'bg', 're-locked box skipped by preview click');
  await c.call('layers.setLocked', { scene: 'main', canvas: 'H', layer: 'box', locked: false });
});

// Host crash 2026-11-10 and 2026-11-11: with a layer selected in an open preview, an effect switched on (a shadow on a
// capture card) crashed the host in d3d11 device_draw. The selection box was drawn with gs_render_start(true), whose
// vertex buffer libobs destroys right after the draw while d3d11 keeps it loaded; the next draw without a buffer of its
// own read freed memory (logged first as "This vertex shader requires a point buffer"). The preview here is embedded in
// a hidden test window: libobs draws it and the selection box, nothing is shown.
test('crash 2026-11-11: effects switched on and off while the selection box is drawn: no stale vertex buffer, host stays up', async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  await c.call('preview.setEditing', { enabled: true });
  await putBox({ x: 300, y: 200 });
  const { parent } = await c.call('preview.testParent', { action: 'create' });
  try {
    await c.call('preview.open', { canvas: 'H', parent, x: 0, y: 0, width: 640, height: 360 });
    await c.call('preview.select', { canvas: 'H', layer: 'box' });
    const draws = async () => (await c.call('preview.list')).previews.find((p) => p.canvas === 'H').selectionDraws;
    const first = await draws();
    const shadow = { type: 'shadow', color: '#000000', opacity: 0.8, size: 12, distance: 10, angle: 135 };
    const blur = { type: 'blur', strength: 8 };
    for (const effects of [[shadow], [], [blur, shadow], [shadow], []]) {
      await c.call('layers.setEffects', { scene: 'main', layer: 'box', effects });
      await sleep(400);
    }
    await sleep(500);
    assert.ok((await draws()) > first + 10, 'the selection box was drawn while the effects changed');
    // Idle load (2026-11-18): a preview that cannot be seen stops drawing, except a headless embedded one (this test).
    assert.equal((await c.call('preview.list')).previews.find((p) => p.canvas === 'H').drawing, true);
    assert.equal(h.child.exitCode, null, 'the host is still running');
    assert.ok(await c.call('host.status'));
    assert.doesNotMatch(h.log.join(''), /requires a point buffer/, 'no draw ran with a destroyed vertex buffer');
  } finally {
    await c.call('preview.close', { canvas: 'H' }).catch(() => {});
    await c.call('preview.testParent', { action: 'destroy' }).catch(() => {});
  }
});

test('bad input is refused', async () => {
  await assert.rejects(c.call('preview.editSim', { ...VIEW, steps: [{ event: 'jump' }] }));
  await assert.rejects(c.call('preview.editSim', { canvas: 'X', width: 640, height: 400, steps: [] }));
  await assert.rejects(c.call('preview.setEditing', {}));
});

// Stand-alone preview placement (D316, pplace::fit_in through preview.placeSim; no window): the whole window stays inside
// the chosen display's work area. Work area 1920x1040 at 0,0 (a 1080p screen with a 40 px taskbar at the bottom).
test('placement (D316): the whole window is kept inside the work area, shrunk if larger', async () => {
  const work = { x: 0, y: 0, w: 1920, h: 1040 };
  const place = (want, w = work) => c.call('preview.placeSim', { work: w, want });
  // inside: unchanged
  assert.deepEqual(await place({ x: 100, y: 100, w: 976, h: 579 }), { x: 100, y: 100, w: 976, h: 579 });
  // near the right edge: moved left until the right edge fits
  assert.deepEqual(await place({ x: 1800, y: 100, w: 976, h: 579 }), { x: 944, y: 100, w: 976, h: 579 });
  // top-left on the taskbar: moved up until the bottom edge is above it
  assert.deepEqual(await place({ x: 100, y: 1050, w: 976, h: 579 }), { x: 100, y: 461, w: 976, h: 579 });
  // left of / above the work area: moved in
  assert.deepEqual(await place({ x: -500, y: -20, w: 400, h: 300 }), { x: 0, y: 0, w: 400, h: 300 });
  // larger than the work area: shrunk with the aspect kept (4000x2000 -> 1920x960), then placed inside
  assert.deepEqual(await place({ x: 50, y: 50, w: 4000, h: 2000 }), { x: 0, y: 50, w: 1920, h: 960 });
  // a second display to the left (negative coordinates)
  assert.deepEqual(await place({ x: -100, y: 900, w: 600, h: 400 }, { x: -1280, y: 0, w: 1280, h: 984 }), { x: -600, y: 584, w: 600, h: 400 });
});

test('preview.placeSim needs its parameters', async () => {
  await assert.rejects(c.call('preview.placeSim', { work: { x: 0, y: 0, w: 10, h: 10 } }));
  await assert.rejects(c.call('preview.placeSim', { work: { x: 0, y: 0, w: 10 }, want: { x: 0, y: 0, w: 1, h: 1 } }));
});

test('Element Edit Mode: parameter validation on preview.setElementBoxes', async () => {
  await assert.rejects(c.call('preview.setElementBoxes', { canvas: 'X', active: true, boxes: [] }));
  await assert.rejects(c.call('preview.setElementBoxes', { canvas: 'H', active: true }));
  await assert.rejects(c.call('preview.setElementBoxes', { canvas: 'H', active: true, boxes: [{ id: '', x: 0, y: 0, width: 10, height: 10 }] }));
  await assert.rejects(c.call('preview.setElementBoxes', { canvas: 'H', active: true, boxes: [
    { id: 'el-dup1', x: 0, y: 0, width: 10, height: 10 },
    { id: 'el-dup1', x: 20, y: 20, width: 10, height: 10 },
  ] }));
  await assert.rejects(c.call('preview.setElementBoxes', { canvas: 'H', active: true, boxes: [{ id: 'el-bad1', x: 0, y: 0, width: 0, height: 10 }] }));
  await assert.rejects(c.call('preview.setElementBoxes', { canvas: 'H', active: false, extra: true }));
  const off = await c.call('preview.setElementBoxes', { canvas: 'H', active: false, boxes: [] });
  assert.equal(off.active, false);
});

test('Element Edit Mode: selects/drags/resizes element boxes only, emits kind "element" edits, never moves layers underneath', async () => {
  await loadIntoHost(c, PROJECT);
  await c.call('preview.setEditing', { enabled: true });
  await c.call('preview.setSnap', { enabled: true });
  await c.call('preview.select', { canvas: 'H', layer: 'bg' });
  const bgBefore = await placement('bg');
  const boxBefore = await placement('box');
  let seq0 = (await c.call('host.status')).previewEditSeq;

  const setRes = await c.call('preview.setElementBoxes', {
    canvas: 'H',
    active: true,
    selected: null,
    boxes: [
      { id: 'el-cta1', x: 100, y: 100, width: 200, height: 100 },
      { id: 'el-badge', x: 600, y: 400, width: 120, height: 80 },
    ],
  });
  assert.equal(setRes.kind, 'element');
  assert.equal(setRes.elementMode, true);
  assert.equal(setRes.elementId, null);
  assert.equal(setRes.count, 2);

  // Clicking and dragging empty space over full-canvas bg NEVER selects or moves bg.
  let r = await sim([at('down', 900, 500), at('move', 950, 550), at('up', 950, 550)]);
  assert.equal(r.steps[0].used, true);
  assert.equal(r.steps[0].layer, null);
  assert.equal(r.steps[0].elementMode, true);
  assert.equal(r.steps[0].elementId, null);
  assert.equal(r.steps[0].mode, undefined);
  assert.equal(r.seq, seq0, 'dragging empty space in Element Edit Mode commits no edit');
  assert.deepEqual(await placement('bg'), bgBefore, 'bg underneath never moved');

  // Hover before selection: empty space (over bg) shows arrow, unselected element shows move cursor.
  const preHover = await sim([at('hover', 900, 500), at('hover', 200, 150), at('hover', 300, 200)]);
  assert.deepEqual(preHover.steps.map((s) => s.cursor), ['arrow', 'move', 'move']);
  const selSeqBefore = (await c.call('host.status')).previewSelection.seqs.H;
  r = await sim([at('down', 200, 150), at('up', 200, 150)]);
  assert.equal(r.steps[0].layer, null, 'underlying OBS box layer is NOT reported/selected');
  assert.equal(r.steps[0].mode, 'move');
  let st = await c.call('host.status');
  assert.deepEqual(st.previewSelection.H, { kind: 'element', elementId: 'el-cta1' });
  assert.equal(st.previewSelection.seqs.H, selSeqBefore + 1);

  // Hover over selected element box: corners -> nwse/nesw, interior/edge -> move, above top -> arrow (no rotate or edge resize).
  const hv = await sim([at('hover', 300, 200), at('hover', 300, 100), at('hover', 300, 150), at('hover', 200, 52)]);
  assert.deepEqual(hv.steps.map((s) => s.cursor), ['nwse', 'nesw', 'move', 'arrow']);

  // Dragging el-cta1 moves it and emits kind: "element" in preview.edits without moving OBS box/bg layers.
  r = await sim([at('down', 200, 150), at('move', 340, 210, { alt: true }), at('up', 340, 210, { alt: true })]);
  assert.deepEqual(r.steps[2].placement, { x: 240, y: 160, width: 200, height: 100 });
  assert.equal(r.seq, seq0 + 1);
  let edits = (await c.call('preview.edits', { since: seq0 })).edits;
  assert.deepEqual(edits, [{
    seq: seq0 + 1,
    kind: 'element',
    elementId: 'el-cta1',
    canvas: 'H',
    placement: { x: 240, y: 160, width: 200, height: 100 },
    before: { x: 100, y: 100, width: 200, height: 100 },
  }]);
  assert.deepEqual(await placement('box'), boxBefore, 'OBS layer underneath overlapping element untouched');
  assert.deepEqual(await placement('bg'), bgBefore, 'OBS bg layer underneath untouched');

  // Corner resize: smooth inward shrink (horizontal-only move) preserves 2:1 aspect, then outward scale, then min clamp.
  seq0 = r.seq;
  r = await sim([at('down', 440, 260), at('move', 340, 260, { alt: true }), at('up', 340, 260, { alt: true })]);
  assert.equal(r.steps[0].mode, 'resize');
  assert.deepEqual(r.steps[2].placement, { x: 240, y: 160, width: 100, height: 50 });
  r = await sim([at('down', 340, 210), at('move', 540, 260, { alt: true }), at('up', 540, 260, { alt: true })]);
  assert.deepEqual(r.steps[2].placement, { x: 240, y: 160, width: 300, height: 150 });
  // Dragging top-left corner far past opposite corner (540,310) clamps cleanly without inverting.
  r = await sim([at('down', 240, 160), at('move', 700, 700, { alt: true }), at('up', 700, 700, { alt: true })]);
  const clamped = r.steps[2].placement;
  assert.ok(clamped.width >= 8 && clamped.height >= 4, `clamped proportionally: ${JSON.stringify(clamped)}`);
  assert.equal(clamped.x + clamped.width, 540, 'opposite right edge fixed');
  assert.equal(clamped.y + clamped.height, 310, 'opposite bottom edge fixed');
  edits = (await c.call('preview.edits', { since: seq0 })).edits;
  assert.equal(edits.length, 3);
  assert.ok(edits.every((e) => e.kind === 'element' && e.elementId === 'el-cta1' && e.canvas === 'H'));
  assert.deepEqual(await placement('box'), boxBefore);
  assert.deepEqual(await placement('bg'), bgBefore);

  // Turning Element Edit Mode off restores normal OBS layer picking.
  await c.call('preview.setElementBoxes', { canvas: 'H', active: false, boxes: [] });
  r = await sim([at('down', 900, 500), at('up', 900, 500)]);
  assert.equal(r.steps[0].layer, 'bg', 'normal OBS layer picking restored when Element Edit Mode is off');
});

test('Element Edit Mode diagnostics (2026-12-08): one log line per press, release and mode change, none per move; a clear keeps the mode', async () => {
  await loadIntoHost(c, PROJECT);
  await c.call('preview.setEditing', { enabled: true });
  await c.call('preview.setSnap', { enabled: false });
  const boxes = [{ id: 'el-log1', x: 100, y: 100, width: 200, height: 100 }, { id: 'el-log2', x: 100, y: 100, width: 200, height: 100 }];
  await c.call('preview.setElementBoxes', { canvas: 'H', active: false, boxes: [] });
  // the earlier tests pressed far more than 40 times in this host: wait out the 10 s log window so none of ours is left out
  await new Promise((r) => setTimeout(r, 10_500));
  const mark = (await c.call('log.tail', { lines: 1 })).total;
  const newLines = async () => {
    const t = await c.call('log.tail', { lines: 1000 });
    return t.lines.slice(Math.max(0, t.lines.length - (t.total - mark))).filter((l) => l.includes('preview: ') && !l.includes('left out'));
  };
  await c.call('preview.setElementBoxes', { canvas: 'H', active: true, boxes });
  await c.call('preview.setElementBoxes', { canvas: 'H', active: true, boxes }); // the same boxes again: not logged
  // the studio's clear (what a click on the Elements layer sends now) never leaves Element Edit Mode
  await c.call('preview.select', { canvas: 'H', layer: null });
  assert.equal((await c.call('host.status')).previewSelection.H?.kind, 'element', 'still in Element Edit Mode after a clear');
  // a drag on the top box (el-log2, painted last), five moves, a release; then a press on empty canvas over box and bg
  await sim([at('down', 150, 150), at('move', 160, 160), at('move', 170, 170), at('move', 180, 180), at('move', 190, 190), at('move', 200, 200), at('up', 200, 200)]);
  await sim([at('down', 1200, 650), at('up', 1200, 650)]);
  await c.call('preview.setElementBoxes', { canvas: 'H', active: false, boxes: [] });
  const lines = await newLines();
  const want = [
    /preview: element edit mode H: on, 2 box\(es\)$/,
    /preview: press H at 150,150: element mode on \(2 box\(es\)\), hit element el-log2 box 100,100 200x100 \(move\)$/,
    /preview: release H: element el-log2 box 150,150 200x100 \(move\), edit seq \d+ queued for the studio \(preview\.edits\)$/,
    /preview: press H at 1200,650: element mode on \(2 box\(es\)\), missed every element box; under the cursor: layer bg \(not moved\)$/,
    /preview: element edit mode H: off$/,
  ];
  // the press on empty canvas clears the selection, so its release has no drag and logs nothing; the moves log nothing
  assert.equal(lines.length, want.length, `one line per press, release and mode change: ${JSON.stringify(lines)}`);
  for (const [i, re] of want.entries()) assert.match(lines[i], re, JSON.stringify(lines));
});

test('Track B: small-layer center stays grabbable for Move while corners still Resize', async () => {
  await loadIntoHost(c, PROJECT);
  await c.call('preview.setEditing', { enabled: true });
  await c.call('preview.setSnap', { enabled: false });
  // At 704x464 over 1280x720, scale is 0.5 -> tol is 16 canvas px (2.5 * tol = 40). For 20x20, ctol shrinks to 5.
  await c.call('layers.setPlacement', { scene: 'main', canvas: 'H', layer: 'box',
    placement: { x: 300, y: 300, width: 20, height: 20, rotation: 0, crop: { left: 0, top: 0, right: 0, bottom: 0 } } });
  await c.call('preview.select', { canvas: 'H', layer: 'box' });

  const hv = await sim([at('hover', 310, 310), at('hover', 300, 300), at('hover', 320, 310)]);
  assert.deepEqual(hv.steps.map((s) => s.cursor), ['move', 'nwse', 'we']);

  let r = await sim([at('down', 310, 310), at('move', 360, 340, { alt: true }), at('up', 360, 340, { alt: true })]);
  assert.equal(r.steps[0].mode, 'move', 'center of 20x20 box starts Move');
  let p = await placement('box');
  assert.deepEqual([p.x, p.y, p.width, p.height], [350, 330, 20, 20]);

  r = await sim([at('down', 350, 330), at('move', 340, 320, { alt: true }), at('up', 340, 320, { alt: true })]);
  assert.equal(r.steps[0].mode, 'resize', 'corner of 20x20 box still resizes');
});

test('Track B: Alt+edge on zero-size source stays a no-op outside the box without falling through to background layers', async () => {
  await c.call('devices.testSet', { devices: [] });
  try {
    const doc = {
      version: 1, id: 'zero-src', name: 'Zero src', activeScene: 'main',
      canvases: [{ id: 'h', width: 1280, height: 720, fps: 30 }],
      devices: [{ id: 'dev-cam', kind: 'camera', name: 'Waiting cam', match: { name: 'WaitingCam' } }],
      overlays: [], outputs: [],
      scenes: [{ id: 'main', name: 'Main', layers: [
        { id: 'bg', type: 'color', name: 'Bg', source: { color: '#202020' }, placements: { h: { visible: true, x: 0, y: 0, width: 1280, height: 720 } } },
        { id: 'zero-cap', type: 'capture', name: 'Waiting cap', source: { device: 'dev-cam' }, placements: { h: { visible: true, x: 200, y: 200, width: 200, height: 100 } } },
      ] }],
      audio: { tracks: [{ id: 't1', name: 'Track 1' }], sources: [] },
    };
    await loadIntoHost(c, doc);
    await c.call('preview.setEditing', { enabled: true });
    const zeroInfo = (await c.call('layers.list', { scene: 'main', canvas: 'H' })).layers.find((l) => l.id === 'zero-cap');
    assert.equal(zeroInfo.width ?? 0, 0, 'waiting capture layer has zero source width');

    await c.call('preview.select', { canvas: 'H', layer: 'zero-cap' });
    const seqBefore = (await c.call('host.status')).previewEditSeq;
    // Outer left edge band (x = 196, outside x >= 200): hover -> arrow; Alt+down/move/up -> keeps zero-cap selected, Mode::None.
    const hv = await sim([at('hover', 196, 250, { alt: true }), at('hover', 202, 250, { alt: true })]);
    assert.deepEqual(hv.steps.map((s) => s.cursor), ['arrow', 'move']);

    let r = await sim([at('down', 196, 250, { alt: true }), at('move', 160, 250, { alt: true }), at('up', 160, 250, { alt: true })]);
    assert.equal(r.steps[0].layer, 'zero-cap', 'did not fall through to bg underneath');
    assert.equal(r.steps[0].mode, 'none');
    assert.equal(r.seq, seqBefore);
    assert.equal((await c.call('host.status')).previewSelection.H?.layer, 'zero-cap');

    // Inner edge band (x = 202, inside box): falls back to Move.
    r = await sim([at('down', 202, 250, { alt: true }), at('up', 202, 250, { alt: true })]);
    assert.equal(r.steps[0].layer, 'zero-cap');
    assert.equal(r.steps[0].mode, 'move');
  } finally {
    await c.call('devices.testSet', { devices: null });
    await loadIntoHost(c, PROJECT);
  }
});

test('Track B: rotated resize cursors follow 45-degree sectors and layers.setPlacement clamps over-crops', async () => {
  await loadIntoHost(c, PROJECT);
  await c.call('preview.setEditing', { enabled: true });

  const pt = (rotDeg, lx, ly) => {
    const a = (rotDeg * Math.PI) / 180;
    const cs = Math.cos(a), sn = Math.sin(a);
    return [700 + cs * lx - sn * ly, 350 + sn * lx + cs * ly];
  };
  for (const [deg, exp] of [
    [45, ['ns', 'we', 'nwse', 'nesw']],
    [90, ['nesw', 'nwse', 'ns', 'we']],
    [-45, ['we', 'ns', 'nesw', 'nwse']],
  ]) {
    await c.call('layers.setPlacement', { scene: 'main', canvas: 'H', layer: 'turned', placement: { x: 600, y: 300, width: 200, height: 100, rotation: deg } });
    await c.call('preview.select', { canvas: 'H', layer: 'turned' });
    const [c0x, c0y] = pt(deg, -100, -50);
    const [c1x, c1y] = pt(deg, 100, -50);
    const [e2x, e2y] = pt(deg, 100, 0);
    const [e3x, e3y] = pt(deg, 0, 50);
    const hv = await sim([at('hover', c0x, c0y), at('hover', c1x, c1y), at('hover', e2x, e2y), at('hover', e3x, e3y)]);
    assert.deepEqual(hv.steps.map((s) => s.cursor), exp, `rotation ${deg} deg cursors`);
  }

  // Host layers.setPlacement clamps crop sum to <= sw - 1 / sh - 1 against live source size.
  const boxInfo = (await c.call('layers.list', { scene: 'main', canvas: 'H' })).layers.find((l) => l.id === 'box');
  const sw = boxInfo.width, sh = boxInfo.height;
  assert.ok(sw > 0 && sh > 0);
  let r = await c.call('layers.setPlacement', { scene: 'main', canvas: 'H', layer: 'box', placement: { crop: { left: sw + 200, top: sh + 100 } } });
  assert.deepEqual(r.placement.crop, { left: sw - 1, top: sh - 1, right: 0, bottom: 0 });
  r = await c.call('layers.setPlacement', { scene: 'main', canvas: 'H', layer: 'box', placement: { crop: { right: 50 } } });
  assert.deepEqual(r.placement.crop, { left: sw - 1, top: sh - 1, right: 0, bottom: 0 });
});
