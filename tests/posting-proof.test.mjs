// SPDX-License-Identifier: GPL-3.0-or-later
// D530 post proof and posting plan (user 2026-12-13: "check if posts has went through and what else is left to post and
// also let user know how far ahead the posting is scheduled for"). Fake checks and a fake Graph fetch only: no request
// leaves this process, nothing is posted.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { InstagramError } from '../services/posting/instagram.mjs';
import { CONFIRM_DAYS, PROOF_FILE, checkInstagramMedia, instagramVerdict, proofDue, proofPass, proofText, readProof, retryMissing, youtubeVerdict } from '../services/posting/post-proof.mjs';
import { postingPlan, whenWords } from '../services/posting/posting-plan.mjs';
import { scheduleManagerView } from '../services/posting/schedule-manager.mjs';
import { createInstagramQueue, IG_QUEUE_NAME } from '../services/posting/instagram-queue.mjs';
import { QUEUE_NAME, createUploadQueue } from '../services/posting/auto-chain.mjs';
import { writeTaskFile } from '../services/studio-ui/tasks.mjs';

const T = Date.parse('2026-12-13T21:40:00Z');
const at = (h) => new Date(T + h * 3600e3).toISOString();
const DAY = 24;
const root = () => mkdtempSync(path.join(tmpdir(), 'ujw-proof-'));
function seed(d, { yt = [], ig = [], lastPostedAt = null } = {}) {
  mkdirSync(path.join(d, 'posting'), { recursive: true });
  const igBase = { state: 'waiting', attempts: 0, nextAt: null, reason: null, containerId: null, mediaId: null, postedAt: null, enqueuedAt: at(-300), updatedAt: at(-300) };
  writeFileSync(path.join(d, 'posting', IG_QUEUE_NAME), JSON.stringify({ version: 1, lastPostedAt, items: Object.fromEntries(ig.map((i) => [i.id, { ...igBase, ...i }])) }));
  if (yt.length) {
    const q = createUploadQueue(path.join(d, 'posting', QUEUE_NAME), () => T);
    for (const i of yt) { q.add(i.id); q.patch(i.id, i); }
  }
}
const ytDone = (id, videoId, doneH, publishH = null) => ({ id, state: 'done', videoId, doneAt: at(doneH), ...(publishH === null ? {} : { sentPublishAt: at(publishH) }) });
const igDone = (id, mediaId, postedH) => ({ id, state: 'done', mediaId, postedAt: at(postedH) });

describe('D530 verdicts in plain words', () => {
  test('YouTube: processed public / private until its time / still processing / gone / rejected', () => {
    assert.deepEqual([youtubeVerdict({ found: true, uploadStatus: 'processed', privacyStatus: 'public' }).state, youtubeVerdict({ found: true, uploadStatus: 'processed', privacyStatus: 'public' }).why], ['confirmed', 'public on YouTube']);
    assert.equal(youtubeVerdict({ found: true, uploadStatus: 'processed', privacyStatus: 'private', publishAt: at(5) }).why, 'on YouTube, private until its time');
    assert.equal(youtubeVerdict({ found: true, uploadStatus: 'uploaded' }).state, 'pending');
    assert.equal(youtubeVerdict({ found: false }).state, 'missing');
    const r = youtubeVerdict({ found: true, uploadStatus: 'rejected', rejectionReason: 'duplicate' });
    assert.deepEqual([r.state, r.why], ['missing', 'YouTube rejected it (duplicate)']);
    assert.equal(proofText(r, 'youtube'), 'Not on YouTube: YouTube rejected it (duplicate)');
  });
  test('Instagram: found / error 100 or 404 = missing / sign-in refused = stop / network = unknown', () => {
    assert.equal(instagramVerdict({ found: true, permalink: 'https://www.instagram.com/reel/placeholder/' }).url, 'https://www.instagram.com/reel/placeholder/');
    assert.equal(instagramVerdict(new InstagramError('graph-error', 'x', { status: 400, metaCode: 100 })).state, 'missing');
    assert.equal(instagramVerdict(new InstagramError('graph-error', 'x', { status: 404, metaCode: null })).state, 'missing');
    assert.equal(instagramVerdict(new InstagramError('reauth-needed', 'x', {})).state, 'stop');
    assert.equal(instagramVerdict(new InstagramError('network-error', 'x')).state, 'unknown');
    assert.match(proofText(instagramVerdict(new InstagramError('graph-error', 'x', { metaCode: 100 })), 'instagram'), /^Not on Instagram: Instagram has no post with this id/);
  });
  test('checkInstagramMedia asks only GET /<id> with read fields (fake fetch)', async () => {
    const seen = [];
    const fetchImpl = async (url, init) => { seen.push({ url: new URL(url), method: init.method }); return new Response(JSON.stringify({ id: '1800000000001', permalink: 'https://www.instagram.com/reel/placeholder/' }), { status: 200 }); };
    const r = await checkInstagramMedia({ fetchImpl, endpoints: { graph: 'http://127.0.0.1:9' }, cfg: { graphVersion: 'v24.0' }, token: 'placeholder-token', mediaId: '1800000000001' }); // lint-allow: secret (a fake test token, not a credential)
    assert.equal(r.found, true);
    assert.equal(seen.length, 1); assert.equal(seen[0].method, 'GET');
    assert.match(seen[0].url.pathname, /\/1800000000001$/);
    assert.equal(seen[0].url.searchParams.get('fields'), 'id,permalink,media_product_type,timestamp');
  });
});

