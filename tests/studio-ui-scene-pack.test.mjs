// SPDX-License-Identifier: GPL-3.0-or-later
// MV2 (D516): "Add Move scenes": /ui/api/scene-templates/pack. One click adds the Move showcase pack (six NEW scenes,
// host first, in order), off air only; the user's scenes, layers, devices and settings stay as they are; a second click
// adds nothing (pack-present); a host refusal removes the scenes the click made and saves nothing; the answer says in
// plain words what the glide needs (Move plugin download, Settings > Scenes switch). The host is a stub: no exe, no GPU.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createFlags } from '../services/flags/index.mjs';
import { createProject, saveProject, validateProject } from '../services/project/index.mjs';
import { stateHash, withoutAdded } from '../services/project/scene-package.mjs';
import { loadScenePreset, mergeCanvasScenes } from '../services/project/scene-preset.mjs';
import { createProjectSync } from '../services/studio-ui/project-sync.mjs';
import { createStudioServer } from '../services/studio-ui/server.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UI = path.join(REPO, 'ui');
const KEY = 'k'.repeat(48);
const rd = (rel) => JSON.parse(readFileSync(path.join(REPO, rel), 'utf8'));
const NAMES = ['Move: Gameplay', 'Move: Face focus', 'Move: Split duo', 'Move: Highlight', 'Move: Lobby grid', 'Move: Cinematic'];

function project() {
  const profile = rd('tests/fixtures/project/profile.fixture.json');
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

function raw(port, { method = 'GET', url = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const h = { host: `127.0.0.1:${port}`, ...headers };
    if (body !== undefined) h['content-length'] = Buffer.byteLength(body);
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => { const t = Buffer.concat(chunks).toString('utf8'); let b = null; try { b = JSON.parse(t); } catch { b = t; } resolve({ status: res.statusCode, body: b }); });
    });
    req.on('error', reject);
    req.end(body);
  });
}

/** state: live, move (the host lists Move as available), failCreate (the nth scenes.create throws). */
async function setup() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ujw-pack-ui-'));
  const file = path.join(dir, 'p.project.json');
  const doc = project();
  saveProject(file, doc);
  const calls = [];
  const state = { live: false, move: false, failCreate: 0, creates: 0 };
  const host = { describe: () => ({ kind: 'host', available: true }), call: async (m, p) => {
    if (m === 'host.status') return { live: state.live };
    if (m === 'outputs.status') return {};
    if (m === 'transitions.types') return { types: [{ type: 'fade', available: true }, ...(state.move ? [{ type: 'move', available: true, settings: [] }] : [])] };
    if (m === 'scenes.create' && ++state.creates === state.failCreate) throw new Error('host says no');
    calls.push([m, p.scene?.id ?? p.scene, p.layer, p.scene?.canvas]);
    return {};
  } };
  const flags = createFlags({ dataDir: dir });
  const core = { describe: () => ({ available: false }), call: async () => { throw new Error('x'); } };
  const srv = createStudioServer({ uiRoot: UI, core, host, launchKey: KEY, flags, assetsDir: dir, dataDir: dir, projectSync: createProjectSync({ file }), limits: { statusPollMs: 50 } });
  const { port } = await srv.listen();
  const cookie = await new Promise((resolve) => http.get({ host: '127.0.0.1', port, path: `/login?k=${KEY}` }, (res) => { res.resume(); resolve(res.headers['set-cookie'][0].split(';')[0]); }));
  const csrf = (await raw(port, { url: '/ui/api/session', headers: { cookie } })).body.csrf;
  const hdr = { cookie, origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json', 'x-ujwalam-csrf': csrf };
  return {
    srv, doc, calls, state, flags, file,
    post: (body) => raw(port, { method: 'POST', url: '/ui/api/scene-templates/pack', body: JSON.stringify(body), headers: hdr }),
    get: () => raw(port, { url: '/ui/api/scene-templates', headers: { cookie } }),
    disk: () => JSON.parse(readFileSync(file, 'utf8')),
  };
}
const packAdded = (d) => d.scenes.filter((s) => s.origin?.importer === 'scene-pack');

