// SPDX-License-Identifier: GPL-3.0-or-later
// MV1 (D515): Move layers between scenes, UI server side (services/studio-ui/move-layers.mjs + server.mjs transitionSync).
// While flag move-layers is on and the host runs the Move plugin, both canvases switch with Move and the saved settings;
// a scene's own transition still wins; the plugin missing / failed / disabled or the flag off: the project's transition,
// and GET ui/api/move-layers says why. The settings are checked against the host's own list (transitions.types).
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createFlags, DEFAULT_FLAGS_FILE, loadDefinitions } from '../services/flags/index.mjs';
import { createStudioServer, TRANSITIONS_FLAG } from '../services/studio-ui/server.mjs';
import { MOVE_DEFAULT_MS, MOVE_LAYERS_FILE, MOVE_WHY, moveValueProblems, readMoveValues } from '../services/studio-ui/move-layers.mjs';
import { POOL_EXCLUDED_TRANSITIONS, poolSafeTransitions } from '../services/event-core/auto-scenes.mjs';

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dirs = [];
const tmp = () => { const d = mkdtempSync(path.join(os.tmpdir(), 'ujw-mv1-')); dirs.push(d); return d; };
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
async function until(fn, what, ms = 3000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (fn()) return; await sleep(10); }
  assert.fail(`timed out: ${what}`);
}

// the host's answer as measured with Move 3.2.2 (host-move-d512.test.mjs MV1 SETTINGS), shortened to what is checked
const SETTINGS = [
  { field: 'moveEasing', key: 'easing_match', kind: 'choice', choices: [{ id: 'none', label: 'No easing' }, { id: 'in', label: 'Ease in' }, { id: 'out', label: 'Ease out' }, { id: 'inOut', label: 'Ease in and out' }], default: 'inOut' },
  { field: 'moveFunction', key: 'easing_function_match', kind: 'choice', choices: [{ id: 'quadratic', label: 'Quadratic' }, { id: 'cubic', label: 'Cubic' }, { id: 'sine', label: 'Sine' }], default: 'cubic' },
  { field: 'curve', key: 'curve_match', kind: 'number', min: -2, max: 2, step: 0.01, default: 0 },
  { field: 'zoom', key: ['zoom_in', 'zoom_out'], kind: 'number', min: 0, max: 200, step: 1, default: 0 },
];
const MOVE_OK = { type: 'move', fields: ['durationMs', 'moveEasing', 'moveFunction', 'curve', 'zoom'], settings: SETTINGS, available: true };

function server({ move = MOVE_OK, flagOn = true, transitions = { h: { type: 'fade', durationMs: 500 }, v: { type: 'cut', durationMs: 0 } }, active = null, refuseMove = false, refuse = [], fadeMove = false, dataDir = tmp() } = {}) {
  const tr = { H: { type: 'cut', durationMs: 0, available: true }, V: { type: 'cut', durationMs: 0, available: true } };
  const calls = [];
  let typesCalls = 0;
  const host = {
    describe: () => ({ kind: 'host', available: true }),
    call: async (m, p) => {
      if (m === 'host.status') return { live: false, recording: false, transitions: structuredClone(tr), ...(active ? { canvases: [{ id: 'H', active }, { id: 'V', active }] } : {}) };
      if (m === 'transitions.types') { typesCalls++; return { types: [{ type: 'cut', fields: [], available: true }, { type: 'fade', fields: ['durationMs'], available: true }, ...(move ? [move] : [])] }; }
      if (m === 'transitions.set') {
        calls.push(p);
        if ((p.type === 'move' && refuseMove) || refuse.includes(p.type)) throw new Error('refused');
        const { canvas, ...rest } = p;
        // fadeMove: the plugin is loaded but made no transition; the host runs a fade and says so
        tr[canvas] = { ...rest, ...(p.type === 'move' && fadeMove ? { fallback: true, why: 'broken' } : {}), available: true };
        return tr;
      }
      return {};
    },
  };
  const flags = createFlags({ dataDir });
  flags.set(TRANSITIONS_FLAG, true);
  if (!flagOn) flags.set('move-layers', false);
  const core = { describe: () => ({ available: false }), call: async () => { throw new Error('x'); } };
  const srv = createStudioServer({ uiRoot: UI, core, host, launchKey: 'k'.repeat(48), flags, transitions, dataDir, limits: { statusPollMs: 20 } });
  return { srv, tr, calls, flags, dataDir, types: () => typesCalls };
}

