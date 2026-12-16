// SPDX-License-Identifier: GPL-3.0-or-later
// Theme packs TP4 (D523): the stream theme in the studio UI server (services/studio-ui/auto-theme.mjs) with fake flags,
// a fake automatic-scenes view and a fixed theme list: nothing changes off air; going live picks at once; the 10-minute
// gap, a camera pop and Keep this theme hold; in a match only a scene switch lets a change through; light themes stay
// out of gameplay and a pack whose switch is off is never offered; the user's pick and Shuffle now apply at once and
// bad input is refused; the overlay server reads what the studio wrote. Plus the Just Chatting route (lobby only) and
// the committed data (auto-theme.json, CODM suited themes, the live theme list).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAutoTheme, readFeedAccent, readSuited } from '../services/studio-ui/auto-theme.mjs';
import { JUST_CHATTING_SUGGEST_MS, createAutoScenes, justChattingScene } from '../services/studio-ui/auto-scenes.mjs';
import { seededRandom } from '../services/event-core/auto-scenes.mjs';
import { createThemeState, liveThemes, loadAutoThemeConfig, readThemeLive, uiThemeTokens } from '../services/overlay-server/overlay-themes.mjs';

const CFG = loadAutoThemeConfig();
const LIST = [
  { id: 'solar-obsidian', name: 'Solar Obsidian', dark: true, accent: '#ff9f1c', kind: 'pack', flag: 'theme-pack-solar-obsidian' },
  { id: 'geiger-bunker', name: 'Geiger Bunker', dark: true, accent: '#9be22d', kind: 'pack', flag: 'theme-pack-geiger-bunker' },
  { id: 'tactical', name: 'Tactical', dark: true, accent: '#c8b560', kind: 'colour' },
  { id: 'studio-light', name: 'Studio Light', dark: false, accent: '#0b4fd6', kind: 'colour' },
];

function rig({ off = [], state = 'lobby', moment = {} } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'ujw-auto-theme-'));
  let t = Date.parse('2026-12-13T18:00:00Z');
  const view = { state };
  let active = 'lobby';
  const api = createAutoTheme({
    flags: { isOn: (id) => !off.includes(id) }, dataDir: dir, cfg: CFG, now: () => t, rng: seededRandom(7),
    json: (res, code, body) => { res.code = code; res.body = body; },
    themes: () => ({ list: LIST }), gameId: () => 'codm',
    autoScenes: { view: () => view, moment: () => moment },
  });
  return {
    api, dir, view, moment,
    hs: (live = true, campop = false) => ({ live, canvases: [{ id: 'H', active }, { id: 'V', active }], campop: { up: campop } }),
    switchTo: (id) => { active = id; },
    adv: (min) => { t += min * 60_000; },
    cur: () => readThemeLive(dir),
    call: async (method, route, body = null) => { const res = {}; const hit = await api.handle(method, route, body, res); return { hit, ...res }; },
    done: () => rmSync(dir, { recursive: true, force: true }),
  };
}

