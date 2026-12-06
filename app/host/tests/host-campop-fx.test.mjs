// SPDX-License-Identifier: GPL-3.0-or-later
// Camera pop effects in the host (D491; app/host/src/campop.h, studio_campop.cpp): zoom punch + shake, flip + swing,
// neon frame + glow, next to the D487 grow. Each pop picks one of the switched-on effects (seeded, never the same one
// twice in a row while another is on). Every effect ends with the camera hidden at the placement's own size, centre and
// tilt, and the glow at 0; switching off mid-pop shows the camera as the scene says at once. The trace is what the tick
// put on the scene item before each frame, read back from the item.
// D491 b: voice bounce, squash and stretch, slide-in, the spotlight (the game layer dims on a big moment) and the review
// fixes: the host's own fail-safe (no decider: the camera shows), a bare {on:false} always applies, neon on the layer's
// own wrapper (never the shared source), no tilt jump when a flip grows back from its exit.
// D491 c: voice rim, card tilt, the V takeover, and the review fixes: the spotlight dim belongs to its pop (an extend
// during its fade-out fades it back in from where it is, no jump), "camera always visible" applies even with bad fields.
// D491 d: the review fixes on 814f75e1 (M1 extends never slow the way in, M2 a restart keeps its level, M3 a render
// stall measured on its own, L4 a switch off mid-pop fades out, L5 the takeover box with the pop scale and its way, L6 the
// tilt clock survives a regrow) and the freeze-zoom (the game frame frozen and zoomed on a kill chain, H and V).
//   node --test app/host/tests/host-campop-fx.test.mjs   (needs the built host and the OBS runtime)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { launchHost, stopHost } from '../lib/launch.mjs';
import { loadIntoHost } from '../lib/project.mjs';
import { REPO_ROOT } from '../lib/config.mjs';
import { allowance, watchTicks } from '../lib/campop-stall.mjs';

const OUT = path.join(REPO_ROOT, 'out', 'host', 'tests');
const GUARDS = JSON.parse(readFileSync(path.join(REPO_ROOT, 'data', 'effects', 'guards.json'), 'utf8'));
const { fromScale, steps, inMs, outMs, anchor } = GUARDS.rules.campop.motion;
const MOTION = { fromScale, steps, inMs, outMs, anchor };
const E = GUARDS.rules.campop.effects;
const nums = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => typeof v === 'number'));
const FX = { punch: nums(E.punch), flip: nums(E.flip), neon: { rimPct: E.neon.rimPct, glowPct: E.neon.glowPct, color: parseInt(E.neon.color.slice(1), 16) },
  bounce: nums(E.bounce), squash: nums(E.squash), slide: nums(E.slide), rim: nums(E.rim), tilt: nums(E.tilt) };
const TAKE = nums(E.takeover);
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
      // D491 c takeover, V only: the game, an info box below the camera, a full-canvas page (not an info box)
      { id: 'gamev', type: 'color', name: 'Game V', source: { color: '#3050a0' }, placements: { v: { visible: true, x: 0, y: 466, width: 1080, height: 1000 } } },
      { id: 'camv', type: 'color', name: 'Facecam V only', source: { color: '#00ff80' }, placements: { v: { visible: true, x: 431, y: 21, width: 521, height: 445 } } },
      { id: 'info', type: 'color', name: 'Counters', source: { color: '#ffff00' }, placements: { v: { visible: true, x: 60, y: 1390, width: 960, height: 160 } } },
      { id: 'page', type: 'color', name: 'Effects page', source: { color: '#101010' }, placements: { v: { visible: true, x: 0, y: 0, width: 1080, height: 1920 } } },
    ] },
  ],
  audio: { tracks: [{ id: 't1', name: 'Track 1' }], sources: [] },
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const status = () => c.call('campop.status', {});
const brief = () => c.call('campop.status', { brief: true }); // D491 e: no trace, no item, no model lock
const setFx = (enabled, extra = {}) => c.call('campop.set', { on: true, alwaysVisible: false, layers: ['cam'], motion: MOTION, fx: { enabled, seed: 7, ...FX }, ...extra });
// at rest or switched off: the placement's own size, centre and tilt, no glow
const base = (it) => Math.abs(it.w - it.baseW) <= 0.3 && Math.abs(it.h - it.baseH) <= 0.3 && Math.abs(it.x - CX) < 0.01 &&
  Math.abs(it.y - CY) < 0.01 && Math.abs(it.rot - it.baseRot) < 0.01 && it.glow === 0;
