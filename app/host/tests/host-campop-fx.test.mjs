// SPDX-License-Identifier: GPL-3.0-or-later
// Camera pop effects in the host (D491; app/host/src/campop.h, studio_campop.cpp): zoom punch + shake, flip + swing,
// neon frame + glow, next to the D487 grow. Each pop picks one of the switched-on effects (seeded, never the same one
// twice in a row while another is on). Every effect ends with the camera hidden at the placement's own size, centre and
// tilt, and the glow at 0; switching off mid-pop shows the camera as the scene says at once. The trace is what the tick
// put on the scene item before each frame, read back from the item.
// D491 b: voice bounce, squash and stretch, slide-in, the spotlight (the game layer dims on a big moment) and the review
// fixes: the host's own fail-safe (no decider: the camera shows), a bare {on:false} always applies, neon on the layer's
// own wrapper (never the shared source), no tilt jump when a flip grows back from its exit.
//   node --test app/host/tests/host-campop-fx.test.mjs   (needs the built host and the OBS runtime)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { launchHost, stopHost } from '../lib/launch.mjs';
import { loadIntoHost } from '../lib/project.mjs';
import { REPO_ROOT } from '../lib/config.mjs';

const OUT = path.join(REPO_ROOT, 'out', 'host', 'tests');
const GUARDS = JSON.parse(readFileSync(path.join(REPO_ROOT, 'data', 'effects', 'guards.json'), 'utf8'));
const { fromScale, steps, inMs, outMs, anchor } = GUARDS.rules.campop.motion;
const MOTION = { fromScale, steps, inMs, outMs, anchor };
const E = GUARDS.rules.campop.effects;
const nums = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => typeof v === 'number'));
const FX = { punch: nums(E.punch), flip: nums(E.flip), neon: { rimPct: E.neon.rimPct, glowPct: E.neon.glowPct, color: parseInt(E.neon.color.slice(1), 16) },
  bounce: nums(E.bounce), squash: nums(E.squash), slide: nums(E.slide) };
const SPOT = { dim: E.spotlight.dim, inMs: E.spotlight.inMs, outMs: E.spotlight.outMs };
const DURATION = GUARDS.effects.campop.durationMs;
let h;
let c;

