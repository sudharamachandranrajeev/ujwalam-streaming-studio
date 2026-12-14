// SPDX-License-Identifier: GPL-3.0-or-later
// Looks L2 (D517): Settings > Game effect looks and Camera pop looks. The model (controls from the schema, flash guard,
// colour sets), the routes (save, refuse past a guard, reset, choices, sets, previews never on air), and the proof that
// the places where the effects really run read the store: the live effects runtime (services/overlay-server/livefx.mjs)
// and the camera pop sync (services/studio-ui/campop.mjs), from the next cue or status tick, also on air (D332).
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CHOICE_LOOKS, CHOICE_MOMENT, FX_CATEGORY, POP_CATEGORY, POP_NAMES, campopEnabled, campopWithLooks, colourSets, createEffectLooks as createRuntimeLooks,
  effectControls, loadCameraPops, loadGameEffects, lookPalette, previewCues, resolveEffect, resolvePop } from '../services/looks/effects.mjs';
import { loadGuards, paramProblems, readLooks, writeLooks } from '../services/looks/overrides.mjs';
import { createPreviewQueue, defaultRenderers } from '../services/looks/previews.mjs';
import { liveFxPreviewQuery } from '../services/looks/host-render.mjs';
import { encodePng, testCard } from '../services/looks/transition-render.mjs';
import { createEffectLooks } from '../services/studio-ui/looks-effect-routes.mjs';
import { createLiveFx, loadLiveFx, LIVEFX_KEYS } from '../services/overlay-server/livefx.mjs';
import { FX_NAMES, createCamPop } from '../services/studio-ui/campop.mjs';
import { loadGuardConfig } from '../services/overlay-server/guards.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dirs = [];
const tmp = () => { const d = mkdtempSync(path.join(os.tmpdir(), 'ujw-l2-')); dirs.push(d); return d; };
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const GUARDS = JSON.parse(readFileSync(path.join(REPO, 'data', 'effects', 'guards.json'), 'utf8'));
const FLAGS = JSON.parse(readFileSync(path.join(REPO, 'data', 'flags.json'), 'utf8')).flags;
const fxm = loadGameEffects();
const popm = loadCameraPops({ rule: GUARDS.rules.campop });