const ALL = ['grow', 'punch', 'flip', 'neon', 'bounce', 'squash', 'slide', 'rim', 'tilt'];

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
  // D491 e review fix: the first frame must open from the edge within 25 % of inMs; it may be later only by a render
  // stall watched next to the pop whose host-time window it falls in (lib/campop-stall.mjs), at most 300 ms
  const w = watchTicks(brief);
  const { s, tr, mid } = await onePop(['flip'], 'flip');
  const { windows } = await w.stop();
  const first = tr.filter((e) => e.phase === 'in')[0];
  const late = allowance(windows, s.firstMs + first.t);
  if (late) console.log(`flip: first frame at ${first.t} ms after a watched ${late} ms stall`);
  assert.ok(first.t <= E.flip.inMs * 0.25 + late, `first frame at ${first.t} ms (stall ${late} ms)`);
  if (first.t <= E.flip.inMs * 0.25) {
    assert.ok(first.sx < 0.45 && first.sy > 0.85, `opens from the edge: ${first.sx} x ${first.sy}`);
    assert.ok(first.item.w < first.item.baseW * 0.5, `item width ${first.item.w}`);
  } else assert.ok(first.sx < 1 && first.item.w < first.item.baseW, `still opening: ${first.sx}`);
  const ins = tr.filter((e) => e.phase === 'in');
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
      assert.equal(s.item.tiltFilter, false, `${name} ${JSON.stringify(off)}: the tilt filter is removed`);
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

test('D491 c review: the spotlight dim belongs to its pop: an extend during its fade-out fades it back in from where it is (no jump)', async () => {
  await c.call('campop.set', { on: true, alwaysVisible: false, layers: ['cam'], motion: MOTION,
    fx: { enabled: ['grow', 'spotlight'], seed: 7, spotlight: { ...SPOT, cooldownMs: 0, dimLayers: ['bg'] } } });
  await sleep(150);
  const bg = () => c.call('campop.status', { layer: 'bg' }).then((x) => x.item.dim);
  assert.equal((await c.call('campop.testTrigger', { durationMs: 1500, source: 'campop-spotlight-kill' })).spotlight, true);
  await sleep(900);
  let d = await bg();
  assert.ok(d > SPOT.dim - 0.01, `full dim before the fade-out: ${d}`);
  for (let i = 0; i < 60 && d > SPOT.dim * 0.75; i++) { await sleep(10); d = await bg(); } // in the dim's fade-out
  assert.ok(d < SPOT.dim * 0.8 && d > 0, `in the fade-out: ${d}`);
  // what the dim filter holds, read as fast as the RPC allows, from just before the extend to well into the new hold
  // (the trace keeps only phase changes)
  const seen = [{ at: Date.now(), dim: d }];
  const x = await c.call('campop.testTrigger', { durationMs: 1500, source: 'test' }); // a plain trigger lengthens the pop
  assert.equal(x.phase, 'extend');
  while (Date.now() - seen[0].at < 900) seen.push({ at: Date.now(), dim: await bg() });
  // poll to poll the dim moves at most as fast as its smoothstep fades (1.5 x dim / the shorter fade, per ms) plus one
  // frame: never a jump to 0 (a new fade-in) or to full
  const slope = 1.5 * SPOT.dim / Math.min(SPOT.inMs, SPOT.outMs);
  for (let i = 1; i < seen.length; i++) {
    const a = seen[i - 1], b = seen[i];
    assert.ok(Math.abs(b.dim - a.dim) <= slope * (b.at - a.at + 17) + 0.01, `dim ${a.dim} -> ${b.dim} in ${b.at - a.at} ms`);
  }
  assert.ok(seen.every((e) => e.dim > 0), `the dim stays with the lengthened pop: ${seen.map((e) => e.dim)}`);
  assert.ok(seen.at(-1).dim > SPOT.dim - 0.01, `back to the full dim: ${seen.map((e) => e.dim)}`);
  await sleep(1200);
  assert.equal(await bg(), 0, 'bright after the pop');
  writeFileSync(path.join(OUT, 'campop-fx-spot-extend.json'), `${JSON.stringify(seen.map((e) => ({ ms: e.at - seen[0].at, dim: e.dim })), null, 1)}\n`);
  await c.call('campop.set', { on: false });
});

