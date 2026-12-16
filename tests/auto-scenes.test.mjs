// SPDX-License-Identifier: GPL-3.0-or-later
// D511 automatic scenes, the pure state machine and the role guess (services/event-core/auto-scenes.mjs): the committed
// values load and are marked unverified; go-live -> Starting soon, the Starting soon time -> lobby or match, game events
// -> match / post-match / lobby with hold times, the never-mid-moment guard and the dwell time (the switch waits), a
// scene click pauses for the set minutes, Pause / Resume, the brake, the per-move switches, End stream, BRB needs the
// still-picture hook, unavailable hooks are refused, every decision logged with time and reason.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { AUTO_HOOKS, DEFAULT_AUTO_SCENES_FILE, POOL_EXCLUDED_TRANSITIONS, poolSafeTransitions, createAutoMachine, guessRole, loadAutoScenesConfig, parseAutoScenesConfig, resolveRoles, rotationTag, sceneForRole } from '../services/event-core/auto-scenes.mjs';

const CFG = loadAutoScenesConfig();
const RAW = JSON.parse(readFileSync(DEFAULT_AUTO_SCENES_FILE, 'utf8'));
const ALL = { starting: true, match: true, brb: true, ending: true };
const ctx = (o = {}) => ({ master: true, moves: { ...ALL, ...(o.moves ?? {}) }, roles: new Set(o.roles ?? ['starting', 'lobby', 'gameplay', 'brb', 'ending']), brake: o.brake ?? 0, moment: o.moment ?? {}, ...(o.master === false ? { master: false } : {}) });
function rig(cfg = CFG, pauseMinutes) {
  let t = Date.parse('2026-12-10T18:00:00Z');
  const m = createAutoMachine({ cfg, now: () => t, ...(pauseMinutes ? { pauseMinutes: () => pauseMinutes } : {}) });
  return { m, adv: (sec) => { t += sec * 1000; }, at: () => t };
}
const switches = (es) => es.filter((e) => e.kind === 'switch').map((e) => e.role);
const cfgWith = (patch) => parseAutoScenesConfig({ ...RAW, ...patch });

describe('committed values', () => {
  test('load, unverified, only the picture-still hook available, Ending hold 20 s, pause 5 min', () => {
    assert.equal(CFG.status, 'unverified');
    assert.equal(CFG.ending.holdSec, 20);
    assert.equal(CFG.pause.manualMinutes, 5);
    for (const h of AUTO_HOOKS) assert.equal(CFG.signals.hooks[h], h === 'picture-still', h);
    assert.equal(CFG.brb.quietLevel, null, 'the mic quiet level waits for a live measurement');
    assert.equal(CFG.brb.measureLog, true, 'the BRB measurement log is on');
    assert.equal(CFG.brb.pictureStaleSec, 15);
    assert.deepEqual([...CFG.signals.matchEnd], ['win', 'loss', 'mvp']);
  });
  test('the game events named are events the CODM pack sends (D494 live-events.json)', () => {
    const pack = JSON.parse(readFileSync(new URL('../data/games/codm/live-events.json', import.meta.url), 'utf8'));
    const ids = new Set(pack.events.filter((e) => e.enabled).map((e) => e.id));
    for (const e of [...CFG.signals.matchStart, ...CFG.signals.matchEnd, ...CFG.moment.killChainEvents]) assert.ok(ids.has(e), e);
  });
  test('a malformed document is refused in plain words', () => {
    assert.throws(() => cfgWith({ holds: { ...RAW.holds, startingSec: -1 } }), /holds\.startingSec/);
    assert.throws(() => cfgWith({ stateRole: { ...RAW.stateRole, match: 'party' } }), /unknown role/);
    assert.throws(() => cfgWith({ brb: { ...RAW.brb, mic: { quietLevel: 2 } } }), /quietLevel/);
    assert.throws(() => cfgWith({ pause: { manualMinutes: 90, minMinutes: 1, maxMinutes: 60 } }), /pause/);
  });
});

