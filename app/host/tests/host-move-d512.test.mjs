// SPDX-License-Identifier: GPL-3.0-or-later
// MV0 (D512, docs/plan/2026-12-06-move-plugin-and-scenes.md): the Move plugin by Exeldro loads in the headless host from
// a plugin root (--plugin-root <repo>/.vendor/obs-plugins, gitignored, pinned in data/plugins/move.json), and a scene
// switch under the "move" transition glides a layer both scenes share from its old box to its new one on H and V.
// Recorded frames are read back (ffmpeg rgb24): the shared red "camera" box has one box at every frame of the switch,
// its centre moves in small steps from the start place to the end place (no jump, no cross-fade of two boxes).
// Layers with effects are the finding (MV0 FINDING): each item with effects shows its own private wrapper source
// (ujw:fx:<canvas>:<layer id>), so the two scenes hold different sources. Move still moves them, but pairs them with
// each other by its own rule, not by layer: measured 2026-12-11, with three effects layers per scene (green ids fx /
// fx-b, blue with studio-style ids, yellow two separate sources) green and yellow swapped partners on H. The test logs
// what each did and does not hold it (the pairing rule is UNVERIFIED). Then frame time / lag during Move against a
// fade of the same length (MV0 PERF).
//   node --test app/host/tests/host-move-d512.test.mjs   (needs the built host, the OBS runtime, NVENC, ffmpeg and the
//   plugin in .vendor/obs-plugins/move-transition; without the plugin every test skips with the reason)
//   MV0_PNG_DIR=<dir>: also writes sample frames of each recorded switch as PNG there (evidence; never in the repo)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import path from 'node:path';
import { launchHost, stopHost } from '../lib/launch.mjs';
import { loadIntoHost } from '../lib/project.mjs';
import { REPO_ROOT } from '../lib/config.mjs';

const OUT = path.join(REPO_ROOT, 'out', 'host', 'tests');
const FFMPEG = process.env.FFMPEG || 'ffmpeg';
const PLUGIN_ROOT = path.join(REPO_ROOT, '.vendor', 'obs-plugins');
const DLL = path.join(PLUGIN_ROOT, 'move-transition', 'bin', '64bit', 'move-transition.dll');
const PNG_DIR = process.env.MV0_PNG_DIR || '';
const SKIP = existsSync(DLL) ? false : `Move plugin not present (${path.relative(REPO_ROOT, DLL)}): MV0 needs the dev plugin root`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let h;
let c;

// ---- the recorded-frame project: H 640x360 and V 360x640 at 30 fps, scenes a and b share every layer
const BOX = {
  // each moving layer keeps to its own band, so no two boxes ever overlap during the switch
  cam: { a: { h: [20, 20, 120, 68], v: [20, 20, 140, 140] }, b: { h: [380, 60, 200, 112], v: [160, 200, 180, 180] } },
  fx: { a: { h: [460, 190, 100, 40], v: [20, 400, 90, 50] }, b: { h: [40, 190, 100, 40], v: [250, 400, 90, 50] } },
  tile: { a: { h: [40, 245, 100, 40], v: [250, 470, 90, 50] }, b: { h: [460, 245, 100, 40], v: [20, 470, 90, 50] } },
  deco: { a: { h: [460, 300, 100, 40], v: [20, 540, 90, 50] }, b: { h: [40, 300, 100, 40], v: [250, 540, 90, 50] } },
};
const pl = (r) => ({ visible: true, x: r[0], y: r[1], width: r[2], height: r[3] });
const both = (k, s) => ({ h: pl(BOX[k][s].h), v: pl(BOX[k][s].v) });
const FULL = { h: pl([0, 0, 640, 360]), v: pl([0, 0, 360, 640]) };
const ROUND = [{ type: 'rounded', radius: 6 }];
const PROJECT = {
  version: 1, id: 'mv0', name: 'MV0', activeScene: 'a',
  canvases: [{ id: 'h', width: 640, height: 360, fps: 30 }, { id: 'v', width: 360, height: 640, fps: 30 }],
  devices: [], overlays: [], outputs: [],
  scenes: [
    { id: 'a', name: 'Scene A', layers: [
      { id: 'bg', type: 'color', name: 'Background', source: { color: '#202020' }, placements: FULL },
      { id: 'cam', type: 'color', name: 'Camera', source: { color: '#ff0000' }, placements: both('cam', 'a') },
      { id: 'fx', type: 'color', name: 'Card', source: { color: '#00ff00' }, effects: ROUND, placements: both('fx', 'a') },
      { id: 'tile-5e3a9c1f', type: 'color', name: 'Tile', source: { color: '#0000ff' }, effects: ROUND, placements: both('tile', 'a') },
      { id: 'mark-3f9a1b2c', type: 'color', name: 'Mark', source: { color: '#ffff00' }, effects: ROUND, placements: both('deco', 'a') },
    ] },
    { id: 'b', name: 'Scene B', layers: [
      { id: 'bg-b', type: 'duplicate', name: 'Background', source: { layer: 'bg' }, placements: FULL },
      { id: 'cam-b', type: 'duplicate', name: 'Camera', source: { layer: 'cam' }, placements: both('cam', 'b') },
      { id: 'fx-b', type: 'duplicate', name: 'Card', source: { layer: 'fx' }, effects: ROUND, placements: both('fx', 'b') },
      { id: 'copy-8b2d4e7a', type: 'duplicate', name: 'Tile', source: { layer: 'tile-5e3a9c1f' }, effects: ROUND, placements: both('tile', 'b') },
      // not a duplicate: its own colour source (same colour) under effects, so nothing but Move's guesswork links it to Mark
      { id: 'sign-7c4e0d5b', type: 'color', name: 'Sign', source: { color: '#ffff00' }, effects: ROUND, placements: both('deco', 'b') },
    ] },
  ],
  audio: { tracks: [{ id: 't1', name: 'Track 1' }], sources: [] },
};

