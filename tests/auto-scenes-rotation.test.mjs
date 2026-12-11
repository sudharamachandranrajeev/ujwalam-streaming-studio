// SPDX-License-Identifier: GPL-3.0-or-later
// D519 gameplay rotation in the pure automatic-scenes machine (services/event-core/auto-scenes.mjs): seeded random
// times inside the range, never the same scene twice in a row, fixed timers, the action switches (kill streak, death,
// win / MVP) with their hold and the way back, lots of motion holding the full game, every D511 gate (Pause, a scene
// click, the brake, moments, the dwell time), BRB and Ending still winning, and a live change of the settings.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createAutoMachine, guessRole, loadAutoScenesConfig, parseAutoScenesConfig, rotationTag, seededRandom, DEFAULT_AUTO_SCENES_FILE } from '../services/event-core/auto-scenes.mjs';
import { readFileSync } from 'node:fs';

const CFG = loadAutoScenesConfig();
const RAW = JSON.parse(readFileSync(DEFAULT_AUTO_SCENES_FILE, 'utf8'));
const DWELL = CFG.holds.minDwellSec;
const ROT = ['a', 'b', 'c', 'd', 'e'];

function rotation(over = {}) {
  return {
    scenes: ROT, minSec: 30, maxSec: 120, timers: [],
    actions: { 'kill-streak': { on: true, scene: 'e', holdSec: 6 }, death: { on: true, scene: 'b', holdSec: 5 }, win: { on: true, scene: 'c', holdSec: 8 } },
    motion: { on: true, scene: 'a', mad: null }, ...over,
  };
}
function rig({ seed = 7, rot = {} } = {}) {
  let t = Date.parse('2026-12-11T18:00:00Z');
  const ctx = { master: true, moves: { starting: true, match: true, brb: true, ending: true, rotation: true }, roles: ['starting', 'lobby', 'gameplay', 'brb', 'ending'], brake: 0, moment: {}, rotation: rotation(rot) };
  const m = createAutoMachine({ cfg: CFG, now: () => t, rng: seededRandom(seed) });
  const all = [];
  const keep = (es) => { all.push(...es); return es; };
  const r = {
    m, ctx, all, adv: (sec) => { t += sec * 1000; }, now: () => t,
    tick: () => keep(m.tick(ctx)),
    game: (event) => keep(m.game({ event, status: 'unverified', atMs: t, seq: all.length }, ctx)),
    /** tick once a second for sec seconds */
    run: (sec) => { const out = []; for (let i = 0; i < sec; i++) { t += 1000; out.push(...keep(m.tick(ctx))); } return out; },
    switches: (es = all) => es.filter((e) => e.kind === 'switch'),
    /** live -> lobby -> match (a death starts the match: no kill chain) -> the dwell passed */
    toMatch: () => {
      keep(m.live(true, ctx));
      t += CFG.holds.startingSec * 1000; keep(m.tick(ctx));
      t += DWELL * 1000; r.game('death');
      t += CFG.holds.matchStartHoldSec * 1000; const es = keep(m.tick(ctx));
      assert.equal(m.view().state, 'match');
      all.length = 0; all.push(...es); // from here on only the match
      return es;
    },
  };
  return r;
}