test('flag move-layers: a Settings feature on page scenes, ON by default (D515); Move stays out of every random pool', () => {
  const d = loadDefinitions(DEFAULT_FLAGS_FILE).find((x) => x.id === 'move-layers');
  assert.deepEqual([d.default, d.onBy, d.setting, d.page, d.label], [true, 'D515', true, 'scenes', 'Move layers between scenes']);
  assert.ok(POOL_EXCLUDED_TRANSITIONS.includes('move'));
  assert.deepEqual(poolSafeTransitions([{ type: 'move' }, { type: 'fade' }]).map((t) => t.type), ['fade']);
});

test('moveValueProblems: the host\'s lists and ranges; null puts the default back; an unknown field is refused', () => {
  assert.deepEqual(moveValueProblems({ durationMs: 800, moveEasing: 'none', moveFunction: 'sine', curve: -2, zoom: 200 }, SETTINGS), []);
  assert.deepEqual(moveValueProblems({ moveEasing: null, durationMs: null }, SETTINGS), []);
  assert.match(moveValueProblems({ durationMs: 50 }, SETTINGS)[0], /durationMs must be 100\.\.5000/);
  assert.match(moveValueProblems({ durationMs: 800.5 }, SETTINGS)[0], /durationMs/);
  assert.match(moveValueProblems({ curve: 2.01 }, SETTINGS)[0], /curve must be -2\.\.2/);
  assert.match(moveValueProblems({ zoom: '5' }, SETTINGS)[0], /zoom must be 0\.\.200/);
  assert.match(moveValueProblems({ moveEasing: 'wobble' }, SETTINGS)[0], /moveEasing must be one of none, in, out, inOut/);
  assert.match(moveValueProblems({ position: 3 }, SETTINGS)[0], /position is not a Move setting/);
  assert.match(moveValueProblems({ zoom: 10 }, [])[0], /not a Move setting/, 'a plugin that offers nothing');
  assert.deepEqual(moveValueProblems({}, SETTINGS), ['nothing to change']);
});

test('on + the host runs Move: both canvases switch with Move at the default length, replacing the project transition', async () => {
  const s = server();
  await s.srv.listen();
  try {
    await until(() => s.tr.H.type === 'move' && s.tr.V.type === 'move', 'Move on H and V');
    assert.deepEqual(s.tr.H, { type: 'move', durationMs: MOVE_DEFAULT_MS, available: true });
    const n = s.calls.length;
    await sleep(120);
    assert.equal(s.calls.length, n, 'a matching host is not set again');
    assert.ok(s.types() <= 2, `transitions.types read at most every 15 s (${s.types()})`);
    // off (Save in Settings): the project transition again
    s.flags.set('move-layers', false);
    await until(() => s.tr.H.type === 'fade' && s.tr.V.type === 'cut', 'project transitions again');
    assert.equal(s.tr.H.durationMs, 500);
  } finally { await s.srv.close(); }
});

test('saved settings go with every switch; a value the plugin no longer offers is its default again', async () => {
  const dataDir = tmp();
  writeFileSync(path.join(dataDir, MOVE_LAYERS_FILE), JSON.stringify({ durationMs: 700, moveEasing: 'none', moveFunction: 'bounce', curve: 0.5, zoom: 20 }));
  const s = server({ dataDir });
  await s.srv.listen();
  try {
    await until(() => s.tr.H.type === 'move', 'Move on H');
    // bounce is not in this host's list (SETTINGS above): left out, so the plugin uses its own default
    assert.deepEqual(s.calls.find((c) => c.canvas === 'H'), { canvas: 'H', type: 'move', durationMs: 700, moveEasing: 'none', curve: 0.5, zoom: 20 });
    const n = s.calls.length;
    await sleep(120);
    assert.equal(s.calls.length, n, 'the host reports the same fields: not set again');
  } finally { await s.srv.close(); }
});

