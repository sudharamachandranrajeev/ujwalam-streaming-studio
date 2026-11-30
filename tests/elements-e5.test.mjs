// SPDX-License-Identifier: GPL-3.0-or-later
// Element library E5 (D463): the rest of the catalogue. Registry and presets (>= 3 styles each), the server document for
// each new kind (goal bar, timer, ticker, now playing, lower third and full card, event list, webcam frame), hiding when
// there is nothing to show, and the page's checks on what it is sent (caps, untrusted names). Placeholder names only.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { DEFAULT_PLACEMENT, RENDERABLE, elementsDoc, loadCatalogue, resolveParams, scheduleEntries, timerText, END_SHOW_MIN } from '../services/elements/index.mjs';
import { createElementEvents } from '../services/elements/events.mjs';
import { APPROX_SIZE } from '../services/elements/scheduler.mjs';

const cat = loadCatalogue();
const E5 = ['element-goal-bar', 'element-timer', 'element-ticker', 'element-now-playing', 'element-lower-third', 'element-event-list', 'element-webcam-frame'];
const page = (() => { const ctx = { URLSearchParams }; vm.createContext(ctx); vm.runInContext(readFileSync('services/overlay-server/pages/ujwalam-elements/elements.js', 'utf8'), ctx); return ctx.UjwElements; })();
const one = (fn, preset, over = {}, canvas = 'H') => ({ version: 1, elements: [{ id: 'el-e5000001', function: fn, preset, canvases: [canvas], placements: { [canvas]: { x: 0.5, y: 0.5, anchor: 'c' } }, overrides: over }] });
const doc = (instances, extra = {}) => elementsDoc({ catalogue: cat, instances, canvas: 'H', ...extra });

test('E5 registry: every new kind is renderable, has a placement, a size and >= 3 presets that resolve', () => {
  for (const fn of E5) {
    assert.ok(RENDERABLE[fn], fn);
    assert.ok(DEFAULT_PLACEMENT[fn]?.H && DEFAULT_PLACEMENT[fn]?.V, fn);
    assert.ok(APPROX_SIZE.H[RENDERABLE[fn]] && APPROX_SIZE.V[RENDERABLE[fn]], fn);
    assert.equal(cat.functions.get(fn).status, 'in-progress');
    const presets = [...cat.presets.values()].filter((p) => p.function === fn);
    assert.ok(presets.length >= 3, `${fn}: ${presets.length} presets`);
    for (const p of presets) assert.ok(resolveParams(cat, { function: fn, preset: p.id }).params, p.id);
  }
  for (const id of ['element-latest-follower-tag', 'element-latest-supporter-glow', 'element-counter-single-ring', 'element-counter-single-plain'])
    assert.ok(resolveParams(cat, { function: cat.presets.get(id).function, preset: id }).params, id);
  assert.equal(resolveParams(cat, { function: 'element-goal-bar', preset: 'element-goal-follow-thin', overrides: { goal: 0 } }).params.goal, 1, 'clamped to the safe range');
  assert.equal(resolveParams(cat, { function: 'element-timer', preset: 'element-timer-countdown-big', overrides: { target: '25:00' } }).error, 'bad-params');
  assert.equal(resolveParams(cat, { function: 'element-ticker', preset: 'element-ticker-strip', overrides: { messages: Array(11).fill('x') } }).error, 'bad-params');
});

test('goal bar: count from the counters, goal from the user; unknown count sent as null (page hides it on air)', () => {
  const c = { on: true, counters: { twitch: { followers: 339 } } };
  const el = doc(one('element-goal-bar', 'element-goal-follow-chunky', { goal: 400 }), { counters: c }).elements[0];
  assert.deepEqual([el.value, el.goal, el.bar, el.label], [339, 400, 'chunky', 'Follower goal']);
  assert.equal(doc(one('element-goal-bar', 'element-goal-sub-thin'), { counters: c }).elements[0].value, null);
  const clean = page.cleanElement({ ...el, value: -3, goal: 400 });
  assert.equal(clean.value, null);
  assert.equal(page.cleanElement({ ...el, goal: 0 }), null);
});

test('timer: uptime only while live (from system.livestate); countdown to the local time, then the end text', () => {
  let t = Date.UTC(2026, 10, 30, 12, 0, 0);
  const ev = createElementEvents({ now: () => t });
  const up = one('element-timer', 'element-timer-uptime-chip');
  assert.equal(doc(up, { events: ev, now: () => t }).elements.length, 0, 'off air: hidden');
  assert.equal(scheduleEntries({ catalogue: cat, instances: up, events: ev, now: () => t }).length, 0);
  ev.onEvent({ kind: 'system.livestate', live: true });
  t += 3723000;
  const el = doc(up, { events: ev, now: () => t }).elements[0];
  assert.deepEqual([el.label, el.time], ['Live', '1:02:03']);
  ev.onEvent({ kind: 'system.livestate', live: false });
  assert.equal(ev.liveSince(), null);
  const d = new Date(2026, 10, 30, 19, 55, 30).getTime();
  assert.deepEqual(timerText({ mode: 'countdown', label: 'Starting in', target: '20:00', endText: 'Starting now' }, null, d), { label: 'Starting in', text: '4:30' });
  assert.deepEqual(timerText({ mode: 'countdown', target: '20:00', endText: 'Starting now' }, null, d + 5 * 60000), { label: '', text: 'Starting now' });
  assert.equal(timerText({ mode: 'countdown', target: '20:00', endText: '' }, null, d + 5 * 60000), null);
  assert.equal(timerText({ mode: 'countdown', label: '', target: '20:00', endText: 'x' }, null, d + (END_SHOW_MIN + 6) * 60000).text.split(':').length, 3, 'then the next day');
});

