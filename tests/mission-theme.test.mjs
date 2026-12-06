// SPDX-License-Identifier: GPL-3.0-or-later
// D495 military mission theme: the mission state (services/overlay-server/mission.mjs) and its wiring in the overlay
// server. Chat commands are untrusted (whitelist, length limits, cleaned names and tips); the debrief's after-action
// report comes from the match's own game events; one result per match end; the first-kill briefing fallback; callsigns
// reset each stream unless kept; the look is picked per stream from the switched-on looks (seeded, repeatable); the
// page's snapshot carries the effect details (fx) that the bus frame leaves out; the server serves /_ujwalam/mission.json
// and /_fonts, feeds game events to the mission and routes hand-fired names through it.
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ALL_MISSION_FLAGS, MANUAL_EFFECTS, MISSION_EFFECTS, PALETTES, ROSTER_FILE, TONES, cleanName, cleanTip, createMission,
  loadMissionTheme, paletteFlag, parseCommand, toneFlag, validateMissionTheme,
} from '../services/overlay-server/mission.mjs';
import { createOverlayServer } from '../services/overlay-server/index.mjs';
import { HOST_CALLS } from '../services/studio-ui/server.mjs';
import { plan } from '../tools/mission-flash-test.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rd = (...p) => JSON.parse(readFileSync(path.join(REPO, ...p), 'utf8'));
const THEME = loadMissionTheme();
const GUARDS = rd('data', 'effects', 'guards.json');
const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(path.join(os.tmpdir(), 'ujw-mission-')); dirs.push(d); return d; };

/** A mission with every flag on except those in `off`, a clock we move, and a publish log. */
function make({ off = [], keep = false, dataDir, t0 = 1_700_000_000_000, refuse = new Set() } = {}) {
  const on = new Set(ALL_MISSION_FLAGS.filter((f) => !off.includes(f) && (keep || f !== 'mission-keep-callsigns')));
  const clock = { t: t0 };
  const sent = [];
  const m = createMission({ theme: THEME, flags: { isOn: (id) => on.has(id) }, now: () => clock.t, dataDir,
    publish: (name, meta) => { if (refuse.has(name)) return { ok: false, reason: 'busy' }; sent.push([name, meta]); return { ok: true }; } });
  return { m, on, clock, sent, names: () => sent.map((x) => x[0]) };
}
const chat = (m, name, text, platform = 'yt') => m.onChat({ kind: 'chat.message', platform, user: { displayName: name, pseudoId: `id-${name}` }, text });
const game = (m, event, extra = {}) => m.onGame({ event, detector: 'M5', status: 'unverified', atMs: 1, seq: 1, mode: 'mp', ...extra });

