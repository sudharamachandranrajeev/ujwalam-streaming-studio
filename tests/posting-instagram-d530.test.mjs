// SPDX-License-Identifier: GPL-3.0-or-later
// D530 (user 2026-12-13): the Instagram Reels queue showed past dates as "Waiting to post". Past-due jobs go first, the
// oldest first (one per pass, the gap and Meta's 24 h limit still apply); a job tried before (network error, Meta could
// not process the video) is no longer starved behind untried jobs; Meta's ProcessingFailedError sends a cleaned-up copy
// once, then fails with plain words and Try again; the list shows the real next try, never a past time. Fake fetch and a
// fake copy maker: no request leaves this process, no ffmpeg runs.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadIgConfig } from '../services/posting/instagram.mjs';
import { pacingConfig } from '../services/posting/instagram-pacing.mjs';
import { IG_TMP_DIR, MEDIA_FAILS_MAX, conformForReels, createInstagramPoster, igNextTries, igReasonText, mediaFailsOf, queueInstagramNow, readInstagramStates,
  reelsCopyArgs } from '../services/posting/instagram-queue.mjs';
import { scheduleManagerView } from '../services/posting/schedule-manager.mjs';

const cfg = { ...loadIgConfig(), pollEveryMs: 100, pollMaxMs: 5000 };
delete cfg.pacing; // the order and the gap alone; pacing has its own tests (and one below)
const auth = { status: async () => ({ connected: true }), session: async () => ({ token: 'placeholder-token', igUserId: '1784000000' }) }; // lint-allow: secret (a fake test token, not a credential)
const T = Date.parse('2026-12-13T21:40:00Z');
const at = (h) => new Date(T + h * 3600e3).toISOString();
const video = () => { const d = mkdtempSync(path.join(tmpdir(), 'ujw-ig530-')); const f = path.join(d, 'clip.mp4'); writeFileSync(f, Buffer.alloc(4096, 3)); return f; };
const store = { get: () => ({ status: 'approved', description: 'x', hashtags: [] }), media: () => ({ file: video() }) };
const PROCESSING = [400, { debug_info: { retriable: false, type: 'ProcessingFailedError', message: 'Request processing failed' } }];

/** Fake fetch by step; each list is consumed in order, the last answer repeats. Records the upload size of each try. */
function fakeFetch(script = {}) {
  const calls = [];
  const def = { limit: [[200, { data: [{ quota_usage: 1, config: { quota_total: 100 } }] }]], container: [[200, { id: '9990001' }]], upload: [[200, { success: true }]],
    status: [[200, { status_code: 'FINISHED' }]], publish: [[200, { id: '1800000000001' }]] };
  const next = (k) => { const list = script[k] ?? def[k]; const n = calls.filter((c) => c.step === k).length; return list[Math.min(n, list.length - 1)]; };
  const f = async (url, init) => {
    const u = new URL(url);
    const step = u.pathname.endsWith('/content_publishing_limit') ? 'limit' : u.pathname.endsWith('/media') ? 'container'
      : u.pathname.startsWith('/ig-api-upload/') ? 'upload' : u.pathname.endsWith('/media_publish') ? 'publish' : 'status';
    const [status, json] = next(step);
    calls.push({ step, size: step === 'upload' ? Number(init.headers?.file_size ?? init.headers?.['file_size'] ?? 0) : null });
    return new Response(JSON.stringify(json), { status, headers: { 'Content-Type': 'application/json' } });
  };
  f.calls = calls;
  return f;
}
function rig(items, { fetchImpl = fakeFetch(), now = () => T, lastPostedAt = null, conformVideo, extra = {} } = {}) {
  const d = mkdtempSync(path.join(tmpdir(), 'ujw-ig530q-'));
  mkdirSync(path.join(d, 'posting'), { recursive: true });
  const base = { state: 'waiting', attempts: 0, nextAt: null, reason: null, containerId: null, mediaId: null, postedAt: null, enqueuedAt: at(-200), updatedAt: at(-200) };
  writeFileSync(path.join(d, 'posting', 'instagram-queue.json'), JSON.stringify({ version: 1, lastPostedAt, items: Object.fromEntries(items.map((i) => [i.id, { ...base, ...i }])) }));
  const lines = [];
  const p = createInstagramPoster({ dataDir: d, flags: { isOn: () => true }, auth, liveBlock: async () => null, nowMs: now, gapMs: () => 1000, fetchImpl, cfg: { ...cfg, ...extra },
    sleep: async () => {}, log: (l) => lines.push(l), ...(conformVideo ? { conformVideo } : {}) });
  return { p, d, lines, fetchImpl };
}

