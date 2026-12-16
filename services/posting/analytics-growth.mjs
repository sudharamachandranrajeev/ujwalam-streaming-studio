// SPDX-License-Identifier: GPL-3.0-or-later
// D540 M4 growth dashboard data & rule-based insights (approved D540 plan, 2026-12-15):
// Pure read-only queries over <data>/posting/analytics-monitor.sqlite (tables: daily, post_stats, state).
// Computes time-windowed audience series, engagement series, top posts and plain-English rule-based insights
// with zero AI models and zero network calls.
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const DB_NAME = 'analytics-monitor.sqlite';
export const PLATFORMS = Object.freeze(['youtube', 'instagram', 'facebook', 'twitch', 'kick', 'tiktok']);
export const ALLOWED_DAYS = Object.freeze([7, 30, 90, 365, 0]);
export const DEFAULT_DAYS = 30;
export const TOP_POSTS_MAX = 10;

const VIDEO_ID = /^[A-Za-z0-9_-]{6,20}$/;
const PLATFORM_NAME = Object.freeze({
  youtube: 'YouTube', instagram: 'Instagram', facebook: 'Facebook', twitch: 'Twitch', kick: 'Kick', tiktok: 'TikTok',
});
const AUDIENCE_METRIC = Object.freeze({
  youtube: 'subscribers', instagram: 'followers', facebook: 'followers', twitch: 'followers', kick: 'followers', tiktok: 'followers',
});
const AUDIENCE_UNIT = Object.freeze({
  youtube: 'subscribers', instagram: 'followers', facebook: 'followers', twitch: 'followers', kick: 'followers', tiktok: 'followers',
});
const ENGAGEMENT_METRICS = Object.freeze([
  { platform: 'youtube', metric: 'views28d', label: 'YouTube views (28d)' },
  { platform: 'youtube', metric: 'watchMinutes28d', label: 'YouTube watch minutes (28d)' },
  { platform: 'instagram', metric: 'reachDay', label: 'Instagram daily reach' },
]);

/** Clamp a requested window to ALLOWED_DAYS (0 = all time). */
export function parseDays(raw) {
  if ((typeof raw !== 'number' && typeof raw !== 'string') || raw === '') return DEFAULT_DAYS;
  const n = Number(raw);
  if (!Number.isInteger(n)) return DEFAULT_DAYS;
  const match = ALLOWED_DAYS.find((x) => x === n);
  return match === undefined ? DEFAULT_DAYS : match;
}

const utcDate = (t) => new Date(t).toISOString().slice(0, 10);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const round1 = (v) => Math.round(v * 10) / 10;

function cutoffDate(days, nowMs) {
  if (days <= 0) return null;
  return utcDate(nowMs - (days - 1) * 86_400_000);
}

/**
 * Pure growth view over an open analytics-monitor.sqlite DatabaseSync.
 * Returns { days, generatedAt, summary, audienceSeries, engagementSeries, topPosts, insights }.
 */
