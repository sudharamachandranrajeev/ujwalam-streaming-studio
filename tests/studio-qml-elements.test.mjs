// SPDX-License-Identifier: GPL-3.0-or-later
// The Elements box in the QML studio (D463, phase 6f E4). A real UI server and the fake host. Element types with a style
// preview per preset; Add to H / V / both on the click, with the server's "Added layer ... to scene ..." sentence shown;
// per-canvas and shown/hidden toggles; Save / Discard of edits (words, command, timing, rotation group); Remove, then
// Remove layer on its own click; Preview opens the element page with preview=1 (checked by the bridge, never opened in
// test mode). Flag off: not shown and every action refused. Headless probe (UJWALAM_HEADLESS=1, offscreen). Skipped when
// the shell is not built.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  async function probe({ off = false, actions = [], ms = Math.max(8000, 3000 + actions.length * 1200), hostStatus = null, hostCall = null, hostDescribe = null, instances = null } = {}) {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'ujw-qmlel-')); dirs.push(dataDir);
    if (instances) {
      mkdirSync(path.join(dataDir, 'elements'), { recursive: true });
      writeFileSync(path.join(dataDir, 'elements', 'instances.json'), JSON.stringify(instances));
    }
    const flags = createFlags({ dataDir });
    if (off) flags.set('elements', false);
    const file = path.join(dataDir, 'p.project.json');
    saveProject(file, createProject({ name: 'T', fps: 30 }));
    const fake = createFakeHost({ outputsReady: true });
    const calls = [];
    const host = {
      describe: () => (hostDescribe ? hostDescribe() : fake.describe()),
      call: async (m, p) => {
        if (m === 'overlay.status') return { staticPort: 4321, feedPort: 4322 };
        if (!['host.status', 'outputs.status'].includes(m)) calls.push([m, p]);
        if (m === 'host.status' && hostStatus) return { ...(await fake.call(m, p)), ...hostStatus() };
        const own = hostCall ? await hostCall(m, p) : undefined;
        if (own !== undefined) return own;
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
    assert.equal(r.ep.previews, 6, 'six CTA styles (four plus the two theme-pack looks, D523), each with its own preview');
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

  test('Phase 1 & 2: loadLayers refreshes after add, cadence shown, live-counters notice + enable, and placement X/Y/Anchor/Scale save', async () => {
    const r = await probe({
      actions: [
        'elements-type:element-cta-pill', 'elements-add:both',
        'elements-open:0',
        'elements-edit:0:hX=25', 'elements-edit:0:hY=80', 'elements-edit:0:hAnchor=bl', 'elements-edit:0:hScale=150',
        'elements-edit:0:vX=40', 'elements-edit:0:vY=60', 'elements-edit:0:vAnchor=c', 'elements-edit:0:vScale=75',
        'elements-save:0',
        'elements-type:element-counter-row',
        'elements-enable-counters',
      ],
    });
    assert.deepEqual(done(r.p), Array(14).fill(true), JSON.stringify(r.p.actions));
    // layers.list was called after layers.addFromProject so LayersPanel refreshes immediately
    const addIdx = r.calls.findIndex((c) => c[0] === 'layers.addFromProject');
    const listAfterAdd = r.calls.slice(addIdx + 1).some((c) => c[0] === 'layers.list');
    assert.ok(addIdx >= 0 && listAfterAdd, 'loadLayers called after add');
    // Schedule cadence shown on timed element
    assert.equal(r.ep.elements[0].cadence, 'Shows every 10 min');
    // Open Edit drawer stayed open across polls
    assert.equal(r.ep.editing, r.inst.elements[0].id);
    // Placement X/Y/Anchor/Scale saved to instances.json
    assert.deepEqual(r.inst.elements[0].placements.H, { x: 0.25, y: 0.8, anchor: 'bl', scale: 1.5 });
    assert.deepEqual(r.inst.elements[0].placements.V, { x: 0.4, y: 0.6, anchor: 'c', scale: 0.75 });
    // Live counters turned on -> notice hidden
    assert.equal(r.ep.countersNotice, false);
    assert.equal(r.ep.adding, false);
  });

  test('Element Edit Mode in QML: Edit opens preview.setElementBoxes, preview drag updates live, Ctrl+Z undoes placement', async () => {
    const r = await probe({
      hostStatus: () => ({ previewEditing: true, previewSelection: { seq: 0, seqs: { H: 0, V: 0 }, dragging: { H: false, V: false }, H: null, V: null } }),
      actions: [
        'elements-type:element-cta-pill', 'elements-add:H',
        'elements-open:0',
        'elements-edit:0:hX=25', 'elements-save:0',
        'key:Ctrl+Z',
      ],
    });
    assert.deepEqual(done(r.p), Array(6).fill(true), JSON.stringify(r.p.actions));
    const el = r.inst.elements[0];
    // Opening Edit activated preview.setElementBoxes on H with the element selected and pixel box set.
    const boxCall = r.calls.find(([m, p]) => m === 'preview.setElementBoxes' && p.canvas === 'H' && p.active === true && p.selected === el.id);
    assert.ok(boxCall, `expected preview.setElementBoxes for ${el.id}: ${JSON.stringify(r.calls.filter(([m]) => m === 'preview.setElementBoxes'))}`);
    assert.equal(boxCall[1].boxes.length, 1);
    assert.equal(boxCall[1].boxes[0].id, el.id);
    // Ctrl+Z reverted hX=25 back to the default H placement (x: 0.6).
    assert.equal(el.placements.H.x, 0.6, 'Ctrl+Z undid element placement edit');
    assert.equal(r.p.state.edit.undo, 0);
    assert.equal(r.p.state.edit.redo, 1);

    // Simulated preview drag event from host opens matching element, refreshes X/Y/Scale live, and enables Undo immediately.
    let addedBoxes = null;
    let editEmitted = false;
    let addedAt = 0;
    const d = await probe({
      ms: 9500,
      hostDescribe: () => ({ kind: 'host', available: true }),
      hostCall: (m, p) => {
        if (m === 'preview.setEditing' || m === 'preview.setSnap') return { enabled: p.enabled };
        if (m === 'preview.setElementBoxes' && p.active && p.boxes?.length) {
          addedBoxes = p.boxes[0];
          if (!addedAt) addedAt = Date.now();
        }
        if (m === 'preview.edits') {
          if (editEmitted && addedBoxes) {
            return {
              seq: 1, truncated: false,
              edits: [{
                seq: 1, kind: 'element', elementId: addedBoxes.id, canvas: 'H',
                placement: { x: 200, y: 120, width: 778, height: 114 },
                before: { x: addedBoxes.x, y: addedBoxes.y, width: addedBoxes.width, height: addedBoxes.height },
              }],
            };
          }
          return { seq: 0, truncated: false, edits: [] };
        }
        return undefined;
      },
      hostStatus: () => {
        if (addedBoxes && !editEmitted && Date.now() - addedAt > 900) editEmitted = true;
        return {
          previewEditing: true,
          previewEditSeq: editEmitted ? 1 : 0,
          previewSelection: { seq: 0, seqs: { H: 0, V: 0 }, dragging: { H: false, V: false }, H: null, V: null },
        };
      },
      actions: ['elements-type:element-cta-pill', 'elements-add:H', 'elements-open:0', 'elements-open:0'],
    });
    assert.ok(editEmitted, 'preview drag event emitted to QML host poller');
    const el2 = d.inst.elements[0];
    assert.ok(el2.placements.H.scale > 1.4, `preview drag scale synced to instances.json: ${el2.placements.H.scale}`);
    assert.equal(d.p.state.selectedElement, el2.id);
    assert.equal(d.ep.editing, el2.id, 'element picked on preview opened in ElementsPanel');
    assert.equal(d.p.state.edit.undo, 1, 'Undo enabled immediately after preview element drag');
  });

  test('counter Add customiser (1.0.16): the platforms, label, noun, colour, size and empty-count choice are saved as overrides', async () => {
    const r = await probe({ actions: ['elements-type:element-counter-row', 'elements-style:element-counter-glass-pills',
      'elements-addopt:twitch=off', 'elements-addopt:noun=Fans', 'elements-addopt:colour=mono', 'elements-addopt:size=44', 'elements-addopt:missing=dash',
      'elements-add:H'] });
    assert.deepEqual(done(r.p), Array(8).fill(true), JSON.stringify(r.p.actions));
    const e = r.inst.elements[0];
    assert.equal(e.preset, 'element-counter-glass-pills');
    assert.deepEqual(e.overrides, {
      items: [{ platform: 'youtube', counter: 'subscribers', label: 'YouTube', noun: 'Fans' }, { platform: 'kick', counter: 'followers', label: 'Kick', noun: 'Fans' }],
      missing: 'dash',
      style: { colourMode: 'mono', sizePx: 44 },
    }, 'the customiser choices reached instances.json');
    const add = r.calls.find(([m]) => m === 'layers.addFromProject');
    assert.ok(add, 'its Elements H layer was added');
  });

  test('Tidy: shown with its reason; one click spreads stacked counters; Ctrl+Z puts them all back; nothing overlapping: off with the reason', async () => {
    const spot = { x: 0.5, y: 0.09, anchor: 'tc', scale: 1 };
    // three counters that differ (another platform each): copies are Remove copies' job, not Tidy's (D508)
    const pf = [['twitch', 'followers'], ['youtube', 'subscribers'], ['kick', 'followers']];
    const instances = { version: 1, elements: [1, 2, 3].map((i) => ({ id: `el-0000fff${i}`, function: 'element-counter-row', preset: 'element-counter-single-ring',
      enabled: true, canvases: ['V'], placements: { V: spot }, overrides: { items: [{ platform: pf[i - 1][0], counter: pf[i - 1][1] }] } })) };
    const r = await probe({ instances, actions: ['elements-tidy'] });
    assert.deepEqual(done(r.p), [true], JSON.stringify(r.p.actions));
    const ys = r.inst.elements.map((e) => e.placements.V.y);
    assert.equal(new Set(ys).size, 3, `spread out: ${ys}`);
    assert.match(r.ep.note, /^Spread out 2 elements so none overlap\. Press Ctrl\+Z to put them back\.$/);
    assert.equal(r.ep.tidyEnabled, false, 'nothing overlaps after the click');
    assert.equal(r.ep.tidyReason, 'Nothing overlaps now, so there is nothing to tidy.');
    assert.equal(r.p.state.edit.undo, 1, 'one undo step');

    const u = await probe({ instances, actions: ['elements-tidy', 'key:Ctrl+Z'] });
    assert.deepEqual(done(u.p), [true, true], JSON.stringify(u.p.actions));
    assert.deepEqual(u.inst.elements.map((e) => e.placements.V.y), [0.09, 0.09, 0.09], 'one Ctrl+Z put every counter back');

    const shown = await probe({ instances, actions: [] });
    assert.equal(shown.ep.tidyEnabled, true);
    assert.deepEqual(shown.ep.overlaps, { H: 0, V: 3 });
    assert.equal(shown.ep.tidyReason, 'Spread out elements that differ but sit on top of each other (3 overlap now). Ctrl+Z puts them back.');
    assert.equal(shown.ep.copiesOffered, false, 'no copies: no Remove copies button');
    assert.equal(shown.ep.copiesText, 'No copies: every element shows something different.');
  });

  test('Remove copies (D508): the line says how many; one click removes them, the newest stays; Ctrl+Z puts them back; Tidy leaves copies alone', async () => {
    const spot = { x: 0.5, y: 0.09, anchor: 'tc', scale: 1 };
    const instances = { version: 1, elements: [1, 2, 3].map((i) => ({ id: `el-0000ggg${i}`, function: 'element-counter-row', preset: 'element-counter-single-ring',
      enabled: true, canvases: ['V'], placements: { V: spot } })) };
    const shown = await probe({ instances, actions: [] });
    assert.deepEqual(shown.ep.copies, { count: 2, counters: 2, ids: ['el-0000ggg1', 'el-0000ggg2'] });
    assert.equal(shown.ep.copiesText, '2 counters are copies of another. Remove copies keeps the newest one; Ctrl+Z puts them back.');
    assert.equal(shown.ep.copiesOffered, true);
    assert.equal(shown.ep.copiesEnabled, true);
    assert.equal(shown.ep.tidyEnabled, false, 'stacked copies are not a Tidy job');
    assert.equal(shown.ep.tidyReason, 'Nothing that differs overlaps, so there is nothing to tidy. Copies are not moved: remove them below.');

    const r = await probe({ instances, actions: ['elements-remove-copies'] });
    assert.deepEqual(done(r.p), [true], JSON.stringify(r.p.actions));
    assert.deepEqual(r.inst.elements.map((e) => e.id), ['el-0000ggg3']);
    assert.equal(r.ep.note, 'Removed 2 copies. Press Ctrl+Z to put them back.');
    assert.equal(r.ep.copiesOffered, false);
    assert.equal(r.p.state.edit.undo, 1, 'one undo step');

    const u = await probe({ instances, actions: ['elements-remove-copies', 'key:Ctrl+Z'] });
    assert.deepEqual(done(u.p), [true, true], JSON.stringify(u.p.actions));
    assert.deepEqual(u.inst, instances, 'one Ctrl+Z put every copy back whole');
  });
});
