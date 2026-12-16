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
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { liveBlock } from './auto-post.mjs';
import { pacificDay } from './quota-budget.mjs';
import { growthView } from './analytics-growth.mjs';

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
// YT_UNITS_CAP is not added to quota-budget's uploadsFit: at most 60 read units a day (about 4 a run) sit well inside the
// budget's read reserve (readReserveUnits), and each one is reserved through the same meter, so an upload is never
// admitted against units these reads used.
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
  'quota-exceeded': "YouTube's daily quota is used up; it reads again later",
  'quota-blocked': 'the shared YouTube budget did not allow another read today',
  'rate-limited': 'the platform asked to slow down',
  'forbidden': 'YouTube refused the read (not a sign-in problem); it tries again later',
  'api-not-enabled': 'the YouTube API is not turned on for this Google Cloud project; turn it on in Google Cloud Console',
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
  // the status view asks for each (platform, metric)'s newest date
  db.exec('CREATE INDEX IF NOT EXISTS daily_latest ON daily (platform, metric, date)');
  db.exec(`CREATE TABLE IF NOT EXISTS post_stats (platform TEXT NOT NULL, media_id TEXT NOT NULL, date TEXT NOT NULL, post_id TEXT,
    views REAL, likes REAL, comments REAL, shares REAL, watch_minutes REAL, fetched_at TEXT NOT NULL, PRIMARY KEY (platform, media_id, date))`);
  db.exec(`CREATE TABLE IF NOT EXISTS state (platform TEXT PRIMARY KEY, state TEXT NOT NULL, reason TEXT, last_try_at TEXT,
    last_ok_at TEXT, next_at TEXT, fails INTEGER NOT NULL DEFAULT 0, posts INTEGER NOT NULL DEFAULT 0)`);
  // a file made by the first M3 commit has no posts column yet
  if (!db.prepare('PRAGMA table_info(state)').all().some((c) => c.name === 'posts')) db.exec('ALTER TABLE state ADD COLUMN posts INTEGER NOT NULL DEFAULT 0');
  db.exec('CREATE TABLE IF NOT EXISTS yt_units (day TEXT PRIMARY KEY, units INTEGER NOT NULL)');
  const putDaily = db.prepare(`INSERT INTO daily (date, platform, metric, value, source, fetched_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(date, platform, metric) DO UPDATE SET value = excluded.value, source = excluded.source, fetched_at = excluded.fetched_at`);
  const putPost = db.prepare(`INSERT INTO post_stats (platform, media_id, date, post_id, views, likes, comments, shares, watch_minutes, fetched_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(platform, media_id, date) DO UPDATE SET post_id = excluded.post_id, views = excluded.views,
    likes = excluded.likes, comments = excluded.comments, shares = excluded.shares, watch_minutes = excluded.watch_minutes, fetched_at = excluded.fetched_at`);
  const putState = db.prepare(`INSERT INTO state (platform, state, reason, last_try_at, last_ok_at, next_at, fails, posts) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(platform) DO UPDATE SET state = excluded.state, reason = excluded.reason, last_try_at = excluded.last_try_at,
    last_ok_at = excluded.last_ok_at, next_at = excluded.next_at, fails = excluded.fails, posts = excluded.posts`);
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
    setState: (platform, s) => putState.run(platform, s.state, s.reason ?? null, s.lastTryAt ?? null, s.lastOkAt ?? null, s.nextAt ?? null, s.fails ?? 0, s.posts ?? 0),
    getState: (platform) => db.prepare('SELECT * FROM state WHERE platform = ?').get(platform) ?? null,
    units: (day) => db.prepare('SELECT units FROM yt_units WHERE day = ?').get(day)?.units ?? 0,
    addUnit: (day) => db.prepare('INSERT INTO yt_units (day, units) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET units = units + 1').run(day),
    close: () => db.close(),
  };
}

/** The status view (dashboard and studio): per platform its state, reason, times, latest totals and the posts its last
 *  read tracked. db: a DatabaseSync (read only is enough). Pure read. */
