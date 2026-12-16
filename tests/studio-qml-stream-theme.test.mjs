// SPDX-License-Identifier: GPL-3.0-or-later
// Settings > Show > STREAM THEME in the QML studio (D523): the three switches with their visible text, ON by default;
// the theme picker lists the themes from ui/api/theme; Keep this theme and Shuffle now are there; the current-theme
// line reads in plain words. Off air the Just chatting button stays hidden.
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
import { createProject, saveProject } from '../services/project/index.mjs';
import { loadScenePreset } from '../services/project/scene-preset.mjs';
import { EXE, qtDir } from '../app/studio/tools/build.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UI = path.join(REPO, 'ui');
const rd = (rel) => JSON.parse(readFileSync(path.join(REPO, rel), 'utf8'));
const PACKAGED = process.env.UJWALAM_STUDIO_TEST_EXE ? path.resolve(process.env.UJWALAM_STUDIO_TEST_EXE) : null;
const SHELL_EXE = PACKAGED ?? EXE;
const QT = PACKAGED ? null : qtDir();
const skip = !existsSync(SHELL_EXE) || (!PACKAGED && !QT) ? 'studio shell not built (npm run build:studio)' : false;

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
  const h = loadScenePreset(p, rd('registry/presets/scene-default-h.json'), { profile, roles: { 'game-capture': 'dev-cap' } });
  const out = h.project;
  out.scenes = out.scenes.filter((s) => s.layers.length);
  out.activeScene = out.scenes[0].id;
  return out;
}

