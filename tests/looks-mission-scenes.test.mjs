// SPDX-License-Identifier: GPL-3.0-or-later
// Looks L4 (D517): Settings > Mission and mascot looks and Scene looks. The models (SITREP lines held to the data file's
// characters and rules, mascot colours theme tokens only, grade strengths in range and bloom only calmer), the routes
// (save, refuse, reset, choices, imported loop, pick, strict input), and the proof that the places where the looks run
// read the store: the mission's look and SITREP (next poll, next moment), the mascot director (next poll), the scene look
// op (next apply) and the Look panel starting values, also on air.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { MISSION_CATEGORY, createMissionLooks as createRuntime, loadMissionLooks, sitrepListProblems } from '../services/looks/mission.mjs';
import { SCENE_CATEGORY, filterStarts, gradeWithLooks, loadSceneLooks, pickGrade, resolveScene } from '../services/looks/scenes.mjs';
import { loadGuards, loadRegistry, readLooks, writeLooks } from '../services/looks/overrides.mjs';
import { MASCOT_LOOP_MAX_BYTES, createMissionLooks, probeMascotLoop } from '../services/studio-ui/looks-mission-routes.mjs';
import { createMission, loadMissionTheme } from '../services/overlay-server/mission.mjs';
import { createMascotDirector } from '../services/overlay-server/mascots.mjs';
import { createSitrep, loadSitrep } from '../services/overlay-server/sitrep.mjs';
import { loadLooks } from '../services/project/looks.mjs';
import { createProject } from '../services/project/index.mjs';
import { ownEffects, sceneLook, setSceneLook } from '../services/project/structure.mjs';
import { mulberry32 } from '../services/overlay-server/guards.mjs';
import { createLooksReader } from '../services/looks/effects.mjs';

const dirs = [];
const tmp = () => { const d = mkdtempSync(path.join(os.tmpdir(), 'ujw-l4-')); dirs.push(d); return d; };
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const guards = loadGuards();
const reg = loadRegistry();
const mm = loadMissionLooks({ registry: reg });
const grades = loadLooks();
const sm = loadSceneLooks({ registry: reg, grades });

function fakeRes() {
  const r = { code: 0, body: null, writeHead(c) { r.code = c; }, end(s) { r.body = s ? JSON.parse(s) : null; } };
  return r;
}
function rig(probeLoop = async () => true) {
  const dataDir = tmp();
  const asked = [];
  const previews = { request: (j) => { asked.push(j); return { state: 'waiting' }; }, status: () => ({ state: 'none' }) };
  const routes = createMissionLooks({ dataDir, previews, registry: reg, grades: () => grades, seed: 7, probeLoop });
  const call = async (method, route, body = null, q = null) => {
    const res = fakeRes();
    const handled = await routes.handle(method, route, body, res, q ? new URLSearchParams(q) : null);
    return { handled, ...res };
  };
  return { dataDir, asked, call };
}
const B = '/ui/api/look-settings/mission-scenes';

describe('the models', () => {
  test('mission: 3 tones, 3 palettes, one SITREP item per moment, the 3 mascot packs with token-only colours', () => {
    assert.equal(mm.tones.length, 3);
    assert.equal(mm.palettes.length, 3);
    assert.equal(mm.sitrep.length, 9);
    assert.equal(mm.mascots.length, 3);
    for (const it of mm.sitrep) {
      assert.equal(it.controls.length, 8);
      for (const c of it.controls) { assert.equal(c.kind, 'string'); assert.equal(c.maxLength, 90); }
      // the shipped lines pass the page's own rules
      assert.deepEqual(sitrepListProblems(it.moment, Object.values(it.base).filter(Boolean)), []);
    }
    for (const it of mm.mascots) for (const c of it.controls) { assert.equal(c.kind, 'enum'); assert.ok(c.options.every((o) => /^--[a-z0-9-]+$/.test(o))); }
  });
  test('scene looks: the 7 grades with strengths in range, bloom at most shipped; the layer filters with numbers', () => {
    assert.equal(sm.grades.length, 7);
    for (const g of sm.grades) {
      assert.ok(g.controls.length >= 1, g.id);
      for (const c of g.controls) {
        assert.ok(g.base[c.key] >= c.min && g.base[c.key] <= c.max, `${g.id} ${c.key}`);
        if (c.key === 'bloom_amount') assert.equal(c.max, g.base[c.key]);
      }
    }
    assert.ok(sm.filters.length >= 8);
    assert.ok(sm.filters.every((f) => f.controls.every((c) => c.kind === 'number')));
    const bloom = sm.filters.find((f) => f.type === 'bloom');
    assert.equal(bloom.controls.find((c) => c.key === 'amount').max, bloom.base.amount);
  });
  test('SITREP list rules: 2 lines, known values only, one plain line where needed', () => {
    assert.ok(sitrepListProblems('kill', ['One line.']).length);
    assert.ok(sitrepListProblems('kill', ['Down {who}.', 'Plain.']).length);
    assert.ok(sitrepListProblems('kill', ['Streak {streak}.', 'Count {kills}.']).length);
    assert.deepEqual(sitrepListProblems('streak', ['Streak {streak}.', '{streak} in a row.']), []);
  });
});

