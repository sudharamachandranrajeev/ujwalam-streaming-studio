// SPDX-License-Identifier: GPL-3.0-or-later
// Looks override store (D517, L0): merge, clamping to schema/safe ranges and the flash guard, unknown ids, reset,
// the category choice, and that settings.json keeps "looks" across other saves.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { choiceProblems, clampValue, cleanLooks, itemOf, itemsOf, labelOf, loadCategories, loadRegistry, paramProblems, pickItem, readLooks,
  resolveLook, schemaControls, withChoice, withOverride, withoutOverride, writeLooks } from '../services/looks/overrides.mjs';
import { readSettings, writeSettings } from '../services/studio-ui/user-settings.mjs';

const reg = loadRegistry();
const cats = loadCategories();
const guards = { maxFlashPerSecond: 3 };
const dirs = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const tmp = () => { const d = mkdtempSync(path.join(os.tmpdir(), 'ujw-looks-')); dirs.push(d); return d; };

// a made-up function with every control kind and a flash rate (never written to the registry)
const fakeFn = { id: 'fake', params: { schema: { type: 'object', properties: {
  showMs: { type: 'integer', minimum: 100, maximum: 5000 }, gain: { type: 'number', minimum: 0, maximum: 1 },
  flashesPerSec: { type: 'integer', minimum: 0, maximum: 10 }, on: { type: 'boolean' }, mode: { enum: ['a', 'b'] },
  tint: { type: 'string', pattern: '^#[0-9A-Fa-f]{6}$' }, caption: { type: 'string', maxLength: 8 },
  style: { $ref: 'element-style.schema.json' }, free: { type: 'number' } } }, safeRanges: { showMs: [200, 3000] } } };
const fakeItem = { category: 'game-effects', id: 'fake-item', name: 'Fake', fn: fakeFn,
  preset: { params: { showMs: 1000, gain: 0.5, flashesPerSec: 8, on: true, mode: 'a', tint: '#112233', caption: 'HI' } } };

test('schema controls: slider, toggle, list, colour, text; $ref and unbounded numbers left out; safe range narrows', () => {
  const c = schemaControls(fakeFn);
  assert.deepEqual(c.map((x) => [x.key, x.kind]), [['showMs', 'number'], ['gain', 'number'], ['flashesPerSec', 'number'], ['on', 'boolean'], ['mode', 'enum'], ['tint', 'colour'], ['caption', 'string']]);
  const s = c.find((x) => x.key === 'showMs');
  assert.deepEqual([s.min, s.max, s.int], [200, 3000, true]);
  assert.equal(labelOf('showMs'), 'Show ms');
});

test('real registry: Kill slam is a game effect look with its two settings', () => {
  const it = itemOf(reg, cats, 'game-effects', 'lfx-kill-slam');
  assert.ok(it);
  assert.deepEqual(schemaControls(it.fn).map((x) => x.key), ['showMs', 'caption']);
  assert.ok(itemsOf(reg, cats, 'game-effects').some((x) => x.id === 'lfx-kill-slam'));
});

test('unknown ids: category, item, item of another category, bad id form', () => {
  assert.equal(itemOf(reg, cats, 'nope', 'lfx-kill-slam'), null);
  assert.equal(itemOf(reg, cats, 'game-effects', 'no-such-preset'), null);
  assert.equal(itemOf(reg, cats, 'music', 'lfx-kill-slam'), null);
  assert.equal(itemOf(reg, cats, 'game-effects', '../x'), null);
  assert.equal(resolveLook({ item: null, looks: {} }), null);
});

test('merge: preset params with the override on top; an override equal to the preset is not stored', () => {
  let looks = withOverride({}, fakeItem, { showMs: 1500, caption: 'GG' });
  assert.deepEqual(looks, { 'game-effects': { 'fake-item': { params: { showMs: 1500, caption: 'GG' } } } });
  looks = withOverride(looks, fakeItem, { caption: 'HI' }); // back to the preset value
  assert.deepEqual(looks['game-effects']['fake-item'].params, { showMs: 1500 });
  const r = resolveLook({ item: fakeItem, looks, guards });
  assert.equal(r.params.showMs, 1500);
  assert.equal(r.params.caption, 'HI');
  assert.deepEqual(r.overridden, ['showMs']);
});

test('clamping: stored values past the schema or safe range are held to it; the flash guard caps the preset too', () => {
  const looks = { 'game-effects': { 'fake-item': { params: { showMs: 99999, gain: -4, mode: 'zzz', tint: 'red', gone: 3 } } } };
  const r = resolveLook({ item: fakeItem, looks, guards });
  assert.equal(r.params.showMs, 3000);
  assert.equal(r.params.gain, 0);
  assert.equal(r.params.mode, 'a', 'an invalid list value falls back to the preset');
  assert.equal(r.params.tint, '#112233');
  assert.equal(r.params.flashesPerSec, 3, 'preset 8 flashes/s capped at the guard');
  assert.equal('gone' in r.params, false);
});

