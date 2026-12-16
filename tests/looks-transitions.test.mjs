// SPDX-License-Identifier: GPL-3.0-or-later
// Settings > Transition looks (D517 L1): the offline transition renderer, the item model (items, controls, values,
// project transitions, random pick) and the routes on a real UI server with a fake host. Nothing is started.
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createFlags } from '../services/flags/index.mjs';
import { createProject, saveProject } from '../services/project/index.mjs';
import { createProjectSync } from '../services/studio-ui/project-sync.mjs';
import { createStudioServer, TRANSITIONS_FLAG } from '../services/studio-ui/server.mjs';
import { createTransitionLooks } from '../services/studio-ui/looks-transition-routes.mjs';
import { createPreviewQueue, defaultRenderers } from '../services/looks/previews.mjs';
import { cleanLooks, writeLooks } from '../services/looks/overrides.mjs';
import { KINDS, cubicInOut, decodePng, drawFrame, ease, encodePng, renderLoop, testCard, timeline } from '../services/looks/transition-render.mjs';
import { controlsOf, defaultsOf, editBodyOf, itemOfTransition, itemsOf, pickRandom, resolveItem, transitionOf } from '../services/looks/transitions.mjs';
import { listStingerPresets } from '../services/project/stinger-presets.mjs';
import { validateProject } from '../services/project/validate.mjs';

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui');
const EASING = JSON.parse(readFileSync(new URL('../data/transitions/easing.json', import.meta.url), 'utf8'));
const WIPES = JSON.parse(readFileSync(new URL('../data/transitions/luma-wipes.json', import.meta.url), 'utf8')).wipes.map((w) => ({ id: w.id, label: w.label, available: w.id !== 'fractal' }));
const dirs = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const tmp = (p) => { const d = mkdtempSync(path.join(os.tmpdir(), p)); dirs.push(d); return d; };
const LIB_ITEM = { id: 'imp-aaaaaaaaaaaa-1', name: 'Burst', kind: 'video', file: 'items/burst.webm', durationSec: 1.2, category: 'transitions' };
const env = () => ({ kinds: EASING.kinds.map((k) => ({ ...k, available: k.id !== 'glitch', ...(k.id === 'glitch' ? { reason: 'not in this engine' } : {}) })),
  stingers: listStingerPresets(), imported: [LIB_ITEM], wipes: WIPES, fadeEasing: true });

describe('the offline transition renderer', () => {
  test('easing is the host formula; slide and swipe use the OBS cubic ease', () => {
    assert.equal(ease('linear', 0.3), 0.3);
    assert.ok(Math.abs(ease('in-out-sine', 0.5) - 0.5) < 1e-9);
    assert.ok(Math.abs(ease('in-quad', 0.5) - 0.25) < 1e-9);
    assert.ok(Math.abs(ease('out-cubic', 0.5) - 0.875) < 1e-9);
    assert.equal(ease('in-expo', 1), 1);
    assert.equal(ease('nope', 0.4), 0.4, 'an unknown curve is linear');
    assert.equal(cubicInOut(0.25), 0.0625);
    for (const c of EASING.easing.map((e) => e.id)) for (let t = 0; t <= 1; t += 0.05) assert.ok(ease(c, t) >= ease(c, Math.max(0, t - 0.05)) - 1e-12, `${c} is monotonic`);
  });
  test('PNG out and back; every kind draws a loop of A, the transition, B', () => {
    const a = testCard('A', 24, 14);
    const back = decodePng(encodePng(a));
    assert.deepEqual([back.w, back.h], [24, 14]);
    for (const type of KINDS) {
      const frames = renderLoop({ type, durationMs: 500, direction: 'up', color: '#ff0000', pointPct: 40, easing: 'in-out-sine' }, { canvas: 'v' });
      assert.equal(frames.length, timeline(type, 500).length, type);
      assert.deepEqual([decodePng(frames[0]).w, decodePng(frames[0]).h], [108, 192]);
    }
    assert.equal(timeline('cut', 500).length, 8, 'a cut has no frames between');
    assert.equal(timeline('fade', 10000).length, 4 + 14 + 4, 'long transitions are capped');
  });
  test('fade at t mixes by the curve; wipe follows the luma picture; fade to colour is the colour at its point', () => {
    const A = testCard('A', 16, 9), B = testCard('B', 16, 9);
    const f = drawFrame({ type: 'fade', easing: 'linear' }, A, B, 0.5);
    assert.ok(Math.abs(f.px[0] - (A.px[0] + B.px[0]) / 2) < 1e-6);
    const luma = { w: 16, h: 1, v: Float32Array.from({ length: 16 }, (_, i) => i / 15) }; // left dark, right light
    const w = drawFrame({ type: 'wipe', softness: 0 }, A, B, 0.5, luma);
    assert.ok(Math.abs(w.px[0] - B.px[0]) < 1e-6, 'left side already B');
    assert.ok(Math.abs(w.px[(15) * 3] - A.px[15 * 3]) < 1e-6, 'right side still A');
    const inv = drawFrame({ type: 'wipe', softness: 0, invert: true }, A, B, 0.5, luma);
    assert.ok(Math.abs(inv.px[0] - A.px[0]) < 1e-6, 'inverted: left side still A');
    const c = drawFrame({ type: 'fadeColor', color: '#ffffff', pointPct: 50 }, A, B, 0.5);
    assert.ok(c.px.every((x) => Math.abs(x - 1) < 1e-6), 'full colour at the switch point');
    const s = drawFrame({ type: 'slide', direction: 'left' }, A, B, 1);
    assert.ok(Math.abs(s.px[0] - B.px[0]) < 1e-6, 'slide ends on B');
  });
});

