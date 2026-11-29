// SPDX-License-Identifier: GPL-3.0-or-later
// RL4 (D445) clips.realismLooks in settings.json: the realism look per reel type (off, one look, random from ticks),
// same rules as services/clip/clip_realism.py problems(); and what GET /ui/api/settings offers (the looks, the types).
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { readSettings, realismLooksProblems, settingsProblems, writeSettings } from '../services/studio-ui/user-settings.mjs';
import { realismLookInfo } from '../services/studio-ui/server.mjs';

test('realismLooksProblems: good values pass, bad ones say why (RL4)', () => {
  assert.deepEqual(realismLooksProblems({ byType: { reel: { mode: 'one', look: 'cinematic', ticks: [] },
    impact: { mode: 'random', look: null, ticks: ['filmic', 'night-neon'] }, montage: { mode: 'off' } } }), []);
  assert.deepEqual(realismLooksProblems({}), []);
  // D459: every edit type
  assert.deepEqual(realismLooksProblems({ byType: { beatdrop: { mode: 'off' }, countdown: { mode: 'random', ticks: ['filmic'] }, long: { mode: 'one', look: 'cinematic' } } }), []);
  const bad = [
    [{ byType: { shorts: { mode: 'off' } } }, /unknown reel type shorts/],
    [{ byType: { reel: { mode: 'sometimes' } } }, /mode must be one of off, one, random/],
    [{ byType: { reel: { mode: 'one' } } }, /one look needs the look/],
    [{ byType: { reel: { mode: 'one', look: '../x' } } }, /look id/],
    [{ byType: { reel: { mode: 'random', ticks: ['aa', 'aa'] } } }, /different look ids/],
    [{ byType: { reel: { mode: 'off', extra: 1 } } }, /unknown clips.realismLooks.byType.reel setting extra/],
    [{ pool: [] }, /unknown clips.realismLooks setting pool/],
    [[], /must be an object/],
  ];
  for (const [v, re] of bad) assert.match(realismLooksProblems(v).join('; '), re, JSON.stringify(v));
  assert.match(settingsProblems({ clips: { realismLooks: { byType: { reel: { mode: 'x' } } } } }).join(), /mode must be/);
});

test('writeSettings: realism looks merge type by type; readSettings drops a bad stored value (RL4)', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ujw-rl4-set-'));
  try {
    assert.equal(readSettings(dir).clips.realismLooks, undefined, 'nothing saved: no value (all off)');
    writeSettings(dir, { clips: { realismLooks: { byType: { reel: { mode: 'one', look: 'cinematic', ticks: [] } } } } });
    writeSettings(dir, { clips: { realismLooks: { byType: { montage: { mode: 'random', look: null, ticks: ['gritty-war'] } } } } });
    const s = readSettings(dir).clips.realismLooks;
    assert.deepEqual(s, { byType: { reel: { mode: 'one', look: 'cinematic', ticks: [] }, montage: { mode: 'random', look: null, ticks: ['gritty-war'] } } });
    const raw = JSON.parse(readFileSync(path.join(dir, 'settings.json'), 'utf8'));
    assert.deepEqual(raw.clips.realismLooks, s);
    // D459: a stored type that breaks the rules is left out on read (= its default, as clip_realism.effective); the rest stay
    writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ clips: { realismLooks: { byType: { reel: { mode: 'x' }, long: { mode: 'off' } } } } }));
    assert.deepEqual(readSettings(dir).clips.realismLooks, { byType: { long: { mode: 'off' } } });
    writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ clips: { realismLooks: [] } }));
    assert.equal(readSettings(dir).clips.realismLooks, undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('realismLookInfo: every look of data/looks with its summary and swatch, Filmic first; every edit type and the D459 default', () => {
  const i = realismLookInfo();
  assert.deepEqual(i.types, ['reel', 'impact', 'montage', 'beatdrop', 'countdown', 'long']);
  assert.deepEqual(i.defaults, { mode: 'random', look: null, ticks: ['filmic', 'cinematic', 'dark-cinematic', 'gritty-war'] });
  assert.equal(i.looks[0].id, 'filmic');
  assert.equal(i.looks.length, 7);
  for (const l of i.looks) { assert.ok(l.name && l.summary); assert.equal(l.swatch.length, 5); }
});
