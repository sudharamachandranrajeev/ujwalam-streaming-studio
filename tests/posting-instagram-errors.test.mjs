// SPDX-License-Identifier: GPL-3.0-or-later
// R1 phase 6 (2026-11-29): Instagram Reel errors. Meta's own reason is kept (code, subcode, type, message, fbtrace_id)
// with no token or URL, errors are classed (retryable / permanent / needs the user) and only retryable ones are tried
// again. Graph answers are recorded shapes (Graph API error object, rupload debug_info), served by a fake fetch: no
// request ever leaves this process.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { classifyGraphError, cleanMetaText, loadIgConfig, metaError, metaErrorText, publishReel } from '../services/posting/instagram.mjs';
import { createInstagramPoster } from '../services/posting/instagram-queue.mjs';

const cfg = { ...loadIgConfig(), pollEveryMs: 100, pollMaxMs: 5000 };
const TOKEN = 'EAAplaceholderTOKENvalue0123456789abcdef'; // lint-allow: secret (a fake test token, not a credential: proves it never reaches a log)
const auth = { status: async () => ({ connected: true }), session: async () => ({ token: TOKEN, igUserId: '1784000000' }) };
const video = () => { const d = mkdtempSync(path.join(tmpdir(), 'ujw-igerr-')); const f = path.join(d, 'clip.mp4'); writeFileSync(f, Buffer.alloc(2048, 1)); return f; };
const graphErr = (over) => ({ error: { message: 'An unknown error occurred', type: 'OAuthException', code: 1, fbtrace_id: 'AbCdEf123_x', ...over } });

/** Fake fetch: answers by step (limit, container, upload, status, publish). Each handler is an array (consumed in order,
 *  the last one repeats) of [httpStatus, json]. */
function fakeFetch(script = {}) {
  const calls = [];
  const def = {
    limit: [[200, { data: [{ quota_usage: 1, config: { quota_total: 100 } }] }]],
    container: [[200, { id: '9990001' }]],
    upload: [[200, { success: true }]],
    status: [[200, { status_code: 'FINISHED' }]],
    publish: [[200, { id: '1800000000001' }]],
  };
  const next = (k) => { const list = script[k] ?? def[k]; const n = calls.filter((c) => c.step === k).length; return list[Math.min(n, list.length - 1)]; };
  const f = async (url, init) => {
    const u = new URL(url);
    const step = u.pathname.endsWith('/content_publishing_limit') ? 'limit' : u.pathname.endsWith('/media') ? 'container'
      : u.pathname.startsWith('/ig-api-upload/') ? 'upload' : u.pathname.endsWith('/media_publish') ? 'publish' : 'status';
    const [status, json] = next(step);
    calls.push({ step, method: init.method, url: u.href });
    return new Response(JSON.stringify(json), { status, headers: { 'Content-Type': 'application/json' } });
  };
  f.calls = calls;
  return f;
}
const publish = (fetchImpl, over = {}) => publishReel({ auth, videoPath: video(), caption: 'x', cfg, fetchImpl, sleep: async () => {}, ...over });

describe("Meta's own error, cleaned", () => {
  test('code, subcode, type, message, user text, fbtrace_id and is_transient are kept; no token, no URL', () => {
    const m = metaError(400, { error: { message: `Bad thing at https://graph.facebook.com/v24.0/x?access_token=${TOKEN} for ${TOKEN}`, type: 'OAuthException', code: 9007,
      error_subcode: 2207027, is_transient: false, error_user_title: 'Media not ready', error_user_msg: 'The media is not ready for publishing, please wait for a moment', fbtrace_id: 'AbC123' } });
    assert.equal(m.code, 9007); assert.equal(m.subcode, 2207027); assert.equal(m.fbtraceId, 'AbC123'); assert.equal(m.transient, false);
    const all = JSON.stringify(m) + metaErrorText(m);
    assert.doesNotMatch(all, /EAAplaceholder|access_token=EAA|https:/);
    assert.equal(metaErrorText(m), 'code 9007/2207027, OAuthException: Media not ready, The media is not ready for publishing, please wait for a moment (fbtrace_id AbC123)');
  });
  test('rupload debug_info shape; long text is cut; a bad fbtrace_id is dropped', () => {
    const m = metaError(400, { debug_info: { retriable: false, type: 'ProcessingFailedError', message: 'x'.repeat(10) + ' y'.repeat(300) } });
    assert.equal(m.type, 'ProcessingFailedError'); assert.equal(m.transient, false); assert.ok(m.message.length <= 200);
    assert.equal(metaError(500, { error: { code: 2, fbtrace_id: 'has space <x>' } }).fbtraceId, undefined);
    assert.equal(cleanMetaText('line\nbreak\u0000 here'), 'line break here');
  });
  test('classes: retryable, permanent, needs the user', () => {
    const c = (o) => classifyGraphError(o);
    assert.equal(c({ code: 190 }), 'reauth');
    assert.equal(c({ code: 10 }), 'permission'); assert.equal(c({ code: 200 }), 'permission');
    assert.equal(c({ code: 4 }), 'rate'); assert.equal(c({ code: 9, subcode: 2207042 }), 'limit');
    assert.equal(c({ code: 9007, subcode: 2207027 }), 'not-ready');
    assert.equal(c({ code: 24, subcode: 2207006 }), 'gone');
    assert.equal(c({ code: 352, subcode: 2207026 }), 'media'); assert.equal(c({ code: 36003, subcode: 2207009 }), 'media');
    assert.equal(c({ code: 25, subcode: 2207050 }), 'restricted');
    assert.equal(c({ code: 2 }), 'transient'); assert.equal(c({ status: 503 }), 'transient'); assert.equal(c({ code: 100, transient: true }), 'transient');
    assert.equal(c({ code: 100, status: 400 }), 'other');
  });
});

