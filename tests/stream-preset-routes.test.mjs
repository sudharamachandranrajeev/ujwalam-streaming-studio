// SPDX-License-Identifier: GPL-3.0-or-later
// D486 stream preset routes (services/studio-ui/stream-preset-routes.mjs) with a fake host and fake check deps: the list,
// Load preset (one click, refused while live, saved through the one save path, then the checks), the test encode only
// while nothing runs, and the Twitch speed test (only on its own click: bandwidthTest on the start, stopped after).
// Also the test-encode judge (preset-loopback.mjs judgeFile, loopbackRow) on made-up ffprobe answers. No network, no host.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStreamPresetRoutes, SPEED_TEST_S } from '../services/studio-ui/stream-preset-routes.mjs';
import { readSetup, writeSetup } from '../services/studio-ui/stream-setup.mjs';
import { judgeFile, loopbackRow } from '../services/studio-ui/preset-loopback.mjs';

function rig({ live = false, sinks = [], twitchStatus, hostCall, loopback, sleep = async () => {} } = {}) {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'ujw-preset-'));
  const calls = [];
  const host = {
    call: async (m, p) => {
      calls.push([m, p]);
      if (hostCall) return hostCall(m, p);
      if (m === 'host.status') return { live };
      if (m === 'outputs.status') return { sinks: twitchStatus ? [twitchStatus(calls)] : sinks };
      if (m === 'stream.start' || m === 'stream.stop') return { ok: true };
      throw new Error(`unexpected ${m}`);
    },
  };
  const saved = [];
  const settings = {
    saveSetup: async (setup) => { const w = writeSetup(dataDir, setup); if (!w.ok) return w; saved.push(setup); return { ok: true, setup: w.setup, appliesAt: 'now' }; },
    applyPendingBeforeStart: async () => ({ applied: false }),
  };
  const checkDeps = () => ({ store: () => ({ get: async () => null }), reach: async () => ({ ok: true }), twitchSuggested: null, ytInfo: null, encoders: null, tcp: async () => false, botPorts: {} });
  const loops = [];
  const r = createStreamPresetRoutes({ dataDir, flags: { isOn: (id) => id === 'stream-settings' }, host, json: (res, code, body) => { res.code = code; res.body = body; },
    settings, checkDeps, loopback: loopback ?? (async (s) => { loops.push(s); return { ran: true, ok: true, rungs: [{ id: 'h-main', size: '1920x1080 at 60 fps, 6000 kbps', ok: true, problems: [] }] }; }),
    sleep });
  const call = async (method, route, body) => { const res = {}; const handled = await r.handle(method, route, body, res); return { handled, ...res }; };
  return { dataDir, calls, saved, loops, call, routes: r, done: () => rmSync(dataDir, { recursive: true, force: true }) };
}

test('the list: Performance 1080p with what it means and costs; none in use on the seed', async () => {
  const t = rig();
  try {
    const r = await t.call('GET', '/ui/api/stream/presets');
    assert.equal(r.code, 200);
    const p = r.body.presets.find((x) => x.id === 'performance-1080p');
    assert.ok(p && p.explain && p.cost);
    assert.equal(r.body.inUse, null);
    assert.equal((await t.call('GET', '/ui/api/other')).handled, false, 'other routes pass through');
  } finally { t.done(); }
});

test('Load preset: saved through the save path, then checked; the preset is in use; refused while live and for a bad body', async () => {
  const t = rig();
  try {
    const r = await t.call('POST', '/ui/api/stream/presets/load', { id: 'performance-1080p' });
    assert.equal(r.code, 200, JSON.stringify(r.body));
    assert.equal(r.body.inUse, 'performance-1080p');
    assert.ok(Array.isArray(r.body.checks.rows) && r.body.checks.rows.length >= 4, 'one row per platform');
    assert.equal(t.saved.length, 1);
    const s = readSetup(t.dataDir).setup;
    assert.equal(s.video.bitrateKbps, 6000);
    assert.equal(s.video.quality, 'steady');
    assert.ok(s.outputs.filter((o) => o.canvas === 'H').every((o) => !o.video), 'landscape outputs share the main rung');
    assert.equal((await t.call('GET', '/ui/api/stream/presets')).body.inUse, 'performance-1080p');
    assert.equal((await t.call('POST', '/ui/api/stream/presets/load', { id: 'nope' })).code, 404);
    assert.equal((await t.call('POST', '/ui/api/stream/presets/load', { id: 'performance-1080p', extra: 1 })).code, 400);
  } finally { t.done(); }
  const l = rig({ live: true });
  try {
    const r = await l.call('POST', '/ui/api/stream/presets/load', { id: 'performance-1080p' });
    assert.deepEqual([r.code, r.body.error], [409, 'live-locked']);
    assert.equal(l.saved.length, 0, 'nothing changes while live');
    assert.equal((await l.call('POST', '/ui/api/stream/presets/twitch-speed-test', {})).code, 409);
    assert.equal(l.calls.some(([m]) => m === 'stream.start'), false);
  } finally { l.done(); }
});

