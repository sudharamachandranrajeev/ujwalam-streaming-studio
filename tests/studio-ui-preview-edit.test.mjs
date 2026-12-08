// SPDX-License-Identifier: GPL-3.0-or-later
// Preview mouse editing, UI server side (P5, D230): the host's editing switch follows flag preview-edit (on by
// default since D330, switchable live, a restarted host is switched on again), and edits the host committed on mouse release
// (preview.edits, announced by host.status previewEditSeq) are saved into the project file by project-sync exactly
// like inspector layers.setPlacement calls. Stub host (kind 'host'); real flags and project-sync on temp files.
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ELEMENTS_FLAG } from '../services/elements/index.mjs';
import { createFlags } from '../services/flags/index.mjs';
import { createProjectSync } from '../services/studio-ui/project-sync.mjs';
import { createStudioServer, PREVIEW_EDIT_FLAG } from '../services/studio-ui/server.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const UI = path.resolve(HERE, '..', 'ui');
const SAMPLE = path.join(HERE, 'fixtures', 'project', 'sample.project.json');
const KEY = 'k'.repeat(48);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function raw(port, { method = 'GET', url = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const h = { host: `127.0.0.1:${port}`, ...headers };
    if (body !== undefined) h['content-length'] = Buffer.byteLength(body);
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function until(fn, what, ms = 3000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (await fn()) return; await sleep(10); }
  assert.fail(`timed out: ${what}`);
}

// A host that edits like the real one: editing switch, an edit log with a seq, host.status fields.
function stubHost() {
  const st = {
    editing: false,
    seq: 0,
    edits: [],
    calls: [],
    live: false,
    snap: false,
    elementBoxes: { H: null, V: null },
    layers: [
      { id: 'layer-cam', name: 'Cam', visible: true, placement: { visible: true, x: 1440, y: 40, width: 440, height: 248 } },
      { id: 'layer-logo', name: 'Logo', visible: true, placement: { visible: true, x: 20, y: 20, width: 120, height: 60 } },
    ],
  };
  return {
    st,
    describe: () => ({ kind: 'host', available: true }),
    call: async (m, p) => {
      st.calls.push([m, p]);
      if (m === 'host.status') return { live: st.live, recording: false, previewEditing: st.editing, previewEditSeq: st.seq, previewSnap: st.snap, previewSelection: { seq: 0, H: null, V: null } };
      if (m === 'scenes.list') return { scenes: [{ id: 'scene-main', name: 'Main', canvas: 'H', active: true, layers: st.layers.length }, { id: 'scene-main', name: 'Main', canvas: 'V', active: true, layers: st.layers.length }] };
      if (m === 'layers.list') return { scene: p.scene ?? 'scene-main', canvas: p.canvas ?? 'H', layers: st.layers.map((l) => structuredClone(l)) };
      if (m === 'layers.setPlacement') {
        const l = st.layers.find((x) => x.id === p.layer);
        if (l) Object.assign(l.placement, p.placement);
        return { placement: structuredClone(l?.placement ?? p.placement) };
      }
      if (m === 'layers.addFromProject') return { ok: true };
      if (m === 'preview.setSnap') { st.snap = p.enabled; return { enabled: p.enabled }; }
      if (m === 'preview.select') return { layer: p.layer ?? null };
      if (m === 'preview.setEditing') { st.editing = p.enabled; return { enabled: p.enabled }; }
      if (m === 'preview.setElementBoxes') {
        st.elementBoxes[String(p.canvas || 'H').toUpperCase()] = structuredClone(p);
        return { kind: 'element', elementMode: p.active === true, elementId: p.selected ?? null, layer: null, active: p.active === true, count: (p.boxes || []).length };
      }
      if (m === 'preview.edits') return { seq: st.seq, truncated: false, edits: st.edits.filter((e) => e.seq > p.since) };
      return {};
    },
    drag(layer, placement, before) {
      st.seq++;
      const l = st.layers.find((x) => x.id === layer);
      const prev = before ?? structuredClone(l ? { x: l.placement.x, y: l.placement.y, width: l.placement.width, height: l.placement.height } : undefined);
      if (l) Object.assign(l.placement, placement);
      st.edits.push({ seq: st.seq, canvas: 'H', scene: 'scene-main', layer, placement, ...(prev ? { before: prev } : {}) });
    },
    dragElement(elementId, placement, before, canvas = 'H') {
      st.seq++;
      st.edits.push({ seq: st.seq, kind: 'element', elementId, canvas, placement, before });
    },
  };
}

async function setup({ withDataDir = false, statusPollMs = 20 } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ujw-pedit-'));
  const file = path.join(dir, 'alpha.project.json');
  copyFileSync(SAMPLE, file);
  const host = stubHost();
  const flags = createFlags({ dataDir: dir });
  const projectSync = createProjectSync({ file, delayMs: 5 });
  const core = { describe: () => ({ available: false }), call: async () => { throw new Error('x'); } };
  const srv = createStudioServer({ uiRoot: UI, core, host, launchKey: KEY, flags, projectSync, limits: { statusPollMs }, ...(withDataDir ? { dataDir: dir } : {}) });
  const { port } = await srv.listen();
  const login = await raw(port, { url: `/login?k=${KEY}` });
  const cookie = login.headers?.['set-cookie']?.[0]?.split(';')[0];
  return { srv, port, host, flags, file, dir, cookie };
}

const placementOf = (file, layer, canvas = 'h') => JSON.parse(readFileSync(file, 'utf8')).scenes.find((s) => s.id === 'scene-main').layers.find((l) => l.id === layer).placements[canvas];

test('flag on by default (D330): the host is switched on; off: switched off; on again; a restarted host is switched on again; off again', async () => {
  const c = await setup();
  try {
    assert.equal(c.flags.isOn(PREVIEW_EDIT_FLAG), true, 'on by default since D330');
    await until(() => c.host.st.editing === true, 'host switched on at start (the host itself starts off)');
    c.flags.set(PREVIEW_EDIT_FLAG, false);
    await until(() => c.host.st.editing === false, 'host switched off');
    const n = c.host.st.calls.filter(([m]) => m === 'preview.setEditing').length;
    await sleep(100);
    assert.equal(c.host.st.calls.filter(([m]) => m === 'preview.setEditing').length, n, 'no call while the flag and the host agree (both off)');
    c.flags.set(PREVIEW_EDIT_FLAG, true); // the control page path is applyFlag after the typed "yes"; the poll catches a file change too
    await until(() => c.host.st.editing === true, 'host switched on');
    c.host.st.editing = false; // host restarted: starts off
    await until(() => c.host.st.editing === true, 'restarted host switched on again');
    c.flags.set(PREVIEW_EDIT_FLAG, false);
    await until(() => c.host.st.editing === false, 'host switched off');
  } finally { await c.srv.close(); }
});

test('host-committed edits are saved into the project file (once each); edits from before the server started are not replayed', async () => {
  const c0 = await setup();
  await c0.srv.close();
  const host = stubHost();
  host.drag('layer-cam', { x: 1, y: 2, width: 3, height: 4 }); // before this server's first poll
  const c = await (async () => {
    const dir = c0.dir;
    const flags = createFlags({ dataDir: dir });
    const projectSync = createProjectSync({ file: c0.file, delayMs: 5 });
    const core = { describe: () => ({ available: false }), call: async () => { throw new Error('x'); } };
    const srv = createStudioServer({ uiRoot: UI, core, host, launchKey: KEY, flags, projectSync, limits: { statusPollMs: 20 } });
    await srv.listen();
    return { srv, file: c0.file };
  })();
  try {
    const before = placementOf(c.file, 'layer-cam');
    await sleep(100);
    assert.deepEqual(placementOf(c.file, 'layer-cam'), before, 'the old edit is not replayed');
    assert.ok(!host.st.calls.some(([m]) => m === 'preview.edits'));
    host.drag('layer-cam', { x: 100, y: 50, width: 640, height: 360 });
    host.drag('layer-cam', { x: 120, y: 60, width: 640, height: 360 });
    await until(() => placementOf(c.file, 'layer-cam').x === 120, 'saved');
    const p = placementOf(c.file, 'layer-cam');
    assert.deepEqual({ x: p.x, y: p.y, width: p.width, height: p.height }, { x: 120, y: 60, width: 640, height: 360 });
    assert.equal(p.visible, before.visible, 'other fields kept');
    assert.deepEqual(placementOf(c.file, 'layer-cam', 'v'), JSON.parse(readFileSync(SAMPLE, 'utf8')).scenes[0].layers.find((l) => l.id === 'layer-cam').placements.v, 'V untouched');
    const reads = host.st.calls.filter(([m]) => m === 'preview.edits');
    assert.equal(reads.length >= 1, true);
    await sleep(100);
    assert.equal(host.st.calls.filter(([m]) => m === 'preview.edits').length, reads.length, 'no re-read while the seq stands still');
    // host restart: the seq goes back; the new edits are read from 0
    host.st.seq = 0; host.st.edits = [];
    host.drag('layer-cam', { x: 7, y: 8, width: 640, height: 360 });
    await until(() => placementOf(c.file, 'layer-cam').x === 7, 'saved after a host restart');
  } finally { await c.srv.close(); }
});

test('the status snapshot names the newest host edit (Qt shell / page refresh their layer list from it)', async () => {
  const c = await setup();
  try {
    await sleep(60);
    c.host.drag('layer-logo', { x: 5, y: 6, width: 70, height: 80 });
    await until(async () => {
      const r = await raw(c.port, { url: '/ui/api/status', headers: { cookie: c.cookie } });
      const j = JSON.parse(r.text);
      return j.host?.previewEdit?.layer === 'layer-logo' && j.host.previewEdit.canvas === 'h' && j.host.previewEdit.scene === 'scene-main';
    }, 'previewEdit in the status snapshot');
  } finally { await c.srv.close(); }
});

test('live-lock (D233): mouse editing is switched off while live and back on after; a layout change while live acts on the click (D332) and then autosaves', async () => {
  const c = await setup();
  try {
    c.flags.set(PREVIEW_EDIT_FLAG, true);
    await until(() => c.host.st.editing === true, 'host switched on');
    c.host.st.live = true;
    await until(() => c.host.st.editing === false, 'switched off while live');
    const s = await raw(c.port, { url: '/ui/api/session', headers: { cookie: c.cookie } });
    const csrf = JSON.parse(s.text).csrf;
    const post = (route, body) => raw(c.port, { method: 'POST', url: route, body: JSON.stringify(body),
      headers: { cookie: c.cookie, origin: `http://127.0.0.1:${c.port}`, 'content-type': 'application/json', 'x-ujwalam-csrf': csrf } });
    const params = { scene: 'scene-main', canvas: 'h', layer: 'layer-cam', placement: { x: 11, y: 12, width: 640, height: 360 } };
    const ok = JSON.parse((await post('/ui/api/host', { method: 'layers.setPlacement', params })).text);
    assert.equal(ok.verdict, 'allow', 'acts on the click while live (D332), no "yes, on air"');
    assert.equal(ok.pending, undefined);
    assert.equal(ok.saved, 'pending');
    await until(() => placementOf(c.file, 'layer-cam').x === 11, 'saved after the live click');
    const vis = JSON.parse((await post('/ui/api/host', { method: 'layers.setVisible', params: { scene: 'scene-main', layer: 'layer-cam', visible: false } })).text);
    assert.notEqual(vis.verdict, 'confirm', 'visibility stays instant while live');
    c.host.st.live = false;
    await until(() => c.host.st.editing === true, 'back on after the stream');
    const idle = JSON.parse((await post('/ui/api/host', { method: 'layers.setPlacement', params })).text);
    assert.notEqual(idle.verdict, 'confirm', 'instant again when nothing is live');
  } finally { await c.srv.close(); }
});

test('snap (D335 F10): the host follows settings.json ui.snap, off by default; Settings turns it on and off', async () => {
  const c = await setup({ withDataDir: true });
  try {
    await until(() => c.host.st.editing === true, 'host switched on');
    await sleep(80);
    assert.equal(c.host.st.calls.filter(([m]) => m === 'preview.setSnap').length, 0, 'no call while both are off (default)');
    const s = await raw(c.port, { url: '/ui/api/session', headers: { cookie: c.cookie } });
    const csrf = JSON.parse(s.text).csrf;
    const post = (route, body) => raw(c.port, { method: 'POST', url: route, body: JSON.stringify(body),
      headers: { cookie: c.cookie, origin: `http://127.0.0.1:${c.port}`, 'content-type': 'application/json', 'x-ujwalam-csrf': csrf } });
    assert.equal((await post('/ui/api/settings', { ui: { snap: true } })).status, 200);
    await until(() => c.host.st.snap === true, 'host snapping on');
    assert.equal(JSON.parse(readFileSync(path.join(c.dir, 'settings.json'), 'utf8')).ui.snap, true);
    c.host.st.snap = false; // host restarted: starts off
    await until(() => c.host.st.snap === true, 'restarted host gets snapping again');
    assert.equal((await post('/ui/api/settings', { ui: { snap: false } })).status, 200);
    await until(() => c.host.st.snap === false, 'host snapping off');
    assert.equal((await post('/ui/api/settings', { ui: { snap: 'yes' } })).status, 400, 'ui.snap must be true or false');
    let st;
    await until(async () => { // the snapshot is the last poll's: wait for one taken after snapping went off
      st = JSON.parse((await raw(c.port, { url: '/ui/api/status', headers: { cookie: c.cookie } })).text);
      return st.host?.previewSnap === false;
    }, 'the status snapshot carries previewSnap');
    assert.deepEqual(st.host.previewSelection, { seq: 0, H: null, V: null }, 'and previewSelection');
  } finally { await c.srv.close(); }
});

test('preview.select (D335 F8): the studio\'s list selection goes through to the host; bad params are refused', async () => {
  const c = await setup();
  try {
    const s = await raw(c.port, { url: '/ui/api/session', headers: { cookie: c.cookie } });
    const csrf = JSON.parse(s.text).csrf;
    const post = (body) => raw(c.port, { method: 'POST', url: '/ui/api/host', body: JSON.stringify(body),
      headers: { cookie: c.cookie, origin: `http://127.0.0.1:${c.port}`, 'content-type': 'application/json', 'x-ujwalam-csrf': csrf } });
    const ok = await post({ method: 'preview.select', params: { canvas: 'h', layer: 'layer-cam' } });
    assert.equal(ok.status, 200, ok.text);
    assert.notEqual(JSON.parse(ok.text).verdict, 'confirm', 'no confirmation: it only changes what the mouse acts on');
    assert.deepEqual(c.host.st.calls.filter(([m]) => m === 'preview.select').at(-1)[1], { canvas: 'h', layer: 'layer-cam' });
    assert.equal((await post({ method: 'preview.select', params: { canvas: 'h' } })).status, 200, 'no layer: clear');
    assert.equal((await post({ method: 'preview.select', params: { canvas: 'x', layer: 'layer-cam' } })).status, 400);
    assert.equal((await post({ method: 'preview.select', params: { canvas: 'h', layer: 'bad id!' } })).status, 400);
    assert.equal((await post({ method: 'preview.select', params: {} })).status, 400, 'canvas required');
  } finally { await c.srv.close(); }
});

test('layers.setLocked: persists locked: true on the layer in project JSON and omits it when false', async () => {
  const c = await setup();
  try {
    const s = await raw(c.port, { url: '/ui/api/session', headers: { cookie: c.cookie } });
    const csrf = JSON.parse(s.text).csrf;
    const post = (body) => raw(c.port, { method: 'POST', url: '/ui/api/host', body: JSON.stringify(body),
      headers: { cookie: c.cookie, origin: `http://127.0.0.1:${c.port}`, 'content-type': 'application/json', 'x-ujwalam-csrf': csrf } });
    const lockRes = await post({ method: 'layers.setLocked', params: { scene: 'scene-main', canvas: 'h', layer: 'layer-cam', locked: true } });
    assert.equal(lockRes.status, 200, lockRes.text);
    assert.equal(JSON.parse(lockRes.text).saved, 'pending');
    const layerOf = () => JSON.parse(readFileSync(c.file, 'utf8')).scenes.find((x) => x.id === 'scene-main').layers.find((l) => l.id === 'layer-cam');
    await until(() => layerOf().locked === true, 'locked: true written to project file');
    const unlockRes = await post({ method: 'layers.setLocked', params: { scene: 'scene-main', canvas: 'h', layer: 'layer-cam', locked: false } });
    assert.equal(unlockRes.status, 200, unlockRes.text);
    await until(() => layerOf().locked === undefined, 'locked removed when false');
    assert.equal((await post({ method: 'layers.setLocked', params: { scene: 'scene-main', layer: 'layer-cam', locked: 'yes' } })).status, 400);
  } finally { await c.srv.close(); }
});

test('POST /ui/api/edits/undo & redo flush preview.edits immediately before undoing/redoing (no waiting for status poll)', async () => {
  const c = await setup({ statusPollMs: 5000 });
  try {
    await until(() => c.host.st.calls.some(([m]) => m === 'host.status'), 'initial status poll ran');
    const s = await raw(c.port, { url: '/ui/api/session', headers: { cookie: c.cookie } });
    const csrf = JSON.parse(s.text).csrf;
    const post = (route, body = {}) => raw(c.port, { method: 'POST', url: route, body: JSON.stringify(body),
      headers: { cookie: c.cookie, origin: `http://127.0.0.1:${c.port}`, 'content-type': 'application/json', 'x-ujwalam-csrf': csrf } });

    const before = { x: 1440, y: 40, width: 440, height: 248 };
    const after = { x: 320, y: 180, width: 440, height: 248 };
    c.host.drag('layer-cam', after, before);
    // Call POST /ui/api/edits/undo immediately without waiting for statusPollMs.
    const undoRes = await post('/ui/api/edits/undo');
    assert.equal(undoRes.status, 200, undoRes.text);
    const undoBody = JSON.parse(undoRes.text);
    assert.equal(undoBody.method, 'layers.setPlacement');
    assert.equal(undoBody.layer, 'layer-cam');
    assert.equal(undoBody.edits.undo, 0);
    assert.equal(undoBody.edits.redo, 1);
    const camAfterUndo = c.host.st.layers.find((l) => l.id === 'layer-cam').placement;
    assert.deepEqual({ x: camAfterUndo.x, y: camAfterUndo.y }, { x: 1440, y: 40 }, 'undid immediately to before');

    const redoRes = await post('/ui/api/edits/redo');
    assert.equal(redoRes.status, 200, redoRes.text);
    const camAfterRedo = c.host.st.layers.find((l) => l.id === 'layer-cam').placement;
    assert.deepEqual({ x: camAfterRedo.x, y: camAfterRedo.y }, { x: 320, y: 180 }, 'redone to dragged position');

    c.host.drag('layer-logo', { x: 50, y: 60, width: 120, height: 60 }, { x: 20, y: 20, width: 120, height: 60 });
    const listRes = await raw(c.port, { url: '/ui/api/edits', headers: { cookie: c.cookie } });
    assert.equal(JSON.parse(listRes.text).undo, 2, 'GET /ui/api/edits also flushes preview.edits');
  } finally { await c.srv.close(); }
});

test('Element Edit Mode + element drag/resize undo & redo via preview.edits and elements.setPlacement', async () => {
  const c = await setup({ withDataDir: true, statusPollMs: 5000 });
  try {
    await until(() => c.host.st.calls.some(([m]) => m === 'host.status'), 'initial status poll ran');
    const s = await raw(c.port, { url: '/ui/api/session', headers: { cookie: c.cookie } });
    const csrf = JSON.parse(s.text).csrf;
    const post = (route, body = {}) => raw(c.port, { method: 'POST', url: route, body: JSON.stringify(body),
      headers: { cookie: c.cookie, origin: `http://127.0.0.1:${c.port}`, 'content-type': 'application/json', 'x-ujwalam-csrf': csrf } });

    const added = JSON.parse((await post('/ui/api/elements/add', { function: 'element-cta-pill', preset: 'element-cta-dark-glass', canvases: ['H'] })).text);
    assert.equal(added.ok, true);
    const id = added.element.id;
    const initialPl = structuredClone(added.element.placements.H);

    // Parameter checks on POST /ui/api/elements/preview-mode.
    assert.equal((await post('/ui/api/elements/preview-mode', { canvas: 'X', active: true })).status, 400);
    assert.equal((await post('/ui/api/elements/preview-mode', { canvas: 'H', active: 'yes' })).status, 400);
    assert.equal((await post('/ui/api/elements/preview-mode', { canvas: 'H', active: true, selected: 'bad!' })).status, 400);

    const modeOn = await post('/ui/api/elements/preview-mode', { canvas: 'H', active: true, selected: id });
    assert.equal(modeOn.status, 200, modeOn.text);
    const modeBody = JSON.parse(modeOn.text);
    assert.equal(modeBody.active, true);
    assert.equal(modeBody.boxes.length, 1);
    const box0 = modeBody.boxes[0];
    assert.equal(box0.id, id);
    assert.deepEqual(c.host.st.elementBoxes.H.boxes, [box0], 'host received computed pixel box');
    assert.equal(c.host.st.elementBoxes.H.selected, id);

    // Host reports a preview drag + resize (moved & scaled ~1.5x) via preview.edits.
    const draggedBox = { x: 200, y: 120, width: 778, height: 114 };
    c.host.dragElement(id, draggedBox, { x: box0.x, y: box0.y, width: box0.width, height: box0.height }, 'H');

    // Immediately call POST /ui/api/edits/undo (within ms, before any poll) -> flushes drag, converts to placement, pushes & undoes it!
    const undoRes = await post('/ui/api/edits/undo');
    assert.equal(undoRes.status, 200, undoRes.text);
    const undoJson = JSON.parse(undoRes.text);
    assert.equal(undoJson.method, 'elements.setPlacement');
    assert.equal(undoJson.elementId, id);
    assert.equal(undoJson.edits.undo, 0);
    assert.equal(undoJson.edits.redo, 1);
    const readInst = () => JSON.parse(readFileSync(path.join(c.dir, 'elements', 'instances.json'), 'utf8')).elements[0];
    assert.deepEqual(readInst().placements.H, initialPl, 'element placement immediately reverted to initial default');
    assert.deepEqual(c.host.st.elementBoxes.H.boxes, [box0], 'host element boxes re-synced after undo');

    // Redo re-applies the dragged scale and re-syncs host boxes.
    const redoRes = await post('/ui/api/edits/redo');
    assert.equal(redoRes.status, 200, redoRes.text);
    assert.equal(JSON.parse(redoRes.text).method, 'elements.setPlacement');
    const afterRedo = readInst().placements.H;
    assert.ok(afterRedo.scale > 1.4 && afterRedo.scale < 1.6, `redo restored ~1.5x scale: ${afterRedo.scale}`);
    assert.equal(c.host.st.elementBoxes.H.boxes[0].x, 200, 'host element boxes re-synced after redo');

    // Turning off elements flag clears Element Edit Mode on host.
    assert.equal((await post('/ui/api/flags/set', { id: ELEMENTS_FLAG, on: false })).status, 200);
    await until(() => c.host.st.elementBoxes.H?.active === false, 'elements off clears preview mode');
  } finally { await c.srv.close(); }
});

test('Alt+edge crop preview edit preserves before.crop in undo history and restores crop on Ctrl+Z Undo / Redo', async () => {
  const c = await setup({ statusPollMs: 5000 });
  try {
    await until(() => c.host.st.calls.some(([m]) => m === 'host.status'), 'initial status poll ran');
    const s = await raw(c.port, { url: '/ui/api/session', headers: { cookie: c.cookie } });
    const csrf = JSON.parse(s.text).csrf;
    const post = (route, body = {}) => raw(c.port, { method: 'POST', url: route, body: JSON.stringify(body),
      headers: { cookie: c.cookie, origin: `http://127.0.0.1:${c.port}`, 'content-type': 'application/json', 'x-ujwalam-csrf': csrf } });

    // Seed an existing crop, then Alt+edge crop left further (host emits x, y, width, height, crop).
    const before1 = { x: 1440, y: 40, width: 440, height: 248, crop: { left: 10, top: 5, right: 0, bottom: 0 } };
    const after1 = { x: 1460, y: 40, width: 420, height: 248, crop: { left: 30, top: 5, right: 0, bottom: 0 } };
    c.host.st.layers[0].placement = { visible: true, ...before1 };
    c.host.drag('layer-cam', after1, before1);

    const undoRes = await post('/ui/api/edits/undo');
    assert.equal(undoRes.status, 200, undoRes.text);
    const undoBody = JSON.parse(undoRes.text);
    assert.equal(undoBody.method, 'layers.setPlacement');
    assert.equal(undoBody.layer, 'layer-cam');
    assert.equal(undoBody.edits.undo, 0);
    assert.equal(undoBody.edits.redo, 1);
    const plAfterUndo = c.host.st.layers[0].placement;
    assert.deepEqual(
      { x: plAfterUndo.x, y: plAfterUndo.y, width: plAfterUndo.width, height: plAfterUndo.height, crop: plAfterUndo.crop },
      before1,
      'undo restored geometry and crop { left, top, right, bottom }',
    );
    await until(() => placementOf(c.file, 'layer-cam')?.crop?.left === 10, 'project file synced undone crop');

    const redoRes = await post('/ui/api/edits/redo');
    assert.equal(redoRes.status, 200, redoRes.text);
    const plAfterRedo = c.host.st.layers[0].placement;
    assert.deepEqual(
      { x: plAfterRedo.x, y: plAfterRedo.y, width: plAfterRedo.width, height: plAfterRedo.height, crop: plAfterRedo.crop },
      after1,
      'redo re-applied geometry and crop',
    );
  } finally { await c.srv.close(); }
});
test('Elements Tidy (2026-12-08): one click spreads stacked elements; ONE Ctrl+Z puts every one back, redo spreads them again', async () => {
  const c = await setup({ withDataDir: true, statusPollMs: 5000 });
  try {
    await until(() => c.host.st.calls.some(([m]) => m === 'host.status'), 'initial status poll ran');
    const spot = { x: 0.5, y: 0.09, anchor: 'tc', scale: 1 };
    // five counters that differ (each another platform): copies are not Tidy's job (Remove copies, D508)
    const pf = [['twitch', 'followers'], ['youtube', 'subscribers'], ['kick', 'followers'], ['instagram', 'followers'], ['facebook', 'followers']];
    const doc = { version: 1, elements: [1, 2, 3, 4, 5].map((i) => ({ id: `el-0000eee${i}`, function: 'element-counter-row', preset: 'element-counter-single-ring',
      enabled: true, canvases: ['V'], placements: { V: spot }, overrides: { items: [{ platform: pf[i - 1][0], counter: pf[i - 1][1] }] } })) };
    const instFile = path.join(c.dir, 'elements', 'instances.json');
    mkdirSync(path.dirname(instFile), { recursive: true });
    writeFileSync(instFile, JSON.stringify(doc));
    const s = await raw(c.port, { url: '/ui/api/session', headers: { cookie: c.cookie } });
    const csrf = JSON.parse(s.text).csrf;
    const post = (route, body = {}) => raw(c.port, { method: 'POST', url: route, body: JSON.stringify(body),
      headers: { cookie: c.cookie, origin: `http://127.0.0.1:${c.port}`, 'content-type': 'application/json', 'x-ujwalam-csrf': csrf } });
    const ys = () => JSON.parse(readFileSync(instFile, 'utf8')).elements.map((e) => e.placements.V.y);

    const t = await post('/ui/api/elements/tidy');
    assert.equal(t.status, 200, t.text);
    assert.equal(JSON.parse(t.text).moved, 4, 'the first keeps its spot, four move');
    const spread = ys();
    assert.equal(new Set(spread).size, 5, `five different spots: ${spread}`);
    const ed = JSON.parse((await raw(c.port, { url: '/ui/api/edits', headers: { cookie: c.cookie } })).text);
    assert.equal(ed.undo, 1, 'one undo step for the whole click');
    assert.equal(ed.nextUndo, 'Tidy elements');

    const u = await post('/ui/api/edits/undo');
    assert.equal(u.status, 200, u.text);
    assert.equal(JSON.parse(u.text).method, 'elements.setPlacements');
    assert.deepEqual(ys(), [0.09, 0.09, 0.09, 0.09, 0.09], 'every element back where it was');
    const r = await post('/ui/api/edits/redo');
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(ys(), spread, 'redo spreads them again');
  } finally { await c.srv.close(); }
});
test('Elements Remove copies (D508): one click removes the copies, keeps the newest; ONE Ctrl+Z puts them back whole; redo removes them again', async () => {
  const c = await setup({ withDataDir: true, statusPollMs: 5000 });
  try {
    await until(() => c.host.st.calls.some(([m]) => m === 'host.status'), 'initial status poll ran');
    const spot = { x: 0.5, y: 0.09, anchor: 'tc', scale: 1 };
    // three YouTube rings (copies of each other) and one Twitch counter
    const doc = { version: 1, elements: [
      ...[1, 2, 3].map((i) => ({ id: `el-0000fff${i}`, function: 'element-counter-row', preset: 'element-counter-single-ring', enabled: true, canvases: ['V'], placements: { V: spot } })),
      { id: 'el-0000fff4', function: 'element-counter-row', preset: 'element-counter-single-plain', enabled: true, canvases: ['V'], placements: { V: spot } },
    ] };
    const instFile = path.join(c.dir, 'elements', 'instances.json');
    mkdirSync(path.dirname(instFile), { recursive: true });
    writeFileSync(instFile, JSON.stringify(doc));
    const s = await raw(c.port, { url: '/ui/api/session', headers: { cookie: c.cookie } });
    const csrf = JSON.parse(s.text).csrf;
    const post = (route, body = {}) => raw(c.port, { method: 'POST', url: route, body: JSON.stringify(body),
      headers: { cookie: c.cookie, origin: `http://127.0.0.1:${c.port}`, 'content-type': 'application/json', 'x-ujwalam-csrf': csrf } });
    const ids = () => JSON.parse(readFileSync(instFile, 'utf8')).elements.map((e) => e.id);

    const g = JSON.parse((await raw(c.port, { url: '/ui/api/elements', headers: { cookie: c.cookie } })).text);
    assert.deepEqual(g.copies, { count: 2, counters: 2, ids: ['el-0000fff1', 'el-0000fff2'] });
    const r = await post('/ui/api/elements/remove-copies');
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(JSON.parse(r.text), { ok: true, removed: 2, counters: 2 });
    assert.deepEqual(ids(), ['el-0000fff3', 'el-0000fff4'], 'the newest ring stays');
    const ed = JSON.parse((await raw(c.port, { url: '/ui/api/edits', headers: { cookie: c.cookie } })).text);
    assert.equal(ed.undo, 1, 'one undo step for the whole click');
    assert.equal(ed.nextUndo, 'Remove 2 copies');

    const u = await post('/ui/api/edits/undo');
    assert.equal(u.status, 200, u.text);
    assert.equal(JSON.parse(u.text).method, 'elements.removeCopies');
    assert.deepEqual(JSON.parse(readFileSync(instFile, 'utf8')), doc, 'every element back whole, in its old place');
    const re = await post('/ui/api/edits/redo');
    assert.equal(re.status, 200, re.text);
    assert.deepEqual(ids(), ['el-0000fff3', 'el-0000fff4']);
    assert.equal((await post('/ui/api/elements/remove-copies')).status, 409, 'nothing left to remove');
  } finally { await c.srv.close(); }
});