test('Add Move scenes: listed as a pack, refused while live, one click adds six new scenes host first, existing state unchanged; a second click adds nothing', async () => {
  const t = await setup();
  try {
    let r = await t.get();
    assert.equal(r.status, 200);
    assert.ok(!r.body.templates.some((x) => x.id.startsWith('move-')), 'pack scenes are not single cards');
    const pk = r.body.packs.find((x) => x.id === 'move-showcase');
    assert.equal(pk.label, 'Move showcase');
    assert.equal(pk.plugin, 'move');
    assert.deepEqual(pk.scenes.map((s) => s.sceneName), NAMES);
    assert.deepEqual(pk.present, []);

    assert.equal((await t.post({ pack: 'move-showcase', x: 1 })).status, 400);
    assert.equal((await t.post({ pack: 5 })).status, 400);
    assert.equal((await t.post({ pack: 'nope' })).body.error, 'unknown-pack');
    t.state.live = true;
    assert.equal((await t.post({ pack: 'move-showcase' })).body.error, 'live-locked');
    t.state.live = false;
    assert.equal(t.calls.length, 0);

    r = await t.post({ pack: 'move-showcase' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.ok, true);
    assert.equal(r.body.saved, true);
    assert.deepEqual(r.body.scenes.map((s) => s.name), NAMES);
    // Move not installed: the scenes are still added, and the answer says to download Move for the glide
    assert.equal(r.body.move.available, false);
    assert.match(r.body.text, /^Added 6 new scenes: Move: Gameplay, .*Your own scenes, layers, devices and settings stay as they are\./);
    assert.match(r.body.text, /download the Move plugin: Settings > Transitions > Move plugin > Download/);

    // host first, in pack order: each scene on H and V, then its layers
    const creates = t.calls.filter((c) => c[0] === 'scenes.create');
    assert.deepEqual(creates.map((c) => c[1]), r.body.scenes.flatMap((s) => [s.id, s.id]));
    assert.deepEqual(creates.map((c) => c[3]), r.body.scenes.flatMap(() => ['H', 'V']));
    const disk = t.disk();
    const added = packAdded(disk);
    assert.deepEqual(added.map((s) => s.id), r.body.scenes.map((s) => s.id));
    assert.equal(t.calls.filter((c) => c[0] === 'layers.addFromProject').length, added.reduce((n, s) => n + s.layers.length, 0));
    const firstLayerCall = (id) => t.calls.findIndex((c) => c[0] === 'layers.addFromProject' && c[1] === id);
    for (let i = 1; i < added.length; i++) assert.ok(firstLayerCall(added[i - 1].id) < firstLayerCall(added[i].id));
    // import rule: everything that was there is unchanged
    const overlays = disk.overlays.filter((o) => !t.doc.overlays.some((x) => x.id === o.id)).map((o) => o.id);
    assert.equal(stateHash(withoutAdded(disk, { scenes: added.map((s) => s.id), overlays })), stateHash(t.doc));
    assert.ok(validateProject(disk).ok);

    // the list now says the pack is there
    r = await t.get();
    assert.deepEqual(r.body.packs.find((x) => x.id === 'move-showcase').present.map((s) => s.name), NAMES);

    // second click: nothing added, plain words, no host call, the file unchanged
    const n = t.calls.length;
    const before = JSON.stringify(t.disk());
    r = await t.post({ pack: 'move-showcase' });
    assert.equal(r.status, 409);
    assert.equal(r.body.error, 'pack-present');
    assert.equal(r.body.scenes.length, 6);
    assert.match(r.body.text, /already .*Nothing was added\. To add a fresh set, delete those scenes first\./);
    assert.equal(t.calls.length, n);
    assert.equal(JSON.stringify(t.disk()), before);
  } finally { await t.srv.close(); }
});

test('Add Move scenes: with Move running the answer says the layers glide, or names the Settings > Scenes switch when it is off', async () => {
  for (const on of [true, false]) {
    const t = await setup();
    try {
      t.state.move = true;
      t.flags.set('move-layers', on);
      const r = await t.post({ pack: 'move-showcase' });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.move.available, true);
      assert.equal(r.body.move.on, on);
      if (on) assert.match(r.body.text, /every layer glides from its old place to its new one/);
      else assert.match(r.body.text, /switch on Settings > Scenes > "Move layers between scenes" and click Save/);
      assert.doesNotMatch(r.body.text, /download/i);
    } finally { await t.srv.close(); }
  }
});

test('Add Move scenes: a host refusal halfway removes the scenes this click made and saves nothing', async () => {
  const t = await setup();
  try {
    const before = readFileSync(t.file, 'utf8');
    t.state.failCreate = 5; // scene 3 on H
    const r = await t.post({ pack: 'move-showcase' });
    assert.equal(r.status, 502);
    assert.equal(r.body.error, 'host-error');
    const made = [...new Set(t.calls.filter((c) => c[0] === 'scenes.create').map((c) => c[1]))];
    assert.equal(made.length, 2);
    assert.deepEqual(t.calls.filter((c) => c[0] === 'scenes.remove').map((c) => c[1]), [...made].reverse());
    assert.equal(readFileSync(t.file, 'utf8'), before);
  } finally { await t.srv.close(); }
});
