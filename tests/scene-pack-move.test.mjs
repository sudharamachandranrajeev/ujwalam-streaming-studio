// Ujwalam — local-first streaming studio
// SPDX-License-Identifier: GPL-3.0-or-later
//
// MV2 (D516): the "Move showcase" scene pack. Data: the pack and its six templates validate (schemas and loaders),
// every scene holds every shared slot on H and V, each shared slot keeps one shape per canvas (so the Move plugin glides
// it without a stretch), V boxes stay inside the youtube-shorts safe zone and do not overlap. Plan: the six scenes come
// in as NEW scenes, every later scene shows the first scene's layers (one source per shared layer and canvas), the
// existing scenes, layers, devices and settings stay byte for byte, and a second click adds nothing (pack-present).

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';
import { createProject, validateProject } from '../services/project/index.mjs';
import { loadScenePreset, mergeCanvasScenes } from '../services/project/scene-preset.mjs';
import { packScenes, planScenePack, stateHash } from '../services/project/scene-package.mjs';
import { loadBuildRules } from '../services/scene-builder/build.mjs';
import { buildPack, listPacks, listTemplates, packPreview, packProblems, PACKS_DIR, parkedRect, shareOf, templateProblems } from '../services/scene-builder/scenarios.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rd = (rel) => JSON.parse(readFileSync(path.join(REPO, rel), 'utf8'));
const ajv = new Ajv2020({ allErrors: true, strict: true });
const validatePack = ajv.compile(rd('data/schemas/scene-pack.schema.json'));
const validateTemplate = ajv.compile(rd('data/schemas/scene-template.schema.json'));
const validatePkg = ajv.compile(rd('data/schemas/scene-package.schema.json'));
const profile = rd('tests/fixtures/project/profile.fixture.json');
const RULES = loadBuildRules();
const DIR = path.join(PACKS_DIR, 'move-showcase');
const PACK = rd(path.relative(REPO, path.join(DIR, 'pack.json')));
const CV = { h: { w: 1920, h: 1080 }, v: { w: 1080, h: 1920 } };
const SCENE_IDS = ['move-gameplay', 'move-face-focus', 'move-split-duo', 'move-highlight', 'move-lobby-grid', 'move-cinematic'];

/** Capture card + camera, Default H + V (with their wordmark), an alert-box layer (as the alpha project). */
function project({ wordmark = true } = {}) {
  const p = createProject({ name: 'T' });
  p.devices.push({ id: 'dev-cap', kind: 'capture-card', name: 'Capture', match: { name: 'cap' }, origin: { importer: 'alpha', id: 'role/game-capture' } });
  p.devices.push({ id: 'dev-cam', kind: 'camera', name: 'Camera', match: { name: 'cam' }, origin: { importer: 'alpha', id: 'role/facecam' } });
  const roles = { 'game-capture': 'dev-cap', facecam: 'dev-cam' };
  const h = loadScenePreset(p, rd('registry/presets/scene-default-h.json'), { profile, roles });
  const v = loadScenePreset(h.project, rd('registry/presets/scene-default-v.json'), { profile, roles });
  const out = mergeCanvasScenes(v.project, h.sceneId, v.sceneId).project;
  out.scenes = out.scenes.filter((s) => s.layers.length);
  out.activeScene = out.scenes[0].id;
  out.overlays.push({ id: 'ov-alert-box', name: 'alert-box', file: { base: 'overlays', rel: 'alert-box/index.html' } });
  out.scenes[0].layers.push({ id: 'lyr-alerts1', type: 'browser', name: 'Alerts', source: { overlay: 'ov-alert-box', query: 'hold=6000', width: 1920, height: 1080 }, placements: { h: { visible: true, x: 0, y: 0, width: 1920, height: 1080 } } });
  if (!wordmark) for (const sc of out.scenes) sc.layers = sc.layers.filter((l) => !l.origin?.id?.endsWith('/wordmark'));
  { const r = validateProject(out); assert.ok(r.ok, JSON.stringify(r.errors?.slice(0, 3))); }
  return out;
}
const packOf = () => listPacks().find((x) => x.id === 'move-showcase');
const overlap = (a, b) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
const shown = (s) => !s.park && !s.page?.over;

