// SPDX-License-Identifier: GPL-3.0-or-later
// Audience counters (D250, flag 'live-counters', default off). Node stdlib only.
//
//   const c = createAudienceCounters({ core, readGlobal, flags, config });   c.start();   c.state();   c.stop();
//
// Streamer.bot has no request that returns follower or subscriber counts (docs.streamer.bot/api/websocket/requests,
// read 2026-11-08), but it can read global variables. The user keeps the counts in persisted globals with their own
// Streamer.bot action; this module only READS them (GetGlobal, read-only, like the rest of Ujwalam's Streamer.bot
// connection) every pollMs while the flag is on, and publishes `system.counter` { platform, counter, value } on the
// event bus whenever a value changes. Between reads a live follow alert (twitch, kick) raises the known follower count
// by 1, so the overlay moves at once; the next read replaces it with the global's value. A count that is not read yet
// is never guessed.
//
// Direct reads (user 2026-12-08, D508): before the Streamer.bot global, readDirect(platform, counter) asks the platform
// itself (YouTube, Twitch, Instagram, Facebook: services/event-core/counters-direct.mjs, one cached reader per platform).
// A direct value wins; when it gives nothing (not signed in, error, backing off) the Streamer.bot global is read instead
// (Twitch, Kick). A variable name of null in data/counters.json means "direct only" (Instagram, Facebook: Streamer.bot
// has no globals for them).

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const COUNTERS_FLAG = 'live-counters';
export const DEFAULT_COUNTERS_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'counters.json');
export const COUNTER_PLATFORMS = Object.freeze(['twitch', 'youtube', 'kick', 'instagram', 'facebook']);
const PLATFORMS = COUNTER_PLATFORMS;
const COUNTERS = ['followers', 'subscribers'];
const VAR_RE = /^[A-Za-z0-9_.-]{1,64}$/;
export const MAX_VALUE = 1_000_000_000;

/** Validates a counters config ({ pollMs, variables: { platform: { counter: name | null } } }); throws on a bad one.
 *  name null: no Streamer.bot global, the platform's own API only. */
export function checkCounterConfig(c) {
  if (!c || typeof c !== 'object') throw new Error('counters: config must be an object');
  if (!Number.isInteger(c.pollMs) || c.pollMs < 5000 || c.pollMs > 3_600_000) throw new Error('counters: pollMs must be 5000..3600000');
  const out = [];
  for (const [platform, m] of Object.entries(c.variables ?? {})) {
    if (!PLATFORMS.includes(platform) || !m || typeof m !== 'object') throw new Error(`counters: bad platform ${platform}`);
    for (const [counter, name] of Object.entries(m)) {
      if (!COUNTERS.includes(counter)) throw new Error(`counters: bad counter ${platform}.${counter}`);
      if (name !== null && (typeof name !== 'string' || !VAR_RE.test(name))) throw new Error(`counters: bad variable name for ${platform}.${counter}`);
      out.push({ platform, counter, name });
    }
  }
  return { pollMs: c.pollMs, entries: out };
}

export function loadCounterConfig(file = DEFAULT_COUNTERS_FILE) {
  return checkCounterConfig(JSON.parse(readFileSync(file, 'utf8')));
}

/** A global's value as a count: a whole number 0..MAX_VALUE, or a string of digits (Streamer.bot globals are often
 *  strings). Anything else is null (ignored, the shown count stays). */
export function toCount(v) {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\s*\d{1,10}\s*$/.test(v) ? Number(v) : NaN;
  return Number.isInteger(n) && n >= 0 && n <= MAX_VALUE ? n : null;
}

/** Optional direct YouTube subscriber reader backed by youtube-control.channelStats (1 quota unit, cached >= 60 s).
 *  Only queries YouTube when signed in; caches signed-out / error backoff for backoffMs so quota & keychain stay idle. */
export function createYoutubeSubscribersReader({ auth, control, now = Date.now, backoffMs = 60_000 } = {}) {
  let waitUntil = -Infinity;
  return async () => {
    if (!auth || !control || now() < waitUntil) return null;
    try {
      const st = await auth.status();
      if (!st?.signedIn) { waitUntil = now() + backoffMs; return null; }
      const stats = await control.channelStats();
      const v = toCount(stats?.subscribers);
      if (v === null) waitUntil = now() + backoffMs;
      return v;
    } catch {
      waitUntil = now() + backoffMs;
      return null;
    }
  };
}

