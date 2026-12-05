// SPDX-License-Identifier: GPL-3.0-or-later
// Stream preset checks (D486): after a preset is loaded (or on "Check again"), one row per platform (YouTube H, YouTube V,
// Twitch, Kick, Facebook, Instagram) and one per part of this computer (video encoders, bots), each OK, Warning or
// Problem with plain sentences. Nothing here goes live or sends video:
//   - limits: services/outputs/validate.mjs against data/platforms (the same plan toPlan makes for Start stream);
//   - stream key: present or not (readiness.mjs credentialFacts: the value is dropped at once, never logged or shown);
//     YouTube: the key for the size it streams at (D385/D454 key names);
//   - server reachable: a TCP connect, and for rtmps the TLS handshake, to the ingest host; no key, no stream, no data;
//   - Twitch: the server Twitch suggests (its public ingest list, platform-connect) next to the stored one; the speed
//     test is never run here (it is the user's click, stream-preset-routes.mjs);
//   - Kick: key and server address present only (Kick goes through Streamer.bot, D2);
//   - YouTube: the stream that key belongs to and the event bound to it (read-only API calls, signed in only);
//   - video encoders: the host's NVENC probe (encoders.probe) while nothing runs, else "checked at Go live";
//   - bots: Streamer.bot and Speaker.bot answer on their ports (a plain TCP connect);
//   - GPU scheduling (D488 f): the Windows HAGS state the host reads (host.info hags), with where to change it; OK always.
// deps (each replaceable in tests): { store(ref) -> { get() }, reach(url, ms) -> bool, twitchSuggested() -> url|null,
//   ytInfo(keyRefs) -> Map|null (null: not signed in), encoders(need) -> { available, started }, tcp(port, ms) -> bool,
//   botPorts: { streamerbot, speakerbot }, hags() -> host.info hags | null }
import net from 'node:net';
import tls from 'node:tls';
import { validate } from '../outputs/validate.mjs';
import { loadAddon as instagramAddon } from '../outputs/instagram.mjs';
import { credentialFacts } from './readiness.mjs';
import { LIMIT_CODES, keySizeLabel, toPlan } from './stream-setup.mjs';
import { hagsLine } from './hags.mjs';
import { PAGE_TARGET as FACEBOOK_PAGE_TARGET } from '../posting/facebook-live.mjs';

export const PLATFORM_ROWS = Object.freeze([
  { id: 'youtube-h', label: 'YouTube H', platform: 'youtube', canvas: 'H' },
  { id: 'youtube-v', label: 'YouTube V', platform: 'youtube', canvas: 'V' },
  { id: 'twitch', label: 'Twitch', platform: 'twitch', canvas: 'H' },
  { id: 'kick', label: 'Kick', platform: 'kick', canvas: 'H' },
  { id: 'facebook', label: 'Facebook', platform: 'facebook', canvas: 'H' },
  { id: 'instagram', label: 'Instagram', platform: 'instagram', canvas: 'V' },
]);
const RANK = { ok: 0, warning: 1, problem: 2 };
const WORD = { ok: 'OK', warning: 'Warning', problem: 'Problem' };
const REACH_MS = 4000;

/** TCP connect (rtmp) or TLS handshake (rtmps) to an ingest address. Sends no key and no stream. -> true | false */
export function reachServer(url, timeoutMs = REACH_MS) {
  let u;
  try { u = new URL(url); } catch { return Promise.resolve(false); }
  const secure = u.protocol === 'rtmps:';
  if (!secure && u.protocol !== 'rtmp:') return Promise.resolve(false);
  const port = Number(u.port) || (secure ? 443 : 1935);
  return new Promise((resolve) => {
    let done = false;
    const s = secure ? tls.connect({ host: u.hostname, port, servername: u.hostname }) : net.connect({ host: u.hostname, port });
    const end = (v) => { if (done) return; done = true; clearTimeout(t); s.destroy(); resolve(v); };
    const t = setTimeout(() => end(false), timeoutMs);
    s.once(secure ? 'secureConnect' : 'connect', () => end(true));
    s.once('error', () => end(false));
  });
}

const hostOf = (url) => { try { return new URL(url).hostname.toLowerCase(); } catch { return null; } };
const mbps = (kbps) => `${Math.round(kbps / 100) / 10} Mbps`;
const rowOf = (base, items) => {
  const status = items.reduce((w, i) => (RANK[i.status] > RANK[w] ? i.status : w), 'ok');
  return { ...base, status, word: WORD[status], text: items.map((i) => i.text).join(' ') };
};

