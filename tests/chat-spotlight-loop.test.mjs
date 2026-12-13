// SPDX-License-Identifier: GPL-3.0-or-later
// Routine check 2026-12-13 (D527): the Chat Spotlight page (pages/ujwalam-chat-spotlight/spotlight.js, run in a vm
// with a fake page in its ?preview= mode) runs its frame loop only while a card has work left: no frame is asked for
// while idle, a cue starts the loop, and it stops once the card has gone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const SRC = readFileSync(new URL('../services/overlay-server/pages/ujwalam-chat-spotlight/spotlight.js', import.meta.url), 'utf8');

function fakeNode() {
  const kids = [];
  const n = {
    className: '', textContent: '', isConnected: true, parentNode: null, style: { setProperty() {}, display: '' },
    classList: { add() {}, remove() {}, contains: () => false, toggle() {} },
    get childElementCount() { return kids.length; },
    appendChild(c) { kids.push(c); c.parentNode = n; return c; },
    removeChild(c) { const i = kids.indexOf(c); if (i >= 0) kids.splice(i, 1); c.parentNode = null; return c; },
    remove() { if (n.parentNode) n.parentNode.removeChild(n); n.isConnected = false; },
    setAttribute() {}, addEventListener() {},
    animate() { return { pause() {}, play() {}, cancel() {}, finish() {}, currentTime: 0, effect: { target: n }, finished: Promise.resolve(), onfinish: null }; },
  };
  return n;
}

function rig(search) {
  let t = 0;
  const frames = [];
  const timeouts = [];
  const nodes = { 'cs-root': fakeNode(), 'cs-stage': fakeNode() };
  const ctx = vm.createContext({
    document: { getElementById: (id) => nodes[id] ?? null, createElement: () => fakeNode(), createElementNS: () => fakeNode() },
    location: { search }, URLSearchParams, JSON, Math, Number, String, Object, Array, Date, Promise, console,
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    performance: { now: () => t },
    requestAnimationFrame: (fn) => { frames.push(fn); return frames.length; },
    setTimeout: (fn, ms) => { timeouts.push({ fn, ms }); return timeouts.length; },
    setInterval: () => 0, clearTimeout() {}, clearInterval() {},
    Audio: function () { return { play: () => Promise.resolve(), pause() {}, volume: 1 }; },
    WebSocket: function () { throw new Error('no socket in tests'); },
  });
  ctx.window = ctx;
  vm.runInContext(SRC, ctx);
  return {
    frames, timeouts, stage: nodes['cs-stage'],
    advance: (ms) => { t += ms; },
    runFrame: () => { const f = frames.shift(); f(); },
  };
}

test('chat spotlight: no frame loop while idle; a cue starts it; it stops when the card is gone', () => {
  const cue = { style: 'cs-rarity-ping', user: 'Viewer', text: 'hello there', rarity: 'rare', holdMs: 1500 };
  const b64 = Buffer.from(JSON.stringify(cue)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const r = rig(`?canvas=h&preview=${b64}`);
  assert.equal(r.frames.length, 1, 'one frame at start');
  r.runFrame();
  assert.equal(r.frames.length, 0, 'idle: no frame asked for');
  const play = r.timeouts.find((x) => x.ms === 300);
  assert.ok(play, 'the preview plays its card after 300 ms');
  play.fn();
  assert.ok(r.stage.childElementCount > 0, 'the card is on the stage');
  assert.equal(r.frames.length, 1, 'the cue started the loop');
  let n = 0;
  while (r.frames.length && n < 2000) { r.advance(16); r.runFrame(); n += 1; }
  assert.equal(r.frames.length, 0, 'the loop stopped');
  assert.equal(r.stage.childElementCount, 0, 'after the card left');
  assert.ok(n > 10 && n < 2000, `ran ${n} frames`);
});
