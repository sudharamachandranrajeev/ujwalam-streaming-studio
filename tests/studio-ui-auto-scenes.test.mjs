// SPDX-License-Identifier: GPL-3.0-or-later
// D511 automatic scenes, the studio UI server side (services/studio-ui/auto-scenes.mjs) with a fake host: go-live puts
// the Starting soon scene on air through opts.activate (the click path), a scene on air already is not activated again,
// game events from overlay.stats game.recent count once and the ones from before going live are not replayed, End
// stream holds the stop for the Ending scene and a second click stops at once, the routes save roles and the pause
// minutes per project and refuse bad input, a scene click pauses switching, switches off = no hold.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAutoScenes, newGameEvents } from '../services/studio-ui/auto-scenes.mjs';
import { loadAutoScenesConfig } from '../services/event-core/auto-scenes.mjs';

const CFG = loadAutoScenesConfig();
const SCENES = [{ id: 'start', name: 'Starting soon' }, { id: 'lobby', name: 'Lobby' }, { id: 'game', name: 'Gameplay' }, { id: 'brb', name: 'BRB' }, { id: 'end', name: 'Ending' }];

function rig({ off = [], scenes = SCENES } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'ujw-auto-scenes-'));
  const projectFile = path.join(dir, 'project.json');
  writeFileSync(projectFile, JSON.stringify({ id: 'p1', scenes }));
  let t = Date.parse('2026-12-10T18:00:00Z');
  const recent = [];
  const activated = [];
  const timers = [];
  let active = 'lobby';
  const api = createAutoScenes({
    host: { call: async (m) => (m === 'overlay.stats' ? { sitrep: { up: false }, game: { recent: recent.slice() } } : {}) },
    flags: { isOn: (id) => !off.includes(id) },
    dataDir: dir, projectFile: () => projectFile, cfg: CFG, now: () => t,
    json: (res, code, body) => { res.code = code; res.body = body; },
    activate: async ({ scene }) => { activated.push(scene); active = scene; },
    setTimer: (fn, ms) => { const h = { fn, ms }; timers.push(h); return h; },
    clearTimer: (h) => { const i = timers.indexOf(h); if (i >= 0) timers.splice(i, 1); },
  });
  let seq = 0;
  return {
    api, dir, activated, timers, recent,
    hs: (live = true) => ({ live, canvases: [{ id: 'H', active }, { id: 'V', active }], campop: { up: false } }),
    adv: (sec) => { t += sec * 1000; },
    push: (event) => { seq += 1; recent.push({ event, status: 'unverified', atMs: t, seq }); },
    call: async (method, route, body = null) => { const res = {}; const hit = await api.handle(method, route, body, res); return { hit, ...res }; },
    done: () => rmSync(dir, { recursive: true, force: true }),
  };
}

