// SPDX-License-Identifier: GPL-3.0-or-later
// Instagram winners (user decision 2026-11-26, D475 2026-12-02): Instagram is the test bed; every day the best Reels of
// the days before go to YouTube, at most youtubeWinnersPerDay (default 2) and only when neither the clip nor its footage
// was ever on the channel (Phase 6i S1). This module reads the insights of the Reels Ujwalam posted, keeps them in a local
// SQLite file <data>/analytics/instagram.db (gitignored app data; this module is its only writer), scores each Reel and
// picks the week's winners. It never posts; the auto-post chain queues the winners (auto-post.mjs instagramWinnerCandidates).
//
//   openIgStore(file)                                   -> { upsertReel, addSnapshot, reels, snapshots, meta, promotions, ... }
//   parseInsights(json)                                 -> { metric: number }  (pure)
//   reelScore(metrics, lengthSec)                       -> number | null       (pure, the formula below)
//   collectInstagram({ dataDir, auth, posts?, ... })    -> { reels, snapshots, failed, skipped? }
//   ranking(store, { nowMs, posts })                    -> [{ postId, mediaId, score, eligible, why, ... }] best first
//   dailyWinners({ dataDir, posts, nowMs, perDay, perWeek?, dryRun? }) -> { day, ran, winners: [row], ranked? }
// A winner already on YouTube is never promoted: its package uploaded (or held there by hold.mjs), the same video in the
// post ledger or YouTube queue, or (flag no-repeated-footage) its footage in a short video on YouTube per the used-footage
// ledger (youtube-footage.mjs). Putting a held video back on a schedule is not done here (left for later).
// WHY_TEXT says each reason in plain words (cli.mjs instagram winners --dry-run).
//
// Score (reelScore), on the snapshot at 48 h after posting:
//   reach     = max(views, reach, 1)
//   watch     = min(avg watch time / Reel length, 2)            (0 when either is unknown; > 1 = rewatched)
//   engage    = min((likes + 2 comments + 3 saves + 4 shares) / reach, 1)
//   score     = log10(1 + reach) * (2 * watch + 10 * engage)
// Watch time carries most weight (a typical watch ratio of 0.3..1 gives 0.6..2, a typical engagement rate of 2..10 % gives
// 0.2..1); shares and saves count more than likes; log10(reach) keeps a Reel seen by 10 people from beating one seen by
// 10 000 on rates alone. Agent defaults 2026-11-26, not user instructions; tune here.
//
// Window: a day's winners come from the Reels posted from 9 to 2 days before that day's 00:00 local time (each with its
// full 48 h of numbers; each Reel is in the window on seven days, so a good one not picked on a busy day can still win
// later). Daily run (S1, D475; it was weekly): the first call of a local day ranks the window and records the top perDay
// eligible Reels (promotions table; its week column holds the day key), so nothing is promoted twice. perWeek, when set
// (rules youtubeWinnersPerWeek), caps the promotions of the last seven days on top. Ties: a single-moment clip (kind
// 'short') goes before another kind when its score is within SHORT_PREFER_WITHIN of the best one left.
// Package: the post copy of a clip that is not uploaded is never cleared (studio-ui/storage.mjs packages: uploaded only),
// so a Reel's package is still there for its whole window.
// Story winners (S4, D475): a clip that went out whole as a story (stories.mjs clip-story, the overflow past the Reel
// horizon) is tracked too (kind 'story'). A story's numbers are gone when it expires after 24 h, so they are read once
// between STORY_READ_FROM_HOURS and 24 h after posting. It is ranked with the Reels on the same formula (replies count
// as comments; no watch time, so it counts as the low STORY_ASSUMED_WATCH and a story needs clearly more reach or
// engagement than a Reel to win), with the same caps and the same never-on-YouTube checks.
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createFlags } from '../flags/index.mjs';
import { INSIGHTS_SCOPE, InstagramError, graphBase, graphRequest, loadIgConfig } from '../posting/instagram.mjs';
import { IG_QUEUE_NAME, createInstagramQueue } from '../posting/instagram-queue.mjs';
import { STORY_QUEUE_NAME, createStoryQueue } from '../posting/stories.mjs';
import { FOOTAGE_FLAG, youtubeCheck } from './youtube-footage.mjs';

