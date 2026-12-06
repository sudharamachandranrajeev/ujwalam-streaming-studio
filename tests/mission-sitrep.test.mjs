// SPDX-License-Identifier: GPL-3.0-or-later
// D500 Mission SITREP: line picking per game moment (seeded pool, no repeat), the callsign whitelist and label cleaning,
// the flags, the Mission page rule (pageLive), yielding to the briefing and debrief cards, the voice limits in the event
// core's spoken chat (Mute, one line per minGapMs, stale drop) against a fake Speaker.bot, the speech.sitrep API method
// end to end over loopback, and the page part (sitrep.js) drawing the line with textContent in a stub DOM. Invented
// names and text only; nothing reaches a real Speaker.bot (the fake listens on 127.0.0.1 with a random port).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { ALL_MISSION_FLAGS, MISSION_EFFECTS, createMission, loadMissionTheme } from '../services/overlay-server/mission.mjs';
import { LINE_RE, MOMENTS, PAGE_SHOW_MS, cleanCallsign, cleanLabel, createSitrep, fill, loadSitrep, validateSitrep } from '../services/overlay-server/sitrep.mjs';
import { createSitrepSpeaker, rpcCall } from '../services/overlay-server/event-source.mjs';
import { createSpokenChat } from '../services/event-core/spoken-chat.mjs';
import { loadDefaults, settingsProblems } from '../services/event-core/spoken-chat-settings.mjs';
import { createBus } from '../services/event-core/bus.mjs';
import { createEventCore } from '../services/event-core/index.mjs';
import { createApiServer } from '../services/event-core/api/server.mjs';
import { mulberry32 } from '../services/overlay-server/guards.mjs';
import { startMockSpeakerbot } from '../tools/mock/mock-speakerbot.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rd = (...p) => JSON.parse(readFileSync(path.join(REPO, ...p), 'utf8'));
const THEME = loadMissionTheme();
const CFG = loadSitrep();
const GUARDS = rd('data', 'effects', 'guards.json');
const SPOKEN = loadDefaults();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 3000) { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await wait(10); } return fn(); }

/** A mission with every flag on except `off`, a clock, a publish log, a speak log and a page switch. */
function make({ off = [], page = true, refuse = new Set(), speak = true, t0 = 1_700_000_000_000 } = {}) {
  const on = new Set(ALL_MISSION_FLAGS.filter((f) => !off.includes(f) && f !== 'mission-keep-callsigns'));
  const clock = { t: t0 };
  const sent = []; const spoken = []; const logs = [];
  const live = { page };
  const m = createMission({
    theme: THEME, flags: { isOn: (id) => on.has(id) }, now: () => clock.t, pageLive: () => live.page, log: (l) => logs.push(l),
    publish: (name, meta) => { if (refuse.has(name)) return { ok: false, reason: 'busy' }; sent.push([name, meta]); return { ok: true }; },
    effectMs: (name) => GUARDS.effects[name]?.durationMs ?? null,
    ...(speak ? { speak: (p) => { spoken.push(p); return Promise.resolve({ ok: true, reason: 'sent' }); } } : {}),
  });
  return { m, on, clock, sent, spoken, logs, live, names: () => sent.map((x) => x[0]), lines: () => sent.filter(([n]) => n === 'mil-sitrep') };
}
const game = (m, event, extra = {}) => m.onGame({ event, detector: 'M5', status: 'unverified', atMs: 1, seq: 1, mode: 'mp', ...extra });
const sitrepOf = (r) => r.m.json('h').sitrep;