describe('the model', () => {
  test('game effects: the 27 live effects, the 3 looks and the moment pool; controls from each schema', () => {
    assert.equal(fxm.effects.length, 27);
    assert.deepEqual(fxm.effects.map((e) => e.key).sort(), [...LIVEFX_KEYS].sort());
    assert.deepEqual(fxm.looks.map((l) => l.id).sort(), ['lfx-look-esports', 'lfx-look-fire', 'lfx-look-neon']);
    assert.deepEqual([...fxm.moment].sort(), ['lfx-edge-arcs', 'lfx-emote-fountain']);
    const slam = fxm.effects.find((e) => e.key === 'kill-slam');
    assert.deepEqual(effectControls(slam, fxm).map((c) => [c.key, c.kind]), [['showMs', 'number'], ['caption', 'string']]);
    const stinger = effectControls(fxm.effects.find((e) => e.key === 'kill-stinger'), fxm);
    assert.deepEqual(stinger.map((c) => c.key), ['volume', 'cooldownMs']);
    assert.equal(stinger.find((c) => c.key === 'volume').max, 0.55);
    // every effect gets at least one control, and every shipped value is inside its control
    for (const e of fxm.effects) {
      const cs = effectControls(e, fxm);
      assert.ok(cs.length > 0, e.id);
      assert.deepEqual(paramProblems(cs, Object.fromEntries(cs.map((c) => [c.key, e.base[c.key]]))), [], e.id);
    }
  });

  test('flash guard: a flash strength can only go down from the tested value; a stored value past it is clamped', () => {
    const takeover = fxm.effects.find((e) => e.key === 'takeover');
    const c = effectControls(takeover, fxm).find((x) => x.key === 'flashPeak');
    assert.equal(c.max, takeover.base.flashPeak);
    assert.equal(c.flashGuard, true);
    assert.match(paramProblems([c], { flashPeak: takeover.base.flashPeak + 0.05 }).join(), /between/);
    assert.deepEqual(paramProblems([c], { flashPeak: 0 }), []);
    // a file written by hand (or an old version) cannot pass the guard either: the runtime clamps it
    const looks = { [FX_CATEGORY]: { 'lfx-takeover': { params: { flashPeak: 0.3, showMs: 99999 } } } };
    const r = resolveEffect(takeover, looks, fxm);
    assert.equal(r.values.flashPeak, takeover.base.flashPeak);
    assert.equal(r.values.showMs, 3000);
  });

  test('looks: seven colour roles from the theme tokens; a colour set keeps its colours', () => {
    const neon = fxm.looks.find((l) => l.id === 'lfx-look-neon');
    const cs = effectControls(neon, fxm);
    assert.equal(cs.length, 7);
    assert.ok(cs.every((c) => c.kind === 'enum' && c.options.every((o) => /^--[a-z0-9-]+$/.test(o)) && c.labels.length === c.options.length));
    const looks = { [FX_CATEGORY]: { 'lfx-look-neon': { params: { palette_a: '--flare' } }, 'set-mine': { params: { name: 'Mine', ...Object.fromEntries(['a', 'b', 'c', 'deep', 'hot', 'arc', 'text'].map((r) => [`palette_${r}`, '--ink'])) } },
      'set-bad': { params: { name: 'Bad', palette_a: '--not-a-token' } } } };
    assert.equal(lookPalette('lfx-look-neon', looks, fxm).palette.a, '--flare');
    assert.equal(lookPalette('lfx-look-neon', looks, fxm).palette.b, neon.base.palette.b);
    assert.deepEqual(colourSets(looks, fxm).map((s) => s.id), ['set-mine'], 'an incomplete set is left out');
    assert.equal(lookPalette('set-mine', looks, fxm).palette.hot, '--ink');
  });

  test('camera pops: the 12 pops and the frame; defaults from guards.json; ranges keep entrances < 600 ms and exits < 400 ms', () => {
    assert.deepEqual(popm.items.filter((i) => i.fx).map((i) => i.fx).sort(), [...POP_NAMES].sort());
    assert.deepEqual([...POP_NAMES].sort(), [...FX_NAMES].sort(), 'the same names as the host');
    assert.ok(popm.items.some((i) => i.id === 'cam-pop-frame' && i.source === 'frame'));
    for (const it of popm.items) {
      const r = resolvePop(it, {});
      assert.deepEqual(paramProblems(r.controls, it.base), [], `${it.id} ships inside its ranges`);
      for (const c of r.controls) {
        if (c.key === 'inMs') assert.ok(c.max < 600, `${it.id} inMs`);
        if (c.key === 'outMs') assert.ok(c.max < 400, `${it.id} outMs`);
      }
    }
    assert.equal(popm.items.find((i) => i.fx === 'grow').base.inMs, GUARDS.rules.campop.motion.inMs);
    assert.equal(popm.items.find((i) => i.fx === 'punch').base.overshoot, GUARDS.rules.campop.effects.punch.overshoot);
    // the tilt sheen never sweeps more than once a second, the spotlight never fades faster than 300 ms
    const tilt = resolvePop(popm.items.find((i) => i.fx === 'tilt'), {}).controls.find((c) => c.key === 'sheenEveryMs');
    assert.ok(tilt.min >= 1000);
    const spot = resolvePop(popm.items.find((i) => i.fx === 'spotlight'), {}).controls;
    assert.ok(spot.find((c) => c.key === 'inMs').min >= 300 && spot.find((c) => c.key === 'outMs').min >= 300);
  });

  test('camera pops: the user values over guards.json (only the changed keys); the choice narrows the switched-on pops', () => {
    const looks = { [POP_CATEGORY]: { 'cam-pop-punch': { params: { inMs: 250, overshoot: 9 } }, 'cam-pop-rule': { params: { fromScale: 0.6 } }, choice: { mode: 'fixed', ticked: ['cam-pop-punch'] } } };
    const { motion, effects } = campopWithLooks(GUARDS.rules.campop, looks, popm);
    assert.equal(effects.punch.inMs, 250);
    assert.equal(effects.punch.overshoot, 1.15, 'clamped to the range');
    assert.equal(effects.punch.shakeHz, GUARDS.rules.campop.effects.punch.shakeHz);
    assert.equal(motion.fromScale, 0.6);
    assert.equal(GUARDS.rules.campop.effects.punch.inMs, 300, 'guards.json itself is not changed');
    assert.deepEqual(campopEnabled(['grow', 'punch', 'flip', 'spotlight'], looks, popm), ['punch', 'spotlight']);
    assert.deepEqual(campopEnabled(['grow', 'flip'], looks, popm), ['grow', 'flip'], 'a pick that is switched off: the switches decide');
    const rnd = { [POP_CATEGORY]: { choice: { mode: 'random', ticked: ['cam-pop-flip', 'cam-pop-neon'] } } };
    assert.deepEqual(campopEnabled(['grow', 'punch', 'flip', 'neon'], rnd, popm), ['flip', 'neon']);
  });

  test('camera pops: a hand-written value past a brightness bound is clamped; the colour is a token with plain labels', () => {
    const looks = { [POP_CATEGORY]: { 'cam-pop-neon': { params: { glowPct: 6, colorToken: '#ffffff' } }, 'cam-pop-rim': { params: { min: 0.1, releaseMs: 100 } } } };
    const { effects } = campopWithLooks(GUARDS.rules.campop, looks, popm);
    assert.equal(effects.neon.glowPct, 4);
    assert.equal(effects.neon.color, GUARDS.rules.campop.effects.neon.color, 'a free hex is never used');
    assert.equal(effects.rim.min, 0.35);
    assert.equal(effects.rim.releaseMs, 400);
    const c = resolvePop(popm.items.find((i) => i.fx === 'neon'), {}).controls.find((x) => x.key === 'colorToken');
    assert.equal(c.kind, 'enum');
    assert.ok(c.options.every((o) => /^--/.test(o) && popm.tokenHex[o]));
    assert.equal(c.labels[c.options.indexOf('--hud-cyan')], 'Hud cyan');
  });

  test('guards.json is read once per change, not per pop', () => {
    assert.equal(loadGuards(), loadGuards(), 'the same object while the file is unchanged');
  });

  test('previews: cues carry the user values and look; the page query stays short', () => {
    const slam = fxm.effects.find((e) => e.key === 'kill-slam');
    const look = lookPalette('lfx-look-fire', {}, fxm);
    const { cues, everyMs } = previewCues(slam, { showMs: 900, caption: 'MINE' }, look, (n) => GUARDS.effects[n]?.durationMs, fxm);
    assert.equal(cues[0].effect, 'kill-slam');
    assert.equal(cues[0].params.showMs, 900);
    assert.equal(cues[0].look.id, 'fire');
    assert.equal(cues[0].maxMs, GUARDS.effects['lfx-kill-slam'].durationMs);
    assert.ok(everyMs >= 2000);
    for (const e of fxm.effects) {
      const c = previewCues(e, {}, look, (n) => GUARDS.effects[n]?.durationMs, fxm);
      assert.ok(liveFxPreviewQuery(c.cues).length < 4000, e.id);
    }
  });
});

