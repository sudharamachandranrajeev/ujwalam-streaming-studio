// SPDX-License-Identifier: GPL-3.0-or-later
// D489 voice callout: Streamer.bot speech-to-text -> matcher -> `voice.callout` event (the trigger word only) -> overlay.
// The speech itself must live in memory only. The big test sends a transcript with a unique marker through the real path
// (mock Streamer.bot -> connector -> event core with audit -> API status and SSE -> overlay bridge) and then reads every
// file the services wrote, and every output they produced, for the marker. All text here is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEventCore } from '../services/event-core/index.mjs';
import { buildVoiceCallout, createVoiceCallout, loadVoiceWords, parseVoiceWords, VOICE_FLAG } from '../services/event-core/voice-callout.mjs';
import { createStreamerbotConnector } from '../services/event-core/streamerbot/connector.mjs';
import { isSpeechEvent, mapEvent, subscribeEvents } from '../services/event-core/streamerbot/map.mjs';
import { startService } from '../services/event-core/api/index.mjs';
import { createOverlayBridge, voiceBusEvent } from '../services/overlay-server/bridge.mjs';
import { closeAllMocks, openMocks, startMockStreamerbot } from '../tools/mock/mock-streamerbot.mjs';
import { openSse, rpc } from './event-core-api-helpers.mjs';