export const IG_DB_NAME = path.join('analytics', 'instagram.db');
export const IG_MIN_INTERVAL_MIN = 60;
export const IG_CHECKPOINTS = Object.freeze({ at48h: 48, at7d: 168 });
/** Snapshots are taken until a Reel is this old (and has its 7 d snapshot); older Reels are not read again. */
export const TRACK_HOURS = 8 * 24;
/** D475: YouTube gets at most 1-2 winners a day (rules youtubeWinnersPerDay overrides). Agent default 2026-12-02. */
export const DEFAULT_WINNERS_PER_DAY = 2;
/** A 'short' (single moment) goes first when its score is at least (1 - this) of the best one left. Agent default. */
export const SHORT_PREFER_WITHIN = 0.05;
/** Plain words for every reason a ranked Reel is not sent to YouTube (and for the eligible ones that wait). */
export const WHY_TEXT = Object.freeze({
  'no-48h-numbers': 'no Instagram numbers from 48 hours after posting yet',
  'no-story-numbers': 'its story numbers were not read before the story expired',
  'already-promoted': 'already sent to YouTube as a winner',
  'on-youtube': 'this clip is already on YouTube (uploaded, scheduled or queued there)',
  'footage-on-youtube': 'its footage is already on YouTube in another short video',
  'footage-unknown': 'the footage list could not be read, so a repeat on YouTube cannot be ruled out (tried again tomorrow)',
  'package-missing': 'its post copy is gone, so there is nothing to upload',
  'not-approved': 'the clip is not approved for posting',
  'day-cap': "good enough, but today's YouTube places are taken (it can still win on a later day while it is 2 to 9 days old)",
  'week-cap': "good enough, but this week's YouTube winners limit is reached",
});
/** Reel media insights asked for (Graph API media insights, REELS). `views` replaced `plays` in 2025; UNVERIFIED names
 *  are listed in docs/evidence/2026-11-26-instagram-winners.md. Watch times come in milliseconds (UNVERIFIED). */
export const REEL_METRICS = Object.freeze(['views', 'reach', 'likes', 'comments', 'saved', 'shares', 'total_interactions', 'ig_reels_avg_watch_time', 'ig_reels_video_view_total_time']);
/** Asked for again when the full list is refused (Graph error 100: a metric not offered for this media or version). */
export const CORE_METRICS = Object.freeze(['reach', 'likes', 'comments', 'saved', 'shares', 'total_interactions']);
/** Story media insights asked for (S4; UNVERIFIED names for v24 STORY media; `reach` and `replies` are the core). */
export const STORY_METRICS = Object.freeze(['reach', 'views', 'replies', 'shares', 'total_interactions']);
export const STORY_CORE_METRICS = Object.freeze(['reach', 'replies']);
/** A story's numbers are read once from this age on, before it expires at 24 h. */
export const STORY_READ_FROM_HOURS = 12;
const STORY_LIFE_HOURS = 24;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const WINDOW = Object.freeze({ fromDays: 9, toDays: 2 });
const MEDIA_ID = /^\d{1,30}$/;