test('D491 c review: "camera always visible" applies even with bad fields next to it', async () => {
  await setFx(['punch']);
  await c.call('campop.testTrigger', { durationMs: DURATION });
  await sleep(200);
  await assert.rejects(c.call('campop.set', { on: true, alwaysVisible: true, layers: ['cam'], fx: { enabled: ['spin'] } }), (e) => e.code === -32602);
  await sleep(100);
  const s = await status();
  assert.equal(s.alwaysVisible, true, 'applied');
  assert.equal(s.up, false);
  assert.equal(s.item.visible, true);
  assert.ok(base(s.item), JSON.stringify(s.item));
  await c.call('campop.set', { on: true, alwaysVisible: true });
  assert.equal((await status()).alwaysVisible, true, 'the bare form the studio sends is accepted');
});

test('voice rim (D491 c): the neon edge follows the mic level, smoothed; no level = the full glow; within min..1', async () => {
  await setFx(['rim']);
  await sleep(100);
  assert.equal((await status()).item.neonFilter, true, 'the rim uses the neon filter');
  await c.call('campop.testVoice', { level: null });
  await c.call('campop.testTrigger', { durationMs: 4000 });
  await sleep(700);
  let s = await status();
  assert.equal(s.effect, 'rim');
  assert.equal(s.item.glow, 1, 'no mic level: the full glow');
  await c.call('campop.testVoice', { level: E.bounce.floor }); // quiet
  await sleep(E.rim.releaseMs * 3);
  s = await status();
  assert.ok(Math.abs(s.item.glow - E.rim.min) < 0.08, `quiet: about min ${E.rim.min}: ${s.item.glow}`);
  const gs = [];
  for (let i = 0; i < 12; i++) { // a choppy voice: the glow must not jump with it
    await c.call('campop.testVoice', { level: i % 2 ? E.bounce.floor : E.bounce.ceil });
    await sleep(50);
    gs.push((await status()).item.glow);
  }
  for (let i = 1; i < gs.length; i++) assert.ok(Math.abs(gs[i] - gs[i - 1]) < 0.45, `smooth: ${gs}`);
  assert.ok(gs.every((g) => g >= E.rim.min - 0.01 && g <= 1 + 1e-6), `within min..1: ${gs}`);
  await c.call('campop.testVoice', { level: E.bounce.ceil });
  await sleep(E.rim.attackMs * 5);
  s = await status();
  assert.ok(s.item.glow > 0.9, `loud: near full: ${s.item.glow}`);
  assert.ok(base({ ...s.item, glow: 0 }), 'the rim moves nothing');
  await c.call('campop.testVoice', { level: null });
  await sleep(3800);
  s = await status();
  assert.equal(s.up, false);
  assert.equal(s.item.glow, 0, 'no glow at rest');
});

test('card tilt (D491 c): turns in from yawDeg to flat, sways within swayDeg with a sheen sweep, inside its own box; ends flat at base', async () => {
  await setFx(['tilt']);
  await sleep(100);
  let s = await status();
  assert.equal(s.item.tiltFilter, true, 'filter added by campop.set (not on the tick)');
  assert.equal(s.item.tiltOn, 0, 'off at rest (the filter is skipped)');
  const { tr, mid } = await onePop(['tilt'], 'tilt');
  const ins = tr.filter((e) => e.phase === 'in');
  assert.ok(ins[0].yaw <= -E.tilt.yawDeg * 0.5 || ins[0].t > E.tilt.inMs * 0.3, `comes in turned: ${ins[0].yaw} at ${ins[0].t} ms`);
  for (const e of tr) {
    assert.ok(Math.abs(e.yaw) <= E.tilt.yawDeg + 1e-6 && Math.abs(e.pitch) <= E.tilt.pitchDeg + 1e-6, `angles ${e.yaw}, ${e.pitch}`);
    if (e.item) assert.ok(e.item.w <= e.item.baseW + 0.3 && e.item.h <= e.item.baseH + 0.3, 'inside its own box');
  }
  // the trace keeps only phase changes: the hold is read from the status samples (every 100 ms for the first 1.4 s)
  const hold = mid.filter((m) => m.phase === 'hold');
  assert.ok(hold.length >= 5, `hold samples: ${hold.length}`);
  assert.ok(hold.every((m) => Math.abs(m.yaw) <= E.tilt.swayDeg + 0.01), `the sway stays within swayDeg: ${hold.map((m) => m.yaw)}`);
  assert.ok(hold.some((m) => Math.abs(m.yaw) > 0.5), `it sways: ${hold.map((m) => m.yaw)}`);
  // the sheen band crosses the card from -0.3 to 1.3 (just off each side) in sheenMs, from the start of the hold
  const sheens = hold.filter((m) => m.sheen > -0.5);
  assert.ok(sheens.length >= 2 && sheens.every((m) => m.sheen <= 1.3 + 1e-6), `a sheen sweep while up: ${hold.map((m) => m.sheen)}`);
  assert.ok(sheens.every((m, i) => i === 0 || m.sheen > sheens[i - 1].sheen), 'one way across');
  assert.ok(mid.some((m) => m.phase !== 'rest' && m.item.tiltOn === 1), 'the filter is on while up');
  const rest = tr.find((e) => e.phase === 'rest');
  assert.ok(base(rest.item), JSON.stringify(rest.item));
  s = await status();
  assert.equal(s.item.tiltOn, 0, 'off again at rest');
});

