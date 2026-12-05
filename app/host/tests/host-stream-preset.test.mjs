// SPDX-License-Identifier: GPL-3.0-or-later
// D486 review (stream presets), against a real host process WITHOUT --allow-live and without --twitch-bandwidth-test,
// loopback listeners only (no platform, no network beyond 127.0.0.1):
//   - psychoVisual in a rung's options reaches obs-nvenc as "adaptive_quantization" (read back from the encoder's own
//     settings in outputs.status), with the other preset values; it is refused on an x264 rung;
//   - stream.start {bandwidthTest}: refused without sink ids, for a non-Twitch or keyless sink, and while a stream runs;
//   - a speed test connects with the stored key plus "?bandwidthtest=true"; a normal start while it runs is refused
//     (it would leave the sink in test mode on air); after it stops, a normal start connects with the key alone (the mode
//     is decided at each start); the key and the suffix are in no RPC answer and no host log.
// A temporary test credential Ujwalam/stream/test-pre-<random> is created and deleted here. Needs the built host, the OBS
// runtime, NVENC, ffmpeg on PATH and Windows (Credential Manager).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { launchHost, stopHost } from '../lib/launch.mjs';
import { REPO_ROOT, HOST_DIR } from '../lib/config.mjs';
import { createCredentialStore } from '../../../services/event-core/streamerbot/credential.mjs';

const OUT = path.join(REPO_ROOT, 'out', 'host', 'tests');
const FFMPEG = process.env.FFMPEG || 'ffmpeg';
const CARD = path.join(HOST_DIR, 'projects', 'test-card.project.json');
const REF = `Ujwalam/stream/test-pre-${randomBytes(4).toString('hex')}`;
const KEY = `ujwtest-${randomBytes(16).toString('hex')}`; // throwaway test value, never a real key
const SUFFIX = '?bandwidthtest=true';
const store = createCredentialStore(REF);
const PORT = 19800 + Math.floor(Math.random() * 90);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let h;
let dataDir;
const responses = [];

async function call(method, params) {
  try {
    const r = await h.client.call(method, params);
    responses.push(JSON.stringify(r));
    return r;
  } catch (e) {
    responses.push(`${e.code} ${e.message}`);
    throw e;
  }
}
async function until(fn, ms = 15000, step = 200) {
  const end = Date.now() + ms;
  let v;
  while (Date.now() < end) { v = await fn(); if (v) return v; await sleep(step); }
  return v;
}
// An ffmpeg RTMP listener that expects another stream name, so it prints the one it received.
function listener(port) {
  const ff = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'info', '-listen', '1', '-i', `rtmp://127.0.0.1:${port}/live/expected-name`,
    '-c', 'copy', '-f', 'null', '-'], { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
  const chunks = [];
  ff.stderr.on('data', (d) => chunks.push(d));
  const exit = new Promise((r) => ff.on('exit', r));
  return {
    async stop() {
      try { ff.stdin.write('q'); } catch { /* already gone */ }
      await Promise.race([exit, sleep(10000).then(() => ff.kill())]);
      return Buffer.concat(chunks).toString('utf8');
    },
  };
}
const stoppedAll = async () => until(async () => (await call('outputs.status')).sinks.every((s) => ['stopped', 'failed', 'idle'].includes(s.state)));
const sinkOf = async (id) => (await call('outputs.status')).sinks.find((s) => s.id === id);
async function refused(method, params, code, re) {
  await assert.rejects(call(method, params), (e) => { assert.equal(e.code, code, e.message); assert.match(e.message, re); return true; });
}

before(async () => {
  mkdirSync(OUT, { recursive: true });
  assert.equal(await store.get(), null, 'test credential must not exist yet');
  await store.set(KEY);
  dataDir = mkdtempSync(path.join(OUT, 'stream-preset-'));
  h = await launchHost({ dataDir, project: CARD });
});

after(async () => {
  try { if (h) await stopHost(h); } finally { assert.equal(await store.delete(), true, 'test credential deleted'); }
  assert.equal(await store.get(), null);
});

const AUDIO = { bitrate: 160, sampleRate: 48000 };
const STEADY = { preset: 'p4', multipass: 'disabled', tune: 'hq', bf: 2, lookahead: false };

test('psychoVisual reaches obs-nvenc as adaptive_quantization with the other preset values; refused on x264', async () => {
  for (const pv of [false, true]) {
    await call('outputs.configure', {
      rungs: [{ id: 'r', canvas: 'H', codec: 'h264', encoder: 'nvenc', rc: 'cbr', w: 1920, h: 1080, fps: 60, bitrate: 6000, gopSec: 2, options: { ...STEADY, psychoVisual: pv } }],
      audio: AUDIO, sinks: [{ id: 'f', rung: 'r', platform: 'youtube', proto: 'rtmp', priority: 1, target: { transport: 'rtmp', port: PORT + 9, app: 'live', stream: 'x' } }],
    });
    const st = await call('outputs.status');
    const r = st.rungs.find((x) => x.id === 'r');
    assert.ok(r.settings, `rung settings read back: ${JSON.stringify(r)}`);
    assert.equal(r.settings.adaptive_quantization, pv, `psychoVisual ${pv}`);
    assert.deepEqual([r.settings.preset, r.settings.tune, r.settings.multipass, r.settings.bf, r.settings.lookahead, r.settings.bitrate, r.settings.keyint_sec],
      ['p4', 'hq', 'disabled', 2, false, 6000, 2]);
    await call('outputs.clear');
  }
  await refused('outputs.configure', {
    rungs: [{ id: 'r', canvas: 'H', codec: 'h264', encoder: 'x264', rc: 'cbr', w: 640, h: 360, fps: 30, bitrate: 1500, gopSec: 2, options: { preset: 'veryfast', psychoVisual: false } }],
    audio: AUDIO, sinks: [{ id: 'f', rung: 'r', platform: 'youtube', proto: 'rtmp', priority: 1, target: { transport: 'rtmp', port: PORT + 9, app: 'live', stream: 'x' } }],
  }, -32602, /psychoVisual/);
});

