// SPDX-License-Identifier: GPL-3.0-or-later
// D413 item 1, clean gameplay recording, on a real host (headless, no real platform, no stream at all):
//   - with host config cleanGameplay on, an output plan with an H recording gets one more rung "clean" on canvas G and
//     a record sink "record-clean" that follows the H record sink; record.start records H + V + clean, record.stop
//     stops all three;
//   - the clean file is <H base>-g-<the H file's stamp>.mkv, 16:9 at the H canvas size, H.264 + one AAC track, and shows
//     the capture card alone over the whole frame (an overlay band and the background seen in the H file are absent);
//   - sync (review H3): the host writes <G stem>.sync.json with the two files' measured time bases; a colour change of
//     the capture card is found in both files at the times the sync file predicts (within a frame), also when H joins
//     the stream's already running encoder (stream + replay buffer on air before record.start);
//   - the encoder budget: with a probe answer of no free session (or no NVENC) the clean track is skipped with the
//     reason, and the H and V recordings run as before; a resume that names record-clean still starts (review H1);
//   - the switch (review H4/M3): off while idle removes it at once; off while recording stops the clean recording at
//     once (H and V go on) and removes it once everything stops; on while idle sets it up at once;
//   - shedding (review H4/M5): skipped encoder frames or low disk stop the clean recording alone (clean.run "shed"),
//     low disk at the start skips it; a removed card layer stops it (review M1) and a re-added one records again;
//   - the card unplugged at the start: not started, sink "stopped" (never "failed", review H2), clean.run "skipped";
//   - D488 b: paused while streaming (default on): a recording started on air has no clean track (clean.run "paused"),
//     a stream started while recording stops it (H and V go on), a record-only session records it; switched off
//     (outputs.clean {pauseWhileLive: false}) it records on air again;
//   - its bytes per hour are measured (test pattern content: a flat colour, so a lower bound; the CBR budget is in
//     data/live/clean-gameplay.json).
// The capture card is the host's test source (--test-hooks: devices.testSet + ujw_test_capture, 64 x 36 green frames);
// no device is listed or opened. Needs the built host, the OBS runtime, NVENC, ffmpeg/ffprobe on PATH and Windows.
//   node --test app/host/tests/host-clean-gameplay.test.mjs
import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, statfsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { launchHost, stopHost } from '../lib/launch.mjs';
import { loadIntoHost } from '../lib/project.mjs';
import { REPO_ROOT } from '../lib/config.mjs';
import { probe } from '../lib/ffprobe.mjs';

