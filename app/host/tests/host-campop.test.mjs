// SPDX-License-Identifier: GPL-3.0-or-later
// Camera pop in the host (D487; app/host/src/campop.h, studio_campop.cpp): the camera layer is hidden at rest while the
// pop is on, shown and grown from 72 % in 6 steps over 360 ms about its centre, held, shrunk in 6 steps over 300 ms
// and hidden at 5000 ms, like the legacy cam-pop tool (legacy/tools/cam-pop.mjs:129-146). The trace is what the
// host's tick callback put on the scene item before each frame, read back from the item.
//   node --test app/host/tests/host-campop.test.mjs   (needs the built host and the OBS runtime)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { launchHost, stopHost } from '../lib/launch.mjs';
import { loadIntoHost } from '../lib/project.mjs';
import { REPO_ROOT } from '../lib/config.mjs';
import { allowance, covers, watchTicks } from '../lib/campop-stall.mjs';

const OUT = path.join(REPO_ROOT, 'out', 'host', 'tests');
const GUARDS = JSON.parse((await import('node:fs')).readFileSync(path.join(REPO_ROOT, 'data', 'effects', 'guards.json'), 'utf8'));
const { fromScale, steps, inMs, outMs, anchor } = GUARDS.rules.campop.motion;
const MOTION = { fromScale, steps, inMs, outMs, anchor };
const DURATION = GUARDS.effects.campop.durationMs;
const FRAME = 1000 / 60;
const SLACK = 2 * FRAME + 10; // a step lands on the first frame at or after its time; a busy machine may add a frame
let h;
let c;

const CAM_H = { visible: true, x: 20, y: 609, width: 394, height: 374 }; // the legacy default camera rect
const PROJECT = {
  version: 1, id: 'campop', name: 'Camera pop', activeScene: 'main',
  canvases: [{ id: 'h', width: 1920, height: 1080, fps: 60 }, { id: 'v', width: 1080, height: 1920, fps: 60 }],
  devices: [], overlays: [], outputs: [],
  scenes: [
    { id: 'main', name: 'Main', layers: [
      { id: 'bg', type: 'color', name: 'Bg', source: { color: '#202020' }, placements: { h: { visible: true, x: 0, y: 0, width: 1920, height: 1080 } } },
      { id: 'cam', type: 'color', name: 'Facecam', source: { color: '#00ff00' }, placements: { h: CAM_H, v: { visible: true, x: 431, y: 21, width: 521, height: 445 } } },
      { id: 'cam2', type: 'color', name: 'Second camera', source: { color: '#0000ff' }, placements: { h: { visible: true, x: 1500, y: 600, width: 400, height: 300 } } },
    ] },
  ],
  audio: { tracks: [{ id: 't1', name: 'Track 1' }], sources: [] },
};
const inScale = (k) => MOTION.fromScale + (1 - MOTION.fromScale) * (1 - (1 - k / MOTION.steps) ** 3);
const outScale = (j) => 1 - (1 - MOTION.fromScale) * (j / MOTION.steps) ** 2;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const status = (layer) => c.call('campop.status', layer ? { layer } : {});
const full = (it) => it.visible === true && Math.abs(it.w - it.baseW) <= 0.3 && Math.abs(it.h - it.baseH) <= 0.3;
const setOn = (extra = {}) => c.call('campop.set', { on: true, alwaysVisible: false, layers: ['cam'], motion: MOTION, ...extra });

before(async () => {
  mkdirSync(OUT, { recursive: true });
  h = await launchHost({ dataDir: mkdtempSync(path.join(OUT, 'campop-')), extraArgs: ['--headless', '--test-hooks'], env: { UJWALAM_HEADLESS: '1' } });
  c = h.client;
  await loadIntoHost(c, PROJECT);
  // no overlay child here: the D491 fail-safe would keep the camera shown, so the test stands in for a live decider
  await c.call('campop.testDecider', { alive: true });
});

after(async () => {
  if (!h) return;
  const r = await stopHost(h);
  assert.equal(r.code, 0, 'host exits 0');
});

