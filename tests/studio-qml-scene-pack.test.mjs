// SPDX-License-Identifier: GPL-3.0-or-later
// MV2 (D516): "Add Move scenes" in Add scene > "From a scenario..." (ScenarioWindow.qml footer). One click adds the six
// Move showcase scenes as NEW scenes (host first), the user's own scenes stay as they are, the button turns off once the
// scenes are there, and without the Move plugin (the fake host does not list it) the window says to download it for the
// glide. Off while live. Headless probe (UJWALAM_HEADLESS=1, never on a screen) against a real UI server and the fake
// host. Skipped when the shell is not built.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createFakeBots, createFakeHost } from '../services/studio-ui/backends.mjs';
import { createFlags } from '../services/flags/index.mjs';
import { createStudioServer } from '../services/studio-ui/server.mjs';
import { createProjectSync } from '../services/studio-ui/project-sync.mjs';
import { createProject, saveProject, validateProject } from '../services/project/index.mjs';
import { planScenePack } from '../services/project/scene-package.mjs';
import { loadScenePreset, mergeCanvasScenes } from '../services/project/scene-preset.mjs';
import { buildPack, listPacks } from '../services/scene-builder/scenarios.mjs';
import { EXE, qtDir } from '../app/studio/tools/build.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UI = path.join(REPO, 'ui');
const rd = (rel) => JSON.parse(readFileSync(path.join(REPO, rel), 'utf8'));
const PACKAGED = process.env.UJWALAM_STUDIO_TEST_EXE ? path.resolve(process.env.UJWALAM_STUDIO_TEST_EXE) : null;
const SHELL_EXE = PACKAGED ?? EXE;
const QT = PACKAGED ? null : qtDir();
const skip = !existsSync(SHELL_EXE) || (!PACKAGED && !QT) ? 'studio shell not built (npm run build:studio)' : false;
const NAMES = ['Move: Gameplay', 'Move: Face focus', 'Move: Split duo', 'Move: Highlight', 'Move: Lobby grid', 'Move: Cinematic'];

function runShell(env) {
  return new Promise((resolve) => {
    const child = spawn(SHELL_EXE, [], {
      windowsHide: true,
      env: { ...process.env, ...(QT ? { PATH: `${path.join(QT, 'bin')}${path.delimiter}${process.env.PATH}` } : {}), UJWALAM_HEADLESS: '1', ...env },
    });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const t = setTimeout(() => child.kill(), 40_000);
    child.on('close', (code) => { clearTimeout(t); resolve({ code, out, err }); });
  });
}

/** Capture card + camera, Default H + V in one scene (as tests/studio-qml-scenarios.test.mjs). */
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
  return out;
}

