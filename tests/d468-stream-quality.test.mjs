// SPDX-License-Identifier: GPL-3.0-or-later
// D468 stream quality timeline: synthetic counter series (with resets), report math, event alignment, file output.
// Pure or with a temp folder: no host exe, no GPU.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { buildReport, createLogTail, createStreamQuality, deltaRow, loadStreamQuality, parseHostLogLine, reportText, sampleOf } from '../services/studio-ui/stream-quality.mjs';

const cfg = loadStreamQuality();
const T0 = Date.parse('2026-11-30T20:38:16.000Z');
const sink = (id, o, state = 'live') => ({ id, kind: 'stream', state, renderLaggedFrames: o.lag, renderTotalFrames: o.rt, encoderSkippedFrames: o.sk, encoderTotalFrames: o.et, droppedFrames: o.dr ?? 0, totalFrames: o.ot ?? o.rt });
const status = (o, state) => ({ sinks: [sink('youtube-h', o, state), sink('twitch', { ...o, sk: o.sk2 ?? 0, dr: o.dr2 ?? 0 }, state), { id: 'record', kind: 'record', state: 'live' }] });
const host = (gpu, enc) => ({ cpuPct: 30, fps: 60, gpu: { gpuPct: gpu, encoderPct: enc, encoderSessions: 3, memUsedMB: 4000 }, graphics: { stalls: 0, deviceLosses: 0, deviceRebuilds: 0 } });

test('config: proposed values load with source and status', () => {
  const j = JSON.parse(readFileSync(new URL('../data/outputs/guard/stream-quality.json', import.meta.url), 'utf8'));
  assert.equal(j.status, 'proposed');
  assert.ok(j.source.length > 20);
  assert.equal(cfg.sampleSec, 10);
  assert.equal(cfg.thresholds.renderLagPct.badMinutePct, 1);
});

test('sampleOf: render lag via the lag-pause counters, drops only for live stream sinks, load from host.status', () => {
  const s = sampleOf(status({ lag: 5, rt: 600, sk: 7, et: 600, dr: 2, ot: 600 }), host(80, 55), { effects: 4 });
  assert.equal(s.live, true);
  assert.deepEqual(s.render, [5, 600]);
  assert.deepEqual(s.skip['youtube-h'], [7, 600]);
  assert.deepEqual(s.drop, { 'youtube-h': [2, 600], twitch: [0, 600] });
  assert.equal(s.load.gpuPct, 80); assert.equal(s.load.encoderPct, 55); assert.equal(s.load.vramMB, 4000);
  assert.equal(s.effects, 4);
  assert.equal(sampleOf({ sinks: [] }).live, false);
});

test('deltaRow: plain deltas, and a reset (host restart) counts from zero, never negative', () => {
  const a = sampleOf(status({ lag: 100, rt: 6000, sk: 50, et: 6000 }));
  const b = sampleOf(status({ lag: 130, rt: 6600, sk: 80, et: 6600 }));
  const r = deltaRow(a, b, T0, 10000);
  assert.equal(r.reset, false);
  assert.deepEqual(r.render, [30, 600]);
  assert.deepEqual(r.skip['youtube-h'], [30, 600]);
  const c = sampleOf(status({ lag: 3, rt: 120, sk: 1, et: 120 })); // host restarted
  const r2 = deltaRow(b, c, T0 + 10000, 10000);
  assert.equal(r2.reset, true);
  assert.deepEqual(r2.render, [3, 120]);
  assert.deepEqual(r2.skip['youtube-h'], [1, 120]);
  for (const v of [...r2.render, ...Object.values(r2.skip).flat(), ...Object.values(r2.drop).flat()]) assert.ok(v >= 0);
});