describe('chat is untrusted', () => {
  test('parseCommand reads only the whitelist, with length limits', () => {
    assert.deepEqual(parseCommand('!enlist'), { cmd: 'enlist' });
    assert.deepEqual(parseCommand('  !ENLIST  '), { cmd: 'enlist' });
    assert.deepEqual(parseCommand('!op 2'), { cmd: 'op', choice: 1 });
    assert.deepEqual(parseCommand('!yes'), { cmd: 'yes' });
    assert.deepEqual(parseCommand('!no'), { cmd: 'no' });
    assert.deepEqual(parseCommand('!intel sniper on the ridge'), { cmd: 'intel', tip: 'sniper on the ridge' });
    for (const bad of ['enlist', '!enlist now', '!op 4', '!op 0', '!op one', '!yes please', '!uav', '!ban someone', '!intel', '!intel ab',
      '!intel go to evil.com now', '!intel https://x.y', '!' + 'a'.repeat(250), '', null, undefined, 42]) {
      assert.equal(parseCommand(bad), null, JSON.stringify(bad));
    }
  });

  test('names and tips are cleaned to plain characters and capped', () => {
    assert.equal(cleanName('<img src=x onerror=alert(1)>Recruit'), 'img srcx onerroralert1Re');
    assert.equal(cleanName('  Recruit   Two  '), 'Recruit Two');
    assert.equal(cleanName('x'.repeat(40)).length, 24);
    assert.equal(cleanName(null), '');
    assert.equal(cleanTip('<script>alert(1)</script> push left'), 'script alert 1 script push left');
    assert.equal(cleanTip('a'.repeat(100)).length, 80);
    assert.equal(cleanTip('www something'), null, 'link-like text is dropped');
    // security review 2026-12-06: no web address gets on stream, whatever its ending or spelling
    for (const bad of ['go to evil.ru now', 'scam.shop has skins', 'bit . ly slash abc', 'free skins at bit. ly',
      'visit example dot com', 'visit example (dot) com', 'example[.]shop for codes', 'example d0t com today',
      'ｅｖｉｌ．ｒｕ fullwidth', 'evil\u200B.ru hidden space', 'evil\u3002ru ideographic', 'evil\uFF61ru halfwidth',
      'p\u0430ypal.com mixed script', '\u0440\u0430\u0443\u0440\u0430l.\u0441\u043Em', 'HTTP colon slash', 'a://b c d']) {
      assert.equal(cleanTip(bad), null, JSON.stringify(bad));
      assert.equal(parseCommand(`!intel ${bad}`), null, JSON.stringify(bad));
    }
    assert.equal(cleanTip('two on the roof, push left!'), 'two on the roof, push left!', 'plain tips still pass');
    assert.equal(cleanTip('\u0441\u043D\u0430\u0439\u043F\u0435\u0440 up top'), 'up top', 'other scripts are not shown');
    assert.equal(cleanName('evil.ru'), 'evilru', 'a name never shows a dot');
    assert.equal(cleanName('Re\u200Bcruit'), 'Recruit');
    assert.equal(cleanTip('!!! 12 ??'), null, 'needs three letters');
  });

  test('enlist gives generic callsigns once per viewer; votes once per viewer; intel has a cooldown per viewer', () => {
    const { m, clock, names } = make();
    const a = chat(m, 'Recruit One', '!enlist');
    assert.equal(a.ok, true);
    assert.match(a.callsign, /^[A-Z][A-Z0-9-]*-1$/);
    assert.ok(THEME.words.callsigns.includes(a.callsign.split('-')[0]));
    assert.deepEqual(chat(m, 'Recruit One', '!enlist'), { cmd: 'enlist', ok: false, reason: 'already' });
    assert.equal(chat(m, 'Recruit One', '!enlist', 'tw').ok, true, 'another platform is another viewer');
    assert.equal(chat(m, 'Recruit Two', '!op 1').ok, false, 'no vote open');
    assert.equal(m.fire('mil-opvote').ok, true);
    assert.equal(chat(m, 'Recruit Two', '!op 1').ok, true);
    assert.equal(chat(m, 'Recruit Two', '!op 2').ok, false, 'one vote per viewer');
    assert.equal(chat(m, 'Recruit Two', '!intel enemy on the left flank').ok, true);
    assert.equal(chat(m, 'Recruit Two', '!intel enemy on the right flank').reason, 'cooldown');
    clock.t += THEME.timing.intelPerUserMs;
    assert.equal(chat(m, 'Recruit Two', '!intel enemy on the right flank').ok, true);
    const j = m.json('h');
    assert.deepEqual(j.intel, { tip: 'enemy on the right flank', by: 'Recruit Two' });
    assert.equal(j.rosterCount, 2);
    assert.ok(names().includes('mil-enlist') && names().includes('mil-intel'));
    assert.equal(chat(m, 'Recruit Two', 'just chatting'), null, 'plain chat is ignored');
  });

  test('chat play off: commands do nothing', () => {
    const { m, sent } = make({ off: ['mission-chat'] });
    assert.equal(chat(m, 'Recruit One', '!enlist'), null);
    assert.equal(m.fire('mil-opvote').reason, 'flag-off');
    assert.equal(sent.length, 0);
  });
});