before(async () => {
  if (SKIP) return;
  mkdirSync(OUT, { recursive: true });
  h = await launchHost({
    dataDir: mkdtempSync(path.join(OUT, 'mv0-')),
    extraArgs: ['--headless', '--plugin-root', PLUGIN_ROOT],
    env: { UJWALAM_HEADLESS: '1' },
  });
  c = h.client;
});

after(async () => { if (h) await stopHost(h); });

test('MV0 load: transitions.types reports move available; the host log shows move-transition loaded, no module failure', { skip: SKIP }, async () => {
  const t = await c.call('transitions.types', {});
  const move = t.types.find((x) => x.type === 'move');
  assert.deepEqual(move, { type: 'move', fields: ['durationMs'], available: true });
  const info = await c.call('host.info', {});
  assert.ok(info.loadedModules.includes('move-transition.dll'), `loaded modules: ${info.loadedModules.join(', ')}`);
  const lines = (await c.call('log.tail', { lines: 1000 })).lines;
  const loaded = lines.filter((l) => /\[Move Transition\] loaded version/.test(l));
  console.log(`MV0 LOAD: ${loaded.join(' | ')}`);
  assert.equal(loaded.length, 1, 'the plugin logs its version once');
  assert.match(loaded[0], /loaded version 3\.2\.2/, 'the pinned version (data/plugins/move.json)');
  assert.deepEqual(lines.filter((l) => /MODULE LOAD FAILURE/.test(l)), [], 'no module failed to load');
});

