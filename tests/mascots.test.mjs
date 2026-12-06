// SPDX-License-Identifier: GPL-3.0-or-later
// Stream Mascots feature tests (2026-12-06): schema/packs, live switch, seeded rotation (match & 5-min timer),
// viewer-name filtering (neverEchoViewerText), game reactions + guards + brake >= 2 calming, Speaker.bot speech.mascot
// RPC, static media security (traversal & symlink rejection), overlay page static checks, and studio UI routes.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, test } from 'node:test';
import { createApiServer } from '../services/event-core/api/index.mjs';
import { createBus } from '../services/event-core/bus.mjs';
import { createSpokenChat } from '../services/event-core/spoken-chat.mjs';
import {
  DEFAULT_PACKS_FILE,
  MASCOT_MEDIA_PATH,
  MASCOTS_JSON_PATH,
  createMascotDirector,
  createMascotSpeaker,
  createOverlayServer,
  filterViewerName,
  loadMascotPacks,
  prepareSpeechText,
  readMascotPrefs,
  resolveMascotMediaFile,
  validateMascotPacks,
} from '../services/overlay-server/index.mjs';
import { MASCOT_PAGE, createMascotRoutes } from '../services/studio-ui/mascot-routes.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCHEMA_FILE = path.join(REPO, 'data', 'mascots', 'mascot-pack.schema.json');
const OVERLAY_DIR = path.join(REPO, 'services', 'overlay-server', 'pages', 'ujwalam-mascot');

const dirs = [];
const tmp = (p) => { const d = mkdtempSync(path.join(os.tmpdir(), `ujw-mascot-${p}-`)); dirs.push(d); return d; };
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

