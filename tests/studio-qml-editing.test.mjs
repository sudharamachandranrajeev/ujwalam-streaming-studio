// SPDX-License-Identifier: GPL-3.0-or-later
// Editing in the QML studio (plan Q4, section B): undo and redo, the arrow-key nudge, the layer menu and its keys, layer
// reorder, the scene menu and its keys. QML twins of the widget tests in tests/studio-qt-shell.test.mjs (layer menu, keys,
// reorder, scene menu, undo): same project, same routes, same words. Headless probe (UJWALAM_HEADLESS=1, offscreen, never
// on a screen) against a real UI server and the fake host. Probe actions: click:<objectName>, type:<objectName>=<text>,
// select-layer:<id>, layer-menu:show|blank|<item>, layer-key:<keys>, layer-drag:<fromRow>:<toRow> (rows top first),
// select-scene:<id>, scene-menu:show|blank|<item>, scene-key:<keys>, key:<keys>[:<times>] (window keys: Ctrl+Z, Ctrl+Y,
// Ctrl+Shift+Z, arrows with or without Shift), inspector-set:<box>:<text>, inspector-apply, inspector-undo (the widget's
// INSPECTOR box: X, Y, width, height, rotation, crop; Apply sends only what changed), look:<type>:<on|off>,
// look-set:<type>:<key>:<value>, look-apply (the Look panel, D290), volume-type:<strip>:<dB>, wheel:<notches>:<focus|nofocus>:<objectName>.
// Skipped when the shell is not built (npm run build:studio).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createFakeHost } from '../services/studio-ui/backends.mjs';
import { createFlags } from '../services/flags/index.mjs';
import { createStudioServer } from '../services/studio-ui/server.mjs';
import { createProjectSync } from '../services/studio-ui/project-sync.mjs';
import { createProject, saveProject, validateProject } from '../services/project/index.mjs';
import { loadLooks } from '../services/project/looks.mjs';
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
    const t = setTimeout(() => child.kill(), 50_000);
    child.on('close', (code) => { clearTimeout(t); resolve({ code, out, err }); });
  });
}

// The same project as the widget menu tests: scene-1 (game, cam, chat) and scene-2 (text), matching the fake host.
function menuProject() {
  const doc = createProject({ name: 'T', fps: 30 });
  const place = (w, h) => ({ h: { visible: true, x: 0, y: 0, width: w, height: h }, v: { visible: true, x: 0, y: 0, width: 1080, height: 608 } });
  doc.scenes = [
    { id: 'scene-1', name: 'Gameplay', layers: [
      { id: 'game', type: 'color', name: 'Game capture', source: { color: '#101010' }, placements: place(1920, 1080) },
      { id: 'cam', type: 'color', name: 'Camera', source: { color: '#202020' }, placements: place(440, 248) },
      { id: 'chat', type: 'color', name: 'Chat overlay', source: { color: '#303030' }, visible: false, placements: place(480, 440) },
    ] },
    { id: 'scene-2', name: 'Starting soon', layers: [{ id: 'text', type: 'text', name: 'Title card', source: { text: 'Soon' }, placements: place(1920, 1080) }] },
  ];
  doc.activeScene = 'scene-1';
  doc.devices = [{ id: 'cam-dev', kind: 'camera', name: 'Face camera', match: { name: 'Cam' } }];
  const v = validateProject(doc);
  assert.ok(v.ok, JSON.stringify(v.errors));
  return doc;
}