const OUT = path.join(REPO_ROOT, 'out', 'host', 'tests');
const FFMPEG = process.env.FFMPEG || 'ffmpeg';
const FFPROBE = process.env.FFPROBE || 'ffprobe';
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
const idle = () => until(async () => (await status()).sinks.every((s) => !['starting', 'live', 'stopping', 'retrying'].includes(s.state)), 'everything stopped');
async function recordFor(ms, params = {}) {
  await c.call('record.start', params);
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
const red = ([r, g, b]) => r > 150 && g < 90 && b < 90;
const RED = 0xFF0000; const GREEN = 0x00B000;
/** -ss time (seconds from the container start, as ffmpeg and the clip maker count) of the first frame whose pixel
 *  (x, y) of a 32 x 18 scale passes test, or null. */
function firstFrameAt(file, x, y, test) {
  const pr = spawnSync(FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'frame=best_effort_timestamp_time:format=start_time', '-of', 'json', file],
    { maxBuffer: 1 << 26, windowsHide: true });
  assert.equal(pr.status, 0, String(pr.stderr));
  const j = JSON.parse(pr.stdout);
  const times = j.frames.map((f) => Number(f.best_effort_timestamp_time)); const start = Number(j.format.start_time || 0);
  const r = spawnSync(FFMPEG, ['-v', 'error', '-i', file, '-map', '0:v:0', '-vf', 'scale=32:18:flags=area', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
    { maxBuffer: 1 << 28, windowsHide: true });
  assert.equal(r.status, 0, String(r.stderr));
  const fsz = 32 * 18 * 3;
  assert.equal(r.stdout.length / fsz, times.length, 'one decoded frame per probed frame');
  for (let i = 0; i < times.length; i++) {
    const o = i * fsz + (y * 32 + x) * 3;
    if (test([r.stdout[o], r.stdout[o + 1], r.stdout[o + 2]])) return { t: times[i] - start, start };
  }
  return null;
}
/** The colour change in the H file (the game window, 16,10) and the clean file (the whole frame, 16,9), against the
 *  sync file: the clean time = the H time + offsetSec + H start - G start. -> { off, errFrames, naiveFrames }. */
function checkSync(fh, fg, syncFile) {
  assert.ok(syncFile && existsSync(syncFile), `sync file ${syncFile}`);
  const sync = JSON.parse(readFileSync(syncFile, 'utf8'));
  assert.equal(sync.kind, 'ujwalam-clean-gameplay-sync');
  assert.deepEqual([sync.h.file, sync.g.file], [path.basename(fh), path.basename(fg)]);
  const th = firstFrameAt(fh, 16, 10, red); const tg = firstFrameAt(fg, 16, 9, red);
  assert.ok(th && tg, 'the colour change is in both files');
  const off = sync.offsetSec + th.start - tg.start;
  const errFrames = (tg.t - (th.t + off)) * FPS; const naiveFrames = (tg.t - th.t) * FPS;
  console.log(`sync: offsetSec ${sync.offsetSec.toFixed(4)} (with start times ${off.toFixed(4)} s); the colour change at H ${th.t.toFixed(4)} s, clean ${tg.t.toFixed(4)} s: predicted within ${errFrames.toFixed(2)} frames (with no offset: ${naiveFrames.toFixed(2)} frames)`);
  assert.ok(Math.abs(errFrames) <= 1.01, `the sync file predicts the clean time within a frame (${errFrames.toFixed(2)} frames)`);
  return { off, errFrames, naiveFrames, timing: [sync.h.timing, sync.g.timing] };
}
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

// Every test leaves the shared host idle, also when it fails: a test that failed while recording or streaming left the
// outputs active, and every later test failed on "outputs are active" (CI 2026-12-12, D539). Each test still
// configures its own plan; this only ends what a failed one left running and clears its test loads.
afterEach(async () => {
  if (!h) return;
  try {
    try { await c.call('record.stop', {}); } catch { /* not recording */ }
    try { await c.call('stream.stop', {}); } catch { /* not streaming */ }
    await c.call('outputs.cleanTestLoad', { skipped: 0, freeGb: -1, busy: 0, diskDelayMs: 0 });
    await idle();
  } catch (e) { console.log(`after the test: the host did not return to idle (${e?.message ?? e})`); }
});

after(async () => {
  if (!h) return;
  try { await c.call('outputs.stop', {}); } catch { /* not running */ }
  const r = await stopHost(h);
  assert.equal(r.code, 0, `host exits 0${r.crashReport ? `\n${r.crashReport}` : ''}`); // D485: the crash report, if any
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

  await c.call('record.start', {});
  await until(async () => (await status()).sinks.every((s) => s.state === 'live'), 'recordings live');
  await sleep(2500);
  await c.call('devices.testSet', { colour: RED });
  await sleep(3500);
  const mid = await status();
  await c.call('record.stop', {});
  await idle();
  await c.call('devices.testSet', { colour: GREEN });
  assert.equal(mid.clean.run, 'recording', JSON.stringify(mid.clean));
  assert.equal(typeof mid.clean.offsetSec, 'number', 'the time bases are measured');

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

  const cs = checkSync(fh, fg, end.clean.syncFile);
  assert.equal(end.clean.run, 'stopped');
  assert.deepEqual(cs.timing, ['render', 'render'], 'second review N5: both files timed by the render time of their frames');

  // second review N6: the free space the disk floor is compared with is in GiB (1024^3), as the readiness check counts
  const sf = statfsSync(path.dirname(fh));
  const gib = (sf.bavail * sf.bsize) / 1024 ** 3;
  console.log(`free space: host ${end.clean.freeGb.toFixed(3)} GiB, node ${gib.toFixed(3)} GiB (in 10^9: ${(gib * 1024 ** 3 / 1e9).toFixed(3)}); floor ${end.clean.minFreeGb}`);
  assert.ok(Math.abs(end.clean.freeGb - gib) < 0.25, `GiB (${end.clean.freeGb} vs ${gib})`);

  // pixels: the clean frame is the green test card everywhere; the H frame has the overlay band and the background
  const g = frame(fg, 1); const hf = frame(fh, 1);
  for (const [x, y] of [[1, 1], [16, 2], [30, 1], [16, 9], [1, 16], [30, 16]]) assert.ok(green(g(x, y)), `clean pixel ${x},${y} is the game: ${g(x, y)}`);
  assert.ok(magenta(hf(16, 2)), `control: the H file shows the overlay band (${hf(16, 2)})`);
  assert.ok(!green(hf(1, 16)), `control: the H file shows the background around the game (${hf(1, 16)})`);
  assert.ok(green(hf(16, 12)), `control: the H file shows the game in its window (${hf(16, 12)})`);

  const bytes = statSync(fg).size;
  const gbh = bytes / dg * 3600 / 1e9;
  console.log(`clean file: ${bytes} bytes in ${dg.toFixed(2)} s = ${gbh.toFixed(3)} GB per hour (test pattern; CBR budget ${((KBPS + 160) * 1000 / 8 * 3600 / 1e9).toFixed(2)} GB/h)`);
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
    await recordFor(1500, { sinks: ['rec-h', 'rec-v', 'record-clean'] }); // review H1: a resume names it; skipped here
    const done = await status();
    for (const id of ['rec-h', 'rec-v']) assert.ok(existsSync(done.sinks.find((s) => s.id === id).path), `${id} recorded`);
  }
  // one session free: ready
  await c.call('outputs.cleanTestProbe', { started: need + 1, available: true });
  try { await configure(); } finally { await c.call('outputs.cleanTestProbe', { started: -1, available: false }); }
  assert.equal((await status()).clean.state, 'ready');
});

