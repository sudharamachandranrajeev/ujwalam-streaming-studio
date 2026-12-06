// SPDX-License-Identifier: GPL-3.0-or-later
// D487 camera pops: the Cam-Pop Frame page logic (run in a vm, no browser), the page's overlay rules, the
// /_ujwalam/campop.json route, the studio-ui camera pop module (targets, layer choice, "Set from my voice", host
// sync) and the registry entries. No host, no window, no child process.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import vm from 'node:vm';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createOverlayServer, OWN_OVERLAYS_DIR } from '../services/overlay-server/index.mjs';
import { createStaticServer } from '../services/overlay-server/static.mjs';
import { CAMPOP_FILE, camPopFx, camPopTargets, cameraChoices, createCamPop, FX_NAMES, gameLayers, gamePick, levelsToThreshold, presetCamPopKeys, readCamPopFile } from '../services/studio-ui/campop.mjs';
import { loadGuardConfig } from '../services/overlay-server/guards.mjs';
import { validateRegistry } from '../tools/registry-validate.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PAGE_DIR = path.join(OWN_OVERLAYS_DIR, 'ujwalam-campop-frame');
const frameSrc = readFileSync(path.join(PAGE_DIR, 'frame.js'), 'utf8');
const html = readFileSync(path.join(PAGE_DIR, 'index.html'), 'utf8');
const GUARDS = JSON.parse(readFileSync(path.join(REPO, 'data', 'effects', 'guards.json'), 'utf8'));
const MOTION = GUARDS.rules.campop.motion;
const CAL = GUARDS.rules.campop.calibrate;
const readJson = (p) => JSON.parse(readFileSync(path.join(REPO, p), 'utf8'));

function loadFrame() {
  const ctx = { URLSearchParams, isFinite, Number, Math, String, Array, Date };
  vm.createContext(ctx);
  vm.runInContext(frameSrc, ctx);
  return ctx.CamPopFrame;
}
const F = loadFrame();
const plain = (o) => JSON.parse(JSON.stringify(o));

// Legacy cam-pop (legacy/tools/cam-pop.mjs:129-146): six in-steps ease-out cubic from 0.72, six out-steps ease-in quad.
const LEGACY_IN = [1, 2, 3, 4, 5, 6].map((k) => 0.72 + 0.28 * (1 - (1 - k / 6) ** 3));
const LEGACY_OUT = [1, 2, 3, 4, 5, 6].map((j) => 1 - 0.28 * (j / 6) ** 2);

test('frame page: the camera scale follows the host steps (legacy values) at each step time', () => {
  const dur = GUARDS.effects.campop.durationMs;
  for (let k = 1; k <= 6; k++) {
    const t = (k - 1) * (MOTION.inMs / MOTION.steps);
    assert.ok(Math.abs(F.scaleAt(MOTION, t, dur - t) - LEGACY_IN[k - 1]) < 1e-9, `in-step ${k}`);
  }
  assert.equal(F.scaleAt(MOTION, MOTION.inMs, dur - MOTION.inMs), 1, 'hold');
  for (let j = 1; j <= 6; j++) {
    const t = dur - MOTION.outMs + (j - 1) * (MOTION.outMs / MOTION.steps);
    assert.ok(Math.abs(F.scaleAt(MOTION, t, dur - t) - LEGACY_OUT[j - 1]) < 1e-9, `out-step ${j}`);
  }
  assert.equal(F.scaleAt(null, 0, 100), 1, 'no motion: full size');
  assert.deepEqual(plain(F.scaled([20, 609, 394, 374], 0.5)), [118.5, 702.5, 197, 187], 'about the centre');
});