describe('D519 rotation: random times and picks', () => {
  test('lobby -> match puts a random rotation scene on air (not the first gameplay scene by role)', () => {
    const r = rig();
    const sw = r.switches(r.toMatch());
    assert.equal(sw.length, 1);
    assert.equal(sw[0].role, 'gameplay');
    assert.ok(ROT.includes(sw[0].scene), JSON.stringify(sw[0]));
    assert.equal(r.m.view().onAirScene, sw[0].scene);
  });

  test('switches come at seeded random times inside 30-120 s, never the same scene twice in a row; same seed, same picks', () => {
    const go = (seed) => {
      const r = rig({ seed });
      r.toMatch();
      const start = r.now();
      r.run(3600);
      const sw = r.switches().filter((e) => e.by === 'random');
      return { sw, start, all: r.switches() };
    };
    const { sw, all } = go(11);
    assert.ok(sw.length >= 30 && sw.length <= 120, `${sw.length} switches in an hour`);
    for (let i = 1; i < all.length; i++) assert.notEqual(all[i].scene, all[i - 1].scene, `switch ${i} repeats ${all[i].scene}`);
    for (let i = 1; i < sw.length; i++) {
      const gap = (Date.parse(sw[i].at) - Date.parse(sw[i - 1].at)) / 1000;
      assert.ok(gap >= 30 && gap <= 121, `gap ${gap} s`);
    }
    assert.deepEqual(new Set(sw.map((e) => e.scene)), new Set(ROT), 'every ticked scene comes up');
    assert.deepEqual(go(11).sw.map((e) => [e.at, e.scene]), sw.map((e) => [e.at, e.scene]), 'deterministic with the seed');
    assert.notDeepEqual(go(12).sw.map((e) => e.scene), sw.map((e) => e.scene));
  });

  test('one ticked scene: no random switch (logged once); unticked scenes are never picked', () => {
    const r = rig({ rot: { scenes: ['a'] } });
    r.toMatch();
    const es = r.run(600);
    assert.equal(r.switches(es).length, 0);
    assert.equal(es.filter((e) => /two or more ticked scenes/.test(e.why ?? '')).length, 1);
    const r2 = rig({ rot: { scenes: ['a', 'c'] } });
    r2.toMatch();
    r2.run(1800);
    for (const e of r2.switches()) assert.ok(['a', 'c'].includes(e.scene), e.scene);
  });

  test('a live change of the settings applies on the next tick: a shorter range reschedules, an unticked scene drops out', () => {
    const r = rig({ rot: { minSec: 1700, maxSec: 1800 } });
    r.toMatch();
    assert.ok(r.m.view().rotation.nextAtMs - r.now() >= 1700_000);
    r.ctx.rotation = rotation({ minSec: 30, maxSec: 40, scenes: ['b', 'd'] });
    r.tick();
    const left = r.m.view().rotation.nextAtMs - r.now();
    assert.ok(left >= 30_000 && left <= 40_000, `${left}`);
    r.run(600);
    for (const e of r.switches().slice(1)) assert.ok(['b', 'd'].includes(e.scene), e.scene);
  });

  test('rotation switch off: the D511 gameplay switch (by role, no scene) and no rotation', () => {
    const r = rig();
    r.ctx.moves.rotation = false;
    const sw = r.switches(r.toMatch());
    assert.equal(sw.length, 1);
    assert.equal(sw[0].scene, undefined);
    assert.equal(r.switches(r.run(900)).length, 0);
  });
});

describe('D519 rotation: fixed timers', () => {
  test('a timer shows its scene for forSec every everySec, then rotation goes on', () => {
    const r = rig({ rot: { minSec: 1800, maxSec: 1800, timers: [{ scene: 'd', everySec: 60, forSec: 20 }] } });
    const first = r.switches(r.toMatch())[0].scene;
    const es = r.run(200);
    const sw = r.switches(es);
    const timer = sw.filter((e) => e.by === 'timer');
    assert.ok(timer.length >= 2, JSON.stringify(sw));
    const t0 = Date.parse(timer[0].at);
    assert.equal(timer[0].scene, first === 'd' ? undefined : 'd');
    const back = sw.find((e) => e.by === 'random' && Date.parse(e.at) > t0);
    assert.ok(back, 'rotation goes on after the timer');
    assert.equal((Date.parse(back.at) - t0) / 1000, 20);
    assert.notEqual(back.scene, 'd');
    assert.ok(es.some((e) => e.kind === 'rotation' && /fixed timer hold ended/.test(e.why)));
  });
});