test('a scene\'s own transition still wins over Move', async () => {
  const transitions = { h: { type: 'fade', durationMs: 500 }, v: { type: 'fade', durationMs: 500 } };
  Object.defineProperty(transitions, 'scenes', { value: { brb: { type: 'stinger', durationMs: 0, file: { base: 'media', rel: 's.webm' }, pointMs: 300 } }, enumerable: false });
  const s = server({ transitions, active: 'brb' });
  await s.srv.listen();
  try {
    await until(() => s.tr.H.type === 'stinger' && s.tr.V.type === 'stinger', 'the scene\'s stinger');
    await sleep(80);
    assert.ok(!s.calls.some((c) => c.type === 'move'), 'Move not set for a scene with its own transition');
  } finally { await s.srv.close(); }
});

for (const [why, move] of [['missing', null], ['failed', { type: 'move', fields: ['durationMs'], available: false, why: 'failed' }], ['disabled', { type: 'move', fields: ['durationMs'], available: false, why: 'disabled' }]]) {
  test(`plugin ${why}: the project transition runs; GET ui/api/move-layers says why; saving a setting is refused with the reason`, async () => {
    const s = server({ move });
    await s.srv.listen();
    try {
      await until(() => s.tr.H.type === 'fade', 'project fade on H');
      await sleep(80);
      assert.ok(!s.calls.some((c) => c.type === 'move'));
    } finally { await s.srv.close(); }
    // the routes, through the module directly (the server's token and CSRF are tested elsewhere)
    const { createMoveLayers } = await import('../services/studio-ui/move-layers.mjs');
    const out = [];
    const json = (res, code, body) => out.push([code, body]);
    const host = { call: async () => ({ types: move ? [move] : [{ type: 'fade', available: true }] }) };
    const flags = createFlags({ dataDir: tmp() });
    const ml = createMoveLayers({ host, flags, dataDir: tmp(), json });
    assert.equal(await ml.handle('GET', '/ui/api/move-layers', null, {}), true);
    assert.deepEqual([out[0][0], out[0][1].available, out[0][1].why, out[0][1].reason, out[0][1].active, out[0][1].on], [200, false, why, MOVE_WHY[why], false, true]);
    assert.equal(await ml.want(), null);
    await ml.handle('POST', '/ui/api/move-layers/settings', { durationMs: 800 }, {});
    assert.deepEqual([out[1][0], out[1][1].error, out[1][1].text], [409, 'move-unavailable', MOVE_WHY[why]]);
  });
}

test('the host refuses Move: the canvas\'s own transition runs and Move is not asked again', async () => {
  const s = server({ refuseMove: true });
  await s.srv.listen();
  try {
    await until(() => s.tr.H.type === 'fade', 'project fade after the refusal');
    await sleep(150);
    assert.equal(s.calls.filter((c) => c.type === 'move' && c.canvas === 'H').length, 1, 'asked once');
  } finally { await s.srv.close(); }
});

test('routes: GET gives the host\'s settings and the values; POST checks them against the host and saves them; null resets', async () => {
  const { createMoveLayers } = await import('../services/studio-ui/move-layers.mjs');
  const out = [];
  const json = (res, code, body) => out.push([code, body]);
  const dataDir = tmp();
  const flags = createFlags({ dataDir });
  const ml = createMoveLayers({ host: { call: async () => ({ types: [MOVE_OK] }) }, flags, dataDir, json });
  await ml.handle('GET', '/ui/api/move-layers', null, {});
  assert.deepEqual([out[0][1].available, out[0][1].active, out[0][1].durationMs, out[0][1].values, out[0][1].settings.length, out[0][1].reason], [true, true, MOVE_DEFAULT_MS, {}, 4, '']);
  await ml.handle('POST', '/ui/api/move-layers/settings', { durationMs: 1500, moveEasing: 'out', zoom: 40 }, {});
  assert.deepEqual([out[1][0], out[1][1].durationMs, out[1][1].values], [200, 1500, { moveEasing: 'out', zoom: 40 }]);
  assert.deepEqual(readMoveValues(dataDir), { durationMs: 1500, moveEasing: 'out', zoom: 40 });
  assert.deepEqual(await ml.want(), { type: 'move', durationMs: 1500, moveEasing: 'out', zoom: 40 });
  await ml.handle('POST', '/ui/api/move-layers/settings', { zoom: 201 }, {});
  assert.deepEqual([out[2][0], out[2][1].problems], [400, ['zoom must be 0..200']]);
  await ml.handle('POST', '/ui/api/move-layers/settings', { position: 1 }, {});
  assert.equal(out[3][0], 400);
  await ml.handle('POST', '/ui/api/move-layers/settings', { zoom: null, durationMs: null }, {});
  assert.deepEqual([out[4][0], out[4][1].durationMs, out[4][1].values], [200, MOVE_DEFAULT_MS, { moveEasing: 'out' }]);
  assert.doesNotMatch(readFileSync(path.join(dataDir, MOVE_LAYERS_FILE), 'utf8'), /zoom/);
  flags.set('move-layers', false);
  assert.equal(await ml.want(), null, 'flag off: no Move');
  assert.equal(await ml.handle('GET', '/ui/api/other', null, {}), false);
});

