// SPDX-License-Identifier: GPL-3.0-or-later
// Release 1.0 phase 1, "Smooth stream" (D454), fix 1: YouTube at its real size, one-pass NVENC, the one-time stream size move. Pure or with temp folders: no host exe, no GPU.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { keySizeLabel, missingSizeKeys, readOptions, toPlan } from '../services/studio-ui/stream-setup.mjs';
import { SIZE_MIGRATED_FILE, migrateStreamSize, sizeMigration } from '../services/studio-ui/stream-size-migrate.mjs';

const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'ujw-r1p1-'));
const SETUP_2K = {
  version: 1, canvasMode: 'multi',
  video: { fps: 60, output: '1440p', hardware: true, bitrateKbps: 34000, portraitBitrateKbps: 17000, portraitOutput: '1440x2560', quality: 'balanced', audioKbps: 160 },
  outputs: [
    { id: 'youtube-h', name: 'YouTube', platform: 'youtube', canvas: 'H', enabled: true },
    { id: 'youtube-v', name: 'YouTube (portrait)', platform: 'youtube', canvas: 'V', enabled: true },
    { id: 'twitch', name: 'Twitch', platform: 'twitch', canvas: 'H', enabled: true, video: { output: '1080p', bitrateKbps: 6000 } },
  ],
};

// ---- fix 1: real size, one pass

test('toPlan: every NVENC rung encodes in one pass (multipass disabled) with the quality preset; x264 has no multipass', () => {
  const { config } = toPlan(SETUP_2K, { upscale: true });
  // D470: the Twitch/Kick re-encoder rung takes stream-options reencodeRung (p4, no lookahead); YouTube rungs keep the preset
  for (const e of config.encoders) assert.deepEqual(e.encoderOptions, e.id === 'h-twitch' ? { preset: 'p4', multipass: 'disabled', lookahead: false } : { preset: 'p5', multipass: 'disabled' }, e.id);
  // D470 review: a YouTube output with its own video size keeps the quality preset (not in reencodeRung.platforms)
  const yt = { ...SETUP_2K, outputs: SETUP_2K.outputs.map((o) => (o.platform === 'youtube' && o.canvas === 'H' ? { ...o, video: { output: '1080p', bitrateKbps: 12000 } } : o)) };
  const ytRung = toPlan(yt, { upscale: true }).config.encoders.find((e) => e.id.startsWith('h-youtube'));
  assert.ok(ytRung, 'own YouTube rung');
  assert.deepEqual(ytRung.encoderOptions, { preset: 'p5', multipass: 'disabled' });
  const x = toPlan({ ...SETUP_2K, video: { ...SETUP_2K.video, hardware: false } }, { upscale: true }).config;
  for (const e of x.encoders) assert.deepEqual(e.encoderOptions, { preset: 'veryfast' }, e.id);
});

test('sizeMigration: 2K main -> 1080p at the YouTube 1080p60 bitrate, 2K portrait -> 1080x1920; own-size outputs kept', () => {
  const m = sizeMigration(SETUP_2K, { kbps: { '1080p60': 17000 } });
  assert.equal(m.setup.video.output, '1080p');
  assert.equal(m.setup.video.bitrateKbps, 17000);
  assert.equal(m.setup.video.portraitOutput, undefined);
  assert.equal(m.setup.video.portraitBitrateKbps, 17000);
  assert.deepEqual(m.setup.outputs, SETUP_2K.outputs);
  assert.equal(m.changed.length, 2);
  const { config } = toPlan(m.setup, { upscale: true });
  assert.deepEqual(config.encoders.map((e) => `${e.id}:${e.w}x${e.h}`), ['h-main:1920x1080', 'v-main:1080x1920', 'h-twitch:1920x1080']);
  // already 1080p: nothing to change
  assert.deepEqual(sizeMigration(m.setup, { kbps: { '1080p60': 17000 } }).changed, []);
});

test('migrateStreamSize: once (marker), logged; a later 2K choice stays; no setup writes only the marker', () => {
  const d = tmp();
  writeFileSync(path.join(d, 'stream-setup.json'), JSON.stringify(SETUP_2K));
  const logs = [];
  const r = migrateStreamSize(d, { log: (l) => logs.push(l) });
  assert.equal(r.changed.length, 2);
  assert.match(logs[0], /2560x1440 -> 1920x1080/);
  const after = JSON.parse(readFileSync(path.join(d, 'stream-setup.json'), 'utf8'));
  assert.equal(after.video.output, '1080p');
  const marker = JSON.parse(readFileSync(path.join(d, SIZE_MIGRATED_FILE), 'utf8'));
  assert.equal(marker.before.output, '1440p');
  writeFileSync(path.join(d, 'stream-setup.json'), JSON.stringify(SETUP_2K)); // the user picks 2K again
  assert.equal(migrateStreamSize(d).skipped, 'already');
  assert.equal(JSON.parse(readFileSync(path.join(d, 'stream-setup.json'), 'utf8')).video.output, '1440p');
  const e = tmp();
  assert.equal(migrateStreamSize(e).skipped, 'no-setup');
  assert.ok(existsSync(path.join(e, SIZE_MIGRATED_FILE)));
  assert.ok(!existsSync(path.join(e, 'stream-setup.json')));
});

test('stream options: no encoder session limit in the data (probed at runtime)', () => {
  assert.ok(!/session/i.test(JSON.stringify(readOptions())));
});


test('missing key for the new size: one plain sentence per size, only for enabled YouTube outputs (D454 review)', () => {
  const options = readOptions();
  const setup = sizeMigration(JSON.parse(JSON.stringify(SETUP_2K))).setup;
  const yt = setup.outputs.filter((o) => o.platform === 'youtube' && o.enabled !== false).map((o) => o.id);
  assert.ok(yt.length >= 1);
  const text = 'YouTube now streams at 1080p and needs your 1080p stream key. Paste it in Settings > Stream.';
  assert.deepEqual(missingSizeKeys(setup, {}, options), [text], 'the 2K keys do not count');
  assert.deepEqual(missingSizeKeys(setup, Object.fromEntries(yt.map((id) => [`${id}-1440p`, true])), options), [text]);
  assert.deepEqual(missingSizeKeys(setup, Object.fromEntries(yt.map((id) => [id, true])), options), []);
  assert.equal(keySizeLabel('Ujwalam/stream/youtube-h-1440p', options), '2K');
  assert.equal(keySizeLabel('Ujwalam/stream/youtube-h', options), '1080p');
});