describe('D519 rotation: actions', () => {
  test('kill streak: 3 kills inside the kill-chain window switch to its scene although the chain runs; 2 do not', () => {
    const r = rig({ rot: { minSec: 1800, maxSec: 1800 } });
    r.toMatch();
    r.run(DWELL);
    r.game('kill'); r.adv(5); r.game('kill');
    assert.equal(r.switches().length, 1, 'two kills: no switch');
    r.adv(CFG.moment.killChainSec + 1); // the chain broke
    r.game('kill'); r.adv(4); r.game('kill');
    assert.equal(r.switches().length, 1, 'a new chain counts from 1');
    r.adv(4);
    const sw = r.switches(r.game('kill'));
    assert.equal(sw.length, 1);
    assert.equal(sw[0].scene, 'e');
    assert.equal(sw[0].by, 'kill-streak');
    r.adv(2);
    assert.equal(r.switches(r.game('kill')).length, 0, 'a fourth kill does not fire again');
  });

  test('death: its scene for the hold, then rotation goes on (the hold, not the minimum dwell)', () => {
    const r = rig({ rot: { minSec: 1800, maxSec: 1800, scenes: ['a', 'c', 'd'] } });
    r.toMatch();
    r.run(DWELL);
    const sw = r.switches(r.game('death'));
    assert.equal(sw[0].scene, 'b');
    assert.equal(sw[0].by, 'death');
    const es = r.run(60);
    const back = r.switches(es)[0];
    assert.ok(back && back.by === 'random' && back.scene !== 'b', JSON.stringify(back));
    const after = (Date.parse(back.at) - Date.parse(sw[0].at)) / 1000;
    assert.equal(after, Math.max(5, CFG.rotation.actionFloorSec), 'the hold (the short floor when longer), not the 15 s dwell');
  });

  test('win / MVP: the camera-big scene before post-match takes over; post-match keeps it, the lobby follows', () => {
    const r = rig({ rot: { minSec: 1800, maxSec: 1800 } });
    r.ctx.rotation.actions.win.scene = 'c';
    r.toMatch();
    r.run(DWELL);
    if (r.m.view().onAirScene === 'c') r.ctx.rotation.actions.win.scene = 'd';
    const want = r.ctx.rotation.actions.win.scene;
    const sw = r.switches(r.game('mvp'));
    assert.equal(sw.length, 1);
    assert.equal(sw[0].scene, want);
    r.run(CFG.holds.matchEndHoldSec);
    assert.equal(r.m.view().state, 'post-match');
    assert.equal(r.m.view().onAirScene, want);
    const es = r.run(CFG.holds.postMatchToLobbySec + 1);
    const lob = r.switches(es);
    assert.equal(lob.length, 1);
    assert.equal(lob[0].role, 'lobby');
  });

  test('an action rule off, or without a scene, is skipped and logged', () => {
    const r = rig({ rot: { minSec: 1800, maxSec: 1800 } });
    r.ctx.rotation.actions.death = { on: false, scene: 'b', holdSec: 5 };
    r.toMatch();
    r.run(DWELL);
    const es = r.game('death');
    assert.equal(r.switches(es).length, 0);
    assert.match(es.find((e) => e.kind === 'skip').why, /Death switch is off/);
    r.ctx.rotation.actions.death = { on: true, scene: null, holdSec: 5 };
    assert.match(r.game('death').find((e) => e.kind === 'skip').why, /no scene for Death/);
  });
});

