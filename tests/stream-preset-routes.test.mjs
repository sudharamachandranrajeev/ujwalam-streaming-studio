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

function rig({ live = false, sinks = [], twitchStatus } = {}) {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'ujw-preset-'));
  const calls = [];
  const host = {
    call: async (m, p) => {
      calls.push([m, p]);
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
    settings, checkDeps, loopback: async (s) => { loops.push(s); return { ran: true, ok: true, rungs: [{ id: 'h-main', size: '1920x1080 at 60 fps, 6000 kbps', ok: true, problems: [] }] }; },
    sleep: async () => {} });
  const call = async (method, route, body) => { const res = {}; const handled = await r.handle(method, route, body, res); return { handled, ...res }; };
  return { dataDir, calls, saved, loops, call, done: () => rmSync(dataDir, { recursive: true, force: true }) };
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
  assert.equal(loopbackRow({ ran: false, why: 'no libobs host found' }).word, 'Warning');
  assert.equal(loopbackRow({ ran: true, ok: false, rungs: [{ size: 'x', ok: false, problems: ['bitrate 4000 kbps'] }] }).word, 'Problem');
});
