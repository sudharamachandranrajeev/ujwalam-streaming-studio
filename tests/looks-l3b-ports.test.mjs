// SPDX-License-Identifier: GPL-3.0-or-later
// Looks L3b (D517): the repo ports of the legacy chat storm, chat charge and alert box pages. Each page reads its look from
// /_ujwalam/looks.json at most once per play (kept 2 s) and uses it from the next play, clamps every value itself (a
// hostile address or answer never makes a flash stronger than shipped), keeps the address and shipped values when the
// server cannot be reached, and the alert graphic and viewer name stay safe (element pictures only, text only, 22 chars).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PAGES = path.join(REPO, 'services', 'overlay-server', 'pages');
const src = (dir, file) => readFileSync(path.join(PAGES, dir, file), 'utf8');

// ---------- a tiny fake browser: enough for the pages to start, draw into a no-op canvas and build alert cards ----------
class El {
  constructor(tag, doc) { this.tagName = tag; this.doc = doc; this.children = []; this.attrs = {}; this.className = ''; this.textContent = ''; this.parentNode = null; this.listeners = {};
    this.style = { setProperty: (k, v) => { this.style[k] = v; } }; }
  get classList() {
    const el = this;
    const list = () => el.className.split(/\s+/).filter(Boolean);
    return { add: (c) => { if (!list().includes(c)) el.className = [...list(), c].join(' '); }, remove: (c) => { el.className = list().filter((x) => x !== c).join(' '); },
      contains: (c) => list().includes(c), toggle: () => {} };
  }
  appendChild(c) { if (c.parentNode) c.remove(); c.parentNode = this; this.children.push(c); return c; }
  remove() { if (this.parentNode) { this.parentNode.children = this.parentNode.children.filter((x) => x !== this); this.parentNode = null; } }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  addEventListener(t, fn) { (this.listeners[t] ??= []).push(fn); }
  querySelectorAll(sel) { return sel === '.rp-alert:not(.is-leaving)' ? this.children.filter((c) => c.classList.contains('rp-alert') && !c.classList.contains('is-leaving')) : []; }
  getContext() { return new Proxy({}, { get: (o, k) => (k in o ? o[k] : () => ({ addColorStop() {} })), set: (o, k, v) => { o[k] = v; return true; } }); }
  get text() { return this.tagName === '#text' ? this.textContent : this.textContent + this.children.map((c) => c.text).join(''); }
}
function fakeWindow({ search = '', fetch = null, tokens = {} } = {}) {
  const doc = { documentElement: new El('html'), readyState: 'complete', fonts: null, ids: {} };
  doc.createElement = (t) => new El(t, doc);
  doc.createTextNode = (s) => { const n = new El('#text', doc); n.textContent = String(s); return n; };
  doc.getElementById = (id) => doc.ids[id] ?? null;
  for (const id of ['cv', 'dbg', 'column']) doc.ids[id] = new El(id === 'cv' ? 'canvas' : 'div', doc);
  let clock = 1000;
  const timers = [];
  const win = {
    document: doc, location: { search }, URLSearchParams, innerWidth: 1920, innerHeight: 1080, devicePixelRatio: 1,
    performance: { now: () => clock }, addEventListener() {}, requestAnimationFrame() {},
    getComputedStyle: () => ({ getPropertyValue: (n) => tokens[n] ?? '' }),
    setTimeout: (fn, ms) => { timers.push({ fn, at: clock + ms }); return timers.length; }, clearTimeout: (i) => { if (timers[i - 1]) timers[i - 1].fn = null; },
    setInterval: () => 0, Promise, JSON, Math, Date, Object, Array, String, Number, Boolean, isFinite, parseFloat,
    fetch,
  };
  win.window = win;
  const tick = (ms) => { clock += ms; for (const t of timers) if (t.fn && t.at <= clock) { const f = t.fn; t.fn = null; f(); } };
  return { win, doc, tick };
}
function load(file, dir, win) { const ctx = vm.createContext(win); vm.runInContext(src(dir, file), ctx); return ctx; }
const flush = () => new Promise((r) => setImmediate(r));
// a looks server: answers with `answer()` (or fails), counts the reads
function fakeFetch(answer) {
  const calls = [];
  const fn = (url) => { calls.push(url); const a = answer(); return a instanceof Error ? Promise.reject(a) : Promise.resolve({ ok: true, json: () => Promise.resolve(a) }); };
  fn.calls = calls;
  return fn;
}