describe('the routes', () => {
  test('page views; an item opens with its note; unknown page, id and keys are refused', async () => {
    const r = rig();
    const m = await r.call('GET', B, null, { page: MISSION_CATEGORY });
    assert.equal(m.code, 200);
    assert.equal(m.body.sitrep.length, 9);
    const s = await r.call('GET', B, null, { page: SCENE_CATEGORY });
    assert.equal(s.body.grades.length, 7);
    assert.equal((await r.call('GET', B, null, { page: 'nope' })).code, 404);
    assert.equal((await r.call('GET', `${B}/item`, null, { page: SCENE_CATEGORY, id: '../x' })).code, 404);
    assert.equal((await r.call('POST', `${B}/item`, { op: 'save', page: MISSION_CATEGORY, id: 'sitrep-kill', params: { line1: 'x' }, path: 'C:/x' })).code, 400);
    assert.equal((await r.call('GET', '/ui/api/other')).handled, false);
  });
  test('SITREP save: bad characters, control characters, too long and a broken list are refused; a good list saves; reset', async () => {
    const r = rig();
    const save = (params) => r.call('POST', `${B}/item`, { op: 'save', page: MISSION_CATEGORY, id: 'sitrep-kill', params });
    assert.equal((await save({ line1: '<b>x</b>' })).code, 400);
    assert.equal((await save({ line1: 'a\u0007b' })).code, 400);
    assert.equal((await save({ line1: 'a'.repeat(91) })).code, 400);
    assert.equal((await save({ line1: 'Down {who}.' })).code, 400);
    assert.equal((await save({ line1: '', line2: '', line3: '', line4: '', line5: 'Only one.' })).code, 400);
    assert.deepEqual(readLooks(r.dataDir), {});
    const ok = await save({ line1: 'Target down, clean.', line2: '' });
    assert.equal(ok.code, 200);
    assert.deepEqual(ok.body.overridden.sort(), ['line1', 'line2']);
    const reset = await r.call('POST', `${B}/item`, { op: 'reset', page: MISSION_CATEGORY, id: 'sitrep-kill' });
    assert.equal(reset.code, 200);
    assert.deepEqual(readLooks(r.dataDir), {});
  });
  test('mascot colours: only theme tokens; grade strength: out of range and brighter bloom refused', async () => {
    const r = rig();
    assert.equal((await r.call('POST', `${B}/item`, { op: 'save', page: MISSION_CATEGORY, id: 'vein', params: { accent: '#ff0000' } })).code, 400);
    assert.equal((await r.call('POST', `${B}/item`, { op: 'save', page: MISSION_CATEGORY, id: 'vein', params: { accent: '--ember' } })).code, 200);
    const g = sm.grades.find((x) => x.base.bloom_amount !== undefined);
    if (g) assert.equal((await r.call('POST', `${B}/item`, { op: 'save', page: SCENE_CATEGORY, id: g.id, params: { bloom_amount: g.base.bloom_amount + 0.1 } })).code, 400);
    assert.equal((await r.call('POST', `${B}/item`, { op: 'save', page: SCENE_CATEGORY, id: 'filmic', params: { lut_amount: 2 } })).code, 400);
    assert.equal((await r.call('POST', `${B}/item`, { op: 'save', page: SCENE_CATEGORY, id: 'filmic', params: { lut_amount: 0.5 } })).code, 200);
  });
  test('choices: fixed needs one, random at least one, unknown refused, switches removes; pick follows the choice', async () => {
    const r = rig();
    const ch = (body) => r.call('POST', `${B}/choice`, body);
    assert.equal((await ch({ page: MISSION_CATEGORY, group: 'tone', mode: 'fixed', ticked: ['mission-tone-arcade', 'mission-tone-realistic'] })).code, 400);
    assert.equal((await ch({ page: MISSION_CATEGORY, group: 'tone', mode: 'fixed', ticked: ['nope'] })).code, 400);
    assert.equal((await ch({ page: MISSION_CATEGORY, group: 'nope', mode: 'fixed', ticked: [] })).code, 400);
    assert.equal((await ch({ page: MISSION_CATEGORY, group: 'tone', mode: 'fixed', ticked: ['mission-tone-arcade'] })).code, 200);
    assert.equal((await ch({ page: MISSION_CATEGORY, group: 'tone', mode: 'switches' })).body.choice, null);
    assert.equal((await r.call('POST', `${B}/pick`, { page: SCENE_CATEGORY })).body.look, null);
    await ch({ page: SCENE_CATEGORY, group: 'grade', mode: 'fixed', ticked: ['night-neon'] });
    assert.equal((await r.call('POST', `${B}/pick`, { page: SCENE_CATEGORY })).body.look, 'night-neon');
    await ch({ page: SCENE_CATEGORY, group: 'grade', mode: 'random', ticked: ['filmic', 'cinematic'] });
    const a = (await r.call('POST', `${B}/pick`, { page: SCENE_CATEGORY })).body.look;
    const b = (await r.call('POST', `${B}/pick`, { page: SCENE_CATEGORY })).body.look;
    assert.ok(['filmic', 'cinematic'].includes(a));
    assert.notEqual(a, b); // no repeat of the last one
    assert.equal((await r.call('POST', `${B}/pick`, { page: SCENE_CATEGORY, look: 'x' })).code, 400);
  });
  test('imported mascot loop: copied under its id, never replacing a file; unknown and bad ids refused; null clears', async () => {
    const r = rig();
    const lib = path.join(r.dataDir, 'looks', 'elements');
    mkdirSync(path.join(lib, 'items'), { recursive: true });
    writeFileSync(path.join(lib, 'items', 'm.webm'), 'webm-bytes');
    writeFileSync(path.join(lib, 'library.json'), JSON.stringify({ items: [{ id: 'imp-0123456789ab-1', name: 'Knight loop', kind: 'video', file: 'items/m.webm', category: 'mascots' }] }));
    const page = await r.call('GET', B, null, { page: MISSION_CATEGORY });
    assert.deepEqual(page.body.imported.map((x) => x.id), ['imp-0123456789ab-1']);
    assert.equal((await r.call('POST', `${B}/loop`, { page: MISSION_CATEGORY, kind: 'vein', item: '../../x' })).code, 400);
    assert.equal((await r.call('POST', `${B}/loop`, { page: MISSION_CATEGORY, kind: 'nope', item: 'imp-0123456789ab-1' })).code, 400);
    assert.equal((await r.call('POST', `${B}/loop`, { page: MISSION_CATEGORY, kind: 'vein', item: 'imp-0123456789ab-2' })).code, 404);
    const ok = await r.call('POST', `${B}/loop`, { page: MISSION_CATEGORY, kind: 'vein', item: 'imp-0123456789ab-1' });
    assert.equal(ok.code, 200);
    const dest = path.join(r.dataDir, 'mascots', 'vein', 'imp-0123456789ab-1.webm');
    assert.equal(readFileSync(dest, 'utf8'), 'webm-bytes');
    // a different file already there under that name is never replaced
    writeFileSync(dest, 'other, longer bytes');
    assert.equal((await r.call('POST', `${B}/loop`, { page: MISSION_CATEGORY, kind: 'vein', item: 'imp-0123456789ab-1' })).code, 409);
    assert.equal(readFileSync(dest, 'utf8'), 'other, longer bytes');
    // reset keeps the loop; null clears it
    await r.call('POST', `${B}/item`, { op: 'save', page: MISSION_CATEGORY, id: 'vein', params: { glow: '--ember' } });
    await r.call('POST', `${B}/item`, { op: 'reset', page: MISSION_CATEGORY, id: 'vein' });
    assert.equal(readLooks(r.dataDir)[MISSION_CATEGORY].vein.params.loop, 'imp-0123456789ab-1.webm');
    await r.call('POST', `${B}/loop`, { page: MISSION_CATEGORY, kind: 'vein', item: null });
    assert.deepEqual(readLooks(r.dataDir), {});
  });
  test('review LOW 5: a loop over the size cap or that is not an alpha webm is refused and nothing is copied; the ffprobe check', async () => {
    const r = rig(async () => false);
    const lib = path.join(r.dataDir, 'looks', 'elements');
    mkdirSync(path.join(lib, 'items'), { recursive: true });
    writeFileSync(path.join(lib, 'items', 'm.webm'), 'webm-bytes');
    writeFileSync(path.join(lib, 'library.json'), JSON.stringify({ items: [{ id: 'imp-0123456789ab-1', name: 'Loop', kind: 'video', file: 'items/m.webm', category: 'mascots' }] }));
    const body = { page: MISSION_CATEGORY, kind: 'vein', item: 'imp-0123456789ab-1' };
    assert.equal((await r.call('POST', `${B}/loop`, body)).code, 415);
    truncateSync(path.join(lib, 'items', 'm.webm'), MASCOT_LOOP_MAX_BYTES + 1);
    assert.equal((await r.call('POST', `${B}/loop`, body)).code, 413);
    assert.equal(existsSync(path.join(r.dataDir, 'mascots', 'vein', 'imp-0123456789ab-1.webm')), false);
    assert.deepEqual(readLooks(r.dataDir), {});
    // the real check (ffmpeg/ffprobe on PATH): a VP9 webm with alpha passes, one without alpha and a non-video fail
    const d = tmp();
    const mk = (name, src, extra) => spawnSync(process.env.FFMPEG || 'ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', src, '-c:v', 'libvpx-vp9', ...extra, path.join(d, name)], { windowsHide: true });
    if (mk('a.webm', 'color=c=red@0.5:s=32x32:d=0.4,format=yuva420p', ['-pix_fmt', 'yuva420p']).status !== 0) return; // no ffmpeg with libvpx here
    mk('n.webm', 'color=c=red:s=32x32:d=0.4', []);
    assert.equal(await probeMascotLoop(path.join(d, 'a.webm')), true);
    assert.equal(await probeMascotLoop(path.join(d, 'n.webm')), false);
    assert.equal(await probeMascotLoop(path.join(lib, 'library.json')), false);
  });
  test('previews only on a click; an imported loop asks the queue, the rest say where they show', async () => {
    const r = rig();
    await r.call('GET', B, null, { page: MISSION_CATEGORY });
    assert.equal(r.asked.length, 0);
    const p = await r.call('POST', `${B}/preview`, { page: SCENE_CATEGORY, id: 'filmic' });
    assert.equal(p.body.state, 'none');
    assert.equal(r.asked.length, 0);
  });
});

