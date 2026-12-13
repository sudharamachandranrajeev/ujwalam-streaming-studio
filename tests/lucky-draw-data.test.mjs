// SPDX-License-Identifier: GPL-3.0-or-later
// CODM lucky draw data (D526): engine config and game pack validation, viewer-facing wording, guards region placement
// (side area only, never the centre or the CODM HUD zones), flags, fx test pages and registry entries.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BANNED_VIEWER_WORDS, loadLuckyDrawConfig, loadLuckyDrawPack, resolveLuckyDrawConfig, validateLuckyDrawPack } from '../services/overlay-server/lucky-draw.mjs';
import { loadGuardConfig, validateGuardConfig } from '../services/overlay-server/guards.mjs';
import { loadDefinitions, DEFAULT_FLAGS_FILE } from '../services/flags/index.mjs';
import { loadHudZones, zoneRect } from '../services/project/hud-zones.mjs';
import { validateRegistry } from '../tools/registry-validate.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (...p) => JSON.parse(readFileSync(path.join(REPO, ...p), 'utf8'));
const CFG = read('data', 'effects', 'lucky-draw.json');
const PACK = read('data', 'games', 'codm', 'lucky-draw.json');
const GUARDS = loadGuardConfig(path.join(REPO, 'data', 'effects', 'guards.json'));
const hit = (a, b) => a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3];

test('the shipped config and CODM pack are valid', () => {
  assert.doesNotThrow(() => loadLuckyDrawConfig());
  assert.doesNotThrow(() => loadLuckyDrawPack('codm'));
  assert.equal(CFG.game, 'codm');
  assert.equal(PACK.status, 'unverified');
});

test('config validation rejects slow motion, banned words and a missing free-entry note', () => {
  const bad = (mut) => { const c = structuredClone(CFG); mut(c); return () => resolveLuckyDrawConfig(c); };
  assert.throws(bad((c) => { c.timing.crate.enterMs = 650; }), /entrance < 600 ms/);
  assert.throws(bad((c) => { c.timing.panel.exitMs = 450; }), /exit < 400 ms/);
  assert.throws(bad((c) => { c.text.drawTitle = 'Place your bet'; }), /banned word/);
  assert.throws(bad((c) => { c.text.panelHow = 'Best odds tonight'; }), /banned word/);
  assert.throws(bad((c) => { c.text.note = 'Have fun'; }), /free entry/);
  assert.throws(bad((c) => { c.commands.draw = 'draw'; }), /commands/);
  assert.throws(bad((c) => { c.predict.stakeMax = 1; }), /stakes/);
});

test('pack validation: rarities in order with tokens, items for every rarity, x.5 kills line', () => {
  const bad = (mut) => { const p = structuredClone(PACK); mut(p); return () => validateLuckyDrawPack(p); };
  assert.throws(bad((p) => { p.rarities.reverse(); }), /rarities/);
  assert.throws(bad((p) => { p.rarities[0].token = '#ff0000'; }), /token/);
  assert.throws(bad((p) => { p.items = p.items.filter((i) => i.rarity !== 'legendary'); }), /legendary/);
  assert.throws(bad((p) => { p.killsLine.default = 9; }), /killsLine/);
  assert.throws(bad((p) => { p.items[0].name = 'Jackpot'; }), /name/);
});

test('viewer-facing wording: predict, draw, points; never bet, gamble, wager or odds', () => {
  for (const [k, v] of Object.entries(CFG.text)) assert.doesNotMatch(v, BANNED_VIEWER_WORDS, `text.${k}`);
  for (const it of PACK.items) assert.doesNotMatch(it.name, BANNED_VIEWER_WORDS, it.id);
  assert.equal(CFG.text.note, 'Free entry · stream points only · no purchase · no prize value');
  for (const w of ['bet', 'betting', 'gamble', 'gambling', 'wager', 'odds', 'jackpot', 'casino', 'roulette', 'slot', 'dice']) assert.match(w, BANNED_VIEWER_WORDS, w);
  for (const w of ['predict', 'draw', 'points', 'better', 'alphabet', 'oddsock']) assert.doesNotMatch(w, BANNED_VIEWER_WORDS, w);
  const flags = loadDefinitions(DEFAULT_FLAGS_FILE).filter((f) => f.id.startsWith('lucky-draw'));
  for (const f of flags) for (const s of [f.label, f.summary]) assert.doesNotMatch(s, BANNED_VIEWER_WORDS, f.id);
});

test('guards: own lane, three low-priority cards on one side region, valid config', () => {
  assert.doesNotThrow(() => validateGuardConfig(structuredClone(GUARDS)));
  assert.ok(GUARDS.lanes['lucky-draw']);
  for (const [kind, name] of Object.entries(CFG.effects)) {
    const e = GUARDS.effects[name];
    assert.ok(e, name);
    assert.equal(e.region, 'lucky-draw');
    assert.equal(e.lane, 'lucky-draw');
    assert.equal(e.durationMs, CFG.timing[kind].holdMs, `${name} duration = holdMs`);
    assert.ok(e.priority < 50, 'below kill effects and alerts');
    assert.equal(e.onOverlap, 'drop');
    assert.deepEqual(e.flashes, []);
  }
});