test('the switch: off while idle removes it at once; off while recording stops it at once and removes it once idle', { timeout: 120_000 }, async () => {
  await configure();
  assert.equal((await status()).clean.state, 'ready');
  let r = await c.call('outputs.clean', { on: true });
  assert.deepEqual([r.state, r.pending], ['ready', false], 'the same value changes nothing (review M3)');
  r = await c.call('outputs.clean', { on: false });
  assert.equal(r.state, 'off');
  assert.ok(!(await status()).sinks.some((s) => s.clean), 'no clean sink');
  r = await c.call('outputs.clean', { on: true });
  assert.equal(r.state, 'ready', JSON.stringify(r));
  // while recording: the clean recording stops at once, H and V go on
  await c.call('record.start', {});
  await until(async () => (await sink('record-clean'))?.state === 'live', 'clean live');
  r = await c.call('outputs.clean', { on: false });
  assert.deepEqual([r.state, r.pending], ['off', true]);
  await until(async () => (await sink('record-clean'))?.state === 'stopped', 'the clean recording stopped at once');
  const st = await status();
  assert.deepEqual([st.clean.run, st.clean.runReason], ['stopped', 'switched off in Settings']);
  for (const id of ['rec-h', 'rec-v']) assert.equal(st.sinks.find((s) => s.id === id).state, 'live', `${id} goes on`);
  await c.call('record.stop', {});
  await idle();
  // idle: the supervisor removes its encoder and canvas
  await until(async () => { const x = await status(); return !x.sinks.some((s) => s.clean) && x.clean.state === 'off' && !x.clean.pending; }, 'removed once idle');
  r = await c.call('outputs.clean', { on: true });
  assert.equal(r.state, 'ready', 'on while idle: set up at once');
});

test('shedding: skipped encoder frames or low disk stop the clean recording alone; low disk at the start skips it', { timeout: 120_000 }, async () => {
  await configure();
  try {
    await c.call('record.start', {});
    await until(async () => (await sink('record-clean'))?.state === 'live', 'clean live');
    await sleep(4000); // past the grace after its start
    await c.call('outputs.cleanTestLoad', { skipped: 1000, freeGb: -1 });
    await until(async () => (await status()).clean.run === 'shed', 'shed on skipped frames');
    let st = await status();
    assert.match(st.clean.runReason, /skipped 1000 frames .* to protect the stream/);
    await until(async () => (await sink('record-clean')).state === 'stopped', 'clean stopped');
    st = await status();
    for (const id of ['rec-h', 'rec-v']) assert.equal(st.sinks.find((s) => s.id === id).state, 'live', `${id} goes on`);
    await c.call('outputs.cleanTestLoad', { skipped: 0, freeGb: -1 });
    await c.call('record.stop', {});
    await idle();
    await sleep(1500); // the supervisor's idle pass lets a shed clean track start again
    // the disk: below the floor at the start = not started; during the recording = stopped
    await c.call('outputs.cleanTestLoad', { skipped: 0, freeGb: 10 });
    await c.call('record.start', {});
    await until(async () => (await sink('rec-h'))?.state === 'live', 'H live');
    st = await status();
    assert.equal(st.clean.run, 'skipped'); assert.match(st.clean.runReason, /only 10 GB free/);
    assert.ok(['idle', 'stopped'].includes(st.sinks.find((s) => s.id === 'record-clean').state), 'not started, not failed');
    await c.call('record.stop', {});
    await idle();
    await c.call('outputs.cleanTestLoad', { skipped: 0, freeGb: 500 });
    await c.call('record.start', {});
    await until(async () => (await sink('record-clean'))?.state === 'live', 'clean live with room');
    await c.call('outputs.cleanTestLoad', { skipped: 0, freeGb: 10 });
    await until(async () => (await status()).clean.run === 'shed', 'shed on low disk', 15_000);
    assert.match((await status()).clean.runReason, /only 10 GB free .* keep room for the stream recordings/);
    assert.equal((await sink('rec-h')).state, 'live');
    await c.call('record.stop', {});
    await idle();
  } finally {
    await c.call('outputs.cleanTestLoad', { skipped: 0, freeGb: -1 });
  }
});

test('a removed card layer stops the clean recording; a re-added one records again', { timeout: 120_000 }, async () => {
  await configure();
  await c.call('record.start', {});
  await until(async () => (await sink('record-clean'))?.state === 'live', 'clean live');
  await c.call('layers.remove', { scene: 'main', layer: 'cap' });
  await until(async () => (await sink('record-clean'))?.state === 'stopped', 'clean stopped');
  const st = await status();
  assert.deepEqual([st.clean.run, st.clean.runReason], ['stopped', 'its capture card layer was removed']);
  assert.equal(st.clean.layer, null, 'the source is let go');
  assert.equal(st.sinks.find((s) => s.id === 'rec-h').state, 'live');
  await c.call('record.stop', {});
  await idle();
  await loadIntoHost(c, doc());
  await until(async () => (await c.call('layers.list', { scene: 'main', canvas: 'H' })).layers.find((l) => l.id === 'cap')?.width === 64, 'frames again');
  await c.call('record.start', {});
  await until(async () => (await sink('record-clean'))?.state === 'live', 'clean live from the new layer\'s source');
  assert.equal((await status()).clean.layer, 'cap');
  await c.call('record.stop', {});
  await idle();
});

