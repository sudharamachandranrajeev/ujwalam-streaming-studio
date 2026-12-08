// SPDX-License-Identifier: GPL-3.0-or-later
// Track A (Elements Live Data Fixes): stdlib-only tests covering live-state sync, now-playing file bridge,
// event-list detail formatting, text-label/ticker platform accents, social ticker fallback, profileHandles discord
// fallback, editable platform/counter, Kick goal preset, and CSS platform tokens.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  NOW_PLAYING_FILE, catalogueView, createInstanceStore, elementPixelBox, elementsDoc, loadCatalogue, profileHandles,
  readNowPlaying, resolveParams, writeNowPlaying,
} from '../services/elements/index.mjs';
import { createElementEvents } from '../services/elements/events.mjs';
import { OWN_OVERLAYS_DIR } from '../services/overlay-server/index.mjs';
import { createLiveStateSync } from '../services/studio-ui/launch.mjs';
import { createMusicRoutes } from '../services/studio-ui/music-routes.mjs';
import { createElementsRoutes } from '../services/studio-ui/elements-routes.mjs';

const cat = loadCatalogue();
const PAGE_DIR = path.join(OWN_OVERLAYS_DIR, 'ujwalam-elements');
const html = readFileSync(path.join(PAGE_DIR, 'index.html'), 'utf8');
const UE = (() => {
  const ctx = { URLSearchParams };
  vm.createContext(ctx);
  vm.runInContext(readFileSync(path.join(PAGE_DIR, 'elements.js'), 'utf8'), ctx);
  return ctx.UjwElements;
})();

function fakeDom() {
  function el(tag) {
    const classes = new Set();
    const children = [];
    const attrs = {};
    const node = {
      tag, children, attrs, textContent: '', parentNode: null, offsetWidth: 0,
      style: { props: {}, setProperty(k, v) { this.props[k] = v; } },
      classList: {
        add(...xs) { for (const x of xs) classes.add(x); },
        remove(...xs) { for (const x of xs) classes.delete(x); },
        contains(x) { return classes.has(x); },
        toggle(x, on) { if (on) classes.add(x); else classes.delete(x); },
      },
      get className() { return [...classes].join(' '); },
      set className(s) { classes.clear(); for (const x of String(s).split(/\s+/).filter(Boolean)) classes.add(x); },
      get lastChild() { return children[children.length - 1] ?? null; },
      setAttribute(k, v) { attrs[k] = String(v); },
      appendChild(c) { c.parentNode = node; children.push(c); return c; },
      removeChild(c) { const i = children.indexOf(c); if (i >= 0) children.splice(i, 1); c.parentNode = null; },
      querySelectorAll(sel) {
        const cls = sel.startsWith('.') ? sel.slice(1) : sel;
        const out = [];
        const walk = (n) => { for (const c of n.children) { if (c.classList.contains(cls)) out.push(c); walk(c); } };
        walk(node);
        return out;
      },
      querySelector(sel) { return node.querySelectorAll(sel)[0] ?? null; },
    };
    return node;
  }
  return { doc: { createElement: el, createElementNS: (_ns, t) => el(t) }, el };
}

const one = (fn, preset, overrides = {}) => ({
  version: 1,
  elements: [{ id: 'el-trka0001', function: fn, preset, canvases: ['H'], placements: { H: { x: 0.5, y: 0.5, anchor: 'c' } }, overrides }],
});

test('profileHandles discord fallback, editable platform/counter, and Kick goal preset', () => {
  assert.deepEqual(profileHandles({ handles: { twitch: 'tw' }, links: { discord: 'discord.gg/fixture' } }), { twitch: 'tw', discord: 'discord.gg/fixture' });
  assert.deepEqual(profileHandles({ handles: { discord: 'direct-discord' }, links: { discord: 'discord.gg/fallback' } }), { discord: 'direct-discord' });
  assert.deepEqual(profileHandles({ links: { discord: 'https://discord.gg/url-rejected', youtube: 'ignored' } }), {});
  const view = catalogueView(cat);
  const goalFn = view.find((f) => f.id === 'element-goal-bar');
  const ctaFn = view.find((f) => f.id === 'element-cta-pill');
  assert.ok(goalFn.editable.includes('platform') && goalFn.editable.includes('counter'));
  assert.ok(ctaFn.editable.includes('platform'));
  const kickGoal = resolveParams(cat, { function: 'element-goal-bar', preset: 'element-goal-kick-thin' });
  assert.equal(kickGoal.params.platform, 'kick');
  assert.equal(kickGoal.params.counter, 'followers');
});