describe('the looks are read where they run', () => {
  test('review LOW 6: the reader and the mission pick return the same object while settings.json keeps its mtime and size', () => {
    const d = mkdtempSync(path.join(os.tmpdir(), 'ujw-l4-reader-'));
    try {
      writeLooks(d, { [MISSION_CATEGORY]: { 'choice-tone': { mode: 'random', ticked: ['mission-tone-arcade', 'mission-tone-cinematic'] } } });
      const read = createLooksReader(d);
      const a = read();
      assert.equal(read(), a, 'unchanged file: same object, no re-read');
      const rt = createRuntime({ dataDir: d, seed: 1 });
      const l1 = rt.look({ tone: 'realistic', palette: 'olive' });
      for (let i = 0; i < 20; i++) assert.deepEqual(rt.look({ tone: 'realistic', palette: 'olive' }), l1, 'a random pick is kept while the file is unchanged (memoised on the same looks)');
      writeLooks(d, { [MISSION_CATEGORY]: { 'choice-tone': { mode: 'fixed', ticked: ['mission-tone-cinematic'] } } });
      assert.notEqual(read(), a, 'a saved change is read again');
    } finally { rmSync(d, { recursive: true, force: true }); }
  });
  test('the mission: a tone and palette choice shows on the next page read; random keeps a ticked pick; a broken store is as shipped', () => {
    const dataDir = tmp();
    const looks = createRuntime({ dataDir });
    const flags = { isOn: () => true };
    const mission = createMission({ theme: loadMissionTheme(), flags, looks, sitrep: false, now: () => 1_000_000 });
    const before = mission.json('h').look;
    writeLooks(dataDir, { [MISSION_CATEGORY]: { 'choice-tone': { mode: 'fixed', ticked: ['mission-tone-arcade'] }, 'choice-palette': { mode: 'fixed', ticked: ['mission-palette-nvg'] } } });
    assert.deepEqual(mission.json('h').look, { tone: 'arcade', palette: 'nvg' });
    writeLooks(dataDir, { [MISSION_CATEGORY]: { 'choice-palette': { mode: 'random', ticked: ['mission-palette-blue', 'mission-palette-olive'] } } });
    const p1 = mission.json('h').look.palette;
    assert.ok(['blue', 'olive'].includes(p1));
    for (let i = 0; i < 5; i++) assert.equal(mission.json('h').look.palette, p1); // no flicker between polls
    writeFileSync(path.join(dataDir, 'settings.json'), '{ broken');
    assert.deepEqual(mission.json('h').look, before);
  });
  test('the SITREP: the user\'s lines play from the next moment; a list that breaks the rules plays the shipped lines', () => {
    const dataDir = tmp();
    const looks = createRuntime({ dataDir });
    const sr = createSitrep({ config: loadSitrep(), rng: mulberry32(1), linesFor: (m) => looks.sitrepLines(m) });
    const shipped = new Set(loadSitrep().moments.death.lines);
    assert.ok(shipped.has(sr.line('death').text));
    writeLooks(dataDir, { [MISSION_CATEGORY]: { 'sitrep-death': { params: { line1: 'Down. Back soon.', line2: 'Respawning now.', line3: '', line4: '', line5: '' } } } });
    for (let i = 0; i < 6; i++) assert.ok(['Down. Back soon.', 'Respawning now.'].includes(sr.line('death').text));
    // a hand-edited store with a single line or a bad value: the shipped lines
    writeLooks(dataDir, { [MISSION_CATEGORY]: { 'sitrep-death': { params: { line1: 'Only.', line2: '', line3: '', line4: '', line5: '' } } } });
    assert.ok(shipped.has(sr.line('death').text));
    writeLooks(dataDir, { [MISSION_CATEGORY]: { 'sitrep-death': { params: { line1: '<i>x</i>', line2: 'Fine line.' } } } });
    const t = sr.line('death').text;
    assert.ok(!t.includes('<'));
  });
  test('the mascot: always this one wins and stops rotation; random keeps to the ticked; colours and the imported loop show on the next poll', () => {
    const dataDir = tmp();
    const looks = createRuntime({ dataDir });
    const d = createMascotDirector({ dataDir, looks, setTimer: () => 0, clearTimer: () => {}, now: () => 5_000 });
    assert.equal(d.json('h').active.id, 'vein');
    writeLooks(dataDir, { [MISSION_CATEGORY]: { 'choice-mascot': { mode: 'fixed', ticked: ['jadeward'] } } });
    assert.equal(d.json('h').active.id, 'jadeward');
    assert.equal(d.rotate('match'), 'jadeward');
    writeLooks(dataDir, { [MISSION_CATEGORY]: { 'choice-mascot': { mode: 'random', ticked: ['vein', 'ashfang'] } } });
    for (let i = 0; i < 6; i++) { d.rotate('match'); assert.ok(['vein', 'ashfang'].includes(d.json('h').active.id)); }
    const id = d.json('h').active.id;
    mkdirSync(path.join(dataDir, 'mascots', id), { recursive: true });
    writeFileSync(path.join(dataDir, 'mascots', id, 'imp-0123456789ab-1.webm'), 'x');
    writeLooks(dataDir, { [MISSION_CATEGORY]: { 'choice-mascot': { mode: 'fixed', ticked: [id] }, [id]: { params: { accent: '--ember', loop: 'imp-0123456789ab-1.webm' } } } });
    const j = d.json('h').active;
    assert.equal(j.palette.accent, '--ember');
    assert.equal(j.loops.idle, `/_ujwalam/mascot-media/${id}/imp-0123456789ab-1.webm`);
    assert.equal(j.loops.smirk, j.loops.idle);
    // a loop name that is not safe is never served
    writeLooks(dataDir, { [MISSION_CATEGORY]: { [id]: { params: { loop: '../x.webm' } } } });
    assert.notEqual(d.json('h').active.loops.idle, '/_ujwalam/mascot-media/../x.webm');
    d.stop();
  });
  test('the scene look op: a changed strength is used at the next apply; a scene graded before is still known and never stacks', () => {
    const filmic = grades.find((g) => g.id === 'filmic');
    const looks = { [SCENE_CATEGORY]: { filmic: { params: { lut_amount: 0.5 } } } };
    const changed = gradeWithLooks(reg, filmic, looks, guards);
    assert.equal(changed.effects[0].amount, 0.5);
    assert.equal(gradeWithLooks(reg, filmic, {}, guards), filmic);
    // a layer that carries the shipped filmic: with the changed list its look effects are still the look's
    const layer = { effects: filmic.effects.map((e) => structuredClone(e)).concat([{ type: 'mirror' }]) };
    const list = grades.map((g) => (g.id === 'filmic' ? changed : g));
    assert.deepEqual(ownEffects(layer, list), [{ type: 'mirror' }]);
    const doc = createProject({ name: 'T', fps: 30 });
    doc.devices = [{ id: 'dev-game', kind: 'capture-card', name: 'Card', match: { name: 'Card' } }];
    const pl = { visible: true, x: 0, y: 0, width: 1920, height: 1080 };
    doc.scenes[0].layers.push({ id: 'game', type: 'capture', name: 'Game', source: { device: 'dev-game' }, placements: { h: pl, v: pl }, effects: filmic.effects.map((e) => structuredClone(e)) });
    const s = doc.scenes[0].id;
    assert.equal(sceneLook(doc, s, list), 'filmic');
    const r = setSceneLook(doc, { scene: s, look: 'filmic' }, list);
    assert.equal(r.error, undefined, JSON.stringify(r.errors ?? r.error));
    const fx = r.layers[0].effects;
    assert.equal(fx.filter((e) => e.type === 'lut').length, 1, 'never two grades');
    assert.equal(fx.find((e) => e.type === 'lut').amount, 0.5);
    assert.equal(fx.length, filmic.effects.length);
  });
  test('review MED 1: own effects of a look type at another amount stay the user\'s; an own LUT at another strength is not the look', () => {
    const filmic = grades.find((g) => g.id === 'filmic');
    const changed = gradeWithLooks(reg, filmic, { [SCENE_CATEGORY]: { filmic: { params: { lut_amount: 0.5 } } } }, guards);
    const list = grades.map((g) => (g.id === 'filmic' ? changed : g));
    const ownSharpen = { type: 'sharpen', amount: 0.6 };
    assert.ok(filmic.effects.some((e) => e.type === 'sharpen' && e.amount !== 0.6), 'filmic carries a sharpen at another amount');
    // a layer with the shipped filmic plus the user's own Sharpen 0.6: taking the look off keeps the own Sharpen
    assert.deepEqual(ownEffects({ effects: [...filmic.effects.map((e) => structuredClone(e)), ownSharpen] }, list), [ownSharpen]);
    assert.deepEqual(ownEffects({ effects: [...changed.effects.map((e) => structuredClone(e)), ownSharpen] }, list), [ownSharpen]);
    // the filmic LUT at a strength that is neither shipped nor the user's current one: the user's own, not the look
    const lut = { ...structuredClone(filmic.effects[0]), amount: 0.33 };
    assert.deepEqual(ownEffects({ effects: [lut] }, list), [lut]);
    const doc = createProject({ name: 'T', fps: 30 });
    doc.devices = [{ id: 'dev-game', kind: 'capture-card', name: 'Card', match: { name: 'Card' } }];
    const pl = { visible: true, x: 0, y: 0, width: 1920, height: 1080 };
    doc.scenes[0].layers.push({ id: 'game', type: 'capture', name: 'Game', source: { device: 'dev-game' }, placements: { h: pl, v: pl }, effects: [lut] });
    assert.equal(sceneLook(doc, doc.scenes[0].id, list), null);
    const off = setSceneLook(doc, { scene: doc.scenes[0].id, look: 'none' }, list);
    assert.deepEqual(off.layers[0].effects, [lut], 'No look keeps an own LUT');
  });
  test('resolve and pick: a stored value out of range is clamped; Look panel starts only for a changed one-of-its-type filter', () => {
    const vig = sm.filters.find((f) => f.type === 'vignette');
    const r = resolveScene(vig, { [SCENE_CATEGORY]: { [vig.id]: { params: { amount: 9 } } } }, guards);
    assert.equal(r.values.amount, 1);
    assert.deepEqual(filterStarts({}, sm, guards), {});
    const s = filterStarts({ [SCENE_CATEGORY]: { [vig.id]: { params: { amount: 0.2 } } } }, sm, guards);
    assert.equal(s.vignette.amount, 0.2);
    const toner = sm.filters.filter((f) => f.type === 'toner');
    if (toner.length > 1) assert.equal(filterStarts({ [SCENE_CATEGORY]: { [toner[0].id]: { params: { amount: 0.5 } } } }, sm, guards).toner, undefined);
    assert.equal(pickGrade({}, sm), null);
    assert.ok(existsSync);
  });
});