export function analyticsView(db) {
  const states = new Map(db.prepare('SELECT * FROM state').all().map((r) => [r.platform, r]));
  const rows = db.prepare(`SELECT d.platform, d.metric, d.value FROM daily d
    JOIN (SELECT platform, metric, MAX(date) AS date FROM daily GROUP BY platform, metric) m
    ON d.platform = m.platform AND d.metric = m.metric AND d.date = m.date`).all();
  return {
    platforms: PLATFORMS.map((p) => {
      const s = states.get(p);
      const state = s && STATES.has(s.state) ? s.state : p === 'tiktok' ? 'not-set-up' : 'waiting';
      const totals = {};
      for (const r of rows) if (r.platform === p) totals[r.metric] = r.value;
      const why = state === 'error' && s?.reason ? ` (${reasonText(s.reason)})` : '';
      return { platform: p, state, reason: s?.reason ?? null, stateText: STATE_TEXT[state] + why, lastTryAt: s?.last_try_at ?? null,
        lastFetchedAt: s?.last_ok_at ?? null, nextAt: s?.next_at ?? null, totals, postsTracked: s?.posts ?? 0 };
    }),
  };
}

/** The studio's read: the monitor's file opened read only. -> the view, or null when there is no file yet. */
export function readAnalyticsView(dataDir) {
  let db;
  try { db = new DatabaseSync(path.join(dataDir, 'posting', DB_NAME), { readOnly: true }); } catch { return null; }
  try { return analyticsView(db); } catch { return null; } finally { db.close(); }
}

/** The studio's "Connect again" succeeded: the monitor reads the platforms waiting for a reconnect at its next check
 *  instead of after 6 h. A request file (the monitor removes it once taken). */