test.after(async () => { await closeAllMocks(); assert.equal(openMocks(), 0, 'a mock Streamer.bot was left open'); });
const dirs = [];
test.after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const tmp = () => { const d = mkdtempSync(path.join(os.tmpdir(), 'voice-')); dirs.push(d); return d; };
const waitFor = async (cond, ms = 5000, what = 'condition') => {
  const t0 = Date.now();
  while (!cond()) { if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${what}`); await new Promise((r) => setTimeout(r, 10)); }
};
const stt = (text, type = 'Command', extra = {}) => ({ event: { source: 'SpeechToText', type }, data: { text, confidence: 0.9, ...extra } });
const config = () => loadVoiceWords();

test('words file: valid, and a bad one is refused', () => {
  const c = config();
  assert.ok(c.words.length >= 1 && c.modes.includes('command'));
  assert.throws(() => parseVoiceWords({ version: 1, words: [{ word: 'bad<script>' }] }), RangeError);
  assert.throws(() => parseVoiceWords({ version: 2, words: [] }), RangeError);
});

test('matcher: longest phrase wins, punctuation and case ignored, cooldown, switch off, modes, confidence', () => {
  let t = 1000;
  let on = true;
  const fired = [];
  const v = createVoiceCallout({ config: parseVoiceWords({ version: 1, cooldownMs: 1500, minConfidence: 0.5, modes: ['command'], words: [
    { word: 'DOMINATION', phrases: ['domination', "let's play some domination"] }, { word: 'KILL', phrases: ['kill'] }] }),
  enabled: () => on, onCallout: (w) => fired.push(w), now: () => t });
  v.handle('Command', { text: "Let's PLAY some, domination!!", confidence: 0.9 });
  assert.deepEqual(fired, ['DOMINATION']);
  v.handle('Command', { text: 'domination', confidence: 0.9 }); // inside the cooldown
  assert.equal(fired.length, 1);
  t += 2000;
  v.handle('Command', { text: 'domination', confidence: 0.9 });
  assert.equal(fired.length, 2);
  v.handle('Command', { text: 'skillful', confidence: 0.9 }); // "kill" only as a whole word
  assert.equal(fired.length, 2);
  v.handle('Command', { text: 'kill', confidence: 0.2 }); // below the confidence floor
  v.handle('Dictation', { text: 'kill', confidence: 0.9 }); // mode not allowed here
  assert.equal(fired.length, 2);
  on = false;
  v.handle('Command', { text: 'kill', confidence: 0.9 });
  assert.equal(fired.length, 2, 'switch off: nothing fires');
  const s = v.stats();
  assert.deepEqual(Object.keys(s).sort(), ['cooldown', 'failed', 'fired', 'heard', 'lastHeardAt', 'lowConfidence', 'matched', 'off', 'on', 'wrongMode']);
  assert.ok(Object.values(s).every((x) => x === null || typeof x === 'number' || typeof x === 'boolean'), 'stats hold numbers only');
});

test('subscribe: SpeechToText is subscribed only when a voice handler is given; mapEvent never maps speech', () => {
  assert.equal(subscribeEvents().SpeechToText, undefined);
  assert.deepEqual(subscribeEvents(undefined, { speech: true }).SpeechToText, ['Command', 'Dictation']);
  assert.equal(isSpeechEvent(stt('x')), true);
  assert.equal(isSpeechEvent({ event: { source: 'SpeechToText', type: 'Other' } }), false);
  assert.deepEqual(mapEvent(stt('hello there')), { skip: 'speech' });
});

test('event model: voice.callout validates against the hand validator and carries no user', () => {
  const core = createEventCore({ key: Buffer.alloc(32, 1), moderation: false, actions: false });
  const r = core.ingest({ kind: 'voice.callout', platform: 'local', source: 'streamerbot', word: 'KILL', user: { displayName: 'x' }, text: 'sentence' });
  assert.equal(r.status, 'published');
  assert.deepEqual(Object.keys(r.event).sort(), ['id', 'kind', 'mono', 'platform', 'platformMessageId', 'receivedAt', 'source', 'v', 'word']);
  assert.equal(core.ingest({ kind: 'voice.callout', platform: 'local', source: 'streamerbot', word: '' }).status, 'invalid');
});

test('bridge: the overlay gets the word, never a sentence', () => {
  assert.deepEqual(voiceBusEvent({ kind: 'voice.callout', word: 'KILL' }), { type: 'voice', data: { word: 'KILL', mode: 'command' } });
  assert.equal(voiceBusEvent({ kind: 'voice.callout', word: '<img onerror=x>' }), null);
  assert.equal(voiceBusEvent({ kind: 'chat.message', text: 'kill' }), null);
});

test('connector: speech reaches the matcher, not the core; no matcher = nothing happens', async () => {
  const core = createEventCore({ key: Buffer.alloc(32, 2), moderation: false, actions: false });
  const seen = [];
  core.bus.subscribe({ name: 'all', handler: (e) => { seen.push(e); } });
  const mock = await startMockStreamerbot();
  const words = [];
  const voice = createVoiceCallout({ config: config(), enabled: () => true, onCallout: (w) => { words.push(w); core.ingest({ kind: 'voice.callout', platform: 'local', source: 'streamerbot', word: w }); } });
  const sb = createStreamerbotConnector({ core, url: mock.url, voice });
  sb.start();
  try {
    await waitFor(() => sb.state() === 'connected', 5000, 'connect');
    assert.ok(mock.subscriptions().flat().includes('SpeechToText.Command'));
    mock.emit(stt('domination'));
    await waitFor(() => words.length === 1, 3000, 'callout');
    await waitFor(() => seen.some((e) => e.kind === 'voice.callout'), 3000, 'event');
    assert.equal(sb.stats().published, 0, 'the transcript was not published as an event');
  } finally { sb.stop(); await mock.close(); }
  const mock2 = await startMockStreamerbot();
  const sb2 = createStreamerbotConnector({ core, url: mock2.url });
  sb2.start();
  try {
    await waitFor(() => sb2.state() === 'connected', 5000, 'connect');
    assert.equal(mock2.subscriptions().flat().includes('SpeechToText.Command'), false, 'no handler, no subscription');
  } finally { sb2.stop(); await mock2.close(); }
});

function walk(dir, out = []) {
  for (const n of readdirSync(dir)) {
    const p = path.join(dir, n);
    const s = statSync(p);
    if (s.isDirectory()) walk(p, out); else out.push(p);
  }
  return out;
}

test('no persistence: a transcript with a unique marker goes through the whole path and appears in no file or output', async () => {
  const marker = `zq${randomBytes(9).toString('hex')}`; // invented, unique per run
  const dataDir = tmp();
  const lines = [];
  const flags = { isOn: (id) => id === VOICE_FLAG };
  // stallTracer with a 1 ms threshold: it writes its own file in the data dir, so it is part of what gets searched
  const svc = await startService({ dataDir, mock: true, chatIntervalMs: 3_600_000, systemPipe: false, out: (l) => lines.push(l), voice: { flags }, counters: false, liveMarkers: false, stallTracer: { thresholdMs: 1, tickMs: 5 } });
  const bridge = createOverlayBridge();
  const frames = [];
  bridge.addClient({ closed: false, socket: { writableLength: 0 }, send: (t) => frames.push(t), close() {}, onClose() {}, onText() {} }, 'display');
  bridge.attach(svc.core.bus);
  const sse = await openSse({ port: svc.port, token: svc.tokens.api });
  const events = [];
  svc.core.bus.subscribe({ name: 'collect', handler: (e) => { events.push(JSON.stringify(e)); } });
  try {
    await waitFor(() => svc.mockStreamerbot.subscriptions().flat().includes('SpeechToText.Command'), 5000, 'subscribed');
    // 1: matching command containing the marker; 2: dictation with the marker that matches nothing; 3: matching dictation
    svc.mockStreamerbot.emit(stt(`um let's play some domination ${marker} right now`, 'Command'));
    svc.mockStreamerbot.emit(stt(`${marker} nothing to see here`, 'Dictation'));
    svc.mockStreamerbot.emit(stt(`${marker} kill`, 'Dictation'));
    await waitFor(() => events.filter((e) => e.includes('voice.callout')).length >= 2, 5000, 'two callouts');
    await waitFor(() => sse.frames.some((f) => f.event === 'voice.callout'), 5000, 'sse callout');
    await waitFor(() => frames.some((f) => f.includes('"type":"voice"')), 5000, 'overlay frame');
    const words = events.filter((e) => e.includes('voice.callout')).map((e) => JSON.parse(e).word);
    assert.deepEqual(words.sort(), ['DOMINATION', 'KILL']);
    assert.ok(frames.some((f) => f.includes('"word":"DOMINATION"')), 'the overlay got the matched word');
    // the status call an overlay or the readiness check makes
    const status = await rpc({ port: svc.port }, svc.tokens.api, 'core.status', {});
    assert.ok(status.result?.voice?.heard >= 3, `status carries counts: ${JSON.stringify(status.result?.voice)}`);
    await svc.core.audit.flush();
    const everything = [lines.join('\n'), events.join('\n'), frames.join('\n'), JSON.stringify(sse.frames), JSON.stringify(sse.comments), JSON.stringify(status.json), JSON.stringify(svc.core.stats())].join('\n');
    assert.equal(everything.includes(marker), false, 'the marker is in an output');
  } finally { sse.close(); await svc.stop(); }
  const files = walk(dataDir);
  assert.ok(files.length > 0, 'the services wrote files (audit database at least)');
  const needle = Buffer.from(marker, 'utf8');
  const needle16 = Buffer.from(marker, 'utf16le');
  for (const f of files) {
    const b = readFileSync(f);
    assert.equal(b.includes(needle) || b.includes(needle16), false, `the marker is in ${path.relative(dataDir, f)}`);
  }
  // control: the same search does find text that the services DO keep (chat), so the search is able to see
  const dir2 = tmp();
  const s2 = await startService({ dataDir: dir2, noStreamerbot: true, systemPipe: false, counters: false, liveMarkers: false });
  try {
    s2.core.ingest({ kind: 'chat.message', platform: 'twitch', source: 'mock', platformMessageId: 'c1', user: { platformUserId: 'u1', displayName: 'Viewer1', roles: ['viewer'] }, text: `control ${marker}` });
    await s2.core.audit.flush();
  } finally { await s2.stop(); }
  assert.ok(walk(dir2).some((f) => readFileSync(f).includes(needle)), 'control: chat text is found in the audit files, so the search works');
  bridge.closeAll();
});