test('parseHostLogLine: scene, clip save, marker, audio restart, graphics; V duplicates and noise ignored', () => {
  const p = (t) => parseHostLogLine(`2026-11-30T20:46:28.654Z info: ${t}`);
  assert.deepEqual(p('[host] scene activated: scene-x on H'), { at: Date.parse('2026-11-30T20:46:28.654Z'), kind: 'scene', detail: 'scene-x' });
  assert.equal(p('[host] scene activated: scene-x on V'), null);
  assert.equal(p('[host] replay H saved (255397051 bytes)').kind, 'clip-save');
  assert.equal(p('[host] replay V saved (1 bytes)'), null);
  assert.equal(p('[host] marker (clip) stream 491982 ms, record 492193 ms').detail, 'clip');
  const a = parseHostLogLine('2026-11-30T20:49:07.700Z warn: Source ujw:lyr-34705fb3 audio is lagging (over by 202.07 ms) at max audio buffering. Restarting source audio.');
  assert.equal(a.kind, 'audio-restart'); assert.equal(a.detail, 'ujw:lyr-34705fb3 +202.07 ms');
  assert.equal(p('[host] graphics watchdog: on (stall after 5000 ms, check every 1000 ms); device-loss report on'), null);
  assert.equal(p('[host] graphics watchdog: video thread stalled 6000 ms').kind, 'graphics');
  assert.equal(p('[host] rpc mixer.levels role'), null);
  assert.equal(parseHostLogLine('\tinput: something'), null);
});

// a 4-minute stream at 60 fps sampled every 10 s; minute 2 lags 10 % and has a scene switch and an audio restart
function series() {
  const rows = []; let lag = 0; let sk = 0; let dr = 0; let rt = 0;
  let prev = sampleOf(status({ lag, rt, sk, et: rt, dr, ot: rt }), host(60, 40));
  for (let i = 1; i <= 24; i++) {
    const at = T0 + i * 10000;
    const minute = Math.floor((i * 10000 - 1) / 60000);
    rt += 600;
    if (minute === 2) { lag += 60; sk += 30; dr += 12; }
    const cur = sampleOf(status({ lag, rt, sk, et: rt, dr, ot: rt }), host(minute === 2 ? 99 : 60, minute === 2 ? 95 : 40));
    rows.push(deltaRow(prev, cur, at, 10000)); prev = cur;
  }
  return rows;
}

test('buildReport: per-minute shares, worst minutes with nearby events and load, verdict', () => {
  const rows = series();
  const events = [
    { at: T0 + 2 * 60000 + 5000, kind: 'scene', detail: 'scene-b' },
    { at: T0 + 2 * 60000 + 30000, kind: 'audio-restart', detail: 'ujw:lyr-x +200 ms' },
    { at: T0 + 30000, kind: 'clip-save', detail: 'replay buffer saved' }, // minute 0: outside minute 2's window (60 s)
  ];
  const r = buildReport({ startAt: T0, endAt: T0 + 240000, rows, events, cfg });
  assert.equal(r.minutes.length, 4);
  // rows ending at 2:10 .. 3:00 carry the lag; each row counts in the minute of its span's middle (2:05 .. 2:55)
  const m2 = r.minutes.find((m) => m.minute === 2);
  assert.equal(m2.renderLagPct, 10); assert.equal(m2.encoderSkipPct, 5); assert.equal(m2.encoderSkipWorst, 'youtube-h'); assert.equal(m2.networkDropPct, 2);
  assert.deepEqual(m2.bad, ['renderLagPct', 'encoderSkipPct', 'networkDropPct']);
  assert.equal(m2.load.gpuPct.max, 99); assert.equal(m2.load.encoderPct.avg, 95);
  assert.equal(r.minutes.find((m) => m.minute === 0).renderLagPct, 0);
  assert.equal(r.worst[0].minute, 2);
  assert.deepEqual(r.worst[0].events.map((e) => e.kind), ['scene', 'audio-restart']);
  // overall: 360 late of 14400 = 2.5 % -> over smooth, under poor -> some stutter
  assert.equal(r.overall.renderLagPct, 2.5);
  assert.equal(r.level, 'some-stutter');
  assert.match(r.verdict, /^Some stutter in 1 of 4 minutes: late frames 2.5 %, encoder skips 1.25 %, network drops 0.5 %; worst at minute 2\.$/);
  assert.equal(r.eventCounts['audio-restart'], 1);
  const txt = reportText(r);
  assert.match(txt, /Worst minutes:/); assert.match(txt, /minute 2 .*late 10 %/);
});