describe('the transition look items', () => {
  test('every type, the built-in stingers and the imported clip; move never in the random mix', () => {
    const items = itemsOf(env());
    const ids = items.map((x) => x.id);
    for (const id of ['cut', 'fade', 'slide', 'swipe', 'wipe', 'fade-color', 'move', 'blur-zoom', 'light-leak', 'motion-swipe', 'glitch', 'heartbeat', 'pop',
      'stinger.neon-glitch', 'stinger.cyan-grid', 'stinger.synthwave-sweep', 'imported.imp-aaaaaaaaaaaa-1']) assert.ok(ids.includes(id), id);
    assert.equal(items.find((x) => x.id === 'move').randomOk, false);
    assert.equal(items.find((x) => x.id === 'glitch').available, false);
    assert.ok(ids.every((id) => /^[a-z0-9][a-z0-9_.-]{0,79}$/.test(id)), 'ids fit the looks store');
  });
  test('controls are the fields the type really takes; wipe offers only the pictures the engine has', () => {
    const items = itemsOf(env()), get = (id) => items.find((x) => x.id === id);
    const keys = (id, e = env()) => controlsOf(get(id), e).map((c) => c.key);
    assert.deepEqual(keys('cut'), []);
    assert.deepEqual(keys('fade'), ['durationMs', 'easing']);
    assert.deepEqual(keys('fade', { ...env(), fadeEasing: false }), ['durationMs']);
    assert.deepEqual(keys('swipe'), ['durationMs', 'direction', 'swipeIn']);
    assert.deepEqual(keys('wipe'), ['durationMs', 'pattern', 'softness', 'invert']);
    assert.deepEqual(keys('fade-color'), ['durationMs', 'color', 'pointPct']);
    assert.deepEqual(keys('motion-swipe'), ['durationMs', 'easing', 'direction']);
    assert.deepEqual(keys('move'), ['durationMs']);
    assert.deepEqual(keys('stinger.neon-glitch'), [], 'a built-in stinger keeps its cut point');
    assert.deepEqual(keys('imported.imp-aaaaaaaaaaaa-1'), ['pointMs', 'audio']);
    const pat = controlsOf(get('wipe'), env()).find((c) => c.key === 'pattern');
    assert.equal(pat.options.length, 33);
    assert.ok(!pat.options.includes('fractal'));
    assert.equal(pat.labels[pat.options.indexOf('clock')], 'Clock');
    const ms = controlsOf(get('fade'), env())[0];
    assert.deepEqual([ms.min, ms.max, ms.step, ms.int], [100, 3000, 50, true]);
    const pt = controlsOf(get('imported.imp-aaaaaaaaaaaa-1'), env())[0];
    assert.deepEqual([pt.min, pt.max], [0, 1200]);
    assert.equal(defaultsOf(get('imported.imp-aaaaaaaaaaaa-1'), env()).pointMs, 600, 'cut point in the middle');
  });
  test('values: defaults, then the user change held to the control; project transitions are valid and map back', () => {
    const items = itemsOf(env()), get = (id) => items.find((x) => x.id === id);
    const looks = { transitions: { fade: { params: { durationMs: 99999, easing: 'out-quad' } } } };
    const r = resolveItem(get('fade'), looks, env());
    assert.deepEqual(r.values, { durationMs: 3000, easing: 'out-quad' }, 'clamped to the page range');
    for (const it of items) {
      for (const canvas of ['h', 'v']) {
        const values = resolveItem(it, {}, env()).values;
        const t = transitionOf(it, values, canvas);
        const doc = createProject({ name: 'T', fps: 30 });
        doc.canvases[0].transition = t;
        assert.deepEqual(validateProject(doc).errors.filter((e) => e.path.includes('transition')), [], `${it.id} is a valid project transition`);
        const back = itemOfTransition(t, items);
        assert.equal(back.id, it.id, `${it.id} maps back`);
      }
    }
    assert.deepEqual(editBodyOf(get('stinger.cyan-grid'), {}, 'v'), { canvas: 'v', type: 'stinger', preset: 'cyan-grid' });
    assert.deepEqual(editBodyOf(get('imported.imp-aaaaaaaaaaaa-1'), { pointMs: 500, audio: false }, 'h'), { canvas: 'h', type: 'stinger', element: 'imp-aaaaaaaaaaaa-1', pointMs: 500, audio: false });
    assert.deepEqual(transitionOf(get('imported.imp-aaaaaaaaaaaa-1'), { pointMs: 500, audio: true }, 'h'), { type: 'stinger', durationMs: 0, file: { base: 'userluts', rel: 'elements/items/burst.webm' }, pointMs: 500 });
    assert.equal(itemOfTransition({ type: 'stinger', durationMs: 0, file: { base: 'media', rel: 'x.webm' }, pointMs: 1 }, items), null, 'a stream-assets video is not an item');
  });
  test('random: seeded, no repeat of the last, never move or an unavailable type; fixed picks nothing', () => {
    const items = itemsOf(env());
    const looks = cleanLooks({ transitions: { 'choice-h': { mode: 'random', ticked: ['fade', 'slide', 'move', 'glitch', 'stinger.neon-glitch'] }, 'choice-v': { mode: 'fixed', ticked: ['fade'] } } });
    assert.equal(pickRandom({ looks, canvas: 'v', items, env: env() }), null);
    let history = [];
    const seen = new Set();
    for (let i = 0; i < 60; i += 1) {
      const p = pickRandom({ looks, canvas: 'h', items, env: env(), seed: 1000 + i, history });
      assert.ok(['fade', 'slide', 'stinger.neon-glitch'].includes(p.id), p.id);
      if (history.length) assert.notEqual(p.id, history[history.length - 1], 'no repeat');
      history = [...history, p.id].slice(-4);
      seen.add(p.id);
    }
    assert.equal(seen.size, 3);
    assert.deepEqual(pickRandom({ looks, canvas: 'h', items, env: env(), seed: 7 }), pickRandom({ looks, canvas: 'h', items, env: env(), seed: 7 }), 'seeded');
  });
});