describe('automatic theme', () => {
  test('off air nothing changes; going live picks a dark theme at once; then the 10-minute gap holds', async () => {
    const r = rig();
    try {
      await r.api.sync(r.hs(false));
      assert.equal(r.cur().theme, null);
      await r.api.sync(r.hs(true));
      const first = r.cur();
      assert.ok(['solar-obsidian', 'geiger-bunker', 'tactical'].includes(first.theme), first.theme);
      assert.equal(first.source, 'auto');
      r.adv(5);
      await r.api.sync(r.hs(true));
      assert.equal(r.cur().theme, first.theme, 'under 10 minutes: no change');
      assert.ok(r.api.view().log.some((e) => e.kind === 'wait' && /10 minutes/.test(e.why)));
      r.adv(5);
      await r.api.sync(r.hs(true));
      assert.notEqual(r.cur().theme, first.theme, 'a quiet lobby moment after 10 minutes: a different theme');
    } finally { r.done(); }
  });
  test('in a match only a scene switch lets a change through; a camera pop or SITREP card holds it', async () => {
    const r = rig({ state: 'match' });
    try {
      await r.api.sync(r.hs(true));
      const a = r.cur().theme;
      r.adv(11);
      await r.api.sync(r.hs(true));
      assert.equal(r.cur().theme, a, 'no scene switch: waits');
      r.switchTo('rot-pip');
      await r.api.sync(r.hs(true, true));
      assert.equal(r.cur().theme, a, 'camera pop up: waits');
      r.switchTo('rot-cinematic');
      r.moment.sitrep = true;
      await r.api.sync(r.hs(true));
      assert.equal(r.cur().theme, a, 'SITREP card up: waits');
      r.moment.sitrep = false;
      r.switchTo('gameplay');
      await r.api.sync(r.hs(true));
      assert.notEqual(r.cur().theme, a, 'a scene switch with nothing on screen: changes');
    } finally { r.done(); }
  });
  test('light themes stay out of gameplay; a pack whose switch is off is never picked nor offered; the flag off stops it', async () => {
    const r = rig({ off: ['theme-pack-solar-obsidian', 'theme-pack-geiger-bunker'], state: 'match' });
    try {
      await r.api.sync(r.hs(true));
      assert.equal(r.cur().theme, 'tactical', 'the only dark theme left');
      const v = r.api.view();
      assert.deepEqual(v.themes.map((x) => x.id), ['tactical', 'studio-light']);
      assert.equal(v.themes.find((x) => x.id === 'studio-light').eligible, false);
      assert.equal(v.themes.find((x) => x.id === 'tactical').suited, true, 'CODM suits tactical');
      assert.equal((await r.call('POST', '/ui/api/theme/set', { theme: 'solar-obsidian' })).code, 404, 'pack off: not offered');
    } finally { r.done(); }
    const r2 = rig({ off: ['theme-auto'] });
    try {
      await r2.api.sync(r2.hs(true));
      assert.equal(r2.cur().theme, null);
    } finally { r2.done(); }
  });
  test('a pack switched off while its theme is on air: picked again when automatic, else back to the brand theme', async () => {
    const off = [];
    const r = rig({ off });
    try {
      await r.call('POST', '/ui/api/theme/set', { theme: 'solar-obsidian' });
      r.adv(1); // well inside the 10-minute gap: the switch-off still acts at once
      off.push('theme-pack-solar-obsidian');
      await r.api.sync(r.hs(true));
      const now = r.cur();
      assert.notEqual(now.theme, 'solar-obsidian');
      assert.ok(['geiger-bunker', 'tactical'].includes(now.theme), now.theme);
      assert.equal(now.source, 'auto');
      assert.ok(r.api.view().log.some((e) => e.kind === 'pack-off' && e.theme === now.theme));
    } finally { r.done(); }
    const off2 = ['theme-auto'];
    const r2 = rig({ off: off2 });
    try {
      await r2.call('POST', '/ui/api/theme/set', { theme: 'geiger-bunker' });
      off2.push('theme-pack-geiger-bunker');
      await r2.api.sync(r2.hs(false));
      assert.equal(r2.cur().theme, null, 'automatic off (or off air): the pages go back to their own brand theme');
      await r2.api.sync(r2.hs(false));
      assert.equal(r2.api.view().log.filter((e) => e.kind === 'pack-off').length, 1, 'once');
    } finally { r2.done(); }
  });
  test('a pick of the theme already on air counts as done (at moves on); no repeated log line every tick', async () => {
    const r = rig({ off: ['theme-pack-solar-obsidian', 'theme-pack-geiger-bunker'], state: 'match' });
    try {
      await r.api.sync(r.hs(true));
      assert.equal(r.cur().theme, 'tactical');
      const at0 = r.cur().at;
      const rev0 = r.cur().rev;
      r.adv(11);
      r.switchTo('gameplay');
      await r.api.sync(r.hs(true));
      assert.equal(r.cur().theme, 'tactical', 'still the only dark theme');
      assert.ok(r.cur().at > at0, 'the gap starts again');
      assert.equal(r.cur().rev, rev0, 'no colour change, no new revision');
      const before = r.api.view().log.length;
      for (let i = 0; i < 30; i++) { r.adv(1 / 60); await r.api.sync(r.hs(true)); }
      const added = r.api.view().log.slice(before);
      assert.ok(added.length <= 1, `at most one new line in 30 ticks, got ${JSON.stringify(added)}`);
      assert.equal(r.api.view().log.filter((e) => e.kind === 'auto').length, 1, 'only the first pick is an auto line');
      assert.equal(r.api.view().log.filter((e) => e.kind === 'keep').length, 1, 'the keep note once');
    } finally { r.done(); }
  });
  test('Keep this theme holds automatic changes; the user pick and Shuffle now apply at once', async () => {
    const r = rig();
    try {
      let x = await r.call('POST', '/ui/api/theme/set', { theme: 'geiger-bunker' });
      assert.equal(x.code, 200);
      assert.deepEqual([r.cur().theme, r.cur().source], ['geiger-bunker', 'manual']);
      x = await r.call('POST', '/ui/api/theme/lock', { locked: true });
      assert.equal(x.body.theme.locked, true);
      r.adv(30);
      await r.api.sync(r.hs(true));
      assert.equal(r.cur().theme, 'geiger-bunker', 'locked');
      x = await r.call('POST', '/ui/api/theme/shuffle', {});
      assert.equal(x.code, 200);
      assert.notEqual(r.cur().theme, 'geiger-bunker', 'Shuffle now changes at once, even when locked');
      assert.equal(r.cur().locked, true, 'Shuffle keeps the lock as it was');
      x = await r.call('POST', '/ui/api/theme/set', { theme: null });
      assert.equal(r.cur().theme, null, 'null: the pages keep their brand theme');
      for (const [route, body] of [['/ui/api/theme/set', { theme: 'Bad Id' }], ['/ui/api/theme/set', { theme: 'tactical', x: 1 }], ['/ui/api/theme/lock', { locked: 'yes' }], ['/ui/api/theme/shuffle', { now: true }], ['/ui/api/theme/set', null]]) {
        assert.equal((await r.call('POST', route, body)).code, 400, `${route} ${JSON.stringify(body)}`);
      }
      assert.equal((await r.call('POST', '/ui/api/theme/set', { theme: 'nope' })).code, 404);
      const g = await r.call('GET', '/ui/api/theme');
      assert.equal(g.code, 200);
      assert.equal(g.body.flag, 'theme-auto');
      assert.ok(g.body.log.some((e) => e.kind === 'shuffle'));
      assert.equal((await r.call('GET', '/ui/api/other')).hit, false);
    } finally { r.done(); }
  });
  test('the overlay server reads what the studio wrote (theme.json for the pages)', async () => {
    const r = rig();
    try {
      await r.call('POST', '/ui/api/theme/set', { theme: 'tactical' });
      const overlay = createThemeState({ dataDir: r.dir, list: () => LIST });
      const j = overlay.json();
      assert.deepEqual([j.theme, j.source, j.rev], ['tactical', 'manual', 1]);
      writeFileSync(path.join(r.dir, 'live', 'overlay-theme.json'), '{"theme":"x;}body{","rev":-1}');
      assert.equal(readThemeLive(r.dir).theme, null, 'a bad id in the file never reaches a page');
    } finally { r.done(); }
  });
});