/** opts: { core, readGlobal?(name) -> Promise<value|null>, readDirect?(platform, counter) -> Promise<value|null>,
 *          flags: { isOn(id) }, config?, setTimer?, clearTimer?, log? } */
export function createAudienceCounters(opts) {
  const { core, readGlobal, readDirect } = opts;
  const cfg = opts.config ? checkCounterConfig(opts.config) : loadCounterConfig();
  const setTimer = opts.setTimer ?? setTimeout;
  const clearTimer = opts.clearTimer ?? clearTimeout;
  const log = opts.log ?? (() => {});
  const flagCheckMs = Number.isInteger(opts.flagCheckMs) && opts.flagCheckMs >= 10 ? opts.flagCheckMs : 1500;
  const on = () => { try { return opts.flags?.isOn(COUNTERS_FLAG) === true; } catch { return false; } };
  const values = new Map(); // `${platform}.${counter}` -> { value, from: 'api'|'global'|'alert' }
  let timer = null;
  let detach = null;
  let detachFlag = null;
  let running = false;
  let busy = false;

  function publish(platform, counter, value, from, source = 'streamerbot') {
    const k = `${platform}.${counter}`;
    if (values.get(k)?.value === value) { values.set(k, { value, from }); return; }
    values.set(k, { value, from });
    core.ingest({ kind: 'system.counter', platform, source, counter, value });
  }

  async function poll() {
    if (busy || !on()) return;
    busy = true;
    try {
      for (const e of cfg.entries) {
        let v = null;
        let from = 'global';
        let source = 'streamerbot';
        if (typeof readDirect === 'function') {
          try { v = toCount(await readDirect(e.platform, e.counter)); } catch { v = null; }
          if (!running) return;
          if (v !== null) { from = 'api'; source = 'api'; }
        }
        if (v === null && e.name !== null && typeof readGlobal === 'function') {
          try { v = toCount(await readGlobal(e.name)); } catch { v = null; }
          if (!running) return;
        }
        if (v !== null) publish(e.platform, e.counter, v, from, source);
      }
    } finally { busy = false; }
  }

  function scheduleNext() {
    if (!running) return;
    if (timer) { clearTimer(timer); timer = null; }
    const delay = on() ? cfg.pollMs : Math.min(cfg.pollMs, flagCheckMs);
    timer = setTimer(async () => {
      timer = null;
      if (!running) return;
      if (on()) {
        try { await poll(); } catch { log('[counters] warn: poll failed'); }
      }
      if (running) scheduleNext();
    }, delay);
    timer?.unref?.();
  }

  function onFollow(ev) {
    if (!on()) return;
    const k = `${ev.platform}.followers`;
    const cur = values.get(k);
    if (!cur || !cfg.entries.some((e) => e.platform === ev.platform && e.counter === 'followers')) return; // never guessed
    if (cur.value < MAX_VALUE) publish(ev.platform, 'followers', cur.value + 1, 'alert');
  }

  return {
    start() {
      if (running) return;
      running = true;
      detach = core.bus.subscribe({ name: 'audience-counters', kinds: ['alert.follow'], handler: onFollow });
      if (typeof opts.flags?.subscribe === 'function') {
        detachFlag = opts.flags.subscribe((ev) => {
          if (!running || ev?.id !== COUNTERS_FLAG || ev.on !== true) return;
          void poll().catch(() => log('[counters] warn: poll failed'));
          scheduleNext();
        });
      }
      void poll().catch(() => log('[counters] warn: poll failed'));
      scheduleNext();
    },
    stop() {
      running = false;
      if (timer) clearTimer(timer);
      timer = null;
      detach?.();
      detach = null;
      detachFlag?.();
      detachFlag = null;
    },
    poll,
    state: () => Object.fromEntries([...values].map(([k, v]) => [k, { ...v }])),
  };
}

/** One readDirect(platform, counter) from a map { platform: { counter: reader() -> Promise<count|null> } }. A platform or
 *  counter with no reader gives null (the Streamer.bot global is read then). */
export function directReaderMap(map) {
  return async (platform, counter) => {
    const fn = map?.[platform]?.[counter];
    return typeof fn === 'function' ? fn() : null;
  };
}