test('on: the camera layer is hidden at rest; the eye (layers.list) is unchanged; off shows it at full size', async () => {
  await setOn();
  await sleep(100);
  let s = await status();
  assert.equal(s.on, true);
  assert.equal(s.item.visible, false, 'hidden at rest');
  const l = (await c.call('layers.list', { scene: 'main', canvas: 'H' })).layers.find((x) => x.id === 'cam');
  assert.equal(l.visible, true, 'the model visibility (the eye) is kept');
  await c.call('campop.set', { on: false, layers: ['cam'] });
  await sleep(100);
  s = await status();
  assert.equal(s.item.visible, true);
  assert.equal(s.item.w, s.item.baseW, 'full size');
  await setOn({ alwaysVisible: true });
  await sleep(100);
  s = await status();
  assert.equal(s.item.visible, true, 'Camera always visible');
  assert.equal(s.item.w, s.item.baseW);
});

test('a pop follows the legacy steps on the frame, about the centre, and hides at 5000 ms', async () => {
  await setOn();
  await sleep(100);
  // D491 e review fix: a render stall (libobs's video thread ticking no frames for a while, seen on this laptop) is
  // watched on its own next to the pop, in host time (lib/campop-stall.mjs). A step may be late only when the host
  // time it was drawn at falls in such a window, and only by that window's length (at most 300 ms); a step may be
  // missing only when a window spans the whole time it was due. Everything else is strict.
  const cx = CAM_H.x + CAM_H.width / 2, cy = CAM_H.y + CAM_H.height / 2;
  const stepIn = MOTION.inMs / MOTION.steps, stepOut = MOTION.outMs / MOTION.steps;
  const w = watchTicks(() => c.call('campop.status', { brief: true }));
  const r = await c.call('campop.testTrigger', { durationMs: DURATION });
  assert.equal(r.phase, 'start');
  await sleep(DURATION + 400);
  const s = await status();
  const { windows } = await w.stop();
  if (windows.length) console.log(`legacy steps: watched stalls (host ms from the trigger): ${windows.map((x) => `${x.from - s.firstMs}..${x.to - s.firstMs}`).join(', ')}`);
  const at = (t) => s.firstMs + t; // trace time to host time
  const tr = s.trace.filter((e) => e.phase);
  writeFileSync(path.join(OUT, 'campop-trace.json'), `${JSON.stringify({ trace: s.trace, firstMs: s.firstMs, windows }, null, 1)}\n`);
  const ins = tr.filter((e) => e.phase === 'in');
  const outs = tr.filter((e) => e.phase === 'out');
  const hold = tr.find((e) => e.phase === 'hold');
  const rest = tr.find((e) => e.phase === 'rest');
  const drawn = (list, what, due) => {
    const got = list.map((e) => e.step);
    assert.ok(got.every((x, i) => i === 0 || x > got[i - 1]), `${what}: in order: ${got}`);
    for (let k = 1; k <= MOTION.steps; k++)
      if (!got.includes(k)) assert.ok(covers(windows, at(due(k)), at(due(k + 1))), `${what}-step ${k} missing with no watched stall over its time: ${got}`);
  };
  drawn(ins, 'in', (k) => (k - 1) * stepIn);
  drawn(outs, 'out', (k) => DURATION - MOTION.outMs + (k - 1) * stepOut);
  const late = (e) => allowance(windows, at(e.t));
  for (const e of ins) {
    const want = (e.step - 1) * stepIn;
    assert.ok(e.t >= want - 1 && e.t <= want + SLACK + late(e), `in-step ${e.step} at ${e.t} ms, want ${want} (stall ${late(e)})`);
    assert.ok(Math.abs(e.scale - inScale(e.step)) < 1e-3, `in-step ${e.step} scale ${e.scale}`);
    assert.equal(e.item.visible, true);
    assert.ok(Math.abs(e.item.w - e.item.baseW * inScale(e.step)) <= 0.3, `item width ${e.item.w} at step ${e.step}`); // libobs keeps bounds to 0.5 px
    assert.ok(Math.abs(e.item.x - cx) < 0.01 && Math.abs(e.item.y - cy) < 0.01, 'centre does not move');
  }
  assert.ok(hold && hold.t >= MOTION.inMs - 1 && hold.t <= MOTION.inMs + SLACK + late(hold), `hold from ${hold?.t}`);
  assert.equal(hold.item.w, hold.item.baseW, 'full size in the hold');
  for (const e of outs) {
    const want = DURATION - MOTION.outMs + (e.step - 1) * stepOut;
    assert.ok(e.t >= want - 1 && e.t <= want + SLACK + late(e), `out-step ${e.step} at ${e.t} ms, want ${want} (stall ${late(e)})`);
    assert.ok(Math.abs(e.scale - outScale(e.step)) < 1e-3, `out-step ${e.step} scale ${e.scale}`);
    assert.ok(Math.abs(e.item.w - e.item.baseW * outScale(e.step)) <= 0.3, `item width ${e.item.w} at out-step ${e.step}`);
    assert.ok(Math.abs(e.item.x - cx) < 0.01 && Math.abs(e.item.y - cy) < 0.01, 'centre does not move');
  }
  assert.ok(rest && rest.t >= DURATION - 1 && rest.t <= DURATION + SLACK + late(rest), `hidden at ${rest?.t}`);
  assert.equal(rest.item.visible, false);
  assert.equal(rest.item.w, rest.item.baseW, 'back to full size for the next pop (hidden)');
  assert.equal(s.up, false);
});

