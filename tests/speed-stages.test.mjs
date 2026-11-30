// SPDX-License-Identifier: GPL-3.0-or-later
// Speed stages (D462): the studio side of data/clip/speed-stages.json: the stage list and estimates for Settings > Clips,
// the clips.speed / clips.gamingSpeed settings, the clipper's --threads and the pace words on the running task.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { estimateMinutes, estimateWords, loadStages, pickableIds, reserveCap, speedInfo, stagePaceText, stageThreads } from '../services/studio-ui/speed-stages.mjs';
import { paceText, parsePace, parsePaceNote, speedThreads } from '../services/studio-ui/record-clips.mjs';
import { readSettings, settingsProblems, writeSettings } from '../services/studio-ui/user-settings.mjs';

test('the committed stages load; Full is away-only', () => {
  const cfg = loadStages();
  assert.ok(cfg);
  assert.deepEqual(cfg.stages.map((s) => s.cpuPercent), [0, 10, 25, 40, 50, 60, 75, 90, 100]);
  assert.deepEqual(pickableIds(cfg), ['paused', 'very-quiet', 'quiet', 'light', 'balanced', 'steady', 'fast', 'very-fast']);
});

test('estimates use the same formula as the clipper (speed_stages.estimate_minutes)', () => {
  assert.equal(estimateMinutes(16800, 50, 16), 35);
  assert.equal(estimateWords(16800, 50, 16), 'about 35 min');
  assert.equal(estimateWords(16800, 10, 16), 'about 2.9 h');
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
    assert.equal(by.paused.estimate, null);
    assert.equal(by.full.estimate, 'about 20 min', 'Full runs at 87.5 % on 16 cores (2 kept free)');
    assert.equal(by.full.pickable, false);
    assert.match(by.balanced.cost, /responsive/);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('settings: clips.speed and clips.gamingSpeed take pickable stage ids only; threads follow the stage', () => {
  const d = mkdtempSync(path.join(os.tmpdir(), 'ujw-speed-'));
  try {
    assert.deepEqual(settingsProblems({ clips: { speed: 'light', gamingSpeed: 'paused' } }), []);
    assert.match(settingsProblems({ clips: { speed: 'full' } })[0], /clips.speed must be one of/);
    assert.match(settingsProblems({ clips: { gamingSpeed: 3 } })[0], /clips.gamingSpeed must be one of/);
    assert.equal(readSettings(d).clips.speed, undefined, 'absent = Balanced (the data default)');
    assert.equal(speedThreads(d), '4');
    writeSettings(d, { clips: { speed: 'fast' } });
    assert.equal(readSettings(d).clips.speed, 'fast');
    assert.equal(speedThreads(d), '6');
    assert.equal(stageThreads('very-quiet'), 2);
    assert.equal(stageThreads('nope'), 4);
    const e = mkdtempSync(path.join(os.tmpdir(), 'ujw-speed-'));
    writeFileSync(path.join(e, 'settings.json'), JSON.stringify({ clips: { goEasy: false } }));
    assert.equal(readSettings(e).clips.speed, 'very-fast', 'D462 migration: old goEasy off = Very fast');
    writeFileSync(path.join(e, 'settings.json'), JSON.stringify({ clips: { goEasy: true } }));
    assert.equal(readSettings(e).clips.speed, undefined, 'goEasy on = Balanced (the default)');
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
  assert.equal(paceText('very-quiet'), 'Very quiet speed while you use the PC');
  assert.equal(paceText('full'), 'Full speed (you are away)');
  assert.match(paceText('hold-paused'), /set to Paused in Settings > Clips/);
  assert.equal(stagePaceText('nope'), null);
});