describe('D530 which posts are asked about, and when', () => {
  test('never checked first; too fresh and too old skipped; confirmed re-read daily only while young', () => {
    const yt = [ytDone('y-fresh', 'vidFresh01', -0.05), ytDone('y-new', 'vidNew0001', -5), ytDone('y-old', 'vidOld0001', -40 * DAY), ytDone('y-conf', 'vidConf001', -2 * DAY), ytDone('y-confold', 'vidConfOld', -10 * DAY)];
    const proof = { items: {
      'yt:y-conf': { ref: 'vidConf001', state: 'confirmed', checkedAt: at(-30) },
      'yt:y-confold': { ref: 'vidConfOld', state: 'confirmed', checkedAt: at(-30) },
    } };
    const due = proofDue({ ytItems: yt, proof, nowMs: T });
    assert.deepEqual(due.map((d) => d.id), ['y-new', 'y-conf']);
    const soon = proofDue({ ytItems: yt, proof: { items: { ...proof.items, 'yt:y-conf': { ref: 'vidConf001', state: 'confirmed', checkedAt: at(-2) } } }, nowMs: T });
    assert.deepEqual(soon.map((d) => d.id), ['y-new'], 'confirmed 2 h ago: not again yet');
    assert.ok(CONFIRM_DAYS < 10);
  });
});

