// SPDX-License-Identifier: GPL-3.0-or-later
// MV0 (D512, docs/plan/2026-12-06-move-plugin-and-scenes.md): the Move plugin by Exeldro loads in the headless host from
// a plugin root (--plugin-root <repo>/.vendor/obs-plugins, gitignored, pinned in data/plugins/move.json), and a scene
// switch under the "move" transition glides a layer both scenes share from its old box to its new one on H and V.
// Recorded frames are read back (ffmpeg rgb24): the shared red "camera" box has one box at every frame of the switch,
// its centre moves in small steps from the start place to the end place (no jump, no cross-fade of two boxes).
// Layers with effects were the MV0 finding: each item with effects showed its own private wrapper source
// (ujw:fx:<canvas>:<layer id>), so the two scenes held different sources and Move paired them by its own rule (green and
// yellow swapped places, 2026-12-11). MV1 (D515): items of a canvas with the same source and the same effects show ONE
// wrapper, so the three effects layers (green ids fx / fx-b, blue with studio-style ids, yellow Mark / Sign) each glide
// on their own line on H and V, like the camera. MV1 lifetime: a shared wrapper stays for the other scene when one
// item goes (removed mid-switch), a reload mid-switch, an effects edit or a crop on one scene's item moves that item to
// a wrapper of its own (the other scene's look never changes), a camera pop target gets its own wrapper. MV1 settings:
// transitions.types lists the Move settings wrapped from the plugin's own properties (ranges, choices); a value
// outside them is refused; moveEasing none reaches the plugin (the glide's progress is linear). Then frame time / lag
// during Move against a fade of the same length (MV0 PERF; MV1: two of the moving layers carry effects).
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
      // D515 (MV1): a duplicate of Mark with the same effects, so scene B shows Mark's effects wrapper too (MV0 had a
      // separate colour source here: Move then paired it by its own rule and it swapped places with the green card)
      { id: 'sign-7c4e0d5b', type: 'duplicate', name: 'Sign', source: { layer: 'mark-3f9a1b2c' }, effects: ROUND, placements: both('deco', 'b') },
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
  console.log(`MV1 SETTINGS: ${JSON.stringify(move.settings)}`);
  assert.equal(move.available, true);
  assert.equal(move.why, undefined, 'no reason when it runs');
  // MV1: the settings Ujwalam wraps, each read from the plugin's own obs_properties (list values, ranges, defaults)
  assert.deepEqual(move.fields, ['durationMs', 'moveEasing', 'moveFunction', 'curve', 'zoom']);
  const by = Object.fromEntries(move.settings.map((s) => [s.field, s]));
  assert.deepEqual(by.moveEasing.choices.map((c) => c.id), ['none', 'in', 'out', 'inOut']);
  assert.equal(by.moveEasing.key, 'easing_match');
  assert.equal(by.moveEasing.default, 'inOut', 'the plugin default (3, ease in and out)');
  assert.equal(by.moveFunction.choices.length, 10);
  assert.equal(by.moveFunction.default, 'cubic', 'the plugin default (2)');
  assert.deepEqual([by.curve.key, by.curve.min, by.curve.max, by.curve.default], ['curve_match', -2, 2, 0]);
  assert.deepEqual([by.zoom.key, by.zoom.min, by.zoom.max, by.zoom.default], [['zoom_in', 'zoom_out'], 0, 200, 0]);
  assert.ok(!(await c.call('host.info', {})).failedModules.length, 'no module failed');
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

// D515: the items of each effects layer pair show one wrapper per canvas (fxShare 2, the same fxWrap in both scenes).
async function wrapOf(scene, canvas, layer) {
  const l = (await c.call('layers.list', { scene, canvas })).layers.find((x) => x.id === layer);
  return l ? { wrap: l.fxWrap ?? null, share: l.fxShare ?? 0, effects: l.effects ?? null, placement: l.placement } : null;
}
const PAIRS = [['fx', 'fx-b'], ['tile-5e3a9c1f', 'copy-8b2d4e7a'], ['mark-3f9a1b2c', 'sign-7c4e0d5b']];

