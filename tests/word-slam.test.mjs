// SPDX-License-Identifier: GPL-3.0-or-later
// Chat Word Slam director, guards lane, page and studio wiring (D522, WS1-WS3). Synthetic chat only; no ports bound.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadBlocklistJson } from '../services/event-core/moderation/index.mjs';
import { loadDefinitions, DEFAULT_FLAGS_FILE } from '../services/flags/index.mjs';
import {
  createEffectGuards,
  createOverlayBridge,
  createWordSlam,
  DEFAULT_GUARDS_FILE,
  loadGuardConfig,
  loadWordSlamConfig,
  loadWordSlamStyles,
  validateGuardConfig,
  validateWordSlamStyles,
} from '../services/overlay-server/index.mjs';
import { createWordSlamRoutes, WORD_SLAM_PAGE, wordSlamLayers } from '../services/studio-ui/word-slam-routes.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BL = loadBlocklistJson({ localFile: null }).json; // committed list only
const GUARDS = loadGuardConfig(DEFAULT_GUARDS_FILE);
const PAGE_DIR = path.join(REPO, 'services', 'overlay-server', 'pages', 'ujwalam-word-slam');

function rig({ flags = {}, withGuards = true, guardsConfig = GUARDS } = {}) {
  let t = 1_000_000;
  const out = [];
  const timers = [];
  const state = { 'chat-word-slam': true, 'chat-word-slam-sound': true, ...flags };
  let ws = null;
  const guards = withGuards ? createEffectGuards({ config: guardsConfig, now: () => t, onPreempt: (p) => ws.onPreempt(p), onDecision: (r) => ws.onDecision(r) }) : null;
  ws = createWordSlam({
    blocklist: BL, guardsConfig, now: () => t,
    flagOn: (id) => state[id] === true,
    gate: guards ? guards.gate : () => ({ allow: true }),
    publish: (f) => out.push(f),
    setTimer: (fn, ms) => { const h = { fn, at: t + ms, cancelled: false }; timers.push(h); return h; },
    clearTimer: (h) => { if (h) h.cancelled = true; },
  });
  // Fake clock: run the due timers in order (bounded: a test never has more than a few hundred).
  const advance = (ms) => {
    const end = t + ms;
    for (let i = 0; i < 1000; i++) {
      const due = timers.filter((h) => !h.cancelled && h.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      t = Math.max(t, due.at); due.cancelled = true; due.fn();
    }
    t = end;
  };
  let n = 0;
  const chat = (text, user = `u${++n}`, extra = {}) => ws.onChat({ kind: 'chat.message', id: `m${++n}`, platform: 'twitch', user: { pseudoId: user, displayName: 'viewer' }, text, emotes: [], ...extra });
  return { ws, out, guards, state, advance, chat, now: () => t };
}
const pops = (out) => out.filter((f) => f.op === 'pop');

describe('word-slam director', () => {
  test('a word pops on both canvases with its slot rects, style, entrance, tilt and sound inside the safe values', () => {
    const r = rig();
    r.chat('that was INCREDIBLE');
    const [f] = pops(r.out);
    assert.equal(f.word, 'INCREDIBLE');
    assert.equal(f.slot, 'word-slam-a');
    assert.deepEqual(f.rects.h, GUARDS.regions['word-slam-a'].rects[0]);
    assert.deepEqual(f.rects.v, GUARDS.regions['word-slam-a'].rectsV[0]);
    assert.ok(Math.abs(f.tiltDeg) <= 3 && Math.abs(f.jitter.x) <= 0.07 && Math.abs(f.jitter.y) <= 0.07);
    assert.ok(['slam', 'drop', 'stamp-spin', 'glitch-in', 'unfold'].includes(f.entrance));
    assert.ok(['sparks', 'embers', 'shards', 'dust', 'none'].includes(f.particles));
    assert.match(f.accent, /^--[a-z-]+$/);
    assert.deepEqual([f.holdMs, f.enterMs < 600, f.exitMs < 400], [3000, true, true]);
    assert.ok(['tick', 'click', 'whoosh'].includes(f.sound.kind) && f.sound.volume > 0 && f.sound.volume <= 0.3);
    assert.ok(!JSON.stringify(f).includes('viewer'), 'the sender never travels');
  });

  test('pacing: 900 ms between pops, 2 at once, queue of 4 drops the oldest, stale words dropped', () => {
    const r = rig();
    for (const w of ['alpha', 'bravo', 'charlie', 'delta', 'echoes', 'foxtrot']) r.chat(w);
    assert.equal(pops(r.out).length, 1, 'one now');
    assert.equal(r.ws.stats().dropped['queue-full'], 1, '5 waiting, queue 4: the oldest waiting goes');
    r.advance(899);
    assert.equal(pops(r.out).length, 1, 'cooldown 900 ms');
    r.advance(1);
    assert.equal(pops(r.out).length, 2);
    assert.equal(pops(r.out)[1].slot, 'word-slam-b');
    r.advance(1500);
    assert.equal(pops(r.out).length, 2, 'both slots busy: no third at once');
    r.advance(601); // slot a ends after 3000 (the guards count the end ms as busy)
    assert.equal(pops(r.out).length, 3);
    r.advance(10_000);
    assert.ok(r.ws.stats().dropped.stale >= 1, 'words older than jobTtlMs never pop late');
  });

  test('per-viewer cooldown 4 s', () => {
    const r = rig();
    r.chat('amazing', 'same');
    r.chat('wonderful', 'same');
    assert.equal(r.ws.stats().dropped['user-cooldown'], 1);
    r.advance(4000);
    r.chat('fantastic', 'same');
    assert.equal(r.ws.stats().accepted, 2);
  });

  test('flag off: nothing pops and pops on screen clear; switching back on works live', () => {
    const r = rig();
    r.chat('amazing');
    r.state['chat-word-slam'] = false;
    r.chat('wonderful');
    assert.equal(pops(r.out).length, 1);
    assert.ok(r.out.some((f) => f.op === 'clear'));
    r.state['chat-word-slam'] = true;
    r.advance(5000);
    r.chat('fantastic');
    assert.equal(pops(r.out).length, 2);
  });

  test('sound flag off -> sound null; brake 2 pauses and clears', () => {
    const r = rig({ flags: { 'chat-word-slam-sound': false } });
    r.chat('amazing');
    assert.equal(pops(r.out)[0].sound, null);
    r.ws.onBrake(2);
    assert.equal(r.out.at(-1).op, 'clear');
    r.advance(5000);
    r.chat('wonderful');
    assert.equal(pops(r.out).length, 1);
    r.ws.onBrake(0);
    r.chat('fantastic');
    assert.equal(pops(r.out).length, 2);
  });

  test('a takeover pauses Word Slam for its length (guards decision) and clears the screen', () => {
    const r = rig();
    r.chat('amazing');
    assert.equal(r.guards.gate({ name: 'lfx-takeover', source: 'game' }).allow, true);
    assert.ok(r.out.some((f) => f.op === 'clear' || (f.op === 'off' && f.slot === 'word-slam-a')));
    r.chat('wonderful');
    assert.equal(pops(r.out).length, 1, 'paused');
    r.advance(GUARDS.effects['lfx-takeover'].durationMs + 1);
    r.chat('fantastic');
    assert.equal(pops(r.out).length, 2, 'resumes after the takeover');
  });

  test('its own budget lane: word slam never spends the shared budget, and the lane caps it', () => {
    const r = rig();
    const before = r.guards.stats().budgetUsed;
    r.chat('amazing');
    assert.equal(r.guards.stats().budgetUsed, before);
    assert.equal(r.guards.stats().laneUsed['word-slam'], 1);
    const cfg = structuredClone(GUARDS);
    cfg.lanes['word-slam'].maxPerMinute = 1;
    const r2 = rig({ guardsConfig: validateGuardConfig(cfg) });
    r2.chat('amazing');
    r2.advance(3500);
    r2.chat('wonderful');
    assert.equal(pops(r2.out).length, 1);
    assert.ok(r2.ws.stats().refused.budget >= 1);
  });

  test('styles: seeded weighted pick, never one of the last 3', () => {
    const run = () => {
      const r = rig({ withGuards: false });
      for (let i = 0; i < 40; i++) { r.chat(`word${'x'.repeat(i % 5)}abc`, `v${i}`); r.advance(3100); }
      return pops(r.out).map((f) => f.style);
    };
    const s = run();
    assert.ok(s.length >= 30);
    for (let i = 3; i < s.length; i++) assert.ok(!s.slice(i - 3, i).includes(s[i]), `no repeat of last 3 at ${i}`);
    assert.ok(new Set(s).size >= 6, 'many styles appear');
    assert.deepEqual(run(), s, 'same seed, same order');
  });

  test('keyword pops carry the keyword word, accent, tilt and sound', () => {
    const r = rig();
    r.chat('!gg');
    const f = pops(r.out)[0];
    assert.deepEqual([f.word, f.keyword, f.accent, f.tiltDeg, f.sound.kind], ['GG!', true, '--brass', -2, 'tick']);
  });

  test('removeByMessage / removeByUser take a pop down and drop queued words (no live events yet: unwired)', () => {
    const r = rig();
    r.ws.onChat({ kind: 'chat.message', id: 'del-me', platform: 'twitch', user: { pseudoId: 'x1' }, text: 'amazing' });
    r.ws.onChat({ kind: 'chat.message', id: 'm2', platform: 'twitch', user: { pseudoId: 'x2' }, text: 'wonderful' });
    assert.equal(r.ws.removeByMessage('del-me'), 1);
    assert.deepEqual(r.out.at(-1), { op: 'off', seq: 1, slot: 'word-slam-a' });
    assert.equal(r.ws.removeByUser('twitch:x2'), 1, 'queued word gone');
    r.advance(2000);
    assert.equal(pops(r.out).length, 1);
  });

  test('blocked, link and command messages never pop', () => {
    const r = rig();
    for (const t of ['total shit play', 'go to example dot com', '!uptime', 'https://example.test', '12345']) r.chat(t);
    assert.equal(pops(r.out).length, 0);
  });
});

describe('word-slam data and registry', () => {
  test('presets: at least 8, the legacy one pending parity, values inside the config limits', () => {
    const cfg = loadWordSlamConfig();
    const styles = loadWordSlamStyles(cfg);
    assert.ok(styles.length >= 8);
    const files = readdirSync(path.join(REPO, 'registry', 'presets')).filter((f) => f.startsWith('word-slam-'));
    const presets = files.map((f) => JSON.parse(readFileSync(path.join(REPO, 'registry', 'presets', f), 'utf8')));
    const legacy = presets.find((p) => p.id === 'word-slam-vanguard-plate');
    assert.equal(legacy.parity, 'pending');
    assert.equal(legacy.legacySource, 'legacy/spark/comic-pop.html');
    for (const p of presets) {
      assert.ok(p.similar.length >= 1, `${p.id} similar`);
      assert.equal(p.tags.flashes, 'none', `${p.id} no flashes`);
    }
    const fn = JSON.parse(readFileSync(path.join(REPO, 'registry', 'functions', 'text-slam.json'), 'utf8'));
    assert.equal(fn.version, '0.2.0');
    assert.equal(fn.format, 'html');
    assert.deepEqual(fn.params.schema.properties.style.enum.slice().sort(), styles.map((s) => s.style).sort());
    assert.throws(() => validateWordSlamStyles([{ ...presets[0], params: { ...presets[0].params, tiltMaxDeg: 9 } }], cfg), /tiltMaxDeg/);
    assert.throws(() => validateWordSlamStyles([{ ...presets[0], params: { ...presets[0].params, entrances: ['explode'] } }], cfg), /entrances/);
  });

  test('guards: two low-priority slots on the word-slam lane, regions clear of HUD zones, V safe area, each other and the spotlight', () => {
    for (const s of ['word-slam-a', 'word-slam-b']) {
      const e = GUARDS.effects[s];
      assert.deepEqual([e.priority, e.lane, e.interruptible, e.onOverlap, e.heavy, e.flashes.length], [10, 'word-slam', true, 'drop', true, 0]);
    }
    const hit = (a, b) => a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3];
    const A = GUARDS.regions['word-slam-a']; const B = GUARDS.regions['word-slam-b'];
    assert.ok(!hit(A.rects[0], B.rects[0]) && !hit(A.rectsV[0], B.rectsV[0]), 'slots never overlap');
    // CODM HUD zones (data/games/codm/hud-zones.json, H fractions, unverified): score/timer, minimap, right controls, left fire, bottom centre
    const HUD = [[0.26, 0, 0.34, 0.26], [0.76, 0, 0.16, 0.2], [0.79, 0.2, 0.13, 0.77], [0.09, 0.38, 0.24, 0.47], [0.33, 0.83, 0.34, 0.17]];
    for (const r of [A.rects[0], B.rects[0]]) {
      assert.ok(!hit(r, GUARDS.regions['chat-spotlight'].rects[0]), 'H clear of spotlight');
      for (const z of HUD) assert.ok(!hit(r, z), `H clear of HUD ${z}`);
    }
    for (const r of [A.rectsV[0], B.rectsV[0]]) {
      assert.ok(r[1] >= 220 / 1920 && r[1] + r[3] <= 1 - 420 / 1920 && r[0] + r[2] <= 1 - 140 / 1080, 'V safe area');
      assert.ok(!hit(r, GUARDS.regions['chat-spotlight'].rectsV[0]) && !hit(r, GUARDS.regions['lfx-clutch'].rectsV[0]), 'V clear of spotlight and clutch');
    }
  });

  test('guards lane config is validated', () => {
    const bad = structuredClone(GUARDS);
    bad.effects['word-slam-a'].lane = 'nope';
    assert.throws(() => validateGuardConfig(bad), /unknown lane/);
    const bad2 = structuredClone(GUARDS);
    bad2.lanes['word-slam'].maxPerMinute = 0;
    assert.throws(() => validateGuardConfig(bad2), /lane word-slam/);
  });

  test('flags: chat-word-slam and its sound are ON by D522, on the chat Settings page', () => {
    const defs = loadDefinitions(DEFAULT_FLAGS_FILE);
    for (const id of ['chat-word-slam', 'chat-word-slam-sound']) {
      const d = defs.find((x) => x.id === id);
      assert.deepEqual([d.default, d.onBy, d.page, d.setting], [true, 'D522', 'chat', true], id);
    }
    assert.match(defs.find((x) => x.id === 'chat-word-slam').description, /exception to the rule that new features ship off/);
  });

  test('fx-test lists both slots', () => {
    const fx = JSON.parse(readFileSync(path.join(REPO, 'data', 'effects', 'fx-test.json'), 'utf8'));
    for (const s of ['word-slam-a', 'word-slam-b']) assert.equal(fx.pages[s].rel, 'ujwalam-word-slam/index.html');
  });
});