export function openIgStore(file) {
  mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec(`CREATE TABLE IF NOT EXISTS reels (media_id TEXT PRIMARY KEY, post_id TEXT, clip_id TEXT, posted_at TEXT, length_sec REAL)`);
  db.exec(`CREATE TABLE IF NOT EXISTS snapshots (id INTEGER PRIMARY KEY AUTOINCREMENT, media_id TEXT NOT NULL, fetched_at TEXT NOT NULL,
    age_hours REAL, metrics TEXT)`);
  db.exec('CREATE INDEX IF NOT EXISTS ig_snapshots_media ON snapshots (media_id, fetched_at)');
  db.exec(`CREATE TABLE IF NOT EXISTS promotions (post_id TEXT PRIMARY KEY, media_id TEXT, week TEXT NOT NULL, promoted_at TEXT NOT NULL,
    score REAL, rank INTEGER)`);
  db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)');
  // S4: 'story' rows (overflow clip stories); null = a Reel (rows made before S4)
  if (!db.prepare('PRAGMA table_info(reels)').all().some((c) => c.name === 'kind')) db.exec('ALTER TABLE reels ADD COLUMN kind TEXT');
  const parse = (s) => { try { return s ? JSON.parse(s) : null; } catch { return null; } };
  const upsert = db.prepare(`INSERT INTO reels (media_id, post_id, clip_id, posted_at, length_sec, kind) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(media_id) DO UPDATE SET post_id = excluded.post_id, clip_id = COALESCE(excluded.clip_id, reels.clip_id),
      posted_at = COALESCE(reels.posted_at, excluded.posted_at), length_sec = COALESCE(excluded.length_sec, reels.length_sec),
      kind = COALESCE(reels.kind, excluded.kind)`);
  const insert = db.prepare('INSERT INTO snapshots (media_id, fetched_at, age_hours, metrics) VALUES (?, ?, ?, ?)');
  const getMeta = db.prepare('SELECT value FROM meta WHERE key = ?');
  const setMeta = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  const promote = db.prepare('INSERT OR IGNORE INTO promotions (post_id, media_id, week, promoted_at, score, rank) VALUES (?, ?, ?, ?, ?, ?)');
  const prom = (r) => ({ postId: r.post_id, mediaId: r.media_id, week: r.week, promotedAt: r.promoted_at, score: r.score, rank: r.rank });
  return {
    upsertReel: (r) => upsert.run(r.mediaId, r.postId ?? null, r.clipId ?? null, r.postedAt ?? null, Number.isFinite(r.lengthSec) ? r.lengthSec : null, r.kind === 'story' ? 'story' : null),
    addSnapshot: (s) => insert.run(s.mediaId, s.fetchedAt, s.ageHours ?? null, JSON.stringify(s.metrics ?? {})),
    reels: () => db.prepare('SELECT * FROM reels ORDER BY posted_at').all().map((r) => ({
      mediaId: r.media_id, postId: r.post_id, clipId: r.clip_id, postedAt: r.posted_at, lengthSec: r.length_sec, kind: r.kind === 'story' ? 'story' : 'reel' })),
    snapshots: (mediaId) => db.prepare('SELECT * FROM snapshots WHERE media_id = ? ORDER BY fetched_at').all(mediaId)
      .map((r) => ({ fetchedAt: r.fetched_at, ageHours: r.age_hours, metrics: parse(r.metrics) ?? {} })),
    meta: (k) => getMeta.get(k)?.value ?? null,
    setMeta: (k, v) => setMeta.run(k, String(v)),
    promote: (p) => promote.run(p.postId, p.mediaId ?? null, p.week, p.promotedAt, p.score ?? null, p.rank ?? null).changes > 0,
    promotions: (week = null) => (week
      ? db.prepare('SELECT * FROM promotions WHERE week = ? ORDER BY rank').all(week)
      : db.prepare('SELECT * FROM promotions ORDER BY week, rank').all()).map(prom),
    promoted: (postId) => !!db.prepare('SELECT 1 FROM promotions WHERE post_id = ?').get(postId),
    close: () => db.close(),
  };
}

/** Graph media insights answer -> { name: number }. Takes values[0].value (the lifetime value) or total_value.value. */
export function parseInsights(json) {
  const out = {};
  for (const d of Array.isArray(json?.data) ? json.data : []) {
    if (typeof d?.name !== 'string' || !/^[a-z_]{1,60}$/.test(d.name)) continue;
    const v = Array.isArray(d.values) ? d.values[0]?.value : d.total_value?.value;
    if (typeof v === 'number' && Number.isFinite(v)) out[d.name] = v;
  }
  return out;
}

/** The score formula (see the head of this file). -> number (3 decimals) or null without metrics. Pure. */
export function reelScore(m, lengthSec) {
  if (!m || typeof m !== 'object') return null;
  const n = (k) => (Number.isFinite(m[k]) && m[k] > 0 ? m[k] : 0);
  const seen = Math.max(n('views'), n('reach'));
  const reach = Math.max(seen, 1);
  const avgSec = Number.isFinite(m.ig_reels_avg_watch_time) ? m.ig_reels_avg_watch_time / 1000 : null;
  const watch = avgSec !== null && Number.isFinite(lengthSec) && lengthSec > 0 ? Math.min(avgSec / lengthSec, 2) : 0;
  const engage = Math.min((n('likes') + 2 * n('comments') + 3 * n('saved') + 4 * n('shares')) / reach, 1);
  return Math.round(Math.log10(1 + seen) * (2 * watch + 10 * engage) * 1000) / 1000;
}

/** A story has no watch time; it counts as this watch ratio (a low one: a typical Reel is 0.3..1), so a story beats a
 *  Reel only with clearly more reach or engagement. Agent default 2026-12-02; tune here. */
export const STORY_ASSUMED_WATCH = 0.25;
/** S4: a story on the Reel formula: replies count as comments; watch = STORY_ASSUMED_WATCH. Pure. */
export const storyScore = (m) => (m && typeof m === 'object'
  ? reelScore({ views: m.views, reach: m.reach, comments: m.replies, shares: m.shares, ig_reels_avg_watch_time: STORY_ASSUMED_WATCH * 1000 }, 1) : null);

