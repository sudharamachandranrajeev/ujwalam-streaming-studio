// SPDX-License-Identifier: GPL-3.0-or-later
// D486 stream presets: the "Performance 1080p" preset passes services/outputs/validate.mjs against every platform file
// with no error-severity finding, makes the approved graph (one shared H rung for YouTube H, Twitch, Kick and Facebook;
// YouTube V and Instagram on their own rungs), carries the approved encoder settings to the host plan, and the preset
// checks give one plain row per platform without ever showing or logging a key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPlatforms, validate } from '../services/outputs/validate.mjs';
import { plan } from '../app/host/lib/outputs-plan.mjs';
import { readOptions, seedSetup, setupProblems, toPlan } from '../services/studio-ui/stream-setup.mjs';
import { applyPreset, loadStreamPresets, presetInUse, presetView } from '../services/studio-ui/stream-presets.mjs';
import { PLATFORM_ROWS, runPresetChecks } from '../services/studio-ui/preset-checks.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLATFORMS_DIR = path.join(REPO, 'data', 'platforms');
const platforms = loadPlatforms(PLATFORMS_DIR);
const options = readOptions();
const presets = loadStreamPresets();
const perf = presets.find((p) => p.id === 'performance-1080p');

/** The seed setup (YouTube H + V, Twitch and Kick with their own 6 Mbps rung) plus Facebook and Instagram. */
function allPlatforms() {
  const s = seedSetup({ options });
  s.outputs.push({ id: 'facebook', name: 'Facebook', platform: 'facebook', canvas: 'H', enabled: true });
  s.outputs.push({ id: 'instagram', name: 'Instagram', platform: 'instagram', canvas: 'V', enabled: true });
  return s;
}

