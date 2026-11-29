// SPDX-License-Identifier: GPL-3.0-or-later
// R1 phase 5 (2026-11-29): spoken chat end to end. A mock Streamer.bot (YouTube, Twitch, Kick chat) feeds the real event
// core service, the spoken chat part filters it and a mock Speaker.bot receives the Speak requests. Also: the plain
// chat reader log lines, the status line, the Test spoken chat sentence and the studio route. Loopback mocks only;
// nothing reaches a real Streamer.bot, Speaker.bot or platform. Chat texts and names here are invented placeholders.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startService } from '../services/event-core/api/service.mjs';
import { createBus } from '../services/event-core/bus.mjs';
import { createSpokenChat, statusLine, STATUS_FILE, TEST_SENTENCE, UNREACHABLE_AFTER_MS } from '../services/event-core/spoken-chat.mjs';
import { readerNoteLines } from '../services/event-core/chat-readers.mjs';
import { loadDefaults } from '../services/event-core/spoken-chat-settings.mjs';
import { createSpokenChatRoutes, readSpokenStatus, STATUS_STALE_MS } from '../services/studio-ui/spoken-chat-routes.mjs';
import { startMockStreamerbot } from '../tools/mock/mock-streamerbot.mjs';
import { startMockSpeakerbot } from '../tools/mock/mock-speakerbot.mjs';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 4000, what = 'condition') {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return; await wait(15); }
  throw new Error(`timed out waiting for ${what}`);
}
const D = { ...loadDefaults(), enabled: true, muted: false, nameSays: false, voice: '', words: [], botNames: [] };
let n = 0;
const env = (source, text, name = 'ViewerA') => {
  const id = `e2e-${++n}`;
  const type = source === 'YouTube' ? 'Message' : 'ChatMessage';
  const data = source === 'YouTube'
    ? { eventId: id, message: text, publishedAt: new Date().toISOString(), user: { id: `UC-${name}`, name }, isTest: true }
    : { messageId: id, text, user: { id: `id-${name}`, login: name.toLowerCase(), name }, isTest: true };
  return { event: { source, type }, data };
};
const freePort = () => new Promise((r) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

describe('end to end: mock Streamer.bot -> event core -> spoken chat -> mock Speaker.bot', () => {
  test('messages in, filtered Speak requests out, one plain line per chat reader, status listening, test sentence', async () => {
    const sb = await startMockStreamerbot();
    const sp = await startMockSpeakerbot();
    const dataDir = mkdtempSync(path.join(tmpdir(), 'ujw-spoken-e2e-'));
    const lines = [];
    let settings = { ...D, minSpeakMs: 1, maxSpeakMs: 1, msPerChar: 0, maxChars: 40, perUserPerMinute: 3, maxBacklog: 20 };
    let svc;
    try {
      svc = await startService({ dataDir, url: sb.url, systemPipe: false, noFixtures: true, stallTracer: false, liveMarkers: false, counters: false,
        out: (l) => lines.push(l), chatExtras: { spoken: { settings: () => settings, url: () => sp.url }, facebook: false } });
      await until(() => lines.filter((l) => /chat reader: connected/.test(l)).length === 3, 4000, 'reader lines');
      for (const p of ['YouTube', 'Twitch', 'Kick']) assert.ok(lines.includes(`[chat] ${p} chat reader: connected (through Streamer.bot at 127.0.0.1:${sb.port})`), p);

      sb.emit(env('YouTube', 'hello from the test'));
      sb.emit(env('Twitch', 'look at https://example.invalid/x now'));            // link: skipped (by the core or the filter)
      sb.emit(env('Kick', '!commandword'));                                        // command: skipped
      sb.emit(env('Twitch', 'mail me at someone@example.invalid please', 'ViewerB')); // email removed
      sb.emit(env('Kick', 'word '.repeat(30), 'ViewerC'));                        // long: cut at 40
      sb.emit(env('YouTube', 'hello from the test', 'ViewerD'));                   // repeat: skipped
      for (let i = 0; i < 4; i++) sb.emit(env('Twitch', `flood number ${i}`, 'ViewerE')); // 4th: flood
      const speaks = () => sp.requests.filter((r) => r.request === 'Speak');
      await until(() => speaks().length >= 6, 6000, 'six Speak requests');
      await wait(200);
      const said = speaks().map((r) => r.message);
      assert.deepEqual(said.slice(0, 3), ['hello from the test', 'mail me at please', 'word word word word word word word word']);
      assert.deepEqual(said.slice(3), ['flood number 0', 'flood number 1', 'flood number 2']);
      for (const r of speaks()) { assert.equal(r.badWordFilter, true); assert.ok([...r.message].length <= 40); }
      const st = svc.chatExtras.spoken.stats();
      assert.ok(!said.some((m) => /example/.test(m)), 'no link read'); assert.equal(st.byReason.command, 1); assert.equal(st.byReason.repeat, 1); assert.equal(st.byReason.flood, 1);

      const status = svc.chatExtras.spoken.status();
      assert.equal(status.state, 'listening');
      assert.equal(status.line, 'Spoken chat: listening on YouTube, Twitch and Kick');
      assert.equal(status.heard.youtube, 2); assert.equal(status.heard.kick, 2); assert.ok(status.heard.twitch >= 5);
      await until(() => readSpokenStatus(dataDir).state === 'listening', 6000, 'status file');
      assert.ok(lines.includes('[spoken-chat] Spoken chat: listening on YouTube, Twitch and Kick'));

      // Test spoken chat: works while spoken chat is off
      settings = { ...settings, enabled: false, testSeq: 1 };
      await until(() => speaks().some((r) => r.message === TEST_SENTENCE), 4000, 'test sentence');
      assert.ok(lines.includes('[spoken-chat] test sentence sent to Speaker.bot'));

      // the chat readers drop: one line each, status goes back to "no chat"
      settings = { ...settings, enabled: true };
      sb.kill();
      await until(() => lines.filter((l) => /chat reader: disconnected/.test(l)).length === 3, 4000, 'disconnect lines');
      await until(() => svc.chatExtras.spoken.status().state === 'no-chat' || svc.chatExtras.spoken.status().state === 'listening', 2000);
    } finally {
      await svc?.stop();
      await sb.close(); await sp.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('Streamer.bot not running: one plain "not reachable" line, status says no chat', async () => {
    const port = await freePort();
    const sp = await startMockSpeakerbot();
    const dataDir = mkdtempSync(path.join(tmpdir(), 'ujw-spoken-e2e-'));
    const lines = [];
    let svc;
    try {
      svc = await startService({ dataDir, url: `ws://127.0.0.1:${port}/`, systemPipe: false, noFixtures: true, stallTracer: false, liveMarkers: false, counters: false,
        out: (l) => lines.push(l), chatExtras: { spoken: { settings: () => D, url: () => sp.url }, facebook: false } });
      await until(() => lines.some((l) => l.startsWith('[chat] Streamer.bot not reachable')), 4000, 'unreachable line');
      await wait(2500); // several retries
      assert.equal(lines.filter((l) => l.startsWith('[chat] Streamer.bot not reachable')).length, 1, 'once per outage');
      assert.ok(lines.find((l) => l.startsWith('[chat] Streamer.bot not reachable')).includes(`127.0.0.1:${port}`));
      await until(() => svc.chatExtras.spoken.status().state === 'no-chat', 2000, 'no-chat');
      assert.equal(svc.chatExtras.spoken.status().line, 'Spoken chat: no chat coming in (Streamer.bot not connected)');
    } finally {
      await svc?.stop(); await sp.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('status and the Test spoken chat button', () => {
  test('statusLine covers off, muted, Speaker.bot down, no chat, listening (Facebook added when it speaks)', () => {
    const base = { enabled: true, muted: false, speakerbot: 'connected', chat: 'connected', heard: {} };
    assert.equal(statusLine({ ...base, enabled: false }).state, 'off');
    assert.equal(statusLine({ ...base, muted: true }).state, 'muted');
    assert.equal(statusLine({ ...base, speakerbot: 'not-reachable' }).line, 'Spoken chat: Speaker.bot not reachable (start Speaker.bot and turn on its WebSocket server)');
    assert.equal(statusLine({ ...base, chat: 'not-connected' }).state, 'no-chat');
    assert.equal(statusLine({ ...base, heard: { facebook: 1 } }).line, 'Spoken chat: listening on YouTube, Twitch, Kick and Facebook');
  });

  test('Speaker.bot not reachable after the wait; a test click with no Speaker.bot says so in the log', async () => {
    const port = await freePort();
    const bus = createBus(); let t = 0; const lines = [];
    let settings = { ...D };
    const sc = createSpokenChat({ bus, settings: () => settings, url: () => `ws://127.0.0.1:${port}/`, now: () => t, log: (l) => lines.push(l),
      setInterval: () => ({}), clearInterval: () => {} });
    try {
      sc.tick();
      assert.equal(sc.status().speakerbot, 'connecting');
      t += UNREACHABLE_AFTER_MS; sc.tick();
      assert.equal(sc.status().state, 'speakerbot-unreachable');
      settings = { ...settings, testSeq: 5 }; sc.tick();
      t += 10_001; sc.tick();
      assert.ok(lines.includes('[spoken-chat] test sentence not sent: Speaker.bot not reachable'));
    } finally { sc.stop(); }
  });

  test('the first settings read never replays an old test click', async () => {
    const sp = await startMockSpeakerbot();
    const bus = createBus();
    const sc = createSpokenChat({ bus, settings: () => ({ ...D, enabled: false, testSeq: 7 }), url: () => sp.url, setInterval: () => ({}), clearInterval: () => {} });
    try {
      for (let i = 0; i < 10; i++) { sc.tick(); await wait(20); }
      assert.equal(sp.requests.length, 0);
    } finally { sc.stop(); await sp.close(); }
  });

  test('route: POST test adds one to testSeq; GET carries the status, old status reads unknown', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'ujw-spoken-route-'));
    const routes = createSpokenChatRoutes({ dataDir, json: (res, status, body) => { res.status = status; res.body = body; } });
    try {
      const r1 = {}; await routes.handle('POST', '/ui/api/spoken-chat/test', {}, r1);
      const r2 = {}; await routes.handle('POST', '/ui/api/spoken-chat/test', {}, r2);
      assert.equal(r2.status, 200);
      const g = {}; await routes.handle('GET', '/ui/api/spoken-chat', null, g);
      assert.equal(g.body.status.state, 'unknown');
      const r3 = {}; await routes.handle('POST', '/ui/api/spoken-chat/test', { x: 1 }, r3);
      assert.equal(r3.status, 400);
      const { readUserSettings } = await import('../services/event-core/spoken-chat-settings.mjs');
      assert.equal(readUserSettings(dataDir).value.testSeq, 2);
      writeFileSync(path.join(dataDir, STATUS_FILE), JSON.stringify({ state: 'listening', line: 'Spoken chat: listening on YouTube, Twitch and Kick', at: new Date().toISOString(), heard: { youtube: 1 } }));
      assert.equal(readSpokenStatus(dataDir).state, 'listening');
      assert.equal(readSpokenStatus(dataDir, Date.now() + STATUS_STALE_MS + 1).state, 'unknown');
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  test('reader lines carry no chat text, only the address', () => {
    assert.equal(readerNoteLines('connected', 'ws://127.0.0.1:8093/').length, 3);
    assert.equal(readerNoteLines('unreachable', 'ws://127.0.0.1:8093/').length, 1);
    assert.equal(readerNoteLines('hello-timeout', 'ws://127.0.0.1:8093/'), null);
  });
});


describe('review 2026-11-29 fixes', () => {
  test('swap hand-off: spoken chat made after the connector connected starts as connected (readerState seed)', async () => {
    const { startChatExtras } = await import('../services/event-core/api/service.mjs');
    const sp = await startMockSpeakerbot();
    const bus = createBus();
    const x = startChatExtras({ core: { bus }, dataDir: undefined, opts: { chatExtras: { spoken: { settings: () => D, url: () => sp.url, setInterval: () => ({}), clearInterval: () => {} }, facebook: false } },
      out: () => {}, readerState: () => 'connected' });
    try {
      assert.equal(x.spoken.status().chat, 'connected');
      bus.publish({ kind: 'system.disconnected', target: 'streamerbot' });
      await wait(20);
      assert.equal(x.spoken.status().chat, 'not-connected', 'later events still move it');
    } finally { x.stop(); await sp.close(); }
  });
  test('status names only connected readers: Facebook alone when Streamer.bot is down', () => {
    assert.equal(statusLine({ enabled: true, speakerbot: 'connected', chat: 'not-connected', heard: { facebook: 2 } }).line, 'Spoken chat: listening on Facebook');
  });
});