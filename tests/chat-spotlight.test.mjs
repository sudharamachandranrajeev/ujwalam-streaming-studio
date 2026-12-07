// SPDX-License-Identifier: GPL-3.0-or-later
// Chat Spotlight tests (D507, CS1 + CS2): fail-closed moderation & privacy, local CPU relevance scorer,
// keyword extraction (including Malayalam combining marks), rarity tiers, seeded style rotation,
// manual pin/clear/mode, preemption, stream brake L2, H-only sound gating, zero innerHTML/CDN,
// geometric clearance from cameras/mascots/Live FX, and /display-only bridge scope isolation.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  capText,
  classifyRarity,
  createChatSpotlight,
  createEffectGuards,
  createOverlayBridge,
  DEFAULT_GUARDS_FILE,
  DEFAULT_SPOTLIGHT_FILE,
  extractKeyword,
  hasPii,
  LINKISH,
  loadChatSpotlightConfig,
  loadGuardConfig,
  loadMascotPacks,
  scoreCandidate,
  validateChatSpotlightConfig,
} from '../services/overlay-server/index.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');

function makeRig(opts = {}) {
  let t = 1_000_000;
  const published = [];
  const flagsState = {
    'chat-spotlight': true,
    'chat-spotlight-sound': true,
    'chat-spotlight-neural': true,
    'chat-spotlight-comms': true,
    'chat-spotlight-esports': true,
    'chat-spotlight-comic': true,
    'chat-spotlight-rarity': true,
    'chat-spotlight-spark': true,
    ...(opts.flags ?? {}),
  };
  const timers = [];
  const setTimer = (fn, ms) => {
    const h = { fn, at: t + ms, cancelled: false };
    timers.push(h);
    return h;
  };
  const clearTimer = (h) => { if (h) h.cancelled = true; };
  const guards = opts.withGuards
    ? createEffectGuards({ config: loadGuardConfig(DEFAULT_GUARDS_FILE), now: () => t })
    : null;
  const cs = createChatSpotlight({
    now: () => t,
    setTimer,
    clearTimer,
    flagOn: (id) => flagsState[id] === true,
    gate: guards ? guards.gate : opts.gate,
    extend: guards ? (name, ms) => guards.extend(name, ms) : undefined,
    publish: (f) => published.push(f),
    flushDelayMs: opts.flushDelayMs ?? 1200,
    ...(opts.extra ?? {}),
  });
  if (guards) guards.setDeliver((e) => cs.deliver(e.name));
  const adv = (ms) => {
    t += ms;
    for (let guard = 0; guard < 50; guard++) {
      const idx = timers.findIndex((x) => !x.cancelled && x.at <= t);
      if (idx < 0) break;
      const item = timers.splice(idx, 1)[0];
      if (!item.cancelled) item.fn();
    }
    guards?.tick();
  };
  return { cs, published, flagsState, guards, adv, get t() { return t; } };
}

