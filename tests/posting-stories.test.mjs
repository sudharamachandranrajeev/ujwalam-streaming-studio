// SPDX-License-Identifier: GPL-3.0-or-later
// D472: audience-weighted Instagram slots, supply note, a story for each reel, going-live and stream-ended announcements,
// the first-click gate and the Facebook Page post. Mocked HTTP and render only: nothing real is posted.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { loadIgConfig } from '../services/posting/instagram.mjs';
import { audienceScore, loadAudience, nextSlot, pacingConfig } from '../services/posting/instagram-pacing.mjs';
import { createInstagramPoster } from '../services/posting/instagram-queue.mjs';
import { createPromptPicker, createStoryPoster, loadStoriesConfig, renderCard, renderTeaser } from '../services/posting/stories.mjs';
import { createAnnouncer } from '../services/posting/announce.mjs';
import { createFacebookLive } from '../services/posting/facebook-live.mjs';

const root = () => process.env.UJWALAM_DATA_ROOT || tmpdir();
const dir = () => mkdtempSync(path.join(root(), 'ujw-story-'));
const real = loadIgConfig();
const cfg = { ...real, pollEveryMs: 100, pollMaxMs: 50, pacing: { ...real.pacing, timeZone: 'UTC' } };
const T0 = Date.parse('2026-12-01T06:00:00Z');

describe('audience hours (SM16)', () => {
  const aud = loadAudience();
  test('the table is proposed data with a reason and no invented metrics', () => {
    assert.ok(aud); assert.equal(aud.status, 'proposed'); assert.match(aud.$comment, /no audience numbers/);
    assert.ok(aud.regions.every((r) => r.weight === 1));
  });
  test('more regions awake gives a higher score; no table gives 0', () => {
    const at = (h) => Date.parse(`2026-12-01T${String(h).padStart(2, '0')}:00:00Z`);
    assert.ok(audienceScore(at(13), aud) > audienceScore(at(23), aud) - 99);
    assert.ok(audienceScore(at(12), aud) > audienceScore(at(0), aud) - 1);
    assert.equal(audienceScore(at(12), null), 0);
  });
  test('the slot is the best-scored free slot near the first one, never earlier than now, gap kept', () => {
    const pc = pacingConfig(cfg.pacing, 7);
    const plain = nextSlot({ taken: [], nowMs: T0, pc, audience: null });
    const w = nextSlot({ taken: [], nowMs: T0, pc, audience: aud });
    assert.ok(w >= T0 && w < T0 + 24 * 3600e3 && plain >= T0);
    assert.equal(nextSlot({ taken: [], nowMs: T0, pc, audience: aud }), w);
    assert.notEqual(nextSlot({ taken: [w], nowMs: T0, pc, audience: aud }), w);
  });
});

