// SPDX-License-Identifier: GPL-3.0-or-later
// MV2 (D516, docs/plan/2026-12-06-move-plugin-and-scenes.md): the "Move showcase" scene pack in the headless host with
// the Move plugin. The pack is built and planned the way "Add Move scenes" does it (buildPack + planScenePack) against
// the test project of tests/scene-pack-move.test.mjs, then made drawable without devices: every layer that is not a
// duplicate becomes a colour layer (the duplicates, which carry the sharing, stay as planned), crops and effects go,
// everything is scaled to H 480x270 / V 270x480 at 30 fps. One recording per shared layer (game, camera, chat, alerts,
// brand, bar top, bar bottom): only that layer is drawn (red), the others are hidden; the recording runs the pack's
// cycle 1 > 2 > 3 > 4 > 5 > 6 > 1 under Move (1000 ms) on H and V. Each switch is read back from the frames:
//   glide  one solid box every frame between the two scenes, each frame matching the start box moved and sized towards
//          the end box by one progress value (clipped at the canvas edge: a parked layer slides in or out), the
//          progress rising in small steps
//   still  the layer has the same box in both scenes: it does not move
//   off    parked outside the canvas in both scenes: nothing to see
// Anything else (a cross-fade: two boxes or a faded box) fails the test with the frames' numbers in the log.
//   node --test app/host/tests/host-move-mv2.test.mjs   (needs the built host, the OBS runtime, NVENC, ffmpeg and the
//   plugin in .vendor/obs-plugins/move-transition; without the plugin every test skips with the reason)
//   MV2_PNG_DIR=<dir>: also writes a contact sheet of the six scenes on H and V (colour blocks, cut switches) there
//   (evidence; never in the repo)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { launchHost, stopHost } from '../lib/launch.mjs';
import { loadIntoHost } from '../lib/project.mjs';
import { REPO_ROOT } from '../lib/config.mjs';
import { FFMPEG, RED, blob, rgbFrames, waitSinks } from './move-frames.mjs';
import { createProject } from '../../../services/project/index.mjs';
import { loadScenePreset, mergeCanvasScenes } from '../../../services/project/scene-preset.mjs';
import { planScenePack } from '../../../services/project/scene-package.mjs';
import { buildPack, listPacks } from '../../../services/scene-builder/scenarios.mjs';

const OUT = path.join(REPO_ROOT, 'out', 'host', 'tests');
const PLUGIN_ROOT = path.join(REPO_ROOT, '.vendor', 'obs-plugins');
const DLL = path.join(PLUGIN_ROOT, 'move-transition', 'bin', '64bit', 'move-transition.dll');
const PNG_DIR = process.env.MV2_PNG_DIR || '';
const SKIP = existsSync(DLL) ? false : `Move plugin not present (${path.relative(REPO_ROOT, DLL)}): MV2 needs the dev plugin root`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rd = (rel) => JSON.parse(readFileSync(path.join(REPO_ROOT, rel), 'utf8'));
const SCALE = 0.25;
const DIM = { h: [480, 270], v: [270, 480] };
const HOLD_MS = 1700;
let h;
let c;