describe('config & validation', () => {
  test('committed data/effects/chat-spotlight.json validates and has all 6 styles + safe sound cap', () => {
    const cfg = loadChatSpotlightConfig(DEFAULT_SPOTLIGHT_FILE);
    assert.equal(cfg.version, 1);
    assert.equal(cfg.styles.length, 6);
    assert.ok(cfg.sound.volume <= 0.35);
    assert.match(cfg.sound.url, /^\/_ujwalam\/kill-sounds\//);
  });

  test('validateChatSpotlightConfig rejects bad version, loud sound, bad sound URL, empty styles', () => {
    const base = () => JSON.parse(readFileSync(DEFAULT_SPOTLIGHT_FILE, 'utf8'));
    for (const mutate of [
      (c) => { c.version = 2; },
      (c) => { c.sound.volume = 0.8; },
      (c) => { c.sound.url = 'https://cdn.example/ping.ogg'; },
      (c) => { c.styles = []; },
      (c) => { c.recentMax = 0; },
      (c) => { c.recentMax = 500; },
    ]) {
      const c = base();
      mutate(c);
      assert.throws(() => validateChatSpotlightConfig(c), RangeError);
    }
  });
});

describe('moderation, hygiene & privacy (fail-closed)', () => {
  test('drops bots, links, obfuscated domains, commands, emote-only spam and PII', () => {
    const r = makeRig();
    const cases = [
      [{ platform: 'twitch', user: { displayName: 'Nightbot' }, text: 'Follow the channel today!' }, 'bot'],
      [{ platform: 'twitch', user: { displayName: 'Stream\u200BElements' }, text: 'Check out the merch store' }, 'bot'],
      [{ platform: 'youtube', user: { displayName: 'Viewer1' }, text: 'Check https://spam.example/win' }, 'link'],
      [{ platform: 'youtube', user: { displayName: 'Viewer2' }, text: 'Visit www.free-skins.gg right now' }, 'link'],
      [{ platform: 'kick', user: { displayName: 'Viewer3' }, text: 'Go to shady dot com for prizes' }, 'link'],
      [{ platform: 'twitch', user: { displayName: 'Viewer4' }, text: '!loadout please' }, 'command'],
      [{ platform: 'twitch', user: { displayName: 'Viewer5' }, text: '/me waves hello' }, 'command'],
      [{ platform: 'twitch', user: { displayName: 'Viewer6' }, text: ':kappa: :pog: !!!' }, 'emote-only'],
      [{ platform: 'youtube', user: { displayName: 'Viewer7' }, text: 'Email me at leak@example.com right now' }, 'pii'],
      [{ platform: 'youtube', user: { displayName: 'Viewer8' }, text: 'My IP is 192.168.1.42 join me' }, 'pii'],
      [{ platform: 'kick', user: { displayName: 'Viewer9' }, text: 'Call me 555-867-5309 after match' }, 'pii'],
      // HIGH 1 regressions: 1-char domains, hxxp, bracketed dots, fullwidth commands, Indian 5+5 phone, displayName PII/link/compact-bot
      [{ platform: 'twitch', user: { displayName: 'Viewer10' }, text: 'Follow me on x.com right now' }, 'link'],
      [{ platform: 'twitch', user: { displayName: 'Viewer11' }, text: 'Check hxxps://bad.test/abc now' }, 'link'],
      [{ platform: 'twitch', user: { displayName: 'Viewer12' }, text: 'Visit site[.]com or site(.)gg now' }, 'link'],
      [{ platform: 'youtube', user: { displayName: 'Viewer13' }, text: '\uFF01loadout please' }, 'command'],
      [{ platform: 'youtube', user: { displayName: 'Viewer14' }, text: '\uFF0Fme waves hello' }, 'command'],
      [{ platform: 'youtube', user: { displayName: 'Viewer15' }, text: 'WhatsApp +91 98765 43210 right now' }, 'pii'],
      [{ platform: 'youtube', user: { displayName: 'Viewer16' }, text: 'Reach me at 98765 43210 after stream' }, 'pii'],
      [{ platform: 'twitch', user: { displayName: 'N.i.g.h.t.b.o.t' }, text: 'Hello everyone!' }, 'bot'],
      [{ platform: 'twitch', user: { displayName: 'promo_x.com' }, text: 'Great gameplay today!' }, 'bad-name'],
      [{ platform: 'twitch', user: { displayName: 'user@example.com' }, text: 'Great gameplay today!' }, 'bad-name'],
    ];
    for (const [ev, reason] of cases) {
      const res = r.cs.onChat(ev);
      assert.equal(res.ok, false, `expected drop (${reason})`);
      assert.equal(res.reason, reason);
    }
    assert.equal(r.cs.recent().length, 0, 'dropped messages never enter recent ring');
    assert.equal(hasPii('safe message about loadout'), false);
    assert.equal(LINKISH.test('plain chat message'), false);
  });

  test('caps displayName <= 22 chars and text <= 140 chars at word boundary', () => {
    const r = makeRig({ flushDelayMs: 0 });
    const longName = 'VeryLongDisplayNameExceedingLimit12345';
    const longText = 'What attachments and perk setup are you running on that assault rifle because the recoil control looks super steady across long range fights in ranked lobbies?';
    const res = r.cs.onChat({ platform: 'twitch', user: { displayName: longName, roles: ['subscriber'] }, text: longText });
    assert.equal(res.ok, true);
    assert.equal(r.published.length, 1);
    assert.ok(r.published[0].user.length <= 22);
    assert.ok(r.published[0].text.length <= 140);
    assert.ok(r.published[0].text.endsWith('\u2026'));

    // LOW capText regression: never splits UTF-16 surrogate pairs (emojis)
    const emojiStr = '🔥'.repeat(80);
    const capped = capText(emojiStr, 20);
    assert.equal([...capped].length, 20);
    assert.equal(/[\uD800-\uDFFF]/.test(capped.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, '')), false, 'no lone UTF-16 surrogate');
  });

  test('overlay page uses zero innerHTML, zero CDN URLs and zero hardcoded hex colours', () => {
    const stripComments = (s) => s.replace(/<!--[\s\S]*?-->/g, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"\\])\/\/.*$/gm, '$1');
    const html = stripComments(readFileSync(path.join(REPO, 'services', 'overlay-server', 'pages', 'ujwalam-chat-spotlight', 'index.html'), 'utf8'));
    const js = stripComments(readFileSync(path.join(REPO, 'services', 'overlay-server', 'pages', 'ujwalam-chat-spotlight', 'spotlight.js'), 'utf8'));
    for (const [name, src] of [['index.html', html], ['spotlight.js', js]]) {
      assert.doesNotMatch(src, /innerHTML|outerHTML|insertAdjacentHTML/i, `${name} has no unsafe DOM sink`);
      assert.doesNotMatch(src, /https?:\/\//i, `${name} has no CDN or external URL`);
      assert.doesNotMatch(src, /#[0-9a-fA-F]{3,8}\b/, `${name} uses CSS tokens only, no hex literals`);
    }
  });
});

describe('scorer ranking, cooldowns & no-repeat', () => {
  test('ranks question + substance above plain chatter inside sliding window', () => {
    const r = makeRig({ flushDelayMs: 1200 });
    r.cs.onChat({ platform: 'twitch', user: { displayName: 'PlainUser', roles: [] }, text: 'nice game today my friend' });
    r.adv(200);
    r.cs.onChat({ platform: 'youtube', user: { displayName: 'CuriousOne', roles: [] }, text: 'What loadout and sens are you using right now?' });
    r.adv(1100);
    assert.equal(r.published.length, 1);
    assert.equal(r.published[0].user, 'CuriousOne');
    assert.equal(r.published[0].rarity, 'rare');
  });

  test('gameplay-moment boost applies within 8 s of onGame and expires after', () => {
    const cfg = loadChatSpotlightConfig();
    const cand = { text: 'insane shot right there', roles: [], superchat: false, userKey: 'twitch:a' };
    const boosted = scoreCandidate(cand, { nowMs: 15_000, lastGameAt: 10_000, recentUsers: [], cfg });
    const expired = scoreCandidate(cand, { nowMs: 20_000, lastGameAt: 10_000, recentUsers: [], cfg });
    assert.equal(boosted.isGameMoment, true);
    assert.equal(expired.isGameMoment, false);
    assert.equal(boosted.score - expired.score, cfg.weights.gameMoment);
  });

  test('enforces global cooldown (10 s), per-user cooldown (30 s), no-repeat-last-3-users and duplicate suppression', () => {
    const r = makeRig({ flushDelayMs: 0 });
    // 1st message from UserA -> shown at t=1_000_000
    r.cs.onChat({ platform: 'twitch', user: { displayName: 'UserA', roles: ['moderator'] }, text: 'What gun build are you running?' });
    assert.equal(r.published.length, 1);

    // 5 s later: still active / in global cooldown -> not shown yet
    r.adv(5000);
    r.cs.onChat({ platform: 'twitch', user: { displayName: 'UserB', roles: ['moderator'] }, text: 'Which class setup works best here?' });
    assert.equal(r.published.length, 1);

    // Advance past global cooldown (10 s from start) -> UserB fires
    r.adv(6000);
    assert.equal(r.published.length, 2);
    assert.equal(r.published[1].user, 'UserB');

    // Duplicate text from UserC is suppressed
    r.adv(11000);
    r.cs.onChat({ platform: 'twitch', user: { displayName: 'UserC', roles: ['moderator'] }, text: 'What gun build are you running?' });
    assert.equal(r.published.length, 2, 'duplicate text suppressed');

    // Same UserA within 30 s per-user cooldown is suppressed
    r.cs.onChat({ platform: 'twitch', user: { displayName: 'UserA', roles: ['moderator'] }, text: 'What attachments on the sniper?' });
    assert.equal(r.published.length, 2, 'per-user cooldown blocks UserA');

    // After 30 s, UserA + fresh UserD compete with equal base score -> fresh UserD wins (noRepeatUsers)
    r.adv(20000);
    const r2 = makeRig({ flushDelayMs: 1000 });
    r2.cs.onChat({ platform: 'twitch', user: { displayName: 'RepeatUser', roles: ['vip'] }, text: 'What loadout is best on Crash?' });
    r2.adv(1100);
    assert.equal(r2.published[0].user, 'RepeatUser');
    r2.adv(35000);
    r2.cs.onChat({ platform: 'twitch', user: { displayName: 'RepeatUser', roles: ['vip'] }, text: 'What hud layout do you prefer?' });
    r2.cs.onChat({ platform: 'twitch', user: { displayName: 'FreshUser', roles: ['vip'] }, text: 'What sens settings do you prefer?' });
    r2.adv(1100);
    assert.equal(r2.published[1].user, 'FreshUser', 'fresh viewer beats recently spotlighted viewer');
  });
});

describe('keyword extraction, rarity tiers & style rotation', () => {
  test('extractKeyword prefers praise/cues, skips stopwords, preserves Malayalam combining marks', () => {
    const cfg = loadChatSpotlightConfig();
    assert.equal(extractKeyword('that was a clutch play', cfg), 'CLUTCH');
    assert.equal(extractKeyword('what is your loadout today', cfg), 'LOADOUT');
    const ml = extractKeyword('അത് കളി', cfg);
    assert.ok(ml === 'അത്' || ml === 'കളി', `Malayalam combining marks preserved: ${ml}`);
  });

  test('classifyRarity maps viewer/question/sub/mod/pinned to common/rare/epic/legendary', () => {
    assert.equal(classifyRarity({ roles: [] }), 'common');
    assert.equal(classifyRarity({ roles: [], isQuestion: true }), 'rare');
    assert.equal(classifyRarity({ roles: [], isGameMoment: true }), 'rare');
    assert.equal(classifyRarity({ roles: ['subscriber'] }), 'epic');
    assert.equal(classifyRarity({ roles: ['vip'] }), 'epic');
    assert.equal(classifyRarity({ roles: ['moderator'] }), 'legendary');
    assert.equal(classifyRarity({ roles: [], pinned: true }), 'legendary');
    assert.equal(classifyRarity({ roles: [], superchat: true }), 'legendary');
  });

  test('seeded style rotation never repeats consecutively and honours fixed/theme modes', () => {
    const r = makeRig({ flushDelayMs: 0 });
    const seen = [];
    for (let i = 0; i < 6; i++) {
      r.cs.onChat({ platform: 'twitch', user: { displayName: `User${i}`, roles: ['moderator'] }, text: `Question number ${i} about loadout?` });
      seen.push(r.published[r.published.length - 1].style);
      r.adv(12000);
    }
    for (let i = 1; i < seen.length; i++) {
      assert.notEqual(seen[i], seen[i - 1], 'no consecutive style repeat');
    }

    r.cs.setStyleMode('fixed', 'cs-kinetic-comic');
    r.cs.onChat({ platform: 'twitch', user: { displayName: 'FixedUser', roles: ['moderator'] }, text: 'How do you aim so fast?' });
    assert.equal(r.published[r.published.length - 1].style, 'cs-kinetic-comic');

    r.cs.setStyleMode('theme');
    r.cs.setTheme('tactical-mission');
    r.adv(12000);
    r.cs.onChat({ platform: 'twitch', user: { displayName: 'ThemeUser', roles: ['moderator'] }, text: 'Which optic works best?' });
    assert.equal(r.published[r.published.length - 1].style, 'cs-tactical-comms');
  });
});

describe('manual override, preemption, brake, live reset & audio gating', () => {
  test('manual pin uses priority 75 + 10s hold, still runs moderation, and clear() sends off: true', () => {
    const r = makeRig({ flushDelayMs: 0 });
    r.cs.setMode('manual');
    const chatRes = r.cs.onChat({ platform: 'youtube', user: { displayName: 'CleanFan', roles: [] }, text: 'Great stream tonight!' });
    assert.equal(chatRes.ok, true);
    assert.equal(r.published.length, 0, 'manual mode does not auto-publish');

    // Pin by recent id
    const pinRes = r.cs.pin(chatRes.id);
    assert.equal(pinRes.ok, true);
    assert.equal(pinRes.frame.pinned, true);
    assert.equal(pinRes.frame.priority, 75);
    assert.equal(pinRes.frame.holdMs, 10000);

    // Pin still drops unsafe links fail-closed
    const badPin = r.cs.pin({ platform: 'twitch', user: { displayName: 'Spammer' }, text: 'Visit https://bad.example now' });
    assert.equal(badPin.ok, false);
    assert.equal(badPin.reason, 'link');

    // Clear emits off: true
    r.cs.clear();
    assert.equal(r.published[r.published.length - 1].off, true);

    // Paused mode refuses pin and auto
    r.cs.setMode('paused');
    assert.equal(r.cs.pin(chatRes.id).reason, 'paused');
  });

  test('preemption, brake L2, sound flag gating and onLiveState reset', () => {
    const r = makeRig({ flushDelayMs: 0 });
    r.cs.onChat({ platform: 'twitch', user: { displayName: 'Alpha', roles: ['moderator'] }, text: 'What loadout is that?' });
    assert.ok(r.published[0].sound?.url.startsWith('/_ujwalam/kill-sounds/'));
    assert.ok(r.published[0].sound.volume <= 0.35);

    // Preemption sends off: true
    r.cs.onPreempt({ name: 'chat-spotlight', by: 'lfx-hype-level' });
    assert.equal(r.published[r.published.length - 1].off, true);

    // Sound flag off omits sound
    r.flagsState['chat-spotlight-sound'] = false;
    r.adv(12000);
    r.cs.onChat({ platform: 'twitch', user: { displayName: 'Beta', roles: ['moderator'] }, text: 'Which sens do you use?' });
    assert.equal(r.published[r.published.length - 1].sound, undefined);

    // Brake L2 clears active auto card and pauses new auto cards
    r.cs.onBrake(2);
    assert.equal(r.published[r.published.length - 1].off, true);
    const before = r.published.length;
    r.adv(12000);
    r.cs.onChat({ platform: 'twitch', user: { displayName: 'Gamma', roles: ['moderator'] }, text: 'What hud layout is best?' });
    assert.equal(r.published.length, before, 'brake L2 pauses auto spotlight');

    // onLiveState resets recent ring and cooldowns
    r.cs.onBrake(0);
    assert.ok(r.cs.recent().length > 0);
    r.cs.onLiveState(true);
    assert.equal(r.cs.recent().length, 0);
  });

  test('overlay spotlight.js gates audio playback strictly to H canvas (!V), enforces allowFlash(), and respects sbPath', () => {
    const js = readFileSync(path.join(REPO, 'services', 'overlay-server', 'pages', 'ujwalam-chat-spotlight', 'spotlight.js'), 'utf8');
    assert.match(js, /if\s*\(\s*V\s*\|\|/, 'audio ping skips V canvas');
    assert.match(js, /SAFE_SOUND_URL/);
    assert.match(js, /0\.35/);
    assert.match(js, /if\s*\(\s*!allowFlash\(\)\s*\)\s*return\s+false/, 'HIGH 4: enforces allowFlash() return value');
    assert.doesNotMatch(js, /port\s*\+\s*['"]\/display['"]/, 'HIGH 5: does not hardcode /display');
    assert.match(js, /q\.get\(['"]sbPath['"]\)/, 'HIGH 5: respects sbPath query param');
  });

  test('HIGH 2 & HIGH 3: pin uses chat-spotlight-pin guard (priority 75, 10.5 s), checks extend(), and cancels pending cues on mode/brake', () => {
    const gatedNames = [];
    let extendOk = false;
    const r = makeRig({
      flushDelayMs: 0,
      gate: (e) => { gatedNames.push(e.name); return { allow: true }; },
      extra: { extend: () => extendOk },
    });
    // Auto message -> gates chat-spotlight
    r.cs.onChat({ platform: 'twitch', user: { displayName: 'AutoUser', roles: ['moderator'] }, text: 'What loadout is that?' });
    assert.deepEqual(gatedNames, ['chat-spotlight']);

    // Rapid pin while active when extend() returns false -> MUST fall back to gate('chat-spotlight-pin')
    const p1 = r.cs.pin({ platform: 'twitch', user: { displayName: 'PinUser' }, text: 'Pinned message while active' });
    assert.equal(p1.ok, true);
    assert.deepEqual(gatedNames, ['chat-spotlight', 'chat-spotlight-pin']);

    // Rapid pin while active when extend() returns true -> swaps without extra gate call
    extendOk = true;
    const p2 = r.cs.pin({ platform: 'twitch', user: { displayName: 'PinUser2' }, text: 'Second pinned message' });
    assert.equal(p2.ok, true);
    assert.equal(gatedNames.length, 2);

    // HIGH 3: queued auto pendingCue is cancelled on setMode('manual') and onBrake(2)
    const rQ = makeRig({ flushDelayMs: 0, gate: () => ({ allow: false, reason: 'queued' }) });
    rQ.cs.onChat({ platform: 'twitch', user: { displayName: 'Q1', roles: ['moderator'] }, text: 'What loadout do you prefer?' });
    rQ.cs.setMode('manual');
    assert.equal(rQ.cs.deliver('chat-spotlight'), false, 'queued auto cue cancelled by manual mode');

    rQ.cs.setMode('auto');
    rQ.cs.onChat({ platform: 'twitch', user: { displayName: 'Q2', roles: ['moderator'] }, text: 'Which sens setting is best?' });
    rQ.cs.onBrake(2);
    assert.equal(rQ.cs.deliver('chat-spotlight'), false, 'queued auto cue cancelled by brake L2');

    // setMode('paused') dismisses active auto cue
    const rP = makeRig({ flushDelayMs: 0 });
    rP.cs.onChat({ platform: 'twitch', user: { displayName: 'ActiveAuto', roles: ['moderator'] }, text: 'What build is on that gun?' });
    assert.equal(rP.published.length, 1);
    rP.cs.setMode('paused');
    assert.equal(rP.published[rP.published.length - 1].off, true, 'paused mode dismisses active auto cue');
  });
});

describe('geometric clearance & bridge scope isolation', () => {
  test('chat-spotlight region is clear of cameras, mascots and Live FX HUD regions on H and V', () => {
    const cfg = loadGuardConfig(DEFAULT_GUARDS_FILE);
    const packs = loadMascotPacks();
    const csRegion = cfg.regions['chat-spotlight'];
    assert.ok(csRegion, 'chat-spotlight region exists');
    const hit = (a, b) => a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3];

    const camH = cfg.regions.camera.rects[0];
    const camV = [0.4, 0.01, 0.48, 0.23];
    const mascotH = [packs.packs[0].placement.h.x, packs.packs[0].placement.h.y, packs.packs[0].placement.h.width, packs.packs[0].placement.h.height];
    const mascotV = [packs.packs[0].placement.v.x, packs.packs[0].placement.v.y, packs.packs[0].placement.v.width, packs.packs[0].placement.v.height];

    const hypeStateH = [0.2, 0.88, 0.6, 0.07]; // persistent bottom hype bar (bottom: 6%, width: 60vw)
    for (const r of csRegion.rects) {
      assert.ok(!hit(r, camH), 'H clear of camera');
      assert.ok(!hit(r, mascotH), 'H clear of mascot');
      assert.ok(!hit(r, hypeStateH), 'H clear of persistent hype-state bar');
      for (const other of ['lfx-pip', 'lfx-frame', 'lfx-center', 'lfx-kill', 'lfx-ribbon', 'lfx-chip', 'lfx-death-chip', 'lfx-streak-bar', 'lfx-streak-badge', 'lfx-mvp', 'lfx-predict', 'lfx-bounty', 'lfx-clutch', 'lfx-audio']) {
        for (const q of cfg.regions[other].rects) assert.ok(!hit(r, q), `H clear of ${other}`);
      }
    }
    const html = readFileSync(path.join(REPO, 'services', 'overlay-server', 'pages', 'ujwalam-chat-spotlight', 'index.html'), 'utf8');
    assert.match(html, /\.cs-stage\s*\{[^}]*overflow:\s*hidden/, 'MEDIUM 3: .cs-stage enforces overflow: hidden');
    assert.equal(cfg.effects['chat-spotlight-pin']?.priority, 75, 'HIGH 2: chat-spotlight-pin guard priority is 75');
    assert.equal(cfg.effects['chat-spotlight-pin']?.durationMs, 10500, 'HIGH 2: chat-spotlight-pin guard durationMs is 10500');

    for (const r of csRegion.rectsV) {
      assert.ok(!hit(r, camV), 'V clear of camera');
      assert.ok(!hit(r, mascotV), 'V clear of mascot');
      for (const other of ['lfx-pip', 'lfx-hype', 'lfx-frame', 'lfx-predict', 'lfx-bounty', 'lfx-clutch', 'lfx-kill', 'lfx-mvp', 'lfx-streak-badge', 'lfx-chip', 'lfx-audio', 'lfx-death-chip', 'lfx-streak-bar', 'lfx-ribbon']) {
        for (const q of cfg.regions[other].rectsV ?? cfg.regions[other].rects) assert.ok(!hit(r, q), `V clear of ${other}`);
      }
    }
  });

  test('bridge.publishSpotlight delivers to / effects scope (matching publishLiveFx, isolated from /display)', () => {
    const bridge = createOverlayBridge();
    const sentEffects = [];
    const sentDisplay = [];
    const fakeConn = (bucket) => ({
      closed: false,
      socket: { writableLength: 0 },
      send: (s) => bucket.push(JSON.parse(s)),
      close: () => {},
      onClose: () => {},
      onText: () => {},
    });
    bridge.addClient(fakeConn(sentEffects), 'effects');
    bridge.addClient(fakeConn(sentDisplay), 'display');
    bridge.publishSpotlight({ seq: 1, effect: 'chat-spotlight', style: 'cs-neural-shard', user: 'Viewer', text: 'Hello!' });
    assert.equal(sentEffects.some((f) => f.type === 'spotlight'), true, 'effects scope receives moderated spotlight cue');
    assert.equal(sentDisplay.some((f) => f.type === 'spotlight'), false, 'display scope is untouched by spotlight bus frame');
  });
});