test('second review N1: the card layer removed while G renders and records, repeatedly; a project load while recording is refused; H and V untouched', { timeout: 240_000 }, async () => {
  await configure();
  const names = async (canvas) => (await c.call('layers.list', { scene: 'main', canvas })).layers.map((l) => l.id).sort();
  for (let i = 0; i < 6; i++) {
    await c.call('record.start', {});
    await until(async () => (await sink('record-clean'))?.state === 'live', `clean live (cycle ${i})`);
    // a project load while recording is refused (outputs active), the recording goes on
    await assert.rejects(() => loadIntoHost(c, doc()), /active/i, 'no project load while recording');
    await sleep(300 + 150 * i); // G renders the card for a while (libobs frees a removed source's item at its next render)
    await c.call('layers.remove', { scene: 'main', layer: 'cap' });
    if (i % 2) {
      // stop at once: the release of the clean item meets the render that prunes it
      await c.call('record.stop', {});
    } else {
      await until(async () => (await sink('record-clean'))?.state === 'stopped', `clean stopped (cycle ${i})`);
      for (const id of ['rec-h', 'rec-v']) assert.equal((await sink(id)).state, 'live', `${id} goes on (cycle ${i})`);
      await sleep(500); // more renders of G with the item gone
      await c.call('record.stop', {});
    }
    await idle();
    assert.deepEqual(await names('H'), ['band', 'bg'], `the H scene items are the H scene's (cycle ${i})`);
    assert.deepEqual(await names('V'), ['band', 'bg'], `the V scene items are the V scene's (cycle ${i})`);
    const st = await status();
    const fh = st.sinks.find((s) => s.id === 'rec-h').path;
    const last = frame(fh, Math.max(0, probe(fh).durationSec - 0.2));
    assert.ok(magenta(last(16, 2)), `the H file still shows its overlay band at its end (cycle ${i})`);
    // the project again (new sources, new items: freed memory is reused), recording from the new card layer
    await loadIntoHost(c, doc());
    await until(async () => (await c.call('layers.list', { scene: 'main', canvas: 'H' })).layers.find((l) => l.id === 'cap')?.width === 64, `frames again (cycle ${i})`);
    assert.deepEqual(await names('H'), ['band', 'bg', 'cap']);
    assert.deepEqual(await names('V'), ['band', 'bg', 'cap']);
    await configure();
  }
  await recordFor(1500);
  const st = await status();
  assert.deepEqual([st.clean.run, st.clean.layer], ['stopped', 'cap'], 'the clean track records after the cycles');
  assert.ok(existsSync(st.sinks.find((s) => s.id === 'record-clean').path));
  assert.ok(Array.isArray((await status()).sinks), 'the host is alive');
});

test('second review N5: an H rung with no B-frames (the clean rung has 2): the sync file still predicts the clean times within a frame', { timeout: 120_000 }, async () => {
  const plan = { ...PLAN, rungs: PLAN.rungs.map((r) => r.id === 'rh' ? { ...r, options: { bf: 0 } } : r) };
  await c.call('outputs.configure', plan);
  try {
    await c.call('record.start', {});
    await until(async () => (await status()).sinks.every((s) => s.state === 'live'), 'recordings live');
    await sleep(2500);
    await c.call('devices.testSet', { colour: RED });
    await sleep(3000);
    await c.call('record.stop', {});
    await idle();
    await c.call('devices.testSet', { colour: GREEN });
    const end = await status();
    const fh = end.sinks.find((s) => s.id === 'rec-h').path; const fg = end.sinks.find((s) => s.id === 'record-clean').path;
    const cs = checkSync(fh, fg, end.clean.syncFile);
    assert.deepEqual(cs.timing, ['render', 'render']);
  } finally {
    await configure();
  }
});

test('second review N2: a start right after a stop is not held up by the pending switch\'s set-up probe; the switch is applied later', { timeout: 120_000 }, async () => {
  await configure();
  const waits = [];
  const probeMs = (await status()).probe?.durationMs; // the whole set-up probe, measured now on this GPU
  assert.equal(typeof probeMs, 'number', 'the configure probe was measured');
  console.log(`set-up probe: ${probeMs} ms`);
  const sweepFrom = Date.now();
  for (let delay = 0; delay <= 1200; delay += 100) {
    await c.call('record.start', {});
    await until(async () => (await sink('record-clean'))?.state === 'live', 'clean live');
    await c.call('outputs.clean', { on: false }); // while recording: pending
    await c.call('outputs.clean', { on: true }); // still pending (applied at the next idle, with an NVENC probe)
    assert.equal((await status()).clean.pending, true);
    await c.call('record.stop', {});
    await idle();
    await sleep(delay); // the supervisor's idle pass starts the probe about now
    const t0 = Date.now();
    await c.call('record.start', {});
    await until(async () => (await sink('rec-h'))?.state === 'live', 'H live', 15_000, 20);
    waits.push(Date.now() - t0);
    await c.call('record.stop', {});
    await idle();
  }
  console.log(`H live after a start right after a stop (ms): ${waits.join(', ')}`);
  // A start that meets a running probe waits for at most one probe encoder start and the forced stop and release of
  // the started ones (their NVENC sessions must be free before H starts), never for the probe's further encoder
  // starts or its 300 ms hold. Checked from the host log, so the check holds at any GPU speed (D484):
  const met = probeMeetings(sweepFrom).filter((p) => p.arrivals.length);
  console.log(`set-up probes a start met: ${met.length}, gave way: ${met.filter((p) => p.gaveWay).length}; ` +
    `probe encoders created: ${met.map((p) => `${p.created.length} of ${p.requested}`).join(', ')}`);
  assert.ok(met.length >= 1, 'the sweep met a running set-up probe at least once (else this test proves nothing)');
  for (const p of met) {
    const a = Math.min(...p.arrivals);
    assert.ok(p.gaveWay, `the probe a start met at +${Math.round(a - p.start)} ms gave way`);
    // the encoder already in obs_output_start finishes; no further one is created (5 ms: the log's ms resolution)
    const later = p.created.filter((t) => t > a + 5).map((t) => `+${Math.round(t - a)} ms`);
    assert.deepEqual(later, [], 'no probe encoder created after the start came');
  }
  // ... and, in time, no start waited for a whole set-up probe: a start's extra wait over the run's typical start
  // stays under the probe measured on this GPU in this run. The extra wait is one encoder start, the forced stop
  // (libobs ends a replay buffer at its next packet, about 0.5 s after the first probe encoder starts) and the
  // release, whose NVENC teardown took 38-109 ms on 2026-12-04 morning and 105-405 ms that evening; a fixed limit
  // (900 ms until D484) failed with the GPU slower while the logic above worked (evidence 2026-12-05-n2-start-timing).
  const typical = [...waits].sort((x, y) => x - y)[Math.floor(waits.length / 2)];
  const extra = waits.map((ms) => ms - typical);
  console.log(`typical start ${typical} ms; extra waits ${extra.join(', ')} ms against the ${probeMs} ms probe`);
  assert.ok(extra.every((ms) => ms < probeMs), `no start waited for a whole set-up probe (${waits.join(', ')} ms; probe ${probeMs} ms)`);
  await until(async () => { const x = (await status()).clean; return x.state === 'ready' && !x.pending; }, 'the switch applied once idle', 20_000);
});

