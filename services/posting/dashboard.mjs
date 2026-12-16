// SPDX-License-Identifier: GPL-3.0-or-later
// D540 M2 posting dashboard (user 2026-12-15): a small local web page served by the posting monitor's own process
// (monitor.mjs main; no new process). Four views: Now (what the monitor does, why it holds, the next post, an upload's
// progress and time left), Queue (what is left per platform and when), Posted (recent posts with links) and Errors
// (the reason in plain words, Retry and Clear). "Schedule now" and "Retry failed" use the same chain functions as the
// studio's Posting status card. Write actions run only on the user's click (D332, no confirm) and, where the chain
// forbids it, never while a stream is live or starting (fail closed).
//
// Security: bound to 127.0.0.1 on a random free port. A random token per monitor start, kept in memory only (never
// written or logged). <data>/posting/dashboard.json holds the port, this pid and a one-time link code (the file is
// written with mode 0600, which Windows ignores: it is protected only by the data folder's ACL, normally the user's
// profile). Each code works once and for at most CODE_TTL_MS from its own creation (an earlier code stays valid until
// then, so a click just after a refresh still works); the monitor writes a fresh one every CODE_REFRESH_MS and on each
// link request, and the studio hands out only a code with at least CODE_MIN_LIFE_MS left. /open?c=<code> starts a
// browser session: a random session id (never the token) in the cookie ujw_dash_<port> (HttpOnly, SameSite=Strict,
// Max-Age SESSION_MS, also the session's limit here; cookies ignore ports, so the name carries it, and /open expires
// every other ujw_dash_* cookie the browser sent, so old ones do not pile up; accepted: this also signs out a dashboard tab of another monitor start or port). A request whose headers are too big
// (too many cookies) gets 431 with plain words. Every other request needs
// the token (header x-ujwalam-token, tests and tools) or a live session id. A Host header other than 127.0.0.1:<port>
// or localhost:<port> is refused (DNS rebinding); Sec-Fetch-Site, when sent, must be same-origin or none. No CORS
// headers at all; any method but GET and POST gets 405. A POST also needs x-ujwalam-dash: 1, a JSON body of at most
// 4 KB and, when sent, this page's own Origin (CSRF).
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
import { pidAliveOs, readOwner } from './monitor-owner.mjs';
import { PRUNE_MS, cleanTask, reconcileTask } from '../studio-ui/tasks.mjs';
import { parseDays } from './analytics-growth.mjs';

