// SPDX-License-Identifier: GPL-3.0-or-later
// Stream latency (Settings > Stream, user request 2026-12-09): the setting's shape, the per-size step-up from
// data/platforms/youtube.json latencyModes, and latencyPreference on the three YouTube event paths. A fake fetch stands
// in for YouTube: nothing reaches a real platform. Keys are made-up mock values.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { cleanEdit, createYoutubeEvents } from '../services/platform-connect/youtube-events.mjs';
import { LATENCY_MODES, readOptions, shapeProblems, toPlan, youtubeLatencyOf } from '../services/studio-ui/stream-setup.mjs';
import { loadPlatforms } from '../services/outputs/validate.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const API = 'https://www.googleapis.com/youtube/v3';
const KEY = 'zq7h-lat1-mock-hkey-0001';
const platforms = loadPlatforms(path.join(REPO, 'data', 'platforms'));

function fakeYoutube({ template = null, existing = null } = {}) {
  const calls = [];
  const reply = (status, data) => new Response(JSON.stringify(data ?? {}), { status, headers: { 'content-type': 'application/json' } });
  async function fetch(url, init = {}) {
    const method = init.method ?? 'GET';
    const json = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    calls.push({ method, url, json });
    const u = new URL(url);
    const p = url.slice(API.length);
    if (method === 'GET' && p.startsWith('/liveBroadcasts?')) return reply(200, { items: [template, existing].filter((b) => b && b.id === u.searchParams.get('id')) });
    if (method === 'GET' && p.startsWith('/videos?')) return reply(200, { items: [] });
    if (method === 'GET' && p.startsWith('/liveStreams?')) return reply(200, { items: [{ id: 'streamH1', cdn: { ingestionInfo: { streamName: KEY } } }] });
    if (method === 'POST' && p.startsWith('/liveBroadcasts?')) return reply(200, { id: 'newbroad1' });
    if (method === 'PUT' && p.startsWith('/liveBroadcasts?')) return reply(200, {});
    if (method === 'POST' && p.startsWith('/liveBroadcasts/bind?')) return reply(200, {});
    return reply(404, {});
  }
  return { fetch, calls };
}
const evFor = (yt) => createYoutubeEvents({ fetchImpl: yt.fetch, accessToken: async () => 'ya29.mockLatencyZZ9', readKey: async () => KEY, now: () => Date.parse('2026-12-09T12:00:00Z') });
const inserted = (yt) => yt.calls.find((c) => c.method === 'POST' && c.url.startsWith(`${API}/liveBroadcasts?`)).json;
const put = (yt) => yt.calls.find((c) => c.method === 'PUT' && c.url.startsWith(`${API}/liveBroadcasts?`))?.json ?? null;

describe('stream latency setting', () => {
  test('setup shape: video.latency is optional and must be a known mode', () => {
    const options = readOptions();
    const base = { version: 1, canvasMode: 'main', video: { fps: 60, output: '1080p', hardware: true, bitrateKbps: 6000, portraitBitrateKbps: 6000, quality: 'balanced', audioKbps: 160 }, outputs: [] };
    assert.deepEqual(shapeProblems(base, options), []);
    for (const m of LATENCY_MODES) assert.deepEqual(shapeProblems({ ...base, video: { ...base.video, latency: m } }, options), []);
    assert.match(shapeProblems({ ...base, video: { ...base.video, latency: 'instant' } }, options)[0].message, /stream latency/);
  });

  test('the Settings > Stream choices name exactly the known modes', () => {
    assert.deepEqual(readOptions().latencyModes.map((m) => m.id), [...LATENCY_MODES]);
  });

  test('YouTube size limits (sourced): Ultra-low up to 1080p, Low below 4K, else the next mode up', () => {
    assert.deepEqual(youtubeLatencyOf('ultraLow', 1080, platforms), { mode: 'ultraLow', chosen: 'ultraLow', stepped: false });
    assert.deepEqual(youtubeLatencyOf('ultraLow', 1440, platforms), { mode: 'low', chosen: 'ultraLow', stepped: true });
    assert.deepEqual(youtubeLatencyOf('ultraLow', 2160, platforms), { mode: 'normal', chosen: 'ultraLow', stepped: true });
    assert.deepEqual(youtubeLatencyOf('low', 1440, platforms), { mode: 'low', chosen: 'low', stepped: false });
    assert.deepEqual(youtubeLatencyOf('low', 2160, platforms), { mode: 'normal', chosen: 'low', stepped: true });
    assert.deepEqual(youtubeLatencyOf('normal', 2160, platforms), { mode: 'normal', chosen: 'normal', stepped: false });
    assert.equal(youtubeLatencyOf(undefined, 1080, platforms).mode, 'normal');
  });
});

