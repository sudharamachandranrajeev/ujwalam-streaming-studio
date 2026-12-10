// SPDX-License-Identifier: GPL-3.0-or-later
// Overlay server as a child of ujwalam-host (the host supervises it: start, restart with backoff, stop).
// It runs Agent A's services/overlay-server unchanged and adds a parent-only control channel on stdin/stdout:
//   stdout: one JSON object per line, nothing else
//     {"type":"ready","staticPort":n,"feedPort":n,"envKeys":[names],"eventToken":bool,"micSource":"<audio id>"|null,
//      "campop":bool}   campop (D491): the switches are readable and the cam-pop rule is loaded (this child can pop)
//       micSource: rules.campop.voice.audioSource.id from data/effects/guards.json while the voice trigger is
//       enabled, else null; the host feeds that project audio source's meter with op "mic"
//     {"type":"reply","id":n,"ok":true,"result":{...}} | {"type":"reply","id":n,"ok":false,"error":"..."}
//     {"type":"beat"}   D491 c: a heartbeat every second from the ready line on; the host counts this child as unable
//       to pop the camera once none came for 5 s (a hung child), and the camera shows (app/host/src/overlay.h)
//     {"type":"campop","phase":"start"|"extend","source":"campop-<trigger>","durationMs":n}
//       D487: the guards admitted a camera pop (start) or a trigger lengthened the one that is up (extend); the host
//       grows / holds / shrinks the camera layer itself (app/host/src/campop.h). Sent unasked, at most once per trigger.
//   stdin: one JSON object per line from the host
//     {"id":n,"op":"effect","name":"gg","meta":{...}}   -> server.fireEffect(name, meta) (the camera pop: its own fire)
//     {"id":n,"op":"stats"}                              -> bridge.stats() plus campop: the cam-pop rule counters
//     {"op":"mic","level":0..1}                          -> rule.onMicLevel(level); fire-and-forget: no id, no reply,
//                                                           nothing on stdout. A level that is not a finite number in
//                                                           0..1 is ignored (one stderr warning per 10 s at most).
//                                                           The host sends it about every 50 ms (the legacy poll rate).
//     {"op":"campop","spikeLevel":x|null,"rects":{"h":[x,y,w,h],"v":[...]},"canvases":{"h":[w,h],"v":[w,h]}}
//                                                        -> D487: the voice threshold the user set ("Set from my voice")
//                                                           and the camera rectangle per canvas (Cam-Pop Frame page).
//                                                           Fire-and-forget like "mic"; malformed parts are dropped.
//     {"op":"hype","kind":"kill"}                       -> D491 b: rule.onHype(kind) (the spotlight: the live clipper saved
//                                                           a kill chain). Fire-and-forget like "mic". D493: also the live
//                                                           game effects (server.liveFx.onHype: hype meter, takeover or
//                                                           burst, instant replay).
//     {"op":"game","event":"kill","detector":"M5","status":"unverified","atMs":n,"seq":n,"label"?,"mode"?,"tier"?}
//                                                        -> D494: server.gameEvent(m): feed frame type 'game' (a live
//                                                           gameplay event from the live clipper; host game.event).
//                                                           Fire-and-forget; the delay from the frame grab is counted.
//     {"op":"brake","level":0..2,"maxActive"?,"budgetFactor"?,"reason"?}
//                                                        -> D494: server.setBrake(m): the effect guards calm down at
//                                                           level 2; feed frame type 'brake'. Fire-and-forget.
//   stdin closed (host gone or stopping) -> the servers stop and the process exits 0.
// No new port: only the parent can fire effects. Logs go to stderr (the host copies them, truncated, to its log).
//   node app/host/overlay/child.mjs --root <legacy dir> [--port 0] [--feed-port 0] [--events-url http://127.0.0.1:<p>/events]
//     [--data-dir <event-core data dir>]   (D491: where the feature switches are; else the profile's)
//     [--replay-dir <recordings>/replay]   (D493: the only folder the live game effects serve instant replays from)
// The event-core token, if any, comes only from UJWALAM_EVENT_CORE_API_TOKEN (the host passes it only with
// --events-url) and goes only into the one SSE request header (services/overlay-server/event-source.mjs).
import path from 'node:path';
import { createInterface } from 'node:readline';
import { resolveDataDir } from '../../../services/event-core/config.mjs';
import { createFlags } from '../../../services/flags/index.mjs';
import { DEFAULT_FLASH_MEASUREMENTS_FILE, DEFAULT_GUARDS_FILE, createMascotSpeaker, createOverlayServer, createRemoteBus, createSitrepSpeaker, readLiveState, validateFlashMeasurements, validateGuardConfig } from '../../../services/overlay-server/index.mjs';
import { createDataNotifier, createDataSource, parseJsonText } from '../../../services/common/data-reload.mjs';
import { writeTaskFile } from '../../../services/studio-ui/tasks.mjs';
import { IMAGES_DIR, NOW_PLAYING_FILE, createInstanceStore, createMtimeCache, listImages, readNowPlaying, readProfileHandles } from '../../../services/elements/index.mjs';