// ---- frames
function rgbFrames(file, w, hh) {
  const r = spawnSync(FFMPEG, ['-v', 'error', '-nostdin', '-i', file, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
    { windowsHide: true, maxBuffer: 256 << 20 });
  assert.equal(r.status, 0, String(r.stderr));
  const n = w * hh * 3;
  const out = [];
  for (let o = 0; o + n <= r.stdout.length; o += n) out.push(r.stdout.subarray(o, o + n));
  return out;
}

// One colour's pixels in a frame: count, centre and bounding box (canvas pixels).
function blob(buf, w, hh, isColour) {
  let n = 0, sx = 0, sy = 0, x0 = w, y0 = hh, x1 = -1, y1 = -1;
  for (let y = 0; y < hh; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      if (!isColour(buf[i], buf[i + 1], buf[i + 2])) continue;
      n++; sx += x; sy += y;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
  }
  return n ? { n, cx: sx / n, cy: sy / n, bw: x1 - x0 + 1, bh: y1 - y0 + 1 } : { n: 0 };
}
const RED = (r, g, b) => r > 110 && g < 90 && b < 90;
const GREEN = (r, g, b) => g > 110 && r < 90 && b < 90;
const BLUE = (r, g, b) => b > 110 && r < 90 && g < 90;
const YELLOW = (r, g, b) => r > 150 && g > 150 && b < 90;

// How a layer went from its start box to its end box over the recorded frames:
//   glide      one box every frame, its centre in small steps along the line from start to end (a matched layer)
//   crossed    one box every frame, but its centre leaves the start-end line: Move paired it with another layer (it
//              heads for that layer's place, and the other layer's box comes back from there after the half-way swap)
//   crossfade  two boxes at once (the old one fading out, the new one in): the bounding box spans both
//   jump       the centre changes in one step with no frame in between
//   other      anything else (logged in full)
function track(frames, w, hh, isColour, from, to) {
  const b = frames.map((f) => blob(f, w, hh, isColour));
  const start = b[0], end = b.at(-1);
  const cs = { x: from[0] + from[2] / 2, y: from[1] + from[3] / 2 };
  const ce = { x: to[0] + to[2] / 2, y: to[1] + to[3] / 2 };
  const dist = Math.hypot(ce.x - cs.x, ce.y - cs.y);
  const near = (p, q, tol) => p.n > 0 && Math.hypot(p.cx - q.x, p.cy - q.y) <= tol;
  // frames whose box is at neither end: the transition running
  const mid = [];
  for (let i = 0; i < b.length; i++) if (!near(b[i], cs, 3) && !near(b[i], ce, 3)) mid.push(i);
  let maxStep = 0;
  for (let i = 1; i < b.length; i++) {
    if (b[i].n && b[i - 1].n) maxStep = Math.max(maxStep, Math.hypot(b[i].cx - b[i - 1].cx, b[i].cy - b[i - 1].cy));
  }
  const maxW = Math.max(from[2], to[2]) * 1.3, maxH = Math.max(from[3], to[3]) * 1.3;
  const oneBox = mid.every((i) => b[i].n > 0 && b[i].bw <= maxW && b[i].bh <= maxH);
  const twoBoxes = mid.some((i) => b[i].n > 0 && (b[i].bw > maxW || b[i].bh > maxH));
  // progress of each mid frame along the start-end line (0..1)
  const prog = mid.map((i) => (b[i].n ? ((b[i].cx - cs.x) * (ce.x - cs.x) + (b[i].cy - cs.y) * (ce.y - cs.y)) / (dist * dist) : NaN));
  const monotonic = prog.every((p, k) => k === 0 || p >= prog[k - 1] - 0.02);
  // how far a mid frame's centre is off the start-end line (canvas px): position and size ease together, so a matched
  // layer's centre stays on it
  const dev = mid.map((i) => (b[i].n ? Math.abs((b[i].cx - cs.x) * (ce.y - cs.y) - (b[i].cy - cs.y) * (ce.x - cs.x)) / dist : 0));
  const maxDev = dev.length ? Math.max(...dev) : 0;
  let kind = 'other';
  if (!mid.length && near(start, cs, 4) && near(end, ce, 4)) kind = 'jump';
  else if (twoBoxes) kind = 'crossfade';
  else if (oneBox && maxDev > 12) kind = 'crossed';
  else if (oneBox && monotonic && mid.length >= 10 && maxStep <= 0.25 * dist && maxDev <= 6) kind = 'glide';
  return {
    kind, frames: b.length, midFrames: mid.length, firstMid: mid[0] ?? -1, dist: +dist.toFixed(1), maxStep: +maxStep.toFixed(1), maxDev: +maxDev.toFixed(1),
    start: start.n ? [+start.cx.toFixed(1), +start.cy.toFixed(1)] : null, end: end.n ? [+end.cx.toFixed(1), +end.cy.toFixed(1)] : null,
    expected: [[cs.x, cs.y], [ce.x, ce.y]], prog: prog.map((p) => +p.toFixed(2)), mid,
  };
}

function savePngs(file, tag, frameIdx) {
  if (!PNG_DIR) return;
  mkdirSync(PNG_DIR, { recursive: true });
  for (const [label, n] of frameIdx) {
    const r = spawnSync(FFMPEG, ['-v', 'error', '-nostdin', '-y', '-i', file, '-vf', `select=eq(n\\,${n})`, '-frames:v', '1',
      path.join(PNG_DIR, `${tag}-${label}-f${n}.png`)], { windowsHide: true });
    assert.equal(r.status, 0, String(r.stderr));
  }
}

async function waitSinks(state) {
  let st;
  for (let i = 0; i < 60; i++) {
    st = await c.call('outputs.status');
    if (st.sinks.length && st.sinks.every((s) => s.state === state)) return st;
    await sleep(100);
  }
  throw new Error(`sinks not ${state}: ${JSON.stringify(st.sinks.map((s) => [s.id, s.state]))}`);
}

// Records H and V on scene a, switches both canvases to b under transition t, stops; returns { H, V } files.
async function recordSwitch(name, t) {
  await c.call('scenes.activate', { scene: 'a' });
  await c.call('outputs.configure', {
    rungs: [
      { id: 'rh', canvas: 'H', codec: 'h264', encoder: 'nvenc', rc: 'cbr', w: 640, h: 360, fps: 30, bitrate: 2500, gopSec: 1 },
      { id: 'rv', canvas: 'V', codec: 'h264', encoder: 'nvenc', rc: 'cbr', w: 360, h: 640, fps: 30, bitrate: 2500, gopSec: 1 },
    ],
    audio: { bitrate: 128, sampleRate: 48000 },
    sinks: [
      { id: 'fh', rung: 'rh', platform: 'local', proto: 'file', priority: 1, target: { transport: 'file', name: `${name}-h.mkv` } },
      { id: 'fv', rung: 'rv', platform: 'local', proto: 'file', priority: 2, target: { transport: 'file', name: `${name}-v.mkv` } },
    ],
  });
  for (const cv of ['H', 'V']) await c.call('transitions.set', { canvas: cv, ...t });
  await c.call('record.start', {});
  await waitSinks('live');
  await sleep(700);
  await c.call('scenes.activate', { scene: 'b' });
  await sleep(2000);
  await c.call('record.stop', {});
  const st = await waitSinks('stopped');
  await c.call('outputs.clear');
  for (const cv of ['H', 'V']) await c.call('transitions.set', { canvas: cv, type: 'cut' });
  const file = (id) => st.sinks.find((s) => s.id === id).path;
  return { H: file('fh'), V: file('fv') };
}

const DIM = { H: [640, 360], V: [360, 640] };

test('MV0 glide: under Move (1000 ms) the shared camera box glides from its scene-A box to its scene-B box on H and V', { skip: SKIP }, async () => {
  await loadIntoHost(c, PROJECT);
  const r = await c.call('transitions.set', { canvas: 'H', type: 'move', durationMs: 1000 });
  assert.equal(r.H.fallback, undefined, 'a real Move transition, not the fade fallback');
  const files = await recordSwitch('mv0-move', { type: 'move', durationMs: 1000 });
  for (const cv of ['H', 'V']) {
    const [w, hh] = DIM[cv];
    const fr = rgbFrames(files[cv], w, hh);
    const k = cv.toLowerCase();
    const cam = track(fr, w, hh, RED, BOX.cam.a[k], BOX.cam.b[k]);
    const fx = track(fr, w, hh, GREEN, BOX.fx.a[k], BOX.fx.b[k]);
    const tile = track(fr, w, hh, BLUE, BOX.tile.a[k], BOX.tile.b[k]);
    const deco = track(fr, w, hh, YELLOW, BOX.deco.a[k], BOX.deco.b[k]);
    console.log(`MV0 ${cv} camera (shared, no effects): ${JSON.stringify({ ...cam, mid: undefined })}`);
    console.log(`MV0 FINDING ${cv} card (effects, ids fx / fx-b): ${JSON.stringify({ ...fx, mid: undefined })}`);
    console.log(`MV0 FINDING ${cv} tile (effects, studio-style ids): ${JSON.stringify({ ...tile, mid: undefined })}`);
    console.log(`MV0 FINDING ${cv} decoy (effects, two separate sources): ${JSON.stringify({ ...deco, mid: undefined })}`);
    const m = cam.mid;
    if (m.length) {
      savePngs(files[cv], `mv0-move-${k}`, [['start', 0], ['q1', m[Math.floor(m.length / 4)]], ['half', m[Math.floor(m.length / 2)]],
        ['q3', m[Math.floor((3 * m.length) / 4)]], ['end', fr.length - 3]]);
    }
    assert.ok(cam.start && Math.hypot(cam.start[0] - cam.expected[0][0], cam.start[1] - cam.expected[0][1]) <= 4, `${cv} starts at the scene-A box`);
    assert.ok(cam.end && Math.hypot(cam.end[0] - cam.expected[1][0], cam.end[1] - cam.expected[1][1]) <= 4, `${cv} ends at the scene-B box`);
    assert.equal(cam.kind, 'glide', `${cv}: one box, moving in small steps, start to end`);
    assert.ok(cam.midFrames >= 20 && cam.midFrames <= 34, `${cv}: ${cam.midFrames} frames in between (1 s at 30 fps; eased ends within 3 px)`);
    assert.ok(cam.prog.some((p) => p > 0.35 && p < 0.65), `${cv}: a frame near half way`);
    // the finding, held so a plugin or host change that alters it shows up here
    for (const x of [fx, tile, deco]) assert.ok(x.start && x.end, `${cv}: shown before and after the switch`);
  }
});

test('MV0 control: under a fade (1000 ms) the same switch cross-fades the camera box (two boxes), so the glide check tells them apart', { skip: SKIP }, async () => {
  await loadIntoHost(c, PROJECT);
  const files = await recordSwitch('mv0-fade', { type: 'fade', durationMs: 1000 });
  for (const cv of ['H', 'V']) {
    const [w, hh] = DIM[cv];
    const fr = rgbFrames(files[cv], w, hh);
    const k = cv.toLowerCase();
    const cam = track(fr, w, hh, RED, BOX.cam.a[k], BOX.cam.b[k]);
    console.log(`MV0 ${cv} camera under fade: ${JSON.stringify({ ...cam, mid: undefined })}`);
    if (cam.mid.length) savePngs(files[cv], `mv0-fade-${k}`, [['half', cam.mid[Math.floor(cam.mid.length / 2)]]]);
    assert.notEqual(cam.kind, 'glide', `${cv}: a fade is not a glide`);
  }
});

// ---- perf: 1080p60 H + 1080x1920 V, six shared layers (the Move showcase size), both canvases recorded (NVENC) as when
// live; frame time and lag over six switches under each kind, in the order fade, move, fade, move.
const PW = 1920, PH = 1080;
const PLAYERS = [
  ['game', '#3060a0', [0, 0, 1920, 1080], [1180, 60, 680, 383], [0, 0, 1080, 960], [0, 1200, 1080, 608]],
  ['cam', '#ff0000', [40, 760, 480, 270], [480, 240, 960, 540], [40, 1500, 400, 400], [90, 120, 900, 900]],
  ['chat', '#20c020', [1500, 200, 380, 600], [40, 860, 1000, 180], [640, 1000, 400, 700], [40, 1850, 1000, 50]],
  ['alerts', '#e0c000', [660, 20, 600, 120], [660, 940, 600, 120], [140, 980, 800, 120], [140, 1040, 800, 120]],
  ['brand', '#c040c0', [1700, 960, 180, 90], [40, 40, 180, 90], [860, 1780, 180, 100], [40, 40, 180, 100]],
];
const PERF = {
  version: 1, id: 'mv0-perf', name: 'MV0 perf', activeScene: 'pa',
  canvases: [{ id: 'h', width: PW, height: PH, fps: 60 }, { id: 'v', width: PH, height: PW, fps: 60 }],
  devices: [], overlays: [], outputs: [],
  scenes: ['pa', 'pb'].map((sid, si) => ({
    id: sid, name: sid,
    layers: [
      si === 0
        ? { id: 'pbg', type: 'color', name: 'bg', source: { color: '#181818' }, placements: { h: pl([0, 0, PW, PH]), v: pl([0, 0, PH, PW]) } }
        : { id: 'pbg-b', type: 'duplicate', name: 'bg', source: { layer: 'pbg' }, placements: { h: pl([0, 0, PW, PH]), v: pl([0, 0, PH, PW]) } },
      ...PLAYERS.map(([id, col, ha, hb, va, vb]) => (si === 0
        ? { id, type: 'color', name: id, source: { color: col }, placements: { h: pl(ha), v: pl(va) } }
        : { id: `${id}-b`, type: 'duplicate', name: id, source: { layer: id }, placements: { h: pl(hb), v: pl(vb) } })),
    ],
  })),
  audio: { tracks: [{ id: 't1', name: 'Track 1' }], sources: [] },
};

async function perfRun(t, switches = 6) {
  for (const cv of ['H', 'V']) await c.call('transitions.set', { canvas: cv, ...t });
  await c.call('scenes.activate', { scene: 'pa' });
  await sleep(1500);
  const s0 = await c.call('host.status');
  const ft = [], gpu = [];
  let scene = 'pa';
  for (let i = 0; i < switches; i++) {
    scene = scene === 'pa' ? 'pb' : 'pa';
    await c.call('scenes.activate', { scene });
    const t0 = Date.now();
    while (Date.now() - t0 < 1300) {
      const s = await c.call('host.status');
      ft.push(s.render.avgFrameTimeMs);
      if (s.gpu?.available) gpu.push(s.gpu.gpuPct);
      await sleep(100);
    }
  }
  const s1 = await c.call('host.status');
  const d = (k) => s1.render[k] - s0.render[k];
  const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);
  return {
    type: t.type, switches, rendered: d('renderTotal'), lagged: d('renderLagged'), encoded: d('encodeTotal'), skipped: d('encodeSkipped'),
    frameMsMean: +mean(ft).toFixed(3), frameMsMax: +Math.max(...ft).toFixed(3), gpuPctMean: +mean(gpu).toFixed(1), gpuPctMax: gpu.length ? Math.max(...gpu) : null,
    fps: s1.render.fps,
  };
}