describe('inputs and committed data', () => {
  test('the picture accent counts only while fresh; suited themes from the game data', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ujw-accent-'));
    try {
      mkdirSync(path.join(dir, 'live'), { recursive: true });
      writeFileSync(path.join(dir, 'live', 'picture-still.state.json'), JSON.stringify({ v: 1, atMs: 1000, accent: '#ff9f1c' }));
      assert.equal(readFeedAccent(dir, 30_000, 60_000), '#ff9f1c');
      assert.equal(readFeedAccent(dir, 100_000, 60_000), null, 'stale');
      writeFileSync(path.join(dir, 'live', 'picture-still.state.json'), JSON.stringify({ v: 1, atMs: 1000, accent: 'red' }));
      assert.equal(readFeedAccent(dir, 2000, 60_000), null);
    } finally { rmSync(dir, { recursive: true, force: true }); }
    assert.ok(readSuited('codm').includes('geiger-bunker'));
    assert.deepEqual(readSuited('../x'), []);
  });
  test('auto-theme.json loads unverified; every studio theme becomes an overlay colour theme; ids are unique', () => {
    assert.equal(CFG.status, 'unverified');
    assert.equal(CFG.minGapMinutes, 10);
    const { list, css, problems } = liveThemes({ cfg: CFG });
    assert.deepEqual(problems, []);
    assert.equal(new Set(list.map((t) => t.id)).size, list.length);
    for (const id of ['solar-obsidian', 'geiger-bunker', 'bloodmoon', 'combat', 'halloween-2026', 'tactical', 'studio-light']) assert.ok(list.some((t) => t.id === id), id);
    assert.ok(list.find((t) => t.id === 'halloween-2026').season, 'seasonal');
    assert.match(css, /\[data-theme="tactical"\] \{/);
    assert.doesNotMatch(css, /\[data-theme="combat"\]/, 'brand themes live in tokens.css');
    for (const id of readSuited('codm')) assert.ok(list.some((t) => t.id === id), `suited ${id} exists`);
    assert.equal(uiThemeTokens({ bg: '#000' }), null, 'a short colour is refused');
  });
});

