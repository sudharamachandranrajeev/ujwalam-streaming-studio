// SPDX-License-Identifier: GPL-3.0-or-later
// D540 M3: the per-platform readers of the analytics collector (analytics-collector.mjs), built from the existing
// clients. Each takes its token store / auth / fetch as an option, so tests pass fakes (recorded answer shapes, placeholder
// ids) and no test or measurement run ever reaches a platform. Read only: nothing is posted, changed or written to a
// platform; tokens stay in memory.
//   YouTube   channel subscribers/views/videos (youtube-control channelStats, 1 unit), the last 28 days' views and watch
//             minutes (Analytics API channel report), per posted video views/likes/comments (videos.list, 1 unit per 50)
//             and lifetime watch minutes/shares (Analytics API). Needs youtube.readonly + yt-analytics.readonly on the
//             posting sign-in; without them: needs-reconnect (nothing is asked here; "Connect again" is the user's click).
//   Instagram followers (counters-direct), the account's reach of the day before (account insights) and per posted Reel
//             insights (readReelInsights). An expired or refused sign-in: needs-reconnect.
//   Facebook  the Live Page's followers (counters-direct) and, when allowed, its daily reach; no Page token: not-connected.
//   Twitch    followers (counters-direct; the refresh token rotates under the shared file lock).
//   Kick      the Streamer.bot global from data/counters.json (D508), through a short read-only connection.
import path from 'node:path';
import { AnalyticsError, readAnalytics, readVideos } from '../analytics/youtube.mjs';
import { postedVideos } from '../analytics/index.mjs';
import { parseInsights, postedReels, readReelInsights } from '../analytics/instagram.mjs';
import { facebookFollowersRead, instagramFollowersRead, twitchFollowersRead } from '../event-core/counters-direct.mjs';
import { toCount } from '../event-core/counters.mjs';
import { createYoutubeControl } from '../platform-connect/youtube-control.mjs';
import { ANALYTICS_SCOPE, READONLY_SCOPE } from './oauth.mjs';
import { isApiRead } from './quota-budget.mjs';
import { CollectError, POSTS_MAX } from './analytics-collector.mjs';
import { DEFAULT_ENDPOINTS as META_ENDPOINTS, graphBase, graphRequest, loadIgConfig } from './instagram.mjs';

export const ANALYTICS_API = 'https://youtubeanalytics.googleapis.com/v2';
const DAY = 86_400_000;
const ymd = (t) => new Date(t).toISOString().slice(0, 10);
// Classified by cause: a refused or missing permission asks for "Connect again"; the network, a 5xx, a quota or rate
// limit is a passing error that backs off.
const RECONNECT = new Set(['reauth-needed', 'not-permitted', 'signed-out', 'unauthorized', 'analytics-scope-missing', 'insights-scope-missing',
  'youtube-unauthorized']);
const NOT_CONNECTED = new Set(['not-signed-in', 'no-page']);
const QUOTA_REASONS = new Set(['quotaExceeded', 'rateLimitExceeded', 'userRateLimitExceeded', 'dailyLimitExceeded']);
/** A reader's error -> CollectError with its state. */
export function classify(e) {
  if (e instanceof CollectError) return e;
  if (e?.name === 'QuotaError') return new CollectError('quota-blocked'); // the shared budget refused the read
  const code = typeof e?.code === 'string' && /^[a-z0-9-]{1,40}$/.test(e.code) ? e.code : 'error';
  // the Google token endpoint: a 4xx answer (invalid_grant) needs a new sign-in; the network or a 5xx does not
  if (code === 'oauth-reauth-needed') return e.transient === true ? new CollectError('network-error') : new CollectError(code, 'needs-reconnect');
  if (code === 'youtube-quota') return new CollectError('quota-exceeded'); // no answer kept: the cautious reading
  if (code === 'youtube-forbidden') return new CollectError('forbidden');
  if (code === 'network-failed') return new CollectError('network-error');
  if (RECONNECT.has(code)) return new CollectError(code, 'needs-reconnect');
  if (NOT_CONNECTED.has(code)) return new CollectError(code, 'not-connected');
  return new CollectError(code, 'error');
}
const guard = (fn) => async (ctx) => { try { return await fn(ctx); } catch (e) { throw classify(e); } };
/** Between requests: a stream started (or its state cannot be read) -> stop this platform, keep nothing of it. */
const clearOrHold = async (ctx) => { if (typeof ctx.stillClear === 'function' && !(await ctx.stillClear())) throw new CollectError('stream-live', 'held'); };
const newestFirstThenTake = (list, key, n) => [...(list ?? [])].sort((a, b) => String(a?.[key] ?? '').localeCompare(String(b?.[key] ?? ''))).slice(-n);