describe('data file and line picking', () => {
  test('the data file is valid; every template is plain text; a bad file is refused', () => {
    assert.deepEqual(Object.keys(CFG.moments).sort(), [...MOMENTS].sort());
    for (const k of MOMENTS) for (const l of CFG.moments[k].lines) assert.doesNotMatch(l, /[<>&"]|https?:|objective|score|map\b/i, `${k}: ${l}`);
    assert.throws(() => validateSitrep({ ...CFG, version: 2 }), RangeError);
    assert.throws(() => validateSitrep({ ...CFG, moments: { ...CFG.moments, kill: { ...CFG.moments.kill, lines: ['<b>x</b>', 'Contact.'] } } }), RangeError);
    assert.throws(() => validateSitrep({ ...CFG, moments: { ...CFG.moments, kill: { ...CFG.moments.kill, lines: ['{name} down.', 'Contact.'] } } }), /unknown placeholder/);
    assert.throws(() => validateSitrep({ ...CFG, moments: { ...CFG.moments, extra: CFG.moments.kill } }), /unknown moment/);
  });

  test('a line for each moment, filled with its values, never with a missing value', () => {
    const sr = createSitrep({ config: CFG, rng: mulberry32(7) });
    const vars = { streak: 5, kills: 9, deaths: 2, tier: 3, medal: 'longshot', op: 'IRON VIPER', callsign: 'RAVEN-2' };
    for (const k of MOMENTS) {
      for (let i = 0; i < 12; i++) {
        const l = sr.line(k, vars);
        assert.ok(l, k);
        assert.match(l.text, LINE_RE);
        assert.doesNotMatch(l.text, /[{}]/);
        assert.equal(l.moment, k);
        assert.equal(l.priority, CFG.moments[k].priority);
        assert.equal(l.voice, CFG.moments[k].voice);
      }
    }
    // no values: only the plain lines; medal, multikill and streak lines all need a value, so none
    for (let i = 0; i < 12; i++) assert.doesNotMatch(sr.line('kill', {}).text, /\d/);
    assert.equal(sr.line('medal', {}), null);
    assert.equal(sr.line('multikill', {}), null);
    assert.equal(sr.line('nope', vars), null);
    assert.equal(sr.streakStep(5), true);
    assert.equal(sr.streakStep(4), false);
  });

  test('seeded and repeatable; no repeat of the last 2 lines of a moment', () => {
    const pick = (seed) => { const sr = createSitrep({ config: CFG, rng: mulberry32(seed) }); return Array.from({ length: 30 }, () => sr.line('death').text); };
    assert.deepEqual(pick(11), pick(11));
    const seq = pick(11);
    for (let i = 2; i < seq.length; i++) assert.ok(seq[i] !== seq[i - 1] && seq[i] !== seq[i - 2], `repeat at ${i}`);
  });

  test('callsign whitelist and label cleaning: chat-like text never reaches a line', () => {
    assert.equal(cleanCallsign('RAVEN-2'), 'RAVEN-2');
    for (const bad of ['raven-2', 'RAVEN', 'RAVEN-2 <b>', 'A B-1', 'RAVEN-1234', 42, null]) assert.equal(cleanCallsign(bad), '', String(bad));
    assert.equal(cleanLabel('long_shot'), 'LONG SHOT');
    assert.equal(cleanLabel('<img src=x>hi'), 'IMG SRCXHI');
    assert.equal(cleanLabel('1234'), '');
    assert.equal(fill('{callsign}, first contact down.', { callsign: 'evil.com-1' }), null);
    assert.equal(fill('Command confirms {medal}.', { medal: 'https://x.y' }), 'Command confirms HTTPSXY.');
    assert.equal(fill('{op} complete.', { op: 'drop table' }), null);
  });

  test('the mission uses a callsign only when its word is one of the theme callsign words', () => {
    const r = make();
    r.m.onChat({ kind: 'chat.message', platform: 'yt', user: { displayName: 'Recruit One', pseudoId: 'a' }, text: '!enlist' });
    const cs = r.m.json('h').roster?.at?.(-1)?.callsign ?? null;
    const word = THEME.words.callsigns[0];
    // only firstKill has a callsign template; over many matches every picked line must name a whitelisted word or none
    for (let i = 0; i < 20; i++) {
      game(r.m, 'kill');
      r.clock.t += 30_000; game(r.m, 'win'); r.clock.t += 30_000;
    }
    const texts = r.spoken.map((p) => p.text);
    for (const t of texts) {
      const m = t.match(/\b([A-Z]+)-\d+\b/);
      if (m) assert.ok(THEME.words.callsigns.includes(m[1]), t);
    }
    assert.ok(cs === null || cs.startsWith(word) || THEME.words.callsigns.includes(cs.split('-')[0]));
  });
});

describe('mission wiring', () => {
  test('game moments pick the right moment: first kill, plain kill, streak step, death, medal, multi-kill, MVP, win', () => {
    const r = make({ off: ['mission-briefing-first-kill'] });
    const moment = () => sitrepOf(r)?.moment;
    game(r.m, 'kill'); assert.equal(moment(), 'firstKill');
    r.clock.t += 12_000; game(r.m, 'kill'); assert.equal(moment(), 'kill');
    r.clock.t += 12_000; game(r.m, 'kill'); assert.equal(moment(), 'streak', 'streak 3 is a step');
    r.clock.t += 12_000; game(r.m, 'death'); assert.equal(moment(), 'death');
    r.clock.t += 12_000; game(r.m, 'medal', { label: 'longshot' }); assert.equal(moment(), 'medal');
    assert.match(sitrepOf(r).text, /LONGSHOT/);
    r.clock.t += 12_000; game(r.m, 'multikill', { tier: 2 }); assert.equal(moment(), 'multikill');
    r.clock.t += 12_000; game(r.m, 'mvp'); assert.equal(moment(), 'mvp');
    r.clock.t += 12_000; game(r.m, 'medal'); // no label: nothing said
    assert.equal(r.lines().length, 7);
    assert.equal(r.m.sitrepStats().shown, 7);
    // plain kills are shown, never spoken
    assert.equal(r.spoken.length, 6);
    assert.ok(r.spoken.every((p) => LINE_RE.test(p.text) && Number.isInteger(p.atMs)));
  });

  test('quiet when nothing happens; the line leaves after showMs', () => {
    const r = make({ off: ['mission-briefing-first-kill'] });
    assert.equal(sitrepOf(r), null);
    game(r.m, 'kill');
    assert.equal(sitrepOf(r).leftMs, CFG.showMs);
    r.clock.t += CFG.showMs;
    assert.equal(sitrepOf(r), null);
  });

  test('a more important line replaces the text on screen; a lesser one waits its turn', () => {
    const r = make({ off: ['mission-briefing-first-kill'] });
    game(r.m, 'kill'); game(r.m, 'kill'); // firstKill, then a plain kill (lower): refused
    const a = sitrepOf(r);
    assert.equal(a.moment, 'firstKill');
    game(r.m, 'mvp');
    const b = sitrepOf(r);
    assert.equal(b.moment, 'mvp');
    assert.ok(b.seq > a.seq, 'the page re-reads the text');
    assert.equal(r.lines().length, 1, 'one guard claim');
    assert.equal(r.m.sitrepStats().upgraded, 1);
    assert.equal(r.m.sitrepStats().refused, 1);
  });

  test('flags off: master, screen, voice', () => {
    const none = make({ off: ['mission'] });
    game(none.m, 'kill');
    assert.equal(none.lines().length + none.spoken.length, 0);
    const screenOff = make({ off: ['mission-sitrep', 'mission-briefing-first-kill'] });
    game(screenOff.m, 'kill');
    assert.equal(screenOff.lines().length, 0);
    assert.equal(sitrepOf(screenOff), null);
    assert.equal(screenOff.spoken.length, 1, 'the voice still reads it');
    const voiceOff = make({ off: ['mission-sitrep-voice', 'mission-briefing-first-kill'] });
    game(voiceOff.m, 'kill');
    assert.equal(voiceOff.lines().length, 1);
    assert.equal(voiceOff.spoken.length, 0);
    const both = make({ off: ['mission-sitrep', 'mission-sitrep-voice'] });
    game(both.m, 'kill');
    assert.equal(both.m.sitrepStats().lines, 0);
  });

  test('only while a Mission page draws (pageLive)', () => {
    const r = make({ page: false });
    game(r.m, 'kill'); game(r.m, 'death');
    assert.equal(r.lines().length + r.spoken.length, 0);
    assert.equal(r.m.sitrepStats().lines, 0);
  });

  test('yields to the briefing and debrief cards (screen), the voice still reads the moment', () => {
    const r = make(); // first-kill briefing on: the first kill starts the briefing card
    game(r.m, 'kill');
    assert.ok(r.names().includes('mil-briefing'));
    assert.equal(r.lines().length, 0, 'the line yields to the briefing');
    assert.equal(r.m.sitrepStats().yielded, 1);
    assert.equal(r.spoken.length, 1);
    r.clock.t += GUARDS.effects['mil-briefing'].durationMs + 1;
    game(r.m, 'death');
    assert.equal(r.lines().length, 1, 'shown once the briefing is over');
    r.clock.t += 30_000;
    game(r.m, 'win');
    assert.ok(r.names().includes('mil-debrief'));
    assert.equal(r.lines().length, 1, 'the win line yields to the debrief card');
    assert.equal(r.spoken.at(-1).text.length > 0, true);
    r.clock.t += 2000; game(r.m, 'death');
    assert.equal(r.lines().length, 1, 'still under the debrief');
    // a briefing cut by the guards (stopAtMs) no longer holds the corner
    r.m.onPreempt({ name: 'mil-debrief', by: 'x' });
    r.clock.t += 1; game(r.m, 'death');
    assert.equal(r.lines().length, 2);
  });

  test('the guards refusing the line: counted, nothing on screen', () => {
    const r = make({ refuse: new Set(['mil-sitrep']), off: ['mission-briefing-first-kill'] });
    game(r.m, 'kill');
    assert.equal(sitrepOf(r), null);
    assert.equal(r.m.sitrepStats().refused, 1);
  });

  test('no speak link: the screen line still shows', () => {
    const r = make({ speak: false, off: ['mission-briefing-first-kill'] });
    game(r.m, 'kill');
    assert.equal(r.lines().length, 1);
  });

  test('the log line: numbers only, at most once a minute', () => {
    const r = make({ off: ['mission-briefing-first-kill'] });
    game(r.m, 'kill');
    r.clock.t += 61_000; game(r.m, 'death');
    r.clock.t += 1000; game(r.m, 'death');
    const lines = r.logs.filter((l) => l.startsWith('mission sitrep'));
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^mission sitrep: last 60 s: lines \d+, shown \d+, upgraded \d+, yielded to a card \d+, refused \d+, voice asked \d+, spoken \d+, dropped \d+$/);
  });

  test('guards, fx test, registry and the flash-test plan know mil-sitrep', () => {
    assert.equal(MISSION_EFFECTS.sitrep, 'mil-sitrep');
    const g = GUARDS.effects['mil-sitrep'];
    assert.equal(g.region, 'mission-corner');
    assert.equal(g.durationMs, CFG.showMs);
    assert.equal(g.interruptible, true);
    assert.deepEqual(g.flashes, []);
    assert.ok(g.priority < GUARDS.effects['mil-briefing'].priority && g.priority < GUARDS.effects['mil-debrief'].priority);
    assert.ok(rd('data', 'effects', 'fx-test.json').pages['mil-sitrep']);
    assert.equal(rd('registry', 'presets', 'mission-sitrep-radio.json').params.effect, 'mil-sitrep');
    const flags = rd('data', 'flags.json').flags;
    for (const id of ['mission-sitrep', 'mission-sitrep-voice']) {
      const f = Array.isArray(flags) ? flags.find((x) => x.id === id) : flags[id];
      assert.ok(f, id);
      assert.equal(f.default, true, id);
    }
  });
});

describe('voice in the event core (fake Speaker.bot)', () => {
  async function rig(over = {}) {
    const sp = await startMockSpeakerbot();
    let t = 1_000_000;
    let settings = { ...SPOKEN, enabled: false, minSpeakMs: 500, msPerChar: 10, sitrepVoice: 'Radio Voice', ...over };
    const bus = createBus();
    const sc = createSpokenChat({ bus, settings: () => settings, url: () => sp.url, now: () => t, setInterval: () => ({}), clearInterval: () => {} });
    return {
      sp, sc, bus, set: (o) => { settings = { ...settings, ...o }; }, advance: (ms) => { t += ms; }, now: () => t,
      speaks: () => sp.requests.filter((r) => r.request === 'Speak'),
      cuts: () => sp.requests.filter((r) => r.request === 'Clear' || r.request === 'Stop').map((r) => r.request),
      async chat(text) { bus.publish({ kind: 'chat.message', platform: 'twitch', text, user: { displayName: 'ViewerA', pseudoId: 'p-a' } }); await wait(5); },
      async open() { sc.tick(); await until(() => sc.stats().link.open); },
      async close() { sc.stop(); await sp.close(); },
    };
  }

  // review 2026-12-06 (MEDIUM 1, LOW 1-3)
  test('chat on: a radio line waits while our chat line plays, then is sent; a long chat line makes it stale', async () => {
    const r = await rig({ enabled: true, msPerChar: 100, maxSpeakMs: 15_000 });
    try {
      await r.open();
      await r.chat('a fairly long chat message for the voice'); r.sc.tick();
      await until(() => r.speaks().length === 1);
      assert.deepEqual(r.sc.sitrep({ text: 'Operator down. Regroup.', atMs: r.now() }), { ok: true, reason: 'busy' });
      r.advance(3_500); r.sc.tick(); // the chat line (about 4 s) still plays
      await wait(30);
      assert.equal(r.speaks().length, 1, 'not queued behind the chat line');
      r.advance(700); r.sc.tick(); // chat line over, the radio line is 4.2 s old: sent
      await until(() => r.speaks().length === 2);
      assert.equal(r.speaks()[1].message, 'Operator down. Regroup.');
      await r.chat('another one'); r.sc.tick();
      await wait(30);
      assert.equal(r.speaks().length, 2, 'the chat waits for the radio line');
      // a radio line behind a long chat line goes stale and is never sent
      r.advance(30_000); r.sc.tick(); // the waiting chat line plays now
      await until(() => r.speaks().length === 3);
      await r.chat('a fairly long chat message for the voice again'); r.advance(2_000); r.sc.tick(); // about 5 s long
      await until(() => r.speaks().length === 4);
      assert.equal(r.sc.sitrep({ text: 'Mission failed. Regroup for the next op.', atMs: r.now() }).reason, 'busy');
      r.advance(5_001); r.sc.tick();
      await wait(30);
      assert.equal(r.sc.stats().sitrep.stale, 1);
      assert.equal(r.speaks().length, 4, 'never read late');
    } finally { await r.close(); }
  });

  test('a future atMs counts as now, so it still goes stale', async () => {
    const r = await rig();
    try {
      await r.sp.close();
      assert.equal(r.sc.sitrep({ text: 'Contact down.', atMs: r.now() + 60_000 }).ok, true);
      r.advance(5_001); r.sc.tick();
      assert.equal(r.sc.stats().sitrep.stale, 1);
      assert.equal(r.sc.stats().sitrep.pending, false);
    } finally { r.sc.stop(); }
  });

  test('chat switched off while a radio line plays: no Clear or Stop, the link stays open', async () => {
    const r = await rig({ enabled: true });
    try {
      await r.open();
      assert.equal(r.sc.sitrep({ text: 'Match won. Mission accomplished.', atMs: r.now() }).reason, 'sent');
      r.set({ enabled: false }); r.advance(200); r.sc.tick();
      await wait(50);
      assert.deepEqual(r.cuts(), [], 'off does not cut the radio line');
      assert.equal(r.sc.stats().link.open, true, 'the link is kept until the line has played');
    } finally { await r.close(); }
  });

  test('Mute while a radio line plays sends Clear and Stop, with chat on and with chat off', async () => {
    for (const enabled of [true, false]) {
      const r = await rig({ enabled });
      try {
        if (enabled) await r.open();
        assert.equal(r.sc.sitrep({ text: 'Match won. Mission accomplished.', atMs: r.now() }).ok, true);
        if (!enabled) { await until(() => r.sc.stats().link.open); r.sc.tick(); } // chat off: the line opened the link
        await until(() => r.speaks().length === 1);
        assert.equal(r.speaks().length, 1);
        r.set({ muted: true }); r.advance(100); r.sc.tick();
        await until(() => r.cuts().length === 2);
        assert.deepEqual(r.cuts(), ['Clear', 'Stop'], `chat ${enabled ? 'on' : 'off'}`);
      } finally { await r.close(); }
    }
  });

  test('chat switched off while a chat line plays still sends Clear and Stop', async () => {
    const r = await rig({ enabled: true });
    try {
      await r.open();
      await r.chat('hello there friends'); r.sc.tick();
      await until(() => r.speaks().length === 1);
      r.set({ enabled: false }); r.advance(100); r.sc.tick();
      await until(() => r.cuts().length === 2);
      assert.deepEqual(r.cuts(), ['Clear', 'Stop']);
    } finally { await r.close(); }
  });

  test('one time for the line: showMs = page time = guards duration, else SITREP is off', () => {
    assert.equal(CFG.showMs, PAGE_SHOW_MS);
    assert.equal(GUARDS.effects['mil-sitrep'].durationMs, PAGE_SHOW_MS);
    assert.throws(() => validateSitrep({ ...CFG, showMs: 4000 }), /showMs must be 5000/);
    assert.throws(() => validateSitrep(CFG, { guardMs: 6000 }), /differs from the guards/);
    const logs = [];
    const m = createMission({ theme: THEME, flags: { isOn: () => true }, publish: () => ({ ok: true }), log: (l) => logs.push(l), effectMs: () => 6000 });
    assert.equal(m.sitrepStats().on, false);
    assert.ok(logs.some((l) => /mission sitrep off: .*differs from the guards/.test(l)));
    const ok = createMission({ theme: THEME, flags: { isOn: () => true }, publish: () => ({ ok: true }), effectMs: (n) => GUARDS.effects[n]?.durationMs ?? null });
    assert.equal(ok.sitrepStats().on, true);
  });

  test('defaults: 20 s gap, 5 s stale, an empty radio voice; sitrepVoice is a user setting', () => {
    assert.equal(SPOKEN.sitrep.minGapMs, 20_000);
    assert.equal(SPOKEN.sitrep.staleMs, 5_000);
    assert.equal(SPOKEN.sitrepVoice, '');
    assert.deepEqual(settingsProblems({ sitrepVoice: 'Brian' }), []);
    assert.equal(settingsProblems({ sitrepVoice: 'x'.repeat(65) })[0].field, 'sitrepVoice');
    assert.equal(settingsProblems({ sitrepVoice: 'a\u0007b' })[0].field, 'sitrepVoice');
  });

  test('speak request shape: Speak with the radio voice, also while spoken chat is off; waits for the link', async () => {
    const r = await rig();
    try {
      const res = r.sc.sitrep({ text: 'Contact down. Streak 3.', atMs: r.now() });
      assert.deepEqual(res, { ok: true, reason: 'waiting' }, 'the link opens on demand');
      await until(() => r.sc.stats().link.open);
      r.sc.tick();
      await until(() => r.speaks().length === 1);
      const req = r.speaks()[0];
      assert.equal(req.request, 'Speak');
      assert.equal(req.message, 'Contact down. Streak 3.');
      assert.equal(req.voice, 'Radio Voice');
      assert.equal(req.badWordFilter, true);
      assert.match(req.id, /^ujw-spoken-\d+$/);
      assert.equal(r.sc.stats().sitrep.spoken, 1);
    } finally { await r.close(); }
  });

  test('empty radio voice: no voice field (Speaker.bot picks its own)', async () => {
    const r = await rig({ sitrepVoice: '' });
    try {
      r.sc.sitrep({ text: 'Operator down. Regroup.', atMs: r.now() });
      await until(() => r.sc.stats().link.open); r.sc.tick();
      await until(() => r.speaks().length === 1);
      assert.equal('voice' in r.speaks()[0], false);
    } finally { await r.close(); }
  });

  test('rate limit: one line per minGapMs; stale lines dropped; Mute stops everything', async () => {
    const r = await rig();
    try {
      r.sc.sitrep({ text: 'First contact. One tango down.', atMs: r.now() });
      await until(() => r.sc.stats().link.open); r.sc.tick();
      await until(() => r.speaks().length === 1);
      r.advance(5_000);
      assert.deepEqual(r.sc.sitrep({ text: 'Operator down. Regroup.', atMs: r.now() }), { ok: false, reason: 'rate' });
      r.advance(15_001);
      // stale: the moment was 6 s ago
      assert.deepEqual(r.sc.sitrep({ text: 'Operator down. Regroup.', atMs: r.now() - 6_000 }), { ok: false, reason: 'stale' });
      assert.deepEqual(r.sc.sitrep({ text: 'Operator down. Regroup.', atMs: r.now() }), { ok: true, reason: 'sent' });
      await until(() => r.speaks().length === 2);
      r.advance(21_000);
      r.set({ muted: true });
      assert.deepEqual(r.sc.sitrep({ text: 'Mission failed. Regroup for the next op.', atMs: r.now() }), { ok: false, reason: 'muted' });
      assert.deepEqual(r.sc.sitrep({ text: '<b>hi</b>', atMs: r.now() }), { ok: false, reason: 'bad-text' });
      await wait(50);
      assert.equal(r.speaks().length, 2);
      const st = r.sc.stats().sitrep;
      assert.equal(st.rate, 1); assert.equal(st.stale, 1); assert.equal(st.muted, 1); assert.equal(st.spoken, 2);
    } finally { await r.close(); }
  });

  test('a line waiting for the link goes stale, never read late; Mute while waiting drops it', async () => {
    const r = await rig();
    try {
      await r.sp.close(); // nothing listens: the link cannot open
      r.sc.sitrep({ text: 'Contact down. Streak 3.', atMs: r.now() });
      r.advance(5_001); r.sc.tick();
      assert.equal(r.sc.stats().sitrep.stale, 1);
      assert.equal(r.sc.stats().sitrep.pending, false);
      r.sc.sitrep({ text: 'Contact down. Streak 3.', atMs: r.now() });
      r.set({ muted: true }); r.sc.tick();
      assert.equal(r.sc.stats().sitrep.muted, 1);
      assert.equal(r.speaks().length, 0);
    } finally { r.sc.stop(); }
  });

  test('speech.sitrep over the API: api token only, plain text only, reaches the spoken chat', async () => {
    const sp = await startMockSpeakerbot();
    const sc = createSpokenChat({ bus: createBus(), settings: () => ({ ...SPOKEN, enabled: false, sitrepVoice: 'Radio Voice' }), url: () => sp.url, setInterval: () => ({}), clearInterval: () => {} });
    const core = createEventCore({ key: Buffer.alloc(32, 7), moderation: false });
    const api = createApiServer({ core, speech: () => sc });
    const { port } = await api.listen();
    const url = `http://127.0.0.1:${port}/`;
    try {
      const speak = createSitrepSpeaker({ url, token: api.tokens.api });
      const r1 = await speak({ text: 'Contact down. Streak 3.', atMs: Date.now() });
      assert.equal(r1.ok, true, JSON.stringify(r1));
      await until(() => sc.stats().link.open); sc.tick();
      await until(() => sp.requests.some((q) => q.request === 'Speak'));
      assert.equal(sp.requests.find((q) => q.request === 'Speak').message, 'Contact down. Streak 3.');
      // the system token and markup are refused (no answer to the speaker: ok false)
      assert.equal(await rpcCall({ url, token: api.tokens.system, method: 'speech.sitrep', params: { text: 'Contact down.', atMs: Date.now() } }), null);
      assert.equal(await rpcCall({ url, token: api.tokens.api, method: 'speech.sitrep', params: { text: '<b>x</b>', atMs: Date.now() } }), null);
      // a non-loopback URL is never called
      assert.equal(await rpcCall({ url: 'http://192.0.2.1:1/', token: 'x', method: 'speech.sitrep', params: {} }), null);
      // one call in flight at a time
      const slow = createSitrepSpeaker({ url, token: 'x', call: () => new Promise((res) => setTimeout(() => res({ ok: true, reason: 'sent' }), 30)) });
      const [a, b] = await Promise.all([slow({ text: 'A.', atMs: 1 }), slow({ text: 'B.', atMs: 1 })]);
      assert.deepEqual(a, { ok: true, reason: 'sent' });
      assert.deepEqual(b, { ok: false, reason: 'busy' });
    } finally { sc.stop(); await api.close(); await sp.close(); }
  });

  test('no spoken chat (standby): speech-unavailable, never a crash', async () => {
    const core = createEventCore({ key: Buffer.alloc(32, 7), moderation: false });
    const api = createApiServer({ core, speech: () => null });
    const { port } = await api.listen();
    try {
      const speak = createSitrepSpeaker({ url: `http://127.0.0.1:${port}/`, token: api.tokens.api });
      assert.deepEqual(await speak({ text: 'Contact down.', atMs: Date.now() }), { ok: false, reason: 'no-answer' });
    } finally { await api.close(); }
  });
});

describe('page part (sitrep.js in a stub DOM)', () => {
  // A minimal stand-in for the page engine (engine.js): the def is registered with LAB.fx and run with a fake ctx.
  function load() {
    const defs = {};
    const ctxs = [];
    const mk = (cls, text) => {
      const el = { cls, children: [], textContent: text ?? '', animations: [] };
      Object.defineProperty(el, 'innerHTML', { set() { throw new Error('innerHTML used'); }, get() { return ''; } });
      return el;
    };
    const LAB = { data: null, gen: { dtg: () => '061200Z DEC 26' }, ui: { corners: (el) => el }, fx: (def) => { defs[def.id] = def; } };
    const sandbox = { LAB, console };
    vm.createContext(sandbox);
    vm.runInContext(readFileSync(path.join(REPO, 'services', 'overlay-server', 'pages', 'ujwalam-mission', 'sitrep.js'), 'utf8'), sandbox);
    function ctx() {
      const q = []; let t = 0; // a fake clock: timers by their due time
      const c = {
        state: {}, root: mk('root'), enters: [], outs: [], busyFlag: true,
        add(cls, text, parent) { const el = mk(cls, text); (parent || c.root).children.push(el); return el; },
        after(ms, fn) { q.push({ at: t + ms, fn }); },
        enter(el, kf, ms) { c.enters.push(ms); },
        out(el, ms) { c.outs.push(ms); },
        busy: () => c.busyFlag,
        run(until) { // runs every timer due by `until` in time order
          for (;;) {
            q.sort((a, b) => a.at - b.at);
            if (!q.length || q[0].at > until) break;
            const n = q.shift(); t = n.at; n.fn();
          }
          t = until;
        },
      };
      ctxs.push(c);
      return c;
    }
    return { LAB, defs, ctx };
  }
  const find = (el, cls) => (el.cls === cls ? el : el.children.map((c) => find(c, cls)).find(Boolean));

  test('draws the server line with textContent; entrance and exit inside the motion rules; no flash', () => {
    const p = load();
    const def = p.defs.SR;
    assert.ok(def, 'registered as SR');
    assert.equal(def.dur, CFG.showMs);
    p.LAB.data = { sitrep: { text: 'Streak 5. Momentum is ours.', moment: 'streak', seq: 1, leftMs: 5000 } };
    const c = p.ctx();
    def.fire(c);
    c.run(4000);
    assert.equal(find(c.root, 'sr-x').textContent, 'Streak 5. Momentum is ours.');
    assert.equal(find(c.root, 'sr-k').textContent, 'SITREP');
    assert.ok(c.enters.every((ms) => ms < 600));
    assert.equal(c.outs.length, 0);
    c.run(10_000);
    assert.ok(c.outs.length === 1 && c.outs[0] < 400);
  });

  test('a replaced line (new seq) shows the new words; the same seq changes nothing', () => {
    const p = load();
    p.LAB.data = { sitrep: { text: 'Tango down.', moment: 'kill', seq: 1 } };
    const c = p.ctx();
    p.defs.SR.fire(c);
    c.run(4000);
    p.defs.SR.update(c, { sitrep: { text: 'Tango down.', moment: 'kill', seq: 1 } });
    assert.equal(find(c.root, 'sr-x').textContent, 'Tango down.');
    p.defs.SR.update(c, { sitrep: { text: 'MVP confirmed. Top of the board.', moment: 'mvp', seq: 2 } });
    assert.equal(find(c.root, 'sr-x').textContent, 'MVP confirmed. Top of the board.');
    c.busyFlag = false;
    p.defs.SR.update(c, { sitrep: { text: 'Later line.', moment: 'kill', seq: 3 } });
    assert.equal(find(c.root, 'sr-x').textContent, 'MVP confirmed. Top of the board.', 'not while idle');
  });

  test('the page files load sitrep.js, map mil-sitrep to the corner, and never use innerHTML', () => {
    const dir = path.join(REPO, 'services', 'overlay-server', 'pages', 'ujwalam-mission');
    assert.match(readFileSync(path.join(dir, 'index.html'), 'utf8'), /<script src="sitrep\.js"><\/script>/);
    const main = readFileSync(path.join(dir, 'main.js'), 'utf8');
    assert.match(main, /'mil-sitrep': 'SR'/);
    assert.doesNotMatch(readFileSync(path.join(dir, 'sitrep.js'), 'utf8'), /innerHTML|https?:\/\//);
  });
});