export const RECHECK_NAME = 'analytics-recheck.json';
export function requestRecheck(dataDir, platform, nowMs = Date.now()) {
  // written whole or not at all (temp file, then rename), so the monitor never reads half a request
  const f = path.join(dataDir, 'posting', RECHECK_NAME);
  const tmp = `${f}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ platform, at: new Date(nowMs).toISOString() }));
  try { renameSync(tmp, f); } catch (e) { try { rmSync(tmp, { force: true }); } catch { /* left for the next write */ } throw e; }
}

/**
 * The collector. fetchers: { platform: async ({ nowMs, yt, stillClear }) -> { totals, posts, source } } (throw
 * CollectError with a state for needs-reconnect / not-connected / held). yt: { check(), count() }: check() before a
 * YouTube Data API request (throws quota-cap at YT_UNITS_CAP), count() once the shared budget let it go. stillClear():
 * false once a stream is live or its state cannot be read (a fetcher asks between requests). liveStatus: the monitor's.
 * -> { start(), stop(), runDue(), view() }
 */
export function createAnalyticsCollector({ dataDir, fetchers, liveStatus, nowMs = Date.now, timers = globalThis, log = () => {},
  firstDelayMs = FIRST_DELAY_MS, everyMs = EVERY_MS, checkMs = CHECK_MS, backoffMs = BACKOFF_MS, ytCap = YT_UNITS_CAP, store: given }) {
  const store = given ?? openAnalyticsDb(path.join(dataDir, 'posting', DB_NAME));
  let first = null; let timer = null; let running = null; let stopped = false; let startedAt = null; let recheckSaid = false;
  const iso = (t) => new Date(t).toISOString();
  const errName = (e) => String(e?.code ?? e?.name ?? 'error').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
  try { if (!store.getState('tiktok')) store.setState('tiktok', { state: 'not-set-up' }); } catch (e) { log(`analytics: state not saved (${errName(e)})`); }

  const yt = {
    check: () => { if (store.units(pacificDay(nowMs())) >= ytCap) throw new CollectError('quota-cap'); },
    count: () => store.addUnit(pacificDay(nowMs())),
  };
  const stillClear = async () => !(await liveBlock(liveStatus));
  const holdState = (p, why) => {
    const s = store.getState(p);
    // waiting for a reconnect or a connection stays as it is: a stream changes nothing there
    if (s?.state === 'held' || QUIET.has(s?.state)) return;
    // only due platforms are held (their next read has come), so it is due again once the stream ends
    store.setState(p, { state: 'held', reason: why, lastTryAt: s?.last_try_at ?? null, lastOkAt: s?.last_ok_at ?? null, nextAt: null, fails: s?.fails ?? 0, posts: s?.posts ?? 0 });
  };

  async function fetchOne(platform) {
    const t = nowMs(); const prev = store.getState(platform);
    const fails = prev?.fails ?? 0;
    try {
      const r = await fetchers[platform]({ nowMs: t, yt, stillClear });
      const at = nowMs();
      const posts = Array.isArray(r?.posts) ? r.posts : [];
      store.save({ platform, date: utcDate(at), at: iso(at), source: r?.source ?? 'api', totals: r?.totals ?? {}, posts });
      store.setState(platform, { state: 'ok', lastTryAt: iso(t), lastOkAt: iso(at), nextAt: iso(at + everyMs), fails: 0, posts: posts.length });
      log(`analytics: ${platform} read`);
    } catch (e) {
      const code = typeof e?.code === 'string' && /^[a-z0-9-]{1,40}$/.test(e.code) ? e.code : 'error';
      const state = e instanceof CollectError && STATES.has(e.state) ? e.state : 'error';
      if (state === 'held') { holdState(platform, code); log(`analytics: ${platform} held (a stream started)`); return; }
      const wait = QUIET.has(state) ? everyMs : Math.min(everyMs, backoffMs * 2 ** fails);
      store.setState(platform, { state, reason: code, lastTryAt: iso(t), lastOkAt: prev?.last_ok_at ?? null, nextAt: iso(t + wait), fails: QUIET.has(state) ? 0 : fails + 1, posts: prev?.posts ?? 0 });
      log(`analytics: ${platform} not read (${code})`);
    }
  }

  /** The studio asked for an early read after "Connect again": the platform named in the file, when it waits for a
   *  reconnect, is due now. The file is removed only after the state is saved (a failed save retries next check). */
  function takeRecheck() {
    const f = path.join(dataDir, 'posting', RECHECK_NAME);
    if (!existsSync(f)) return;
    let p = null;
    try { p = JSON.parse(readFileSync(f, 'utf8'))?.platform ?? null; } catch { p = null; } // unreadable: no request
    if (PLATFORMS.includes(p)) {
      const s = store.getState(p);
      if (s?.state === 'needs-reconnect') {
        store.setState(p, { state: s.state, reason: s.reason, lastTryAt: s.last_try_at, lastOkAt: s.last_ok_at, nextAt: null, fails: 0, posts: s.posts ?? 0 });
        log(`analytics: ${p} read again after Connect again`);
      }
    }
    rmSync(f, { force: true });
  }

  /** Reads every platform that is due, one at a time; the stream is checked again before each. Never throws:
   *  -> 'held' | 'ran' | 'busy' | 'stopped' | 'error'. */
  function runDue() {
    if (stopped) return Promise.resolve('stopped');
    if (running) return running.then(() => 'busy');
    running = (async () => {
      try {
        // its own try: a request that cannot be read or removed never blocks the reads
        try { takeRecheck(); recheckSaid = false; } catch (e) {
          if (!recheckSaid) { recheckSaid = true; log(`analytics: the early-read request was not taken (${errName(e)})`); } // once, not every 5 min
        }
        const due = PLATFORMS.filter((p) => typeof fetchers[p] === 'function').filter((p) => {
          const n = Date.parse(store.getState(p)?.next_at ?? '');
          return !Number.isFinite(n) || n <= nowMs();
        });
        for (let i = 0; i < due.length; i += 1) {
          if (stopped) return 'stopped';
          const b = await liveBlock(liveStatus);
          if (b) { for (const p of due.slice(i)) holdState(p, b); return 'held'; }
          await fetchOne(due[i]);
        }
        return 'ran';
      } catch (e) {
        log(`analytics: run failed (${errName(e)}); posting is not affected`);
        return 'error';
      }
    })().finally(() => { running = null; });
    return running;
  }
  const kick = () => { runDue().catch(() => { /* runDue never throws; belt and braces */ }); };

  return {
    start() {
      startedAt = nowMs();
      first = timers.setTimeout(() => {
        first = null;
        if (stopped) return;
        kick();
        timer = timers.setInterval(kick, checkMs);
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
      if (!given) { try { store.close(); } catch { /* closed */ } }
    },
    view: () => ({ ...analyticsView(store.db), startedAt: startedAt === null ? null : iso(startedAt), everyHours: everyMs / 3_600_000 }),
    growth: (opts) => growthView(store.db, { nowMs: nowMs(), ...opts }),
  };
}