const hostLog = () => readdirSync(path.join(work, 'host-data', 'logs')).map((f) => readFileSync(path.join(work, 'host-data', 'logs', f), 'utf8')).join('');
const gaveWay = () => (hostLog().match(/set-up probe gave way to a waiting action/g) ?? []).length;
/** The NVENC set-up probes in the host log from `since` (ms, this machine's clock, as the log's): start (its audio
 *  encoder created), the probe encoders' create times, done (its result line), requested, gaveWay, and the
 *  record.start calls that arrived while it ran (arrival = the call's log time minus its duration). */
function probeMeetings(since) {
  const lines = hostLog().split(/\r?\n/).map((l) => ({ t: Date.parse(l.slice(0, 24)), l })).filter((x) => x.t >= since);
  const probes = []; let p = null;
  for (const { t, l } of lines) {
    if (l.includes("encoder 'ujw:probe:audio' (ffmpeg_aac) created")) p = { start: t, created: [] };
    else if (p && /encoder 'ujw:probe:\d+' \(\w+\) created/.test(l)) p.created.push(t);
    else if (p && /\[host\] nvenc probe \w+: \d+ of (\d+) started/.test(l)) {
      probes.push({ ...p, done: t, requested: Number(l.match(/ of (\d+) started/)[1]) });
      p = null;
    }
  }
  const gave = lines.filter((x) => x.l.includes('set-up probe gave way to a waiting action')).map((x) => x.t);
  const starts = lines.flatMap(({ t, l }) => { const m = l.match(/rpc record\.start role=\w+ ok ([\d.]+)ms/); return m ? [t - Number(m[1])] : []; });
  return probes.map((pr) => ({ ...pr, gaveWay: gave.some((g) => g >= pr.done && g <= pr.done + 50), arrivals: starts.filter((a) => a >= pr.start && a <= pr.done) }));
}

test('third review 3: outputs.configure, outputs.stop and record.start all make a running set-up probe give way', { timeout: 180_000 }, async () => {
  await configure();
  const tc = Date.now(); await configure(); const plain = Date.now() - tc; // its own NVENC probe included
  const ts = Date.now(); await c.call('outputs.stop', {}); const plainStop = Date.now() - ts;
  console.log(`no probe running: outputs.configure ${plain} ms, outputs.stop ${plainStop} ms`);
  await c.call('outputs.cleanTestProbe', { started: -1, available: false, holdMs: 6000 }); // the idle probe holds 6 s
  try {
    const rows = [];
    for (const [what, act] of [['outputs.configure', () => c.call('outputs.configure', PLAN)], ['outputs.stop', () => c.call('outputs.stop', {})],
      ['record.start', async () => { await c.call('record.start', {}); await until(async () => (await sink('rec-h'))?.state === 'live', 'H live', 15_000, 20); }]]) {
      await c.call('record.start', {});
      await until(async () => (await sink('record-clean'))?.state === 'live', 'clean live');
      await c.call('outputs.clean', { on: false });
      await c.call('outputs.clean', { on: true }); // pending: the supervisor applies it at the next idle, with a probe
      await c.call('record.stop', {});
      await idle();
      const before = gaveWay();
      await sleep(2000); // the supervisor's idle pass (at most 1 s) has started the probe, which now holds 6 s
      const t0 = Date.now();
      await act();
      const ms = Date.now() - t0;
      await until(async () => gaveWay() > before, `the probe gave way to ${what}`, 5000);
      rows.push(`${what} ${ms} ms`);
      // waited at most one probe encoder start and the forced stop of the started ones, never the 6 s hold
      assert.ok(ms < (what === 'outputs.configure' ? plain : plainStop) + 1500, `${what} took ${ms} ms`);
      if (what === 'record.start') { await c.call('record.stop', {}); await idle(); }
    }
    console.log(`with a set-up probe running (6 s hold): ${rows.join(', ')}`);
  } finally {
    await c.call('outputs.cleanTestProbe', { started: -1, available: false });
  }
  await until(async () => { const x = (await status()).clean; return x.state === 'ready' && !x.pending; }, 'the switch applied once idle', 20_000);
});

