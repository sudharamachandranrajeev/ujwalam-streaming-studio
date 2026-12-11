// SPDX-License-Identifier: GPL-3.0-or-later
// Settings > Scenes in the QML studio (MV1, D515): the "Move layers between scenes" switch with its visible text, ON by
// default; the state line says Move runs, or why not (plugin missing, failed); the Move settings (from the host's own
// list) save on their own click and a value outside the plugin's range is refused; Save stores the switch.
// Headless probe (UJWALAM_HEADLESS=1, offscreen, never on a screen) against a real UI server and the fake host.
// Skipped when the shell is not built.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createFakeBots, createFakeHost } from '../services/studio-ui/backends.mjs';
import { createFlags } from '../services/flags/index.mjs';
import { createStudioServer } from '../services/studio-ui/server.mjs';
import { MOVE_LAYERS_FILE, MOVE_WHY } from '../services/studio-ui/move-layers.mjs';
import { createProjectSync } from '../services/studio-ui/project-sync.mjs';
import { createProject, saveProject } from '../services/project/index.mjs';
import { EXE, qtDir } from '../app/studio/tools/build.mjs';

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui');
const PACKAGED = process.env.UJWALAM_STUDIO_TEST_EXE ? path.resolve(process.env.UJWALAM_STUDIO_TEST_EXE) : null;
const SHELL_EXE = PACKAGED ?? EXE;
const QT = PACKAGED ? null : qtDir();
const skip = !existsSync(SHELL_EXE) || (!PACKAGED && !QT) ? 'studio shell not built (npm run build:studio)' : false;

// the host's answer as measured with Move 3.2.2 (host-move-d512.test.mjs MV1 SETTINGS), shortened
const SETTINGS = [
  { field: 'moveEasing', key: 'easing_match', label: 'Easing', kind: 'choice', choices: [{ id: 'none', label: 'No easing' }, { id: 'in', label: 'Ease in' }, { id: 'out', label: 'Ease out' }, { id: 'inOut', label: 'Ease in and out' }], default: 'inOut' },
  { field: 'moveFunction', key: 'easing_function_match', label: 'Easing Function', kind: 'choice', choices: [{ id: 'quadratic', label: 'Quadratic' }, { id: 'cubic', label: 'Cubic' }], default: 'cubic' },
  { field: 'curve', key: 'curve_match', label: 'Curve', kind: 'number', min: -2, max: 2, step: 0.01, default: 0 },
  { field: 'zoom', key: ['zoom_in', 'zoom_out'], label: 'Zoom', kind: 'number', min: 0, max: 200, step: 1, default: 0 },
];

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