describe('encoder settings per latency mode', () => {
  test('Ultra-low: NVENC low-latency tune and no B-frames on every rung; Low and Normal keep the quality preset', () => {
    const base = { version: 1, canvasMode: 'multi', video: { fps: 60, output: '1080p', hardware: true, bitrateKbps: 6000, portraitBitrateKbps: 7500, quality: 'steady', audioKbps: 160 },
      outputs: [{ id: 'youtube-h', name: 'YouTube', platform: 'youtube', canvas: 'H', enabled: true }, { id: 'youtube-v', name: 'YouTube (portrait)', platform: 'youtube', canvas: 'V', enabled: true }] };
    const opts = (latency) => toPlan({ ...base, video: { ...base.video, ...(latency ? { latency } : {}) } }, { platforms }).config.encoders.map((e) => e.encoderOptions);
    for (const o of opts('ultraLow')) { assert.equal(o.tune, 'll'); assert.equal(o.bf, 0); assert.equal(o.preset, 'p4'); }
    for (const l of [undefined, 'low', 'normal']) for (const o of opts(l)) { assert.equal(o.tune, 'hq'); assert.equal(o.bf, 2); }
  });
});

describe('latencyPreference on YouTube events', () => {
  test('new event: the chosen mode; none given stays normal', async () => {
    const yt = fakeYoutube();
    await evFor(yt).createFromFields({ fields: { title: 'Ranked' }, keyRef: 'Ujwalam/stream/youtube-h', latency: 'ultraLow' });
    assert.equal(inserted(yt).contentDetails.latencyPreference, 'ultraLow');
    const yt2 = fakeYoutube();
    await evFor(yt2).createFromFields({ fields: { title: 'Ranked' }, keyRef: 'Ujwalam/stream/youtube-h' });
    assert.equal(inserted(yt2).contentDetails.latencyPreference, 'normal');
    await assert.rejects(evFor(fakeYoutube()).createFromFields({ fields: { title: 'Ranked' }, keyRef: 'Ujwalam/stream/youtube-h', latency: 'fast' }), { code: 'youtube-bad-choice' });
  });

  test('copied event: the setting wins over the template; Ultra-low turns template captions off with a warning', async () => {
    const template = { id: 'tplH0001', snippet: { title: 'Ranked' }, status: { privacyStatus: 'unlisted', lifeCycleStatus: 'complete' }, contentDetails: { latencyPreference: 'normal', closedCaptionsType: 'closedCaptionsHttpPost' } };
    const yt = fakeYoutube({ template });
    const r = await evFor(yt).createEvent({ templateId: 'tplH0001', keyRef: 'Ujwalam/stream/youtube-h', latency: 'ultraLow' });
    assert.equal(inserted(yt).contentDetails.latencyPreference, 'ultraLow');
    assert.equal(inserted(yt).contentDetails.closedCaptionsType, 'closedCaptionsDisabled');
    assert.ok(r.warnings.some((w) => /captions/.test(w)));
    const yt2 = fakeYoutube({ template });
    await evFor(yt2).createEvent({ templateId: 'tplH0001', keyRef: 'Ujwalam/stream/youtube-h' });
    assert.equal(inserted(yt2).contentDetails.latencyPreference, 'normal', 'no setting: the template\'s own mode');
    assert.equal(inserted(yt2).contentDetails.closedCaptionsType, 'closedCaptionsHttpPost');
  });

  test('existing event not started: updated to the mode (preview delay to 0); started: kept, with a warning', async () => {
    const ready = { id: 'mine0001', snippet: { title: 'Mine' }, status: { lifeCycleStatus: 'ready' }, contentDetails: { enableAutoStart: true, enableAutoStop: true, latencyPreference: 'normal', boundStreamId: 'streamH1', monitorStream: { enableMonitorStream: true, broadcastStreamDelayMs: 30000 } } };
    const yt = fakeYoutube({ existing: ready });
    const r = await evFor(yt).bindExisting({ broadcastId: 'mine0001', keyRef: 'Ujwalam/stream/youtube-h', latency: 'low' });
    assert.equal(put(yt).contentDetails.latencyPreference, 'low');
    assert.equal(put(yt).contentDetails.monitorStream.broadcastStreamDelayMs, 0);
    assert.equal(put(yt).contentDetails.boundStreamId, undefined, 'read-only binding fields are not sent');
    assert.ok(r.warnings.some((w) => /preview delay/.test(w)));

    const same = fakeYoutube({ existing: { ...ready, contentDetails: { ...ready.contentDetails, latencyPreference: 'low', monitorStream: { enableMonitorStream: false } } } });
    await evFor(same).bindExisting({ broadcastId: 'mine0001', keyRef: 'Ujwalam/stream/youtube-h', latency: 'low' });
    assert.equal(put(same), null, 'already that mode: no update call');

    const live = fakeYoutube({ existing: { ...ready, status: { lifeCycleStatus: 'live' } } });
    const r2 = await evFor(live).bindExisting({ broadcastId: 'mine0001', keyRef: 'Ujwalam/stream/youtube-h', latency: 'ultraLow' });
    assert.equal(put(live), null, 'YouTube refuses a change once live');
    assert.ok(r2.warnings.some((w) => /keeps its Normal latency/.test(w)));
  });
});

