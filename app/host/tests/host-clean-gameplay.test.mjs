// SPDX-License-Identifier: GPL-3.0-or-later
// D413 item 1, clean gameplay recording, on a real host (headless, no real platform, no stream at all):
//   - with host config cleanGameplay on, an output plan with an H recording gets one more rung "clean" on canvas G and
//     a record sink "record-clean" that follows the H record sink; record.start records H + V + clean, record.stop
//     stops all three;
//   - the clean file is <H base>-g-<the H file's stamp>.mkv, 16:9 at the H canvas size, H.264 + one AAC track, and shows
//     the capture card alone over the whole frame (an overlay band and the background seen in the H file are absent);
//   - it starts within a frame or two of the H file (liveForMs of both sinks in one status answer) and runs as long;
//   - the encoder budget: with a probe answer of no free session (or no NVENC) the clean track is skipped with the
//     reason, and the H and V recordings run as before; switched off while idle it is gone; switched while recording it
//     waits for the next start; no capture-card layer = no clean track;
//   - its bytes per hour are measured (test pattern content: a flat colour, so a lower bound; the CBR budget is in
//     data/live/clean-gameplay.json).
// The capture card is the host's test source (--test-hooks: devices.testSet + ujw_test_capture, 64 x 36 green frames);
// no device is listed or opened. Needs the built host, the OBS runtime, NVENC, ffmpeg/ffprobe on PATH and Windows.
//   node --test app/host/tests/host-clean-gameplay.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { launchHost, stopHost } from '../lib/launch.mjs';
import { loadIntoHost } from '../lib/project.mjs';
import { REPO_ROOT } from '../lib/config.mjs';
import { probe } from '../lib/ffprobe.mjs';

const OUT = path.join(REPO_ROOT, 'out', 'host', 'tests');
const FFMPEG = process.env.FFMPEG || 'ffmpeg';
const HEADLESS = { UJWALAM_HEADLESS: '1' };
const KBPS = 10000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const NAME = 'UJW Test Capture Card'; // a name no real device has
const P1 = '\\\\?\\usb#vid_0000&pid_0001&mi_00#7&dddd&0&0000#{65e8773d-8f56-11d0-a3b9-00a0c9223196}\\global';
const W = 1280; const H = 720; const FPS = 30;

const full = (w, h) => ({ visible: true, x: 0, y: 0, width: w, height: h });
function doc({ capture = true } = {}) {
  const layers = [
    { id: 'bg', type: 'color', name: 'Background', source: { color: '#101820' }, placements: { h: full(W, H), v: full(H, W) } },
    // the game in a window of the H canvas (the clean track must still show its whole frame over the whole canvas)
    ...(capture ? [{ id: 'cap', type: 'capture', name: 'Game', source: { device: 'dev-card' },
      placements: { h: { visible: true, x: 320, y: 180, width: 640, height: 360 }, v: { visible: true, x: 0, y: 440, width: 720, height: 405 } } }] : []),
    // an overlay over the game on both canvases (the clean track must not show it)
    { id: 'band', type: 'color', name: 'Overlay band', source: { color: '#ff00ff' }, placements: { h: { visible: true, x: 0, y: 0, width: W, height: 260 }, v: full(H, 300) } },
  ];
  return {
    version: 1, id: 'clean-gameplay', name: 'Clean gameplay test', activeScene: 'main',
    canvases: [{ id: 'h', width: W, height: H, fps: FPS }, { id: 'v', width: H, height: W, fps: FPS }],
    devices: [{ id: 'dev-card', kind: 'capture-card', name: 'Capture card', match: { name: NAME, deviceId: P1 } }],
    overlays: [], outputs: [], scenes: [{ id: 'main', name: 'Main', layers }],
    audio: { tracks: [{ id: 't1', name: 'Track 1' }], sources: [] },
  };
}
const PLAN = {
  rungs: [
    { id: 'rh', canvas: 'H', codec: 'h264', encoder: 'nvenc', rc: 'cbr', w: W, h: H, fps: FPS, bitrate: 4000, gopSec: 2 },
    { id: 'rv', canvas: 'V', codec: 'h264', encoder: 'nvenc', rc: 'cbr', w: H, h: W, fps: FPS, bitrate: 2500, gopSec: 2 },
  ],
  audio: { bitrate: 160, sampleRate: 48000 },
  sinks: [
    { id: 'rec-h', rung: 'rh', platform: 'local', proto: 'file', priority: 5, target: { transport: 'file', name: 'cg-h.mkv' } },
    { id: 'rec-v', rung: 'rv', platform: 'local', proto: 'file', priority: 6, target: { transport: 'file', name: 'cg-v.mkv' } },
  ],
};