describe('game events', () => {
  test('kills, deaths and streaks feed the match; a win makes the after-action report and the debrief', () => {
    const { m, sent } = make();
    game(m, 'kill'); game(m, 'kill'); game(m, 'death'); game(m, 'kill'); game(m, 'kill'); game(m, 'kill');
    const r = game(m, 'win');
    assert.equal(r.ok, true);
    const aar = m.json('h').aar;
    assert.equal(aar.result, 'win');
    assert.equal(aar.kills, 5);
    assert.equal(aar.deaths, 1);
    assert.equal(aar.kd, 5);
    assert.equal(aar.bestStreak, 3);
    assert.equal(aar.mode, 'mp');
    assert.deepEqual(sent.filter(([n]) => n === 'mil-debrief').map(([, meta]) => meta.kind), ['win']);
    assert.equal(sent.filter(([n]) => n === 'mil-tango').length, 5);
    assert.equal(sent.filter(([n]) => n === 'mil-down').length, 1);
    const j = m.json('h');
    assert.deepEqual(j.match, { kills: 0, deaths: 0, streak: 0, bestStreak: 0, mode: null, round: 0 }, 'a new match after the result');
    assert.deepEqual(j.session, { kills: 5, deaths: 1, bestStreak: 3, ops: 1, won: 1 });
    assert.deepEqual(j.record, ['W']);
    assert.equal(j.fx['mil-tango'].n, 5, 'the page reads the kill count from fx (the bus frame has only the name)');
    assert.equal(j.fx['mil-debrief'].kind, 'win');
  });

  test('one result per match end (a loss right after a win is the same end); a later loss counts', () => {
    const { m, clock, names } = make();
    game(m, 'win');
    clock.t += 1000;
    assert.equal(game(m, 'loss'), null);
    assert.deepEqual(m.json('h').record, ['W']);
    clock.t += THEME.timing.resultDedupeMs;
    game(m, 'loss');
    assert.deepEqual(m.json('h').record, ['W', 'L']);
    assert.equal(names().filter((n) => n === 'mil-debrief').length, 2);
  });

  test('first-kill briefing: once per match that was not briefed; never when switched off or already briefed', () => {
    const a = make();
    game(a.m, 'kill'); game(a.m, 'kill');
    assert.equal(a.names().filter((n) => n === 'mil-briefing').length, 1);
    assert.equal(a.sent.find(([n]) => n === 'mil-briefing')[1].source, 'first-kill');
    const b = make({ off: ['mission-briefing-first-kill'] });
    game(b.m, 'kill');
    assert.ok(!b.names().includes('mil-briefing'));
    const c = make();
    assert.equal(c.m.fire('mil-briefing').ok, true);
    game(c.m, 'kill');
    assert.equal(c.names().filter((n) => n === 'mil-briefing').length, 1, 'the button already briefed this match');
  });

  test('MVP right after a result gives a commendation; a 10 streak gives valor once per match', () => {
    const { m, sent } = make();
    game(m, 'win');
    game(m, 'mvp');
    assert.equal(m.json('h').aar.mvp, true);
    game(m, 'multikill', { tier: 10 }); game(m, 'multikill', { tier: 12 });
    assert.deepEqual(sent.filter(([n]) => n === 'mil-medal').map(([, x]) => x.kind), ['mvp', 'valor']);
  });

  test('a prediction is settled by the next result and shown in the report', () => {
    const { m } = make();
    m.fire('mil-predict');
    chat(m, 'Recruit One', '!yes'); chat(m, 'Recruit Two', '!yes'); chat(m, 'Recruit Three', '!no');
    game(m, 'loss');
    const j = m.json('h');
    assert.deepEqual(j.aar.predict, { yes: 2, no: 1, right: 'no' });
    assert.equal(j.predict.settled, 'no');
  });

  test('the op-name vote closes on time; the winner names the next briefed operation', () => {
    const { m, clock } = make();
    m.fire('mil-opvote');
    const opts = m.json('h').vote.options;
    chat(m, 'Recruit One', '!op 3'); chat(m, 'Recruit Two', '!op 3'); chat(m, 'Recruit Three', '!op 1');
    assert.equal(m.fire('mil-opvote').reason, 'busy', 'one vote at a time');
    clock.t += THEME.timing.voteMs;
    const v = m.json('h').vote;
    assert.equal(v.closed, true);
    assert.equal(v.winner, 2);
    m.fire('mil-briefing');
    assert.equal(m.json('h').op, opts[2]);
  });

  test('master switch off: game events and hand fires do nothing; the snapshot says off', () => {
    const { m, sent } = make({ off: ['mission'] });
    assert.equal(game(m, 'kill'), null);
    assert.equal(m.fire('mil-briefing').reason, 'flag-off');
    assert.equal(m.json('h').on, false);
    assert.equal(sent.length, 0);
  });

  test('a queued effect is drawn when the guards release it, with its details', () => {
    const clock = { t: 1_700_000_000_000 };
    const m = createMission({ theme: THEME, flags: { isOn: (id) => id !== 'mission-keep-callsigns' }, now: () => clock.t,
      publish: (name) => (name === 'mil-debrief' ? { ok: false, reason: 'queued' } : { ok: true }) });
    m.onGame({ event: 'loss', detector: 'W1', status: 'unverified', atMs: 1, seq: 1, mode: 'mp' });
    assert.equal(m.json('h').fx['mil-debrief'], undefined, 'not drawn while queued');
    assert.equal(m.owns('mil-debrief'), true);
    clock.t += 2000;
    m.delivered('mil-debrief');
    assert.deepEqual(m.json('h').fx['mil-debrief'], { kind: 'loss', n: null, callsign: null, atMs: clock.t });
    assert.equal(m.owns('mil-debrief'), false);
  });

  test('a refused effect (guards busy) is not recorded in fx, so the page does not play it', () => {
    const { m } = make({ refuse: new Set(['mil-tango']) });
    game(m, 'kill');
    assert.equal(m.json('h').fx['mil-tango'], undefined);
  });
});