test('V takeover (D491 c): on a big moment the V camera grows over the game only, never over an info box; H untouched; back at base', async () => {
  await c.call('campop.set', { on: true, alwaysVisible: false, layers: ['cam', 'camv'], motion: MOTION,
    fx: { enabled: ['grow', 'takeover'], seed: 7, takeover: { ...TAKE, cooldownMs: 4000, underLayers: ['gamev'] } } });
  await sleep(150);
  const v = () => c.call('campop.status', { layer: 'camv' }).then((x) => x.item);
  assert.equal((await c.call('campop.testTrigger', { durationMs: 5000, source: 'test' })).takeover, false, 'a plain pop: no takeover');
  await sleep(1000);
  assert.ok(Math.abs((await v()).w - (await v()).baseW) <= 0.3, 'plain pop: the V camera keeps its size');
  await sleep(4300);
  const r = await c.call('campop.testTrigger', { durationMs: 5000, source: 'campop-spotlight-chat' });
  assert.equal(r.takeover, true);
  await sleep(TAKE.inMs + 250);
  const big = await v();
  const box = { x: big.x - big.w / 2, y: big.y - big.h / 2, w: big.w, h: big.h };
  const info = { x: 60, y: 1390, w: 960, h: 160 };
  assert.ok(big.w > big.baseW * 1.5, `grew: ${big.w} of ${big.baseW}`);
  assert.ok(big.w <= 1080 * TAKE.maxPct / 100 + 1 && big.h <= 1920 * TAKE.maxPct / 100 + 1, 'at most maxPct of the canvas');
  assert.ok(Math.abs(big.w / big.h - big.baseW / big.baseH) < 0.01, 'its own shape');
  assert.ok(box.x >= -0.5 && box.y >= -0.5 && box.x + box.w <= 1080.5 && box.y + box.h <= 1920.5, `inside the canvas: ${JSON.stringify(box)}`);
  const overlap = Math.max(0, Math.min(box.x + box.w, info.x + info.w) - Math.max(box.x, info.x)) * Math.max(0, Math.min(box.y + box.h, info.y + info.h) - Math.max(box.y, info.y));
  assert.ok(overlap < 1, `never over the info box: ${JSON.stringify(box)}`);
  const h = await status(); // the H camera: a plain pop
  assert.ok(Math.abs(h.item.w - h.item.baseW) <= 0.3, 'H keeps its size');
  await sleep(5000);
  const s = await status();
  assert.equal(s.up, false);
  const back = await v();
  assert.ok(Math.abs(back.w - back.baseW) <= 0.3 && Math.abs(back.x - back.baseX) < 0.01 && Math.abs(back.y - back.baseY) < 0.01, `back at base: ${JSON.stringify(back)}`);
  // timing from the trace (the V item is not in it; the take strength is): in <= inMs, out <= outMs, one rise and one fall
  const tk = s.trace.filter((e) => e.phase);
  const t0 = s.trace.filter((e) => e.event === 'start' && e.takeover).at(-1)?.t ?? s.trace.filter((e) => e.event === 'start').at(-1).t;
  const full = tk.find((e) => e.t >= t0 && e.take >= 0.999);
  assert.ok(full && full.t - t0 <= TAKE.inMs + 50, `full by ${full?.t - t0} ms`);
  // the trace keeps the takeover's edges: its start, full size, the way back starting and its end
  const leave = tk.find((e) => e.t > full.t && e.take < 0.999);
  const gone = tk.find((e) => leave && e.t >= leave.t && e.take === 0);
  assert.ok(leave && Math.abs(leave.t - full.t - TAKE.holdMs) <= TAKE.inMs + 100, `held ${leave?.t - full.t} ms`);
  assert.ok(gone && gone.t - leave.t <= TAKE.outMs + 50, `back ${gone?.t - leave?.t} ms after it began to go`);
  assert.equal(s.takeovers, 1);
  writeFileSync(path.join(OUT, 'campop-fx-takeover-trace.json'), `${JSON.stringify(s.trace, null, 1)}\n`);
  await c.call('campop.set', { on: false });
});

