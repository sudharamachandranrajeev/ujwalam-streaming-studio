// SPDX-License-Identifier: GPL-3.0-or-later
// Character voice data, choice and routes (R1 phase 6c, D458). Fake host; no audio.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { chainProblems, createVoiceControl, loadVoices, micAudioOf, STATE_FILE } from '../services/voice/voices.mjs';
import { createVoiceRoutes } from '../services/studio-ui/voice-routes.mjs';

const fakeHost = () => {
  const calls = [];
  return { calls, call: async (m, p) => (calls.push([m, p]), { audio: p.audio, on: p.chain !== null, label: p.label, latencyMs: p.chain?.pitch ? 10 : 0 }) };
};
const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'ujw-voice-'));

test('voices.json: three characters, each with tags and a chain inside the ranges', () => {
  const v = loadVoices();
  assert.deepEqual(v.characters.map((c) => c.id), ['templar', 'manta-ray', 'urban-tracker']);
  assert.equal(v.source, 'own design 2026-11-29');
  for (const c of v.characters) assert.deepEqual(chainProblems(c.chain), [], c.id);
});

test('no voice adds noise that follows the speech (user 2026-12-10: Manta Ray breath and bubble hissed on every word)', () => {
  for (const c of loadVoices().characters) {
    assert.equal(c.chain.breath, undefined, `${c.id}: breath stage`);
    assert.equal(c.chain.bubble, undefined, `${c.id}: bubble stage`);
  }
});

test('chainProblems refuses unknown settings and out-of-range values', () => {
  assert.equal(chainProblems({ pitch: { semitones: 30 } }).length, 1);
  assert.equal(chainProblems({ wobble: 1 }).length, 1);
  assert.equal(chainProblems({ eq: [{ hz: 5 }] }).length, 1);
  assert.equal(chainProblems(null).length, 1);
});

test('micAudioOf finds the project sound of the microphone device', () => {
  const doc = { devices: [{ id: 'd1', kind: 'capture-card' }, { id: 'd2', kind: 'microphone' }], audio: { sources: [{ id: 'a1', device: 'd1' }, { id: 'a2', device: 'd2' }] } };
  assert.equal(micAudioOf(doc), 'a2');
  assert.equal(micAudioOf({}), null);
});

test('manual choice applies at once and holds over auto readings until Auto is chosen', async () => {
  const dir = tmp();
  try {
    const host = fakeHost();
    const v = createVoiceControl({ dataDir: dir, host, micAudio: () => 'aud-mic' });
    assert.equal(v.current().character, 'off');
    let r = await v.setCharacter('templar', 'manual');
    assert.equal(r.applied, true);
    assert.equal(host.calls.at(-1)[1].label, 'Templar');
    assert.equal(host.calls.at(-1)[1].audio, 'aud-mic');
    r = await v.setCharacter('manta-ray', 'auto');
    assert.equal(r.overridden, true);
    assert.equal(r.character, 'templar');
    assert.equal(host.calls.length, 1);
    r = await v.setCharacter('auto', 'manual');
    assert.equal(r.mode, 'auto');
    assert.equal(r.character, 'manta-ray');
    assert.equal(host.calls.at(-1)[1].label, 'Manta Ray');
    r = await v.setCharacter('urban-tracker', 'auto');
    assert.equal(host.calls.at(-1)[1].label, 'Urban Tracker');
    r = await v.setCharacter('off', 'manual');
    assert.equal(host.calls.at(-1)[1].chain, null);
    // the choice survives a restart
    assert.equal(JSON.parse(readFileSync(path.join(dir, STATE_FILE), 'utf8')).mode, 'manual');
    const again = createVoiceControl({ dataDir: dir, host, micAudio: () => 'aud-mic' });
    assert.equal(again.current().character, 'off');
    assert.equal(again.current().auto, 'urban-tracker');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('unknown character and auto-from-auto are refused; no mic = not applied', async () => {
  const v = createVoiceControl({ dataDir: null, host: fakeHost(), micAudio: () => null });
  await assert.rejects(v.setCharacter('nobody'), { code: 'unknown-character' });
  await assert.rejects(v.setCharacter('auto', 'auto'), { code: 'unknown-character' });
  await assert.rejects(v.setCharacter('templar', 'robot'), { code: 'bad-params' });
  const r = await v.setCharacter('templar');
  assert.equal(r.applied, false);
  assert.equal(r.reason, 'no-mic');
});

test('sync puts the saved voice back after a host restart, and is read-only when the host matches', async () => {
  let held = { on: false, label: '' }; // what the fake host's mic filter holds
  const calls = [];
  const host = { call: async (m, p) => {
    calls.push(m);
    if (m === 'voice.apply') held = { on: p.chain !== null, label: p.label };
    return { audio: p.audio, ...held };
  } };
  const v = createVoiceControl({ dataDir: null, host, micAudio: () => 'aud-mic' });
  await v.setCharacter('templar');
  calls.length = 0;
  assert.equal((await v.sync()).reason, 'matches');
  assert.deepEqual(calls, ['voice.status']);
  held = { on: false, label: '' }; // host restarted: the filter is gone
  assert.equal((await v.sync()).synced, true);
  assert.deepEqual(held, { on: true, label: 'Templar' });
  await v.setCharacter('off');
  held = { on: true, label: 'Templar' }; // a stale voice on the host
  assert.equal((await v.sync()).synced, true);
  assert.equal(held.on, false);
  const down = createVoiceControl({ dataDir: null, host: { call: async () => { throw new Error('down'); } }, micAudio: () => 'a' });
  assert.equal((await down.sync()).reason, 'host');
});

test('routes: GET lists, POST sets with one call, bad params refused', async () => {
  const host = fakeHost();
  const control = createVoiceControl({ dataDir: null, host, micAudio: () => 'aud-mic' });
  let out = null;
  const json = (res, status, body) => { out = { status, body }; };
  const r = createVoiceRoutes({ json, control });
  assert.equal(await r.handle('GET', '/ui/api/other', null, {}), false);
  await r.handle('GET', '/ui/api/voice', null, {});
  assert.equal(out.status, 200);
  assert.equal(out.body.characters.length, 3);
  await r.handle('POST', '/ui/api/voice', { character: 'urban-tracker' }, {});
  assert.equal(out.status, 200);
  assert.equal(out.body.character, 'urban-tracker');
  await r.handle('POST', '/ui/api/voice', { character: 'x' }, {});
  assert.equal(out.status, 422);
  await r.handle('POST', '/ui/api/voice', { character: 'templar', confirm: true }, {});
  assert.equal(out.status, 400);
});

test('host refusals back the sync off 5 -> 60 s and log once per streak', async () => {
  let t = 0, up = false;
  const logs = [];
  const host = { call: async (m, p) => { if (!up) throw new Error('down'); return { audio: p.audio, on: false, label: '' }; } };
  const control = createVoiceControl({ dataDir: null, host, micAudio: () => 'aud-mic' });
  const r = createVoiceRoutes({ json: () => {}, control, now: () => t, log: (l) => logs.push(l) });
  const seen = [];
  for (let i = 0; i < 6; i++) { await r.sync(); seen.push(r.backoffMs()); t += r.backoffMs(); }
  assert.deepEqual(seen, [5000, 10000, 20000, 40000, 60000, 60000]);
  assert.equal((await r.sync()).reason !== 'backoff', true); // t is at nextSyncAt: tried again
  t += 1; assert.equal((await r.sync()).reason, 'backoff');
  assert.equal(logs.filter((l) => l.includes('refused')).length, 1);
  up = true; t += 60_000;
  await r.sync();
  assert.equal(r.backoffMs(), 0);
});