export function growthView(db, { days = DEFAULT_DAYS, nowMs = Date.now(), titleOf = () => null } = {}) {
  const win = parseDays(days);
  const since = cutoffDate(win, nowMs);

  const states = new Map(db.prepare('SELECT * FROM state').all().map((r) => [r.platform, r]));
  const dailyRows = since
    ? db.prepare('SELECT date, platform, metric, value FROM daily WHERE date >= ? ORDER BY date ASC').all(since)
    : db.prepare('SELECT date, platform, metric, value FROM daily ORDER BY date ASC').all();

  // Group daily rows by (platform, metric) -> [{ date, value }]
  const bySeries = new Map();
  for (const r of dailyRows) {
    const v = num(r.value);
    if (v === null) continue;
    const key = `${r.platform}:${r.metric}`;
    let list = bySeries.get(key);
    if (!list) { list = []; bySeries.set(key, list); }
    list.push({ date: r.date, value: v });
  }

  // Audience series + per-platform deltas
  const audienceSeries = [];
  const platformSummary = [];
  let totalAudience = 0;
  let totalDelta = 0;
  let hasAudience = false;
  let hasDelta = false;

  for (const p of PLATFORMS) {
    const metric = AUDIENCE_METRIC[p];
    const pts = bySeries.get(`${p}:${metric}`) ?? [];
    const latest = pts.length ? pts[pts.length - 1].value : null;
    const first = pts.length >= 2 ? pts[0].value : null;
    const delta = latest !== null && first !== null ? latest - first : null;
    const deltaPct = delta !== null && first > 0 ? round1((delta / first) * 100) : null;
    if (latest !== null) { totalAudience += latest; hasAudience = true; }
    if (delta !== null) { totalDelta += delta; hasDelta = true; }
    const st = states.get(p);
    platformSummary.push({
      platform: p,
      name: PLATFORM_NAME[p],
      metric,
      unit: AUDIENCE_UNIT[p],
      state: st?.state ?? (p === 'tiktok' ? 'not-set-up' : 'waiting'),
      latest,
      delta,
      deltaPct,
      points: pts.length,
    });
    if (pts.length) {
      audienceSeries.push({
        id: p,
        platform: p,
        label: `${PLATFORM_NAME[p]} (${AUDIENCE_UNIT[p]})`,
        metric,
        points: pts,
      });
    }
  }

  // Engagement series (views28d, watchMinutes28d, reachDay)
  const engagementSeries = [];
  for (const spec of ENGAGEMENT_METRICS) {
    const pts = bySeries.get(`${spec.platform}:${spec.metric}`) ?? [];
    if (pts.length) {
      engagementSeries.push({
        id: `${spec.platform}_${spec.metric}`,
        platform: spec.platform,
        label: spec.label,
        metric: spec.metric,
        points: pts,
      });
    }
  }

  // Latest snapshot per tracked post (optionally bounded by cutoff date when win > 0)
  const postRows = since
    ? db.prepare(`SELECT ps.platform, ps.media_id, ps.date, ps.post_id, ps.views, ps.likes, ps.comments, ps.shares, ps.watch_minutes
        FROM post_stats ps
        JOIN (SELECT platform, media_id, MAX(date) AS date FROM post_stats WHERE date >= ? GROUP BY platform, media_id) m
        ON ps.platform = m.platform AND ps.media_id = m.media_id AND ps.date = m.date
        ORDER BY COALESCE(ps.views, -1) DESC, ps.date DESC, ps.platform ASC, ps.media_id ASC`).all(since)
    : db.prepare(`SELECT ps.platform, ps.media_id, ps.date, ps.post_id, ps.views, ps.likes, ps.comments, ps.shares, ps.watch_minutes
        FROM post_stats ps
        JOIN (SELECT platform, media_id, MAX(date) AS date FROM post_stats GROUP BY platform, media_id) m
        ON ps.platform = m.platform AND ps.media_id = m.media_id AND ps.date = m.date
        ORDER BY COALESCE(ps.views, -1) DESC, ps.date DESC, ps.platform ASC, ps.media_id ASC`).all();

  const allPosts = postRows.map((r) => {
    const views = num(r.views);
    const likes = num(r.likes);
    const comments = num(r.comments);
    const shares = num(r.shares);
    const watchMinutes = num(r.watch_minutes);
    const hasEng = likes !== null || comments !== null || shares !== null;
    const engagementPct = views !== null && views > 0 && hasEng
      ? round1((((likes ?? 0) + (comments ?? 0) + (shares ?? 0)) / views) * 100)
      : null;
    const url = r.platform === 'youtube' && VIDEO_ID.test(String(r.media_id ?? ''))
      ? `https://www.youtube.com/watch?v=${r.media_id}`
      : null;
    return {
      platform: r.platform,
      mediaId: r.media_id,
      postId: r.post_id ?? null,
      title: r.post_id || r.media_id,
      date: r.date,
      views,
      likes,
      comments,
      shares,
      watchMinutes,
      engagementPct,
      url,
    };
  });
  const topPosts = allPosts.slice(0, TOP_POSTS_MAX);
  // Resolve titles lazily only for the capped top posts (avoids reading every post.json on disk)
  for (const p of topPosts) {
    if (typeof p.postId === 'string' && p.postId) {
      try { const t = titleOf(p.postId); if (typeof t === 'string' && t) p.title = t; } catch { /* keep fallback */ }
    }
  }

  // Latest YouTube 28d views & Instagram reach for summary KPI cards
  const ytViewsPts = bySeries.get('youtube:views28d') ?? [];
  const ytWatchPts = bySeries.get('youtube:watchMinutes28d') ?? [];
  const igReachPts = bySeries.get('instagram:reachDay') ?? [];

  const summary = {
    totalAudience: hasAudience ? totalAudience : null,
    totalDelta: hasDelta ? totalDelta : null,
    youtubeViews28d: ytViewsPts.length ? ytViewsPts[ytViewsPts.length - 1].value : null,
    youtubeWatchMinutes28d: ytWatchPts.length ? ytWatchPts[ytWatchPts.length - 1].value : null,
    instagramReachDay: igReachPts.length ? igReachPts[igReachPts.length - 1].value : null,
    postsTracked: allPosts.length,
    platforms: platformSummary,
  };

  const insights = buildInsights({ win, platformSummary, allPosts, states });

  return {
    days: win,
    generatedAt: new Date(nowMs).toISOString(),
    summary,
    audienceSeries,
    engagementSeries,
    topPosts,
    insights,
  };
}