describe('Just Chatting (lobby only)', () => {
  test('the scene: from its template first, else by name', () => {
    assert.equal(justChattingScene([{ id: 'a', name: 'Just chatting' }, { id: 'b', name: 'X', origin: { importer: 'scene-package', id: 'sc-just-chatting-0123456789' } }]), 'b');
    assert.equal(justChattingScene([{ id: 'a', name: 'Just Chatting (H)' }]), 'a');
    assert.equal(justChattingScene([{ id: 'a', name: 'Lobby' }]), null);
  });
  test('the route switches only while live in the lobby state, through the click path, and pauses automatic scenes', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ujw-jc-'));
    try {
      const projectFile = path.join(dir, 'project.json');
      writeFileSync(projectFile, JSON.stringify({ id: 'p1', scenes: [{ id: 'lobby', name: 'Lobby' }, { id: 'jc', name: 'Just Chatting' }, { id: 'game', name: 'Gameplay' }] }));
      const activated = [];
      let live = false;
      const api = createAutoScenes({ host: { call: async () => ({}) }, flags: { isOn: () => true }, dataDir: dir, projectFile: () => projectFile, now: () => Date.parse('2026-12-13T18:00:00Z'),
        json: (res, code, body) => { res.code = code; res.body = body; }, activate: async ({ scene }) => { activated.push(scene); } });
      const call = async () => { const res = {}; await api.handle('POST', '/ui/api/auto-scenes/just-chatting', {}, res); return res; };
      assert.equal((await call()).code, 409, 'off air');
      live = true;
      await api.sync({ live, canvases: [{ id: 'H', active: 'lobby' }] }); // the studio started while live: lobby state
      assert.equal(api.view().state, 'lobby');
      assert.equal(api.view().justChatting, 'jc');
      const ok = await call();
      assert.equal(ok.code, 200);
      assert.deepEqual(activated, ['jc']);
      assert.equal(api.view().paused, true, 'a click: automatic scenes pause');
      const res = {}; await api.handle('POST', '/ui/api/auto-scenes/just-chatting', { x: 1 }, res);
      assert.equal(res.code, 400);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  test('five minutes in the lobby: the view suggests Just Chatting, only when the project has the scene', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ujw-jcs-'));
    try {
      const projectFile = path.join(dir, 'project.json');
      const write = (withJc) => writeFileSync(projectFile, JSON.stringify({ id: 'p1', scenes: [{ id: 'lobby', name: 'Lobby' }, ...(withJc ? [{ id: 'jc', name: 'Just Chatting' }] : [])] }));
      write(true);
      let t = Date.parse('2026-12-13T18:00:00Z');
      const api = createAutoScenes({ host: { call: async () => ({}) }, flags: { isOn: () => true }, dataDir: dir, projectFile: () => projectFile, now: () => t,
        json: (res, code, body) => { res.code = code; res.body = body; }, activate: async () => {} });
      await api.sync({ live: true, canvases: [{ id: 'H', active: 'lobby' }] });
      assert.equal(api.view().state, 'lobby');
      assert.equal(api.view().suggestJustChatting, false, 'not yet');
      t += JUST_CHATTING_SUGGEST_MS - 1000;
      assert.equal(api.view().suggestJustChatting, false, 'one second short');
      t += 1000;
      assert.equal(api.view().suggestJustChatting, true, 'five minutes in the lobby');
      write(false);
      assert.equal(api.view().suggestJustChatting, false, 'no Just Chatting scene: no suggestion');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
