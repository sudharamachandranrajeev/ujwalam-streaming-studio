// SPDX-License-Identifier: GPL-3.0-or-later
// Spoken chat (D450): filter, skip-ahead queue, settings store, the service part against a fake Speaker.bot WebSocket
// server, and Facebook Page Live comments against a fake Graph server. Invented names and text only; nothing reaches a
// real Speaker.bot or Meta (both fakes listen on 127.0.0.1 with a random port).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { createBus } from '../services/event-core/bus.mjs';
import {
  createSpokenChat, createSpokenFilter, createSpeechQueue, cut, scrub, speakRequest, spokenText, speakerbotUrl,
} from '../services/event-core/spoken-chat.mjs';
import { effectiveSettings, loadDefaults, readUserSettings, settingsProblems, writeUserSettings } from '../services/event-core/spoken-chat-settings.mjs';
import { createFacebookComments } from '../services/event-core/facebook-comments.mjs';
import { buildEvent, createIdGenerator } from '../services/event-core/model.mjs';
import { validateEvent } from '../services/event-core/validate.mjs';
import { startMockSpeakerbot } from '../tools/mock/mock-speakerbot.mjs';
import { startChatExtras } from '../services/event-core/api/service.mjs';

const D = loadDefaults();
const chat = (text, name = 'ViewerA', extra = {}) => ({ kind: 'chat.message', platform: 'twitch', text, user: { displayName: name, pseudoId: `p-${name}` }, ...extra });
const tmp = () => mkdtempSync(path.join(tmpdir(), 'ujw-spoken-'));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 3000) { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await wait(10); } return fn(); }

describe('defaults file', () => {
  test('data/chat/spoken-chat.json is valid, ships on, cites its source', () => {
    assert.equal(D.enabled, true);
    assert.equal(D.muted, false);
    assert.match(D.source, /speaker\.bot\/api\/websocket\/requests/);
    const user = Object.fromEntries(['enabled', 'muted', 'voice', 'nameSays', 'maxChars', 'maxBacklog', 'words', 'botNames'].map((k) => [k, D[k]]));
    assert.deepEqual(settingsProblems(user), []);
  });
});

describe('filter', () => {
  const s = { ...D };
  test('skips commands, links, bots, word-list hits', () => {
    const f = createSpokenFilter();
    assert.equal(f.check(chat('!clip'), s, 0).reason, 'command');
    assert.equal(f.check(chat('look at example.com now'), s, 0).reason, 'link');
    assert.equal(f.check(chat('see https://x.y/z'), s, 0).reason, 'link');
    assert.equal(f.check(chat('hello', 'Night_Bot'), s, 0).reason, 'bot');
    assert.equal(f.check(chat('you are a badword'), { ...s, words: ['badword'] }, 0).reason, 'word');
    assert.equal(f.check(chat('badwordish is fine'), { ...s, words: ['badword'] }, 0).ok, true);
    assert.equal(f.check({ kind: 'alert.follow' }, s, 0).reason, 'not-chat');
  });
  test('never reads emails, phone-like numbers or tokens', () => {
    assert.equal(scrub('mail me a.b@example.org ok'), 'mail me ok');
    assert.equal(scrub('call +1 (555) 123-4567 now'), 'call now');
    assert.equal(scrub('score 2-1 in 3 rounds'), 'score 2-1 in 3 rounds');
    assert.equal(scrub('key abcDEF1234567890abcdef1234 end'), 'key end');
    assert.equal(scrub('loooooool'), 'loool');
    const f = createSpokenFilter();
    assert.equal(f.check(chat('a@b.co'), s, 0).reason, 'empty');
  });
  test('cuts long messages at a word', () => {
    assert.equal(cut('one two three four', 10), 'one two');
    const f = createSpokenFilter();
    const r = f.check(chat('word '.repeat(100)), { ...s, maxChars: 30 }, 0);
    assert.ok(r.ok && [...r.text].length <= 30);
  });
  test('repeats and floods', () => {
    const f = createSpokenFilter();
    assert.equal(f.check(chat('gg'), s, 0).ok, true);
    assert.equal(f.check(chat('GG!', 'ViewerB'), s, 1000).reason, 'repeat');
    assert.equal(f.check(chat('gg', 'ViewerB'), s, 61_000).ok, true);
    const g = createSpokenFilter();
    for (let i = 0; i < 6; i++) assert.equal(g.check(chat(`msg ${i}`), s, i).ok, true);
    assert.equal(g.check(chat('msg x'), s, 10).reason, 'flood');
    assert.equal(g.check(chat('msg y'), s, 61_000).ok, true);
  });
});