test('MV1 review: a refused Move and a refused canvas transition are kept apart: each is asked for once, then the canvas cuts', async () => {
  const transitions = { h: { type: 'stinger', durationMs: 0, file: { base: 'media', rel: 's.webm' }, pointMs: 300 }, v: { type: 'cut', durationMs: 0 } };
  const s = server({ transitions, refuseMove: true, refuse: ['stinger'] });
  await s.srv.listen();
  try {
    await until(() => s.calls.some((c) => c.canvas === 'H' && c.type === 'stinger'), 'the stinger asked for after the refused Move');
    await sleep(200); // about ten polls
    const h = s.calls.filter((c) => c.canvas === 'H');
    assert.deepEqual(h.map((c) => c.type), ['move', 'stinger'], 'Move once, the stinger once (the host was on a cut already: nothing more to set)');
    assert.equal(s.tr.H.type, 'cut');
  } finally { await s.srv.close(); }
});

test('MV1 review: the host runs Move as a fade (plugin loaded, no transition made): the canvas transition runs instead; the page says why', async () => {
  const s = server({ fadeMove: true });
  await s.srv.listen();
  try {
    await until(() => s.tr.H.type === 'fade' && s.calls.some((c) => c.canvas === 'H' && c.type === 'move'), 'the project fade after the faded Move');
    await sleep(150);
    assert.equal(s.calls.filter((c) => c.type === 'move' && c.canvas === 'H').length, 1, 'Move asked for once');
    assert.equal(s.tr.H.type, 'fade');
    assert.equal(s.tr.V.type, 'cut', 'V: its own transition (a cut) too');
  } finally { await s.srv.close(); }
  const { createMoveLayers } = await import('../services/studio-ui/move-layers.mjs');
  const out = [];
  const ml = createMoveLayers({ host: { call: async () => ({ types: [MOVE_OK] }) }, flags: createFlags({ dataDir: tmp() }), dataDir: tmp(), json: (res, code, body) => out.push([code, body]) });
  assert.ok(await ml.want());
  ml.noteFallback('broken');
  assert.equal(await ml.want(), null, 'no Move after the host faded it');
  await ml.handle('GET', '/ui/api/move-layers', null, {});
  assert.deepEqual([out[0][1].available, out[0][1].why, out[0][1].reason, out[0][1].active], [false, 'broken', MOVE_WHY.broken, false]);
  await ml.handle('POST', '/ui/api/move-layers/settings', { durationMs: 800 }, {});
  assert.deepEqual([out[1][0], out[1][1].text], [409, MOVE_WHY.broken]);
});

test('MV1 review: transitions.types says broken (plugin loaded, no transition made): no Move; the reason is shown', async () => {
  const broken = { type: 'move', fields: ['durationMs'], available: false, why: 'broken' };
  const s = server({ move: broken });
  await s.srv.listen();
  try {
    await until(() => s.tr.H.type === 'fade', 'project fade');
    await sleep(80);
    assert.ok(!s.calls.some((c) => c.type === 'move'));
  } finally { await s.srv.close(); }
  const { createMoveLayers } = await import('../services/studio-ui/move-layers.mjs');
  const out = [];
  const ml = createMoveLayers({ host: { call: async () => ({ types: [broken] }) }, flags: createFlags({ dataDir: tmp() }), dataDir: tmp(), json: (res, code, body) => out.push([code, body]) });
  await ml.handle('GET', '/ui/api/move-layers', null, {});
  assert.deepEqual([out[0][1].why, out[0][1].reason], ['broken', MOVE_WHY.broken]);
});