test('buildReport: smooth, poor and no-data verdicts', () => {
  const clean = Array.from({ length: 6 }, (_, i) => ({ type: 'row', at: T0 + (i + 1) * 10000, render: [0, 600], skip: { h: [0, 600] }, drop: { h: [0, 600] }, load: {} }));
  assert.equal(buildReport({ startAt: T0, endAt: T0 + 60000, rows: clean, events: [], cfg }).level, 'smooth');
  const bad = clean.map((r) => ({ ...r, render: [50, 600] }));
  const p = buildReport({ startAt: T0, endAt: T0 + 60000, rows: bad, events: [], cfg });
  assert.equal(p.level, 'poor'); assert.match(p.verdict, /^Poor stream/);
  assert.equal(buildReport({ startAt: T0, endAt: T0, rows: [], events: [], cfg }).level, 'no-data');
});

test('createStreamQuality: rows every sampleSec, events from state changes, gfx and log lines, report after the end grace', () => {
  const dir = mkdtempSync(path.join(process.env.UJWALAM_DATA_ROOT ?? os.tmpdir(), 'd468-'));
  const logs = [];
  const q = createStreamQuality({ dataDir: dir, cfg, log: (l) => logs.push(l) });
  let lag = 0; let rt = 0;
  const st = () => status({ lag, rt, sk: 0, et: rt });
  q.tick({ outputs: st(), host: host(50, 40), state: { liveClipper: 'running', lagPaused: false, clipJob: null } }, T0);
  assert.equal(q.active(), true);
  for (let i = 1; i <= 12; i++) {
    rt += 300; if (i === 7) lag += 100; // 5 s ticks: a row every second tick
    const h = host(50, 40); if (i === 8) h.graphics.stalls = 1;
    const logLines = i === 6 ? ['2026-11-30T20:38:46.000Z info: [host] scene activated: scene-b on H', 'noise'] : [];
    q.tick({ outputs: st(), host: h, state: { liveClipper: 'running', lagPaused: i >= 7 && i < 9, clipJob: null }, logLines }, T0 + i * 5000);
  }
  // hosts restarts: counters reset
  rt = 300; lag = 0;
  q.tick({ outputs: st(), host: host(50, 40), state: { liveClipper: 'running', lagPaused: false, clipJob: null } }, T0 + 70000);
  // stream over: not live, then past the end grace
  const off = { sinks: [] };
  assert.equal(q.tick({ outputs: off }, T0 + 75000), null);
  const r = q.tick({ outputs: off }, T0 + 70000 + cfg.endGraceSec * 1000).ended;
  assert.ok(r);
  assert.equal(q.active(), false);
  assert.equal(r.samples, 7);
  assert.equal(r.counterResets, 1);
  assert.equal(r.eventCounts.scene, 1); assert.equal(r.eventCounts.lagPaused, 2); assert.equal(r.eventCounts.graphics, 1);
  const files = readFileSync(path.join(dir, 'live', 'quality', `${new Date(T0).toISOString().replace(/[:.]/g, '-')}.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(files[0].type, 'start'); assert.deepEqual(files[0].sinks, ['youtube-h', 'twitch']);
  assert.equal(files.at(-1).type, 'end');
  assert.equal(files.filter((f) => f.type === 'row').length, 7);
  assert.ok(logs.some((l) => /stream quality: .*report/.test(l)));
});

test('createLogTail: starts at the end of an existing file, returns only whole new lines', async () => {
  const dir = mkdtempSync(path.join(process.env.UJWALAM_DATA_ROOT ?? os.tmpdir(), 'd468-tail-'));
  const f = path.join(dir, 'host.log');
  writeFileSync(f, 'old line\n');
  const t = createLogTail();
  assert.deepEqual(await t.read(f, { fromEnd: true }), []);
  writeFileSync(f, 'old line\nnew one\npart', { flag: 'w' });
  assert.deepEqual(await t.read(f), ['new one']);
  writeFileSync(f, 'old line\nnew one\npartial done\n');
  assert.deepEqual(await t.read(f), ['partial done']);
  assert.deepEqual(await t.read(null), []);
});
