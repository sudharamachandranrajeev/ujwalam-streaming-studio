// SPDX-License-Identifier: GPL-3.0-or-later
// The Facebook and Instagram outputs (D447 side path; D453, release 1.0 phase 3: normal outputs of Settings > Stream,
// set up in the output editor, no flags and no Go live ticks). Routes (studio UI server; POSTs pass its Origin + CSRF
// checks first):
//   GET  /ui/api/golive/extras                  -> { facebook: {...}, instagram: {...} } (presence, status text, names)
//   GET  /ui/api/golive/facebook/pages          -> { pages: [{ id, name, canLive }] }
//   POST /ui/api/golive/facebook/page           { pageId } -> the Page live videos go to (its token: Credential Manager)
//   POST /ui/api/golive/instagram/open          -> opens instagram.com in the browser (Live Producer: + > Live)
//   POST /ui/api/golive/instagram/paste         { server, key } (two boxes; the key may also ride on the URL's end) |
//                                               { text } -> stored in Credential Manager for the next stream
//   POST /ui/api/golive/instagram/clear         -> deletes the pasted address and key
// "On" for a start: the output is in the start's sink list (a click on one output while live), else it is switched on
// in Settings > Stream (opts.enabledOf).
// Hooks the server calls around stream.start / stream.stop (beforeStart, startFailed, streamEnded). Each action runs
// on its own click (D332). No pasted value, server address, key or token is ever in a response, a log line or a file.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { systemBrowserOpen } from '../platform-connect/index.mjs';
import { createCredentialStore } from '../event-core/streamerbot/credential.mjs';
import { createFacebookLive, facebookText, FacebookLiveError } from '../posting/facebook-live.mjs';
import { keyFreshness, loadAddon as instagramAddon, noteKeySaved } from '../outputs/instagram.mjs';
import { loadFacebookAddon } from '../outputs/facebook.mjs';
import { parseInstagramPaste, PasteError } from '../outputs/stream-url.mjs';

export const EXTRAS_FILE = path.join('outputs', 'golive-extras.json'); // D447 ticks (booleans); read only by the D453 move
/** Where Instagram Live Producer starts: instagram.com, then + (Create) > Live (Instagram help, checked 2026-11-27). */
export const INSTAGRAM_PRODUCER_URL = 'https://www.instagram.com/';
const ROUTES = new Set(['/ui/api/golive/extras', '/ui/api/golive/facebook/pages', '/ui/api/golive/facebook/page', '/ui/api/golive/instagram/open', '/ui/api/golive/instagram/paste', '/ui/api/golive/instagram/clear']);

/** How long a start waits for the Facebook clean-up after a skip (then it goes on in the background). */
export const SKIP_CLEANUP_MS = 3000;
/** The one sentence a skipped Instagram extra shows at Go live (release 1.0 phase 2). */
export const INSTAGRAM_SKIP_TEXT = 'Instagram skipped: no new stream key was pasted for this stream. Paste the new key in Settings > Stream, Instagram output.';
/** Instagram output status (D453): a fresh key, or one is needed. */
export const INSTAGRAM_READY_TEXT = 'Ready for your next stream';
export const INSTAGRAM_NEED_TEXT = 'Paste a new key: Instagram gives a new one for every live';
const FACEBOOK_SKIP = {
  'not-connected': 'Facebook skipped: Facebook is not connected. Click Connect with Facebook in Settings > Stream, Facebook output.',
  'reauth-needed': 'Facebook skipped: click Connect with Facebook again in Settings > Stream, Facebook output.',
  'not-permitted': 'Facebook skipped: click Connect with Facebook again and allow going live on your Page.',
  'no-page': 'Facebook skipped: pick your Page in Settings > Stream, Facebook output.',
  'page-not-found': 'Facebook skipped: that Page is not in your sign-in any more; pick your Page again in Settings > Stream, Facebook output.',
  'rate-limited': 'Facebook skipped: Facebook says too many requests; try again in a minute.',
  'network-error': 'Facebook skipped: Facebook could not be reached.',
  'request-timeout': 'Facebook skipped: Facebook did not answer in time.',
  'no-stream-url': 'Facebook skipped: Facebook sent no stream address.',
};
/** The one sentence a skipped Facebook extra shows at Go live, from the Facebook error code. Pure. */
export function facebookSkipText(code) {
  return FACEBOOK_SKIP[code] ?? 'Facebook skipped: Facebook did not answer as expected; try again later.';
}

