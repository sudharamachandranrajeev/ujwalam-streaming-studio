// SPDX-License-Identifier: GPL-3.0-or-later
// D540 M2 posting dashboard (user 2026-12-15): a small local web page served by the posting monitor's own process
// (monitor.mjs main; no new process). Four views: Now (what the monitor does, why it holds, the next post, an upload's
// progress and time left), Queue (what is left per platform and when), Posted (recent posts with links) and Errors
// (the reason in plain words, Retry and Clear). "Schedule now" and "Retry failed" use the same chain functions as the
// studio's Posting status card. Write actions run only on the user's click (D332, no confirm) and, where the chain
// forbids it, never while a stream is live or starting (fail closed).
//
// Security: bound to 127.0.0.1 on a random free port. A random token per monitor start, written with the port to
// <data>/posting/dashboard.json (mode 0600; on Windows the data folder's own ACL keeps other users out). Every request
// needs the token: header x-ujwalam-token, or the session cookie that the one-time link /open?c=<code> sets (HttpOnly,
// SameSite=Strict); the code changes after each use. A Host header other than 127.0.0.1:<port> or localhost:<port> is
// refused (DNS rebinding). No CORS headers at all. A POST also needs the header x-ujwalam-dash: 1 and a JSON body, and an
// Origin, when sent, must be this page's own (CSRF). The token is never logged.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeSync, fsyncSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AUTO_FLAG, liveBlock } from './auto-post.mjs';
import { QUEUE_NAME, createUploadQueue, reasonText, requestScheduleNow, retryFailedUploads, shownPublishAt, streamOnly } from './auto-chain.mjs';
import { removeQueueItem } from './auto-settings.mjs';
import { IG_QUEUE_NAME, createInstagramQueue, igNextTries, igReasonText, queueInstagramNow, readIgPacing, retryFailedInstagram } from './instagram-queue.mjs';
import { IG_FLAG } from './instagram.mjs';
import { LEDGER_NAME, POSTING_FLAG, postId } from './index.mjs';
import { postingStatus } from './posting-status.mjs';

export const DASH_NAME = 'dashboard.json';
export const TOKEN_HEADER = 'x-ujwalam-token';
export const POST_HEADER = 'x-ujwalam-dash';
export const COOKIE = 'ujw_dash';
/** The page polls its JSON at most this often (and not at all while its tab is hidden: poller.js). */
export const POLL_MS = 5000;
export const LIST_MAX = 50;
const BODY_MAX = 4096;
const STATIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'dashboard');
const STATIC = Object.freeze({
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/dashboard.css': ['dashboard.css', 'text/css; charset=utf-8'],
  '/dashboard.js': ['dashboard.js', 'text/javascript; charset=utf-8'],
  '/poller.js': ['poller.js', 'text/javascript; charset=utf-8'],
});
const SECURITY_HEADERS = Object.freeze({
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cache-control': 'no-store', 'x-frame-options': 'DENY',
});
const ID = /^[A-Za-z0-9._-]{1,64}$/;
const VIDEO_ID = /^[A-Za-z0-9_-]{6,20}$/;
const ms = (s) => { const t = typeof s === 'string' ? Date.parse(s) : NaN; return Number.isFinite(t) ? t : null; };
const iso = (t) => (t === null || t === undefined ? null : new Date(t).toISOString());
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export const dashboardFile = (dataDir) => path.join(dataDir, 'posting', DASH_NAME);

/** Written whole (temp file, then rename), readable by this user only where the file system knows modes. */
function writePrivate(file, obj) {
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = openSync(tmp, 'w', 0o600);
  try { writeSync(fd, JSON.stringify(obj)); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, file);
}

/** For the studio (UI server) and the tray: the dashboard's one-time link, or null when no dashboard of a live
 *  process is up. pidAlive: the monitor process check (the studio side has no start-time check, as monitorView). */
export function readDashboardLink(dataDir, { pidAlive } = {}) {
  let j;
  try { j = JSON.parse(readFileSync(dashboardFile(dataDir), 'utf8')); } catch { return null; }
  if (!isPlain(j) || !Number.isInteger(j.port) || j.port <= 0 || j.port > 65535 || typeof j.code !== 'string' || !/^[a-f0-9]{32,64}$/.test(j.code)) return null;
  if (pidAlive && !pidAlive(j.pid)) return null;
  return { url: `http://127.0.0.1:${j.port}/open?c=${j.code}`, port: j.port };
}