describe('D519 rotation: review fixes (actions floor, chain reset, multikill, motion off, busy hold end)', () => {
  test('kill, kill, death, kill does not fire the kill streak (a death resets the count)', () => {
    const r = rig({ rot: { minSec: 1800, maxSec: 1800 } });
    r.ctx.rotation.actions.death.on = false;
    r.toMatch(); r.run(DWELL);
    r.game('kill'); r.adv(2); r.game('kill'); r.adv(2); r.game('death'); r.adv(2);
    assert.equal(r.switches(r.game('kill')).length, 0);
    r.adv(2); r.game('kill'); r.adv(2);
    assert.equal(r.switches(r.game('kill'))[0]?.by, 'kill-streak', 'three kills after the death fire it');
  });

  test('a match end resets the streak count', () => {
    const r = rig({ rot: { minSec: 1800, maxSec: 1800 } });
    r.toMatch(); r.run(DWELL);
    r.game('kill'); r.adv(1); r.game('kill');
    const end = CFG.signals.matchEnd.find((x) => !CFG.rotation.actions.some((a) => a.events.includes(x)));
    if (!end) return;
    r.game(end); r.adv(1);
    assert.equal(r.switches(r.game('kill')).length, 0, 'the count started over');
  });

  test('a multikill counts as two kills: kill + multikill fires the streak once', () => {
    const r = rig({ rot: { minSec: 1800, maxSec: 1800 } });
    r.toMatch(); r.run(DWELL);
    r.game('kill'); r.adv(2);
    const sw = r.switches(r.game('multikill'));
    assert.equal(sw[0]?.by, 'kill-streak');
    r.adv(2);
    assert.equal(r.switches(r.game('multikill')).length, 0, 'once per streak');
  });

  test('an action runs 5 s after a random switch (short floor, not the 15 s dwell); inside the floor it is dropped', () => {
    const r = rig({ rot: { minSec: 1800, maxSec: 1800 } });
    r.toMatch();
    r.adv(CFG.rotation.actionFloorSec - 1);
    const drop = r.game('death');
    assert.equal(r.switches(drop).length, 0);
    assert.match(drop.find((e) => e.kind === 'skip').why, /under 4 s ago \(an action is not run late\)/);
    r.adv(2);
    assert.equal(r.switches(r.game('death'))[0]?.by, 'death');
  });

  test('a fixed timer "for 5 s" lasts 5 s (the switch after it uses the short floor)', () => {
    const r = rig({ rot: { minSec: 1800, maxSec: 1800, timers: [{ scene: 'd', everySec: 60, forSec: 5 }] } });
    r.toMatch();
    const sw = r.switches(r.run(130));
    const i = sw.findIndex((e) => e.by === 'timer');
    assert.ok(i >= 0 && sw[i + 1], JSON.stringify(sw));
    assert.equal((Date.parse(sw[i + 1].at) - Date.parse(sw[i].at)) / 1000, 5);
  });

  test('the motion rule off never freezes the timers', () => {
    const r = rig({ rot: { minSec: 1800, maxSec: 1800, timers: [{ scene: 'd', everySec: 30, forSec: 10 }] } });
    r.ctx.rotation.motion = { on: false, scene: 'a', mad: 200 };
    r.toMatch();
    const es = r.run(120);
    assert.ok(r.switches(es).some((e) => e.by === 'timer'), JSON.stringify(r.switches(es)));
    assert.ok(!r.switches(es).some((e) => e.by === 'motion'));
    assert.equal(r.m.view().rotation.busy, false);
  });

  test('busy play: when an action hold ends, back to the full game scene', () => {
    const r = rig({ rot: { minSec: 1800, maxSec: 1800, scenes: ['a', 'c', 'd'] } });
    r.toMatch();
    r.ctx.rotation.motion.mad = 200;
    r.run(DWELL + 1);
    assert.equal(r.m.view().onAirScene, 'a');
    assert.equal(r.switches(r.game('death'))[0]?.scene, 'b', 'the action still runs in busy play');
    const sw = r.switches(r.run(10));
    assert.equal(sw[0]?.by, 'motion');
    assert.equal(sw[0]?.scene, 'a');
  });

  test('BRB is never delayed by the minimum dwell after a rotation switch', () => {
    const r = rig({ rot: { minSec: 1800, maxSec: 1800 } });
    r.toMatch(); r.run(DWELL);
    r.game('death'); r.adv(1);
    const q = CFG.brb.quietMinutes * 60_000;
    const away = r.m.activity({ micQuietMs: q, pictureStillMs: q }, r.ctx);
    assert.equal(r.switches(away)[0]?.role, 'brb');
  });
});

