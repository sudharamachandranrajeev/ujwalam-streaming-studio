// SPDX-License-Identifier: GPL-3.0-or-later
// Release 1.0 phase 1, "Smooth stream" (D454), fix 3: the lag pause of the live clipper and the face worker. Pure or with temp folders: no host exe, no GPU.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { counters, createFaceRateSync, createLagPause, loadLagPause, worstPct } from '../services/studio-ui/lag-pause.mjs';
import { liveClipperTask } from '../services/studio-ui/record-clips.mjs';

// ---- fix 3: lag pause

const sink = (id, o) => ({ id, kind: 'stream', state: 'live', renderLaggedFrames: o.lag, renderTotalFrames: o.rt, encoderSkippedFrames: o.sk, encoderTotalFrames: o.et });
const status = (o) => ({ sinks: [sink('youtube-h', o), sink('youtube-v', { ...o, sk: 0 })] });

test('lag pause: data file values; counters and the worst share', () => {
  const cfg = loadLagPause();
  assert.ok(cfg.pausePct > 0 && cfg.resumePct < cfg.pausePct);
  const a = counters(status({ lag: 0, rt: 0, sk: 0, et: 0 }));
  const b = counters(status({ lag: 6, rt: 600, sk: 60, et: 600 }));
  assert.equal(a.live, true);
  assert.equal(worstPct(a, b, 300), 10);
  assert.equal(worstPct(a, b, 1000), null, 'too short to judge');
});

test('lag pause: pauses on skipped frames while live, resumes after the smooth time, and at once when nothing is live', () => {
  const cfg = { windowSec: 10, pausePct: 1, resumePct: 0.2, smoothSec: 30, minFrames: 300 };
  const lp = createLagPause({ cfg });
  let t = 0; let n = { lag: 0, rt: 0, sk: 0, et: 0 };
  const step = (lagPer5s, skipPer5s) => { t += 5000; n = { lag: n.lag + lagPer5s, rt: n.rt + 300, sk: n.sk + skipPer5s, et: n.et + 300 }; return lp.feed(status(n), t); };
  assert.equal(step(0, 0), null);
  assert.equal(step(0, 0), null);
  assert.equal(step(0, 0), null);
  assert.equal(lp.paused(), false);
  assert.equal(step(0, 30), 'paused'); // 10 % skipped over the window
  assert.equal(lp.paused(), true);
  const out = [];
  for (let i = 0; i < 10; i++) out.push(step(0, 0));
  assert.ok(out.includes('resumed'), out.join(','));
  assert.equal(lp.paused(), false);
  assert.equal(step(30, 0), 'paused', 'render lag counts too');
  assert.equal(lp.feed({ sinks: [{ id: 'youtube-h', kind: 'stream', state: 'stopped' }] }, t + 5000), 'resumed');
});

test('live clipper task: the paused state reads in plain words', () => {
  const t = liveClipperTask({ lc: { state: 'paused' }, watching: true, saves: 2, now: 1 });
  assert.equal(t.title, 'Live clips: paused while the stream catches up');
  assert.match(t.note, /start again by themselves once the stream is smooth/);
});

test('lag pause: no status for 1.5 windows, or the studio stopping, ends the pause (D454 review)', () => {
  const cfg = { windowSec: 10, pausePct: 1, resumePct: 0.2, smoothSec: 600, minFrames: 300 };
  const run = () => {
    const lp = createLagPause({ cfg, now: () => 0 });
    let t = 0; let n = { lag: 0, rt: 0, sk: 0, et: 0 };
    for (let i = 0; i < 4; i++) { t += 5000; n = { lag: n.lag + 30, rt: n.rt + 300, sk: 0, et: n.et + 300 }; lp.feed(status(n), t); }
    assert.equal(lp.paused(), true);
    return { lp, t };
  };
  const a = run();
  assert.equal(a.lp.stale(a.t + 10000), null, 'one window without status: still paused');
  assert.equal(a.lp.stale(a.t + 16000), 'resumed');
  assert.equal(a.lp.paused(), false);
  assert.equal(a.lp.stale(a.t + 60000), null, 'not paused: nothing to end');
  const b = run();
  assert.equal(b.lp.reset(), 'resumed');
  assert.equal(b.lp.paused(), false);
});
// ---- D470: face worker rate while live

test('D470: face worker rate is faceFpsWhileLive while live and faceFpsIdle after; data values 10-15 while live', () => {
  const file = loadLagPause();
  assert.ok(file.faceFpsWhileLive >= 10 && file.faceFpsWhileLive <= 15, `while live ${file.faceFpsWhileLive}`);
  assert.equal(file.faceFpsIdle, 30);
  const lp = createLagPause({ cfg: { ...file } });
  assert.equal(lp.faceFps(), file.faceFpsIdle, 'before any status');
  lp.feed(status({ lag: 0, rt: 0, sk: 0, et: 0 }), 1000);
  assert.equal(lp.faceFps(), file.faceFpsWhileLive);
  lp.feed({ sinks: [{ id: 'youtube-h', kind: 'stream', state: 'stopped' }] }, 6000);
  assert.equal(lp.faceFps(), file.faceFpsIdle, 'restored when nothing is live');
  lp.feed({ sinks: [{ id: 'record', kind: 'record', state: 'live' }] }, 11000);
  assert.equal(lp.faceFps(), file.faceFpsIdle, 'recording alone is not a stream');
});

test('D470 review: face rate sync sends on change only, one call at a time, and again after a host restart', async () => {
  const calls = []; let interval = 33; let hold = null;
  const call = (m, p) => {
    calls.push(m);
    const answer = () => (m === 'face.setRate' ? (interval = Math.round(1000 / p.fps), { on: true, intervalMs: interval }) : { on: true, intervalMs: interval });
    if (hold) return new Promise((res) => { hold = () => res(answer()); });
    return Promise.resolve(answer());
  };
  const fr = createFaceRateSync({ call, checkSec: 30 });
  await fr.tick(12, 0);
  assert.deepEqual(calls, ['face.setRate']);
  assert.equal(fr.sent(), 12);
  for (let t = 5000; t < 30000; t += 5000) assert.equal(fr.tick(12, t), null, 'no call while nothing changed');
  assert.equal(calls.length, 1);
  interval = 33; // host restarted at its default
  await fr.tick(12, 30000);
  assert.deepEqual(calls, ['face.setRate', 'face.status', 'face.setRate'], 'restart seen through face.status');
  hold = true; // a slow host: ticks during the call do nothing
  const p = fr.tick(30, 35000);
  assert.equal(fr.pending(), true);
  assert.equal(fr.tick(30, 36000), null);
  assert.equal(calls.length, 4);
  hold(); await p; hold = null;
  assert.equal(fr.sent(), 30);
  const failing = createFaceRateSync({ call: () => Promise.reject(new Error('down')) });
  await failing.tick(12, 0);
  assert.equal(failing.sent(), null, 'a failed send is tried again at the next status');
});
