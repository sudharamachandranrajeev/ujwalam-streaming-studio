// SPDX-License-Identifier: GPL-3.0-or-later
// D491 d review fix (M3): a render stall measured on its own, for the camera pop step tests. libobs's video thread
// sometimes ticks no frames for a few hundred ms on this laptop; a pop step drawn in no frame is then missing or late.
// Before, the tests read the stall from the same trace whose step times they were checking (a circular excuse). Now a
// poller reads the host's tick counter (campop.status ticks: one per video frame, busy or not) every few tens of ms
// next to the pop, and the stall is the longest wall-clock span in which that counter did not move. It is a lower
// bound (the counter stood still from one sample to the last sample before it moved). The tests allow such a stall at
// most once: the pop is run again and must then pass with no allowance; a stall over STALL_CAP_MS always fails.
export const STALL_CAP_MS = 300;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The longest span (ms) in which the tick count stood still, from samples { at, ticks } in time order.
export function longestStall(samples) {
  let best = 0;
  let from = 0;
  for (let i = 1; i <= samples.length; i++) {
    if (i < samples.length && samples[i].ticks === samples[from].ticks) continue;
    best = Math.max(best, samples[i - 1].at - samples[from].at);
    from = i;
  }
  return best;
}

// Polls call() (resolving to an object with ticks) every everyMs until stop(); stop() resolves to
// { stallMs, samples }.
export function watchTicks(call, everyMs = 30) {
  const samples = [];
  let on = true;
  const loop = (async () => {
    while (on) {
      const t0 = Date.now();
      const r = await call();
      samples.push({ at: Date.now(), ticks: r.ticks });
      const d = everyMs - (Date.now() - t0);
      if (d > 0) await sleep(d);
    }
  })();
  return {
    async stop() {
      on = false;
      await loop;
      return { stallMs: longestStall(samples), samples: samples.length };
    },
  };
}

// Runs attempt() (which asserts strictly and throws on a miss) with a tick watch next to it. A miss is allowed once,
// only when the watch saw a stall of 1..STALL_CAP_MS ms; the second attempt must pass. Returns what attempt returned.
export async function withStallRetry(what, call, attempt) {
  const w = watchTicks(call);
  let first;
  try {
    first = await attempt();
  } catch (e) {
    const { stallMs, samples } = await w.stop();
    if (!(stallMs > 0 && stallMs <= STALL_CAP_MS))
      throw new Error(`${what}: ${e.message} (the tick watch saw a ${stallMs} ms stall in ${samples} samples; allowed: 1..${STALL_CAP_MS} ms)`);
    console.log(`${what}: a ${stallMs} ms render stall (seen by the tick watch) spoiled the first run: ${e.message}; running again`);
    try {
      return await attempt();
    } catch (e2) {
      throw new Error(`${what}: the stall repeated: ${e2.message}`);
    }
  }
  await w.stop();
  return first;
}