test('frame page: state, params and input checks', () => {
  assert.equal(F.stateAt(null, 300), 'off');
  assert.equal(F.stateAt({ elapsed: 10, remaining: 4990, fresh: true }, 300), 'in');
  assert.equal(F.stateAt({ elapsed: 10, remaining: 4990, fresh: false }, 300), 'live', 'a pop already running at load skips the entrance');
  assert.equal(F.stateAt({ elapsed: 1000, remaining: 4000, fresh: true }, 300), 'live');
  assert.equal(F.stateAt({ elapsed: 4800, remaining: 200, fresh: true }, 300), 'out');
  assert.equal(F.stateAt({ elapsed: 5000, remaining: 0, fresh: true }, 300), 'off');
  assert.deepEqual(plain(F.parseParams('?canvas=v&poll=5')), { canvas: 'v', poll: 16, debug: false, still: false });
  assert.deepEqual(plain(F.parseParams('?canvas=<x>&poll=abc&debug=1')), { canvas: 'h', poll: 33, debug: true, still: false });
  assert.equal(F.validRect([1, 2, 3]), false);
  assert.equal(F.validRect([1, 2, 0, 4]), false);
  assert.equal(F.validRect([1, 2, 3, 4]), true);
  assert.equal(F.validMotion({ fromScale: 2, steps: 6, inMs: 1, outMs: 1 }), false);
  assert.ok(F.ENTER_MS < 600 && F.EXIT_MS < 400);
});

test('frame page rules: plain script, no CDN, safe DOM, tokens only, entrance < 600 ms, exit < 400 ms', () => {
  for (const [name, src] of [['index.html', html], ['frame.js', frameSrc]]) {
    assert.doesNotMatch(src, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/, `${name}: safe DOM`);
    assert.doesNotMatch(src, /(src|href)\s*=\s*["']?(https?:)?\/\//i, `${name}: no remote load`);
    assert.doesNotMatch(src, /type=["']module["']/, `${name}: plain script`);
  }
  const css = html.slice(html.indexOf('<style>'), html.indexOf('</style>'));
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i, 'colours come from tokens');
  // Every entrance animation ends by ENTER_MS; every exit by EXIT_MS.
  const ends = (sel) => [...css.matchAll(new RegExp(`\\.cp\\.${sel}[^{]*\\{[^}]*animation:\\s*[a-z]+\\s+(\\d+)ms(?:\\s+(\\d+)ms)?`, 'g'))].map((m) => Number(m[1]) + Number(m[2] ?? 0));
  const delays = [...css.matchAll(/\.cp\.in [^{]*\{\s*animation-delay:\s*(\d+)ms/g)].map((m) => Number(m[1]));
  const inEnds = ends('in');
  assert.ok(inEnds.length >= 5, `entrance animations found: ${inEnds}`);
  const claw = Number(css.match(/\.cp\.in \.cp-claw \{\s*animation:\s*claw\s+(\d+)ms/)[1]) + Math.max(0, ...delays);
  assert.ok(Math.max(...inEnds, claw) <= F.ENTER_MS, `entrance ends ${inEnds}, claws ${claw}`);
  const outEnds = ends('out');
  assert.ok(outEnds.length >= 3 && Math.max(...outEnds) <= F.EXIT_MS, `exit ends ${outEnds}`);
  assert.doesNotMatch(css, /steps\(1\)/, 'no blink: nothing flips opacity in one frame');
});

async function get(port, p) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: p }, (res) => {
      let b = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { b += d; });
      res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], body: b }));
    }).on('error', reject);
  });
}

