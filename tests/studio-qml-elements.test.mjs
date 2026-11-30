// SPDX-License-Identifier: GPL-3.0-or-later
// The Elements box in the QML studio (D463, phase 6f E4). A real UI server and the fake host. Element types with a style
// preview per preset; Add to H / V / both on the click, with the server's "Added layer ... to scene ..." sentence shown;
// per-canvas and shown/hidden toggles; Save / Discard of edits (words, command, timing, rotation group); Remove, then
// Remove layer on its own click; Preview opens the element page with preview=1 (checked by the bridge, never opened in
// test mode). Flag off: not shown and every action refused. Headless probe (UJWALAM_HEADLESS=1, offscreen). Skipped when
// the shell is not built.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createFakeHost } from '../services/studio-ui/backends.mjs';
import { createFlags } from '../services/flags/index.mjs';
import { createStudioServer } from '../services/studio-ui/server.mjs';
import { createProjectSync } from '../services/studio-ui/project-sync.mjs';
import { createProject, loadProject, saveProject } from '../services/project/index.mjs';
import { EXE, qtDir } from '../app/studio/tools/build.mjs';

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui');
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
    const t = setTimeout(() => child.kill(), 60_000);
    child.on('close', (code) => { clearTimeout(t); resolve({ code, out, err }); });
  });
}