describe('the pure option models', () => {
  const storm = load('storm.js', 'ujwalam-chat-storm', { URLSearchParams }).UjwStorm;
  const charge = load('charge.js', 'ujwalam-chat-charge', { URLSearchParams }).UjwCharge;
  const alerts = load('alerts.js', 'ujwalam-alert-box', { URLSearchParams }).UjwAlerts;

  test('shipped values with no address and no look match the legacy pages', () => {
    const s = storm.resolveOptions(new URLSearchParams(''), null);
    assert.deepEqual([s.cooldown, s.duration, s.opacity, s.flash, s.rim, s.width, s.claws, s.confetti], [250, 750, 0.95, 0.22, 0.35, 6, 4, 200]);
    assert.deepEqual([...s.bolts], [1, 3]);
    assert.deepEqual([...s.drips], [8, 14]);
    assert.equal(s.kinds.length, 8);
    const c = charge.resolveOptions(new URLSearchParams(''), null);
    assert.deepEqual([c.cooldown, c.duration, c.opacity, c.width, c.color], [900, 620, 0.7, 2.5, 'auto']);
    assert.deepEqual([...c.variants], ['edge', 'corner', 'crackle', 'surge']);
    const a = alerts.resolveOptions(new URLSearchParams(''), null);
    assert.deepEqual([a.hold, a.max, a.only.length], [7000, 3, 0]);
  });

  test('hostile values (address or looks answer) are clamped: flash and strength only calmer, rest never shorter, length never longer', () => {
    const bad = 'flash=1&opacity=5&rim=1&width=99&cooldown=0&duration=50&bolts=1-99&drips=0-999&claws=40&zombies=999&confetti=1e9&blood=0.1&party=0&color=red,evil';
    const s = storm.resolveOptions(new URLSearchParams(bad), null);
    assert.ok(s.flash <= 0.22 && s.opacity <= 0.95 && s.rim <= 0.35 && s.width <= 6, JSON.stringify(s));
    assert.equal(s.cooldown, 250);
    assert.equal(s.duration, 50, 'a shorter strike is fine');
    assert.equal(storm.resolveOptions(new URLSearchParams('duration=9000'), null).duration, 750, 'a longer strike is held to the shipped length (the guard books it)');
    assert.equal(storm.resolveOptions(new URLSearchParams('duration=400'), null).duration, 400, 'a shorter saved duration is honoured');
    assert.deepEqual([...s.bolts], [1, 3]);
    assert.ok(s.drips[1] <= 14 && s.claws <= 5 && s.zombies <= 45 && s.confetti <= 200);
    assert.ok(s.blood >= 1.6 && s.party >= 2, 'the longer effects never play faster');
    assert.deepEqual([...s.kinds], ['red']);
    const viaLook = storm.resolveOptions(new URLSearchParams(''), { page: 'storm', options: { flash: '0.9', opacity: 'NaN', cooldown: '-1' } });
    assert.equal(viaLook.flash, 0.22);
    assert.equal(viaLook.opacity, 0.95);
    assert.equal(viaLook.cooldown, 250);
    const c = charge.resolveOptions(new URLSearchParams('opacity=1&width=9&cooldown=10&duration=1&variants=nope&color=green'), null);
    assert.deepEqual([c.opacity, c.width, c.cooldown, c.duration, c.color], [0.7, 2.5, 900, 50, 'auto']);
    assert.equal(charge.resolveOptions(new URLSearchParams('duration=9000'), null).duration, 620);
    assert.deepEqual([...charge.resolveOptions(new URLSearchParams('variants=edge,nope'), null).variants], ['edge', 'crackle'], 'as legacy: an unknown name draws as crackle');
    assert.deepEqual([...c.variants], ['crackle'], 'no known variant: the calmest one');
    const a = alerts.resolveOptions(new URLSearchParams('hold=1&max=99'), null);
    assert.deepEqual([a.hold, a.max], [1, 99], 'no limits, as the legacy page');
    assert.deepEqual([alerts.resolveOptions(new URLSearchParams('hold=x&max=Infinity'), null).hold, alerts.resolveOptions(new URLSearchParams('max=Infinity'), null).max], [7000, 3]);
    assert.deepEqual([...storm.clampedKeys(new URLSearchParams('flash=1&cooldown=300&drips=0-99&freeze=-1&duration=9000'))], ['flash', 'duration', 'drips']);
    assert.deepEqual([...charge.clampedKeys(new URLSearchParams('opacity=0.5'))], []);
  });

  test('a look value replaces the address value; a calmer value is kept', () => {
    const s = storm.resolveOptions(new URLSearchParams('flash=0.2&cooldown=400'), { page: 'storm', options: { flash: '0.05', color: 'party' } });
    assert.equal(s.flash, 0.05);
    assert.equal(s.cooldown, 400);
    assert.deepEqual([...s.kinds], ['party']);
  });

  test('charge band: as shipped 220 H / 260 V; a wider band is held to the guard edge region the server sends', () => {
    const o = (b) => charge.resolveOptions(new URLSearchParams('band=' + b), null);
    assert.equal(charge.bandFor(o(0), null, false), 220);
    assert.equal(charge.bandFor(o(0), null, true), 260);
    assert.equal(charge.bandFor(o(500), null, false), 220, 'no answer: held to the shipped strip');
    assert.equal(charge.bandFor(o(500), { limits: { band: { h: 200, v: 240 } } }, true), 240);
    assert.equal(charge.bandFor(o(100), { limits: { band: { h: 200, v: 240 } } }, false), 100, 'narrower is fine');
    assert.equal(charge.bandFor(o(500), { limits: { band: { h: 'x', v: 1e9 } } }, false), 220, 'a bad limit is ignored');
  });

  test('alert graphic and name safety', () => {
    const look = (g) => ({ page: 'alerts', options: {}, graphics: g });
    assert.deepEqual({ ...alerts.graphicFor(look({ follow: { url: '/_ujwalam/element-images/pic-1.png', place: 'beside' } }), 'follow') }, { url: '/_ujwalam/element-images/pic-1.png', place: 'beside' });
    for (const url of ['http://evil.example/x.png', '/_ujwalam/element-images/../x.png', 'javascript:alert(1)', '/_ujwalam/element-images/x.svg', '//evil/x.png', '/_ujwalam/element-images/X.PNG'])
      assert.equal(alerts.graphicFor(look({ follow: { url } }), 'follow'), null, url);
    assert.equal(alerts.graphicFor(look({ gift: { url: '/_ujwalam/element-images/a.png' } }), 'gift'), null, 'only follow, sub and raid take a graphic');
    assert.equal(alerts.graphicFor(look({ sub: { url: '/_ujwalam/element-images/a.png', place: 'over' } }), 'sub').place, 'under');
    assert.equal(alerts.capName('A'.repeat(40)).length, 22);
    assert.ok(alerts.capName('A'.repeat(40)).endsWith('…'));
    assert.equal(alerts.capName('<img src=x onerror=1>'), '<img src=x onerror=1>', 'kept as text (shown with textContent), never parsed');
    assert.equal(alerts.capName('a\u0000b\u001bc'), 'abc');
    const parts = alerts.sentence('follow', { platform: 'twitch', user: 'B'.repeat(30) }, true);
    assert.equal(parts.find((p) => p && p.name).name.length, 22);
    assert.equal(alerts.sentence('follow', { platform: 'twitch', user: 'B'.repeat(30) }, false).find((p) => p && p.name).name.length, 30, 'no graphic: the legacy card, uncut');
  });
});