const same = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = Buffer.from(a); const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};
function cookieOf(req) {
  const raw = String(req.headers.cookie ?? '');
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === COOKIE) return part.slice(i + 1).trim();
  }
  return null;
}

// ---------------------------------------------------------------- what the page shows

/** Titles from the ledger and post.json (files only), cached for a minute. */
function createTitles(dataDir, nowMs) {
  let cache = new Map(); let at = -Infinity; let dirs = null;
  return (id) => {
    const t = nowMs();
    if (t - at > 60_000 || t < at) { cache = new Map(); dirs = null; at = t; }
    if (cache.has(id)) return cache.get(id);
    if (dirs === null) {
      dirs = new Map();
      try {
        const j = JSON.parse(readFileSync(path.join(dataDir, 'posting', LEDGER_NAME), 'utf8'));
        for (const e of Object.values(isPlain(j?.entries) ? j.entries : {})) {
          if (isPlain(e) && typeof e.sha256 === 'string' && typeof e.target === 'string' && typeof e.dir === 'string') dirs.set(postId(e), e.dir);
        }
      } catch { /* no titles: the id is shown */ }
    }
    let title = null;
    const dir = dirs.get(id);
    if (dir) { try { const p = JSON.parse(readFileSync(path.join(dir, 'post.json'), 'utf8')); if (typeof p?.title === 'string') title = p.title.slice(0, 200); } catch { title = null; } }
    cache.set(id, title);
    return title;
  };
}

/** Upload tasks in progress (the chain's task files, read only: nothing is pruned here). */
function uploadTasks(dataDir) {
  const dir = path.join(dataDir, 'tasks');
  let names; try { names = readdirSync(dir); } catch { return []; }
  const out = [];
  for (const n of names) {
    if (!/^upload-[A-Za-z0-9._-]+\.json$/.test(n)) continue;
    let t; try { t = JSON.parse(readFileSync(path.join(dir, n), 'utf8')); } catch { continue; }
    if (!isPlain(t) || t.state !== 'running') continue;
    out.push(t);
  }
  return out;
}

/**
 * The JSON the page polls. view: the monitor's own state ({ paused, tip, passes }); flagOn(name): the feature flags.
 * timing: { first: Map } keeps the first progress sample per upload for the time left (as the studio's task panel).
 */