test('event-list detail formatting: superchat, resub, membership, redemption', () => {
  const ev = createElementEvents();
  ev.onEvent({ kind: 'alert.superchat', platform: 'youtube', amount: 5, currency: 'USD', user: { displayName: 'ViewerOne' } });
  ev.onEvent({ kind: 'alert.superchat', platform: 'youtube', amount: 500, currency: 'JPY', user: { displayName: 'ViewerTwo' } });
  ev.onEvent({ kind: 'alert.resub', platform: 'twitch', tier: '1000', months: 3, user: { displayName: 'ViewerThree' } });
  ev.onEvent({ kind: 'alert.membership', platform: 'youtube', months: 1, user: { displayName: 'ViewerFour' } });
  ev.onEvent({ kind: 'alert.redemption', platform: 'twitch', reward: 'Hydrate!', user: { displayName: 'ViewerFive' } });
  const list = elementsDoc({ catalogue: cat, instances: one('element-event-list', 'element-events-stack'), canvas: 'H', events: ev }).elements[0];
  assert.deepEqual(list.items.map((i) => [i.verb, i.detail]), [
    ['redeemed', 'Hydrate!'],
    ['became a member', '1 month'],
    ['subscribed', '3 months'],
    ['sent a tip', '\u00a5500'],
    ['sent a tip', '$5.00'],
  ]);
});

test('text-label platform accent, ticker platform items & social fallback, CSS tokens', () => {
  const handles = { twitch: 'fixture-tw', youtube: 'fixture-yt', kick: 'fixture-kick', discord: 'discord.gg/fixture' };
  const socialWithHandles = elementsDoc({ catalogue: cat, instances: one('element-ticker', 'element-ticker-social'), canvas: 'H', handles }).elements[0];
  assert.deepEqual(socialWithHandles.items, [
    { text: 'fixture-tw', platform: 'twitch' },
    { text: 'fixture-yt', platform: 'youtube' },
    { text: 'fixture-kick', platform: 'kick' },
    { text: 'discord.gg/fixture', platform: 'discord' },
  ]);
  const socialFallback = elementsDoc({ catalogue: cat, instances: one('element-ticker', 'element-ticker-social'), canvas: 'H', handles: {} }).elements[0];
  assert.equal(socialFallback.items.length, 3);
  assert.equal(socialFallback.items[0].text, 'Welcome to the stream');

  const cleanLabel = UE.cleanElement({ id: 'el-trka0001', kind: 'text-label', text: 'Latest: ViewerOne', platform: 'kick' });
  assert.equal(cleanLabel.platform, 'kick');
  const cleanTicker = UE.cleanElement({ id: 'el-trka0001', kind: 'ticker', mode: 'scroll', items: [{ text: 'fixture-tw', platform: 'twitch' }] });
  assert.equal(cleanTicker.items[0].platform, 'twitch');

  const d = fakeDom();
  const labelNode = UE.build(d.doc, cleanLabel);
  assert.ok(labelNode.classList.contains('pf-kick'));
  const tickerNode = UE.build(d.doc, cleanTicker);
  assert.ok(tickerNode.querySelectorAll('pf-twitch').length >= 1);

  for (const p of ['instagram', 'tiktok', 'x', 'twitch', 'youtube', 'kick', 'discord']) {
    assert.ok(html.includes(`--platform-${p}`), `CSS token for ${p}`);
  }
});