test('region H: side column, never the centre or a CODM HUD zone (default scene and full-canvas game)', () => {
  const [r] = GUARDS.regions['lucky-draw'].rects;
  // never the centre: the whole card sits in the left quarter, far from the middle third of the canvas. It touches the
  // left edge of the guards' broad `center` region (x from 0.2), so a centre effect and a card never show at once.
  assert.ok(r[0] + r[2] <= 0.26, 'left quarter only');
  assert.ok(hit(r, GUARDS.regions.center.rects[0]), 'shares space with centre effects, so the guards keep them apart');
  assert.ok(!hit(r, GUARDS.regions.camera.rects[0]), 'clear of the camera');
  const zones = loadHudZones('codm').zones;
  // full-canvas game: zones are canvas fractions
  for (const z of zones) assert.ok(!hit(r, [z.box.x0, z.box.y0, z.box.x1 - z.box.x0, z.box.y1 - z.box.y0]), `full canvas: clear of ${z.id}`);
  // default scene: the game layer with its crop (registry/presets/scene-default-h.json)
  const scene = read('registry', 'presets', 'scene-default-h.json');
  const game = findGame(scene);
  assert.ok(game, 'default H scene has a game layer');
  const W = 1920; const H = 1080;
  const px = { x: game.rect.x * W, y: game.rect.y * H, width: game.rect.w * W, height: game.rect.h * H, crop: game.crop };
  const shown = [game.rect.x, game.rect.y, game.rect.w, game.rect.h];
  assert.ok(hit(r, shown), 'it does overlap the game picture a little, from the left');
  assert.ok(r[0] + r[2] - game.rect.x < 0.02, 'only slightly');
  for (const z of zones) {
    const c = zoneRect(z.box, px, { width: W, height: H });
    if (!c) continue;
    assert.ok(!hit(r, [c.x0 / W, c.y0 / H, (c.x1 - c.x0) / W, (c.y1 - c.y0) / H]), `default scene: clear of ${z.id}`);
  }
});

test('region V: inside the vertical safe area, above the game band, left of the camera', () => {
  const [r] = GUARDS.regions['lucky-draw'].rectsV;
  assert.ok(r[1] >= 220 / 1920 && r[1] + r[3] <= 1 - 420 / 1920 && r[0] + r[2] <= 1 - 140 / 1080, 'V safe area');
  const scene = read('registry', 'presets', 'scene-default-v.json');
  const game = findGame(scene);
  assert.ok(r[1] + r[3] <= game.rect.y + 0.001, 'never over the game picture (or its HUD)');
  const cam = findKey(scene, 'facecam');
  assert.ok(r[0] + r[2] <= cam.rect.x, 'left of the camera');
});

test('flags: master and YouTube on by D526, Twitch and Kick off, all plain toggles in Settings > Chat', () => {
  const defs = loadDefinitions(DEFAULT_FLAGS_FILE);
  const by = (id) => defs.find((f) => f.id === id);
  for (const id of [CFG.flags.master, ...Object.values(CFG.flags.platforms)]) {
    assert.ok(by(id), id);
    assert.equal(by(id).page, 'chat');
    assert.equal(by(id).setting, true);
  }
  assert.equal(by('lucky-draw').default, true);
  assert.equal(by('lucky-draw').onBy, 'D526');
  assert.equal(by('lucky-draw-youtube').default, true);
  assert.equal(by('lucky-draw-twitch').default, false);
  assert.equal(by('lucky-draw-kick').default, false);
  assert.match(by('lucky-draw').description, /exception to the rule that new features ship off/);
});

test('fx test lists the three cards on the lucky draw page; registry has the function and preset', () => {
  const fx = read('data', 'effects', 'fx-test.json');
  for (const name of Object.values(CFG.effects)) assert.equal(fx.pages[name].rel, 'ujwalam-lucky-draw/index.html', name);
  const errors = validateRegistry(path.join(REPO, 'registry'), REPO);
  const mine = errors.filter((e) => /lucky-draw/.test(String(e.file ?? e)));
  assert.deepEqual(mine, []);
  const fn = read('registry', 'functions', 'lucky-draw.json');
  assert.equal(fn.flashesPerSec, 0);
  assert.equal(read('registry', 'presets', 'lucky-draw-supply-drop.json').function, 'lucky-draw');
});

function findKey(scene, key) {
  let out = null;
  const walk = (n) => { if (out || !n || typeof n !== 'object') return; if (n.key === key && n.rect) { out = n; return; } for (const v of Object.values(n)) walk(v); };
  walk(scene);
  return out;
}
function findGame(scene) { return findKey(scene, 'game'); }
