// SPDX-License-Identifier: GPL-3.0-or-later
// Element events and on-event shows (E3 triggers, E5 labels, D463): viewer-name cleaning and caps, latest follower /
// supporter, on-event elements through the scheduler and the element budget. Placeholder names only. No window, no process.
import test from 'node:test';
import assert from 'node:assert/strict';
import { NAME_MAX, cleanName, createElementEvents } from '../services/elements/events.mjs';
import { MAX_PENDING, TRIGGER_TTL_MS, createElementScheduler } from '../services/elements/scheduler.mjs';
import { elementsDoc, loadCatalogue, scheduleEntries } from '../services/elements/index.mjs';
import { createEffectGuards, createOverlayServer, loadGuardConfig, readLiveState } from '../services/overlay-server/index.mjs';

const cat = loadCatalogue();
const follow = (name, platform = 'twitch') => ({ kind: 'alert.follow', platform, user: { displayName: name } });
const place = { H: { x: 0.5, y: 0.5, anchor: 'c' }, V: { x: 0.5, y: 0.5, anchor: 'c' } };
const sticker = (id, over = {}) => ({ id, function: 'element-sticker', preset: 'element-sticker-confetti-burst', canvases: ['H', 'V'], placements: place, overrides: { showOn: 'follow', ...over } });

test('cleanName: control, zero-width and direction-override characters dropped, cut to NAME_MAX', () => {
  const evil = `View${String.fromCodePoint(0x202e)}er${String.fromCodePoint(0x200b)}One\n<b>`;
  assert.equal(cleanName(evil), 'ViewerOne <b>'); // markup stays text; the page draws it with textContent
  assert.equal([...cleanName('x'.repeat(200))].length, NAME_MAX);
  assert.equal(cleanName(null), '');
});

test('events: latest follower / supporter, newest-first list, unknown kinds and empty names ignored', () => {
  let t = 0;
  const ev = createElementEvents({ now: () => (t += 1000) });
  assert.equal(ev.onEvent(follow('ViewerOne')), 'follow');
  assert.equal(ev.onEvent({ kind: 'alert.giftsub', platform: 'kick', tier: '1000', count: 5, user: { displayName: 'ViewerTwo' } }), 'support');
  assert.equal(ev.onEvent({ kind: 'alert.raid', platform: 'twitch', viewers: 12, user: { displayName: 'ViewerThree' } }), null);
  assert.equal(ev.onEvent({ kind: 'chat.message', user: { displayName: 'x' } }), null);
  assert.equal(ev.onEvent(follow('   ')), null);
  assert.deepEqual(ev.latest('follow'), { user: 'ViewerOne', platform: 'twitch' });
  assert.equal(ev.latest('support').user, 'ViewerTwo');
  const r = ev.recent(5);
  assert.deepEqual(r.map((x) => x.kind), ['raid', 'gift', 'follow']);
  assert.equal(r[1].detail, 'x5');
});

test('on-event sticker: hidden until a follow, shows showForSec, extra events wait (max MAX_PENDING, TTL)', () => {
  let t = 0;
  const sch = createElementScheduler({ now: () => t });
  const instances = { version: 1, elements: [sticker('el-trig0001', { showForSec: 5 })] };
  const entries = scheduleEntries({ catalogue: cat, instances });
  assert.equal(entries[0].showOn, 'follow');
  assert.equal(entries[0].timed, false);
  sch.tick(entries);
  assert.equal(sch.visible('el-trig0001'), false);
  t = 60000; sch.tick(entries);
  assert.equal(sch.visible('el-trig0001'), false, 'no event, no show (even after a long time)');
  for (let i = 0; i < MAX_PENDING + 2; i++) sch.trigger('follow');
  assert.equal(sch.trigger('support'), 0);
  sch.tick(entries);
  assert.equal(sch.visible('el-trig0001'), true);
  const doc = elementsDoc({ catalogue: cat, instances, canvas: 'H', schedule: sch });
  assert.equal(doc.elements[0].visible, true);
  for (let k = 0; k < 40; k++) { t += 1000; sch.tick(entries); }
  assert.equal(sch.stats().shown, MAX_PENDING, 'queued events capped');
  t += TRIGGER_TTL_MS; sch.tick(entries);
  assert.equal(sch.visible('el-trig0001'), false);
  sch.trigger('follow'); t += TRIGGER_TTL_MS + 1; sch.tick(entries);
  assert.equal(sch.visible('el-trig0001'), false, 'a show that waited past the TTL is dropped');
});

