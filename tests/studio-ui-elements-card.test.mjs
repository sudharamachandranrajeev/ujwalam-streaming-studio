// SPDX-License-Identifier: GPL-3.0-or-later
// Control page Elements card (E4, D463): shows with the `elements` flag, one Shown/Hidden box per element; a click sends
// only /ui/api/elements/enable (no scene or layer call), also while live. ui/js/app.js in a vm with a stub DOM and Api.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const SRC = readFileSync(new URL('../ui/js/app.js', import.meta.url), 'utf8');
const tick = () => new Promise((r) => setTimeout(r, 0));
async function settle(n = 30) { for (let i = 0; i < n; i++) await tick(); }

function harness({ flagOn = true, live = true } = {}) {
  const els = new Map();
  const mk = (id) => ({
    id, hidden: id === 'confirm', value: '', textContent: '', className: '', disabled: false, title: '', style: {}, children: [], handlers: {},
    addEventListener(t, h) { this.handlers[t] = h; }, appendChild(c) { this.children.push(c); }, removeChild() {}, setAttribute() {}, querySelectorAll: () => [], focus() {},
    checkValidity: () => true, classList: { add() {}, remove() {}, toggle() {} },
    get firstChild() { return this.children[0] ?? null; },
  });
  const document = { hidden: false, getElementById: (id) => { if (!els.has(id)) els.set(id, mk(id)); return els.get(id); }, addEventListener() {} };
  const Dom = { el: (tag, attrs = {}, kids = []) => Object.assign(mk(tag), attrs ?? {}, { children: kids ?? [] }), clear: (e) => { e.children = []; }, setText: (e, t) => { e.textContent = String(t); } };
  const rows = [{ id: 'el-aaaa0001', name: 'Follower row', canvases: ['H', 'V'], enabled: true }, { id: 'el-aaaa0002', canvases: ['V'], enabled: false }];
  const calls = [];
  const Api = {
    session: async () => ({}),
    status: async () => ({ host: { live } }),
    edits: async () => ({ edits: [] }),
    flags: async () => ({ flags: [{ id: 'elements', on: flagOn }] }),
    events() {},
    elements: async () => { calls.push(['elements']); return { elements: structuredClone(rows) }; },
    elementShow: async (id, on) => { calls.push(['enable', id, on]); rows.find((r) => r.id === id).enabled = on; return { ok: true }; },
    host: async (method) => { calls.push([method]); return { result: method === 'scenes.list' ? { scenes: [] } : method === 'layers.list' ? { layers: [] } : { sources: [] } }; },
  };
  const ctx = { document, Dom, Api, window: {}, setInterval: () => 0, clearInterval() {}, setTimeout, clearTimeout, console, Promise };
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx);
  const boxes = () => {
    const out = [];
    const walk = (n) => { if (n?.type === 'checkbox' && String(n.id).startsWith('element-')) out.push(n); (n?.children ?? []).forEach(walk); };
    walk(els.get('element-list'));
    return out;
  };
  return { els, calls, boxes };
}

test('Elements card: hidden while the flag is off', async () => {
  const h = harness({ flagOn: false });
  await settle();
  assert.equal(h.els.get('elements').hidden, true);
  assert.equal(h.calls.some((c) => c[0] === 'elements'), false);
});

test('Elements card: one box per element; a click while live sends only the enable call', async () => {
  const h = harness();
  await settle();
  assert.equal(h.els.get('elements').hidden, false);
  const b = h.boxes();
  assert.deepEqual(b.map((x) => x.checked), [true, false]);
  const before = h.calls.length;
  b[1].checked = true;
  b[1].handlers.change();
  assert.equal(b[1].checked, false, 'the box follows the server, not the click');
  await settle();
  const sent = h.calls.slice(before);
  assert.deepEqual(sent[0], ['enable', 'el-aaaa0002', true]);
  assert.equal(sent.some((c) => /^(scenes|layers|mixer)\./.test(c[0])), false, 'no scene or layer call');
  assert.deepEqual(h.boxes().map((x) => x.checked), [true, true]);
});