export function dashboardState(dataDir, { nowMs = Date.now(), view = {}, flagOn = () => true, title = () => null, timing = new Map() } = {}) {
  let s = null;
  try { s = postingStatus(dataDir, { nowMs, igOn: flagOn(IG_FLAG), monitorOn: true }); } catch { s = null; }
  const yq = createUploadQueue(path.join(dataDir, 'posting', QUEUE_NAME), () => nowMs);
  let yItems = []; try { yItems = yq.items(); } catch { yItems = []; }
  let ig = null; try { ig = readIgPacing(dataDir, { nowMs }); } catch { ig = null; }
  const iItems = ig ? ig.q.items() : [];
  let tries = new Map();
  if (ig) { try { tries = igNextTries(iItems, { nowMs, gapMs: ig.gapMs, lastPostedAt: ig.q.lastPostedAt(), pc: ig.pc, liveTotal: ig.liveTotal }); } catch { tries = new Map(); } }
  const row = (platform, i, extra) => ({ platform, id: String(i.id), title: title(String(i.id)), ...extra });
  const byAt = (a, b) => (ms(a.at) ?? Infinity) - (ms(b.at) ?? Infinity);

  const queueYt = yItems.filter((i) => i.state === 'queued' || i.state === 'uploading')
    .map((i) => row('youtube', i, { state: i.state, at: shownPublishAt(i) ?? null, reason: i.reason && i.reason !== 'interrupted' ? reasonText(i.reason) : '' })).sort(byAt).slice(0, LIST_MAX);
  const queueIg = iItems.filter((i) => i.state === 'waiting' || i.state === 'posting')
    .map((i) => row('instagram', i, { state: i.state, at: iso(tries.get(i.id)?.at ?? ms(i.dueAt)), reason: i.reason ? igReasonText(i.reason) : '' })).sort(byAt).slice(0, LIST_MAX);
  const posted = [
    ...yItems.filter((i) => i.state === 'done').map((i) => row('youtube', i, { at: shownPublishAt(i) ?? i.updatedAt ?? null, url: VIDEO_ID.test(String(i.videoId ?? '')) ? `https://www.youtube.com/watch?v=${i.videoId}` : null })),
    ...iItems.filter((i) => i.state === 'done').map((i) => row('instagram', i, { at: i.postedAt ?? null, url: null })),
  ].sort((a, b) => (ms(b.at) ?? 0) - (ms(a.at) ?? 0)).slice(0, LIST_MAX);
  const errors = [
    ...yItems.filter((i) => i.state === 'failed').map((i) => row('youtube', i, { at: i.updatedAt ?? null, text: reasonText(i.reason) })),
    ...iItems.filter((i) => i.state === 'failed').map((i) => row('instagram', i, { at: i.failedAt ?? i.updatedAt ?? null, text: igReasonText(i.reason) })),
  ].sort((a, b) => (ms(b.at) ?? 0) - (ms(a.at) ?? 0)).slice(0, LIST_MAX);

  const uploads = uploadTasks(dataDir).map((t) => {
    const p = Number.isFinite(t.total) && t.total > 0 && Number.isFinite(t.done) ? Math.min(1, Math.max(0, t.done / t.total)) : null;
    let etaMs = null;
    if (p !== null) {
      const first = timing.get(t.id);
      if (!first || p < first.p) timing.set(t.id, { p, at: nowMs });
      else { const dt = nowMs - first.at; const dp = p - first.p; if (dt >= 3000 && dp > 0 && p < 1) etaMs = Math.round(dt * (1 - p) / dp); }
    }
    return { title: typeof t.title === 'string' ? t.title.slice(0, 120) : 'Uploading', note: typeof t.note === 'string' ? t.note.slice(0, 120) : '', progress: p, etaMs };
  });
  const tip = typeof view.tip === 'string' && view.tip ? view.tip.replace(/^Ujwalam posting: /, '') : 'starting';
  return {
    at: iso(nowMs), pollMs: POLL_MS,
    now: {
      doing: tip, paused: view.paused === true, held: /^waiting/.test(tip) || view.paused === true, passes: Number.isInteger(view.passes) ? view.passes : 0,
      autoPostOn: flagOn(POSTING_FLAG) && flagOn(AUTO_FLAG),
      youtube: s ? { line: s.youtube.line, next: s.youtube.nextText, nextAt: s.youtube.nextAt, read: s.youtube.readText, source: s.youtube.sourceText } : null,
      instagram: s ? { line: s.instagram.line, next: s.instagram.nextText, nextAt: s.instagram.nextAt, today: s.instagram.todayText } : null,
      uploads,
    },
    queue: { youtube: queueYt, instagram: queueIg },
    posted, errors,
  };
}

// ---------------------------------------------------------------- the server

/**
 * createDashboard({ dataDir, view, liveStatus, flagOn, rules?, nowMs?, log?, random?, staticDir? })
 *   view(): the monitor's state for the Now view; liveStatus(): the outputs status the chain itself uses (async; the
 *   monitor's liveView) for the live check of write actions; flagOn(name); rules(): the rules in use or null.
 * -> { start() -> Promise<{ port }>, stop() -> Promise, handler(req, res), link() (the one-time link), token, port }
 */
