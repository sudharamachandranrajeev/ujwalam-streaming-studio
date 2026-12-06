// SPDX-License-Identifier: GPL-3.0-or-later
// Event-core SSE client, for running the overlay server as its own process. Node stdlib only (node:http).
//
// This process is a trusted server-side consumer: it holds the event-core API token (from the environment, never
// from a URL and never written to a file) and sends it only in the Authorization header of its one request to the
// event core. The overlay pages talk to the bridge, never to the event core, and the bridge never forwards the token.
// The object returned has the same subscribe() shape as the in-process bus, so bridge.attach(remoteBus) works.
// The request goes through node:http, not fetch: fetch adds Sec-Fetch-* headers and the event core refuses those as
// browser requests (D62; found in the first alpha run: the stream was refused with 403 and retried forever).
import http from 'node:http';

const RETRY_MIN = 500;
const RETRY_MAX = 10_000;

// fetch-shaped GET over node:http: resolves { ok, status, body } where body is the response stream (async iterable).
export function httpGet(url, { headers = {}, signal } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'GET', headers, signal, agent: false }, (res) => {
      resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, body: res });
    });
    req.on('error', reject);
    req.end();
  });
}

/** opts: { url: 'http://127.0.0.1:<port>/events', token, kinds?: string[], fetchFn?, log? } */
export function createRemoteBus(opts) {
  const fetchFn = opts.fetchFn ?? httpGet;
  const handlers = new Set();
  const state = { connected: false, events: 0, badFrames: 0, reconnects: 0 };
  let abort = null;
  let stopped = true;
  let retry = RETRY_MIN;

  const url = new URL(opts.url);
  if (opts.kinds?.length) url.searchParams.set('kinds', opts.kinds.join(','));

  function dispatch(frame) {
    let ev;
    try { ev = JSON.parse(frame.data); } catch { state.badFrames++; return; }
    if (!ev || typeof ev !== 'object' || typeof ev.kind !== 'string') { state.badFrames++; return; }
    state.events++;
    for (const h of handlers) { try { h(ev); } catch { /* one handler must not stop the stream */ } }
  }

  async function run() {
    while (!stopped) {
      abort = new AbortController();
      try {
        const res = await fetchFn(url, { headers: { Authorization: `Bearer ${opts.token}`, Accept: 'text/event-stream' }, signal: abort.signal });
        if (!res.ok || !res.body) { res.body?.destroy?.(); throw new Error(`status ${res.status}`); }
        state.connected = true;
        retry = RETRY_MIN;
        const dec = new TextDecoder();
        let buf = '';
        for await (const chunk of res.body) {
          buf += dec.decode(chunk, { stream: true });
          let i;
          while ((i = buf.search(/\r?\n\r?\n/)) !== -1) {
            const block = buf.slice(0, i);
            buf = buf.slice(i).replace(/^\r?\n\r?\n/, '');
            let data = '';
            for (const line of block.split(/\r?\n/)) if (line.startsWith('data:')) data += line.slice(5).replace(/^ /, '');
            if (data) dispatch({ data });
          }
        }
      } catch (e) {
        if (stopped) return;
        opts.log?.(`event stream: ${e.name === 'AbortError' ? 'aborted' : 'lost'}; retry in ${retry} ms`); // never the token or a body
      }
      state.connected = false;
      if (stopped) return;
      state.reconnects++;
      await new Promise((r) => setTimeout(r, retry).unref?.());
      retry = Math.min(retry * 2, RETRY_MAX);
    }
  }

  return {
    // Like the in-process bus, `kinds` (prefixes) limits what a handler sees (D250: system.counter must not reach the
    // chat handlers); none = every event the stream carries.
    subscribe({ kinds, handler }) {
      const prefixes = kinds == null ? [] : [].concat(kinds);
      const h = prefixes.length ? (ev) => { if (prefixes.some((p) => ev.kind.startsWith(p))) handler(ev); } : handler;
      handlers.add(h);
      return () => handlers.delete(h);
    },
    start() { if (stopped) { stopped = false; run(); } },
    stop() { stopped = true; abort?.abort(); },
    stats: () => ({ ...state }),
  };
}

