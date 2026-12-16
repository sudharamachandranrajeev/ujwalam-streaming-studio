// SPDX-License-Identifier: GPL-3.0-or-later
// Routine check 2026-12-13 (D527): the theme CSS path.
//   - services/overlay-server/overlay-themes.mjs liveThemes() is cached by folder + every file's size and change time:
//     the same answer while nothing changed, a fresh one when a theme file is added or edited.
//   - services/overlay-server/relay/theme-follow.js (run in a vm with a fake page): a theme id no loaded sheet knows
//     re-links overlay-themes.css once with a cache-buster; a known id does not; the poll is 2 s shown, 5 s hidden,
//     and showing the page again polls at once.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { dirSignature, liveThemes, loadOverlayThemes } from '../services/overlay-server/overlay-themes.mjs';

const PACKS = new URL('../data/overlay-themes/', import.meta.url);

describe('liveThemes cache', () => {
  test('same files: same list and CSS; an edited or added file: read again', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ujw-live-themes-'));
    const ui = mkdtempSync(path.join(tmpdir(), 'ujw-ui-themes-'));
    try {
      const first = loadOverlayThemes(fileURLToPath(PACKS)).themes[0];
      assert.ok(first, 'a committed theme pack to copy');
      writeFileSync(path.join(dir, `${first.id}.json`), JSON.stringify(first));
      const a = liveThemes({ packDir: dir, uiDir: ui });
      const b = liveThemes({ packDir: dir, uiDir: ui });
      assert.deepEqual(b, a);
      assert.equal(b.css, a.css);
      b.list[0].name = 'changed by a caller';
      assert.notEqual(liveThemes({ packDir: dir, uiDir: ui }).list[0].name, 'changed by a caller', 'callers get copies');
      const sig = dirSignature(dir);
      const t2 = { ...first, id: 'zz-added-pack', name: 'Added Pack' };
      delete t2.flag;
      writeFileSync(path.join(dir, 'zz-added-pack.json'), JSON.stringify(t2));
      assert.notEqual(dirSignature(dir), sig);
      const c = liveThemes({ packDir: dir, uiDir: ui });
      assert.ok(c.list.some((t) => t.id === 'zz-added-pack'), 'the new file is in the list');
      assert.ok(c.css.includes('[data-theme="zz-added-pack"]'), 'and in the CSS');
      writeFileSync(path.join(dir, 'zz-added-pack.json'), JSON.stringify({ ...t2, name: 'Renamed Pack' }));
      const later = new Date(Date.now() + 5000);
      utimesSync(path.join(dir, 'zz-added-pack.json'), later, later);
      assert.equal(liveThemes({ packDir: dir, uiDir: ui }).list.find((t) => t.id === 'zz-added-pack').name, 'Renamed Pack');
      assert.equal(dirSignature(path.join(dir, 'missing')), '');
    } finally { rmSync(dir, { recursive: true, force: true }); rmSync(ui, { recursive: true, force: true }); }
  });
});

const FOLLOW = readFileSync(new URL('../services/overlay-server/relay/theme-follow.js', import.meta.url), 'utf8');

function page({ search = '', rules = ['[data-theme="known-pack"]'], hidden = false } = {}) {
  const attrs = {};
  const timers = [];
  const listeners = {};
  const replies = [];
  let fetches = 0;
  const themeSheet = { cssRules: rules.map((s) => ({ selectorText: s })) };
  const link = (href, sheet) => {
    const l = { rel: 'stylesheet', href, sheet, onload: null, getAttribute: (k) => (k === 'href' ? l.href : null), parentNode: null };
    return l;
  };
  const links = [link('../../brand/tokens.css', { cssRules: [] }), link('/_ujwalam/overlay-themes.css', themeSheet)];
  const head = {
    insertBefore(n, ref) { n.parentNode = head; links.splice(ref ? links.indexOf(ref) : links.length, 0, n); },
    removeChild(n) { links.splice(links.indexOf(n), 1); n.parentNode = null; },
  };
  links.forEach((l) => { l.parentNode = head; });
  const doc = {
    hidden,
    documentElement: { setAttribute: (k, v) => { attrs[k] = v; }, removeAttribute: (k) => { delete attrs[k]; } },
    get styleSheets() { return links.map((l) => l.sheet).filter(Boolean); },
    querySelectorAll: () => links.slice(),
    createElement: () => link('', null),
    addEventListener: (k, fn) => { listeners[k] = fn; },
  };
  const ctx = vm.createContext({
    document: doc, location: { search }, URLSearchParams, encodeURIComponent, String, Date,
    setTimeout: (fn, ms) => { const h = { fn, ms }; timers.push(h); return h; },
    clearTimeout: (h) => { const i = timers.indexOf(h); if (i >= 0) timers.splice(i, 1); },
    fetch: () => { fetches += 1; const j = replies.shift() ?? null; return Promise.resolve({ ok: true, json: () => j }); },
  });
  return {
    attrs, timers, links, doc, listeners, replies,
    fetches: () => fetches,
    start: () => vm.runInContext(FOLLOW, ctx),
    flush: () => new Promise((r) => setImmediate(r)),
    fire: async () => { const h = timers.shift(); h.fn(); await new Promise((r) => setImmediate(r)); },
  };
}

describe('theme-follow.js', () => {
  test('a known theme id: no re-link; an unknown one: one re-link with a cache-buster, the old sheet kept until load', async () => {
    const p = page();
    p.replies.push({ theme: 'known-pack', rev: 1 });
    p.start();
    await p.flush();
    assert.equal(p.attrs['data-theme'], 'known-pack');
    assert.equal(p.links.length, 2, 'no re-link for a known id');
    p.replies.push({ theme: 'new-pack', rev: 2 });
    await p.fire();
    assert.equal(p.attrs['data-theme'], 'new-pack');
    assert.equal(p.links.length, 3, 'the new sheet is added');
    const added = p.links[2];
    assert.match(added.href, /^\/_ujwalam\/overlay-themes\.css\?v=2-\d+$/);
    added.onload();
    assert.equal(p.links.length, 2, 'the old sheet goes once the new one loaded');
    added.sheet = { cssRules: [] }; // the server still has no such block (a brand theme): never fetched again
    p.replies.push({ theme: 'new-pack', rev: 2 });
    await p.fire();
    p.replies.push({ theme: 'new-pack', rev: 2 });
    await p.fire();
    assert.equal(p.links.length, 2, 'once per id');
  });
  test('2 s while shown, 5 s while hidden, at once when shown again; ?theme= keeps its own and never polls', async () => {
    const p = page();
    p.start();
    await p.flush();
    assert.equal(p.timers[0].ms, 2000);
    p.doc.hidden = true;
    await p.fire();
    assert.equal(p.timers[0].ms, 5000);
    const before = p.fetches();
    p.doc.hidden = false;
    p.listeners.visibilitychange();
    assert.equal(p.fetches(), before + 1, 'shown again: polled at once');
    await p.flush();
    assert.equal(p.timers.length, 1, 'one timer, never two');
    const f = page({ search: '?theme=fixed-one' });
    f.start();
    assert.equal(f.attrs['data-theme'], 'fixed-one');
    assert.equal(f.fetches(), 0);
  });
});
