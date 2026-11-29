// SPDX-License-Identifier: GPL-3.0-or-later
// D459 clips.slowMotion in settings.json: slow motion per edit type ({ on, factor 0.5..0.9 }), same rules as
// services/clip/clip_slowmo.py problems(); defaults from data/clip/reel-edit-defaults.json; merged type by type.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { readSettings, reelEditDefaults, settingsProblems, SLOW_MOTION_TYPES, slowMotionInfo, slowMotionProblems, writeSettings } from '../services/studio-ui/user-settings.mjs';

test('reel-edit-defaults.json: the data file both sides read (D459)', () => {
  const d = reelEditDefaults();
  assert.equal(d.status, 'proposed');
  assert.equal(d.checked, '2026-11-29');
  assert.ok(d.source);
  assert.deepEqual(d.types, ['reel', 'impact', 'montage', 'beatdrop', 'countdown', 'long']);
  assert.deepEqual(SLOW_MOTION_TYPES, ['reel', 'impact', 'montage', 'beatdrop', 'long'], 'countdown keeps its clips\' own slow motion');
  assert.deepEqual([d.slowMotion.on, d.slowMotion.factor, d.slowMotion.sec], [true, 0.5, 0.5]);
});

test('slowMotionProblems: good values pass, bad ones say why (same as clip_slowmo.problems)', () => {
  assert.deepEqual(slowMotionProblems({}), []);
  assert.deepEqual(slowMotionProblems({ byType: { reel: { on: false }, long: { on: true, factor: 0.75 }, beatdrop: { factor: 0.9 } } }), []);
  const bad = [
    [[], /must be an object/],
    [{ pool: 1 }, /unknown clips.slowMotion setting pool/],
    [{ byType: [] }, /byType must be an object/],
    [{ byType: { countdown: { on: true } } }, /unknown edit type countdown/],
    [{ byType: { reel: 1 } }, /must be an object/],
    [{ byType: { reel: { on: 'yes' } } }, /true or false/],
    [{ byType: { reel: { factor: 0.4 } } }, /from 0.5 to 0.9/],
    [{ byType: { reel: { factor: 1 } } }, /from 0.5 to 0.9/],
    [{ byType: { reel: { factor: true } } }, /from 0.5 to 0.9/],
    [{ byType: { reel: { sec: 1 } } }, /unknown clips.slowMotion.byType.reel setting sec/],
  ];
  for (const [v, re] of bad) assert.match(slowMotionProblems(v).join('; '), re, JSON.stringify(v));
  assert.match(settingsProblems({ clips: { slowMotion: { byType: { reel: { factor: 2 } } } } }).join(), /from 0.5 to 0.9/);
});

test('writeSettings: slow motion merges type by type and part by part; slowMotionInfo shows defaults for the rest', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ujw-d459-set-'));
  try {
    assert.equal(readSettings(dir).clips.slowMotion, undefined, 'nothing saved: no value (the defaults apply)');
    const i0 = slowMotionInfo(dir);
    assert.deepEqual(i0.types, SLOW_MOTION_TYPES);
    for (const t of i0.types) assert.deepEqual(i0.value.byType[t], { on: true, factor: 0.5 });
    assert.deepEqual(i0.range, { min: 0.5, max: 0.9, step: 0.05 });
    writeSettings(dir, { clips: { slowMotion: { byType: { reel: { on: false } } } } });
    writeSettings(dir, { clips: { slowMotion: { byType: { reel: { factor: 0.7 }, long: { on: true, factor: 0.6 } } } } });
    const s = readSettings(dir).clips.slowMotion;
    assert.deepEqual(s, { byType: { reel: { on: false, factor: 0.7 }, long: { on: true, factor: 0.6 } } });
    assert.deepEqual(JSON.parse(readFileSync(path.join(dir, 'settings.json'), 'utf8')).clips.slowMotion, s);
    const i = slowMotionInfo(dir);
    assert.deepEqual([i.value.byType.reel, i.value.byType.impact], [{ on: false, factor: 0.7 }, { on: true, factor: 0.5 }]);
    // a stored type that breaks the rules is left out on read (= its default, as clip_slowmo.effective)
    writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ clips: { slowMotion: { byType: { reel: { factor: 3 }, montage: { on: false } } } } }));
    assert.deepEqual(readSettings(dir).clips.slowMotion, { byType: { montage: { on: false } } });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