describe('the routes', () => {
  async function server({ lib = true, refuse = new Set(), live = false } = {}) {
    const dataDir = tmp('ujw-trlooks-');
    const file = path.join(dataDir, 'p.project.json');
    saveProject(file, createProject({ name: 'T', fps: 30 }));
    if (lib) { // an imported clip in the Transitions category (the file only has to be there)
      const L = path.join(dataDir, 'looks', 'elements');
      mkdirSync(path.join(L, 'items'), { recursive: true });
      writeFileSync(path.join(L, 'items', 'burst.webm'), 'x');
      writeFileSync(path.join(L, 'library.json'), JSON.stringify({ items: [{ ...LIB_ITEM, category: undefined, suggested: 'transitions' }] }));
      writeFileSync(path.join(L, 'categories.json'), JSON.stringify({ [LIB_ITEM.id]: 'transitions' }));
    }
    const lumaDir = tmp('ujw-luma-');
    writeFileSync(path.join(lumaDir, 'clock.png'), encodePng(testCard('A', 32, 18)));
    const sets = [];
    let active = { h: 'main', v: 'main' };
    const tr = { H: { type: 'cut', durationMs: 0 }, V: { type: 'cut', durationMs: 0 } };
    const host = {
      describe: () => ({ kind: 'host', available: true }),
      call: async (m, p) => {
        if (m === 'host.status') return { live, recording: false, transitions: tr, canvases: [{ id: 'H', active: active.h }, { id: 'V', active: active.v }] };
        if (m === 'transitions.types') return { types: EASING.kinds.map((k) => ({ type: k.id, available: k.id !== 'swipe' })), wipes: ['clock', 'iris'] };
        if (m === 'transitions.set') { sets.push(p); if (refuse.has(p.type)) throw new Error('refused'); tr[p.canvas] = { type: p.type, durationMs: p.durationMs }; return tr; }
        return {};
      },
    };
    const flags = createFlags({ dataDir });
    flags.set(TRANSITIONS_FLAG, true);
    flags.set('move-layers', false);
    const KEY = 'k'.repeat(48);
    const core = { describe: () => ({ available: false }), call: async () => { throw new Error('x'); } };
    const srv = createStudioServer({ uiRoot: UI, core, host, launchKey: KEY, flags, dataDir, projectSync: createProjectSync({ file }), limits: { statusPollMs: 20 },
      looksOnAir: async () => false, looksEngineBusy: async () => true, lumaDir: async () => lumaDir, log: (m) => { if (process.env.TLDBG) console.log(m); } });
    const { port } = await srv.listen();
    const req = (method, url, headers, body) => new Promise((resolve, reject) => {
      const h = { host: `127.0.0.1:${port}`, ...headers };
      if (body !== undefined) h['content-length'] = Buffer.byteLength(body);
      const r = http.request({ host: '127.0.0.1', port, method, path: url, headers: h }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => { const t = Buffer.concat(chunks).toString('utf8'); let b = null; try { b = JSON.parse(t); } catch { b = t; } resolve({ status: res.statusCode, body: b }); });
      });
      r.on('error', reject);
      r.end(body);
    });
    const cookie = await new Promise((resolve) => http.get({ host: '127.0.0.1', port, path: `/login?k=${KEY}` }, (res) => { res.resume(); resolve(res.headers['set-cookie'][0].split(';')[0]); }));
    const csrf = (await req('GET', '/ui/api/session', { cookie })).body.csrf;
    const get = (u) => req('GET', u, { cookie });
    const post = (u, body) => req('POST', u, { cookie, origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json', 'x-ujwalam-csrf': csrf }, JSON.stringify(body));
    const saved = (i) => JSON.parse(readFileSync(file, 'utf8')).canvases[i].transition;
    const settings = () => JSON.parse(readFileSync(path.join(dataDir, 'settings.json'), 'utf8')).looks;
    return { srv, get, post, saved, settings, sets, dataDir, setActive: (a) => { active = a; } };
  }
  const B = '/ui/api/look-settings/transitions';

  test('the page lists every item per canvas; "Only the selected one" writes the project through the panel route', async () => {
    const s = await server();
    try {
      let r = await s.get(`${B}?canvas=h`);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.deepEqual(r.body.choice, { mode: 'fixed', ticked: [] });
      assert.equal(r.body.current.id, 'cut');
      assert.equal(r.body.items.find((x) => x.id === 'swipe').available, false, 'the engine says no');
      assert.ok(r.body.items.some((x) => x.id === 'imported.imp-aaaaaaaaaaaa-1'), 'the imported clip is a stinger choice');
      assert.equal((await s.get(`${B}?canvas=x`)).status, 400);

      r = await s.post(`${B}/choice`, { canvas: 'h', mode: 'fixed', use: 'wipe' });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.deepEqual(s.saved(0), { type: 'wipe', durationMs: 800, pattern: 'clock', softness: 0.03, invert: false });
      assert.equal(r.body.current.id, 'wipe');
      assert.equal((await s.post(`${B}/choice`, { canvas: 'h', mode: 'fixed', use: 'swipe' })).body.error, 'unavailable');

      // the fixed item's values are the canvas's own; a change applies to the project at once and is kept as the look
      r = await s.get(`${B}/item?canvas=h&id=wipe`);
      assert.equal(r.body.current, true);
      assert.deepEqual(r.body.controls.find((c) => c.key === 'pattern').options, ['clock', 'iris'], 'only the wipe pictures the engine has');
      r = await s.post(`${B}/item`, { op: 'save', canvas: 'h', id: 'wipe', params: { softness: 0.2, pattern: 'iris' } });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.deepEqual(s.saved(0), { type: 'wipe', durationMs: 800, pattern: 'iris', softness: 0.2, invert: false });
      assert.deepEqual(s.settings().transitions.wipe.params, { softness: 0.2, pattern: 'iris' });
      assert.deepEqual(r.body.overridden.sort(), ['pattern', 'softness']);
      assert.equal((await s.post(`${B}/item`, { op: 'save', canvas: 'h', id: 'wipe', params: { softness: 5 } })).status, 400, 'out of range');
      assert.equal((await s.post(`${B}/item`, { op: 'save', canvas: 'h', id: 'wipe', params: { file: 'x' } })).status, 400, 'not a field');
      // a change to an item that is not the canvas's own changes only the look
      r = await s.post(`${B}/item`, { op: 'save', canvas: 'h', id: 'fade', params: { durationMs: 900 } });
      assert.equal(r.status, 200);
      assert.equal(s.saved(0).type, 'wipe');
      r = await s.post(`${B}/item`, { op: 'reset', canvas: 'h', id: 'wipe' });
      assert.deepEqual(s.saved(0), { type: 'wipe', durationMs: 800, pattern: 'clock', softness: 0.03, invert: false }, 'Reset to default');
      assert.equal(s.settings().transitions.wipe, undefined);

      // stingers: built-in by id, the imported clip by its library id, its cut point in the middle and settable
      r = await s.post(`${B}/choice`, { canvas: 'v', mode: 'fixed', use: 'stinger.cyan-grid' });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(s.saved(1).file.rel, 'transitions/stingers/cyan-grid-v.webm');
      r = await s.post(`${B}/choice`, { canvas: 'v', mode: 'fixed', use: 'imported.imp-aaaaaaaaaaaa-1' });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.deepEqual(s.saved(1), { type: 'stinger', durationMs: 0, file: { base: 'userluts', rel: 'elements/items/burst.webm' }, pointMs: 600 });
      r = await s.post(`${B}/item`, { op: 'save', canvas: 'v', id: 'imported.imp-aaaaaaaaaaaa-1', params: { pointMs: 300, audio: false } });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.deepEqual(s.saved(1), { type: 'stinger', durationMs: 0, file: { base: 'userluts', rel: 'elements/items/burst.webm' }, pointMs: 300, audio: false });
      assert.equal((await s.post(`${B}/item`, { op: 'save', canvas: 'v', id: 'imported.imp-aaaaaaaaaaaa-1', params: { pointMs: 1500 } })).status, 400, 'past the clip');
      // the Transitions panel's route shows the clip too and refuses an unknown one
      const ch = (await s.get('/ui/api/project/transitions')).body;
      assert.deepEqual(ch.elements.map((x) => x.id), ['imp-aaaaaaaaaaaa-1']);
      assert.equal((await s.post('/ui/api/project/transition', { canvas: 'h', type: 'stinger', element: 'imp-bbbbbbbbbbbb-1', pointMs: 100 })).body.error, 'unknown-element');
    } finally { await s.srv.close(); }
  });

  test('"Random from the ones ticked": never move, at least one; each switch plays a ticked one; the project is not changed', async () => {
    const s = await server();
    try {
      assert.equal((await s.post(`${B}/choice`, { canvas: 'h', mode: 'random', ticked: ['fade', 'move'] })).status, 400, 'move is never in the mix');
      assert.equal((await s.post(`${B}/choice`, { canvas: 'h', mode: 'random', ticked: [] })).status, 400);
      const r = await s.post(`${B}/choice`, { canvas: 'h', mode: 'random', ticked: ['slide', 'fade-color'] });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.deepEqual(s.settings().transitions['choice-h'], { mode: 'random', ticked: ['slide', 'fade-color'] });
      assert.equal(s.saved(0), undefined, 'the project keeps its own (none: a cut)');
      const types = new Set();
      for (const scene of ['a', 'b', 'c', 'd', 'e', 'f']) {
        s.setActive({ h: scene, v: 'main' });
        s.sets.length = 0;
        await new Promise((ok) => setTimeout(ok, 150)); // a few status ticks
        const h = s.sets.filter((x) => x.canvas === 'H');
        if (h.length) types.add(h[h.length - 1].type);
      }
      assert.ok([...types].every((t) => ['slide', 'fadeColor'].includes(t)), [...types].join());
      assert.equal(types.size, 2, 'no repeat: both are played');
      // back to "Only the selected one" without a pick: the project's own plays again
      assert.equal((await s.post(`${B}/choice`, { canvas: 'h', mode: 'fixed' })).status, 200);
      assert.deepEqual(s.settings().transitions['choice-h'], { mode: 'fixed', ticked: ['slide', 'fade-color'] }, 'the ticks are kept');
    } finally { await s.srv.close(); }
  });

  test('a random pick the engine refuses plays a 500 ms fade at once and leaves the mix; the project\'s own is not marked refused', async () => {
    const s = await server({ refuse: new Set(['slide']) });
    try {
      assert.equal((await s.post(`${B}/choice`, { canvas: 'h', mode: 'random', ticked: ['slide', 'fade-color'] })).status, 200);
      const seen = [];
      for (const scene of ['a', 'b', 'c', 'd', 'e']) {
        s.setActive({ h: scene, v: 'main' });
        const n = s.sets.length;
        for (let i = 0; i < 100 && s.sets.length === n; i += 1) await new Promise((ok) => setTimeout(ok, 20)); // a pick was set
        await new Promise((ok) => setTimeout(ok, 100)); // and a refusal's next pick
      }
      seen.push(...s.sets.filter((x) => x.canvas === 'H').map((x) => `${x.type}:${x.durationMs}`));
      const slideAt = seen.indexOf('slide:600');
      if (slideAt >= 0) assert.equal(seen[slideAt + 1], 'fade:500', `a fade right after the refusal: ${seen.join()}`);
      assert.ok(seen.includes('fadeColor:800'), seen.join());
      assert.ok(seen.filter((x) => x.startsWith('slide')).length <= 1, `slide is asked for once at most: ${seen.join()}`);
      // the project's own slide (Only the selected one): asked for again, not in the shared refused list
      // the mark is taken before the POST: the 20 ms poll can ask for the slide before the POST's answer arrives
      const mark = s.sets.length;
      assert.equal((await s.post(`${B}/choice`, { canvas: 'h', mode: 'fixed', use: 'slide' })).status, 200);
      const after = () => s.sets.slice(mark);
      for (let i = 0; i < 100 && !after().some((x) => x.type === 'slide'); i += 1) await new Promise((ok) => setTimeout(ok, 20));
      assert.ok(after().some((x) => x.canvas === 'H' && x.type === 'slide'), JSON.stringify(after()));
    } finally { await s.srv.close(); }
  });

  test('on air the page acts as the Transitions panel does (D332/D394: a click acts while live)', async () => {
    const s = await server({ live: true });
    try {
      assert.equal((await s.post(`${B}/choice`, { canvas: 'h', mode: 'fixed', use: 'fade' })).status, 200);
      assert.equal(s.saved(0).type, 'fade');
      assert.equal((await s.post(`${B}/item`, { op: 'save', canvas: 'h', id: 'fade', params: { durationMs: 700 } })).status, 200);
      assert.equal(s.saved(0).durationMs, 700);
      assert.equal((await s.post('/ui/api/project/transition', { canvas: 'h', type: 'cut' })).status, 200);
    } finally { await s.srv.close(); }
  });

  test('previews: a type is drawn offline from two test cards; a stinger and an imported clip from their own files; wipes need the luma picture', async () => {
    const dataDir = tmp('ujw-trprev-');
    const calls = [];
    const fake = { file: async (job, t) => { calls.push(['file', path.basename(job.source)]); writeFileSync(path.join(t, 'frame-01.png'), encodePng(testCard('B', 8, 8))); } };
    const previews = createPreviewQueue({ dataDir, isOnAir: async () => false, renderers: { ...defaultRenderers(), ...fake } });
    const looks = createTransitionLooks({ dataDir, previews, apply: async () => [200, {}], lumaDir: async () => null,
      info: async () => ({ available: true, kinds: EASING.kinds.map((k) => ({ ...k, available: true })), stingers: listStingerPresets(), wipes: WIPES, canvases: [{ id: 'h', transition: { type: 'cut', durationMs: 0 } }] }) });
    const ask = (id) => new Promise((resolve) => {
      const res = { code: 0, writeHead(c) { this.code = c; }, end(b) { resolve({ code: this.code, body: JSON.parse(b) }); } };
      void looks.handle('POST', '/ui/api/look-settings/transitions/preview', { canvas: 'h', id }, res);
    });
    let r = await ask('blur-zoom');
    assert.ok(['queued', 'rendering'].includes(r.body.state), JSON.stringify(r.body));
    for (let i = 0; i < 100 && !previews.idle(); i += 1) await new Promise((ok) => setTimeout(ok, 50));
    r = await ask('blur-zoom');
    assert.equal(r.body.state, 'ready');
    assert.equal(r.body.fps, 10);
    assert.equal(r.body.frames.length, 4 + 5 + 4);
    r = await ask('wipe');
    assert.equal(r.body.state, 'none');
    assert.match(r.body.text, /wipe itself still works/);
    r = await ask('stinger.neon-glitch');
    for (let i = 0; i < 100 && !previews.idle(); i += 1) await new Promise((ok) => setTimeout(ok, 20));
    assert.deepEqual(calls, [['file', 'neon-glitch-h.webm']]);
    r = await ask('move');
    assert.match(r.body.note, /shows a fade/);
    const cached = readdirSync(path.join(dataDir, 'looks', 'previews'));
    assert.ok(cached.length >= 2);
    // never on air: the job waits
    const onAir = createPreviewQueue({ dataDir: tmp('ujw-trprev2-'), isOnAir: async () => true, livePollMs: 10_000, sleep: () => new Promise(() => {}) });
    const l2 = createTransitionLooks({ dataDir, previews: onAir, apply: async () => [200, {}], info: async () => ({ available: true, kinds: EASING.kinds.map((k) => ({ ...k, available: true })), stingers: [], wipes: [], canvases: [] }) });
    const r2 = await new Promise((resolve) => { const res = { writeHead() {}, end(b) { resolve(JSON.parse(b)); } }; void l2.handle('POST', '/ui/api/look-settings/transitions/preview', { canvas: 'h', id: 'fade' }, res); });
    await new Promise((ok) => setTimeout(ok, 30));
    assert.ok(['queued', 'after-stream'].includes(r2.state));
  });

  test('a store with per-canvas choices stays clean', () => {
    const d = tmp('ujw-trstore-');
    const v = writeLooks(d, { transitions: { 'choice-h': { mode: 'random', ticked: ['fade', 'BAD'] }, 'choice-toolongscopename12345': { mode: 'fixed', ticked: [] }, choicex: { mode: 'fixed', ticked: [] } } });
    assert.deepEqual(v, { transitions: { 'choice-h': { mode: 'random', ticked: ['fade'] } } });
  });
});