// ---- the pack, planned as the button plans it
function userProject() {
  const profile = rd('tests/fixtures/project/profile.fixture.json');
  const p = createProject({ name: 'T' });
  p.devices.push({ id: 'dev-cap', kind: 'capture-card', name: 'Capture', match: { name: 'cap' }, origin: { importer: 'alpha', id: 'role/game-capture' } });
  p.devices.push({ id: 'dev-cam', kind: 'camera', name: 'Camera', match: { name: 'cam' }, origin: { importer: 'alpha', id: 'role/facecam' } });
  const roles = { 'game-capture': 'dev-cap', facecam: 'dev-cam' };
  const hh = loadScenePreset(p, rd('registry/presets/scene-default-h.json'), { profile, roles });
  const v = loadScenePreset(hh.project, rd('registry/presets/scene-default-v.json'), { profile, roles });
  const out = mergeCanvasScenes(v.project, hh.sceneId, v.sceneId).project;
  out.scenes = out.scenes.filter((s) => s.layers.length);
  out.activeScene = out.scenes[0].id;
  out.overlays.push({ id: 'ov-alert-box', name: 'alert-box', file: { base: 'overlays', rel: 'alert-box/index.html' } });
  out.scenes[0].layers.push({ id: 'lyr-alerts1', type: 'browser', name: 'Alerts', source: { overlay: 'ov-alert-box', query: 'hold=6000', width: 1920, height: 1080 }, placements: { h: { visible: true, x: 0, y: 0, width: 1920, height: 1080 } } });
  return out;
}
const PACK = listPacks().find((x) => x.id === 'move-showcase');
const USER = userProject();
const PLAN = planScenePack(USER, buildPack(PACK, USER));
const SCENES = PLAN.diff.adds.scenes.map((s) => s.id); // pack order
const SHARES = PACK.shared;
const realOf = (sh) => (sh.shows?.layer ?? sh.layer);
/** The source layer each share shows, per canvas: { 'h:game': id, ... }. */
const SOURCE = Object.fromEntries(PLAN.diff.shared.map((s) => [`${s.canvas}:${s.share}`, realOf(s)]));

/** The drawable project: colours for every non-duplicate layer (colour(share) or hidden), no crops, no effects, scaled. */
function drawable(colourOf) {
  const p = structuredClone(PLAN.project);
  const shareOfSource = new Map();
  for (const [k, id] of Object.entries(SOURCE)) { const [, share] = k.split(':'); shareOfSource.set(id, share); }
  const realId = new Map(p.scenes.flatMap((s) => s.layers).map((l) => [l.id, l]));
  const real = (l) => (l.type === 'duplicate' ? real(realId.get(l.source.layer)) : l);
  p.canvases = p.canvases.map((cv) => ({ ...cv, width: DIM[cv.id][0], height: DIM[cv.id][1], fps: 30 }));
  for (const s of p.scenes) {
    s.layers = s.layers.map((l) => {
      const share = shareOfSource.get(real(l).id);
      const colour = share ? colourOf(share) : null;
      const placements = Object.fromEntries(Object.entries(l.placements).map(([cv, q]) => [cv, {
        visible: colour !== null && q.visible !== false, x: q.x * SCALE, y: q.y * SCALE, width: q.width * SCALE, height: q.height * SCALE,
      }]));
      const base = { id: l.id, name: l.name, placements };
      return l.type === 'duplicate' ? { ...base, type: 'duplicate', source: { layer: l.source.layer } }
        : { ...base, type: 'color', source: { color: colour ?? '#808080' } };
    });
  }
  p.devices = [];
  p.overlays = [];
  p.outputs = [];
  p.audio = { tracks: p.audio.tracks, sources: [] };
  p.activeScene = SCENES[0];
  return p;
}

/** The box (canvas px, unclipped) of a share in a pack scene on one canvas. */
function boxOf(p, sceneId, canvas, share) {
  const byId = new Map(p.scenes.flatMap((s) => s.layers).map((l) => [l.id, l]));
  const real = (l) => (l.type === 'duplicate' ? real(byId.get(l.source.layer)) : l);
  const l = p.scenes.find((s) => s.id === sceneId).layers.find((x) => x.placements[canvas] && real(x).id === SOURCE[`${canvas}:${share}`]);
  const q = l.placements[canvas];
  return [q.x, q.y, q.width, q.height];
}

before(async () => {
  if (SKIP) return;
  mkdirSync(OUT, { recursive: true });
  h = await launchHost({ dataDir: mkdtempSync(path.join(OUT, 'mv2-')), extraArgs: ['--headless', '--plugin-root', PLUGIN_ROOT], env: { UJWALAM_HEADLESS: '1' } });
  c = h.client;
});
after(async () => { if (h) await stopHost(h); });

