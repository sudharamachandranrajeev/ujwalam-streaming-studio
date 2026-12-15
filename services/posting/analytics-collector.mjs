// SPDX-License-Identifier: GPL-3.0-or-later
// D540 M3 analytics collector (approved D540 plan, 2026-12-15): runs inside the posting monitor's own process
// (monitor.mjs main; no new process). It reads the user's own audience numbers once after start (FIRST_DELAY_MS) and then
// every EVERY_MS, one platform at a time, never while a stream is live or the stream state cannot be read (the monitor's
// liveStatus, as the posting chain). Each platform is fetched on its own: a failure is recorded with a plain-words
// reason and backs off (BACKOFF_MS doubling up to EVERY_MS); it never stops posting or another platform.
//
// Storage: <data>/posting/analytics-monitor.sqlite (node:sqlite), owned by this process only (one database file per
// owning process; the studio opens it read only). Kept forever (a few rows a day):
//   daily      (date, platform, metric) -> value, source, fetched_at   the day's latest reading of each total
//   post_stats (platform, media_id, date) -> post_id, views, likes, comments, shares, watch_minutes, fetched_at
//              post_id is the posting queue's id (YouTube: the post store id; Instagram: the Instagram queue id)
//   state      platform -> state, reason, last_try_at, last_ok_at, next_at, fails
//   yt_units   Pacific day -> YouTube API requests this collector sent (capped at YT_UNITS_CAP a day)
// States: ok | needs-reconnect (the saved sign-in lacks a read permission: "Connect again") | not-connected |
// not-set-up | error | held (a stream is live). Tokens stay in memory in the readers; nothing here writes one.
//
// Reused (no new API client): YouTube services/analytics/youtube.mjs readVideos/readAnalytics, the posted video list
// services/analytics/index.mjs postedVideos, youtube-control channelStats; Instagram readReelInsights/postedReels;
// follower counts services/event-core/counters-direct.mjs (Twitch, Instagram, Facebook; D508); Kick from the Streamer.bot
// global named in data/counters.json (D508: Kick has no follower endpoint). TikTok: not set up.
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { liveBlock } from './auto-post.mjs';
import { pacificDay } from './quota-budget.mjs';

export const DB_NAME = 'analytics-monitor.sqlite';
export const PLATFORMS = Object.freeze(['youtube', 'instagram', 'facebook', 'twitch', 'kick', 'tiktok']);
export const FIRST_DELAY_MS = 10 * 60 * 1000;
export const EVERY_MS = 6 * 60 * 60 * 1000;
export const CHECK_MS = 5 * 60 * 1000;
export const BACKOFF_MS = 15 * 60 * 1000;
/** YouTube requests this collector may send in one Pacific day (each counts 1 unit in the shared budget too). */
export const YT_UNITS_CAP = 60;
/** At most this many posts are read per platform and run (the newest). */
export const POSTS_MAX = 100;
const STATES = new Set(['ok', 'needs-reconnect', 'not-connected', 'not-set-up', 'error', 'held', 'waiting']);
const QUIET = new Set(['needs-reconnect', 'not-connected', 'not-set-up']);

export const STATE_TEXT = Object.freeze({
  ok: 'Read.',
  'needs-reconnect': 'The saved sign-in does not allow reading statistics. Use Connect again in Settings > Posting & growth.',
  'not-connected': 'Not connected, so nothing is read.',
  'not-set-up': 'Not set up yet.',
  error: 'Not read this time; it tries again later.',
  held: 'Waiting: nothing is read while a stream is live.',
  waiting: 'Not read yet; the first read is a few minutes after the posting monitor starts.',
});
const REASON_TEXT = Object.freeze({
  'quota-cap': 'the daily YouTube read limit for statistics is used up; it reads again tomorrow',
  'quota-busy': 'the YouTube quota counter is busy',
  'rate-limited': 'the platform asked to slow down',
  'network-error': 'the platform could not be reached',
  'request-timeout': 'the platform did not answer in time',
  'streamerbot-off': 'Streamer.bot is not running or not connected, so the Kick count cannot be read',
  'no-count': 'the platform gave no number',
});
export const reasonText = (code) => REASON_TEXT[code] ?? `the read failed (${String(code ?? 'error').slice(0, 40)})`;

export class CollectError extends Error {
  constructor(code, state = 'error') { super(code); this.name = 'CollectError'; this.code = code; this.state = state; }
}
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const utcDate = (t) => new Date(t).toISOString().slice(0, 10);

