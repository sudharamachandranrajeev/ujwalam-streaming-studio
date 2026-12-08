// SPDX-License-Identifier: GPL-3.0-or-later
// Follower counts read directly from each platform (user 2026-12-08, D508; flag 'live-counters', counters.mjs). Node
// stdlib only (`fetch`). Read only: nothing here ever writes to a platform.
//
//   const readDirect = buildDirectReaders({ dataDir, log });   // counters.mjs readDirect(platform, counter)
//
// One reader per platform, each: at most one request per minMs (60 s; the last value is given again in between), a
// failure backs off (1 min, doubling up to 30 min; signed out: 10 min) and gives null so the shown count stays (or the
// Streamer.bot global is read), never a guessed number. HTTPS only. Tokens come from Windows Credential Manager and live
// in memory only; they never reach a log line, an error message or a file. Log lines carry a platform and a code, and
// only when the state changes.
//
//   YouTube   channels.list statistics.subscriberCount (youtube-control.channelStats; the Google sign-in of Settings > Stream).
//   Twitch    GET https://api.twitch.tv/helix/channels/followers?broadcaster_id=<id>&first=1 -> total. Twitch reference
//             (Get Channel Followers, read 2026-12-08): needs a user access token; "If the scope is not provided, or the
//             user is not the broadcaster or a moderator for the specified channel, only the total follower count will
//             be included in the response." So the stream-key sign-in (channel:read:stream_key) is enough for `total`.
//             Token: the Sign in with Twitch refresh token (Ujwalam/connect/twitch-refresh + client id), refreshed under
//             the cross-process lock (platform-connect/token-lock.mjs) because Twitch refresh tokens are single use.
//   Instagram GET https://graph.facebook.com/<v>/<ig-user-id>?fields=followers_count (IG User reference, read
//             2026-12-08: instagram_basic + pages_read_engagement; a Page in a business portfolio may also need
//             ads_read or ads_management). Token: the Instagram Connect token (Ujwalam/posting/instagram-token), read
//             only, never renewed here (the posting job renews it).
//   Facebook  GET https://graph.facebook.com/<v>/<page-id>?fields=followers_count with the Page token of the Facebook
//             Live Page pick (Ujwalam/posting/facebook-page; Page reference, read 2026-12-08: pages_read_engagement,
//             MODERATE task on the Page). followers_count only; fan_count (likes) is a different number and never used.
//   Kick      no official endpoint gives a follower count (docs.kick.com, Channels: GET /public/v1/channels has
//             subscriber counts but no followers, read 2026-12-08), so Kick stays on the Streamer.bot global. No
//             private kick.com endpoint is ever called.

import path from 'node:path';
import { createCredentialStore } from './streamerbot/credential.mjs';
import { directReaderMap, toCount, createYoutubeSubscribersReader } from './counters.mjs';
import { DEFAULT_ENDPOINTS as CONNECT_ENDPOINTS, httpJson, TARGETS as CONNECT_TARGETS } from '../platform-connect/index.mjs';
import { createFileLock, TWITCH_LOCK_FILE } from '../platform-connect/token-lock.mjs';
import { DEFAULT_ENDPOINTS as META_ENDPOINTS, graphBase, graphRequest, loadIgConfig, TOKEN_TARGET as IG_TOKEN_TARGET } from '../posting/instagram.mjs';
import { PAGE_TARGET } from '../posting/facebook-live.mjs';

export const MIN_INTERVAL_MS = 60_000;
export const BACKOFF_MS = 60_000;
export const MAX_BACKOFF_MS = 30 * 60_000;
export const SIGNED_OUT_MS = 10 * 60_000;
const TOKEN_TTL_MS = 10 * 60_000;
const ID_RE = /^\d{1,30}$/;

class ReadError extends Error {
  constructor(code) { super(code); this.name = 'ReadError'; this.code = code; }
}
const fail = (code) => { throw new ReadError(code); };
const SIGNED_OUT = new Set(['not-signed-in', 'signed-out', 'reauth-needed', 'no-page']);

