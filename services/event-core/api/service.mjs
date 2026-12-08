// SPDX-License-Identifier: GPL-3.0-or-later
// The event-core service: core + audit + action gate + Streamer.bot ingest + API (P3 E6). Node stdlib only.
//
//   const svc = await startService({ dataDir, mock: true });   // svc.port, svc.core, svc.api, await svc.stop()
//
// Read-only towards the platforms: the Streamer.bot connector is built without any send option, so its send path
// stays disabled and nothing is ever sent to a chat. Mock mode starts an in-process mock Streamer.bot on a
// random loopback port and feeds it invented chat.
//
// Stall tracer (2026-10-28): on by default. One 25 ms timer and one watchdog thread; it writes only stalls over 200 ms
// to <dataDir>/stalls.jsonl (async appends, rotated to stalls.jsonl.1 at 1 MiB, so at most about 2 MiB on disk).
// Records hold timings, counts, handle type names and audit queue numbers: no chat text, names or ids.
// opts.stallTracer: false turns it off; an object overrides { thresholdMs, maxBytes, tickMs, watchdog }.

import { createEventCore } from '../index.mjs';
import { ensureSecureDir, resolveDataDir } from '../config.mjs';
import { checkUrl, createStreamerbotConnector, DEFAULT_URL } from '../streamerbot/connector.mjs';
import { createFixtureRecorder } from '../streamerbot/anonymise.mjs';
import { credentialProvider, DEFAULT_TARGET } from '../streamerbot/credential.mjs';
import { createApiServer, newToken } from './server.mjs';
import { createServiceExecutor } from './executor.mjs';
import { publishApiFile, publishSystemFile, tokensFromEnv } from './discovery.mjs';
import { createSystemPipeServer } from './pipe.mjs';
import path from 'node:path';
import { rmSync, writeFileSync } from 'node:fs';
import { chooseLanBind } from '../../common/lan-remote.mjs';
import { createStallTracer } from '../diag/stall-tracer.mjs';
import { createFlags } from '../../flags/index.mjs';
import { createAudienceCounters } from '../counters.mjs';
import { buildDirectReaders } from '../counters-direct.mjs';
import { createYoutubeAuth } from '../../posting/oauth.mjs';
import { createYoutubeControl } from '../../platform-connect/youtube-control.mjs';
import { buildVoiceCallout } from '../voice-callout.mjs';
import { createHostLink, createLiveMarkers, loadLiveMarkerConfig } from '../live-markers.mjs';
import { createSpokenChat } from '../spoken-chat.mjs';
import { readerNoteLogger, setupPlatforms } from '../chat-readers.mjs';
import { loadDefaults } from '../spoken-chat-settings.mjs';
import { createFacebookComments } from '../facebook-comments.mjs';

export const STALL_FILE = 'stalls.jsonl';
export const REMOTE_FILE = 'remote.json'; // { address, port, prefixLen } of the LAN listener while it runs; no token
export const STALL_DEFAULTS = Object.freeze({ thresholdMs: 200, maxBytes: 1_048_576 });

/** Audit numbers for a stall record: queue depths, the last write and request. Numbers and op names only. */
export function stallContext(getCore) {
  const a = getCore()?.audit?.stats();
  if (!a) return { phase: 'start-up' };
  const ago = (t) => (t == null ? null : Math.round(performance.now() - t));
  const r2 = (x) => (x == null ? null : Math.round(x * 100) / 100);
  return {
    audit: {
      queued: a.queuedAudit + a.queuedRaw + a.queuedDedupe + a.queuedActions,
      inflight: a.inflightAudit + a.inflightRaw + a.inflightDedupe + a.inflightActions, batches: a.batches, failed: a.failed ?? null,
      lastWrite: a.lastWrite ? { agoMs: ago(a.lastWrite.postedAt), ackMs: r2(a.lastWrite.ackMs), workerMs: r2(a.lastWrite.workerMs), rows: a.lastWrite.rows } : null,
      lastOp: a.lastOp ? { op: a.lastOp.op, agoMs: ago(a.lastOp.startedAt), ms: r2(a.lastOp.ms) } : null,
    },
  };
}

/** Live markers (F6, flag 'live-markers'): built only when a host markers token is given (opts.hostToken; the launcher
 *  passes UJWALAM_HOST_MARKERS_TOKEN, see cli.mjs serve; the host lets that role call marker.add and mixer.list only). The host is found through opts.hostDiscovery (default <dataDir>/host.json).
 *  Any failure here is a log line and the service runs without markers. Returns the producer or null. */