/** One Reel's (or, story: true, one story's) insights. Error 100 on the full list (a metric not offered) -> the core list. A permission refusal ->
 *  'insights-scope-missing'. */
export async function readReelInsights({ fetchImpl = fetch, endpoints, cfg, token, mediaId, story = false }) {
  if (!MEDIA_ID.test(String(mediaId))) throw new InstagramError('bad-media-id', 'not an Instagram media id');
  const ask = (metrics) => graphRequest(fetchImpl, 'GET', `${graphBase(endpoints, cfg)}/${mediaId}/insights`, { params: { metric: metrics.join(','), access_token: token } });
  try {
    return parseInsights(await ask(story ? STORY_METRICS : REEL_METRICS));
  } catch (e) {
    if (e?.code === 'not-permitted') throw new InstagramError('insights-scope-missing', 'connect Instagram again to allow reading insights');
    if (e?.code !== 'graph-error' || e.metaCode !== 100) throw e;
  }
  try {
    return parseInsights(await ask(story ? STORY_CORE_METRICS : CORE_METRICS));
  } catch (e) {
    if (e?.code === 'not-permitted') throw new InstagramError('insights-scope-missing', 'connect Instagram again to allow reading insights');
    throw e;
  }
}

const ms = (s) => { const t = typeof s === 'string' ? Date.parse(s) : NaN; return Number.isFinite(t) ? t : null; };
const lengthOf = (p) => (p && Number.isFinite(p.endSec) && Number.isFinite(p.startSec) && p.endSec > p.startSec ? p.endSec - p.startSec : null);

/** The Reels Ujwalam posted: the Instagram queue's done jobs with a media id. posts: post views by id (for clip and length). */
export function postedReels(dataDir, posts = new Map()) {
  const q = createInstagramQueue(path.join(dataDir, 'posting', IG_QUEUE_NAME));
  return q.items().filter((i) => i.state === 'done' && MEDIA_ID.test(String(i.mediaId ?? '')) && ms(i.postedAt) !== null)
    .map((i) => { const p = posts.get(i.id); return { mediaId: String(i.mediaId), postId: i.id, clipId: p?.clipId ?? null, postedAt: i.postedAt, lengthSec: lengthOf(p) }; });
}

/** S4: the overflow clip stories Ujwalam posted (story queue: kind clip-story, done, with a media id). */
export function postedClipStories(dataDir, posts = new Map()) {
  const q = createStoryQueue(path.join(dataDir, 'posting', STORY_QUEUE_NAME));
  return q.items().filter((i) => i.kind === 'clip-story' && i.state === 'done' && typeof i.postId === 'string' && MEDIA_ID.test(String(i.mediaId ?? '')) && ms(i.postedAt) !== null)
    .map((i) => { const p = posts.get(i.postId); return { mediaId: String(i.mediaId), postId: i.postId, clipId: p?.clipId ?? null, postedAt: i.postedAt, lengthSec: lengthOf(p), kind: 'story' }; });
}

const postMap = (posts) => (posts instanceof Map ? posts : new Map((Array.isArray(posts) ? posts : []).map((p) => [p.id, p])));

/**
 * Reads the insights of every tracked Reel and stores one snapshot each. At most one run per IG_MIN_INTERVAL_MIN unless
 * forced (quota care). Fails closed: not connected -> 'reauth-needed'; the saved sign-in lacks the insights permission
 * -> 'insights-scope-missing' (nothing is asked). A rate limit stops the run; what was read is kept.
 * opts: { dataDir, auth (createInstagramAuth), posts?, fetchImpl?, endpoints?, cfg?, now?, force?, store? }
 */