test('a trigger while up extends the hold; during the shrink it grows back without a jump', async () => {
  await setOn();
  await c.call('campop.testTrigger', { durationMs: DURATION });
  const starts = (await status()).starts;
  await sleep(2000);
  const x = await c.call('campop.testTrigger', { phase: 'extend', durationMs: DURATION });
  assert.equal(x.phase, 'extend');
  assert.equal((await status()).starts, starts, 'an extend is not a new pop');
  assert.ok(x.endInMs > DURATION - 50, `end moved to ${x.endInMs} ms from the extend`);
  await sleep(DURATION - MOTION.outMs + 100); // inside the shrink of the extended pop
  let s = await status();
  assert.equal(s.phase, 'out');
  await c.call('campop.testTrigger', { phase: 'extend', durationMs: DURATION });
  await sleep(MOTION.inMs + 100);
  s = await status();
  assert.equal(s.phase, 'hold', 'grew back and holds');
  const tr = s.trace.filter((e) => e.phase);
  const lastOut = tr.filter((e) => e.phase === 'out').at(-1);
  const regrow = tr[tr.indexOf(lastOut) + 1];
  assert.equal(regrow.phase, 'in');
  assert.ok(regrow.scale >= lastOut.scale - 1e-9, `regrow starts at ${regrow.scale}, not below ${lastOut.scale}`);
  assert.equal(s.starts, starts, 'growing back from the shrink is the same pop, not a new start');
  assert.equal(s.extends >= 2, true);
  await c.call('campop.set', { on: false, layers: ['cam'] });
});

test('the eye wins: a layer the user hid stays hidden through a pop', async () => {
  await setOn();
  await c.call('layers.setVisible', { scene: 'main', canvas: 'h', layer: 'cam', visible: false });
  await c.call('campop.testTrigger', { durationMs: 1000 });
  await sleep(500);
  const s = await status();
  assert.equal(s.up, true);
  assert.equal(s.item.visible, false);
  await c.call('layers.setVisible', { scene: 'main', canvas: 'h', layer: 'cam', visible: true });
  await sleep(100);
  assert.equal((await status()).item.visible, true, 'shown again while the pop is up');
  await c.call('campop.set', { on: false, layers: ['cam'] });
});

test('bad campop.set params are refused and change nothing', async () => {
  for (const p of [{}, { on: 1 }, { on: true, layers: ['../x'] }, { on: true, motion: { steps: 0 } }, { on: true, motion: { anchor: 'top' } }, { on: true, extra: 1 }]) {
    await assert.rejects(c.call('campop.set', p), (e) => e.code === -32602, JSON.stringify(p));
  }
  assert.equal((await status()).on, false);
});

