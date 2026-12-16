// Ujwalam — local-first streaming studio
// SPDX-License-Identifier: GPL-3.0-or-later
//
// D519: the "Gameplay scenes" pack (data/scene-templates/packs/gameplay-rotation). Data: five templates (Full game, Face
// focus, Camera big, Picture in picture, Cinematic) validate, hold every shared slot on H and V with one shape each (Move
// glides without a stretch), V boxes stay in the safe zone without overlap; three reuse the Move showcase layouts. Plan:
// five NEW scenes, the user's own unchanged, a second click adds nothing; each new scene reads as gameplay with its
// rotation tag.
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
import { buildPack, listPacks, listTemplates, packProblems, PACKS_DIR, shareOf, templateProblems } from '../services/scene-builder/scenarios.mjs';
import { guessRole, loadAutoScenesConfig, rotationTag } from '../services/event-core/auto-scenes.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rd = (rel) => JSON.parse(readFileSync(path.join(REPO, rel), 'utf8'));
const ajv = new Ajv2020({ allErrors: true, strict: true });
const validatePack = ajv.compile(rd('data/schemas/scene-pack.schema.json'));
const validateTemplate = ajv.compile(rd('data/schemas/scene-template.schema.json'));
const profile = rd('tests/fixtures/project/profile.fixture.json');
const RULES = loadBuildRules();
const DIR = path.join(PACKS_DIR, 'gameplay-rotation');
const PACK = JSON.parse(readFileSync(path.join(DIR, 'pack.json'), 'utf8'));
const CV = { h: { w: 1920, h: 1080 }, v: { w: 1080, h: 1920 } };
const IDS = ['rot-full-game', 'rot-face-focus', 'rot-camera-big', 'rot-pip', 'rot-cinematic'];
const NAMES = ['Rotation: Full game', 'Rotation: Face focus', 'Rotation: Camera big', 'Rotation: Picture in picture', 'Rotation: Cinematic'];
const CFG = loadAutoScenesConfig();

function project() {
  const p = createProject({ name: 'T' });
  p.devices.push({ id: 'dev-cap', kind: 'capture-card', name: 'Capture', match: { name: 'cap' }, origin: { importer: 'alpha', id: 'role/game-capture' } });
  p.devices.push({ id: 'dev-cam', kind: 'camera', name: 'Camera', match: { name: 'cam' }, origin: { importer: 'alpha', id: 'role/facecam' } });
  const roles = { 'game-capture': 'dev-cap', facecam: 'dev-cam' };
  const h = loadScenePreset(p, rd('registry/presets/scene-default-h.json'), { profile, roles });
  const v = loadScenePreset(h.project, rd('registry/presets/scene-default-v.json'), { profile, roles });
  const out = mergeCanvasScenes(v.project, h.sceneId, v.sceneId).project;
  out.scenes = out.scenes.filter((s) => s.layers.length);
  out.activeScene = out.scenes[0].id;
  assert.ok(validateProject(out).ok);
  return out;
}
const packOf = () => listPacks().find((x) => x.id === 'gameplay-rotation');
const overlap = (a, b) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
const shown = (s) => !s.park && !s.page?.over;