describe('Move showcase pack (data)', () => {
  test('pack.json and its six templates validate against the schemas and the loaders', () => {
    assert.ok(validatePack(PACK), JSON.stringify(validatePack.errors));
    assert.deepEqual(PACK.scenes, SCENE_IDS);
    assert.equal(PACK.status, 'unverified');
    const files = readdirSync(DIR).filter((f) => f !== 'pack.json');
    assert.equal(files.length, 6);
    for (const f of files) {
      const t = JSON.parse(readFileSync(path.join(DIR, f), 'utf8'));
      assert.ok(validateTemplate(t), `${f}: ${JSON.stringify(validateTemplate.errors)}`);
      assert.deepEqual(templateProblems(t), [], f);
      assert.equal(t.pack, 'move-showcase', f);
      assert.equal(t.status, 'unverified', f);
      assert.equal(`${t.id}.json`, f);
    }
    const pk = packOf();
    assert.deepEqual(pk.templates.map((t) => t.id), SCENE_IDS);
    assert.deepEqual(packProblems(PACK, pk.templates), []);
    assert.deepEqual(packPreview(pk).scenes.map((s) => s.sceneName), ['Move: Gameplay', 'Move: Face focus', 'Move: Split duo', 'Move: Highlight', 'Move: Lobby grid', 'Move: Cinematic']);
  });

  test('pack templates are never listed as single scenario cards', () => {
    const ids = listTemplates().map((t) => t.id);
    for (const id of SCENE_IDS) assert.ok(!ids.includes(id), id);
  });

  test('every scene holds every shared slot once on H and on V', () => {
    for (const t of packOf().templates) {
      for (const c of ['h', 'v']) assert.deepEqual(t.slots[c].map(shareOf).sort(), [...PACK.shared].sort(), `${t.id} ${c}`);
    }
  });

  test('each shared slot keeps one shape per canvas in every scene (within 1 %), so a glide never stretches', () => {
    for (const c of ['h', 'v']) {
      for (const sh of PACK.shared) {
        const ar = packOf().templates.map((t) => { const b = t.slots[c].find((s) => shareOf(s) === sh).box; return (b.w * CV[c].w) / (b.h * CV[c].h); });
        for (const a of ar) assert.ok(Math.abs(a / ar[0] - 1) <= 0.01, `${c} ${sh}: ${ar.map((x) => x.toFixed(3)).join(' ')}`);
      }
    }
  });

  test('boxes sit inside the canvas; on V shown boxes stay in the youtube-shorts safe zone; on V shown boxes never overlap (on H only the game may sit under the others)', () => {
    const S = RULES.v.safeBox, tol = 1e-4;
    for (const t of packOf().templates) {
      for (const c of ['h', 'v']) {
        const vis = t.slots[c].filter(shown);
        for (const s of t.slots[c]) { const b = s.box; assert.ok(b.x >= 0 && b.y >= 0 && b.x + b.w <= 1 + tol && b.y + b.h <= 1 + tol, `${t.id} ${c} ${shareOf(s)}`); }
        if (c === 'v') for (const s of vis) { const b = s.box; assert.ok(b.x >= S.x - tol && b.y >= S.y - tol && b.x + b.w <= S.x + S.w + tol && b.y + b.h <= S.y + S.h + tol, `${t.id} v ${shareOf(s)} outside the safe zone`); }
        const apart = c === 'v' ? vis : vis.filter((s) => s.role !== 'game');
        for (let i = 0; i < apart.length; i++) for (let j = i + 1; j < apart.length; j++) {
          assert.ok(overlap(apart[i].box, apart[j].box) < 1e-6, `${t.id} ${c}: ${shareOf(apart[i])} overlaps ${shareOf(apart[j])}`);
        }
      }
    }
  });

  test('a parked rect waits just outside its edge and keeps its size', () => {
    const r = { x: 0.2, y: 0.3, w: 0.25, h: 0.1 };
    assert.deepEqual(parkedRect(r, 'right', 0.01), { ...r, x: 1.01 });
    assert.deepEqual(parkedRect(r, 'left', 0.01), { ...r, x: -0.26 });
    assert.deepEqual(parkedRect(r, 'top', 0.01), { ...r, y: -0.11 });
    assert.deepEqual(parkedRect(r, 'bottom', 0.01), { ...r, y: 1.01 });
  });

  test('loader problems: a missing shared slot, an unshared extra slot, a wrong pack id', () => {
    const pk = packOf();
    const ts = structuredClone(pk.templates);
    ts[1].slots.v = ts[1].slots.v.filter((s) => s.role !== 'brand');
    ts[2].slots.h.push({ role: 'graphics', box: { x: 0, y: 0, w: 0.1, h: 0.1 } });
    ts[3].pack = 'other';
    const p = packProblems(PACK, ts);
    assert.ok(p.some((x) => /move-face-focus v: no brand slot/.test(x)), p.join('\n'));
    assert.ok(p.some((x) => /move-split-duo h: the slot graphics without a share name is not shared/.test(x)), p.join('\n'));
    assert.ok(p.some((x) => /move-highlight: pack must be "move-showcase"/.test(x)), p.join('\n'));
  });
});