test('/_ujwalam/campop.json and the page are served; the route reads the canvas query', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'ujw-campop-'));
  for (const d of ['overlays', 'brand', 'kit']) (await import('node:fs')).mkdirSync(path.join(root, d));
  const seen = [];
  const s = createStaticServer({ root, port: 0, ownOverlays: OWN_OVERLAYS_DIR, campopJson: (cv) => { seen.push(cv); return { on: true, cv }; } });
  const port = await s.listen();
  try {
    const page = await get(port, '/overlays/ujwalam-campop-frame/index.html');
    assert.equal(page.status, 200);
    assert.match(page.body, /frame\.js/);
    assert.equal((await get(port, '/overlays/ujwalam-campop-frame/frame.js')).status, 200);
    const j = await get(port, '/_ujwalam/campop.json?canvas=v');
    assert.equal(j.status, 200);
    assert.deepEqual(JSON.parse(j.body), { on: true, cv: 'v' });
    await get(port, '/_ujwalam/campop.json?canvas=hhhhhhhh');
    assert.deepEqual(seen, ['v', 'hhhh'], 'the query is cut to 4 characters; camPopJson maps anything else to h');
  } finally {
    await s.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('camPopJson: elapsed and remaining time of the admitted pop, and the motion for the frame page', () => {
  let t = 5_000_000;
  const on = new Set(['campop', 'campop-chat-message']);
  const root = path.join(REPO, 'services', 'overlay-server', 'relay');
  const s = createOverlayServer({ root, guards: true, now: () => t, flags: { isOn: (id) => on.has(id) } });
  try {
    const j0 = s.camPopJson('h');
    assert.deepEqual(j0.motion, { fromScale: MOTION.fromScale, steps: MOTION.steps, inMs: MOTION.inMs, outMs: MOTION.outMs });
    assert.equal(j0.pop, null);
    s.rule.onChat();
    t += 1200;
    const j = s.camPopJson('h');
    assert.deepEqual(j.pop, { seq: 1, elapsedMs: 1200, remainingMs: GUARDS.effects.campop.durationMs - 1200 });
    on.delete('campop');
    assert.equal(s.camPopJson('h').pop, null, 'master off: nothing up for the page');
  } finally { s.guards.stop(); }
});

// ---- studio-ui camera pop module ----

const keysOf = presetCamPopKeys();
const DOC = {
  id: 'p1',
  canvases: [{ id: 'h', width: 1920, height: 1080 }, { id: 'v', width: 1080, height: 1920 }],
  scenes: [
    { id: 's1', name: 'Main', layers: [
      { id: 'cam-h', type: 'capture', name: 'Facecam', origin: { importer: 'preset', id: 'scene-default-h/facecam' }, placements: { h: { x: 20, y: 609, width: 394, height: 374 } } },
      { id: 'game', type: 'capture', name: 'Game', origin: { importer: 'preset', id: 'scene-default-h/game' }, placements: { h: { x: 0, y: 0, width: 1920, height: 1080 } } },
      { id: 'cam-v', type: 'duplicate', name: 'Facecam V', origin: { importer: 'preset', id: 'scene-default-v/facecam' }, placements: { v: { x: 431, y: 21, width: 521, height: 445 } } },
      { id: 'txt', type: 'text', name: 'Title' },
    ] },
  ],
};

test('targets: the scene presets mark the facecam; a picked layer wins; rects per canvas from the placements', () => {
  assert.deepEqual(keysOf('scene-default-h'), ['facecam']);
  assert.deepEqual(keysOf('../x'), [], 'only preset ids');
  const t = camPopTargets(DOC, keysOf);
  assert.deepEqual(t, { layers: ['cam-h', 'cam-v'], rects: { h: [20, 609, 394, 374], v: [431, 21, 521, 445] }, canvases: { h: [1920, 1080], v: [1080, 1920] }, from: 'preset' });
  const c = camPopTargets(DOC, keysOf, ['game', 'nope']);
  assert.deepEqual([c.layers, c.from, c.rects], [['game'], 'choice', { h: [0, 0, 1920, 1080] }]);
  assert.deepEqual(camPopTargets({ scenes: [{ layers: [{ id: 'x', type: 'capture' }] }] }, keysOf).from, 'none');
  assert.deepEqual(camPopTargets(null, keysOf).layers, []);
  assert.deepEqual(cameraChoices(DOC).map((r) => r.id), ['cam-h', 'game', 'cam-v'], 'capture and duplicate layers only');
});

test('"Set from my voice": the threshold is fraction x the percentile level, clamped; quiet or short reads are refused', () => {
  const n = CAL.sampleMs / 50;
  const talk = Array.from({ length: n }, (_, i) => (i % 4 === 0 ? 0.02 : 0.3)); // p75 = 0.3
  const r = levelsToThreshold(talk, CAL);
  assert.equal(r.level, 0.3);
  assert.equal(r.spikeLevel, Math.round(CAL.fraction * 0.3 * 1e4) / 1e4);
  assert.equal(levelsToThreshold(Array(n).fill(0.001), CAL).error, 'too-quiet');
  assert.equal(levelsToThreshold(Array(10).fill(0.3), CAL).error, 'too-few-samples');
  assert.equal(levelsToThreshold(Array(n).fill(1), CAL).spikeLevel, Math.min(CAL.maxLevel, CAL.fraction), 'clamped to maxLevel');
  assert.equal(levelsToThreshold([...Array(n).fill(NaN), 'x'], CAL).error, 'too-few-samples', 'junk is dropped');
});

function rig({ flags = ['campop', 'campop-voice'], levels = null } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'ujw-campop-ui-'));
  const projectFile = path.join(dir, 'project.json');
  writeFileSync(projectFile, JSON.stringify(DOC));
  const calls = [];
  const host = {
    key: '',
    async call(method, params) {
      calls.push({ method, params });
      if (method === 'campop.set') { this.key = params.key; return { ok: true }; }
      if (method === 'campop.status') return { up: false, phase: 'rest', starts: 0, extends: 0, busyTicks: 0 };
      if (method === 'campop.voiceLevels') { if (!levels) throw new Error('no mic'); return { levels }; }
      throw new Error(`unexpected ${method}`);
    },
  };
  const on = new Set(flags);
  const replies = [];
  const json = (res, status, body) => replies.push({ status, body });
  const cp = createCamPop({ host, flags: { isOn: (id) => on.has(id) }, dataDir: dir, projectFile: () => projectFile, json, sleep: async () => {}, now: () => Date.UTC(2026, 11, 5) });
  return { dir, projectFile, calls, host, on, replies, cp, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test('sync: sets the host once per change of the wanted state; the project file is never written', async () => {
  const r = rig();
  try {
    const before = readFileSync(r.projectFile, 'utf8');
    await r.cp.sync({ campop: { key: '' } });
    const set = r.calls.filter((c) => c.method === 'campop.set');
    assert.equal(set.length, 1);
    assert.deepEqual(set[0].params.layers, ['cam-h', 'cam-v']);
    assert.equal(set[0].params.on, true);
    assert.equal(set[0].params.alwaysVisible, false);
    assert.deepEqual(set[0].params.motion, { fromScale: MOTION.fromScale, steps: MOTION.steps, inMs: MOTION.inMs, outMs: MOTION.outMs, anchor: 'centre' });
    assert.deepEqual(set[0].params.info, { spikeLevel: null, rects: { h: [20, 609, 394, 374], v: [431, 21, 521, 445] }, canvases: { h: [1920, 1080], v: [1080, 1920] } });
    await r.cp.sync({ campop: { key: r.host.key } });
    assert.equal(r.calls.filter((c) => c.method === 'campop.set').length, 1, 'same key: no call');
    r.on.add('campop-always-visible');
    await r.cp.sync({ campop: { key: r.host.key } });
    const last = r.calls.filter((c) => c.method === 'campop.set').at(-1);
    assert.equal(last.params.alwaysVisible, true, 'a switch flip reaches the host on the next tick');
    // D491 c review fix: "camera always visible" is sent bare like off, so no other field can make the host refuse it
    assert.deepEqual(Object.keys(last.params).sort(), ['alwaysVisible', 'key', 'on']);
    assert.equal(last.params.on, true);
    await r.cp.sync({});
    assert.equal(r.calls.filter((c) => c.method === 'campop.set').length, 2, 'an older host without campop: nothing');
    assert.equal(readFileSync(r.projectFile, 'utf8'), before);
  } finally { r.done(); }
});

test('sync (D491): no decider in the host (overlay child down or without switches) keeps the camera on screen', async () => {
  const r = rig();
  try {
    await r.cp.sync({ campop: { key: '', decider: false } });
    const sets = () => r.calls.filter((c) => c.method === 'campop.set');
    assert.equal(sets().at(-1).params.on, false, 'nothing could pop it in, so the camera is not hidden');
    await r.cp.sync({ campop: { key: r.host.key, decider: true } });
    assert.equal(sets().at(-1).params.on, true, 'the child came up with its switches: pops on');
    await r.cp.sync({ campop: { key: r.host.key } });
    assert.equal(sets().length, 2, 'an older host (no decider field) counts as able: no change');
  } finally { r.done(); }
});

test('pop effects (D491): the switched-on effects and the guards.json numbers reach campop.set; values are in range', () => {
  const E = GUARDS.rules.campop.effects;
  const fx = camPopFx(E, (id) => id === 'campop-fx-punch' || id === 'campop-fx-neon');
  assert.deepEqual(fx.enabled, ['punch', 'neon']);
  assert.equal(fx.neon.color, 0x83a1dc, 'brand token --hud-cyan');
  assert.equal(E.neon.colorToken, '--hud-cyan');
  const { source: _s, status: _t, ...punch } = E.punch;
  assert.deepEqual(fx.punch, punch);
  assert.ok(E.punch.inMs < 600 && E.flip.inMs < 600 && E.punch.outMs < 400 && E.flip.outMs < 400, 'entrance < 600 ms, exit < 400 ms');
  // region: the overshoot past each side plus the shake stay inside the camera region's pad
  assert.ok((E.punch.overshoot - 1) / 2 + E.punch.shakePct / 100 <= GUARDS.rules.campop.regionPad);
  assert.deepEqual(camPopFx(E, () => false).enabled, [], 'none on: the host grows');
  for (const k of ['punch', 'flip', 'neon']) assert.ok(E[k].source && ['unverified', 'verified'].includes(E[k].status), k);
  // the guard file loader checks the block (a bad value is refused)
  const dir = mkdtempSync(path.join(tmpdir(), 'ujw-campop-fx-'));
  try {
    const bad = JSON.parse(JSON.stringify(GUARDS));
    bad.rules.campop.effects.punch.inMs = 900;
    writeFileSync(path.join(dir, 'g.json'), JSON.stringify(bad));
    assert.throws(() => loadGuardConfig(path.join(dir, 'g.json')), /punch\.inMs/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('sync (D491): campop.set carries the pop effects; a switch flip sends a new set', async () => {
  const r = rig({ flags: ['campop', 'campop-fx-grow', 'campop-fx-flip'] });
  try {
    await r.cp.sync({ campop: { key: '' } });
    const sets = () => r.calls.filter((c) => c.method === 'campop.set');
    assert.deepEqual(sets()[0].params.fx.enabled, ['grow', 'flip']);
    r.on.add('campop-fx-punch');
    await r.cp.sync({ campop: { key: r.host.key } });
    assert.deepEqual(sets().at(-1).params.fx.enabled, ['grow', 'punch', 'flip']);
  } finally { r.done(); }
});

test('routes: GET status, POST layer (saved in campop.json per project), POST voice (saved level, refusals)', async () => {
  const levels = Array.from({ length: CAL.sampleMs / 50 }, () => 0.2);
  const r = rig({ levels });
  try {
    const before = readFileSync(r.projectFile, 'utf8');
    assert.equal(await r.cp.handle('GET', '/ui/api/other', null, {}), false);
    await r.cp.handle('GET', '/ui/api/campop', null, {});
    let g = r.replies.at(-1);
    assert.equal(g.status, 200);
    assert.deepEqual([g.body.on, g.body.from, g.body.layers, g.body.spikeLevel, g.body.defaultSpikeLevel], [true, 'preset', ['cam-h', 'cam-v'], null, GUARDS.rules.campop.voice.spikeLevel]);
    assert.equal(g.body.host.phase, 'rest');

    await r.cp.handle('POST', '/ui/api/campop/layer', { layer: 'txt' }, {});
    assert.equal(r.replies.at(-1).status, 404, 'not a camera layer');
    await r.cp.handle('POST', '/ui/api/campop/layer', { layer: 'game', x: 1 }, {});
    assert.equal(r.replies.at(-1).status, 400);
    await r.cp.handle('POST', '/ui/api/campop/layer', { layer: 'game' }, {});
    assert.deepEqual(r.replies.at(-1), { status: 200, body: { ok: true, layers: ['game'] } });
    assert.deepEqual(readCamPopFile(r.dir).projects.p1.layers, ['game']);

    await r.cp.handle('POST', '/ui/api/campop/voice', {}, {});
    const v = r.replies.at(-1);
    assert.equal(v.status, 200);
    assert.equal(v.body.spikeLevel, Math.round(CAL.fraction * 0.2 * 1e4) / 1e4);
    const saved = readCamPopFile(r.dir).projects.p1;
    assert.equal(saved.spikeLevel, v.body.spikeLevel);
    assert.deepEqual(saved.layers, ['game'], 'the layer choice is kept');
    assert.equal(saved.setAt, '2026-12-05T00:00:00.000Z');
    assert.equal(r.cp.want().params.info.spikeLevel, v.body.spikeLevel, 'the next sync sends the new level');
    const vl = r.calls.find((c) => c.method === 'campop.voiceLevels');
    assert.deepEqual(vl.params, { ms: CAL.sampleMs }, 'levels only, no audio');

    await r.cp.handle('POST', '/ui/api/campop/layer', { layer: null }, {});
    assert.equal(readCamPopFile(r.dir).projects.p1.layers, undefined, 'back to the scene camera');
    await r.cp.handle('POST', '/ui/api/campop/voice', { x: 1 }, {});
    assert.equal(r.replies.at(-1).status, 400);
    assert.equal(readFileSync(r.projectFile, 'utf8'), before, 'project file untouched');
    assert.ok(readFileSync(path.join(r.dir, CAMPOP_FILE), 'utf8').endsWith('\n'));
  } finally { r.done(); }

  const quiet = rig({ levels: Array(400).fill(0) });
  try {
    await quiet.cp.handle('POST', '/ui/api/campop/voice', {}, {});
    assert.equal(quiet.replies.at(-1).status, 422);
    assert.equal(quiet.replies.at(-1).body.error, 'too-quiet');
  } finally { quiet.done(); }
  const nomic = rig();
  try {
    await nomic.cp.handle('POST', '/ui/api/campop/voice', {}, {});
    assert.deepEqual(nomic.replies.at(-1), { status: 409, body: { error: 'no-mic-feed' } });
  } finally { nomic.done(); }
});

test('registry: camera-pop function, cam-pop-rule and cam-pop-frame presets validate and match guards.json', () => {
  assert.deepEqual(validateRegistry('registry', REPO), []);
  const fn = readJson('registry/functions/camera-pop.json');
  const rule = readJson('registry/presets/cam-pop-rule.json');
  const frame = readJson('registry/presets/cam-pop-frame.json');
  assert.equal(rule.function, 'camera-pop');
  const { fromScale, steps, inMs, outMs, anchor } = MOTION;
  assert.deepEqual(rule.params, { fromScale, steps, inMs, outMs, anchor, effect: 'grow' }, 'preset = guards.json motion');
  assert.deepEqual(fn.params.defaults, rule.params);
  // D491: one preset per pop effect, each naming its effect, all similar to each other
  for (const fx of FX_NAMES.filter((n) => n !== 'grow')) {
    const p = readJson(`registry/presets/cam-pop-${fx}.json`);
    assert.equal(p.function, 'camera-pop');
    assert.deepEqual(p.params, { ...rule.params, effect: fx });
    assert.ok(rule.similar.includes(p.id) && p.similar.includes('cam-pop-rule'));
  }
  assert.deepEqual(fn.params.schema.properties.effect.enum, FX_NAMES);
  assert.equal(fn.durationMs, GUARDS.effects.campop.durationMs);
  assert.ok(fn.flashesPerSec <= 3);
  assert.deepEqual(rule.similar, ['cam-pop-frame', ...FX_NAMES.filter((n) => n !== 'grow').map((n) => `cam-pop-${n}`)]);
  assert.deepEqual(frame.similar, ['cam-pop-rule']);
  assert.equal(frame.params.page, 'ujwalam-campop-frame');
  assert.equal(frame.params.enterMs, F.ENTER_MS);
  assert.equal(frame.params.exitMs, F.EXIT_MS);
  assert.equal(frame.tags.flashes, 'none');
});

test('pop effects (D491 b): bounce, squash, slide and spotlight reach campop.set with the mic and the game layers', () => {
  const E = GUARDS.rules.campop.effects;
  const fx = camPopFx(E, (id) => id.startsWith('campop-fx-'), { audioSource: 'mic-1', dimLayers: ['game', 'bad id!', 'g2'] });
  assert.deepEqual(fx.enabled, FX_NAMES);
  const nums = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => typeof v === 'number'));
  assert.deepEqual(fx.bounce, { ...nums(E.bounce), audioSource: 'mic-1' });
  assert.deepEqual(fx.squash, nums(E.squash));
  assert.deepEqual(fx.slide, nums(E.slide));
  assert.deepEqual(fx.spotlight, { dim: E.spotlight.dim, inMs: E.spotlight.inMs, outMs: E.spotlight.outMs, cooldownMs: E.spotlight.cooldownMs, dimLayers: ['game', 'g2'] });
  // D491 c: rim, tilt and takeover (the takeover may cover only the game layers)
  assert.deepEqual(fx.rim, nums(E.rim));
  assert.deepEqual(fx.tilt, nums(E.tilt));
  assert.deepEqual(fx.takeover, { ...nums(E.takeover), underLayers: ['game', 'g2'] });
  // D491 d: the freeze-zoom freezes the same game layers
  assert.deepEqual(fx.freeze, { ...nums(E.freeze), layers: ['game', 'g2'] });
  assert.ok(E.freeze.inMs < 600 && E.freeze.outMs < 400, 'freeze: entrance < 600 ms, exit < 400 ms');
  assert.ok(E.freeze.source && E.freeze.status === 'unverified');
  for (const k of ['tilt', 'takeover']) assert.ok(E[k].inMs < 600 && E[k].outMs < 400, `${k}: entrance < 600 ms, exit < 400 ms`);
  for (const k of ['rim', 'tilt', 'takeover']) assert.ok(E[k].source && ['unverified', 'verified'].includes(E[k].status), k);
  assert.equal(camPopFx(E, () => true, { audioSource: '../x' }).bounce.audioSource, undefined, 'ids only');
  for (const k of ['squash', 'slide', 'spotlight']) assert.ok(E[k].inMs < 600 && E[k].outMs < 400, `${k}: entrance < 600 ms, exit < 400 ms`);
  for (const k of ['bounce', 'squash', 'slide', 'spotlight']) assert.ok(E[k].source && ['unverified', 'verified'].includes(E[k].status), k);
  assert.ok(E.spotlight.dim > 0 && E.spotlight.dim <= 0.5, 'a gentle dim');
});

test('spotlight (D491 b, c review): the game layers are a picked layer, else the known game; never the camera, an overlay or another video device', () => {
  const doc = {
    devices: [{ id: 'card', kind: 'capture-card' }, { id: 'web', kind: 'camera' }],
    scenes: [{ id: 's', layers: [
      { id: 'cam', type: 'capture', source: { device: 'web' } },
      { id: 'game', type: 'capture', source: { device: 'card' } },
      { id: 'game-v', type: 'duplicate', source: { layer: 'game' } },
      { id: 'cam-v', type: 'duplicate', source: { layer: 'cam' } },
      { id: 'alert', type: 'browser', source: {} },
    ] }],
  };
  assert.deepEqual(gameLayers(doc, ['cam', 'cam-v']), ['game', 'game-v']);
  // D491 c review fix (LOW 4): the Meld importer files every video device as 'camera'. No known game then: nothing is
  // dimmed (it used to dim "any other video device", a second camera too)
  const meld = { ...doc, devices: [{ id: 'card', kind: 'camera' }, { id: 'web', kind: 'camera' }, { id: 'cam2', kind: 'camera' }] };
  meld.scenes = [{ id: 's', layers: [...doc.scenes[0].layers, { id: 'second-cam', type: 'capture', source: { device: 'cam2' } }] }];
  assert.deepEqual(gameLayers(meld, ['cam', 'cam-v']), [], 'no known game: no dim');
  // the device bound to the game-capture role is known
  const role = { ...meld, devices: [{ id: 'card', kind: 'camera', origin: { id: 'role/game-capture' } }, ...meld.devices.slice(1)] };
  assert.deepEqual(gameLayers(role, ['cam', 'cam-v']), ['game', 'game-v']);
  // a scene preset's game layer is known
  const preset = { ...meld, scenes: [{ id: 's', layers: meld.scenes[0].layers.map((l) => (l.id === 'game' ? { ...l, origin: { importer: 'preset', id: 'scene-default-h/game' } } : l)) }] };
  assert.deepEqual(gameLayers(preset, ['cam', 'cam-v']), ['game', 'game-v']);
  // the user's pick wins (and its duplicates come with it); a pick that is not a capture or duplicate layer is ignored
  assert.deepEqual(gameLayers(meld, ['cam', 'cam-v'], 'second-cam'), ['second-cam']);
  assert.deepEqual(gameLayers(doc, ['cam', 'cam-v'], 'alert'), ['game', 'game-v']);
  assert.deepEqual(gameLayers(doc, ['game']), [], 'a game layer picked as the camera is never dimmed');
  assert.deepEqual(gameLayers(null), []);
});

test('sync (D491 review): the master switch off is sent bare ({on:false}), so nothing else in the call can be refused', async () => {
  const r = rig({ flags: ['campop-fx-punch'] });
  try {
    await r.cp.sync({ campop: { key: '' } });
    const set = r.calls.filter((c) => c.method === 'campop.set');
    assert.equal(set.length, 1);
    assert.deepEqual(Object.keys(set[0].params).sort(), ['key', 'on']);
    assert.equal(set[0].params.on, false);
  } finally { r.done(); }
});

test('routes (D491 c): POST game saves the game layer per project; GET says how many the spotlight dims', async () => {
  const r = rig({ flags: ['campop', 'campop-fx-spotlight'] });
  try {
    await r.cp.handle('GET', '/ui/api/campop', null, {});
    let g = r.replies.at(-1).body;
    assert.equal(g.gameLayers, 1, 'the scene preset game layer');
    assert.equal(g.gameChosen, null);
    assert.deepEqual(g.gameChoices.map((c) => c.id), ['game'], 'the camera layers are not offered as the game');
    await r.cp.handle('POST', '/ui/api/campop/game', { layer: 'cam-h' }, {});
    assert.equal(r.replies.at(-1).status, 404, 'a camera is never the game');
    await r.cp.handle('POST', '/ui/api/campop/game', { layer: 'txt' }, {});
    assert.equal(r.replies.at(-1).status, 404);
    await r.cp.handle('POST', '/ui/api/campop/game', { layer: 'game', x: 1 }, {});
    assert.equal(r.replies.at(-1).status, 400);
    await r.cp.handle('POST', '/ui/api/campop/game', { layer: 'game' }, {});
    assert.deepEqual(r.replies.at(-1), { status: 200, body: { ok: true, gameLayers: ['game'] } });
    assert.equal(readCamPopFile(r.dir).projects.p1.game, 'game');
    assert.deepEqual(r.cp.want().params.fx.spotlight.dimLayers, ['game']);
    await r.cp.handle('POST', '/ui/api/campop/game', { layer: null }, {});
    assert.equal(readCamPopFile(r.dir).projects.p1.game, undefined);
  } finally { r.done(); }
});

test('game layer (D491 d review, L7): a pick that has become the camera falls back to the known game; the status says so', () => {
  const doc = {
    devices: [{ id: 'card', kind: 'capture-card' }, { id: 'web', kind: 'camera' }, { id: 'cam2', kind: 'camera' }],
    scenes: [{ id: 's', layers: [
      { id: 'cam', type: 'capture', source: { device: 'web' } },
      { id: 'game', type: 'capture', source: { device: 'card' } },
      { id: 'game-v', type: 'duplicate', source: { layer: 'game' } },
      { id: 'second-cam', type: 'capture', source: { device: 'cam2' } },
    ] }],
  };
  assert.deepEqual(gameLayers(doc, ['cam'], 'second-cam'), ['second-cam'], 'the pick in use');
  assert.equal(gamePick(doc, ['cam'], 'second-cam'), 'picked');
  // the user then picked that layer as the camera: the known game is used again (before: nothing at all)
  assert.deepEqual(gameLayers(doc, ['second-cam'], 'second-cam'), ['game', 'game-v']);
  assert.equal(gamePick(doc, ['second-cam'], 'second-cam'), 'camera');
  assert.deepEqual(gameLayers(doc, ['cam'], 'gone'), ['game', 'game-v']);
  assert.equal(gamePick(doc, ['cam'], 'gone'), 'missing');
  assert.equal(gamePick(doc, ['cam'], null), 'none');
});

test('routes (D491 d review, L7): GET says when the picked game layer is the camera now', async () => {
  const r = rig({ flags: ['campop', 'campop-fx-spotlight'] });
  try {
    await r.cp.handle('POST', '/ui/api/campop/game', { layer: 'game' }, {});
    await r.cp.handle('GET', '/ui/api/campop', null, {});
    assert.equal(r.replies.at(-1).body.gamePick, 'picked');
    await r.cp.handle('POST', '/ui/api/campop/layer', { layer: 'game' }, {}); // the game layer becomes the camera
    await r.cp.handle('GET', '/ui/api/campop', null, {});
    const g = r.replies.at(-1).body;
    assert.equal(g.gamePick, 'camera');
    assert.ok(!r.cp.want().params.fx.spotlight.dimLayers.includes('game'), 'the camera is never dimmed or frozen');
    assert.ok(!r.cp.want().params.fx.freeze.layers.includes('game'));
  } finally { r.done(); }
});