describe('publishReel with recorded-shape answers', () => {
  test('media_publish "not ready" (9007/2207027) after FINISHED: polls again and publishes; no second upload', async () => {
    const f = fakeFetch({ publish: [[400, graphErr({ code: 9007, error_subcode: 2207027, message: 'Media ID is not available', is_transient: false })], [200, { id: '1800000000001' }]] });
    const r = await publish(f);
    assert.equal(r.mediaId, '1800000000001');
    assert.equal(f.calls.filter((c) => c.step === 'publish').length, 2);
    assert.equal(f.calls.filter((c) => c.step === 'upload').length, 1);
    assert.ok(f.calls.filter((c) => c.step === 'status').length >= 2, 'status read again before the second publish');
  });
  test('"not ready" until the ceiling: processing-timeout (retryable) with the step and Meta reason', async () => {
    let t = 0;
    const f = fakeFetch({ publish: [[400, graphErr({ code: 9007, error_subcode: 2207027 })]] });
    const e = await publish(f, { now: () => t, sleep: async (ms) => { t += ms; } }).catch((x) => x);
    assert.equal(e.code, 'processing-timeout'); assert.equal(e.step, 'publish'); assert.equal(e.meta.subcode, 2207027);
  });
  test('transient 500 (code 2, is_transient) -> graph-transient at the step, message names no token', async () => {
    const f = fakeFetch({ container: [[500, graphErr({ code: 2, message: 'Service temporarily unavailable', is_transient: true })]] });
    const e = await publish(f).catch((x) => x);
    assert.equal(e.code, 'graph-transient'); assert.equal(e.step, 'container'); assert.equal(e.meta.fbtraceId, 'AbCdEf123_x');
    assert.doesNotMatch(`${e.message} ${JSON.stringify(e.meta)}`, /EAAplaceholder/);
  });
  test('video spec refused (352/2207026) -> media-rejected, nothing published', async () => {
    const f = fakeFetch({ container: [[400, graphErr({ code: 352, error_subcode: 2207026, message: 'The video format is not supported' })]] });
    const e = await publish(f).catch((x) => x);
    assert.equal(e.code, 'media-rejected');
    assert.ok(!f.calls.some((c) => c.step === 'publish'));
  });
  test('container ERROR keeps Meta\'s status text', async () => {
    const f = fakeFetch({ status: [[200, { status_code: 'ERROR', status: 'Error: Media upload has failed with error code 2207026' }]] });
    const e = await publish(f).catch((x) => x);
    assert.equal(e.code, 'container-error'); assert.match(e.meta.message, /2207026/);
  });
  test('upload refused (rupload debug_info) -> its type and message kept', async () => {
    const f = fakeFetch({ upload: [[400, { debug_info: { retriable: false, type: 'ProcessingFailedError', message: 'Request processing failed' } }]] });
    const e = await publish(f).catch((x) => x);
    assert.equal(e.step, 'upload'); assert.equal(e.meta.type, 'ProcessingFailedError'); assert.equal(e.code, 'graph-error');
  });
  test('permission missing (code 10) -> not-permitted; token expired (190) -> reauth-needed', async () => {
    assert.equal((await publish(fakeFetch({ container: [[403, graphErr({ code: 10, message: 'Application does not have permission for this action' })]] })).catch((x) => x)).code, 'not-permitted');
    assert.equal((await publish(fakeFetch({ limit: [[400, graphErr({ code: 190, error_subcode: 463, message: 'Error validating access token: Session has expired' })]] })).catch((x) => x)).code, 'reauth-needed');
  });
});

