// SPDX-License-Identifier: GPL-3.0-or-later
// Universal speed stages (D462, D502 Part 2): the studio side of data/clip/speed-stages.json: the 4 pickable levels
// (Paused, Gentle, Balanced, Fast) + away-only Full, migration of older saved stage ids, clips.quality migration,
// the clipper's --threads and the pace words on the running task.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { estimateMinutes, estimateWords, loadStages, migrateSpeed, pickableIds, reserveCap, speedInfo, stagePaceText, stageThreads } from '../services/studio-ui/speed-stages.mjs';
import { paceText, parsePace, parsePaceNote, speedThreads } from '../services/studio-ui/record-clips.mjs';
import { readSettings, settingsProblems, speedOnly, videoQuality, writeSettings } from '../services/studio-ui/user-settings.mjs';

test('the committed stages load: 4 pickable levels and away-only Full', () => {
  const cfg = loadStages();
  assert.ok(cfg);
  assert.deepEqual(cfg.stages.map((s) => s.cpuPercent), [0, 25, 50, 75, 100]);
  assert.deepEqual(pickableIds(cfg), ['paused', 'gentle', 'balanced', 'fast']);
  assert.equal(cfg.defaultStage, 'balanced');
  assert.equal(cfg.defaultGamingStage, 'gentle');
});

test('estimates use the same formula as the clipper (speed_stages.estimate_minutes)', () => {
  assert.equal(estimateMinutes(16800, 50, 16), 35);
  assert.equal(estimateWords(16800, 50, 16), 'about 35 min');
  assert.equal(estimateWords(16800, 25, 16), 'about 70 min');
  assert.equal(estimateWords(16800, 0, 16), null);
  assert.equal(reserveCap(loadStages(), 16), 87.5);
});

test('speedInfo: no history = no times; with history every stage has its time, capped by the reserve', () => {
  const d = mkdtempSync(path.join(os.tmpdir(), 'ujw-speed-'));
  try {
    const a = speedInfo(d, { cores: 16 });
    assert.equal(a.basis, null);
    assert.ok(a.stages.every((s) => s.estimate === null));
    mkdirSync(path.join(d, 'clips'));
    writeFileSync(path.join(d, 'clips', 'speed-history.json'), JSON.stringify({ version: 1, types: { run: { cpuSecPerJob: 16800, jobs: 3 } } }));
    const b = speedInfo(d, { cores: 16 });
    assert.equal(b.basis, 'run');
    const by = Object.fromEntries(b.stages.map((s) => [s.id, s]));
    assert.equal(by.balanced.estimate, 'about 35 min');
    assert.equal(by.gentle.estimate, 'about 70 min');
    assert.equal(by.paused.estimate, null);
    assert.equal(by.full.estimate, 'about 20 min', 'Full runs at 87.5 % on 16 cores (2 kept free)');
    assert.equal(by.full.pickable, false);
    assert.match(by.balanced.cost, /responsive/);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('settings: clips.speed takes 4 pickable ids; older stage ids, goEasy and taskQuality migrate cleanly', () => {
  const d = mkdtempSync(path.join(os.tmpdir(), 'ujw-speed-'));
  try {
    assert.deepEqual(settingsProblems({ clips: { speed: 'gentle', quality: 'standard' } }), []);
    assert.match(settingsProblems({ clips: { speed: 'full' } })[0], /clips.speed must be one of/);
    assert.match(settingsProblems({ clips: { quality: 'ultra' } })[0], /clips.quality must be one of/);
    assert.ok(settingsProblems({ clips: { gamingSpeed: 'paused' } }).length > 0, 'removed gamingSpeed rejected on new writes');
    assert.equal(speedOnly({ clips: { speed: 'gentle' } }), true);
    assert.equal(speedOnly({ clips: { speed: 'gentle', quality: 'best' } }), false);
    assert.equal(readSettings(d).clips.speed, undefined, 'absent = Balanced (the data default)');
    assert.equal(speedThreads(d), '4');
    writeSettings(d, { clips: { speed: 'fast', quality: 'best' } });
    assert.equal(readSettings(d).clips.speed, 'fast');
    assert.equal(readSettings(d).clips.quality, 'best');
    assert.equal(speedThreads(d), '6');
    assert.equal(stageThreads('gentle'), 2);
    assert.equal(stageThreads('nope'), 4);
    // D502 Part 2 migration map for older saved settings.json files
    const e = mkdtempSync(path.join(os.tmpdir(), 'ujw-speed-'));
    for (const [oldId, want] of [['very-quiet', 'gentle'], ['quiet', 'gentle'], ['light', 'gentle'], ['steady', 'balanced'], ['very-fast', 'fast']]) {
      assert.equal(migrateSpeed(oldId), want);
      writeFileSync(path.join(e, 'settings.json'), JSON.stringify({ clips: { speed: oldId, gamingSpeed: 'very-quiet', taskPriority: 'background' } }));
      assert.equal(readSettings(e).clips.speed, want, `old ${oldId} -> ${want}`);
    }
    writeFileSync(path.join(e, 'settings.json'), JSON.stringify({ clips: { goEasy: false } }));
    assert.equal(readSettings(e).clips.speed, 'fast', 'D502 migration: old goEasy off = Fast');
    writeFileSync(path.join(e, 'settings.json'), JSON.stringify({ clips: { goEasy: true } }));
    assert.equal(readSettings(e).clips.speed, undefined, 'goEasy on = Balanced (the default)');
    for (const [oldQ, wantQ] of [['fast', 'standard'], ['balanced', 'high'], ['best', 'best']]) {
      writeFileSync(path.join(e, 'settings.json'), JSON.stringify({ clips: { taskQuality: oldQ } }));
      assert.equal(readSettings(e).clips.quality, wantQ, `old taskQuality ${oldQ} -> ${wantQ}`);
      assert.equal(videoQuality(readSettings(e)), wantQ);
    }
    rmSync(e, { recursive: true, force: true });
    assert.deepEqual(speedInfo(d, { cores: 8 }).reserve, { cores: 2, ramGB: 3 });
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('pace lines: stage ids and holds in plain words, the note kept', () => {
  assert.equal(parsePace('ujwalam-pace {"pace":"balanced","cpu":50}'), 'balanced');
  assert.equal(parsePace('ujwalam-pace {"pace":"hold-paused","cpu":0}'), 'hold-paused');
  assert.equal(parsePace('ujwalam-pace {"pace":"warp"}'), null);
  assert.equal(parsePaceNote('ujwalam-pace {"pace":"balanced","cpu":50,"note":"Balanced: about 35 min"}'), 'Balanced: about 35 min');
  assert.equal(parsePaceNote('ujwalam-pace {"pace":"balanced"}'), null);
  assert.equal(paceText('balanced'), 'Balanced speed while you use the PC');
  assert.equal(paceText('gentle'), 'Gentle speed while you use the PC');
  assert.equal(paceText('full'), 'Full speed (you are away)');
  assert.match(paceText('hold-paused'), /set to Paused/);
  assert.equal(stagePaceText('nope'), null);
});