/** One Analytics/Data API answer that is not 2xx -> CollectError by cause. Only a 401 or a missing permission asks
 *  for Connect again; a disabled API or a plain forbidden is an error with its reason; a rate limit is not the daily
 *  quota. */
const SCOPE_REASONS = /insufficientPermissions|ACCESS_TOKEN_SCOPE_INSUFFICIENT|insufficient.?scope/i;
export function youtubeAnswerError(status, body) {
  const e0 = body?.error;
  const reason = String(e0?.errors?.[0]?.reason ?? '');
  const detail = Array.isArray(e0?.details) ? e0.details.map((d) => String(d?.reason ?? '')).join(' ') : '';
  const all = `${reason} ${String(e0?.status ?? '')} ${detail}`;
  if (status === 401) return new CollectError('unauthorized', 'needs-reconnect');
  if (reason === 'quotaExceeded' || reason === 'dailyLimitExceeded') return new CollectError('quota-exceeded');
  if (status === 429 || reason === 'rateLimitExceeded' || reason === 'userRateLimitExceeded') return new CollectError('rate-limited');
  if (SCOPE_REASONS.test(all)) return new CollectError('analytics-scope-missing', 'needs-reconnect');
  if (/accessNotConfigured|SERVICE_DISABLED/.test(all)) return new CollectError('api-not-enabled');
  if (status === 403) return new CollectError('forbidden');
  return new CollectError(`http-${status >= 500 ? '5xx' : '4xx'}`);
}

/** YouTube. makeAuth() -> a fresh posting sign-in (createYoutubeAuth; fresh each run, so a "Connect again" counts at
 *  the next run). posted() -> [{ videoId, postId, uploadedAt }]. fetchImpl: the shared budget's meter in a real run.
 *  Only Data API requests (www.googleapis.com/youtube/v3) count against the collector's cap; the Analytics API has
 *  its own quota. A request is counted once the meter let it go. */