describe('D530 proof pass', () => {
  test('saves answers, stops while live, a missing post needs a proven sign-in, one notice says what to do', async () => {
    const d = root();
    seed(d, { yt: [ytDone('y1', 'vidAAAA001', -5), ytDone('y2', 'vidAAAA002', -6)], ig: [igDone('i1', '1800000000001', -3), igDone('i2', '1800000000002', -4), { id: 'i3', state: 'failed', reason: 'media-processing-failed', dueAt: at(-50) }] });
    const yq = createUploadQueue(path.join(d, 'posting', QUEUE_NAME), () => T);
    const iq = createInstagramQueue(path.join(d, 'posting', IG_QUEUE_NAME));
    const ytAnswers = { vidAAAA001: { found: true, uploadStatus: 'processed', privacyStatus: 'public' }, vidAAAA002: { found: false } };
    const tasks = [];
    const run = (over = {}) => proofPass({ dataDir: d, ytItems: yq.items(), igItems: iq.items(), ytCheck: async (c) => ytAnswers[c.ref], igCheck: async (id) => {
      if (id === '1800000000002') throw new InstagramError('graph-error', 'gone', { status: 400, metaCode: 100 });
      return { found: true, permalink: null };
    }, nowMs: T, writeTask: (t) => { tasks.push(t); writeTaskFile(d, t); }, ...over });
    // live: nothing asked
    let asked = 0;
    const live = await proofPass({ dataDir: d, ytItems: yq.items(), igItems: iq.items(), ytCheck: async () => { asked++; return null; }, blocked: async () => 'output-live', nowMs: T });
    assert.deepEqual([live.checked, live.stopped, asked], [0, 'live', 0]);
    const r = await run();
    const p = readProof(d);
    // YouTube: the confirmed one is read first only by order; y2 (older) is asked first and has no proven sibling yet
    assert.equal(p.items['yt:y1'].state, 'confirmed');
    assert.ok(['unknown', 'missing'].includes(p.items['yt:y2'].state));
    assert.equal(p.items['ig:i1'].state, 'confirmed');
    assert.equal(r.checked, 4);
    assert.ok(tasks.some((t) => t.title === '1 post failed' && /More > Scheduled posts/.test(t.note) && t.state === 'failed'), 'the failed Reel is announced once');
    // an hour later the unproven ones are asked again; now a sibling is confirmed, so "not there" counts
    const r2 = await proofPass({ dataDir: d, ytItems: yq.items(), igItems: iq.items(), ytCheck: async (c) => ytAnswers[c.ref], igCheck: async (id) => {
      if (id === '1800000000002') throw new InstagramError('graph-error', 'gone', { status: 400, metaCode: 100 });
      return { found: true };
    }, nowMs: T + 3600e3 + 1000, writeTask: (t) => tasks.push(t) });
    const p2 = readProof(d);
    assert.equal(p2.items['yt:y2'].state, 'missing');
    assert.equal(p2.items['ig:i2'].state, 'missing');
    assert.equal(r2.newMissing, 2);
    const notice = tasks.find((t) => /^Not on (YouTube and Instagram|Instagram and YouTube): 2 posts$/.test(t.title));
    assert.ok(notice, JSON.stringify(tasks.map((t) => t.title)));
    assert.match(notice.note, /press Retry/);
    assert.equal(tasks.filter((t) => /failed$/.test(t.title)).length, 1, 'a failure is announced only once');
    // the schedule list shows them as failed rows with why and Retry / Check again
    const rows = scheduleManagerView(d, { nowMs: T + 3600e3 }).rows;
    const igRow = rows.find((x) => x.key === 'proof:ig:i2'); const ytRow = rows.find((x) => x.key === 'proof:yt:y2');
    assert.deepEqual([igRow.state, igRow.stateText, igRow.retryable, igRow.retryText], ['failed', 'Not on Instagram', true, 'Retry']);
    assert.match(igRow.reasonText, /^Not on Instagram: Instagram has no post with this id/);
    assert.deepEqual([ytRow.stateText, ytRow.retryText], ['Not on YouTube', 'Check again']);
    // Retry: the Reel waits again (old media id kept); YouTube: asked again at the next check
    assert.deepEqual(retryMissing(d, 'ig:i2', { nowMs: T + 7200e3, igQueue: iq, ytQueue: yq }), { ok: true, action: 'reposting' });
    const j = iq.get('i2');
    assert.deepEqual([j.state, j.mediaId, j.repostOf], ['waiting', null, '1800000000002']);
    assert.deepEqual(retryMissing(d, 'ig:i2', { nowMs: T, igQueue: iq, ytQueue: yq }), { error: 'not-missing' }, 'only once, only a missing post');
    assert.deepEqual(retryMissing(d, 'ig:i1', { nowMs: T, igQueue: iq, ytQueue: yq }), { error: 'not-missing' }, 'a confirmed post is never posted again');
    assert.deepEqual(retryMissing(d, 'yt:y2', { nowMs: T, igQueue: iq, ytQueue: yq }), { ok: true, action: 'recheck' });
    assert.equal(proofDue({ ytItems: yq.items(), proof: readProof(d), nowMs: T + 7200e3 }).some((x) => x.key === 'yt:y2'), true);
    assert.deepEqual(retryMissing(d, '../x', { igQueue: iq, ytQueue: yq }), { error: 'bad-params' });
    assert.ok(JSON.parse(readFileSync(path.join(d, PROOF_FILE), 'utf8')).items);
  });
  test('no sign-in or no quota (check answers null): nothing saved for YouTube, asked later', async () => {
    const d = root();
    seed(d, { yt: [ytDone('y1', 'vidBBBB001', -5)] });
    const yq = createUploadQueue(path.join(d, 'posting', QUEUE_NAME), () => T);
    const r = await proofPass({ dataDir: d, ytItems: yq.items(), ytCheck: async () => null, nowMs: T });
    assert.equal(r.checked, 0);
    assert.equal(readProof(d).items['yt:y1'], undefined);
  });
  test('Instagram sign-in refused: the pass stops asking Instagram and says why in the log', async () => {
    const d = root();
    seed(d, { ig: [igDone('i1', '1800000000001', -3), igDone('i2', '1800000000002', -4)] });
    const iq = createInstagramQueue(path.join(d, 'posting', IG_QUEUE_NAME));
    let n = 0; const lines = [];
    const r = await proofPass({ dataDir: d, igItems: iq.items(), igCheck: async () => { n++; throw new InstagramError('reauth-needed', 'x', {}); }, nowMs: T, log: (l) => lines.push(l) });
    assert.deepEqual([r.stopped, n], ['reauth-needed', 1]);
    assert.ok(lines.some((l) => /connect Instagram again/.test(l)));
  });
});

