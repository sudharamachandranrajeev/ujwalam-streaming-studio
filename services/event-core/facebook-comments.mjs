// SPDX-License-Identifier: GPL-3.0-or-later
// Facebook Page Live comments as chat (D450 part 3). Node stdlib only (`fetch` through the Instagram module's checked
// Graph request: https only, 127.0.0.1 for a test's fake server).
//
// While the flag facebook-live is on and a Facebook broadcast of this run is live (its live video id is in
// <dataDir>/outputs/facebook-live-state.json, written by services/posting/facebook-live.mjs, D447), the live video's
// comments are read every facebook.pollSec seconds (data/chat/spoken-chat.json) and each new one is ingested as
// chat.message with platform 'facebook', source 'meta'. Read only: nothing is ever posted.
//
//   GET /{live-video-id}/comments?fields=id,message,created_time,from{id,name}&order=reverse_chronological&limit=N
//
// Graph API reference, Comments edge (fields id, message, created_time, from; order chronological|reverse_chronological).
// UNVERIFIED against real Meta: whether a Page token sees every viewer's `from` (Meta may leave it out for people who
// have not allowed the app; such a comment is read as "Facebook viewer"), and the live video id being the object the
// comments hang on. The Page token comes from Credential Manager (Ujwalam/posting/facebook-page) only; it is read at
// most once a minute and never written anywhere.
//
// A comment older than the moment this reader first saw that live video is skipped, so a restart mid-stream does not
// read old comments again. Rate: one request per pollSec (5 s = 720 an hour); a 'rate-limited' answer waits 60 s.

import { createCredentialStore } from './streamerbot/credential.mjs';
import { createFacebookLive, FACEBOOK_FLAG, PAGE_TARGET } from '../posting/facebook-live.mjs';
import { DEFAULT_ENDPOINTS, graphBase, graphRequest, loadIgConfig } from '../posting/instagram.mjs';

const ID_RE = /^[\d_]{1,64}$/;
const TOKEN_TTL_MS = 60_000;
const BACKOFF_MS = 60_000;
const SEEN_MAX = 2000;

/**
 * opts: { core, dataDir, flags, pollSec?, limit?, fetchImpl?, endpoints?, cfg?, pageStore?, readState?(), now?,
 *         setInterval?, clearInterval?, log? } (everything after flags is a test seam or a data-file value)
 * -> { poll() (test seam), stats(), stop() }
 */
export function createFacebookComments(opts) {
  const now = opts.now ?? Date.now;
  const si = opts.setInterval ?? setInterval;
  const ci = opts.clearInterval ?? clearInterval;
  const log = opts.log ?? (() => {});
  const fetchImpl = opts.fetchImpl ?? fetch;
  const endpoints = { ...DEFAULT_ENDPOINTS, ...(opts.endpoints ?? {}) };
  const pageStore = opts.pageStore ?? createCredentialStore(PAGE_TARGET);
  const readState = opts.readState ?? (() => createFacebookLive({ dataDir: opts.dataDir, pageStore }).readState());
  const limit = Math.max(1, Math.min(100, opts.limit ?? 25));
  const st = { polls: 0, comments: 0, published: 0, failures: 0, rateLimited: 0 };
  const seen = new Set();
  const firstSeen = new Map(); // live video id -> ms this reader first saw it
  let token = null; let tokenAt = -Infinity; let waitUntil = 0; let busy = false; let stopped = false;

  async function pageToken() {
    if (token && now() - tokenAt < TOKEN_TTL_MS) return token;
    tokenAt = now();
    try { const p = JSON.parse((await pageStore.get()) ?? 'null'); token = typeof p?.token === 'string' && p.token ? p.token : null; } catch { token = null; }
    return token;
  }

  async function poll() {
    if (stopped || busy || now() < waitUntil) return;
    let on = false;
    try { on = opts.flags.isOn(FACEBOOK_FLAG) === true; } catch { on = false; }
    if (!on) return;
    const live = readState()?.live ?? [];
    const last = live[live.length - 1];
    if (!last || !ID_RE.test(String(last.id))) return;
    busy = true;
    try {
      const t = await pageToken();
      if (!t) return;
      const id = String(last.id);
      if (!firstSeen.has(id)) firstSeen.set(id, now());
      st.polls++;
      const j = await graphRequest(fetchImpl, 'GET', `${graphBase(endpoints, opts.cfg ?? loadIgConfig())}/${id}/comments`, {
        params: { fields: 'id,message,created_time,from{id,name}', order: 'reverse_chronological', limit, access_token: t },
      });
      const list = (Array.isArray(j?.data) ? j.data : []).slice().reverse(); // oldest first
      for (const c of list) {
        const cid = String(c?.id ?? '');
        if (!ID_RE.test(cid) || seen.has(cid)) continue;
        seen.add(cid);
        if (seen.size > SEEN_MAX) seen.delete(seen.values().next().value);
        const at = Date.parse(c?.created_time ?? '');
        if (Number.isFinite(at) && at < firstSeen.get(id) - 10_000) continue; // from before this reader started
        if (typeof c?.message !== 'string' || !c.message.trim()) continue;
        st.comments++;
        const from = c.from && typeof c.from === 'object' ? c.from : {};
        const r = opts.core.ingest({
          kind: 'chat.message', platform: 'facebook', source: 'meta', platformMessageId: cid,
          user: { platformUserId: ID_RE.test(String(from.id ?? '')) ? String(from.id) : null, displayName: typeof from.name === 'string' && from.name.trim() ? from.name : 'Facebook viewer' },
          text: c.message,
        });
        if (r?.status === 'published') st.published++;
      }
    } catch (e) {
      st.failures++;
      if (e?.code === 'rate-limited') { st.rateLimited++; waitUntil = now() + BACKOFF_MS; }
      if (e?.code === 'reauth-needed') token = null;
      log(`[facebook-comments] read failed (${String(e?.code ?? 'error').slice(0, 40)})`);
    } finally { busy = false; }
  }

  const timer = si(() => { poll().catch(() => {}); }, Math.max(2, opts.pollSec ?? 5) * 1000);
  timer?.unref?.();
  return {
    poll,
    stats: () => ({ ...st, seen: seen.size }),
    stop() { stopped = true; ci(timer); },
  };
}