describe('the queue retries only what can work, and logs the reason', () => {
  const T = Date.parse('2026-11-29T12:00:00Z');
  const store = { get: () => ({ status: 'approved', description: 'x', hashtags: [] }), media: () => ({ file: video() }) };
  function rig(f) {
    const d = mkdtempSync(path.join(tmpdir(), 'ujw-igerrq-'));
    mkdirSync(path.join(d, 'posting'), { recursive: true });
    const base = { state: 'waiting', attempts: 0, nextAt: null, reason: null, containerId: null, mediaId: null, postedAt: null, enqueuedAt: new Date(T - 3600e3).toISOString(), updatedAt: new Date(T - 3600e3).toISOString() };
    writeFileSync(path.join(d, 'posting', 'instagram-queue.json'), JSON.stringify({ version: 1, lastPostedAt: null, items: { a: { ...base, id: 'a', dueAt: new Date(T - 60e3).toISOString() } } }));
    const lines = [];
    const p = createInstagramPoster({ dataDir: d, flags: { isOn: () => true }, auth, liveBlock: async () => null, nowMs: () => T, gapMs: () => 1000, fetchImpl: f, cfg, sleep: async () => {}, log: (l) => lines.push(l) });
    return { p, lines };
  }
  test('transient: waits a short, growing time, counts the try, logs Meta\'s reason with fbtrace_id and no token', async () => {
    const { p, lines } = rig(fakeFetch({ publish: [[500, graphErr({ code: 2, message: 'Service temporarily unavailable', is_transient: true })]] }));
    assert.deepEqual(await p.pass(store), { skipped: 'graph-transient' });
    const j = p.queue.get('a');
    assert.equal(j.state, 'waiting'); assert.equal(j.attempts, 1); assert.equal(Date.parse(j.nextAt) - T, cfg.pollEveryMs * 12);
    assert.equal(j.lastError.step, 'publish'); assert.equal(j.lastError.meta.code, 2);
    const line = lines.find((l) => l.includes('temporary problem'));
    assert.match(line, /at publish: code 2, OAuthException: Service temporarily unavailable \(fbtrace_id AbCdEf123_x\)/);
    assert.doesNotMatch(JSON.stringify(j) + lines.join('\n'), /EAAplaceholder/);
  });
  test('media rejected: failed at once, never tried again', async () => {
    const { p } = rig(fakeFetch({ container: [[400, graphErr({ code: 352, error_subcode: 2207026 })]] }));
    assert.deepEqual(await p.pass(store), { skipped: 'media-rejected' });
    assert.equal(p.queue.get('a').state, 'failed');
  });
  test('permission missing: waits for the user, the try is not counted', async () => {
    const { p, lines } = rig(fakeFetch({ container: [[403, graphErr({ code: 10 })]] }));
    assert.deepEqual(await p.pass(store), { skipped: 'not-permitted' });
    const j = p.queue.get('a');
    assert.equal(j.state, 'waiting'); assert.equal(j.attempts, 0);
    assert.ok(lines.some((l) => /Connect Instagram again/.test(l)));
  });
});

describe('review 2026-11-29: no double post, no burnt tries', () => {
  const T = Date.parse('2026-11-29T12:00:00Z');
  const store = { get: () => ({ status: 'approved', description: 'x', hashtags: [] }), media: () => ({ file: video() }) };
  function rig2(f, item = {}) {
    const d = mkdtempSync(path.join(tmpdir(), 'ujw-igerrq2-'));
    mkdirSync(path.join(d, 'posting'), { recursive: true });
    const base = { id: 'a', state: 'waiting', attempts: 0, nextAt: null, reason: null, containerId: null, mediaId: null, postedAt: null, dueAt: new Date(T - 60e3).toISOString(), enqueuedAt: new Date(T - 3600e3).toISOString(), updatedAt: new Date(T - 3600e3).toISOString() };
    writeFileSync(path.join(d, 'posting', 'instagram-queue.json'), JSON.stringify({ version: 1, lastPostedAt: null, items: { a: { ...base, ...item } } }));
    return createInstagramPoster({ dataDir: d, flags: { isOn: () => true }, auth, liveBlock: async () => null, nowMs: () => T, gapMs: () => 1000, fetchImpl: f, cfg, sleep: async () => {} });
  }
  test('"gone" from media_publish keeps the container id; the next try reads it: PUBLISHED is done, no new upload', async () => {
    const f = fakeFetch({ publish: [[400, graphErr({ code: 24, error_subcode: 2207006, message: 'The media with id is not found' })]] });
    const p = rig2(f);
    assert.deepEqual(await p.pass(store), { skipped: 'container-gone' });
    const j = p.queue.get('a');
    assert.equal(j.containerId, '9990001'); assert.equal(j.attempts, 0); assert.equal(j.state, 'waiting');
    const f2 = fakeFetch({ status: [[200, { status_code: 'PUBLISHED' }]] });
    const p2 = rig2(f2, { containerId: '9990001' });
    assert.deepEqual(await p2.pass(store), { posted: 'a' });
    assert.ok(!f2.calls.some((c) => c.step === 'upload' || c.step === 'container' || c.step === 'publish'));
  });
  test('"not ready" outside the publish loop is a wait, no try counted', async () => {
    const p = rig2(fakeFetch({ container: [[400, graphErr({ code: 9007, error_subcode: 2207027 })]] }));
    assert.deepEqual(await p.pass(store), { skipped: 'container-not-ready' });
    const j = p.queue.get('a');
    assert.equal(j.attempts, 0); assert.equal(j.state, 'waiting'); assert.equal(Date.parse(j.nextAt) - T, cfg.pollEveryMs * 12);
  });
});