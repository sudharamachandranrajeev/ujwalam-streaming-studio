// SPDX-License-Identifier: GPL-3.0-or-later
// Settings > Show > Gameplay rotation in the QML studio (D519): the on/off switch with its visible text, ON by default;
// "Add gameplay scenes" adds the five scenes next to the user's own with one click and a second click adds nothing;
// the range, ticks, fixed timers and action rules save on their own click (ui/api/auto-scenes/rotation).
// Headless probe (UJWALAM_HEADLESS=1, offscreen, never on a screen) against a real UI server and the fake host.
// Skipped when the shell is not built.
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
const NAMES = ['Rotation: Full game', 'Rotation: Face focus', 'Rotation: Camera big', 'Rotation: Picture in picture', 'Rotation: Cinematic'];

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
const withPack = () => { const base = project(); return planScenePack(base, buildPack(listPacks().find((x) => x.id === 'gameplay-rotation'), base)).project; };

describe('QML studio Settings > Show, Gameplay rotation (headless probe)', { skip }, () => {
  const dirs = [];
  after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
  async function probe({ actions = [], ms = Math.max(9000, 4000 + actions.length * 800), doc = project() } = {}) {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'ujw-qml-rot-')); dirs.push(dataDir);
    const flags = createFlags({ dataDir });
    const file = path.join(dataDir, 'p.project.json');
    const assetsDir = path.join(dataDir, 'assets'); mkdirSync(assetsDir);
    saveProject(file, doc);
    const fake = createFakeHost({ outputsReady: true });
    const calls = [];
    const host = { describe: () => fake.describe(), call: (m, p) => { if (!['host.status', 'outputs.status'].includes(m)) calls.push([m, p]); return fake.call(m, p); } };
    const core = { describe: () => ({ available: false }), call: async () => null, confirm: async () => null };
    const key = 'r'.repeat(40);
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
      let saved = null;
      try { saved = JSON.parse(readFileSync(path.join(dataDir, 'auto-scenes.json'), 'utf8')); } catch { saved = null; }
      return { p, s: p.state, sh: p.state.settings?.showPage, doc0: doc, doc: () => JSON.parse(readFileSync(file, 'utf8')), calls, saved, flags };
    } finally { await srv.close(); }
  }
  const node = (p, name) => p.tree.find((n) => n.name === name);
  const done = (p) => Object.fromEntries(p.actions.map((a) => [a.action, a.done]));
  const WAIT = ['settings-page:Show'];
  const open = ['settings-open', 'settings-page:Show', ...WAIT];

  test('the switch shows its text and is ON; one click adds the five gameplay scenes, the user\'s scenes unchanged; a second click adds nothing', async () => {
    const r = await probe({ actions: [...open, ...WAIT, 'settings-rot-add-scenes', ...WAIT, ...WAIT, ...WAIT, ...WAIT, 'settings-rot-add-scenes', ...WAIT, ...WAIT, ...WAIT], ms: 18000 });
    const sw = node(r.p, 'feature:auto-scenes-rotation');
    assert.ok(sw?.visible, 'the switch is on the page');
    assert.equal(sw.text, 'Switch between gameplay scenes during a match');
    assert.equal(sw.checked, true, 'ON by default');
    const d = r.p.actions.filter((a) => a.action === 'settings-rot-add-scenes').map((a) => a.done);
    assert.deepEqual(d, [true, true], JSON.stringify(r.p.actions));
    const saved = r.doc();
    const added = saved.scenes.filter((s) => s.origin?.importer === 'scene-pack');
    assert.deepEqual(added.map((s) => s.name), NAMES, 'five, not ten');
    for (const s of r.doc0.scenes) assert.deepEqual(saved.scenes.find((x) => x.id === s.id), JSON.parse(JSON.stringify(s)), 'the user\'s scenes unchanged');
    assert.deepEqual(saved.devices, JSON.parse(JSON.stringify(r.doc0.devices)));
    assert.equal(validateProject(saved).ok, true);
    assert.equal(r.sh.info, 'Nothing was added: your gameplay scenes are in this project already.');
    assert.equal(r.sh.present, true);
    const btn = node(r.p, 'rotationAddScenes');
    assert.equal(btn.text, 'Gameplay scenes added');
    assert.equal(btn.enabled, false);
    assert.deepEqual(r.sh.rot.scenes.filter((s) => s.on).map((s) => s.name), NAMES, 'the added scenes are ticked');
    const words = r.p.tree.filter((x) => /^(rotation|feature:auto-scenes-rotation)/.test(x.name) && typeof x.text === 'string').map((x) => x.text).join('\n');
    assert.doesNotMatch(words, /\bD\d{2,}\b|[\\/][\w.-]+\.(json|mjs|cpp|md)\b/, 'no decision numbers or file paths in the words');
  });

  test('range, ticks, a fixed timer and the action rules save on their own click', async () => {
    const doc = withPack();
    const rot = doc.scenes.filter((s) => s.origin?.importer === 'scene-pack');
    const r = await probe({ doc, ms: 16000, actions: [...open, ...WAIT,
      'settings-rot-range:40:90', ...WAIT, `settings-rot-tick:${rot[3].id}:off`, ...WAIT, 'settings-rot-timer-add', ...WAIT, ...WAIT,
      'settings-rot-timer:0:forSec:15', ...WAIT, 'settings-rot-action:death:off', ...WAIT, 'settings-rot-action-hold:win:9', ...WAIT, 'settings-rot-range:90:40', ...WAIT, ...WAIT] });
    const d = done(r.p);
    for (const a of ['settings-rot-range:40:90', `settings-rot-tick:${rot[3].id}:off`, 'settings-rot-timer-add', 'settings-rot-timer:0:forSec:15', 'settings-rot-action:death:off', 'settings-rot-action-hold:win:9']) assert.equal(d[a], true, a);
    assert.deepEqual(r.saved.rotation, { minSec: 40, maxSec: 90 }, 'a shortest time over the longest is refused');
    const per = Object.values(r.saved.projects)[0].rotation;
    assert.deepEqual(per.scenes, rot.filter((_, i) => i !== 3).map((s) => s.id));
    assert.equal(per.timers.length, 1);
    assert.equal(per.timers[0].forSec, 15);
    assert.deepEqual(per.actions, { death: { on: false }, win: { holdSec: 9 } });
    assert.match(r.sh.info, /shortest time must not be longer/);
    assert.equal(node(r.p, `rotationTick:${rot[3].id}`).checked, false);
    assert.ok(node(r.p, 'rotationTimerRemove:0')?.visible);
    assert.equal(r.flags.isOn('auto-scenes-rotation'), true);
  });
});