test('ticker: messages as items; rotate takes the shared turn (layout rotate, same index on H and V)', () => {
  const s = doc(one('element-ticker', 'element-ticker-strip')).elements[0];
  assert.equal(s.mode, 'scroll');
  assert.equal(s.items.length, 3);
  const r = doc(one('element-ticker', 'element-ticker-pill'), { schedule: { visible: () => undefined, rotateIndex: () => 2 } }).elements[0];
  assert.equal(r.style.layout, 'rotate');
  assert.equal(r.rotateIndex, 2);
  assert.equal(page.cleanElement({ ...s, items: [{ text: 'a'.repeat(200) }] }).items[0].text.length, 80);
});

test('now playing: hidden with no music source; the title shows when the source reports one', () => {
  const np = one('element-now-playing', 'element-now-playing-vinyl');
  assert.equal(doc(np).elements.length, 0);
  assert.equal(scheduleEntries({ catalogue: cat, instances: np }).length, 0);
  const el = doc(np, { nowPlaying: () => 'Fixture Song' }).elements[0];
  assert.deepEqual([el.label, el.title, el.disc], ['Now playing', 'Fixture Song', true]);
  assert.equal(doc(np, { nowPlaying: () => { throw new Error('x'); } }).elements.length, 0);
});

test('lower third and full cards (starting soon, be right back, ending)', () => {
  const lt = doc(one('element-lower-third', 'element-lower-third-split', { title: 'Host name' })).elements[0];
  assert.deepEqual([lt.title, lt.mode], ['Host name', 'strip']);
  for (const id of ['element-card-starting-theme', 'element-card-brb-minimal', 'element-card-ending-neon']) assert.equal(doc(one('element-lower-third', id)).elements[0].mode, 'card');
});

test('event list: last events newest first, placeholder names, untrusted names capped and cleaned; hidden while empty', () => {
  const ev = createElementEvents();
  const inst = one('element-event-list', 'element-events-compact');
  assert.equal(doc(inst, { events: ev }).elements.length, 0);
  ev.onEvent({ kind: 'alert.follow', platform: 'twitch', user: { displayName: 'ViewerOne' } });
  ev.onEvent({ kind: 'alert.giftsub', platform: 'kick', tier: '1000', count: 3, user: { displayName: `Viewer${String.fromCodePoint(0x202e)}Two${'x'.repeat(80)}` } });
  ev.onEvent({ kind: 'alert.superchat', platform: 'youtube', amount: 5, currency: 'USD', user: { displayName: '<img src=x>' } });
  ev.onEvent({ kind: 'alert.bits', platform: 'twitch', amount: 100, user: { displayName: 'ViewerFour' } });
  const el = doc(inst, { events: ev }).elements[0];
  assert.equal(el.items.length, 3, 'count 3 (compact)');
  assert.deepEqual(el.items.map((i) => i.verb), ['cheered', 'sent a tip', 'gifted subs']);
  assert.equal(el.items[1].user, '<img src=x>', 'kept as text; the page sets textContent');
  assert.equal([...el.items[2].user].length, 32);
  assert.ok(!el.items[2].user.includes(String.fromCodePoint(0x202e)));
  assert.equal(el.items[2].detail, 'x3');
  const clean = page.cleanElement({ ...el, items: [...el.items, ...el.items].map((i) => ({ ...i, user: i.user + 'y'.repeat(50) })) });
  assert.equal(clean.items.length, 5);
  assert.ok(clean.items.every((i) => i.user.length <= 32));
  const noPf = doc(one('element-event-list', 'element-events-fade'), { events: ev }).elements[0];
  assert.ok(noPf.items.every((i) => i.platform === null));
});

test('webcam frame and latest-viewer labels', () => {
  const w = doc(one('element-webcam-frame', 'element-webcam-glow-ring', { widthPx: 5000 })).elements;
  assert.equal(w[0].widthPx, 1920, 'clamped to the safe range');
  const f = doc(one('element-webcam-frame', 'element-webcam-brackets', { widthPx: 640, heightPx: 360 })).elements[0];
  assert.deepEqual([f.frame, f.widthPx, f.heightPx], ['brackets', 640, 360]);
  assert.equal(page.cleanElement({ ...f, widthPx: 99999 }).widthPx, 1920);
  const ev = createElementEvents();
  const lab = one('element-text-label', 'element-latest-supporter-tag');
  assert.equal(scheduleEntries({ catalogue: cat, instances: lab, events: ev }).length, 0);
  ev.onEvent({ kind: 'alert.sub', platform: 'twitch', tier: '1000', user: { displayName: 'ViewerTwo' } });
  assert.equal(doc(lab, { events: ev }).elements[0].text, 'Latest supporter: ViewerTwo');
});

test('review: the page drops hidden characters again and fits label text plus a viewer name', () => {
  const el = page.cleanElement({ id: 'el-e5000002', kind: 'text-label', text: `Latest: View${String.fromCodePoint(0x202e)}er ${'y'.repeat(150)}` });
  assert.ok(!el.text.includes(String.fromCodePoint(0x202e)));
  assert.equal(el.text.length, 160);
});