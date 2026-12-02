// SPDX-License-Identifier: GPL-3.0-or-later
// 2026-11-30: Instagram daily pacing (8-10 posts (D472) a day, seeded, spread, never above the account's live limit), the
// unreadable-limit rule, and the one fresh upload of a container-stuck failure after 24 h. A fake fetch only: nothing
// leaves this process. Times are UTC (pacing.timeZone 'UTC') so the tests do not depend on the PC's zone.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { loadIgConfig } from '../services/posting/instagram.mjs';
import { createInstagramPoster } from '../services/posting/instagram-queue.mjs';
import { allowedOnDay, nextSlot, onDay, pacingConfig, pacingProblem } from '../services/posting/instagram-pacing.mjs';

const root = () => process.env.UJWALAM_DATA_ROOT || tmpdir();
const dir = () => mkdtempSync(path.join(root(), 'ujw-igpace-'));
const real = loadIgConfig();
const cfg = { ...real, pollEveryMs: 100, pollMaxMs: 50, pacing: { ...real.pacing, timeZone: 'UTC' } };
const pc = pacingConfig(cfg.pacing, 1833751769);
const T0 = Date.parse('2026-12-01T06:00:00Z');
const MIN = 60e3;
const dayOfMs = (t) => new Date(t).toISOString().slice(0, 10);

describe('the shipped pacing data', () => {
  test('8 to 10 a day around the clock, a gap, a window, a source and a checked date; a bad block is refused', () => {
    assert.equal(real.pacing.postsPerDayMin, 8); assert.equal(real.pacing.postsPerDayMax, 10);
    assert.ok(real.pacing.minGapMinutes >= 60); assert.ok(real.pacing.source && real.pacing.checked);
    assert.equal(pacingProblem(real.pacing), null);
    for (const bad of [null, { ...real.pacing, postsPerDayMin: 0 }, { ...real.pacing, postsPerDayMax: 2 }, { ...real.pacing, windowEnd: '00:00' },
      { ...real.pacing, minGapMinutes: 0 }, { ...real.pacing, timeZone: 'Mars/Base' }, { ...real.pacing, reviveStuckAfterHours: 0 }]) assert.ok(pacingProblem(bad), JSON.stringify(bad));
  });
});

describe('nextSlot', () => {
  function fill(n, liveTotal = null) {
    const taken = [];
    for (let i = 0; i < n; i++) { const at = nextSlot({ taken, nowMs: T0, pc, liveTotal }); assert.notEqual(at, null); taken.push(at); }
    return taken.sort((a, b) => a - b);
  }
  test('every full day gets 8 to 10 posts, inside the window, at least the gap apart, and the counts differ between days', () => {
    const t = fill(80);
    const byDay = new Map();
    for (const x of t) byDay.set(dayOfMs(x), (byDay.get(dayOfMs(x)) ?? 0) + 1);
    const days = [...byDay.keys()].sort();
    for (const k of days.slice(1, -1)) assert.ok(byDay.get(k) >= 8 && byDay.get(k) <= 10, `${k}: ${byDay.get(k)}`);
    assert.ok(byDay.get(days.at(-1)) <= 10);
    assert.ok(new Set(days.slice(0, -1).map((k) => byDay.get(k))).size > 1, 'the count is random per day');
    for (let i = 1; i < t.length; i++) assert.ok(t[i] - t[i - 1] >= pc.minGapMinutes * MIN, 'gap');
    for (const x of t) { const h = new Date(x).getUTCHours() + new Date(x).getUTCMinutes() / 60; assert.ok(h >= 0 && h <= 24, `window ${h}`); assert.ok(x >= T0); }
    // spread: a day with 4 or more posts does not have them all within one hour
    for (const k of days.slice(0, -1)) { const d = t.filter((x) => dayOfMs(x) === k); if (d.length >= 4) assert.ok(d.at(-1) - d[0] >= 3 * 3600e3, `spread ${k}`); }
  });
  test('seeded: the same inputs give the same slots; another seed gives other ones', () => {
    assert.deepEqual(fill(10), fill(10));
    const other = pacingConfig(cfg.pacing, 42);
    assert.notDeepEqual(nextSlot({ taken: [], nowMs: T0, pc: other }), null);
    assert.notEqual(nextSlot({ taken: [], nowMs: T0, pc: other }), nextSlot({ taken: [], nowMs: T0, pc }));
  });
  test("never above the account's live limit total", () => {
    const t = fill(10, 2);
    const byDay = new Map(); for (const x of t) byDay.set(dayOfMs(x), (byDay.get(dayOfMs(x)) ?? 0) + 1);
    assert.ok([...byDay.values()].every((n) => n <= 2));
    assert.equal(allowedOnDay('2026-12-01', pc, 1), 1);
    assert.equal(allowedOnDay('2026-12-01', pc, null) >= 8, true);
  });
  test('a time that is already taken is never given again and a past time is never given', () => {
    const first = nextSlot({ taken: [], nowMs: T0, pc });
    assert.notEqual(nextSlot({ taken: [first], nowMs: T0, pc }), first);
    const late = Date.parse('2026-12-01T23:30:00Z');
    assert.ok(nextSlot({ taken: [], nowMs: late, pc }) >= late);
    assert.equal(onDay([first], dayOfMs(first), pc).length, 1);
  });
});