test('test encode: runs only while nothing streams or records', async () => {
  const t = rig();
  try {
    const r = await t.call('POST', '/ui/api/stream/presets/loopback', {});
    assert.deepEqual([r.code, r.body.row.word], [200, 'OK']);
    assert.equal(t.loops.length, 1);
  } finally { t.done(); }
  const b = rig({ sinks: [{ id: 'rec-h', state: 'live', active: true }] });
  try {
    const r = await b.call('POST', '/ui/api/stream/presets/loopback', {});
    assert.equal(r.body.row.word, 'Warning');
    assert.match(r.body.row.text, /a stream or recording is running/);
    assert.equal(b.loops.length, 0);
  } finally { b.done(); }
});

test('Twitch speed test: only on its click, the start asks for test mode, then the stream is stopped; the row gives speed and drops', async () => {
  let n = 0;
  const t = rig({ twitchStatus: (calls) => {
    const started = calls.some(([m]) => m === 'stream.start');
    if (!started) return { id: 'twitch', state: 'stopped' };
    n++;
    return { id: 'twitch', state: 'live', bandwidthTest: true, kbps: 6100, droppedFrames: 0, totalFrames: n * 60 };
  } });
  try {
    const r = await t.call('POST', '/ui/api/stream/presets/twitch-speed-test', {});
    assert.equal(r.code, 200, JSON.stringify(r.body));
    const start = t.calls.find(([m]) => m === 'stream.start');
    assert.deepEqual(start[1], { sinks: ['twitch'], bandwidthTest: true });
    assert.deepEqual(t.calls.filter(([m]) => m === 'stream.stop').map(([, p]) => p), [{ sinks: ['twitch'] }]);
    assert.equal(r.body.row.word, 'OK');
    assert.match(r.body.row.text, new RegExp(`about 6\\.1 Mbps for ${SPEED_TEST_S} seconds .* 0 % of frames dropped`));
  } finally { t.done(); }
  const c = rig();
  try {
    await c.call('POST', '/ui/api/stream/presets/load', { id: 'performance-1080p' });
    await c.call('POST', '/ui/api/stream/presets/check', {});
    assert.equal(c.calls.some(([m]) => m === 'stream.start'), false, 'loading and checking never start the speed test');
  } finally { c.done(); }
});

test('test encode judge: within 15 % bitrate, 2 s keyframes, AAC 48 kHz stereo pass; each miss is named', () => {
  const rung = { w: 1920, h: 1080, fps: 60, bitrate: 6000, gopSec: 2, codec: 'h264' };
  const good = { streams: [{ type: 'video', codec: 'h264', width: 1920, height: 1080, avgFps: 60, measuredKbps: 5400, gopSecMedian: 2 },
    { type: 'audio', codec: 'aac', sampleRate: 48000, channels: 2 }] };
  assert.equal(judgeFile(good, rung, { sampleRate: 48000 }).ok, true);
  const bad = { streams: [{ type: 'video', codec: 'h264', width: 1280, height: 720, avgFps: 30, measuredKbps: 4000, gopSecMedian: 4 },
    { type: 'audio', codec: 'aac', sampleRate: 44100, channels: 2 }] };
  const j = judgeFile(bad, rung, { sampleRate: 48000 });
  assert.equal(j.ok, false);
  assert.equal(j.problems.length, 5, j.problems.join('; '));
  // A 30 fps rung on a 60 fps canvas: the FLV header says 60, the frames say 30; the frames count.
  const ig = { w: 720, h: 1280, fps: 30, bitrate: 4000, gopSec: 2, codec: 'h264' };
  const igFile = { streams: [{ type: 'video', codec: 'h264', width: 720, height: 1280, avgFps: 60, measuredFps: 29.97, measuredKbps: 4100, gopSecMedian: 2 },
    { type: 'audio', codec: 'aac', sampleRate: 48000, channels: 2 }] };
  assert.deepEqual(judgeFile(igFile, ig, { sampleRate: 48000 }).problems, []);
  assert.equal(judgeFile({ streams: [{ ...igFile.streams[0], measuredFps: 59.9 }] }, ig, { sampleRate: 48000 }).problems.some((x) => /frame rate 59.9, planned 30/.test(x)), true);
  assert.equal(loopbackRow({ ran: false, why: 'no libobs host found' }).word, 'Warning');
  assert.equal(loopbackRow({ ran: true, ok: false, rungs: [{ size: 'x', ok: false, problems: ['bitrate 4000 kbps'] }] }).word, 'Problem');
});