describe('QML studio Settings > Show, Stream theme (headless probe)', { skip }, () => {
  const dirs = [];
  after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

  test('the card, its three switches ON by default, the picker with every theme, Keep this theme, Shuffle now', async () => {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'ujw-qml-theme-')); dirs.push(dataDir);
    const flags = createFlags({ dataDir });
    const file = path.join(dataDir, 'p.project.json');
    const assetsDir = path.join(dataDir, 'assets'); mkdirSync(assetsDir);
    saveProject(file, project());
    const fake = createFakeHost({ outputsReady: true });
    const host = { describe: () => fake.describe(), call: (m, p) => fake.call(m, p) };
    const core = { describe: () => ({ available: false }), call: async () => null, confirm: async () => null };
    const key = 't'.repeat(40);
    const srv = createStudioServer({ uiRoot: UI, core, host, launchKey: key, dataDir, flags, bots: createFakeBots(), projectSync: createProjectSync({ file }), assetsDir,
      limits: { statusPollMs: 50 }, tcpAnswers: async () => false, botConfig: () => ({}) });
    const { port } = await srv.listen();
    let r;
    try {
      r = await runShell({ UJWALAM_UI_URL: `http://127.0.0.1:${port}/`, UJWALAM_UI_LAUNCH_KEY: key, UJWALAM_STUDIO_PROBE_MS: '10000',
        UJWALAM_STUDIO_PROBE_ACTIONS: ['settings-open', 'settings-page:Show', 'settings-page:Show', 'settings-page:Show'].join(',') });
    } finally { await srv.close(); }
    assert.equal(r.code, 0, r.err);
    const m = /^studio probe: (.+)$/m.exec(r.out);
    assert.ok(m, `no probe line: ${r.out} ${r.err}`);
    assert.doesNotMatch(r.err, /\.qml:\d+.*(Error|TypeError|ReferenceError|Unable to assign|binding loop)/i, 'no QML errors');
    const p = JSON.parse(m[1]);
    const node = (name) => p.tree.find((n) => n.name === name);

    assert.ok(node('streamThemeCard')?.visible, 'the card is on the Show page');
    for (const [fid, text] of [['theme-auto', 'Change the theme by itself while live'], ['theme-pack-solar-obsidian', 'Solar Obsidian theme'], ['theme-pack-geiger-bunker', 'Geiger Bunker theme']]) {
      const sw = node(`feature:${fid}`);
      assert.ok(sw?.visible, `${fid} switch is on the page`);
      assert.equal(sw.text, text);
      assert.equal(sw.checked, true, `${fid} ON by default`);
    }
    const pick = node('streamThemePick');
    assert.ok(pick?.visible);
    assert.equal(pick.enabled, true, 'the theme list loaded');
    assert.equal(pick.text, "Each overlay's own look", 'nothing picked yet');
    assert.equal(node('streamThemeLock').text, 'Keep this theme: off');
    assert.equal(node('streamThemeShuffle').text, 'Shuffle now');
    assert.equal(node('streamThemeState').text, "Now: each overlay's own look.");
    const jc = node('justChattingBtn');
    assert.ok(!jc || jc.visible === false, 'off air: no Just chatting button');
    const words = p.tree.filter((x) => /^(streamTheme|feature:theme-)/.test(x.name) && typeof x.text === 'string').map((x) => x.text).join('\n');
    assert.doesNotMatch(words, /\bD\d{2,}\b|[\\/][\w.-]+\.(json|mjs|cpp|md)\b/, 'no decision numbers or file paths in the words');
  });

  test('a colour swatch per theme; Preview V opens the info panel in that theme through the bridge (headless: checked, never opened); the stream theme stays', async () => {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'ujw-qml-theme-')); dirs.push(dataDir);
    const flags = createFlags({ dataDir });
    const file = path.join(dataDir, 'p.project.json');
    const assetsDir = path.join(dataDir, 'assets'); mkdirSync(assetsDir);
    saveProject(file, project());
    const fake = createFakeHost({ outputsReady: true });
    const host = { describe: () => fake.describe(), call: (m, p) => fake.call(m, p) };
    const core = { describe: () => ({ available: false }), call: async () => null, confirm: async () => null };
    const key = 't'.repeat(40);
    const srv = createStudioServer({ uiRoot: UI, core, host, launchKey: key, dataDir, flags, bots: createFakeBots(), projectSync: createProjectSync({ file }), assetsDir,
      limits: { statusPollMs: 50 }, tcpAnswers: async () => false, botConfig: () => ({}), overlayPreview: { ports: async () => ({ staticPort: 4455 }) } });
    const { port } = await srv.listen();
    let r;
    try {
      r = await runShell({ UJWALAM_UI_URL: `http://127.0.0.1:${port}/`, UJWALAM_UI_LAUNCH_KEY: key, UJWALAM_STUDIO_PROBE_MS: '10000',
        UJWALAM_STUDIO_PROBE_ACTIONS: ['settings-open', 'settings-page:Show', 'settings-page:Show', 'click:streamThemePreviewV:solar-obsidian', 'settings-page:Show'].join(',') });
    } finally { await srv.close(); }
    assert.equal(r.code, 0, r.err);
    const m = /^studio probe: (.+)$/m.exec(r.out);
    assert.ok(m, `no probe line: ${r.out} ${r.err}`);
    assert.doesNotMatch(r.err, /\.qml:\d+.*(Error|TypeError|ReferenceError|Unable to assign|binding loop)/i, 'no QML errors');
    const p = JSON.parse(m[1]);
    const node = (name) => p.tree.find((n) => n.name === name);
    for (const id of ['solar-obsidian', 'geiger-bunker']) {
      assert.ok(node(`streamThemeSwatch:${id}`)?.visible, `${id} swatch`);
      assert.ok(node(`streamThemePreviewH:${id}`)?.visible, `${id} Preview H`);
    }
    assert.deepEqual(p.actions.find((a) => a.action === 'click:streamThemePreviewV:solar-obsidian')?.done, true);
    assert.match(node('streamThemeInfo').text, /opened in your browser \(not on air\)\. The stream theme did not change\./);
    assert.equal(node('streamThemeState').text, "Now: each overlay's own look.", 'the preview did not change the stream theme');
  });
});