const STREAMERBOT_PORT = 8093; // the real Streamer.bot keeps this port; the feed must never take it
const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const warn = (m) => process.stderr.write(`overlay-child: ${String(m).slice(0, 300)}\n`);

const root = arg('--root');
if (!root) { warn('--root is required'); process.exit(64); }
const port = Number(arg('--port', '0'));
const feedPort = Number(arg('--feed-port', '0'));
for (const [k, v] of [['--port', port], ['--feed-port', feedPort]]) {
  if (!Number.isInteger(v) || v < 0 || v > 65535 || v === STREAMERBOT_PORT) { warn(`bad ${k}`); process.exit(64); }
}
const eventsUrl = arg('--events-url', '');
if (eventsUrl && !/^http:\/\/127\.0\.0\.1:[0-9]{1,5}\/[^\s]*$/.test(eventsUrl)) { warn('--events-url must be http://127.0.0.1'); process.exit(64); }
const token = process.env.UJWALAM_EVENT_CORE_API_TOKEN ?? '';
delete process.env.UJWALAM_EVENT_CORE_API_TOKEN;
if (eventsUrl && !/^[0-9a-f]{64}$/.test(token)) { warn('--events-url needs UJWALAM_EVENT_CORE_API_TOKEN'); process.exit(64); }

const bus = eventsUrl ? createRemoteBus({ url: eventsUrl, token, kinds: ['chat.', 'alert.', 'voice.', 'system.counter', 'system.livestate'], log: warn }) : undefined;
// Element uptime (D463): live now at start (overlay restart mid-stream) counts from this start; the core keeps no start time.
const liveAtStart = eventsUrl ? await readLiveState({ url: eventsUrl, token }) : null;
// Effects pass Agent A's guards (data/effects/guards.json: budget, cooldowns, regions, flash limit; D76-D83).
// Overlay feature flags (D196): read from the data dir the profile names, the same one the studio writes. No data dir
// (no profile, or a studio run with an explicit --data-dir): every overlay flag reads as off.
// D491: the host passes the event core's data dir (--data-dir); without it, the profile's. On 2026-12-05 the installed
// app had neither, so every overlay switch read as off and the camera never popped on a 90-minute stream.
const dataDirArg = arg('--data-dir', '');
if (dataDirArg && !path.isAbsolute(dataDirArg)) { warn('--data-dir must be absolute'); process.exit(64); }
// D493: the host's <recordings>/replay; the live game effects' instant replay serves only files in this folder. None:
// no replays (the other live effects still play).
const replayDirArg = arg('--replay-dir', '');
if (replayDirArg && !path.isAbsolute(replayDirArg)) { warn('--replay-dir must be absolute'); process.exit(64); }
let dataDir = null;
try { dataDir = resolveDataDir({ dataDir: dataDirArg || undefined }); } catch { dataDir = null; }
// LU2 (D324): a changed data file applies here without a restart; a broken one keeps the last good version, with a
// warning line and a notice in the studio's task area (task file in the data dir, when there is one).
const report = createDataNotifier({ dataDir, writeTask: writeTaskFile, log: warn });
let flags;
try { flags = createFlags({ dataDir, report }); } catch (e) { warn(`overlay flags off (${e.message})`); }
// Element library (D463): instances from <data>/elements/instances.json (invalidated immediately by mtime+size so
// writes show on the very next 500 ms poll), handles from the local profile (every 30 s).
const cached = (ms, read) => { let at = -Infinity; let v; return () => { const t = Date.now(); if (t - at >= ms) { at = t; try { v = read(); } catch { v = undefined; } } return v; }; };
const elementStore = createInstanceStore({ dataDir });
const elements = { instances: createMtimeCache(elementStore.file, () => elementStore.read()), handles: cached(30_000, () => readProfileHandles()),
  images: createMtimeCache(dataDir ? path.join(dataDir, IMAGES_DIR) : null, () => (dataDir ? listImages(dataDir) : new Set())), imagesDir: dataDir ? path.join(dataDir, IMAGES_DIR) : undefined,
  nowPlaying: createMtimeCache(dataDir ? path.join(dataDir, NOW_PLAYING_FILE) : null, () => (dataDir ? readNowPlaying(dataDir) : null)) };