// A fake host with one Twitch sink: a bandwidth-test start puts it live in test mode, a normal start live without it,
// stream.stop takes two status reads to end (stopping, then stopped), as a real RTMP flush does.
function twitchHost() {
  const tw = { id: 'twitch', kind: 'stream', state: 'stopped', bandwidthTest: false, kbps: 6000, droppedFrames: 0, totalFrames: 0 };
  let stopping = 0;
  const hostCall = async (m, p) => {
    if (m === 'host.status') return { live: false };
    if (m === 'outputs.status') {
      if (tw.state === 'stopping' && --stopping <= 0) tw.state = 'stopped';
      if (tw.state === 'live') tw.totalFrames += 60;
      return { sinks: [{ ...tw }] };
    }
    if (m === 'stream.start') {
      if (p.bandwidthTest !== true && tw.bandwidthTest && tw.state !== 'stopped') throw new Error('the Twitch speed test is still running on twitch');
      Object.assign(tw, { state: 'live', bandwidthTest: p.bandwidthTest === true });
      return { ok: true };
    }
    if (m === 'stream.stop') { if (tw.state !== 'stopped') { tw.state = 'stopping'; stopping = 2; } return { ok: true }; }
    throw new Error(`unexpected ${m}`);
  };
  return { tw, hostCall };
}
const tick = () => new Promise((r) => setImmediate(r));

test('review H: Go live during the speed test ends it first (stopped before the real start); the test does not stop Twitch again', async () => {
  const h = twitchHost();
  const t = rig({ hostCall: h.hostCall, sleep: tick });
  try {
    const pending = t.call('POST', '/ui/api/stream/presets/twitch-speed-test', {});
    while (!(h.tw.state === 'live' && h.tw.bandwidthTest)) await tick();
    assert.equal(t.routes.speedTestRunning(), true);
    await t.routes.yieldToGoLive(); // what server.mjs does before a Go live host call
    assert.equal(h.tw.state, 'stopped', 'Go live goes on only once the test stream is stopped');
    await h.hostCall('stream.start', { sinks: ['twitch'] }); // the real start
    assert.deepEqual([h.tw.state, h.tw.bandwidthTest], ['live', false]);
    const r = await pending;
    assert.equal(r.body.row.word, 'Warning');
    assert.match(r.body.row.text, /Go live or a recording was started/);
    assert.equal(t.calls.filter(([m]) => m === 'stream.stop').length, 1, 'only the Go live yield stopped Twitch; the real stream stays on');
    assert.equal(h.tw.state, 'live');
    assert.equal(t.routes.speedTestRunning(), false);
  } finally { t.done(); }
});

test('review H: the speed test stops Twitch at its end only while the host still has it in test mode', async () => {
  const h = twitchHost();
  const t = rig({ hostCall: async (m, p) => {
    const r = await h.hostCall(m, p);
    if (m === 'outputs.status' && h.tw.totalFrames > 300) h.tw.bandwidthTest = false; // restarted normally behind its back
    return r;
  }, sleep: tick });
  try {
    const r = await t.call('POST', '/ui/api/stream/presets/twitch-speed-test', {});
    assert.match(r.body.row.text, /not in test mode/);
    assert.equal(t.calls.filter(([m]) => m === 'stream.stop').length, 0, 'a sink not in test mode is never stopped by the test');
  } finally { t.done(); }
});

