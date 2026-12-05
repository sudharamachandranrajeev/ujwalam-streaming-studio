// SPDX-License-Identifier: GPL-3.0-or-later
// D413 item 1, clean gameplay recording: the setting (on by default, a plain on/off), its data file, the host config
// it becomes, the words Settings shows (what it does and its disk use), and the settings route sending the switch to
// the host. The host side (canvas G, its rung and record sink, the session probe) is app/host/tests/host-clean-gameplay.test.mjs.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { CLEAN_GAMEPLAY_FILE, MIN_FREE_RANGE, SHED_RANGE, cleanGameplayHint, cleanGameplayInfo, hostCleanGameplay, loadCleanGameplay } from '../services/studio-ui/clean-gameplay.mjs';
import { alphaHostConfig } from '../services/studio-ui/launch.mjs';
import { readSettings, settingsProblems, writeSettings } from '../services/studio-ui/user-settings.mjs';

const dirs = [];
const tmp = () => { const d = mkdtempSync(path.join(os.tmpdir(), 'ujw-clean-')); dirs.push(d); return d; };
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

test('setting: on by default, a plain on/off, kept on write', () => {
  const d = tmp();
  assert.equal(readSettings(d).clips.cleanGameplay, true, 'requested features ship on');
  assert.deepEqual(settingsProblems({ clips: { cleanGameplay: 'yes' } }), ['clips.cleanGameplay must be true or false']);
  assert.deepEqual(settingsProblems({ clips: { cleanGameplay: false } }), []);
  writeSettings(d, { clips: { cleanGameplay: false } });
  assert.equal(readSettings(d).clips.cleanGameplay, false);
  assert.equal(readSettings(d).clips.recordLive, true, 'the other clip choices stay');
  writeFileSync(path.join(d, 'settings.json'), JSON.stringify({ clips: { cleanGameplay: 'maybe' } }));
  assert.equal(readSettings(d).clips.cleanGameplay, true, 'a bad stored value reads as the default');
});

test('data file: the bitrate and the disk use an hour come from data/live/clean-gameplay.json', () => {
  const raw = JSON.parse(readFileSync(CLEAN_GAMEPLAY_FILE, 'utf8'));
  const c = loadCleanGameplay();
  assert.equal(c.kbps, raw.kbps);
  // the shown budget matches the CBR video + the shared AAC audio (160 kbps, the output preset) in GB (10^9) an hour
  const preset = JSON.parse(readFileSync(path.join(path.dirname(CLEAN_GAMEPLAY_FILE), '..', 'outputs', 'presets', 'youtube-1080p60.json'), 'utf8'));
  const audio = JSON.stringify(preset).match(/"audio"[^}]*"bitrate":\s*(\d+)/)?.[1];
  assert.ok(audio, 'the preset has an audio bitrate');
  assert.ok(Math.abs(c.gbPerHour - ((c.kbps + Number(audio)) * 1000 / 8 * 3600) / 1e9) < 0.1, `gbPerHour ${c.gbPerHour}`);
  assert.ok(c.gbPerHour >= 4 && c.gbPerHour <= 6, 'near the plan estimate (4-6 GB an hour, beatdrop-montages 6.1)');
  const d = tmp(); const bad = path.join(d, 'c.json');
  // review H4/M5: load shedding and the disk floor, the floor equal to the agreed readiness warning
  assert.deepEqual(Object.keys(c.shed), ['windowSec', 'skippedFrames', 'laggedFrames', 'graceSec']);
  const ready = JSON.parse(readFileSync(path.join(path.dirname(CLEAN_GAMEPLAY_FILE), 'readiness.json'), 'utf8'));
  assert.equal(c.minFreeGb, ready.disk.warnBelowGB);
  for (const [doc, re] of [[{ kbps: 500, gbPerHour: 1 }, /kbps/], [{ kbps: 9.5, gbPerHour: 1 }, /kbps/], [{ kbps: 10000 }, /gbPerHour/],
    [{ kbps: 10000, gbPerHour: 1, shed: { windowSec: 1 } }, /shed/], [{ kbps: 10000, gbPerHour: 1, minFreeGb: -1 }, /minFreeGb/]]) {
    writeFileSync(bad, JSON.stringify(doc));
    assert.throws(() => loadCleanGameplay(bad), re);
  }
});