function httpReq(port, urlPath, method = 'GET', extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method, headers: { Host: `127.0.0.1:${port}`, ...extraHeaders } }, (res) => {
      const chunks = [];
      res.on('data', (b) => chunks.push(b));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

function mockRes() {
  let status = 0; let headers = {}; let body = '';
  return {
    writeHead(c, h) { status = c; headers = h; },
    end(b = '') { body = String(b); },
    get status() { return status; },
    get headers() { return headers; },
    get json() { return JSON.parse(body); },
  };
}

describe('schema and packs validation', () => {
  test('data/mascots/packs.json validates against mascot-pack.schema.json and defines vein, ashfang, jadeward', async () => {
    const schema = JSON.parse(readFileSync(SCHEMA_FILE, 'utf8'));
    assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
    assert.ok(schema.$defs?.mascotPack?.required?.includes('personality'));
    const packs = loadMascotPacks(DEFAULT_PACKS_FILE);
    try {
      const { default: Ajv2020 } = await import('ajv/dist/2020.js');
      const ajv = new Ajv2020({ allErrors: true, strict: false });
      const valid = ajv.validate(schema, packs);
      assert.equal(valid, true, JSON.stringify(ajv.errors));
    } catch (e) {
      if (e?.code !== 'ERR_MODULE_NOT_FOUND') throw e;
    }
    assert.deepEqual(packs.packs.map((p) => p.id), ['vein', 'ashfang', 'jadeward']);
    assert.equal(packs.rotation.mode, 'match');
    assert.equal(packs.rotation.intervalMs, 300000);
    for (const p of packs.packs) {
      assert.equal(p.personality.neverEchoViewerText, true);
      assert.ok(p.speakerbotVoice.length > 0);
    }
  });

  test('validateMascotPacks rejects neverEchoViewerText !== true and unsafe loop filenames', () => {
    const badEcho = structuredClone(loadMascotPacks());
    badEcho.packs[0].personality.neverEchoViewerText = false;
    assert.throws(() => validateMascotPacks(badEcho), RangeError);

    const badLoop = structuredClone(loadMascotPacks());
    badLoop.packs[0].loops.idle = '../evil.webm';
    assert.throws(() => validateMascotPacks(badLoop), RangeError);

    const badRect = structuredClone(loadMascotPacks());
    badRect.packs[0].placement.h = { x: 0.85, y: 0.6, width: 0.3, height: 0.3 };
    assert.throws(() => validateMascotPacks(badRect), RangeError);
  });
});

describe('director: live switch, rotation, filtering, game events, guards & brake', () => {
  test('live switch persists to <dataDir>/mascots.json and syncs across instances', () => {
    const d = tmp('prefs');
    const a = createMascotDirector({ dataDir: d, setTimer: () => 0, clearTimer: () => {} });
    const b = createMascotDirector({ dataDir: d, setTimer: () => 0, clearTimer: () => {} });
    try {
      assert.equal(a.state().activeId, 'vein');
      a.select({ id: 'ashfang', rotationMode: 'manual' });
      assert.equal(a.state().activeId, 'ashfang');
      assert.equal(a.state().rotation.mode, 'manual');
      assert.equal(b.state().activeId, 'ashfang');
      assert.equal(b.state().rotation.mode, 'manual');
      assert.throws(() => a.select({ id: 'unknown' }), RangeError);
    } finally { a.stop(); b.stop(); }
  });

  test('seeded random rotation: match mode delays rotation until bubble ends, clears bubble, persists activeId, and never repeats last', () => {
    let t = 1_000_000;
    const dDir = tmp('matchrot');
    const d1 = createMascotDirector({ dataDir: dDir, now: () => t, seed: 42, bubbleMs: 4500, setTimer: () => 0, clearTimer: () => {} });
    const d2 = createMascotDirector({ now: () => t, seed: 42, bubbleMs: 4500, setTimer: () => 0, clearTimer: () => {} });
    try {
      const seq1 = [d1.state().activeId];
      const seq2 = [d2.state().activeId];
      for (let i = 0; i < 8; i++) {
        const before = d1.state().activeId;
        const ev = i % 2 === 0 ? { event: 'win' } : { event: 'loss' };
        d1.onGame(ev);
        d2.onGame(ev);
        // Immediately after win/loss, the winning mascot still shows its own bubble before rotating
        assert.equal(d1.state().activeId, before, 'keeps current mascot while win/loss bubble plays');
        assert.ok(d1.state().bubble !== null);
        // Once bubbleMs elapses, rotation completes, bubble is cleared, and prefs are persisted
        t += 5_000;
        d1.tick();
        d2.tick();
        assert.equal(d1.state().bubble, null, 'new mascot never wears previous mascot bubble');
        assert.equal(readMascotPrefs(dDir)?.activeId, d1.state().activeId, 'rotation persisted to mascots.json');
        seq1.push(d1.state().activeId);
        seq2.push(d2.state().activeId);
        assert.notEqual(seq1[seq1.length - 1], seq1[seq1.length - 2], 'no-repeat-last-1');
      }
      assert.deepEqual(seq1, seq2, 'same seed produces identical rotation sequence');
    } finally { d1.stop(); d2.stop(); }
  });

  test('seeded random rotation: timer mode rotates every 5 min (300,000 ms), manual mode does not', () => {
    let t = 100_000;
    const dir = createMascotDirector({ now: () => t, seed: 99, setTimer: () => 0, clearTimer: () => {} });
    try {
      dir.select({ id: 'vein', rotationMode: 'timer', intervalMs: 300_000 });
      t += 299_999;
      dir.tick();
      assert.equal(dir.state().activeId, 'vein', 'does not rotate before 5 min');
      t += 1;
      dir.tick();
      const second = dir.state().activeId;
      assert.notEqual(second, 'vein', 'rotates at 5 min with no-repeat-last-1');

      dir.select({ rotationMode: 'manual' });
      dir.onGame({ event: 'win' });
      t += 600_000;
      dir.tick();
      assert.equal(dir.state().activeId, second, 'manual mode never auto-rotates');
    } finally { dir.stop(); }
  });

  test('viewer-name filtering, obfuscation hardening, neverEchoViewerText, and speech clamping/accounting', async () => {
    let t = 50_000;
    const spoken = [];
    let speakOk = true;
    const dir = createMascotDirector({
      now: () => t,
      greetCooldownMs: 0,
      speak: async (p) => { spoken.push(p); return { ok: speakOk }; },
      setTimer: () => 0,
      clearTimer: () => {},
    });
    try {
      const secret = 'INJECTED_RAW_CHAT_TEXT_9999';
      const r1 = dir.onChat({ kind: 'chat.message', platform: 'twitch', text: secret, user: { displayName: 'Alex_99' } });
      assert.equal(r1.ok, true);
      assert.equal(r1.bubble.viewer, 'Alex_99');
      assert.ok(r1.bubble.text.includes('Alex_99'));
      assert.ok(!r1.bubble.text.includes(secret), 'raw chat text must never appear in bubble');
      await new Promise((r) => setImmediate(r));
      assert.equal(spoken.length, 1);
      assert.equal(spoken[0].voice, 'MascotVein');
      assert.ok(!spoken[0].text.includes('_'), 'underscores normalized to spaces for speech');
      assert.ok(!spoken[0].text.includes(secret), 'raw chat text must never appear in speech');
      assert.equal(dir.stats().spoken, 1, 'stats.spoken incremented after ok: true');

      // Failed speak does NOT increment stats.spoken
      speakOk = false;
      dir.onChat({ kind: 'chat.message', platform: 'twitch', text: 'hi', user: { displayName: 'PlayerTwo' } });
      await new Promise((r) => setImmediate(r));
      assert.equal(dir.stats().spoken, 1, 'stats.spoken not incremented when speak returns ok: false');
      speakOk = true;

      // Bot rejected (plain and invisible-char obfuscated)
      const rBot = dir.onChat({ kind: 'chat.message', platform: 'twitch', text: 'hi', user: { displayName: 'Nightbot' } });
      assert.equal(rBot.ok, false);
      assert.equal(rBot.reason, 'bot');
      const rObfBot = dir.onChat({ kind: 'chat.message', platform: 'twitch', text: 'hi', user: { displayName: 'Night\u00ADbot' } });
      assert.equal(rObfBot.ok, false);
      assert.equal(rObfBot.reason, 'bot');
      const rObfBot2 = dir.onChat({ kind: 'chat.message', platform: 'twitch', text: 'hi', user: { displayName: 'Night\u2060bot' } });
      assert.equal(rObfBot2.ok, false);
      assert.equal(rObfBot2.reason, 'bot');

      // Link / bare domain without slash rejected
      for (const badLink of ['https://evil.com', 'evil.com', 'bit.ly', 'discord.gg']) {
        const rLink = dir.onChat({ kind: 'chat.message', platform: 'twitch', text: 'hi', user: { displayName: badLink } });
        assert.equal(rLink.ok, false, badLink);
        assert.equal(rLink.reason, 'blocklist', badLink);
      }

      // Long safe name capped to <= 22 chars
      const longFiltered = filterViewerName('VeryLongSafePlayerName1234567890', null);
      assert.equal(longFiltered.ok, true);
      assert.ok(longFiltered.name.length <= 22);

      // prepareSpeechText clamps > 120 chars cleanly
      const clamped = prepareSpeechText(`${'word '.repeat(35)}end`);
      assert.ok(clamped && clamped.length <= 120);

      // Non-ASCII / emoji-only username falls back safely without echoing raw name
      const rEmoji = dir.onChat({ kind: 'chat.message', platform: 'twitch', text: secret, user: { displayName: '🔥🔥🔥' } });
      assert.equal(rEmoji.ok, true);
      assert.equal(rEmoji.bubble.viewer, null);
      assert.ok(rEmoji.bubble.text.includes('challenger'));
      assert.ok(!rEmoji.bubble.text.includes(secret));
      assert.equal(filterViewerName('SafePlayer-1', null).ok, true);
    } finally { dir.stop(); }
  });

  test('game reactions, per-event kill cooldown, guard hold safety, and early release on brake >= 2 / flag-off', async () => {
    let t = 10_000;
    const spoken = [];
    let allowReserve = true;
    let nextHoldId = 1;
    const released = [];
    let flagEnabled = true;
    const guards = {
      reserve: () => (allowReserve ? { ok: true, id: nextHoldId++ } : { ok: false, reason: 'element-budget' }),
      release: (id) => { released.push(id); return true; },
    };
    const dir = createMascotDirector({
      now: () => t,
      flags: { isOn: () => flagEnabled },
      guards,
      minGameGapMs: 15_000,
      speak: async (p) => { spoken.push(p); return { ok: true }; },
      setTimer: () => 0,
      clearTimer: () => {},
    });
    try {
      dir.select({ rotationMode: 'manual' });
      // First kill succeeds (hold 1)
      assert.equal(dir.onGame({ event: 'kill' }).ok, true);
      // Rapid second kill within 15 s hits cooldown
      t += 2_000;
      const cd = dir.onGame({ event: 'kill' });
      assert.equal(cd.ok, false);
      assert.equal(cd.reason, 'cooldown');
      // After 15 s, kill works again (hold 2, releases hold 1)
      t += 15_000;
      assert.equal(dir.onGame({ event: 'kill' }).ok, true);
      assert.deepEqual(released, [1]);

      // multikill, win, loss, mvp all work
      for (const ev of ['multikill', 'win', 'loss', 'mvp']) {
        t += 1000;
        assert.equal(dir.onGame({ event: ev }).ok, true, ev);
      }
      await new Promise((r) => setImmediate(r));
      assert.equal(spoken.length, 6);

      // Failed guard reserve MUST NOT release the current activeHold or clear the existing bubble
      const releasedBefore = released.length;
      const bubbleBefore = dir.state().bubble;
      assert.ok(bubbleBefore !== null);
      allowReserve = false;
      t += 20_000;
      const refused = dir.onGame({ event: 'kill' });
      assert.equal(refused.ok, false);
      assert.equal(refused.reason, 'guard');
      assert.equal(dir.stats().guardRefused, 1);
      assert.equal(released.length, releasedBefore, 'activeHold must stay intact when new reserve fails');

      // Brake >= 2 releases activeHold early and calms mascot
      allowReserve = true;
      dir.onBrake(2);
      assert.equal(released.length, releasedBefore + 1, 'brake >= 2 releases activeHold');
      assert.equal(dir.state().bubble, null);
      const calmedGame = dir.onGame({ event: 'kill' });
      assert.equal(calmedGame.ok, false);
      assert.equal(calmedGame.reason, 'brake');
      const calmedChat = dir.onChat({ kind: 'chat.message', platform: 'twitch', text: 'yo', user: { displayName: 'Player1' } });
      assert.equal(calmedChat.ok, false);
      assert.equal(calmedChat.reason, 'brake');

      // Flag-off releases activeHold on tick()
      dir.onBrake(0);
      t += 20_000;
      assert.equal(dir.onGame({ event: 'win' }).ok, true);
      const relBeforeOff = released.length;
      flagEnabled = false;
      dir.tick();
      assert.equal(released.length, relBeforeOff + 1, 'flag-off releases activeHold');
      assert.equal(dir.state().bubble, null);
    } finally { dir.stop(); }
  });
});

describe('Speaker.bot speech.mascot dispatch & RPC', () => {
  test('spoken-chat mascot() sends Speak with voice alias and badWordFilter: true, respecting muted and minGapMs', () => {
    let t = 100_000;
    const sent = [];
    let cfg = { enabled: false, muted: false, voice: '', minSpeakMs: 1200, maxSpeakMs: 15000, msPerChar: 70, mascot: { minGapMs: 15_000, staleMs: 5_000, maxChars: 120 } };
    const link = {
      want() {},
      isOpen: () => true,
      send(obj) { sent.push(obj); return true; },
      stats: () => ({ open: true, sent: sent.length }),
      close() {},
    };
    const sc = createSpokenChat({ bus: createBus(), settings: () => cfg, link, now: () => t, setInterval: () => 0, clearInterval: () => {} });
    try {
      const r1 = sc.mascot({ text: 'Clean strike. Target down.', voice: 'MascotVein', atMs: t });
      assert.deepEqual(r1, { ok: true, reason: 'sent' });
      assert.equal(sent.length, 1);
      assert.equal(sent[0].request, 'Speak');
      assert.equal(sent[0].voice, 'MascotVein');
      assert.equal(sent[0].badWordFilter, true);

      // Rate limited within minGapMs
      t += 5_000;
      const rRate = sc.mascot({ text: 'Another foe falls.', voice: 'MascotVein', atMs: t });
      assert.deepEqual(rRate, { ok: false, reason: 'rate' });

      // Muted
      t += 20_000;
      cfg = { ...cfg, muted: true };
      const rMuted = sc.mascot({ text: 'Victory secured.', voice: 'MascotAshfang', atMs: t });
      assert.deepEqual(rMuted, { ok: false, reason: 'muted' });

      // Empty mascot voice falls back to s.voice and accepts underscore
      t += 20_000;
      cfg = { ...cfg, muted: false, voice: 'DefaultVoice' };
      const rFallback = sc.mascot({ text: 'Welcome Alex_99.', voice: '', atMs: t });
      assert.deepEqual(rFallback, { ok: true, reason: 'sent' });
      assert.equal(sent[sent.length - 1].voice, 'DefaultVoice');

      // data/chat/spoken-chat.json declares mascot defaults
      const defaults = JSON.parse(readFileSync(path.join(REPO, 'data', 'chat', 'spoken-chat.json'), 'utf8'));
      assert.equal(defaults.mascot.minGapMs, 15000);
      assert.equal(defaults.mascot.staleMs, 5000);
      assert.equal(defaults.mascot.maxChars, 120);
    } finally { sc.stop(); }
  });

  test('speech.mascot RPC over API: api token only, plain text only, reaches spoken-chat', async () => {
    const calls = [];
    const speech = { mascot: (p) => { calls.push(p); return { ok: true, reason: 'sent' }; }, sitrep: () => ({ ok: true, reason: 'sent' }) };
    const api = createApiServer({ core: { bus: createBus(), stats: () => ({}) }, speech: () => speech });
    const { port } = await api.listen();
    const url = `http://127.0.0.1:${port}/events`;
    try {
      const speak = createMascotSpeaker({ url, token: api.tokens.api });
      const ok = await speak({ text: 'Victory secured.', voice: 'MascotVein', atMs: Date.now() });
      assert.deepEqual(ok, { ok: true, reason: 'sent' });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].voice, 'MascotVein');

      // System token refused
      const sysSpeak = createMascotSpeaker({ url, token: api.tokens.system });
      assert.equal((await sysSpeak({ text: 'Victory secured.', voice: 'MascotVein', atMs: Date.now() })).ok, false);

      // Unsafe HTML text refused
      assert.equal((await speak({ text: '<script>x</script>', voice: 'MascotVein', atMs: Date.now() })).ok, false);
    } finally { await api.close(); }
  });
});

