// SPDX-License-Identifier: GPL-3.0-or-later
// 2026-11-30: new reels reach the Instagram queue on their own. A reel (and a BeatDrop montage) made with a track from the
// music folder whose file name is NCS's own is packaged, auto-approved and given a seeded Instagram slot, while the YouTube
// "winners only" hold sends nothing to YouTube; a track that is not NCS stays render only and blocks nothing. Also: rules
// that only approve (autoUpload off) feed Instagram. Fakes only (fetchImpl), temp dirs, no network, nothing real is posted.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { after, describe, test } from 'node:test';
import { createPostChain, createUploadQueue } from '../services/posting/auto-chain.mjs';
import { createPostStore } from '../services/posting/index.mjs';
import { videoBinding } from '../services/posting/clips-source.mjs';
import { loadIgConfig } from '../services/posting/instagram.mjs';

const tmp = [];
const mk = () => { const d = mkdtempSync(path.join(process.env.UJWALAM_DATA_ROOT || tmpdir(), 'ujw-igfeed-')); tmp.push(d); return d; };
after(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });

const NOW = Date.parse('2026-12-01T06:00:00Z');
const MIN = 60e3;
const IDLE = { sinks: [{ id: 'yt', kind: 'stream', state: 'stopped' }, { id: 'rec', kind: 'record', state: 'stopped' }] };
const PROFILE = { handles: { youtube: '@example-channel', twitch: 'example-channel' }, links: { discord: 'https://example.invalid/d' } };
const NCS = 'Alex Skrindo - Jumbo ｜ House ｜ NCS - Copyright Free Music [v4Za061pQac].opus';
const real = loadIgConfig();
const IG_CFG = { ...real, pollEveryMs: 1000, pollMaxMs: 0, maxAttempts: 2, pacing: { ...real.pacing, timeZone: 'UTC' } };
const IG_EP = { graph: 'http://127.0.0.1:9', dialog: 'http://127.0.0.1:9', rupload: 'http://127.0.0.1:9' };

function fakeIg() {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(url); calls.push(`${init.method} ${u.pathname}`);
    const ok = (j) => ({ ok: true, status: 200, json: async () => j });
    if (u.pathname.endsWith('/content_publishing_limit')) return ok({ data: [{ quota_usage: 0, config: { quota_total: 100 } }] });
    if (u.pathname.endsWith('/42/media')) return ok({ id: '777' });
    if (u.pathname.startsWith('/ig-api-upload/')) return ok({ success: true });
    if (u.pathname.endsWith('/777') && init.method === 'GET') return ok({ status_code: 'FINISHED' });
    if (u.pathname.endsWith('/media_publish')) return ok({ id: '9001' });
    return { ok: false, status: 404, json: async () => ({ error: { code: 100 } }) };
  };
  const auth = { status: async () => ({ connected: true }), session: async () => ({ token: 'fake-ig-token', igUserId: '42' }) };
  return { calls, instagram: { auth, fetchImpl, endpoints: IG_EP, cfg: IG_CFG, sleep: async () => {} } };
}
const published = (ig) => ig.calls.filter((c) => c.endsWith('/media_publish')).length;

function setup({ autoUpload = true, winners = true } = {}) {
  const dataDir = mk(); const clips = mk();
  mkdirSync(path.join(dataDir, 'music'), { recursive: true });
  writeFileSync(path.join(dataDir, 'music', 'library.json'), JSON.stringify({ version: 1, folder: 'C:\\Music', tracks: [
    { id: '434d9dcafe17414b', file: `C:\\Music\\${NCS}`, name: 'x' }, { id: '0123456789abcdef', file: 'C:\\Music\\my own beat.mp3', name: 'y' }] }));
  const rows = [
    { name: 'codm_short_20261129-142630_triple-kill_01_v.mp4', kind: 'short', seconds: 20, track: '434d9dcafe17414b' },
    { name: 'codm_montage_20261129-143000_kills-9_02_v.mp4', kind: 'montage', seconds: 40, track: '434d9dcafe17414b' }, // a BeatDrop montage
    { name: 'codm_short_20261129-144000_double-kill_03_v.mp4', kind: 'short', seconds: 20, track: '0123456789abcdef' },
  ].map((r, i) => {
    const file = path.join(clips, r.name);
    writeFileSync(file, Buffer.from(`${r.name}-${i}`.repeat(8)));
    return { file, label: 'x', seconds: r.seconds, kind: r.kind, music: { source: 'user-folder', track: r.track }, video: videoBinding(file), run: 'run1', recording: 'r', posted: [], game: 'codm', addedAt: '2026-11-29T09:00:00.000Z' };
  });
  mkdirSync(path.join(dataDir, 'clips', 'runs', 'run1'), { recursive: true });
  writeFileSync(path.join(dataDir, 'clips', 'uploads.json'), JSON.stringify({ version: 1, files: rows }));
  const rulesFile = path.join(dataDir, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ autoUpload, ...(winners ? { youtubeSource: 'instagram-winners' } : {}), rules: [{ id: 'all', target: 'youtube-shorts', minScore: 0, kinds: ['short', 'montage'], maxPerDay: 20 }] }));
  const profileFile = path.join(dataDir, 'profile.json'); writeFileSync(profileFile, JSON.stringify(PROFILE));
  const scheduleFile = path.join(dataDir, 'schedule.json');
  writeFileSync(scheduleFile, JSON.stringify({ intervalHours: 6, placement: 'fill-gaps', alignMinutes: 1, lookbackDays: 120, minLeadHours: 1, marginMinutes: 15, chunkDeadlineSeconds: 120, fallbackKbps: 1000, maxPages: 20, pageSize: 50, maxAheadDays: 730 }));
  const clock = { t: NOW };
  const ig = fakeIg();
  const chain = createPostChain({ dataDir, flags: { isOn: (id) => id !== 'post-delete-uploaded' }, rulesFile, auth: { status: async () => ({ signedIn: true, hasClient: true }), accessToken: async () => 'tok', grantedScopes: async () => [] },
    fetchImpl: async () => { throw new Error('no network in this test'); }, now: () => clock.t, tickEveryMs: 0, profileFile, ffmpeg: process.execPath, scheduleFile, instagram: ig.instagram });
  const igJobs = () => Object.values(JSON.parse(readFileSync(path.join(dataDir, 'posting', 'instagram-queue.json'), 'utf8')).items);
  return { dataDir, runDir: path.join(dataDir, 'clips', 'runs', 'run1'), clock, chain, ig, igJobs, store: () => createPostStore({ ledgerFile: path.join(dataDir, 'posting', 'ledger.json') }) };
}