// ---- D491 d: the review fixes on 814f75e1 and the freeze-zoom ----
const FRZ = nums(E.freeze);
const bigSet = (fx, extra = {}) => c.call('campop.set', { on: true, alwaysVisible: false, layers: ['cam', 'camv'], motion: MOTION,
  fx: { seed: 7, spotlight: { ...SPOT, cooldownMs: 0, dimLayers: ['bg'] }, takeover: { ...TAKE, cooldownMs: 0, underLayers: ['gamev'] },
    freeze: { ...FRZ, cooldownMs: 0, layers: ['bg', 'gamev'] }, ...FX, ...fx }, ...extra });
// poll fn() for ms; each sample gets ms since the start
async function poll(ms, fn, every = 15) {
  const t0 = Date.now();
  const seen = [];
  while (Date.now() - t0 < ms) { const v = await fn(); seen.push({ ms: Date.now() - t0, ...v }); await sleep(every); }
  return seen;
}
const boxOf = (it) => ({ x: it.x - it.w / 2, y: it.y - it.h / 2, w: it.w, h: it.h });
const overlap = (a, b) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
const INFO = { x: 60, y: 1390, w: 960, h: 160 };

test('D491 d review (M1): extends every 150 ms never slow the way in: the dim and the takeover are full within 600 ms', async () => {
  await bigSet({ enabled: ['grow', 'spotlight', 'takeover'] });
  await sleep(150);
  const r = await c.call('campop.testTrigger', { durationMs: 1500, source: 'campop-spotlight-kill' });
  assert.ok(r.spotlight && r.takeover, JSON.stringify(r));
  // D491 e: in host time from the trigger (hostMs - firstMs), so a slow call never reads as a slow fade
  const t0 = Date.now();
  let next = t0 + 150;
  const seen = [];
  while (Date.now() - t0 < 750) {
    if (Date.now() >= next) { assert.equal((await c.call('campop.testTrigger', { durationMs: 1500, source: 'test' })).phase, 'extend'); next += 150; }
    const s = await brief();
    seen.push({ ms: s.hostMs - s.firstMs, dim: s.dim, take: s.take });
    await sleep(10);
  }
  const fullDim = seen.find((e) => e.dim >= SPOT.dim - 0.005);
  const fullTake = seen.find((e) => e.take >= 0.995);
  assert.ok(fullDim && fullDim.ms <= 600, `dim full at ${fullDim?.ms} ms: ${seen.map((e) => e.dim)}`);
  assert.ok(fullTake && fullTake.ms <= 600, `takeover full at ${fullTake?.ms} ms: ${seen.map((e) => e.take)}`);
  for (let i = 1; i < seen.length; i++) assert.ok(seen[i].dim >= seen[i - 1].dim - 1e-6 && seen[i].take >= seen[i - 1].take - 1e-6, `never back down on the way in at ${seen[i].ms} ms`);
  writeFileSync(path.join(OUT, 'campop-fx-m1-extends.json'), `${JSON.stringify(seen, null, 1)}\n`);
  await sleep(2200);
  await c.call('campop.set', { on: false });
});

test('D491 d review (M2): a spotlight or takeover that starts again on the pop it still shows on keeps its level (no snap)', async () => {
  // the reviewer's edge configs: a cooldown shorter than the pop (the guards now refuse them; the host must not snap)
  await bigSet({ enabled: ['grow', 'spotlight', 'takeover'], spotlight: { ...SPOT, cooldownMs: 1000, dimLayers: ['bg'] },
    takeover: { ...TAKE, holdMs: 30000, cooldownMs: 1000, underLayers: ['gamev'] } });
  await sleep(150);
  assert.ok((await c.call('campop.testTrigger', { durationMs: 6000, source: 'campop-spotlight-kill' })).spotlight);
  await sleep(1500);
  const before = await brief();
  assert.ok(before.dim > SPOT.dim - 0.01 && before.take > 0.99, JSON.stringify(before));
  const again = await c.call('campop.testTrigger', { durationMs: 6000, source: 'campop-spotlight-chat' });
  assert.ok(again.spotlight && again.takeover, 'both start again (cooldown passed)');
  const seen = await poll(600, async () => { const s = await brief(); return { dim: s.dim, take: s.take }; });
  assert.ok(seen.every((e) => e.dim > SPOT.dim - 0.01 && e.take > 0.99), `kept: ${JSON.stringify(seen)}`);
  await c.call('campop.set', { on: false });
});