const onCamPop = (m) => out({ type: 'campop', phase: m.phase, source: String(m.source ?? '').slice(0, 48), durationMs: m.durationMs });
// D500 SITREP voice: the line goes to the event core (speech.sitrep), which reads it through its one Speaker.bot link
// (Mute, rate limit and stale drop are applied there). No events URL: no voice (the screen line still shows).
const speak = eventsUrl ? createSitrepSpeaker({ url: eventsUrl, token }) : undefined;
const speakMascot = eventsUrl ? createMascotSpeaker({ url: eventsUrl, token }) : undefined;
const server = createOverlayServer({ root: path.resolve(root), bus, staticPort: port, feedPort, guards: true, log: warn, flags, elements, liveFx: Boolean(flags), dataDir: dataDir ?? undefined, replayDir: replayDirArg || undefined, liveSince: liveAtStart === 'live' ? Date.now() : null, onCamPop, speak, speakMascot });
const ports = await server.start();
if (ports.feedPort === STREAMERBOT_PORT || ports.staticPort === STREAMERBOT_PORT) { warn('bound to 8093; stopping'); await server.stop(); process.exit(70); }
// envKeys: the NAMES of the variables this process got (never values), so the host can show that no token came in.
const voice = server.guards?.config?.rules?.campop?.voice;
const micSource = server.rule && voice?.enabled === true && typeof voice.audioSource?.id === 'string' ? voice.audioSource.id : null;
// campop (D491): true when this child can decide camera pops (switches readable and the cam-pop rule loaded). The host
// reports it, and the UI server keeps the camera on screen while it is false: nothing could pop a hidden camera.
out({ type: 'ready', staticPort: ports.staticPort, feedPort: ports.feedPort, envKeys: Object.keys(process.env).sort().slice(0, 64), eventToken: Boolean(token), micSource, campop: Boolean(flags && server.rule) });
// D491 c heartbeat: proves this event loop still runs (a hung child cannot pop the camera, so the host shows it)
const BEAT_MS = 1000;
const beat = setInterval(() => out({ type: 'beat' }), BEAT_MS);

// Effect presets: data/effects/guards.json (budget, cooldowns, regions, pools, cam-pop) and the measured flash rates.
const guardsSrc = createDataSource({ kind: 'effect-guards', file: DEFAULT_GUARDS_FILE, parse: (t) => validateGuardConfig(parseJsonText(t)), report });
const flashSrc = createDataSource({ kind: 'flash-measurements', file: DEFAULT_FLASH_MEASUREMENTS_FILE, parse: (t) => validateFlashMeasurements(parseJsonText(t)), report });
const reloadGuards = () => {
  let cfg; let fm;
  try { cfg = guardsSrc.get(); fm = flashSrc.get(); } catch { return; } // no good version at all: keep what runs
  const r = server.reloadGuards(cfg, fm);
  if (!r.ok) warn(`effect presets not applied: ${r.why}`);
};
guardsSrc.onApply(reloadGuards);
flashSrc.onApply(reloadGuards);
const stopWatch = [guardsSrc.watch(), flashSrc.watch(), ...(flags?.watch ? [flags.watch()] : [])];
const dataStatus = () => [guardsSrc.status(), flashSrc.status(), ...(flags?.dataStatus?.() ?? [])];