describe('studio UI side', () => {
  test('go live: Starting soon, then the lobby; a kill brings gameplay after the hold and the kill chain', async () => {
    const r = rig();
    try {
      await r.api.sync(r.hs(false));
      await r.api.sync(r.hs(true));
      assert.deepEqual(r.activated, ['start']);
      r.adv(CFG.holds.startingSec);
      await r.api.sync(r.hs(true));
      assert.deepEqual(r.activated, ['start', 'lobby']);
      r.adv(CFG.holds.minDwellSec);
      r.push('kill');
      await r.api.sync(r.hs(true));
      r.adv(CFG.holds.matchStartHoldSec + CFG.moment.killChainSec);
      await r.api.sync(r.hs(true));
      assert.deepEqual(r.activated, ['start', 'lobby', 'game']);
      assert.equal(r.api.view().state, 'match');
      const log = readFileSync(path.join(r.dir, 'live', 'auto-scenes', '2026-12-10.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.ok(log.some((e) => e.kind === 'switched' && e.scene === 'game'));
      assert.ok(log.every((e) => typeof e.at === 'string' && typeof e.kind === 'string'));
    } finally { r.done(); }
  });
  test('a scene on air already is not activated again; resumed mid-stream does not switch', async () => {
    const r = rig();
    try {
      await r.api.sync(r.hs(true)); // the studio started while live
      assert.deepEqual(r.activated, []);
      assert.equal(r.api.view().state, 'lobby');
    } finally { r.done(); }
  });
  test('events from before going live are not replayed; each event counts once', () => {
    const seen = new Set();
    const game = { recent: [{ event: 'win', status: 'unverified', atMs: 1, seq: 1 }] };
    assert.deepEqual(newGameEvents(game, seen, { first: true }), []);
    game.recent.push({ event: 'kill', status: 'verified', atMs: 2, seq: 2 }, { event: 'Bad Name', atMs: 3, seq: 3 });
    assert.deepEqual(newGameEvents(game, seen), [{ event: 'kill', status: 'verified', atMs: 2, seq: 2 }]);
    assert.deepEqual(newGameEvents(game, seen), []);
  });
  test('End stream: the Ending scene goes on air and the stop follows the hold; a second click stops at once', async () => {
    const r = rig();
    try {
      await r.api.sync(r.hs(false));
      await r.api.sync(r.hs(true));
      let stops = 0;
      const held = await r.api.endRequested(async () => { stops += 1; });
      assert.equal(held.verdict, 'allow');
      assert.equal(held.ending.holdMs, CFG.ending.holdSec * 1000);
      assert.match(held.warning, /Click Stop again/);
      assert.deepEqual(r.activated.slice(-1), ['end']);
      assert.equal(r.timers.length, 1);
      await r.timers[0].fn();
      assert.equal(stops, 1);
      const again = await r.api.endRequested(async () => { stops += 1; });
      assert.equal(again, null, 'already ending: the click path stops now');
    } finally { r.done(); }
  });
  test('End stream clicked twice in the hold: the timer is dropped, the click stops now', async () => {
    const r = rig();
    try {
      await r.api.sync(r.hs(false));
      await r.api.sync(r.hs(true));
      await r.api.endRequested(async () => {});
      assert.equal(r.timers.length, 1);
      assert.equal(await r.api.endRequested(async () => {}), null);
      assert.equal(r.timers.length, 0);
    } finally { r.done(); }
  });
  test('End stream with the switch off, no Ending scene, or off air: stop at once', async () => {
    for (const o of [{ off: ['auto-scenes-ending'] }, { off: ['auto-scenes'] }, { scenes: SCENES.filter((s) => s.id !== 'end') }]) {
      const r = rig(o);
      try {
        await r.api.sync(r.hs(false));
        await r.api.sync(r.hs(true));
        assert.equal(await r.api.endRequested(async () => {}), null, JSON.stringify(o));
        assert.equal(r.timers.length, 0);
      } finally { r.done(); }
    }
    const r = rig();
    try { await r.api.sync(r.hs(false)); assert.equal(await r.api.endRequested(async () => {}), null); } finally { r.done(); }
  });
  test('a scene click while live pauses switching; Pause and Resume routes', async () => {
    const r = rig();
    try {
      await r.api.sync(r.hs(false));
      await r.api.sync(r.hs(true));
      r.api.manual('game');
      assert.equal(r.api.view().paused, true);
      r.adv(CFG.holds.startingSec);
      await r.api.sync(r.hs(true));
      assert.deepEqual(r.activated, ['start'], 'no switch while paused');
      let x = await r.call('POST', '/ui/api/auto-scenes/resume', {});
      assert.equal(x.code, 200); assert.equal(x.body.view.paused, false);
      x = await r.call('POST', '/ui/api/auto-scenes/pause', {});
      assert.equal(x.body.view.userPaused, true);
      assert.equal((await r.call('POST', '/ui/api/auto-scenes/pause', { x: 1 })).code, 400);
    } finally { r.done(); }
  });
  test('roles route: guesses listed, a pick saved per project, auto clears it, bad input refused', async () => {
    const r = rig();
    try {
      let x = await r.call('GET', '/ui/api/auto-scenes');
      assert.equal(x.code, 200);
      assert.deepEqual(x.body.scenes.map((s) => [s.id, s.role]), [['start', 'starting'], ['lobby', 'lobby'], ['game', 'gameplay'], ['brb', 'brb'], ['end', 'ending']]);
      assert.equal(x.body.pauseMinutes, CFG.pause.manualMinutes);
      x = await r.call('POST', '/ui/api/auto-scenes/role', { scene: 'lobby', role: 'gameplay' });
      assert.equal(x.code, 200);
      assert.equal(x.body.scenes[1].from, 'user');
      const saved = JSON.parse(readFileSync(path.join(r.dir, 'auto-scenes.json'), 'utf8'));
      assert.deepEqual(saved.projects.p1.roles, { lobby: 'gameplay' });
      x = await r.call('POST', '/ui/api/auto-scenes/role', { scene: 'lobby', role: null });
      assert.equal(x.body.scenes[1].role, null);
      x = await r.call('POST', '/ui/api/auto-scenes/role', { scene: 'lobby', role: 'auto' });
      assert.equal(x.body.scenes[1].role, 'lobby');
      assert.equal((await r.call('POST', '/ui/api/auto-scenes/role', { scene: 'lobby', role: 'party' })).code, 400);
      assert.equal((await r.call('POST', '/ui/api/auto-scenes/role', { scene: 'nope', role: 'brb' })).code, 404);
      assert.equal((await r.call('POST', '/ui/api/auto-scenes/role', { scene: '../x', role: 'brb' })).code, 400);
      assert.equal((await r.call('POST', '/ui/api/auto-scenes/settings', { pauseMinutes: 10 })).code, 200);
      assert.equal((await r.call('GET', '/ui/api/auto-scenes')).body.pauseMinutes, 10);
      assert.equal((await r.call('POST', '/ui/api/auto-scenes/settings', { pauseMinutes: 0 })).code, 400);
      assert.equal((await r.call('POST', '/ui/api/auto-scenes/settings', { pauseMinutes: 2.5 })).code, 400);
      assert.equal((await r.call('GET', '/ui/api/other')).hit, false);
    } finally { r.done(); }
  });
});
