// SPDX-License-Identifier: GPL-3.0-or-later
// MV1 review fixes (D515), with the host's test seams (headless only, they only ever make things plainer):
// - UJWALAM_TEST_CAMPOP_RESTAGE_FAIL=1: giving camera pop targets a wrapper of their own fails. A target that then still
//   shows a wrapper another scene's item shares gets NO pop filter (before the fix the tilt filter went on the shared
//   wrapper, so the other scene's item tilted too). The host log says why.
// - UJWALAM_TEST_MOVE_CREATE_FAIL=1: the Move plugin is loaded but makes no transition. transitions.types says move is
//   not available, why "broken" (before: available, and the switch silently faded); transitions.set move runs a fade and
//   says fallback, why "broken". Needs the plugin in .vendor/obs-plugins (skips that part with the reason otherwise).
//   node --test app/host/tests/host-mv1-review.test.mjs   (needs the built host and the OBS runtime)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import path from 'node:path';
import { launchHost, stopHost } from '../lib/launch.mjs';
import { loadIntoHost } from '../lib/project.mjs';
import { REPO_ROOT } from '../lib/config.mjs';

const OUT = path.join(REPO_ROOT, 'out', 'host', 'tests');
const PLUGIN_ROOT = path.join(REPO_ROOT, '.vendor', 'obs-plugins');
const DLL = path.join(PLUGIN_ROOT, 'move-transition', 'bin', '64bit', 'move-transition.dll');
const NO_MOVE = existsSync(DLL) ? false : `Move plugin not present (${path.relative(REPO_ROOT, DLL)})`;
let h;
let c;

const pl = (r) => ({ visible: true, x: r[0], y: r[1], width: r[2], height: r[3] });
const ROUND = [{ type: 'rounded', radius: 6 }];
const PROJECT = {
  version: 1, id: 'mv1r', name: 'MV1 review', activeScene: 'a',
  canvases: [{ id: 'h', width: 640, height: 360, fps: 30 }],
  devices: [], overlays: [], outputs: [],
  scenes: [
    { id: 'a', name: 'Scene A', layers: [
      { id: 'mark', type: 'color', name: 'Mark', source: { color: '#ffff00' }, effects: ROUND, placements: { h: pl([20, 20, 100, 60]) } },
    ] },
    { id: 'b', name: 'Scene B', layers: [
      { id: 'sign', type: 'duplicate', name: 'Sign', source: { layer: 'mark' }, effects: ROUND, placements: { h: pl([400, 200, 100, 60]) } },
    ] },
  ],
  audio: { tracks: [{ id: 't1', name: 'Track 1' }], sources: [] },
};

before(async () => {
  mkdirSync(OUT, { recursive: true });
  h = await launchHost({
    dataDir: mkdtempSync(path.join(OUT, 'mv1r-')),
    extraArgs: ['--headless', ...(NO_MOVE ? [] : ['--plugin-root', PLUGIN_ROOT])],
    env: { UJWALAM_HEADLESS: '1', UJWALAM_TEST_CAMPOP_RESTAGE_FAIL: '1', UJWALAM_TEST_MOVE_CREATE_FAIL: '1' },
  });
  c = h.client;
});

after(async () => { if (h) await stopHost(h); });

async function wrapOf(scene, layer) {
  const l = (await c.call('layers.list', { scene, canvas: 'h' })).layers.find((x) => x.id === layer);
  return { wrap: l.fxWrap ?? null, share: l.fxShare ?? 0 };
}

test('MED 1: the own-wrapper step fails; the camera pop target keeps the shared wrapper and gets no pop filter, so the other scene\'s item never tilts', async () => {
  await loadIntoHost(c, PROJECT);
  const a0 = await wrapOf('a', 'mark'), b0 = await wrapOf('b', 'sign');
  assert.deepEqual([a0.share, b0.share, a0.wrap === b0.wrap], [2, 2, true], 'one shared wrapper to begin with');
  const before = (await c.call('campop.status', { layer: 'sign' })).item.filters;
  await c.call('campop.set', { on: true, layers: ['mark'], fx: { enabled: ['tilt'] } });
  const a = await wrapOf('a', 'mark'), b = await wrapOf('b', 'sign');
  assert.deepEqual([a.share, b.share, a.wrap === b.wrap], [2, 2, true], 'the failed step left the wrapper shared');
  const ma = (await c.call('campop.status', { layer: 'mark' })).item;
  const sb = (await c.call('campop.status', { layer: 'sign' })).item;
  assert.equal(ma.tiltFilter, false, 'no tilt filter for the target on a shared wrapper');
  assert.equal(sb.filters, before, `the other scene's item: its wrapper has the same ${before} filter(s) as before`);
  assert.equal(ma.filters, before, 'the same wrapper: nothing added');
  const lines = (await c.call('log.tail', { lines: 400 })).lines;
  assert.ok(lines.some((l) => /campop: no wrapper for the neon \/ tilt \/ spotlight \/ freeze filter \(test: UJWALAM_TEST_CAMPOP_RESTAGE_FAIL\)/.test(l)), 'the failed step is logged');
  assert.ok(lines.some((l) => /campop: H\/a\/mark shows a wrapper 2 item\(s\) share; no pop filter on it/.test(l)), 'why the target gets no filter');
  await c.call('campop.set', { on: false });
});

test('LOW 4: Move loaded but it makes no transition: transitions.types says broken; a switch to Move runs a fade and says why', { skip: NO_MOVE }, async () => {
  const info = await c.call('host.info', {});
  assert.ok(info.loadedModules.includes('move-transition.dll'), 'the plugin is loaded');
  const types = await c.call('transitions.types', {});
  const mv = types.types.find((x) => x.type === 'move');
  assert.deepEqual([mv.available, mv.why, mv.settings], [false, 'broken', undefined]);
  const again = (await c.call('transitions.types', {})).types.find((x) => x.type === 'move');
  assert.deepEqual([again.available, again.why], [false, 'broken'], 'a failed read is not kept as settings');
  const r = await c.call('transitions.set', { canvas: 'H', type: 'move', durationMs: 600 });
  assert.deepEqual([r.H.type, r.H.fallback, r.H.why], ['move', true, 'broken']);
  const lines = (await c.call('log.tail', { lines: 400 })).lines;
  assert.ok(lines.some((l) => /move_transition unavailable \(the Move plugin is loaded but made no transition\)/.test(l)));
  await c.call('transitions.set', { canvas: 'H', type: 'cut' });
});