let h; let c; let work;
const status = () => c.call('outputs.status');
const sink = async (id) => (await status()).sinks.find((s) => s.id === id);
async function until(fn, what, ms = 15_000, step = 100) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await sleep(step);
  }
}
async function configure() {
  for (let i = 0; ; i++) { // another agent's test may hold the GPU outputs: wait, never fight it
    try { return await c.call('outputs.configure', PLAN); } catch (e) {
      if (i >= 20 || !/active|busy/i.test(String(e.message))) throw e;
      await sleep(3000);
    }
  }
}
async function recordFor(ms) {
  await c.call('record.start', {});
  const ids = (await status()).sinks.filter((s) => s.kind === 'record' && s.state !== 'failed').map((s) => s.id);
  await until(async () => { const st = await status(); return ids.every((id) => st.sinks.find((s) => s.id === id).state === 'live'); }, 'recordings live');
  const live = await status();
  await sleep(ms);
  const before = await status();
  await c.call('record.stop', {});
  await until(async () => (await status()).sinks.every((s) => !['starting', 'live', 'stopping'].includes(s.state)), 'recordings stopped');
  return { live, before };
}
/** One frame of a file at t seconds, scaled to 32 x 18, as RGB triples. */
function frame(file, t) {
  const r = spawnSync(FFMPEG, ['-v', 'error', '-ss', String(t), '-i', file, '-frames:v', '1', '-vf', 'scale=32:18:flags=area', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
    { maxBuffer: 1 << 20, windowsHide: true });
  assert.equal(r.status, 0, String(r.stderr));
  const px = [];
  for (let i = 0; i + 2 < r.stdout.length; i += 3) px.push([r.stdout[i], r.stdout[i + 1], r.stdout[i + 2]]);
  assert.equal(px.length, 32 * 18);
  return (x, y) => px[y * 32 + x];
}
const green = ([r, g, b]) => g > 150 && r < 90 && b < 90;
const magenta = ([r, g, b]) => r > 150 && b > 150 && g < 90;

before(async () => {
  mkdirSync(OUT, { recursive: true });
  work = mkdtempSync(path.join(OUT, 'clean-gameplay-'));
  const cfg = path.join(work, 'host-config.json');
  writeFileSync(cfg, JSON.stringify({ cleanGameplay: { on: true, kbps: KBPS } }));
  h = await launchHost({ dataDir: path.join(work, 'host-data'), extraArgs: ['--test-hooks', '--headless', '--host-config', cfg], env: HEADLESS, timeoutMs: 60000 });
  c = h.client;
  await c.call('devices.testSet', { devices: [{ kind: 'video', name: NAME, path: P1 }] });
  await loadIntoHost(c, doc());
  await until(async () => (await c.call('layers.list', { scene: 'main', canvas: 'H' })).layers.find((l) => l.id === 'cap')?.width === 64, 'frames from the test capture card');
});

after(async () => {
  if (!h) return;
  try { await c.call('outputs.stop', {}); } catch { /* not running */ }
  const r = await stopHost(h);
  assert.equal(r.code, 0, 'host exits 0');
});

test('H + V + clean: the clean file is the capture card alone, 16:9 at the canvas size, same stamp, starts with H', { timeout: 120_000 }, async () => {
  const conf = await configure();
  const st = await status();
  console.log(`probe: ${JSON.stringify(st.probe)}`);
  assert.equal(st.clean.state, 'ready', `clean: ${JSON.stringify(st.clean)}`);
  assert.deepEqual([st.clean.sink, st.clean.rung, st.clean.follows, st.clean.layer], ['record-clean', 'clean', 'rec-h', 'cap']);
  const rung = st.rungs.find((r) => r.id === 'clean');
  assert.deepEqual([rung.canvas, rung.width ?? rung.w, rung.height ?? rung.h, rung.bitrate], ['G', W, H, KBPS], JSON.stringify(rung));
  assert.ok(!(conf.warnings ?? []).some((w) => /clean/.test(w)), 'no clean warning');
  assert.equal(st.rungs.length, 3, 'one more rung than the plan: H, V, clean');

  const { live, before } = await recordFor(6000);
  const [lh, lg] = ['rec-h', 'record-clean'].map((id) => live.sinks.find((s) => s.id === id));
  const gapMs = lh.liveForMs - lg.liveForMs;
  console.log(`start gap H -> clean: ${gapMs} ms (${(gapMs / (1000 / FPS)).toFixed(2)} frames at ${FPS} fps)`);
  assert.ok(Math.abs(gapMs) <= 2 * 1000 / FPS, `clean starts within two frames of H (${gapMs} ms)`);

  const end = await status();
  const fh = end.sinks.find((s) => s.id === 'rec-h').path; const fv = end.sinks.find((s) => s.id === 'rec-v').path;
  const fg = end.sinks.find((s) => s.id === 'record-clean').path;
  const stamp = /^cg-h-(\d{8}-\d{6})\.mkv$/.exec(path.basename(fh))?.[1];
  assert.ok(stamp, fh);
  assert.equal(path.basename(fg), `cg-g-${stamp}.mkv`, 'the H base with -h swapped for -g, the H file stamp');
  assert.equal(path.dirname(fg), path.dirname(fh), 'next to the H and V files');
  for (const f of [fh, fv, fg]) assert.ok(existsSync(f), f);

  const pg = probe(fg); const ph = probe(fh);
  const vg = pg.streams.find((s) => s.type === 'video');
  assert.deepEqual([vg.codec, vg.width, vg.height], ['h264', W, H], '16:9 at the H canvas size');
  assert.deepEqual(pg.streams.filter((s) => s.type === 'audio').map((s) => s.codec), ['aac'], 'one AAC track (the shared audio encoder)');
  const dg = pg.durationSec; const dh = ph.durationSec;
  console.log(`durations: H ${dh.toFixed(3)} s, clean ${dg.toFixed(3)} s`);
  assert.ok(Math.abs(dh - dg) <= 3 / FPS + 0.1, `same length (H ${dh}, clean ${dg})`);

  // pixels: the clean frame is the green test card everywhere; the H frame has the overlay band and the background
  const g = frame(fg, 2); const hf = frame(fh, 2);
  for (const [x, y] of [[1, 1], [16, 2], [30, 1], [16, 9], [1, 16], [30, 16]]) assert.ok(green(g(x, y)), `clean pixel ${x},${y} is the game: ${g(x, y)}`);
  assert.ok(magenta(hf(16, 2)), `control: the H file shows the overlay band (${hf(16, 2)})`);
  assert.ok(!green(hf(1, 16)), `control: the H file shows the background around the game (${hf(1, 16)})`);
  assert.ok(green(hf(16, 12)), `control: the H file shows the game in its window (${hf(16, 12)})`);

  const bytes = statSync(fg).size;
  const gbh = bytes / dg * 3600 / 1e9;
  console.log(`clean file: ${bytes} bytes in ${dg.toFixed(2)} s = ${gbh.toFixed(3)} GB per hour (test pattern; CBR budget ${((KBPS + 160) * 1000 / 8 * 3600 / 1e9).toFixed(2)} GB/h)`);
  void before;
});

test('budget: no free NVENC session or no NVENC = no clean track, with the reason; H and V record as before', { timeout: 120_000 }, async () => {
  const need = 2; // rh + rv
  for (const [started, available, why] of [[need, true, /no free NVENC session/], [0, false, /NVENC is not available/]]) {
    await c.call('outputs.cleanTestProbe', { started, available });
    let conf;
    try { conf = await configure(); } finally { await c.call('outputs.cleanTestProbe', { started: -1, available: false }); }
    const st = await status();
    assert.equal(st.clean.state, 'skipped');
    assert.match(st.clean.reason, why);
    assert.ok(conf.warnings.some((w) => /clean gameplay recording skipped/.test(w)), 'the configure answer says so');
    assert.deepEqual(st.sinks.map((s) => s.id).sort(), ['rec-h', 'rec-v'], 'no clean sink');
    assert.equal(st.rungs.length, 2, 'the plan unchanged');
    await recordFor(1500);
    const done = await status();
    for (const id of ['rec-h', 'rec-v']) assert.ok(existsSync(done.sinks.find((s) => s.id === id).path), `${id} recorded`);
  }
  // one session free: ready
  await c.call('outputs.cleanTestProbe', { started: need + 1, available: true });
  try { await configure(); } finally { await c.call('outputs.cleanTestProbe', { started: -1, available: false }); }
  assert.equal((await status()).clean.state, 'ready');
});

test('the switch: off while idle removes it at once; a switch while recording waits for the next start', { timeout: 120_000 }, async () => {
  await configure();
  assert.equal((await status()).clean.state, 'ready');
  let r = await c.call('outputs.clean', { on: false });
  assert.equal(r.state, 'off');
  assert.ok(!(await status()).sinks.some((s) => s.clean), 'no clean sink');
  r = await c.call('outputs.clean', { on: true });
  assert.equal(r.state, 'ready', JSON.stringify(r));
  // while recording: kept, applied at the next start
  await c.call('record.start', {});
  await until(async () => (await sink('record-clean'))?.state === 'live', 'clean live');
  r = await c.call('outputs.clean', { on: false });
  assert.deepEqual([r.state, r.pending], ['pending', true]);
  assert.equal((await sink('record-clean')).state, 'live', 'the running clean recording is not touched');
  await c.call('record.stop', {});
  await until(async () => (await status()).sinks.every((s) => !['starting', 'live', 'stopping'].includes(s.state)), 'stopped');
  await c.call('record.start', {});
  const st = await status();
  assert.equal(st.clean.state, 'off'); assert.ok(!st.sinks.some((s) => s.clean), 'applied at the next start');
  await until(async () => (await sink('rec-h'))?.state === 'live', 'H live');
  await c.call('record.stop', {});
  await until(async () => (await status()).sinks.every((s) => !['starting', 'live', 'stopping'].includes(s.state)), 'stopped');
  await c.call('outputs.clean', { on: true });
});

test('the card unplugged at the start: the clean track does not start, H and V do; no capture-card layer = no clean track', { timeout: 120_000 }, async () => {
  await configure();
  await c.call('devices.testSet', { devices: [] });
  await c.call('record.start', {});
  await until(async () => (await sink('rec-h'))?.state === 'live', 'H live');
  const cs = await sink('record-clean');
  assert.equal(cs.state, 'failed'); assert.match(cs.lastError, /capture card is not connected/);
  assert.equal((await sink('rec-v')).state, 'live');
  await c.call('record.stop', {});
  await until(async () => (await status()).sinks.every((s) => !['starting', 'live', 'stopping'].includes(s.state)), 'stopped');
  await c.call('devices.testSet', { devices: [{ kind: 'video', name: NAME, path: P1 }] });
  // a project with no capture-card layer
  await loadIntoHost(c, doc({ capture: false }));
  await configure();
  const st = await status();
  assert.equal(st.clean.state, 'skipped'); assert.match(st.clean.reason, /no capture card layer/);
  assert.deepEqual(st.sinks.map((s) => s.id).sort(), ['rec-h', 'rec-v']);
});
