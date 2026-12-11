// SPDX-License-Identifier: GPL-3.0-or-later
// Looks L5 (D517): Settings > Reel looks and Settings > Music. The model (groups from the clip data and the registry,
// controls only number/on-off/list, calmer keys and the overlay rule), the parity with services/clip/reel_looks.py
// (tests/fixtures/looks-parity.json "reels"), the routes (save, refuse, reset, choices, strict input, previews only on a
// click and through the L0 queue, imported tracks made ready for scene music) and the scene music moods.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { loadRegistry, readLooks } from '../services/looks/overrides.mjs';
import { MUSIC_CATEGORY, REEL_CATEGORY, applyClipLook, loadReelLooks, pageItems, reelControls, resolveReelItem, sfxKinds } from '../services/looks/reels.mjs';
import { createReelLooks, trackMood } from '../services/studio-ui/looks-reel-routes.mjs';
import { createMusicRoutes } from '../services/studio-ui/music-routes.mjs';

const dirs = [];
const tmp = () => { const d = mkdtempSync(path.join(os.tmpdir(), 'ujw-l5-')); dirs.push(d); return d; };
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const reg = loadRegistry();
const model = loadReelLooks({ registry: reg });
const fixture = JSON.parse(readFileSync(new URL('./fixtures/looks-parity.json', import.meta.url), 'utf8')).reels;
const TRACK = 'imp-0123456789ab-1';

function fakeRes() {
  const r = { code: 0, body: null, writeHead(c) { r.code = c; }, end(s) { r.body = s ? JSON.parse(s) : null; } };
  return r;
}
function rig({ python = () => 'py.exe', made = [], slowMs = 0 } = {}) {
  const dataDir = tmp();
  // the L0 library with one imported music track (a tiny file; the conversion is faked)
  const lib = path.join(dataDir, 'looks', 'elements');
  mkdirSync(path.join(lib, 'items'), { recursive: true });
  writeFileSync(path.join(lib, 'items', `${TRACK}.mp3`), 'x');
  writeFileSync(path.join(lib, 'library.json'), JSON.stringify({ version: 1, items: [{ id: TRACK, name: 'Imported song', kind: 'audio', file: `items/${TRACK}.mp3`, category: 'music' }] }));
  const asked = [];
  const previews = { request: (j) => { asked.push(j); return { state: 'queued', text: 'The preview is in line to be made.' }; }, status: () => ({ state: 'none' }) };
  const routes = createReelLooks({ dataDir, previews, registry: reg, python,
    makeTrack: async (src, dest) => { made.push([src, dest]); if (slowMs) await new Promise((ok) => setTimeout(ok, slowMs)); writeFileSync(dest, Buffer.alloc(100)); return true; } });
  const call = async (method, route, body = null, q = null) => {
    const res = fakeRes();
    const handled = await routes.handle(method, route, body, res, q ? new URLSearchParams(q) : null);
    return { handled, ...res };
  };
  return { dataDir, asked, made, call };
}
const B = '/ui/api/look-settings/reels-music';

describe('the model', () => {
  test('reel looks: every part of the plan row 8 has items', () => {
    const g = model.reel.groups;
    assert.deepEqual(g.transitions.map((i) => i.option), ['punchy', 'cinematic', 'clean']);
    assert.deepEqual(g.name.map((i) => i.option), ['lower-third', 'corner-tag', 'kinetic']);
    assert.equal(g.sfx.length, 5);
    assert.equal(g.name3d.length, 7);
    assert.equal(g.ko.length, 5);
    assert.ok(g.captions.length >= 2 && g.hook.length >= 2 && g.title3d.length >= 2 && g.extrude.length >= 2);
    assert.equal(g.theme.length, 4);
    assert.equal(model.reel.effects.length, 10, 'the BeatDrop effects');
    assert.deepEqual(model.reel.extras.map((i) => i.id), ['thumb-picture', 'sfx-level']);
  });
  test('controls: only numbers, on/off and lists (no colour, text or file); overlay rule and calmer keys', () => {
    for (const it of pageItems(model, REEL_CATEGORY)) {
      for (const c of it.controls) {
        assert.ok(['number', 'boolean', 'enum'].includes(c.kind), `${it.id} ${c.key}`);
        if (c.key === 'inMs') assert.ok(c.max < 600, it.id);
        if (c.key === 'outMs') assert.ok(c.max < 400, it.id);
        if (c.calmer) assert.ok(c.max <= it.base[c.key], `${it.id} ${c.key} calmer`);
        if (c.kind === 'number') assert.ok(it.base[c.key] === undefined || typeof it.base[c.key] !== 'number' || (it.base[c.key] >= c.min - 1e-9), `${it.id} ${c.key} base in range`);
      }
    }
    const flash = model.reel.effects.find((i) => i.id === 'impact-flash-white');
    assert.equal(flash.controls.find((c) => c.key === 'alpha').max, flash.base.alpha);
    assert.equal(flash.controls.find((c) => c.key === 'maxPerSec').max, flash.base.maxPerSec);
  });
  test('music: modes, sources and one volume per use in the scene music limits', () => {
    assert.deepEqual(model.music.groups.mode.map((i) => i.option), ['intro-outro', 'drop', 'full-bed']);
    assert.ok(model.music.groups.source.some((i) => i.option === 'folder'));
    for (const v of model.music.extras) assert.deepEqual([v.controls[0].min, v.controls[0].max], [-40, 0]);
  });
  test('a stored value past a limit is held to it (calmer only)', () => {
    const flash = model.reel.effects.find((i) => i.id === 'impact-flash-white');
    const r = resolveReelItem(REEL_CATEGORY, flash, { [REEL_CATEGORY]: { [flash.id]: { params: { alpha: 1, maxPerSec: 9 } } } });
    assert.equal(r.values.alpha, flash.base.alpha);
    assert.ok(r.values.maxPerSec <= 3);
  });
});