/** Deterministic, plain-English rule-based insights grounded strictly in stored SQLite rows. */
export function buildInsights({ win, platformSummary, allPosts, states }) {
  const out = [];
  const winLabel = win > 0 ? `the last ${win} days` : 'all recorded time';

  // 1. Audience growth or dip per platform (requires >= 2 days in window)
  const movers = platformSummary.filter((p) => p.delta !== null);
  if (movers.length) {
    const sorted = [...movers].sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
    for (const m of sorted.slice(0, 2)) {
      const sign = m.delta > 0 ? '+' : '';
      const pct = m.deltaPct !== null ? ` (${sign}${m.deltaPct}%)` : '';
      if (m.delta > 0) {
        out.push({ kind: 'ok', text: `${m.name} grew by ${sign}${m.delta.toLocaleString()} ${m.unit}${pct} over ${winLabel}.` });
      } else if (m.delta < 0) {
        out.push({ kind: 'warn', text: `${m.name} dipped by ${m.delta.toLocaleString()} ${m.unit}${pct} over ${winLabel}.` });
      } else {
        out.push({ kind: 'info', text: `${m.name} stayed steady at ${m.latest.toLocaleString()} ${m.unit} over ${winLabel}.` });
      }
    }
  } else if (platformSummary.some((p) => p.latest !== null)) {
    out.push({ kind: 'info', text: 'One day of audience numbers is recorded so far. Growth trends appear once at least 2 days are collected.' });
  } else {
    out.push({ kind: 'info', text: 'No audience numbers recorded yet. The posting monitor reads connected platforms automatically while off air.' });
  }

  // 2. Top-performing post & engagement rate
  const withViews = allPosts.filter((p) => typeof p.views === 'number' && p.views > 0);
  if (withViews.length) {
    const best = withViews[0];
    const plat = PLATFORM_NAME[best.platform] || best.platform;
    const eng = best.engagementPct !== null && best.views >= 10 ? ` (${best.engagementPct}% engagement)` : '';
    out.push({ kind: 'ok', text: `Top post in ${winLabel}: "${best.title}" on ${plat} with ${best.views.toLocaleString()} views${eng}.` });
  }

  // 3. Momentum: only compare across strictly distinct dates (never split ties that share one snapshot date,
  // which would compare the top half vs bottom half of views DESC on real collector runs)
  if (withViews.length >= 4) {
    const distinctDates = [...new Set(withViews.map((p) => p.date))].sort();
    if (distinctDates.length >= 2) {
      const splitDate = distinctDates[Math.floor(distinctDates.length / 2)];
      const older = withViews.filter((p) => p.date < splitDate);
      const newer = withViews.filter((p) => p.date >= splitDate);
      if (older.length >= 2 && newer.length >= 2) {
        const avg = (arr) => arr.reduce((s, x) => s + x.views, 0) / arr.length;
        const olderAvg = avg(older);
        const newerAvg = avg(newer);
        if (olderAvg > 0) {
          const diffPct = Math.round(((newerAvg - olderAvg) / olderAvg) * 100);
          if (diffPct >= 15) {
            out.push({ kind: 'ok', text: `Recent posts are averaging ${Math.round(newerAvg).toLocaleString()} views, up ${diffPct}% compared to earlier posts (${Math.round(olderAvg).toLocaleString()}).` });
          } else if (diffPct <= -15) {
            out.push({ kind: 'warn', text: `Recent posts are averaging ${Math.round(newerAvg).toLocaleString()} views, down ${Math.abs(diffPct)}% compared to earlier posts (${Math.round(olderAvg).toLocaleString()}).` });
          }
        }
      }
    }
  }

  // 4. Actionable connection / health nudges
  const reconnect = PLATFORMS.filter((p) => states.get(p)?.state === 'needs-reconnect');
  if (reconnect.length) {
    const names = reconnect.map((p) => PLATFORM_NAME[p]).join(', ');
    out.push({ kind: 'warn', text: `Reconnect ${names} in Ujwalam Settings > Posting & growth to restore statistics.` });
  }
  const errored = PLATFORMS.filter((p) => states.get(p)?.state === 'error');
  if (errored.length) {
    const names = errored.map((p) => PLATFORM_NAME[p]).join(', ');
    out.push({ kind: 'warn', text: `Could not read ${names} on the last check; the monitor will retry automatically.` });
  }

  return out;
}

/** Read-only convenience helper for callers outside the monitor process. */
export function readGrowthView(dataDir, opts = {}) {
  let db;
  try { db = new DatabaseSync(path.join(dataDir, 'posting', DB_NAME), { readOnly: true }); } catch { return null; }
  try { return growthView(db, opts); } catch { return null; } finally { db.close(); }
}
