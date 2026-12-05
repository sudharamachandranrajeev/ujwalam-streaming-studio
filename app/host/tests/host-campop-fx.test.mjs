// SPDX-License-Identifier: GPL-3.0-or-later
// Camera pop effects in the host (D491; app/host/src/campop.h, studio_campop.cpp): zoom punch + shake, flip + swing,
// neon frame + glow, next to the D487 grow. Each pop picks one of the switched-on effects (seeded, never the same one
// twice in a row while another is on). Every effect ends with the camera hidden at the placement's own size, centre and
// tilt, and the glow at 0; switching off mid-pop shows the camera as the scene says at once. The trace is what the tick
// put on the scene item before each frame, read back from the item.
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
const FX = { punch: nums(E.punch), flip: nums(E.flip), neon: { rimPct: E.neon.rimPct, glowPct: E.neon.glowPct, color: parseInt(E.neon.color.slice(1), 16) } };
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

before(async () => {
  mkdirSync(OUT, { recursive: true });
  h = await launchHost({ dataDir: mkdtempSync(path.join(OUT, 'campopfx-')), extraArgs: ['--headless', '--test-hooks'], env: { UJWALAM_HEADLESS: '1' } });
  c = h.client;
  await loadIntoHost(c, PROJECT);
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
  const first = tr.find((e) => e.phase === 'in');
  assert.ok(first.sx < 0.45 && first.sy > 0.85, `opens from the edge: ${first.sx} x ${first.sy}`);
  assert.ok(first.rot < 0, 'comes in tilted');
  assert.ok(first.item.w < first.item.baseW * 0.5, `item width ${first.item.w}`);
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
  for (const name of ['grow', 'punch', 'flip', 'neon']) {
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