test('review M1: Go live ends a running test encode (abort signal) and waits for its host to let go of the encoders', async () => {
  let release; let seen = null;
  const t = rig({ loopback: (setup, ctl) => new Promise((resolve) => {
    seen = ctl;
    ctl.onEncoders(true);
    ctl.signal.addEventListener('abort', () => { release = () => { ctl.onEncoders(false); resolve({ ran: false, why: 'stopped: a stream or recording started' }); }; });
  }) });
  try {
    const pending = t.call('POST', '/ui/api/stream/presets/loopback', {});
    while (!seen) await tick();
    assert.equal(typeof seen.busy, 'function', 'the test encode can re-check for a stream or recording');
    let yielded = false;
    const y = t.routes.yieldToGoLive().then(() => { yielded = true; });
    for (let i = 0; i < 5; i++) await tick();
    assert.equal(seen.signal.aborted, true);
    assert.equal(yielded, false, 'Go live waits while the second host may hold encoders');
    release();
    await y;
    const r = await pending;
    assert.equal(r.body.row.word, 'Warning');
    assert.match(r.body.row.text, /a stream or recording started/);
  } finally { t.done(); }
});

test('review L-a: a speed-test stream counts as live for neither the lag pause nor the stream quality timeline', async () => {
  const { counters } = await import('../services/studio-ui/lag-pause.mjs');
  const { sampleOf } = await import('../services/studio-ui/stream-quality.mjs');
  const st = { sinks: [{ id: 'twitch', kind: 'stream', state: 'live', bandwidthTest: true, droppedFrames: 0, totalFrames: 600 }] };
  assert.equal(counters(st).live, false);
  assert.deepEqual(sampleOf(st).drop, {});
  st.sinks[0].bandwidthTest = false;
  assert.equal(counters(st).live, true);
});

test('review M1: the test encode re-checks at each stage; a stream or recording that starts, or Go live, kills its host', async () => {
  const { runPresetLoopback } = await import('../services/studio-ui/preset-loopback.mjs');
  const { readOptions } = await import('../services/studio-ui/stream-setup.mjs');
  const { loadPlatforms } = await import('../services/outputs/validate.mjs');
  const platforms = loadPlatforms(path.resolve('data', 'platforms'));
  const fakeHost = (onCall) => {
    let exitR; const exit = new Promise((r) => { exitR = r; });
    const h = { killed: false, stopped: false, calls: [], exit, child: { pid: 0, kill: () => { h.killed = true; exitR(1); } },
      client: { call: async (m) => { h.calls.push(m); onCall(m); if (m === 'outputs.status') return { sinks: [] }; return {}; } } };
    return h;
  };
  const d = mkdtempSync(path.join(os.tmpdir(), 'ujw-loop-'));
  try {
    const { setup } = readSetup(d);
    // 1) a recording starts after the host is up: it stops before any encoder is started
    let h1; let busyNow = false; const held = [];
    const r1 = await runPresetLoopback(setup, { options: readOptions(), platforms, dataDir: d, cfg: {}, seconds: 1,
      busy: async () => busyNow, onEncoders: (b) => held.push(b),
      launch: async () => { h1 = fakeHost((m) => { if (m === 'outputs.configure') busyNow = true; }); return h1; },
      stop: async (h) => { h.stopped = true; } });
    assert.deepEqual([r1.ran, r1.why], [false, 'stopped: a stream or recording started']);
    assert.deepEqual(h1.calls, ['outputs.configure'], 'stopped before outputs.start');
    assert.equal(h1.killed, false, 'no encoder held: a normal shutdown');
    assert.equal(held.includes(true), false, 'no encoder was started');
    // 2) Go live while it encodes: the host is killed at once, and onEncoders(false) comes only after it exited
    const ac = new AbortController(); let h2; const held2 = [];
    const r2p = runPresetLoopback(setup, { options: readOptions(), platforms, dataDir: d, cfg: {}, seconds: 30, signal: ac.signal,
      busy: async () => false, onEncoders: (b) => held2.push([b, h2?.killed]),
      launch: async () => { h2 = fakeHost((m) => { if (m === 'outputs.start') setImmediate(() => ac.abort()); }); return h2; },
      stop: async (h) => { h.stopped = true; } });
    const r2 = await r2p;
    assert.equal(r2.ran, false);
    assert.equal(h2.killed, true);
    assert.equal(h2.stopped, false, 'killed, not a slow shutdown');
    assert.deepEqual(held2, [[true, false], [false, true]]);
  } finally { rmSync(d, { recursive: true, force: true }); }
});
