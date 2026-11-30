// SPDX-License-Identifier: GPL-3.0-or-later
// Release 1.0 phase 1, "Smooth stream" (D454), fix 2: a look is a setting of one scene; merge of the old look copies. Pure or with temp folders: no host exe, no GPU.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createProject, validateProject } from '../services/project/index.mjs';
import { loadLooks } from '../services/project/looks.mjs';
import { mergeLookCopies, planLookMerge } from '../services/project/look-merge.mjs';
import { realismScene, sceneLook, setSceneLook } from '../services/project/structure.mjs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { createFlags } from '../services/flags/index.mjs';
import { saveProject } from '../services/project/index.mjs';
import { createProjectSync } from '../services/studio-ui/project-sync.mjs';
import { backupProjectFile, createStudioServer } from '../services/studio-ui/server.mjs';

const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'ujw-r1p1-'));

// ---- fix 2: looks as a scene setting, the merge

const PL = (w, h) => ({ visible: true, x: 0, y: 0, width: w, height: h });
function alphaLike() {
  const doc = createProject({ name: 'T', fps: 30 });
  doc.devices = [
    { id: 'dev-game', kind: 'capture-card', name: 'Card', match: { name: 'Card' }, origin: { importer: 'alpha', id: 'role/game-capture' } },
    { id: 'dev-cam', kind: 'camera', name: 'Cam', match: { name: 'Cam' }, origin: { importer: 'alpha', id: 'role/facecam' } },
  ];
  const both = { h: PL(1920, 1080), v: PL(1080, 1920) };
  doc.scenes[0].layers.push(
    { id: 'game-backdrop', type: 'duplicate', name: 'Backdrop', source: { layer: 'game' }, placements: both, effects: [{ type: 'blur', strength: 71 }] },
    { id: 'game', type: 'capture', name: 'Game', source: { device: 'dev-game' }, placements: both, effects: [{ type: 'rounded', radius: 64 }] },
    { id: 'facecam', type: 'capture', name: 'Cam', source: { device: 'dev-cam' }, placements: both },
    { id: 'bg', type: 'color', name: 'Colour', source: { color: '#101010' }, placements: both },
  );
  const v = validateProject(doc);
  assert.ok(v.ok, JSON.stringify(v.errors));
  return doc;
}

test('setSceneLook: the look goes on the game layers of the scene itself (no copy); another look replaces it; none takes it off', () => {
  const looks = loadLooks();
  const doc = alphaLike();
  const s = doc.scenes[0];
  const r = setSceneLook(doc, { scene: s.id, look: 'night-neon' }, looks);
  assert.ok(!r.error, JSON.stringify(r));
  assert.equal(r.project.scenes.length, 1, 'no new scene');
  assert.deepEqual(r.graded.sort(), ['game', 'game-backdrop']);
  assert.equal(sceneLook(r.project, s.id, looks), 'night-neon');
  const game = r.project.scenes[0].layers.find((l) => l.id === 'game');
  assert.deepEqual(game.effects[0], { type: 'rounded', radius: 64 }, 'own effect first');
  const r2 = setSceneLook(r.project, { scene: s.id, look: 'filmic' }, looks);
  assert.equal(sceneLook(r2.project, s.id, looks), 'filmic');
  assert.equal(r2.project.scenes[0].layers.find((l) => l.id === 'game').effects.filter((e) => e.type === 'lut').length, 1, 'never two looks');
  const r3 = setSceneLook(r2.project, { scene: s.id, look: 'none' }, looks);
  assert.equal(sceneLook(r3.project, s.id, looks), null);
  assert.deepEqual(r3.project.scenes[0].layers.find((l) => l.id === 'game').effects, [{ type: 'rounded', radius: 64 }]);
  assert.deepEqual(r3.project.scenes[0].layers.find((l) => l.id === 'game-backdrop').effects, [{ type: 'blur', strength: 71 }]);
  assert.equal(setSceneLook(doc, { scene: s.id, look: 'nope' }, looks).error, 'unknown-look');
});

function withCopies() {
  const looks = loadLooks();
  let doc = alphaLike();
  const main = doc.scenes[0].id;
  for (const look of ['hdr-vivid', 'dark-cinematic']) doc = realismScene(doc, { scene: main, look }, looks).project;
  return { doc, main, looks };
}

test('planLookMerge: finds each look copy (also a look id that ends like another, dark-cinematic) and reports only real differences', () => {
  const { doc, main, looks } = withCopies();
  const p = planLookMerge(doc, looks);
  assert.equal(p.groups.length, 1);
  assert.equal(p.groups[0].main.id, main);
  assert.deepEqual(p.groups[0].copies.map((c) => c.look).sort(), ['dark-cinematic', 'hdr-vivid']);
  for (const c of p.groups[0].copies) {
    // the look's default scene transition is the only difference a fresh copy has
    assert.deepEqual(c.differences.map((d) => d.kind), ['transition'], JSON.stringify(c.differences));
  }
});