describe('role guess', () => {
  test('template scenes know their role (scene package origin or id)', () => {
    assert.deepEqual(guessRole({ id: 'x1', name: 'Main', origin: { importer: 'scene-package', id: 'sc-mission-uplink-0123456789' } }, CFG), { role: 'brb', from: 'template' });
    assert.deepEqual(guessRole({ id: 'sc-starting-soon-abcdef0123', name: 'Neon' }, CFG), { role: 'starting', from: 'template' });
    assert.deepEqual(guessRole({ id: 'sc-mission-board-abcdef0123', name: 'Mission lobby' }, CFG), { role: 'lobby', from: 'template' });
    assert.deepEqual(guessRole({ id: 'sc-mission-drone-abcdef0123', name: 'x' }, CFG), { role: 'ending', from: 'template' });
  });
  test('theme packs TP2 templates: Gameplay Minimal plays gameplay, Post-Match Debrief post-match; Just Chatting, Co-op and Watch Party are manual only', () => {
    const g = (t, name) => guessRole({ id: 'x', name, origin: { importer: 'scene-package', id: `sc-${t}-0123456789` } }, CFG);
    assert.deepEqual(g('gameplay-minimal', 'Gameplay Minimal'), { role: 'gameplay', from: 'template' });
    assert.deepEqual(g('post-match-debrief', 'Post-Match Debrief'), { role: 'post-match', from: 'template' });
    for (const [t, n] of [['just-chatting', 'Just Chatting'], ['co-op-dual-cam', 'Co-op Dual Cam'], ['watch-party', 'Watch Party']]) {
      assert.deepEqual(g(t, n), { role: null, from: null }, `${t}: never switched to automatically (not even by its name)`);
    }
    assert.equal(guessRole({ id: 's', name: 'Match debrief' }, CFG).role, 'post-match', 'a scene named debrief');
  });
  test('Gameplay Minimal joins the gameplay rotation by its template (tag minimal); other scene template scenes do not', () => {
    const sc = (t) => ({ id: 'x', name: 'x', origin: { importer: 'scene-package', id: `sc-${t}-0123456789` } });
    assert.equal(rotationTag(sc('gameplay-minimal'), CFG), 'minimal');
    assert.equal(rotationTag(sc('gameplay'), CFG), null);
    assert.equal(rotationTag({ id: 'x', origin: { importer: 'scene-package', id: 'sc-gameplay-minimal-NOTHEX' } }, CFG), null);
    assert.equal(rotationTag({ id: 'x', origin: { importer: 'scene-pack', id: 'gameplay-rotation/rot-pip' } }, CFG), 'pip', 'pack scenes as before');
  });
  test('names: whole words, canvas tags dropped, unclear names get no role', () => {
    const g = (name) => guessRole({ id: 's', name }, CFG).role;
    assert.equal(g('BRB'), 'brb');
    assert.equal(g('Be right back (V)'), 'brb');
    assert.equal(g('Starting soon'), 'starting');
    assert.equal(g('Mission start'), 'starting');
    assert.equal(g('Ending'), 'ending');
    assert.equal(g('Lobby'), 'lobby');
    assert.equal(g('Just chatting'), 'lobby');
    assert.equal(g('Gameplay (H)'), 'gameplay');
    assert.equal(g('Main'), null);
    assert.equal(g('Neon'), null);
    assert.equal(g('Mission night ops'), null);
    assert.equal(g('Gamer cam'), null, 'no part-word match');
    assert.equal(g('Screen share'), null);
  });
  test("the user's pick wins, null is 'no role', the first scene with a role is used", () => {
    const scenes = [{ id: 'a', name: 'Main' }, { id: 'b', name: 'BRB' }, { id: 'c', name: 'Gameplay' }, { id: 'd', name: 'Gameplay 2' }];
    const rows = resolveRoles(scenes, { a: 'gameplay', b: null, zz: 'brb' }, CFG);
    assert.deepEqual(rows.map((r) => [r.id, r.role, r.from]), [['a', 'gameplay', 'user'], ['b', null, 'user'], ['c', 'gameplay', 'name'], ['d', 'gameplay', 'name']]);
    assert.equal(rows[1].guess, 'brb');
    assert.equal(sceneForRole(rows, 'gameplay'), 'a');
    assert.equal(sceneForRole(rows, 'brb'), null);
    assert.deepEqual(resolveRoles(scenes, { c: 'party' }, CFG)[2].from, 'name', 'a bad saved role is ignored');
  });
});