export function startLiveMarkers({ core, dataDir, opts, out }) {
  if (opts.liveMarkers === false) return null;
  const token = opts.hostToken;
  if (!opts.liveMarkers?.host && (token === undefined || token === null || token === '')) { out('[serve] live markers: off (no host token)'); return null; }
  try {
    const config = loadLiveMarkerConfig();
    const host = opts.liveMarkers?.host ?? createHostLink({ discoveryFile: opts.hostDiscovery ?? path.join(dataDir, 'host.json'), token, timeoutMs: config.audio.hostTimeoutMs });
    const flags = opts.liveMarkers?.flags ?? createFlags({ dataDir });
    const lm = createLiveMarkers({ bus: core.bus, flags, host, config, log: out });
    out("[serve] live markers: ready; flag 'live-markers' is read every second (default off)");
    return lm;
  } catch (e) {
    out(`[serve] warn: live markers not started (${String(e?.message ?? 'error').slice(0, 80)})`);
    return null;
  }
}

/** Spoken chat (D450) and Facebook Page Live comments: started only when opts.chatExtras is true (cli serve passes it
 *  for real runs; tests and mock mode never), so nothing here ever reaches a real Speaker.bot or Meta from a test.
 *  opts.chatExtras may also be an object of test seams: { spoken?: createSpokenChat opts, facebook?: opts | false }.
 *  Any failure is a log line. Returns { spoken, facebook, stop() }. */
export function startChatExtras({ core, dataDir, opts, out, readerState }) {
  const none = { spoken: null, facebook: null, stop() {} };
  if (!opts.chatExtras) return none;
  const seams = typeof opts.chatExtras === 'object' ? opts.chatExtras : {};
  let spoken = null; let facebook = null;
  try {
    // readerState (review 2026-11-29): at a swap hand-off the connector may be connected already, before this subscribes
    spoken = createSpokenChat({ bus: core.bus, dataDir, log: out, readerState, ...(seams.spoken ?? {}) });
    out('[serve] spoken chat: ready (Settings > Chat; read every 250 ms)');
  } catch (e) { out(`[serve] warn: spoken chat not started (${String(e?.message ?? 'error').slice(0, 80)})`); }
  if (seams.facebook !== false) {
    try {
      const fb = loadDefaults().facebook ?? {};
      facebook = createFacebookComments({ core, dataDir, flags: createFlags({ dataDir }), pollSec: fb.pollSec, limit: fb.limit, log: out,
        // the action gate's live state: no reads off air
        isLive: () => core.actions?.state?.()?.liveState === 'live', ...(seams.facebook ?? {}) });
    } catch (e) { out(`[serve] warn: Facebook comments not started (${String(e?.message ?? 'error').slice(0, 80)})`); }
  }
  return { spoken, facebook, stop() { spoken?.stop(); facebook?.stop(); } };
}

/** opts: { dataDir?, port?, systemPipe? (false = no system pipe), mock?, url?, allowRemote? (E8-15: ws:// to a non-loopback host), credential?, noFixtures?, noStreamerbot?, env?, limits?, chatIntervalMs?, seed?, out?(line),
 *          stallTracer?: false | { thresholdMs?, maxBytes?, tickMs?, watchdog? }, core?: createEventCore overrides,
 *          hostToken?, hostDiscovery?, liveMarkers?: false | { host?, flags? },
 *          counters?: false | { flags?, config? } (test seams),
 *          remote?: { token (64 hex), address? (preferred LAN address), port? (0 = random), interfaces? (test seam) } } */