export function youtubeFetcher({ makeAuth, fetchImpl = globalThis.fetch, posted, postsMax = POSTS_MAX, log = () => {} }) {
  let droppedSaid = false; // the per-video drop is said once, again only after a batch worked
  return guard(async (ctx) => {
    const { nowMs, yt } = ctx;
    const auth = makeAuth();
    const st = await auth.status().catch(() => null);
    if (!st?.signedIn) throw new CollectError('not-signed-in', 'not-connected');
    const scopes = await auth.grantedScopes();
    if (!Array.isArray(scopes) || !scopes.includes(READONLY_SCOPE) || !scopes.includes(ANALYTICS_SCOPE)) throw new CollectError('analytics-scope-missing', 'needs-reconnect');
    const token = await auth.accessToken();
    let lastAnswer = null;
    let refused = null; // the cap's or the shared budget's refusal (the channel reader turns any throw into network-failed)
    const f = async (url, init) => {
      const data = isApiRead(url, init);
      if (data) { try { yt.check(); } catch (e) { refused = e; throw e; } }
      let r;
      try { r = await fetchImpl(url, init); } catch (e) { if (e?.name === 'QuotaError') { refused = e; throw e; } if (data) yt.count(); throw e; }
      if (data) yt.count();
      if (r && r.ok === false) {
        // kept so a failure is classified by YouTube's own status and reason (the shared readers keep only a code)
        let body = null; try { body = await (typeof r.clone === 'function' ? r.clone() : r).json(); } catch { body = null; }
        lastAnswer = { status: r.status, body };
      } else lastAnswer = null;
      return r;
    };
    const control = createYoutubeControl({ accessToken: async () => token, fetchImpl: f, now: () => nowMs });
    let ch;
    try { ch = await control.channelStats({ refresh: true }); } catch (e) { throw refused ?? (lastAnswer ? youtubeAnswerError(lastAnswer.status, lastAnswer.body) : e); } finally { control.close?.(); }
    const totals = { subscribers: ch.subscribers, views: ch.views, videos: ch.videos };
    await clearOrHold(ctx);
    // the channel's last 28 days (YouTube fills the Analytics numbers a day or two late)
    const q = new URLSearchParams({ ids: 'channel==MINE', startDate: ymd(nowMs - 28 * DAY), endDate: ymd(nowMs - DAY), metrics: 'views,estimatedMinutesWatched,subscribersGained' });
    let res;
    try { res = await f(`${ANALYTICS_API}/reports?${q}`, { method: 'GET', headers: { Authorization: `Bearer ${token}` } }); } catch (e) {
      if (e instanceof CollectError || e?.name === 'QuotaError') throw e;
      throw new CollectError('network-error');
    }
    const j = await res.json().catch(() => null);
    if (!res.ok) throw youtubeAnswerError(res.status, j);
    const cols = (Array.isArray(j?.columnHeaders) ? j.columnHeaders : []).map((c) => c?.name);
    const row = Array.isArray(j?.rows) ? j.rows[0] : null;
    const col = (n) => { const k = cols.indexOf(n); return row && k >= 0 && Number.isFinite(Number(row[k])) ? Number(row[k]) : null; };
    totals.views28d = col('views'); totals.watchMinutes28d = col('estimatedMinutesWatched'); totals.subscribersGained28d = col('subscribersGained');
    // per posted video: the newest postsMax by upload time
    // only the main channel's videos: the report is channel==MINE for the main sign-in (an added channel's video 403s)
    const list = newestFirstThenTake((posted() ?? []).filter((v) => (v?.account ?? 'main') === 'main'), 'uploadedAt', postsMax);
    const posts = [];
    if (list.length) {
      await clearOrHold(ctx);
      const ids = list.map((v) => v.videoId);
      let state;
      try { state = await readVideos({ ids, accessToken: token, fetchImpl: f }); } catch (e) {
        throw refused ?? (lastAnswer && !(e instanceof CollectError) ? youtubeAnswerError(lastAnswer.status, lastAnswer.body) : e);
      }
      const pub = ids.filter((id) => state.get(id)?.privacy === 'public');
      let an = new Map();
      if (pub.length) {
        await clearOrHold(ctx);
        const starts = pub.map((id) => Date.parse(state.get(id).publishedAt ?? '')).filter(Number.isFinite);
        const start = starts.length ? Math.min(...starts) : nowMs - 28 * DAY;
        try { an = await readAnalytics({ ids: pub, startDate: ymd(Math.min(start, nowMs)), endDate: ymd(nowMs), accessToken: token, fetchImpl: f }); droppedSaid = false; } catch (e) {
          if (e instanceof CollectError || e?.name === 'QuotaError') throw e;
          // only a sign-in problem stops the read; any other refusal keeps the totals and the counts below
          const c = e instanceof AnalyticsError && e.code === 'analytics-scope-missing' ? (lastAnswer ? youtubeAnswerError(lastAnswer.status, lastAnswer.body) : classify(e)) : null;
          if (c?.state === 'needs-reconnect') throw c;
          an = new Map();
          if (!droppedSaid) { droppedSaid = true; log(`analytics: youtube per-video watch time and shares not read (${c?.code ?? 'read-failed'}); the counts are kept`); }
        }
      }
      for (const v of list) {
        const s = state.get(v.videoId);
        if (!s) continue;
        const a = an.get(v.videoId);
        posts.push({ mediaId: v.videoId, postId: v.postId ?? null, views: a?.views ?? s.views, likes: a?.likes ?? s.likes, comments: a?.comments ?? s.comments,
          shares: a?.shares ?? null, watchMinutes: a?.estimatedMinutesWatched ?? null });
      }
    }
    return { totals, posts, source: 'youtube-api' };
  });
}