const CAM_H = { visible: true, x: 20, y: 609, width: 394, height: 374 };
const CX = CAM_H.x + CAM_H.width / 2, CY = CAM_H.y + CAM_H.height / 2;
const PROJECT = {
  version: 1, id: 'campopfx', name: 'Camera pop effects', activeScene: 'main',
  canvases: [{ id: 'h', width: 1920, height: 1080, fps: 60 }, { id: 'v', width: 1080, height: 1920, fps: 60 }],
  devices: [], overlays: [], outputs: [],
  scenes: [
    { id: 'main', name: 'Main', layers: [
      { id: 'bg', type: 'color', name: 'Bg', source: { color: '#202020' }, placements: { h: { visible: true, x: 0, y: 0, width: 1920, height: 1080 } } },
      { id: 'cam', type: 'color', name: 'Facecam', source: { color: '#00ff00' }, placements: { h: CAM_H, v: { visible: true, x: 431, y: 21, width: 521, height: 445 } } },
      { id: 'alert', type: 'color', name: 'Alert', source: { color: '#ff00ff' }, placements: { h: { visible: true, x: 1500, y: 40, width: 380, height: 120 } } },
    ] },
  ],
  audio: { tracks: [{ id: 't1', name: 'Track 1' }], sources: [] },
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const status = () => c.call('campop.status', {});
const setFx = (enabled, extra = {}) => c.call('campop.set', { on: true, alwaysVisible: false, layers: ['cam'], motion: MOTION, fx: { enabled, seed: 7, ...FX }, ...extra });
// at rest or switched off: the placement's own size, centre and tilt, no glow
const base = (it) => Math.abs(it.w - it.baseW) <= 0.3 && Math.abs(it.h - it.baseH) <= 0.3 && Math.abs(it.x - CX) < 0.01 &&
  Math.abs(it.y - CY) < 0.01 && Math.abs(it.rot - it.baseRot) < 0.01 && it.glow === 0;
const ALL = ['grow', 'punch', 'flip', 'neon', 'bounce', 'squash', 'slide'];

before(async () => {
  mkdirSync(OUT, { recursive: true });
  h = await launchHost({ dataDir: mkdtempSync(path.join(OUT, 'campopfx-')), extraArgs: ['--headless', '--test-hooks'], env: { UJWALAM_HEADLESS: '1' } });
  c = h.client;
  await loadIntoHost(c, PROJECT);
  await c.call('campop.testDecider', { alive: true }); // no overlay child here: stand in for a live decider
});

after(async () => {
  if (!h) return;
  const r = await stopHost(h);
  assert.equal(r.code, 0, 'host exits 0');
});

async function onePop(enabled, name) {
  await setFx(enabled);
  await sleep(100);
  const r = await c.call('campop.testTrigger', { durationMs: DURATION });
  assert.equal(r.effect, name);
  const mid = [];
  for (let t = 0; t < 1400; t += 100) { await sleep(100); mid.push(await status()); } // in and early hold
  await sleep(DURATION - 1400 + 400);
  const s = await status();
  writeFileSync(path.join(OUT, `campop-fx-${name}-trace.json`), `${JSON.stringify(s.trace, null, 1)}\n`);
  return { s, tr: s.trace.filter((e) => e.phase), mid };
}

test('zoom punch: overshoots past full size, shakes around the centre within shakePct, settles; ends hidden at base', async () => {
  const { s, tr } = await onePop(['punch'], 'punch');
  assert.ok(tr.filter((e) => e.phase !== 'rest').every((e) => e.effect === 'punch'));
  const maxSx = Math.max(...tr.map((e) => e.sx));
  assert.ok(maxSx > 1.02 && maxSx <= E.punch.overshoot + 1e-6, `peak ${maxSx}`);
  const ins = tr.filter((e) => e.phase === 'in');
  assert.ok(ins[0].sx < 1, 'comes in smaller');
  const shook = tr.filter((e) => e.item && Math.abs(e.item.x - CX) > 0.5);
  assert.ok(shook.length >= 3, `the centre moved on ${shook.length} frames`);
  const lim = E.punch.shakePct / 100 * CAM_H.width + 0.5;
  for (const e of tr) if (e.item) assert.ok(Math.abs(e.item.x - CX) <= lim && Math.abs(e.item.y - CY) <= lim, `shake ${e.item.x},${e.item.y} within ${lim}`);
  const hold = tr.filter((e) => e.phase === 'hold').at(-1);
  assert.ok(hold && Math.abs(hold.sx - 1) < 1e-6, 'full size in the hold');
  const rest = tr.find((e) => e.phase === 'rest');
  assert.equal(rest.item.visible, false);
  assert.ok(base(rest.item), `rest: ${JSON.stringify(rest.item)}`);
  assert.equal(s.up, false);
});

test('flip: the width opens from a thin edge, tilted; it swings while up and the swing dies out; ends hidden at base', async () => {
  const { tr, mid } = await onePop(['flip'], 'flip');
  const ins = tr.filter((e) => e.phase === 'in');
  const first = ins[0];
  // D491 review: the first frame drawn may come late (a host stall of a few hundred ms was seen once under load). The
  // trace says which: ticks barely moved (no frames) or busyTicks moved (the model lock was held). Frames before 25 % of
  // inMs must open from the edge; a late first frame must still be narrower than full and tilted, and the stall is logged.
  if (first.t <= E.flip.inMs * 0.25) {
    assert.ok(first.sx < 0.45 && first.sy > 0.85, `opens from the edge: ${first.sx} x ${first.sy}`);
    assert.ok(first.item.w < first.item.baseW * 0.5, `item width ${first.item.w}`);
  } else {
    console.log(`flip: first frame at ${first.t} ms (ticks ${first.ticks}, busyTicks ${first.busyTicks}): a stall, checked loosely`);
    assert.ok(first.sx < 1 && first.item.w < first.item.baseW, `still opening: ${first.sx}`);
  }
  assert.ok(first.rot < 0 || first.t >= E.flip.inMs, 'comes in tilted');
  assert.ok(ins.every((e, i) => i === 0 || e.sx >= ins[i - 1].sx - 1e-6), 'opens without going back');
  const swings = mid.filter((m) => m.phase === 'hold').map((m) => m.item.rot - m.item.baseRot);
  assert.ok(swings.some((r) => Math.abs(r) > 0.3), `swings while up: ${swings}`);
  assert.ok(swings.every((r) => Math.abs(r) <= E.flip.swingDeg + 0.01), 'within swingDeg');
  const outs = tr.filter((e) => e.phase === 'out');
  assert.ok(outs.at(-1).sx < 0.45 && outs.every((e, i) => i === 0 || e.sx <= outs[i - 1].sx), 'closes towards the edge');
  const rest = tr.find((e) => e.phase === 'rest');
  assert.equal(rest.item.visible, false);
  assert.ok(base(rest.item), `rest: ${JSON.stringify(rest.item)}`);
});

test('neon: a glow filter on the camera, 0 at rest, up to 1 while up, one rise and one fall; the grow steps unchanged', async () => {
  await setFx(['neon']);
  await sleep(100);
  let s = await status();
  assert.equal(s.item.neonFilter, true, 'filter added by campop.set (not on the tick)');
  assert.equal(s.item.glow, 0);
  const { tr, mid } = await onePop(['neon'], 'neon');
  const holdGlow = mid.filter((m) => m.phase === 'hold').map((m) => m.item.glow);
  assert.ok(holdGlow.length && holdGlow.every((g) => g === 1), `glow ${holdGlow}`);
  const glows = tr.map((e) => e.glow);
  let turns = 0;
  for (let i = 2; i < glows.length; i++) if (Math.sign(glows[i] - glows[i - 1]) * Math.sign(glows[i - 1] - glows[i - 2]) < 0) turns++;
  assert.ok(turns <= 1, `one rise, one fall (no flicker): ${glows}`);
  const ins = tr.filter((e) => e.phase === 'in');
  assert.deepEqual(ins.map((e) => e.step), [1, 2, 3, 4, 5, 6], 'the grow steps');
  const rest = tr.find((e) => e.phase === 'rest');
  assert.ok(base(rest.item), `rest: ${JSON.stringify(rest.item)}`);
  await setFx(['grow']);
  await sleep(100);
  s = await status();
  assert.equal(s.item.neonFilter, false, 'neon off: the filter is removed');
});

test('pick: one effect on is always that one; two on never repeat back to back; none on grows', async () => {
  const pops = async (enabled, n) => {
    await setFx(enabled);
    const got = [];
    for (let i = 0; i < n; i++) {
      got.push((await c.call('campop.testTrigger', { durationMs: 700 })).effect);
      await sleep(800);
    }
    return got;
  };
  assert.deepEqual(await pops(['flip'], 3), ['flip', 'flip', 'flip']);
  const two = await pops(['punch', 'neon'], 6);
  for (let i = 1; i < two.length; i++) assert.notEqual(two[i], two[i - 1], `no repeat: ${two}`);
  assert.ok(two.every((x) => x === 'punch' || x === 'neon'));
  assert.deepEqual(await pops([], 2), ['grow', 'grow']);
  const st = await status();
  assert.deepEqual(st.fx, []);
});

test('hide/restore safety (D487) for every effect: off or Camera always visible mid-pop shows it at base at once', async () => {
  for (const name of ALL) {
    for (const off of [{ on: false }, { on: true, alwaysVisible: true }]) {
      await setFx([name]);
      await c.call('campop.testTrigger', { durationMs: DURATION });
      await sleep(name === 'flip' ? 500 : 200); // in the shake / the swing / the glow
      await c.call('campop.set', { layers: ['cam'], motion: MOTION, fx: { enabled: [name] }, ...off });
      await sleep(100);
      const s = await status();
      assert.equal(s.up, false, `${name} ${JSON.stringify(off)}`);
      assert.equal(s.item.visible, true);
      assert.ok(base(s.item), `${name} ${JSON.stringify(off)}: ${JSON.stringify(s.item)}`);
      assert.equal(s.item.neonFilter, false, `${name} ${JSON.stringify(off)}: the neon filter is removed, not only at 0`);
    }
  }
});

test('bad fx params are refused and change nothing', async () => {
  await c.call('campop.set', { on: false, layers: ['cam'] });
  for (const fx of [{ enabled: ['spin'] }, { enabled: 'punch' }, { punch: { overshoot: 2 } }, { flip: { swingDeg: 45 } }, { neon: { color: -1 } },
    { weights: { spin: 1 } }, { extra: 1 }, { punch: { inMs: 300, source: 'x' } }]) {
    await assert.rejects(c.call('campop.set', { on: true, layers: ['cam'], fx }), (e) => e.code === -32602, JSON.stringify(fx));
  }
  assert.equal((await status()).on, false);
});

test('D491 review: a bare {on:false} applies even with bad fields next to it (the master switch off always wins)', async () => {
  await setFx(['punch']);
  await c.call('campop.testTrigger', { durationMs: DURATION });
  await sleep(200);
  await assert.rejects(c.call('campop.set', { on: false, layers: ['cam'], fx: { enabled: ['spin'] } }), (e) => e.code === -32602);
  await sleep(100);
  const s = await status();
  assert.equal(s.on, false, 'off applied');
  assert.equal(s.up, false);
  assert.equal(s.item.visible, true);
  assert.ok(base(s.item), JSON.stringify(s.item));
  await c.call('campop.set', { on: false });
  assert.equal((await status()).on, false, 'a bare {on:false} is accepted');
});

test('D491 review: the host fail-safe: no decider alive shows the camera at its base look within a few frames', async () => {
  await setFx(['flip']);
  await sleep(100);
  assert.equal((await status()).item.visible, false, 'hidden at rest while a decider is alive');
  await c.call('campop.testTrigger', { durationMs: DURATION });
  await sleep(300);
  await c.call('campop.testDecider', { alive: false });
  await sleep(150); // 9 frames at 60 fps
  let s = await status();
  assert.equal(s.decider, false);
  assert.ok(s.deadTicks > 0);
  assert.equal(s.up, false, 'the pop is dropped');
  assert.equal(s.item.visible, true, 'shown');
  assert.ok(base(s.item), JSON.stringify(s.item));
  assert.equal((await c.call('campop.testTrigger', { durationMs: DURATION })).up, true, 'a trigger is taken');
  await sleep(100);
  s = await status();
  assert.equal(s.up, false, 'but nothing pops while no decider is alive');
  assert.equal(s.item.visible, true);
  await c.call('campop.testDecider', { alive: true });
  await sleep(150);
  assert.equal((await status()).item.visible, false, 'a decider again: hidden at rest');
});

test('D491 review: neon sits on the layer\'s own wrapper, never on the shared source; a masked camera gets none', async () => {
  await setFx(['neon']);
  await sleep(100);
  let s = await status();
  assert.equal(s.item.neonFilter, true);
  assert.equal(s.item.wrapped, true, 'a wrapper of its own');
  assert.equal(s.item.sharedFilters, 0, 'no filter on the shared source (the V item and other scenes stay clean)');
  // a round camera: neon would glow the square box, so it gets the grow only
  await c.call('layers.setEffects', { scene: 'main', layer: 'cam', effects: [{ type: 'circleMask', feather: 0, borderWidth: 0, borderColor: '#ffffff' }] });
  await sleep(150);
  s = await status();
  assert.equal(s.item.neonFilter, false, 'circle mask: no neon');
  await c.call('layers.setEffects', { scene: 'main', layer: 'cam', effects: [] });
  await sleep(150);
  s = await status();
  assert.equal(s.item.neonFilter, true, 'mask gone: neon again (re-synced after the effects change)');
  assert.equal(s.item.sharedFilters, 0);
  // the layer removed and added back: the filter follows (no stale filter on a released wrapper)
  await c.call('layers.remove', { scene: 'main', layer: 'cam' });
  await sleep(100);
  assert.equal((await status()).item, null, 'no camera item');
  await loadIntoHost(c, PROJECT);
  await setFx(['neon']);
  await sleep(150);
  s = await status();
  assert.equal(s.item.neonFilter, true, `back: ${JSON.stringify(s.item)}`);
  assert.equal(s.item.sharedFilters, 0);
});

test('D491 review: a flip that grows back during its exit never jumps its tilt', async () => {
  await setFx(['flip']);
  await sleep(100);
  await c.call('campop.testTrigger', { durationMs: 1300 });
  await sleep(1300 - E.flip.outMs / 2); // in the exit (the last outMs of the pop)
  assert.equal((await status()).phase, 'out');
  assert.equal((await c.call('campop.testTrigger', { durationMs: 1500 })).phase, 'extend');
  await sleep(1000);
  const tr = (await status()).trace.filter((e) => e.phase && e.item);
  const after = tr.slice(tr.findIndex((e) => e.phase === 'out'));
  for (let i = 1; i < after.length; i++) {
    const a = after[i - 1], b = after[i];
    if (a.phase === 'out' && b.phase === 'in') assert.ok(Math.abs(b.item.rot - a.item.rot) < 0.5, `tilt jump ${a.item.rot} -> ${b.item.rot}`);
  }
  assert.ok(after.some((e) => e.phase === 'in'), 'grew back');
  await sleep(1200);
});

test('voice bounce (D491 b): the size follows the voice, smoothed (no jitter), within maxPct; silent = plain grow', async () => {
  await setFx(['bounce']);
  await sleep(100);
  await c.call('campop.testTrigger', { durationMs: 3000 });
  await sleep(700); // in the hold
  let s = await status();
  assert.equal(s.effect, 'bounce');
  assert.ok(Math.abs(s.item.w - s.item.baseW) <= 0.3, 'no voice: full size');
  const ws = [];
  for (let i = 0; i < 12; i++) { // a choppy voice: loud, quiet, loud ...
    await c.call('campop.testVoice', { level: i % 2 ? 0.02 : 0.4 });
    await sleep(60);
    ws.push((await status()).item.w);
  }
  await c.call('campop.testVoice', { level: 0.4 });
  await sleep(400);
  s = await status();
  const maxW = s.item.baseW * (1 + E.bounce.maxPct / 100);
  assert.ok(s.item.w > s.item.baseW * 1.02 && s.item.w <= maxW + 0.5, `loud: ${s.item.w} of ${s.item.baseW}`);
  assert.ok(s.item.y < CY, 'lifted');
  assert.ok(CY - s.item.y <= E.bounce.liftPct / 100 * CAM_H.height + 0.5, 'lift within liftPct');
  for (let i = 1; i < ws.length; i++) assert.ok(Math.abs(ws[i] - ws[i - 1]) < s.item.baseW * E.bounce.maxPct / 100, `smooth: ${ws}`);
  assert.ok(ws.every((w) => w <= maxW + 0.5));
  await c.call('campop.testVoice', { level: null });
  await sleep(3000);
  s = await status();
  assert.equal(s.up, false);
  assert.ok(s.trace.filter((e) => e.phase === 'in').length >= 2, 'grows in in steps');
});

test('squash and stretch (D491 b): wide, then tall, then still within inMs; plain shrink out; ends at base', async () => {
  const { tr } = await onePop(['squash'], 'squash');
  const ins = tr.filter((e) => e.phase === 'in');
  assert.ok(ins.some((e) => e.sx > e.sy + 0.02), 'squashed wide');
  assert.ok(ins.some((e) => e.sy > e.sx + 0.02), 'stretched tall');
  for (const e of tr) assert.ok(e.sx <= 1 + E.squash.amount + 1e-6 && e.sy <= 1 + E.squash.amount + 1e-6, `within amount: ${e.sx} x ${e.sy}`);
  const hold = tr.filter((e) => e.phase === 'hold');
  assert.ok(hold.length && hold.every((e) => Math.abs(e.sx - 1) < 1e-6 && Math.abs(e.sy - 1) < 1e-6), 'still in the hold');
  for (const e of tr.filter((x) => x.phase === 'out')) assert.ok(Math.abs(e.sx - e.sy) < 1e-6, 'plain shrink out');
  const rest = tr.find((e) => e.phase === 'rest');
  assert.ok(base(rest.item), JSON.stringify(rest.item));
});

test('slide (D491 b): in from the nearest edge (left here), back out the same way; other layers never move', async () => {
  const alertBefore = await c.call('campop.status', { layer: 'alert' });
  const { tr } = await onePop(['slide'], 'slide');
  const ins = tr.filter((e) => e.phase === 'in' && e.item);
  assert.ok(ins[0].item.x < CX - CAM_H.width * 0.3, `starts out at the left: ${ins[0].item.x}`);
  assert.ok(ins.every((e) => Math.abs(e.item.y - CY) < 0.01), 'moves along x only');
  assert.ok(ins.every((e, i) => i === 0 || e.item.x >= ins[i - 1].item.x - 0.01), 'slides in, never back');
  assert.ok(ins.every((e) => Math.abs(e.item.w - e.item.baseW) <= 0.3), 'full size while sliding');
  const outs = tr.filter((e) => e.phase === 'out' && e.item);
  assert.ok(outs.at(-1).item.x < CX - CAM_H.width * 0.3, 'leaves to the left');
  const rest = tr.find((e) => e.phase === 'rest');
  assert.ok(base(rest.item), JSON.stringify(rest.item));
  const alertAfter = await c.call('campop.status', { layer: 'alert' });
  assert.deepEqual([alertAfter.item.x, alertAfter.item.y, alertAfter.item.w], [alertBefore.item.x, alertBefore.item.y, alertBefore.item.w]);
});

test('spotlight (D491 b): a big-moment pop dims the game layer only, fades, and keeps its cooldown', async () => {
  await c.call('campop.set', { on: true, alwaysVisible: false, layers: ['cam'], motion: MOTION,
    fx: { enabled: ['grow', 'spotlight'], seed: 7, spotlight: { ...SPOT, cooldownMs: 4000, dimLayers: ['bg'] } } });
  await sleep(150);
  const bg = () => c.call('campop.status', { layer: 'bg' }).then((s) => s.item);
  assert.equal((await bg()).dimFilter, true, 'a dim filter on the game layer');
  assert.equal((await bg()).dim, 0, '0 at rest');
  assert.equal((await bg()).sharedFilters, 0, 'on its own wrapper');
  assert.equal((await c.call('campop.status', { layer: 'alert' })).item.dimFilter, false, 'an overlay never dims');
  assert.equal((await status()).item.dimFilter, false, 'the camera never dims');
  assert.equal((await c.call('campop.testTrigger', { durationMs: 2500, source: 'test' })).spotlight, false, 'a plain pop: no spotlight');
  await sleep(3000);
  const r = await c.call('campop.testTrigger', { durationMs: 2500, source: 'campop-spotlight-kill' });
  assert.equal(r.spotlight, true);
  const dims = [];
  for (let i = 0; i < 14; i++) { await sleep(50); dims.push((await bg()).dim); }
  assert.ok(dims.at(-1) > SPOT.dim - 0.01 && Math.max(...dims) <= SPOT.dim + 1e-6, `fades to ${SPOT.dim}: ${dims}`);
  assert.ok(dims.some((d) => d > 0 && d < SPOT.dim - 0.01), `a fade, not a jump: ${dims}`);
  let turns = 0;
  for (let i = 2; i < dims.length; i++) if (Math.sign(dims[i] - dims[i - 1]) * Math.sign(dims[i - 1] - dims[i - 2]) < 0) turns++;
  assert.equal(turns, 0, 'no flicker');
  await sleep(2500);
  assert.equal((await bg()).dim, 0, 'bright again after the pop');
  assert.equal((await c.call('campop.testTrigger', { durationMs: 1000, source: 'campop-spotlight-chat' })).spotlight, false, 'inside the cooldown');
  await sleep(2000);
  assert.equal((await c.call('campop.testTrigger', { durationMs: 1000, source: 'campop-spotlight-chat' })).spotlight, true, 'after the cooldown');
  await sleep(1500);
  const st = await status();
  assert.equal(st.spotlights, 2);
  await c.call('campop.set', { on: false });
  await sleep(100);
  assert.equal((await bg()).dimFilter, false, 'off: the dim filter is removed');
});