describe('D530 order: past-due first, the oldest first', () => {
  test('a job Meta could not process (tried once, wait over) goes before every newer untried job', async () => {
    const { p } = rig([
      { id: 'new1', dueAt: at(-1) }, { id: 'new2', dueAt: at(-2) },
      { id: 'old-graph', dueAt: at(-200), attempts: 1, reason: 'graph-error', nextAt: at(-190), lastError: { code: 'graph-error', step: 'upload', meta: { type: 'OtherError' } } },
    ]);
    assert.deepEqual(await p.pass(store), { posted: 'old-graph' });
  });
  test('the 5 network-error jobs (attempts 0, wait over) are retried in their turn, oldest first, one per pass', async () => {
    const net = [0, 1, 2, 3, 4].map((n) => ({ id: `net${n}`, dueAt: at(-20 + n * 0.01), reason: 'network-error', nextAt: at(-19), lastError: { code: 'network-error', step: 'container', meta: null } }));
    let now = T;
    const { p } = rig([{ id: 'untried', dueAt: at(-1) }, ...net], { now: () => now });
    const order = [];
    for (let i = 0; i < 6; i++) { const r = await p.pass(store); order.push(r.posted ?? r.skipped); now += 2000; }
    assert.deepEqual(order, ['net0', 'net1', 'net2', 'net3', 'net4', 'untried']);
  });
  test('still one per pass with the gap: the second pass right after a post waits', async () => {
    const { p } = rig([{ id: 'a', dueAt: at(-3) }, { id: 'b', dueAt: at(-2) }], { extra: {} });
    assert.deepEqual(await p.pass(store), { posted: 'a' });
    assert.deepEqual(await p.pass(store), { skipped: 'gap' });
  });
  test("Meta's 24 h limit still stops the pass: nothing created, the oldest job waits", async () => {
    const f = fakeFetch({ limit: [[200, { data: [{ quota_usage: 100, config: { quota_total: 100 } }] }]] });
    const { p } = rig([{ id: 'a', dueAt: at(-3) }], { fetchImpl: f });
    assert.deepEqual(await p.pass(store), { skipped: 'limit-reached' });
    assert.equal(p.queue.get('a').state, 'waiting');
    assert.ok(!f.calls.some((c) => c.step === 'container'));
  });
});