export function readExtras(dataDir) {
  try {
    const j = JSON.parse(readFileSync(path.join(dataDir, EXTRAS_FILE), 'utf8'));
    return { facebook: j?.facebook === true, instagram: j?.instagram === true };
  } catch { return { facebook: false, instagram: false }; }
}
export function writeExtras(dataDir, v) {
  const f = path.join(dataDir, EXTRAS_FILE);
  mkdirSync(path.dirname(f), { recursive: true });
  const body = { facebook: v.facebook === true, instagram: v.instagram === true };
  writeFileSync(`${f}.tmp`, `${JSON.stringify(body, null, 2)}\n`);
  renameSync(`${f}.tmp`, f);
  return body;
}

/**
 * The sinks a stream.start sends, with the Facebook and Instagram ticks applied. Pure.
 * sinks: the start's list, or null (= every planned stream sink). planned: stream sink ids the host has configured.
 * -> { sinks: string[] | null, facebook: bool, instagram: bool } (facebook / instagram: that sink is in this start)
 */
export function applyExtras(sinks, planned, ticks, ids = { facebook: 'facebook', instagram: 'instagram' }) {
  const has = (id) => Array.isArray(planned) && planned.includes(id);
  const want = { facebook: ticks.facebook === true && has(ids.facebook), instagram: ticks.instagram === true && has(ids.instagram) };
  const extra = new Set([ids.facebook, ids.instagram]);
  const base = Array.isArray(sinks) ? sinks : (Array.isArray(planned) ? planned : null);
  if (base === null) return { sinks: null, ...want };
  const out = base.filter((s) => !extra.has(s));
  if (want.instagram) out.push(ids.instagram);
  if (want.facebook) out.push(ids.facebook);
  // every planned sink still in (nothing taken out): keep "all" as it was
  if (!Array.isArray(sinks) && out.length === base.length) return { sinks: null, ...want };
  return { sinks: out, ...want };
}

/** The Facebook output's status sentence (D453). st: facebook-live status() or null. Pure. */
export function facebookStatusText(st) {
  if (!st?.connected) return 'Facebook is not connected. Click Connect with Facebook.';
  if (st.scopesOk === false) return 'Your Facebook sign-in cannot go live on a Page yet. Click Connect with Facebook and allow it.';
  if (!st.page) return 'Pick the Page to go live on.';
  return `Goes live on your Page "${st.page.name}". The live video is made at each Go live.`;
}

/**
 * opts: { dataDir, facebookOn(), instagramOn() (the output is in Settings > Stream), enabledOf?(platform) -> bool (switched
 *         on there), log?, facebook? (createFacebookLive seam), igServerStore?, igKeyStore?, browserOpen?,
 *         outputLive?(id) -> 'idle'|'live'|... , templateText?() -> { title, description } }
 */
