// SPDX-License-Identifier: GPL-3.0-or-later
// D519 gameplay rotation, the studio UI server side (services/studio-ui/auto-scenes.mjs) with a fake host: in a match
// the rotation scenes are activated by id through the click path, the default ticks are the scenes from the
// gameplay-rotation pack, actions use the scene with the rule's tag, the picture difference from the live clipper's
// state file holds the full game, and POST /ui/api/auto-scenes/rotation saves and validates the settings, which apply
// on the next tick.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAutoScenes } from '../services/studio-ui/auto-scenes.mjs';
import { loadAutoScenesConfig } from '../services/event-core/auto-scenes.mjs';

const CFG = loadAutoScenesConfig();
const pk = (t) => ({ importer: 'scene-pack', id: `gameplay-rotation/${t}` });
const SCENES = [
  { id: 'start', name: 'Starting soon' }, { id: 'lobby', name: 'Lobby' }, { id: 'game', name: 'Gameplay' }, { id: 'brb', name: 'BRB' }, { id: 'end', name: 'Ending' },
  { id: 'r1', name: 'Rotation: Full game', origin: pk('rot-full-game') }, { id: 'r2', name: 'Rotation: Face focus', origin: pk('rot-face-focus') },
  { id: 'r3', name: 'Rotation: Camera big', origin: pk('rot-camera-big') }, { id: 'r4', name: 'Rotation: Picture in picture', origin: pk('rot-pip') },
  { id: 'r5', name: 'Rotation: Cinematic', origin: pk('rot-cinematic') },
];
const ROT = ['r1', 'r2', 'r3', 'r4', 'r5'];

function rig({ off = [] } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'ujw-rotation-'));
  const projectFile = path.join(dir, 'project.json');
  writeFileSync(projectFile, JSON.stringify({ id: 'p1', scenes: SCENES }));
  let t = Date.parse('2026-12-11T18:00:00Z');
  const recent = [];
  const activated = [];
  let active = 'lobby';
  const api = createAutoScenes({
    host: { call: async (m) => (m === 'overlay.stats' ? { sitrep: { up: false }, game: { recent: recent.slice() } } : {}) },
    flags: { isOn: (id) => !off.includes(id) },
    dataDir: dir, projectFile: () => projectFile, cfg: CFG, now: () => t,
    json: (res, code, body) => { res.code = code; res.body = body; },
    activate: async ({ scene }) => { activated.push(scene); active = scene; },
    setTimer: () => ({}), clearTimer: () => {},
  });
  let seq = 0;
  const hs = (live = true) => ({ live, canvases: [{ id: 'H', active }, { id: 'V', active }], campop: { up: false } });
  const r = {
    api, dir, activated,
    adv: (sec) => { t += sec * 1000; }, at: () => t,
    push: (event) => { seq += 1; recent.push({ event, status: 'unverified', atMs: t, seq }); },
    sync: (live = true) => api.sync(hs(live)),
    run: async (sec) => { for (let i = 0; i < sec; i++) { t += 1000; await api.sync(hs(true)); } },
    call: async (method, route, body = null) => { const res = {}; const hit = await api.handle(method, route, body, res); return { hit, ...res }; },
    picture: (mad) => { mkdirSync(path.join(dir, 'live'), { recursive: true }); writeFileSync(path.join(dir, 'live', 'picture-still.state.json'), JSON.stringify({ v: 1, atMs: t, stillMs: 0, mad })); },
    /** live, Starting soon, the lobby, a death starts the match */
    toMatch: async () => {
      await r.sync(false); await r.sync(true);
      r.adv(CFG.holds.startingSec); await r.sync(true);
      r.adv(CFG.poll.gameMs / 1000); await r.sync(true); // the first game read only marks what is there
      r.adv(CFG.holds.minDwellSec); r.push('death'); await r.sync(true);
      r.adv(CFG.holds.matchStartHoldSec); await r.sync(true);
      assert.equal(api.machine().view().state, 'match');
    },
    done: () => rmSync(dir, { recursive: true, force: true }),
  };
  return r;
}