/** One JSON-RPC call to <events origin>/rpc over node:http (no Sec-Fetch-* headers). Resolves the result, or null on
 *  any failure (refused, timeout, error answer). The token goes only in the Authorization header; nothing is logged. */
export function rpcCall({ url, token, method, params, timeoutMs = 2000 }) {
  return new Promise((resolve) => {
    let rpc;
    try { rpc = new URL('/rpc', url); } catch { resolve(null); return; }
    if (rpc.hostname !== '127.0.0.1' || rpc.protocol !== 'http:') { resolve(null); return; }
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    const req = http.request(rpc, { method: 'POST', agent: false, timeout: timeoutMs,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, (res) => {
      const chunks = []; let n = 0;
      res.on('data', (b) => { n += b.length; if (n <= 16_384) chunks.push(b); });
      res.on('end', () => { try { const j = JSON.parse(Buffer.concat(chunks).toString('utf8')); finish(j && 'result' in j ? j.result : null); } catch { finish(null); } });
      res.on('error', () => finish(null));
    });
    req.on('timeout', () => { req.destroy(); finish(null); });
    req.on('error', () => finish(null));
    req.end(body);
  });
}

/**
 * D500 SITREP voice: speak({ text, atMs }) asks the event core (speech.sitrep) to read the line through its one
 * Speaker.bot link, which applies Mute, the one-line-per-20-s limit and the stale drop. One call at a time: a line
 * that comes while one is on its way is dropped (the next game moment brings a fresh one). -> promise of { ok, reason }.
 * opts: { url: events URL, token, call? (test seam: rpcCall) }
 */
export function createSitrepSpeaker({ url, token, call = rpcCall }) {
  let busy = false;
  return async function speak({ text, atMs }) {
    if (busy) return { ok: false, reason: 'busy' };
    busy = true;
    try {
      const r = await call({ url, token, method: 'speech.sitrep', params: { text, atMs } });
      return r && typeof r === 'object' ? { ok: r.ok === true, reason: typeof r.reason === 'string' ? r.reason.slice(0, 32) : undefined } : { ok: false, reason: 'no-answer' };
    } finally { busy = false; }
  };
}

/**
 * Mascots voice: speak({ text, voice, atMs }) asks the event core (speech.mascot) to read a templated mascot line
 * through its Speaker.bot link using the mascot's configured voice alias. -> promise of { ok, reason }.
 */
export function createMascotSpeaker({ url, token, call = rpcCall }) {
  let busy = false;
  return async function speakMascot({ text, voice, atMs }) {
    if (busy) return { ok: false, reason: 'busy' };
    busy = true;
    try {
      const params = { text, atMs };
      if (typeof voice === 'string' && voice.trim()) params.voice = voice.trim();
      const r = await call({ url, token, method: 'speech.mascot', params });
      return r && typeof r === 'object' ? { ok: r.ok === true, reason: typeof r.reason === 'string' ? r.reason.slice(0, 32) : undefined } : { ok: false, reason: 'no-answer' };
    } finally { busy = false; }
  };
}

/**
 * Element uptime after an overlay restart (D463): the event core's current live state, read once with core.status
 * (read only) at <events origin>/rpc. The core keeps no "live since" time, so a stream that is live now counts from
 * this read (the restart), never a guessed earlier time. -> 'live' | 'offline' | 'unknown' | null (no answer).
 * opts: { url: events URL, token, fetchFn?, timeoutMs? }. The token goes only in the Authorization header.
 */
export async function readLiveState({ url, token, fetchFn = globalThis.fetch, timeoutMs = 2000 }) {
  try {
    const rpc = new URL('/rpc', url);
    if (rpc.hostname !== '127.0.0.1' || rpc.protocol !== 'http:') return null;
    const res = await fetchFn(rpc.href, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'core.status', params: {} }), signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const s = (await res.json())?.result?.live?.liveState;
    return s === 'live' || s === 'offline' || s === 'unknown' ? s : null;
  } catch { return null; }
}