describe('D530 posting plan', () => {
  test('per platform: posted and confirmed today and this week, waiting, failed with reason, scheduled up to, next, runs out', () => {
    const d = root();
    seed(d, {
      yt: [ytDone('y1', 'vidCCCC001', -30, -1), ytDone('y2', 'vidCCCC002', -30, 50), ytDone('y3', 'vidCCCC003', -30, 26), { id: 'y4', state: 'failed', reason: 'upload-failed' }],
      ig: [igDone('i1', '1800000000001', -1), igDone('i2', '1800000000002', -30), { id: 'w1', dueAt: at(-10) }, { id: 'w2', dueAt: at(-5) }, { id: 'w3', dueAt: at(70) },
        { id: 'f1', state: 'failed', reason: 'media-processing-failed', dueAt: at(-80) }],
      lastPostedAt: at(-1),
    });
    writeFileSync(path.join(d, PROOF_FILE), JSON.stringify({ version: 1, items: { 'ig:i1': { platform: 'instagram', ref: '1800000000001', state: 'confirmed', checkedAt: at(-0.5) } }, announced: {} }));
    const plan = postingPlan(d, { nowMs: T, timeZone: 'UTC' });
    const yt = plan.platforms.find((p) => p.platform === 'youtube'); const ig = plan.platforms.find((p) => p.platform === 'instagram');
    assert.deepEqual([yt.postedToday, yt.waiting, yt.failed], [1, 2, 1]);
    assert.equal(yt.until, at(50));
    assert.equal(yt.untilText, 'Scheduled up to: Tue 15 Dec (3 days ahead)');
    assert.equal(yt.nextText, 'Next post: tomorrow 23:40');
    assert.deepEqual([ig.postedToday, ig.confirmedToday, ig.postedWeek, ig.confirmedWeek, ig.waiting, ig.failed], [1, 1, 2, 1, 3, 1]);
    assert.match(ig.failedText, /could not process this video twice/);
    assert.ok(Date.parse(ig.nextAt) >= T, 'the next Reel is never in the past');
    assert.equal(ig.until, at(70), 'the last waiting Reel keeps its future time');
    assert.match(ig.runsOutText, /^Runs out on \w{3} \d{1,2} \w{3} at the current pace \(0\.3 a day\)$/);
    assert.equal(plan.stripText, 'Posts planned until Wed 16 Dec · 2 failed');
  });
  test('nothing at all: an empty plan and no strip line; whenWords says today / tomorrow', () => {
    const d = root();
    assert.deepEqual(postingPlan(d, { nowMs: T }).platforms, []);
    assert.equal(postingPlan(d, { nowMs: T }).stripText, '');
    assert.equal(whenWords(T + 3600e3, T, 'UTC'), 'today 22:40');
    assert.equal(whenWords(T + 12 * 3600e3, T, 'UTC'), 'tomorrow 09:40');
  });
});
