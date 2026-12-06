// SPDX-License-Identifier: GPL-3.0-or-later
// D494 stream brake (services/studio-ui/stream-brake.mjs): the committed values load and are marked unverified; late,
// skipped or dropped frames or a lasting GPU/NVENC load raise level 1, more trouble raises level 2, a healthy stretch
// steps down one level at a time, values in between hold the level (hysteresis), off air releases at once; the
// Settings state file and the load log action line.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBrakeSender, createStreamBrake, loadStreamBrake, readBrakeState, STREAM_BRAKE_FILE, writeBrakeState, brakeSample } from '../services/studio-ui/stream-brake.mjs';
import { createLoadLog } from '../services/studio-ui/load-log.mjs';

const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(path.join(os.tmpdir(), 'ujw-brake-')); dirs.push(d); return d; };

const CFG = loadStreamBrake();
// A 60 fps stream sampled every 5 s: counters climb by 300 frames per tick; lagPer / skipPer / dropPer frames per tick.
function stream() {
  let n = 0; let lag = 0; let skip = 0; let drop = 0;
  return (lagPer = 0, skipPer = 0, dropPer = 0, live = true) => {
    n += 300; lag += lagPer; skip += skipPer; drop += dropPer;
    return { sinks: [
      { id: 'yt-h', kind: 'stream', state: live ? 'live' : 'stopped', renderLaggedFrames: lag, renderTotalFrames: n, encoderSkippedFrames: skip, encoderTotalFrames: n, droppedFrames: drop, totalFrames: n },
      { id: 'rec', kind: 'record', state: 'recording', renderLaggedFrames: lag, renderTotalFrames: n },
    ] };
  };
}
const load = (gpuPct, encoderPct) => ({ gpu: { gpuPct, encoderPct } });

test('committed values: unverified with a source and date, resume below trouble, 0 % baseline stays clear', () => {
  const raw = JSON.parse(readFileSync(STREAM_BRAKE_FILE, 'utf8'));
  assert.equal(raw.status, 'unverified');
  assert.match(raw.source, /2026-12-05 baseline/);
  assert.equal(raw.checked, '2026-12-06');
  assert.ok(CFG.gpuPct > 60 && CFG.nvencPct > 32, 'over the 2026-12-05 baseline (GPU max 60 %, NVENC mean 32 %)');
  assert.ok(CFG.resumeGpuPct < CFG.gpuPct && CFG.resumeRenderLagPct < CFG.renderLagPct);
  // the baseline stream: 0 % late frames, GPU 37 %, NVENC 32 %: never brakes
  let t = 0; const b = createStreamBrake({ cfg: CFG }); const s = stream();
  for (let i = 0; i < 40; i++) assert.equal(b.feed(s(), load(37 + (i % 5) * 5, 32), t += 5000), null);
  assert.equal(b.level(), 0);
});

test('late frames: level 1 at once, level 2 after escalateSec more trouble, then down one level per healthy stretch', () => {
  let t = 0; const b = createStreamBrake({ cfg: CFG }); const s = stream();
  b.feed(s(), null, t); b.feed(s(), null, t += 5000);
  const up = b.feed(s(6), null, t += 5000); // 6 of 300 late per tick: about 1 % over the window -> needs more
  const ch1 = up ?? b.feed(s(9), null, t += 5000);
  assert.equal(ch1.to, 1); assert.match(ch1.why, /late frames/);
  assert.equal(b.overlayBrake().level, 1);
  let ch2 = null;
  for (let i = 0; i < 6 && !ch2; i++) ch2 = b.feed(s(9), null, t += 5000);
  assert.equal(ch2.to, 2);
  assert.deepEqual({ ...b.overlayBrake(), reason: undefined }, { level: 2, maxActive: CFG.effectsMaxActive, budgetFactor: CFG.effectsBudgetFactor, reason: undefined });
  assert.match(b.overlayBrake().reason, /^[a-z0-9 ,._%-]{1,64}$/);
  // healthy: down to 1 after stepDownSec, then to 0 after another stepDownSec
  const downs = [];
  for (let i = 0; i < 40; i++) { const ch = b.feed(s(0), load(40, 30), t += 5000); if (ch) downs.push([ch.from, ch.to, t]); }
  assert.deepEqual(downs.map(([f, to]) => [f, to]), [[2, 1], [1, 0]]);
  assert.ok(downs[1][2] - downs[0][2] >= CFG.stepDownSec * 1000, 'one level per healthy stretch');
  assert.equal(b.view().why, null);
});

test('hysteresis: values between trouble and healthy hold the level; GPU and NVENC need loadSec', () => {
  let t = 0; const b = createStreamBrake({ cfg: CFG }); const s = stream();
  // GPU high for under loadSec: nothing; for loadSec: level 1
  assert.equal(b.feed(s(), load(90, 30), t), null);
  assert.equal(b.feed(s(), load(90, 30), t += 10_000), null);
  const ch = b.feed(s(), load(90, 30), t += 5000);
  assert.equal(ch?.to, 1); assert.match(ch.why, /gpu 90%/);
  // in between (GPU 70 %: under 80, over the 65 resume): held for minutes
  for (let i = 0; i < 30; i++) assert.equal(b.feed(s(), load(70, 30), t += 5000), null);
  assert.equal(b.level(), 1);
  // NVENC over its line for loadSec while at level 1: still level 1 until escalateSec of trouble
  const s2 = stream(); const b2 = createStreamBrake({ cfg: CFG }); let u = 0;
  const seen = [];
  for (let i = 0; i < 12; i++) { const c = b2.feed(s2(), load(40, 85), u += 5000); if (c) seen.push(c.to); }
  assert.deepEqual(seen, [1, 2]);
});