describe('D519 rotation: motion', () => {
  test('lots of motion puts the full game on and the timers wait; when it calms down rotation goes on', () => {
    const r = rig({ rot: { minSec: 30, maxSec: 30, scenes: ['b', 'c', 'd'] } });
    r.toMatch();
    r.ctx.rotation.motion.mad = CFG.rotation.motion.busyMad + 5;
    const es = r.run(200);
    const sw = r.switches(es);
    assert.equal(sw.length, 1, JSON.stringify(sw));
    assert.equal(sw[0].scene, 'a');
    assert.equal(sw[0].by, 'motion');
    assert.ok(r.m.view().rotation.busy);
    r.ctx.rotation.motion.mad = CFG.rotation.motion.busyMad - 10;
    const calm = r.switches(r.run(CFG.rotation.motion.holdSec + 1));
    assert.equal(calm.length, 1, 'the switch that waited runs once the play calms down');
    assert.equal(calm[0].by, 'random');
  });

  test('busy play holds the action-free timers but an action still runs', () => {
    const r = rig({ rot: { minSec: 1800, maxSec: 1800, timers: [{ scene: 'd', everySec: 30, forSec: 10 }] } });
    r.toMatch();
    r.ctx.rotation.motion.mad = 200;
    r.run(120);
    assert.ok(!r.switches().some((e) => e.by === 'timer'));
    r.run(DWELL);
    assert.equal(r.switches(r.game('death'))[0]?.scene, 'b');
  });
});

describe('D519 rotation: D511 gates', () => {
  test('Pause stops rotation (logged once); Resume lets it go on', () => {
    const r = rig({ rot: { minSec: 30, maxSec: 30 } });
    r.toMatch();
    r.m.pause();
    const es = r.run(300);
    assert.equal(r.switches(es).length, 0);
    assert.equal(es.filter((e) => /Pause automatic scenes/.test(e.why ?? '')).length, 1);
    r.m.resume();
    assert.equal(r.switches(r.run(2)).length, 1);
  });

  test('a scene click pauses rotation for the pause minutes; actions wait too', () => {
    const r = rig({ rot: { minSec: 30, maxSec: 30 } });
    r.toMatch();
    r.m.manual('lobby', r.ctx, 'x');
    assert.equal(r.m.view().onAirScene, 'x');
    const es = r.run(CFG.pause.manualMinutes * 60 - 2);
    assert.equal(r.switches(es).length, 0);
    assert.equal(r.switches(r.game('death')).length, 0);
    assert.ok(r.switches(r.run(5)).length >= 1, 'after the pause it goes on');
  });

  test('the stream brake holds rotation and actions', () => {
    const r = rig({ rot: { minSec: 30, maxSec: 30 } });
    r.toMatch();
    r.ctx.brake = 1;
    const es = r.run(200);
    assert.equal(r.switches(es).length, 0);
    assert.ok(es.some((e) => /brake holds/.test(e.why ?? '')));
    assert.equal(r.switches(r.game('death')).length, 0);
    r.ctx.brake = 0;
    assert.equal(r.switches(r.run(2)).length, 1);
  });

  test('a camera pop or a SITREP card makes a due switch wait, then it runs; a kill chain holds rotation and death', () => {
    const r = rig({ rot: { minSec: 30, maxSec: 30 } });
    r.toMatch();
    r.ctx.moment = { cameraPop: true };
    assert.equal(r.switches(r.run(60)).length, 0);
    r.ctx.moment = { sitrep: true };
    assert.equal(r.switches(r.run(10)).length, 0);
    r.ctx.moment = {};
    assert.equal(r.switches(r.run(1)).length, 1);
    r.run(DWELL);
    r.game('kill'); // a kill chain starts
    assert.equal(r.switches(r.run(10)).length, 0, 'a running kill chain holds the random switch');
    r.game('kill'); r.adv(1);
    assert.equal(r.switches(r.game('death')).length, 1, 'a death ends the kill-chain moment: its switch runs');
  });

  test('minimum dwell: no rotation switch within minDwellSec of the last automatic switch', () => {
    const r = rig({ rot: { minSec: 5, maxSec: 5 } });
    r.toMatch();
    r.run(600);
    const sw = r.switches();
    for (let i = 1; i < sw.length; i++) assert.ok(Date.parse(sw[i].at) - Date.parse(sw[i - 1].at) >= DWELL * 1000);
  });

  test('master switch off: no rotation and nothing logged on every tick', () => {
    const r = rig({ rot: { minSec: 30, maxSec: 30 } });
    r.toMatch();
    r.ctx.master = false;
    const es = r.run(300);
    assert.equal(r.switches(es).length, 0);
    assert.ok(es.length < 3, JSON.stringify(es));
  });
});