describe('sessions, looks and the snapshot', () => {
  test('callsigns reset when a new stream goes live, unless the keep switch is on (kept in the data folder)', () => {
    const d = tmp();
    const a = make({ dataDir: d });
    chat(a.m, 'Recruit One', '!enlist');
    a.m.onLive(false); a.clock.t += 60_000; a.m.onLive(true);
    assert.equal(a.m.json('h').rosterCount, 0, 'reset each stream');
    assert.equal(existsSync(path.join(d, ROSTER_FILE)), false, 'nothing written while keep is off');
    const b = make({ dataDir: d, keep: true });
    chat(b.m, 'Recruit One', '!enlist'); chat(b.m, 'Recruit Two', '!enlist');
    b.m.onLive(false); b.clock.t += 60_000; b.m.onLive(true);
    assert.equal(b.m.json('h').rosterCount, 2, 'kept');
    const saved = JSON.parse(readFileSync(path.join(d, ROSTER_FILE), 'utf8'));
    assert.deepEqual(saved.roster.map((r) => r.name), ['Recruit One', 'Recruit Two']);
    assert.equal(make({ dataDir: d }).m.json('h').rosterCount, 0, 'keep off: the file is not read');
  });

  test('the look is one tone and one palette per stream, seeded by the start time, from the switched-on looks', () => {
    const t0 = 1_700_000_123_000;
    assert.deepEqual(make({ t0 }).m.look, make({ t0 }).m.look, 'same start, same look');
    const looks = new Set();
    for (let i = 0; i < 40; i++) { const l = make({ t0: t0 + i * 1000 }).m.look; looks.add(`${l.tone}/${l.palette}`); assert.ok(TONES.includes(l.tone) && PALETTES.includes(l.palette)); }
    assert.ok(looks.size > 3, 'varies between streams');
    const only = make({ off: [toneFlag('cinematic'), toneFlag('arcade'), paletteFlag('olive'), paletteFlag('blue')] }).m.look;
    assert.deepEqual(only, { tone: 'realistic', palette: 'nvg' });
    const none = make({ off: [...TONES.map(toneFlag), ...PALETTES.map(paletteFlag)] }).m.look;
    assert.ok(TONES.includes(none.tone) && PALETTES.includes(none.palette), 'none on = all');
  });

  test('json: placement per canvas from the theme, the V alt spot while the test-broadcast banner is on, the show switches', () => {
    const { m, on } = make({ off: ['mission-compass'] });
    const h = m.json('h'), v = m.json('v');
    assert.deepEqual(h.place, THEME.canvases.h);
    assert.deepEqual(v.place, THEME.canvases.v);
    assert.equal(h.show.compass, false);
    assert.equal(h.show.clock, true);
    assert.equal(v.alt, false);
    on.add(THEME.canvases.v.altWhenFlag);
    assert.equal(m.json('v').alt, true);
    assert.equal(m.json('x').place, THEME.canvases.h, 'an unknown canvas reads as H');
    assert.equal(h.player, THEME.words.player);
  });

  test('the theme file: valid; every flag defined and on by default except keep-callsigns; boxes clear of the CODM HUD zones', () => {
    assert.throws(() => validateMissionTheme({ version: 2 }), RangeError);
    const bad = structuredClone(THEME); bad.canvases.h.corner = [0.9, 0.9, 0.5, 0.5];
    assert.throws(() => validateMissionTheme(bad), /corner/);
    const defs = rd('data', 'flags.json').flags;
    for (const id of ALL_MISSION_FLAGS) {
      const f = defs.find((x) => x.id === id);
      assert.ok(f, id);
      assert.equal(f.page, 'mission');
      assert.equal(f.default, id !== 'mission-keep-callsigns', id);
    }
    // the corner and the compass (fractions of the canvas) never touch a HUD zone of the game frame
    const zones = rd('data', 'games', 'codm', 'hud-zones.json').zones;
    for (const cv of ['h', 'v']) {
      const c = THEME.canvases[cv];
      const crop = c.gameCrop ?? [0, 1];
      const g = c.game;
      for (const z of zones) {
        const x0 = (z.box.x0 - crop[0]) / (crop[1] - crop[0]), x1 = (z.box.x1 - crop[0]) / (crop[1] - crop[0]);
        if (x1 <= 0 || x0 >= 1) continue;
        const zr = [g[0] + Math.max(0, x0) * g[2], g[1] + z.box.y0 * g[3], (Math.min(1, x1) - Math.max(0, x0)) * g[2], (z.box.y1 - z.box.y0) * g[3]];
        for (const k of ['corner', 'compass', ...(c.cornerAlt ? ['cornerAlt'] : [])]) {
          const b = c[k];
          const ov = Math.max(0, Math.min(b[0] + b[2], zr[0] + zr[2]) - Math.max(b[0], zr[0])) * Math.max(0, Math.min(b[1] + b[3], zr[1] + zr[3]) - Math.max(b[1], zr[1]));
          assert.ok(ov < 1e-9, `${cv} ${k} overlaps HUD zone ${z.id}`);
        }
      }
    }
  });
});