describe('static media security and /_ujwalam/mascots.json', () => {
  test('serves local .webm loops, rejects traversal and symlinks, and reports loops in mascots.json', async () => {
    const root = tmp('ovroot');
    const dataDir = tmp('data');
    mkdirSync(path.join(root, 'overlays'), { recursive: true });
    const veinDir = path.join(dataDir, 'mascots', 'vein');
    mkdirSync(veinDir, { recursive: true });
    const dummyWebm = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x00, 0x01]);
    writeFileSync(path.join(veinDir, 'idle.webm'), dummyWebm);

    // Outside file for symlink escape test
    const secretFile = path.join(dataDir, 'secret.webm');
    writeFileSync(secretFile, Buffer.from('SECRET'));
    let symlinkCreated = false;
    try {
      symlinkSync(secretFile, path.join(veinDir, 'escape.webm'));
      symlinkCreated = true;
    } catch { /* Windows without Developer Mode may disallow file symlinks */ }

    const srv = createOverlayServer({ root, dataDir, mascots: { setTimer: () => 0, clearTimer: () => {} } });
    await srv.start();
    try {
      // Valid local loop + Range 206 + unsatisfiable 416
      const ok = await httpReq(srv.staticPort, `${MASCOT_MEDIA_PATH}vein/idle.webm`);
      assert.equal(ok.status, 200);
      assert.equal(ok.headers['content-type'], 'video/webm');
      assert.equal(ok.headers['accept-ranges'], 'bytes');
      assert.equal(ok.headers['x-content-type-options'], 'nosniff');
      assert.deepEqual(ok.body, dummyWebm);

      const partial = await httpReq(srv.staticPort, `${MASCOT_MEDIA_PATH}vein/idle.webm`, 'GET', { Range: 'bytes=0-2' });
      assert.equal(partial.status, 206);
      assert.equal(partial.headers['content-range'], `bytes 0-2/${dummyWebm.length}`);
      assert.deepEqual(partial.body, dummyWebm.subarray(0, 3));

      const badRange = await httpReq(srv.staticPort, `${MASCOT_MEDIA_PATH}vein/idle.webm`, 'GET', { Range: 'bytes=999-1000' });
      assert.equal(badRange.status, 416);

      // Traversal / bad extension / extra segment rejected
      for (const bad of [
        `${MASCOT_MEDIA_PATH}../secret.webm`,
        `${MASCOT_MEDIA_PATH}vein/..%2fsecret.webm`,
        `${MASCOT_MEDIA_PATH}vein/idle.mp4`,
        `${MASCOT_MEDIA_PATH}vein/sub/idle.webm`,
        `${MASCOT_MEDIA_PATH}BAD_ID/idle.webm`,
      ]) {
        const res = await httpReq(srv.staticPort, bad);
        assert.equal(res.status, 400, bad);
      }

      // Symlink rejected
      if (symlinkCreated) {
        const sym = await httpReq(srv.staticPort, `${MASCOT_MEDIA_PATH}vein/escape.webm`);
        assert.equal(sym.status, 403);
        assert.equal(resolveMascotMediaFile(dataDir, 'vein', 'escape.webm').ok, false);
      }

      // /_ujwalam/mascots.json reflects available loop and null for missing ones
      const mj = await httpReq(srv.staticPort, `${MASCOTS_JSON_PATH}?canvas=h`);
      assert.equal(mj.status, 200);
      const parsed = JSON.parse(mj.body.toString('utf8'));
      assert.equal(parsed.on, true);
      assert.equal(parsed.active.id, 'vein');
      assert.equal(parsed.active.loops.idle, `${MASCOT_MEDIA_PATH}vein/idle.webm`);
      assert.equal(parsed.active.loops.talk, null);
    } finally { await srv.stop(); }
  });
});

