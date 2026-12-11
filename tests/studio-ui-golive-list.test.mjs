// SPDX-License-Identifier: GPL-3.0-or-later
// D520: the control page's Start stream opens the Go live list first (the same switches as the studio, through
// POST /ui/api/outputs/toggle); nothing starts before its Go live button. ui/js/app.js runs in a vm with a stub DOM and
// a stub Api. Nothing goes live.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const SRC = readFileSync(new URL('../ui/js/app.js', import.meta.url), 'utf8');
const tick = () => new Promise((r) => setTimeout(r, 0));
async function settle(n = 30) { for (let i = 0; i < n; i++) await tick(); }

function harness({ live = false, rows = null, platformsFail = false } = {}) {
  const els = new Map();
  const mk = (id) => {
    const h = {};
    return {
      id, hidden: id === 'confirm' || id === 'golive', value: '', textContent: '', className: '', disabled: false, title: '', style: {}, children: [], checked: false, type: '',
      addEventListener(t, f) { (h[t] ??= []).push(f); }, fire(t) { (h[t] ?? []).forEach((f) => f({ preventDefault() {}, target: this })); },
      appendChild(c) { this.children.push(c); }, removeChild(c) { this.children = this.children.filter((x) => x !== c); }, setAttribute() {}, querySelectorAll: () => [], focus() {},
      checkValidity: () => true, classList: { add() {}, remove() {}, toggle() {} },
      get firstChild() { return this.children[0] ?? null; },
    };
  };
  const made = [];
  const document = {
    hidden: false,
    getElementById: (id) => { if (!els.has(id)) els.set(id, mk(id)); return els.get(id); },
    addEventListener() {},
    createElement: (tag) => { const e = mk(tag); made.push(e); return e; },
    createTextNode: (t) => ({ textContent: String(t) }),
  };
  const Dom = { el: (tag, attrs = {}, kids = []) => ({ ...mk(tag), ...attrs, children: kids }), clear: (e) => { e.children = []; }, setText: (e, t) => { e.textContent = String(t); } };
  const calls = [];
  const state = { rows: rows ?? [
    { id: 'youtube-h', name: 'YouTube', on: true, connect: { ok: true, reason: '' } },
    { id: 'kick', name: 'Kick', on: true, connect: { ok: true, reason: '' } },
    { id: 'facebook', name: 'Facebook', on: false, connect: { ok: false, reason: 'Facebook is not connected.' } },
  ] };
  const Api = {
    session: async () => ({}),
    status: async () => ({ host: { live, outputsReady: { stream: true, record: true } } }),
    edits: async () => ({ edits: [] }),
    flags: async () => ({ flags: [] }),
    events: () => {},
    host: async (method, params) => { calls.push([method, params]); return { result: {} }; },
    platforms: async () => { calls.push(['platforms']); if (platformsFail) throw new Error('not-found'); return { live, rows: structuredClone(state.rows) }; },
    toggleOutput: async (id, on) => { calls.push(['toggle', id, on]); const r = state.rows.find((x) => x.id === id); if (r) r.on = on; return { ok: true }; },
  };
  const ctx = { document, Dom, Api, window: {}, setInterval: () => 0, clearInterval() {}, setTimeout, clearTimeout, console, Promise };
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx);
  const boxes = () => made.filter((e) => e.id.startsWith('golive-on-'));
  return { calls, els, boxes, el: (id) => document.getElementById(id) };
}
const starts = (h) => h.calls.filter((c) => c[0] === 'stream.start');

test('Start stream opens the list (nothing starts); a switch posts outputs/toggle; Go live starts; Cancel sends nothing', async () => {
  const h = harness();
  await settle();
  h.el('btn-stream').fire('click');
  await settle();
  assert.equal(h.el('golive').hidden, false, 'the list opened');
  assert.equal(starts(h).length, 0, 'nothing started yet');
  const latest = () => Object.fromEntries(h.boxes().slice(-3).map((b) => [b.id, b]));
  const b = latest();
  assert.equal(b['golive-on-kick'].checked, true);
  assert.equal(b['golive-on-facebook'].disabled, true, 'no connection: greyed');
  b['golive-on-kick'].checked = false;
  b['golive-on-kick'].fire('change');
  await settle();
  assert.deepEqual(JSON.parse(JSON.stringify(h.calls.filter((c) => c[0] === 'toggle'))), [['toggle', 'kick', false]]);
  assert.equal(latest()['golive-on-kick'].checked, false, 'the list reads back the saved switch');
  h.el('golive-cancel').fire('click');
  assert.equal(h.el('golive').hidden, true);
  assert.equal(starts(h).length, 0, 'Cancel starts nothing');
  h.el('btn-stream').fire('click');
  await settle();
  h.el('golive-go').fire('click');
  await settle();
  assert.equal(starts(h).length, 1, 'Go live starts');
});

test('the list cannot be read: it still opens, says so, and Go live stays usable', async () => {
  const h = harness({ platformsFail: true });
  await settle();
  h.el('btn-stream').fire('click');
  await settle();
  assert.equal(h.el('golive').hidden, false);
  assert.match(h.el('golive-text').textContent, /could not be read/);
  assert.equal(h.el('golive-go').disabled, false);
  assert.equal(starts(h).length, 0);
});