describe('the runtimes read the store (D332: from the next time it plays, also on air)', () => {
  function rig(dataDir) {
    let t = Date.parse('2026-12-11T20:00:00Z');
    const out = [];
    const timers = [];
    const on = (id) => FLAGS.find((f) => f.id === id)?.default === true || id.startsWith('live-fx');
    const fx = createLiveFx({ bundle: loadLiveFx(), flagOn: on, gate: () => ({ allow: true }), publish: (f) => out.push(f), now: () => t, readRows: () => [], dataDir,
      setTimer: (fn, ms) => { const x = { at: t + ms, fn }; timers.push(x); return x; }, clearTimer: (x) => { const i = timers.indexOf(x); if (i >= 0) timers.splice(i, 1); } });
    const kill = () => { t += 5000; fx.onGame({ event: 'kill', detector: 'M5', status: 'unverified', atMs: t, seq: 1 }); };
    return { fx, out, kill, onLive: () => fx.onLiveState?.(true) };
  }
  const slamOf = (out) => out.filter((f) => f.effect === 'kill-slam').at(-1);

  test('live effects: a saved value plays on the next cue, while live; reset brings the shipped value back', () => {
    const d = tmp();
    const r = rig(d);
    r.onLive();
    r.kill();
    const shipped = slamOf(r.out) ?? r.out.find((f) => f.effect === 'spark-hit');
    assert.ok(shipped, JSON.stringify(r.out.map((f) => f.effect)));
    writeLooks(d, { [FX_CATEGORY]: { 'lfx-kill-slam': { params: { showMs: 900, caption: 'GOT HIM' } }, 'lfx-spark-hit': { params: { showMs: 500 } }, 'lfx-stats-chip': { params: { label: 'TODAY' } } } });
    r.out.length = 0;
    r.kill();
    const chip = r.out.find((f) => f.effect === 'stats-chip');
    assert.equal(chip.params.label, 'TODAY', 'the next cue has the new value');
    const accent = r.out.find((f) => f.effect === 'kill-slam' || f.effect === 'spark-hit');
    if (accent.effect === 'kill-slam') { assert.equal(accent.params.showMs, 900); assert.equal(accent.params.caption, 'GOT HIM'); } else assert.equal(accent.params.showMs, 500);
    writeLooks(d, {});
    r.out.length = 0;
    r.kill();
    assert.notEqual(r.out.find((f) => f.effect === 'stats-chip').params.label, 'TODAY');
  });

  test('live effects: a value past a guard in the file is clamped before it reaches the page', () => {
    const d = tmp();
    writeFileSync(path.join(d, 'settings.json'), JSON.stringify({ looks: { [FX_CATEGORY]: { 'lfx-stats-chip': { params: { showMs: 999999 } } } } }));
    const r = rig(d);
    r.kill();
    assert.equal(r.out.find((f) => f.effect === 'stats-chip').params.showMs, 3000);
  });

  test('live effects: "Only the selected one" look (a colour set) and the moment burst choice', () => {
    const d = tmp();
    const pal = Object.fromEntries(['a', 'b', 'c', 'deep', 'hot', 'arc', 'text'].map((x) => [`palette_${x}`, '--flare']));
    writeLooks(d, { [FX_CATEGORY]: { 'set-all-flare': { params: { name: 'All flare', ...pal } }, [CHOICE_LOOKS]: { mode: 'fixed', ticked: ['set-all-flare'] } } });
    const r = rig(d);
    r.kill();
    const f = r.out.find((x) => x.look);
    assert.equal(f.look.id, 'set-all-flare');
    assert.equal(f.look.palette.text, '--flare');
    // the look choice changes mid-stream: the next moment uses it
    writeLooks(d, { [FX_CATEGORY]: { 'lfx-look-neon': { params: { palette_a: '--ember' } }, [CHOICE_LOOKS]: { mode: 'fixed', ticked: ['lfx-look-neon'] } } });
    r.out.length = 0;
    r.kill();
    const g = r.out.find((x) => x.look);
    assert.equal(g.look.id, 'neon');
    assert.equal(g.look.palette.a, '--ember');
    // moment: "Only the selected one" = arcs only
    const rt = createRuntimeLooks({ readLooks: () => ({ [FX_CATEGORY]: { [CHOICE_MOMENT]: { mode: 'fixed', ticked: ['lfx-edge-arcs'] } } }) });
    assert.deepEqual(rt.momentOrder(), ['lfx-edge-arcs']);
    const rr = createRuntimeLooks({ readLooks: () => ({ [FX_CATEGORY]: { [CHOICE_MOMENT]: { mode: 'random', ticked: ['lfx-edge-arcs', 'lfx-emote-fountain'] } } }), seed: 3 });
    const picks = Array.from({ length: 6 }, () => rr.momentOrder()[0]);
    for (let i = 1; i < picks.length; i += 1) assert.notEqual(picks[i], picks[i - 1], 'no repeat of the last one');
    assert.equal(createRuntimeLooks({ readLooks: () => ({}) }).momentOrder(), null, 'no choice: the moment pool decides');
    // one pool per choice: a changed tick list replaces the old pool (no growth over a stream)
    let ticked = ['lfx-edge-arcs', 'lfx-emote-fountain'];
    const rp = createRuntimeLooks({ readLooks: () => ({ [FX_CATEGORY]: { [CHOICE_MOMENT]: { mode: 'random', ticked } } }) });
    for (let i = 0; i < 5; i += 1) { ticked = i % 2 ? ['lfx-edge-arcs', 'lfx-emote-fountain'] : ['lfx-emote-fountain', 'lfx-edge-arcs']; rp.momentOrder(); }
    assert.equal(rp.poolCount(), 1);
  });

  test('camera pops: the next status tick sends the user values and the chosen pop to the host, also on air', async () => {
    const d = tmp();
    const calls = [];
    const host = { async call(m, p) { calls.push({ m, p }); return { ok: true }; } };
    const on = new Set(['campop', ...FX_NAMES.map((n) => `campop-fx-${n}`)]);
    const cp = createCamPop({ host, flags: { isOn: (id) => on.has(id) }, dataDir: d, projectFile: () => null, json: () => {}, sleep: async () => {} });
    await cp.sync({ live: true, campop: { key: '', decider: true } });
    const first = calls.at(-1).p;
    assert.equal(first.fx.punch.inMs, GUARDS.rules.campop.effects.punch.inMs);
    writeLooks(d, { [POP_CATEGORY]: { 'cam-pop-punch': { params: { inMs: 200 } }, 'cam-pop-neon': { params: { colorToken: '--flare' } }, 'cam-pop-rule': { params: { steps: 4 } }, choice: { mode: 'fixed', ticked: ['cam-pop-punch'] } } });
    await cp.sync({ live: true, campop: { key: first.key, decider: true } });
    const next = calls.at(-1).p;
    assert.notEqual(next.key, first.key);
    assert.equal(next.fx.punch.inMs, 200);
    assert.equal(next.fx.neon.color, 0xf6937d, 'a token: its hex in the default theme (camera-pop-looks.json tokenHex)');
    // the change key is the whole wanted state (no cut-off): measured here with every pop on and every param set
    const full = JSON.stringify(next);
    assert.ok(full.length > 1000, `wanted state is ${full.length} characters`);
    assert.equal(typeof next.key, 'string');
    assert.ok(next.key.length <= 128, 'only a short hash goes to the host (its limit is 128)');
    assert.equal(next.motion.steps, 4);
    assert.deepEqual(next.fx.enabled.filter((n) => !['spotlight', 'takeover', 'freeze'].includes(n)), ['punch']);
    assert.ok(next.fx.enabled.includes('spotlight'), 'big-moment pops stay');
  });
});