describe('D530 ProcessingFailedError: a cleaned-up copy once, then failed with Try again', () => {
  test('first failure: waits, counted; second try sends the copy; second failure: failed, plain words; the copy is deleted', async () => {
    let now = T;
    const made = [];
    const conformVideo = async ({ src, out }) => { made.push({ src, out }); mkdirSync(path.dirname(out), { recursive: true }); writeFileSync(out, Buffer.alloc(1000, 9)); return true; };
    const f = fakeFetch({ upload: [PROCESSING] });
    const { p, d, lines } = rig([{ id: 'clip-a', dueAt: at(-5) }], { fetchImpl: f, now: () => now, conformVideo });
    await p.pass(store);
    let j = p.queue.get('clip-a');
    assert.deepEqual([j.state, j.reason, j.mediaFails, j.attempts], ['waiting', 'media-processing-retry', 1, 1]);
    assert.equal(made.length, 0, 'the first try sends the file as it is');
    now = Date.parse(j.nextAt) + 1000;
    await p.pass(store);
    j = p.queue.get('clip-a');
    assert.equal(made.length, 1, 'the second try makes the cleaned-up copy');
    assert.equal(f.calls.filter((c) => c.step === 'upload').at(-1).size, 1000, 'the copy was uploaded, not the original');
    assert.deepEqual([j.state, j.reason, j.mediaFails], ['failed', 'media-processing-failed', MEDIA_FAILS_MAX]);
    assert.ok(!existsSync(made[0].out), 'the temp copy is deleted after the try');
    assert.match(igReasonText('media-processing-failed'), /could not process this video twice.*Press Try again/);
    assert.ok(lines.some((l) => /sending a cleaned-up copy/.test(l)));
    // Try again: waiting, due now, one more try with the copy; a failure is final again
    queueInstagramNow(d, 'clip-a', now);
    j = p.queue.get('clip-a');
    assert.deepEqual([j.state, j.mediaFails, j.attempts], ['waiting', MEDIA_FAILS_MAX - 1, 0]);
    const v = scheduleManagerView(d, { nowMs: now });
    assert.equal(v.rows.find((r) => r.key === 'ig:clip-a').state, 'waiting');
  });
  test('a failed row says so and offers Try again', async () => {
    const { p, d } = rig([{ id: 'clip-b', dueAt: at(-5), mediaFails: 1, attempts: 1, reason: 'media-processing-retry', nextAt: at(-1) }],
      { fetchImpl: fakeFetch({ upload: [PROCESSING] }), conformVideo: async () => false });
    await p.pass(store);
    assert.equal(p.queue.get('clip-b').state, 'failed');
    const row = scheduleManagerView(d, { nowMs: T }).rows.find((r) => r.key === 'ig:clip-b');
    assert.deepEqual([row.retryable, row.retryText], [true, 'Try again']);
    assert.match(row.reasonText, /Press Try again/);
  });
  test('a queue file from before D530 (lastError ProcessingFailedError, no count) counts as one failure: the copy goes, and posts', async () => {
    const made = [];
    const conformVideo = async ({ out }) => { made.push(out); mkdirSync(path.dirname(out), { recursive: true }); writeFileSync(out, Buffer.alloc(800, 1)); return true; };
    const old = { id: 'legacy', dueAt: at(-120), attempts: 1, reason: 'graph-error', nextAt: at(-110), lastError: { code: 'graph-error', step: 'upload', meta: { status: 400, type: 'ProcessingFailedError', message: 'Request processing failed', transient: false } } };
    assert.equal(mediaFailsOf(old), 1);
    const { p, d } = rig([old], { conformVideo });
    assert.deepEqual(await p.pass(store), { posted: 'legacy' });
    assert.equal(made.length, 1);
    assert.deepEqual(readdirSync(path.join(d, 'posting', IG_TMP_DIR)), [], 'nothing left in the temp folder');
  });
  test('the copy cannot be made: the original is sent, nothing breaks', async () => {
    const { p, lines } = rig([{ id: 'c', dueAt: at(-5), mediaFails: 1, reason: 'media-processing-retry' }], { conformVideo: async () => false });
    assert.deepEqual(await p.pass(store), { posted: 'c' });
    assert.ok(lines.some((l) => /could not be made; the video is sent as it is/.test(l)));
  });
  test('a leftover copy from a crash is removed at the first pass', async () => {
    const { p, d } = rig([]);
    mkdirSync(path.join(d, 'posting', IG_TMP_DIR), { recursive: true });
    writeFileSync(path.join(d, 'posting', IG_TMP_DIR, 'old.mp4'), 'x');
    await p.pass(store);
    assert.deepEqual(readdirSync(path.join(d, 'posting', IG_TMP_DIR)), []);
  });
  test("the copy follows Meta's Reels rules: one thread, AAC 128 kbps 48 kHz, no edit list, moov first, picture copied", async () => {
    const a = reelsCopyArgs('in.mp4', 'out.mp4');
    const pair = (k, v) => a.some((x, i) => x === k && a[i + 1] === v);
    assert.ok(pair('-threads', '1') && pair('-c:v', 'copy') && pair('-c:a', 'aac') && pair('-b:a', '128k') && pair('-ar', '48000') && pair('-ac', '2') && pair('-use_editlist', '0') && pair('-movflags', '+faststart'));
    assert.equal(a.at(-1), 'out.mp4');
    // conformForReels with a fake process: hidden window, true only when the copy is there
    const d = mkdtempSync(path.join(tmpdir(), 'ujw-ig530c-'));
    const out = path.join(d, 'x', 'copy.mp4');
    let seen = null;
    const spawnFn = (exe, args, o) => { seen = { exe, args, o }; const e = new EventEmitter(); e.kill = () => {}; setImmediate(() => { writeFileSync(out, 'copy'); e.emit('close', 0); }); return e; };
    assert.equal(await conformForReels({ src: 'in.mp4', out, ffmpeg: 'fake-exe', spawnFn }), true);
    assert.equal(seen.o.windowsHide, true);
    const spawnBad = () => { const e = new EventEmitter(); e.kill = () => {}; setImmediate(() => e.emit('close', 1)); return e; };
    assert.equal(await conformForReels({ src: 'in.mp4', out: path.join(d, 'y.mp4'), ffmpeg: 'fake-exe', spawnFn: spawnBad }), false);
  });
});