test('D491 d review (L4): a switch turned off mid-pop fades its look out (no one-frame snap); its filter stays until the pop ends', async () => {
  await bigSet({ enabled: ['neon', 'spotlight', 'takeover', 'freeze'] });
  await sleep(150);
  const r = await c.call('campop.testTrigger', { durationMs: 5000, source: 'campop-spotlight-kill' });
  assert.equal(r.effect, 'neon');
  assert.ok(r.spotlight && r.takeover && r.freeze, JSON.stringify(r));
  await sleep(900);
  const bg = () => c.call('campop.status', { layer: 'bg' }).then((x) => x.item);
  let s = await status();
  assert.ok(s.item.glow > 0.9 && (await bg()).dim > SPOT.dim - 0.01 && s.take > 0.99, 'all showing');
  // every pop switch off at once (the master stays on)
  await bigSet({ enabled: ['grow'] });
  const OUTN = MOTION.outMs;
  // D491 e: what the tick applied (the camera's glow on its item, the Sample's dim, take and freeze: the values the
  // filters and the V item got) at the host time it applied them
  const seen = await poll(Math.max(SPOT.outMs, TAKE.outMs, FRZ.outMs, OUTN) + 250, async () => {
    const a = await status();
    const b = await bg();
    return { at: a.appliedMs, glow: a.item.glow, take: a.applied.take, dim: a.applied.dim, freeze: a.applied.freeze,
      dimFilter: b.dimFilter, freezeFilter: b.freezeFilter, neonFilter: a.item.neonFilter, lingering: a.lingering };
  });
  const slope = (k, peak, out) => (e0, e1) => Math.abs(e1[k] - e0[k]) <= 1.5 * peak / out * (e1.at - e0.at) + 0.01;
  const checks = [['glow', 1, OUTN], ['dim', SPOT.dim, SPOT.outMs], ['take', 1, TAKE.outMs], ['freeze', 1, FRZ.outMs]];
  for (const [k, peak, out] of checks) {
    const ok = slope(k, peak, out);
    for (let i = 1; i < seen.length; i++) assert.ok(ok(seen[i - 1], seen[i]), `${k}: ${seen[i - 1][k]} -> ${seen[i][k]} in ${seen[i].at - seen[i - 1].at} host ms`);
    assert.ok(seen[0][k] > 0.3 * peak, `${k} still showing just after the switch: ${seen[0][k]}`);
    assert.equal(seen.at(-1)[k], 0, `${k} faded out`);
  }
  assert.ok(seen.every((e) => e.dimFilter && e.freezeFilter && e.neonFilter), 'the filters stay while the pop is up');
  assert.equal(seen[0].lingering, true);
  s = await status();
  assert.equal(s.up, true, 'the pop itself goes on');
  await sleep(5000);
  assert.equal((await status()).up, false);
  await c.call('campop.testTrigger', { durationMs: 300, source: 'test' }); // the next trigger after the pop ended drops them
  const after = await bg();
  assert.equal(after.dimFilter, false, 'dim filter gone after the pop');
  assert.equal(after.freezeFilter, false, 'freeze filter gone after the pop');
  assert.equal(after.freezeBytes, 0);
  assert.equal((await status()).lingering, false);
  writeFileSync(path.join(OUT, 'campop-fx-l4-switch-off.json'), `${JSON.stringify(seen, null, 1)}\n`);
  await sleep(800);
  await c.call('campop.set', { on: false });
});