describe('adding the Move showcase (plan)', () => {
  const p = project();
  const before = JSON.stringify(p);
  const built = buildPack(packOf(), p);
  const r = planScenePack(p, built, { flags: {} });
  const added = r.project.scenes.filter((s) => s.origin?.importer === 'scene-pack');

  test('six new scenes, each a valid package with H and V; the input project is not touched', () => {
    for (const s of built.scenes) assert.ok(validatePkg(s.pkg), JSON.stringify(validatePkg.errors));
    assert.equal(added.length, 6);
    assert.deepEqual(added.map((s) => s.origin.id), SCENE_IDS.map((id) => `move-showcase/${id}`));
    assert.deepEqual(added.map((s) => s.name), ['Move: Gameplay', 'Move: Face focus', 'Move: Split duo', 'Move: Highlight', 'Move: Lobby grid', 'Move: Cinematic']);
    for (const s of added) assert.deepEqual([...new Set(s.layers.flatMap((l) => Object.keys(l.placements)))].sort(), ['h', 'v']);
    assert.equal(JSON.stringify(p), before);
    assert.ok(validateProject(r.project).ok);
  });

  test('import never modifies: existing scenes, layers, devices, settings and overlays stay byte for byte', () => {
    const old = JSON.parse(before);
    const ids = new Set(added.map((s) => s.id));
    assert.deepEqual(r.project.scenes.filter((s) => !ids.has(s.id)), old.scenes);
    assert.deepEqual(r.project.devices, old.devices);
    assert.deepEqual(r.project.activeScene, old.activeScene);
    for (const o of old.overlays) assert.deepEqual(r.project.overlays.find((x) => x.id === o.id), o);
    for (const k of Object.keys(old)) if (!['scenes', 'overlays'].includes(k)) assert.deepEqual(r.project[k], old[k], k);
    assert.equal(r.diff.existingState.unchanged, true);
    assert.equal(r.diff.existingState.before, stateHash(old));
    assert.deepEqual(r.diff.changes, []);
    assert.deepEqual(r.diff.removes, []);
    assert.equal(r.diff.devicesCreated, 0);
  });

  test('scenes 2-6 show the first scene\'s layers: one source per shared layer and canvas, same crop everywhere', () => {
    const first = added[0];
    const real = (l) => (l.type === 'duplicate' ? l.source.layer : l.id);
    for (const c of ['h', 'v']) {
      const onC = (s) => s.layers.filter((l) => l.placements[c]);
      assert.equal(onC(first).length, PACK.shared.length, c);
      for (const s of added.slice(1)) {
        const ls = onC(s);
        assert.equal(ls.length, PACK.shared.length, `${s.name} ${c}`);
        const reals = ls.map(real).sort();
        assert.deepEqual(reals, onC(first).map(real).sort(), `${s.name} ${c}: every layer is the first scene's source`);
        for (const l of ls) {
          assert.equal(l.type, 'duplicate', `${s.name} ${c} ${l.name}`);
          const anchor = onC(first).find((x) => real(x) === l.source.layer);
          assert.deepEqual(l.placements[c].crop ?? null, anchor.placements[c].crop ?? null, `${s.name} ${c} ${l.name} crop`);
          assert.equal(l.name, anchor.name);
        }
      }
    }
    assert.equal(r.diff.shared.length, PACK.shared.length * 2);
    assert.deepEqual(r.diff.placeholders, []);
  });

  test('the brand slot shows the project\'s own wordmark layer (a duplicate), on both canvases', () => {
    const wm = p.scenes.flatMap((s) => s.layers).filter((l) => l.origin?.id?.endsWith('/wordmark'));
    assert.ok(wm.length);
    const ids = new Set(wm.map((l) => (l.type === 'duplicate' ? l.source.layer : l.id)));
    for (const sh of r.diff.shared.filter((x) => x.share === 'brand')) assert.ok(ids.has(sh.shows.layer), JSON.stringify(sh));
  });

  test('a second click adds nothing: pack-present, with the scene names', () => {
    assert.deepEqual(packScenes(r.project, 'move-showcase').map((s) => s.name), added.map((s) => s.name));
    assert.throws(() => planScenePack(r.project, buildPack(packOf(), r.project)), (e) => e.code === 'pack-present' && e.details.length === 6);
  });

  test('without a wordmark the brand is a placeholder in the first scene that the others share; still nothing else changes', () => {
    const q = project({ wordmark: false });
    const rq = planScenePack(q, buildPack(packOf(), q));
    assert.ok(rq.diff.placeholders.some((x) => x.role === 'brand'), JSON.stringify(rq.diff.placeholders));
    assert.ok(rq.diff.shared.filter((x) => x.share === 'brand').every((x) => x.placeholder), JSON.stringify(rq.diff.shared));
    assert.equal(rq.diff.existingState.unchanged, true);
  });
});
