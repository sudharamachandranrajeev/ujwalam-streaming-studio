// SPDX-License-Identifier: GPL-3.0-or-later
// Routine check 2026-12-13 (D527): /_ujwalam/elements.json (services/overlay-server/index.mjs elementsJsonFn) is built
// again only when an input changed. Same inputs: the same bytes as a fresh build; a new instances object, a new count,
// a new event or a scheduler show change gives a new doc; a doc with a clock (a timer) is built on every request.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadCatalogue } from '../services/elements/index.mjs';
import { createElementScheduler } from '../services/elements/scheduler.mjs';
import { createElementEvents } from '../services/elements/events.mjs';
import { elementsJsonFn } from '../services/overlay-server/index.mjs';

const cat = loadCatalogue();
const pl = { H: { x: 0.5, y: 0, anchor: 'tc' }, V: { x: 0.5, y: 0.1, anchor: 'tc' } };
const counter = { id: 'el-cnt00001', function: 'element-counter-row', preset: 'element-counter-bold-outline', canvases: ['H', 'V'], placements: pl };
const cta = { id: 'el-cta00001', function: 'element-cta-pill', preset: 'element-cta-classic-pill', canvases: ['H', 'V'],
  placements: { H: { x: 0.6, y: 0.5, anchor: 'tc' }, V: { x: 0.5, y: 0.6, anchor: 'tc' } } };
const timer = { id: 'el-tmr00001', function: 'element-timer', preset: 'element-timer-countdown-corner', canvases: ['H'], placements: { H: { x: 0.1, y: 0.9, anchor: 'bl' } } };

function clock(start = Date.parse('2026-12-13T12:00:00Z')) { let t = start; return { now: () => t, advance: (ms) => { t += ms; } }; }

function rig(list) {
  const c = clock();
  let doc = { version: 1, elements: list };
  let counts = { on: true, counters: { twitch: { followers: 10 } } };
  const handles = { twitch: 'fixture-twitch' };
  const events = createElementEvents({ now: c.now });
  const source = { catalogue: cat, instances: () => doc, handles: () => handles };
  const make = () => elementsJsonFn(source, { isOn: () => true }, { json: () => structuredClone(counts) }, createElementScheduler({ now: c.now }), events, c.now);
  return { c, events, make, setDoc: (d) => { doc = d; }, setCounts: (x) => { counts = x; }, doc: () => doc };
}

test('same inputs: the cached answer is byte-identical to a fresh build; H and V each their own', () => {
  const r = rig([counter, cta]);
  const a = r.make();
  const h1 = a('h');
  const h2 = a('h');
  assert.equal(h2, h1, 'the same object again: no rebuild');
  const fresh = r.make()('h');
  assert.equal(JSON.stringify(h2), JSON.stringify(fresh), 'byte-identical to a fresh build');
  const v = a('v');
  assert.equal(v.canvas, 'V');
  assert.equal(a('h'), h1, 'the V request does not evict H');
});

test('a changed input gives a new doc: instances object, a count, an event, a scheduler show', () => {
  const r = rig([counter]);
  const a = r.make();
  const first = a('h');
  r.setCounts({ on: true, counters: { twitch: { followers: 11 } } });
  const second = a('h');
  assert.notEqual(second, first);
  assert.equal(second.elements[0].items[0].value, 11, 'the new count shows');
  r.setDoc({ version: 1, elements: [counter, cta] });
  const third = a('h');
  assert.equal(third.elements.length, 2, 'a new instances object (the mtime cache after a save) is read');
  r.events.onEvent({ kind: 'system.livestate', live: true, receivedAt: new Date(r.c.now()).toISOString() });
  const fourth = a('h');
  assert.notEqual(fourth, third, 'going live changes the doc (live: true)');
  assert.equal(fourth.live, true);
});

test('timed shows still change on time (scheduler state is part of the key)', () => {
  const timed = { ...cta, id: 'el-cta00010', overrides: { showEverySec: 600, showForSec: 8 } };
  const r = rig([timed]);
  const a = r.make();
  assert.equal(a('h').elements[0].visible, true, 'shows on the first poll');
  r.c.advance(8001);
  assert.equal(a('h').elements[0].visible, false, 'hidden after showForSec, though nothing else changed');
  r.c.advance(600_000);
  assert.equal(a('h').elements[0].visible, true, 'and shows again');
});

test('a doc with a clock (timer) is built on every request, so its time moves', () => {
  const r = rig([timer]);
  const a = r.make();
  const t1 = a('h');
  r.c.advance(2000);
  const t2 = a('h');
  assert.notEqual(t2, t1);
  assert.notEqual(t2.elements[0].time, t1.elements[0].time, 'the countdown moved');
});