test('D491 d review (L5): with a punch on, the V takeover box (pop scale and the way from the camera) never covers the info box', async () => {
  await bigSet({ enabled: ['punch', 'takeover'] });
  await sleep(150);
  // D491 e review fix: the item and the Sample the tick applied to it, read together (under the model lock): never the
  // take worked out at the time of the call
  const v = () => c.call('campop.status', { layer: 'camv' }).then((x) => ({ ...x.item, take: x.applied?.take ?? 0 }));
  const r = await c.call('campop.testTrigger', { durationMs: 4500, source: 'campop-spotlight-chat' });
  assert.equal(r.takeover, true);
  const seen = await poll(4800, v, 10);
  writeFileSync(path.join(OUT, 'campop-fx-l5-takeover.json'), `${JSON.stringify(seen, null, 1)}\n`);
  for (const it of seen) {
    const b = boxOf(it);
    assert.ok(overlap(b, INFO) < 1, `over the info box at ${it.ms} ms (take ${it.take}): ${JSON.stringify(b)}`);
  }
  const full = seen.filter((it) => it.take >= 0.999);
  assert.ok(full.length > 5, 'the takeover was held');
  const maxW = 1080 * TAKE.maxPct / 100 + 1, maxH = 1920 * TAKE.maxPct / 100 + 1;
  for (const it of full) {
    const b = boxOf(it);
    assert.ok(b.x >= -0.5 && b.y >= -0.5 && b.x + b.w <= 1080.5 && b.y + b.h <= 1920.5, `inside the canvas at ${it.ms} ms: ${JSON.stringify(b)}`);
    assert.ok(it.w <= maxW && it.h <= maxH, `no punch overshoot past the box at full take: ${it.w} x ${it.h}`);
    assert.ok(Math.abs(it.x - full[0].x) < 0.5 && Math.abs(it.y - full[0].y) < 0.5, `no shake at full take: ${it.x}, ${it.y} at ${it.ms} ms`);
  }
  await sleep(300);
  await c.call('campop.set', { on: false });
});

test('D491 d review (L6): a regrow never moves the tilt sway or the sheen (no jump)', async () => {
  await setFx(['tilt']);
  await sleep(100);
  await c.call('campop.testTrigger', { durationMs: 2600 });
  await sleep(2600 - E.tilt.outMs - 200);
  // D491 e: host time (hostMs); the extend goes in once the host says the pop is in its out
  const seen = [];
  const t0 = Date.now();
  let extended = false;
  while (Date.now() - t0 < 1500 && (!extended || seen.at(-1).ms - seen.find((e) => e.ext)?.ms < 700)) {
    const s = await brief();
    const ext = !extended && s.phase === 'out' && seen.filter((e) => e.phase === 'out').length >= 2;
    seen.push({ ms: s.hostMs, yaw: s.yaw, sheen: s.sheen, phase: s.phase, ext });
    if (ext) { assert.equal((await c.call('campop.testTrigger', { durationMs: 2600 })).phase, 'extend'); extended = true; }
    await sleep(5);
  }
  assert.ok(extended, `extended during the out: ${seen.map((e) => e.phase)}`);
  assert.ok(seen.some((e) => e.phase === 'out') && seen.some((e, i) => i > 0 && e.phase !== 'out' && seen[i - 1].phase === 'out'), `grew back from its out: ${seen.map((e) => e.phase)}`);
  const T = E.tilt;
  const yawSlope = 2 * Math.PI * T.swayDeg / T.swayMs + 1.5 * 2 * T.yawDeg / T.inMs;
  for (let i = 1; i < seen.length; i++) {
    const a = seen[i - 1], b = seen[i];
    assert.ok(Math.abs(b.yaw - a.yaw) <= yawSlope * (b.ms - a.ms) + 0.05, `yaw ${a.yaw} -> ${b.yaw} in ${b.ms - a.ms} host ms`);
    if (a.sheen > -0.5 && b.sheen > -0.5) assert.ok(b.sheen >= a.sheen - 1e-6, `the sheen never runs back: ${a.sheen} -> ${b.sheen}`);
  }
  writeFileSync(path.join(OUT, 'campop-fx-l6-regrow.json'), `${JSON.stringify(seen, null, 1)}\n`);
  await sleep(2800);
});