export function createLiveExtras(opts) {
  const log = opts.log ?? (() => {});
  const fbAddon = loadFacebookAddon();
  const igAddon = instagramAddon();
  let fb = opts.facebook ?? null;
  const facebook = () => (fb ??= createFacebookLive({ dataDir: opts.dataDir }));
  const igServer = opts.igServerStore ?? createCredentialStore(igAddon.target.serverRef);
  const igKey = opts.igKeyStore ?? createCredentialStore(igAddon.target.keyRef);
  const browserOpen = opts.browserOpen ?? systemBrowserOpen;
  const fbOn = () => opts.facebookOn() === true;
  const igOn = () => opts.instagramOn() === true;
  const enabledOf = (id) => { try { return opts.enabledOf?.(id) === true; } catch { return false; } };
  let fbMade = null; // the live video id of the start on its way (not secret)

  // Each status is read only when that output exists or the output editor asks for it (?for=facebook|instagram, before
  // the output is saved): no Facebook call and no key-file read for someone who uses neither (D453 review).
  async function view(asked = '') {
    const wantFb = fbOn() || asked === 'facebook';
    const wantIg = igOn() || asked === 'instagram';
    let st = null; let fbErr = null;
    if (wantFb) { try { st = await facebook().status(); } catch (e) { fbErr = facebookText(e?.code); } }
    let liveStatus = null;
    if (fbOn() && st?.page && facebook().readState().live.length) { try { liveStatus = await facebook().liveStatus(); } catch { liveStatus = null; } }
    let ig = null;
    if (wantIg) { try { ig = keyFreshness(opts.dataDir); } catch { ig = null; } }
    return {
      facebook: {
        available: fbOn(), on: fbOn() && enabledOf('facebook'), connected: st?.connected ?? false, scopesOk: st?.scopesOk ?? null,
        missing: st?.missing ?? [], page: st?.page ?? null, liveStatus, error: fbErr,
        ready: !!st?.connected && st.scopesOk !== false && !!st.page,
        text: fbErr ?? facebookStatusText(st),
      },
      instagram: {
        available: igOn(), on: igOn() && enabledOf('instagram'), pasted: !!ig && ig.fresh === true, state: ig?.state ?? 'not-pasted',
        ready: !!ig && ig.fresh === true,
        text: ig?.fresh ? INSTAGRAM_READY_TEXT : INSTAGRAM_NEED_TEXT,
      },
    };
  }

  async function handle(method, route, body, res, json) {
    if (!ROUTES.has(route)) return false;
    if (method === 'GET' && route === '/ui/api/golive/extras') { json(res, 200, await view(typeof body?.for === 'string' ? body.for : '')); return true; }
    if (method === 'GET' && route === '/ui/api/golive/facebook/pages') {
      try { json(res, 200, { pages: await facebook().listPages() }); } catch (e) { json(res, 409, { error: e?.code ?? 'error', text: facebookText(e?.code) }); }
      return true;
    }
    if (method !== 'POST') return false;
    const b = body && typeof body === 'object' ? body : {};
    if (route === '/ui/api/golive/extras') return false; // D453: no Go live ticks any more (Settings > Stream switches)
    if (route === '/ui/api/golive/facebook/page') {
      try { const p = await facebook().choosePage(String(b.pageId ?? '')); log(`[studio-ui] facebook-live: Page picked`); json(res, 200, { page: { id: p.pageId, name: p.name } }); } catch (e) { json(res, 409, { error: e?.code ?? 'error', text: facebookText(e?.code) }); }
      return true;
    }
    if (route === '/ui/api/golive/instagram/open') {
      try { await browserOpen(INSTAGRAM_PRODUCER_URL); json(res, 200, { opened: true }); } catch { json(res, 200, { opened: false, url: INSTAGRAM_PRODUCER_URL }); }
      return true;
    }
    const live = async () => { try { return (await opts.outputLive?.(igAddon.sink.id)) ?? 'idle'; } catch { return 'unknown'; } };
    if (route === '/ui/api/golive/instagram/paste') {
      let v;
      try { v = parseInstagramPaste(typeof b.text === 'string' ? b.text : { server: b.server, key: b.key }); } catch (e) {
        json(res, 400, { error: e instanceof PasteError ? e.code : 'bad-paste', text: e instanceof PasteError ? e.message : 'That paste could not be read.' }); return true;
      }
      // D520: a stopped or failed Instagram output may take a new key while the rest of the stream is live (its join card).
      if (!['idle', 'stopped', 'failed'].includes(await live())) { v = null; json(res, 409, { error: 'output-live', text: 'Instagram is live now. Stop it before pasting a new stream key.' }); return true; }
      try {
        const old = await igKey.get().catch(() => null);
        const sameKey = old !== null && old === v.key;
        await igServer.set(v.server);
        await igKey.set(v.key);
        noteKeySaved(opts.dataDir, { sameKey });
      } catch { v = null; json(res, 500, { error: 'store-failed', text: 'The stream key could not be saved in Windows Credential Manager.' }); return true; }
      v = null;
      log('[studio-ui] instagram-live: stream URL and key pasted (Instagram output)');
      json(res, 200, await view('instagram'));
      return true;
    }
    if (route === '/ui/api/golive/instagram/clear') {
      if ((await live()) !== 'idle') { json(res, 409, { error: 'output-live', text: 'Instagram is live now.' }); return true; }
      await clearInstagram();
      json(res, 200, await view('instagram'));
      return true;
    }
    return false;
  }

  async function clearInstagram() { await Promise.allSettled([igServer.delete(), igKey.delete()]); }

  /**
   * Before a stream.start goes to the host. sinks: the start's list or null; planned: configured stream sink ids.
   * -> { ok: true, sinks } | { ok: false, reason, detail }. Makes the Facebook live video when Facebook is in the start.
   */
  async function beforeStart({ sinks, planned }) {
    const ids = { facebook: fbAddon.sink.id, instagram: igAddon.sink.id };
    // D453: in this start when the start names it (one output switched on while live), else when switched on in Settings.
    const want = (k) => (Array.isArray(sinks) ? sinks.includes(ids[k]) : enabledOf(k));
    const r = applyExtras(sinks, planned, { facebook: fbOn() && want('facebook'), instagram: igOn() && want('instagram') }, ids);
    // D451 (release 1.0 phase 2): a failing Facebook or Instagram extra never blocks the start.
    // It is taken out of this start's sinks and comes back as one plain sentence; the other outputs go live.
    const skipped = [];
    let out = r.sinks;
    const drop = (id) => { out = (Array.isArray(out) ? out : (Array.isArray(planned) ? planned : [])).filter((s) => s !== id); };
    if (r.instagram) {
      let f = null; try { f = keyFreshness(opts.dataDir); } catch { f = null; }
      if (!f?.fresh) {
        drop(ids.instagram);
        skipped.push({ id: ids.instagram, reason: 'instagram-key-missing', text: INSTAGRAM_SKIP_TEXT });
        log('[studio-ui] instagram-live: skipped for this start (no new stream key pasted)');
      }
    }
    fbMade = null;
    if (r.facebook) {
      const t = (() => { try { return opts.templateText?.() ?? {}; } catch { return {}; } })();
      try {
        const made = await facebook().startLive({ title: t.title, description: t.description });
        fbMade = made.id;
        log('[studio-ui] facebook-live: live video made for this start');
      } catch (e) {
        const code = e instanceof FacebookLiveError ? e.code : 'graph-error';
        log(`[studio-ui] facebook-live: skipped for this start (${String(code).slice(0, 40)})`);
        drop(ids.facebook);
        skipped.push({ id: ids.facebook, reason: 'facebook-live-failed', code, text: facebookSkipText(code) });
        // A live video made before the failure (or a left-over) is ended and the stream key deleted (best effort).
        // Bounded (D451 review): the start never waits more than skipCleanupMs for it; it goes on in the background.
        const stop = facebook().stopLive().catch(() => null); // else ended at the next start (left-over)
        let t = null;
        const capped = await Promise.race([stop.then(() => true), new Promise((r) => { t = setTimeout(() => r(false), opts.skipCleanupMs ?? SKIP_CLEANUP_MS); })]);
        clearTimeout(t);
        if (!capped) log('[studio-ui] facebook-live: clean-up after the skip still running; the start goes on');
      }
    }
    return { ok: true, sinks: out, skipped };
  }

  /** The start did not go through (refused, stopped meanwhile or failed at the host): its Facebook live video ends. */
  async function startFailed() {
    if (!fbMade) return;
    fbMade = null;
    try { await facebook().stopLive(); } catch { /* ended at the next start (left-over) */ }
  }
  /** The start was accepted: nothing to undo any more. */
  const startAccepted = () => { fbMade = null; };

  /** Every stream stopped (Stop stream, End all): the Facebook live video ends; Instagram's one-time key is deleted. */
  async function streamEnded() {
    if (fbOn()) { try { const r = await facebook().stopLive(); if (r.ended || r.failed) log(`[studio-ui] facebook-live: ${r.ended} live video(s) ended, ${r.failed} not`); } catch { /* left-over at the next start */ } }
    if (igOn()) await clearInstagram();
  }

  return { handle, beforeStart, startFailed, startAccepted, streamEnded, view };
}