const RUNG = { id: 'r', canvas: 'H', codec: 'h264', encoder: 'nvenc', rc: 'cbr', w: 640, h: 360, fps: 30, bitrate: 1500, gopSec: 2 };
const SINKS = [
  { id: 'tw', rung: 'r', platform: 'twitch', proto: 'rtmp', priority: 1, target: { transport: 'rtmp', port: PORT, app: 'live', keyRef: REF } },
  { id: 'yt', rung: 'r', platform: 'youtube', proto: 'rtmp', priority: 2, target: { transport: 'rtmp', port: PORT + 1, app: 'live', stream: 'yt' } },
  { id: 'tws', rung: 'r', platform: 'twitch', proto: 'rtmp', priority: 3, target: { transport: 'rtmp', port: PORT + 2, app: 'live', stream: 'plain' } },
];

test('stream.start bandwidthTest: refused without sink ids, for a non-Twitch or keyless sink, and while a stream runs', async () => {
  await call('outputs.configure', { rungs: [RUNG], audio: AUDIO, sinks: SINKS });
  await refused('stream.start', { bandwidthTest: true }, -32602, /bandwidthTest needs stream.start with the Twitch sink ids/);
  await refused('stream.start', { sinks: ['yt'], bandwidthTest: true }, -32009, /Twitch output with a stream key only \(yt\)/);
  await refused('stream.start', { sinks: ['tws'], bandwidthTest: true }, -32009, /Twitch output with a stream key only \(tws\)/);
  const yt = listener(PORT + 1);
  await sleep(1200);
  try {
    await call('stream.start', { sinks: ['yt'] });
    assert.ok(await until(async () => (await sinkOf('yt')).state === 'live'), 'yt live');
    await refused('stream.start', { sinks: ['tw'], bandwidthTest: true }, -32009, /only while nothing streams/);
    assert.equal((await sinkOf('tw')).state !== 'live', true, 'the refused test started nothing');
    await call('stream.stop', {});
    await stoppedAll();
  } finally { await yt.stop(); }
  await call('outputs.clear');
});

test('speed test: key plus the suffix; a normal start meanwhile is refused; the next normal start has the key alone', async () => {
  await call('outputs.configure', { rungs: [RUNG], audio: AUDIO, sinks: SINKS });
  let l = listener(PORT);
  await sleep(1200);
  let first = '';
  try {
    await call('stream.start', { sinks: ['tw'], bandwidthTest: true });
    const s = await until(async () => { const x = await sinkOf('tw'); return x.state === 'live' && x; });
    assert.ok(s, 'the test stream is live on the loopback');
    assert.equal(s.bandwidthTest, true);
    // the review's case: Go live while the test runs must not join it (that sink would stay in test mode on air)
    await refused('stream.start', {}, -32009, /speed test is still running on tw/);
    await refused('outputs.start', { sinks: ['tw'] }, -32009, /speed test is still running on tw/);
    assert.equal((await sinkOf('yt')).state === 'live', false, 'the refused Go live started nothing at all');
    await sleep(1500);
    await call('stream.stop', { sinks: ['tw'] });
    await stoppedAll();
  } finally { first = await l.stop(); }
  assert.ok(first.includes(`Unexpected stream ${KEY}${SUFFIX},`), 'the test connect carried the suffix');
  l = listener(PORT);
  await sleep(1200);
  let second = '';
  try {
    await call('stream.start', { sinks: ['tw'] });
    const s = await until(async () => { const x = await sinkOf('tw'); return x.state === 'live' && x; });
    assert.ok(s, 'the normal stream is live on the loopback');
    assert.equal(s.bandwidthTest, false, 'decided at each start: a normal start is never a test');
    await sleep(1500);
    await call('stream.stop', {});
    await stoppedAll();
  } finally { second = await l.stop(); }
  assert.ok(second.includes(`Unexpected stream ${KEY},`), 'the normal connect carried the key alone');
  assert.equal(second.includes(SUFFIX), false);
  await call('outputs.clear');
  for (const r of responses) {
    assert.equal(r.includes(KEY), false, 'an RPC answer carries the key');
    assert.equal(r.includes('bandwidthtest='), false, 'an RPC answer carries the suffix');
  }
  const logDir = path.join(dataDir, 'logs');
  for (const f of readdirSync(logDir).filter((x) => x.endsWith('.log'))) {
    const text = readFileSync(path.join(logDir, f), 'utf8');
    assert.equal(text.includes(KEY), false, `host log ${f} carries the key`);
    assert.equal(text.includes('bandwidthtest='), false, `host log ${f} carries the suffix`);
  }
});