test('network drops are logged only; skipped frames per sink; off air releases at once; a counter reset starts the window again', () => {
  let t = 0; const drops = []; const b = createStreamBrake({ cfg: CFG, onDrops: (pct, at) => drops.push([pct, at]) }); const s = stream();
  b.feed(s(), null, t); b.feed(s(), null, t += 5000);
  for (let i = 0; i < 6; i++) assert.equal(b.feed(s(0, 0, 9), null, t += 5000), null, '3 % network drops: no brake step (D494 review)');
  assert.equal(drops.length, 1, 'logged once while they stay high');
  assert.ok(drops[0][0] > CFG.networkDropPct);
  for (let i = 0; i < 3; i++) b.feed(s(0, 0, 0), null, t += 5000);
  b.feed(s(0, 0, 9), null, t += 5000); b.feed(s(0, 0, 9), null, t += 5000);
  assert.equal(drops.length, 2, 'logged again after they fell under the resume value');
  const ch = b.feed(s(9), null, t += 5000) ?? b.feed(s(9), null, t += 5000);
  assert.equal(ch.to, 1); assert.match(ch.why, /late frames/);
  const off = b.feed(s(0, 0, 0, false), null, t += 5000);
  assert.deepEqual([off.from, off.to, off.why], [1, 0, 'off air']);
  // skipped frames on a fresh stream after a host restart (counters from 0 again)
  const s2 = stream();
  b.feed(s2(), null, t += 5000); b.feed(s2(), null, t += 5000);
  const sk = b.feed(s2(0, 9), null, t += 5000) ?? b.feed(s2(0, 9), null, t += 5000);
  assert.equal(sk.to, 1); assert.match(sk.why, /skipped frames/);
  assert.equal(b.reset().to, 0); assert.equal(b.reset(), null);
  // a bandwidth test reaches no viewer: not live
  assert.equal(brakeSample({ sinks: [{ id: 'tw', kind: 'stream', state: 'live', bandwidthTest: true }] }, null).live, false);
});

test('a gap in the samples (a stream that started unfed) starts the window and the load timers again', () => {
  let t = 0; const b = createStreamBrake({ cfg: CFG }); const s = stream();
  b.feed(s(), load(90, 30), t); b.feed(s(), load(90, 30), t += 10_000); // GPU high for 10 s
  t += 10 * 60_000; // ten minutes with no sample
  assert.equal(b.feed(s(), load(90, 30), t), null, 'the old GPU timer does not count');
  assert.equal(b.feed(s(), load(90, 30), t += 10_000), null);
  assert.equal(b.feed(s(), load(90, 30), t += 5000)?.to, 1, 'after loadSec of its own');
  // late frames from before the gap never count either
  const b2 = createStreamBrake({ cfg: CFG }); const s2 = stream(); let u = 0;
  b2.feed(s2(50), null, u); u += 5 * 60_000;
  assert.equal(b2.feed(s2(0), null, u), null);
  assert.equal(b2.feed(s2(0), null, u += 5000), null);
  assert.equal(b2.feed(s2(0), null, u += 5000), null);
});

test('brake sender: the first tick always tells the host (a level 2 kept from an earlier launcher clears); then only changes', async () => {
  const calls = [];
  const call = async (m, p) => { calls.push([m, p.level]); };
  const b = createStreamBrake({ cfg: CFG });
  const tx = createBrakeSender({ overlayBrake: (lv) => b.overlayBrake(lv) });
  assert.equal(tx.sent(), -1);
  assert.equal(await tx.send(call, 0, 1000), true, 'level 0 is sent once at start');
  assert.equal(await tx.send(call, 0, 6000), false);
  assert.equal(await tx.send(call, 2, 11_000), true);
  assert.equal(await tx.send(call, 2, 16_000), false);
  assert.equal(await tx.send(call, 2, 41_000), true, 'held levels are sent again after resendMs');
  const failing = async () => { throw new Error('host restarting'); };
  await assert.rejects(tx.send(failing, 0, 46_000));
  assert.equal(tx.sent(), 2, 'a failed send is tried again');
  await tx.release(call);
  assert.equal(tx.sent(), 0);
  assert.deepEqual(calls.map(([, lv]) => lv), [0, 2, 2, 0]);
});

test('Settings state file: fresh while the launcher writes it, off when old or broken', () => {
  const d = tmp();
  assert.deepEqual(readBrakeState(d), { level: 0, since: null, why: null });
  assert.equal(writeBrakeState(d, { level: 2, since: 1000, why: 'late frames 3%' }, 5000), true);
  assert.deepEqual(readBrakeState(d, 6000), { level: 2, since: 1000, why: 'late frames 3%' });
  assert.equal(readBrakeState(d, 5000 + 31_000).level, 0, 'a closed launcher leaves no brake showing');
});

test('load log: a brake action line goes into the open log only', async () => {
  const d = tmp();
  const log = createLoadLog({ dataDir: d, call: async () => ({ processes: [] }), rootPid: process.pid });
  assert.equal(log.note({ type: 'brake', from: 0, to: 1, why: 'late frames 2%' }, 1000), false, 'no log open yet');
  const live = { sinks: [{ id: 'yt-h', kind: 'stream', state: 'live' }] };
  await log.tick(live, 2000);
  assert.equal(log.note({ type: 'brake', from: 0, to: 1, why: 'late frames 2%' }, 3000), true);
  const rows = readFileSync(log.file(), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(rows.filter((r) => r.type === 'brake'), [{ type: 'brake', from: 0, to: 1, why: 'late frames 2%', at: 3000 }]);
  log.end(4000);
});