describe('word-slam page and wiring', () => {
  const html = readFileSync(path.join(PAGE_DIR, 'index.html'), 'utf8');
  const js = readFileSync(path.join(PAGE_DIR, 'wordslam.js'), 'utf8');

  test('safe DOM, no CDN, tokens only, sound on H only, loopback feed only', () => {
    const code = js.replace(/^\s*\/\/.*$/gm, '') + html.replace(/<!--[\s\S]*?-->/g, ''); // comments may name what is banned
    assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/.test(code));
    assert.ok(!/https?:\/\//.test(js + html.replace(/<!--[\s\S]*?-->/g, '')), 'no remote URLs');
    assert.ok(!/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/.test(html.replace(/<!--[\s\S]*?-->/g, '')), 'colours come from tokens');
    assert.match(js, /textContent/);
    assert.match(js, /if \(V \|\| MANUAL \|\| brake >= 2/, 'sound never on V, in tests or under brake 2');
    assert.match(js, /host === '127\.0\.0\.1' \|\| host === 'localhost'/);
    assert.match(js, /f\.type === 'wordslam'/);
    assert.match(js, /ENTER_MAX = 580/);
    assert.match(js, /EXIT_MAX = 380/);
    assert.match(js, /top: 220 \/ 1920, bottom: 1 - 420 \/ 1920, right: 1 - 140 \/ 1080/);
    assert.match(html, /\.\.\/\.\.\/brand\/tokens\.css/);
  });

  test('every preset style has CSS on the page', () => {
    const styles = loadWordSlamStyles(loadWordSlamConfig()).map((s) => s.style);
    for (const s of styles) { assert.ok(html.includes(`.ws-${s} `), `css for ${s}`); assert.ok(js.includes(`'${s}'`), `js knows ${s}`); }
  });

  test('bridge: wordslam frames go to the effects scope only', () => {
    const bridge = createOverlayBridge();
    const eff = []; const disp = [];
    const conn = (b) => ({ closed: false, socket: { writableLength: 0 }, send: (s) => b.push(JSON.parse(s)), close() {}, onClose() {}, onText() {} });
    bridge.addClient(conn(eff), 'effects');
    bridge.addClient(conn(disp), 'display');
    bridge.publishWordSlam({ op: 'pop', seq: 1, slot: 'word-slam-a', word: 'GG!' });
    assert.ok(eff.some((f) => f.type === 'wordslam'));
    assert.ok(!disp.some((f) => f.type === 'wordslam'));
  });

  test('studio route adds the H and V layers through ensureLayers and reports presence', async () => {
    const calls = [];
    const routes = createWordSlamRoutes({ ensureLayers: async (c, p) => { calls.push([c, p]); return { added: 2 }; } });
    let code = 0; let body = '';
    const res = { writeHead: (c) => { code = c; }, end: (b) => { body = b; } };
    assert.equal(await routes.handle('POST', '/ui/api/word-slam/add-layers', {}, res), true);
    assert.deepEqual(calls, [[['H', 'V'], WORD_SLAM_PAGE]]);
    assert.deepEqual([code, JSON.parse(body)], [200, { ok: true, added: 2 }]);
    assert.equal(await routes.handle('GET', '/ui/api/word-slam', null, res), true);
    assert.deepEqual(JSON.parse(body), { canvases: { H: false, V: false } });
    const doc = { activeScene: 's', overlays: [{ id: 'o', file: { base: 'overlays', rel: WORD_SLAM_PAGE.rel } }], scenes: [{ id: 's', layers: [{ type: 'browser', source: { overlay: 'o', query: 'canvas=h' } }] }] };
    assert.deepEqual(wordSlamLayers(doc), { H: true, V: false });
  });

  test('overlay server and studio wire it the same way as Chat Spotlight', () => {
    const idx = readFileSync(path.join(REPO, 'services', 'overlay-server', 'index.mjs'), 'utf8');
    assert.match(idx, /wordSlam\?\.onPreempt\(p\)/);
    assert.match(idx, /wordSlam\?\.onDecision\(row\)/);
    assert.match(idx, /wordSlam\?\.onBrake\(v\.level\)/);
    assert.match(idx, /name: 'word-slam', kinds: \['chat\.message'\]/);
    const srv = readFileSync(path.join(REPO, 'services', 'studio-ui', 'server.mjs'), 'utf8');
    assert.match(srv, /wordSlamRoutes\.handle\('GET'/);
    assert.match(srv, /wordSlamRoutes\.handle\('POST'/);
    const qml = readFileSync(path.join(REPO, 'app', 'studio', 'qml', 'SettingsChat.qml'), 'utf8');
    assert.match(qml, /Api\.post\("ui\/api\/word-slam\/add-layers"/);
    assert.match(qml, /fid: "chat-word-slam"/);
  });
});