export const DASH_NAME = 'dashboard.json';
export const TOKEN_HEADER = 'x-ujwalam-token';
export const POST_HEADER = 'x-ujwalam-dash';
/** The session cookie is named per port: browsers do not separate cookies by port. */
export const COOKIE = 'ujw_dash';
export const cookieName = (port) => `${COOKIE}_${port}`;
/** A link code works once and for at most this long; the monitor writes a fresh one this often. */
export const CODE_TTL_MS = 2 * 60 * 1000;
export const CODE_REFRESH_MS = CODE_TTL_MS / 2;
/** The studio hands out a code only with at least this much life left. */
export const CODE_MIN_LIFE_MS = 30 * 1000;
/** A browser session (cookie Max-Age and the server's own limit). */
export const SESSION_MS = 12 * 60 * 60 * 1000;
const CODES_MAX = 8;
export const SESSIONS_MAX = 8;
export const MAX_CONNECTIONS = 16;
export const MAX_HEADER_BYTES = 8192;
/** The page polls its JSON at most this often (and not at all while its tab is hidden: poller.js). */
export const POLL_MS = 5000;
export const LIST_MAX = 50;
const BODY_MAX = 4096;
const STATIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'dashboard');
const STATIC = Object.freeze({
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/dashboard.css': ['dashboard.css', 'text/css; charset=utf-8'],
  '/charts.js': ['charts.js', 'text/javascript; charset=utf-8'],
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
export function readDashboardLink(dataDir, { pidAlive = pidAliveOs, nowMs = Date.now() } = {}) {
  let j;
  try { j = JSON.parse(readFileSync(dashboardFile(dataDir), 'utf8')); } catch { return null; }
  if (!isPlain(j) || !Number.isInteger(j.port) || j.port <= 0 || j.port > 65535 || typeof j.code !== 'string' || !/^[a-f0-9]{32,64}$/.test(j.code)) return null;
  // only the posting monitor's own file: its pid is the owner record's, alive, and its code is still valid
  let owner = null; try { owner = readOwner(dataDir)?.rec ?? null; } catch { owner = null; }
  if (!Number.isInteger(j.pid) || owner?.pid !== j.pid || !pidAlive(j.pid)) return null;
  // too old (or a clock moved): { tooOld: true }, no url; the monitor's timer writes a fresh code within seconds
  if (!Number.isFinite(j.codeAt) || CODE_TTL_MS - Math.abs(nowMs - j.codeAt) < CODE_MIN_LIFE_MS) return { tooOld: true, port: j.port };
  return { url: `http://127.0.0.1:${j.port}/open?c=${j.code}`, port: j.port };
}

const same = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = Buffer.from(a); const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};
const TOO_BIG_TEXT = 'The browser sent too many cookies for 127.0.0.1. Close this tab and open the dashboard again from the Ujwalam posting icon; if this keeps happening, clear the cookies for 127.0.0.1 in the browser settings.';
/** The names of the other dashboard cookies (ujw_dash_<port>) the browser sent. */
function otherCookieNames(req, mine) {
  const out = new Set();
  for (const part of String(req.headers.cookie ?? '').split(';')) {
    const n = part.slice(0, Math.max(0, part.indexOf('='))).trim();
    if (/^ujw_dash_\d{1,5}$/.test(n) && n !== mine) out.add(n);
  }
  return [...out];
}
/** Every value of the cookie with this name (a browser may send more than one). */
function cookiesOf(req, name) {
  const out = [];
  for (const part of String(req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) out.push(part.slice(i + 1).trim());
  }
  return out;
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

/** Upload tasks in progress (the chain's task files, read only: nothing is pruned here). A file whose owner process is
 *  gone is not shown (tasks.mjs reconcileTask, D502); one with no owner (an older writer) only while it is fresh. */
export function uploadTasks(dataDir, nowMs = Date.now(), alive = pidAliveOs) {
  const dir = path.join(dataDir, 'tasks');
  let names; try { names = readdirSync(dir); } catch { return []; }
  const out = [];
  for (const n of names) {
    if (!/^upload-[A-Za-z0-9._-]+\.json$/.test(n)) continue;
    let t; try { t = cleanTask(JSON.parse(readFileSync(path.join(dir, n), 'utf8')), n.slice(0, -5)); } catch { continue; }
    if (!t) continue;
    if (t.owner) t = reconcileTask(t, nowMs, alive);
    else if (nowMs - (t.updatedAt ?? t.startedAt ?? 0) > PRUNE_MS) continue;
    if (t.state === 'running') out.push(t);
  }
  return out;
}
/** Plain words for a write refused by the live check (also shown beside the disabled buttons). */
export const LIVE_TEXT = Object.freeze({
  'stream-live': 'A stream is live or starting; posting waits until it ends.',
  'output-state-unreadable': 'Could not confirm that no stream is live, so posting waits.',
});
/** The time left from the first sample of an upload: null until 3 s of progress, 0 when done. */
export function etaOf(first, p, nowMs) {
  if (!first || !Number.isFinite(p) || p < first.p) return null;
  if (p >= 1) return 0;
  const dt = nowMs - first.at; const dp = p - first.p;
  return dt >= 3000 && dp > 0 ? Math.round(dt * (1 - p) / dp) : null;
}

/**
 * The JSON the page polls. view: the monitor's own state ({ paused, tip, passes }); flagOn(name): the feature flags.
 * timing: { first: Map } keeps the first progress sample per upload for the time left (as the studio's task panel).
 */
export function dashboardState(dataDir, { nowMs = Date.now(), view = {}, flagOn = () => true, title = () => null, timing = new Map(), blocked = null, alive = pidAliveOs } = {}) {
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

  const tasks = uploadTasks(dataDir, nowMs, alive);
  const ids = new Set(tasks.map((t) => t.id));
  for (const k of [...timing.keys()]) if (!ids.has(k)) timing.delete(k); // an upload that ended leaves no sample behind
  const uploads = tasks.map((t) => {
    const p = Number.isFinite(t.total) && t.total > 0 && Number.isFinite(t.done) ? Math.min(1, Math.max(0, t.done / t.total)) : null;
    let etaMs = null;
    if (p !== null) {
      const first = timing.get(t.id);
      if (!first || p < first.p) timing.set(t.id, { p, at: nowMs });
      else etaMs = etaOf(first, p, nowMs);
    }
    return { title: typeof t.title === 'string' ? t.title.slice(0, 120) : 'Uploading', note: typeof t.note === 'string' ? t.note.slice(0, 120) : '', progress: p, etaMs };
  });
  const tip = typeof view.tip === 'string' && view.tip ? view.tip.replace(/^Ujwalam posting: /, '') : 'starting';
  return {
    at: iso(nowMs), pollMs: POLL_MS,
    now: {
      doing: tip, paused: view.paused === true, held: /^waiting/.test(tip) || view.paused === true, passes: Number.isInteger(view.passes) ? view.passes : 0,
      autoPostOn: flagOn(POSTING_FLAG) && flagOn(AUTO_FLAG),
      // the header line: off (the Posting feature), paused, waiting (and why) or on, in the studio's words
      headline: !flagOn(POSTING_FLAG) ? { state: 'off', text: 'Off: posting is off (Ujwalam Settings > Features)' }
        : view.paused === true ? { state: 'paused', text: 'Paused' }
          : /^waiting/.test(tip) ? { state: 'held', text: `Waiting: ${tip.replace(/^waiting, /, '')}` }
            : { state: 'on', text: 'On: posts go out on time' },
      // why the write buttons are off right now (null: they work). Live or unknown: Clear still works; posting off: Clear
      // is off too (the server refuses every action then)
      blocked: !flagOn(POSTING_FLAG) ? { code: 'posting-off', text: 'Posting is off (Ujwalam Settings > Features).' } : blocked ? { code: blocked, text: LIVE_TEXT[blocked] ?? LIVE_TEXT['output-state-unreadable'] } : null,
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
 * createDashboard({ dataDir, view, liveStatus, flagOn, rules?, nowMs?, log?, random?, staticDir?, timers?, alive? })
 *   view(): the monitor's state for the Now view; liveStatus(): the outputs status the chain itself uses (async; the
 *   monitor's liveView) for the live check of write actions; flagOn(name); rules(): the rules in use or null.
 * timers: { setInterval, clearInterval } (the code refresh; tests: fakes). alive(pid): the upload task owner check.
 * -> { start() -> Promise<{ port }>, stop() -> Promise, handler(req, res), link() (a fresh one-time link), token, port,
 *      refreshCode() (what the timer runs) }
 */
export function createDashboard({ dataDir, view = () => ({}), liveStatus, flagOn = () => true, rules = () => null, analytics = null, growth = null, nowMs = Date.now, log = () => {}, random = (n) => randomBytes(n), staticDir = STATIC_DIR,
  timers = globalThis, alive = pidAliveOs }) {
  const token = random(32).toString('hex');
  // link codes, newest last: { code, at }; each valid until its own at + CODE_TTL_MS, removed when used
  let codes = [{ code: random(16).toString('hex'), at: nowMs() }];
  const newest = () => codes[codes.length - 1];
  const sessions = []; // browser sessions { sid, at }, oldest first (at most SESSIONS_MAX)
  let server = null; let port = null; let refresh = null;
  const title = createTitles(dataDir, nowMs);
  const timing = new Map();
  const statics = new Map();

  const fresh = (at) => Math.abs(nowMs() - at) <= CODE_TTL_MS; // abs: a clock moved back does not stretch a code's life
  const save = () => { if (port !== null) writePrivate(dashboardFile(dataDir), { pid: process.pid, port, code: newest().code, codeAt: newest().at }); };
  const rotate = () => {
    codes = [...codes.filter((x) => fresh(x.at)), { code: random(16).toString('hex'), at: nowMs() }].slice(-CODES_MAX);
    try { save(); } catch (e) { log(`posting dashboard: could not save the link (${String(e?.code ?? 'error')})`); }
  };
  const due = () => Math.abs(nowMs() - newest().at) >= CODE_REFRESH_MS;
  /** Uses a code: true (and it is gone) when it is one of the valid codes. */
  const takeCode = (c) => {
    const i = codes.findIndex((x) => same(c, x.code) && fresh(x.at));
    if (i < 0) return false;
    codes.splice(i, 1);
    return true;
  };
  const sessionOk = (v) => sessions.some((x) => same(v, x.sid) && Math.abs(nowMs() - x.at) <= SESSION_MS);

  const send = (res, status, body, type = 'application/json; charset=utf-8', extra = {}) => {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    res.writeHead(status, { ...SECURITY_HEADERS, 'content-type': type, 'content-length': buf.length, ...extra });
    res.end(buf);
  };
  const json = (res, status, body) => send(res, status, body);
  const hostOk = (req) => { const h = String(req.headers.host ?? ''); return port !== null && (h === `127.0.0.1:${port}` || h === `localhost:${port}`); };
  const authed = (req) => same(String(req.headers[TOKEN_HEADER] ?? ''), token) || cookiesOf(req, cookieName(port)).some(sessionOk);
  const fetchSiteOk = (req) => { const f = req.headers['sec-fetch-site']; return f === undefined || f === 'same-origin' || f === 'none'; };
  const origins = () => [`http://127.0.0.1:${port}`, `http://localhost:${port}`];

  /** -> the parsed body, null (not JSON) or 'over' (more than BODY_MAX bytes; the rest is not read). Always settles. */
  function readBody(req) {
    return new Promise((resolve) => {
      let n = 0; const parts = []; let done = false;
      const end = (v) => { if (!done) { done = true; resolve(v); } };
      req.on('data', (c) => { if (done) return; n += c.length; if (n > BODY_MAX) { end('over'); req.pause(); } else parts.push(c); });
      req.on('end', () => { try { const t = Buffer.concat(parts).toString('utf8'); end(t ? JSON.parse(t) : {}); } catch { end(null); } });
      req.on('error', () => end(null));
      req.on('close', () => end(null));
    });
  }
  const tooBig = (res) => send(res, 413, { error: 'too-large' }, 'application/json; charset=utf-8', { connection: 'close' });
  const live = async () => liveBlock(streamOnly(async () => liveStatus()));
  const liveCode = (b) => (b === null ? null : b === 'output-live' ? 'stream-live' : 'output-state-unreadable');
  const liveRefusal = (b) => ({ error: liveCode(b), text: LIVE_TEXT[liveCode(b)] });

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
      // Retry: the live check first; from here on no await, so the row is read, checked and changed in one go.
      if (route === '/api/retry') { const b = await live(); if (b) return json(res, 409, liveRefusal(b)); }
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
      if (!fetchSiteOk(req)) return send(res, 403, 'Not from another site.', 'text/plain; charset=utf-8');
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
      const route = url.pathname;
      if (req.method === 'GET' && route === '/open') {
        // The one-time link: a right code sets the session cookie and goes to the page; the code is then replaced.
        if (!takeCode(url.searchParams.get('c') ?? '')) return send(res, 403, 'This link was already used or is too old. Open the dashboard again from the Ujwalam posting icon or Ujwalam Settings.', 'text/plain; charset=utf-8');
        rotate();
        const sid = random(32).toString('hex');
        sessions.push({ sid, at: nowMs() }); while (sessions.length > SESSIONS_MAX) sessions.shift();
        const v = url.searchParams.get('v'); // the view to open (only the five names)
        // other dashboards' cookies (earlier monitor starts, other ports) are expired, so the header does not grow
        const others = otherCookieNames(req, cookieName(port)).map((n) => `${n}=; Max-Age=0; HttpOnly; SameSite=Strict; Path=/`);
        return send(res, 303, '', 'text/plain; charset=utf-8', { location: ['now', 'queue', 'posted', 'errors', 'analytics'].includes(v) ? `/#${v}` : '/',
          'set-cookie': [`${cookieName(port)}=${sid}; Max-Age=${SESSION_MS / 1000}; HttpOnly; SameSite=Strict; Path=/`, ...others] });
      }
      if (!authed(req)) return send(res, 401, 'Open the dashboard from the Ujwalam posting icon in the taskbar tray, or from Ujwalam Settings > Posting & growth.', 'text/plain; charset=utf-8');
      if (req.method === 'GET' && Object.hasOwn(STATIC, route)) return send(res, 200, staticFile(route), STATIC[route][1]);
      if (req.method === 'GET' && route === '/tokens.css') return send(res, 200, await tokensCss(), 'text/css; charset=utf-8');
      if (req.method === 'GET' && route === '/api/state') {
        let v = {}; try { v = view() ?? {}; } catch { v = {}; }
        const blocked = liveCode(await live());
        try { return json(res, 200, dashboardState(dataDir, { nowMs: nowMs(), view: v, flagOn, title, timing, blocked, alive })); } catch { return json(res, 500, { error: 'state-unavailable' }); }
      }
      if (req.method === 'GET' && route === '/api/analytics') {
        // D540 M3: the analytics collector's status per platform (state, last read, latest totals). Read only.
        if (typeof analytics !== 'function') return json(res, 404, { error: 'analytics-off' });
        try { return json(res, 200, analytics()); } catch { return json(res, 500, { error: 'analytics-unavailable' }); }
      }
      if (req.method === 'GET' && route === '/api/analytics/growth') {
        // D540 M4: windowed growth series, top posts and rule-based insights from analytics-monitor.sqlite. Read only.
        if (typeof growth !== 'function') return json(res, 404, { error: 'analytics-off' });
        const days = parseDays(url.searchParams.get('days'));
        try { return json(res, 200, growth({ days, nowMs: nowMs(), titleOf: title })); } catch { return json(res, 500, { error: 'growth-unavailable' }); }
      }
      if (req.method === 'POST' && route.startsWith('/api/')) {
        const origin = req.headers.origin;
        if (req.headers[POST_HEADER] !== '1' || (origin !== undefined && !origins().includes(origin)) || !/^application\/json\b/.test(String(req.headers['content-type'] ?? ''))) return json(res, 403, { error: 'forbidden' });
        const declared = Number(req.headers['content-length']);
        if (Number.isFinite(declared) && declared > BODY_MAX) return tooBig(res);
        const body = await readBody(req);
        if (body === 'over') return tooBig(res);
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
    /** The http server while started (its limits, for tests). */
    get server() { return server; },
    /** A fresh one-time link (the tray's "Open dashboard"), or null before start. */
    link: () => { if (port === null) return null; rotate(); return `http://127.0.0.1:${port}/open?c=${newest().code}`; },
    refreshCode: () => { if (port !== null && due()) rotate(); },
    start() {
      // a file left by an earlier monitor (crash) is removed before this one listens
      try { rmSync(dashboardFile(dataDir), { force: true }); } catch { /* replaced below */ }
      return new Promise((resolve, reject) => {
        server = createServer({ maxHeaderSize: MAX_HEADER_BYTES }, (req, res) => { void handler(req, res); });
        server.keepAliveTimeout = 2000;
        server.headersTimeout = 5_000;
        server.requestTimeout = 10_000;
        server.maxConnections = MAX_CONNECTIONS;
        server.on('clientError', (e, sock) => {
          if (!sock.writable) { sock.destroy(); return; }
          if (e?.code === 'HPE_HEADER_OVERFLOW') { sock.end(`HTTP/1.1 431 Request Header Fields Too Large\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(TOO_BIG_TEXT)}\r\nConnection: close\r\n\r\n${TOO_BIG_TEXT}`); return; }
          sock.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
        });
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          server.off('error', reject);
          server.on('error', (e) => log(`posting dashboard: server error (${String(e?.code ?? 'error').slice(0, 40)})`));
          port = server.address().port;
          rotate();
          // ticks at a quarter of the refresh time, so no code is ever handed out with less than CODE_MIN_LIFE_MS left
          refresh = timers.setInterval(() => { try { if (due()) rotate(); } catch { /* next time */ } }, CODE_REFRESH_MS / 4);
          log(`posting dashboard: listening on 127.0.0.1:${port}`);
          resolve({ port });
        });
      });
    },
    stop() {
      if (refresh !== null) { timers.clearInterval(refresh); refresh = null; }
      try { rmSync(dashboardFile(dataDir), { force: true }); } catch { /* left: its pid is dead, so it is ignored */ }
      if (!server) return Promise.resolve();
      const s = server; server = null;
      return new Promise((r) => { s.close(() => r()); s.closeAllConnections?.(); });
    },
  };
}