describe('QML studio Settings > Scenes, Move layers between scenes (headless probe)', { skip }, () => {
  const dirs = [];
  after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
  // move: the transitions.types move entry the host gives (null: none listed)
  // flagOff: the switch is stored off before the window opens
  async function probe({ actions = [], ms = Math.max(9000, 4000 + actions.length * 700), move = { type: 'move', fields: ['durationMs'], settings: SETTINGS, available: true }, flagOff = false } = {}) {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'ujw-qml-mv-')); dirs.push(dataDir);
    const flags = createFlags({ dataDir });
    if (flagOff) flags.set('move-layers', false);
    const file = path.join(dataDir, 'p.project.json');
    saveProject(file, createProject({ name: 'T', fps: 30 }));
    const fake = createFakeHost({ outputsReady: true });
    const host = {
      describe: () => fake.describe(),
      call: async (m, p) => {
        const r = await fake.call(m, p);
        return m === 'transitions.types' && move ? { ...r, types: [...r.types, move] } : r;
      },
    };
    const core = { describe: () => ({ available: false }), call: async () => null, confirm: async () => null };
    const key = 't'.repeat(40);
    const srv = createStudioServer({ uiRoot: UI, core, host, launchKey: key, dataDir, flags, bots: createFakeBots(), projectSync: createProjectSync({ file }),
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
      try { saved = JSON.parse(readFileSync(path.join(dataDir, MOVE_LAYERS_FILE), 'utf8')); } catch { saved = null; }
      return { p, s: p.state, sp: p.state.settings?.scenesPage, flags, saved };
    } finally { await srv.close(); }
  }
  const node = (p, name) => p.tree.find((n) => n.name === name);
  const done = (p) => Object.fromEntries(p.actions.map((a) => [a.action, a.done]));
  const open = ['settings-open', 'settings-page:Scenes'];
  const WAIT = ['settings-page:Scenes'];

  test('the switch shows its text and is ON; Move runs; the settings save on their own click; out of range is refused', async () => {
    const r = await probe({ actions: [...open, ...WAIT, 'settings-move-ms:1500', ...WAIT, 'settings-move-easing:none', ...WAIT, 'settings-move-zoom:250', 'settings-move-easing:wobble', 'settings-move-zoom:40', ...WAIT, ...WAIT], ms: 14000 });
    const sw = node(r.p, 'feature:move-layers');
    assert.ok(sw?.visible, 'the switch is on the page');
    assert.equal(sw.text, 'Move layers between scenes', 'visible text says what it does');
    assert.equal(sw.checked, true, 'ON by default');
    assert.deepEqual([r.sp.loaded, r.sp.available, r.sp.on], [true, true, true]);
    assert.match(node(r.p, 'moveLayersState').text, /^Running: when you switch scenes/);
    assert.ok(node(r.p, 'moveLayersSettings')?.visible, 'the Move settings show');
    const d = done(r.p);
    assert.deepEqual([d['settings-move-ms:1500'], d['settings-move-easing:none'], d['settings-move-zoom:250'], d['settings-move-easing:wobble'], d['settings-move-zoom:40']], [true, true, false, false, true]);
    assert.deepEqual(r.saved && { durationMs: r.saved.durationMs, moveEasing: r.saved.moveEasing, zoom: r.saved.zoom }, { durationMs: 1500, moveEasing: 'none', zoom: 40 });
    assert.deepEqual([r.sp.durationMs, r.sp.values], [1500, { moveEasing: 'none', zoom: 40 }]);
    assert.equal(r.s.settings.dirty, false, 'the Move settings are no draft: nothing to ask about on close');
    const words = r.p.tree.filter((x) => /^(moveLayers|feature:move-layers|settings(Title|Lead):Scenes)/.test(x.name) && typeof x.text === 'string').map((x) => x.text).join('\n');
    assert.doesNotMatch(words, /\bD\d{2,}\b|[\\/][\w.-]+\.(json|mjs|cpp|md)\b/, 'no decision numbers or file paths in the words');
  });

  test('switch off and Save: stored; the state line shows the applied state, never the unsaved switch', async () => {
    const r = await probe({ actions: [...open, ...WAIT, 'settings-flag:move-layers:off', ...WAIT, 'settings-save'], ms: 11000 });
    assert.equal(done(r.p)['settings-flag:move-layers:off'], true);
    assert.equal(r.flags.isOn('move-layers'), false, 'Save stored the switch');
    // switched off but not saved: Move still runs, and the line says Save applies the change (MV1 review)
    const o = await probe({ actions: [...open, ...WAIT, 'settings-flag:move-layers:off', ...WAIT] });
    assert.deepEqual([o.sp.on, o.sp.applied], [false, true]);
    assert.match(node(o.p, 'moveLayersState').text, /^Running: .* Click Save to switch Move off\.$/);
    // stored off: the line says the scene transition runs
    const f = await probe({ flagOff: true, actions: [...open, ...WAIT, ...WAIT] });
    assert.deepEqual([f.sp.on, f.sp.applied], [false, false]);
    assert.match(node(f.p, 'moveLayersState').text, /^Off: your scene transition runs\. Switch it on and click Save to use Move\.$/);
  });

  for (const [why, move] of [['missing', null], ['failed', { type: 'move', fields: ['durationMs'], available: false, why: 'failed' }], ['broken', { type: 'move', fields: ['durationMs'], available: false, why: 'broken' }]]) {
    test(`plugin ${why}: the page says why in plain words, hides the Move settings and refuses them`, async () => {
      const r = await probe({ move, actions: [...open, ...WAIT, 'settings-move-ms:1500', ...WAIT] });
      assert.deepEqual([r.sp.loaded, r.sp.available, r.sp.why], [true, false, why]);
      assert.equal(node(r.p, 'moveLayersState').text, MOVE_WHY[why]);
      assert.equal(node(r.p, 'moveLayersSettings').visible, false);
      assert.equal(done(r.p)['settings-move-ms:1500'], false);
      assert.equal(r.saved, null, 'nothing saved');
      assert.ok(node(r.p, 'feature:move-layers')?.visible, 'the switch stays (it takes effect once the plugin runs)');
    });
  }
});
