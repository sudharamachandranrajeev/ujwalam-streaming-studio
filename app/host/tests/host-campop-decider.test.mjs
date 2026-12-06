// SPDX-License-Identifier: GPL-3.0-or-later
// Camera pop fail-safe in the host itself (D491 review fix): the host hides the camera at rest only while the overlay
// child that decides pops is running and says it can decide them. Kill that child mid-pop and the host's own tick shows
// the camera at its base look within a few frames, without any word from the studio; when the child is back (the
// overlay supervisor restarts it), the camera is hidden at rest again. D491 c: a child that stops sending its heartbeat
// (hung, but alive) counts as dead after 5 s too.
//   node --test app/host/tests/host-campop-decider.test.mjs   (needs the built host, the OBS runtime and the overlay root)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import path from 'node:path';
import { launchHost, stopHost } from '../lib/launch.mjs';
import { loadIntoHost } from '../lib/project.mjs';
import { REPO_ROOT } from '../lib/config.mjs';

const OUT = path.join(REPO_ROOT, 'out', 'host', 'tests');
const CAM = { visible: true, x: 20, y: 609, width: 394, height: 374 };
const PROJECT = {
  version: 1, id: 'campopdecider', name: 'Camera pop fail-safe', activeScene: 'main',
  canvases: [{ id: 'h', width: 1920, height: 1080, fps: 60 }],
  devices: [], overlays: [], outputs: [],
  scenes: [{ id: 'main', name: 'Main', layers: [
    { id: 'cam', type: 'color', name: 'Facecam', source: { color: '#00ff00' }, placements: { h: CAM } },
  ] }],
  audio: { tracks: [{ id: 't1', name: 'Track 1' }], sources: [] },
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let h;
let c;

async function until(fn, ms, what) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) assert.fail(`timed out: ${what}`);
    await sleep(25);
  }
}

before(async () => {
  mkdirSync(OUT, { recursive: true });
  const dataDir = mkdtempSync(path.join(OUT, 'campopdec-'));
  const overlayData = mkdtempSync(path.join(OUT, 'campopdec-ov-'));
  h = await launchHost({ dataDir, overlay: true, extraArgs: ['--headless', '--test-hooks', '--overlay-data-dir', overlayData], env: { UJWALAM_HEADLESS: '1' } });
  c = h.client;
  await loadIntoHost(c, PROJECT);
});

after(async () => {
  if (!h) return;
  const r = await stopHost(h);
  assert.equal(r.code, 0, 'host exits 0');
});

test('the overlay child killed mid-pop: the host shows the camera at base within a few frames, then hides it again once the child is back', async () => {
  await until(async () => (await c.call('host.status', {})).campop?.decider === true, 30000, 'the child decides pops');
  const pid = (await c.call('overlay.status', {})).pid;
  assert.ok(Number.isInteger(pid) && pid > 0, 'overlay child pid');
  await c.call('campop.set', { on: true, alwaysVisible: false, layers: ['cam'] });
  await sleep(150);
  let s = await c.call('campop.status', {});
  assert.equal(s.decider, true);
  assert.equal(s.item.visible, false, 'hidden at rest while the child decides');
  await c.call('campop.testTrigger', { durationMs: 20000 }); // a long pop: nothing would end it but the child
  await sleep(600);
  assert.equal((await c.call('campop.status', {})).up, true);
  process.kill(pid);
  const t0 = Date.now();
  s = await until(async () => { const x = await c.call('campop.status', {}); return x.decider === false && x.item.visible && x; }, 2000, 'shown after the kill');
  const ms = Date.now() - t0;
  assert.equal(s.up, false, 'the pop is dropped');
  assert.ok(Math.abs(s.item.w - s.item.baseW) <= 0.3 && Math.abs(s.item.x - s.item.baseX) < 0.01 && Math.abs(s.item.y - s.item.baseY) < 0.01, `base look: ${JSON.stringify(s.item)}`);
  console.log(`camera shown ${ms} ms after the child was killed (deadTicks ${s.deadTicks})`);
  // the supervisor restarts the child; once it decides again, the camera is hidden at rest
  await until(async () => (await c.call('host.status', {})).campop?.decider === true, 30000, 'the child is back');
  s = await until(async () => { const x = await c.call('campop.status', {}); return x.decider === true && !x.item.visible && x; }, 2000, 'hidden again');
  assert.equal(s.up, false);
  await c.call('campop.set', { on: false });
});

test('D491 c: a hung overlay child (no heartbeat for Overlay::kBeatDeadMs = 5 s) counts as dead: the camera shows; beats again: hidden at rest', async () => {
  await until(async () => (await c.call('host.status', {})).campop?.decider === true, 30000, 'the child decides pops');
  let o = await c.call('overlay.status', {});
  assert.ok(Number.isInteger(o.beatAgeMs) && o.beatAgeMs <= 2500, `beats arrive about every second: age ${o.beatAgeMs} ms`);
  await c.call('campop.set', { on: true, alwaysVisible: false, layers: ['cam'] });
  await sleep(150);
  assert.equal((await c.call('campop.status', {})).item.visible, false, 'hidden at rest');
  // the child keeps running (its process and pipe are fine) but its beats are dropped: as if its event loop hung
  const t0 = Date.now();
  await c.call('overlay.testBeats', { ignore: true });
  const s = await until(async () => { const x = await c.call('campop.status', {}); return x.decider === false && x.item.visible && x; }, 9000, 'shown once the beats stop');
  const ms = Date.now() - t0;
  assert.ok(ms >= 3000, `not before the limit (5 s since the last beat): ${ms} ms`);
  assert.ok(Math.abs(s.item.w - s.item.baseW) <= 0.3, 'base look');
  o = await c.call('overlay.status', {});
  assert.ok(o.beatAgeMs >= 5000, `beat age ${o.beatAgeMs}`);
  console.log(`camera shown ${ms} ms after the beats stopped`);
  await c.call('overlay.testBeats', { ignore: false });
  await until(async () => { const x = await c.call('campop.status', {}); return x.decider === true && !x.item.visible && x; }, 4000, 'hidden again once a beat arrives');
  await assert.rejects(c.call('overlay.testBeats', { ignore: 'yes' }), (e) => e.code === -32602);
  await c.call('campop.set', { on: false });
});
