// SPDX-License-Identifier: GPL-3.0-or-later
// Live FX end to end on loopback (user 2026-12-06 on air: "don't see any live effect"): a real overlay server with the
// real live-fx bundle and guards, a game medal through gameEvent (the path the host's game.event takes), and a real
// WebSocket client on the effects feed (the path the Live FX page takes) must receive the live-fx frame. Also the
// once-a-minute live-fx log line: numbers only, nothing when nothing happened.
import { test, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createOverlayServer } from '../services/overlay-server/index.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GUARDS = JSON.parse(readFileSync(path.join(REPO, 'data', 'effects', 'guards.json'), 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const roots = [];
after(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
function tmpRoot() {
  const r = mkdtempSync(path.join(os.tmpdir(), 'ujw-lfxfeed-'));
  mkdirSync(path.join(r, 'overlays'));
  roots.push(r);
  return r;
}

test('a game medal reaches the Live FX page feed as a live-fx frame; the minute log line counts it', async () => {
  mock.timers.enable({ apis: ['setInterval'] });
  const lines = [];
  const root = tmpRoot();
  const s = createOverlayServer({ root, dataDir: root, guards: GUARDS, flashMeasurements: false, liveFx: true,
    flags: { isOn: () => true }, log: (l) => lines.push(String(l)) });
  await s.start();
  try {
    assert.ok(s.liveFx, 'live fx built from the shipped bundle');
    const inbox = [];
    const ws = await new Promise((ok, fail) => {
      const w = new WebSocket(`ws://127.0.0.1:${s.feedPort}/`, { headers: { Origin: `http://127.0.0.1:${s.staticPort}` } });
      w.onmessage = (m) => inbox.push(JSON.parse(m.data));
      w.onerror = () => fail(new Error('feed did not open'));
      w.onopen = () => ok(w);
    });
    await sleep(50);
    mock.timers.tick(60_000);
    assert.equal(lines.filter((l) => l.startsWith('live-fx:')).length, 0, 'no line when nothing happened');
    const r = s.gameEvent({ event: 'medal', detector: 'M4', label: 'Fury Kill', status: 'unverified', atMs: Date.now(), seq: 1 });
    assert.ok(r, 'medal accepted by the bridge');
    let frame = null;
    for (const end = Date.now() + 2000; !frame && Date.now() < end; await sleep(5)) frame = inbox.find((f) => f.type === 'livefx') ?? null;
    assert.ok(frame, `a livefx frame on the page feed (got ${inbox.map((f) => f.type).join(',') || 'nothing'})`);
    assert.equal(typeof frame.data?.effect, 'string');
    mock.timers.tick(60_000);
    const line = lines.find((l) => l.startsWith('live-fx: last 60 s:'));
    assert.ok(line, 'minute line written');
    assert.match(line, /moments 1/);
    assert.match(line, new RegExp(`sent: .*${frame.data.effect} 1`));
    assert.doesNotMatch(line, /Fury/, 'labels are not logged');
    ws.close();
  } finally {
    mock.timers.reset();
    await s.stop();
  }
});

test('D504 wave 3a: kill, death, revenge, win and mvp events reach the Live FX page feed on loopback', async () => {
  const root = tmpRoot();
  const s = createOverlayServer({ root, dataDir: root, guards: GUARDS, flashMeasurements: false, liveFx: true,
    flags: { isOn: () => true } });
  await s.start();
  try {
    const inbox = [];
    const ws = await new Promise((ok, fail) => {
      const w = new WebSocket(`ws://127.0.0.1:${s.feedPort}/`, { headers: { Origin: `http://127.0.0.1:${s.staticPort}` } });
      w.onmessage = (m) => inbox.push(JSON.parse(m.data));
      w.onerror = () => fail(new Error('feed did not open'));
      w.onopen = () => ok(w);
    });
    await sleep(40);
    const base = { detector: 'M5', status: 'unverified', atMs: Date.now() };
    s.gameEvent({ ...base, event: 'kill', seq: 1 });
    s.gameEvent({ ...base, event: 'death', detector: 'N1', seq: 2 });
    s.gameEvent({ ...base, event: 'revenge', detector: 'M3', label: 'Revenge', seq: 3 });
    s.gameEvent({ ...base, event: 'win', detector: 'W1', seq: 4 });
    s.gameEvent({ ...base, event: 'mvp', detector: 'M1', seq: 5 });
    const want = ['flame-meter', 'stats-chip', 'death-counter', 'win-ribbon', 'mvp-crown'];
    for (const end = Date.now() + 2000; Date.now() < end; await sleep(10)) {
      const got = new Set(inbox.filter((f) => f.type === 'livefx').map((f) => f.data?.effect));
      if (want.every((e) => got.has(e))) break;
    }
    const got = new Set(inbox.filter((f) => f.type === 'livefx').map((f) => f.data?.effect));
    for (const e of want) assert.ok(got.has(e), `expected ${e} on feed, got ${[...got].join(',')}`);
    ws.close();
  } finally {
    await s.stop();
  }
});

test('D506 waves 3b, 4, 5: kill-stinger, chat-predict, bounty and S&D clutch reach the Live FX page feed on loopback', async () => {
  const root = tmpRoot();
  const s = createOverlayServer({ root, dataDir: root, guards: GUARDS, flashMeasurements: false, liveFx: true,
    flags: { isOn: () => true } });
  await s.start();
  try {
    const inbox = [];
    const ws = await new Promise((ok, fail) => {
      const w = new WebSocket(`ws://127.0.0.1:${s.feedPort}/`, { headers: { Origin: `http://127.0.0.1:${s.staticPort}` } });
      w.onmessage = (m) => inbox.push(JSON.parse(m.data));
      w.onerror = () => fail(new Error('feed did not open'));
      w.onopen = () => ok(w);
    });
    await sleep(40);
    s.liveFx.onChat({ text: '!win', user: 'v1' });
    s.liveFx.onChat({ text: '!bounty', user: 'v2' });
    const base = { detector: 'M5', status: 'unverified', atMs: Date.now() };
    s.gameEvent({ ...base, event: 'kill', seq: 1 });
    s.gameEvent({ ...base, event: 'clutch', detector: 'C4', mode: 'snd', alive: 1, enemies: 2, seq: 2 });
    const want = ['kill-stinger', 'chat-predict', 'bounty', 'clutch'];
    for (const end = Date.now() + 2000; Date.now() < end; await sleep(10)) {
      const got = new Set(inbox.filter((f) => f.type === 'livefx').map((f) => f.data?.effect));
      if (want.every((e) => got.has(e))) break;
    }
    const got = new Set(inbox.filter((f) => f.type === 'livefx').map((f) => f.data?.effect));
    for (const e of want) assert.ok(got.has(e), `expected ${e} on feed, got ${[...got].join(',')}`);
    ws.close();
  } finally {
    await s.stop();
  }
});
