// SPDX-License-Identifier: GPL-3.0-or-later
// Theme engine (theme packs plan 2026-12-13, TP4): eligibility, scoring, seeded no-repeat picks, change gate.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mulberry32 } from '../services/overlay-server/guards.mjs';
import { autoChangeAllowed, eligibleThemes, inSeasonWindow, MIN_GAP_MS, paletteMatch, pickTheme, scoreTheme } from '../services/themes/theme-engine.mjs';

const THEMES = [
  { id: 'solar-obsidian', dark: true, flag: 'theme-pack-solar-obsidian', accent: '#ff9f1c' },
  { id: 'geiger-bunker', dark: true, flag: 'theme-pack-geiger-bunker', accent: '#9be22d' },
  { id: 'combat', dark: true, accent: '#ff8a1e' },
  { id: 'studio-light', dark: false, accent: '#3366ff' },
  { id: 'halloween-2026', dark: true, season: { from: '10-01', to: '11-05' }, accent: '#e06c57' },
];

test('eligible: pack flags, light themes out of gameplay, seasonal only in window', () => {
  const dec = new Date(2026, 11, 13), oct = new Date(2026, 9, 20);
  assert.deepEqual(eligibleThemes(THEMES, { role: 'match', date: dec }), ['combat']);
  assert.deepEqual(eligibleThemes(THEMES, { role: 'match', flags: { 'theme-pack-solar-obsidian': true }, date: dec }), ['solar-obsidian', 'combat']);
  assert.deepEqual(eligibleThemes(THEMES, { role: 'starting', date: dec }), ['combat', 'studio-light']);
  assert.ok(eligibleThemes(THEMES, { role: 'match', date: oct }).includes('halloween-2026'));
  assert.equal(inSeasonWindow({ from: '12-20', to: '01-05' }, new Date(2027, 0, 2)), true, 'a window may wrap the year');
  assert.equal(inSeasonWindow({ from: '12-20', to: '01-05' }, new Date(2027, 0, 9)), false);
});

test('palette match and score', () => {
  assert.equal(paletteMatch('#ff9f1c', '#ff9f1c'), 1);
  assert.ok(paletteMatch('#ff9f1c', '#ff8a1e') > 0.8);
  assert.ok(paletteMatch('#ff9f1c', '#2bd9f0') < 0.2);
  assert.equal(paletteMatch(null, '#ff9f1c'), 0);
  assert.equal(paletteMatch('red', '#ff9f1c'), 0);
  assert.equal(scoreTheme(), 1);
  assert.equal(scoreTheme({ affinity: true, match: 1 }), 4.5);
});

test('pick: same seed same pick; never repeats the last 2 while others exist; game affinity wins more often', () => {
  const cands = THEMES.filter((t) => t.dark && !t.season);
  const a = pickTheme(cands, { rng: mulberry32(7) }), b = pickTheme(cands, { rng: mulberry32(7) });
  assert.equal(a.id, b.id);
  const rng = mulberry32(42);
  let history = [];
  const picks = [];
  for (let i = 0; i < 30; i++) { const r = pickTheme(cands, { rng, history }); picks.push(r.id); history = r.history; }
  for (let i = 2; i < picks.length; i++) assert.ok(picks[i] !== picks[i - 1] && picks[i] !== picks[i - 2], `repeat at ${i}`);
  const count = { };
  const rng2 = mulberry32(99);
  for (let i = 0; i < 600; i++) { const r = pickTheme(cands, { rng: rng2, suited: ['geiger-bunker'], noRepeatLast: 0 }); count[r.id] = (count[r.id] ?? 0) + 1; }
  assert.ok(count['geiger-bunker'] > count['solar-obsidian'] && count['geiger-bunker'] > count.combat, JSON.stringify(count));
  assert.equal(pickTheme([], { rng }), null);
  assert.throws(() => pickTheme(cands, {}), /seeded rng/);
});

test('auto change gate: lock, busy, gap, then only at a scene switch or quiet moment', () => {
  const now = 50 * 60000;
  assert.match(autoChangeAllowed({ now, locked: true, atSceneSwitch: true }).reason, /Keep this theme/);
  assert.match(autoChangeAllowed({ now, busy: true, atSceneSwitch: true }).reason, /on screen/);
  assert.match(autoChangeAllowed({ now, lastChangeAt: now - MIN_GAP_MS + 1, atSceneSwitch: true }).reason, /10 minutes/);
  assert.match(autoChangeAllowed({ now }).reason, /waiting/);
  assert.deepEqual(autoChangeAllowed({ now, lastChangeAt: now - MIN_GAP_MS, quiet: true }), { ok: true });
  assert.deepEqual(autoChangeAllowed({ now, atSceneSwitch: true }), { ok: true });
});