test('freeze-zoom (D491 d): a kill chain freezes the game layers (H and V), zooms in < 600 ms, back < 400 ms; the copy is freed', async () => {
  await bigSet({ enabled: ['grow', 'freeze'], freeze: { ...FRZ, cooldownMs: 6000, layers: ['bg', 'gamev'] } });
  await sleep(150);
  const item = (layer) => c.call('campop.status', { layer }).then((x) => x.item);
  for (const l of ['bg', 'gamev']) {
    const it = await item(l);
    assert.equal(it.freezeFilter, true, `${l}: a freeze filter on the game layer`);
    assert.equal(it.sharedFilters, 0, `${l}: on its own wrapper`);
    assert.equal(it.freezeIndex, it.filters - 1, `${l}: the innermost filter`);
    assert.deepEqual([it.freeze, it.freezeBytes], [0, 0], `${l}: off and no copy at rest`);
  }
  assert.equal((await status()).item.freezeFilter, false, 'the camera never freezes');
  assert.equal((await c.call('campop.status', { layer: 'alert' })).item.freezeFilter, false, 'an overlay never freezes');
  assert.equal((await c.call('campop.testTrigger', { durationMs: 1000, source: 'test' })).freeze, false, 'a plain pop: no freeze');
  assert.equal((await c.call('campop.testTrigger', { durationMs: 1000, source: 'campop-spotlight-chat' })).freeze, false, 'a chat big moment: no freeze');
  await sleep(1800);
  // D491 e review fix: the timing is read from the host's own record of every freeze frame as applied to its filters
  // (freezeTrace, host time); a frame may be late only inside a render stall watched next to it (lib/campop-stall.mjs).
  // The copies (bytes) are read from the filters, never eased.
  const freezes0 = (await brief()).freezes; // the host's count for this session (the L4 test froze once too)
  const w = watchTicks(brief);
  const r = await c.call('campop.testTrigger', { durationMs: 4000, source: 'campop-freeze-kill' });
  assert.equal(r.freeze, true);
  const bytes = await poll(FRZ.inMs + FRZ.holdMs + FRZ.outMs + 400, async () => {
    const [h, v] = await Promise.all([item('bg'), item('gamev')]);
    return { h: h.freezeBytes, v: v.freezeBytes };
  }, 20);
  const s = await status();
  const { windows } = await w.stop();
  const z = s.freezeTrace;
  writeFileSync(path.join(OUT, 'campop-fx-freeze.json'), `${JSON.stringify({ freezeTrace: z, firstMs: s.firstMs, windows, bytes }, null, 1)}\n`);
  const late = (e) => allowance(windows, s.firstMs + e.t);
  const SL = 2 * 1000 / 60 + 10; // the first frame at or after its time, plus one on a busy machine
  const on = z.filter((e) => e.freeze > 0);
  assert.ok(on.length > 10, `frozen for a while: ${on.length} frames`);
  assert.ok(on[0].t <= SL + late(on[0]), `frozen from the first frames: ${on[0].t} ms`);
  const zFull = z.find((e) => e.zoom >= FRZ.zoom - 1e-4);
  assert.ok(zFull && zFull.t <= FRZ.inMs + SL + late(zFull) && zFull.t < 600, `zoomed in by ${zFull?.t} ms`);
  const leave = z.find((e) => e.t > zFull.t && e.freeze < 0.9999);
  const gone = z.find((e) => leave && e.t >= leave.t && e.freeze === 0);
  assert.ok(leave && gone, 'it goes back to the live picture');
  assert.ok(gone.t - leave.t < 400 && gone.t - leave.t <= FRZ.outMs + SL + late(gone), `back in ${gone.t - leave.t} ms`);
  assert.ok(Math.abs(leave.t - FRZ.inMs - FRZ.holdMs) <= SL + late(leave), `left at ${leave.t} ms`);
  // frame to frame in host time: the zoom moves no faster than its smoothstep (1.5 x range / the shorter fade), so a
  // late frame may move further, never jump
  const slope = 1.5 * (FRZ.zoom - 1) / Math.min(FRZ.inMs, FRZ.outMs);
  for (let i = 1; i < z.length; i++) assert.ok(Math.abs(z[i].zoom - z[i - 1].zoom) <= slope * (z[i].t - z[i - 1].t) + 1e-3, `the zoom never jumps: ${z[i - 1].zoom} -> ${z[i].zoom} in ${z[i].t - z[i - 1].t} ms`);
  const hBytes = Math.max(...bytes.map((e) => e.h)), vBytes = Math.max(...bytes.map((e) => e.v));
  assert.ok(hBytes > 0 && vBytes > 0, `one copy per canvas: H ${hBytes} B, V ${vBytes} B`);
  await sleep(150);
  for (const l of ['bg', 'gamev']) assert.equal((await item(l)).freezeBytes, 0, `${l}: the copy is freed when the freeze ends`);
  assert.equal((await c.call('campop.testTrigger', { durationMs: 1000, source: 'campop-freeze-kill' })).freeze, false, 'inside its cooldown');
  const st = await status();
  assert.equal(st.freezes - freezes0, 1, 'one freeze');
  assert.equal(st.freezeOn, true);
  console.log(`freeze-zoom: copies H ${hBytes} B + V ${vBytes} B = ${((hBytes + vBytes) / 1048576).toFixed(1)} MiB while frozen`);
  // switched off: the filters go (no pop up), nothing is left in GPU memory
  await sleep(1500);
  await bigSet({ enabled: ['grow'] });
  await sleep(100);
  for (const l of ['bg', 'gamev']) {
    const it = await item(l);
    assert.deepEqual([it.freezeFilter, it.freezeBytes], [false, 0], `${l}: off = no filter, no copy`);
  }
  await c.call('campop.set', { on: false });
});