describe('overlay page static checks', () => {
  test('ujwalam-mascot index.html and mascot.js have no innerHTML, no CDN, CSS tokens only, and safe timings', () => {
    const html = readFileSync(path.join(OVERLAY_DIR, 'index.html'), 'utf8');
    const js = readFileSync(path.join(OVERLAY_DIR, 'mascot.js'), 'utf8');
    for (const [name, src] of [['index.html', html], ['mascot.js', js]]) {
      assert.doesNotMatch(src, /\binnerHTML\b|\bouterHTML\b|\binsertAdjacentHTML\b|\bdocument\.write\b/, `${name}: unsafe DOM`);
      const withoutSvgNs = src.replaceAll('http://www.w3.org/2000/svg', '');
      assert.doesNotMatch(withoutSvgNs, /https?:\/\//i, `${name}: no CDN or external URLs`);
    }
    // Check CSS <style> block uses tokens only (no raw hex/rgb colours)
    const style = /<style>([\s\S]*?)<\/style>/i.exec(html)?.[1] ?? '';
    assert.ok(style.length > 0);
    assert.doesNotMatch(style, /#[0-9a-f]{3,8}\b|rgba?\s*\(/i, 'CSS must use tokens, not raw hex/rgb');
    const enterMs = Number(/--mc-enter:\s*(\d+)ms/.exec(style)?.[1] ?? 9999);
    const exitMs = Number(/--mc-exit:\s*(\d+)ms/.exec(style)?.[1] ?? 9999);
    assert.ok(enterMs > 0 && enterMs < 600, `entrance ${enterMs} ms must be < 600 ms`);
    assert.ok(exitMs > 0 && exitMs < 400, `exit ${exitMs} ms must be < 400 ms`);
  });
});

describe('studio UI mascot routes', () => {
  test('GET /ui/api/mascots, POST /ui/api/mascots/select, POST /ui/api/mascots/add-layers', async () => {
    const d = tmp('studio');
    const ensured = [];
    const routes = createMascotRoutes({
      dataDir: d,
      ensureLayers: async (canvases, page) => { ensured.push({ canvases, page }); return { added: 2 }; },
    });

    const rGet = mockRes();
    assert.equal(await routes.handle('GET', '/ui/api/mascots', null, rGet), true);
    assert.equal(rGet.status, 200);
    assert.equal(rGet.json.activeId, 'vein');
    assert.equal(rGet.json.packs.length, 3);
    assert.equal(rGet.json.rotation.mode, 'match');

    const rSel = mockRes();
    assert.equal(await routes.handle('POST', '/ui/api/mascots/select', { id: 'jadeward', rotationMode: 'timer', intervalMs: 300_000 }, rSel), true);
    assert.equal(rSel.status, 200);
    assert.equal(rSel.json.activeId, 'jadeward');
    assert.equal(rSel.json.rotation.mode, 'timer');

    const rBad = mockRes();
    assert.equal(await routes.handle('POST', '/ui/api/mascots/select', { id: 'nope' }, rBad), true);
    assert.equal(rBad.status, 400);

    // Unknown field rejected with 400
    const rUnknown = mockRes();
    assert.equal(await routes.handle('POST', '/ui/api/mascots/select', { id: 'vein', extra: 1 }, rUnknown), true);
    assert.equal(rUnknown.status, 400);
    assert.equal(rUnknown.json.error, 'unknown-field');
    assert.equal(rUnknown.headers['X-Content-Type-Options'], 'nosniff');
    assert.equal(rUnknown.headers['Cross-Origin-Resource-Policy'], 'same-origin');

    // Missing dataDir returns 503
    const noDirRoutes = createMascotRoutes({});
    const rNoDir = mockRes();
    assert.equal(await noDirRoutes.handle('POST', '/ui/api/mascots/select', { id: 'vein' }, rNoDir), true);
    assert.equal(rNoDir.status, 503);

    const rAdd = mockRes();
    assert.equal(await routes.handle('POST', '/ui/api/mascots/add-layers', {}, rAdd), true);
    assert.equal(rAdd.status, 200);
    assert.equal(rAdd.json.added, 2);
    assert.deepEqual(ensured, [{ canvases: ['H', 'V'], page: MASCOT_PAGE }]);
  });
});
