// SPDX-License-Identifier: GPL-3.0-or-later
// Free stream points for the CODM lucky draw (D526, user 2026-12-13: free stream points only). Node stdlib only.
//
// Points are free: a viewer earns them by chatting (a welcome amount on the first counted message, then a small amount
// at most once per interval) and gets them back from correct predictions and supply drops. There is no way to buy,
// send, move or cash out points: this module has no such call, and no route writes it.
//
// Keys are '<platform>:<pseudoId>' (pseudoId: the event core's HMAC of the platform user id, never a name or a raw id).
// Nothing else about a viewer is kept: { b: balance, e: time of the last earn, s: time last seen } per key.
// The file is <dataDir>/lucky-draw/points.json (the project's data folder), written atomically (temp file + rename),
// at most once per flushMs; without a dataDir the points live in memory only (tests, previews).
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const POINTS_FILE = path.join('lucky-draw', 'points.json');
export const KEY_RE = /^(youtube|twitch|kick|facebook|local):[a-f0-9]{8,64}$/;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const okInt = (v, lo, hi) => Number.isSafeInteger(v) && v >= lo && v <= hi;

/** The key of a chat event's viewer, or null (no pseudoId, unknown platform). */
export function viewerKey(ev) {
  const p = typeof ev?.platform === 'string' ? ev.platform : '';
  const id = typeof ev?.user?.pseudoId === 'string' ? ev.user.pseudoId.toLowerCase() : '';
  const k = `${p}:${id}`;
  return KEY_RE.test(k) ? k : null;
}

/** Parsed points file -> Map of checked rows (bad rows are left out). */
export function parsePointsFile(j, max) {
  const out = new Map();
  if (!isObj(j) || j.version !== 1 || !isObj(j.viewers)) return out;
  for (const [k, r] of Object.entries(j.viewers)) {
    if (!KEY_RE.test(k) || !isObj(r) || !okInt(r.b, 0, max)) continue;
    out.set(k, { b: r.b, e: okInt(r.e, 0, Number.MAX_SAFE_INTEGER) ? r.e : 0, s: okInt(r.s, 0, Number.MAX_SAFE_INTEGER) ? r.s : 0 });
  }
  return out;
}

/**
 * opts: { dataDir?, now?, max (balance cap), maxViewers, flushMs, setTimer?, clearTimer?, log? }.
 * Returns { has, balance, earn, spend, credit, flush, stop, size, keys }.
 */
export function createPointsStore(opts = {}) {
  const now = opts.now ?? Date.now;
  const max = opts.max ?? 100_000;
  const maxViewers = opts.maxViewers ?? 5000;
  const flushMs = opts.flushMs ?? 2000;
  const setTimer = opts.setTimer ?? ((fn, ms) => { const h = setTimeout(fn, ms); h.unref?.(); return h; });
  const clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h));
  const file = typeof opts.dataDir === 'string' && opts.dataDir ? path.join(opts.dataDir, POINTS_FILE) : null;
  let rows = new Map();
  if (file) {
    try { rows = parsePointsFile(JSON.parse(readFileSync(file, 'utf8')), max); } catch { rows = new Map(); }
  }
  let dirty = false;
  let timer = null;
  let stopped = false;

  function evict() {
    if (rows.size <= maxViewers) return;
    const old = [...rows].sort((a, b) => a[1].s - b[1].s).slice(0, rows.size - maxViewers);
    for (const [k] of old) rows.delete(k);
  }
  function flush() {
    if (timer) { clearTimer(timer); timer = null; }
    if (!dirty || !file) { dirty = false; return false; }
    dirty = false;
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, `${JSON.stringify({ version: 1, viewers: Object.fromEntries(rows) })}\n`);
      renameSync(tmp, file);
      return true;
    } catch (e) { opts.log?.(`lucky-draw: points not saved (${String(e?.message ?? e).slice(0, 120)})`); return false; }
  }
  function changed() {
    dirty = true;
    if (!file || stopped || timer) return;
    timer = setTimer(() => { timer = null; flush(); }, flushMs);
  }
  const row = (k, t) => {
    let r = rows.get(k);
    if (!r) { r = { b: 0, e: 0, s: t }; rows.set(k, r); evict(); }
    r.s = t;
    return r;
  };
  const cap = (n) => Math.max(0, Math.min(max, Math.floor(n)));

  return {
    has: (k) => rows.has(k),
    balance: (k) => rows.get(k)?.b ?? 0,
    /** One chat message of a viewer: the welcome amount the first time, then perChat at most once per everyMs.
     *  Returns { added, balance, welcome }. */
    earn(k, { welcome = 0, perChat = 0, everyMs = 60_000 } = {}) {
      if (!KEY_RE.test(k)) return { added: 0, balance: 0, welcome: false };
      const t = now();
      const first = !rows.has(k);
      const r = row(k, t);
      let add = 0;
      if (first) add = welcome;
      else if (t - r.e >= everyMs) add = perChat;
      if (add > 0) { r.b = cap(r.b + add); r.e = t; changed(); }
      else if (first) { r.e = t; changed(); }
      return { added: add, balance: r.b, welcome: first && add > 0 };
    },
    /** Takes n points when the viewer has them. Returns true when taken. */
    spend(k, n) {
      const r = rows.get(k);
      if (!r || !Number.isSafeInteger(n) || n <= 0 || r.b < n) return false;
      r.b -= n; r.s = now(); changed();
      return true;
    },
    /** Gives n points back (a correct prediction, a refund, a supply drop). Returns the new balance. */
    credit(k, n) {
      if (!KEY_RE.test(k) || !Number.isSafeInteger(n) || n <= 0) return rows.get(k)?.b ?? 0;
      const r = row(k, now());
      r.b = cap(r.b + n); changed();
      return r.b;
    },
    flush,
    stop() { stopped = true; flush(); },
    size: () => rows.size,
    keys: () => [...rows.keys()],
  };
}