describe('Gameplay scenes pack (data)', () => {
  test('pack.json and its five templates validate against the schemas and the loaders', () => {
    assert.ok(validatePack(PACK), JSON.stringify(validatePack.errors));
    assert.deepEqual(PACK.scenes, IDS);
    assert.equal(PACK.plugin, 'move');
    const files = readdirSync(DIR).filter((f) => f !== 'pack.json');
    assert.equal(files.length, 5);
    for (const f of files) {
      const t = JSON.parse(readFileSync(path.join(DIR, f), 'utf8'));
      assert.ok(validateTemplate(t), `${f}: ${JSON.stringify(validateTemplate.errors)}`);
      assert.deepEqual(templateProblems(t), [], f);
      assert.equal(t.pack, 'gameplay-rotation');
      assert.equal(t.status, 'unverified');
    }
    assert.deepEqual(packProblems(PACK, packOf().templates), []);
    assert.deepEqual(packOf().templates.map((t) => t.sceneName), NAMES);
    const ids = listTemplates().map((t) => t.id);
    for (const id of IDS) assert.ok(!ids.includes(id), `${id} is never a single card`);
  });

  test('Full game, Face focus and Cinematic reuse the Move showcase layouts', () => {
    const move = listPacks().find((x) => x.id === 'move-showcase').templates;
    const of = (id) => move.find((t) => t.id === id).slots;
    const mine = (id) => packOf().templates.find((t) => t.id === id).slots;
    assert.deepEqual(mine('rot-full-game'), of('move-gameplay'));
    assert.deepEqual(mine('rot-face-focus'), of('move-face-focus'));
    assert.deepEqual(mine('rot-cinematic'), of('move-cinematic'));
  });

  test('every scene holds every shared slot once; one shape per shared slot and canvas (within 1 %)', () => {
    for (const t of packOf().templates) for (const c of ['h', 'v']) assert.deepEqual(t.slots[c].map(shareOf).sort(), [...PACK.shared].sort(), `${t.id} ${c}`);
    for (const c of ['h', 'v']) {
      for (const sh of PACK.shared) {
        const ar = packOf().templates.map((t) => { const b = t.slots[c].find((s) => shareOf(s) === sh).box; return (b.w * CV[c].w) / (b.h * CV[c].h); });
        for (const a of ar) assert.ok(Math.abs(a / ar[0] - 1) <= 0.01, `${c} ${sh}: ${ar.map((x) => x.toFixed(3)).join(' ')}`);
      }
    }
  });

  test('boxes inside the canvas; V shown boxes in the safe zone and apart; H only the game under others', () => {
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

  test('every template has a rotation tag and the gameplay role in data/live/auto-scenes.json', () => {
    // D523: the standalone Gameplay minimal template rotates too (tag minimal), next to the pack's five
    assert.deepEqual(Object.keys(CFG.rotation.templates).sort(), [...IDS, 'gameplay-minimal'].sort());
    for (const id of [...IDS, 'gameplay-minimal']) assert.equal(CFG.templateRoles[id], 'gameplay');
    const tags = Object.values(CFG.rotation.templates);
    for (const a of CFG.rotation.actions) assert.ok(tags.includes(a.tag), `${a.id} -> ${a.tag}`);
    assert.ok(tags.includes(CFG.rotation.motion.tag));
  });
});

describe('adding the gameplay scenes (plan)', () => {
  const p = project();
  const before = JSON.stringify(p);
  const r = planScenePack(p, buildPack(packOf(), p), { flags: {} });
  const added = r.project.scenes.filter((s) => s.origin?.importer === 'scene-pack');

  test('five new scenes on H and V; the user\'s scenes, layers, devices and settings stay byte for byte', () => {
    assert.equal(added.length, 5);
    assert.deepEqual(added.map((s) => s.name), NAMES);
    for (const s of added) assert.deepEqual([...new Set(s.layers.flatMap((l) => Object.keys(l.placements)))].sort(), ['h', 'v']);
    assert.equal(JSON.stringify(p), before);
    const old = JSON.parse(before);
    const ids = new Set(added.map((s) => s.id));
    assert.deepEqual(r.project.scenes.filter((s) => !ids.has(s.id)), old.scenes);
    assert.deepEqual(r.project.devices, old.devices);
    for (const k of Object.keys(old)) if (!['scenes', 'overlays'].includes(k)) assert.deepEqual(r.project[k], old[k], k);
    assert.equal(r.diff.existingState.before, stateHash(old));
    assert.ok(validateProject(r.project).ok);
  });

  test('each new scene reads as gameplay with its rotation tag', () => {
    assert.deepEqual(added.map((s) => guessRole(s, CFG).role), ['gameplay', 'gameplay', 'gameplay', 'gameplay', 'gameplay']);
    assert.deepEqual(added.map((s) => rotationTag(s, CFG)), ['full-game', 'face', 'camera-big', 'pip', 'cinematic']);
  });

  test('a second click adds nothing: pack-present with the five names', () => {
    assert.deepEqual(packScenes(r.project, 'gameplay-rotation').map((s) => s.name), NAMES);
    assert.throws(() => planScenePack(r.project, buildPack(packOf(), r.project)), (e) => e.code === 'pack-present' && e.details.length === 5);
  });
});