export async function collectInstagram({ dataDir, auth, posts = [], fetchImpl = fetch, endpoints, cfg, now = () => Date.now(), force = false, store: given }) {
  const store = given ?? openIgStore(path.join(dataDir, IG_DB_NAME));
  try {
    const last = store.meta('lastFetchAt');
    if (!force && last && now() - Date.parse(last) < IG_MIN_INTERVAL_MIN * 60_000) return { skipped: 'recent', lastFetchAt: last, reels: 0, snapshots: 0, failed: 0 };
    const st = await auth.status();
    if (!st?.connected) throw new InstagramError('reauth-needed', 'Instagram is not connected');
    if (st.insightsAllowed === false) throw new InstagramError('insights-scope-missing', `connect Instagram again to allow ${INSIGHTS_SCOPE}`);
    const reels = [...postedReels(dataDir, postMap(posts)), ...postedClipStories(dataDir, postMap(posts))];
    for (const r of reels) store.upsertReel(r);
    const t = now();
    const due = store.reels().filter((r) => {
      const posted = ms(r.postedAt);
      if (posted === null) return false;
      // a story: one read between STORY_READ_FROM_HOURS and its expiry at 24 h
      if (r.kind === 'story') return t - posted >= STORY_READ_FROM_HOURS * HOUR && t - posted < STORY_LIFE_HOURS * HOUR && !store.snapshots(r.mediaId).length;
      if (t - posted <= TRACK_HOURS * HOUR) return true;
      return !store.snapshots(r.mediaId).some((s) => s.ageHours >= IG_CHECKPOINTS.at7d); // one late 7 d read if it was missed
    });
    store.setMeta('lastFetchAt', new Date(t).toISOString());
    if (!due.length) return { reels: reels.length, snapshots: 0, failed: 0 };
    const { token } = await auth.session();
    const c = cfg ?? loadIgConfig();
    const at = new Date(t).toISOString();
    let n = 0; let failed = 0; let stopped = null;
    for (const r of due) {
      let m;
      try { m = await readReelInsights({ fetchImpl, endpoints, cfg: c, token, mediaId: r.mediaId, story: r.kind === 'story' }); } catch (e) {
        if (['insights-scope-missing', 'reauth-needed'].includes(e?.code)) throw e;
        if (e?.code === 'rate-limited') { stopped = 'rate-limited'; break; }
        failed += 1; continue; // a deleted Reel or a one-off error: no snapshot this time
      }
      store.addSnapshot({ mediaId: r.mediaId, fetchedAt: at, ageHours: Math.round(((t - ms(r.postedAt)) / HOUR) * 100) / 100, metrics: m });
      n += 1;
    }
    return { reels: reels.length, snapshots: n, failed, ...(stopped ? { stopped } : {}) };
  } finally {
    if (!given) store.close();
  }
}

/** Per Reel: latest snapshot, the first at or after 48 h and 7 d. */
export function igSummary(store) {
  return store.reels().map((r) => {
    const snaps = store.snapshots(r.mediaId);
    const first = (h) => snaps.find((s) => typeof s.ageHours === 'number' && s.ageHours >= h) ?? null;
    return { ...r, latest: snaps.at(-1) ?? null, at48h: first(IG_CHECKPOINTS.at48h), at7d: first(IG_CHECKPOINTS.at7d) };
  });
}

/** Monday 00:00 local time on or before nowMs -> { key: 'YYYY-MM-DD', startMs }. */
export function weekOf(nowMs) {
  const d = new Date(nowMs);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return { key: dayKey(d), startMs: d.getTime() };
}

/** 00:00 local time of nowMs's day -> { key: 'YYYY-MM-DD', startMs }. */
export function dayOf(nowMs) {
  const d = new Date(nowMs);
  d.setHours(0, 0, 0, 0);
  return { key: dayKey(d), startMs: d.getTime() };
}
function dayKey(d) { const p = (x) => String(x).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; }

/**
 * Every Reel posted inside the window before `atMs` (9..2 days back), scored on its 48 h snapshot, best first.
 * eligible = may go to YouTube now: never promoted, not on YouTube (its package uploaded, or check(postId) says
 * 'on-youtube' | 'footage-on-youtube' | 'footage-unknown'), its package still there and approved, and scored.
 * posts: post views (id -> { status, target, title, kind, ... }). check: youtube-footage.mjs youtubeCheck().why, or none.
 */
export function ranking(store, { atMs, posts = [], check = null }) {
  const byId = postMap(posts);
  const from = atMs - WINDOW.fromDays * DAY; const to = atMs - WINDOW.toDays * DAY;
  const rows = [];
  for (const r of igSummary(store)) {
    const posted = ms(r.postedAt);
    if (posted === null || posted < from || posted >= to) continue;
    const story = r.kind === 'story';
    const snap = story ? r.latest : r.at48h; // a story has its one read before expiry
    const p = byId.get(r.postId);
    const score = snap ? (story ? storyScore(snap.metrics) : reelScore(snap.metrics, r.lengthSec)) : null;
    let why = null;
    if (store.promoted(r.postId)) why = 'already-promoted';
    else if (p?.status === 'uploaded') why = 'on-youtube';
    else {
      let c = null; try { c = check ? check(r.postId) : null; } catch { c = 'footage-unknown'; }
      if (c) why = c;
      else if (!p) why = 'package-missing';
      else if (p.status !== 'approved') why = 'not-approved';
      else if (score === null) why = story ? 'no-story-numbers' : 'no-48h-numbers';
    }
    rows.push({ postId: r.postId, mediaId: r.mediaId, clipId: r.clipId, title: p?.title ?? null, kind: p?.kind ?? null, media: r.kind, postedAt: r.postedAt, lengthSec: r.lengthSec,
      score, metrics: snap?.metrics ?? null, eligible: why === null, why });
  }
  return rows.sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || String(a.postedAt).localeCompare(String(b.postedAt)));
}

