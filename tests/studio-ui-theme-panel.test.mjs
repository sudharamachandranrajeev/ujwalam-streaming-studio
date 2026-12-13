// SPDX-License-Identifier: GPL-3.0-or-later
// D523 TP4: the control page's Stream theme panel lists the themes from GET /ui/api/theme, and the pick, Keep this theme
// and Shuffle now post on the click (no question, D332) and show what the server sends back. ui/js/app.js runs in a vm
// with a stub DOM and a stub Api. Nothing goes live.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const SRC = readFileSync(new URL('../ui/js/app.js', import.meta.url), 'utf8');
const tick = () => new Promise((r) => setTimeout(r, 0));
async function settle(n = 30) { for (let i = 0; i < n; i++) await tick(); }

const THEMES = [
  { id: 'solar-obsidian', name: 'Solar Obsidian', dark: true, kind: 'pack', suited: true },
  { id: 'bloodmoon', name: 'Blood Moon (brand)', dark: true, kind: 'brand', suited: false },
  { id: 'daylight-blue', name: 'Daylight Blue', dark: false, kind: 'colour', suited: false },
];

function harness() {
  const els = new Map();
  const mk = (id) => {
    const h = {};
    return {
      id, hidden: false, value: '', textContent: '', className: '', disabled: false, title: '', style: {}, children: [], checked: false, type: '',
      addEventListener(t, f) { (h[t] ??= []).push(f); }, fire(t) { (h[t] ?? []).forEach((f) => f({ preventDefault() {}, target: this })); },
      appendChild(c) { this.children.push(c); }, removeChild(c) { this.children = this.children.filter((x) => x !== c); }, setAttribute() {}, querySelectorAll: () => [], focus() {},
      checkValidity: () => true, classList: { add() {}, remove() {}, toggle() {} },
      get firstChild() { return this.children[0] ?? null; },
    };
  };
  const document = {
    hidden: false,
    getElementById: (id) => { if (!els.has(id)) els.set(id, mk(id)); return els.get(id); },
    addEventListener() {},
    createElement: (tag) => mk(tag),
    createTextNode: (t) => ({ textContent: String(t) }),
  };
  const Dom = { el: (tag, attrs = {}, kids = []) => ({ ...mk(tag), ...attrs, children: kids }), clear: (e) => { e.children = []; }, setText: (e, t) => { e.textContent = String(t); } };
  const calls = [];
  const st = { on: true, current: 'bloodmoon', source: 'auto', locked: false };
  const view = () => ({ ...st, themes: structuredClone(THEMES) });
  const Api = {
    session: async () => ({}),
    status: async () => ({ host: {} }),
    edits: async () => ({ edits: [] }),
    flags: async () => ({ flags: [] }),
    events: () => {},
    host: async () => ({ result: {} }),
    theme: async () => { calls.push(['get']); return view(); },
    themeSet: async (id) => { calls.push(['set', id]); st.current = id; st.source = 'manual'; return { ok: true, theme: view() }; },
    themeLock: async (on) => { calls.push(['lock', on]); st.locked = on; return { ok: true, theme: view() }; },
    themeShuffle: async () => { calls.push(['shuffle']); st.current = 'solar-obsidian'; st.source = 'manual'; return { ok: true, theme: view() }; },
  };
  const ctx = { document, Dom, Api, window: {}, setInterval: () => 0, clearInterval() {}, setTimeout, clearTimeout, console, Promise };
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx);
  return { calls, el: (id) => document.getElementById(id) };
}

test('the panel lists every theme with its kind, shows the current one and acts on each click', async () => {
  const h = harness();
  await settle();
  const pick = h.el('theme-pick');
  assert.deepEqual(pick.children.map((o) => o.value), ['', 'solar-obsidian', 'bloodmoon', 'daylight-blue']);
  assert.equal(pick.children[1].textContent, 'Solar Obsidian (theme pack, suits your game)');
  assert.equal(pick.children[3].textContent, 'Daylight Blue (colours, light)');
  assert.equal(pick.value, 'bloodmoon');
  assert.match(h.el('theme-note').textContent, /^Now: Blood Moon \(brand\), picked automatically\. Automatic changes are on\.$/);

  pick.value = 'daylight-blue';
  pick.fire('change');
  await settle();
  assert.match(h.el('theme-note').textContent, /^Now: Daylight Blue, your pick\./);

  pick.value = '';
  pick.fire('change');
  await settle();
  assert.match(h.el('theme-note').textContent, /^Now: each overlay's own look\./);

  h.el('theme-lock').checked = true;
  h.el('theme-lock').fire('change');
  await settle();
  assert.equal(h.el('theme-lock').checked, true, 'reads back the saved lock');

  h.el('btn-theme-shuffle').fire('click');
  await settle();
  assert.equal(pick.value, 'solar-obsidian');
  assert.deepEqual(JSON.parse(JSON.stringify(h.calls.filter((c) => c[0] !== 'get'))),
    [['set', 'daylight-blue'], ['set', null], ['lock', true], ['shuffle']], 'one post per click, nothing else');
});