export async function startService(opts = {}) {
  const out = opts.out ?? (() => {});
  if (opts.url !== undefined) checkUrl(opts.url, { allowRemote: opts.allowRemote === true }); // before anything starts
  const dataDir = resolveDataDir({ dataDir: opts.dataDir });
  // re-protects an existing directory and everything already in it too (review E8-06)
  const { created, protection: dataDirProtection } = ensureSecureDir(dataDir);
  if (dataDirProtection === 'acl-failed') throw new Error('could not restrict the data directory to the current user (ACL_FAILED)');

  let core;
  // Started first, so start-up is covered too.
  const tracer = opts.stallTracer === false ? null : createStallTracer({
    ...STALL_DEFAULTS, ...(opts.stallTracer && typeof opts.stallTracer === 'object' ? opts.stallTracer : {}),
    file: path.join(dataDir, STALL_FILE), label: 'event-core', stallsOnly: true, context: () => stallContext(() => core),
  });
  const executor = createServiceExecutor({ getCore: () => core, mock: opts.mock === true });
  try {
    core = createEventCore({ dataDir, audit: { dataDir }, actions: { executor }, ...(opts.out ? { log: opts.out } : {}), ...(opts.core ?? {}) });
  } catch (e) { await tracer?.stop(); throw e; }
  await core.ready; // audit open + last dedupe window loaded (E7)
  const closeCoreOnFail = async (e) => { try { await core.audit?.close(); } catch { /* ignore */ } await tracer?.stop(); throw e; };

  let envTokens;
  try { envTokens = tokensFromEnv(opts.env ?? process.env); } catch (e) { return closeCoreOnFail(e); }
  const tokens = envTokens ?? { api: newToken(), system: newToken() };

  let sb = null;
  let voice = null; // D489: speech-to-text matcher; counts only, never the words said
  const speechRef = { spoken: null }; // D500: speech.sitrep reaches spoken chat once the chat extras have started
  const api = createApiServer({
    core, tokens, port: opts.port ?? 0, limits: opts.limits, speech: () => speechRef.spoken,
    status: () => (sb ? { streamerbot: { state: sb.state(), received: sb.stats().received, published: sb.stats().published, reconnects: sb.stats().reconnects }, ...(voice ? { voice: voice.stats() } : {}) } : {}),
  });
  let addr;
  try { addr = await api.listen(); } catch (e) { return closeCoreOnFail(e); }

  let file;
  try { file = publishApiFile({ dataDir, port: addr.port, tokens: envTokens ? null : tokens }); } catch (e) { await api.close(); return closeCoreOnFail(e); }
  core.audit.recordSystem({ subtype: 'api-start', source: 'api', verdict: 'ok', detail: { port: addr.port, mock: opts.mock === true } });

  // System pipe (E8-03 follow-up): panic for the supervisor on a listener a TCP flood cannot reach. Windows only; off
  // with opts.systemPipe === false. If its owner-only DACL cannot be verified it is not opened (fail closed) and the
  // service runs without it; the TCP API is unaffected.
  let pipe = null;
  let sysFile = null;
  if (opts.systemPipe !== false && process.platform === 'win32') {
    const p = createSystemPipeServer({ core, token: tokens.system, status: api.status });
    try {
      await p.listen();
      sysFile = publishSystemFile({ dataDir, pipe: p.path });
      pipe = p;
      core.audit.recordSystem({ subtype: 'system-pipe-start', source: 'system', verdict: 'ok', detail: { protection: p.stats().protection } });
    } catch (e) {
      await p.close();
      out(`[serve] warn: system pipe not started (${e?.code ?? 'error'}); panic stays available in-process and over the API`);
      core.audit.recordSystem({ subtype: 'system-pipe-start', source: 'system', verdict: 'error', detail: { code: String(e?.code ?? 'error').slice(0, 40) } });
    }
  }

  // LAN listener (D327 IN1, "Allow remote connections"): only when opts.remote is given (the launcher passes it only
  // when the user turned the setting on and the 'integrations' flag is on). Default: none. No private IPv4 address on
  // this machine, or any bind failure: a log line and no listener (never a wider bind).
  let remoteApi = null;
  let remoteInfo = null;
  if (opts.remote) {
    const bind = chooseLanBind({ preferred: opts.remote.address, interfaces: opts.remote.interfaces });
    if (!bind) out('[serve] remote connections: off (no private LAN address on this machine)');
    else {
      const r = createApiServer({ core, remote: { bind, token: opts.remote.token }, port: opts.remote.port ?? 0, limits: opts.limits, status: () => ({}) });
      try {
        const a = await r.listen();
        remoteApi = r;
        remoteInfo = { address: a.host, port: a.port, prefixLen: bind.prefixLen };
        writeFileSync(path.join(dataDir, REMOTE_FILE), JSON.stringify(remoteInfo)); // address and port only, never the token
        out(`[serve] remote connections: listening on ${a.host}:${a.port} (same subnet /${bind.prefixLen} only, pairing token)`);
        core.audit.recordSystem({ subtype: 'remote-start', source: 'system', verdict: 'ok', detail: { prefixLen: bind.prefixLen } });
      } catch (e) {
        await r.close();
        out(`[serve] warn: remote connections not started (${e?.code ?? 'error'})`);
      }
    }
  }

  let mockSb = null;
  let chatTimer = null;
  if (opts.noStreamerbot !== true) {
    let url = opts.url ?? DEFAULT_URL;
    let getPassword = async () => null;
    if (opts.mock) {
      const { startMockStreamerbot } = await import('../../../tools/mock/mock-streamerbot.mjs');
      const { createChatSource } = await import('../../../tools/mock/mock-chat.mjs');
      mockSb = await startMockStreamerbot();
      url = mockSb.url;
      const src = createChatSource({ seed: opts.seed ?? 1 });
      chatTimer = setInterval(() => { if (mockSb.clientCount() > 0) mockSb.emit(src.next()); }, opts.chatIntervalMs ?? 1000);
      chatTimer.unref?.();
    } else if (process.platform === 'win32') {
      getPassword = credentialProvider(opts.credential ?? DEFAULT_TARGET);
    }
    let recorder = null;
    if (!opts.noFixtures && !opts.mock) { try { recorder = createFixtureRecorder({ dir: dataDir }); } catch { recorder = null; } }
    try { voice = opts.voice === false ? null : buildVoiceCallout({ core, flags: opts.voice?.flags ?? createFlags({ dataDir }), log: out }); } catch (e) { out(`[serve] warn: voice callouts off (${String(e?.message ?? 'error').slice(0, 80)})`); voice = null; }
    sb = createStreamerbotConnector({ core, url, allowRemote: opts.allowRemote === true, getPassword, recorder, voice, voiceSyncMs: opts.voice?.syncMs, wantedPlatforms: setupPlatforms(dataDir), onNote: readerNoteLogger(out, url) });
    sb.start();
  }
  const liveMarkers = startLiveMarkers({ core, dataDir, opts, out });
  const chatExtras = startChatExtras({ core, dataDir, opts, out, readerState: () => sb?.state?.() ?? null });
  speechRef.spoken = chatExtras.spoken;
  // Audience counters (D250, flag 'live-counters'): read directly from YouTube, Twitch, Instagram and Facebook on real
  // runs (D508, counters-direct.mjs; each only when signed in) + read-only Streamer.bot GetGlobal polls as the fallback
  // (Twitch, Kick); any failure leaves them off.
  let counters = null;
  let ytCountersControl = null;
  if ((sb || opts.counters?.readDirect) && opts.counters !== false) {
    try {
      const flags = opts.counters?.flags ?? createFlags({ dataDir });
      let readDirect = opts.counters?.readDirect;
      if (!readDirect && opts.chatExtras) {
        const ytAuth = createYoutubeAuth({ browserOpen: async () => { throw new Error('sign-in runs from the studio'); } });
        ytCountersControl = createYoutubeControl({ accessToken: () => ytAuth.accessToken() });
        readDirect = buildDirectReaders({ dataDir, log: out, youtube: { auth: ytAuth, control: ytCountersControl } });
      }
      counters = createAudienceCounters({ core, readGlobal: sb ? (n) => sb.readGlobal(n) : undefined, readDirect, flags, config: opts.counters?.config, log: out });
      counters.start();
    } catch (e) { out(`[serve] warn: audience counters not started (${String(e?.message ?? 'error').slice(0, 80)})`); counters = null; }
  }

  let stopped = false;
  return {
    core, api, tokens, dataDir, port: addr.port, apiFile: file, dataDirProtection, dataDirCreated: created,
    systemPipe: pipe, systemFile: sysFile, remoteApi, remote: remoteInfo,
    mockStreamerbot: mockSb, streamerbot: () => sb, liveMarkers, chatExtras, counters, stallTracer: tracer, stallFile: tracer ? path.join(dataDir, STALL_FILE) : null,
    async stop() {
      if (stopped) return;
      stopped = true;
      if (chatTimer) clearInterval(chatTimer);
      liveMarkers?.stop();
      speechRef.spoken = null;
      chatExtras.stop();
      counters?.stop();
      ytCountersControl?.close();
      sb?.stop();
      if (mockSb) await mockSb.close();
      core.audit.recordSystem({ subtype: 'api-stop', source: 'api', verdict: 'ok' });
      await pipe?.close();
      sysFile?.remove();
      if (remoteApi) { await remoteApi.close(); rmSync(path.join(dataDir, REMOTE_FILE), { force: true }); }
      await api.close();
      file.remove();
      await core.audit.close();
      await tracer?.stop();
    },
  };
}