test('MV0 glide + MV1 (D515): under Move (1000 ms) the camera and the three effects layers each glide from their scene-A box to their scene-B box on H and V', { skip: SKIP }, async () => {
  await loadIntoHost(c, PROJECT);
  for (const cv of ['h', 'v']) {
    for (const [la, lb] of PAIRS) {
      const a = await wrapOf('a', cv, la), b = await wrapOf('b', cv, lb);
      assert.equal(a.wrap, b.wrap, `${cv} ${la}/${lb}: one wrapper in both scenes`);
      assert.equal(a.share, 2, `${cv} ${la}: two items show it`);
      assert.equal(a.wrap, `ujw:fx:${cv.toUpperCase()}:${la}`, 'named after the first item that made it');
    }
  }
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
    console.log(`MV1 ${cv} card (effects, ids fx / fx-b): ${JSON.stringify({ ...fx, mid: undefined })}`);
    console.log(`MV1 ${cv} tile (effects, studio-style ids): ${JSON.stringify({ ...tile, mid: undefined })}`);
    console.log(`MV1 ${cv} mark (effects, Mark / Sign duplicate): ${JSON.stringify({ ...deco, mid: undefined })}`);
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
    // MV1 (D515): the MV0 swap is gone: each effects layer glides on its own start-end line like the camera
    for (const [name, x] of [['card', fx], ['tile', tile], ['mark', deco]]) {
      assert.ok(x.start && Math.hypot(x.start[0] - x.expected[0][0], x.start[1] - x.expected[0][1]) <= 4, `${cv} ${name} starts at its scene-A box`);
      assert.ok(x.end && Math.hypot(x.end[0] - x.expected[1][0], x.end[1] - x.expected[1][1]) <= 4, `${cv} ${name} ends at its scene-B box`);
      assert.equal(x.kind, 'glide', `${cv} ${name}: one box, small steps, on its own line (maxDev ${x.maxDev} px, maxStep ${x.maxStep} of ${x.dist})`);
    }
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

// ---- MV1 settings: wrapped from the plugin's own properties, refused outside them, and they reach the plugin
test('MV1 settings: values outside the Move plugin\'s lists and ranges are refused; moveEasing none makes the glide linear on H and V', { skip: SKIP }, async () => {
  await loadIntoHost(c, PROJECT);
  const refused = async (p, re) => {
    await assert.rejects(c.call('transitions.set', { canvas: 'H', type: 'move', durationMs: 1000, ...p }), re, JSON.stringify(p));
  };
  await refused({ curve: 2.5 }, /curve must be -2\.\.2/);
  await refused({ zoom: -1 }, /zoom must be 0\.\.200/);
  await refused({ moveEasing: 'wobble' }, /moveEasing must be one of/);
  await refused({ moveFunction: 'linear' }, /moveFunction must be one of/);
  await assert.rejects(c.call('transitions.set', { canvas: 'H', type: 'fade', durationMs: 500, zoom: 10 }), /not a field of a fade/);
  const set = await c.call('transitions.set', { canvas: 'H', type: 'move', durationMs: 1000, moveEasing: 'none', moveFunction: 'sine', curve: 0.5, zoom: 20 });
  assert.deepEqual([set.H.type, set.H.moveEasing, set.H.moveFunction, set.H.curve, set.H.zoom], ['move', 'none', 'sine', 0.5, 20]);
  assert.equal(set.H.fallback, undefined);
  const files = await recordSwitch('mv1-move-linear', { type: 'move', durationMs: 1000, moveEasing: 'none' });
  for (const cv of ['H', 'V']) {
    const [w, hh] = DIM[cv];
    const k = cv.toLowerCase();
    const cam = track(rgbFrames(files[cv], w, hh), w, hh, RED, BOX.cam.a[k], BOX.cam.b[k]);
    // linear: the steps between mid frames are about equal (eased in-out: the middle step is ~10x the first, MV0)
    const steps = cam.prog.slice(1).map((p, i) => p - cam.prog[i]).slice(1, -1);
    const sorted = [...steps].sort((x, y) => x - y);
    const ratio = Math.max(...steps) / sorted[Math.floor(sorted.length / 2)];
    console.log(`MV1 ${cv} camera, moveEasing none: ${JSON.stringify({ kind: cam.kind, midFrames: cam.midFrames, prog: cam.prog, stepRatio: +ratio.toFixed(2) })}`);
    assert.equal(cam.kind, 'glide', `${cv}: still a glide`);
    assert.ok(ratio < 1.8, `${cv}: steps about equal (largest / median ${ratio.toFixed(2)})`);
    // no slow start: the first step is a full one (linear ~0.033 a frame at 30 fps; eased in-out ~0.01, MV0). The first
    // mid frame's own value depends on where the switch starts inside a frame (0.02 to 0.04 seen), so it is not checked.
    assert.ok(cam.prog[1] - cam.prog[0] > 0.02, `${cv}: no slow start (first step ${(cam.prog[1] - cam.prog[0]).toFixed(2)})`);
  }
});

// ---- MV1 lifetime (D515): one wrapper, several items; no use-after-free, no change to the other scene's item
async function hostAlive(tag) {
  const s0 = await c.call('host.status');
  await sleep(500);
  const s1 = await c.call('host.status');
  const n = s1.render.renderTotal - s0.render.renderTotal;
  console.log(`MV1 LIFETIME ${tag}: ${n} frames rendered in 0.5 s, lagged ${s1.render.renderLagged - s0.render.renderLagged}`);
  assert.ok(n >= 10, `${tag}: the host still renders (${n} frames in 0.5 s at 30 fps)`);
}
const moveBoth = async (ms) => { for (const cv of ['H', 'V']) await c.call('transitions.set', { canvas: cv, type: 'move', durationMs: ms }); };

test('MV1 lifetime: an item removed while Move draws both scenes leaves the shared wrapper to the other scene; removing that one too mid-switch is safe', { skip: SKIP }, async () => {
  await loadIntoHost(c, PROJECT);
  await c.call('scenes.activate', { scene: 'a' });
  await moveBoth(1500);
  await c.call('scenes.activate', { scene: 'b' });
  await sleep(300); // mid-switch: Move draws scene a and scene b
  await c.call('layers.remove', { scene: 'a', layer: 'fx' });
  for (const cv of ['h', 'v']) {
    const b = await wrapOf('b', cv, 'fx-b');
    assert.deepEqual([b.wrap, b.share], [`ujw:fx:${cv.toUpperCase()}:fx`, 1], `${cv}: scene b keeps the wrapper, now its own`);
    assert.equal(await wrapOf('a', cv, 'fx'), null);
  }
  await hostAlive('after removing a/fx mid-switch');
  await sleep(1300);
  await c.call('scenes.activate', { scene: 'a' });
  await sleep(300);
  await c.call('layers.remove', { scene: 'b', layer: 'fx-b' }); // the wrapper's last item, while it is drawn
  await hostAlive('after removing b/fx-b (last user) mid-switch');
  await sleep(1300);
  await c.call('scenes.activate', { scene: 'b' });
  await sleep(1700);
  await hostAlive('a full switch after both removals');
  for (const cv of ['h', 'v']) for (const [la, lb] of PAIRS.slice(1)) assert.equal((await wrapOf('b', cv, lb)).share, 2, `${cv} ${la}/${lb} still shared`);
  for (const cv of ['H', 'V']) await c.call('transitions.set', { canvas: cv, type: 'cut' });
});

test('MV1 lifetime: a project reload while Move draws both scenes frees the old wrappers and shares the new ones', { skip: SKIP }, async () => {
  await loadIntoHost(c, PROJECT);
  await c.call('scenes.activate', { scene: 'a' });
  await moveBoth(1500);
  await c.call('scenes.activate', { scene: 'b' });
  await sleep(300);
  await loadIntoHost(c, PROJECT);
  await hostAlive('after a reload mid-switch');
  for (const cv of ['h', 'v']) for (const [la, lb] of PAIRS) {
    const a = await wrapOf('a', cv, la), b = await wrapOf('b', cv, lb);
    assert.ok(a.wrap && a.wrap === b.wrap && a.share === 2, `${cv} ${la}/${lb} shared again after the reload`);
  }
  await moveBoth(500);
  await c.call('scenes.activate', { scene: 'b' });
  await sleep(800);
  await hostAlive('a switch after the reload');
  for (const cv of ['H', 'V']) await c.call('transitions.set', { canvas: cv, type: 'cut' });
});

test('MV1 lifetime: an effects edit or a crop on one scene\'s item gives that item its own wrapper; the other scene\'s item keeps its wrapper and look; the same chain again shares again', { skip: SKIP }, async () => {
  await loadIntoHost(c, PROJECT);
  // effects edit on scene b's card, on both canvases
  await c.call('layers.setEffects', { scene: 'b', layer: 'fx-b', effects: [{ type: 'rounded', radius: 14 }] });
  for (const cv of ['h', 'v']) {
    const a = await wrapOf('a', cv, 'fx'), b = await wrapOf('b', cv, 'fx-b');
    const C = cv.toUpperCase();
    assert.deepEqual([a.wrap, a.share], [`ujw:fx:${C}:fx`, 1], `${cv}: scene a keeps its wrapper`);
    assert.deepEqual(a.effects, [{ type: 'rounded', radius: 6 }], `${cv}: scene a's effects are unchanged`);
    assert.deepEqual([b.wrap, b.share], [`ujw:fx:${C}:fx-b`, 1], `${cv}: scene b has a wrapper of its own`);
  }
  await c.call('layers.setEffects', { scene: 'b', layer: 'fx-b', effects: ROUND });
  for (const cv of ['h', 'v']) {
    const a = await wrapOf('a', cv, 'fx'), b = await wrapOf('b', cv, 'fx-b');
    assert.ok(a.wrap === b.wrap && a.share === 2, `${cv}: the same chain again: one wrapper again`);
  }
  // a crop on scene b's tile, H only: H splits, V stays shared, scene a's crop is unchanged
  await c.call('layers.setPlacement', { scene: 'b', canvas: 'h', layer: 'copy-8b2d4e7a', placement: { crop: { left: 1 } } });
  const ah = await wrapOf('a', 'h', 'tile-5e3a9c1f'), bh = await wrapOf('b', 'h', 'copy-8b2d4e7a');
  assert.deepEqual([ah.share, bh.share], [1, 1], 'H: the cropped item has its own wrapper');
  assert.notEqual(ah.wrap, bh.wrap);
  assert.equal(ah.placement.crop, undefined, 'scene a has no crop');
  assert.equal((await wrapOf('b', 'v', 'copy-8b2d4e7a')).share, 2, 'V: still one wrapper');
  // a move of scene b's mark (no crop, no shadow): the wrapper stays shared
  await c.call('layers.setPlacement', { scene: 'b', canvas: 'h', layer: 'sign-7c4e0d5b', placement: { x: 30, width: 120 } });
  assert.equal((await wrapOf('b', 'h', 'sign-7c4e0d5b')).share, 2, 'a place or size change keeps the wrapper shared');
  // a camera pop target (tilt adds a per-item filter): its own wrapper, the other scene's item keeps the shared one
  // (pop mode: "always visible" draws no pop filter)
  await c.call('campop.set', { on: true, layers: ['mark-3f9a1b2c'], fx: { enabled: ['tilt'] } });
  const pa = await wrapOf('a', 'h', 'mark-3f9a1b2c'), pb = await wrapOf('b', 'h', 'sign-7c4e0d5b');
  // (both are named after Mark: the share counts tell them apart)
  assert.deepEqual([pa.share, pb.share], [1, 1], 'camera pop target: a wrapper of its own');
  await c.call('campop.set', { on: false });
  await hostAlive('after the edits');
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
      // MV1: the camera and the chat carry effects in both scenes (one shared wrapper each, D515)
      ...PLAYERS.map(([id, col, ha, hb, va, vb]) => ({
        ...(si === 0
          ? { id, type: 'color', name: id, source: { color: col }, placements: { h: pl(ha), v: pl(va) } }
          : { id: `${id}-b`, type: 'duplicate', name: id, source: { layer: id }, placements: { h: pl(hb), v: pl(vb) } }),
        ...(id === 'cam' || id === 'chat' ? { effects: [{ type: 'rounded', radius: 24 }] } : {}),
      })),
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