/**
 * Wraps read() -> Promise<count> with the cache, the backoff and the log rules above. -> () => Promise<count|null>.
 * opts: { platform, now?, minMs?, backoffMs?, maxBackoffMs?, signedOutMs?, log? }
 */
export function cachedReader(read, { platform, now = Date.now, minMs = MIN_INTERVAL_MS, backoffMs = BACKOFF_MS, maxBackoffMs = MAX_BACKOFF_MS, signedOutMs = SIGNED_OUT_MS, log = () => {} } = {}) {
  let last = null; let lastAt = -Infinity; let waitUntil = -Infinity; let wait = backoffMs; let state = ''; let busy = null;
  const note = (s) => { if (s !== state) { state = s; log(`[counters] ${platform} followers: ${s}`); } };
  const run = async () => {
    try {
      const v = toCount(await read());
      if (v === null) fail('no-count');
      last = v; lastAt = now(); wait = backoffMs;
      note('read from the platform');
      return v;
    } catch (e) {
      const code = typeof e?.code === 'string' && /^[a-z0-9-]{1,40}$/.test(e.code) ? e.code : 'error';
      last = null;
      if (SIGNED_OUT.has(code)) waitUntil = now() + signedOutMs;
      else { waitUntil = now() + wait; wait = Math.min(maxBackoffMs, wait * 2); }
      note(`not read (${code}); trying again later`);
      return null;
    }
  };
  return async () => {
    if (last !== null && now() - lastAt < minMs) return last;
    if (now() < waitUntil) return null;
    busy ??= run().finally(() => { busy = null; });
    return busy;
  };
}

/** Twitch follower total. deps: { clientIdStore, refreshStore, lock(fn), fetchImpl?, endpoints?, now? }. */
export function twitchFollowersRead({ clientIdStore, refreshStore, lock, fetchImpl = globalThis.fetch, endpoints = CONNECT_ENDPOINTS, now = Date.now }) {
  let tok = null; // { value, until, clientId }
  let userId = null;
  async function accessToken() {
    if (tok && now() < tok.until) return tok;
    const clientId = await clientIdStore.get().catch(() => null);
    if (!clientId) fail('not-signed-in');
    const got = await lock(async () => {
      const rt = await refreshStore.get();
      if (!rt) fail('not-signed-in');
      const r = await httpJson(fetchImpl, endpoints.twitchToken, { method: 'POST', form: { client_id: clientId, grant_type: 'refresh_token', refresh_token: rt } });
      if (r.status === 400 || r.status === 401) fail('signed-out');
      if (r.status !== 200 || typeof r.data?.access_token !== 'string' || !r.data.access_token) fail('token-failed');
      // single use: the new refresh token replaces the old one before the lock is let go
      if (typeof r.data.refresh_token === 'string' && r.data.refresh_token) await refreshStore.set(r.data.refresh_token);
      return { value: r.data.access_token, expiresIn: Number(r.data.expires_in) };
    });
    const life = Number.isFinite(got.expiresIn) && got.expiresIn > 0 ? got.expiresIn : 3600;
    tok = { value: got.value, until: now() + Math.max(60, life - 300) * 1000, clientId };
    return tok;
  }
  return async () => {
    const t = await accessToken();
    if (!userId) {
      const v = await httpJson(fetchImpl, endpoints.twitchValidate, { headers: { Authorization: `OAuth ${t.value}` } });
      if (v.status === 401) { tok = null; fail('unauthorized'); }
      if (v.status !== 200 || typeof v.data?.user_id !== 'string' || !ID_RE.test(v.data.user_id)) fail('validate-failed');
      userId = v.data.user_id;
    }
    const r = await httpJson(fetchImpl, `${endpoints.helix}/channels/followers?broadcaster_id=${userId}&first=1`, { headers: { Authorization: `Bearer ${t.value}`, 'Client-Id': t.clientId } });
    if (r.status === 401) { tok = null; userId = null; fail('unauthorized'); }
    if (r.status === 429) fail('rate-limited');
    if (r.status !== 200) fail(`http-${r.status >= 500 ? '5xx' : '4xx'}`);
    return r.data?.total;
  };
}

