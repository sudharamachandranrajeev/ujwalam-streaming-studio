// SPDX-License-Identifier: GPL-3.0-or-later
// Element events (E3 triggers, E5 labels and event list, D463): the overlay server feeds event-core alert.* events in;
// elements read the latest follower / supporter and the last few events. Viewer names are untrusted chat-side text: they
// are cut to NAME_MAX characters, control and bidi-override characters are dropped, and the page draws them as text only
// (safe DOM). Nothing here is written to disk. Node stdlib only.

export const NAME_MAX = 32;
export const MAX_EVENTS = 20;
export const TRIGGERS = Object.freeze(['follow', 'support']);

// event-core kind -> [list kind, trigger]
const KINDS = Object.freeze({
  'alert.follow': ['follow', 'follow'],
  'alert.sub': ['sub', 'support'],
  'alert.resub': ['sub', 'support'],
  'alert.giftsub': ['gift', 'support'],
  'alert.membership': ['member', 'support'],
  'alert.superchat': ['tip', 'support'],
  'alert.bits': ['bits', 'support'],
  'alert.raid': ['raid', null],
  'alert.redemption': ['redeem', null],
});
const CURRENCY_SYM = Object.freeze({ USD: '$', EUR: '\u20ac', GBP: '\u00a3', INR: '\u20b9', JPY: '\u00a5', CAD: 'CA$', AUD: 'A$' });
function formatSuperchat(amount, currency) {
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) return '';
  const amt = Math.min(amount, 1e9);
  const cur = typeof currency === 'string' && /^[A-Z]{3}$/.test(currency) ? currency : '';
  const sym = CURRENCY_SYM[cur];
  const numStr = cur === 'JPY' ? String(Math.round(amt)) : amt.toFixed(2);
  return sym ? `${sym}${numStr}` : (cur ? `${cur} ${numStr}` : numStr);
}
const PLATFORMS = new Set(['twitch', 'youtube', 'kick']);
// control characters, zero-width and direction marks or overrides, byte-order mark
const HIDDEN = (c) => c < 0x20 || (c >= 0x7f && c <= 0x9f) || (c >= 0x200b && c <= 0x200f) || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069) || c === 0xfeff;

/** A viewer name made safe to show: text only, no control or direction-override characters, at most NAME_MAX. */
export function cleanName(v, max = NAME_MAX) {
  const s = [...String(v ?? '').replace(/\s+/g, ' ')].filter((c) => !HIDDEN(c.codePointAt(0))).join('').replace(/\s+/g, ' ').trim();
  return [...s].slice(0, max).join('');
}

/** createElementEvents({ now?, liveSince? }) -> { onEvent(ev) -> trigger | null, latest(trigger), recent(n), liveSince(), clear() }
 *  system.livestate events set liveSince (the stream uptime clock): the time live started, or null off air. */
export function createElementEvents({ now = Date.now, liveSince: seed = null } = {}) {
  let list = []; // newest first: { kind, platform, user, at, detail? }
  const latest = { follow: null, support: null };
  // seed: when live started, if the stream was already live when this process started (overlay restart mid-stream)
  let liveSince = Number.isFinite(seed) ? seed : null;
  function onEvent(ev) {
    if (ev?.kind === 'system.livestate') {
      // the event's own wall time (receivedAt), not when it reached us; never in the future
      const at = Date.parse(ev.receivedAt ?? '');
      if (ev.live === true) liveSince ??= Number.isFinite(at) ? Math.min(at, now()) : now();
      else if (ev.live === false) liveSince = null;
      return null;
    }
    const k = KINDS[ev?.kind];
    if (!k) return null;
    const user = cleanName(ev.user?.displayName);
    if (!user) return null;
    const platform = PLATFORMS.has(ev.platform) ? ev.platform : null;
    const row = { kind: k[0], platform, user, at: now() };
    if (ev.kind === 'alert.giftsub' && Number.isInteger(ev.count)) row.detail = `x${Math.min(ev.count, 9999)}`;
    if (ev.kind === 'alert.bits' && Number.isInteger(ev.amount)) row.detail = `${Math.min(ev.amount, 9999999)} bits`;
    if (ev.kind === 'alert.raid' && Number.isInteger(ev.viewers)) row.detail = `${Math.min(ev.viewers, 9999999)}`;
    if (ev.kind === 'alert.superchat') { const d = formatSuperchat(ev.amount, ev.currency); if (d) row.detail = d; }
    if ((ev.kind === 'alert.resub' || ev.kind === 'alert.membership') && Number.isInteger(ev.months) && ev.months >= 1) {
      const m = Math.min(ev.months, 1200);
      row.detail = m === 1 ? '1 month' : `${m} months`;
    }
    if (ev.kind === 'alert.redemption' && typeof ev.reward === 'string') {
      const rw = cleanName(ev.reward, 24);
      if (rw) row.detail = rw;
    }
    list = [row, ...list].slice(0, MAX_EVENTS);
    if (k[1]) latest[k[1]] = { user, platform };
    return k[1];
  }
  return {
    onEvent,
    latest: (t) => (latest[t] ? { ...latest[t] } : null),
    liveSince: () => liveSince,
    recent: (n = 5) => list.slice(0, Math.max(0, Math.min(n, MAX_EVENTS))).map((r) => ({ ...r })),
    clear() { list = []; latest.follow = null; latest.support = null; },
  };
}