test('planLookMerge: a layer changed or added in a copy is called out, never hidden', () => {
  const { doc, looks } = withCopies();
  const copy = doc.scenes.find((s) => s.id.endsWith('-hdr-vivid'));
  copy.layers.find((l) => l.name === 'Colour').source = { color: '#ff0000' };
  copy.layers.push({ id: 'extra', type: 'color', name: 'Extra', source: { color: '#00ff00' }, placements: { h: PL(10, 10) } });
  const c = planLookMerge(doc, looks).groups[0].copies.find((x) => x.id === copy.id);
  const kinds = c.differences.map((d) => `${d.kind}:${d.name ?? ''}`);
  assert.ok(kinds.includes('layer-changed:Colour'), kinds.join(','));
  assert.ok(kinds.includes('layer-added:Extra'), kinds.join(','));
});

test('mergeLookCopies: removes the copies; an active copy hands its look to the main scene; nothing else changes', () => {
  const { doc, main, looks } = withCopies();
  const active = doc.scenes.find((s) => s.id.endsWith('-dark-cinematic'));
  doc.activeScene = active.id;
  const r = mergeLookCopies(doc, looks);
  assert.ok(!r.error, JSON.stringify(r));
  assert.equal(r.project.scenes.length, 1);
  assert.equal(r.project.activeScene, main);
  assert.equal(sceneLook(r.project, main, looks), 'dark-cinematic');
  assert.equal(r.removed.length, 2);
  const plain = alphaLike();
  plain.activeScene = main;
  assert.equal(mergeLookCopies(plain, looks).error, 'no-look-copies');
});

test('backupProjectFile: a copy in projects/_old/ before the merge', () => {
  const d = tmp();
  const f = path.join(d, 'alpha.project.json');
  writeFileSync(f, '{"x":1}');
  const b = backupProjectFile(f, 'before-look-merge');
  assert.equal(path.dirname(b), path.join(d, '_old'));
  assert.match(path.basename(b), /^alpha\.project\.before-look-merge-\d{8}T\d{9}(-\d+)?\.json$/);
  assert.equal(readFileSync(b, 'utf8'), '{"x":1}');
  assert.equal(readdirSync(path.join(d, '_old')).length, 1);
});


// D454 review: a host refusal midway through the merge never leaves the file behind the host
function raw(port, { method = 'GET', url = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const h = { host: `127.0.0.1:${port}`, ...headers };
    if (body !== undefined) h['content-length'] = Buffer.byteLength(body);
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => { const s = Buffer.concat(chunks).toString('utf8'); let b = null; try { b = JSON.parse(s); } catch { b = s; } resolve({ status: res.statusCode, body: b }); });
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('server: scenes.mergeLooks saves the merged project and says what is left when the host refuses a scene removal', async () => {
  const dir = tmp();
  const file = path.join(dir, 'p.project.json');
  const { doc } = withCopies();
  saveProject(file, doc);
  const calls = [];
  const host = { describe: () => ({ kind: 'host', available: true }), call: async (m, p) => {
    if (m === 'host.status') return { live: false };
    if (m === 'outputs.status') return {};
    calls.push(m);
    if (m === 'scenes.remove' && calls.filter((c) => c === 'scenes.remove').length === 1) throw new Error('host says no');
    return {};
  } };
  const KEY = 'k'.repeat(48);
  const UI = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), 'ui');
  const core = { describe: () => ({ available: false }), call: async () => { throw new Error('x'); } };
  const srv = createStudioServer({ uiRoot: UI, core, host, launchKey: KEY, flags: createFlags({ dataDir: dir }), projectSync: createProjectSync({ file }), limits: { statusPollMs: 50 } });
  const { port } = await srv.listen();
  try {
    const cookie = await new Promise((resolve) => http.get({ host: '127.0.0.1', port, path: `/login?k=${KEY}` }, (res) => { res.resume(); resolve(res.headers['set-cookie'][0].split(';')[0]); }));
    const csrf = (await raw(port, { url: '/ui/api/session', headers: { cookie } })).body.csrf;
    const hdr = { cookie, origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json', 'x-ujwalam-csrf': csrf };
    const r = await raw(port, { method: 'POST', url: '/ui/api/project/structure', body: JSON.stringify({ op: 'scenes.mergeLooks' }), headers: hdr });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(calls.filter((c) => c === 'scenes.remove').length, 2, 'every removal is tried');
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).scenes.length, 1, 'the merged project is saved');
    assert.match(r.body.note, /^Merged and saved, but the studio engine did not remove 1 look copy yet; restart Ujwalam to finish\. Backup: p\.project\.before-look-merge-\d{8}T\d{9}(-\d+)?\.json in projects\/_old\.$/);
    assert.ok(existsSync(path.join(dir, '_old', r.body.backup)));
  } finally { await srv.close(); }
});