const readJson = async (store) => { let raw = null; try { raw = await store.get(); } catch { raw = null; } try { return raw ? JSON.parse(raw) : null; } catch { return null; } };

/** Instagram. tokenStore: the posting Instagram sign-in (JSON { token, igUserId, expiresAt }). reels() -> postedReels. */
export function instagramFetcher({ tokenStore, fetchImpl = globalThis.fetch, endpoints = META_ENDPOINTS, cfg, reels, postsMax = POSTS_MAX, now = Date.now }) {
  const followers = instagramFollowersRead({ tokenStore, fetchImpl, endpoints, cfg, now });
  return guard(async (ctx) => {
    const c = cfg ?? loadIgConfig();
    const totals = { followers: toCount(await followers()) };
    const t = await readJson(tokenStore);
    if (!t?.token) throw new CollectError('not-signed-in', 'not-connected');
    try {
      const j = await graphRequest(fetchImpl, 'GET', `${graphBase(endpoints, c)}/${t.igUserId}/insights`, { params: { metric: 'reach', period: 'day', access_token: t.token }, ms: 15_000 });
      totals.reachDay = parseInsights(j).reach ?? null;
    } catch (e) { if (e?.code === 'reauth-needed') throw e; /* reach is extra; followers still count */ }
    const posts = [];
    for (const r of newestFirstThenTake(reels(), 'postedAt', postsMax)) {
      await clearOrHold(ctx);
      let m;
      try { m = await readReelInsights({ fetchImpl, endpoints, cfg: c, token: t.token, mediaId: r.mediaId }); } catch (e) {
        if (['insights-scope-missing', 'reauth-needed', 'rate-limited'].includes(e?.code)) throw e;
        continue; // one Reel gone or refused: the rest still count
      }
      const totalMs = typeof m.ig_reels_video_view_total_time === 'number' ? m.ig_reels_video_view_total_time : null;
      posts.push({ mediaId: r.mediaId, postId: r.postId ?? null, views: m.views ?? m.reach ?? null, likes: m.likes ?? null, comments: m.comments ?? null,
        shares: m.shares ?? null, watchMinutes: totalMs === null ? null : Math.round((totalMs / 60_000) * 100) / 100 });
    }
    return { totals, posts, source: 'instagram-graph' };
  });
}

/** Facebook Page. pageStore: the Facebook Live Page sign-in (JSON { token, pageId }). */
export function facebookFetcher({ pageStore, fetchImpl = globalThis.fetch, endpoints = META_ENDPOINTS, cfg, now = Date.now }) {
  const followers = facebookFollowersRead({ pageStore, fetchImpl, endpoints, cfg, now });
  return guard(async () => {
    const totals = { followers: toCount(await followers()) };
    const p = await readJson(pageStore);
    if (p?.token) {
      try {
        const j = await graphRequest(fetchImpl, 'GET', `${graphBase(endpoints, cfg ?? loadIgConfig())}/${p.pageId}/insights`, { params: { metric: 'page_impressions_unique', period: 'day', access_token: p.token }, ms: 15_000 });
        totals.reachDay = parseInsights(j).page_impressions_unique ?? null;
      } catch { /* reach needs read_insights; followers still count */ }
    }
    return { totals, posts: [], source: 'facebook-graph' };
  });
}

/** Twitch followers (the Connections sign-in; its refresh token rotates under lock). */
export function twitchFetcher({ clientIdStore, refreshStore, lock, fetchImpl = globalThis.fetch, now = Date.now, endpoints }) {
  const read = twitchFollowersRead({ clientIdStore, refreshStore, lock, fetchImpl, now, ...(endpoints ? { endpoints } : {}) });
  return guard(async () => {
    const v = toCount(await read());
    if (v === null) throw new CollectError('no-count');
    return { totals: { followers: v }, posts: [], source: 'twitch-api' };
  });
}