/** Reads a stored server address and keeps only its host and scheme (never logged). -> { present, host?, url? } */
async function serverOf(store, ref) {
  if (!ref) return { present: false };
  let v = null;
  try { v = await store(ref).get(); } catch { v = null; }
  if (typeof v !== 'string' || !v) return { present: false };
  const out = { present: true, host: hostOf(v), url: v };
  v = null;
  return out;
}

/**
 * Runs every check for a setup. -> { rows: [{ id, label, status, word, text }], computer: [...same], at }
 * opts: { options, platforms, canvases, deps, now }
 */
export async function runPresetChecks(setup, { options, platforms, canvases, deps = {}, now = () => new Date() } = {}) {
  const { config, targets } = toPlan(setup, { options, canvases, platforms, recordName: null, upscale: true });
  const res = validate(config, platforms);
  const sinkById = new Map(config.sinks.map((s) => [s.id, s]));
  const rungBySink = new Map();
  for (const r of res.rungs) for (const s of r.sinks) rungBySink.set(s, r);
  const facts = async (ref) => { try { return ref ? (await credentialFacts(deps.store(ref))).present : false; } catch { return false; } };
  const reach = deps.reach ?? reachServer;
  const labelOf = new Map();
  for (const o of setup.outputs ?? []) labelOf.set(o.id, PLATFORM_ROWS.find((r) => r.platform === o.platform && r.canvas === o.canvas)?.label ?? o.name);

  // YouTube: one read-only call for every YouTube key in the plan (signed in only).
  const ytRefs = [];
  for (const row of PLATFORM_ROWS.filter((r) => r.platform === 'youtube')) {
    const o = pickOutput(setup, row);
    const ref = o && targets[o.id]?.keyRef;
    if (ref) ytRefs.push(ref);
  }
  let yt = null; let ytError = false;
  if (ytRefs.length && deps.ytInfo) { try { yt = await deps.ytInfo(ytRefs); } catch { ytError = true; } }
  let twitchSuggested;
  const suggested = async () => {
    if (twitchSuggested === undefined) { try { twitchSuggested = (await deps.twitchSuggested?.()) ?? null; } catch { twitchSuggested = null; } }
    return twitchSuggested;
  };

  const rows = [];
  for (const row of PLATFORM_ROWS) {
    const base = { id: row.id, label: row.label };
    const o = pickOutput(setup, row);
    if (!o) { rows.push(rowOf(base, [{ status: 'warning', text: 'Not in your outputs: add it under Outputs to stream there.' }])); continue; }
    const items = [];
    if (o.enabled === false) items.push({ status: 'warning', text: 'Switched off: it does not go live until you switch it on.' });
    const sink = sinkById.get(o.id);
    if (!sink) {
      items.push({ status: 'warning', text: row.canvas === 'V' ? 'Left out: portrait outputs need "Main + portrait canvas".' : 'Left out of the stream plan.' });
      rows.push(rowOf(base, items));
      continue;
    }
    // limits (validate.mjs; the setup page refuses the same codes)
    const errs = res.errors.filter((e) => e.sink === o.id);
    const lims = res.warnings.filter((w) => w.sink === o.id && LIMIT_CODES.includes(w.code));
    for (const e of errs) items.push({ status: 'problem', text: `Over a ${row.label.split(' ')[0]} limit: ${e.message}.` });
    for (const w of lims) items.push({ status: 'problem', text: `Over a ${row.label.split(' ')[0]} limit: ${w.message}.` });
    const r = rungBySink.get(o.id);
    if (r && !errs.length && !lims.length) {
      const shared = r.sinks.filter((s) => s !== o.id).map((s) => labelOf.get(s) ?? s);
      items.push({ status: 'ok', text: `${r.w}x${r.h} at ${r.fps} fps, ${mbps(r.bitrate)}: within the limits.${shared.length ? ` Shares one encode with ${shared.join(', ')}.` : ''}` });
    }
    if (row.id === 'youtube-h' && r) {
      // D486 note: YouTube's own 1080p60 recommendation is higher; a lower bitrate is accepted (a notice at most, UNVERIFIED)
      const rec = platforms.youtube?.videoBitrateKbps?.recommendedByResolution?.value?.[`${Math.min(r.w, r.h)}p${r.fps}`];
      if (Number.isInteger(rec) && r.bitrate < rec) items.push({ status: 'warning', text: `YouTube may say ${mbps(r.bitrate)} is low for ${Math.min(r.w, r.h)}p${r.fps} (it suggests ${mbps(rec)}); the stream still goes out.` });
    }
    const t = targets[o.id] ?? {};
    await keyAndServer(row, o, t, items);
    rows.push(rowOf(base, items));
  }

  async function keyAndServer(row, o, t, items) {
    if (row.platform === 'facebook') {
      // 2026-12-05 stream test: this branch used to answer OK always, so a missing key went unflagged until the host refused it.
      // The address and key are made at Go live only when a Facebook Page is connected (its token is stored); otherwise they must
      // be saved. Presence only: no value is read into this function.
      const [k, s, page] = await Promise.all([facts(t.keyRef), facts(t.serverRef), facts(FACEBOOK_PAGE_TARGET)]);
      if (k && s) items.push({ status: 'ok', text: 'Key and server address stored.' });
      else if (page) items.push({ status: 'ok', text: 'Its address and key are made at each Go live from your connected Facebook Page.' });
      else if (o.enabled === false) items.push({ status: 'warning', text: 'No stream key or server address stored yet: set them in Settings > Connections before you switch it on.' });
      else items.push({ status: 'problem', text: `${!k && !s ? 'No stream key and no server address' : !k ? 'No stream key' : 'No server address'} saved: set ${!k && !s ? 'them' : 'it'} in Settings > Connections before Go live.` });
      return;
    }
    if (row.platform === 'kick') {
      const [k, s] = await Promise.all([facts(t.keyRef), facts(t.serverRef)]);
      items.push(k && s ? { status: 'ok', text: 'Key and server address stored.' }
        : { status: 'problem', text: `${!k && !s ? 'No key and no server address' : !k ? 'No stream key' : 'No server address'} stored: set them in Settings > Connections.` });
      items.push({ status: 'ok', text: 'Kick goes through Streamer.bot, so only the key and server are checked here.' });
      return;
    }
    if (row.platform === 'instagram') {
      let a = null;
      try { a = instagramAddon(); } catch { a = null; }
      const [k, srv] = await Promise.all([facts(a?.target?.keyRef), serverOf(deps.store, a?.target?.serverRef)]);
      if (!k || !srv.present) { items.push({ status: 'warning', text: 'Paste this broadcast\'s address and key at Go live: Instagram makes new ones for each broadcast.' }); return; }
      const ok = await reach(srv.url);
      items.push(ok ? { status: 'ok', text: `Address and key stored; the server ${srv.host} answers. Instagram makes new ones for each broadcast, so check they are this one's.` }
        : { status: 'warning', text: `The stored server ${srv.host ?? ''} does not answer; paste this broadcast's address and key at Go live.` });
      return;
    }
    if (row.platform === 'youtube') {
      const label = keySizeLabel(t.keyRef, options);
      items.push(await facts(t.keyRef) ? { status: 'ok', text: `Uses your ${label} stream key.` }
        : { status: 'problem', text: `YouTube streams at ${label} here and needs your ${label} stream key. Paste it in Settings > Stream.` });
      const url = (platforms.youtube?.ingest?.value?.servers ?? []).find((s) => s.id === t.server)?.url;
      if (url) items.push(await reach(url) ? { status: 'ok', text: `The YouTube server ${hostOf(url)} answers.` } : { status: 'problem', text: `The YouTube server ${hostOf(url)} does not answer: check the internet connection.` });
      const info = yt?.get?.(t.keyRef);
      if (ytError) items.push({ status: 'warning', text: 'YouTube could not be asked about this stream now.' });
      else if (!deps.ytInfo || yt === null) items.push({ status: 'warning', text: 'Sign in to YouTube in Settings > Connections to check the stream and its event.' });
      else if (!info?.found) items.push({ status: 'warning', text: 'YouTube lists no stream with this key: check it is the key from YouTube Studio.' });
      else {
        const ev = info.broadcast ? `its event is ${info.broadcast.lifeCycle ?? 'set up'}` : 'no event is bound to it yet (one is made or picked at Go live)';
        items.push({ status: 'ok', text: `YouTube knows this key (stream ${info.streamStatus ?? 'status unknown'}); ${ev}.` });
      }
      return;
    }
    if (row.platform === 'twitch') {
      const [k, srv, sug] = await Promise.all([facts(t.keyRef), serverOf(deps.store, t.serverRef), suggested()]);
      items.push(k ? { status: 'ok', text: 'Stream key stored.' } : { status: 'problem', text: 'No stream key stored: set it in Settings > Connections.' });
      if (!srv.present) {
        items.push({ status: 'problem', text: `No server address stored${sug ? `; Twitch suggests ${hostOf(sug)}` : ''}. Set it in Settings > Connections.` });
        return;
      }
      items.push(await reach(srv.url) ? { status: 'ok', text: `Your server ${srv.host} answers.` } : { status: 'problem', text: `Your server ${srv.host} does not answer: check the internet connection or pick another server.` });
      if (!sug) items.push({ status: 'warning', text: 'Twitch\'s server list could not be read now, so the nearest server was not compared.' });
      else if (hostOf(sug) !== srv.host) items.push({ status: 'warning', text: `Twitch suggests ${hostOf(sug)} as your nearest server; yours is ${srv.host}. Change it in Settings > Connections if the stream drops frames.` });
      else items.push({ status: 'ok', text: 'It is the server Twitch suggests for you.' });
    }
  }

  // ---- this computer ----
  const computer = [];
  const need = res.rungs.filter((r) => r.sinks.some((s) => sinkById.get(s) && setup.outputs.some((o) => o.id === s && o.enabled !== false)) && (r.encoder ?? 'nvenc') === 'nvenc').length;
  const enc = { id: 'encoders', label: 'Video encoders' };
  if (!need) computer.push(rowOf(enc, [{ status: 'ok', text: 'No NVIDIA encoder needed by the switched-on outputs.' }]));
  else if (!deps.encoders) computer.push(rowOf(enc, [{ status: 'warning', text: `${need} NVIDIA encoders are needed; they are checked when you go live.` }]));
  else {
    let p = null; let why = '';
    try { p = await deps.encoders(need); } catch (e) { why = String(e?.message ?? e); }
    if (!p) computer.push(rowOf(enc, [{ status: 'warning', text: /active|busy|running/i.test(why) ? `${need} NVIDIA encoders are needed; they are checked when you go live (something is running now).` : `${need} NVIDIA encoders are needed; they could not be checked now and are checked when you go live.` }]));
    else if (p.available === false) computer.push(rowOf(enc, [{ status: 'problem', text: 'No NVIDIA encoder found: the stream would use the slower software encoder.' }]));
    else if (p.started >= need) computer.push(rowOf(enc, [{ status: 'ok', text: `${need} NVIDIA encoders needed; ${p.started} could start.` }]));
    else computer.push(rowOf(enc, [{ status: 'problem', text: `${need} NVIDIA encoders needed but only ${p.started} could start. Close other apps that record or stream, or switch an output off.` }]));
  }
  const bots = { id: 'bots', label: 'Streamer.bot and Speaker.bot' };
  const bitems = [];
  for (const [id, name] of [['streamerbot', 'Streamer.bot'], ['speakerbot', 'Speaker.bot']]) {
    const port = deps.botPorts?.[id];
    if (!Number.isInteger(port)) { bitems.push({ status: 'warning', text: `${name}: no port set in Settings > Integrations.` }); continue; }
    let up = false;
    try { up = await deps.tcp(port, 1500); } catch { up = false; }
    bitems.push(up ? { status: 'ok', text: `${name} answers.` } : { status: 'warning', text: `${name} does not answer: start it before you go live.` });
  }
  computer.push(rowOf(bots, bitems));
  // D488 f: Hardware-accelerated GPU scheduling, read by the host (never changed here): information only, so OK
  let hagsInfo = null;
  try { hagsInfo = deps.hags ? await deps.hags() : null; } catch { hagsInfo = null; }
  computer.push(rowOf({ id: 'hags', label: 'GPU scheduling' }, [{ status: 'ok', text: hagsLine(hagsInfo).text }]));
  return { rows, computer, at: now().toISOString() };
}

/** The output a row checks: the switched-on one of that platform and canvas, else any of them. */
function pickOutput(setup, row) {
  const all = (setup.outputs ?? []).filter((o) => o.platform === row.platform && o.canvas === row.canvas);
  return all.find((o) => o.enabled !== false) ?? all[0] ?? null;
}
