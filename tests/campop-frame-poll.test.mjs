// SPDX-License-Identifier: GPL-3.0-or-later
// Routine check 2026-12-13 (D527): the Cam-Pop Frame page (pages/ujwalam-campop-frame/frame.js, run in a vm with a fake
// page) asks the server every 100 ms while no pop is up and every 33 ms only while one is; one request at a time;
// stop() ends the asking.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const SRC = readFileSync(new URL('../services/overlay-server/pages/ujwalam-campop-frame/frame.js', import.meta.url), 'utf8');

function fakeEl() {
  const e = { children: [], style: { setProperty() {} }, className: '', textContent: '' };
  e.appendChild = (c) => { e.children.push(c); return c; };
  e.setAttribute = () => {};
  return e;
}

function rig() {
  const ctx = { URLSearchParams, isFinite, Number, Math, String, Array, Date, Promise };
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx);
  const F = ctx.CamPopFrame;
  const timers = [];
  const replies = [];
  let fetches = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const doc = { body: fakeEl(), createElement: fakeEl, createElementNS: fakeEl };
  const win = {
    innerWidth: 1920, innerHeight: 1080, addEventListener() {},
    performance: { now: () => 0 },
    requestAnimationFrame: () => 1,
    setTimeout: (fn, ms) => { const h = { fn, ms }; timers.push(h); return h; },
    clearTimeout: (h) => { const i = timers.indexOf(h); if (i >= 0) timers.splice(i, 1); },
    fetch: () => {
      fetches += 1; inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight);
      const j = replies.shift() ?? { on: true, rect: [20, 609, 394, 374], pop: null };
      return Promise.resolve({ ok: true, json: () => j }).finally(() => { inFlight -= 1; });
    },
  };
  const page = F.run(F.parseParams('?canvas=h'), doc, win);
  const settle = () => new Promise((r) => setImmediate(r));
  return { F, page, timers, replies, settle, fetches: () => fetches, maxInFlight: () => maxInFlight,
    fire: async () => { const h = timers.shift(); h.fn(); await settle(); } };
}

test('campop frame: 100 ms while idle, 33 ms while a pop is up, back to 100 ms after', async () => {
  const r = rig();
  await r.settle();
  assert.equal(r.F.IDLE_MS, 100);
  assert.equal(r.timers.length, 1);
  assert.equal(r.timers[0].ms, 100, 'no pop: idle pace');
  r.replies.push({ on: true, rect: [20, 609, 394, 374], pop: { seq: 1, elapsedMs: 40, remainingMs: 4960 } });
  await r.fire();
  assert.equal(r.timers[0].ms, 33, 'a pop is up: one 30 fps frame');
  assert.equal(r.page.pollMs(), 33);
  r.replies.push({ on: true, rect: [20, 609, 394, 374], pop: null });
  await r.fire();
  assert.equal(r.timers[0].ms, 100, 'pop over: idle again');
  assert.equal(r.timers.length, 1, 'never two timers');
  assert.equal(r.maxInFlight(), 1, 'one request at a time');
  r.page.stop();
  assert.equal(r.timers.length, 0, 'stop clears the timer');
});