describe('parity with the clip renderer (tests/fixtures/looks-parity.json reels)', () => {
  for (const c of fixture.cases) {
    test(c.name, () => {
      assert.deepEqual(applyClipLook(c.lookOverride ?? fixture.look, c.store), c.want.look);
      assert.deepEqual(sfxKinds(c.set, c.store), c.want.sfx);
    });
  }
  test('controls', () => {
    const got = reelControls(fixture.controls.fn, fixture.controls.base);
    for (const [key, max] of fixture.controls.want) {
      const c = got.find((x) => x.key === key);
      if (max === null) assert.ok(c && c.kind === 'enum', key); else assert.equal(c.max, max, key);
    }
    assert.ok(!got.some((c) => c.key === 'font' || c.key === 'baseColour'));
  });
});

describe('the routes', () => {
  test('page views', async () => {
    const r = rig();
    const reel = await r.call('GET', B, null, { page: REEL_CATEGORY });
    assert.equal(reel.code, 200);
    assert.equal(reel.body.groups.transitions.length, 3);
    assert.equal(reel.body.groups.transitions[0].preview, 'clip');
    assert.equal(reel.body.choices.name3d, null);
    const music = await r.call('GET', B, null, { page: MUSIC_CATEGORY });
    assert.deepEqual(music.body.tracks, [{ id: TRACK, name: 'Imported song', mood: null }]);
    assert.equal(music.body.volumes.length, 3);
    assert.equal((await r.call('GET', B, null, { page: 'nope' })).code, 404);
  });
  test('save, refuse, reset an item', async () => {
    const r = rig();
    const id = 'ko-card-slam';
    const ok = await r.call('POST', `${B}/item`, { op: 'save', page: REEL_CATEGORY, id, params: { inMs: 300 } });
    assert.equal(ok.code, 200);
    assert.deepEqual(ok.body.overridden, ['inMs']);
    assert.equal(readLooks(r.dataDir)[REEL_CATEGORY][id].params.inMs, 300);
    for (const params of [{ inMs: 900 }, { font: 'x.ttf' }, { nope: 1 }, {}]) {
      assert.equal((await r.call('POST', `${B}/item`, { op: 'save', page: REEL_CATEGORY, id, params })).code, 400, JSON.stringify(params));
    }
    assert.equal((await r.call('POST', `${B}/item`, { op: 'save', page: REEL_CATEGORY, id, params: { inMs: 300 }, path: 'C:/x' })).code, 400, 'unknown key');
    assert.equal((await r.call('POST', `${B}/item`, { op: 'save', page: REEL_CATEGORY, id: 'tr-punchy', params: {} })).code, 404, 'an item without controls');
    const rs = await r.call('POST', `${B}/item`, { op: 'reset', page: REEL_CATEGORY, id });
    assert.deepEqual(rs.body.overridden, []);
    assert.deepEqual(readLooks(r.dataDir), {});
  });
  test('choices: fixed, random, back to the switches; unknown ids refused', async () => {
    const r = rig();
    assert.equal((await r.call('POST', `${B}/choice`, { page: REEL_CATEGORY, group: 'name3d', mode: 'fixed', ticked: ['name-3d-ice'] })).code, 200);
    assert.equal((await r.call('POST', `${B}/choice`, { page: REEL_CATEGORY, group: 'theme', mode: 'random', ticked: ['theme-cyberpunk', 'theme-romance-pink'] })).code, 200);
    const v = await r.call('GET', B, null, { page: REEL_CATEGORY });
    assert.deepEqual(v.body.choices.name3d, { mode: 'fixed', ticked: ['name-3d-ice'] });
    assert.equal((await r.call('POST', `${B}/choice`, { page: REEL_CATEGORY, group: 'name3d', mode: 'fixed', ticked: ['ko-card-slam'] })).code, 400);
    assert.equal((await r.call('POST', `${B}/choice`, { page: REEL_CATEGORY, group: 'nope', mode: 'fixed', ticked: ['x'] })).code, 400);
    assert.equal((await r.call('POST', `${B}/choice`, { page: REEL_CATEGORY, group: 'name3d', mode: 'fixed', ticked: ['name-3d-ice', 'name-3d-glitch'] })).code, 400);
    assert.equal((await r.call('POST', `${B}/choice`, { page: REEL_CATEGORY, group: 'name3d', mode: 'switches' })).code, 200);
    assert.equal(readLooks(r.dataDir)[REEL_CATEGORY]['choice-name3d'], undefined);
  });
  test('two quick clicks on one track share one conversion (review LOW-A1)', async () => {
    const made = [];
    const r = rig({ made, slowMs: 50 }); // the file appears only after the job: a second click must not start its own
    const [a, b] = await Promise.all([
      r.call('POST', `${B}/preview`, { page: MUSIC_CATEGORY, id: TRACK }),
      r.call('POST', `${B}/choice`, { page: MUSIC_CATEGORY, group: 'brb', mode: 'fixed', ticked: [TRACK] })]);
    assert.deepEqual([a.code, b.code], [200, 200]);
    assert.equal(made.length, 1, 'one ffmpeg job for both clicks');
  });
  test('music use: one imported track, made ready for scene music once; random refused', async () => {
    const made = [];
    const r = rig({ made });
    const one = await r.call('POST', `${B}/choice`, { page: MUSIC_CATEGORY, group: 'brb', mode: 'fixed', ticked: [TRACK] });
    assert.equal(one.code, 200);
    assert.equal(one.body.mood, trackMood(TRACK));
    assert.equal(made.length, 1);
    assert.ok(made[0][1].endsWith(path.join('music', `${trackMood(TRACK)}.wav`)));
    await r.call('POST', `${B}/preview`, { page: MUSIC_CATEGORY, id: TRACK });
    assert.equal(made.length, 1, 'kept once made');
    assert.equal((await r.call('POST', `${B}/choice`, { page: MUSIC_CATEGORY, group: 'brb', mode: 'random', ticked: [TRACK] })).code, 400);
    assert.equal((await r.call('POST', `${B}/choice`, { page: MUSIC_CATEGORY, group: 'start', mode: 'fixed', ticked: ['imp-ffffffffffff-1'] })).code, 400);
    const v = await r.call('GET', B, null, { page: MUSIC_CATEGORY });
    assert.equal(v.body.tracks[0].mood, trackMood(TRACK));
    // the scene music route now offers the track as a mood (never the made-here beds on this page; they stay theirs)
    const host = { call: async (m) => (m === 'music.preview' ? { previewing: 'x' } : {}) };
    const mr = createMusicRoutes({ host, json: (res, c, o) => { res.writeHead(c); res.end(JSON.stringify(o)); }, dataDir: r.dataDir, libraryDir: path.join(r.dataDir, 'music'), moodsDir: tmp() });
    const res = fakeRes();
    await mr.handle('POST', '/ui/api/music', { op: 'preview', mood: trackMood(TRACK) }, res);
    assert.equal(res.code, 200);
  });
  test('previews: a clip loop only on the click, through the L0 queue with the user values; the rest say where they show', async () => {
    const r = rig();
    assert.equal(r.asked.length, 0, 'no preview on page load');
    await r.call('GET', B, null, { page: REEL_CATEGORY });
    assert.equal(r.asked.length, 0);
    await r.call('POST', `${B}/item`, { op: 'save', page: REEL_CATEGORY, id: 'reel-captions-bold', params: { sizePx: 60 } });
    const p = await r.call('POST', `${B}/preview`, { page: REEL_CATEGORY, id: 'reel-captions-bold' });
    assert.equal(p.code, 200);
    assert.equal(r.asked.length, 1);
    assert.equal(r.asked[0].kind, 'clip');
    assert.equal(r.asked[0].look.params.sizePx, 60);
    assert.equal(r.asked[0].slot, `${REEL_CATEGORY}/reel-captions-bold`);
    const n = await r.call('POST', `${B}/preview`, { page: REEL_CATEGORY, id: 'name-3d-ice' });
    assert.equal(n.body.state, 'none');
    assert.equal(r.asked.length, 1);
    assert.equal((await r.call('POST', `${B}/preview`, { page: REEL_CATEGORY, id: 'tr-punchy', file: 'C:/x' })).code, 400);
    const np = rig({ python: () => null });
    assert.equal((await np.call('POST', `${B}/preview`, { page: REEL_CATEGORY, id: 'tr-punchy' })).code, 409);
  });
});