test('now-playing file bridge: writeNowPlaying, readNowPlaying, elementsDoc, elements.js, and musicRoutes', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'elements-np-'));
  try {
    assert.equal(readNowPlaying(dir), null);
    assert.equal(writeNowPlaying(dir, { playing: true, title: 'Lobby Chill', artist: 'Scene music' }), true);
    assert.deepEqual(readNowPlaying(dir), { title: 'Lobby Chill', artist: 'Scene music' });
    assert.ok(existsSync(path.join(dir, NOW_PLAYING_FILE)));

    const npInst = one('element-now-playing', 'element-now-playing-vinyl');
    const playingDoc = elementsDoc({ catalogue: cat, instances: npInst, canvas: 'H', nowPlaying: () => readNowPlaying(dir) });
    assert.equal(playingDoc.elements.length, 1);
    assert.equal(playingDoc.elements[0].title, 'Lobby Chill');
    assert.equal(playingDoc.elements[0].artist, 'Scene music');

    const cleanNp = UE.cleanElement(playingDoc.elements[0]);
    assert.equal(cleanNp.artist, 'Scene music');

    writeNowPlaying(dir, { playing: false });
    assert.equal(readNowPlaying(dir), null);
    const stoppedDoc = elementsDoc({ catalogue: cat, instances: npInst, canvas: 'H', nowPlaying: () => readNowPlaying(dir) });
    assert.equal(stoppedDoc.elements.length, 0);

    let hostMusic = { playing: true, mood: 'lobby' };
    const mr = createMusicRoutes({ host: { call: async () => hostMusic }, json: () => {}, dataDir: dir });
    await mr.syncNowPlaying();
    const np1 = readNowPlaying(dir);
    assert.ok(np1 && np1.title.length > 0 && np1.artist === 'Scene music');
    hostMusic = { playing: false, mood: '' };
    await mr.syncNowPlaying();
    assert.equal(readNowPlaying(dir), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('createLiveStateSync: transitions, refreshes before stale, and fails safely when event-core is offline', async () => {
  let t = 1000;
  const calls = [];
  let fail = false;
  const sync = createLiveStateSync({
    now: () => t,
    refreshMs: 5000,
    setState: async (state) => {
      calls.push(state);
      if (fail) throw new Error('event-core-offline');
    },
  });
  const offOutputs = { sinks: [{ id: 'youtube-h', kind: 'stream', state: 'idle' }] };
  const liveOutputs = { sinks: [{ id: 'youtube-h', kind: 'stream', state: 'live' }] };

  sync.observe(offOutputs);
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(calls, ['offline']);
  assert.equal(sync.state().lastState, 'offline');

  t += 2000;
  sync.observe(offOutputs);
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(calls, ['offline']);

  t += 500;
  sync.observe(liveOutputs);
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(calls, ['offline', 'live']);

  t += 5000;
  sync.observe(liveOutputs);
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(calls, ['offline', 'live', 'live']);

  fail = true;
  t += 1000;
  sync.observe(offOutputs);
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(calls, ['offline', 'live', 'live', 'offline']);
  assert.equal(sync.state().lastState, 'live');

  fail = false;
  sync.observe(offOutputs);
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(calls, ['offline', 'live', 'live', 'offline', 'offline']);
  assert.equal(sync.state().lastState, 'offline');
});

test('elements polish: tight item-aware counter boxes, auto-stagger on add, SVG icons, platform placeholder label', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ujw-el-stagger-'));
  try {
    const store = createInstanceStore({ dataDir: dir, catalogue: cat });
    const a = store.add({ function: 'element-counter-row', preset: 'element-counter-single-ring', canvases: ['H'] });
    const b = store.add({ function: 'element-counter-row', preset: 'element-counter-glass-pills', canvases: ['H'] });
    assert.ok(!a.error && !b.error);
    assert.notEqual(a.element.placements.H.y, b.element.placements.H.y, 'second added element staggers below first');
    const singleBox = elementPixelBox(a.element, 'H', undefined, cat);
    const rowBox = elementPixelBox(b.element, 'H', undefined, cat);
    assert.ok(singleBox.width < 360, `single counter box stays tight (${singleBox.width}px)`);
    assert.ok(rowBox.width > singleBox.width && rowBox.width < 900, `row counter box fits 3 items (${rowBox.width}px)`);

    // Off-air single counter with empty label uses platform name ("Twitch —") and SVG platform icon.
    const { doc } = fakeDom();
    const root = doc.createElement('div');
    const r = UE.createRenderer(root, doc, { setTimeout });
    r.apply({
      on: true,
      live: false,
      elements: [{
        id: 'el-test01', kind: 'counter-row', placement: { x: 0.5, y: 0.01, anchor: 'tc', scale: 1 },
        style: { iconStyle: 'badge', colourMode: 'platform' },
        missing: 'hide',
        items: [{ platform: 'twitch', counter: 'followers', label: '', noun: '', value: null }],
      }],
    });
    const elNode = root.children[0];
    const item = elNode.children[0].children[0];
    assert.equal(item.children[0].children[0].tag, 'svg');
    assert.equal(item.lastChild.textContent, 'Twitch \u2014');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('1.0.16: per-platform counter overrides.items, POST /ui/api/elements/clear, no dashed off-air border, QML customiser checks', async () => {
  // 1. Clean off-air placeholder look: no garish white dashed border
  assert.ok(!html.includes('border: 2px dashed'), 'index.html must not have border: 2px dashed on off-air placeholders');
  assert.ok(html.includes('.el.is-preview-placeholder .box { opacity: .75; }'), 'clean opacity-only off-air placeholder');

  // 2. items is editable on element-counter-row and validates YouTube-only, Twitch-only, Kick-only overrides.items
  const view = catalogueView(cat);
  const counterFn = view.find((f) => f.id === 'element-counter-row');
  assert.ok(counterFn.editable.includes('items'), 'element-counter-row exposes items in editable');

  const dir = mkdtempSync(path.join(tmpdir(), 'ujw-el-customiser-'));
  try {
    const hostCalls = [];
    const routes = createElementsRoutes({
      dataDir: dir,
      catalogue: cat,
      host: { call: async (m, p) => { hostCalls.push({ m, p }); return { ok: true }; } },
    });
    const post = async (route, body) => {
      let status = 0;
      let payload = null;
      await routes.handle('POST', route, body, {}, (_res, code, data) => { status = code; payload = data; });
      return { status, payload };
    };

    // Enable preview mode on H so clear syncs preview boxes
    await post('/ui/api/elements/preview-mode', { canvas: 'H', active: true });

    const yt = await post('/ui/api/elements/add', {
      function: 'element-counter-row',
      preset: 'element-counter-single-ring',
      canvases: ['H', 'V'],
      overrides: {
        items: [{ platform: 'youtube', counter: 'subscribers', label: 'YT', noun: 'Subs' }],
        missing: 'dash',
        style: { colourMode: 'platform', sizePx: 36 },
      },
    });
    assert.equal(yt.status, 200);
    assert.equal(yt.payload.element.overrides.items.length, 1);
    assert.equal(yt.payload.element.overrides.items[0].platform, 'youtube');

    const tw = await post('/ui/api/elements/add', {
      function: 'element-counter-row',
      preset: 'element-counter-single-badge',
      canvases: ['H'],
      overrides: {
        items: [{ platform: 'twitch', counter: 'followers', noun: 'Followers' }],
        missing: 'hide',
        style: { colourMode: 'theme', sizePx: 32 },
      },
    });
    assert.equal(tw.status, 200);
    assert.equal(tw.payload.element.overrides.items[0].platform, 'twitch');

    const kk = await post('/ui/api/elements/add', {
      function: 'element-counter-row',
      preset: 'element-counter-glass-pills',
      canvases: ['V'],
      overrides: {
        items: [{ platform: 'kick', counter: 'followers', label: 'Kick' }],
        missing: 'dash',
        style: { colourMode: 'mono', sizePx: 44 },
      },
    });
    assert.equal(kk.status, 200);
    assert.equal(kk.payload.element.overrides.items[0].platform, 'kick');

    // Reject empty items array (minItems: 1)
    const bad = await post('/ui/api/elements/add', {
      function: 'element-counter-row',
      preset: 'element-counter-single-ring',
      canvases: ['H'],
      overrides: { items: [] },
    });
    assert.equal(bad.status, 409);
    assert.equal(bad.payload.error, 'bad-params');

    // Verify elementsDoc resolves the customized single-platform items
    const docH = elementsDoc({
      catalogue: cat,
      instances: routes.store.read(),
      canvas: 'H',
      counters: { on: true, counters: { youtube: { subscribers: 546 }, twitch: { followers: 339 } } },
    });
    assert.equal(docH.elements.length, 2);
    assert.deepEqual(docH.elements[0].items, [{ platform: 'youtube', label: 'YT', noun: 'Subs', value: 546 }]);
    assert.deepEqual(docH.elements[1].items, [{ platform: 'twitch', label: '', noun: 'Followers', value: 339 }]);

    // POST /ui/api/elements/clear removes all elements and syncs preview boxes
    hostCalls.length = 0;
    const cleared = await post('/ui/api/elements/clear', {});
    assert.equal(cleared.status, 200);
    assert.equal(cleared.payload.ok, true);
    assert.equal(cleared.payload.removed, 3);
    assert.deepEqual(cleared.payload.emptyCanvases.sort(), ['H', 'V']);
    assert.equal(routes.store.read().elements.length, 0);
    const syncCall = hostCalls.find((c) => c.m === 'preview.setElementBoxes' && c.p.canvas === 'H');
    assert.ok(syncCall, 'clear synced active preview boxes');
    assert.deepEqual(syncCall.p.boxes, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 3. ElementsPanel.qml static checks for platform toggles, customiser fields, and Remove all button
  const qml = readFileSync(path.resolve('app', 'studio', 'qml', 'ElementsPanel.qml'), 'utf8');
  for (const token of [
    'Customise before adding',
    'elementsAddPfYoutube',
    'elementsAddPfTwitch',
    'elementsAddPfKick',
    'elementsAddLabel',
    'elementsAddNoun',
    'elementsAddColour',
    'elementsAddSize',
    'elementsAddMissing',
    'elementsRemoveAll',
    'Remove all',
    'ui/api/elements/clear',
    'On your canvases (',
  ]) {
    assert.ok(qml.includes(token), `ElementsPanel.qml contains ${token}`);
  }
});