export function openAnalyticsDb(file) {
  mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec(`CREATE TABLE IF NOT EXISTS daily (date TEXT NOT NULL, platform TEXT NOT NULL, metric TEXT NOT NULL, value REAL NOT NULL,
    source TEXT NOT NULL, fetched_at TEXT NOT NULL, PRIMARY KEY (date, platform, metric))`);
  db.exec(`CREATE TABLE IF NOT EXISTS post_stats (platform TEXT NOT NULL, media_id TEXT NOT NULL, date TEXT NOT NULL, post_id TEXT,
    views REAL, likes REAL, comments REAL, shares REAL, watch_minutes REAL, fetched_at TEXT NOT NULL, PRIMARY KEY (platform, media_id, date))`);
  db.exec(`CREATE TABLE IF NOT EXISTS state (platform TEXT PRIMARY KEY, state TEXT NOT NULL, reason TEXT, last_try_at TEXT,
    last_ok_at TEXT, next_at TEXT, fails INTEGER NOT NULL DEFAULT 0)`);
  db.exec('CREATE TABLE IF NOT EXISTS yt_units (day TEXT PRIMARY KEY, units INTEGER NOT NULL)');
  const putDaily = db.prepare(`INSERT INTO daily (date, platform, metric, value, source, fetched_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(date, platform, metric) DO UPDATE SET value = excluded.value, source = excluded.source, fetched_at = excluded.fetched_at`);
  const putPost = db.prepare(`INSERT INTO post_stats (platform, media_id, date, post_id, views, likes, comments, shares, watch_minutes, fetched_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(platform, media_id, date) DO UPDATE SET post_id = excluded.post_id, views = excluded.views,
    likes = excluded.likes, comments = excluded.comments, shares = excluded.shares, watch_minutes = excluded.watch_minutes, fetched_at = excluded.fetched_at`);
  const putState = db.prepare(`INSERT INTO state (platform, state, reason, last_try_at, last_ok_at, next_at, fails) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(platform) DO UPDATE SET state = excluded.state, reason = excluded.reason, last_try_at = excluded.last_try_at,
    last_ok_at = excluded.last_ok_at, next_at = excluded.next_at, fails = excluded.fails`);
  return {
    db,
    /** One fetch's results in one transaction. */
    save({ platform, date, at, source, totals = {}, posts = [] }) {
      db.exec('BEGIN');
      try {
        for (const [metric, v] of Object.entries(totals)) if (num(v) !== null) putDaily.run(date, platform, metric, v, source, at);
        for (const p of posts) {
          putPost.run(platform, String(p.mediaId), date, p.postId ?? null, num(p.views), num(p.likes), num(p.comments), num(p.shares), num(p.watchMinutes), at);
        }
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
    },
    setState: (platform, s) => putState.run(platform, s.state, s.reason ?? null, s.lastTryAt ?? null, s.lastOkAt ?? null, s.nextAt ?? null, s.fails ?? 0),
    getState: (platform) => db.prepare('SELECT * FROM state WHERE platform = ?').get(platform) ?? null,
    units: (day) => db.prepare('SELECT units FROM yt_units WHERE day = ?').get(day)?.units ?? 0,
    addUnit: (day) => db.prepare('INSERT INTO yt_units (day, units) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET units = units + 1').run(day),
    close: () => db.close(),
  };
}

/** The status view (dashboard and studio): per platform its state, reason, times and latest totals. db: a DatabaseSync
 *  (read only is enough). Pure read. */
export function analyticsView(db) {
  const states = new Map(db.prepare('SELECT * FROM state').all().map((r) => [r.platform, r]));
  const rows = db.prepare(`SELECT d.platform, d.metric, d.value, d.date, d.fetched_at FROM daily d
    JOIN (SELECT platform, metric, MAX(date) AS date FROM daily GROUP BY platform, metric) m
    ON d.platform = m.platform AND d.metric = m.metric AND d.date = m.date`).all();
  const posts = new Map(db.prepare('SELECT platform, COUNT(DISTINCT media_id) AS n FROM post_stats GROUP BY platform').all().map((r) => [r.platform, r.n]));
  return {
    platforms: PLATFORMS.map((p) => {
      const s = states.get(p);
      const state = s && STATES.has(s.state) ? s.state : p === 'tiktok' ? 'not-set-up' : 'waiting';
      const totals = {};
      for (const r of rows) if (r.platform === p) totals[r.metric] = r.value;
      const why = state === 'error' && s?.reason ? ` (${reasonText(s.reason)})` : '';
      return { platform: p, state, reason: s?.reason ?? null, stateText: STATE_TEXT[state] + why, lastTryAt: s?.last_try_at ?? null,
        lastFetchedAt: s?.last_ok_at ?? null, nextAt: s?.next_at ?? null, totals, postsTracked: posts.get(p) ?? 0 };
    }),
  };
}

/** The studio's read: the monitor's file opened read only. -> the view, or null when there is no file yet. */
export function readAnalyticsView(dataDir) {
  let db;
  try { db = new DatabaseSync(path.join(dataDir, 'posting', DB_NAME), { readOnly: true }); } catch { return null; }
  try { return analyticsView(db); } catch { return null; } finally { db.close(); }
}

/**
 * The collector. fetchers: { platform: async ({ nowMs, ytRequest }) -> { totals, posts, source } } (throw CollectError
 * with a state for needs-reconnect / not-connected). ytRequest() must be called before every YouTube request (counts
 * it; throws quota-cap at YT_UNITS_CAP). liveStatus: the monitor's (held while live or unreadable).
 * -> { start(), stop(), runDue(), view() }
 */
export function createAnalyticsCollector({ dataDir, fetchers, liveStatus, nowMs = Date.now, timers = globalThis, log = () => {},
  firstDelayMs = FIRST_DELAY_MS, everyMs = EVERY_MS, checkMs = CHECK_MS, backoffMs = BACKOFF_MS, ytCap = YT_UNITS_CAP, store: given }) {
  const store = given ?? openAnalyticsDb(path.join(dataDir, 'posting', DB_NAME));
  let first = null; let timer = null; let running = null; let stopped = false; let startedAt = null;
  const iso = (t) => new Date(t).toISOString();
  if (!store.getState('tiktok')) store.setState('tiktok', { state: 'not-set-up' });

  const ytRequest = () => {
    const day = pacificDay(nowMs());
    if (store.units(day) >= ytCap) throw new CollectError('quota-cap');
    store.addUnit(day);
  };

  async function fetchOne(platform) {
    const t = nowMs(); const prev = store.getState(platform);
    const fails = prev?.fails ?? 0;
    try {
      const r = await fetchers[platform]({ nowMs: t, ytRequest });
      const at = nowMs();
      store.save({ platform, date: utcDate(at), at: iso(at), source: r?.source ?? 'api', totals: r?.totals ?? {}, posts: Array.isArray(r?.posts) ? r.posts : [] });
      store.setState(platform, { state: 'ok', lastTryAt: iso(t), lastOkAt: iso(at), nextAt: iso(at + everyMs), fails: 0 });
      log(`analytics: ${platform} read`);
    } catch (e) {
      const code = typeof e?.code === 'string' && /^[a-z0-9-]{1,40}$/.test(e.code) ? e.code : 'error';
      const state = e instanceof CollectError && STATES.has(e.state) ? e.state : 'error';
      const wait = QUIET.has(state) ? everyMs : Math.min(everyMs, backoffMs * 2 ** fails);
      store.setState(platform, { state, reason: code, lastTryAt: iso(t), lastOkAt: prev?.last_ok_at ?? null, nextAt: iso(t + wait), fails: QUIET.has(state) ? 0 : fails + 1 });
      log(`analytics: ${platform} not read (${code})`);
    }
  }

  /** Reads every platform that is due, one at a time. -> 'held' | 'ran' | 'busy' | 'stopped'. */
  function runDue() {
    if (stopped) return Promise.resolve('stopped');
    if (running) return running.then(() => 'busy');
    running = (async () => {
      const due = PLATFORMS.filter((p) => typeof fetchers[p] === 'function').filter((p) => {
        const n = Date.parse(store.getState(p)?.next_at ?? '');
        return !Number.isFinite(n) || n <= nowMs();
      });
      if (!due.length) return 'ran';
      const b = await liveBlock(liveStatus);
      if (b) {
        for (const p of due) {
          const s = store.getState(p);
          if (s?.state !== 'held') store.setState(p, { state: 'held', reason: b, lastTryAt: s?.last_try_at ?? null, lastOkAt: s?.last_ok_at ?? null, nextAt: null, fails: s?.fails ?? 0 });
        }
        return 'held';
      }
      for (const p of due) { if (stopped) break; await fetchOne(p); }
      return 'ran';
    })().finally(() => { running = null; });
    return running;
  }

  return {
    start() {
      startedAt = nowMs();
      first = timers.setTimeout(() => {
        first = null;
        if (stopped) return;
        void runDue();
        timer = timers.setInterval(() => { void runDue(); }, checkMs);
        timer?.unref?.();
      }, firstDelayMs);
      first?.unref?.();
    },
    runDue,
    async stop() {
      if (stopped) return;
      stopped = true;
      if (first !== null) timers.clearTimeout(first);
      if (timer !== null) timers.clearInterval(timer);
      first = null; timer = null;
      try { await running; } catch { /* ending */ }
      if (!given) store.close();
    },
    view: () => ({ ...analyticsView(store.db), startedAt: startedAt === null ? null : iso(startedAt), everyHours: everyMs / 3_600_000 }),
  };
}