test('the preset file: Performance 1080p with plain words, a cost line, sources and the UNVERIFIED YouTube note', () => {
  assert.ok(perf, 'performance-1080p is listed');
  const v = presetView(perf);
  assert.equal(v.label, 'Performance 1080p');
  assert.match(v.explain, /1080p 60 fps stream at 6 Mbps/);
  assert.match(v.cost, /three video encoders/);
  assert.ok(v.notes.some((n) => /6 Mbps/.test(n) && /not a limit/.test(n)), 'the page note in plain words');
  assert.ok(perf.unverified.some((n) => /^UNVERIFIED/.test(n) && /6 Mbps/.test(n)), 'the open question is recorded');
  assert.doesNotMatch([v.label, v.explain, v.cost, ...v.notes].join(' '), /UNVERIFIED|\bD\d{2,}\b|\.(json|mjs)\b/, 'the shown words: no tags, decision numbers or file names');
  assert.deepEqual(perf.video, { fps: 60, output: '1080p', hardware: true, bitrateKbps: 6000, portraitBitrateKbps: 7500, quality: 'steady', audioKbps: 160, portraitOutput: '1080x1920' });
  for (const k of ['1920x1080', '60 fps', '6000 kbps', 'keyframe 2 s', 'audio AAC 48 kHz stereo 160 kbps', 'vertical 1080x1920 60 fps 7500 kbps', 'Instagram 720x1280 30 fps 4000 kbps'])
    assert.match(perf.sources[k], /data\//, `source recorded for ${k}`);
  const q = options.qualityPresets.find((x) => x.id === 'steady');
  assert.deepEqual({ nvenc: q.nvenc, ...q.nvencOptions }, { nvenc: 'p4', tune: 'hq', bf: 2, lookahead: false, psychoVisual: false });
});

test('Performance 1080p passes validate.mjs against every platform file with no error-severity finding', () => {
  const s = applyPreset(allPlatforms(), perf);
  assert.deepEqual(setupProblems(s, { options, platforms, upscale: true }), [], 'no setup problem (limits included)');
  const { config } = toPlan(s, { options, platforms, upscale: true, recordName: null });
  const res = validate(config, platforms);
  assert.deepEqual(res.errors, [], 'no error');
  // every warning left is advice (a recommended value or an unverified limit), never a limit the plan breaks
  assert.deepEqual([...new Set(res.warnings.map((w) => w.code))].filter((c) => !['NOT_RECOMMENDED', 'UNVERIFIED_LIMIT'].includes(c)), []);
  // every platform file is covered by a sink of the plan (a new platform file must be added to the preset test)
  const files = readdirSync(PLATFORMS_DIR).filter((f) => f.endsWith('.json') && f !== 'platform.schema.json').map((f) => f.replace(/\.json$/, ''));
  const used = new Set(config.sinks.map((x) => x.platform));
  // custom (D520) is a server the user adds by hand: no preset sink, its limits are unknown (all unverified)
  assert.deepEqual(files.filter((p) => p !== 'local' && p !== 'custom' && !used.has(p)), [], 'every platform file is checked');
});

test('the graph: one shared H rung (YouTube H, Twitch, Kick, Facebook), V 1080x1920p60 7.5 Mbps, Instagram 720x1280p30', () => {
  const s = applyPreset(allPlatforms(), perf);
  const { config } = toPlan(s, { options, platforms, upscale: true, recordName: null });
  const res = validate(config, platforms);
  const live = res.rungs.filter((r) => r.sinks.length);
  assert.equal(live.length, 3, `three encoders: ${live.map((r) => r.id).join(', ')}`);
  const byRung = Object.fromEntries(live.map((r) => [`${r.w}x${r.h}@${r.fps} ${r.bitrate}`, [...r.sinks].sort()]));
  assert.deepEqual(byRung, {
    '1920x1080@60 6000': ['facebook', 'kick', 'twitch', 'youtube-h'],
    '1080x1920@60 7500': ['youtube-v'],
    '720x1280@30 4000': ['instagram'],
  });
  for (const r of live) {
    assert.equal(r.codec, 'h264'); assert.equal(r.rc, 'cbr'); assert.equal(r.gop_sec, 2); assert.equal(r.encoder, 'nvenc');
    assert.deepEqual(r.encoderOptions, { preset: 'p4', multipass: 'disabled', tune: 'hq', bf: 2, lookahead: false, psychoVisual: false }, r.id);
  }
  assert.deepEqual(config.audio.tracks.map((t) => [t.codec, t.bitrate, t.sampleRate]), [['aac', 160, 48000]], 'one AAC track, 160 kbps, 48 kHz');
  // the host plan carries the encoder options (Psycho Visual Tuning off) to outputs.configure
  const { targets } = toPlan(s, { options, platforms, upscale: true, recordName: null });
  const p = plan(config, targets, { allowLive: true });
  for (const r of p.params.rungs) assert.equal(r.options.psychoVisual, false, r.id);
});

test('applyPreset keeps outputs, names and switches; presetInUse sees it; a later change leaves it', () => {
  const before = allPlatforms();
  before.outputs[3].enabled = false;
  const s = applyPreset(before, perf);
  assert.deepEqual(s.outputs.map((o) => [o.id, o.name, o.enabled]), before.outputs.map((o) => [o.id, o.name, o.enabled]));
  assert.ok(s.outputs.every((o) => o.canvas !== 'H' || !o.video), 'no landscape output keeps its own rung');
  assert.equal(s.canvasMode, 'multi');
  assert.equal(presetInUse(s, presets), 'performance-1080p');
  assert.equal(presetInUse({ ...s, video: { ...s.video, bitrateKbps: 8000 } }, presets), null);
  assert.equal(presetInUse(before, presets), null);
});

// ---- preset checks with fakes (no network, no key) ----
const KEY = 'live_SECRET_do_not_show_123';
function fakeDeps({ keys = {}, servers = {}, reachable = () => true, suggested = 'rtmps://near.example.test/app', yt, encoders, bots = { streamerbot: true, speakerbot: false } } = {}) {
  const calls = { reach: [], yt: [] };
  return {
    calls,
    deps: {
      store: (ref) => ({ get: async () => (Object.hasOwn(servers, ref) ? servers[ref] : keys[ref] ? KEY : null) }),
      reach: async (url) => { calls.reach.push(url); return reachable(url); },
      twitchSuggested: async () => suggested,
      ytInfo: yt === undefined ? null : async (refs) => { calls.yt.push(refs); return yt; },
      ...(encoders ? { encoders } : {}),
      tcp: async (port) => (port === 8080 ? bots.streamerbot : bots.speakerbot),
      botPorts: { streamerbot: 8080, speakerbot: 7580 },
    },
  };
}
const row = (r, id) => r.rows.find((x) => x.id === id) ?? r.computer.find((x) => x.id === id);

test('checks: one row per platform, OK / Warning / Problem in plain words, no key in the answer', async () => {
  const s = applyPreset(allPlatforms(), perf);
  const keys = { 'Ujwalam/stream/youtube-h': true, 'Ujwalam/stream/youtube-v': true, 'Ujwalam/stream/twitch': true, 'Ujwalam/stream/kick': true, 'Ujwalam/stream/facebook': true };
  const servers = { 'Ujwalam/stream/twitch-server': 'rtmps://far.example.test/app', 'Ujwalam/stream/kick-server': 'rtmps://kick.example.test/app', 'Ujwalam/stream/facebook-server': 'rtmps://fb.example.test/app' };
  const yt = new Map([['Ujwalam/stream/youtube-h', { found: true, streamStatus: 'ready', broadcast: { lifeCycle: 'ready' } }], ['Ujwalam/stream/youtube-v', { found: false, error: 'youtube-key-not-found' }]]);
  const { deps, calls } = fakeDeps({ keys, servers, yt, encoders: async (need) => ({ available: true, started: need + 1 }) });
  const r = await runPresetChecks(s, { options, platforms, deps });
  assert.deepEqual(r.rows.map((x) => x.id), PLATFORM_ROWS.map((x) => x.id));
  assert.ok([...r.rows, ...r.computer].every((x) => ['OK', 'Warning', 'Problem'].includes(x.word) && x.text.length > 10));
  const out = JSON.stringify(r);
  assert.ok(!out.includes(KEY), 'no key in the answer');
  assert.ok(!out.includes('far.example.test/app'), 'a stored address is shown by host name only');
  // YouTube H: its 1080p key, server answers, event ready; the 6 Mbps note is a warning
  assert.equal(row(r, 'youtube-h').status, 'warning');
  assert.match(row(r, 'youtube-h').text, /Uses your 1080p stream key/);
  assert.match(row(r, 'youtube-h').text, /Shares one encode with Twitch, Kick, Facebook/);
  assert.match(row(r, 'youtube-h').text, /YouTube may say 6 Mbps is low for 1080p60 \(it suggests 17 Mbps\)/);
  assert.match(row(r, 'youtube-h').text, /its event is ready/);
  assert.match(row(r, 'youtube-v').text, /YouTube lists no stream with this key/);
  assert.deepEqual(calls.yt, [['Ujwalam/stream/youtube-h', 'Ujwalam/stream/youtube-v']], 'one read-only YouTube call');
  // Twitch: the suggested server differs from the stored one: a warning naming both hosts
  assert.equal(row(r, 'twitch').status, 'warning');
  assert.match(row(r, 'twitch').text, /Twitch suggests near\.example\.test .* yours is far\.example\.test/);
  // Kick: key and server only, through Streamer.bot (never reached)
  assert.equal(row(r, 'kick').status, 'ok');
  assert.match(row(r, 'kick').text, /Kick goes through Streamer\.bot/);
  assert.ok(!calls.reach.some((u) => /kick/.test(u)), 'Kick\'s server is not contacted');
  // Facebook: key and server stored; Instagram: paste at Go live (no stored key)
  assert.equal(row(r, 'facebook').status, 'ok');
  assert.match(row(r, 'facebook').text, /Key and server address stored/);
  assert.equal(row(r, 'instagram').status, 'warning');
  assert.match(row(r, 'instagram').text, /720x1280 at 30 fps, 4 Mbps/);
  // this computer
  assert.equal(row(r, 'encoders').status, 'ok');
  assert.match(row(r, 'encoders').text, /3 NVIDIA encoders needed; 4 could start/);
  assert.equal(row(r, 'bots').status, 'warning');
  assert.match(row(r, 'bots').text, /Streamer\.bot answers\. Speaker\.bot does not answer/);
});

test('checks: a missing key and an unreachable server are problems; no NVENC is a problem; a busy host is "checked at Go live"', async () => {
  const s = applyPreset(allPlatforms(), perf);
  const { deps } = fakeDeps({ reachable: (u) => !/youtube/.test(u), encoders: async () => { throw new Error('outputs are active; the probe would compete for sessions'); } });
  const r = await runPresetChecks(s, { options, platforms, deps });
  assert.equal(row(r, 'youtube-h').status, 'problem');
  assert.match(row(r, 'youtube-h').text, /needs your 1080p stream key/);
  assert.match(row(r, 'youtube-h').text, /does not answer/);
  assert.match(row(r, 'youtube-h').text, /Sign in to YouTube/);
  assert.equal(row(r, 'twitch').status, 'problem');
  assert.match(row(r, 'twitch').text, /No server address stored; Twitch suggests near\.example\.test/);
  assert.equal(row(r, 'kick').status, 'problem');
  assert.equal(row(r, 'encoders').status, 'warning');
  assert.match(row(r, 'encoders').text, /checked when you go live \(something is running now\)/);
  const { deps: d2 } = fakeDeps({ encoders: async () => ({ available: false, started: 0 }) });
  assert.equal(row(await runPresetChecks(s, { options, platforms, deps: d2 }), 'encoders').status, 'problem');
  const { deps: d3 } = fakeDeps({ encoders: async () => ({ available: true, started: 2 }) });
  assert.match(row(await runPresetChecks(s, { options, platforms, deps: d3 }), 'encoders').text, /only 2 could start/);
});

test('checks: a platform not in the outputs, a switched-off one and a portrait one in Main-only mode are warnings', async () => {
  const s = applyPreset(seedSetup({ options }), perf);
  s.outputs.find((o) => o.id === 'kick').enabled = false;
  const r = await runPresetChecks({ ...s, canvasMode: 'main' }, { options, platforms, deps: fakeDeps().deps });
  assert.match(row(r, 'facebook').text, /Not in your outputs/);
  assert.match(row(r, 'kick').text, /Switched off/);
  assert.match(row(r, 'youtube-v').text, /Left out: portrait outputs need "Main \+ portrait canvas"/);
  assert.ok([row(r, 'facebook'), row(r, 'youtube-v')].every((x) => x.status === 'warning'));
  assert.notEqual(row(r, 'kick').status, 'ok');
});

// 2026-12-05 stream test: the Facebook row answered OK without looking, so a missing key was found only when the host refused it.
test('Facebook: a switched-on destination with no key or server saved is a Problem before Go live (presence only)', async () => {
  const s = applyPreset(allPlatforms(), perf);
  const FB = 'Ujwalam/stream/facebook', FBS = 'Ujwalam/stream/facebook-server', PAGE = 'Ujwalam/posting/facebook-page';
  const text = async (setup, keys, servers) => row(await runPresetChecks(setup, { options, platforms, deps: fakeDeps({ keys, servers }).deps }), 'facebook');
  const none = await text(s, {}, {});
  assert.equal(none.status, 'problem');
  assert.match(none.text, /No stream key and no server address saved/);
  assert.match(none.text, /Settings > Connections/);
  assert.match((await text(s, {}, { [FBS]: 'rtmps://fb.example.test/app' })).text, /No stream key saved/);
  assert.match((await text(s, { [FB]: true }, {})).text, /No server address saved/);
  assert.equal((await text(s, { [FB]: true }, { [FBS]: 'rtmps://fb.example.test/app' })).status, 'ok');
  // a connected Page makes the address and key at Go live: nothing to save first
  const paged = await text(s, { [PAGE]: true }, {});
  assert.equal(paged.status, 'ok');
  assert.match(paged.text, /connected Facebook Page/);
  // switched off: the existing "Switched off" warning, not a Problem
  const off = { ...s, outputs: s.outputs.map((o) => (o.id === 'facebook' ? { ...o, enabled: false } : o)) };
  assert.equal((await text(off, {}, {})).status, 'warning');
  assert.ok(!JSON.stringify(none).includes(KEY));
});
