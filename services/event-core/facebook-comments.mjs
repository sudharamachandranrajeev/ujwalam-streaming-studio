// SPDX-License-Identifier: GPL-3.0-or-later
// Facebook Page Live comments as chat (D450 part 3). Node stdlib only (`fetch` through the Instagram module's checked
// Graph request: https only, 127.0.0.1 for a test's fake server).
//
// While Settings > Stream has a Facebook output (D453; was the flag facebook-live) and a Facebook broadcast of this run is live (its live video id is in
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
// Only a broadcast of this live session is read (review 2026-11-28): the event core must be live (opts.isLive, the action
// gate's live state) and the newest live video must have started at most START_SLACK_MS before this reader first saw the
// stream live. A left-over that an earlier stream could not end is never polled. Limit: an event core restarted more
// than START_SLACK_MS into a broadcast stops reading that broadcast's comments.
// A comment older than FIRST_SEEN_SLACK_MS before this reader first saw that live video is skipped, so a restart
// mid-stream does not read old comments again. Rate: one request per pollSec (5 s = 720 an hour), at most limit (25)
// comments each: more than that in one interval are lost. A 'rate-limited' answer waits BACKOFF_MS; a missing Page token
// is looked up again only after TOKEN_TTL_MS and a 'reauth-needed' answer waits BACKOFF_MS. Log lines only on a change.

import { createCredentialStore } from './streamerbot/credential.mjs';
import { createFacebookLive, PAGE_TARGET } from '../posting/facebook-live.mjs';
import { readSetup } from '../studio-ui/stream-setup.mjs';
import { createFlags } from '../flags/index.mjs';
import { DEFAULT_ENDPOINTS, graphBase, graphRequest, loadIgConfig } from '../posting/instagram.mjs';

const ID_RE = /^[\d_]{1,64}$/;
const TOKEN_TTL_MS = 60_000;
const BACKOFF_MS = 60_000;
const SEEN_MAX = 2000;
const START_SLACK_MS = 15 * 60_000;
const FIRST_SEEN_SLACK_MS = 60_000;

/**
 * opts: { core, dataDir, facebookOn?() (default: Settings > Stream has a Facebook output, D453), pollSec?, limit?, fetchImpl?, endpoints?, cfg?, pageStore?, readState?(), now?,
 *         setInterval?, clearInterval?, log?, isLive?() -> true when the stream is live (default: never) } (everything after flags is a test seam or a data-file value)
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
  let liveSince = null; let lastNote = '';
  // As the studio server (D453 review): only while the live plan comes from Settings > Stream (flag on, setup saved).
  const hasFacebookOutput = () => {
    if (!createFlags({ dataDir: opts.dataDir }).isOn('stream-settings')) return false;
    const r = readSetup(opts.dataDir);
    return r.exists && r.setup.outputs.some((o) => o && o.platform === 'facebook');
  };
  const note = (code) => { if (code !== lastNote) { lastNote = code; if (code) log(`[facebook-comments] ${code}`); } };

  async function pageToken() {
    if (now() - tokenAt < TOKEN_TTL_MS) return token; // a missing token is cached too: no Credential Manager call every poll
    tokenAt = now();
    try { const p = JSON.parse((await pageStore.get()) ?? 'null'); token = typeof p?.token === 'string' && p.token ? p.token : null; } catch { token = null; }
    return token;
  }

  async function poll() {
    if (stopped || busy || now() < waitUntil) return;
    let on = false;
    try { on = (opts.facebookOn ?? hasFacebookOutput)() === true; } catch { on = false; }
    let isLive = false;
    try { isLive = opts.isLive?.() === true; } catch { isLive = false; }
    if (!isLive) liveSince = null; else if (liveSince === null) liveSince = now();
    if (!on || !isLive) return;
    const live = readState()?.live ?? [];
    const last = live[live.length - 1];
    if (!last || !ID_RE.test(String(last.id))) return;
    const started = Date.parse(last.startedAt ?? '');
    if (!Number.isFinite(started) || started < liveSince - START_SLACK_MS) return; // a left-over, not this stream's broadcast
    busy = true;
    try {
      const t = await pageToken();
      if (!t) { note('no Page token (connect Facebook again)'); return; }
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
        if (Number.isFinite(at) && at < firstSeen.get(id) - FIRST_SEEN_SLACK_MS) continue; // from before this reader started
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
      note('reading');
    } catch (e) {
      st.failures++;
      if (e?.code === 'rate-limited') { st.rateLimited++; waitUntil = now() + BACKOFF_MS; }
      if (e?.code === 'reauth-needed') { token = null; tokenAt = now(); waitUntil = now() + BACKOFF_MS; }
      note(`read failed (${String(e?.code ?? 'error').slice(0, 40)})`);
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
