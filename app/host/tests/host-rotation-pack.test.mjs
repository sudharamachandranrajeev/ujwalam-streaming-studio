// SPDX-License-Identifier: GPL-3.0-or-later
// D519: the "Gameplay scenes" pack (data/scene-templates/packs/gameplay-rotation) in the headless host. The pack is built
// and planned as "Add gameplay scenes" does it (buildPack + planScenePack), made drawable without devices (every layer
// that is not a duplicate becomes a colour layer; the duplicates that carry the sharing stay), the user's scene is loaded,
// then the five scenes are created the way the pack route creates them (createSceneInHost, H and V). Checks: five new
// scenes on H and on V with the seven shared layers each, the user's scene and its layers unchanged, and a second click
// adds nothing (pack-present before any host call).
//   node --test app/host/tests/host-rotation-pack.test.mjs   (needs the built host and the OBS runtime)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { launchHost, stopHost } from '../lib/launch.mjs';
import { loadIntoHost } from '../lib/project.mjs';
import { REPO_ROOT } from '../lib/config.mjs';
import { createProject } from '../../../services/project/index.mjs';
import { loadScenePreset, mergeCanvasScenes } from '../../../services/project/scene-preset.mjs';
import { planScenePack } from '../../../services/project/scene-package.mjs';
import { buildPack, listPacks } from '../../../services/scene-builder/scenarios.mjs';
import { createSceneInHost } from '../../../services/studio-ui/scene-layers.mjs';

const OUT = path.join(REPO_ROOT, 'out', 'host', 'tests');
const rd = (rel) => JSON.parse(readFileSync(path.join(REPO_ROOT, rel), 'utf8'));
const NAMES = ['Rotation: Full game', 'Rotation: Face focus', 'Rotation: Camera big', 'Rotation: Picture in picture', 'Rotation: Cinematic'];
let h;
let c;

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
  return out;
}
const PACK = listPacks().find((x) => x.id === 'gameplay-rotation');
const USER = userProject();
const PLAN = planScenePack(USER, buildPack(PACK, USER));
const ADDED = PLAN.diff.adds.scenes.map((s) => s.id);

/** Colour layers for every non-duplicate layer (no devices, overlays, crops or effects), 30 fps small canvases. */
function drawable(p0) {
  const p = structuredClone(p0);
  p.canvases = p.canvases.map((cv) => ({ ...cv, width: cv.id === 'h' ? 480 : 270, height: cv.id === 'h' ? 270 : 480, fps: 30 }));
  for (const s of p.scenes) {
    s.layers = s.layers.map((l) => {
      const placements = Object.fromEntries(Object.entries(l.placements).map(([cv, q]) => [cv, { visible: q.visible !== false, x: q.x / 4, y: q.y / 4, width: q.width / 4, height: q.height / 4 }]));
      const base = { id: l.id, name: l.name, placements };
      return l.type === 'duplicate' ? { ...base, type: 'duplicate', source: { layer: l.source.layer } } : { ...base, type: 'color', source: { color: '#808080' } };
    });
  }
  p.devices = []; p.overlays = []; p.outputs = [];
  p.audio = { tracks: p.audio.tracks, sources: [] };
  return p;
}
const FULL = drawable(PLAN.project);
const USER_ONLY = { ...FULL, scenes: FULL.scenes.filter((s) => !ADDED.includes(s.id)), activeScene: USER.activeScene };

before(async () => {
  mkdirSync(OUT, { recursive: true });
  h = await launchHost({ dataDir: mkdtempSync(path.join(OUT, 'd519-')), extraArgs: ['--headless'], env: { UJWALAM_HEADLESS: '1' } });
  c = h.client;
  await loadIntoHost(c, USER_ONLY);
});
after(async () => { if (h) await stopHost(h); });

const layerIds = async (scene, canvas) => (await c.call('layers.list', { scene, canvas })).layers.map((l) => l.id).sort();

test('the pack adds five scenes on H and V with the seven shared layers each; the user\'s scene stays as it was', async () => {
  const user = USER.scenes[0].id;
  const before = { H: await layerIds(user, 'H'), V: await layerIds(user, 'V') };
  for (const id of ADDED) {
    const scene = FULL.scenes.find((s) => s.id === id);
    await createSceneInHost(c, { project: FULL, scene, canvases: ['H', 'V'] });
  }
  const list = (await c.call('scenes.list')).scenes;
  for (const cv of ['H', 'V']) {
    const mine = ADDED.map((id) => list.find((s) => s.id === id && s.canvas === cv));
    assert.ok(mine.every(Boolean), `${cv}: ${JSON.stringify(list)}`);
    assert.deepEqual(mine.map((s) => s.name), NAMES);
    for (const id of ADDED) assert.equal((await layerIds(id, cv)).length, PACK.shared.length, `${id} ${cv}`);
  }
  assert.deepEqual({ H: await layerIds(user, 'H'), V: await layerIds(user, 'V') }, before, 'the user\'s scene keeps its layers');
  assert.equal(list.filter((s) => !ADDED.includes(s.id)).length, 2, 'only the user\'s scene besides the five (H and V)');
});

test('a second click adds nothing: pack-present before any host call', async () => {
  const n = (await c.call('scenes.list')).scenes.length;
  assert.throws(() => planScenePack(PLAN.project, buildPack(PACK, PLAN.project)), (e) => e.code === 'pack-present' && e.details.length === 5);
  assert.equal((await c.call('scenes.list')).scenes.length, n);
});