describe('D519 rotation: BRB and Ending still win', () => {
  test('BRB from a match: the BRB scene, no rotation while away; back to a gameplay scene and rotation again', () => {
    const r = rig({ rot: { minSec: 30, maxSec: 30 } });
    r.toMatch();
    r.run(DWELL);
    const q = CFG.brb.quietMinutes * 60_000;
    const away = r.m.activity({ micQuietMs: q, pictureStillMs: q }, r.ctx);
    r.all.push(...away);
    assert.equal(r.m.view().state, 'brb');
    assert.equal(r.switches(away)[0]?.role, 'brb');
    assert.equal(r.switches(r.run(200)).length, 0);
    const back = r.m.activity({ micQuietMs: 0, pictureStillMs: 0 }, r.ctx);
    assert.equal(r.m.view().state, 'match');
    assert.equal(r.switches(back)[0]?.role, 'gameplay');
    assert.ok(r.switches(r.run(60)).some((e) => e.by === 'random'));
  });

  test('End stream from a match: the Ending scene, no rotation after it', () => {
    const r = rig({ rot: { minSec: 30, maxSec: 30 } });
    r.toMatch();
    const { switched } = r.m.endRequested(r.ctx);
    assert.equal(switched, true);
    assert.equal(r.m.view().state, 'ending');
    assert.equal(r.switches(r.run(300)).length, 0);
  });
});

describe('D519 rotation: data and roles', () => {
  test('the committed rotation values parse; D494 event names only; bad values are refused', () => {
    const R = CFG.rotation;
    assert.equal(R.minSec, 30); assert.equal(R.maxSec, 120);
    assert.equal(R.timers.max >= 1, true);
    assert.deepEqual(R.actions.map((a) => a.id), ['kill-streak', 'death', 'win']);
    const live = JSON.parse(readFileSync(new URL('../data/games/codm/live-events.json', import.meta.url), 'utf8')).events.map((e) => e.id);
    for (const a of R.actions) for (const e of a.events) assert.ok(live.includes(e), `${e} is a D494 event`);
    assert.equal(R.actions[0].minCount, 3);
    assert.equal(R.motion.status ?? RAW.rotation.motion.status, 'unverified');
    const bad = (f) => { const j = structuredClone(RAW); f(j.rotation); return () => parseAutoScenesConfig(j); };
    assert.throws(bad((r) => { r.minSec = 200; r.maxSec = 100; }), /minSec <= maxSec/);
    assert.throws(bad((r) => { r.actions[0].id = 'headshot'; }), /rotation.actions\[0\]/);
    assert.throws(bad((r) => { r.actions[1].events = ['Death!']; }), /event names/);
    assert.throws(bad((r) => { r.motion.busyMad = 999; }), /busyMad/);
    const none = structuredClone(RAW); delete none.rotation;
    assert.equal(parseAutoScenesConfig(none).rotation, null, 'no rotation data: the D511 machine as before');
  });

  test('a scene added from the gameplay-rotation pack has the gameplay role and its rotation tag', () => {
    const s = { id: 'x1', name: 'Rotation: Camera big', origin: { importer: 'scene-pack', id: 'gameplay-rotation/rot-camera-big' } };
    assert.deepEqual(guessRole(s, CFG), { role: 'gameplay', from: 'template' });
    assert.equal(rotationTag(s, CFG), 'camera-big');
    assert.equal(rotationTag({ id: 'y', name: 'Gameplay' }, CFG), null);
    assert.equal(rotationTag({ id: 'z', origin: { importer: 'scene-pack', id: 'move-showcase/move-gameplay' } }, CFG), null);
  });

  test('seededRandom: same seed, same numbers, all in [0, 1)', () => {
    const a = seededRandom(5), b = seededRandom(5);
    const xs = Array.from({ length: 1000 }, () => a());
    assert.deepEqual(xs.slice(0, 10), Array.from({ length: 10 }, () => b()));
    assert.ok(xs.every((x) => x >= 0 && x < 1));
  });
});