test('MV0 perf: frame time and lag over six switches, Move against a fade of the same length (1000 ms), 1080p60 H + V recorded', { skip: SKIP }, async () => {
  await loadIntoHost(c, PERF);
  await c.call('outputs.configure', {
    rungs: [
      { id: 'ph', canvas: 'H', codec: 'h264', encoder: 'nvenc', rc: 'cbr', w: PW, h: PH, fps: 60, bitrate: 6000, gopSec: 2 },
      { id: 'pv', canvas: 'V', codec: 'h264', encoder: 'nvenc', rc: 'cbr', w: PH, h: PW, fps: 60, bitrate: 6000, gopSec: 2 },
    ],
    audio: { bitrate: 128, sampleRate: 48000 },
    sinks: [
      { id: 'qh', rung: 'ph', platform: 'local', proto: 'file', priority: 1, target: { transport: 'file', name: 'mv0-perf-h.mkv' } },
      { id: 'qv', rung: 'pv', platform: 'local', proto: 'file', priority: 2, target: { transport: 'file', name: 'mv0-perf-v.mkv' } },
    ],
  });
  await c.call('record.start', {});
  await waitSinks('live');
  const idle0 = await c.call('host.status');
  await sleep(2000);
  const idle1 = await c.call('host.status');
  const idle = { rendered: idle1.render.renderTotal - idle0.render.renderTotal, lagged: idle1.render.renderLagged - idle0.render.renderLagged,
    skipped: idle1.render.encodeSkipped - idle0.render.encodeSkipped, frameMs: idle1.render.avgFrameTimeMs };
  console.log(`MV0 PERF idle 2 s: ${JSON.stringify(idle)}`);
  const runs = [];
  for (const type of ['fade', 'move', 'fade', 'move']) {
    const r = await perfRun({ type, durationMs: 1000 });
    console.log(`MV0 PERF ${JSON.stringify(r)}`);
    runs.push(r);
  }
  await c.call('record.stop', {});
  await waitSinks('stopped');
  await c.call('outputs.clear');
  for (const cv of ['H', 'V']) await c.call('transitions.set', { canvas: cv, type: 'cut' });
  for (const r of runs) {
    // generous bounds: the numbers are the evidence; these catch a stall, not a few ms
    assert.ok(r.lagged <= Math.max(3, r.rendered * 0.02), `${r.type}: ${r.lagged} lagged of ${r.rendered} rendered`);
    assert.ok(r.skipped <= Math.max(3, r.encoded * 0.02), `${r.type}: ${r.skipped} encoder-skipped of ${r.encoded}`);
    assert.ok(r.frameMsMax < 16.7, `${r.type}: average frame time stays under one 60 fps frame (max ${r.frameMsMax} ms)`);
  }
});