describe('each port reads its look at the next play (at most once per play) and keeps its defaults offline', () => {
  for (const [dir, file, page, hook] of [['ujwalam-chat-storm', 'storm.js', 'storm', 'RPStorm'], ['ujwalam-chat-charge', 'charge.js', 'charge', 'RPCharge']]) {
    test(`${page}: the look answered after play 1 is used at play 2; one read per play; 2 s cache`, async () => {
      let flash = '0.1';
      const fetch = fakeFetch(() => ({ page, options: { opacity: '0.4', cooldown: '1000', ...(page === 'storm' ? { flash } : {}) } }));
      const { win, tick } = fakeWindow({ search: '?sb=0&canvas=horizontal', fetch });
      load(file, dir, win);
      assert.equal(fetch.calls.length, 1, 'one read when the page loads');
      assert.equal(fetch.calls[0], `/_ujwalam/looks.json?page=${page}`);
      await flush();
      const st = win[hook].state;
      win[hook].fire();
      assert.equal(st.fired, 1);
      assert.equal(st.look, 'looks', 'the look read at load plays at the first play');
      assert.equal(fetch.calls.length, 1, 'no second read inside 2 s');
      tick(3500); // the play ends (the longest storm kind runs 2.25 s plus the 0.5 s guard)
      tick(2500); // the rest and the 2 s look age pass
      flash = '0.05';
      win[hook].fire();
      assert.equal(st.fired, 2);
      assert.equal(fetch.calls.length, 2, 'one read for this play (older than 2 s)');
      win[hook].fire(); // busy: dropped, and no extra read
      assert.equal(fetch.calls.length, 2);
      assert.equal(st.dropped, 1);
    });

    test(`${page}: an unreachable server keeps the address and shipped values; a bad answer is ignored`, async () => {
      const fetch = fakeFetch(() => new Error('offline'));
      const { win, tick } = fakeWindow({ search: '?sb=0&canvas=vertical', fetch });
      load(file, dir, win);
      await flush();
      win[hook].fire();
      assert.equal(win[hook].state.look, 'default');
      assert.equal(win[hook].state.w, 1080, 'vertical canvas size');
      tick(5000);
      const wrong = fakeFetch(() => ({ page: 'alerts', options: { flash: '1' } }));
      const w2 = fakeWindow({ search: '?sb=0', fetch: wrong });
      load(file, dir, w2.win);
      await flush();
      w2.win[hook].fire();
      assert.equal(w2.win[hook].state.look, 'default', 'an answer for another page is never used');
    });
  }

  test('alerts: hold, count, kinds and graphic from the look at the next alert; name as text, capped; offline keeps defaults', async () => {
    let answer = { page: 'alerts', options: { types: 'follow,raid', max: '1' }, graphics: { follow: { url: '/_ujwalam/element-images/pic-1.png', place: 'beside' } } };
    const fetch = fakeFetch(() => answer);
    const handlers = {};
    const { win, doc, tick } = fakeWindow({ search: '', fetch });
    win.RP = { on: (t, fn) => { handlers[t] = fn; } };
    load('alerts.js', 'ujwalam-alert-box', win);
    assert.equal(fetch.calls.length, 1);
    await flush();
    const column = doc.ids.column;
    handlers.sub({ platform: 'twitch', user: 'Viewer' });
    assert.equal(column.children.length, 0, 'sub is not ticked in the look');
    handlers.follow({ platform: 'twitch', user: '<b>' + 'N'.repeat(40) });
    const card = column.children[0];
    assert.match(card.className, /ujw-alert--graphic/);
    assert.match(card.className, /ujw-place-beside/);
    const img = card.children[0].children[0];
    assert.equal(img.tagName, 'img');
    assert.equal(img.src, '/_ujwalam/element-images/pic-1.png');
    // the name sits with its platform chip in one span that never breaks (D523)
    const who = card.children[1].children[0].children.find((c) => c.className === 'ujw-who');
    const strong = who.children.find((c) => c.tagName === 'strong');
    assert.equal(strong.textContent.length, 22);
    assert.ok(strong.textContent.startsWith('<b>'), 'the name is plain text');
    assert.equal(card.children[1].children[0].children.some((c) => c.tagName === 'b'), false, 'no element made from a name');
    tick(2500);
    answer = { page: 'alerts', options: { hold: '3000' }, graphics: {} };
    handlers.raid({ platform: 'twitch', user: 'R', viewers: 5 });
    assert.equal(fetch.calls.length, 2, 'one read for this alert');
    assert.ok(card.classList.contains('is-leaving'), 'max 1 at once: the older card leaves');
    await flush();
    tick(2500);
    handlers.sub({ platform: 'twitch', user: 'S' });
    const last = column.children[column.children.length - 1];
    assert.equal(last.attrs['data-type'], 'sub', 'the new look (all kinds) shows from the next alert');
    assert.doesNotMatch(last.className, /graphic/);
    // offline: the shipped values
    const off = fakeWindow({ fetch: fakeFetch(() => new Error('down')) });
    const h2 = {};
    off.win.RP = { on: (t, fn) => { h2[t] = fn; } };
    load('alerts.js', 'ujwalam-alert-box', off.win);
    await flush();
    for (const t of ['follow', 'sub', 'gift', 'raid']) h2[t]({ platform: 'twitch', user: t });
    assert.equal(off.doc.ids.column.querySelectorAll('.rp-alert:not(.is-leaving)').length, 3, 'shipped max 3');
  });
});

describe('static rules for the port pages', () => {
  for (const [dir, files] of [['ujwalam-chat-storm', ['index.html', 'storm.js']], ['ujwalam-chat-charge', ['index.html', 'charge.js']], ['ujwalam-alert-box', ['index.html', 'alerts.js']]]) {
    test(`${dir}: SPDX, no innerHTML, no CDN, no outside address, timings`, () => {
      for (const f of files) {
        const s = src(dir, f).replace(/<!--[\s\S]*?-->/g, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
        assert.match(src(dir, f), /SPDX-License-Identifier: GPL-3\.0-or-later/, f);
        assert.doesNotMatch(s, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/, f);
        assert.doesNotMatch(s, /https?:\/\/(?!127\.0\.0\.1)/, f);
      }
    });
  }
  test('alert entrance under 600 ms, exit under 400 ms', () => {
    const s = src('ujwalam-alert-box', 'index.html');
    const ms = (name) => Number(new RegExp(`animation: ${name} (\\d+)ms`).exec(s)[1]);
    assert.ok(ms('alert-in') < 600);
    assert.ok(ms('alert-out') < 400);
  });
});
