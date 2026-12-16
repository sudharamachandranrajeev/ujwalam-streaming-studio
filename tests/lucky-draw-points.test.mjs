// SPDX-License-Identifier: GPL-3.0-or-later
// Free stream points store and live platforms file of the CODM lucky draw (D526).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createPointsStore, parsePointsFile, viewerKey, POINTS_FILE } from '../services/overlay-server/lucky-draw-points.mjs';
import { createLivePlatformsWriter, platformsOf, readLivePlatforms, LIVE_PLATFORMS_FILE } from '../services/overlay-server/live-platforms.mjs';

const K1 = 'youtube:0123456789abcdef0123456789abcdef';
const K2 = 'twitch:fedcba9876543210fedcba9876543210';

function clock() {
  let t = 1_000_000;
  const timers = [];
  return {
    now: () => t,
    advance(ms) { t += ms; for (const x of timers.splice(0)) { if (x.at <= t) x.fn(); else timers.push(x); } },
    setTimer: (fn, ms) => { const h = { fn, at: t + ms }; timers.push(h); return h; },
    clearTimer: (h) => { const i = timers.indexOf(h); if (i >= 0) timers.splice(i, 1); },
    pending: () => timers.length,
  };
}
const tmp = () => mkdtempSync(path.join(tmpdir(), 'ujw-ld-'));

test('viewerKey takes only platform and pseudoId, never a name', () => {
  assert.equal(viewerKey({ platform: 'youtube', user: { pseudoId: '0123456789ABCDEF0123456789abcdef', displayName: 'Someone' } }), K1);
  assert.equal(viewerKey({ platform: 'youtube', user: { displayName: 'Someone' } }), null);
  assert.equal(viewerKey({ platform: 'myspace', user: { pseudoId: '0123456789abcdef' } }), null);
  assert.equal(viewerKey({ platform: 'youtube', user: { pseudoId: 'not hex!' } }), null);
});

test('earn: welcome once, then perChat at most once per interval, capped at max', () => {
  const c = clock();
  const s = createPointsStore({ now: c.now, max: 120, setTimer: c.setTimer, clearTimer: c.clearTimer });
  const opt = { welcome: 100, perChat: 5, everyMs: 60_000 };
  assert.deepEqual(s.earn(K1, opt), { added: 100, balance: 100, welcome: true });
  assert.equal(s.earn(K1, opt).added, 0);
  c.advance(59_999);
  assert.equal(s.earn(K1, opt).added, 0);
  c.advance(1);
  assert.equal(s.earn(K1, opt).added, 5);
  for (let i = 0; i < 10; i++) { c.advance(60_000); s.earn(K1, opt); }
  assert.equal(s.balance(K1), 120);
  assert.equal(s.earn('bad key', opt).added, 0);
  assert.equal(s.size(), 1);
});

test('spend and credit: never below zero, no negative or fractional amounts', () => {
  const c = clock();
  const s = createPointsStore({ now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer });
  s.earn(K1, { welcome: 100 });
  assert.equal(s.spend(K1, 101), false);
  assert.equal(s.spend(K1, -5), false);
  assert.equal(s.spend(K1, 2.5), false);
  assert.equal(s.spend(K2, 1), false);
  assert.equal(s.spend(K1, 60), true);
  assert.equal(s.balance(K1), 40);
  assert.equal(s.credit(K1, -10), 40);
  assert.equal(s.credit(K1, 15), 55);
});

test('the store has no buy, send, transfer or cash-out call', () => {
  const s = createPointsStore({});
  for (const k of Object.keys(s)) assert.doesNotMatch(k, /buy|purchase|transfer|send|cash|redeem|withdraw|give/i, k);
});

test('file: saved atomically after flushMs, reloaded, bad rows left out, no names stored', () => {
  const dir = tmp();
  try {
    const c = clock();
    const s = createPointsStore({ dataDir: dir, now: c.now, flushMs: 2000, setTimer: c.setTimer, clearTimer: c.clearTimer });
    s.earn(K1, { welcome: 100 });
    s.earn(K2, { welcome: 100 });
    s.spend(K2, 30);
    const file = path.join(dir, POINTS_FILE);
    assert.equal(existsSync(file), false, 'not written before flushMs');
    assert.equal(c.pending(), 1, 'one flush timer for many changes');
    c.advance(2000);
    const j = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(j.version, 1);
    assert.deepEqual(Object.keys(j.viewers).sort(), [K1, K2].sort());
    assert.deepEqual(Object.keys(j.viewers[K1]).sort(), ['b', 'e', 's']);
    const again = createPointsStore({ dataDir: dir, now: c.now });
    assert.equal(again.balance(K1), 100);
    assert.equal(again.balance(K2), 70);
    writeFileSync(file, JSON.stringify({ version: 1, viewers: { [K1]: { b: 5 }, 'x:y': { b: 9 }, [K2]: { b: -4 } } }));
    assert.deepEqual([...parsePointsFile(JSON.parse(readFileSync(file, 'utf8')), 1000).keys()], [K1]);
    writeFileSync(file, 'not json');
    assert.equal(createPointsStore({ dataDir: dir }).size(), 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('maxViewers: the least recently seen viewers are dropped', () => {
  const c = clock();
  const s = createPointsStore({ now: c.now, maxViewers: 10, setTimer: c.setTimer, clearTimer: c.clearTimer });
  for (let i = 0; i < 12; i++) { s.earn(`youtube:${String(i).padStart(8, '0')}`, { welcome: 10 }); c.advance(10); }
  assert.equal(s.size(), 10);
  assert.equal(s.has('youtube:00000000'), false);
  assert.equal(s.has('youtube:00000011'), true);
});

test('platformsOf: only streaming sinks, sorted and unique', () => {
  assert.deepEqual(platformsOf({ sinks: [
    { id: 'a', platform: 'youtube', state: 'live' }, { id: 'b', platform: 'youtube', state: 'live' },
    { id: 'c', platform: 'twitch', state: 'reconnecting' }, { id: 'd', platform: 'kick', state: 'stopped' },
    { id: 'e', platform: 'Bad Name', state: 'live' },
  ] }), ['twitch', 'youtube']);
  assert.deepEqual(platformsOf(null), []);
});

test('live platforms file: written on change and every refreshMs, stale reads give null', () => {
  const dir = tmp();
  try {
    const c = clock();
    const w = createLivePlatformsWriter({ dataDir: dir, now: c.now, refreshMs: 10_000 });
    assert.equal(readLivePlatforms(dir, { now: c.now }), null, 'missing file: unknown');
    assert.equal(w.observe(['youtube', 'twitch']), true);
    assert.deepEqual(readLivePlatforms(dir, { now: c.now }), ['twitch', 'youtube']);
    assert.equal(w.observe(['twitch', 'youtube']), false, 'same list, inside refreshMs');
    c.advance(10_000);
    assert.equal(w.observe(['twitch', 'youtube']), true, 'refreshed');
    assert.equal(w.observe([]), true, 'change to nothing live');
    assert.deepEqual(readLivePlatforms(dir, { now: c.now }), []);
    assert.equal(w.observe(null), false, 'unknown host state writes nothing');
    c.advance(30_001);
    assert.equal(readLivePlatforms(dir, { now: c.now, staleMs: 30_000 }), null, 'stale');
    writeFileSync(path.join(dir, LIVE_PLATFORMS_FILE), '{"platforms":"youtube","at":1}');
    assert.equal(readLivePlatforms(dir, { now: c.now }), null);
    assert.equal(readLivePlatforms(null), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