export function createDashboard({ dataDir, view = () => ({}), liveStatus, flagOn = () => true, rules = () => null, nowMs = Date.now, log = () => {}, random = (n) => randomBytes(n), staticDir = STATIC_DIR }) {
  const token = random(32).toString('hex');
  let code = random(16).toString('hex');
  let server = null; let port = null;
  const title = createTitles(dataDir, nowMs);
  const timing = new Map();
  const statics = new Map();

  const save = () => { if (port !== null) writePrivate(dashboardFile(dataDir), { pid: process.pid, port, code, atMs: nowMs() }); };
  const rotate = () => { code = random(16).toString('hex'); try { save(); } catch (e) { log(`posting dashboard: could not save the link (${String(e?.code ?? 'error')})`); } };

  const send = (res, status, body, type = 'application/json; charset=utf-8', extra = {}) => {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    res.writeHead(status, { ...SECURITY_HEADERS, 'content-type': type, 'content-length': buf.length, ...extra });
    res.end(buf);
  };
  const json = (res, status, body) => send(res, status, body);
  const hostOk = (req) => { const h = String(req.headers.host ?? ''); return port !== null && (h === `127.0.0.1:${port}` || h === `localhost:${port}`); };
  const authed = (req) => same(String(req.headers[TOKEN_HEADER] ?? ''), token) || same(cookieOf(req) ?? '', token);
  const origins = () => [`http://127.0.0.1:${port}`, `http://localhost:${port}`];

  function readBody(req) {
    return new Promise((resolve) => {
      let n = 0; const parts = []; let over = false;
      req.on('data', (c) => { n += c.length; if (n > BODY_MAX) { over = true; req.destroy(); } else parts.push(c); });
      req.on('end', () => { if (over) return resolve(null); try { const t = Buffer.concat(parts).toString('utf8'); resolve(t ? JSON.parse(t) : {}); } catch { resolve(null); } });
      req.on('error', () => resolve(null));
    });
  }
  const live = async () => liveBlock(streamOnly(async () => liveStatus()));
  const liveRefusal = (b) => ({ error: b === 'output-live' ? 'stream-live' : b, text: b === 'output-live' ? 'A stream is live or starting; posting waits until it ends.' : 'Could not confirm that no stream is live, so nothing was changed.' });

  async function action(route, body, res) {
    const keys = Object.keys(body);
    // As the studio's posting routes: with posting off nothing is changed from here.
    if (!flagOn(POSTING_FLAG)) return json(res, 409, { error: 'posting-off', text: 'Posting is off (Ujwalam Settings > Features), so nothing was changed.' });
    if (route === '/api/schedule-now') {
      if (keys.length) return json(res, 400, { error: 'bad-params' });
      if (!flagOn(POSTING_FLAG) || !flagOn(AUTO_FLAG)) return json(res, 409, { error: 'auto-post-off', text: 'Auto post is off (Ujwalam Settings > Features), so nothing is scheduled by itself.' });
      const b = await live(); if (b) return json(res, 409, liveRefusal(b));
      let cool; try { cool = requestScheduleNow(dataDir, nowMs()); } catch { return json(res, 500, { error: 'save-failed', text: 'Could not save the request; try again.' }); }
      if (cool) return json(res, 409, { error: cool.code, text: cool.text, untilAt: iso(cool.untilMs) });
      return json(res, 200, { ok: true, text: 'Asked; the next pass schedules the waiting clips.' });
    }
    if (route === '/api/retry-failed') {
      if (keys.length) return json(res, 400, { error: 'bad-params' });
      const b = await live(); if (b) return json(res, 409, liveRefusal(b));
      let yt; let ig;
      try { yt = retryFailedUploads(dataDir, nowMs(), { rules: rules() }); ig = retryFailedInstagram(dataDir, nowMs()); } catch { return json(res, 500, { error: 'save-failed', text: 'Could not save; try again.' }); }
      const n = yt.retried + ig.retried; const kept = yt.skipped + ig.skipped;
      return json(res, 200, { ok: true, youtube: yt, instagram: ig, text: n ? `Queued again: ${n}. They go out in their turn.${kept ? ` ${kept} need a fix first and keep their own row.` : ''}` : kept ? `Nothing queued again; ${kept} need a fix first.` : 'Nothing failed, so nothing to retry.' });
    }
    if (route === '/api/retry' || route === '/api/clear') {
      if (keys.some((k) => k !== 'platform' && k !== 'id') || !ID.test(String(body.id ?? '')) || (body.platform !== 'youtube' && body.platform !== 'instagram')) return json(res, 400, { error: 'bad-params' });
      const yt = body.platform === 'youtube';
      const q = yt ? createUploadQueue(path.join(dataDir, 'posting', QUEUE_NAME), () => nowMs()) : createInstagramQueue(path.join(dataDir, 'posting', IG_QUEUE_NAME), () => nowMs());
      const cur = q.get(body.id);
      if (!cur) return json(res, 404, { error: 'unknown-item', text: 'That post is no longer in the queue.' });
      if (cur.state !== 'failed') return json(res, 409, { error: 'not-failed', text: 'That post is not failed any more.' });
      if (route === '/api/clear') {
        // Clear: the failed post leaves its queue (YouTube: removed; Instagram: dropped). Nothing is deleted or sent.
        if (yt) { const r = removeQueueItem(dataDir, body.id); return r.ok ? json(res, 200, { ok: true, text: 'Cleared.' }) : json(res, 409, { error: r.code, text: r.text }); }
        q.patch(body.id, { state: 'dropped', reason: 'dropped-by-user', nextAt: null });
        return json(res, 200, { ok: true, text: 'Cleared.' });
      }
      const b = await live(); if (b) return json(res, 409, liveRefusal(b));
      if (yt) return q.retryNow(body.id) ? json(res, 200, { ok: true, text: 'Queued again; it goes out in its turn.' }) : json(res, 409, { error: 'not-retryable', text: 'That upload cannot be retried.' });
      queueInstagramNow(dataDir, body.id, nowMs());
      return json(res, 200, { ok: true, text: 'Queued again; it goes out in its turn.' });
    }
    return json(res, 404, { error: 'not-found' });
  }

  // The studio's theme colours (the user's pick, as the control page's /css/tokens.css), loaded only when the page asks;
  // a missing or broken pack gives the page's own fallback colours (dashboard.css).
  // Kept per theme id: the pack is read once (web-theme.mjs checks the id; settings.json is read raw, as the studio
  // writes it, so the studio's whole settings module is not loaded into this process).
  let css = { id: undefined, text: null };
  async function tokensCss() {
    let id; try { id = JSON.parse(readFileSync(path.join(dataDir, 'settings.json'), 'utf8'))?.ui?.theme; } catch { id = undefined; }
    if (typeof id !== 'string') id = undefined;
    if (css.text !== null && css.id === id) return css.text;
    try { const { tokensCssFor } = await import('../studio-ui/web-theme.mjs'); css = { id, text: tokensCssFor(id) ?? '' }; } catch { css = { id, text: '' }; }
    return css.text;
  }

  function staticFile(route) {
    if (!statics.has(route)) statics.set(route, readFileSync(path.join(staticDir, STATIC[route][0])));
    return statics.get(route);
  }

  async function handler(req, res) {
    try {
      if (!hostOk(req)) return send(res, 421, 'Wrong host.', 'text/plain; charset=utf-8');
      if (req.method !== 'GET' && req.method !== 'POST') return json(res, 405, { error: 'method' }); // no CORS preflight answer, ever
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
      const route = url.pathname;
      if (req.method === 'GET' && route === '/open') {
        // The one-time link: a right code sets the session cookie and goes to the page; the code is then replaced.
        if (!same(url.searchParams.get('c') ?? '', code)) return send(res, 403, 'This link was already used. Open the dashboard again from the Ujwalam posting icon or Ujwalam Settings.', 'text/plain; charset=utf-8');
        rotate();
        return send(res, 303, '', 'text/plain; charset=utf-8', { location: '/', 'set-cookie': `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/` });
      }
      if (!authed(req)) return send(res, 401, 'Open the dashboard from the Ujwalam posting icon in the taskbar tray, or from Ujwalam Settings > Posting & growth.', 'text/plain; charset=utf-8');
      if (req.method === 'GET' && Object.hasOwn(STATIC, route)) return send(res, 200, staticFile(route), STATIC[route][1]);
      if (req.method === 'GET' && route === '/tokens.css') return send(res, 200, await tokensCss(), 'text/css; charset=utf-8');
      if (req.method === 'GET' && route === '/api/state') {
        let v = {}; try { v = view() ?? {}; } catch { v = {}; }
        try { return json(res, 200, dashboardState(dataDir, { nowMs: nowMs(), view: v, flagOn, title, timing })); } catch { return json(res, 500, { error: 'state-unavailable' }); }
      }
      if (req.method === 'POST' && route.startsWith('/api/')) {
        const origin = req.headers.origin;
        if (req.headers[POST_HEADER] !== '1' || (origin !== undefined && !origins().includes(origin)) || !/^application\/json\b/.test(String(req.headers['content-type'] ?? ''))) return json(res, 403, { error: 'forbidden' });
        const body = await readBody(req);
        if (!isPlain(body)) return json(res, 400, { error: 'bad-params' });
        return await action(route, body, res);
      }
      return json(res, 404, { error: 'not-found' });
    } catch (e) {
      log(`posting dashboard: request error (${String(e?.code ?? e?.name ?? 'error').slice(0, 40)})`);
      try { if (!res.headersSent) json(res, 500, { error: 'error' }); else res.end(); } catch { /* gone */ }
    }
  }

  return {
    handler,
    get token() { return token; },
    get port() { return port; },
    /** The current one-time link (the tray's "Open dashboard"), or null before start. */
    link: () => (port === null ? null : `http://127.0.0.1:${port}/open?c=${code}`),
    start() {
      return new Promise((resolve, reject) => {
        server = createServer((req, res) => { void handler(req, res); });
        server.keepAliveTimeout = 2000;
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          port = server.address().port;
          try { save(); } catch (e) { log(`posting dashboard: could not save the link (${String(e?.code ?? 'error')})`); }
          log(`posting dashboard: listening on 127.0.0.1:${port}`);
          resolve({ port });
        });
      });
    },
    stop() {
      try { rmSync(dashboardFile(dataDir), { force: true }); } catch { /* left: its pid is dead, so it is ignored */ }
      if (!server) return Promise.resolve();
      const s = server; server = null;
      return new Promise((r) => { s.close(() => r()); s.closeAllConnections?.(); });
    },
  };
}