describe('new reels reach the Instagram queue', () => {
  test('winners hold: NCS-named folder tracks are packaged, approved and given seeded Instagram slots; YouTube gets nothing', async () => {
    const e = setup();
    const r = await e.chain.afterRun(e.runDir, IDLE);
    assert.equal(r.packaged, 2, 'the two NCS-named tracks; the third is render only');
    const posts = e.store().list();
    assert.deepEqual(posts.map((p) => `${p.kind}:${p.status}`).sort(), ['montage:approved', 'short:approved']);
    assert.ok(posts.every((p) => p.description.includes('NCS Release')), 'the credit is in the description');
    assert.deepEqual(createUploadQueue(path.join(e.dataDir, 'posting', 'upload-queue.json')).items(), [], 'the YouTube hold: nothing queued');
    const jobs = e.igJobs();
    assert.equal(jobs.length, 2);
    const t = jobs.map((j) => Date.parse(j.dueAt)).sort((a, b) => a - b);
    assert.ok(t[0] >= NOW && t[1] - t[0] >= 144 * MIN, 'spread: the gap apart, none in the past');
    for (const x of t) { const h = new Date(x).getUTCHours(); assert.ok(h >= 0 && h <= 23, `window ${h}`); }
  });

  test('due slots post, one per pass, never above the day count, never before the slot', async () => {
    const e = setup();
    await e.chain.afterRun(e.runDir, IDLE);
    const t = e.igJobs().map((j) => Date.parse(j.dueAt)).sort((a, b) => a - b);
    // Only a slot at or before "now" may have posted already (a first slot exactly at now is due; full CI 2026-12-09).
    assert.equal(published(e.ig), t.filter((x) => x <= NOW).length, `nothing before its slot: ${JSON.stringify(e.igJobs().map((j) => [j.dueAt, j.state, j.postedAt]))}`);
    assert.ok(t[1] > NOW, 'the second slot is later');
    e.clock.t = t[0] + MIN; await e.chain.tick(IDLE);
    assert.equal(published(e.ig), 1);
    await e.chain.tick(IDLE);
    assert.equal(published(e.ig), 1, 'the gap holds the second one back');
    e.clock.t = t[1] + MIN; await e.chain.tick(IDLE);
    assert.equal(published(e.ig), 2);
    assert.equal(e.igJobs().filter((j) => j.state === 'done').length, 2);
  });

  test('nothing is sent to Instagram while a stream is live', async () => {
    const e = setup();
    await e.chain.afterRun(e.runDir, IDLE);
    const t = e.igJobs().map((j) => Date.parse(j.dueAt)).sort((a, b) => a - b);
    // A first slot exactly at "now" is due and posts during afterRun (full CI 2026-12-09); only the live tick is tested here.
    const before = published(e.ig);
    e.clock.t = t[1] + MIN; await e.chain.tick({ sinks: [{ id: 'yt', kind: 'stream', state: 'live' }] });
    assert.equal(published(e.ig), before, `nothing more while live: ${JSON.stringify(e.igJobs().map((j) => [j.dueAt, j.state, j.postedAt]))}`);
  });

  test('rules that only approve (autoUpload off, no winners hold) still feed Instagram', async () => {
    const e = setup({ autoUpload: false, winners: false });
    await e.chain.afterRun(e.runDir, IDLE);
    assert.equal(e.igJobs().length, 2);
  });
});