describe('state machine', () => {
  test('go live -> Starting soon; after startingSec -> lobby; first kill -> match after the hold; win -> post-match; result time -> lobby', () => {
    const { m, adv } = rig();
    assert.deepEqual(switches(m.live(true, ctx())), ['starting']);
    adv(CFG.holds.startingSec - 1);
    assert.deepEqual(switches(m.tick(ctx())), []);
    adv(1);
    assert.deepEqual(switches(m.tick(ctx())), ['lobby']);
    assert.equal(m.view().state, 'lobby');
    adv(CFG.holds.minDwellSec);
    const k = m.game({ event: 'kill', status: 'unverified', atMs: 1, seq: 1 }, ctx());
    assert.ok(k.some((e) => e.kind === 'hold' && e.to === 'match'), 'held, no flapping on one misread frame');
    assert.equal(m.view().state, 'lobby');
    adv(CFG.holds.matchStartHoldSec);
    // the kill chain is still within killChainSec: the gameplay switch waits for it
    let es = m.tick(ctx());
    assert.equal(m.view().state, 'match');
    assert.deepEqual(switches(es), []);
    assert.ok(es.some((e) => e.kind === 'wait' && /kill chain/.test(e.why)));
    adv(CFG.moment.killChainSec);
    es = m.tick(ctx());
    assert.deepEqual(switches(es), ['gameplay']);
    adv(60);
    m.game({ event: 'win', status: 'unverified', atMs: 2, seq: 2 }, ctx());
    adv(CFG.holds.matchEndHoldSec);
    es = m.tick(ctx());
    assert.equal(m.view().state, 'post-match');
    assert.ok(es.some((e) => e.kind === 'skip' && /no scene has the role post-match/.test(e.why)), 'no post-match scene: the gameplay scene stays (the result shows)');
    adv(CFG.holds.postMatchToLobbySec);
    assert.deepEqual(switches(m.tick(ctx())), ['lobby']);
  });
  test('theme packs TP2: with a Post-Match Debrief scene, post-match puts it on; the lobby follows after the result time', () => {
    const { m, adv } = rig();
    const c = () => ctx({ roles: ['starting', 'lobby', 'gameplay', 'post-match', 'brb', 'ending'] });
    m.live(true, c());
    adv(CFG.holds.startingSec); m.tick(c());
    adv(CFG.holds.minDwellSec);
    m.game({ event: 'death', status: 'unverified', atMs: 1, seq: 1 }, c());
    adv(CFG.holds.matchStartHoldSec); m.tick(c());
    assert.equal(m.view().state, 'match');
    adv(60);
    m.game({ event: 'loss', status: 'unverified', atMs: 2, seq: 2 }, c());
    adv(CFG.holds.matchEndHoldSec);
    assert.deepEqual(switches(m.tick(c())), ['post-match']);
    adv(CFG.holds.postMatchToLobbySec);
    assert.deepEqual(switches(m.tick(c())), ['lobby']);
  });
  test('a match signal during Starting soon goes to match when the Starting soon time ends', () => {
    const { m, adv } = rig();
    m.live(true, ctx());
    m.game({ event: 'death', status: 'unverified', atMs: 1, seq: 1 }, ctx());
    assert.equal(m.view().state, 'starting', 'Starting soon is never cut short by the game');
    adv(CFG.holds.startingSec);
    assert.deepEqual(switches(m.tick(ctx())), ['gameplay']);
    assert.equal(m.view().state, 'match');
  });
  test('a camera pop or a SITREP card holds the switch until it passes', () => {
    const { m, adv } = rig();
    m.live(true, ctx());
    adv(CFG.holds.startingSec);
    let es = m.tick(ctx({ moment: { cameraPop: true } }));
    assert.deepEqual(switches(es), []);
    assert.ok(es.some((e) => e.kind === 'wait' && /camera pop/.test(e.why)));
    es = m.tick(ctx({ moment: { sitrep: true } }));
    assert.deepEqual(switches(es), [], 'still waiting');
    assert.deepEqual(switches(m.tick(ctx())), ['lobby']);
  });
  test('a scene click pauses switching for the set minutes; the state is still tracked; it ends by itself', () => {
    const { m, adv } = rig(CFG, 5);
    m.live(true, ctx());
    const p = m.manual('gameplay', ctx());
    assert.ok(p[0].kind === 'pause' && /you picked a scene/.test(p[0].why));
    assert.equal(m.view().paused, true);
    adv(CFG.holds.startingSec);
    const es = m.tick(ctx());
    assert.equal(m.view().state, 'lobby');
    assert.ok(es.some((e) => e.kind === 'skip' && /paused after your scene click/.test(e.why)));
    adv(5 * 60 - CFG.holds.startingSec);
    assert.equal(m.view().paused, false);
  });
  test('a click off air does not pause (Go live still starts with Starting soon)', () => {
    const { m } = rig();
    assert.deepEqual(m.manual('lobby', ctx()), []);
    assert.deepEqual(switches(m.live(true, ctx())), ['starting']);
  });
  test('Pause holds until Resume or the end of the stream', () => {
    const { m, adv } = rig();
    m.live(true, ctx());
    assert.equal(m.pause()[0].kind, 'pause');
    adv(CFG.holds.startingSec);
    assert.ok(m.tick(ctx()).some((e) => e.kind === 'skip' && /Pause automatic scenes/.test(e.why)));
    assert.equal(m.resume()[0].kind, 'resume');
    m.pause();
    assert.ok(m.live(false, ctx()).some((e) => e.kind === 'resume'));
    assert.equal(m.view().userPaused, false);
  });
  test('switches off, master off, no scene with the role, the stream brake: skipped with the reason', () => {
    let r = rig(); assert.ok(r.m.live(true, ctx({ moves: { starting: false } })).some((e) => /starting switch is off/.test(e.why ?? '')));
    r = rig(); assert.ok(r.m.live(true, ctx({ master: false })).some((e) => /automatic scenes are off/.test(e.why ?? '')));
    r = rig(); assert.ok(r.m.live(true, ctx({ roles: ['lobby'] })).some((e) => /no scene has the role starting/.test(e.why ?? '')));
    r = rig(); assert.ok(r.m.live(true, ctx({ brake: 1 })).some((e) => /stream brake/.test(e.why ?? '')));
    assert.equal(r.m.view().state, 'starting', 'the state is tracked anyway');
  });
  test('End stream: the Ending scene passes the click pause, the moment guard and the brake; Pause stops it', () => {
    let { m } = rig();
    m.live(true, ctx());
    m.manual('lobby', ctx());
    const r = m.endRequested(ctx({ brake: 2, moment: { cameraPop: true } }));
    assert.equal(r.switched, true);
    assert.equal(m.view().state, 'ending');
    assert.equal(m.endRequested(ctx()).switched, false, 'a second request is not a new switch');
    ({ m } = rig());
    m.live(true, ctx()); m.pause();
    assert.equal(m.endRequested(ctx()).switched, false);
    ({ m } = rig());
    assert.equal(m.endRequested(ctx()).switched, false, 'off air: nothing');
    ({ m } = rig());
    m.live(true, ctx());
    assert.equal(m.endRequested(ctx({ moves: { ending: false } })).switched, false);
  });
  test('BRB needs the mic quiet AND the still picture (hook): the mic alone never switches', () => {
    const { m, adv } = rig();
    m.live(true, ctx());
    adv(CFG.holds.startingSec); m.tick(ctx());
    adv(CFG.holds.minDwellSec);
    assert.deepEqual(m.activity({ micQuietMs: 10 * 60_000, pictureStill: null }, ctx()), []);
    assert.equal(m.view().state, 'lobby');
    assert.deepEqual(switches(m.activity({ micQuietMs: CFG.brb.quietMinutes * 60_000, pictureStill: true }, ctx())), ['brb']);
    adv(CFG.holds.minDwellSec);
    assert.deepEqual(switches(m.activity({ micQuietMs: 0, pictureStill: true }, ctx())), ['lobby'], 'back to the scene before BRB');
  });
  test('BRB from the picture-still time: both the mic and the picture must be still for brb.quietMinutes', () => {
    const need = CFG.brb.quietMinutes * 60_000;
    const { m, adv } = rig();
    m.live(true, ctx());
    adv(CFG.holds.startingSec); m.tick(ctx());
    adv(CFG.holds.minDwellSec);
    assert.deepEqual(m.activity({ micQuietMs: need, pictureStillMs: need - 1000 }, ctx()), [], 'picture still, but not long enough');
    assert.deepEqual(m.activity({ micQuietMs: need - 1000, pictureStillMs: need }, ctx()), [], 'mic quiet, but not long enough');
    assert.deepEqual(m.activity({ micQuietMs: null, pictureStillMs: 10 * need }, ctx()), [], 'no mic measure: never');
    assert.deepEqual(m.activity({ micQuietMs: 10 * need, pictureStillMs: null }, ctx()), [], 'no picture measure: never');
    assert.deepEqual(switches(m.activity({ micQuietMs: need, pictureStillMs: need }, ctx())), ['brb']);
    adv(CFG.holds.minDwellSec);
    assert.deepEqual(m.activity({ micQuietMs: need + 5000, pictureStillMs: need + 5000 }, ctx()), [], 'still away: BRB holds');
    assert.deepEqual(switches(m.activity({ micQuietMs: need + 9000, pictureStillMs: 0 }, ctx())), ['lobby'], 'the picture moves: back');
  });
  test('in BRB a still time shorter than the BRB time means the picture moved in between (a missed moving sample): back', () => {
    const need = CFG.brb.quietMinutes * 60_000;
    const { m, adv } = rig();
    m.live(true, ctx());
    adv(CFG.holds.startingSec); m.tick(ctx());
    adv(CFG.holds.minDwellSec);
    m.activity({ micQuietMs: need, pictureStillMs: need }, ctx());
    adv(CFG.holds.minDwellSec);
    assert.deepEqual(switches(m.activity({ micQuietMs: need + 9000, pictureStillMs: 3000 }, ctx())), ['lobby']);
  });
  test('BRB never holds on a lost measure: the clipper stops or the mic feed goes away -> back', () => {
    const need = CFG.brb.quietMinutes * 60_000;
    for (const [lost, why] of [[{ micQuietMs: need, pictureStillMs: null }, /picture is not measured/], [{ micQuietMs: null, pictureStillMs: need }, /mic is not read/]]) {
      const { m, adv } = rig();
      m.live(true, ctx());
      adv(CFG.holds.startingSec); m.tick(ctx());
      adv(CFG.holds.minDwellSec);
      m.activity({ micQuietMs: need, pictureStillMs: need }, ctx());
      assert.equal(m.view().state, 'brb');
      adv(CFG.holds.minDwellSec);
      const es = m.activity(lost, ctx());
      assert.deepEqual(switches(es), ['lobby']);
      assert.ok(es.some((e) => why.test(String(e.why ?? e.reason ?? ''))), JSON.stringify(es));
    }
  });
  test('D511 transition pools never pick move', () => {
    assert.deepEqual([...POOL_EXCLUDED_TRANSITIONS], ['move']);
    assert.deepEqual(poolSafeTransitions(['fade', 'move', { type: 'move', ms: 300 }, { type: 'stinger' }, 'cut', null, 7]), ['fade', { type: 'stinger' }, 'cut']);
    assert.deepEqual(poolSafeTransitions(undefined), []);
    assert.ok(!JSON.stringify(RAW).includes('"move"'), 'the committed auto-scenes data names no move transition');
  });
  /** Live, in the lobby, then BRB on air (the switch ran); the clock is 60 s into BRB. */
  function inBrb() {
    const r = rig();
    r.m.live(true, ctx());
    r.adv(CFG.holds.startingSec); r.m.tick(ctx());
    r.adv(CFG.holds.minDwellSec);
    const need = CFG.brb.quietMinutes * 60_000;
    assert.deepEqual(switches(r.m.activity({ micQuietMs: need, pictureStillMs: need }, ctx())), ['brb']);
    assert.equal(r.m.view().brbOnAir, true);
    r.adv(60);
    return { ...r, need };
  }
  test('a game event brings the stream back from BRB at once: the kill chain it starts does not hold the switch', () => {
    const { m } = inBrb();
    const es = m.game({ event: 'kill', status: 'unverified', atMs: 1, seq: 1 }, ctx());
    assert.equal(m.view().state, 'lobby');
    assert.deepEqual(switches(es), ['lobby'], JSON.stringify(es));
    assert.equal(m.view().brbOnAir, false);
  });
  test('the switch out of BRB passes the brake, a camera pop, the dwell time and the master and BRB switches', () => {
    for (const [label, c] of [['brake 1', ctx({ brake: 1 })], ['brake 2', ctx({ brake: 2 })], ['camera pop', ctx({ moment: { cameraPop: true } })],
      ['SITREP', ctx({ moment: { sitrep: true } })], ['BRB switch off', ctx({ moves: { brb: false } })], ['master off', ctx({ master: false })]]) {
      const { m, need } = inBrb();
      const es = m.activity({ micQuietMs: 0, pictureStillMs: need }, c);
      assert.deepEqual(switches(es), ['lobby'], `${label}: ${JSON.stringify(es)}`);
      assert.equal(m.view().onAirRole, 'lobby', label);
    }
    // the dwell time: BRB went on air 1 s ago
    const r = rig();
    r.m.live(true, ctx()); r.adv(CFG.holds.startingSec); r.m.tick(ctx()); r.adv(CFG.holds.minDwellSec);
    const need = CFG.brb.quietMinutes * 60_000;
    r.m.activity({ micQuietMs: need, pictureStillMs: need }, ctx());
    r.adv(1);
    assert.deepEqual(switches(r.m.activity({ micQuietMs: 0, pictureStillMs: need }, ctx())), ['lobby']);
  });
  test('the BRB switch turned off while BRB is on air: the lost measure brings the stream back and the scene switches', () => {
    const { m } = inBrb();
    const es = m.activity({ micQuietMs: null, pictureStillMs: null }, ctx({ moves: { brb: false } }));
    assert.deepEqual(switches(es), ['lobby'], JSON.stringify(es));
  });
  test('a failed switch out of BRB is tried again on the next tick until the BRB scene is off air', () => {
    const { m, adv, need } = inBrb();
    assert.deepEqual(switches(m.activity({ micQuietMs: 0, pictureStillMs: need }, ctx())), ['lobby']);
    m.failed('lobby', 'host refused');
    assert.equal(m.view().onAirRole, 'brb', 'BRB is still on air');
    assert.equal(m.view().brbOnAir, true);
    adv(1);
    assert.deepEqual(switches(m.tick(ctx({ brake: 1, moment: { cameraPop: true } }))), ['lobby'], 'again, through the brake and the pop');
    m.record({ kind: 'switched', role: 'lobby', scene: 'x' });
    adv(1);
    assert.deepEqual(switches(m.tick(ctx())), [], 'BRB is off air: no more tries');
    m.failed('lobby', 'a later refusal'); // not a BRB return any more
    assert.equal(m.view().brbOnAir, false);
    assert.deepEqual(switches(m.tick(ctx())), []);
  });
  test('a missing back scene is tried again once a scene has the role; Pause and a scene click hold the way out', () => {
    let { m, adv, need } = inBrb();
    assert.deepEqual(switches(m.activity({ micQuietMs: 0, pictureStillMs: need }, ctx({ roles: ['brb'] }))), []);
    assert.equal(m.view().brbOnAir, true);
    adv(1);
    assert.deepEqual(switches(m.tick(ctx({ roles: ['brb'] }))), [], 'still no scene: no try, no log line per tick');
    assert.deepEqual(switches(m.tick(ctx({ roles: ['brb', 'gameplay'] }))), ['gameplay'], 'no lobby scene: gameplay');
    ({ m, adv, need } = inBrb());
    m.pause();
    assert.deepEqual(switches(m.activity({ micQuietMs: 0, pictureStillMs: need }, ctx())), []);
    adv(1);
    assert.deepEqual(switches(m.tick(ctx())), [], 'paused: BRB stays');
    m.resume();
    assert.deepEqual(switches(m.tick(ctx())), ['lobby'], 'resumed: back now');
    ({ m, adv, need } = inBrb());
    m.manual('brb', null);
    assert.equal(m.view().brbOnAir, false, 'the user picked BRB: never forced off');
  });
  test('hooks without a detector are refused and logged; an available one moves the state', () => {
    let { m } = rig();
    m.live(true, ctx());
    const es = m.hook('lobby-screen', ctx());
    assert.ok(es[0].kind === 'skip' && /no detector yet/.test(es[0].why));
    assert.equal(m.view().state, 'starting');
    const on = cfgWith({ signals: { ...RAW.signals, hooks: { ...RAW.signals.hooks, 'lobby-screen': { available: true } } } });
    let adv;
    ({ m, adv } = rig(on));
    m.live(true, ctx());
    adv(CFG.holds.minDwellSec);
    assert.deepEqual(switches(m.hook('lobby-screen', ctx())), ['lobby']);
  });
  test('resumed mid-stream: lobby, no switch; the stream ending clears the state', () => {
    const { m } = rig();
    const es = m.live(true, ctx(), { resumed: true });
    assert.deepEqual(switches(es), []);
    assert.equal(m.view().state, 'lobby');
    m.live(false, ctx());
    assert.equal(m.view().state, 'off-air');
  });
  test('the dwell time holds a quick second switch; a win in the lobby is not a match end', () => {
    const { m, adv } = rig();
    m.live(true, ctx());
    adv(CFG.holds.startingSec); m.tick(ctx()); // lobby switch now
    m.game({ event: 'win', status: 'unverified', atMs: 1, seq: 1 }, ctx());
    assert.equal(m.view().state, 'lobby');
    m.game({ event: 'death', status: 'unverified', atMs: 2, seq: 2 }, ctx());
    adv(CFG.holds.matchStartHoldSec);
    const es = m.tick(ctx());
    assert.equal(m.view().state, 'match');
    assert.ok(es.some((e) => e.kind === 'wait' && /last automatic switch/.test(e.why)));
    adv(CFG.holds.minDwellSec);
    assert.deepEqual(switches(m.tick(ctx())), ['gameplay']);
  });
  test('every log entry has an ISO time, the state and a kind; the log is capped', () => {
    const small = cfgWith({ log: { max: 10 } });
    const { m, adv } = rig(small);
    for (let i = 0; i < 8; i++) { m.live(true, ctx()); adv(1); m.live(false, ctx()); adv(1); }
    const log = m.log();
    assert.equal(log.length, 10);
    for (const e of log) { assert.match(e.at, /^\d{4}-\d\d-\d\dT/); assert.ok(typeof e.state === 'string' && typeof e.kind === 'string'); }
  });
});