// Numbers only (no names beyond effect ids): what the running guard config is, so a reload can be checked from outside.
function guardsSummary() {
  const c = server.guards?.config;
  if (!c) return null;
  return { budgetPerMinute: c.budget.maxPerMinute, queueMax: c.queue.max, effects: Object.keys(c.effects).length, cooldownMs: Object.fromEntries(Object.entries(c.effects).map(([k, v]) => [k, v.cooldownMs])) };
}

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const MIC_WARN_MS = 10_000;
let micWarnAt = -Infinity;
function onMic(m) {
  const level = m.level;
  if (typeof level !== 'number' || !Number.isFinite(level) || level < 0 || level > 1) {
    const t = Date.now();
    if (t - micWarnAt >= MIC_WARN_MS) { micWarnAt = t; warn('mic: ignored a level that is not a number in 0..1'); }
    return;
  }
  try { server.rule?.onMicLevel(level); } catch (e) { warn(`mic: ${e?.message ?? e}`); }
}
// D494: live gameplay events (counts and the delay from the frame grab to the feed; no labels kept) and the brake.
// D511: the newest checked events (name, status, times only; no label) in stats game.recent, so the studio UI server's
// automatic scenes can read the game state (services/studio-ui/auto-scenes.mjs).
const RECENT_MAX = 24;
const game = { received: 0, sent: 0, refused: 0, delays: [], recent: [] };
function onGame(m) {
  game.received++;
  const d = server.gameEvent(m);
  if (!d) { game.refused++; return; }
  game.sent++;
  game.delays.push(Date.now() - d.atMs);
  if (game.delays.length > 200) game.delays.shift();
  game.recent.push({ event: d.event, status: d.status, atMs: d.atMs, seq: d.seq });
  if (game.recent.length > RECENT_MAX) game.recent.shift();
}
function gameStats() {
  const s = [...game.delays].sort((a, b) => a - b);
  const q = (p) => (s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : null);
  return { received: game.received, sent: game.sent, refused: game.refused, delayMs: { p50: q(0.5), p95: q(0.95), max: s.length ? s[s.length - 1] : null }, recent: game.recent.map((e) => ({ ...e })) };
}
let brake = { level: 0 };
function onBrake(m) {
  try {
    const b = { level: m.level };
    for (const k of ['maxActive', 'budgetFactor']) if (m[k] !== undefined) b[k] = m[k];
    brake = server.setBrake(b);
    warn(`brake level ${brake.level}${typeof m.reason === 'string' ? ` (${m.reason.slice(0, 64)})` : ''}`);
  } catch (e) { warn(`brake: ${e?.message ?? e}`); }
}
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (!isPlain(m)) return;
  if (m.op === 'mic') { onMic(m); return; } // fire-and-forget: never a reply
  if (m.op === 'campop') { try { server.setCamPopInfo(m); } catch (e) { warn(`campop: ${e?.message ?? e}`); } return; } // D487, no reply
  if (m.op === 'hype') { // D491 b (camera spotlight), D493 (live game effects); no reply
    if (m.kind === 'kill') {
      try { server.rule?.onHype('kill'); } catch (e) { warn(`campop: ${e?.message ?? e}`); }
      try { server.liveFx?.onHype('kill'); } catch (e) { warn(`live-fx: ${e?.message ?? e}`); }
    }
    return;
  }
  if (m.op === 'game') { try { onGame(m); } catch (e) { warn(`game: ${e?.message ?? e}`); } return; } // D494, no reply
  if (m.op === 'brake') { onBrake(m); return; } // D494, no reply
  if (!Number.isInteger(m.id)) return;
  try {
    if (m.op === 'effect') {
      const meta = isPlain(m.meta) ? m.meta : {};
      out({ type: 'reply', id: m.id, ok: true, result: server.fireEffect(m.name, meta) });
    } else if (m.op === 'stats') {
      out({ type: 'reply', id: m.id, ok: true, result: { ...server.bridge.stats(), campop: server.rule ? server.rule.stats() : null, data: dataStatus(), guards: guardsSummary(), game: gameStats(), brake, sitrep: server.mission?.sitrepStats() ?? null } });
    } else {
      out({ type: 'reply', id: m.id, ok: false, error: 'unknown op' });
    }
  } catch (e) {
    out({ type: 'reply', id: m.id, ok: false, error: String(e?.message ?? e).slice(0, 200) });
  }
});
rl.on('close', () => { clearInterval(beat); for (const f of stopWatch) { try { f(); } catch { /* gone */ } } server.stop().finally(() => process.exit(0)); });