test('on-event shows go through the element budget and regions (never stack)', () => {
  let t = 0;
  const guards = createEffectGuards({ config: loadGuardConfig('data/effects/guards.json'), now: () => t, elementBudget: { maxPerMinute: 2 } });
  const sch = createElementScheduler({ now: () => t, guards });
  const instances = { version: 1, elements: [sticker('el-trig0001', { showForSec: 3 }), sticker('el-trig0002', { showForSec: 3 })] };
  const entries = scheduleEntries({ catalogue: cat, instances });
  sch.tick(entries);
  sch.trigger('follow');
  sch.tick(entries);
  const both = ['el-trig0001', 'el-trig0002'].filter((id) => sch.visible(id));
  assert.equal(both.length, 1, 'same region: one at a time');
  t += 4500; sch.tick(entries);
  assert.equal(['el-trig0001', 'el-trig0002'].filter((id) => sch.visible(id)).length, 1, 'the other one follows');
  t += 4500; sch.tick(entries);
  sch.trigger('follow'); t += 100; sch.tick(entries);
  assert.ok(sch.stats().byReason['element-budget'] >= 1, 'budget of 2 per minute reached');
});

test('latest-follower label: hidden until someone follows, then shows the cleaned name', () => {
  const ev = createElementEvents();
  const lab = { id: 'el-late0001', function: 'element-text-label', preset: 'element-label-glow', canvases: ['H'], placements: { H: { x: 0, y: 0 } }, overrides: { source: 'latest-follower', text: 'Latest: {user}' } };
  const instances = { version: 1, elements: [lab] };
  assert.equal(elementsDoc({ catalogue: cat, instances, canvas: 'H', events: ev }).elements.length, 0);
  ev.onEvent(follow(`Viewer${String.fromCodePoint(0x202e)}One`, 'youtube'));
  const el = elementsDoc({ catalogue: cat, instances, canvas: 'H', events: ev }).elements[0];
  assert.equal(el.text, 'Latest: ViewerOne');
  assert.equal(el.platform, 'youtube');
});

test('review: an event before its element slot exists still gives one show (within the TTL)', () => {
  let t = 0;
  const sch = createElementScheduler({ now: () => t });
  const instances = { version: 1, elements: [sticker('el-trig0009', { showForSec: 4 })] };
  const entries = scheduleEntries({ catalogue: cat, instances });
  assert.equal(sch.trigger('follow'), 0, 'no slot yet (no poll)');
  t = 1000; sch.tick(entries);
  assert.equal(sch.visible('el-trig0009'), true);
  const late = createElementScheduler({ now: () => t });
  late.trigger('follow'); t += TRIGGER_TTL_MS + 1; late.tick(entries);
  assert.equal(late.visible('el-trig0009'), false, 'too old: dropped');
});

test('review: uptime from the event time and from a start seed (overlay restart mid-stream)', () => {
  const ev = createElementEvents({ now: () => Date.parse('2026-11-30T20:10:00.000Z') });
  ev.onEvent({ kind: 'system.livestate', live: true, receivedAt: '2026-11-30T20:00:00.000Z' });
  assert.equal(ev.liveSince(), Date.parse('2026-11-30T20:00:00.000Z'));
  const fut = createElementEvents({ now: () => 5000 });
  fut.onEvent({ kind: 'system.livestate', live: true, receivedAt: '2099-01-01T00:00:00.000Z' });
  assert.equal(fut.liveSince(), 5000, 'never in the future');
  assert.equal(createElementEvents({ liveSince: 1234 }).liveSince(), 1234);
});

test('review: now-playing title cleaned and capped at 80', () => {
  const np = { version: 1, elements: [{ id: 'el-np000001', function: 'element-now-playing', preset: 'element-now-playing-bar', canvases: ['H'], placements: { H: { x: 0, y: 0 } } }] };
  const el = elementsDoc({ catalogue: cat, instances: np, canvas: 'H', nowPlaying: () => `So${String.fromCodePoint(0x202e)}ng ${'x'.repeat(200)}` }).elements[0];
  assert.ok(!el.title.includes(String.fromCodePoint(0x202e)));
  assert.equal([...el.title].length, 80);
  assert.equal(cleanName('a'.repeat(100), 80).length, 80);
});
test('review: live state at overlay start comes from core.status (read only); unknown or no answer gives no uptime', async () => {
  const calls = [];
  const fake = (state, ok = true) => async (url, init) => { calls.push([url, init.method, JSON.parse(init.body).method, init.headers.Authorization]); return { ok, json: async () => ({ result: { live: { liveState: state } } }) }; };
  const token = 'a'.repeat(64);
  assert.equal(await readLiveState({ url: 'http://127.0.0.1:9/events', token, fetchFn: fake('live') }), 'live');
  assert.deepEqual(calls[0], ['http://127.0.0.1:9/rpc', 'POST', 'core.status', `Bearer ${token}`]);
  assert.equal(await readLiveState({ url: 'http://127.0.0.1:9/events', token, fetchFn: fake('live', false) }), null);
  assert.equal(await readLiveState({ url: 'http://127.0.0.1:9/events', token, fetchFn: async () => { throw new Error('down'); } }), null);
  assert.equal(await readLiveState({ url: 'http://example.com/events', token, fetchFn: fake('live') }), null, 'only 127.0.0.1');
  const s = createOverlayServer({ root: '.', liveSince: () => 4242 });
  assert.equal(s.elementEvents.liveSince(), 4242);
  assert.equal(createOverlayServer({ root: '.' }).elementEvents.liveSince(), null);
});