test('third review 1: status stays fast while the free-space read is slow (it reads the last sample)', { timeout: 120_000 }, async () => {
  await configure();
  await c.call('outputs.cleanTestLoad', { skipped: 0, freeGb: -1, diskDelayMs: 4000 }); // each read waits 4 s first
  try {
    let worst = 0; let oldest = 0; const end = Date.now() + 12_000;
    while (Date.now() < end) {
      const t0 = Date.now(); const st = await status(); worst = Math.max(worst, Date.now() - t0);
      oldest = Math.max(oldest, st.clean.freeGbAgeMs ?? 0);
      assert.equal(typeof st.clean.freeGb, 'number', 'the last sample is shown');
      await sleep(50);
    }
    // the start path reads the sample too: a recording starts at once
    const t1 = Date.now(); await c.call('record.start', {}); await until(async () => (await sink('record-clean'))?.state === 'live', 'clean live', 15_000, 20);
    const startMs = Date.now() - t1;
    await c.call('record.stop', {}); await idle();
    console.log(`slow drive (4 s a read): slowest outputs.status ${worst} ms, oldest sample ${oldest} ms, record.start to clean live ${startMs} ms`);
    assert.ok(oldest > 6000, `the sampler was slowed (sample age up to ${oldest} ms)`);
    assert.ok(worst < 250, `status never waited for the drive (${worst} ms)`);
    assert.ok(startMs < 2500, `the start never waited for the drive (${startMs} ms)`);
  } finally {
    await c.call('outputs.cleanTestLoad', { skipped: 0, freeGb: -1, diskDelayMs: 0 });
  }
});

test('third review 2: a busy studio at the H start: the clean start is tried again while H records; the sync file still holds', { timeout: 120_000 }, async () => {
  await configure();
  // busy for the first 4 tries (the start and 3 retry passes, about 0.3 s): starts late
  await c.call('outputs.cleanTestLoad', { skipped: 0, freeGb: -1, busy: 4 });
  await c.call('record.start', {});
  await until(async () => (await sink('rec-h'))?.state === 'live', 'H live');
  await until(async () => (await sink('record-clean'))?.state === 'live', 'clean live after the retries', 5000, 20);
  await sleep(2500);
  await c.call('devices.testSet', { colour: RED });
  await sleep(2500);
  await c.call('record.stop', {});
  await idle();
  await c.call('devices.testSet', { colour: GREEN });
  const end = await status();
  const fh = end.sinks.find((s) => s.id === 'rec-h').path; const fg = end.sinks.find((s) => s.id === 'record-clean').path;
  const cs = checkSync(fh, fg, end.clean.syncFile);
  assert.ok(cs.off < -0.15, `the clean file started later (${cs.off.toFixed(3)} s)`);
  assert.ok(cs.off >= -2.5, 'inside the clip maker\'s usable range (-2.5..+3 s)');
  assert.match(hostLog(), /clean gameplay recording: started \d+ ms after its H recording/);
  // busy for longer than the retry time: skipped with the reason, H and V record
  await c.call('outputs.cleanTestLoad', { skipped: 0, freeGb: -1, busy: 1000 });
  try {
    await c.call('record.start', {});
    await until(async () => (await status()).clean.run === 'skipped' && /stayed busy/.test((await status()).clean.runReason ?? ''), 'given up after the retry time', 5000);
    for (const id of ['rec-h', 'rec-v']) assert.equal((await sink(id)).state, 'live', `${id} records`);
    assert.ok(['idle', 'stopped'].includes((await sink('record-clean')).state), 'never failed');
    await c.call('record.stop', {}); await idle();
  } finally {
    await c.call('outputs.cleanTestLoad', { skipped: 0, freeGb: -1, busy: 0 });
  }
});

test('the card unplugged at the start: the clean track does not start, H and V do; no capture-card layer = no clean track', { timeout: 120_000 }, async () => {
  await configure();
  await c.call('devices.testSet', { devices: [] });
  try {
    await c.call('record.start', {});
    await until(async () => (await sink('rec-h'))?.state === 'live', 'H live');
    const cs = await sink('record-clean');
    assert.ok(['idle', 'stopped'].includes(cs.state), `never a failed record sink (review H2): ${cs.state}`); assert.match(cs.lastError, /capture card is not connected/);
    const cl = (await status()).clean;
    assert.equal(cl.run, 'skipped'); assert.match(cl.runReason, /capture card is not connected/);
    assert.equal((await sink('rec-v')).state, 'live');
    await c.call('record.stop', {});
    await until(async () => (await status()).sinks.every((s) => !['starting', 'live', 'stopping'].includes(s.state)), 'stopped');
  } finally {
    // the card plugged in again also when the check above failed: the tests after this one need it (D539)
    await c.call('devices.testSet', { devices: [{ kind: 'video', name: NAME, path: P1 }] });
  }
  // a project with no capture-card layer
  await loadIntoHost(c, doc({ capture: false }));
  await configure();
  const st = await status();
  assert.equal(st.clean.state, 'skipped'); assert.match(st.clean.reason, /no capture card layer/);
  assert.deepEqual(st.sinks.map((s) => s.id).sort(), ['rec-h', 'rec-v']);
});