/** The top n eligible rows (rows best first). A 'short' within SHORT_PREFER_WITHIN of the best one left goes first. */
export function pickWinners(rows, n, within = SHORT_PREFER_WITHIN) {
  const left = rows.filter((r) => r.eligible); const out = [];
  while (out.length < n && left.length) {
    let i = 0;
    if (left[0].kind !== 'short') {
      const j = left.findIndex((r) => r.kind === 'short' && (r.score ?? 0) >= (left[0].score ?? 0) * (1 - within));
      if (j > 0) i = j;
    }
    out.push(left.splice(i, 1)[0]);
  }
  return out;
}

/** flag no-repeated-footage; on when it cannot be read (the stricter way). */
function footageFlagOn(dataDir) { try { return createFlags({ dataDir }).isOn(FOOTAGE_FLAG); } catch { return true; } }

/**
 * Today's winners (S1, D475). The first call of a local day ranks the window ending at 00:00 and records the top
 * perDay eligible Reels (never more than perWeek, when set, in the last seven days); later calls that day return the same
 * recorded list. dryRun: ranks the window ending now, records nothing. Eligible Reels not picked get waits: 'day-cap' or
 * 'week-cap'. check: (postId) -> code | null (tests); default youtubeCheck on dataDir.
 * -> { day, ran, winners: [{ postId, score, rank, ... }], ranked } (ranked only with dryRun or on the run).
 */
export function dailyWinners({ dataDir, posts = [], nowMs = Date.now(), perDay = DEFAULT_WINNERS_PER_DAY, perWeek = null, dryRun = false, store: given, check }) {
  const store = given ?? openIgStore(path.join(dataDir, IG_DB_NAME));
  try {
    const day = dayOf(nowMs);
    const n = Number.isInteger(perDay) && perDay > 0 ? perDay : DEFAULT_WINNERS_PER_DAY;
    if (!dryRun && store.meta('lastDay') === day.key) return { day: day.key, ran: false, winners: store.promotions(day.key) };
    const why = check !== undefined ? check
      : youtubeCheck({ dataDir, flagOn: footageFlagOn(dataDir), promotedIds: store.promotions().map((p) => p.postId) }).why;
    const ranked = ranking(store, { atMs: dryRun ? nowMs : day.startMs, posts, check: why });
    let room = n;
    if (Number.isInteger(perWeek) && perWeek > 0) {
      const since = day.startMs - 6 * DAY;
      const recent = store.promotions().filter((p) => (ms(p.promotedAt) ?? 0) >= since).length;
      room = Math.max(0, Math.min(n, perWeek - recent));
    }
    const top = pickWinners(ranked, room).map((r, i) => ({ ...r, rank: i + 1 }));
    const chosen = new Set(top.map((t) => t.postId));
    for (const r of ranked) if (r.eligible && !chosen.has(r.postId)) r.waits = room < n ? 'week-cap' : 'day-cap';
    if (dryRun) return { day: day.key, ran: false, dryRun: true, winners: top, ranked };
    const at = new Date(nowMs).toISOString();
    for (const w of top) store.promote({ postId: w.postId, mediaId: w.mediaId, week: day.key, promotedAt: at, score: w.score, rank: w.rank });
    store.setMeta('lastDay', day.key);
    return { day: day.key, ran: true, winners: store.promotions(day.key), ranked };
  } finally {
    if (!given) store.close();
  }
}

/** Score per post id (latest 48 h score) for the scheduling manager. Read only; {} when there is no store yet. */
export function igScores(store) {
  const out = {};
  for (const r of igSummary(store)) {
    const s = r.kind === 'story' ? (r.latest ? storyScore(r.latest.metrics) : null) : (r.at48h ? reelScore(r.at48h.metrics, r.lengthSec) : null);
    if (r.postId && s !== null) out[r.postId] = s;
  }
  return out;
}