/** Kick followers from the Streamer.bot global (D508). readGlobal(name) -> value | null (null: Streamer.bot off). */
export function kickFetcher({ readGlobal, name }) {
  return guard(async () => {
    if (!name) throw new CollectError('no-global', 'not-set-up');
    const v = toCount(await readGlobal(name));
    if (v === null) throw new CollectError('streamerbot-off');
    return { totals: { followers: v }, posts: [], source: 'streamerbot-global' };
  });
}

/** A one-shot read-only Streamer.bot connection for readGlobal: connects, reads, closes (at most waitMs to connect).
 *  connect(opts) -> a connector (createStreamerbotConnector); opts gets a core that drops every event. */
export function oneShotGlobal({ connect, waitMs = 15_000, timers = globalThis }) {
  return async (name) => {
    let ready; const up = new Promise((r) => { ready = r; });
    const sb = connect({ core: { ingest: () => ({ status: 'invalid' }) }, onNote: (level, what) => { if (what === 'connected') ready(true); } });
    let cap = null;
    try {
      sb.start();
      const ok = await Promise.race([up, new Promise((r) => { cap = timers.setTimeout(() => r(false), waitMs); })]);
      if (!ok) return null;
      return await sb.readGlobal(name);
    } finally {
      if (cap !== null) timers.clearTimeout(cap);
      try { sb.stop(); } catch { /* closed */ }
    }
  };
}

/** The real readers (the monitor process only; tests build their own with fakes). */
export async function buildFetchers({ dataDir, log = () => {} }) {
  const { createCredentialStore, credentialProvider, DEFAULT_TARGET } = await import('../event-core/streamerbot/credential.mjs');
  const { createYoutubeAuth } = await import('./oauth.mjs');
  const { createQuotaBudget } = await import('./quota-budget.mjs');
  const { TOKEN_TARGET } = await import('./instagram.mjs');
  const { PAGE_TARGET } = await import('./facebook-live.mjs');
  const { TARGETS } = await import('../platform-connect/index.mjs');
  const { createFileLock, TWITCH_LOCK_FILE } = await import('../platform-connect/token-lock.mjs');
  const { loadCounterConfig } = await import('../event-core/counters.mjs');
  const { createStreamerbotConnector, DEFAULT_URL } = await import('../event-core/streamerbot/connector.mjs');
  let kickName = null;
  try { kickName = loadCounterConfig().entries.find((e) => e.platform === 'kick' && e.counter === 'followers')?.name ?? null; } catch { kickName = null; }
  // every YouTube request is also charged to the shared daily budget (uploads keep their reserve)
  const ytFetch = createQuotaBudget({ dataDir }).meter(globalThis.fetch);
  const getPassword = credentialProvider(DEFAULT_TARGET);
  return {
    youtube: youtubeFetcher({ log, makeAuth: () => createYoutubeAuth({ browserOpen: async () => { throw new Error('sign-in is never started from the background'); } }),
      fetchImpl: ytFetch, posted: () => postedVideos(dataDir) }),
    instagram: instagramFetcher({ tokenStore: createCredentialStore(TOKEN_TARGET), reels: () => postedReels(dataDir) }),
    facebook: facebookFetcher({ pageStore: createCredentialStore(PAGE_TARGET) }),
    twitch: twitchFetcher({ clientIdStore: createCredentialStore(TARGETS.twitchClientId), refreshStore: createCredentialStore(TARGETS.twitchRefresh),
      lock: createFileLock(path.join(dataDir, TWITCH_LOCK_FILE)) }),
    kick: kickFetcher({ name: kickName, readGlobal: oneShotGlobal({ connect: (o) => createStreamerbotConnector({ url: DEFAULT_URL, getPassword, ...o }) }) }),
  };
}