test('strict checks for Save: unknown keys, wrong types, out of range, past the flash guard', () => {
  const c = schemaControls(fakeFn);
  assert.deepEqual(paramProblems(c, { showMs: 1200, on: false, mode: 'b', tint: '#aabbcc', caption: 'OK' }, guards), []);
  assert.equal(paramProblems(c, { nope: 1 }, guards).length, 1);
  assert.equal(paramProblems(c, { showMs: '1200' }, guards).length, 1);
  assert.equal(paramProblems(c, { showMs: 12.5 }, guards).length, 1);
  assert.equal(paramProblems(c, { showMs: 100 }, guards).length, 1, 'below the safe range');
  assert.equal(paramProblems(c, { flashesPerSec: 4 }, guards).length, 1, 'past the flash guard');
  assert.equal(paramProblems(c, { caption: 'TOO LONG TEXT' }, guards).length, 1);
  assert.equal(paramProblems(c, { tint: 'blue' }, guards).length, 1);
  assert.equal(paramProblems(c, { on: 1 }, guards).length, 1);
  assert.equal(paramProblems(c, [], guards).length, 1);
});

test('reset to default removes the override (and the empty category)', () => {
  const looks = withOverride({}, fakeItem, { showMs: 1500 });
  assert.deepEqual(withoutOverride(looks, 'game-effects', 'fake-item'), {});
  assert.equal(resolveLook({ item: fakeItem, looks: {}, guards }).params.showMs, 1000);
});

test('choice: fixed needs one item, random picks from the ticked ones with no repeat of the last', () => {
  const known = ['a', 'b', 'c'];
  assert.deepEqual(choiceProblems({ mode: 'fixed', ticked: ['a'] }, known), []);
  assert.equal(choiceProblems({ mode: 'fixed', ticked: ['a', 'b'] }, known).length, 1);
  assert.equal(choiceProblems({ mode: 'random', ticked: ['zz'] }, known).length, 1);
  assert.equal(choiceProblems({ mode: 'other', ticked: ['a'] }, known).length, 1);
  const looks = withChoice({}, 'game-effects', { mode: 'random', ticked: ['a', 'b'] });
  const p1 = pickItem({ looks, category: 'game-effects', seed: 7, history: ['a'] });
  assert.equal(p1, 'b');
  assert.equal(pickItem({ looks: withChoice({}, 'x', { mode: 'fixed', ticked: ['c'] }), category: 'x' }), 'c');
  assert.equal(pickItem({ looks: {}, category: 'x' }), null);
});

test('store: written into settings.json beside the other settings, kept by a normal settings save, read back clean', () => {
  const d = tmp();
  writeSettings(d, { clips: { recording: 'after' } });
  writeLooks(d, withOverride({}, fakeItem, { showMs: 1500 }));
  writeSettings(d, { clips: { live: 'off' } });
  const s = readSettings(d);
  assert.equal(s.clips.recording, 'after');
  assert.deepEqual(s.looks, { 'game-effects': { 'fake-item': { params: { showMs: 1500 } } } });
  assert.deepEqual(readLooks(d), s.looks);
  writeLooks(d, {});
  assert.equal('looks' in JSON.parse(readFileSync(path.join(d, 'settings.json'), 'utf8')), false);
  assert.equal(readSettings(d).clips.live, 'off');
  writeFileSync(path.join(d, 'settings.json'), '{"looks": {"bad id!": {}, "ok": {"choice": {"mode": "random", "ticked": ["x", 3]}, "y": {"params": {"k": {}}}}}}');
  assert.deepEqual(cleanLooks(JSON.parse(readFileSync(path.join(d, 'settings.json'), 'utf8')).looks), { ok: { choice: { mode: 'random', ticked: ['x'] } } });
});

test('parity with looks.py: the shared cases in tests/fixtures/looks-parity.json (round half up, no bool in a list, length in code points)', () => {
  const fx = JSON.parse(readFileSync(new URL('./fixtures/looks-parity.json', import.meta.url), 'utf8'));
  for (const [ctl, v, want] of fx.cases) {
    const got = clampValue(fx.controls[ctl], v, { maxFlashPerSecond: 3 });
    assert.deepEqual(got === undefined ? null : got, want, `${ctl} ${JSON.stringify(v)}`);
  }
});
