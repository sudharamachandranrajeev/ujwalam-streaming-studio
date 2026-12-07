// SPDX-License-Identifier: GPL-3.0-or-later
// Element scheduler regression tests (Phase 1):
// 1. Newly added timed elements (cta-pill, sticker with showEverySec: 600) show once right away on first add instead of
//    waiting 10 minutes before their first appearance, then repeat every showEverySec.
// 2. Hidden/unknown counters (counter-row with all values null and missing: 'hide', or goal-bar with value null) do NOT
//    reserve static screen space and never silently block overlapping timed elements.
// 3. Visible counters (with real counts) DO still reserve static screen space and block overlapping timed elements.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadCatalogue, scheduleEntries } from '../services/elements/index.mjs';
import { createElementScheduler } from '../services/elements/scheduler.mjs';
import { elementsJsonFn } from '../services/overlay-server/index.mjs';

const cat = loadCatalogue();

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

test('scheduler: newly added timed element (showEverySec 600) shows once right away on first tick, then repeats every 600 s', () => {
  const c = clock();
  const sch = createElementScheduler({ now: c.now });
  const cta = {
    id: 'el-cta10min', function: 'element-cta-pill', preset: 'element-cta-classic-pill', canvases: ['H', 'V'],
    placements: { H: { x: 0.6, y: 0.1, anchor: 'tc' }, V: { x: 0.5, y: 0.16, anchor: 'tc' } },
  };
  const fn = elementsJsonFn(
    { catalogue: cat, instances: () => ({ version: 1, elements: [cta] }), handles: () => ({}) },
    { isOn: () => true },
    { json: () => ({ on: false }) },
    sch,
    null,
    c.now,
  );
  assert.equal(fn('h').elements[0].visible, true, 'shows immediately on first poll');
  assert.equal(fn('v').elements[0].visible, true, 'H and V agree');
  c.advance(8001);
  assert.equal(fn('h').elements[0].visible, false, 'hides after 8 s showForSec');
  c.advance(591_998);
  assert.equal(fn('h').elements[0].visible, false, 'waits full 600 s cycle before second show');
  c.advance(2);
  assert.equal(fn('h').elements[0].visible, true, 'shows again at 600 s');
});

test('scheduler: hidden counter-row (all values null, missing hide) does NOT block overlapping timed element', () => {
  const c = clock();
  const counter = {
    id: 'el-cnt00001', function: 'element-counter-row', preset: 'element-counter-bold-outline', canvases: ['H'],
    placements: { H: { x: 0.5, y: 0.01, anchor: 'tc' } },
  };
  const ctaOver = {
    id: 'el-cta00002', function: 'element-cta-pill', preset: 'element-cta-classic-pill', canvases: ['H'],
    placements: { H: { x: 0.5, y: 0.01, anchor: 'tc' } },
    overrides: { showEverySec: 60, showForSec: 8 },
  };
  const entriesHidden = scheduleEntries({ catalogue: cat, instances: { version: 1, elements: [counter, ctaOver] }, counters: { on: false } });
  assert.equal(entriesHidden.find((e) => e.id === 'el-cnt00001').hidden, true);
  const sch1 = createElementScheduler({ now: c.now });
  const shown1 = sch1.tick(entriesHidden);
  assert.equal(shown1.get('el-cta00002'), true, 'hidden counter does not block overlapping CTA');
  assert.equal(sch1.stats().statics, 0);

  // When a real count arrives, the counter IS visible and blocks the overlapping CTA!
  const entriesVisible = scheduleEntries({
    catalogue: cat,
    instances: { version: 1, elements: [counter, ctaOver] },
    counters: { on: true, counters: { twitch: { followers: 339 } } },
  });
  assert.equal(entriesVisible.find((e) => e.id === 'el-cnt00001').hidden, undefined);
  const sch2 = createElementScheduler({ now: c.now });
  const shown2 = sch2.tick(entriesVisible);
  assert.equal(shown2.get('el-cta00002'), false, 'visible counter blocks overlapping CTA');
  assert.equal(sch2.stats().statics, 1);
  assert.ok(sch2.stats().byReason['static-element'] >= 1);
});