describe('queue and request', () => {
  test('skip-ahead drops the oldest', () => {
    const q = createSpeechQueue();
    for (let i = 1; i <= 8; i++) q.push({ text: String(i) }, 3);
    assert.equal(q.size(), 3);
    assert.equal(q.dropped(), 5);
    assert.equal(q.next().text, '6');
  });
  test('Speak request shape and name says form', () => {
    assert.deepEqual(speakRequest('a', 'hi', ''), { id: 'a', request: 'Speak', message: 'hi', badWordFilter: true });
    assert.deepEqual(speakRequest('a', 'hi', ' Chat '), { id: 'a', request: 'Speak', message: 'hi', badWordFilter: true, voice: 'Chat' });
    assert.equal(spokenText({ text: 'hi', name: 'ViewerA' }, { nameSays: true }), 'ViewerA says: hi');
    assert.equal(spokenText({ text: 'hi', name: 'ViewerA' }, { nameSays: false }), 'hi');
  });
});

describe('settings store', () => {
  test('write merges, refuses bad values, effective = defaults + user', () => {
    const dir = tmp();
    try {
      assert.equal(readUserSettings(dir).exists, false);
      assert.equal(writeUserSettings(dir, { muted: true }).ok, true);
      assert.equal(writeUserSettings(dir, { maxChars: 5 }).ok, false);
      assert.equal(writeUserSettings(dir, { secret: 1 }).ok, false);
      assert.equal(writeUserSettings(dir, { words: ['x'], skipSeq: 2 }).ok, true);
      const e = effectiveSettings(dir);
      assert.equal(e.muted, true); assert.deepEqual(e.words, ['x']); assert.equal(e.skipSeq, 2); assert.equal(e.maxChars, D.maxChars);
      writeFileSync(path.join(dir, 'spoken-chat.json'), '{bad');
      assert.equal(readUserSettings(dir).corrupt, true);
      assert.equal(effectiveSettings(dir).muted, false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  test('Speaker.bot address comes from the integrations port', () => {
    const dir = tmp();
    try {
      assert.equal(speakerbotUrl(dir), 'ws://127.0.0.1:8083/');
      writeFileSync(path.join(dir, 'integrations.json'), JSON.stringify({ version: 1, bots: { streamerbot: { port: 8093 }, speakerbot: { port: 7680 } }, remote: { enabled: false, address: null } }));
      assert.equal(speakerbotUrl(dir), 'ws://127.0.0.1:7680/');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('service part with a fake Speaker.bot', () => {
  async function rig(over = {}) {
    const sp = await startMockSpeakerbot();
    const bus = createBus();
    let t = 0;
    let settings = { ...D, minSpeakMs: 1000, msPerChar: 10, ...over };
    const timers = [];
    const sc = createSpokenChat({
      bus, settings: () => settings, url: () => sp.url, now: () => t,
      setInterval: (fn) => { timers.push(fn); return {}; }, clearInterval: () => {},
    });
    return { sp, bus, sc, set: (o) => { settings = { ...settings, ...o }; }, advance: (ms) => { t += ms; }, async connect() { sc.tick(); await until(() => sc.stats().link.open); } };
  }
  const speaks = (sp) => sp.requests.filter((r) => r.request === 'Speak');

  test('speaks one message at a time, then the next after the estimate', async () => {
    const r = await rig();
    try {
      await r.connect();
      r.bus.publish(chat('first one')); r.bus.publish(chat('second one', 'ViewerB')); r.bus.publish(chat('!cmd'));
      await wait(5);
      r.sc.tick();
      await until(() => speaks(r.sp).length === 1);
      r.sc.tick();
      await wait(30);
      assert.equal(speaks(r.sp).length, 1, 'waits while the first is spoken');
      r.advance(1001); r.sc.tick();
      await until(() => speaks(r.sp).length === 2);
      assert.deepEqual(speaks(r.sp).map((x) => x.message), ['first one', 'second one']);
      assert.equal(speaks(r.sp)[0].badWordFilter, true);
      assert.equal(r.sc.stats().byReason.command, 1);
    } finally { r.sc.stop(); await r.sp.close(); }
  });

  test('Skip sends Stop and moves on; Mute clears and stops; off sends nothing', async () => {
    const r = await rig();
    try {
      await r.connect();
      for (const w of ['alpha', 'bravo', 'charlie']) r.bus.publish(chat(w, `N${w}`));
      await wait(5);
      r.sc.tick();
      await until(() => speaks(r.sp).length === 1);
      r.set({ skipSeq: 1 }); r.sc.tick();
      await until(() => speaks(r.sp).length === 2);
      assert.ok(r.sp.requests.some((x) => x.request === 'Stop'));
      r.set({ muted: true }); r.sc.tick();
      await until(() => r.sp.requests.some((x) => x.request === 'Clear'));
      assert.equal(r.sc.stats().waiting, 0);
      r.bus.publish(chat('delta', 'Nd')); await wait(5);
      r.advance(20_000); r.sc.tick(); await wait(30);
      assert.equal(speaks(r.sp).length, 2, 'muted: nothing spoken');
      r.set({ muted: false, enabled: false }); r.sc.tick(); await wait(30);
      assert.equal(r.sc.stats().link.open, false, 'off: the connection is closed');
    } finally { r.sc.stop(); await r.sp.close(); }
  });

  test('backlog passes the limit: the oldest are dropped', async () => {
    const r = await rig({ maxBacklog: 2 });
    try {
      for (let i = 0; i < 6; i++) r.bus.publish(chat(`message number ${i}`, `U${i}`));
      await wait(5);
      assert.equal(r.sc.stats().waiting, 2);
      assert.equal(r.sc.stats().droppedOld, 4);
      await r.connect(); r.sc.tick();
      await until(() => speaks(r.sp).length === 1);
      assert.equal(speaks(r.sp)[0].message, 'message number 4');
    } finally { r.sc.stop(); await r.sp.close(); }
  });

  test('reconnects after Speaker.bot goes away', async () => {
    const r = await rig();
    try {
      await r.connect();
      r.sp.kill();
      await until(() => !r.sc.stats().link.open);
      r.advance(2_100); r.sc.tick();
      assert.ok(await until(() => r.sc.stats().link.open));
    } finally { r.sc.stop(); await r.sp.close(); }
  });

  test('startChatExtras is off unless asked (tests and mock never reach a real Speaker.bot)', () => {
    const x = startChatExtras({ core: { bus: createBus() }, dataDir: tmpdir(), opts: {}, out: () => {} });
    assert.equal(x.spoken, null); assert.equal(x.facebook, null);
  });
});

describe('Facebook Page Live comments with a fake Graph server', () => {
  async function graph(handler) {
    const calls = [];
    const srv = http.createServer((req, res) => { calls.push(new URL(req.url, 'http://x')); const [code, body] = handler(calls.length); res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    return { calls, base: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise((r) => srv.close(r)) };
  }
  const ctx = { key: randomBytes(32), nextId: createIdGenerator() };
  function rig(g, { flag = true, live = [{ id: '111' }], t0 = Date.parse('2026-11-28T10:00:00Z') } = {}) {
    const got = [];
    const core = { ingest: (x) => { const ev = buildEvent(ctx, x); const v = validateEvent(ev); got.push({ x, ev, valid: v.ok ?? v.valid ?? (Array.isArray(v) ? v.length === 0 : v) }); return { status: 'published' }; } };
    const fb = createFacebookComments({
      core, flags: { isOn: () => flag }, readState: () => ({ live }), endpoints: { graph: g.base }, cfg: { graphVersion: 'v24.0' },
      pageStore: { get: async () => JSON.stringify({ pageId: '9', token: 'PAGE-TOKEN-FAKE' }) },
      now: () => t0, setInterval: () => ({}), clearInterval: () => {},
    });
    return { fb, got };
  }

  test('new comments become chat.message platform facebook, once each, oldest first', async () => {
    const g = await graph(() => [200, { data: [
      { id: '111_3', message: 'third', created_time: '2026-11-28T10:00:05+0000', from: { id: '501', name: 'FbViewerB' } },
      { id: '111_2', message: 'second', created_time: '2026-11-28T10:00:02+0000' },
      { id: '111_1', message: 'old', created_time: '2026-11-28T09:00:00+0000', from: { id: '502', name: 'FbViewerC' } },
    ] }]);
    try {
      const { fb, got } = rig(g);
      await fb.poll(); await fb.poll();
      assert.deepEqual(got.map((x) => x.x.text), ['second', 'third'], 'old comment skipped, no repeats');
      assert.equal(got[0].x.user.displayName, 'Facebook viewer');
      assert.equal(got[1].ev.platform, 'facebook'); assert.equal(got[1].ev.source, 'meta');
      assert.ok(got.every((x) => x.valid), 'events validate');
      const u = g.calls[0];
      assert.equal(u.pathname, '/v24.0/111/comments');
      assert.equal(u.searchParams.get('order'), 'reverse_chronological');
      assert.equal(u.searchParams.get('fields'), 'id,message,created_time,from{id,name}');
    } finally { await g.close(); }
  });

  test('no flag or no live video: no request; rate limit waits', async () => {
    const g = await graph(() => [400, { error: { code: 4 } }]);
    try {
      await rig(g, { flag: false }).fb.poll();
      await rig(g, { live: [] }).fb.poll();
      assert.equal(g.calls.length, 0);
      const { fb } = rig(g);
      await fb.poll(); await fb.poll();
      assert.equal(g.calls.length, 1, 'waits 60 s after a rate-limit answer');
      assert.equal(fb.stats().rateLimited, 1);
    } finally { await g.close(); }
  });
});