describe('Go live window changes (title, description, privacy, latency)', () => {
  test('cleanEdit: strict; empty = null; bad value or unknown key = null', () => {
    assert.deepEqual(cleanEdit({ title: '  Ranked  ', privacy: 'unlisted', latency: 'low', description: '' }), { title: 'Ranked', privacy: 'unlisted', latency: 'low', description: '' });
    assert.equal(cleanEdit({}), null);
    for (const bad of [{ title: 'a<b' }, { title: 'x'.repeat(101) }, { privacy: 'secret' }, { latency: 'instant' }, { tags: ['x'] }, [], null]) assert.equal(cleanEdit(bad), null);
  });

  test('existing event: one update of snippet and status with the new values; unchanged values send nothing', async () => {
    const ev = { id: 'mine0001', snippet: { title: 'Mine', description: 'Old', scheduledStartTime: '2026-12-09T18:00:00Z' }, status: { lifeCycleStatus: 'ready', privacyStatus: 'private', selfDeclaredMadeForKids: false }, contentDetails: { enableAutoStart: true, boundStreamId: 'streamH1' } };
    const yt = fakeYoutube({ existing: ev });
    const r = await evFor(yt).bindExisting({ broadcastId: 'mine0001', keyRef: 'Ujwalam/stream/youtube-h', title: 'Tonight', privacy: 'public' });
    const puts = yt.calls.filter((c) => c.method === 'PUT');
    assert.equal(puts.length, 1);
    assert.ok(puts[0].url.endsWith('part=snippet,status'));
    assert.deepEqual(puts[0].json, { id: 'mine0001', snippet: { title: 'Tonight', description: 'Old', scheduledStartTime: '2026-12-09T18:00:00.000Z' }, status: { privacyStatus: 'public', selfDeclaredMadeForKids: false } });
    assert.equal(r.title, 'Tonight');

    const same = fakeYoutube({ existing: ev });
    await evFor(same).bindExisting({ broadcastId: 'mine0001', keyRef: 'Ujwalam/stream/youtube-h', title: 'Mine', privacy: 'private' });
    assert.equal(same.calls.filter((c) => c.method === 'PUT').length, 0);
    await assert.rejects(evFor(fakeYoutube({ existing: ev })).bindExisting({ broadcastId: 'mine0001', keyRef: 'Ujwalam/stream/youtube-h', privacy: 'secret' }), { code: 'youtube-bad-choice' });
  });

  test('copied event: the window\'s title and privacy replace the template\'s', async () => {
    const template = { id: 'tplH0001', snippet: { title: 'Ranked', description: 'Tpl' }, status: { privacyStatus: 'unlisted', lifeCycleStatus: 'complete' }, contentDetails: {} };
    const yt = fakeYoutube({ template });
    await evFor(yt).createEvent({ templateId: 'tplH0001', keyRef: 'Ujwalam/stream/youtube-h', title: 'Tonight', privacy: 'public', description: 'New' });
    assert.equal(inserted(yt).snippet.title, 'Tonight');
    assert.equal(inserted(yt).snippet.description, 'New');
    assert.equal(inserted(yt).status.privacyStatus, 'public');
  });
});