// D487 review: a layer that stops being a target, or every layer (empty list), goes back to its eye and full size at
// once, also in the middle of a pop; a reload in the middle of a pop keeps the pop; switching off mid-pop shows it full.
test('a layer dropped from the list mid-pop is put back: visible, full size, and left alone after', async () => {
  await setOn();
  await c.call('campop.testTrigger', { durationMs: DURATION });
  await sleep(MOTION.inMs / 3); // in-step 2 or 3: a part size
  let it = (await status('cam')).item;
  assert.ok(it.visible && it.w < it.baseW - 1, `mid-grow: ${it.w} of ${it.baseW}`);
  await c.call('campop.set', { on: true, alwaysVisible: false, layers: ['cam2'], motion: MOTION });
  await sleep(100);
  it = (await status('cam')).item;
  assert.ok(full(it), `dropped layer put back: ${JSON.stringify(it)}`);
  await sleep(DURATION);
  assert.ok(full((await status('cam')).item), 'the end of the pop does not touch it');
  assert.equal((await status()).item.visible, false, 'the new target rests hidden');
  await c.call('campop.set', { on: true, alwaysVisible: false, layers: [], motion: MOTION });
  await sleep(100);
  assert.ok(full((await status('cam2')).item), 'empty list: the last target is put back');
  assert.equal((await status()).item, null, 'no target');
});

test('a reload of the project mid-pop keeps the pop; it still ends hidden', async () => {
  await setOn();
  await c.call('campop.testTrigger', { durationMs: 3000 });
  await sleep(800);
  await loadIntoHost(c, PROJECT);
  await sleep(100);
  const s = await status();
  assert.equal(s.up, true);
  assert.ok(full(s.item), `rebuilt item in the hold: ${JSON.stringify(s.item)}`);
  await sleep(2500);
  const e = await status();
  assert.equal(e.up, false);
  assert.equal(e.item.visible, false, 'hidden at rest after the reload');
  assert.ok(Math.abs(e.item.w - e.item.baseW) <= 0.3);
});

test('switches off mid-pop: the camera shows at full size at once', async () => {
  for (const off of [{ on: false }, { on: true, alwaysVisible: true }]) {
    await setOn();
    await c.call('campop.testTrigger', { durationMs: DURATION });
    await sleep(MOTION.inMs / 3);
    assert.ok((await status()).item.w < (await status()).item.baseW - 1, 'mid-grow');
    await c.call('campop.set', { layers: ['cam'], motion: MOTION, ...off });
    await sleep(100);
    const s = await status();
    assert.equal(s.up, false, JSON.stringify(off));
    assert.ok(full(s.item), `${JSON.stringify(off)}: ${JSON.stringify(s.item)}`);
    assert.equal(s.item.deviceAudio, false);
  }
  await c.call('campop.set', { on: false, layers: ['cam'] });
});

test('Track B: Camera Pop layer stays selectable and movable in preview at rest (alwaysVisible: false)', async () => {
  await setOn();
  await sleep(100);
  const s = await status();
  assert.equal(s.item.visible, false, 'camera sceneitem is hidden at rest');
  const layer = (await c.call('layers.list', { scene: 'main', canvas: 'H' })).layers.find((x) => x.id === 'cam');
  assert.equal(layer.visible, true, 'eye remains visible');

  await c.call('preview.setEditing', { enabled: true });
  try {
    const selRes = await c.call('preview.select', { canvas: 'H', layer: 'cam' });
    assert.equal(selRes.layer, 'cam');
    const cx = CAM_H.x + CAM_H.width / 2, cy = CAM_H.y + CAM_H.height / 2;
    const sim = await c.call('preview.editSim', {
      canvas: 'H', width: 1984, height: 1144,
      steps: [
        { event: 'down', x: cx + 32, y: cy + 32, alt: true },
        { event: 'move', x: cx + 42, y: cy + 32, alt: true },
        { event: 'up', x: cx + 42, y: cy + 32, alt: true },
      ],
    });
    assert.equal(sim.steps[0].layer, 'cam');
    assert.equal(sim.steps[0].mode, 'move');
    const camAfter = (await c.call('layers.list', { scene: 'main', canvas: 'H' })).layers.find((x) => x.id === 'cam').placement;
    assert.ok(Math.abs(camAfter.x - (CAM_H.x + 10)) <= 1.5, `camera moved at rest: x=${camAfter.x}`);
    await c.call('layers.setPlacement', { scene: 'main', canvas: 'H', layer: 'cam', placement: { x: CAM_H.x, y: CAM_H.y } });
  } finally {
    await c.call('preview.setEditing', { enabled: false });
    await c.call('campop.set', { on: false, layers: ['cam'] });
  }
});