/** Reads a JSON value from a credential store at most once per TOKEN_TTL_MS (a missing one is looked up again then). */
function cachedSecret(store, now) {
  let v = null; let at = -Infinity;
  return {
    async get() {
      if (now() - at < TOKEN_TTL_MS) return v;
      at = now();
      let raw = null;
      try { raw = await store.get(); } catch { raw = null; }
      try { v = raw ? JSON.parse(raw) : null; } catch { v = null; }
      return v;
    },
    drop() { v = null; at = -Infinity; },
  };
}

const metaCode = (e) => (['reauth-needed', 'rate-limited', 'not-permitted', 'network-error', 'request-timeout'].includes(e?.code) ? e.code : 'graph-error');

/** Instagram professional account followers_count. deps: { tokenStore, fetchImpl?, endpoints?, cfg?, now? }. */
export function instagramFollowersRead({ tokenStore, fetchImpl = globalThis.fetch, endpoints = META_ENDPOINTS, cfg, now = Date.now }) {
  const secret = cachedSecret(tokenStore, now);
  return async () => {
    const t = await secret.get();
    if (!t || typeof t.token !== 'string' || !ID_RE.test(String(t.igUserId ?? ''))) fail('not-signed-in');
    if (!(Number(t.expiresAt) > now())) { secret.drop(); fail('reauth-needed'); }
    let j;
    try { j = await graphRequest(fetchImpl, 'GET', `${graphBase(endpoints, cfg ?? loadIgConfig())}/${t.igUserId}`, { params: { fields: 'followers_count', access_token: t.token }, ms: 15_000 }); } catch (e) {
      if (e?.code === 'reauth-needed') secret.drop();
      fail(metaCode(e));
    }
    return j?.followers_count;
  };
}

/** Facebook Page followers_count (the Facebook Live Page). deps: { pageStore, fetchImpl?, endpoints?, cfg?, now? }. */
export function facebookFollowersRead({ pageStore, fetchImpl = globalThis.fetch, endpoints = META_ENDPOINTS, cfg, now = Date.now }) {
  const secret = cachedSecret(pageStore, now);
  return async () => {
    const p = await secret.get();
    if (!p || typeof p.token !== 'string' || !p.token || !ID_RE.test(String(p.pageId ?? ''))) fail('no-page');
    let j;
    try { j = await graphRequest(fetchImpl, 'GET', `${graphBase(endpoints, cfg ?? loadIgConfig())}/${p.pageId}`, { params: { fields: 'followers_count', access_token: p.token }, ms: 15_000 }); } catch (e) {
      if (e?.code === 'reauth-needed') secret.drop();
      fail(metaCode(e));
    }
    return j?.followers_count;
  };
}

/**
 * The real readers (event-core serve, real runs only: tests pass their own readDirect). opts: { dataDir, log?,
 * youtube?: { auth, control } (the YouTube sign-in, optional), storeFor?(target), fetchImpl?, now? }.
 * -> readDirect(platform, counter)
 */
export function buildDirectReaders({ dataDir, log = () => {}, youtube = null, storeFor = (t) => createCredentialStore(t), fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  const wrap = (platform, read) => cachedReader(read, { platform, now, log });
  const map = {
    twitch: { followers: wrap('twitch', twitchFollowersRead({ clientIdStore: storeFor(CONNECT_TARGETS.twitchClientId), refreshStore: storeFor(CONNECT_TARGETS.twitchRefresh),
      lock: createFileLock(path.join(dataDir, TWITCH_LOCK_FILE)), fetchImpl, now })) },
    instagram: { followers: wrap('instagram', instagramFollowersRead({ tokenStore: storeFor(IG_TOKEN_TARGET), fetchImpl, now })) },
    facebook: { followers: wrap('facebook', facebookFollowersRead({ pageStore: storeFor(PAGE_TARGET), fetchImpl, now })) },
  };
  if (youtube?.auth && youtube?.control) map.youtube = { subscribers: createYoutubeSubscribersReader({ auth: youtube.auth, control: youtube.control, now }) };
  return directReaderMap(map);
}
