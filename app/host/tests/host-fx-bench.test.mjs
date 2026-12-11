// SPDX-License-Identifier: GPL-3.0-or-later
// ujwalam-host: render cost of the layer effects (D291 proposed). Opt-in: it loads the GPU for about a minute.
//   UJWALAM_FX_BENCH=1 node --test --test-timeout=600000 app/host/tests/host-fx-bench.test.mjs
// Six full-canvas 1920x1080 image layers per run, all with the same effect, no output running. Reports the host's
// average frame time (obs_get_average_frame_time_ns: the render thread's time per frame, CPU side; the GPU works
// asynchronously, so this is an approximation of GPU cost) and NVML GPU load, each against a run without effects.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { launchHost, stopHost } from '../lib/launch.mjs';
import { loadIntoHost } from '../lib/project.mjs';
import { REPO_ROOT, HOST_DIR } from '../lib/config.mjs';

const RUN = process.env.UJWALAM_FX_BENCH === '1';
const OUT = path.join(REPO_ROOT, 'out', 'host', 'tests');
const LAYERS = 6;
const WARM_MS = 2000;
const SAMPLE_MS = 4000;
let h;
let c;
let media;

function ffmpeg(args) {
  const r = spawnSync(process.env.FFMPEG || 'ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { encoding: 'utf8', windowsHide: true });
  assert.equal(r.status, 0, r.stderr);
}

before(async () => {
  if (!RUN) return;
  mkdirSync(OUT, { recursive: true });
  media = mkdtempSync(path.join(OUT, 'bench-'));
  ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=1', '-frames:v', '1', path.join(media, 'frame.png')]);
  ffmpeg(['-f', 'lavfi', '-i', "nullsrc=s=1920x1080,format=gray,geq=lum='X*255/W'", '-frames:v', '1', path.join(media, 'mask.png')]);
  writeFileSync(path.join(media, 'invert.cube'), ['LUT_3D_SIZE 2',
    ...Array.from({ length: 8 }, (_, i) => [i & 1, (i >> 1) & 1, (i >> 2) & 1].map((v) => (1 - v).toFixed(1)).join(' '))].join('\n') + '\n');
  h = await launchHost({ dataDir: mkdtempSync(path.join(OUT, 'data-')), project: path.join(HOST_DIR, 'projects', 'test-card.project.json') });
  c = h.client;
});

after(async () => {
  if (h) await stopHost(h);
});

const file = (rel) => ({ base: 'media', rel });
const CASES = [
  ['none', null],
  ['blur 20 (existing, reference)', { type: 'blur', strength: 20 }],
  ['sharpen', { type: 'sharpen', amount: 0.3 }],
  ['vignette', { type: 'vignette', amount: 0.6, size: 0.4, softness: 0.4, color: '#000000' }],
  ['grain', { type: 'grain', amount: 0.3, size: 2 }],
  ['pixelate', { type: 'pixelate', size: 24 }],
  ['posterize', { type: 'posterize', levels: 6 }],
  ['lut (.cube)', { type: 'lut', file: file('invert.cube'), amount: 1 }],
  ['mirror', { type: 'mirror' }],
  ['circleMask + ring', { type: 'circleMask', feather: 2, borderWidth: 3, borderColor: '#ffffff' }],
  ['roundMask', { type: 'roundMask', radius: 10, feather: 1, borderWidth: 0, borderColor: '#ffffff' }],
  ['opacity', { type: 'opacity', opacity: 0.8 }],
  ['blendMultiply', { type: 'blendMultiply', opacity: 1 }],
  ['gradientMask', { type: 'gradientMask', angle: 90, start: 0.6, end: 1 }],
  ['imageMask', { type: 'imageMask', file: file('mask.png'), channel: 'luma', invert: false, feather: 0 }],
  // D445 realism looks (RL2): the largest sizes the looks use and the most the schema allows
  ['bloom size 5 (looks)', { type: 'bloom', amount: 0.45, threshold: 0.6, size: 5 }],
  ['bloom size 20 (max)', { type: 'bloom', amount: 0.45, threshold: 0.6, size: 20 }],
  ['clarity size 2.5 (looks)', { type: 'clarity', amount: 0.45, size: 2.5 }],
  ['clarity size 20 (max)', { type: 'clarity', amount: 0.45, size: 20 }],
  ['chromatic', { type: 'chromatic', amount: 0.3 }]
];

function doc(effect) {
  return {
    version: 1, id: 'fx-bench', name: 'FX bench', activeScene: 'main',
    canvases: [{ id: 'h', width: 1920, height: 1080, fps: 60 }], devices: [], overlays: [], outputs: [],
    scenes: [{ id: 'main', name: 'Main', layers: Array.from({ length: LAYERS }, (_, i) => ({
      id: `l${i}`, type: 'image', name: `L${i}`, source: { file: file('frame.png') }, ...(effect ? { effects: [effect] } : {}),
      placements: { h: { visible: true, x: 0, y: 0, width: 1920, height: 1080 } }
    })) }],
    audio: { tracks: [{ id: 't1', name: 'Track 1' }], sources: [] }
  };
}

async function measure() {
  await new Promise((res) => setTimeout(res, WARM_MS));
  const ft = [], gpu = [];
  for (let t = 0; t < SAMPLE_MS; t += 250) {
    const s = await c.call('host.status');
    ft.push(s.render.avgFrameTimeMs);
    if (typeof s.gpuPct === 'number') gpu.push(s.gpuPct);
    await new Promise((res) => setTimeout(res, 250));
  }
  const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
  return { frameMs: avg(ft), gpuPct: avg(gpu) };
}

test('render cost per effect: 6 full-canvas 1080p layers', { skip: !RUN && 'set UJWALAM_FX_BENCH=1' }, async () => {
  const rows = [];
  for (const [name, effect] of CASES) {
    const r = await loadIntoHost(c, doc(effect), { bases: { media } });
    assert.deepEqual(r.unavailable, [], name);
    rows.push({ name, ...(await measure()) });
  }
  const base = rows[0];
  const f = (v, d = 2) => (v == null ? 'n/a' : v.toFixed(d));
  console.log(`| effect | frame ms | +ms vs none | +ms per layer | GPU % |`);
  console.log(`|---|---|---|---|---|`);
  for (const r of rows) {
    const d = r.frameMs - base.frameMs;
    console.log(`| ${r.name} | ${f(r.frameMs, 3)} | ${f(d, 3)} | ${f(d / LAYERS, 3)} | ${f(r.gpuPct, 0)} |`);
  }
  for (const r of rows) assert.ok(r.frameMs < 1000 / 60, `${r.name}: ${r.frameMs} ms fits a 60 fps frame`);
});

// D331 game backdrop: the alpha scene's shape on both canvases. A 1920x1080 still stands in for the game capture (H
// framed game; V framed game = a duplicate of it, as the alpha build does), then the two full-canvas blurred
// duplicates behind them: H strength 71 (no crop), V strength 40 (crop 656 left/right). Before = game layers only.
function backdropDoc(withBackdrop) {
  const px = (c, o) => ({ [c]: { visible: true, ...o } });
  const layers = [];
  if (withBackdrop) {
    layers.push({ id: 'bd-h', type: 'duplicate', name: 'Backdrop H', source: { layer: 'game' }, effects: [{ type: 'blur', strength: 71 }], placements: px('h', { x: 0, y: 0, width: 1920, height: 1080 }) });
    layers.push({ id: 'bd-v', type: 'duplicate', name: 'Backdrop V', source: { layer: 'game' }, effects: [{ type: 'blur', strength: 40 }], placements: px('v', { x: 0, y: 0, width: 1080, height: 1920, crop: { left: 656, right: 656 } }) });
  }
  layers.push({ id: 'game', type: 'image', name: 'Game', source: { file: file('frame.png') }, placements: px('h', { x: 468, y: 31, width: 1418, height: 978, crop: { left: 177, right: 177 } }) });
  layers.push({ id: 'game-v', type: 'duplicate', name: 'Game V', source: { layer: 'game' }, placements: px('v', { x: 0, y: 458, width: 1080, height: 935, crop: { left: 336, right: 336 } }) });
  return {
    version: 1, id: 'fx-bench-bd', name: 'FX bench backdrop', activeScene: 'main',
    canvases: [{ id: 'h', width: 1920, height: 1080, fps: 60 }, { id: 'v', width: 1080, height: 1920, fps: 60 }], devices: [], overlays: [], outputs: [],
    scenes: [{ id: 'main', name: 'Main', layers }],
    audio: { tracks: [{ id: 't1', name: 'Track 1' }], sources: [] }
  };
}

test('game backdrop (D331): H + V full-canvas blurred duplicates, before/after', { skip: !RUN && 'set UJWALAM_FX_BENCH=1' }, async () => {
  const rows = [];
  // twice each, alternating, so a drift of the idle GPU clock shows up as a spread between the runs
  for (const [name, bd] of [['game only (before)', false], ['game + backdrops (after)', true], ['game only (before)', false], ['game + backdrops (after)', true]]) {
    const r = await loadIntoHost(c, backdropDoc(bd), { bases: { media } });
    assert.deepEqual(r.unavailable, [], name);
    rows.push({ name, ...(await measure()) });
  }
  const f = (v, d = 2) => (v == null ? 'n/a' : v.toFixed(d));
  console.log(`| run | frame ms | GPU % |`);
  console.log(`|---|---|---|`);
  for (const r of rows) console.log(`| ${r.name} | ${f(r.frameMs, 3)} | ${f(r.gpuPct, 0)} |`);
  for (const r of rows) assert.ok(r.frameMs < 1000 / 60, `${r.name}: ${r.frameMs} ms fits a 60 fps frame`);
});

// D445 realism looks (RL2): every look of data/looks on the alpha scene shape above (game + H and V blurred backdrops),
// as Make realism scene grades it: the look's effects after the game layers' own, only its backdrop types on the
// blurred copies. Before = the same scene without a look. Two passes, so idle-clock drift shows as a spread.
test('realism looks (D445): each look on the game + backdrop scene, against no look', { skip: !RUN && 'set UJWALAM_FX_BENCH=1' }, async () => {
  const { loadLooks } = await import('../../../services/project/looks.mjs');
  const looks = loadLooks();
  const graded = (look) => {
    const d = backdropDoc(true);
    if (!look) return d;
    for (const l of d.scenes[0].layers) {
      const blurred = (l.effects ?? []).some((e) => e.type === 'blur');
      const add = look.effects.filter((e) => !blurred || look.backdrop.includes(e.type));
      l.effects = [...(l.effects ?? []), ...structuredClone(add)];
    }
    return d;
  };
  const rows = [];
  for (let pass = 0; pass < 2; pass++) {
    for (const look of [null, ...looks]) {
      const r = await loadIntoHost(c, graded(look), { bases: { media, luts: path.join(REPO_ROOT, 'data', 'luts') } });
      assert.deepEqual(r.unavailable, [], look?.id ?? 'none');
      rows.push({ name: look ? look.name : 'no look', pass, ...(await measure()) });
    }
  }
  const f = (v, d = 2) => (v == null ? 'n/a' : v.toFixed(d));
  console.log(`| look | pass | frame ms | +ms vs no look | GPU % |`);
  console.log(`|---|---|---|---|---|`);
  for (const r of rows) {
    const base = rows.find((x) => x.pass === r.pass && x.name === 'no look');
    console.log(`| ${r.name} | ${r.pass + 1} | ${f(r.frameMs, 3)} | ${f(r.frameMs - base.frameMs, 3)} | ${f(r.gpuPct, 0)} |`);
  }
  for (const r of rows) assert.ok(r.frameMs < 1000 / 60, `${r.name}: ${r.frameMs} ms fits a 60 fps frame`);
});

// D517 L4 (review LOW 4): a grade swapped on a scene in place while it renders, as the Scene looks page does on air
// (layers.setEffects on each game layer, one call each). 20 swaps between the looks, one every 500 ms; reports the
// render thread's lagged frames and the encoder's skipped frames over the swaps, and the frame time around them.
test('scene look swap (D517 L4): grades swapped in place on the game + backdrop scene', { skip: !RUN && 'set UJWALAM_FX_BENCH=1' }, async () => {
  const { loadLooks } = await import('../../../services/project/looks.mjs');
  const looks = loadLooks();
  const d = backdropDoc(true);
  const r = await loadIntoHost(c, d, { bases: { media, luts: path.join(REPO_ROOT, 'data', 'luts') } });
  assert.deepEqual(r.unavailable, []);
  const own = new Map(d.scenes[0].layers.map((l) => [l.id, l.effects ?? []]));
  await new Promise((res) => setTimeout(res, WARM_MS));
  // the same time with no swap, for the lagged frames the scene has anyway
  const b0 = (await c.call('host.status')).render;
  for (let i = 0; i < 40; i++) { await new Promise((res) => setTimeout(res, 250)); await c.call('host.status'); }
  const b1 = (await c.call('host.status')).render;
  console.log(`| no swap (baseline) | ${b1.renderTotal - b0.renderTotal} frames | ${b1.renderLagged - b0.renderLagged} lagged | ${b1.encodeSkipped - b0.encodeSkipped} encode skipped |`);
  const s0 = (await c.call('host.status')).render;
  const ft = [], calls = [];
  for (let i = 0; i < 20; i++) {
    const look = looks[i % looks.length];
    const t0 = performance.now();
    for (const l of d.scenes[0].layers) {
      const blurred = own.get(l.id).some((e) => e.type === 'blur');
      const add = look.effects.filter((e) => !blurred || look.backdrop.includes(e.type));
      await c.call('layers.setEffects', { scene: d.scenes[0].id, layer: l.id, effects: [...own.get(l.id), ...structuredClone(add)] });
    }
    calls.push(performance.now() - t0);
    for (let k = 0; k < 2; k++) { await new Promise((res) => setTimeout(res, 250)); ft.push((await c.call('host.status')).render.avgFrameTimeMs); }
  }
  const s1 = (await c.call('host.status')).render;
  const lagged = s1.renderLagged - s0.renderLagged, total = s1.renderTotal - s0.renderTotal;
  const skipped = s1.encodeSkipped - s0.encodeSkipped;
  const avg = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  console.log(`| swaps | frames | lagged | encode skipped | frame ms avg / max | swap call ms avg / max |`);
  console.log(`|---|---|---|---|---|---|`);
  console.log(`| 20 | ${total} | ${lagged} | ${skipped} | ${avg(ft).toFixed(3)} / ${Math.max(...ft).toFixed(3)} | ${avg(calls).toFixed(1)} / ${Math.max(...calls).toFixed(1)} |`);
  assert.ok(Math.max(...ft) < 1000 / 60, 'the frame time stays inside a 60 fps frame');
});

// D517 L4b: the same 20 swaps as one layers.setEffectsMany call each (what the Scene looks page sends now): every
// layer of the scene swaps on the same frame, shaders compiled once at host start.
test('scene look swap (D517 L4b): one setEffectsMany call per swap', { skip: !RUN && 'set UJWALAM_FX_BENCH=1' }, async () => {
  const { loadLooks } = await import('../../../services/project/looks.mjs');
  const looks = loadLooks();
  const d = backdropDoc(true);
  const r = await loadIntoHost(c, d, { bases: { media, luts: path.join(REPO_ROOT, 'data', 'luts') } });
  assert.deepEqual(r.unavailable, []);
  const own = new Map(d.scenes[0].layers.map((l) => [l.id, l.effects ?? []]));
  await new Promise((res) => setTimeout(res, WARM_MS));
  const b0 = (await c.call('host.status')).render;
  for (let i = 0; i < 40; i++) { await new Promise((res) => setTimeout(res, 250)); await c.call('host.status'); }
  const b1 = (await c.call('host.status')).render;
  console.log(`| no swap (baseline) | ${b1.renderTotal - b0.renderTotal} frames | ${b1.renderLagged - b0.renderLagged} lagged | ${b1.encodeSkipped - b0.encodeSkipped} encode skipped |`);
  const s0 = (await c.call('host.status')).render;
  const ft = [], calls = [];
  for (let i = 0; i < 20; i++) {
    const look = looks[i % looks.length];
    const items = d.scenes[0].layers.map((l) => {
      const blurred = own.get(l.id).some((e) => e.type === 'blur');
      const add = look.effects.filter((e) => !blurred || look.backdrop.includes(e.type));
      return { layer: l.id, effects: [...own.get(l.id), ...structuredClone(add)] };
    });
    const t0 = performance.now();
    await c.call('layers.setEffectsMany', { scene: d.scenes[0].id, items });
    calls.push(performance.now() - t0);
    for (let k = 0; k < 2; k++) { await new Promise((res) => setTimeout(res, 250)); ft.push((await c.call('host.status')).render.avgFrameTimeMs); }
  }
  const s1 = (await c.call('host.status')).render;
  const avg = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  console.log(`| swaps | frames | lagged | encode skipped | frame ms avg / max | swap call ms avg / max |`);
  console.log(`|---|---|---|---|---|---|`);
  console.log(`| 20 | ${s1.renderTotal - s0.renderTotal} | ${s1.renderLagged - s0.renderLagged} | ${s1.encodeSkipped - s0.encodeSkipped} | ${avg(ft).toFixed(3)} / ${Math.max(...ft).toFixed(3)} | ${avg(calls).toFixed(1)} / ${Math.max(...calls).toFixed(1)} |`);
  assert.ok(Math.max(...ft) < 1000 / 60, 'the frame time stays inside a 60 fps frame');
});