/** Records H and V while the pack's cycle runs (1 > 2 > ... > 6 > 1) under transition t; returns { h, v } files. */
async function recordCycle(name, t, hold = HOLD_MS) {
  for (const cv of ['H', 'V']) await c.call('transitions.set', { canvas: cv, type: 'cut' });
  await c.call('scenes.activate', { scene: SCENES[0] });
  await c.call('outputs.configure', {
    rungs: [
      { id: 'rh', canvas: 'H', codec: 'h264', encoder: 'nvenc', rc: 'cbr', w: DIM.h[0], h: DIM.h[1], fps: 30, bitrate: 2500, gopSec: 1 },
      { id: 'rv', canvas: 'V', codec: 'h264', encoder: 'nvenc', rc: 'cbr', w: DIM.v[0], h: DIM.v[1], fps: 30, bitrate: 2500, gopSec: 1 },
    ],
    audio: { bitrate: 128, sampleRate: 48000 },
    sinks: [
      { id: 'fh', rung: 'rh', platform: 'local', proto: 'file', priority: 1, target: { transport: 'file', name: `${name}-h.mkv` } },
      { id: 'fv', rung: 'rv', platform: 'local', proto: 'file', priority: 2, target: { transport: 'file', name: `${name}-v.mkv` } },
    ],
  });
  for (const cv of ['H', 'V']) await c.call('transitions.set', { canvas: cv, ...t });
  await c.call('record.start', {});
  await waitSinks(c, 'live');
  await sleep(800);
  for (const id of [...SCENES.slice(1), SCENES[0]]) {
    await c.call('scenes.activate', { scene: id });
    await sleep(hold);
  }
  await c.call('record.stop', {});
  const st = await waitSinks(c, 'stopped');
  await c.call('outputs.clear');
  for (const cv of ['H', 'V']) await c.call('transitions.set', { canvas: cv, type: 'cut' });
  const file = (id) => st.sinks.find((s) => s.id === id).path;
  return { h: file('fh'), v: file('fv') };
}

// ---- reading a recorded cycle
const clip = (r, w, hh) => {
  const x0 = Math.max(0, r[0]), y0 = Math.max(0, r[1]), x1 = Math.min(w, r[0] + r[2]), y1 = Math.min(hh, r[1] + r[3]);
  return x1 - x0 < 1 || y1 - y0 < 1 ? null : [x0, y0, x1, y1];
};
const lerp = (a, b, p) => a.map((v, i) => v + (b[i] - v) * p);
/** Largest corner error (px) between a frame's box and an expected clipped rect; 0 when both are empty. */
function err(bx, want) {
  if (!want) return bx.n ? Infinity : 0;
  if (!bx.n) return Infinity;
  return Math.max(Math.abs(bx.x0 - want[0]), Math.abs(bx.y0 - want[1]), Math.abs(bx.x1 + 1 - want[2]), Math.abs(bx.y1 + 1 - want[3]));
}
const TOL = 2.5;