describe('overlay server and studio wiring', () => {
  test('mission.json and fonts are served; a game event reaches the mission; a hand-fired name goes through it', async () => {
    const root = tmp(); mkdirSync(path.join(root, 'overlays'));
    const on = new Set(ALL_MISSION_FLAGS);
    const s = createOverlayServer({ root, guards: GUARDS, flashMeasurements: false, flags: { isOn: (id) => on.has(id) }, log: () => {} });
    await s.start();
    try {
      const get = (p) => fetch(`http://127.0.0.1:${s.staticPort}${p}`);
      let j = await (await get('/_ujwalam/mission.json?canvas=v')).json();
      assert.equal(j.on, true);
      assert.deepEqual(j.place, THEME.canvases.v);
      const font = await get('/_fonts/Rajdhani-Bold.ttf');
      assert.equal(font.status, 200);
      const pg = await get('/overlays/ujwalam-mission/index.html');
      assert.equal(pg.status, 200);
      assert.doesNotMatch(await pg.text(), /https?:\/\/(?!127\.0\.0\.1)/, 'no CDN');
      assert.equal((await get('/overlays/ujwalam-mission/scene.html')).status, 200);
      const r = s.fireEffect('mil-opvote', {});
      assert.equal(r.ok, true);
      j = await (await get('/_ujwalam/mission.json?canvas=h')).json();
      assert.equal(j.vote.options.length, 3, 'the vote was opened by the mission, not only published');
      s.gameEvent({ event: 'kill', detector: 'M5', status: 'unverified', atMs: Date.now(), seq: 1, mode: 'mp' });
      j = await (await get('/_ujwalam/mission.json?canvas=h')).json();
      assert.equal(j.match.kills, 1);
      assert.ok(j.fx['mil-tango'], 'tango down plays in the middle of the picture next to the corner vote');
      assert.equal(j.fx['mil-briefing'], undefined, 'the first-kill briefing waits: the vote holds the corner (same priority, dropped)');
      s.gameEvent({ event: 'win', detector: 'M5', status: 'unverified', atMs: Date.now(), seq: 2, mode: 'mp' });
      j = await (await get('/_ujwalam/mission.json?canvas=h')).json();
      assert.equal(j.fx['mil-debrief'].kind, 'win', 'the debrief is never lost behind a running card');
      assert.ok(j.fx['mil-opvote'].stopAtMs >= j.fx['mil-opvote'].atMs, 'the vote card is cut, so the page clears it');
      assert.ok(j.fx['mil-tango'].stopAtMs, 'and the tango lock');
      on.delete('mission');
      j = await (await get('/_ujwalam/mission.json?canvas=h')).json();
      assert.equal(j.on, false);
    } finally { await s.stop(); }
  });

  test('every mission effect has guards, an fx test entry and a registry preset; heavy ones are marked', () => {
    const fx = rd('data', 'effects', 'fx-test.json');
    const dir = path.join(REPO, 'registry', 'presets');
    const presetEffects = new Set(readdirSync(dir).filter((f) => f.startsWith('mission-')).map((f) => rd('registry', 'presets', f).params.effect).filter(Boolean));
    for (const n of Object.values(MISSION_EFFECTS)) {
      assert.ok(GUARDS.effects[n], `${n} in guards.json`);
      assert.ok(fx.pages[n], `${n} in fx-test.json`);
      assert.ok(presetEffects.has(n), `${n} has a registry preset`);
    }
    for (const n of ['mil-down', 'mil-uav']) assert.equal(GUARDS.effects[n].heavy, true, `${n} is heavy (full-picture wash)`);
    // the flash test (tools/mission-flash-test.mjs) runs every mission effect for its full time and every scene
    const runs = plan();
    for (const n of Object.values(MISSION_EFFECTS)) assert.equal(runs.find((r) => r.effect === n)?.sec, GUARDS.effects[n].durationMs / 1000 + 1, n);
    assert.equal(runs.filter((r) => r.page === 'scene.html').length, 6);
  });

  test('the studio may fire only the hand effects, and only while the mission theme is on', () => {
    const spec = HOST_CALLS['effect.fire'];
    assert.deepEqual(spec.schema.name.values, MANUAL_EFFECTS);
    assert.equal(spec.flag, 'mission');
    assert.equal(spec.confirm, undefined);
    assert.ok(!MANUAL_EFFECTS.includes('mil-tango') && !MANUAL_EFFECTS.includes('mil-enlist'), 'game and chat effects are not hand-fired');
  });
});