describe('the routes', () => {
  function rig({ onAir = false, renderers = {} } = {}) {
    const dataDir = tmp();
    const previews = createPreviewQueue({ dataDir, isOnAir: async () => onAir, engineBusy: async () => false, livePollMs: 10_000,
      renderers: { ...defaultRenderers(), ...renderers }, ...(onAir ? { sleep: () => new Promise(() => {}) } : {}) });
    const routes = createEffectLooks({ dataDir, previews });
    const call = (method, route, body, query = null) => new Promise((resolve) => {
      const res = { code: 0, writeHead(c) { this.code = c; }, end(b) { resolve({ code: this.code, body: JSON.parse(b) }); } };
      void routes.handle(method, route, body, res, query ? new URLSearchParams(query) : null);
    });
    return { dataDir, previews, call, get: (r, q) => call('GET', r, null, q), post: (r, b) => call('POST', r, b) };
  }
  const B = '/ui/api/look-settings/effects';

  test('the pages list their items; an unknown page or item is refused', async () => {
    const s = rig();
    const g = await s.get(B, 'page=game-effects');
    assert.equal(g.code, 200);
    assert.equal(g.body.effects.length, 27);
    assert.equal(g.body.looks.length, 3);
    assert.equal(g.body.moment.length, 2);
    assert.deepEqual(g.body.choices, { looks: null, moment: null });
    const c = await s.get(B, 'page=camera-pops');
    assert.equal(c.body.items.length, 13);
    assert.equal(c.body.items.filter((i) => i.pickable).length, 9);
    assert.equal((await s.get(B, 'page=nope')).code, 404);
    assert.equal((await s.get(`${B}/item`, 'page=game-effects&id=lfx-nope')).code, 404);
    assert.equal((await s.get(`${B}/item`, 'page=game-effects&id=../x')).code, 404);
  });

  test('save, refuse past a guard (nothing saved), reset', async () => {
    const s = rig();
    let r = await s.post(`${B}/item`, { op: 'save', page: 'game-effects', id: 'lfx-kill-stinger', params: { volume: 0.2, cooldownMs: 800 } });
    assert.equal(r.code, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.overridden.sort(), ['cooldownMs', 'volume']);
    assert.deepEqual(readLooks(s.dataDir)[FX_CATEGORY]['lfx-kill-stinger'].params, { volume: 0.2, cooldownMs: 800 });
    r = await s.post(`${B}/item`, { op: 'save', page: 'game-effects', id: 'lfx-kill-stinger', params: { volume: 0.9 } });
    assert.equal(r.code, 400);
    assert.equal(readLooks(s.dataDir)[FX_CATEGORY]['lfx-kill-stinger'].params.volume, 0.2, 'nothing saved');
    r = await s.post(`${B}/item`, { op: 'save', page: 'game-effects', id: 'lfx-takeover', params: { flashPeak: 0.3 } });
    assert.equal(r.code, 400, 'past the flash guard');
    r = await s.post(`${B}/item`, { op: 'save', page: 'game-effects', id: 'lfx-kill-slam', params: { caption: 'A\u0007' } });
    assert.equal(r.code, 400);
    r = await s.post(`${B}/item`, { op: 'save', page: 'game-effects', id: 'lfx-kill-slam', params: { extra: 1 } });
    assert.equal(r.code, 400);
    r = await s.post(`${B}/item`, { op: 'save', page: 'camera-pops', id: 'cam-pop-punch', params: { outMs: 450 } });
    assert.equal(r.code, 400, 'an exit of 400 ms or more is refused');
    r = await s.post(`${B}/item`, { op: 'save', page: 'camera-pops', id: 'cam-pop-neon', params: { colorToken: '--flare' } });
    assert.equal(r.code, 200);
    assert.equal(r.body.values.colorToken, '--flare');
    assert.equal(r.body.preview.frames, undefined, 'a save answers the preview state only');
    // brightness: only calmer than the shipped (measured) value; no free colour
    for (const [id, params] of [['cam-pop-neon', { colorToken: '#00ff88' }], ['cam-pop-neon', { color: '#00ff88' }], ['cam-pop-neon', { glowPct: 5 }],
      ['cam-pop-rim', { min: 0.3 }], ['cam-pop-rim', { releaseMs: 350 }], ['cam-pop-spotlight', { dim: 0.45 }], ['cam-pop-spotlight', { inMs: 400 }],
      ['cam-pop-tilt', { sheen: 0.38 }], ['cam-pop-tilt', { sheenEveryMs: 2000 }]]) {
      assert.equal((await s.post(`${B}/item`, { op: 'save', page: 'camera-pops', id, params })).code, 400, `${id} ${JSON.stringify(params)}`);
    }
    r = await s.post(`${B}/item`, { op: 'reset', page: 'game-effects', id: 'lfx-kill-stinger' });
    assert.equal(r.code, 200);
    assert.deepEqual(r.body.overridden, []);
    assert.equal(readLooks(s.dataDir)[FX_CATEGORY], undefined);
    const g = await s.get(B, 'page=camera-pops');
    assert.equal(g.body.items.find((i) => i.id === 'cam-pop-neon').changed, true);
  });

  test('choices: Only the selected one / Random from the ticked / back to the switches; unknown and big-moment pops refused', async () => {
    const s = rig();
    let r = await s.post(`${B}/choice`, { page: 'game-effects', group: 'looks', mode: 'random', ticked: ['lfx-look-neon', 'lfx-look-fire'] });
    assert.equal(r.code, 200);
    assert.deepEqual(r.body.choice, { mode: 'random', ticked: ['lfx-look-neon', 'lfx-look-fire'] });
    r = await s.post(`${B}/choice`, { page: 'game-effects', group: 'looks', mode: 'fixed', ticked: ['lfx-look-neon', 'lfx-look-fire'] });
    assert.equal(r.code, 400);
    r = await s.post(`${B}/choice`, { page: 'game-effects', group: 'moment', mode: 'fixed', ticked: ['lfx-kill-slam'] });
    assert.equal(r.code, 400, 'only the bursts');
    r = await s.post(`${B}/choice`, { page: 'camera-pops', group: 'pops', mode: 'fixed', ticked: ['cam-pop-spotlight'] });
    assert.equal(r.code, 400, 'the spotlight is added by big moments, never picked');
    r = await s.post(`${B}/choice`, { page: 'camera-pops', group: 'pops', mode: 'random', ticked: ['cam-pop-tilt', 'cam-pop-flip'] });
    assert.equal(r.code, 200);
    r = await s.post(`${B}/choice`, { page: 'game-effects', group: 'looks', mode: 'switches' });
    assert.equal(r.body.choice, null);
    assert.equal(readLooks(s.dataDir)[FX_CATEGORY], undefined);
    assert.deepEqual(readLooks(s.dataDir)[POP_CATEGORY].choice, { mode: 'random', ticked: ['cam-pop-tilt', 'cam-pop-flip'] });
  });

  test('colour sets: save from the current colours, use, delete (it leaves the choice)', async () => {
    const s = rig();
    await s.post(`${B}/item`, { op: 'save', page: 'game-effects', id: 'lfx-look-fire', params: { palette_a: '--hud-cyan' } });
    let r = await s.post(`${B}/sets`, { op: 'save', name: 'My cyan fire', from: 'lfx-look-fire' });
    assert.equal(r.code, 200, JSON.stringify(r.body));
    assert.equal(r.body.id, 'set-my-cyan-fire');
    assert.ok(r.body.looks.some((l) => l.id === 'set-my-cyan-fire' && l.group === 'set'));
    const item = await s.get(`${B}/item`, 'page=game-effects&id=set-my-cyan-fire');
    assert.equal(item.body.values.palette_a, '--hud-cyan');
    assert.deepEqual(item.body.controls, []);
    assert.equal((await s.post(`${B}/item`, { op: 'save', page: 'game-effects', id: 'set-my-cyan-fire', params: { palette_a: '--ink' } })).code, 400);
    r = await s.post(`${B}/sets`, { op: 'save', name: 'My cyan fire', from: 'lfx-look-fire' });
    assert.equal(r.body.id, 'set-my-cyan-fire-2', 'a taken name gets a number');
    assert.equal((await s.post(`${B}/sets`, { op: 'save', name: '   ', from: 'lfx-look-fire' })).code, 400);
    assert.equal((await s.post(`${B}/sets`, { op: 'save', name: 'x', from: 'lfx-nope' })).code, 404);
    await s.post(`${B}/choice`, { page: 'game-effects', group: 'looks', mode: 'fixed', ticked: ['set-my-cyan-fire'] });
    r = await s.post(`${B}/sets`, { op: 'delete', id: 'set-my-cyan-fire' });
    assert.equal(r.code, 200);
    assert.equal(r.body.choices.looks, null, 'the empty choice is forgotten: the switches decide');
    assert.equal((await s.post(`${B}/sets`, { op: 'delete', id: 'lfx-look-fire' })).code, 404, 'a built-in look is never deleted');
  });

  test('previews: drawn with the user values by the host renderers; never on air', async () => {
    const jobs = [];
    const png = encodePng(testCard('A', 8, 8));
    const fake = {
      'host-livefx': async (job, t) => { jobs.push(job); writeFileSync(path.join(t, 'frame-01.png'), png); },
      'host-campop': async (job, t) => { jobs.push(job); writeFileSync(path.join(t, 'frame-01.png'), png); },
      'host-fx': async (job, t) => { jobs.push(job); writeFileSync(path.join(t, 'frame-01.png'), png); },
    };
    const s = rig({ renderers: fake });
    await s.post(`${B}/item`, { op: 'save', page: 'game-effects', id: 'lfx-kill-slam', params: { caption: 'MINE' } });
    let r = await s.post(`${B}/preview`, { page: 'game-effects', id: 'lfx-kill-slam' });
    assert.ok(['queued', 'rendering'].includes(r.body.state), JSON.stringify(r.body));
    for (let i = 0; i < 100 && !s.previews.idle(); i += 1) await new Promise((ok) => setTimeout(ok, 20));
    r = await s.post(`${B}/preview`, { page: 'game-effects', id: 'lfx-kill-slam' });
    assert.equal(r.body.state, 'ready');
    assert.equal(jobs[0].kind, 'host-livefx');
    assert.equal(jobs[0].cues[0].params.caption, 'MINE');
    await s.post(`${B}/item`, { op: 'save', page: 'camera-pops', id: 'cam-pop-punch', params: { inMs: 220 } });
    await s.post(`${B}/preview`, { page: 'camera-pops', id: 'cam-pop-punch' });
    await s.post(`${B}/preview`, { page: 'camera-pops', id: 'cam-pop-frame' });
    for (let i = 0; i < 100 && !s.previews.idle(); i += 1) await new Promise((ok) => setTimeout(ok, 20));
    const pop = jobs.find((j) => j.kind === 'host-campop');
    assert.equal(pop.fx, 'punch');
    assert.equal(pop.effects.punch.inMs, 220);
    assert.ok(jobs.some((j) => j.kind === 'host-fx' && j.effect === 'campop'));
    // a change makes a new preview key (only that card renders again)
    const before = (await s.get(`${B}/item`, 'page=game-effects&id=lfx-kill-slam')).body.preview.state;
    assert.equal(before, 'ready');
    await s.post(`${B}/item`, { op: 'save', page: 'game-effects', id: 'lfx-kill-slam', params: { caption: 'OTHER' } });
    assert.equal((await s.get(`${B}/item`, 'page=game-effects&id=lfx-kill-slam')).body.preview.state, 'none');
    // frames only in the answer to an ask; the page list and the item carry the state alone
    const g = (await s.get(B, 'page=camera-pops')).body;
    assert.equal(g.items.find((i) => i.id === 'cam-pop-punch').preview, 'ready');
    assert.equal(g.items.find((i) => i.id === 'cam-pop-flip').preview, 'none', 'nothing is asked for on page open');
    assert.equal((await s.get(`${B}/item`, 'page=camera-pops&id=cam-pop-punch')).body.preview.frames, undefined);
    assert.equal((await s.post(`${B}/preview`, { page: 'camera-pops', id: 'cam-pop-punch' })).body.frames.length, 1, 'a cached loop: frames, no render');
    // effect previews use one fixed look: a colour change or another look choice leaves them as they are
    const n = jobs.length;
    await s.post(`${B}/item`, { op: 'save', page: 'game-effects', id: 'lfx-look-esports', params: { palette_a: '--ember' } });
    await s.post(`${B}/choice`, { page: 'game-effects', group: 'looks', mode: 'fixed', ticked: ['lfx-look-fire'] });
    assert.equal((await s.post(`${B}/preview`, { page: 'game-effects', id: 'lfx-kill-slam' })).body.state !== 'none', true);
    for (let i = 0; i < 100 && !s.previews.idle(); i += 1) await new Promise((ok) => setTimeout(ok, 20));
    assert.equal(jobs.at(-1).cues[0].look.id, 'esports');
    assert.notEqual(jobs.at(-1).cues[0].look.palette.a, '--ember', 'the shipped colours');
    assert.equal(jobs.length, n + 1);
    // on air: the job waits, nothing renders
    const live = rig({ onAir: true, renderers: { 'host-livefx': async () => { throw new Error('rendered on air'); } } });
    const w = await live.post(`${B}/preview`, { page: 'game-effects', id: 'lfx-spark-hit' });
    await new Promise((ok) => setTimeout(ok, 30));
    assert.ok(['queued', 'after-stream'].includes(w.body.state));
    assert.equal((await live.get(`${B}/item`, 'page=game-effects&id=lfx-spark-hit')).body.preview.state, 'after-stream');
    // a newer value for the same card drops the older job that still waits
    await live.post(`${B}/item`, { op: 'save', page: 'game-effects', id: 'lfx-spark-hit', params: { showMs: 600 } });
    await live.post(`${B}/preview`, { page: 'game-effects', id: 'lfx-spark-hit' });
    await new Promise((ok) => setTimeout(ok, 30));
    assert.equal(live.previews.waiting(), 1, 'only the current one waits');
  });

  test('on air a click still saves (D332)', async () => {
    const s = rig({ onAir: true });
    const r = await s.post(`${B}/item`, { op: 'save', page: 'game-effects', id: 'lfx-voice-word', params: { caption: 'NOW' } });
    assert.equal(r.code, 200);
    assert.equal(readLooks(s.dataDir)[FX_CATEGORY]['lfx-voice-word'].params.caption, 'NOW');
  });
});

test('guards.json is the source of the pop defaults (loadGuardConfig accepts it unchanged)', () => {
  assert.ok(loadGuardConfig(path.join(REPO, 'data', 'effects', 'guards.json')).rules.campop.effects.punch);
});