describe('D519 rotation, studio UI side', () => {
  test('GET: the pack scenes are ticked by default; each action and motion uses the scene with its tag', async () => {
    const r = rig();
    try {
      const g = await r.call('GET', '/ui/api/auto-scenes');
      assert.equal(g.code, 200);
      const R = g.body.rotation;
      assert.equal(R.on, true);
      assert.equal(R.flag, 'auto-scenes-rotation');
      assert.deepEqual([R.minSec, R.maxSec], [30, 120]);
      assert.deepEqual(R.scenes.filter((s) => s.on).map((s) => s.id), ROT);
      assert.deepEqual(Object.fromEntries(R.actions.map((a) => [a.id, a.scene])), { 'kill-streak': 'r5', death: 'r2', win: 'r3' });
      assert.equal(R.motion.scene, 'r1');
      assert.equal(R.timers.length, 0);
      assert.equal(g.body.moves.rotation.flag, 'auto-scenes-rotation');
      assert.deepEqual(g.body.scenes.filter((s) => ROT.includes(s.id)).map((s) => s.role), ['gameplay', 'gameplay', 'gameplay', 'gameplay', 'gameplay']);
    } finally { r.done(); }
  });

  test('a match: a rotation scene by id, then random switches through the click path, never the same twice in a row', async () => {
    const r = rig();
    try {
      await r.toMatch();
      const first = r.activated.at(-1);
      assert.ok(ROT.includes(first), r.activated.join());
      await r.run(900);
      const rot = r.activated.slice(r.activated.indexOf(first));
      assert.ok(rot.length >= 8, rot.join());
      for (let i = 1; i < rot.length; i++) { assert.ok(ROT.includes(rot[i])); assert.notEqual(rot[i], rot[i - 1]); }
      const day = new Date(r.at()).toISOString().slice(0, 10);
      const log = readFileSync(path.join(r.dir, 'live', 'auto-scenes', `${day}.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.ok(log.some((e) => e.kind === 'switch' && e.by === 'random' && e.reason && e.at && ROT.includes(e.scene)));
      assert.ok(log.some((e) => e.kind === 'switched' && ROT.includes(e.scene)));
    } finally { r.done(); }
  });

  test('a death switches to Face focus; lots of motion in the picture state holds Full game', async () => {
    const r = rig();
    try {
      await r.toMatch();
      await r.run(CFG.holds.minDwellSec);
      if (r.activated.at(-1) === 'r2') await r.run(130);
      await r.run(CFG.holds.minDwellSec);
      r.push('death');
      await r.run(CFG.poll.gameMs / 1000);
      assert.equal(r.activated.at(-1), 'r2');
      const n = r.activated.length;
      await r.run(CFG.holds.minDwellSec + 1);
      r.picture(CFG.rotation.motion.busyMad + 10);
      for (let i = 0; i < 60; i++) { r.adv(1); r.picture(CFG.rotation.motion.busyMad + 10); await r.sync(true); }
      assert.ok(r.activated.slice(n).includes('r1'), r.activated.slice(n).join());
      assert.equal(r.activated.at(-1), 'r1', 'busy play stays on the full game');
    } finally { r.done(); }
  });

  test('the rotation switch off: the D511 gameplay scene (first by role) and no rotation', async () => {
    const r = rig({ off: ['auto-scenes-rotation'] });
    try {
      await r.toMatch();
      assert.equal(r.activated.at(-1), 'game');
      const n = r.activated.length;
      await r.run(600);
      assert.equal(r.activated.length, n);
    } finally { r.done(); }
  });

  test('POST rotation saves range, ticks, timers and rules; they apply on the next tick', async () => {
    const r = rig();
    try {
      let p = await r.call('POST', '/ui/api/auto-scenes/rotation', { minSec: 20, maxSec: 25, scenes: ['r2', 'r4'] });
      assert.equal(p.code, 200, JSON.stringify(p.body));
      assert.deepEqual([p.body.rotation.minSec, p.body.rotation.maxSec], [20, 25]);
      assert.deepEqual(p.body.rotation.scenes.filter((s) => s.on).map((s) => s.id), ['r2', 'r4']);
      p = await r.call('POST', '/ui/api/auto-scenes/rotation', { timers: [{ scene: 'r3', everySec: 120, forSec: 10 }], actions: { death: { on: false }, win: { scene: 'r1', holdSec: 9 } }, motion: { on: false } });
      assert.equal(p.code, 200, JSON.stringify(p.body));
      const R = p.body.rotation;
      assert.deepEqual(R.timers, [{ scene: 'r3', everySec: 120, forSec: 10 }]);
      assert.equal(R.actions.find((a) => a.id === 'death').on, false);
      assert.deepEqual([R.actions.find((a) => a.id === 'win').scene, R.actions.find((a) => a.id === 'win').holdSec], ['r1', 9]);
      assert.equal(R.motion.on, false);
      p = await r.call('POST', '/ui/api/auto-scenes/rotation', { actions: { win: { scene: null } } });
      assert.equal(p.body.rotation.actions.find((a) => a.id === 'win').scene, 'r3', 'null: back to the tag scene');
      const saved = JSON.parse(readFileSync(path.join(r.dir, 'auto-scenes.json'), 'utf8'));
      assert.deepEqual(saved.rotation, { minSec: 20, maxSec: 25 });
      assert.deepEqual(saved.projects.p1.rotation.scenes, ['r2', 'r4']);
      await r.toMatch();
      await r.run(300);
      const rot = r.activated.slice(r.activated.findIndex((x) => ROT.includes(x)));
      assert.ok(rot.every((x) => ['r2', 'r3', 'r4'].includes(x)), rot.join());
      // a live change: untick r4, the next switches use r2 and the timer scene only
      await r.call('POST', '/ui/api/auto-scenes/rotation', { scenes: ['r2', 'r5'] });
      const n = r.activated.length;
      await r.run(300);
      assert.ok(r.activated.slice(n).every((x) => ['r2', 'r3', 'r5'].includes(x)), r.activated.slice(n).join());
      assert.ok(r.activated.slice(n).includes('r5'));
    } finally { r.done(); }
  });

  test('POST rotation refuses bad input and saves nothing of it', async () => {
    const r = rig();
    try {
      const bad = async (body, code = 400) => { const p = await r.call('POST', '/ui/api/auto-scenes/rotation', body); assert.equal(p.code, code, JSON.stringify(body)); return p; };
      await bad({});
      await bad({ other: 1 });
      await bad({ minSec: 2 });
      await bad({ minSec: 30.5 });
      assert.match((await bad({ minSec: 200, maxSec: 100 })).body.text, /shortest time/);
      await bad({ scenes: ['nope'] }, 404);
      await bad({ scenes: ['r1', 'r1'] });
      await bad({ scenes: 'r1' });
      assert.match((await bad({ timers: [{ scene: 'r1', everySec: 60, forSec: 60 }] })).body.text, /less time/);
      await bad({ timers: [{ scene: 'r1', everySec: 1, forSec: 1 }] });
      await bad({ timers: Array.from({ length: CFG.rotation.timers.max + 1 }, () => ({ scene: 'r1', everySec: 60, forSec: 5 })) });
      await bad({ actions: { headshot: { on: true } } });
      await bad({ actions: { death: { holdSec: 999 } } });
      await bad({ actions: { death: { on: 'yes' } } });
      await bad({ motion: { scene: 'nope' } }, 404);
      const g = await r.call('GET', '/ui/api/auto-scenes');
      assert.deepEqual([g.body.rotation.minSec, g.body.rotation.maxSec], [30, 120]);
    } finally { r.done(); }
  });
});