// D488 b: the clean recording pauses while streaming (one video encoder less on air). The stream goes to an ffmpeg RTMP
// listener on 127.0.0.1 (no platform, no key); each listener takes one connection.
function rtmpListener(port, file) {
  const ff = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-listen', '1', '-i', `rtmp://127.0.0.1:${port}/live/x`, '-c', 'copy', '-f', 'matroska', '-y', file],
    { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
  ff.stderr.resume();
  // The listener ends by itself when the stream stops; a 'q' to a gone ffmpeg fails later as an EPIPE 'error' event, not
  // a throw (full CI 2026-12-09), so the stop below treats it like the "gone" catch.
  ff.stdin.on('error', () => {});
  const exit = new Promise((r) => ff.on('exit', r));
  return { stop: async () => { try { ff.stdin.write('q'); } catch { /* gone */ } await Promise.race([exit, sleep(8000).then(() => ff.kill())]); } };
}
test('D488 b: paused while streaming: no clean track on air, a stream start stops it, record-only records it, the switch off records it', { timeout: 240_000 }, async () => {
  const PORT = 19800 + Math.floor(Math.random() * 90);
  const plan = { ...PLAN, sinks: [...PLAN.sinks, { id: 'st', rung: 'rh', platform: 'twitch', proto: 'rtmp', priority: 1, target: { transport: 'rtmp', port: PORT, app: 'live', stream: 'x' } }] };
  await loadIntoHost(c, doc()); // the test before leaves a project with no capture-card layer
  await until(async () => (await c.call('layers.list', { scene: 'main', canvas: 'H' })).layers.find((l) => l.id === 'cap')?.width === 64, 'frames from the test capture card');
  await c.call('outputs.cleanTestProbe', { started: -1, available: true });
  await c.call('outputs.cleanTestLoad', { skipped: 0, freeGb: -1 });
  await c.call('outputs.configure', plan);
  assert.equal((await status()).clean.pauseWhileLive, true, 'on by default');
  const recsLive = () => until(async () => { const st = await status(); return ['rec-h', 'rec-v'].every((id) => st.sinks.find((s) => s.id === id).state === 'live'); }, 'H and V recording');
  const stopAll = async () => { await c.call('record.stop', {}); try { await c.call('stream.stop', {}); } catch { /* not streaming */ } await idle(); };
  // 1. on air first, then record: the clean track does not start
  let l = rtmpListener(PORT, path.join(work, 'pause-1.mkv'));
  try {
    await sleep(800);
    await c.call('stream.start', { sinks: ['st'] });
    await until(async () => (await sink('st'))?.state === 'live', 'the stream live', 30_000);
    await c.call('record.start', {});
    await recsLive();
    await sleep(1500);
    const st = await status();
    assert.equal(st.clean.run, 'paused', JSON.stringify(st.clean));
    assert.match(st.clean.runReason, /paused while streaming/);
    assert.notEqual(st.sinks.find((s) => s.id === 'record-clean').state, 'live', 'no clean recording on air');
    assert.notEqual(st.sinks.find((s) => s.id === 'record-clean').state, 'failed', 'paused is not a failure');
    await stopAll();
  } finally { await l.stop(); }
  // 2. record-only: the clean track records; a stream started then stops it, H and V go on
  await c.call('record.start', {});
  await until(async () => (await sink('record-clean'))?.state === 'live', 'the clean recording live (record only)');
  assert.equal((await status()).clean.run, 'recording');
  l = rtmpListener(PORT, path.join(work, 'pause-2.mkv'));
  try {
    await sleep(800);
    await c.call('stream.start', { sinks: ['st'] });
    await until(async () => (await status()).clean.run === 'paused', 'the clean recording paused by the stream start', 10_000);
    await until(async () => ['stopped', 'idle'].includes((await sink('record-clean'))?.state), 'the clean recording stopped');
    const st = await status();
    assert.match(st.clean.runReason, /paused while streaming/);
    assert.deepEqual(['rec-h', 'rec-v'].map((id) => st.sinks.find((s) => s.id === id).state), ['live', 'live'], 'H and V go on');
    await until(async () => (await sink('st'))?.state === 'live', 'the stream live', 30_000);
    await stopAll();
  } finally { await l.stop(); }
  // 3. the switch off: the clean track records on air again
  assert.equal((await c.call('outputs.clean', { pauseWhileLive: false })).pauseWhileLive, false);
  l = rtmpListener(PORT, path.join(work, 'pause-3.mkv'));
  try {
    await sleep(800);
    await c.call('stream.start', { sinks: ['st'] });
    await until(async () => (await sink('st'))?.state === 'live', 'the stream live', 30_000);
    await c.call('record.start', {});
    await until(async () => (await sink('record-clean'))?.state === 'live', 'the clean recording live on air (pause off)');
    await stopAll();
  } finally {
    await l.stop();
    await c.call('outputs.clean', { pauseWhileLive: true });
  }
  // review L-b: a pause by choice is logged as one, never as a clean recording that was "not started" (a warning)
  const log = hostLog();
  assert.match(log, /clean gameplay recording paused while streaming/);
  assert.doesNotMatch(log, /not started: paused while streaming/);
  assert.doesNotMatch(log, /clean gameplay recording paused: paused while streaming/);
  await configure();
});

// Review H3: on air, the replay buffer (on air only) and a stream already run the H rung's encoder when the recording
// starts, so H joins it at its next keyframe while the clean track starts a fresh encoder. A second host with the
// replay buffer on; the stream goes to an ffmpeg RTMP listener on 127.0.0.1 (no platform, no key).
test('on air: H joins the running stream encoder; the sync file still predicts the clean times within a frame', { timeout: 180_000 }, async () => {
  const r0 = await stopHost(h);
  assert.equal(r0.code, 0, `the first host exits 0${r0.crashReport ? `\n${r0.crashReport}` : ''}`);
  h = null;
  const PORT = 19900 + Math.floor(Math.random() * 90);
  const cfg = path.join(work, 'host-config-onair.json');
  // pauseWhileLive off (D488 b): this test is about the clean track on air
  writeFileSync(cfg, JSON.stringify({ cleanGameplay: { on: true, kbps: KBPS, pauseWhileLive: false }, replay: { seconds: 10, autoStart: true, onAirOnly: true, fallbackKbps: { H: 4000, V: 2500 } } }));
  h = await launchHost({ dataDir: path.join(work, 'host-data-onair'), extraArgs: ['--test-hooks', '--headless', '--host-config', cfg], env: HEADLESS, timeoutMs: 60000 });
  c = h.client;
  await c.call('devices.testSet', { devices: [{ kind: 'video', name: NAME, path: P1 }], colour: GREEN });
  await loadIntoHost(c, doc());
  await until(async () => (await c.call('layers.list', { scene: 'main', canvas: 'H' })).layers.find((l) => l.id === 'cap')?.width === 64, 'frames from the test capture card');
  const plan = { ...PLAN, sinks: [...PLAN.sinks, { id: 'st', rung: 'rh', platform: 'twitch', proto: 'rtmp', priority: 1, target: { transport: 'rtmp', port: PORT, app: 'live', stream: 'x' } }] };
  await c.call('outputs.configure', plan);
  assert.equal((await status()).clean.state, 'ready');
  const lf = path.join(work, 'listener.mkv');
  const ff = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-listen', '1', '-i', `rtmp://127.0.0.1:${PORT}/live/x`, '-c', 'copy', '-f', 'matroska', '-y', lf],
    { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
  ff.stderr.resume();
  const ffExit = new Promise((r) => ff.on('exit', r));
  try {
    await sleep(800);
    await c.call('stream.start', { sinks: ['st'] });
    await until(async () => (await sink('st'))?.state === 'live', 'the stream live', 30_000);
    const rp = await c.call('replay.status');
    assert.ok(rp.canvases.some((x) => x.canvas === 'H' && x.state === 'running'), `the replay buffer runs on air: ${JSON.stringify(rp.canvases)}`);
    await sleep(1300); // mid-GOP (2 s): H joins the running encoder at its next keyframe
    await c.call('record.start', {});
    await until(async () => (await status()).sinks.filter((s) => s.kind === 'record').every((s) => s.state === 'live'), 'recordings live');
    await sleep(3000);
    await c.call('devices.testSet', { colour: RED });
    await sleep(3000);
    await c.call('record.stop', {});
    await until(async () => (await status()).sinks.filter((s) => s.kind === 'record').every((s) => s.state === 'stopped'), 'recordings stopped');
    assert.equal((await sink('st')).state, 'live', 'the stream goes on');
    await c.call('stream.stop', {});
    await idle();
  } finally {
    try { await c.call('devices.testSet', { colour: GREEN }); } catch { /* host gone */ }
    try { ff.stdin.write('q'); } catch { /* gone */ }
    await Promise.race([ffExit, sleep(8000).then(() => ff.kill())]);
  }
  const end = await status();
  const fh = end.sinks.find((s) => s.id === 'rec-h').path; const fg = end.sinks.find((s) => s.id === 'record-clean').path;
  const { off } = checkSync(fh, fg, end.clean.syncFile);
  assert.ok(off >= -2.5 && off <= 3, `the gap is in the clip maker's usable range (${off.toFixed(3)} s)`);
});

test('final review L-a: a free-space read stuck on a hung drive does not hold up the host exit', { timeout: 120_000 }, async () => {
  // each read now blocks 30 s and does not see the stop; the sampler reads every 5 s, so one is stuck after 6 s
  await c.call('outputs.cleanTestLoad', { skipped: 0, freeGb: -1, diskStuckMs: 30_000 });
  await sleep(6500);
  const t0 = Date.now();
  const r = await stopHost(h);
  const ms = Date.now() - t0;
  h = null;
  const logs = path.join(work, 'host-data-onair', 'logs');
  const log = readdirSync(logs).map((f) => readFileSync(path.join(logs, f), 'utf8')).join('');
  console.log(`host exit with a stuck free-space read: ${ms} ms, code ${r.code}`);
  assert.equal(r.code, 0, `the host exits 0${r.crashReport ? `\n${r.crashReport}` : ''}`);
  assert.ok(ms < 15_000, `the exit did not wait for the 30 s read (${ms} ms)`);
  assert.match(log, /free-space read still running after 2 s at exit/);
});
