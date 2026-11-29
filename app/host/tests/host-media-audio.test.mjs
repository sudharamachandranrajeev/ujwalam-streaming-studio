// SPDX-License-Identifier: GPL-3.0-or-later
// D460 (release 1.0 phase 4): a media layer whose sound is not wanted stays out of libobs audio.
//   node --test app/host/tests/host-media-audio.test.mjs
// Ten looping media layers whose file has a sound track (a -20 dBFS tone WAV, so a leak is measurable) sit next to
// one playback sound (the "cue"). With no project audio source on them they must send no audio (mixer row soundOff,
// no peak), never take part in libobs audio buffering (no "audio is lagging" / buffering lines naming them), and the
// cue keeps flowing. Adding a layer's sound (audio.addFromProject) or "audio": true lets it play again.
// Headless, no device opened. Needs the built host.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { launchHost, stopHost } from '../lib/launch.mjs';
import { loadIntoHost } from '../lib/project.mjs';
import { REPO_ROOT } from '../lib/config.mjs';

const OUT = path.join(REPO_ROOT, 'out', 'host', 'tests');
const RATE = 48000;
const N = 10;
export const RESULTS = {};
let h, c, media;

function tone(file, peakDb, seconds = 6) {
  const n = Math.round(RATE * seconds);
  const b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVE', 8); b.write('fmt ', 12);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(RATE, 24);
  b.writeUInt32LE(RATE * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  const a = 10 ** (peakDb / 20);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(a * Math.sin(2 * Math.PI * 1000 * i / RATE) * 32767), 44 + i * 2);
  writeFileSync(path.join(media, file), b);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const layerIds = Array.from({ length: N }, (_, i) => `wm${i}`);

function project({ audioFlag = false, layerSound = null } = {}) {
  const layers = layerIds.map((id) => ({
    id, type: 'media', name: `Wordmark ${id}`,
    source: { file: { base: 'media', rel: 'layer-tone.wav' }, loop: true, ...(audioFlag && id === 'wm0' ? { audio: true } : {}) },
    placements: { h: { visible: true, x: 0, y: 0, width: 64, height: 36 } },
  }));
  const sources = [{ id: 's-cue', name: 'cue', playback: { file: { base: 'media', rel: 'cue.wav' }, loop: true }, volumeDb: 0, muted: false, monitoring: 'off', tracks: ['t1'] }];
  if (layerSound) sources.push({ id: 's-wm', name: 'wm', layer: layerSound, volumeDb: 0, muted: false, monitoring: 'off', tracks: ['t1'] });
  return {
    version: 1, id: 'media-audio', name: 'Media audio test', activeScene: 'main',
    canvases: [{ id: 'h', width: 640, height: 360, fps: 30 }],
    devices: [], overlays: [], outputs: [],
    scenes: [{ id: 'main', name: 'Main', layers }],
    audio: { tracks: [{ id: 't1', name: 'Track 1' }], sources },
  };
}
const rows = async () => (await c.call('mixer.list', {})).sources;
const layerRow = (rs, id) => rs.find((x) => x.layer === id && x.scene === 'main');
const measure = (id) => c.call('audio.testMeasure', { audio: id, skipMs: 400, ms: 1000 });

before(async () => {
  mkdirSync(OUT, { recursive: true });
  media = mkdtempSync(path.join(OUT, 'media-audio-media-'));
  tone('layer-tone.wav', -20);
  tone('cue.wav', -12);
  h = await launchHost({ dataDir: mkdtempSync(path.join(OUT, 'media-audio-')), extraArgs: ['--test-hooks', '--headless'], env: { UJWALAM_HEADLESS: '1' }, timeoutMs: 60000 });
  c = h.client;
});

after(async () => {
  console.log('MEDIA-AUDIO-RESULTS ' + JSON.stringify(RESULTS));
  if (!h) return;
  const r = await stopHost(h);
  assert.equal(r.code, 0, 'host exits 0');
});

test('ten looping media layers with a sound track send no audio and never join audio buffering; the cue flows', async () => {
  const from = h.log.length;
  const r = await loadIntoHost(c, project(), { bases: { media } });
  assert.deepEqual(r.unavailable ?? r.plan?.unavailable ?? [], [], 'every layer is built');
  await sleep(4000); // the start-up window where the lagging lines were logged on 2026-11-29
  const rs = await rows();
  for (const id of layerIds) {
    const row = layerRow(rs, id);
    assert.ok(row, `mixer row for ${id}`);
    assert.equal(row.soundOff, true, `${id}: sound dropped`);
    assert.equal(row.peakDb, null, `${id}: no audio reaches the meter`);
  }
  const cue = await measure('s-cue');
  const log = h.log.slice(from).join('');
  const bad = log.split('\n').filter((l) => /ujw:wm\d/.test(l) && /lagging|buffering/i.test(l));
  RESULTS.silent = { layers: N, cueFrames: cue.frames, cuePeakDb: cue.peakDb, badLines: bad.length };
  assert.deepEqual(bad, [], 'no media layer is named in an audio lagging or buffering line');
  assert.ok(!/ujw:wm\d[^\n]*audio is lagging/.test(log));
  assert.ok(cue.frames > 40000, `the cue flows (${cue.frames} frames)`);
  assert.ok(Math.abs(cue.peakDb - -12) < 0.6, `cue at -12 dBFS (${cue.peakDb.toFixed(2)})`);
});

test('adding a media layer\'s sound to the mixer lets it play; removing it drops it again', async () => {
  const add = project({ layerSound: 'wm1' });
  await c.call('audio.addFromProject', { project: add, audio: 's-wm' });
  await sleep(1000);
  let row = layerRow(await rows(), 'wm1');
  assert.equal(row.soundOff, false, 'wm1 plays once its sound is in the project');
  const m = await measure('s-wm');
  assert.ok(m.frames > 40000 && Math.abs(m.peakDb - -20) < 0.6, `wm1 tone flows (${m.frames} frames, ${m.peakDb})`);
  assert.equal(layerRow(await rows(), 'wm2').soundOff, true, 'the other layers stay silent');
  await c.call('audio.removeFromProject', { project: project(), audio: 's-wm' });
  row = layerRow(await rows(), 'wm1');
  assert.equal(row.soundOff, true, 'wm1 dropped again after its sound is removed');
  RESULTS.addRemove = { frames: m.frames, peakDb: m.peakDb };
});

test('a project audio source on a media layer at load, or "audio": true, keeps its sound', async () => {
  await loadIntoHost(c, project({ layerSound: 'wm3' }), { bases: { media } });
  await sleep(500);
  assert.equal(layerRow(await rows(), 'wm3').soundOff, false, 'bound at load: plays');
  const m = await measure('s-wm');
  assert.ok(m.frames > 40000, `bound layer flows (${m.frames})`);
  await loadIntoHost(c, project({ audioFlag: true }), { bases: { media } });
  await sleep(1500);
  const rs = await rows();
  assert.equal(layerRow(rs, 'wm0').soundOff, false, '"audio": true plays');
  assert.equal(layerRow(rs, 'wm4').soundOff, true, 'without it: silent');
  assert.ok(Number.isFinite(layerRow(rs, 'wm0').peakDb), 'wm0 meters its tone');
  RESULTS.boundAtLoad = { frames: m.frames };
});