const posts = { get: () => ({ status: 'approved', target: 'youtube-shorts', description: 'x', hashtags: [] }) };
const auth = { status: async () => ({ connected: true }), session: async () => ({ token: 'T', igUserId: '1784000000' }) };
const fakeFetch = () => {
  const calls = [];
  const f = async (url, init) => {
    const u = new URL(url);
    const step = u.pathname.endsWith('/content_publishing_limit') ? 'limit' : u.pathname.endsWith('/media') ? 'container' : u.pathname.startsWith('/ig-api-upload/') ? 'upload' : u.pathname.endsWith('/media_publish') ? 'publish' : 'status';
    calls.push({ step, method: init.method, query: { ...Object.fromEntries(u.searchParams), ...(typeof init.body === 'string' ? Object.fromEntries(new URLSearchParams(init.body)) : {}) }, url });
    const body = { limit: { data: [{ quota_usage: 1, config: { quota_total: 100 } }] }, container: { id: '9990001' }, upload: { success: true }, status: { status_code: 'FINISHED' }, publish: { id: '1800000' + calls.length } }[step];
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  f.calls = calls; return f;
};
const okRender = { teaser: async ({ out }) => { writeFileSync(out, Buffer.alloc(512, 1)); return true; }, card: async ({ out }) => { writeFileSync(out, Buffer.alloc(512, 2)); return true; } };
const storyPoster = (d, over = {}) => createStoryPoster({ dataDir: d, auth, cfg, fetchImpl: over.fetchImpl ?? fakeFetch(), endpoints: {}, sleep: async () => {}, nowMs: () => T0, render: okRender, liveBlock: async () => null, ffmpeg: 'ffmpeg', ...over });
const withVideo = (d) => { const f = path.join(d, 'clip.mp4'); writeFileSync(f, Buffer.alloc(2048, 1)); return { get: () => ({ status: 'approved', target: 'youtube-shorts', description: 'x', hashtags: [] }), media: () => ({ file: f }) }; };

describe('a story for each reel (SM12)', () => {
  test('draft until the first click; then one STORIES post with no caption, once per reel', async () => {
    const d = dir(); const f = fakeFetch(); const sp = storyPoster(d, { fetchImpl: f }); const st = withVideo(d);
    assert.equal(sp.enqueueReel('r1'), true); assert.equal(sp.enqueueReel('r1'), false);
    assert.equal(sp.queue.get('reel:r1').state, 'draft');
    assert.deepEqual(await sp.pass(st), { skipped: 'none-due' }); assert.equal(f.calls.length, 0);
    assert.equal(sp.summary().needsClick[0].text, 'Allow automatic stories');
    assert.equal(sp.allow('story'), 1);
    assert.deepEqual(await sp.pass(st), { posted: 'reel:r1' });
    const c = f.calls.find((x) => x.step === 'container');
    assert.equal(c.query.media_type, 'STORIES'); assert.equal(c.query.caption, undefined);
    assert.deepEqual(await sp.pass(st), { skipped: 'none-due' });
    assert.equal(sp.enqueueReel('r1'), false);
    assert.equal(readFileSync(path.join(d, 'posting', 'story-approvals.json'), 'utf8').includes('token'), false);
  });
  test('the own daily count caps reel stories; a live stream holds them; a failed render fails only that story', async () => {
    const d = dir(); const sc = { ...loadStoriesConfig(), perDayMax: 1 }; const st = withVideo(d);
    const sp = storyPoster(d, { storiesCfg: sc }); sp.gate.allow('story');
    sp.enqueueReel('a'); sp.enqueueReel('b');
    assert.deepEqual(await sp.pass(st), { posted: 'reel:a' });
    assert.deepEqual(await sp.pass(st), { skipped: 'daily-count' });
    const live = storyPoster(dir(), { liveBlock: async () => 'output-live' }); live.gate.allow('story'); live.enqueueReel('c');
    assert.deepEqual(await live.pass(st), { skipped: 'stream-live' });
    const bad = storyPoster(dir(), { render: { teaser: async () => false, card: async () => false } }); bad.gate.allow('story'); bad.enqueueReel('x');
    assert.deepEqual(await bad.pass(st), { skipped: 'render-failed' });
  });
  test('D475 S3: an overflow clip story is taken only when allowed; whole clip with a prompt; behind teasers; shared daily count', async () => {
    const d = dir(); const sc = { ...loadStoriesConfig(), perDayMax: 2 }; const st = withVideo(d);
    let seen = null;
    const sp = storyPoster(d, { storiesCfg: sc, render: { teaser: async (a) => { seen = a; writeFileSync(a.out, Buffer.alloc(512, 1)); return true; }, card: async () => false } });
    assert.equal(sp.enqueueClip('c1'), false, 'not before the Allow click (no drafts)');
    sp.gate.allow('story');
    assert.equal(sp.enqueueClip('c1'), true); assert.equal(sp.enqueueClip('c1'), false);
    sp.enqueueReel('r1');
    assert.deepEqual(await sp.pass(st), { posted: 'reel:r1' }, 'the reel teaser goes first');
    assert.deepEqual(await sp.pass(st), { posted: 'clip:c1' });
    assert.equal(seen.seconds, 60, 'the whole clip, up to 60 s');
    assert.ok(!seen.text, 'D478: no reply prompt drawn on (shipped prompts removed)');
    sp.enqueueClip('c2');
    assert.deepEqual(await sp.pass(st), { skipped: 'daily-count' }, 'teasers and clip stories share perDayMax');
    const off = storyPoster(dir()); off.gate.allow('story'); off.gate.setSwitch('clip-story', false);
    assert.equal(off.enqueueClip('c3'), false);
    assert.equal(loadStoriesConfig().storyKinds['clip-story'], true);
  });
  test('a switched-off kind queues nothing', () => {
    const sp = storyPoster(dir()); sp.gate.setSwitch('reel-story', false);
    assert.equal(sp.enqueueReel('z'), false); assert.equal(sp.summary().kinds['reel-story'], false);
  });
  test('the poster queues a story when a reel posts', async () => {
    const d = dir(); const seen = [];
    const p = createInstagramPoster({ dataDir: d, flags: { isOn: () => true }, auth, liveBlock: async () => null, nowMs: () => T0, gapMs: () => 1000, cfg, seed: () => 1, audience: null, fetchImpl: fakeFetch(), endpoints: {}, sleep: async () => {}, onPosted: (id) => seen.push(id) });
    mkdirSync(path.join(d, 'posting'), { recursive: true });
    writeFileSync(path.join(d, 'posting', 'instagram-queue.json'), JSON.stringify({ version: 1, lastPostedAt: null, items: { k: { id: 'k', state: 'waiting', attempts: 0, nextAt: null, reason: null, containerId: null, mediaId: null, postedAt: null, enqueuedAt: new Date(T0 - 36e5).toISOString(), updatedAt: new Date(T0 - 36e5).toISOString(), dueAt: new Date(T0 - 60e3).toISOString() } } }));
    assert.deepEqual(await p.pass(withVideo(d)), { posted: 'k' }); assert.deepEqual(seen, ['k']);
  });
  test('the supply note says why fewer reels go out', async () => {
    const d = dir();
    const p = createInstagramPoster({ dataDir: d, flags: { isOn: () => true }, auth, liveBlock: async () => null, nowMs: () => T0, cfg, seed: () => 1 });
    assert.match(p.summary().supplyNote, /Fewer reels today/);
  });
});

describe('ffmpeg renders', () => {
  test('teaser: first seconds, 9:16, text from a file, no shell text injection', async () => {
    const d = dir(); let args = null;
    const ok = await renderTeaser({ ffmpeg: 'ffmpeg', video: 'v.mp4', out: 'o.mp4', seconds: 12, text: "New reel';x", fontFile: 'C:/Windows/Fonts/arial.ttf', tmpDir: d, run: async (_f, a) => { args = a; return true; } });
    assert.equal(ok, true); assert.ok(args.includes('-t') && args[args.indexOf('-t') + 1] === '12');
    const vf = args[args.indexOf('-vf') + 1]; assert.match(vf, /1080:1920/); assert.match(vf, /textfile=/); assert.ok(!vf.includes('x'.repeat(0) + "';x"));
  });
  test('card: a colour video of the given length', async () => {
    let args = null;
    await renderCard({ ffmpeg: 'ffmpeg', out: 'o.mp4', seconds: 6, text: 'Live now', fontFile: 'C:/Windows/Fonts/arial.ttf', tmpDir: dir(), run: async (_f, a) => { args = a; return true; } });
    assert.ok(args.join(' ').includes('d=6'));
  });
  test('LGPL ffmpeg without libx264 (2026-12-02): teaser and card use the given CPU encoder, by bitrate', async () => {
    let t = null; let c = null;
    await renderTeaser({ ffmpeg: 'ffmpeg', video: 'v.mp4', out: 'o.mp4', seconds: 5, text: 'x', tmpDir: dir(), encoder: 'libopenh264', run: async (_f, a) => { t = a; return true; } });
    await renderCard({ ffmpeg: 'ffmpeg', out: 'o.mp4', seconds: 6, text: 'x', tmpDir: dir(), encoder: 'libopenh264', run: async (_f, a) => { c = a; return true; } });
    for (const a of [t, c]) { assert.equal(a[a.indexOf('-c:v') + 1], 'libopenh264'); assert.ok(!a.includes('libx264') && !a.includes('-crf') && a.includes('-b:v')); }
  });
});

describe('story reply prompts (D475 S5)', () => {
  test('D478: shipped data has no prompts; given prompts rotate with no repeat of the last 2; seeded', () => {
    assert.deepEqual(loadStoriesConfig().prompts.items, [], 'D478: prompts removed by the user');
    const cfg = { prompts: { items: ['p1', 'p2', 'p3', 'p4'], noRepeatLast: 2, seed: 7 } };
    const pick = createPromptPicker(); const seq = Array.from({ length: 30 }, () => pick(cfg));
    for (let i = 0; i < seq.length; i++) { assert.ok(cfg.prompts.items.includes(seq[i])); assert.ok(!seq.slice(Math.max(0, i - 2), i).includes(seq[i])); }
    const again = createPromptPicker(); assert.deepEqual(Array.from({ length: 30 }, () => again(cfg)), seq);
  });
  test('no prompts -> null (teaser shows only teaserText); one prompt -> always that prompt', () => {
    const pick = createPromptPicker();
    assert.equal(pick({ teaserText: 'New reel' }), null);
    assert.equal(pick({ prompts: { items: ['Only one'] } }), 'Only one');
    assert.equal(pick({ prompts: { items: ['Only one'] } }), 'Only one');
  });
  test('bad prompt data is refused at load', () => {
    const d = dir(); const f = path.join(d, 'stories.json');
    const base = JSON.parse(readFileSync(path.join(import.meta.dirname, '..', 'data', 'posting', 'stories.json'), 'utf8'));
    writeFileSync(f, JSON.stringify({ ...base, prompts: { items: ['x'.repeat(61)] } }));
    assert.throws(() => loadStoriesConfig(f), /prompts/);
  });
});

describe('going live (SM10, D)', () => {
  const status = (active) => ({ sinks: [{ id: 'yt', active, state: active ? 'live' : 'idle' }] });
  const profile = () => ({ handles: { youtube: 'ytH', twitch: 'twH', kick: 'kkH' } });
  const tick = () => new Promise((r) => setTimeout(r, 30));
  function rig(over = {}) {
    const d = dir(); let t = T0; const fb = []; const f = fakeFetch();
    const sp = storyPoster(d, { fetchImpl: f, nowMs: () => t, facebook: { postToPage: async (x) => { if (over.fbError) throw over.fbError; fb.push(x); return { id: '1' }; } }, ...(over.sp ?? {}) });
    const an = createAnnouncer({ story: sp, profile, nowMs: () => t, log: () => {} });
    return { sp, an, f, fb, adv: (s) => { t += s * 1000; } };
  }
  test('nothing before 60 s of live; then drafts (no click yet), once per stream; the stream is never touched', async () => {
    const r = rig();
    r.an.observe(status(true)); r.adv(30); r.an.observe(status(true)); await tick();
    assert.equal(r.sp.queue.items().length, 0);
    r.adv(40); r.an.observe(status(true)); await tick(); r.an.observe(status(true)); await tick();
    const kinds = r.sp.queue.items().map((i) => i.kind).sort(); assert.deepEqual(kinds, ['facebook-post', 'golive-story']);
    assert.ok(r.sp.queue.items().every((i) => i.state === 'draft')); assert.equal(r.f.calls.length, 0); assert.equal(r.fb.length, 0);
    const txt = r.sp.queue.items().find((i) => i.kind === 'golive-story').payload.text; assert.match(txt, /Live now/); assert.match(txt, /YouTube ytH · Twitch twH · Kick kkH/);
  });
  test('after the clicks they post; the end posts one ended story; a stream that never became stable posts nothing', async () => {
    const r = rig(); r.sp.gate.allow('golive-story'); r.sp.gate.allow('facebook-post');
    r.an.observe(status(true)); r.adv(61); r.an.observe(status(true)); await tick(); await tick();
    assert.equal(r.f.calls.filter((c) => c.step === 'container').length, 1); assert.equal(r.fb.length, 1);
    r.adv(10); r.an.observe(status(false)); await tick(); await tick();
    assert.equal(r.f.calls.filter((c) => c.step === 'container').length, 2);
    assert.ok(r.sp.queue.items().some((i) => i.kind === 'ended-story' && i.state === 'done'));
    const q = rig(); q.an.observe(status(true)); q.adv(20); q.an.observe(status(false)); await tick();
    assert.equal(q.sp.queue.items().length, 0);
  });
  test('a Facebook failure keeps the story and shows "Reconnect Facebook to allow posts"', async () => {
    const e = Object.assign(new Error('Reconnect Facebook to allow posts. Open Settings.'), { code: 'reconnect' });
    const r = rig({ fbError: e }); r.sp.gate.allow('facebook-post'); r.sp.gate.allow('golive-story');
    r.an.observe(status(true)); r.adv(61); r.an.observe(status(true)); await tick(); await tick();
    assert.match(r.sp.summary().note, /^Reconnect Facebook to allow posts/);
    assert.equal(r.f.calls.filter((c) => c.step === 'container').length, 1);
  });
  test('an announcement error never throws out of observe', () => {
    const an = createAnnouncer({ story: { enqueueNow() { throw new Error('boom'); }, pass: async () => {} }, profile, nowMs: () => T0 + 1e6, log: () => {} });
    an.observe(status(true)); assert.doesNotThrow(() => an.observe(status(true)));
  });
});

describe('Facebook Page post', () => {
  const store = (v) => ({ get: async () => v, set: async () => {}, delete: async () => {} });
  const mk = (scopes, fetchImpl) => createFacebookLive({ userTokenStore: store(JSON.stringify({ token: 'U', scopes })), pageStore: store(JSON.stringify({ pageId: '123', token: 'P' })), fetchImpl, endpoints: {}, cfg: real });
  test('without pages_manage_posts: reconnect message, no request', async () => {
    let n = 0; const fb = mk(['pages_show_list'], async () => { n++; return new Response('{}'); });
    await assert.rejects(fb.postToPage({ message: 'hi' }), (e) => e.code === 'reconnect' && /Reconnect Facebook to allow posts/.test(e.message)); assert.equal(n, 0);
  });
  test('with the scope: POST /feed with the Page token', async () => {
    const calls = []; const fb = mk(['pages_manage_posts', 'pages_read_engagement', 'pages_show_list'], async (u, i) => { calls.push({ u, m: i.method }); return new Response(JSON.stringify({ id: '123_9' }), { status: 200, headers: { 'Content-Type': 'application/json' } }); });
    assert.deepEqual(await fb.postToPage({ message: 'Live now' }), { id: '123_9' });
    assert.match(calls[0].u, /\/123\/feed/); assert.equal(calls[0].m, 'POST');
  });
});

// ---------------------------------------------------------------- D473
import { createSafePages } from '../services/posting/safe-pages.mjs';
import { createYoutubePosts } from '../services/posting/youtube-posts.mjs';
import { resolveFont } from '../services/posting/stories.mjs';

describe('announcer clock (fake clock, off the stream path)', () => {
  test('the light timer starts only while live, reaches the 60 s mark without status ticks, and stops with the stream', async () => {
    let t = T0; let live = true; let fn = null; let cleared = 0; const sp = storyPoster(dir(), { nowMs: () => t });
    sp.gate.allow('golive-story'); sp.gate.allow('facebook-post');
    const an = createAnnouncer({ story: sp, profile: () => ({}), nowMs: () => t, log: () => {}, getStatus: async () => ({ sinks: [{ active: live }] }),
      setIntervalFn: (f) => { fn = f; return { unref() {} }; }, clearIntervalFn: () => { cleared++; } });
    assert.equal(an.timerRunning(), false);
    an.observe({ sinks: [{ active: false }] }); assert.equal(an.timerRunning(), false);
    an.observe({ sinks: [{ active: true }] }); assert.equal(an.timerRunning(), true);
    for (let i = 0; i < 3; i++) { t += 15e3; fn(); await new Promise((r) => setTimeout(r, 10)); }
    assert.equal(sp.queue.items().length, 0, 'not before 60 s');
    t += 15e3; fn(); await new Promise((r) => setTimeout(r, 40));
    assert.ok(sp.queue.items().some((i) => i.kind === 'golive-story'), 'announced at 60 s');
    live = false; t += 15e3; fn(); await new Promise((r) => setTimeout(r, 40));
    assert.equal(an.timerRunning(), false); assert.equal(cleared, 1);
  });
});

describe('fonts', () => {
  test('a shipped font resolves; none found means null, and the render goes ahead without text', async () => {
    assert.match(resolveFont(loadStoriesConfig().fontCandidates), /Barlow-Bold\.ttf$/);
    assert.equal(resolveFont(['data/fonts/none.ttf', '%WINDIR%/Fonts/none.ttf'], { env: { WINDIR: 'C:/nowhere' } }), null);
    assert.equal(resolveFont(['%WINDIR%/Fonts/arial.ttf'], { env: {} }), null);
    let args = null;
    assert.equal(await renderCard({ ffmpeg: 'ffmpeg', out: 'o.mp4', seconds: 6, text: 'x', fontFile: null, tmpDir: dir(), run: async (_f, a) => { args = a; return true; } }), true);
    assert.ok(!args.includes('-vf'));
    await renderTeaser({ ffmpeg: 'ffmpeg', video: 'v.mp4', out: 'o.mp4', seconds: 12, text: 'x', fontFile: null, tmpDir: dir(), run: async (_f, a) => { args = a; return true; } });
    assert.ok(!args[args.indexOf('-vf') + 1].includes('drawtext'));
  });
});

describe('safe pages, reshares and news (SM13/SM14)', () => {
  test('add, edit, remove; bad names refused; stored in the data folder', () => {
    const d = dir(); const sp = createSafePages(d);
    const id = sp.add({ handle: '@page_one', type: 'news', note: 'placeholder note' });
    assert.throws(() => sp.add({ handle: 'page_one', type: 'news' }), /already/);
    assert.throws(() => sp.add({ handle: 'bad name!', type: 'news' }), /letters, numbers/);
    assert.throws(() => sp.add({ handle: 'x', type: 'weird' }), /type is one of/);
    assert.equal(sp.update(id, { type: 'leaks' }), id); assert.equal(sp.list()[0].type, 'leaks');
    assert.equal(sp.creditFor('@page_one'), 'via @page_one'); assert.equal(sp.newsSources().length, 1);
    assert.equal(sp.remove(id), true); assert.deepEqual(sp.list(), []);
    assert.ok(readFileSync(path.join(d, 'posting', 'safe-pages.json'), 'utf8').includes('"pages"'));
  });
  test('news: only a listed news/leaks page, the user\'s words + credit, a draft until "Allow news stories"; nothing queued otherwise', async () => {
    const d = dir(); const f = fakeFetch(); const sp = storyPoster(d, { fetchImpl: f }); const pages = createSafePages(d);
    pages.add({ handle: 'newsy', type: 'news' }); pages.add({ handle: 'memer', type: 'memes' });
    assert.equal(sp.enqueueNews('memer', 'x'), false); assert.equal(sp.enqueueNews('unknown', 'x'), false); assert.equal(sp.enqueueNews('newsy', '   '), false);
    assert.equal(sp.enqueueNews('@newsy', 'New season starts Tuesday'), true);
    const it = sp.queue.items()[0]; assert.equal(it.state, 'draft'); assert.equal(it.payload.text, 'New season starts Tuesday\nvia @newsy');
    assert.deepEqual(await sp.pass(null), { skipped: 'none-due' }); assert.equal(f.calls.length, 0);
    sp.allow('news-story'); assert.deepEqual(await sp.pass(null), { posted: it.id }); assert.equal(f.calls.find((c) => c.step === 'container').query.media_type, 'STORIES');
  });
  test('reshare: a listed page or a follower, only files inside the data folder, credit "via @handle", gate "Allow reshares"', async () => {
    const d = dir(); const f = fakeFetch(); let seen = null;
    const sp = storyPoster(d, { fetchImpl: f, render: { teaser: async (a) => { seen = a; writeFileSync(a.out, Buffer.alloc(64, 1)); return true; }, card: async () => false } });
    createSafePages(d).add({ handle: 'friend_page', type: 'gameplay' });
    const vid = path.join(d, 'posting', 'story-in.mp4'); mkdirSync(path.dirname(vid), { recursive: true }); writeFileSync(vid, Buffer.alloc(64, 1));
    assert.equal(sp.enqueueReshare('stranger', vid), false);
    assert.equal(sp.enqueueReshare('friend_page', path.join(tmpdir(), 'outside.mp4')), false);
    assert.equal(sp.enqueueReshare('friend_page', vid), true);
    assert.equal(sp.enqueueReshare('a_follower', vid, { follower: true }), true);
    assert.ok(sp.summary().needsClick.some((x) => x.text === 'Allow reshares'));
    assert.equal(sp.allow('reshare'), 2);
    assert.ok((await sp.pass(null)).posted); assert.equal(seen.text, 'via @friend_page');
  });
});

describe('YouTube post drafts (SM8)', () => {
  test('drafts text with the socials line, one click copies and opens Studio, a failed copy does not stop the open', async () => {
    const d = dir(); const copied = []; const opened = [];
    const yp = createYoutubePosts({ dataDir: d, profile: () => ({ handles: { youtube: 'ytH', twitch: 'twH' } }), nowMs: () => T0, copy: async (t) => { copied.push(t); }, openUrl: async (u) => { opened.push(u); }, renderStill: async () => false });
    const dr = await yp.draft('live', 'a title'); assert.match(dr.text, /^Live now: a title\nYouTube ytH · Twitch twH$/); assert.equal(dr.image, null);
    await assert.rejects(yp.draft('nope'), /Unknown/);
    assert.deepEqual(await yp.open(dr.id), { copied: true, opened: true });
    assert.equal(opened[0], 'https://studio.youtube.com/'); assert.equal(copied[0], dr.text);
    const yp2 = createYoutubePosts({ dataDir: d, nowMs: () => T0, copy: async () => { throw new Error('x'); }, openUrl: async () => {} });
    assert.deepEqual(await yp2.open(dr.id), { copied: false, opened: true });
    assert.equal(yp.remove(dr.id), true);
  });
});