describe('D530 the real next try (never a past time)', () => {
  const G = 144 * 60e3;
  test('past-due jobs get times from now, the gap apart, the oldest first; a retry wait is kept', () => {
    const items = [{ id: 'b', state: 'waiting', dueAt: at(-2) }, { id: 'a', state: 'waiting', dueAt: at(-30) }, { id: 'c', state: 'waiting', dueAt: at(-1), nextAt: at(10) },
      { id: 'f', state: 'waiting', dueAt: at(48) }, { id: 'x', state: 'done', postedAt: at(-1) }];
    const m = igNextTries(items, { nowMs: T, gapMs: G, lastPostedAt: at(-1) });
    assert.equal(m.get('a').at, Date.parse(at(-1)) + G, 'the gap after the last post');
    assert.equal(m.get('b').at, m.get('a').at + G);
    assert.equal(m.get('c').at, Date.parse(at(10)), 'not before its retry wait');
    assert.equal(m.get('f').at, Date.parse(at(48)), 'a future job keeps its planned time');
    for (const v of m.values()) assert.ok(v.at >= T);
    assert.equal(m.has('x'), false);
  });
  test('a post being sent now: the next one is "after the current post"', () => {
    const m = igNextTries([{ id: 'p', state: 'posting', dueAt: at(-3) }, { id: 'n', state: 'waiting', dueAt: at(-2) }, { id: 'n2', state: 'waiting', dueAt: at(-1) }], { nowMs: T, gapMs: G });
    assert.equal(m.get('n').afterCurrent, true); assert.equal(m.get('n2').afterCurrent, false);
  });
  test("with pacing, no local day gets more than its seeded count", () => {
    const pc = pacingConfig({ ...loadIgConfig().pacing, timeZone: 'UTC' }, 7);
    const items = Array.from({ length: 40 }, (_, n) => ({ id: `j${n}`, state: 'waiting', dueAt: at(-50 + n) }));
    const m = igNextTries(items, { nowMs: T, gapMs: pc.minGapMinutes * 60e3, pc });
    const per = {};
    for (const v of m.values()) { const k = new Date(v.at).toISOString().slice(0, 10); per[k] = (per[k] ?? 0) + 1; }
    assert.equal(m.size, 40);
    for (const n of Object.values(per)) assert.ok(n <= pc.postsPerDayMax, JSON.stringify(per));
  });
  test('the schedule list and the posts list show the next try and sort by it; summary() is never past', async () => {
    const { p, d } = rig([{ id: 'late2', dueAt: at(-2) }, { id: 'late1', dueAt: at(-30) }, { id: 'soon', dueAt: at(30) }], { lastPostedAt: at(-0.5) });
    const v = scheduleManagerView(d, { nowMs: T });
    const ig = v.rows.filter((r) => r.platform === 'instagram').sort((x, y) => Date.parse(x.at) - Date.parse(y.at));
    assert.deepEqual(ig.map((r) => r.id), ['late1', 'late2', 'soon']);
    for (const r of ig) assert.ok(Date.parse(r.at) >= T, `${r.id} shows ${r.at}`);
    assert.equal(ig[0].stateText, 'Next try');
    assert.match(ig[0].reasonText, /^Behind the plan: it goes out in its turn, the oldest first/);
    assert.equal(ig[2].stateText, 'Waiting to post', 'a job on plan keeps its words');
    const s = readInstagramStates(d, { nowMs: T });
    assert.ok(Date.parse(s.late1.nextTryAt) >= T);
    assert.equal(s.late1.dueAt, at(-30));
    assert.ok(Date.parse(p.summary().nextAt) >= T);
  });
});
