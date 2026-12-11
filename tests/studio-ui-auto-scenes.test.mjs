// SPDX-License-Identifier: GPL-3.0-or-later
// D511 automatic scenes, the studio UI server side (services/studio-ui/auto-scenes.mjs) with a fake host: go-live puts
// the Starting soon scene on air through opts.activate (the click path), a scene on air already is not activated again,
// game events from overlay.stats game.recent count once and the ones from before going live are not replayed, End
// stream holds the stop for the Ending scene and a second click stops at once, the routes save roles and the pause
// minutes per project and refuse bad input, a scene click pauses switching, switches off = no hold.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAutoScenes, levelSummary, newGameEvents, readPictureStill } from '../services/studio-ui/auto-scenes.mjs';
import { DEFAULT_AUTO_SCENES_FILE, loadAutoScenesConfig, parseAutoScenesConfig } from '../services/event-core/auto-scenes.mjs';

const CFG = loadAutoScenesConfig();
const SCENES = [{ id: 'start', name: 'Starting soon' }, { id: 'lobby', name: 'Lobby' }, { id: 'game', name: 'Gameplay' }, { id: 'brb', name: 'BRB' }, { id: 'end', name: 'Ending' }];

function rig({ off = [], scenes = SCENES, cfg = CFG, levels = null } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'ujw-auto-scenes-'));
  const projectFile = path.join(dir, 'project.json');
  writeFileSync(projectFile, JSON.stringify({ id: 'p1', scenes }));
  let t = Date.parse('2026-12-10T18:00:00Z');
  const recent = [];
  const activated = [];
  const timers = [];
  let active = 'lobby';
  const api = createAutoScenes({
    host: { call: async (m) => (m === 'overlay.stats' ? { sitrep: { up: false }, game: { recent: recent.slice() } } : m === 'campop.voiceLevels' && levels ? { levels: levels() } : {}) },
    flags: { isOn: (id) => !off.includes(id) },
    dataDir: dir, projectFile: () => projectFile, cfg, now: () => t,
    json: (res, code, body) => { res.code = code; res.body = body; },
    activate: async ({ scene }) => { activated.push(scene); active = scene; },
    setTimer: (fn, ms) => { const h = { fn, ms }; timers.push(h); return h; },
    clearTimer: (h) => { const i = timers.indexOf(h); if (i >= 0) timers.splice(i, 1); },
  });
  let seq = 0;
  return {
    api, dir, activated, timers, recent,
    hs: (live = true) => ({ live, canvases: [{ id: 'H', active }, { id: 'V', active }], campop: { up: false } }),
    adv: (sec) => { t += sec * 1000; }, at: () => t,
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
  test('D511 BRB: the picture-still file is read while fresh, refused when stale, junk or missing', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ujw-picture-'));
    try {
      const now = 1_765_000_000_000;
      assert.equal(readPictureStill(dir, now, 15000), null, 'no file');
      mkdirSync(path.join(dir, 'live'), { recursive: true });
      const put = (o) => writeFileSync(path.join(dir, 'live', 'picture-still.state.json'), typeof o === 'string' ? o : JSON.stringify(o));
      put({ v: 1, atMs: now - 2000, stillMs: 61000, mad: 0.31, moving: false });
      assert.deepEqual(readPictureStill(dir, now, 15000), { stillMs: 61000, mad: 0.31 });
      put({ v: 1, atMs: now - 16000, stillMs: 61000, mad: 0.31 });
      assert.equal(readPictureStill(dir, now, 15000), null, 'stale: the clipper is not scanning');
      put({ v: 1, atMs: now, stillMs: null, mad: null });
      assert.deepEqual(readPictureStill(dir, now, 15000), { stillMs: null, mad: null }, 'the meter starts over');
      put({ v: 1, atMs: now, stillMs: -5, mad: 'x' });
      assert.deepEqual(readPictureStill(dir, now, 15000), { stillMs: null, mad: null });
      for (const bad of ['{', '[]', JSON.stringify({ v: 2, atMs: now, stillMs: 1 })]) { put(bad); assert.equal(readPictureStill(dir, now, 15000), null, bad); }
      assert.equal(readPictureStill(undefined, now, 15000), null);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  test('D511 BRB: mic level summary', () => {
    assert.equal(levelSummary([]), null);
    assert.equal(levelSummary(undefined), null);
    assert.deepEqual(levelSummary([0.5, 0.1, 'x', NaN, 0.2, 0.0001234567]), { n: 4, min: 0.000123, p50: 0.2, p90: 0.5, max: 0.5 });
  });
  test('D511 BRB: picture still + mic quiet (a level set in the data) switch to BRB; the picture moving brings the lobby back', async () => {
    const raw = JSON.parse(readFileSync(DEFAULT_AUTO_SCENES_FILE, 'utf8'));
    const cfg = parseAutoScenesConfig({ ...raw, brb: { ...raw.brb, mic: { quietLevel: 0.05 } } });
    let lv = [0.2, 0.3];
    const r = rig({ cfg, levels: () => lv });
    const still = (ms) => { mkdirSync(path.join(r.dir, 'live'), { recursive: true }); writeFileSync(path.join(r.dir, 'live', 'picture-still.state.json'), JSON.stringify({ v: 1, atMs: r.at(), stillMs: ms, mad: 0.1 })); };
    try {
      await r.api.sync(r.hs(false));
      await r.api.sync(r.hs(true));
      r.adv(CFG.holds.startingSec);
      await r.api.sync(r.hs(true));
      assert.deepEqual(r.activated, ['start', 'lobby']);
      lv = [0.001, 0.002];
      still(0);
      await r.api.sync(r.hs(true)); // the mic goes quiet now (read on the next mic poll)
      const need = cfg.brb.quietMinutes * 60;
      for (let s = 0; s <= need; s += cfg.poll.micMs / 1000) { r.adv(cfg.poll.micMs / 1000); still((s + 5) * 1000); await r.api.sync(r.hs(true)); }
      assert.deepEqual(r.activated.slice(-1), ['brb']);
      r.adv(CFG.holds.minDwellSec); still(0);
      await r.api.sync(r.hs(true));
      assert.deepEqual(r.activated.slice(-1), ['lobby'], 'the picture moved: back');
      const rows = readFileSync(path.join(r.dir, 'live', 'brb-measure', '2026-12-10.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.ok(rows.length >= need / (cfg.poll.micMs / 1000));
      for (const row of rows) assert.deepEqual(Object.keys(row).sort(), ['at', 'mic', 'picture', 'state']);
      assert.ok(rows.some((x) => x.state === 'lobby' && x.mic.max <= 0.002 && x.picture.stillMs >= 170_000), 'quiet and still rows before BRB');
      assert.ok(rows.some((x) => x.state === 'brb' && x.picture.stillMs === 0), 'the row that saw the picture move while in BRB');
    } finally { r.done(); }
  });
  test('D511 BRB: committed data (no quiet level) never switches, but the measurement log records the mic and the picture while live only', async () => {
    let lv = [0.001];
    const r = rig({ levels: () => lv });
    try {
      await r.api.sync(r.hs(false));
      await r.api.sync(r.hs(false));
      assert.equal(existsSync(path.join(r.dir, 'live', 'brb-measure')), false, 'off air: no log');
      await r.api.sync(r.hs(true));
      for (let i = 0; i < 80; i++) {
        r.adv(5);
        mkdirSync(path.join(r.dir, 'live'), { recursive: true });
        writeFileSync(path.join(r.dir, 'live', 'picture-still.state.json'), JSON.stringify({ v: 1, atMs: r.at(), stillMs: i * 5000, mad: 0.1 }));
        await r.api.sync(r.hs(true));
      }
      assert.ok(!r.activated.includes('brb'), 'no mic quiet level: BRB never fires');
      const rows = readFileSync(path.join(r.dir, 'live', 'brb-measure', '2026-12-10.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.ok(rows.length >= 70);
      assert.deepEqual(rows.at(-1).mic, { n: 1, min: 0.001, p50: 0.001, p90: 0.001, max: 0.001 });
      assert.equal(rows.at(-1).picture.stillMs, 79 * 5000);
      lv = null;
    } finally { r.done(); }
  });
  test('D511 BRB: mic quiet time never carries across an empty read, a gap in the polls or the switches going off', async () => {
    const raw = JSON.parse(readFileSync(DEFAULT_AUTO_SCENES_FILE, 'utf8'));
    const cfg = parseAutoScenesConfig({ ...raw, brb: { ...raw.brb, mic: { quietLevel: 0.05 } } });
    const step = cfg.poll.micMs / 1000;
    const need = cfg.brb.quietMinutes * 60;
    for (const [label, breakIt] of [
      ['an empty read', async (r, set) => { set(null); r.adv(step); await r.sync(); set([0.001]); }],
      ['a gap of three polls', async (r) => { r.adv(3 * step); }],
      ['the BRB switch off for one poll', async (r, set, flags) => { flags.push('auto-scenes-brb'); r.adv(step); await r.sync(); flags.pop(); }],
      ['automatic scenes off for one poll', async (r, set, flags) => { flags.push('auto-scenes'); r.adv(step); await r.sync(); flags.pop(); }],
    ]) {
      let lv = [0.001];
      const off = [];
      const r = rig({ cfg, levels: () => lv, off });
      r.sync = async () => {
        mkdirSync(path.join(r.dir, 'live'), { recursive: true });
        writeFileSync(path.join(r.dir, 'live', 'picture-still.state.json'), JSON.stringify({ v: 1, atMs: r.at(), stillMs: 3_600_000, mad: 0.1 }));
        await r.api.sync(r.hs(true));
      };
      try {
        await r.api.sync(r.hs(false));
        await r.sync();
        r.adv(CFG.holds.startingSec); await r.sync();
        for (let s = 0; s < need - 30; s += step) { r.adv(step); await r.sync(); }
        await breakIt(r, (v) => { lv = v; }, off);
        for (let s = 0; s < 60; s += step) { r.adv(step); await r.sync(); }
        assert.ok(!r.activated.includes('brb'), `${label}: the quiet time started over`);
        for (let s = 0; s <= need; s += step) { r.adv(step); await r.sync(); }
        assert.deepEqual(r.activated.slice(-1), ['brb'], `${label}: BRB after a full quiet time`);
      } finally { r.done(); }
    }
  });
  test('D511 BRB: the measurement log is off while automatic scenes are off; files older than keepDays are deleted', async () => {
    const r = rig({ off: ['auto-scenes'], levels: () => [0.001] });
    try {
      await r.api.sync(r.hs(false));
      await r.api.sync(r.hs(true));
      for (let i = 0; i < 3; i++) { r.adv(5); await r.api.sync(r.hs(true)); }
      assert.equal(existsSync(path.join(r.dir, 'live', 'brb-measure')), false, 'master off: no log');
    } finally { r.done(); }
    const r2 = rig({ levels: () => [0.001] });
    try {
      const dir = path.join(r2.dir, 'live', 'brb-measure');
      mkdirSync(dir, { recursive: true });
      for (const f of ['2026-11-01.jsonl', '2026-11-26.jsonl', '2026-11-25.jsonl', 'notes.txt']) writeFileSync(path.join(dir, f), '{}\n');
      await r2.api.sync(r2.hs(false));
      await r2.api.sync(r2.hs(true));
      r2.adv(5); await r2.api.sync(r2.hs(true));
      assert.equal(CFG.brb.measureKeepDays, 14);
      assert.deepEqual(readdirSync(dir).sort(), ['2026-11-26.jsonl', '2026-12-10.jsonl', 'notes.txt'], 'older than 14 days (2026-11-26) go');
    } finally { r2.done(); }
  });
  test('D511 BRB: the BRB switch off reads neither the mic nor the picture and writes no log', async () => {
    let calls = 0;
    const r = rig({ off: ['auto-scenes-brb'], levels: () => { calls += 1; return [0.001]; } });
    try {
      await r.api.sync(r.hs(false));
      await r.api.sync(r.hs(true));
      for (let i = 0; i < 5; i++) { r.adv(5); await r.api.sync(r.hs(true)); }
      assert.equal(calls, 0);
      assert.equal(existsSync(path.join(r.dir, 'live', 'brb-measure')), false);
    } finally { r.done(); }
  });
});