describe('QML studio: Elements box (headless probe)', { skip }, () => {
  const dirs = [];
  after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
  async function probe({ off = false, actions = [], ms = Math.max(8000, 3000 + actions.length * 1200) }) {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'ujw-qmlel-')); dirs.push(dataDir);
    const flags = createFlags({ dataDir });
    if (off) flags.set('elements', false);
    const file = path.join(dataDir, 'p.project.json');
    saveProject(file, createProject({ name: 'T', fps: 30 }));
    const fake = createFakeHost({ outputsReady: true });
    const calls = [];
    const host = {
      describe: () => fake.describe(),
      call: (m, p) => {
        if (m === 'overlay.status') return Promise.resolve({ staticPort: 4321, feedPort: 4322 });
        if (!['host.status', 'outputs.status'].includes(m)) calls.push([m, p]);
        return fake.call(m, p);
      },
    };
    const core = { describe: () => ({ available: false }), call: async () => null, confirm: async () => null };
    const key = 'e'.repeat(40);
    const srv = createStudioServer({ uiRoot: UI, core, host, launchKey: key, dataDir, flags, projectSync: createProjectSync({ file }),
      limits: { statusPollMs: 50 }, tcpAnswers: async () => false, botConfig: () => ({}), log: () => {} });
    const { port } = await srv.listen();
    try {
      const r = await runShell({ UJWALAM_UI_URL: `http://127.0.0.1:${port}/`, UJWALAM_UI_LAUNCH_KEY: key, UJWALAM_STUDIO_PROBE_MS: String(ms), UJWALAM_STUDIO_PROBE_ACTIONS: actions.join(',') });
      assert.equal(r.code, 0, r.err);
      const m = /^studio probe: (.+)$/m.exec(r.out);
      assert.ok(m, `no probe line: ${r.out} ${r.err}`);
      assert.doesNotMatch(r.err, /ElementsPanel\.qml:\d+/i, 'no QML errors in the Elements box');
      assert.doesNotMatch(r.err, /\.qml:\d+.*(Error|TypeError|ReferenceError|Unable to assign|binding loop)/i, 'no QML errors');
      const p = JSON.parse(m[1]);
      const instFile = path.join(dataDir, 'elements', 'instances.json');
      const inst = existsSync(instFile) ? JSON.parse(readFileSync(instFile, 'utf8')) : null;
      return { p, ep: p.state.elementsPanel, inst, calls, project: loadProject(file).project };
    } finally { await srv.close(); }
  }
  const done = (p) => p.actions.map((a) => a.done);

  test('flag off: not shown; its actions are refused', async () => {
    const r = await probe({ off: true, actions: ['elements-add:both', 'elements-preview:H'] });
    assert.equal(r.ep.shown, false);
    assert.deepEqual(done(r.p), [false, false]);
    assert.equal(r.inst, null, 'nothing written');
  });

  test('types with a style preview per preset; Add to both on the click names the layers it added; preview opens with preview=1', async () => {
    const r = await probe({ actions: ['elements-type:element-cta-pill', 'elements-style:element-cta-dark-glass', 'elements-add:both', 'elements-preview:V'] });
    assert.equal(r.ep.shown, true);
    assert.equal(r.ep.types.length, 13, JSON.stringify(r.ep.types));
    assert.equal(r.ep.previews, 4, 'four CTA styles, each with its own preview');
    assert.deepEqual(done(r.p), [true, true, true, true]);
    assert.equal(r.inst.elements.length, 1);
    assert.equal(r.inst.elements[0].preset, 'element-cta-dark-glass');
    assert.deepEqual(r.inst.elements[0].canvases, ['H', 'V']);
    const names = r.project.scenes.flatMap((s) => s.layers.map((l) => l.name));
    assert.ok(names.includes('Elements H') && names.includes('Elements V'), JSON.stringify(names));
    assert.equal(r.ep.lastPreview, 'headless', 'the bridge accepted the preview=1 URL (test mode: not opened)');
    assert.equal(r.ep.previewUrls.V, 'http://127.0.0.1:4321/overlays/ujwalam-elements/index.html?canvas=v&preview=1');
  });

  test('edits wait for Save; Discard drops them; canvas and shown toggles act on the click', async () => {
    const r = await probe({ actions: ['elements-type:element-sticker', 'elements-add:H',
      'elements-edit:0:command=!party', 'elements-edit:0:every=5', 'elements-edit:0:group=promo', 'elements-save:0',
      'elements-edit:0:text=Not kept', 'elements-discard:0',
      'elements-canvas:0:both', 'elements-enable:0:off'] });
    assert.deepEqual(done(r.p), Array(10).fill(true), JSON.stringify(r.p.actions));
    const e = r.inst.elements[0];
    assert.equal(e.overrides.command, '!party');
    assert.equal(e.overrides.showEverySec, 300);
    assert.equal(e.group, 'promo');
    assert.notEqual(e.overrides.text, 'Not kept', 'discarded');
    assert.deepEqual(e.canvases, ['H', 'V']);
    assert.equal(e.enabled, false);
    assert.equal(r.ep.elements[0].dirty, false);
  });

  test('E5 fields: goal bar, timer and lower third show their own fields; Save keeps the values', async () => {
    const r = await probe({ actions: ['elements-type:element-goal-bar', 'elements-add:H', 'elements-edit:0:goal=750', 'elements-edit:0:label=Road to 750', 'elements-save:0',
      'elements-type:element-timer', 'elements-style:element-timer-countdown-corner', 'elements-add:H', 'elements-edit:1:target=21:30', 'elements-save:1',
      'elements-type:element-lower-third', 'elements-add:H', 'elements-edit:2:title=Host name', 'elements-edit:2:subtitle=Ranked tonight', 'elements-save:2'] });
    assert.deepEqual(done(r.p), Array(15).fill(true), JSON.stringify(r.p.actions));
    const f = r.ep.elements.map((e) => e.fields);
    assert.ok(f[0].includes('goal') && f[0].includes('label'), JSON.stringify(f));
    assert.ok(f[1].includes('target') && f[1].includes('label'), JSON.stringify(f));
    assert.ok(f[2].includes('title') && f[2].includes('subtitle'), JSON.stringify(f));
    const o = r.inst.elements.map((e) => e.overrides);
    assert.deepEqual([o[0].goal, o[0].label, o[1].target, o[2].title, o[2].subtitle], [750, 'Road to 750', '21:30', 'Host name', 'Ranked tonight']);
  });
  test('Remove keeps the empty layer and offers Remove layer; that click removes it and says so', async () => {
    const r = await probe({ actions: ['elements-type:element-text-label', 'elements-add:H', 'elements-remove:0', 'elements-removelayer'] });
    assert.deepEqual(done(r.p), [true, true, true, true], JSON.stringify(r.p.actions));
    assert.equal(r.inst.elements.length, 0);
    const names = r.project.scenes.flatMap((s) => s.layers.map((l) => l.name));
    assert.ok(!names.includes('Elements H'), JSON.stringify(names));
    assert.match(r.ep.note, /^Removed layer Elements H from scene .+\.$/);
    assert.equal(r.ep.removeLayerOffered, false);
  });
});