describe('QML studio editing (headless probe)', { skip }, () => {
  const dirs = [];
  after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
  // opts: flags (ids switched on), live, project (a project file, default true), editing (host previewEditing), seed(fake).
  async function probe(actions = [], opts = {}) {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'ujw-qmled-')); dirs.push(dataDir);
    const flags = createFlags({ dataDir });
    for (const id of opts.flags ?? []) flags.set(id, true);
    for (const id of opts.flagsOff ?? []) flags.set(id, false);
    const fake = createFakeHost({ outputsReady: true });
    if (opts.live) await fake.call('stream.start', {});
    if (opts.seed) await opts.seed(fake);
    const calls = [];
    const host = { describe: () => (opts.hostDescribe ? opts.hostDescribe() : fake.describe()), call: async (m, p) => {
      calls.push([m, p]);
      if (opts.hostStatus && m === 'host.status') return { ...(await fake.call(m, p)), ...opts.hostStatus() };
      if (opts.editing && m === 'host.status') return { ...(await fake.call(m, p)), previewEditing: true, previewSelection: { seq: 0, H: null, V: null } };
      const own = opts.hostCall?.(m, p); // a test's own answer (or a throw: the host refused); undefined = the fake's
      if (own !== undefined) return own;
      return fake.call(m, p);
    } };
    const core = { describe: () => ({ available: false }), call: async () => null, confirm: async () => null };
    const key = 'e'.repeat(40);
    const file = opts.project === false ? null : path.join(dataDir, 'p.project.json');
    if (file) { const doc = menuProject(); opts.editProject?.(doc); saveProject(file, doc); }
    const srv = createStudioServer({ uiRoot: UI, core, host, launchKey: key, dataDir, flags, authority: null, limits: { statusPollMs: 50 }, log: () => {},
      ...(file ? { projectSync: createProjectSync({ file, delayMs: 5 }) } : {}) });
    const { port } = await srv.listen();
    try {
      const r = await runShell({ UJWALAM_UI_URL: `http://127.0.0.1:${port}/`, UJWALAM_UI_LAUNCH_KEY: key, UJWALAM_STUDIO_PROBE_MS: String(opts.ms ?? 4000 + actions.length * 900),
        UJWALAM_STUDIO_PROBE_ACTIONS: actions.join(','), ...(opts.env ?? {}) });
      assert.equal(r.code, 0, r.err);
      const m = /^studio probe: (.+)$/m.exec(r.out);
      assert.ok(m, `no probe line: ${r.out} ${r.err}`);
      assert.doesNotMatch(r.err, /\.qml:\d+.*(Error|TypeError|ReferenceError|Unable to assign|binding loop)/i, 'no QML errors');
      const p = JSON.parse(m[1]);
      return { p, s: p.state, d: Object.fromEntries(p.actions.map((a) => [a.action, a.done])), done: p.actions.map((a) => a.done), calls, fake, file,
        doc: () => JSON.parse(readFileSync(file, 'utf8')), layersOf: async (scene = 'scene-1') => (await fake.call('layers.list', { scene })).layers };
    } finally { await srv.close(); }
  }
  const node = (p, name) => p.tree.find((n) => n.name === name);
  const names = (list) => list.map((l) => l.name).reverse(); // top first, as the list shows them
  const by = (items) => Object.fromEntries(items.map((i) => [i.id, i]));
  const ids = (doc, i = 0) => doc.scenes[i].layers.map((l) => l.id);

  // ---------------------------------------------------------------- undo and redo
  test('scene list keeps its place: switching to a scene near the bottom does not jump back to the first scene (user 2026-12-06)', async () => {
    const seed = async (fake) => {
      for (let i = 3; i <= 16; i++) await fake.call('scenes.create', { scene: { id: `scene-${i}`, name: `Scene ${i}`, canvas: 'H' } });
    };
    const r = await probe(['scene-scroll:end', 'click:scene:scene-16'], { seed, ms: 7000 });
    assert.deepEqual(r.done, [true, true]);
    assert.ok(r.calls.some(([m, p]) => m === 'scenes.activate' && p.scene === 'scene-16'), 'the click switched scenes');
    assert.equal(r.s.scenePanel.scroll.count, 16);
    assert.equal(r.s.scenePanel.scroll.top, false, 'not back at the first scene after the list refreshed');
    assert.equal(r.s.scenePanel.scroll.end, true, 'still at the bottom');
  });

  test('undo and redo buttons: off with no history; an edit makes Undo ready and its tip names the edit', async () => {
    const e = await probe();
    assert.equal(node(e.p, 'undoBtn').enabled, false);
    assert.equal(node(e.p, 'redoBtn').enabled, false);
    assert.equal(e.s.edit.canUndo, false);
    const r = await probe(['click:eye:chat']);
    assert.deepEqual(r.done, [true]);
    assert.equal(r.s.edit.undo, 1);
    assert.equal(node(r.p, 'undoBtn').enabled, true);
    assert.equal(node(r.p, 'redoBtn').enabled, false);
    assert.ok(r.s.edit.nextUndo.length > 0, 'the server names the next edit');
    assert.equal(r.s.layerPanel.undoTip, 'Undo: ' + r.s.edit.nextUndo);
    assert.equal(r.s.layerPanel.redoTip, 'Redo (Ctrl+Y)');
    // the heading's tools fit inside the panel and do not overlap each other
    const panel = node(r.p, 'layersPanel').rect;
    const tools = ['undoBtn', 'redoBtn', 'addLayer', 'deleteLayer'].map((n) => node(r.p, n).rect).sort((a, b) => a[0] - b[0]);
    assert.ok(tools[0][0] >= panel[0] + 60, 'the tools start after the heading word');
    assert.ok(tools.at(-1)[0] + tools.at(-1)[2] <= panel[0] + panel[2], 'the tools end inside the panel');
    tools.slice(1).forEach((t, i) => assert.ok(t[0] >= tools[i][0] + tools[i][2], 'no overlap'));
  });

  test('Undo button reverts the edit on the host, Redo applies it again', async () => {
    const u = await probe(['click:eye:chat', 'click:undoBtn']);
    assert.deepEqual(u.done, [true, true]);
    assert.equal((await u.layersOf()).find((l) => l.id === 'chat').visible, false, 'the eye click was undone');
    assert.equal(u.s.edit.redo, 1);
    assert.equal(node(u.p, 'redoBtn').enabled, true);
    assert.match(u.s.note, /^Undone: layers\.setVisible chat/);
    const r = await probe(['click:eye:chat', 'click:undoBtn', 'click:redoBtn']);
    assert.deepEqual(r.done, [true, true, true]);
    assert.equal((await r.layersOf()).find((l) => l.id === 'chat').visible, true);
    assert.match(r.s.note, /^Redone: layers\.setVisible chat/);
    assert.equal(r.s.edit.undo, 1);
  });

  test('Ctrl+Z, Ctrl+Y and Ctrl+Shift+Z are window keys; the Shortcuts and the probe use the same table', async () => {
    const r = await probe(['click:eye:chat', 'key:Ctrl+Z', 'key:Ctrl+Shift+Z', 'key:Ctrl+Z', 'key:Ctrl+Y']);
    assert.deepEqual(r.done, [true, true, true, true, true]);
    assert.equal((await r.layersOf()).find((l) => l.id === 'chat').visible, true, 'undone, redone, undone, redone');
    for (const k of ['Ctrl+Z', 'Ctrl+Y', 'Ctrl+Shift+Z', 'Left', 'Shift+Up']) assert.ok(r.s.windowKeys.includes(k), k);
  });

  test('while live: Undo and Redo are greyed and say why; the key says so and sends nothing', async () => {
    const r = await probe(['key:Ctrl+Z'], { live: true });
    assert.equal(r.s.live, true);
    assert.equal(node(r.p, 'undoBtn').enabled, false);
    assert.equal(r.s.layerPanel.undoTip, 'Undo (not while live)');
    assert.equal(r.s.layerPanel.redoTip, 'Redo (not while live)');
    assert.match(r.s.note, /^Live: undo and redo are off/);
    assert.equal(r.calls.filter(([m]) => m === 'layers.setVisible').length, 0);
  });

  // ---------------------------------------------------------------- arrow-key nudge
  test('arrow keys nudge the selected layer 1 px, Shift 10 px, through layers.setPlacement', async () => {
    const r = await probe(['select-layer:cam', 'key:Right', 'key:Shift+Down', 'key:Left', 'key:Shift+Up'], { editing: true });
    assert.deepEqual(r.done, [true, true, true, true, true]);
    const sent = r.calls.filter(([m]) => m === 'layers.setPlacement').map(([, x]) => [x.layer, x.placement]);
    assert.deepEqual(sent, [['cam', { x: 1441 }], ['cam', { y: 50 }], ['cam', { x: 1440 }], ['cam', { y: 40 }]]);
    const cam = (await r.layersOf()).find((l) => l.id === 'cam').placement;
    assert.deepEqual([cam.x, cam.y], [1440, 40], 'each press added to the placement before it');
  });

  test('presses that come while a move is on its way add up into one more placement call', async () => {
    const r = await probe(['select-layer:cam', 'key:Right:3'], { editing: true });
    assert.deepEqual(r.done, [true, true]);
    const sent = r.calls.filter(([m]) => m === 'layers.setPlacement').map(([, x]) => x.placement);
    assert.deepEqual(sent, [{ x: 1441 }, { x: 1443 }], 'the first press at once, the other two together');
    assert.equal((await r.layersOf()).find((l) => l.id === 'cam').placement.x, 1443);
  });

  test('no nudge without preview editing, without a selected layer, or while live (live says so)', async () => {
    const off = await probe(['select-layer:cam', 'key:Right']);
    assert.deepEqual(off.done, [true, false]);
    assert.equal(off.calls.filter(([m]) => m === 'layers.setPlacement').length, 0);
    const none = await probe(['key:Right'], { editing: true });
    assert.deepEqual(none.done, [false]);
    const live = await probe(['select-layer:cam', 'key:Right'], { editing: true, live: true });
    assert.deepEqual(live.done, [true, true]);
    assert.match(live.s.note, /^Live: arrow keys are off\. Use the inspector\./);
    assert.equal(live.calls.filter(([m]) => m === 'layers.setPlacement').length, 0);
  });

  // ---------------------------------------------------------------- inspector
  test('inspector: no layer selected says so; the selected layer shows its values and canvas', async () => {
    const e = await probe();
    assert.equal(e.s.inspector.editable, false);
    assert.equal(e.s.inspector.empty, 'Select a layer to edit its position, size and crop.');
    const r = await probe(['select-layer:cam']);
    assert.equal(r.s.inspector.editable, true);
    assert.equal(r.s.inspector.title, 'Camera');
    assert.match(r.s.inspector.sub, /^H canvas/);
    assert.deepEqual([r.s.inspector.values.width, r.s.inspector.values.height, r.s.inspector.values.rotation, r.s.inspector.values.left], ['440', '248', '0.0', '0']);
  });

  test('inspector: Apply sends only what changed (rotation to one decimal, crop by side); the boxes follow the new values', async () => {
    const r = await probe(['select-layer:cam', 'inspector-set:x:100', 'inspector-set:rotation:12.34', 'inspector-set:left:10', 'inspector-apply']);
    assert.deepEqual(r.done, [true, true, true, true, true]);
    const sent = r.calls.filter(([m]) => m === 'layers.setPlacement').map(([, x]) => [x.layer, x.placement]);
    assert.deepEqual(sent, [['cam', { x: 100, rotation: 12.3, crop: { left: 10 } }]]);
    assert.match(r.s.note, /^Applied\./);
    assert.deepEqual([r.s.inspector.values.x, r.s.inspector.values.rotation, r.s.inspector.values.left], ['100', '12.3', '10']);
  });

  test('inspector: nothing changed sends nothing; Undo changes shows the layer again; a value out of range is held to it', async () => {
    const n = await probe(['select-layer:cam', 'inspector-apply']);
    assert.match(n.s.note, /^Nothing changed\./);
    assert.equal(n.calls.filter(([m]) => m === 'layers.setPlacement').length, 0);
    const u = await probe(['select-layer:cam', 'inspector-set:width:5', 'inspector-undo', 'inspector-apply']);
    assert.equal(u.s.inspector.values.width, '440');
    assert.equal(u.calls.filter(([m]) => m === 'layers.setPlacement').length, 0);
    const o = await probe(['select-layer:cam', 'inspector-set:width:99999', 'inspector-apply']);
    assert.deepEqual(o.calls.filter(([m]) => m === 'layers.setPlacement').map(([, x]) => x.placement), [{ width: 16384 }]);
  });

  // ---------------------------------------------------------------- Look panel (D290)
  test('Look panel: shown for a selected layer with no flag; built from the shared effect table; a switch and a typed value reach layers.setEffects', async () => {
    const r = await probe(['select-layer:cam', 'look:rounded:on', 'look-set:rounded:radius:40']);
    assert.deepEqual(r.done, [true, true, true]);
    assert.equal(r.s.look.shown, true);
    assert.deepEqual(r.s.look.groups, ['shape', 'filter', 'camera', 'compositing', 'light'], 'the table groups, in the usual order');
    assert.equal(r.s.look.cards[0].type, 'rounded', 'rounded corners come first in Shape');
    assert.ok(r.s.look.cards.length >= 9, 'one card per effect type in the table');
    const sets = r.calls.filter(([m]) => m === 'layers.setEffects');
    assert.ok(sets.length >= 1, 'layers.setEffects reached the host');
    assert.deepEqual(sets.at(-1)[1], { scene: 'scene-1', layer: 'cam', effects: [{ type: 'rounded', radius: 40 }] });
    assert.equal((await r.layersOf()).find((l) => l.id === 'cam').effects[0].radius, 40);
    assert.equal(r.s.look.cards.find((c) => c.type === 'rounded').on, true);
    assert.equal(r.s.edit.canUndo, true, 'a Look change is an undoable edit');
  });

  test('Look panel: switching off removes the effect; a value is held to its range; no Look without a selected layer', async () => {
    const r = await probe(['select-layer:cam', 'look:blur:on', 'look:rounded:on', 'look:blur:off', 'look-set:rounded:radius:9999']);
    assert.deepEqual(r.done, [true, true, true, true, true]);
    const sets = r.calls.filter(([m]) => m === 'layers.setEffects');
    assert.deepEqual(sets.at(-1)[1].effects, [{ type: 'rounded', radius: 500 }], 'blur on then off: only rounded corners, radius held to 500');
    const none = await probe(['look:rounded:on']);
    assert.deepEqual([none.s.look.shown, none.done[0]], [false, false]);
  });

  test('Look panel: at most 6 effects (a 7th says why and is not added); live waits for Apply', async () => {
    const seven = ['blur', 'rounded', 'sharpen', 'vignette', 'grain', 'pixelate', 'posterize'].map((x) => `look:${x}:on`);
    const r = await probe(['select-layer:cam', ...seven]);
    assert.equal(r.s.look.effects.length, 6);
    assert.ok(!r.s.look.effects.some((e) => e.type === 'posterize'));
    assert.equal(r.s.note, 'A layer has at most 6 effects. Switch one off first.');
    const live = await probe(['select-layer:cam', 'look:rounded:on'], { live: true });
    assert.deepEqual([live.s.look.live, live.s.look.applyEnabled], [true, true]);
    assert.equal(live.calls.filter(([m]) => m === 'layers.setEffects').length, 0, 'live: nothing sent before Apply');
  });

  // ---------------------------------------------------------------- Advanced effects (D260, flag effect-editor)
  test('Advanced effects: hidden without the flag; with it the list in order, Add, Down, a typed value and Remove change only the working list; Apply effects sends it whole', async () => {
    const off = await probe(['select-layer:cam', 'adv-add:blur']);
    assert.deepEqual([off.s.look.advancedShown, off.done[1]], [false, false], 'flag off: no list, the action is refused');
    assert.equal(node(off.p, 'lookAdvanced').visible, false);
    const r = await probe(['select-layer:cam', 'adv-add:rounded', 'adv-add:blur', 'adv-row:0', 'adv-down', 'adv-row:1', 'adv-set:radius:30', 'adv-add:vignette', 'adv-remove', 'adv-apply'],
      { flags: ['effect-editor'] });
    assert.deepEqual(r.done, Array(10).fill(true), JSON.stringify(r.p.actions));
    assert.equal(r.s.look.advancedShown, true);
    const sets = r.calls.filter(([m]) => m === 'layers.setEffects');
    assert.equal(sets.length, 1, 'only Apply effects sent: no automatic send from the list');
    assert.deepEqual(sets[0][1].effects.map((e) => e.type), ['blur', 'rounded'], 'rounded moved down below blur; vignette added then removed');
    assert.equal(sets[0][1].effects[1].radius, 30, 'the typed value');
    assert.equal(r.s.note, 'Effects applied.');
    assert.equal(r.s.look.advanced.rows.length, 2);
    assert.match(r.s.look.advanced.rows[1], /^Rounded corners {2}30/);
  });

  test('Advanced effects: Revert drops unsent changes; a 7th Add says why', async () => {
    const r = await probe(['select-layer:cam', 'adv-add:blur', 'adv-revert'], { flags: ['effect-editor'] });
    assert.deepEqual(r.done, [true, true, true]);
    assert.deepEqual([r.s.look.effects, r.s.look.dirty], [[], false]);
    assert.equal(r.calls.filter(([m]) => m === 'layers.setEffects').length, 0);
    const seven = ['blur', 'rounded', 'sharpen', 'vignette', 'grain', 'pixelate', 'posterize'].map((x) => `adv-add:${x}`);
    const full = await probe(['select-layer:cam', ...seven], { flags: ['effect-editor'] });
    assert.deepEqual(full.done.slice(1), [true, true, true, true, true, true, false]);
    assert.equal(full.s.look.effects.length, 6);
    assert.equal(full.s.note, 'A layer has at most 6 effects.');
  });

  // ---------------------------------------------------------------- preview selection retry (D335 F8)
  // host.status previewSelection as the host sends it (seq per canvas, dragging per canvas); twins of studio-qt-shell.
  const sel = (sh, sv, H, V, drag = {}) => ({ seq: sh + sv, seqs: { H: sh, V: sv }, dragging: { H: !!drag.H, V: !!drag.V }, H, V });
  const selects = (calls, layer) => calls.filter(([m, x]) => m === 'preview.select' && x.layer === layer);
  test('preview selection: a selection refused mid-drag is sent again once the drag ends', async () => {
    const DRAG_MS = 2500;
    const at = [];
    let dragSeen = false;
    const r = await probe(['select-layer:cam'], { ms: 10000,
      hostStatus: () => {
        const dragging = at.length === 1 && Date.now() - at[0] < DRAG_MS;
        if (dragging) dragSeen = true;
        return { previewEditing: true, previewSelection: sel(0, 0, { scene: 'scene-1', layer: 'game' }, null, { H: dragging }) };
      },
      hostCall: (m, x) => {
        if (m !== 'preview.select' || x.layer !== 'cam') return undefined;
        at.push(Date.now());
        if (at.length === 1) throw Object.assign(new Error('a drag is running on that preview'), { code: 'RPC_-32009' });
        return { layer: 'cam' };
      },
    });
    assert.equal(at.length, 2, 'refused once, sent again once');
    assert.ok(dragSeen, 'the drag was in the status');
    assert.ok(at[1] - at[0] >= DRAG_MS, `the retry waited for the drag to end (${at[1] - at[0]} ms)`);
    assert.equal(r.s.selected, 'cam', 'the list keeps the selection the preview now has');
  });
  test('preview selection: a refused retry puts the list back to the host\'s selection, not sent back', async () => {
    const r = await probe(['select-layer:cam'], { ms: 9000,
      hostStatus: () => ({ previewEditing: true, previewSelection: sel(0, 0, { scene: 'scene-1', layer: 'game' }, null) }),
      hostCall: (m, x) => { if (m === 'preview.select' && x.layer === 'cam') throw Object.assign(new Error('busy: try again'), { code: 'RPC_-32009' }); return undefined; },
    });
    assert.equal(selects(r.calls, 'cam').length, 2, 'one retry, no more');
    assert.equal(r.s.selected, 'game', 'the list shows the layer the preview edits');
    assert.equal(selects(r.calls, 'game').length, 0, 'the restored selection is not sent back');
  });
  test('preview selection: the layer picked in the list is sent once; a hidden layer selects none; host editing off sends nothing', async () => {
    const st = () => ({ previewEditing: true, previewSelection: sel(0, 0, null, null) });
    const r = await probe(['select-layer:cam'], { ms: 7000, hostStatus: st });
    const sent = r.calls.filter(([m]) => m === 'preview.select').map(([, x]) => x);
    assert.deepEqual(sent.at(-1), { canvas: 'h', layer: 'cam' }, JSON.stringify(sent));
    assert.equal(selects(r.calls, 'cam').length, 1, 'sent once, not on every status poll');
    const h = await probe(['select-layer:chat'], { ms: 7000, hostStatus: st });
    assert.deepEqual(h.calls.filter(([m]) => m === 'preview.select').map(([, x]) => x).at(-1), { canvas: 'h' }, 'a hidden layer: the preview selects none');
    const off = await probe(['select-layer:cam'], { ms: 6000 });
    assert.equal(off.calls.filter(([m]) => m === 'preview.select').length, 0);
  });
  test('preview selection: a click on the preview that picks another layer selects it in the list, without an echo', async () => {
    // The server polls host.status itself (every 50 ms), so a count of polls says nothing about the window: the click
    // comes 1 s after the window's first preview.select (it sends one once it sees preview editing on), and the window
    // must read the status after it.
    let firstSent = 0, n = 0;
    const clicked = () => firstSent > 0 && Date.now() - firstSent > 1000;
    const r = await probe([], { ms: 8000,
      hostCall: (m) => { if (m === 'preview.select' && !firstSent) firstSent = Date.now(); return undefined; },
      hostStatus: () => {
        if (clicked()) n++;
        return { previewEditing: true, previewSelection: clicked() ? sel(1, 0, { scene: 'scene-1', layer: 'game' }, null) : sel(0, 0, null, null) };
      } });
    assert.ok(firstSent > 0 && n >= 2, `the window read the status after the click (${n})`);
    assert.equal(r.s.selected, 'game', 'the list follows the preview');
    assert.equal(selects(r.calls, 'game').length, 0, 'not sent back to the host');
  });
  test('preview selection: clicking a layer on V switches the studio canvas and list to V (including V-only layers) without an echo, and V->H works via previewEdit too', async () => {
    const hLayers = [
      { id: 'game', name: 'Game capture', visible: true, placement: { visible: true, x: 0, y: 0, width: 1920, height: 1080 } },
      { id: 'cam', name: 'Camera', visible: true, placement: { visible: true, x: 1440, y: 40, width: 440, height: 248 } },
    ];
    const vLayers = [
      { id: 'game', name: 'Game capture', visible: true, placement: { visible: true, x: 0, y: 0, width: 1080, height: 608 } },
      { id: 'vonly', name: 'V badge', visible: true, placement: { visible: true, x: 100, y: 1200, width: 300, height: 150 } },
    ];
    const dual = (m, p) => {
      if (m === 'scenes.list') return { scenes: [
        { id: 'scene-1', name: 'Gameplay', canvas: 'H', active: true, layers: hLayers.length },
        { id: 'scene-1', name: 'Gameplay', canvas: 'V', active: true, layers: vLayers.length },
      ] };
      if (m === 'layers.list' && p?.scene === 'scene-1') {
        const list = String(p.canvas || 'h').toLowerCase() === 'v' ? vLayers : hLayers;
        return { scene: 'scene-1', canvas: String(p.canvas || 'h').toUpperCase(), layers: list.map((l) => structuredClone(l)) };
      }
      return undefined;
    };
    let sentAt = 0, pollsAfterV = 0;
    const vClicked = () => sentAt > 0 && Date.now() - sentAt > 1500;
    const r = await probe(['select-layer:cam'], { ms: 9000,
      hostCall: (m, x) => {
        if (m === 'preview.select' && x.layer === 'cam') sentAt = Date.now();
        return dual(m, x);
      },
      hostStatus: () => {
        if (vClicked()) pollsAfterV++;
        return {
          previewEditing: true,
          previewSelection: vClicked() ? sel(0, 1, { scene: 'scene-1', layer: 'cam' }, { scene: 'scene-1', layer: 'vonly' }) : sel(0, 0, null, null),
        };
      },
    });
    assert.ok(pollsAfterV >= 2, `the window read the status after the V click (${pollsAfterV})`);
    assert.equal(r.s.canvas, 'v', 'studio switched from H to V');
    assert.equal(r.s.selected, 'vonly', 'V-only layer stays selected after loadLayers() on V');
    assert.match(r.s.inspector.sub, /^V canvas/);
    assert.deepEqual([r.s.inspector.values.x, r.s.inspector.values.y, r.s.inspector.values.width, r.s.inspector.values.height], ['100', '1200', '300', '150']);
    assert.equal(node(r.p, 'canvasV').checked, true);
    assert.equal(selects(r.calls, 'vonly').length, 0, 'clicked V layer is not echoed back to host');

    // Drag on V preview (previewEdit with canvas: 'v') while on H syncs canvas to V, then drag on H preview switches back to H.
    let camSentAt = 0, dragStage = 0;
    const edits = [];
    const d = await probe(['select-layer:cam'], { ms: 10500,
      hostDescribe: () => ({ kind: 'host', available: true }),
      hostCall: (m, x) => {
        if (m === 'preview.select' && x.layer === 'cam') camSentAt = Date.now();
        if (m === 'preview.setEditing' || m === 'preview.setSnap') return { enabled: x.enabled };
        if (m === 'preview.edits') return { seq: edits.length, truncated: false, edits: edits.filter((e) => e.seq > x.since) };
        return dual(m, x);
      },
      hostStatus: () => {
        const dt = camSentAt ? Date.now() - camSentAt : 0;
        if (dt > 800 && dragStage === 0) {
          dragStage = 1;
          vLayers[1].placement.x = 250;
          edits.push({ seq: 1, canvas: 'V', scene: 'scene-1', layer: 'vonly', placement: structuredClone(vLayers[1].placement) });
        } else if (dt > 3400 && dragStage === 1) {
          dragStage = 2;
          hLayers[1].placement.x = 1200;
          edits.push({ seq: 2, canvas: 'H', scene: 'scene-1', layer: 'cam', placement: structuredClone(hLayers[1].placement) });
        }
        return {
          previewEditing: true,
          previewEditSeq: edits.length,
          previewSelection: sel(0, 0, { scene: 'scene-1', layer: 'cam' }, null),
        };
      },
    });
    assert.equal(dragStage, 2);
    assert.ok(d.calls.some(([m, p]) => m === 'layers.list' && p?.canvas === 'v'), 'drag on V loaded V layers');
    assert.equal(d.s.canvas, 'h', 'reverse previewEdit on H switched back from V to H');
    assert.equal(d.s.selected, 'cam', 'H layer selected');
    assert.equal(d.s.inspector.values.x, '1200', 'H placement loaded in Inspector');
  });

  test('overlay host layers (Elements H, Live FX H, Mascot H, Chat Spotlight H): no retry bounce on RPC_-32602 and plain-English banner in Inspector', async () => {
    const overlays = [
      { id: 'elements-h', name: 'Elements H', rel: 'ujwalam-elements/index.html',
        expect: 'Drag or resize any element directly on the preview, or fine-tune its position in the Elements panel. Press Ctrl+Z to undo.' },
      { id: 'live-fx-h', name: 'Live FX H', rel: 'ujwalam-live-fx/index.html',
        expect: /Live FX/ },
      { id: 'mascot-h', name: 'Mascot H', rel: 'ujwalam-mascot/index.html',
        expect: /mascot/i },
      { id: 'chat-spotlight-h', name: 'Chat Spotlight H', rel: 'ujwalam-chat-spotlight/index.html',
        expect: /Chat Spotlight/ },
    ];
    const r = await probe(['select-layer:cam', 'select-layer:elements-h'], { ms: 9500,
      hostStatus: () => ({ previewEditing: true, previewSelection: sel(0, 0, { scene: 'scene-1', layer: 'cam' }, null) }),
      hostCall: (m, p) => {
        if (m === 'layers.list' && p?.scene === 'scene-1') {
          return {
            scene: 'scene-1', canvas: 'H',
            layers: [
              { id: 'game', name: 'Game capture', visible: true, placement: { visible: true, x: 0, y: 0, width: 1920, height: 1080 } },
              { id: 'cam', name: 'Camera', visible: true, placement: { visible: true, x: 1440, y: 40, width: 440, height: 248 } },
              ...overlays.map((o) => ({ id: o.id, name: o.name, visible: true, overlayHost: true, overlayRel: o.rel,
                placement: { visible: true, x: 0, y: 0, width: 1920, height: 1080 } })),
            ],
          };
        }
        if (m === 'preview.select' && overlays.some((o) => o.id === p?.layer)) {
          throw Object.assign(new Error(`layer ${p.layer} is not a visible layer`), { code: 'RPC_-32602' });
        }
        return undefined;
      },
    });
    // 2026-12-08: an overlay host page is never sent to preview.select (the host always refused it: full-canvas browser
    // layers are not in the preview's hit test), so no -32602 error and no HTTP 502 on a click on Elements H
    for (const o of overlays) assert.equal(selects(r.calls, o.id).length, 0, `${o.id} never sent to preview.select`);
    assert.deepEqual(r.calls.filter(([m]) => m === 'preview.select').at(-1)[1], { canvas: 'h' }, 'stale preview selection box cleared cleanly');
    assert.equal(r.s.selected, 'elements-h', 'selection did NOT bounce back to cam');
    assert.equal(r.s.inspector.editable, false);
    assert.equal(r.s.inspector.overlayHost, true);
    assert.equal(r.s.inspector.banner, overlays[0].expect);
    assert.equal(node(r.p, 'inspectorOverlayBanner').visible, true);
    assert.equal(node(r.p, 'inspectorOverlayBannerText').text, overlays[0].expect);

    // Check remaining overlay hosts show their banners too.
    for (const ov of overlays.slice(1)) {
      const k = await probe([`select-layer:${ov.id}`, `layout-check:${ov.id}`], { ms: 5000,
        hostCall: (m, p) => {
          if (m === 'layers.list' && p?.scene === 'scene-1') {
            return { scene: 'scene-1', canvas: 'H', layers: [{ id: ov.id, name: ov.name, visible: true, overlayHost: true, overlayRel: ov.rel, placement: { visible: true, x: 0, y: 0, width: 1920, height: 1080 } }] };
          }
          return undefined;
        },
      });
      assert.equal(k.s.inspector.overlayHost, true, ov.id);
      assert.match(k.s.inspector.banner, ov.expect, ov.id);
      assert.deepEqual(k.p.layout?.[0]?.issues ?? [], [], `${ov.id} banner layout has zero issues`);
    }
  });

  test('Element Edit Mode: selecting Elements H activates preview.setElementBoxes and switching to a normal layer turns it off', async () => {
    const r = await probe(['select-layer:elements-h', 'select-layer:cam'], { ms: 9000,
      hostStatus: () => ({ previewEditing: true, previewSelection: sel(0, 0, null, null) }),
      hostCall: (m, p) => {
        if (m === 'layers.list' && p?.scene === 'scene-1') {
          return {
            scene: 'scene-1', canvas: 'H',
            layers: [
              { id: 'game', name: 'Game capture', visible: true, placement: { visible: true, x: 0, y: 0, width: 1920, height: 1080 } },
              { id: 'cam', name: 'Camera', visible: true, placement: { visible: true, x: 1440, y: 40, width: 440, height: 248 } },
              { id: 'elements-h', name: 'Elements H', visible: true, overlayHost: true, overlayRel: 'ujwalam-elements/index.html',
                placement: { visible: true, x: 0, y: 0, width: 1920, height: 1080 } },
            ],
          };
        }
        return undefined;
      },
    });
    assert.deepEqual(r.done, [true, true]);
    const boxCalls = r.calls.filter(([m]) => m === 'preview.setElementBoxes').map(([, p]) => [p.canvas, p.active]);
    const onIdx = boxCalls.findIndex(([cv, act]) => cv === 'H' && act === true);
    const offAfter = boxCalls.slice(onIdx + 1).some(([cv, act]) => cv === 'H' && act === false);
    assert.ok(onIdx >= 0 && offAfter, `expected Element Edit Mode H on then off, got: ${JSON.stringify(boxCalls)}`);
    // 2026-12-08: the click on Elements H sends no preview.select for it (the host refused it with -32602 every time);
    // only a clear goes out, which the host applies without leaving Element Edit Mode (preview_edit.cpp select(""))
    assert.equal(selects(r.calls, 'elements-h').length, 0, 'Elements H is never sent to preview.select');
    const order = r.calls.filter(([m, p]) => m === 'preview.select' || (m === 'preview.setElementBoxes' && p.canvas === 'H'))
      .map(([m, p]) => (m === 'preview.select' ? `select:${p.layer ?? ''}` : `boxes:${p.active}`));
    const on = order.indexOf('boxes:true');
    const camAt = order.indexOf('select:cam');
    assert.ok(on >= 0 && camAt > on, `element mode on before the cam click: ${order.join(' ')}`);
    assert.ok(order.slice(on + 1, camAt).every((x) => x === 'select:' || x.startsWith('boxes:')), `nothing selects a layer while element mode is on: ${order.join(' ')}`);
  });

  test('previewEdit updates Undo button at once, ApplicationShortcut Ctrl+Z works across panels, and keeps text box Ctrl+Z intact', async () => {
    // Part A: host preview drag increments previewEditSeq -> Store.qml refreshes edit.loadEdits() immediately so undoBtn enables.
    let editSeq = 0;
    let fakeRef = null;
    const edits = [];
    const startAt = Date.now();
    let dragged = false;
    const p1 = await probe(['select-layer:cam'], { ms: 7000,
      hostDescribe: () => ({ kind: 'host', available: true }),
      seed: (f) => { fakeRef = f; },
      hostCall: (m, x) => {
        if (m === 'preview.setEditing' || m === 'preview.setSnap') return { enabled: x.enabled };
        if (m === 'preview.edits') return { seq: editSeq, truncated: false, edits: edits.filter((e) => e.seq > x.since) };
        return undefined;
      },
      hostStatus: () => {
        if (!dragged && Date.now() - startAt > 600) {
          dragged = true;
          fakeRef.call('layers.setPlacement', { scene: 'scene-1', layer: 'cam', placement: { x: 100, y: 50, width: 440, height: 248 } }).then(() => {
            edits.push({
              seq: 1, canvas: 'H', scene: 'scene-1', layer: 'cam',
              placement: { x: 100, y: 50, width: 440, height: 248 },
              before: { x: 1440, y: 40, width: 440, height: 248 },
            });
            editSeq = 1;
          });
        }
        return { previewEditing: true, previewEditSeq: editSeq, previewSelection: sel(0, 0, { scene: 'scene-1', layer: 'cam' }, null) };
      },
    });
    assert.equal(p1.s.edit.undo, 1, 'preview drag syncs undo count immediately');
    assert.equal(p1.s.edit.canUndo, true);
    assert.equal(node(p1.p, 'undoBtn').enabled, true, 'Undo toolbar button enabled immediately');
    assert.equal(p1.s.inspector.values.x, '100');

    // Part B: chord Ctrl+Z respects focused text box (inspW), but fires via Qt.ApplicationShortcut when a panel control (layerList) has focus.
    const inTextBox = await probe(['click:eye:chat', 'select-layer:cam', 'chord:Ctrl+Z::inspW']);
    assert.deepEqual(inTextBox.done, [true, true, true]);
    assert.equal((await inTextBox.layersOf()).find((l) => l.id === 'chat').visible, true, 'Ctrl+Z in focused UField did not fire studio layer undo');
    assert.equal(inTextBox.s.edit.undo, 1);

    const inPanel = await probe(['click:eye:chat', 'select-layer:cam', 'chord:Ctrl+Z::layerList']);
    assert.deepEqual(inPanel.done, [true, true, true]);
    assert.equal((await inPanel.layersOf()).find((l) => l.id === 'chat').visible, false, 'ApplicationShortcut Ctrl+Z undid from focused LayersPanel');
    assert.equal(inPanel.s.edit.undo, 0);
    assert.equal(inPanel.s.edit.redo, 1);
  });

  test('inspector: focused input is protected from background loadLayers overwrites until focus leaves or Undo is clicked', async () => {
    const startAt = Date.now();
    let bumpStarted = false, editSeq = 0;
    let fakeRef = null;
    const edits = [];
    const r = await probe(['select-layer:cam', 'focus:inspW', 'inspector-set:width:777'], { ms: 8500,
      hostDescribe: () => ({ kind: 'host', available: true }),
      seed: (f) => { fakeRef = f; },
      hostCall: (m, x) => {
        if (m === 'preview.setEditing' || m === 'preview.setSnap') return { enabled: x.enabled };
        if (m === 'preview.edits') return { seq: editSeq, truncated: false, edits: edits.filter((e) => e.seq > x.since) };
        return undefined;
      },
      hostStatus: () => {
        if (!bumpStarted && Date.now() - startAt > 4400) {
          bumpStarted = true;
          fakeRef.call('layers.setPlacement', { scene: 'scene-1', layer: 'cam', placement: { x: 50 } }).then(() => {
            edits.push({ seq: 1, canvas: 'H', scene: 'scene-1', layer: 'cam', placement: { x: 50, y: 40, width: 440, height: 248 } });
            editSeq = 1;
          });
        }
        return { previewEditing: true, previewEditSeq: editSeq, previewSelection: sel(0, 0, null, null) };
      },
    });
    assert.deepEqual(r.done, [true, true, true]);
    assert.equal(editSeq, 1);
    assert.equal(r.s.inspector.values.x, '50', 'unfocused box updated from background loadLayers');
    assert.equal(r.s.inspector.values.width, '777', 'focused Width input kept the typed value');
  });

  test('layers panel: per-layer Lock toggle updates host, clears preview selection, and persists to project JSON', async () => {
    const r = await probe(['select-layer:cam', 'click:lock:cam'], { ms: 6500, editing: true, hostDescribe: () => ({ kind: 'host', available: true }) });
    assert.deepEqual(r.done, [true, true]);
    assert.ok(r.calls.some(([m, p]) => m === 'layers.setLocked' && p.layer === 'cam' && p.locked === true), 'layers.setLocked(true) called');
    assert.equal(r.s.layers.find((l) => l.id === 'cam').locked, true, 'locked state reflected in store.layers');
    assert.equal(r.doc().scenes[0].layers.find((l) => l.id === 'cam').locked, true, 'locked: true saved into project JSON');
    assert.equal(validateProject(r.doc()).ok, true);
    assert.deepEqual(r.calls.filter(([m]) => m === 'preview.select').at(-1)[1], { canvas: 'h' }, 'locking clears preview selection');
    // Toggling again unlocks and removes locked from project JSON.
    const u = await probe(['click:lock:cam', 'click:lock:cam'], { ms: 6500, hostDescribe: () => ({ kind: 'host', available: true }) });
    assert.deepEqual(u.done, [true, true]);
    assert.equal(u.s.layers.find((l) => l.id === 'cam').locked, false);
    assert.equal(u.doc().scenes[0].layers.find((l) => l.id === 'cam').locked, undefined, 'locked omitted when unlocked');
  });

  // ---------------------------------------------------------------- add windows and the trash button (twins of studio-qt-shell)
  test('Add layer: a text layer and a camera layer are added with scene editing off; saved, sent to the host, the new one selected', async () => {
    const r = await probe(['click:addLayer', 'click:kind:text', 'type:addText=Be right back', 'click:addLayerOk',
      'click:addLayer', 'click:kind:capture', 'click:choice:0', 'click:addLayerOk'], { ms: 12000 });
    assert.ok(r.done.every(Boolean), JSON.stringify(r.p.actions));
    const doc = r.doc();
    assert.deepEqual(doc.scenes[0].layers.slice(3).map((l) => [l.type, l.name]), [['text', 'Be right back'], ['capture', 'Face camera']]);
    assert.equal(validateProject(doc).ok, true);
    assert.equal(r.calls.filter(([m]) => m === 'layers.addFromProject').length, 2);
    assert.equal(r.s.selected, doc.scenes[0].layers[4].id, 'the camera layer is selected');
    assert.notEqual(node(r.p, 'addLayerBox')?.opened, true, 'the window closed after Add');
  });
  test('Add layer: a colour needs #RRGGBB; a wrong entry keeps the window open with the reason and sends nothing', async () => {
    const r = await probe(['click:addLayer', 'click:kind:color', 'click:addLayerOk', 'type:addText=red', 'click:addLayerOk']);
    assert.ok(r.done.every(Boolean), JSON.stringify(r.p.actions));
    assert.equal(node(r.p, 'addLayerBox').opened, true, 'still open after "red"');
    assert.equal(node(r.p, 'addAbout').text, 'Colour must look like #RRGGBB.');
    assert.equal(r.calls.filter(([m]) => m === 'layers.addFromProject').length, 0, 'nothing was added');
    assert.equal(r.doc().scenes[0].layers.length, 3);
  });
  test('Add scene: the + opens a name box that says which canvases it is made on; Add stays off until a name is typed', async () => {
    const r = await probe(['click:addScene']);
    assert.equal(node(r.p, 'addSceneWhere').text, 'The scene is made on every canvas of the project: H + V.');
    assert.equal(node(r.p, 'addSceneOk').enabled, false);
  });
  test('layer list: while live the trash button is greyed and says why; a click deletes nothing', async () => {
    const r = await probe(['select-layer:chat', 'click:deleteLayer'], { live: true });
    const del = node(r.p, 'deleteLayer');
    assert.equal(del.enabled, false);
    assert.equal(r.d['click:deleteLayer'], false, 'a greyed button takes no click');
    assert.equal(r.s.layerPanel.deleteTip, 'Not while live');
    assert.equal(r.calls.filter(([m]) => m === 'layers.remove').length, 0);
  });

  // ---------------------------------------------------------------- volume (D330)
  test('volume: a typed dB + Enter sends mixer.setVolume once; the wheel does nothing without focus and steps one dB a notch with it', async () => {
    // -10: the fake's game is at -6 already, and the same value again sends nothing (B5, 2026-11-18)
    const r = await probe(['volume-type:scene-1/game:-10', 'wheel:3:nofocus:vol:scene-1/game:slider', 'wheel:-2:focus:vol:scene-1/game:slider']);
    assert.deepEqual(r.done, [true, true, true]);
    const sent = r.calls.filter(([m, x]) => m === 'mixer.setVolume' && x.id === 'scene-1/game').map(([, x]) => x.db);
    assert.equal(sent[0], -10, 'typed -10');
    assert.equal(sent.at(-1), -12, 'two notches down from -10 with focus: ' + sent);
    assert.equal(sent.length, 2, 'the unfocused wheel sent nothing: ' + sent);
  });
  // Twins of studio-qt-shell's shared-slider tests (D330), with real mouse and key events (drag:, key:).
  test('shared slider: a click jumps to the value, a typed value + Enter sets it, a key steps; each reaches the host', async () => {
    const S = 'lookSlider:rounded/radius:slider';
    const r = await probe(['select-layer:cam', 'look:rounded:on', `drag:0.9:${S}`, 'look-set:rounded:radius:12', `key:Right:${S}`], { ms: 9000 });
    assert.ok(r.done.every(Boolean), JSON.stringify(r.p.actions));
    const radii = r.calls.filter(([m]) => m === 'layers.setEffects').map(([, x]) => x.effects.find((e) => e.type === 'rounded')?.radius);
    assert.ok(radii.some((v) => v > 12 + 1), `the click jumped far along the track: ${radii}`);
    assert.ok(radii.includes(12), `typed 12: ${radii}`);
    assert.equal(radii.at(-1), 13, `Right stepped one up from 12: ${radii}`);
  });
  test('shared slider: a volume click sends mixer.setVolume once on release; press, hold and drag commits once on release', async () => {
    const S = 'vol:scene-1/game:slider';
    const r = await probe([`drag:0.25:${S}`, `drag:0.25~0.75:${S}`], { ms: 7000 });
    assert.ok(r.done.every(Boolean), JSON.stringify(r.p.actions));
    const sent = r.calls.filter(([m, x]) => m === 'mixer.setVolume' && x.id === 'scene-1/game').map(([, x]) => x.db);
    // -60..+12 dB since B5 (2026-11-18): a quarter is -42, three quarters -6
    assert.deepEqual(sent, [-42, -6], `a quarter of -60..+12 dB, then only the released value: ${sent}`);
  });

  // ---------------------------------------------------------------- layer menu
  test('layer menu: items, keys and tips; Delete needs no flag; the list has its keys', async () => {
    const r = await probe(['select-layer:game', 'layer-menu:show']);
    assert.deepEqual(r.done, [true, true]);
    const m = r.s.layerPanel.menu;
    assert.equal(m.open, true);
    assert.deepEqual(m.items.map((i) => i.text), ['Add layer…', 'Duplicate', 'Rename…', 'Hide', 'Move up', 'Move down', 'Move to top', 'Move to bottom', 'Copy look', 'Paste look', 'Delete…']);
    const b = by(m.items);
    assert.deepEqual([b.duplicate.keys, b.rename.keys, b.delete.keys, b.copylook.keys, b.pastelook.keys], ['Ctrl+D', 'F2', 'Del', 'Ctrl+Shift+C', 'Ctrl+Shift+V']);
    assert.equal(b.duplicate.enabled, true, 'duplicate needs no flag');
    assert.deepEqual([b.delete.enabled, b.delete.tip], [true, ''], 'D330: delete needs no flag');
    assert.deepEqual([b.pastelook.enabled, b.pastelook.tip], [false, 'Copy a look first']);
    assert.deepEqual([b.down.enabled, b.up.enabled, b.bottom.enabled, b.top.enabled], [false, true, false, true], 'game is the bottom layer');
    assert.deepEqual(r.s.layerPanel.keys.slice().sort(), ['Ctrl+D', 'Ctrl+Shift+C', 'Ctrl+Shift+V', 'Del', 'F2']);
    assert.deepEqual(r.s.scenePanel.keys.slice().sort(), ['Del', 'F2']);
  });

  test('layer menu: Duplicate puts the copy right above the source, saves the project and selects the copy', async () => {
    const r = await probe(['select-layer:game', 'layer-menu:duplicate']);
    assert.deepEqual(r.done, [true, true]);
    assert.deepEqual(names(await r.layersOf()), ['Chat overlay', 'Camera', 'Game capture copy', 'Game capture'], 'top first');
    assert.equal(r.s.selected, 'game-copy');
    assert.deepEqual(r.calls.map(([m]) => m).filter((m) => m.endsWith('FromProject')), ['layers.addFromProject', 'layers.orderFromProject']);
    assert.deepEqual(ids(r.doc()), ['game', 'game-copy', 'cam', 'chat']);
    assert.equal(validateProject(r.doc()).ok, true);
    assert.match(r.s.note, /layer\.duplicate/);
  });

  test('layer menu: Rename opens a name box with the current name; the new name shows in the list and is saved', async () => {
    const r = await probe(['select-layer:cam', 'layer-menu:rename', 'type:renameName=Facecam big', 'click:renameOk']);
    assert.deepEqual(r.done, [true, true, true, true]);
    assert.deepEqual(r.s.layers.map((l) => l.name).reverse(), ['Chat overlay', 'Facecam big', 'Game capture'], 'the list shows the new name at once');
    assert.equal(r.doc().scenes[0].layers[1].name, 'Facecam big');
    const open = await probe(['select-layer:cam', 'layer-menu:rename']);
    assert.equal(node(open.p, 'renameBox').opened, true);
    assert.equal(node(open.p, 'renameName').text, 'Camera');
    const same = await probe(['select-layer:cam', 'layer-menu:rename', 'type:renameName=Camera', 'click:renameOk']);
    assert.equal(same.calls.filter(([m]) => m.endsWith('FromProject')).length, 0, 'an unchanged name sends nothing');
    assert.equal(same.doc().scenes[0].layers[1].name, 'Camera');
  });

  test('layer menu: Move to top and bottom are saved into the project; Show/Hide uses the host call', async () => {
    const r = await probe(['select-layer:game', 'layer-menu:top', 'layer-menu:visible', 'select-layer:chat', 'layer-menu:bottom']);
    assert.ok(r.done.every(Boolean), JSON.stringify(r.p.actions));
    assert.equal(r.calls.filter(([m]) => m === 'layers.move').length, 0, 'project layers: no live-only move');
    assert.equal(r.calls.filter(([m]) => m === 'layers.orderFromProject').length, 2);
    assert.deepEqual(ids(r.doc()), ['chat', 'cam', 'game'], 'bottom first: game on top, chat at the bottom');
    assert.deepEqual(r.calls.filter(([m]) => m === 'layers.setVisible').map(([, x]) => [x.layer, x.visible]), [['game', false]]);
  });

  test('layer menu: Move up and Move down each shift one place', async () => {
    const r = await probe(['select-layer:game', 'layer-menu:up', 'select-layer:chat', 'layer-menu:down']);
    assert.ok(r.done.every(Boolean), JSON.stringify(r.p.actions));
    // game up: cam, game, chat; chat down: cam, chat, game
    assert.deepEqual(ids(r.doc()), ['cam', 'chat', 'game']);
  });

  test('layer reorder by drag: a row moved to the top or bottom is saved; a layer the project lacks moves live-only', async () => {
    // rows top first: Chat overlay (0), Camera (1), Game capture (2)
    const r = await probe(['layer-drag:2:0', 'layer-drag:1:2']);
    assert.deepEqual(r.done, [true, true]);
    assert.deepEqual(ids(r.doc()), ['chat', 'cam', 'game']);
    assert.equal(r.calls.filter(([m]) => m === 'layers.orderFromProject').length, 2);
    const q = await probe(['layer-drag:2:0'], { project: false });
    assert.deepEqual(q.done, [true]);
    assert.equal(q.calls.filter(([m]) => m === 'layers.move').length, 1, 'no project file: the live-only host move');
    const same = await probe(['layer-drag:1:1']);
    assert.deepEqual(same.done, [false], 'a row dropped where it was moves nothing');
  });

  test('layer reorder: a layer the project lacks falls back to the host move, with the layer that was dragged', async () => {
    const r = await probe(['layer-drag:0:2'], { editProject: (doc) => { doc.scenes[0].layers = doc.scenes[0].layers.filter((l) => l.id !== 'chat'); } });
    assert.deepEqual(r.done, [true]);
    assert.deepEqual(r.calls.filter(([m]) => m === 'layers.move').map(([, x]) => [x.scene, x.layer, x.index]), [['scene-1', 'chat', 0]]);
    assert.equal(r.calls.filter(([m]) => m === 'layers.orderFromProject').length, 0);
  });

  test('layer menu: Copy look then Paste look sets the same effects on another layer through layers.setEffects', async () => {
    const seed = (f) => f.call('layers.setEffects', { scene: 'scene-1', layer: 'cam', effects: [{ type: 'rounded', radius: 40 }] });
    const r = await probe(['select-layer:cam', 'layer-menu:copylook', 'select-layer:game', 'layer-menu:pastelook'], { seed });
    assert.ok(r.done.every(Boolean), JSON.stringify(r.p.actions));
    assert.deepEqual(r.s.edit.lookClip, [{ type: 'rounded', radius: 40 }]);
    const list = await r.layersOf();
    assert.deepEqual(list.find((l) => l.id === 'game').effects, [{ type: 'rounded', radius: 40 }]);
    assert.deepEqual(list.find((l) => l.id === 'cam').effects, [{ type: 'rounded', radius: 40 }]);
    assert.match(r.s.note, /^Look applied\./);
    const none = await probe(['select-layer:game', 'layer-menu:pastelook']);
    assert.deepEqual(none.done, [true, false], 'Paste look is greyed until a look is copied');
  });

  test('layer menu: Delete removes the layer from the host and the project on the click, no flag, no question', async () => {
    const r = await probe(['select-layer:chat', 'layer-menu:delete']);
    assert.ok(r.done.every(Boolean));
    assert.deepEqual(names(await r.layersOf()), ['Camera', 'Game capture']);
    assert.equal(r.calls.filter(([m]) => m === 'layers.remove').length, 1, 'one click, one delete');
    assert.deepEqual(ids(r.doc()), ['game', 'cam']);
  });

  test('layer keys: Ctrl+D duplicates, Del deletes, F2 opens the rename box, Ctrl+Shift+C and V copy and paste a look', async () => {
    const seed = (f) => f.call('layers.setEffects', { scene: 'scene-1', layer: 'cam', effects: [{ type: 'rounded', radius: 12 }] });
    const r = await probe(['select-layer:cam', 'layer-key:Ctrl+Shift+C', 'select-layer:game', 'layer-key:Ctrl+Shift+V', 'layer-key:Ctrl+D', 'layer-key:F2'], { seed });
    assert.ok(r.done.every(Boolean), JSON.stringify(r.p.actions));
    const list = await r.layersOf();
    assert.deepEqual(list.find((l) => l.id === 'game').effects, [{ type: 'rounded', radius: 12 }]);
    assert.ok(list.some((l) => l.id === 'game-copy'), 'Ctrl+D made the copy');
    assert.equal(node(r.p, 'renameBox').opened, true, 'F2 on the selected layer (the copy)');
    assert.equal(node(r.p, 'renameName').text, 'Game capture copy');
    const d = await probe(['select-layer:chat', 'layer-key:Del']);
    assert.deepEqual(names(await d.layersOf()), ['Camera', 'Game capture']);
    const un = await probe(['layer-key:Ctrl+D', 'layer-key:F2']);
    assert.match(un.s.note, /^Select a layer first\./);
    assert.notEqual(node(un.p, 'renameBox')?.opened, true, 'no rename box (never made: dialogs are made on first use, LazyDialog)');
  });

  test('right-click on empty space offers only Add layer; Add layer in the menu opens the add window', async () => {
    const r = await probe(['layer-menu:blank']);
    assert.deepEqual(r.s.layerPanel.menu.items.map((i) => [i.id, i.text, i.enabled]), [['add', 'Add layer…', true]]);
    const a = await probe(['layer-menu:show', 'layer-menu:add']);
    assert.deepEqual(a.done, [true, true]);
    assert.equal(node(a.p, 'addLayerBox')?.opened ?? true, true);
  });

  test('while live: Add, Duplicate, Rename and Delete are greyed with "Not while live"; Show/Hide, Move and Copy stay on', async () => {
    const r = await probe(['select-layer:game', 'layer-menu:show', 'layer-menu:duplicate'], { live: true });
    assert.equal(r.s.live, true);
    const b = by(r.s.layerPanel.menu.items);
    for (const id of ['add', 'duplicate', 'rename', 'delete']) assert.deepEqual([id, b[id].enabled, b[id].tip], [id, false, 'Not while live']);
    for (const id of ['visible', 'up', 'copylook']) assert.equal(b[id].enabled, true, id);
    assert.deepEqual(r.done, [true, true, false], 'a greyed item does nothing');
    assert.equal(r.s.layers.length, 3);
    const k = await probe(['select-layer:game', 'layer-key:Ctrl+D'], { live: true });
    assert.match(k.s.note, /^Not while live\./);
    assert.equal(k.s.layers.length, 3);
  });

  // ---------------------------------------------------------------- scene menu
  test('scene menu: Duplicate scene copies it with its layers; Rename changes the name; both without a flag', async () => {
    const r = await probe(['select-scene:scene-2', 'scene-menu:duplicate', 'select-scene:scene-2', 'scene-menu:rename', 'type:renameName=Intro', 'click:renameOk']);
    assert.ok(r.done.every(Boolean), JSON.stringify(r.p.actions));
    assert.equal(r.s.scenes.length, 4);
    assert.ok(r.s.scenes.some((n) => n.startsWith('Intro')), JSON.stringify(r.s.scenes));
    assert.ok(r.s.scenes.some((n) => n.startsWith('Starting soon copy')), JSON.stringify(r.s.scenes));
    assert.deepEqual(r.doc().scenes.map((s) => s.id), ['scene-1', 'scene-2', 'scene-2-copy']);
    assert.equal(r.doc().scenes[2].layers.length, 1);
    assert.equal((await r.layersOf('scene-2-copy')).length, 1, 'the layers reached the host');
  });

  test('scene menu: items for a scene, Delete greyed without the flag and for the active scene; with the flag it removes another scene', async () => {
    const off = await probe(['select-scene:scene-2', 'scene-menu:show']);
    assert.deepEqual(off.s.scenePanel.menu.items.map((i) => [i.text, i.enabled]), [['Add scene…', true], ['Add layer…', true], ['Music…', true], ['Rename…', true], ['Duplicate scene', true], ['Look', true], ['Delete…', false]]);
    assert.equal(off.s.scenePanel.menu.items.find((i) => i.id === 'delete').tip, 'Turn on scene editing in Settings > Editing');
    assert.equal(off.s.scenePanel.menu.items.find((i) => i.id === 'rename').keys, 'F2');
    const on = await probe(['select-scene:scene-1', 'scene-menu:delete', 'select-scene:scene-2', 'scene-menu:delete'], { flags: ['scene-edit'] });
    assert.deepEqual(on.done, [true, false, true, true], 'the active scene cannot be deleted');
    assert.equal(on.s.scenes.length, 2);
    assert.deepEqual(on.doc().scenes.map((s) => s.id), ['scene-1']);
    const act = await probe(['select-scene:scene-1', 'scene-menu:show'], { flags: ['scene-edit'] });
    assert.equal(by(act.s.scenePanel.menu.items).delete.tip, 'Switch to another scene first');
  });

  test('scene menu: Look is a submenu (No look, then the looks; flag realism-look, on by default); one click puts the look on this scene (D454, no copy)', async () => {
    const off = await probe(['select-scene:scene-1', 'scene-menu:show'], { flagsOff: ['realism-look'] });
    assert.ok(!off.s.scenePanel.menu.items.some((i) => i.id === 'realism'));
    const on = await probe(['select-scene:scene-1', 'scene-menu:show']);
    assert.deepEqual(on.s.scenePanel.menu.items.map((i) => i.id), ['addscene', 'add', 'music', 'rename', 'duplicate', 'realism', 'delete']);
    const row = by(on.s.scenePanel.menu.items).realism;
    assert.deepEqual([row.text, row.keys, row.enabled], ['Look', '›', true], 'a submenu row');
    const looks = on.s.scenePanel.menu.looks;
    assert.deepEqual(looks.map((i) => i.id), ['none', ...loadLooks().map((l) => l.id)], 'No look, then one row per look, Filmic first');
    assert.deepEqual(looks.map((i) => i.text), ['No look', ...loadLooks().map((l) => l.name)]);
    assert.ok(looks.every((i) => i.enabled && i.tip.length > 10), 'each row says what the look does');
    // a scene with no game capture: the click reaches the route and the refusal is said in plain words
    const none = await probe(['select-scene:scene-1', 'scene-menu:realism:cinematic']);
    assert.deepEqual(none.done, [true, true]);
    assert.equal(none.s.note, 'Not done: This scene shows no game capture, so there is nothing to grade.');
    assert.equal(none.s.scenes.length, 3);
    // a project whose scene shows the game capture card: one click on a look grades this scene's game layers, no new scene
    const withCard = (doc) => {
      doc.devices.push({ id: 'card', kind: 'capture-card', name: 'Card', match: { name: 'Card' } });
      const pl = { h: { visible: true, x: 0, y: 0, width: 1920, height: 1080 }, v: { visible: true, x: 0, y: 0, width: 1080, height: 608 } };
      doc.scenes[0].layers.push({ id: 'gamecard', type: 'capture', name: 'Game card', source: { device: 'card' }, placements: pl });
    };
    const run = await probe(['select-scene:scene-1', 'scene-menu:realism:dark-cinematic'], { editProject: withCard });
    assert.deepEqual(run.done, [true, true]);
    assert.match(run.s.note, /^Look Dark cinematic on this scene \(1 game layer\(s\)\)/);
    const saved = run.doc();
    assert.equal(saved.scenes.length, menuProject().scenes.length, 'no new scene in the project');
    assert.ok(!run.calls.some(([m]) => m === 'scenes.create'), 'no new scene in the host');
    assert.ok((saved.scenes[0].layers.find((l) => l.id === 'gamecard').effects ?? []).some((e) => e.type === 'lut' && e.file.rel === 'look-dark-cinematic.cube'), 'the scene itself has the look');
    // D517 L4b: the look goes to the host as one layers.setEffectsMany call (every layer on the same frame)
    assert.ok(run.calls.some(([m, p]) => m === 'layers.setEffectsMany' && p.items?.some((it) => it.layer === 'gamecard')), 'the host got the effects');
    // while live the rows are greyed and a click does nothing
    const live = await probe(['select-scene:scene-1', 'scene-menu:show', 'scene-menu:realism:cinematic'], { live: true, editProject: withCard });
    assert.equal(by(live.s.scenePanel.menu.items).realism.enabled, false);
    assert.deepEqual(live.done, [true, true, false]);
  });

  test('scene menu: Look ends with New look from a reference…; one click opens the box, Make look saves an own look that joins the menu (RL5)', async () => {
    const on = await probe(['select-scene:scene-1', 'scene-menu:show']);
    assert.deepEqual(on.s.scenePanel.menu.newLook, { text: 'New look from a reference…', enabled: true, shown: true, tip: on.s.scenePanel.menu.newLook.tip });
    assert.match(on.s.scenePanel.menu.newLook.tip, /screenshot or short video/);
    assert.equal(on.s.lookRef.open, false, 'not made before it is asked for');
    // a synthetic picture with a blue-teal cast (24-bit BMP written here; nothing from a real file)
    const refDir = mkdtempSync(path.join(os.tmpdir(), 'ujw-rl5-qml-')); dirs.push(refDir);
    const pic = path.join(refDir, 'ref.bmp');
    const w = 64, h = 36, row = w * 3, buf = Buffer.alloc(54 + row * h);
    buf.write('BM', 0); buf.writeUInt32LE(buf.length, 2); buf.writeUInt32LE(54, 10); buf.writeUInt32LE(40, 14); buf.writeInt32LE(w, 18); buf.writeInt32LE(h, 22);
    buf.writeUInt16LE(1, 26); buf.writeUInt16LE(24, 28); buf.writeUInt32LE(row * h, 34);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const v = 40 + Math.round((175 * x) / (w - 1)), o = 54 + y * row + x * 3; buf[o] = v + 18; buf[o + 1] = v + 6; buf[o + 2] = v - 14; }
    writeFileSync(pic, buf);
    const r = await probe(['select-scene:scene-1', 'scene-menu:newlook', `type:lookRefFile=${pic}`, 'type:lookRefName=Snow test', 'click:lookRefMake'], { ms: 14000 });
    assert.deepEqual(r.done, [true, true, true, true, true], JSON.stringify(r.p.actions));
    assert.equal(r.s.lookRef.open, true);
    assert.match(r.s.lookRef.result, /^Saved as “Snow test”\. Its colour comes from your file; glow, grain, vignette and detail start from [A-Z]/, r.s.lookRef.result);
    assert.match(node(r.p, 'lookRefHint').text, /built-in look whose colour is nearest/);
    assert.match(node(r.p, 'lookRefHint').text, /Nothing from your file is copied, kept or posted/);
    const looks = r.s.scenePanel.menu.looks;
    assert.deepEqual(looks.map((l) => l.id), ['none', ...loadLooks().map((l) => l.id), 'user-snow-test'], 'the own look is the last row');
    // while live the submenu (and so the entry) is greyed
    const live = await probe(['select-scene:scene-1', 'scene-menu:show', 'scene-menu:newlook'], { live: true });
    assert.equal(live.s.scenePanel.menu.newLook.enabled, false);
    assert.deepEqual(live.done, [true, true, false]);
  });

  test('scene menu on empty space offers only Add scene; Add layer acts on the scene the menu was opened on', async () => {
    const b = await probe(['scene-menu:blank']);
    assert.deepEqual(b.s.scenePanel.menu.items.map((i) => [i.id, i.text, i.enabled]), [['addscene', 'Add scene…', true]]);
    const c = await probe(['select-scene:scene-2', 'scene-menu:add', 'click:kind:text', 'type:addText=Hi', 'click:addLayerOk']);
    assert.ok(c.done.every(Boolean), JSON.stringify(c.p.actions));
    assert.equal(c.doc().scenes[1].layers.length, 2, 'the scene the menu was opened on (Starting soon), not the active one');
    assert.equal(c.doc().scenes[0].layers.length, 3);
  });

  test('scene keys: F2 opens the rename box for the current scene, Del deletes it (scene editing on, never the active scene)', async () => {
    const f = await probe(['select-scene:scene-2', 'scene-key:F2']);
    assert.deepEqual(f.done, [true, true]);
    assert.equal(node(f.p, 'renameBox').opened, true);
    assert.equal(node(f.p, 'renameName').text, 'Starting soon');
    const d = await probe(['select-scene:scene-2', 'scene-key:Del'], { flags: ['scene-edit'] });
    assert.deepEqual(d.doc().scenes.map((s) => s.id), ['scene-1']);
    const off = await probe(['select-scene:scene-2', 'scene-key:Del']);
    assert.match(off.s.note, /scene editing/);
  });

  test('command palette: Undo, Rename and Duplicate commands run the same functions as the menus', async () => {
    const type = (t) => `palette-type:${encodeURIComponent(t)}`;
    const r = await probe(['palette-open', type('duplicate this scene'), 'palette-run']);
    assert.deepEqual(r.done, [true, true, true]);
    assert.ok(r.s.scenes.some((n) => n.startsWith('Gameplay copy')), JSON.stringify(r.s.scenes));
    const u = await probe(['click:eye:chat', 'palette-open', type('undo'), 'palette-run']);
    assert.equal((await u.layersOf()).find((l) => l.id === 'chat').visible, false, 'undone from the palette');
    const l = await probe(['select-layer:cam', 'palette-open', type('rename the selected layer'), 'palette-run']);
    assert.equal(node(l.p, 'renameBox').opened, true);
    const none = await probe(['palette-open', type('selected layer')]);
    assert.deepEqual(none.s.palette.items, [], 'layer commands need a selected layer');
  });

  test('while live: the scene menu items are greyed with "Not while live"; scene keys say so', async () => {
    const r = await probe(['select-scene:scene-2', 'scene-menu:show', 'scene-menu:duplicate'], { live: true, flags: ['scene-edit'] });
    const b = by(r.s.scenePanel.menu.items);
    for (const id of ['addscene', 'add', 'rename', 'duplicate', 'delete']) assert.deepEqual([id, b[id].enabled, b[id].tip], [id, false, 'Not while live']);
    assert.deepEqual(r.done, [true, true, false]);
    const k = await probe(['select-scene:scene-2', 'scene-key:F2'], { live: true });
    assert.match(k.s.note, /^Not while live\./);
    assert.notEqual(node(k.p, 'renameBox')?.opened, true, 'no rename box (never made: dialogs are made on first use, LazyDialog)');
  });

  // ---------------------------------------------------------------- Track B fixes (empty-canvas deselect, lock/overlay guards, screen/window, over-crop, narrow V preview)
  test('empty-canvas click clears LayersPanel & Inspector selection, exits Element Edit Mode, and clicking the same layer row re-selects it on preview', async () => {
    let firstSentAt = 0;
    let pollsAfterClear = 0;
    const cleared = () => firstSentAt > 0 && Date.now() - firstSentAt > 1000;
    const deselected = await probe(['select-layer:cam'], {
      ms: 6500,
      hostCall: (m, p) => { if (m === 'preview.select' && p?.layer === 'cam' && !firstSentAt) firstSentAt = Date.now(); return undefined; },
      hostStatus: () => {
        if (cleared()) pollsAfterClear++;
        return { previewEditing: true, previewSelection: cleared() ? sel(1, 0, null, null) : sel(0, 0, null, null) };
      },
    });
    assert.ok(pollsAfterClear >= 1, `status polled after empty-canvas click (${pollsAfterClear})`);
    assert.equal(deselected.s.selected, '', 'empty-canvas click clears selected layer');
    assert.equal(deselected.s.inspector.editable, false, 'Inspector deselects on empty-canvas click');
    assert.equal(selects(deselected.calls, 'cam').length, 1);

    // Re-selecting the same layer row sends preview.select again because pSelSent was reset.
    let sentA = 0;
    let reSelected = false;
    const clear2 = () => sentA > 0 && Date.now() - sentA > 1000;
    const reselect = await probe(['select-layer:cam', 'gl-wait', 'gl-wait', 'gl-wait', 'select-layer:cam'], {
      ms: 10500,
      hostCall: (m, p) => {
        if (m === 'preview.select' && p?.layer === 'cam') {
          if (!sentA) sentA = Date.now();
          else if (clear2()) reSelected = true;
        }
        return undefined;
      },
      hostStatus: () => ({
        previewEditing: true,
        previewSelection: reSelected
          ? sel(1, 0, { scene: 'scene-1', layer: 'cam' }, null)
          : (clear2() ? sel(1, 0, null, null) : sel(0, 0, null, null)),
      }),
    });
    assert.equal(reselect.s.selected, 'cam');
    assert.equal(selects(reselect.calls, 'cam').length, 2, 'clicking the same row after empty-canvas deselect re-selects on preview');

    // Empty-canvas click while Elements H is selected exits Element Edit Mode cleanly.
    let elSentAt = 0;
    const elClear = () => elSentAt > 0 && Date.now() - elSentAt > 1000;
    const elDrop = await probe(['select-layer:elements-h'], {
      ms: 7000,
      flags: ['elements'],
      hostCall: (m, p) => {
        if (m === 'layers.list' && p?.scene === 'scene-1') {
          return {
            scene: 'scene-1', canvas: 'H',
            layers: [
              { id: 'cam', name: 'Camera', visible: true, placement: { visible: true, x: 1440, y: 40, width: 440, height: 248 } },
              { id: 'elements-h', name: 'Elements H', visible: true, overlayHost: true, overlayRel: 'ujwalam-elements/index.html',
                placement: { visible: true, x: 0, y: 0, width: 1920, height: 1080 } },
            ],
          };
        }
        if (m === 'preview.setElementBoxes' && p?.canvas === 'H' && p?.active === true && !elSentAt) elSentAt = Date.now();
        return undefined;
      },
      hostStatus: () => ({ previewEditing: true, previewSelection: elClear() ? sel(1, 0, null, null) : sel(0, 0, null, null) }),
    });
    const elCalls = elDrop.calls.filter(([m, p]) => m === 'preview.setElementBoxes' && p?.canvas === 'H').map(([, p]) => p.active);
    const onIdx = elCalls.indexOf(true);
    assert.ok(onIdx >= 0 && elCalls.slice(onIdx + 1).includes(false), `expected Element Edit Mode on then off after empty-canvas deselect: ${JSON.stringify(elCalls)}`);
    assert.equal(elDrop.s.selected, '');
  });

  test('lock and overlay-host guards: locked layers block nudge & Inspector (keeping Undo working), and hidden/locked Elements H stays out of Element Edit Mode', async () => {
    // Locked layer: Inspector non-editable with locked message, inspector-apply and nudge blocked; unlock/Undo after lock still works.
    const lk = await probe(['select-layer:cam', 'click:lock:cam', 'key:Right', 'inspector-apply'], { ms: 7000, editing: true });
    assert.equal(lk.done[0], true);
    assert.equal(lk.done[1], true);
    assert.equal(lk.done[2], false, 'arrow-key nudge refused on locked layer');
    assert.equal(lk.done[3], false, 'Inspector apply refused on locked layer');
    assert.equal(lk.s.inspector.editable, false);
    assert.equal(lk.s.inspector.locked, true);
    assert.equal(lk.s.inspector.empty, 'Camera is locked. Unlock it in Layers to edit its placement.');
    assert.equal(lk.calls.filter(([m]) => m === 'layers.setPlacement').length, 0);

    // Move a layer, then lock it, then Undo (Ctrl+Z) must still work cleanly.
    const movedLockedUndo = await probe(['select-layer:cam', 'key:Shift+Right', 'click:lock:cam', 'key:Ctrl+Z'], { ms: 7500, editing: true });
    assert.ok(movedLockedUndo.done.every(Boolean), JSON.stringify(movedLockedUndo.p.actions));
    assert.equal((await movedLockedUndo.layersOf()).find((l) => l.id === 'cam').placement.x, 1440, 'Ctrl+Z restored placement even after layer was locked');

    // Overlay hosts block nudge even with previewEditing on, and hidden/locked Elements H never enters Element Edit Mode.
    const hostList = (vis, locked) => ({
      scene: 'scene-1', canvas: 'H',
      layers: [
        { id: 'cam', name: 'Camera', visible: true, placement: { visible: true, x: 1440, y: 40, width: 440, height: 248 } },
        { id: 'elements-h', name: 'Elements H', visible: vis, ...(locked ? { locked: true } : {}), overlayHost: true, overlayRel: 'ujwalam-elements/index.html',
          placement: { visible: vis, x: 0, y: 0, width: 1920, height: 1080 } },
        { id: 'live-fx-h', name: 'Live FX H', visible: true, overlayHost: true, overlayRel: 'ujwalam-live-fx/index.html',
          placement: { visible: true, x: 0, y: 0, width: 1920, height: 1080 } },
      ],
    });
    const ov = await probe(['select-layer:elements-h', 'key:Right', 'select-layer:live-fx-h', 'key:Right'], {
      ms: 7500,
      flags: ['elements'],
      hostStatus: () => ({ previewEditing: true, previewSelection: sel(0, 0, null, null) }),
      hostCall: (m, p) => (m === 'layers.list' && p?.scene === 'scene-1' ? hostList(true, true) : undefined),
    });
    assert.deepEqual(ov.done, [true, false, true, false], 'nudge blocked on Elements H and Live FX H overlay hosts');
    assert.equal(ov.calls.filter(([m]) => m === 'layers.setPlacement').length, 0);
    const elOnCalls = ov.calls.filter(([m, p]) => m === 'preview.setElementBoxes' && p?.active === true);
    assert.equal(elOnCalls.length, 0, 'locked Elements H never activates Element Edit Mode');

    const hid = await probe(['select-layer:elements-h'], {
      ms: 5500,
      flags: ['elements'],
      hostStatus: () => ({ previewEditing: true, previewSelection: sel(0, 0, null, null) }),
      hostCall: (m, p) => (m === 'layers.list' && p?.scene === 'scene-1' ? hostList(false, false) : undefined),
    });
    assert.equal(hid.calls.filter(([m, p]) => m === 'preview.setElementBoxes' && p?.active === true).length, 0, 'hidden Elements H never activates Element Edit Mode');

    // Locking or hiding active Elements H immediately turns Element Edit Mode off.
    let elState = { visible: true, locked: false };
    const toggleOff = await probe(['select-layer:elements-h', 'click:lock:elements-h', 'click:lock:elements-h', 'click:eye:elements-h'], {
      ms: 8500,
      flags: ['elements'],
      hostStatus: () => ({ previewEditing: true, previewSelection: sel(0, 0, null, null) }),
      hostCall: (m, p) => {
        if (m === 'layers.list' && p?.scene === 'scene-1') return hostList(elState.visible, elState.locked);
        if (m === 'layers.setLocked' && p?.layer === 'elements-h') { elState.locked = p.locked === true; return { scene: p.scene, layer: p.layer, locked: elState.locked }; }
        if (m === 'layers.setVisible' && p?.layer === 'elements-h') { elState.visible = p.visible === true; return { ok: true }; }
        return undefined;
      },
    });
    const seq = toggleOff.calls.filter(([m, p]) => m === 'preview.setElementBoxes' && p?.canvas === 'H').map(([, p]) => p.active);
    assert.deepEqual(seq, [true, false, true, false], `Element Edit Mode follows live lock/hide transitions: ${JSON.stringify(seq)}`);
  });

  test('Add layer exposes Screen and Window targets from capture.listTargets and adds both cleanly', async () => {
    const r = await probe([
      'click:addLayer', 'click:kind:screen', 'click:choice:0', 'click:addLayerOk',
      'click:addLayer', 'click:kind:window', 'click:choice:0', 'click:addLayerOk',
    ], { ms: 12000 });
    assert.ok(r.done.every(Boolean), JSON.stringify(r.p.actions));
    const doc = r.doc();
    const added = doc.scenes[0].layers.slice(3);
    assert.deepEqual(added.map((l) => l.type), ['screen', 'window']);
    assert.deepEqual(added[0].source, { display: 'display-1' });
    assert.deepEqual(added[1].source, { window: 'Example App:ExampleClass:example.exe' });
    assert.equal(validateProject(doc).ok, true);
    assert.equal(r.calls.filter(([m]) => m === 'capture.listTargets').length >= 2, true);
  });

  test('Inspector clamps over-crops to live source width/height minus one while keeping unchanged opposite side', async () => {
    const camCrop = { left: 1000, top: 0, right: 500, bottom: 100 };
    const r = await probe([
      'select-layer:cam', 'inspector-set:left:2500', 'inspector-apply',
      'inspector-set:top:1500', 'inspector-apply',
    ], {
      ms: 7500,
      hostCall: (m, p) => {
        if (m === 'layers.list' && p?.scene === 'scene-1') {
          return {
            scene: 'scene-1', canvas: 'H',
            layers: [{ id: 'cam', name: 'Camera', visible: true, width: 1920, height: 1080,
              placement: { visible: true, x: 1440, y: 40, width: 440, height: 248, crop: { ...camCrop } } }],
          };
        }
        if (m === 'layers.setPlacement' && p?.layer === 'cam') {
          if (p.placement?.crop) Object.assign(camCrop, p.placement.crop);
          return { scene: p.scene, layer: p.layer, placement: { visible: true, x: 1440, y: 40, width: 440, height: 248, crop: { ...camCrop } } };
        }
        return undefined;
      },
    });
    assert.ok(r.done.every(Boolean), JSON.stringify(r.p.actions));
    const patches = r.calls.filter(([m]) => m === 'layers.setPlacement').map(([, p]) => p.placement);
    assert.deepEqual(patches[0], { crop: { left: 1419 } }, 'left + right(500) <= 1919');
    assert.deepEqual(patches[1], { crop: { top: 979 } }, 'top + bottom(100) <= 1079');
  });

  test('V preview stays embedded at minimum studio width 1100x680 without collapsing', async () => {
    const r = await probe([], { ms: 5500, env: { UJWALAM_STUDIO_PROBE_SIZE: '1100x680' } });
    const pv = r.s.previewViews;
    assert.equal(pv.h.embedded, true, `H preview embedded at 1100x680: ${JSON.stringify(pv.h)}`);
    assert.equal(pv.v.embedded, true, `V preview must stay embedded at 1100x680: ${JSON.stringify(pv.v)}`);
    assert.equal(pv.v.message, '');
    const openV = r.calls.find(([m, p]) => m === 'preview.open' && p?.canvas === 'v');
    assert.ok(openV && openV[1].width >= 120 && openV[1].height >= 90, `preview.open V size: ${JSON.stringify(openV)}`);
  });
});
