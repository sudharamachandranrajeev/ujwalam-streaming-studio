// SPDX-License-Identifier: GPL-3.0-or-later
// D470 (render lag of the 2026-11-30 stream): host side of the fixes.
//   node --test app/host/tests/host-render-lag.test.mjs
// 1. A media layer (looping Wordmark) decodes on the GPU unless its source spec says hwDecode false; it stays open while
//    not shown unless the spec sets closeWhenInactive (review: closing reopens it on every scene switch). Checked through project.plan (the settings the host builds).
// 2. face.setRate: the face link's frame spacing follows the asked rate (1..30 per second), shown in face.status.
// Headless, no device opened. Needs the built host.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { launchHost, stopHost } from '../lib/launch.mjs';
import { REPO_ROOT } from '../lib/config.mjs';

const OUT = path.join(REPO_ROOT, 'out', 'host', 'tests');
let h, c, media;

function project(extra = {}) {
  const layer = (id, src) => ({
    id, type: 'media', name: `Wordmark ${id}`,
    source: { file: { base: 'media', rel: 'wm.wav' }, loop: true, ...src },
    placements: { h: { visible: true, x: 0, y: 0, width: 64, height: 36 } },
  });
  return {
    version: 1, id: 'render-lag', name: 'Render lag test', activeScene: 'main',
    canvases: [{ id: 'h', width: 640, height: 360, fps: 30 }],
    devices: [], overlays: [], outputs: [],
    scenes: [
      { id: 'main', name: 'Main', layers: [layer('wm-default', {}), layer('wm-cpu', { hwDecode: false, closeWhenInactive: true })] },
      { id: 'other', name: 'Other', layers: [layer('wm-other', {})] },
    ],
    audio: { tracks: [{ id: 't1', name: 'Track 1' }], sources: [] },
    ...extra,
  };
}

async function rpcErr(method, params) {
  try { await c.call(method, params); } catch (e) { return e; }
  assert.fail(`${method} should fail`);
}

before(async () => {
  mkdirSync(OUT, { recursive: true });
  media = mkdtempSync(path.join(OUT, 'render-lag-media-'));
  const b = Buffer.alloc(44 + 4800 * 2); // 0.1 s of silence, 48 kHz mono
  b.write('RIFF', 0); b.writeUInt32LE(36 + 9600, 4); b.write('WAVE', 8); b.write('fmt ', 12); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(48000, 24); b.writeUInt32LE(96000, 28); b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(9600, 40);
  writeFileSync(path.join(media, 'wm.wav'), b);
  h = await launchHost({
    dataDir: mkdtempSync(path.join(OUT, 'render-lag-')), extraArgs: ['--headless'],
    env: { UJWALAM_HEADLESS: '1', UJWALAM_FACE_LINK_KEY: randomBytes(32).toString('hex') }, timeoutMs: 60000,
  });
  c = h.client;
});

after(async () => {
  if (!h) return;
  const r = await stopHost(h);
  assert.equal(r.code, 0, 'host exits 0');
});

test('media layers: GPU decode by default and stay open; the source spec can turn decode off and closing on', async () => {
  const plan = await c.call('project.plan', { project: project(), bases: { media } });
  const src = (id) => plan.sources.find((s) => s.layer === id);
  for (const id of ['wm-default', 'wm-other']) {
    assert.equal(src(id).obsType, 'ffmpeg_source', id);
    assert.equal(src(id).hwDecode, true, `${id} decodes on the GPU`);
    assert.equal(src(id).closeWhenInactive, false, `${id} stays open (no reopen on a scene switch)`);
  }
  assert.equal(src('wm-cpu').hwDecode, false);
  assert.equal(src('wm-cpu').closeWhenInactive, true, 'a layer may turn closing on');
  const bad = project();
  bad.scenes[0].layers[0].source.hwDecode = 'yes';
  assert.equal((await rpcErr('project.plan', { project: bad, bases: { media } })).code, -32602, 'hwDecode must be a boolean');
});

test('face.setRate: frame spacing follows the rate (1..30 per second); out of range is refused', async () => {
  const st = await c.call('face.status', {});
  assert.equal(st.on, true, 'face link on (key given)');
  assert.equal(st.intervalMs, 33, 'default about 30 per second');
  assert.equal((await c.call('face.setRate', { fps: 12 })).intervalMs, 83);
  assert.equal((await c.call('face.status', {})).intervalMs, 83);
  assert.equal((await c.call('face.setRate', { fps: 1 })).intervalMs, 1000);
  assert.equal((await c.call('face.setRate', { fps: 30 })).intervalMs, 33, 'restored');
  for (const fps of [0, 31, 'x']) assert.equal((await rpcErr('face.setRate', { fps })).code, -32602, String(fps));
  assert.equal((await rpcErr('face.setRate', { fps: 12, extra: 1 })).code, -32602, 'unknown key');
});