const posts = new Map();
const store = { get: (id) => posts.get(id) ?? { status: 'approved', target: 'youtube-shorts', description: 'x', hashtags: [] }, media: () => ({ file: path.join(root(), 'nothing.mp4') }) };
const auth = { status: async () => ({ connected: true }), session: async () => ({ token: 'T', igUserId: '1784000000' }) };
const poster = (d, over = {}) => createInstagramPoster({ dataDir: d, flags: { isOn: () => true }, auth, liveBlock: async () => null, nowMs: () => T0, gapMs: () => 1000, cfg, seed: () => 1833751769, ...over });

describe('the poster', () => {
  test('sync gives new Shorts the seeded slots (8-10 a day, gap apart)', async () => {
    const d = dir(); const p = poster(d);
    const items = Array.from({ length: 30 }, (_, i) => ({ id: `s${i}`, state: 'queued' }));
    assert.equal(await p.sync(items, store), 30);
    const t = p.queue.items().map((i) => Date.parse(i.dueAt)).sort((a, b) => a - b);
    const byDay = new Map(); for (const x of t) byDay.set(dayOfMs(x), (byDay.get(dayOfMs(x)) ?? 0) + 1);
    for (const k of [...byDay.keys()].sort().slice(1, -1)) assert.ok(byDay.get(k) >= 8 && byDay.get(k) <= 10);
    for (let i = 1; i < t.length; i++) assert.ok(t[i] - t[i - 1] >= pc.minGapMinutes * MIN);
  });

  test('D475 S3: Reels are planned at most horizonDays ahead; the rest go out as stories once, or wait when stories cannot take them', async () => {
    assert.equal(real.pacing.horizonDays, 30, 'shipped: 30 days ahead');
    for (const bad of [0, 61, 2.5, '30']) assert.ok(pacingProblem({ ...real.pacing, horizonDays: bad }), String(bad));
    const short = { ...cfg, pacing: { ...cfg.pacing, horizonDays: 2 } };
    const items = Array.from({ length: 40 }, (_, i) => ({ id: `h${i}`, state: 'queued' }));
    // stories take the overflow
    const d = dir(); const asked = [];
    const p = poster(d, { cfg: short, onOverflow: (id) => { asked.push(id); return true; } });
    const added = await p.sync(items, store);
    const jobs = p.queue.items();
    const reels = jobs.filter((j) => j.state === 'waiting'); const storied = jobs.filter((j) => j.state === 'story');
    assert.equal(reels.length, added);
    assert.ok(added >= 8 && added < 40, `reels inside 2 days: ${added}`);
    const lastDay = dayOfMs(T0 + 86400e3);
    assert.ok(reels.every((j) => dayOfMs(Date.parse(j.dueAt)) <= lastDay), 'no Reel beyond the horizon');
    assert.equal(storied.length, 40 - added);
    assert.deepEqual(asked.sort(), storied.map((j) => j.id).sort());
    assert.ok(storied.every((j) => j.dueAt === null && j.reason === 'overflow-story'));
    assert.equal(p.summary().story, storied.length);
    assert.equal(await p.holdsFile(storied[0].id), true, 'the file stays for the story');
    // never asked again, never added as a Reel later
    asked.length = 0;
    assert.equal(await p.sync(items, store), 0); assert.equal(asked.length, 0);
    // stories off or not allowed: the clip is not queued and waits for a Reel slot
    const d2 = dir();
    const p2 = poster(d2, { cfg: short, onOverflow: () => false });
    const n2 = await p2.sync(items, store);
    assert.equal(p2.queue.items().length, n2);
    assert.ok(p2.queue.items().every((j) => j.state === 'waiting'));
  });

  function jobFile(d, items, extra = {}) {
    mkdirSync(path.join(d, 'posting'), { recursive: true });
    const base = { state: 'waiting', attempts: 0, nextAt: null, reason: null, containerId: null, mediaId: null, postedAt: null, enqueuedAt: new Date(T0 - 36e5).toISOString(), updatedAt: new Date(T0 - 36e5).toISOString() };
    writeFileSync(path.join(d, 'posting', 'instagram-queue.json'), JSON.stringify({ version: 1, lastPostedAt: null, ...extra, items: Object.fromEntries(items.map((i) => [i.id, { ...base, ...i }])) }));
  }
  const fakeFetch = (script = {}) => {
    const calls = [];
    const def = { limit: [200, { data: [{ quota_usage: 1, config: { quota_total: 100 } }] }], container: [200, { id: '9990001' }], upload: [200, { success: true }], status: [200, { status_code: 'FINISHED' }], publish: [200, { id: '1800000000001' }] };
    const f = async (url, init) => {
      const u = new URL(url);
      const step = u.pathname.endsWith('/content_publishing_limit') ? 'limit' : u.pathname.endsWith('/media') ? 'container' : u.pathname.startsWith('/ig-api-upload/') ? 'upload' : u.pathname.endsWith('/media_publish') ? 'publish' : 'status';
      calls.push({ step, method: init.method });
      const [status, json] = script[step] ?? def[step];
      return new Response(JSON.stringify(json), { status, headers: { 'Content-Type': 'application/json' } });
    };
    f.calls = calls; return f;
  };
  const withVideo = (d) => { const f = path.join(d, 'clip.mp4'); writeFileSync(f, Buffer.alloc(2048, 1)); return { ...store, media: () => ({ file: f }) }; };
  const endpoints = {};

  test('a job due beyond the day count waits (daily-count) and nothing is sent; one under it posts', async () => {
    const d = dir(); const st = withVideo(d);
    const key = dayOfMs(T0); const allowed = allowedOnDay(key, pc, null);
    const done = Array.from({ length: allowed }, (_, i) => ({ id: `d${i}`, state: 'done', postedAt: new Date(Date.parse(`${key}T00:0${i}:00Z`)).toISOString(), dueAt: new Date(Date.parse(`${key}T00:0${i}:00Z`)).toISOString() }));
    jobFile(d, [...done, { id: 'next', dueAt: new Date(T0 - MIN).toISOString() }]);
    const f = fakeFetch();
    const p = poster(d, { fetchImpl: f, endpoints, sleep: async () => {}, nowMs: () => T0 });
    assert.deepEqual(await p.pass(st), { skipped: 'daily-count' });
    assert.equal(f.calls.length, 0);
    assert.equal(p.queue.get('next').reason, 'daily-count');
    jobFile(d, [...done.slice(1), { id: 'next', dueAt: new Date(T0 - MIN).toISOString() }]);
    const p2 = poster(d, { fetchImpl: fakeFetch(), endpoints, sleep: async () => {}, nowMs: () => T0 });
    assert.deepEqual(await p2.pass(st), { posted: 'next' });
  });

  test("the account's live total, once read, lowers the day count", async () => {
    const d = dir(); const st = withVideo(d);
    const key = dayOfMs(T0);
    jobFile(d, [{ id: 'one', state: 'done', postedAt: `${key}T00:01:00.000Z`, dueAt: `${key}T00:01:00.000Z` }, { id: 'next', dueAt: new Date(T0 - MIN).toISOString() }],
      { live: { total: 1, at: new Date(T0 - 36e5).toISOString() } });
    const p = poster(d, { fetchImpl: fakeFetch(), endpoints, sleep: async () => {}, nowMs: () => T0 });
    assert.deepEqual(await p.pass(st), { skipped: 'daily-count' });
  });

  test('an unreadable limit read: the day count is the only cap, the post goes out; a sign-in answer still stops it', async () => {
    const d = dir(); const st = withVideo(d);
    jobFile(d, [{ id: 'a', dueAt: new Date(T0 - MIN).toISOString() }]);
    const f = fakeFetch({ limit: [400, { error: { message: 'Unsupported get request', type: 'GraphMethodException', code: 100 } }] });
    const p = poster(d, { fetchImpl: f, endpoints, sleep: async () => {}, nowMs: () => T0 });
    assert.deepEqual(await p.pass(st), { posted: 'a' });
    assert.ok(f.calls.some((c) => c.step === 'publish'));
    jobFile(d, [{ id: 'b', dueAt: new Date(T0 - MIN).toISOString() }]);
    const g = fakeFetch({ limit: [401, { error: { message: 'expired', code: 190 } }] });
    const p2 = poster(d, { fetchImpl: g, endpoints, sleep: async () => {}, nowMs: () => T0 });
    assert.deepEqual(await p2.pass(st), { skipped: 'reauth-needed' });
    assert.ok(!g.calls.some((c) => c.step === 'container'));
  });

  test('a limit of zero left still waits', async () => {
    const d = dir(); const st = withVideo(d);
    jobFile(d, [{ id: 'a', dueAt: new Date(T0 - MIN).toISOString() }]);
    const f = fakeFetch({ limit: [200, { data: [{ quota_usage: 100, config: { quota_total: 100 } }] }] });
    const p = poster(d, { fetchImpl: f, endpoints, sleep: async () => {}, nowMs: () => T0 });
    assert.deepEqual(await p.pass(st), { skipped: 'limit-reached' });
  });

  describe('container-stuck: one fresh upload after 24 h, then final', () => {
    const ago = (h) => new Date(T0 - h * 36e5).toISOString();
    test('sync revives a stuck failure older than 24 h once; not a younger one; not a revived one', async () => {
      const d = dir(); const st = withVideo(d);
      jobFile(d, [{ id: 'old', state: 'failed', reason: 'container-stuck', attempts: 6, failedAt: ago(25), updatedAt: ago(25), dueAt: ago(48) },
        { id: 'oldNoStamp', state: 'failed', reason: 'container-stuck', attempts: 6, updatedAt: ago(30), dueAt: ago(60) },
        { id: 'young', state: 'failed', reason: 'container-stuck', attempts: 6, failedAt: ago(23), updatedAt: ago(23), dueAt: ago(48) },
        { id: 'again', state: 'failed', reason: 'container-stuck', attempts: 1, revived: true, failedAt: ago(40), updatedAt: ago(40), dueAt: ago(60) },
        { id: 'other', state: 'failed', reason: 'media-rejected', attempts: 1, failedAt: ago(40), updatedAt: ago(40), dueAt: ago(60) }]);
      const p = poster(d);
      await p.sync([], st);
      const o = p.queue.get('old');
      assert.equal(o.state, 'waiting'); assert.equal(o.revived, true); assert.equal(o.attempts, 0); assert.equal(o.containerId, null);
      assert.ok(Date.parse(o.dueAt) >= T0);
      assert.equal(p.queue.get('oldNoStamp').state, 'waiting');
      assert.equal(p.queue.get('young').state, 'failed');
      assert.equal(p.queue.get('again').state, 'failed');
      assert.equal(p.queue.get('other').state, 'failed');
      await p.sync([], st);
      assert.equal(p.queue.get('old').state, 'waiting', 'a second sync changes nothing');
    });
    test('a revived job that is stuck again fails for good on the first stuck answer', async () => {
      const d = dir(); const st = withVideo(d);
      jobFile(d, [{ id: 'r', revived: true, attempts: 0, dueAt: ago(1), containerId: '9990001', containerSince: ago(3) }]);
      const f = fakeFetch({ status: [200, { status_code: 'IN_PROGRESS' }] });
      const p = poster(d, { fetchImpl: f, endpoints, sleep: async () => { await new Promise((r) => setTimeout(r, 15)); }, nowMs: () => T0 });
      assert.deepEqual(await p.pass(st), { skipped: 'container-stuck' });
      const j = p.queue.get('r');
      assert.equal(j.state, 'failed'); assert.equal(j.reason, 'container-stuck'); assert.ok(j.failedAt);
      await p.sync([], st);
      assert.equal(p.queue.get('r').state, 'failed', 'never revived twice');
    });
    test('a first stuck job keeps the old rule: waits and counts an attempt', async () => {
      const d = dir(); const st = withVideo(d);
      jobFile(d, [{ id: 'f', dueAt: ago(1), containerId: '9990001', containerSince: ago(3) }]);
      const p = poster(d, { fetchImpl: fakeFetch({ status: [200, { status_code: 'IN_PROGRESS' }] }), endpoints, sleep: async () => { await new Promise((r) => setTimeout(r, 15)); }, nowMs: () => T0 });
      await p.pass(st);
      const j = p.queue.get('f');
      assert.equal(j.state, 'waiting'); assert.equal(j.attempts, 1);
    });
  });
});