/** Splits a cycle's frames into its switches and names each: glide | still | off | crossfade | other. */
function readCycle(frames, canvas, states) {
  const [w, hh] = DIM[canvas];
  const boxes = frames.map((f) => blob(f, w, hh, RED));
  const want = states.map((r) => clip(r, w, hh));
  const same = (i, j) => (want[i] === null && want[j] === null) || (want[i] && want[j] && want[i].every((v, k) => Math.abs(v - want[j][k]) <= 1));
  const at = (bx, i) => err(bx, want[i]) <= TOL;
  const switches = [];
  let cur = 0, mid = [];
  let started = false;
  for (let f = 0; f < boxes.length; f++) {
    if (!started) { if (at(boxes[f], 0)) started = true; continue; }
    if (cur + 1 < states.length && same(cur, cur + 1)) { switches.push({ from: cur, mid: [] }); cur++; f--; continue; }
    if (cur + 1 < states.length && at(boxes[f], cur + 1) && !at(boxes[f], cur)) { switches.push({ from: cur, mid }); mid = []; cur++; continue; }
    if (!at(boxes[f], cur)) mid.push(f);
  }
  while (cur + 1 < states.length && same(cur, cur + 1)) { switches.push({ from: cur, mid: [] }); cur++; }
  return switches.map(({ from, mid: m }) => {
    const a = states[from], b = states[from + 1];
    if (same(from, from + 1)) return { from, kind: want[from] ? 'still' : 'off', mid: m.length };
    // each mid frame: the progress value whose (clipped) box fits it best
    const fit = m.map((f) => {
      let best = { p: NaN, e: Infinity };
      for (let k = 0; k <= 400; k++) {
        const p = k / 400;
        const e = err(boxes[f], clip(lerp(a, b, p), w, hh));
        if (e < best.e) best = { p, e };
      }
      const bx = boxes[f];
      const solid = !bx.n || bx.n >= 0.8 * bx.bw * bx.bh;
      return { f, p: best.p, e: best.e, solid };
    });
    const maxErr = fit.length ? Math.max(...fit.map((x) => x.e)) : Infinity;
    const monotonic = fit.every((x, k) => k === 0 || x.p >= fit[k - 1].p - 0.03);
    const maxDp = fit.reduce((mx, x, k) => (k ? Math.max(mx, x.p - fit[k - 1].p) : mx), 0);
    const solid = fit.every((x) => x.solid);
    const glide = fit.length >= 8 && maxErr <= TOL + 0.5 && monotonic && maxDp <= 0.3 && solid;
    const kind = glide ? 'glide' : !solid || maxErr === Infinity ? 'crossfade' : 'other';
    return { from, kind, mid: fit.length, maxErr: +maxErr.toFixed(1), maxDp: +maxDp.toFixed(2), monotonic, solid, frames: [fit[0]?.f, fit.at(-1)?.f], prog: fit.map((x) => +x.p.toFixed(2)) };
  });
}

const NAMES = PLAN.diff.adds.scenes.map((s) => s.name.replace(/^Move: /, ''));
const RESULTS = {};

for (const share of SHARES) {
  test(`MV2 ${share}: under Move (1000 ms) every switch of the pack's cycle glides it (or keeps it still / parked) on H and V`, { skip: SKIP }, async () => {
    const p = drawable((s) => (s === share ? '#ff0000' : null));
    await loadIntoHost(c, p);
    const files = await recordCycle(`mv2-${share}`, { type: 'move', durationMs: 1000 });
    for (const cv of ['h', 'v']) {
      const states = [...SCENES, SCENES[0]].map((id) => boxOf(p, id, cv, share));
      const sw = readCycle(rgbFrames(files[cv], ...DIM[cv]), cv, states);
      for (const s of sw) console.log(`MV2 ${cv.toUpperCase()} ${share} ${NAMES[s.from]} > ${NAMES[(s.from + 1) % NAMES.length]}: ${JSON.stringify(s)}`);
      RESULTS[`${cv}:${share}`] = sw.map((s) => s.kind);
      assert.equal(sw.length, 6, `${cv} ${share}: the six switches of the cycle were found (${JSON.stringify(sw.map((s) => s.kind))})`);
      for (const s of sw) assert.ok(['glide', 'still', 'off'].includes(s.kind), `${cv} ${share} ${NAMES[s.from]} > ${NAMES[(s.from + 1) % 6]}: ${s.kind} ${JSON.stringify(s)}`);
      // a layer that changes place between two scenes glides there (a still or parked pair has nothing to move)
      for (const s of sw) {
        const a = states[s.from], b = states[s.from + 1];
        const moves = a.some((v, i) => Math.abs(v - b[i]) > 1);
        const seen = clip(a, ...DIM[cv]) || clip(b, ...DIM[cv]);
        if (moves && seen) assert.equal(s.kind, 'glide', `${cv} ${share} ${NAMES[s.from]}: it moves, so it glides`);
      }
    }
  });
}