describe('QML studio: Add Move scenes (headless probe)', { skip }, () => {
  const dirs = [];
  after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
  async function probe({ actions = [], ms = Math.max(9000, 4000 + actions.length * 900), live = false, doc = project() } = {}) {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'ujw-qml-pack-')); dirs.push(dataDir);
    const flags = createFlags({ dataDir });
    const file = path.join(dataDir, 'p.project.json');
    const assetsDir = path.join(dataDir, 'assets'); mkdirSync(assetsDir);
    saveProject(file, doc);
    const fake = createFakeHost({ outputsReady: true });
    if (live) await fake.call('stream.start', {});
    const calls = [];
    const host = { describe: () => fake.describe(), call: (m, p) => { if (!['host.status', 'outputs.status'].includes(m)) calls.push([m, p]); return fake.call(m, p); } };
    const core = { describe: () => ({ available: false }), call: async () => null, confirm: async () => null };
    const key = 's'.repeat(40);
    const srv = createStudioServer({ uiRoot: UI, core, host, launchKey: key, dataDir, flags, bots: createFakeBots(), projectSync: createProjectSync({ file }), assetsDir,
      limits: { statusPollMs: 50 }, tcpAnswers: async () => false, botConfig: () => ({}) });
    const { port } = await srv.listen();
    try {
      const r = await runShell({ UJWALAM_UI_URL: `http://127.0.0.1:${port}/`, UJWALAM_UI_LAUNCH_KEY: key, UJWALAM_STUDIO_PROBE_MS: String(ms),
        UJWALAM_STUDIO_PROBE_ACTIONS: actions.join(',') });
      assert.equal(r.code, 0, r.err);
      const m = /^studio probe: (.+)$/m.exec(r.out);
      assert.ok(m, `no probe line: ${r.out} ${r.err}`);
      assert.doesNotMatch(r.err, /\.qml:\d+.*(Error|TypeError|ReferenceError|Unable to assign|binding loop)/i, 'no QML errors');
      const p = JSON.parse(m[1]);
      return { p, s: p.state, sc: p.state.scenarios, doc0: doc, doc: () => JSON.parse(readFileSync(file, 'utf8')), calls };
    } finally { await srv.close(); }
  }
  const done = (p) => Object.fromEntries(p.actions.map((a) => [a.action, a.done]));
  const WAIT = ['scn-wait'];
  const open = ['scn-open', ...WAIT, ...WAIT];

  test('the button shows with visible text; one click adds the six Move scenes host first, other scenes unchanged, then turns off; without Move it says to download it', async () => {
    const seen = await probe({ actions: open });
    assert.equal(seen.sc.moveVisible, true);
    assert.equal(seen.sc.moveText, 'Add Move scenes');
    assert.equal(seen.sc.canAddMove, true);
    assert.ok(seen.sc.packs.includes('move-showcase'));
    assert.deepEqual(seen.doc(), JSON.parse(JSON.stringify(seen.doc0)), 'opening writes nothing');

    const r = await probe({ actions: [...open, 'scn-add-move', ...WAIT, ...WAIT, ...WAIT], ms: 16000 });
    assert.equal(done(r.p)['scn-add-move'], true, JSON.stringify(r.p.actions));
    const saved = r.doc();
    const added = saved.scenes.filter((s) => s.origin?.importer === 'scene-pack');
    assert.deepEqual(added.map((s) => s.name), NAMES);
    for (const s of r.doc0.scenes) assert.deepEqual(saved.scenes.find((x) => x.id === s.id), JSON.parse(JSON.stringify(s)), 'other scenes unchanged');
    assert.deepEqual(saved.devices, JSON.parse(JSON.stringify(r.doc0.devices)));
    assert.equal(validateProject(saved).ok, true);
    const creates = r.calls.filter(([m]) => m === 'scenes.create');
    assert.deepEqual(creates.map(([, p]) => p.scene.id), added.flatMap((s) => [s.id, s.id]));
    assert.equal(r.sc.info, 'Added 6 Move scenes.');
    assert.match(r.sc.words[0], /^Added 6 new scenes: Move: Gameplay, /);
    assert.ok(r.sc.words.some((w) => /download the Move plugin: Settings > Transitions > Move plugin > Download/.test(w)), JSON.stringify(r.sc.words));
    assert.match(r.s.note, /^Move scenes added: 6 new scenes\. Download the Move plugin in Settings > Transitions for the glide\./);
    assert.equal(r.sc.movePresent, true);
    assert.equal(r.sc.canAddMove, false, 'a second set needs the first deleted');
    assert.equal(r.sc.moveText, 'Add Move scenes', 'the text stays (no layout jump)');
    for (const n of NAMES) assert.ok(r.s.scenes.includes(n), JSON.stringify(r.s.scenes));
  });

  test('the Move scenes are there already: the button is off and a click adds nothing', async () => {
    const base = project();
    const doc = planScenePack(base, buildPack(listPacks().find((x) => x.id === 'move-showcase'), base)).project;
    const r = await probe({ actions: [...open, 'scn-add-move', ...WAIT], doc });
    assert.equal(r.sc.movePresent, true);
    assert.equal(r.sc.canAddMove, false);
    assert.equal(done(r.p)['scn-add-move'], false);
    assert.ok(!r.calls.some(([m]) => m === 'scenes.create'));
    assert.deepEqual(r.doc(), JSON.parse(JSON.stringify(doc)));
  });

  test('live: the button is off and the window says off air only', async () => {
    const r = await probe({ actions: [...open, 'scn-add-move'], live: true });
    assert.equal(r.sc.canAddMove, false);
    assert.equal(done(r.p)['scn-add-move'], false);
    assert.ok(r.p.tree.find((n) => n.name === 'scenarioLiveNote')?.visible !== false);
    assert.ok(!r.calls.some(([m]) => m === 'scenes.create'));
  });
});