test('second review N4: the loader takes exactly the host ranges, so a data edit can never make the host reject its config', () => {
  // the ranges are read from the host's parser source, so the two cannot drift apart unnoticed
  const src = readFileSync(path.join(path.dirname(CLEAN_GAMEPLAY_FILE), '..', '..', 'app', 'host', 'src', 'host_config.cpp'), 'utf8');
  for (const [k, [lo, hi]] of Object.entries(SHED_RANGE)) {
    const m = src.match(new RegExp(`find\\("${k}"\\), (\\d+), (\\d+), \\w+, "cleanGameplay\\.shed\\.${k}"`));
    assert.ok(m, `host parses shed.${k}`);
    assert.deepEqual([Number(m[1]), Number(m[2])], [lo, hi], `shed.${k}`);
  }
  const mf = src.match(/mf->as_double\(\) < (\d+) \|\| mf->as_double\(\) > (\d+)/);
  assert.deepEqual([Number(mf[1]), Number(mf[2])], [...MIN_FREE_RANGE], 'minFreeGb');
  const d = tmp(); const f = path.join(d, 'c.json');
  const base = { kbps: 10000, gbPerHour: 1, shed: { windowSec: 10, skippedFrames: 6, laggedFrames: 12, graceSec: 3 }, minFreeGb: 44 };
  const load = (patch) => { writeFileSync(f, JSON.stringify({ ...base, ...patch, shed: { ...base.shed, ...patch.shed } })); return loadCleanGameplay(f); };
  for (const [k, [lo, hi]] of Object.entries(SHED_RANGE)) {
    assert.equal(load({ shed: { [k]: lo } }).shed[k], lo, `${k} ${lo} accepted`);
    assert.equal(load({ shed: { [k]: hi } }).shed[k], hi, `${k} ${hi} accepted`);
    if (lo > 0 || k === 'windowSec') assert.throws(() => load({ shed: { [k]: lo - 1 } }), /shed/, `${k} ${lo - 1} refused`);
    assert.throws(() => load({ shed: { [k]: hi + 1 } }), /shed/, `${k} ${hi + 1} refused`);
  }
  assert.throws(() => load({ shed: { graceSec: -1 } }), /shed/);
  assert.equal(load({ minFreeGb: 100000 }).minFreeGb, 100000);
  assert.throws(() => load({ minFreeGb: 100000.5 }), /minFreeGb/);
});

test('host config: cleanGameplay { on, pauseWhileLive, kbps } from the settings and the data file; absent when the file is not usable', () => {
  const d = tmp();
  const base = { kbps: loadCleanGameplay().kbps, shed: loadCleanGameplay().shed, minFreeGb: loadCleanGameplay().minFreeGb };
  assert.deepEqual(hostCleanGameplay(true), { on: true, pauseWhileLive: true, ...base });
  assert.deepEqual(hostCleanGameplay(undefined), { on: true, pauseWhileLive: true, ...base }, 'unset = on, paused while live');
  assert.deepEqual(hostCleanGameplay(false), { on: false, pauseWhileLive: true, ...base });
  assert.deepEqual(hostCleanGameplay(true, undefined, false), { on: true, pauseWhileLive: false, ...base }, 'D488 b switched off');
  assert.equal(hostCleanGameplay(true, () => { throw new Error('broken'); }), null);
  const c = alphaHostConfig({ dataDir: d, cleanGameplay: hostCleanGameplay(true) });
  assert.deepEqual(c.cleanGameplay, { on: true, pauseWhileLive: true, ...base });
  assert.equal(Object.hasOwn(alphaHostConfig({ dataDir: d }), 'cleanGameplay'), false, 'absent: the host keeps it off');
});

test('D488 b setting: pause while streaming is on by default, a plain on/off, kept on write', () => {
  const d = tmp();
  assert.equal(readSettings(d).clips.cleanGameplayPauseLive, true, 'on by default');
  assert.deepEqual(settingsProblems({ clips: { cleanGameplayPauseLive: 'yes' } }), ['clips.cleanGameplayPauseLive must be true or false']);
  writeSettings(d, { clips: { cleanGameplayPauseLive: false } });
  assert.equal(readSettings(d).clips.cleanGameplayPauseLive, false);
  assert.equal(readSettings(d).clips.cleanGameplay, true, 'the clean recording itself stays on');
});

test('Settings words: what it does, its disk use (the measured figure when there is one), and that it never touches the stream', () => {
  const h = cleanGameplayHint({ gbPerHour: 4.6, measured: null });
  assert.match(h, /records the game alone from the capture card \(no overlays, no face cam, the full frame\)/);
  assert.match(h, /Uses about 4\.6 GB more per hour\./);
  assert.match(h, /the stream is not affected/);
  assert.match(h, /stops on its own if the stream starts dropping frames or the recordings drive runs low/);
  assert.match(cleanGameplayHint({ gbPerHour: 4.6, measured: { gbPerHour: 3.21 } }), /about 3\.2 GB/, 'measured wins');
  assert.doesNotMatch(cleanGameplayHint(null), /GB/, 'no number when it is not known');
  assert.match(cleanGameplayInfo().hint, /GB more per hour/);
  assert.equal(cleanGameplayInfo(() => { throw new Error('x'); }).gbPerHour, null);
});