test('MV2 control: under a fade (1000 ms) the camera cross-fades instead, so the reading tells the two apart', { skip: SKIP }, async () => {
  const p = drawable((s) => (s === 'camera' ? '#ff0000' : null));
  await loadIntoHost(c, p);
  const files = await recordCycle('mv2-fade', { type: 'fade', durationMs: 1000 });
  for (const cv of ['h', 'v']) {
    const states = [...SCENES, SCENES[0]].map((id) => boxOf(p, id, cv, 'camera'));
    const sw = readCycle(rgbFrames(files[cv], ...DIM[cv]), cv, states);
    console.log(`MV2 CONTROL ${cv.toUpperCase()} camera under fade: ${JSON.stringify(sw.map((s) => s.kind))}`);
    assert.ok(sw.length && sw.every((s) => s.kind !== 'glide'), `${cv}: no fade switch reads as a glide (${JSON.stringify(sw)})`);
  }
});

test('MV2 summary: per scene pair, which shared layers glide (logged for the evidence)', { skip: SKIP }, () => {
  for (let i = 0; i < 6; i++) {
    const row = {};
    for (const cv of ['h', 'v']) row[cv] = Object.fromEntries(SHARES.map((s) => [s, RESULTS[`${cv}:${s}`]?.[i] ?? '?']));
    console.log(`MV2 PAIR ${NAMES[i]} > ${NAMES[(i + 1) % 6]}: ${JSON.stringify(row)}`);
  }
});

// Contact sheet (scratch only): every shared layer in its own colour, cut switches, one frame per scene, 3 x 2 tiles.
test('MV2 contact sheet of the six scenes on H and V (MV2_PNG_DIR only)', { skip: SKIP || (PNG_DIR ? false : 'set MV2_PNG_DIR for the contact sheet') }, async () => {
  const COLOURS = { game: '#3060a0', camera: '#ff3030', chat: '#20c020', alerts: '#e0c000', brand: '#c040c0', 'bar-top': '#707070', 'bar-bottom': '#a0a0a0' };
  await loadIntoHost(c, drawable((s) => COLOURS[s]));
  const files = await recordCycle('mv2-sheet', { type: 'cut' }, 900);
  mkdirSync(PNG_DIR, { recursive: true });
  for (const cv of ['h', 'v']) {
    const [w, hh] = DIM[cv];
    const fr = rgbFrames(files[cv], w, hh);
    // the cuts: frames that differ a lot from the one before
    const diff = (a, b) => { let d = 0; for (let i = 0; i < a.length; i += 3) d += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]); return d / (a.length / 3); };
    const cuts = [];
    for (let i = 1; i < fr.length; i++) if (diff(fr[i], fr[i - 1]) > 8 && (!cuts.length || i - cuts.at(-1) > 10)) cuts.push(i);
    const starts = [0, ...cuts].slice(0, 6);
    const ends = [...cuts, fr.length].slice(0, 6);
    const picks = starts.map((s, i) => Math.floor((s + ends[i]) / 2));
    console.log(`MV2 SHEET ${cv}: cuts ${JSON.stringify(cuts)} picks ${JSON.stringify(picks)}`);
    const out = path.join(PNG_DIR, `mv2-sheet-${cv}.png`);
    const sel = picks.map((n) => `eq(n\\,${n})`).join('+');
    const r = spawnSync(FFMPEG, ['-v', 'error', '-nostdin', '-y', '-i', files[cv], '-vf', `select='${sel}',tile=3x2:padding=6:color=white`, '-frames:v', '1', out], { windowsHide: true });
    assert.equal(r.status, 0, String(r.stderr));
    assert.equal(cuts.length >= 5, true, `${cv}: the five cuts between the six scenes were found (${cuts.length})`);
  }
});
