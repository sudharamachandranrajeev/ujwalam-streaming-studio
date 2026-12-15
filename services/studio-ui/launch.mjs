// SPDX-License-Identifier: GPL-3.0-or-later
// One-command launcher: event core, libobs host (when present) and the studio UI server, then the browser.
// Usage: node services/studio-ui/launch.mjs [--data-dir DIR] [--mock] [--no-open] [--host-exe PATH] [--fake-host] [--allow-devices] [--outputs PLAN.json] [--stop-on-stdin] [--ui-port N]
//                                           [--alpha [--rebuild-alpha] [--profile FILE] [--live] [--feedback-dir DIR]
//                                                    [--hotkey-panic C] [--hotkey-feedback C] [--hotkey-marker C]]
//
// --shell qt|browser (P5a; qt is the default since D277): the Qt studio shell (out/studio/build/ujwalam-studio.exe,
// npm run build:studio) opens instead of the browser. It gets the UI URL and the one-time launch key by environment
// only (shellSpawnSpec), no host or event-core token. Closing its window does not stop the studio (a stream keeps
// running); Ctrl-C here stops everything. When the shell is not built the browser opens as before. --shell browser
// opens the web control page instead.
// Tokens: the launcher makes the event-core api/system tokens and a host token, passes them to the children by
// environment (never argv, never printed). The UI server gets only the api token, never the system token. The browser
// is opened on /login?k=<one-time launch key>; the key is not printed.
// Process priority: children inherit Normal (nothing here lowers it); the event core also sets itself to Normal.
// Host: started when its exe and OBS runtime resolve (app/host/lib/config.mjs) and --fake-host is not given. The host
// token goes by environment to the host and the UI server only; the discovery file is <event-core data dir>/host.json.
// Host stdout/stderr go to <data dir>/logs/host-<stamp>.log (the newest 10 are kept). --host-exe may name a .mjs file,
// which runs under this Node (the fake host of the launcher tests).
//
// --alpha (npm run alpha; Alpha 0 day 1): the host starts with native H and V previews (--preview h,v), browser layers
// and the overlay server child (--allow-browser --overlay-root <cfg.overlayRoot> --overlay-script
// app/host/overlay/child.mjs) fed by the event core's /events (--overlay-events-url; the event-core api token goes
// to the host by environment, D91, and the host passes it only to that child). The project is
// <data dir>/projects/alpha.project.json (services/studio-ui/alpha.mjs): loaded unchanged when it exists, else built
// from the Default H (+ Default V) presets; --rebuild-alpha moves the old one to projects/_old/ and builds again.
// With --allow-devices the roles (game capture, facecam, mic) are matched from devices.list (never guessed); without
// it the device layers are placeholders. --profile names the profile (default data/profile.local.json).
//
// Alpha 0 day 2 wiring (D152 host config): at every alpha start the launcher writes <data dir>/host-config.json
// (owner-only, atomic; edits are overwritten) with hotkeys on (Ctrl+Alt+P/F/M), replay autostart 60 s while live or
// recording only (onAirOnly), feedbackDir
// = --feedback-dir (default <repo>/feedback, the same folder the UI server's feedback form reads) and
// eventCore.systemFile = <data dir>/system.json (written by the event core), and passes --host-config. The event-core
// system token goes to the host by environment only (UJWALAM_EVENT_CORE_SYSTEM_TOKEN; the host reads it, removes it
// from its environment and uses it only for panic's actions.panic). --hotkey-panic / --hotkey-feedback /
// --hotkey-marker COMBO|off replace a default combo (e.g. when another program already holds Ctrl+Alt+M).
// --live (alpha only): configure the real-output plan data/outputs/alpha-live.json and start the host with
// --allow-live. Without it no real target is configured (an --outputs plan with real targets is refused). Nothing
// starts streaming at launch: the user's Start stream click stays the start gate (D332). At start the launcher
// prints per sink keyPresent / urlPresent from outputs.status (never a key or URL), the hotkeys and the replay state.
// Private test stream options (all need --alpha --live):
//   --sinks youtube-h,youtube-v,twitch[,kick]  which REAL sinks of the plan are configured (default: all of them);
//       the recording always stays. A rung left without sinks is not created.
//   --twitch-bandwidth-test  the host runs with --twitch-bandwidth-test: twitch sinks connect with
//       "?bandwidthtest=true" appended to the stored key at connect time (never stored, never printed). The launcher
//       stops (exit 1) unless outputs.status shows bandwidthTest true on every twitch sink.
//   --test-stream-minutes N [--test-sink-minutes id=M,...]  arms the live-test guard (live-guard.mjs, budget
//       data/outputs/guard/live-test-budget.json). The guard never starts anything: it waits for the first stream started
//       by the user (Start stream), then stops ALL outputs after N minutes (exit 0) or at once when a
//       destination fails or drops frames past the budget (exit 4), writes <data dir>/logs/live-test-<stamp>.json
//       and .txt (no keys, URLs or error text) and ends the session. id=M stops only that sink after M minutes.
// UJWALAM_ALPHA_FEEDBACK_PROBE=1 (tests and evidence; only with --no-open): after start the launcher calls
// feedback.capture once, waits for its replay saves, logs in to its own UI server with the unused one-time key and
// prints whether the feedback form lists the moment.
//
// Crash recovery (Alpha 0 day 3): after the host has started, an exit the launcher did not ask for (a non-zero exit
// code; code 0 means the host shut itself down and ends the session) restarts it with the same argv and environment
// after a bounded backoff (2 s, 5 s, 10 s), at most HOST_RESTART_MAX times in HOST_RESTART_WINDOW_MS; one more exit
// in that window stops everything (exit code 3), writes a diagnostics bundle to <data dir>/diag/ and reports it.
// After a restart: the alpha project is loaded again (unchanged file), a recording that was running (record sinks
// seen starting/live/retrying by the outputs.status poll, every UJWALAM_HOST_WATCH_MS, default 2000) is started again
// (a new .mkv file; the old one stays playable, mkv is crash-safe) and a marker (source api) records the restart.
// Streams (D303 proposed, flag stream-recovery, off by default; stream-recovery.mjs): with the flag on, the stream
// sinks that were live before the crash are started again when this launcher's go-live authority is armed (it owns
// it in memory; the UI server arms it after a Start stream click and revokes it before Stop / End all, over
// the IPC channel), the restarted host is ready within maxGapMs of the crash and the recovery limit
// (data/live/recovery.json) is not reached; never a sink that was not live, never after Stop / End all, never after a
// launcher restart (a new launcher has a new, unarmed authority). The decision and the stream.start run in the
// authority's serialized section; a Stop that arrives meanwhile is answered after it, and the launcher stops the
// restarted sinks again. Every decision is logged, written to <data dir>/live/stream-recovery.json (shown on
// the control page) and to the marker. With the flag off streams are NOT restarted (start them by hand). Every exit is a line in
// <data dir>/logs/host-crashes.jsonl; <data dir>/logs/host-snapshot.json holds host.info / host.status / outputs
// presence flags for the diagnostics bundle (tools/diag/bundle.mjs). UJWALAM_HOST_RESTART_BACKOFF_MS overrides the
// backoff (tests).

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { HostClient } from '../../app/host/lib/client.mjs';
import { hostExeName, overlayRootProblem, resolveConfig as resolveHostConfig } from '../../app/host/lib/config.mjs';
import { applyPending, listSpecs as listPluginSpecs, pluginRootFor } from '../plugins/index.mjs'; // D512 amended
import { loadFileIntoHost } from '../../app/host/lib/project.mjs';
import { SYSTEM_FILE, writeSecretFileAtomic } from '../event-core/api/discovery.mjs';
import { createBots, loadBotConfig } from '../bots/index.mjs';
import { resolveDataDir } from '../event-core/config.mjs';
import { createFlags, migrateFeatureSettings } from '../flags/index.mjs';
import { loadDevicePresets, matchRoles, overrideProblems } from '../project/device-roles.mjs';
import { hudCoverage, loadHudZones } from '../project/hud-zones.mjs';
import { loadProject } from '../project/store.mjs';
import { libraryDirOf } from '../project/scene-music.mjs';
import { userLooksDir } from '../project/looks.mjs';
import { APP_DATA_DIR, alphaBases, alphaFile, buildAlphaProject, prepareAlphaProject, readProfile, stampOf, upgradeAlphaFile, upgradePresets } from './alpha.mjs';
import { placeholderRoles, rebindPlaceholders } from '../project/rebind-roles.mjs';
import { upgradeScenes } from '../project/scene-upgrades.mjs';
import { createRecordClips, isLive, isRecording, PROCESS_CLIPS_LIVE_FLAG, pythonIn } from './record-clips.mjs';
import { STORAGE_FLAG, createStorage } from './storage.mjs';

const STORAGE_TIDY_EVERY_MS = 60 * 60_000; // the automatic storage tidy's timer (user 2026-12-04: clear soon after posting)
import { hasExited, killChildTree } from '../common/kill-tree.mjs';
import { createPostChain } from '../posting/auto-chain.mjs';
import { createPostingSwitch, passGuard as postingPassGuard } from '../posting/posting-switch.mjs';
import { LAUNCHER_LINK_ENV, installedRoot, keepPostingQueue, serveKeepPosting } from '../posting/monitor-autostart.mjs';
import { createLearningSignals } from '../learning/signals.mjs';
import { clipsFolder, folderProblem, readSettings, replaysFolder, SETTINGS_FILE } from './user-settings.mjs';
import { hostCleanGameplay } from './clean-gameplay.mjs';
import { createStatCache } from '../common/stat-cache.mjs';
import { createWorkerSlot } from './worker-slot.mjs';
import { createModelGate } from './downloads.mjs';
import { createMediaInfo } from '../project/media-info.mjs';
import { rpc } from './backends.mjs';
import { collectDiag, CRASH_LOG_FILE, outputsSafe, SNAPSHOT_FILE } from '../../tools/diag/bundle.mjs';
import { writeZip } from '../../tools/package/zip.mjs';
import { createFront } from '../supervisor/front.mjs';
import { createInstallChannel } from '../supervisor/install-channel.mjs';
import { createEventCoreSlot, createStudioSlot, createUiSlot } from '../supervisor/slots.mjs';
import { refuseReason, SERVICES } from '../supervisor/swap.mjs';
import { loadReadinessConfig, nvencMissing } from './readiness.mjs';
import { acceptHost, createStartGate, createUpdates, hostArgsFor, hostEntryProblem, outputsBusy, partFor, readRelease, rejectHost, serveUpdates, serviceRootProblem, takeStartupHost } from '../supervisor/updates.mjs';
import { EXE as STUDIO_EXE, qtDir as studioQtDir } from '../../app/studio/tools/build.mjs';
import { appendRecoveryEvent, createLiveAuthority, labelsOf, loadRecoveryConfig, recoveryPolicy, RECOVERY_FLAG, serveAuthority, SESSION_ENV, waitStreamsUp, writeAuthorityMirror } from './stream-recovery.mjs';
import { ALPHA_LIVE_PLAN, LIVE_START_FILE, livePlanFile, planLive, writeLiveStart } from './stream-apply.mjs';
import { createHostWatch, driverResets, driverResetText, HOST_WATCH_FLAG, incidentTask, loadHostWatchConfig, staleText } from './host-watch.mjs';
import { writeTaskFile } from './tasks.mjs';
import { loadAddon as instagramAddon } from '../outputs/instagram.mjs';
import { loadFacebookAddon } from '../outputs/facebook.mjs';
import { migrateLiveExtras } from './live-extras-migrate.mjs';
import { migrateStreamSize } from './stream-size-migrate.mjs';
import { createFaceRateSync, createLagPause, LAG_PAUSE_REASON } from './lag-pause.mjs';
import { createLogTail, createStreamQuality, STREAM_QUALITY_FLAG } from './stream-quality.mjs';
import { createHostPriority, HOST_PRIORITY_FLAG } from './host-priority.mjs';
import { createLoadLog } from './load-log.mjs';
import { BRAKE_REASON, createBrakeSender, createStreamBrake, writeBrakeState } from './stream-brake.mjs';
import { createStoryGate, loadStoriesConfig } from '../posting/stories.mjs';
import { botUrl, integrationsInEffect } from './integrations.mjs';
import { INTEGRATIONS_FLAG, STREAM_SETTINGS_FLAG } from './settings-routes.mjs';
import { GUARD_ABORT_EXIT, LIVE_TEST_BUDGET, loadBudget, MAX_TEST_MINUTES, parseMinutes, parseSinkMinutes, runGuard } from './live-guard.mjs';
import { createStartupClock } from './startup-clock.mjs';

// Last session's unfinished clip jobs wait this long after a start (record-clips.mjs resumeHoldMs).
const CLIP_RESUME_HOLD_MS = Math.max(0, Number(process.env.UJWALAM_CLIP_RESUME_HOLD_MS ?? 60_000) || 0);
// The live clipper and the face worker start this long after the host is ready (UJWALAM_WORKER_START_DELAY_MS: tests).
const WORKER_START_DELAY_MS = Math.max(0, Number(process.env.UJWALAM_WORKER_START_DELAY_MS ?? 10_000) || 0);

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
// LU3 service swap (D337): off by default; read once at start (the fronts must exist before the services start).
export const SERVICE_SWAP_FLAG = 'service-swap';
const hex = (n) => randomBytes(n).toString('hex');
export const HOST_LOGS_KEPT = 10;
export const HOST_CONFIG_FILE = 'host-config.json';
// The --live plan (livePlanFile, ALPHA_LIVE_PLAN) lives in stream-apply.mjs since D387: the UI server's runtime apply of a
// saved Settings > Stream setup plans exactly as this start does.
export { ALPHA_LIVE_PLAN, livePlanFile };
/**
 * The plan for this start, so that a refused live plan never keeps the studio from opening (2026-11-13: flag
 * instagram-live on with no Instagram server address stored stopped every start, exit 1, no window). planOnce({
 * instagramOn }) -> { file, planned } (throws when refused). Live: Instagram Live is an add-on, so without it the rest of
 * the live plan is tried; a live plan still refused opens the studio with recordPlan() (no stream targets). Each step
 * is logged with its reason. Not live (an explicit --outputs or the record plan): a refusal throws as before.
 */
export async function planForStart({ live, instagramOn, facebookOn = false, planOnce, recordPlan, log }) {
  try {
    return await planOnce({ instagramOn, facebookOn });
  } catch (e) {
    if (!live) throw e;
    log(`WARNING: live plan refused: ${e.message}`);
    // Add-ons are left out one at a time (Instagram first, then Facebook too), so one that does not fit never stops the rest.
    const tries = [];
    if (instagramOn) tries.push({ instagramOn: false, facebookOn, text: 'Instagram Live' });
    if (facebookOn) tries.push({ instagramOn: false, facebookOn: false, text: instagramOn ? 'Instagram Live and Facebook Live' : 'Facebook Live' });
    for (const t of tries) {
      try {
        const r = await planOnce({ instagramOn: t.instagramOn, facebookOn: t.facebookOn });
        log(`WARNING: ${t.text} left out of this start (reason above); the other outputs are ready`);
        return r;
      } catch (e2) { log(`WARNING: live plan without ${t.text} refused too: ${e2.message}`); }
    }
    if (!recordPlan) throw e;
    log('WARNING: the studio opens without stream outputs (recording only); fix the reason above and restart Ujwalam');
    return recordPlan();
  }
}

// The folder that holds services/clip and its Python (.venv-gpu or .venv in a checkout, runtime\python in an installed
// build since 2026-11-19): this tree, or a developer override from ujwalam.json clipRoot (UJWALAM_CLIP_ROOT).
export const CLIP_ROOT = process.env.UJWALAM_CLIP_ROOT || REPO;
// Record-only plan (H + V .mkv, no stream target): the alpha default when neither --live nor --outputs is given, so a
// normal start can record and clip (D281). Streaming still needs --live.
export const ALPHA_RECORD_PLAN = path.join(REPO, 'data', 'outputs', 'alpha-practice.json');
export const DEFAULT_FEEDBACK_DIR = path.join(REPO, 'feedback');
export const ALPHA_REPLAY_SECONDS = 60; // live clipping (D226): a kill chain plus preSec needs up to 55 s (data/clip/live-clips.json)
const HEX64 = /^[0-9a-f]{64}$/;

export const HOST_RESTART_MAX = 3;
export const HOST_RESTART_WINDOW_MS = 5 * 60_000;
export const HOST_RESTART_BACKOFF_MS = Object.freeze([2000, 5000, 10_000]);
const ACTIVE_STATES = new Set(['starting', 'live', 'retrying']);

/** Restart decisions for unexpected host exits (pure; tested with a fake clock). */
export function restartPolicy({ max = HOST_RESTART_MAX, windowMs = HOST_RESTART_WINDOW_MS, backoffMs = HOST_RESTART_BACKOFF_MS } = {}) {
  const exits = [];
  return {
    onExit(now) {
      exits.push(now);
      while (exits.length && now - exits[0] > windowMs) exits.shift();
      if (exits.length > max) return { restart: false, exits: exits.length, max, windowMs };
      return { restart: true, attempt: exits.length, max, delayMs: backoffMs[Math.min(exits.length - 1, backoffMs.length - 1)] };
    },
  };
}

/** Sink ids of one kind ('record' | 'stream') that were running in an outputs.status result (pure; tested). D413 review
 *  H1: never the clean gameplay track (clean: true): the host starts it with its H recording when it may, and a
 *  restarted host may have skipped it (no NVENC session after a driver reset, no capture-card layer). */
export function activeSinks(outputs, kind) {
  return (Array.isArray(outputs?.sinks) ? outputs.sinks : []).filter((s) => s.kind === kind && s.clean !== true && ACTIVE_STATES.has(s.state)).map((s) => s.id).filter((id) => typeof id === 'string');
}

const exitText = (code, signal) => (signal ? `signal ${signal}` : `code ${code}${code > 255 ? ` (0x${(code >>> 0).toString(16).toUpperCase()})` : ''}`);

export const HOTKEY_NAMES = Object.freeze(['panic', 'feedback', 'marker']);
// "Ctrl+Alt+Shift+M", "Ctrl+Alt+F9" or "off". The host checks the combo itself when it registers it (a bad one is
// reported, not fatal); this only keeps argv text out of the file that is not a combo.
const COMBO = /^(?:off|[A-Za-z0-9]{1,8}(?:\+[A-Za-z0-9]{1,8}){0,4})$/;

/** --hotkey-<name> COMBO|off from launcher args -> { overrides, problems } (pure; tested). */
export function hotkeyOverrides(args) {
  const overrides = {};
  const problems = [];
  for (const n of HOTKEY_NAMES) {
    const v = args[`hotkey-${n}`];
    if (v === undefined) continue;
    if (typeof v !== 'string' || v.length > 40 || !COMBO.test(v)) { problems.push(`--hotkey-${n} needs a combo like Ctrl+Alt+Shift+M, or off`); continue; }
    overrides[n] = v === 'off' ? null : v;
  }
  return { overrides, problems };
}

export const AUDIO_HEALTH_FILE = path.join(REPO, 'data', 'audio', 'health.json');
const AUDIO_HEALTH_KEYS = Object.freeze(['enabled', 'noDataMs', 'checkIntervalMs', 'maxRecreates', 'maxParked', 'shutdownGuardMs']);
// D452: optional (the host's default is 60000 ms); copied when the data file has it.
const AUDIO_HEALTH_OPTIONAL = Object.freeze(['steadyResetMs']);
/** data/audio/health.json -> the host config's audioHealth (D297 proposed). Range checks are the host's (exit 64). */
export function loadAudioHealth(file = AUDIO_HEALTH_FILE) {
  const d = JSON.parse(readFileSync(file, 'utf8'));
  if (typeof d.source !== 'string' || !d.source) throw new Error('audio health: source is required');
  const out = {};
  for (const k of AUDIO_HEALTH_KEYS) {
    if (!Object.hasOwn(d, k)) throw new Error(`audio health: ${k} is required`);
    if (k === 'enabled' ? typeof d[k] !== 'boolean' : !Number.isInteger(d[k])) throw new Error(`audio health: bad ${k}`);
    out[k] = d[k];
  }
  for (const k of AUDIO_HEALTH_OPTIONAL) {
    if (!Object.hasOwn(d, k)) continue;
    if (!Number.isInteger(d[k])) throw new Error(`audio health: bad ${k}`);
    out[k] = d[k];
  }
  return out;
}

/** data/live/host-watch.json "host" -> the host config's graphicsWatch (D374; report only in the host). null when the
 *  file cannot be used: the host then runs without its stall report and the launcher says so. */
export function hostGraphicsWatch(load = loadHostWatchConfig) {
  try { return load().host; } catch (e) { console.log(`[studio] WARNING: data/live/host-watch.json not usable (${e.message}); no graphics stall report`); return null; }
}

/** The alpha host config (keys of app/host/src/host_config.cpp; pure; tested). Combos: host defaults unless overridden. */
export function alphaHostConfig({ dataDir, feedbackDir = DEFAULT_FEEDBACK_DIR, hotkeys = {}, monitoringOutput = null, audioHealth = loadAudioHealth(), graphicsWatch = hostGraphicsWatch(), cleanGameplay = null }) {
  return {
    $comment: 'Written by services/studio-ui/launch.mjs --alpha at every start (edits are overwritten; use --hotkey-panic/--hotkey-feedback/--hotkey-marker). Host defaults: panic Ctrl+Alt+P, feedback Ctrl+Alt+F, marker Ctrl+Alt+Shift+M.',
    // Idle load (2026-11-18): the replay buffer runs only while a stream or recording runs (no encoder off air).
    replay: { seconds: ALPHA_REPLAY_SECONDS, autoStart: true, onAirOnly: true },
    hotkeys: { enabled: true, ...hotkeys },
    feedbackDir: path.resolve(feedbackDir),
    eventCore: { systemFile: path.join(path.resolve(dataDir), SYSTEM_FILE) },
    // Low-latency audio buffering: what you hear in the headphones follows the game closely (OBS low-latency mode).
    audio: { lowLatency: true },
    // A device audio source that stops delivering (game audio lost 2026-11-08) is reported and restarted.
    audioHealth,
    // A graphics thread that stops producing frames is reported in host.status / host.alive (D374; report only).
    ...(graphicsWatch ? { graphicsWatch } : {}),
    // Headphones for monitored sources (profile devices.monitoringOutput.name); absent: the Windows default output.
    ...(typeof monitoringOutput === 'string' && monitoringOutput ? { monitoringDevice: monitoringOutput } : {}),
    // D413: the capture card alone recorded next to the H recording (clean-gameplay.mjs; absent: the host keeps it off).
    ...(cleanGameplay ? { cleanGameplay } : {}),
  };
}

/** Writes <dataDir>/host-config.json atomically and owner-only (fails closed when it cannot protect it). */
export function writeHostConfig(dataDir, cfg) {
  mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, HOST_CONFIG_FILE);
  writeSecretFileAtomic(file, `${JSON.stringify(cfg, null, 2)}\n`);
  return file;
}

/** Which window opens (D277): the Qt shell unless --shell browser. null for an unknown value. */
export function shellChoice(args) {
  const v = args.shell === undefined ? 'qt' : args.shell;
  return v === 'qt' || v === 'browser' ? v : null;
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) { const k = a.slice(2); out[k] = (argv[i + 1] === undefined || argv[i + 1].startsWith('--')) ? true : argv[++i]; }
  }
  return out;
}

// UJWALAM_HEADLESS=1 (every test run, D191): no preview windows (the host gets the same variable and refuses them)
// and no browser window; the control page URL is printed only.
export const isHeadless = () => process.env.UJWALAM_HEADLESS === '1';
// LU4 tests (D346): UJWALAM_HEADLESS=1 + UJWALAM_STUDIO_HIDDEN=1 starts the Qt studio anyway, with its window laid out
// but never on screen (Qt::WA_DontShowOnScreen), so the studio swap can be tested with real preview embedding.
export const studioHidden = (env = process.env) => env.UJWALAM_HEADLESS === '1' && env.UJWALAM_STUDIO_HIDDEN === '1';

// UJWALAM_BROWSER (an executable) and UJWALAM_BROWSER_ARGS (space separated flags) pick the browser; used by the UI tests.
// Under UJWALAM_HEADLESS=1 only UJWALAM_BROWSER = this Node executable is honoured (a login script, never a browser).
export const headlessLoginScript = (env = process.env) => typeof env.UJWALAM_BROWSER === 'string'
  && path.resolve(env.UJWALAM_BROWSER).toLowerCase() === path.resolve(process.execPath).toLowerCase();
/** Event-core `serve` arguments. sbWs: loadBotConfig().streamerbot ({ ws, wsError }). With --mock no Streamer.bot is
 *  contacted, so no --url. A refused address (not ws://127.0.0.1) is never passed: the core keeps its default and a
 *  note says so. Returns { argv, note|null }. */
/** Environment for the event-core child. It gets the host MARKERS token (UJWALAM_HOST_MARKERS_TOKEN; the host lets
 *  it call marker.add and mixer.list only), never the full host token: UJWALAM_HOST_TOKEN,
 *  UJWALAM_HOST_SYSTEM_TOKEN and the live clipper's UJWALAM_HOST_CLIPS_TOKEN are removed even when the launcher's own
 *  environment has them. */
// Parent pipe (D234, services/common/parent-pipe.mjs): every long-running child gets stdin as a pipe from this
// launcher plus this marker. When the launcher dies, even by a hard kill that sends no signal on Windows, the pipes
// close and the children stop by themselves (the host only once no stream or recording runs) instead of being left
// as orphans holding devices and ports. Nothing is ever written to the pipes.
const PARENT_PIPE = Object.freeze({ [LAUNCHER_LINK_ENV]: '1' });

/** A UI server process's environment: the base, the launcher-link marker (D234, D540 M1 round 6), then extra. */
const uiServerEnv = (base, extra = {}) => ({ ...base, ...PARENT_PIPE, ...extra });

/**
 * D540 M1 round 6: the launcher's queue for "Keep posting when Ujwalam is closed", made once per launcher: the Run
 * value and the tray program of the install this launcher runs from (repo), never of a UI server's folder (one swapped
 * in from <data>\live\releases\ runs from another). installed, apply: the seams for tests.
 */
export const uiKeepPosting = ({ dataDir, repo = REPO, installed = installedRoot, apply }) => keepPostingQueue({ root: installed(repo), dataDir, ...(apply ? { apply } : {}) });

/**
 * D540 M1 round 7: starts one UI server process (root\services\studio-ui\cli.mjs: the install, or a release swapped in
 * from <data>\live\releases\) with the launcher-link marker and an IPC channel, and serves its "Keep posting" changes
 * through the launcher's one queue (keepPosting, from uiKeepPosting). -> the ChildProcess. spawnUi adds the go-live
 * authority and the updates on the same channel. spawnImpl, base: the seams for tests.
 */
export function spawnUiServer({ root, args = [], extraEnv = {}, keepPosting, base = process.env, spawnImpl = spawn }) {
  const c = spawnImpl(process.execPath, [path.join(root, 'services', 'studio-ui', 'cli.mjs'), ...args], {
    stdio: ['pipe', 'pipe', 'inherit', 'ipc'], windowsHide: true, // stdin: the parent pipe (D234); ipc: the go-live authority (D303) and the toggle
    env: uiServerEnv(base, extraEnv),
  });
  // "Keep posting when Ujwalam is closed" is applied by the launcher for every UI server process: the Run value and the
  // tray program of this launcher's install, the tray started detached as the launcher's child, so it is in no tree
  // that is ended (the UI server's is).
  serveKeepPosting(c, { queue: keepPosting });
  return c;
}

export function coreEnv({ coreTokens, hostMarkersToken, base = process.env }) {
  const env = { ...base, UJWALAM_EVENT_CORE_API_TOKEN: coreTokens.api, UJWALAM_EVENT_CORE_SYSTEM_TOKEN: coreTokens.system, UJWALAM_HOST_MARKERS_TOKEN: hostMarkersToken };
  for (const k of Object.keys(env)) if (['UJWALAM_HOST_TOKEN', 'UJWALAM_HOST_SYSTEM_TOKEN', 'UJWALAM_HOST_CLIPS_TOKEN'].includes(k.toUpperCase())) delete env[k];
  return env;
}

/** Environment for the live clipper child (D226). It gets the host CLIPS token (UJWALAM_HOST_CLIPS_TOKEN; the host lets
 *  it call frames.grab, replay.save, replay.status, marker.add with source "clip" and host.status only) and the host
 *  discovery file (UJWALAM_HOST_DISCOVERY, for the port). Every other UJWALAM_*TOKEN* / *KEY* variable of the
 *  launcher's environment is removed (full host, host system, markers, event-core tokens, launch key). */
export function clipsEnv({ hostClipsToken, hostDiscovery, base = process.env }) {
  const env = {};
  for (const [k, v] of Object.entries(base)) if (!/^UJWALAM_.*(TOKEN|KEY)/i.test(k)) env[k] = v;
  return { ...env, UJWALAM_HOST_CLIPS_TOKEN: hostClipsToken, UJWALAM_HOST_DISCOVERY: hostDiscovery };
}

/** Variables the face AI worker may inherit (case-insensitive): what Windows, Python, onnxruntime-directml and
 *  OpenCV need to start, plus UJWALAM_HEADLESS. Everything else (tokens, keys, discovery path, PYTHON*, proxies, the
 *  user's own variables) is left out. */
export const FACE_ENV_ALLOW = Object.freeze(['PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'TEMP', 'TMP',
  'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE', 'PROCESSOR_IDENTIFIER', 'OS', 'UJWALAM_HEADLESS']);

/** Environment for the face AI worker (D295 proposed): an allowlist (FACE_ENV_ALLOW), never a host token, the link key
 *  or the discovery file (that file can hold host-generated tokens). The host pid and the link key reach the worker
 *  on its stdin pipe instead (faceControlLine). */
export function faceEnv({ base = process.env } = {}) {
  const allow = new Set(FACE_ENV_ALLOW);
  const env = {};
  for (const [k, v] of Object.entries(base)) if (allow.has(k.toUpperCase()) && typeof v === 'string') env[k] = v;
  return env;
}

/** One control line for the face worker's stdin: the host pid and the per-launch face link key (64 hex). The same key
 *  goes to the host by environment (UJWALAM_FACE_LINK_KEY); the worker uses a face link only when the key in its
 *  header matches. Written at the worker's start and again after every host restart. */
export function faceControlLine({ key, hostPid }) {
  if (!HEX64.test(key ?? '') || !Number.isInteger(hostPid) || hostPid <= 0) throw new Error('face control line: bad key or pid');
  return `${JSON.stringify({ key, hostPid })}\n`;
}

/** Face AI worker child (D295 proposed): services/face/face_worker.py on .venv-gpu (onnxruntime-directml), or null
 *  with the reason. It idles while the face-ai flag is off. */
export function faceSpec({ dataDir, repo = REPO, exists = existsSync, platform = process.platform }) {
  // .venv-gpu in a checkout, else the build's bundled Python (runtime\python, onnxruntime-directml; 2026-11-19).
  if (platform !== 'win32') return { spec: null, reason: 'face tracking (GPU AI) is not available on Linux yet' }; // D529
  const py = [path.join(repo, '.venv-gpu', 'Scripts', 'python.exe'), path.join(repo, 'runtime', 'python', 'python.exe')].find((p) => exists(p));
  if (!py) return { spec: null, reason: 'no Python with onnxruntime-directml (.venv-gpu or runtime\\python)' };
  return { spec: { exe: py, argv: ['-I', path.join(repo, 'services', 'face', 'face_worker.py'), '--data-dir', dataDir] } };
}

/** HUD safe-zone warnings (L12/L13, warn only): overlays above the game capture that cover the game's HUD
 *  (data/games/codm/hud-zones.json, unverified zones). Never throws; a missing file or project gives no warnings. */
export function hudWarnings(projectFile, game = 'codm') {
  try {
    const { project } = loadProject(projectFile);
    const zones = loadHudZones(game);
    const out = [];
    for (const s of project.scenes ?? []) {
      for (const [canvas, origin, canvasSize] of [['h', 'scene-default-h/game', { width: 1920, height: 1080 }], ['v', 'scene-default-v/game', { width: 1080, height: 1920 }]]) {
        for (const h of hudCoverage({ scene: s, canvas, gameOrigin: origin, zones, canvasSize })) {
          out.push(`${canvas.toUpperCase()} layer "${h.name}" covers ${Math.round(h.cover * 100)} % of the game's ${h.zone} area (HUD zones unverified)`);
        }
      }
    }
    return out;
  } catch { return []; }
}

/** Live clipper child (D226): the Python worker and its argv, or null with the reason. The worker reads the game
 *  layer of the H scene (preset origin scene-default-h/game, bound to a capture device); a placeholder game layer
 *  (devices off) has no picture to read. Python: .venv-gpu (DirectML OCR) when present, else .venv (CPU OCR).
 *  The reasons are plain words for the task panel and the readiness check (LC1). */
export const LIVE_WORKER = path.join('services', 'clip', 'live_worker.py');
export function liveClipsSpec({ project, dataDir, repo = REPO, exists = existsSync }) {
  const game = (project?.scenes ?? []).flatMap((s) => s.layers ?? []).find((l) => l.origin?.id === 'scene-default-h/game');
  if (!game) return { spec: null, reason: 'the main (H) scene has no game layer' };
  if (game.type !== 'capture') return { spec: null, reason: 'the game layer has no capture device (devices are off or none is chosen)' };
  const py = pythonIn(repo, exists); // .venv-gpu, .venv, else the build's bundled runtime\python (2026-11-19)
  if (!py) return { spec: null, reason: "the clip maker's Python is missing (no .venv-gpu, .venv or runtime\\python)" };
  const worker = path.join(repo, LIVE_WORKER);
  if (!exists(worker)) return { spec: null, reason: 'the live clipper is missing (no services\\clip\\live_worker.py)' };
  return {
    spec: { exe: py.exe, gpu: py.gpu, argv: [worker, '--layer', game.id, '--data-dir', dataDir] },
    reason: null,
  };
}

/** Restarts of a crashed live clipper before the launcher gives up (D226). */
export const LIVE_CLIPPER_MAX_RESTARTS = 5;

/** The live clipper's state after its process exited: { view, restart } (pure). restart = schedule one more start.
 *  "gave-up" only when every allowed restart was used and the last restarted process also stopped; while a restart is
 *  scheduled (the last one included) the state is "restarting" (Codex review of LC1). */
export function clipperExited(view, code, max = LIVE_CLIPPER_MAX_RESTARTS) {
  if (view.restarts >= max) {
    return { restart: false, view: { ...view, state: 'gave-up', reason: `it stopped (exit ${code}) and was restarted ${max} times; restart Ujwalam to try again` } };
  }
  return { restart: true, view: { ...view, state: 'restarting', restarts: view.restarts + 1, reason: `it stopped (exit ${code}); restarting in 10 s` } };
}

/** Idle load (2026-11-18): the live clipper process runs only while the live-clips flag is on or the clip settings ask
 *  for clips "while live" or "while recording" (pure; tested). It scans only while live or recording (live_worker.py). */
export function liveClipperWanted({ flagOn, clips }) {
  return flagOn === true || clips?.live === 'while' || clips?.recording === 'while';
}
export const LIVE_CLIPPER_OFF_REASON = 'the live-clips switch is off and clips are not set to "while live" or "while recording"';

/** The live clipper's view after the launcher stopped it because it is no longer wanted (pure; tested): not-started
 *  with the plain reason, restarts counted from 0 again (a later switch-on starts it fresh). */
export function clipperStoppedView(view) {
  return { ...view, state: 'not-started', reason: LIVE_CLIPPER_OFF_REASON, restarts: 0 };
}

export function coreServeArgs({ dataDir, mock = false, sbWs = {}, remote = null }) {
  const argv = ['serve', '--data-dir', dataDir];
  // D327 IN1 "Allow remote connections": the LAN listener (the pairing token goes by environment, never argv).
  if (remote) argv.push('--lan', ...(typeof remote.address === 'string' ? ['--lan-address', remote.address] : []));
  if (mock) return { argv: [...argv, '--mock'], note: null };
  if (typeof sbWs.ws !== 'string' || sbWs.wsError) return { argv, note: `Streamer.bot address refused (${sbWs.wsError ?? 'unset'}); the event core uses its default` };
  return { argv: [...argv, '--url', sbWs.ws], note: null };
}

/** The cmd.exe line that opens url in the default browser, or null if url is not a plain loopback http URL.
 *  Only [A-Za-z0-9:/.?=_-] are allowed, so nothing in it is special to cmd (no & | ^ % " < >). */
/** The studio exe's file name in a package (D529: no .exe on Linux). */
export const STUDIO_EXE_NAME = process.platform === 'win32' ? 'ujwalam-studio.exe' : 'ujwalam-studio';
/** Where the Qt shell exe and its Qt DLLs are (pure; tested). Development: the built exe in out/studio/build and the
 *  Qt kit's bin. Installed package: <root>/studio/ujwalam-studio.exe, self-contained (its Qt DLLs beside it and
 *  platforms/ below it, found by Qt itself; D277). null when neither exe exists. */
export function studioShellPaths({ root = REPO, devExe = STUDIO_EXE, devQtDir = null, exists = existsSync } = {}) {
  if (devExe && exists(devExe)) return { exe: devExe, qtBin: devQtDir ? path.join(devQtDir, 'bin') : null, qtPlugins: null };
  const exe = path.join(root, 'studio', STUDIO_EXE_NAME);
  return exists(exe) ? { exe, qtBin: null, qtPlugins: null } : null;
}

/** Qt shell spawn spec (pure; tested). null when the exe is missing. env: the launcher's environment without any
 *  UJWALAM_*TOKEN* or *_KEY variable, plus the UI URL, the one-time launch key, qtBin (the folder holding the Qt
 *  DLLs) first on PATH and, when given, QT_QPA_PLATFORM_PLUGIN_PATH = qtPlugins (packaged build). */
export function shellSpawnSpec({ uiPort, launchKey, exe, qtBin = null, qtPlugins = null, logsDir = null, version = null, env = process.env, exists = existsSync }) {
  if (!exe || !exists(exe) || !Number.isInteger(uiPort) || uiPort < 1 || uiPort > 65535) return null;
  const clean = {};
  for (const [k, v] of Object.entries(env)) if (!/^UJWALAM_.*(TOKEN|KEY)/i.test(k)) clean[k] = v;
  const pathKey = Object.keys(clean).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  if (qtBin) clean[pathKey] = `${qtBin}${path.delimiter}${clean[pathKey] ?? ''}`;
  if (qtPlugins) clean.QT_QPA_PLATFORM_PLUGIN_PATH = qtPlugins;
  // logsDir: the studio writes studio-*.log and, on a crash, studio-crash-*.txt there (app/studio/src/studio_log.h).
  if (logsDir) clean.UJWALAM_STUDIO_LOG_DIR = logsDir;
  if (version) clean.UJWALAM_STUDIO_VERSION = version;
  return { cmd: exe, env: { ...clean, UJWALAM_UI_URL: `http://127.0.0.1:${uiPort}/`, UJWALAM_UI_LAUNCH_KEY: launchKey } };
}

/** Early studio start (2026-11-19, pure; tested): the spawn spec of a studio started while the host starts, before the
 *  UI server is up. The same environment as shellSpawnSpec (the one-time key in it, never on argv) without the URL, plus
 *  UJWALAM_STUDIO_EARLY=1; the port follows on its stdin pipe as "ui <port>" (earlyUiLine). null when the exe is missing. */
export function earlyShellSpawnSpec({ launchKey, exe, qtBin = null, qtPlugins = null, logsDir = null, version = null, env = process.env, exists = existsSync }) {
  const spec = shellSpawnSpec({ uiPort: 1, launchKey, exe, qtBin, qtPlugins, logsDir, version, env, exists });
  if (!spec) return null;
  delete spec.env.UJWALAM_UI_URL;
  spec.env.UJWALAM_STUDIO_EARLY = '1';
  return spec;
}
/** The line that tells an early studio where the UI server listens (no secret in it). */
export const earlyUiLine = (uiPort) => `ui ${uiPort}\n`;
/** Early start on (pure; tested): Windows, a Qt studio to start, the service-swap flag off (its studio slot starts the
 *  window as before) and not switched off with UJWALAM_STUDIO_EARLY=0. */
export const earlyStudioOn = ({ shellPaths, swapOn, platform = process.platform, env = process.env }) =>
  !!shellPaths && !swapOn && platform === 'win32' && env.UJWALAM_STUDIO_EARLY !== '0';

/** The studio exe of a swap root (LU4, pure; tested): <root>/studio/ujwalam-studio.exe (a staged or installed version),
 *  else for this checkout the development build (studioShellPaths). The Qt kit's bin stays on PATH for a staged copy
 *  of a development build; a packaged studio finds its own DLLs beside it first. null when there is none. */
export function studioRootPaths(root, { repo = REPO, devExe = STUDIO_EXE, devQtDir = null, exists = existsSync } = {}) {
  const exe = path.join(root, 'studio', STUDIO_EXE_NAME);
  if (exists(exe)) return { exe, qtBin: devQtDir ? path.join(devQtDir, 'bin') : null, qtPlugins: null };
  if (path.resolve(root).toLowerCase() === path.resolve(repo).toLowerCase()) return studioShellPaths({ root, devExe, devQtDir, exists });
  return null;
}

/** Starts one studio window with the LU4 control pipe (stdin: "swap-close"; stdout: "studio attach: ..." lines). The
 *  launcher and the studio-swap tests use it. Throws when the root holds no studio exe. */
export function spawnStudio({ root, key, uiPort, logsDir = null, version = null, devQtDir = studioQtDir(), env = process.env }) {
  const paths = studioRootPaths(root, { devQtDir });
  const spec = paths ? shellSpawnSpec({ uiPort, launchKey: key, ...paths, logsDir, version, env }) : null;
  if (!spec) throw new Error(`no studio exe in ${root}`);
  return spawn(spec.cmd, [], {
    stdio: ['pipe', 'pipe', 'ignore'], env: { ...spec.env, UJWALAM_STUDIO_CONTROL: '1' },
    windowsHide: false // GUI window: the Qt studio window (D277, LU4 swap); a GUI exe, no console
  });
}

export const SHELL_EXITS_FILE = 'studio-exits.jsonl';
export const SHELL_RELAUNCH_MAX = 3;
export const SHELL_RELAUNCH_WINDOW_MS = 10 * 60_000;

/** After a studio window crash: reopen it unless it crashed SHELL_RELAUNCH_MAX times within the window (pure; tested). */
export function shellRelaunchAllowed(crashTimes, now = Date.now(), max = SHELL_RELAUNCH_MAX, windowMs = SHELL_RELAUNCH_WINDOW_MS) {
  return crashTimes.filter((t) => now - t <= windowMs).length <= max;
}

/** One line for <logs>/studio-exits.jsonl when the Qt shell ends (pure; tested): exit code (also as hex, so 3221225477
 *  reads 0xc0000005), whether it counts as a crash, and the studio's own crash report written since it started. */
export function shellExitRecord({ code, signal = null, startedAt, now = Date.now(), reports = [] }) {
  const n = Number.isInteger(code) ? code >>> 0 : null;
  const since = (name) => { const m = /^studio-crash-(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z/.exec(name); return m ? Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`) : NaN; };
  const report = reports.filter((r) => since(r) >= startedAt - 1000).sort().pop() ?? null;
  return { at: new Date(now).toISOString(), code: n, codeHex: n === null ? null : `0x${n.toString(16).padStart(8, '0')}`, signal, crash: code !== 0, upMs: now - startedAt, report };
}

/** release.json version of this install ('dev' in a checkout without one). Named in the studio's crash report. */
export function releaseVersion(file = path.join(REPO, 'release.json')) {
  try { const v = JSON.parse(readFileSync(file, 'utf8')).version; return typeof v === 'string' && /^[\w.+-]{1,40}$/.test(v) ? v : 'dev'; } catch { return 'dev'; }
}

export function startCommandLine(url) {
  if (typeof url !== 'string' || !/^http:\/\/127\.0\.0\.1:\d{1,5}\/[A-Za-z0-9/.?=_-]*$/.test(url)) return null;
  return `"start "" "${url}""`;
}

function openBrowser(url) {
  const opts = { stdio: 'ignore', detached: true, windowsHide: true };
  if (process.env.UJWALAM_BROWSER) {
    spawn(process.env.UJWALAM_BROWSER, [...(process.env.UJWALAM_BROWSER_ARGS ?? '').split(' ').filter(Boolean), url], { ...opts, windowsHide: true }).unref();
    return;
  }
  if (process.platform === 'win32') {
    const line = startCommandLine(url);
    if (!line) { console.log('[studio] control page URL has unexpected characters; open it from the terminal line above'); return; }
    // Verbatim: with Node's default quoting cmd received `start "\"\"" <url>` (2026-11-06: no browser opened).
    spawn(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', line], { ...opts, windowsHide: true, windowsVerbatimArguments: true }).unref();
  }
  else spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { ...opts, windowsHide: true }).unref();
}

// Starts a child whose stdout is scanned for a "listening" line; resolves the port from the first capture group.
function portFrom(child, re) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: child.stdout });
    const t = setTimeout(() => resolve(null), 20_000);
    rl.on('line', (l) => { console.log(l); const m = re.exec(l); if (m) { clearTimeout(t); resolve(Number(m[1])); } });
    child.once('exit', () => { clearTimeout(t); resolve(null); });
  });
}

/** Opens <logsDir>/host-<stamp>.log for the host's stdout/stderr and removes the oldest so that `keep` remain. */
export function openHostLog(logsDir, { keep = HOST_LOGS_KEPT, now = new Date() } = {}) {
  mkdirSync(logsDir, { recursive: true });
  const old = readdirSync(logsDir).filter((n) => /^host-.*\.log$/.test(n)).sort();
  for (const n of old.slice(0, Math.max(0, old.length - (keep - 1)))) {
    try { rmSync(path.join(logsDir, n)); } catch { /* in use by another run: kept */ }
  }
  const file = path.join(logsDir, `host-${stampOf(now)}.log`);
  return { file, fd: openSync(file, 'a') };
}

/** Host argv and extra environment (pure; tested). Tokens only ever go into env, never argv. */
export function hostLaunchSpec({ hostCfg, hostDiscovery, args, alpha = false, corePort, coreApiToken, hostConfigFile, coreSystemToken, coreDataDir = null, headless = isHeadless(), embedded = false }) {
  const argv = ['--runtime', hostCfg.runtime, '--data-dir', hostCfg.dataDir, '--discovery', hostDiscovery, '--recordings', hostCfg.recordings];
  // D512 amended: the one plugin root (main() sets it: the configured one, dev .vendor/obs-plugins, else
  // <dataDir>/obs-plugins, where Settings > Transitions downloads Move). Nothing is bundled in the package.
  if (typeof hostCfg.pluginRoot === 'string' && hostCfg.pluginRoot) argv.push('--plugin-root', hostCfg.pluginRoot);
  const defaultReplayDir = path.join(hostCfg.recordings, 'replay');
  if (typeof hostCfg.replays === 'string' && hostCfg.replays && path.resolve(hostCfg.replays).toLowerCase() !== path.resolve(defaultReplayDir).toLowerCase()) {
    argv.push('--replay-dir', hostCfg.replays);
  }
  const env = {};
  const notes = [];
  // The test card (H + V canvases) also starts the alpha host: --preview opens its windows at start, before the
  // project v1 load (project.load only), and a V preview needs a V canvas to exist (first alpha run: "canvas V does
  // not exist"). The previews look their canvas up by name every frame, so they show the alpha project after the load.
  argv.push('--project', path.join(REPO, 'app', 'host', 'projects', 'test-card.project.json'));
  if (args['allow-devices'] === true) argv.push('--allow-devices');
  if (alpha) {
    if (headless) notes.push('headless (UJWALAM_HEADLESS=1): no preview windows');
    else if (embedded) { /* D280: the Qt shell shows the previews inside its window */ }
    else argv.push('--preview', 'h,v');
    // D390 (user yes 2026-11-18): screen and window layers. Loading win-capture fetches the OBS compatibility list and
    // copies hook files to ProgramData, so headless runs (tests, CI) never pass it.
    if (!headless) argv.push('--allow-screen-capture');
    const overlayProblem = overlayRootProblem(hostCfg.overlayRoot);
    if (!overlayProblem) {
      argv.push('--allow-browser', '--overlay-root', hostCfg.overlayRoot, '--overlay-script', hostCfg.overlayScript, '--node', process.execPath);
      // D491: the overlay child reads the feature switches (camera pops, counters, elements) from the event core's data
      // dir. It used to find it only through data/profile.local.json, which an installed app does not have, so on the
      // 2026-12-05 stream every overlay switch read as off and the camera never popped.
      if (typeof coreDataDir === 'string' && path.isAbsolute(coreDataDir)) argv.push('--overlay-data-dir', coreDataDir);
      else notes.push('no event-core data dir: overlay switches (camera pops, counters) read as off');
      if (Number.isInteger(corePort) && corePort > 0 && /^[0-9a-f]{64}$/.test(coreApiToken ?? '')) {
        argv.push('--overlay-events-url', `http://127.0.0.1:${corePort}/events`);
        env.UJWALAM_EVENT_CORE_API_TOKEN = coreApiToken;
      } else notes.push('no event core port or token: overlays get no Streamer.bot events');
    } else {
      notes.push(`${overlayProblem}: overlays are off`);
    }
    // Day 2: hotkeys, replay, feedback folder and event-core system file come from the host config; the system
    // token (panic's actions.panic) goes by environment only.
    if (typeof hostConfigFile === 'string' && path.isAbsolute(hostConfigFile)) argv.push('--host-config', hostConfigFile);
    else notes.push('no host config: hotkeys and the replay buffer stay off');
    if (HEX64.test(coreSystemToken ?? '')) env.UJWALAM_EVENT_CORE_SYSTEM_TOKEN = coreSystemToken;
    else notes.push('no event-core system token: panic cannot tell the event core');
    if (args.live === true) argv.push('--allow-live');
    if (args.live === true && args['twitch-bandwidth-test'] === true) argv.push('--twitch-bandwidth-test');
    // Opening delay (2026-11-13): the alpha project load always follows the host start, so the outputs plan and the
    // replay buffer are built once by that load, not first for the test card (saves an NVENC probe, an outputs build,
    // a replay start and its stop: about 2 s of every start).
    argv.push('--defer-outputs');
  }
  return { argv, env, notes };
}

/**
 * Private test stream options (pure apart from reading the budget file; tested): --sinks, --twitch-bandwidth-test,
 * --test-stream-minutes, --test-sink-minutes. Returns { problems, select, bandwidthTest, minutes, sinkMinutes, budget }.
 */
export function liveTestOptions(args, { alpha = args.alpha === true, budgetFile = LIVE_TEST_BUDGET } = {}) {
  const problems = [];
  const out = { problems, select: undefined, bandwidthTest: args['twitch-bandwidth-test'] === true, minutes: null, sinkMinutes: {}, budget: null };
  const given = ['sinks', 'twitch-bandwidth-test', 'test-stream-minutes', 'test-sink-minutes'].filter((k) => args[k] !== undefined);
  if (!given.length) return out;
  if (!alpha || args.live !== true) { problems.push(`--${given.join(', --')} need --alpha --live`); return out; }
  if (args.sinks !== undefined) {
    const ids = typeof args.sinks === 'string' ? args.sinks.split(',').map((x) => x.trim()) : [];
    if (!ids.length || ids.some((x) => !/^[a-z0-9-]{1,32}$/.test(x))) problems.push('--sinks needs a comma-separated list of sink ids (e.g. youtube-h,youtube-v,twitch)');
    else out.select = ids;
  }
  if (args['twitch-bandwidth-test'] !== undefined && args['twitch-bandwidth-test'] !== true) problems.push('--twitch-bandwidth-test takes no value');
  if (args['test-stream-minutes'] !== undefined) {
    out.minutes = parseMinutes(args['test-stream-minutes']);
    if (out.minutes === null) problems.push(`--test-stream-minutes needs minutes (0 < N <= ${MAX_TEST_MINUTES})`);
  }
  if (args['test-sink-minutes'] !== undefined) {
    if (args['test-stream-minutes'] === undefined) problems.push('--test-sink-minutes needs --test-stream-minutes');
    try { out.sinkMinutes = parseSinkMinutes(args['test-sink-minutes']); } catch (e) { problems.push(e.message); }
  }
  if (out.minutes !== null) {
    try { out.budget = loadBudget(budgetFile); } catch (e) { problems.push(`live-test budget ${budgetFile}: ${e.message}`); }
  }
  return out;
}

/** Checks a configured plan against the live-test options (twitch present for the bandwidth test, sink limits name sinks). */
export function liveTestPlanProblems(opts, sinks) {
  const problems = [];
  const streams = sinks.filter((s) => s.target?.transport !== 'file');
  if (opts.bandwidthTest && !streams.some((s) => s.platform === 'twitch')) problems.push('--twitch-bandwidth-test: no twitch sink is configured (check --sinks)');
  for (const id of Object.keys(opts.sinkMinutes)) {
    if (!sinks.some((s) => s.id === id)) problems.push(`--test-sink-minutes: "${id}" is not a configured sink`);
  }
  return problems;
}

/** After the host configured the plan: every twitch stream sink must report bandwidthTest true (fail closed). */
export function bandwidthTestProblems(outputs) {
  const problems = [];
  if (outputs?.twitchBandwidthTest !== true) problems.push('the host does not report twitchBandwidthTest (old host build?)');
  const tw = (Array.isArray(outputs?.sinks) ? outputs.sinks : []).filter((s) => s.kind === 'stream' && s.platform === 'twitch');
  if (!tw.length) problems.push('no twitch sink in outputs.status');
  for (const s of tw) if (s.bandwidthTest !== true) problems.push(`twitch sink ${s.id} is not in bandwidth-test mode`);
  return problems;
}

// A discovery file left by a killed host (its pid is gone) is removed; one whose pid still runs is kept.
function removeStaleDiscovery(file) {
  let pid;
  try { pid = JSON.parse(readFileSync(file, 'utf8')).pid; } catch { return; }
  try { process.kill(pid, 0); return; } catch (e) { if (e.code === 'EPERM') return; }
  try { rmSync(file); } catch { /* gone or in use */ }
}

export async function waitForDiscovery(file, child, timeoutMs = 60_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs && child.exitCode === null) {
    try {
      const d = JSON.parse(readFileSync(file, 'utf8'));
      if (d.pid === child.pid && Number.isInteger(d.port)) return d;
    } catch { /* not there yet or partly written */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  return null;
}

// A1 (user bug report 2026-11-18): a kept project whose game capture or facecam was not connected when it was built has
// transparent placeholders for them. When their device is connected at this start, the placeholders become the capture
// layers (in place: same ids and placements; nothing else changes; rebind-roles.mjs) before the host load. A copy of the
// file goes to projects/_old/alpha-<stamp>.before-rebind.project.json first. Any problem: the project loads as it is.
// While running, the studio's Connect button does the same (device-routes.mjs).
export async function rebindAtStart({ client, file, profile, dataDir }) {
  try {
    const presetsDir = path.join(REPO, 'registry', 'presets');
    const presets = upgradePresets(presetsDir);
    let doc;
    try { doc = loadProject(file).project; } catch { return; } // reported by the host load
    const roles = placeholderRoles(doc, presets).map((x) => x.role);
    if (!roles.length) return;
    const list = await client.call('devices.list');
    const bindings = matchRoles({ list, presets: loadDevicePresets(presetsDir), overrides: profile?.devices?.roles ?? {}, roles });
    const flagState = createFlags({ dataDir });
    const flags = Object.fromEntries(flagState.ids().map((id) => [id, flagState.isOn(id)]));
    let rebound = [];
    const done = upgradeAlphaFile({ file, upgrade: (project) => {
      const x = rebindPlaceholders(project, { presets, bindings, flags });
      if (x.error) throw new Error(`rebind would not be valid: ${(x.errors ?? []).map((e) => `${e.path}: ${e.message}`).join('; ').slice(0, 300)}`);
      rebound = x.rebound ?? [];
      return { project: x.project, changes: rebound.map(() => ({ upgrade: 'rebind' })) };
    } });
    for (const rb of rebound) console.log(`[studio] role ${rb.role}: its device is connected now: ${rb.layers.length} placeholder layer(s) became the capture`);
    if (done?.backup) console.log(`[studio] project before the rebind kept in projects/_old/${path.basename(done.backup)}`);
    for (const role of roles.filter((x) => !rebound.some((rb) => rb.role === x))) console.log(`[studio] role ${role}: still a placeholder (its device is not connected); the studio offers Connect when it is`);
  } catch (e) {
    console.log(`[studio] WARNING: placeholder rebind not applied (project loaded as it is): ${e.message}`);
  }
}

// Alpha project: build (or keep) <dataDir>/projects/alpha.project.json, then project.load it into the host.
// Exported for tools/soak/stream-day.mjs (the stream-day mock run builds the same alpha session).
export async function alphaProject({ client, dataDir, args, hostCfg, embedded = false }) {
  const profileFile = typeof args.profile === 'string' ? path.resolve(args.profile) : path.join(REPO, 'data', 'profile.local.json');
  const profile = readProfile(profileFile);
  let report = null;
  // A start with devices allowed rebuilds a project that was built without them (D282): otherwise game capture,
  // facecam and mic stay placeholders and nothing real is recorded or streamed. The old file is kept in projects/_old/.
  let noDevicesBuild = false;
  if (args['allow-devices'] === true && existsSync(alphaFile(dataDir))) {
    try { const o = loadProject(alphaFile(dataDir)).project.origin; noDevicesBuild = o?.importer === 'alpha' && o.id === 'no-devices'; } catch { /* unreadable: loaded (and reported) below as before */ }
  }
  if (noDevicesBuild && args['rebuild-alpha'] !== true) console.log('[studio] the alpha project was built without devices: rebuilding it with devices (the old one goes to projects/_old/)');
  const r = await prepareAlphaProject({
    dataDir,
    rebuild: args['rebuild-alpha'] === true || noDevicesBuild,
    build: async () => {
      let bindings = { bound: {}, unavailable: [] };
      if (args['allow-devices'] === true) {
        const overrides = profile?.devices?.roles ?? {};
        const problems = overrideProblems(overrides);
        if (problems.length) throw new Error(`profile devices.roles: ${problems.join('; ')}`);
        const list = await client.call('devices.list');
        bindings = matchRoles({ list, presets: loadDevicePresets(path.join(REPO, 'registry', 'presets')), overrides });
      }
      const flagState = createFlags({ dataDir });
      const flags = Object.fromEntries(flagState.ids().map((id) => [id, flagState.isOn(id)]));
      // preset layers with `fit` (the wordmark) measure their file once (D251)
      const mediaInfo = createMediaInfo({ bases: alphaBases({ profile, overlayRoot: hostCfg.overlayRoot }) });
      const b = buildAlphaProject({ presetsDir: path.join(REPO, 'registry', 'presets'), profile, bindings, devicesListed: args['allow-devices'] === true, flags, mediaInfo });
      report = b.report;
      return b.project;
    },
    // one-time scene upgrades of an existing project (D331: the blurred game backdrop replaces the browser background);
    // applied at start, before the host load, so a running stream is never touched
    upgrade: (project) => upgradeScenes(project, { presets: upgradePresets(path.join(REPO, 'registry', 'presets')) }),
    stingerDir: true, // D391: one-time default neon-glitch stinger for a project still on the imported fade
  });
  console.log(`[studio] alpha project ${r.action}: ${path.basename(r.file)}${r.moved ? ' (old one moved to projects/_old/)' : ''}`);
  for (const c of r.upgraded ?? []) console.log(`[studio] scene upgrade ${c.upgrade}: ${c.canvas.toUpperCase()} ${c.action} (background ${c.background})`);
  if (r.backup) console.log(`[studio] project before the upgrade kept in projects/_old/${path.basename(r.backup)}`);
  for (const c of r.transitions ?? []) console.log(`[studio] default transition: ${c.canvas.toUpperCase()} ${c.from} -> stinger ${c.to} (one time)`);
  if (r.transitionBackup) console.log(`[studio] project before the default transition kept in projects/_old/${path.basename(r.transitionBackup)}`);
  if (r.transitionError) console.log(`[studio] WARNING: default transition not applied: ${r.transitionError}`);
  if (r.upgradeError) console.log(`[studio] WARNING: scene upgrade not applied (project loaded as it is): ${r.upgradeError}`);
  if (args['allow-devices'] === true) await rebindAtStart({ client, file: r.file, profile, dataDir });
  if (report) {
    for (const w of report.warnings) console.log(`[studio] WARNING: ${w}`);
    for (const [role, b] of Object.entries(report.roles)) console.log(`[studio] role ${role}: bound (${b.by}${b.preset ? ` ${b.preset}` : ''})`);
    for (const u of report.unavailableRoles) console.log(`[studio] role ${u.role}: not bound: ${u.reason}`);
    if (args['allow-devices'] !== true) console.log('[studio] devices off: game capture and facecam are placeholders (run with --allow-devices --rebuild-alpha after "devices ready")');
  }
  const bases = alphaBases({ profile, overlayRoot: hostCfg.overlayRoot, appDataDir: APP_DATA_DIR, musicDir: libraryDirOf(dataDir), userLutsDir: userLooksDir(dataDir) });
  const loaded = await loadFileIntoHost(client, r.file, { bases, skipUnavailable: true });
  console.log(`[studio] alpha project loaded into the host: ${JSON.stringify(loaded.built ?? {})}; not built: ${loaded.unavailable?.length ?? 0}`);
  for (const u of loaded.unavailable ?? []) console.log(`[studio]   not built: ${u.layer ?? u.audio}: ${u.code}: ${u.reason}`);
  // The outputs plan is built by this load (--defer-outputs): a plan the host refuses (e.g. an upscaled rung whose
  // aspect ratio does not match this project's canvas, D378) is said here, and the studio still opens with the record
  // plan (D379; Codex review of D380: never an empty graph without a word).
  if (loaded.outputs?.error) {
    console.log(`[studio] WARNING: outputs not configured after the project load: ${loaded.outputs.error}`);
    try {
      const { planFile } = await import('../../app/host/lib/outputs-plan.mjs');
      await client.call('outputs.configure', planFile(ALPHA_RECORD_PLAN, { allowLive: false }).params);
      console.log('[studio] WARNING: the studio opens without stream outputs (recording only); fix the reason above and restart Ujwalam');
    } catch (e) { console.log(`[studio] WARNING: the record plan was refused too (${e.message}); nothing can be recorded or streamed`); }
  }
  for (const w of hudWarnings(r.file)) console.log(`[studio] WARNING: ${w}`);
  // A preview that did not open at start (e.g. closed by hand on a reused host) is opened now. The host opens previews
  // as normal windows on the main display, also with one display (D316); if it refuses, this says why.
  // With the Qt shell the previews live inside its window instead (D280).
  if (!isHeadless() && !embedded) {
    let open = new Set();
    try { open = new Set(((await client.call('preview.list')).previews ?? []).filter((p) => p.open === true).map((p) => String(p.canvas).toUpperCase())); } catch { /* listed below per canvas */ }
    for (const c of ['H', 'V']) {
      if (open.has(c)) continue;
      try { const w = await client.call('preview.open', { canvas: c }); console.log(`[studio] preview ${c} opened after the load on the ${w.display ?? 'main display'}`); } catch (e) { console.log(`[studio] preview ${c} not shown: ${e.message}`); }
    }
  }
  try {
    const st = await client.call('overlay.status');
    console.log(`[studio] overlay server: ${st.state ?? 'unknown'}; event feed: ${st.eventFeed === true ? 'on' : 'off'}; child has the event token: ${st.childHasEventToken === true ? 'yes' : 'no'}; browser layers ${st.browserAllowed ? 'allowed' : 'off'}`);
  } catch (e) { console.log(`[studio] overlay status unavailable: ${e.message}`); }
  return r;
}

const yn = (v) => (v === true ? 'yes' : v === false ? 'no' : '-');

// One block at start: outputs (per sink keyPresent / urlPresent, never a key or URL), hotkeys, replay buffer.
export async function alphaStatus(client) {
  try {
    const o = await client.call('outputs.status');
    const sinks = Array.isArray(o.sinks) ? o.sinks : [];
    console.log(`[studio] outputs: real targets ${o.allowLive === true ? 'ALLOWED (--live)' : 'off'}; ${sinks.length} sink(s)${sinks.length ? '' : ' (no plan; real targets need --live)'}`);
    for (const s of sinks) {
      if (s.kind === 'stream') {
        console.log(`[studio]   sink ${s.id}: ${s.platform} ${s.target ?? ''}, keyPresent ${yn(s.keyPresent)}${Object.hasOwn(s, 'urlPresent') ? `, urlPresent ${yn(s.urlPresent)}` : ''}${s.bandwidthTest === true ? ', TWITCH BANDWIDTH TEST (not broadcast)' : ''}, ${s.state}`);
      } else console.log(`[studio]   sink ${s.id}: ${s.kind} ${s.container ?? ''}, ${s.state}`);
    }
  } catch (e) { console.log(`[studio] outputs status unavailable: ${e.message}`); }
  try {
    const h = await client.call('hotkeys.status');
    const b = (h.bindings ?? []).map((x) => `${x.name} ${x.combo ?? '(unbound)'} ${x.registered ? 'registered' : `NOT registered${x.error ? ` (${x.error})` : ''}`}`);
    console.log(`[studio] hotkeys: ${h.enabled === true ? 'on' : 'off'}; ${b.join('; ')}`);
  } catch (e) { console.log(`[studio] hotkeys status unavailable: ${e.message}`); }
  try {
    const r = await client.call('replay.status');
    const c = (r.canvases ?? []).map((x) => `${x.canvas} ${x.state}${x.fallback ? ' (fallback rung)' : x.rung ? ` (rung ${x.rung})` : ''}`);
    const when = r.onAirOnly === true ? `, only while live or recording${r.waiting === true ? ' (off air now: not running)' : ''}` : '';
    console.log(`[studio] replay buffer: ${r.wanted === true ? 'on' : 'off'}, ${r.seconds ?? '?'} s${when}${c.length ? `; ${c.join('; ')}` : ''}`);
  } catch (e) { console.log(`[studio] replay status unavailable: ${e.message}`); }
}

function httpGet(port, url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: url, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.setTimeout(5000, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

// UJWALAM_ALPHA_FEEDBACK_PROBE=1: one feedback.capture (the same handler as the Ctrl+Alt+F hotkey, trigger "api"),
// then the UI server's feedback list. The one-time launch key is used here, so this runs only with --no-open.
// UJWALAM_ALPHA_FEEDBACK_PROBE_WAIT_MS (default 5000) lets the replay buffer (restarted empty by the project load) fill first.
async function feedbackProbe({ client, uiPort, launchKey }) {
  const waitMs = Number(process.env.UJWALAM_ALPHA_FEEDBACK_PROBE_WAIT_MS ?? 5000);
  if (waitMs > 0) await new Promise((r) => setTimeout(r, Math.min(waitMs, 60_000)));
  const cap = await client.call('feedback.capture', { note: 'launcher feedback probe' });
  const t0 = Date.now();
  for (;;) {
    const st = await client.call('feedback.status');
    if ((st.queued ?? 0) === 0 && (st.busy ?? 0) === 0) break;
    if (Date.now() - t0 > 30_000) { console.log('[studio] feedback probe: replay saves still running after 30 s'); break; }
    await new Promise((r) => setTimeout(r, 250));
  }
  const id = String(cap.dir).split(/[\\/]/).slice(-2).join('/');
  let replay = 'unknown';
  try {
    const m = JSON.parse(readFileSync(path.join(cap.dir, 'moment.json'), 'utf8'));
    replay = m.replay?.state === 'done' ? `${(m.replay.saved ?? []).map((s) => s.file).join(', ') || 'none'}${m.replay.errors?.length ? `; ${m.replay.errors.length} error(s)` : ''}` : String(m.replay?.state);
  } catch { /* reported as unknown */ }
  const login = await httpGet(uiPort, `/login?k=${launchKey}`);
  const cookie = String(login.headers['set-cookie']?.[0] ?? '').split(';')[0];
  const list = await httpGet(uiPort, '/ui/api/feedback', { cookie });
  const moments = list.status === 200 ? (JSON.parse(list.body).moments ?? []) : [];
  const m = moments.find((x) => x.id === id);
  console.log(`[studio] feedback probe: moment ${id} ${m ? 'listed' : 'NOT listed'} by the UI server (${moments.length} moment(s), HTTP ${list.status}); replay files: ${replay}; scene: ${m?.scene ?? '-'}; at: ${m?.timestamp ?? '-'}`);
}

/** <logsDir>/host-snapshot.json: host.info, host.status and outputs presence flags (no secrets; for diagnostics). */
async function writeSnapshot(client, logsDir) {
  const snap = { v: 1, at: new Date().toISOString() };
  for (const [k, m] of [['info', 'host.info'], ['status', 'host.status'], ['outputs', 'outputs.status']]) {
    try { snap[k] = await client.call(m); } catch (e) { snap[k] = { error: e.message }; }
  }
  if (snap.outputs && !snap.outputs.error) snap.outputs = outputsSafe(snap.outputs);
  try {
    mkdirSync(logsDir, { recursive: true });
    const f = path.join(logsDir, SNAPSHOT_FILE);
    writeFileSync(`${f}.partial`, `${JSON.stringify(snap, null, 2)}\n`);
    renameSync(`${f}.partial`, f);
  } catch { /* diagnostics only */ }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// LU5 (D343): how long a new host release gets to write its discovery file (an update while running, or a trial at start).
const updateReadyMs = () => Math.max(1000, Number(process.env.UJWALAM_HOST_UPDATE_READY_MS ?? 60_000) || 60_000);
// LU4 (D346): how long a new studio window stays on probation after it attached (default 1 s; never shorter). Tests
// widen it so a close "during probation" stays inside it under full-CI load.
const studioHealthMs = () => Math.max(1000, Number(process.env.UJWALAM_STUDIO_HEALTH_MS ?? 1000) || 1000);
/**
 * LU5 (Codex review of D343): stops a host and CONFIRMS its exit (host.shutdown, then the process tree). -> true when
 * the process has exited; false when it was still running after the kill (the caller must not start another host).
 */
export async function stopHostChild(c, child, { askMs = 2000, exitMs = 8000, killMs = 10_000 } = {}) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return true;
  const gone = new Promise((r) => child.once('exit', () => r(true)));
  if (c) { try { await Promise.race([c.call('host.shutdown', {}), sleep(askMs)]); } catch { /* kill below */ } }
  if (await Promise.race([gone, sleep(exitMs).then(() => false)])) return true;
  killChildTree(child);
  return Promise.race([gone, sleep(killMs).then(() => false)]);
}

/** Keeps event-core's action-gate live state in sync with host outputs.status (system role live.set).
 *  Sends immediately on state transition and refreshes every refreshMs (< 15 s gate stale window).
 *  Fails safely when event-core is absent or offline; never throws or leaves unhandled rejections. */
export function createLiveStateSync({ setState, refreshMs = 5_000, now = Date.now } = {}) {
  let lastState = null;
  let lastSentAt = -Infinity;
  let inFlight = false;
  let pending = null;
  function send(state) {
    if (typeof setState !== 'function') return;
    if (inFlight) { pending = state; return; }
    inFlight = true;
    Promise.resolve()
      .then(() => setState(state))
      .then(() => { lastState = state; lastSentAt = now(); })
      .catch(() => { /* event-core offline or restarting: retry on next poll */ })
      .finally(() => {
        inFlight = false;
        const next = pending;
        pending = null;
        if (next !== null && next !== lastState) send(next);
      });
  }
  return {
    observe(outputs) {
      if (!outputs || typeof outputs !== 'object') return;
      const state = isLive(outputs) ? 'live' : 'offline';
      if (state !== lastState || now() - lastSentAt >= refreshMs) send(state);
    },
    state: () => ({ lastState, lastSentAt }),
  };
}

/**
 * NVENC self-heal at startup (2026-12-09). obs-nvenc runs a start test once when the host loads it; when that test
 * crashes ("NVENC test subprocess crashed") the encoder is never registered, every rung falls back to x264 on the CPU,
 * and going live with H + V + 2 recordings froze the picture and crashed the host (0xC0000374). The restarted host
 * loaded NVENC at once. So: right after the first host is ready, when it renders on the NVIDIA GPU but has no NVENC,
 * it is restarted once (planned restart, Go live held meanwhile), and only while no stream or recording runs (an
 * unreadable status counts as running). The Go live check (readiness 'gpu') fails while NVENC stays missing.
 * deps: { info(), outputs(), restart() -> restartPlanned answer, gate: start gate, adapterRe, log }.
 * Answers 'ok' | 'unchecked' | 'busy' | 'failed' | 'healed' | 'still-missing'.
 */
export async function healNvencAtStart({ info, outputs, restart, gate, adapterRe, log }) {
  let first;
  try { first = await info(); } catch (e) { log(`NVENC check skipped: host.info failed (${String(e?.message ?? e).slice(0, 120)})`); return 'unchecked'; }
  if (!nvencMissing(first, adapterRe)) return 'ok';
  log('WARNING: the NVIDIA encoder did not load with the video engine (its start test failed); restarting the video engine once to load it');
  if (!(await gate.hold('the video engine restarts to load the NVIDIA encoder'))) {
    log('WARNING: the video engine was not restarted for the NVIDIA encoder: a start was on its way. Close Ujwalam and open it again before you go live');
    return 'busy';
  }
  try {
    let st = null;
    try { st = await outputs(); } catch { st = null; }
    if (outputsBusy(st)) {
      log('WARNING: the NVIDIA encoder is missing, but a stream or recording runs (or its state is unknown), so the video engine is not restarted. Close Ujwalam and open it again before you go live');
      return 'busy';
    }
    let r;
    try { r = await restart(); } catch (e) { r = { result: 'failed', reason: String(e?.message ?? e) }; }
    if (r?.result !== 'swapped') { log(`WARNING: restarting the video engine for the NVIDIA encoder failed (${String(r?.reason ?? r?.result).slice(0, 160)})`); return 'failed'; }
  } finally { gate.end(); }
  let after = null;
  try { after = await info(); } catch { after = null; }
  if (after && !nvencMissing(after, adapterRe)) { log('video engine restarted: the NVIDIA encoder is loaded now'); return 'healed'; }
  log('WARNING: the NVIDIA encoder is still missing after a restart: streams would be encoded by the processor. Restart the PC before you go live');
  return 'still-missing';
}

// Crash recovery (see the header). Arms an exit handler on the running host child and on every restarted one.
function superviseHost(o) {
  const { logsDir, dataDir, hostCfg, args, alpha, hostToken, hostDiscovery, spawnHost, getChild, isStopping, onClient, onOutputs, endSession, embedded = false, liveSession = null, authority = null } = o;
  const backoffEnv = Number(process.env.UJWALAM_HOST_RESTART_BACKOFF_MS);
  const policy = restartPolicy(Number.isFinite(backoffEnv) && backoffEnv >= 0 ? { backoffMs: [backoffEnv] } : {});
  const watchMs = Math.max(100, Number(process.env.UJWALAM_HOST_WATCH_MS ?? 2000) || 2000);
  let client = o.initialClient;
  let lastOutputs = null;
  // The watch loop's last answer for other loops to reuse (idle load 2026-11-18): tied to the host process that gave it,
  // and dropped when crash recovery or a planned restart starts (Codex review), so a dead host's status is never reused.
  let sample = null; // { outputs, at (Date.now), child }
  let busy = false;
  // Stream recovery (D303 proposed): the streams seen live before the crash wait here until a restarted host is ready
  // (a host that is not ready keeps them for the next attempt; the crash time stays the first one).
  let carry = null;
  let recCfg = null;
  try { recCfg = loadRecoveryConfig(); } catch (e) { console.log(`[studio] WARNING: data/live/recovery.json not usable (${e.message}); streams are not restarted after a crash`); }
  const recPolicy = recCfg ? recoveryPolicy(recCfg) : null;
  const flagOn = () => { try { return createFlags({ dataDir }).isOn(RECOVERY_FLAG); } catch { return false; } };
  const recoveryEvent = (ev) => {
    const full = appendRecoveryEvent(dataDir, { session: liveSession, at: new Date().toISOString(), ...ev });
    console.log(`[studio] ${full.result === 'restarted' ? '' : 'WARNING: '}${full.text}`);
    return full;
  };
  async function recoverStreams(c, projectOk) {
    const { crashAt, streams, labels } = carry;
    carry = null;
    const label = (ids) => ids.map((id) => labels[streams.indexOf(id)] ?? id);
    const base = { crashAt: new Date(crashAt).toISOString(), streams: labels };
    const refused = (reason, extra = {}) => {
      recoveryEvent({ ...base, result: 'not-restarted', reason, restarted: [], failed: labels, ...extra });
      return { restarted: [], byHand: labels };
    };
    if (!recPolicy) return refused('config');
    if (!projectOk) return refused('project-failed');
    if (!authority) return refused('no-confirmation');
    // Decide and send stream.start alone: a revoke (Stop / End all) is answered only after this, so the user's stop
    // reaches the host after the restart and wins.
    const r = await authority.run(async (st) => {
      const d = recPolicy.decide({ now: Date.now(), crashAt, flagOn: flagOn(), authority: st, streams });
      if (!d.restart.length) {
        // Repeating crashes while live: the go-live authority ends here; only the user can go live again.
        if (d.reason === 'limit') authority.revoke('recovery-limit');
        return { d, started: false };
      }
      try { await c.call('stream.start', { sinks: d.restart }); return { d, started: true }; }
      catch (e) { console.log(`[studio] WARNING: stream.start after the restart failed: ${e.message}`); return { d, started: false, failed: true }; }
    });
    const { d, started } = r.value;
    if (!d.restart.length) return refused(d.reason, d.reason === 'limit' ? { recoveries: d.recoveries, windowMs: recCfg.windowMs } : {});
    // A Stop / End all (or a guard stop) arrived while the start was on its way: stop those sinks again here too.
    const late = r.revoked ? d.restart : d.restart.filter((id) => r.excluded.includes(id));
    if (started && late.length) {
      try { await c.call('stream.stop', { sinks: late }); } catch (e) { console.log(`[studio] WARNING: stream.stop after a cancelled restart failed: ${e.message}`); }
    }
    if (started && r.revoked) {
      recoveryEvent({ ...base, result: 'cancelled', reason: 'stopped', attempt: d.attempt, max: d.max, restarted: [], failed: label(d.restart) });
      return { restarted: [], byHand: [] };
    }
    const want = d.restart.filter((id) => !late.includes(id));
    let up = []; let down = want;
    if (started) {
      try { ({ up, down } = await waitStreamsUp((m) => c.call(m), want, recCfg)); } catch { /* reported as not restarted */ }
    }
    recoveryEvent({ ...base, result: !down.length ? 'restarted' : up.length ? 'partial' : 'not-restarted', reason: down.length && !up.length ? 'start-failed' : 'restart',
      attempt: d.attempt, max: d.max, restarted: label(up), failed: label(down) });
    return { restarted: label(up), byHand: label(down) };
  }
  const crashLog = (rec) => {
    try { mkdirSync(logsDir, { recursive: true }); appendFileSync(path.join(logsDir, CRASH_LOG_FILE), `${JSON.stringify(rec)}\n`); } catch { /* best effort */ }
  };
  const readOutputs = async () => {
    if (busy || isStopping()) return;
    const from = getChild();
    try {
      lastOutputs = await client.call('outputs.status');
      sample = !busy && from && from === getChild() && !hasExited(from) ? { outputs: lastOutputs, at: Date.now(), child: from } : null;
      if (sample) onOutputs?.(lastOutputs);
    } catch { /* host gone or busy: keep the last answer */ }
  };
  const poll = setInterval(readOutputs, watchMs);
  poll.unref();
  // Read once now: a host that exits before the first interval must still restart its recording / report its streams.
  void readOutputs();
  writeSnapshot(client, logsDir);

  // Host watchdog (D374 proposed, host-watch.mjs): a host that stops answering or stops producing video frames is
  // logged once per incident; with flag host-watchdog on it is stopped (tree kill) and the crash path below restarts
  // it. Everything new here (the stop, the task-bar entry, the driver-reset lookup) happens only with the flag on.
  let watchCfg = null;
  try { watchCfg = loadHostWatchConfig(); } catch (e) { console.log(`[studio] WARNING: data/live/host-watch.json not usable (${e.message}); the host watchdog is off`); }
  const watchOn = () => { try { return createFlags({ dataDir }).isOn(HOST_WATCH_FLAG); } catch { return false; } };
  const hung = new WeakMap(); // child -> why the watchdog stopped it (the exit is then not a "crash")
  let incident = null; // { id, at, kind: 'hung' | 'crash', why, cause, state }: one task-bar entry per incident
  let tellSeq = 0;
  const tell = (state, result = null) => {
    if (!incident || !watchOn()) return;
    incident.state = state;
    const task = incidentTask({ ...incident, result });
    // The rename in writeTaskFile fails (EPERM) while a reader (the task bar) has the file open: retry a few times, and
    // never let an older state's retry overwrite a newer one.
    const seq = ++tellSeq;
    const put = (left) => {
      if (seq !== tellSeq || writeTaskFile(dataDir, task) || left <= 0) return;
      setTimeout(() => put(left - 1), 200).unref();
    };
    put(10);
  };
  const lookForDriverReset = (inc) => {
    if (!watchCfg) return;
    driverResets(inc.at - watchCfg.driverLookbackMs, Date.now()).then((evs) => {
      const t = driverResetText(evs);
      if (!t) return;
      inc.cause = t;
      console.log(`[studio] ${t} (Windows System log, NVIDIA driver events ${[...new Set(evs.map((e) => e.id))].join(', ')})`);
      crashLog({ at: new Date().toISOString(), action: 'gpu-reset', events: evs.map((e) => ({ id: e.id, at: new Date(e.at).toISOString() })) });
      if (incident === inc) tell(inc.state);
    }).catch(() => { /* the event log is a hint only */ });
  };
  const hostRunning = () => { const ch = getChild(); return !!ch && !hasExited(ch); };
  async function stopHung(d) {
    const child = getChild();
    if (!hostRunning() || busy || isStopping()) return;
    const at = Date.now();
    incident = { id: `host-${at}`, at, kind: 'hung', why: `${staleText(d).charAt(0).toUpperCase()}${staleText(d).slice(1)}`, cause: null, state: 'running' };
    hung.set(child, staleText(d));
    crashLog({ at: new Date(at).toISOString(), action: 'hung', reason: d.reason, forMs: d.forMs, recording: activeSinks(lastOutputs, 'record'), streams: activeSinks(lastOutputs, 'stream') });
    tell('running');
    lookForDriverReset(incident);
    // Never host.shutdown: its clean exit (code 0) ends the session. The tree kill exits non-zero: the crash path runs.
    const gone = new Promise((r) => child.once('exit', () => r(true)));
    killChildTree(child);
    if (!(await Promise.race([gone, sleep(watchCfg.killWaitMs).then(() => false)]))) {
      console.log(`[studio] WARNING: the frozen host (pid ${child.pid}) did not end after the kill; no second host is started next to it. If it stays, restart the PC.`);
      crashLog({ at: new Date().toISOString(), action: 'hung-kill-failed', pid: child.pid });
      tell('failed', 'The frozen video engine could not be stopped; if it stays, restart the PC');
    }
  }
  const watch = watchCfg ? createHostWatch({
    cfg: watchCfg,
    probe: () => new HostClient({ port: client.port, token: hostToken, timeoutMs: watchCfg.rpcTimeoutMs }).call('host.alive'),
    canCheck: () => !busy && !isStopping() && hostRunning(),
    flagOn: watchOn,
    onStale: stopHung,
    log: (m) => console.log(m),
  }) : null;
  const watchTimer = watch ? setInterval(() => { watch.tick().catch((e) => console.log(`[studio] host watchdog: ${e.message}`)); }, watchCfg.checkMs) : null;
  watchTimer?.unref();
  const stopTimers = () => { clearInterval(poll); if (watchTimer) clearInterval(watchTimer); };

  const arm = (child) => child.once('exit', (code, signal) => { onExit(child, code, signal).catch((e) => console.log(`[studio] crash recovery failed: ${e.message}`)); });
  // LU5 (D343): a host stopped on purpose for an update is not a crash.
  const planned = new WeakSet();
  async function onExit(child, code, signal) {
    if (isStopping() || child !== getChild() || planned.has(child)) return;
    busy = true;
    sample = null;
    const at = new Date();
    const recording = activeSinks(lastOutputs, 'record');
    const streams = activeSinks(lastOutputs, 'stream');
    if (streams.length && !carry) carry = { crashAt: at.getTime(), streams, labels: labelsOf(lastOutputs, streams) };
    const base = { at: at.toISOString(), exit: hung.has(child) ? `stopped by the host watchdog: ${hung.get(child)}` : exitText(code, signal), recording, streams };
    if (code === 0 && !signal) {
      console.log('[studio] the host shut itself down (code 0): ending the session');
      crashLog({ ...base, action: 'session-ended' });
      stopTimers();
      endSession(0);
      return;
    }
    if (!incident && watchOn()) {
      // A crash (not a watchdog stop) starts an incident too: one task-bar entry, and the driver-reset lookup.
      incident = { id: `host-${at.getTime()}`, at: at.getTime(), kind: 'crash', why: `It exited unexpectedly (${base.exit})`, cause: null, state: 'running' };
      tell('running');
      lookForDriverReset(incident);
    }
    const d = policy.onExit(at.getTime());
    if (!d.restart) {
      crashLog({ ...base, action: 'gave-up', exits: d.exits });
      stopTimers();
      tell('failed', `It stopped ${d.exits} times in ${Math.round(d.windowMs / 60000)} min, so Ujwalam closed; start it again`);
      incident = null;
      if (carry) {
        recoveryEvent({ crashAt: new Date(carry.crashAt).toISOString(), streams: carry.labels, result: 'not-restarted', reason: 'host-gave-up', restarted: [], failed: carry.labels });
        carry = null;
      }
      let diag = null;
      try {
        const files = await collectDiag({ dataDir, hostData: hostCfg.dataDir, profile: typeof args.profile === 'string' ? path.resolve(args.profile) : path.join(REPO, 'data', 'profile.local.json'), release: path.join(REPO, 'release.json') });
        mkdirSync(path.join(dataDir, 'diag'), { recursive: true });
        diag = path.join(dataDir, 'diag', `ujwalam-diag-${at.toISOString().replace(/[:.]/g, '-')}.zip`);
        writeZip(diag, files.map((f) => ({ name: f.name, data: f.data })), { mtime: at });
      } catch (e) { console.log(`[studio] diagnostics bundle failed: ${e.message}`); }
      console.log(`[studio] HOST CRASHED ${d.exits} times in ${Math.round(d.windowMs / 60000)} min (last exit ${base.exit}); not restarting again. Stopping. Crash log: ${path.join(logsDir, CRASH_LOG_FILE)}${diag ? `; diagnostics: ${diag}` : ''}`);
      endSession(3);
      return;
    }
    crashLog({ ...base, action: 'restart', attempt: d.attempt, delayMs: d.delayMs });
    console.log(`[studio] HOST EXITED UNEXPECTEDLY (${base.exit}); restart ${d.attempt} of ${d.max} in ${d.delayMs} ms${recording.length ? `; recording was on (${recording.join(', ')})` : ''}${streams.length ? `; streams were on (${streams.join(', ')})` : ''}`);
    await sleep(d.delayMs);
    if (isStopping()) return;
    const next = spawnHost();
    arm(next);
    const disc = await waitForDiscovery(hostDiscovery, next);
    if (!disc) {
      console.log('[studio] restarted host is not ready (see its log)');
      if (next.exitCode === null) { try { next.kill(); } catch { /* gone */ } } // its exit counts against the limit
      return;
    }
    client = new HostClient({ port: disc.port, token: hostToken });
    onClient(client);
    watch?.reset();
    console.log(`[studio] host restarted (attempt ${d.attempt})`);
    let projectOk = true;
    try {
      if (alpha) await alphaProject({ client, dataDir, args, hostCfg, embedded });
    } catch (e) { projectOk = false; console.log(`[studio] WARNING: project reload after the restart failed: ${e.message}`); }
    let resumed = [];
    if (recording.length) {
      try {
        await client.call('record.start', { sinks: recording });
        resumed = recording;
        console.log(`[studio] recording started again in a new file (${recording.join(', ')}); the file before the crash stays playable (mkv)`);
      } catch (e) { console.log(`[studio] WARNING: recording could not be started again: ${e.message}`); }
    }
    // A host without its scenes would broadcast an empty picture: streams come back only after a good project load.
    const sr = carry ? await recoverStreams(client, projectOk) : { restarted: [], byHand: [] };
    if (sr.byHand.length) console.log(`[studio] WARNING: streams ${sr.byHand.join(', ')} are NOT running: start them with Start stream`);
    const note = `host restarted after an unexpected exit (${base.exit}); restart ${d.attempt} of ${d.max}; recording resumed: ${resumed.join(', ') || 'none'}; ${sr.restarted.length ? `streams restarted: ${sr.restarted.join(', ')}; ` : ''}streams to restart by hand: ${sr.byHand.join(', ') || 'none'}`;
    try { await client.call('marker.add', { source: 'api', note: note.slice(0, 500) }); } catch (e) { console.log(`[studio] WARNING: restart marker not written: ${e.message}`); }
    crashLog({ at: new Date().toISOString(), action: 'restarted', attempt: d.attempt, resumed, streams, streamsRestarted: sr.restarted, streamsByHand: sr.byHand });
    tell('done', `Recording restarted: ${resumed.length ? 'yes, in a new file' : 'it was off'}${sr.restarted.length ? `; streams restarted: ${sr.restarted.join(', ')}` : ''}${sr.byHand.length ? `; start these streams by hand: ${sr.byHand.join(', ')}` : ''}`);
    incident = null;
    try {
      if (alpha) await alphaStatus(client);
      await writeSnapshot(client, logsDir);
    } finally {
      busy = false;
      // Codex review (D374): the liveness window starts when the restore has FINISHED, never at the host's start, so
      // the project reload, record and stream restarts (no checks run while busy) never count toward noAnswerMs.
      watch?.reset();
    }
  }
  arm(getChild());

  // LU5 host update (D343): called by the update queue only when a fresh outputs.status showed every stream and
  // recording stopped. The old host is asked to exit (its overlay server child goes with it), the new one starts from the
  // update's folder and must write its discovery file and load the project; otherwise the old host is started again.
  // A host is replaced only after its exit is confirmed (stopHostChild); two hosts never run at once.
  const readyMs = updateReadyMs();
  const msg = (e) => String(e?.message ?? e).slice(0, 120);
  // Never throws (Codex review of the merge): any failure before the switch stops what was spawned (exit confirmed) and
  // answers { ok: false, stuck }; after the switch the new host runs, and a failed status line or snapshot is only
  // logged.
  async function startAndLoad({ isPlanned }) {
    if (isStopping()) return { ok: false, reason: 'Ujwalam is closing' };
    let next = null; let c = null;
    try {
      next = spawnHost();
      if (isPlanned) planned.add(next);
      arm(next);
      const disc = await waitForDiscovery(hostDiscovery, next, readyMs);
      if (!disc) {
        const gone = await stopHostChild(null, next, { exitMs: 0 });
        return { ok: false, stuck: !gone, reason: `the host did not get ready${gone ? '' : ` and did not exit (pid ${next.pid} still running)`}` };
      }
      c = new HostClient({ port: disc.port, token: hostToken });
      if (alpha) {
        try { await alphaProject({ client: c, dataDir, args, hostCfg, embedded }); } catch (e) {
          const gone = await stopHostChild(c, next);
          return { ok: false, stuck: !gone, reason: `the project did not load on it (${msg(e)})${gone ? '' : `; it did not exit (pid ${next.pid} still running)`}` };
        }
      }
    } catch (e) {
      if (!next) return { ok: false, reason: `the host could not be started (${msg(e)})` };
      const gone = await stopHostChild(c, next).catch(() => false);
      return { ok: false, stuck: !gone, reason: `starting it failed (${msg(e)})${gone ? '' : `; it did not exit (pid ${next.pid} still running)`}` };
    }
    planned.delete(next); // from here on an exit is a crash again
    client = c;
    onClient(c);
    watch?.reset();
    try {
      if (alpha) await alphaStatus(c);
      await writeSnapshot(c, logsDir);
    } catch (e) { console.log(`[studio] WARNING: the new host runs, but its status or snapshot failed (${msg(e)})`); }
    return { ok: true };
  }
  return {
    client: () => client,
    restarting: () => busy,
    // The watch loop's last outputs.status when it is at most maxAgeMs old, else null (idle load, 2026-11-18: the clip
    // tick reuses it instead of reading its own).
    recentOutputs: (maxAgeMs) => {
      const ch = getChild();
      if (busy || !sample || sample.child !== ch || hasExited(ch) || Date.now() - sample.at > maxAgeMs) return null;
      return sample.outputs;
    },
    // The same with the time the host gave it (the clip queue starts a job only on a status at most one tick old).
    recentSample: (maxAgeMs) => {
      const ch = getChild();
      if (busy || !sample || sample.child !== ch || hasExited(ch) || Date.now() - sample.at > maxAgeMs) return null;
      return { outputs: sample.outputs, at: sample.at };
    },
    // check(): the candidate's last hash, run after the old host has exited and right before the new one is spawned
    // (Codex re-review). candidateFailed in the answer: the candidate itself failed (check, readiness, project load);
    // without it nothing of the candidate ran (it is kept for a retry). running (Codex review of the merge): which host
    // runs afterwards: 'new', 'old', 'none' (the crash restart policy takes over) or 'unknown'. The replacement is one
    // transaction: an exception in the check, the switch or the start never skips the previous host's restart, and a
    // replacement that was spawned is confirmed gone (startAndLoad) before the previous host starts.
    async restartPlanned(useNew, useOld, check = () => null) {
      if (busy || isStopping()) return { result: 'refused', reason: 'the host is restarting' };
      busy = true;
      sample = null;
      try {
        const old = getChild();
        planned.add(old);
        let exited;
        try { exited = await stopHostChild(client, old); } catch (e) { exited = false; console.log(`[studio] WARNING: stopping the host failed (${msg(e)})`); }
        if (!exited) {
          // Not replaced: a second host next to one that did not exit would fight over devices and encoders. Its
          // exit from here on counts as a crash again (the crash restart policy brings back the same host).
          planned.delete(old);
          const reason = `the running host did not exit within the stop window (pid ${old.pid}, still running after host.shutdown and the kill); nothing was replaced`;
          console.log(`[studio] WARNING: host update aborted: ${reason}`);
          return { result: 'failed', reason, running: old.exitCode === null ? 'old' : 'unknown' };
        }
        let up;
        try {
          const bad = check();
          up = bad ? { ok: false, reason: `its files changed before it started (${bad})` } : (useNew(), await startAndLoad({ isPlanned: true }));
        } catch (e) { up = { ok: false, reason: `its last check failed (${msg(e)})` }; }
        if (up.ok) return { result: 'swapped', running: 'new' };
        if (up.stuck) {
          console.log(`[studio] WARNING: host update failed (${up.reason}); the previous host is NOT started next to it`);
          return { result: 'failed', reason: up.reason, candidateFailed: true, running: 'unknown' };
        }
        console.log(`[studio] WARNING: host update failed (${up.reason}); starting the previous host again`);
        try { useOld(); } catch (e) { console.log(`[studio] WARNING: ${msg(e)}`); }
        // Not planned: if the previous host cannot start either, the crash restart policy takes over.
        const back = await startAndLoad({ isPlanned: false });
        return back.ok ? { result: 'restored-old', reason: up.reason, candidateFailed: true, running: 'old' } : { result: 'failed', reason: `${up.reason}; the previous host did not come back (${back.reason})`, candidateFailed: true, running: 'none' };
      } finally { busy = false; watch?.reset(); } // the liveness window starts after the update (D374)
    },
  };
}

export async function main(argv = process.argv.slice(2)) {
  const clock = createStartupClock(); // one "[studio] startup:" line once the studio window is started (2026-11-19)
  clock.mark('main');
  const args = parseArgs(argv);
  const alpha = args.alpha === true;
  const shellMode = shellChoice(args);
  if (!shellMode) { console.log('[studio] --shell takes qt (the default) or browser'); return 2; }
  // The Qt shell shows the previews inside its window (D280): known before the host starts, so the host then opens
  // no separate preview windows.
  const shellPaths = shellMode === 'qt' && args['no-open'] !== true && (!isHeadless() || studioHidden()) ? studioShellPaths({ devQtDir: studioQtDir() }) : null;
  let dataDir;
  try { dataDir = resolveDataDir({ dataDir: typeof args['data-dir'] === 'string' ? args['data-dir'] : undefined }); } catch (e) { console.log(`[studio] ${e.message}`); return 1; }
  if (args.live === true && !alpha) { console.log('[studio] --live is for the alpha session only (npm run alpha -- --live)'); return 2; }
  if (args.live === true && typeof args.outputs === 'string') { console.log('[studio] --live uses data/outputs/alpha-live.json; do not also give --outputs'); return 2; }
  if (args['feedback-dir'] !== undefined && typeof args['feedback-dir'] !== 'string') { console.log('[studio] --feedback-dir needs a folder'); return 2; }
  const feedbackDir = typeof args['feedback-dir'] === 'string' ? path.resolve(args['feedback-dir']) : DEFAULT_FEEDBACK_DIR;
  const hk = hotkeyOverrides(args);
  if (hk.problems.length) { for (const p of hk.problems) console.log(`[studio] ${p}`); return 2; }
  const lt = liveTestOptions(args, { alpha });
  if (lt.problems.length) { for (const p of lt.problems) console.log(`[studio] ${p}`); return 2; }
  const probe = process.env.UJWALAM_ALPHA_FEEDBACK_PROBE === '1';
  if (probe && (!alpha || args['no-open'] !== true)) { console.log('[studio] UJWALAM_ALPHA_FEEDBACK_PROBE needs --alpha and --no-open'); return 2; }
  const children = [];
  let hostChild = null;
  let hostDiscoveryFile = null;
  let livePlan = null; // the --live plan file, for the UI server's readiness check (D327)
  let instagramLive = false; // IG1 (D351): the configured --live plan has the instagram sink (flag latched at start)
  let facebookLive = false; // D447: the configured --live plan has the facebook sink
  let hostParamsFile = null; // D387: the host's --outputs params file (a runtime Settings > Stream apply rewrites it)
  let liveSchemes = false; // D387: a real host with --live reads the stored server addresses' schemes when planning
  let alphaClient = null;
  let stopping = false;
  let recordClips = null;
  let learning = null; // LL2 learning signals (D338)
  let endSession = () => {};
  const sessionEnded = new Promise((resolve) => { endSession = resolve; });
  const fronts = []; // LU3 (flag service-swap): the stable-port fronts, closed after the services
  let hostRun = null; // LU5: { exe, args, script, runtime, root } the host is started from
  let hostSup = null; // superviseHost's handle: current client, planned restart (LU5)
  let updates = null; // LU5/LU7 update queue (services/supervisor/updates.mjs)
  let installChannel = null; // LU6 live install channel (services/supervisor/install-channel.mjs)
  let lagReset = null; // D454 review: ends a lag pause when the studio stops (set with the workers)
  let brakeRelease = null; // D494 review: tells the host the stream brake is off when the studio stops (set with the workers)
  let hostLogFile = null; // D468: the running host's log file (the stream quality timeline reads its new lines)
  let qualityEnd = () => {}; // D468: writes the stream quality report when the studio stops mid-stream
  // Ask the host to exit cleanly first (it closes previews and removes its discovery file), then kill what is left.
  const stopAll = async () => {
    stopping = true;
    try { lagReset?.(); } catch { /* the workers are stopped below anyway */ }
    try { await brakeRelease?.(); } catch { /* the host is told at the next start (the sender starts at -1) */ }
    qualityEnd(); // D468: a stream cut by closing the studio still gets its quality report
    installChannel?.close();
    for (const l of updates?.close() ?? []) console.log(`[studio] ${l}`);
    recordClips?.stop();
    learning?.stop();
    if (hostChild && hostChild.exitCode === null && hostDiscoveryFile) {
      try {
        const d = JSON.parse(readFileSync(hostDiscoveryFile, 'utf8'));
        await rpc({ port: d.port, token: hostToken, method: 'host.shutdown', params: {}, timeoutMs: 2000 }); // node:http: the host refuses fetch (it sends Sec-Fetch headers)
        await new Promise((r) => { hostChild.once('exit', r); setTimeout(r, 8000); });
      } catch { /* fall through to kill */ }
    }
    // The whole tree of each child (D311 proposed): a plain kill left a clip job's ffmpeg running after close.
    for (const c of [...children]) killChildTree(c);
    for (const f of fronts) f.close();
    // BM6: with the `bot-manager` flag on, close the bots Ujwalam started. A copy the user started is never touched.
    try {
      if (createFlags({ dataDir }).isOn('bot-manager')) {
        const r = await createBots({ dataDir }).stopStarted();
        for (const [bot, v] of Object.entries(r)) console.log(`[studio] bot ${bot}: ${v.ok ? 'stopped' : `not stopped (${v.reason})`}`);
      }
    } catch (e) { console.log(`[studio] bots: could not stop the ones Ujwalam started (${String(e?.message ?? e).slice(0, 80)})`); }
  };
  process.once('SIGINT', () => { stopAll().then(() => process.exit(0)); });
  process.once('SIGTERM', () => { stopAll().then(() => process.exit(0)); });

  const hostToken = hex(32);
  // Least-privilege host token for the event core (F6 live markers): the host lets it call marker.add (chat/audio)
  // and mixer.list only. The event core processes untrusted chat, so it never gets hostToken.
  const hostMarkersToken = hex(32);
  // Least-privilege host token for the live clipper (D226): frames.grab, replay.save, replay.status, marker.add (clip)
  // and host.status only. A clipper child gets it through clipsEnv({ hostClipsToken, hostDiscovery }), never hostToken.
  const hostClipsToken = hex(32);
  const coreTokens = { api: hex(32), system: hex(32) };
  const launchKey = hex(32);
  // Stream recovery (D303 proposed): this launcher owns the go-live authority (in memory, unarmed at start, so a
  // launcher restart never goes live by itself); the UI server arms and revokes it over its IPC channel. liveSession
  // tags this launcher's recovery events for the control page.
  const liveSession = hex(16);
  const authority = createLiveAuthority({ onChange: (st) => writeAuthorityMirror(dataDir, liveSession, st) });
  // LU5 maintenance lock (D343): stream and recording starts take a lease; a host update holds the gate.
  const startGate = createStartGate();
  writeAuthorityMirror(dataDir, liveSession, authority.state());
  // Face link key (D295): the host gets it by environment, the face worker on its stdin (faceControlLine), nobody else.
  const faceKey = hex(32);
  let faceChild = null;
  const faceTell = () => {
    if (!faceChild || !hostChild?.pid || !faceChild.stdin?.writable) return;
    try { faceChild.stdin.write(faceControlLine({ key: faceKey, hostPid: hostChild.pid })); } catch { /* worker gone */ }
  };

  // 1. event core (port 0; its own log line reports the port). Its read-only Streamer.bot connection uses the same
  //    address as the bot manager (profile bots.streamerbot_ws, else 8093, D194); the connector's own default is
  //    Streamer.bot's documented 8080, which the user's Streamer.bot does not use (D198).
  // D327 IN1 (flag `integrations`): Settings > Integrations gives the Streamer.bot port and "Allow remote connections".
  // The remote pairing token is new for each start and lives only in the core's and the UI server's memory.
  const botCfg = loadBotConfig();
  const integOn = (() => { try { return createFlags({ dataDir }).isOn(INTEGRATIONS_FLAG); } catch { return false; } })();
  const integ = integrationsInEffect(dataDir, botCfg, integOn);
  const remoteToken = integOn && integ.remote.enabled ? hex(32) : null;
  const coreArgs = coreServeArgs({ dataDir, mock: args.mock === true, sbWs: integOn ? { ws: botUrl(integ.bots.streamerbot.port) } : botCfg.streamerbot,
    remote: remoteToken ? { address: integ.remote.address } : null });
  if (coreArgs.note) console.log(`[studio] ${coreArgs.note}`);
  if (remoteToken) console.log('[studio] remote connections: ON (Settings > Integrations); LAN only, pairing token not printed');
  // LU3 service swap (D337, flag service-swap, off by default): the event core and the UI server sit behind fronts the
  // launcher owns (services/supervisor/front.mjs). Clients only ever see the front ports, so a swap to a new version
  // (serveSwaps below) changes no port, token or connection. Flag off: started exactly as before.
  const swapOn = (() => { try { return createFlags({ dataDir }).isOn(SERVICE_SWAP_FLAG); } catch { return false; } })();
  // Early studio start (2026-11-19): the Qt studio starts now, in parallel with the event core and the host, and loads
  // its QML with nothing on screen. It gets the UI server's port on its stdin once the server listens, then logs in,
  // applies the saved theme and only then shows its window. Until then it is not watched (no crash relaunch); the
  // window section below adopts it, or stops it and starts one as before if it ended or the UI server failed.
  let early = null; // { shell, startedAt, adopted }
  const dropEarly = () => {
    if (!early || early.adopted) return;
    const i = children.indexOf(early.shell);
    if (i >= 0) children.splice(i, 1);
    early.dropped = true;
    if (early.shell.exitCode === null && early.shell.signalCode === null) killChildTree(early.shell);
    early = null;
  };
  if (earlyStudioOn({ shellPaths, swapOn })) {
    const spec = earlyShellSpawnSpec({ launchKey, ...shellPaths, logsDir: path.join(dataDir, 'logs'), version: releaseVersion() });
    if (spec) {
      try {
        const shell = spawn(spec.cmd, [], {
          stdio: ['pipe', 'pipe', 'ignore'], env: spec.env,
          windowsHide: false // GUI window: the Qt studio window (default, D277); a GUI exe, no console
        });
        // Its "studio attach: ready" line says the window is placed (logged in, saved theme applied).
        readline.createInterface({ input: shell.stdout }).on('line', (l) => { if (/^studio attach:/.test(l)) console.log(`[studio] window: ${l}`); });
        shell.on('error', (e) => console.log(`[studio] Qt shell failed to start early: ${e.code ?? 'error'}`));
        shell.stdin.on('error', () => { /* the studio is gone: the window section below sees it */ });
        children.push(shell);
        const mine = { shell, startedAt: Date.now(), adopted: false };
        early = mine;
        // An exit before the window section adopts it (a crash while loading, a failed start) goes to the exits log too;
        // one the launcher caused (dropEarly, stopAll) does not.
        shell.once('exit', (code, signal) => {
          if (mine.adopted || mine.dropped || stopping) return;
          try {
            const logs = path.join(dataDir, 'logs');
            mkdirSync(logs, { recursive: true });
            const rec = shellExitRecord({ code, signal, startedAt: mine.startedAt, reports: readdirSync(logs).filter((n) => n.startsWith('studio-crash-')) });
            appendFileSync(path.join(logs, SHELL_EXITS_FILE), `${JSON.stringify({ ...rec, stopping, early: true })}\n`);
          } catch { /* best effort */ }
        });
        // A launcher that ends before the window is adopted leaves no hidden studio behind.
        process.once('exit', () => { if (early && !early.adopted && early.shell.exitCode === null) try { early.shell.kill(); } catch { /* gone */ } });
        clock.mark('studio-early');
      } catch (e) { console.log(`[studio] Qt shell could not start early (${e.code ?? 'error'}); it starts after the UI server`); }
    }
  }
  const track = { onSpawn: (c) => children.push(c), onGone: (c) => { const i = children.indexOf(c); if (i >= 0) children.splice(i, 1); }, log: (l) => console.log(`[studio] ${l}`) };
  let coreFront = null;
  if (swapOn) { coreFront = createFront({ backendPort: null, name: 'event-core', log: track.log }); fronts.push(coreFront); await coreFront.listen(); }
  // The swap switches go right after 'serve', before the arguments that take values.
  const spawnCore = (root, { standby = false } = {}) => spawn(process.execPath, [path.join(root, 'services', 'event-core', 'cli.mjs'), coreArgs.argv[0],
    ...(coreFront ? ['--swap-control', '--public-port', String(coreFront.port()), ...(standby ? ['--standby'] : [])] : []), ...coreArgs.argv.slice(1)], {
    stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true, // stdin: the parent pipe (D234)
    // UJWALAM_HOST_MARKERS_TOKEN: the F6 live markers (flag live-markers) write host markers; the host is found at
    // <dataDir>/host.json. coreEnv never passes the full host token.
    env: { ...coreEnv({ coreTokens, hostMarkersToken }), ...PARENT_PIPE, UJWALAM_REMOTE_TOKEN: remoteToken ?? '' },
  });
  let core = null; // flag off: the event core process; flag on: coreSlot owns it
  let coreSlot = null;
  let corePort = null;
  // The event core must be up before this launcher writes anything into the data folder: the core protects that folder
  // with `icacls /reset /T` (twice: service and audit database), and a file the launcher writes and protects at the same
  // time fails with ACL_FAILED (D380: an overlapped start did exactly that in CI, so the overlap was taken out).
  let corePortP;
  if (coreFront) {
    coreSlot = createEventCoreSlot({ front: coreFront, root: REPO, spawn: spawnCore, systemToken: coreTokens.system, onLine: (l) => console.log(l), onUnexpectedExit: () => endSession(0), ...track });
    corePortP = coreSlot.start().then(() => {
      const p = coreFront.port();
      if (p) console.log(`[studio] service swap on: the event core is reached through port ${p}`);
      return p;
    }, (e) => { console.log(`[studio] event core: ${e.message}`); return null; });
  } else {
    core = spawnCore(REPO);
    children.push(core);
    corePortP = portFrom(core, /api on 127\.0\.0\.1:(\d+)/);
  }
  const coreStarted = async () => {
    corePort = await corePortP;
    if (corePort) return true;
    console.log('[studio] event core did not start; stopping');
    await stopAll();
    return false;
  };
  if (!(await coreStarted())) return 1;
  clock.mark('core');

  // 2. host (optional). Config (exe, OBS runtime, data) comes from app/host/lib/config.mjs (env or host.local.json).
  // Devices stay off unless --allow-devices is given here; this launcher never opens a device by itself.
  let hostCfg = null;
  try { hostCfg = resolveHostConfig(typeof args['host-exe'] === 'string' ? { exe: args['host-exe'] } : {}); } catch { hostCfg = null; }
  // The day-2 host build lives in out/host/build-c while another host may hold out/host/build: use the newer exe
  // unless the user chose one (--host-exe, UJWALAM_HOST_EXE or UJWALAM_HOST_BUILD).
  if (hostCfg && typeof args['host-exe'] !== 'string' && !process.env.UJWALAM_HOST_EXE && !process.env.UJWALAM_HOST_BUILD) {
    const alt = path.join(REPO, 'out', 'host', 'build-c', hostExeName());
    try { if (existsSync(alt) && (!existsSync(hostCfg.exe) || statSync(alt).mtimeMs > statSync(hostCfg.exe).mtimeMs)) hostCfg.exe = alt; } catch { /* keep the default */ }
  }
  // Recordings and replays folders from Settings (D284), used from this start on; defaults stay <host data>/recordings(/replay).
  if (hostCfg) {
    const oldDefReplay = path.join(hostCfg.recordings, 'replay');
    const hadExplicitReplay = path.resolve(hostCfg.replays).toLowerCase() !== path.resolve(oldDefReplay).toLowerCase();
    const folders = readSettings(dataDir).folders;
    const rf = folders.recordings;
    let corpus = null;
    try { corpus = readProfile(typeof args.profile === 'string' ? path.resolve(args.profile) : path.join(REPO, 'data', 'profile.local.json'))?.paths?.clips_corpus ?? null; } catch { corpus = null; }
    const why = rf ? folderProblem(rf, { forbidden: [REPO, corpus] }) : null;
    if (why) console.log(`[studio] WARNING: recordings folder from Settings not used: it ${why}; using ${hostCfg.recordings}`);
    else if (rf) {
      try { mkdirSync(rf, { recursive: true }); hostCfg.recordings = rf; console.log(`[studio] recordings folder (Settings): ${rf}`); } catch (e) { console.log(`[studio] WARNING: recordings folder from Settings not usable (${e.message}); using ${hostCfg.recordings}`); }
    }
    const rpf = folders.replays;
    const defReplay = path.join(hostCfg.recordings, 'replay');
    const fallbackReplay = hadExplicitReplay ? hostCfg.replays : defReplay;
    const rpWhy = rpf ? folderProblem(rpf, { forbidden: [REPO, corpus] }) : null;
    if (rpWhy) { hostCfg.replays = fallbackReplay; console.log(`[studio] WARNING: replays folder from Settings not used: it ${rpWhy}; using ${fallbackReplay}`); }
    else if (rpf) {
      try { mkdirSync(rpf, { recursive: true }); hostCfg.replays = rpf; console.log(`[studio] replays folder (Settings): ${rpf}`); } catch (e) { hostCfg.replays = fallbackReplay; console.log(`[studio] WARNING: replays folder from Settings not usable (${e.message}); using ${fallbackReplay}`); }
    } else if (!hadExplicitReplay) hostCfg.replays = defReplay;
    // D512 amended: one plugin root for the host (--plugin-root) and the UI server (its downloads): the configured one
    // (UJWALAM_PLUGIN_ROOT, host.local.json, dev .vendor/obs-plugins), else <dataDir>/obs-plugins. Made here so a plugin
    // downloaded later loads at the next engine start without a new launcher.
    const pr = pluginRootFor({ configured: hostCfg.pluginRoot, dataDir });
    try { mkdirSync(pr, { recursive: true }); hostCfg.pluginRoot = pr; } catch (e) {
      hostCfg.pluginRoot = existsSync(pr) ? pr : undefined;
      console.log(`[studio] WARNING: plugin folder not usable (${String(e?.code ?? 'error').slice(0, 40)}); downloaded plugins do not load`);
    }
  }
  // LU5 (D343, flag service-swap): a host update staged while live and not applied before the app closed, or applied at
  // an earlier stop, is started from its checked copy (live/releases) until the installed release catches up.
  // Each one is a TRIAL (Codex review): it must get ready (and load the project in alpha mode) or it is rejected for
  // good and the next one (pending, then last known good, then the installed host) starts instead.
  const ownRelease = readRelease(REPO);
  let startupHost = null;
  let startupCandidates = [];
  const installedHost = hostCfg ? { exe: hostCfg.exe, runtime: hostCfg.runtime, overlayScript: hostCfg.overlayScript } : null;
  const useHost = (e) => { hostCfg.exe = e.exe; hostCfg.runtime = e.runtime; hostCfg.overlayScript = e.overlayScript ?? installedHost.overlayScript; };
  const tryNote = (c) => console.log(`[studio] host update ${c.entry.version} ${c.kind === 'pending' ? 'staged before the last close is tried now' : 'in use (last good)'} (the overlay server follows the host)`);
  if (swapOn && hostCfg && args['fake-host'] !== true) {
    const t = takeStartupHost({ dataDir, own: ownRelease, script: /\.m?js$/i.test(hostCfg.exe ?? ''), runtime: hostCfg.runtime ?? null });
    for (const d of t.dropped) console.log(`[studio] host update record removed (${d})`);
    startupCandidates = t.candidates;
    startupHost = startupCandidates.shift() ?? null;
    if (startupHost) { useHost(startupHost.entry); tryNote(startupHost); }
  }
  const hostExe = hostCfg?.exe;
  const hostDiscovery = path.join(dataDir, 'host.json');
  if (args['fake-host'] !== true && hostExe && existsSync(hostExe) && hostCfg.runtime) {
    let hostConfigFile;
    if (alpha) {
      try {
        const monitoringOutput = readProfile(typeof args.profile === 'string' ? path.resolve(args.profile) : path.join(REPO, 'data', 'profile.local.json'))?.devices?.monitoringOutput?.name ?? null;
        hostConfigFile = writeHostConfig(dataDir, alphaHostConfig({ dataDir, feedbackDir, hotkeys: hk.overrides, monitoringOutput, cleanGameplay: (({ clips }) => hostCleanGameplay(clips.cleanGameplay, undefined, clips.cleanGameplayPauseLive))(readSettings(dataDir)) }));
        console.log(`[studio] host config: ${hostConfigFile} (hotkeys on, replay ${ALPHA_REPLAY_SECONDS} s autostart, feedback folder ${feedbackDir}, monitoring output ${monitoringOutput ? 'from the profile' : 'Windows default'})`);
      } catch (e) { console.log(`[studio] host config could not be written owner-only (${e.message}); stopping`); await stopAll(); return 1; }
    }
    let outputsParamsFile = null; // the planned graph for --outputs (below, once the event core's port is known)
    const { planFile } = await import('../../app/host/lib/outputs-plan.mjs');
    // One plan attempt: the plan file and its planned graph. Real host + --live: the stored server addresses' schemes
    // (only the scheme, the value is dropped at once) choose "auto" transports (Twitch: rtmp or rtmps) and check named
    // ones. A stand-in (script) host reaches no platform, so nothing is read for it and "auto" stays unresolved.
    // The live plan is planned by stream-apply.mjs (D387), the same code the UI server's runtime apply uses.
    liveSchemes = args.live === true && !/\.m?js$/i.test(hostExe);
    const planOnce = async ({ instagramOn, facebookOn = false }) => {
      if (args.live === true) {
        const file = livePlanFile({ dataDir, streamSettingsOn: createFlags({ dataDir }).isOn(STREAM_SETTINGS_FLAG), instagramOn, facebookOn });
        return { file, planned: await planLive(file, { select: lt.select, readSchemes: liveSchemes }) };
      }
      const file = typeof args.outputs === 'string' ? path.resolve(args.outputs) : alpha ? ALPHA_RECORD_PLAN : null;
      if (!file) return { file: null, planned: null };
      return { file, planned: planFile(file, { allowLive: false }) };
    };
    // D454 (before the plan is made): YouTube at its real size (1080p, portrait 1080x1920), once per data folder (marker outputs/stream-size-migrated.json)
    try { migrateStreamSize(dataDir, { log: (l) => console.log(`[studio] ${l}`) }); } catch (e) { console.log(`[studio] WARNING: stream size not moved to 1080p (${String(e?.message ?? 'error').slice(0, 120)})`); }
    let planPath = null, planned = null;
    try {
      // D453: Facebook and Instagram are outputs of Settings > Stream; the old facebook-live / instagram-live flags are
      // moved into the setup once (an output appears when the flag was on and it was used: ticked, a Page or a key saved).
      if (args.live === true) { try { await migrateLiveExtras(dataDir, { streamSettingsOn: createFlags({ dataDir }).isOn(STREAM_SETTINGS_FLAG), log: (l) => console.log(`[studio] ${l}`) }); } catch (e) { console.log(`[studio] WARNING: Facebook / Instagram outputs not moved into Settings > Stream (${String(e?.message ?? 'error').slice(0, 120)})`); } }
      ({ file: planPath, planned } = await planForStart({ live: args.live === true, instagramOn: args.live === true,
        facebookOn: args.live === true, planOnce,
        recordPlan: alpha ? () => ({ file: ALPHA_RECORD_PLAN, planned: planFile(ALPHA_RECORD_PLAN, { allowLive: false }) }) : null, log: (l) => console.log(`[studio] ${l}`) }));
    } catch (e) { console.log(`[studio] outputs plan refused: ${e.message}`); await stopAll(); return 1; }
    livePlan = args.live === true && planPath !== ALPHA_RECORD_PLAN ? planPath : null;
    if (planPath) {
      // An O1 plan file (app/host/outputs/*.json): validated against data/platforms, configured at host start, nothing
      // started. Real targets only with --live (alpha-live.json; the host then runs with --allow-live).
      const { params, report } = planned;
      instagramLive = args.live === true && params.sinks.some((s) => s.id === instagramAddon().sink.id);
      facebookLive = args.live === true && params.sinks.some((s) => s.id === loadFacebookAddon().sink.id);
      if (planned.dropped?.length) console.log(`[studio] outputs: ${planned.dropped.join(', ')} left out (optional recording; its stream is not in this start, so it would add an encoder)`);
      if (planned.unresolved?.length) console.log(`[studio] outputs: ${planned.unresolved.join(', ')} transport "auto" not chosen (stand-in host: no server address read)`);
      else if (args.live === true) for (const s of params.sinks) if (s.target?.urlRef) console.log(`[studio] sink ${s.id}: transport ${s.target.transport} (the scheme of the server address in ${s.target.urlRef})`);
      const ltp = liveTestPlanProblems(lt, params.sinks);
      if (ltp.length) { for (const p of ltp) console.log(`[studio] ${p}`); await stopAll(); return 2; }
      if (lt.select) console.log(`[studio] LIVE sinks: ${params.sinks.map((s) => s.id).join(', ')} (--sinks)`);
      if (livePlan) console.log(`[studio] LIVE plan: ${path.relative(REPO, planPath)} (real targets configured, nothing started; start with Start stream)`);
      else if (planPath === ALPHA_RECORD_PLAN) console.log(`[studio] record plan: ${path.relative(REPO, planPath)} (Record saves H and V .mkv; streaming needs the LIVE start: Ujwalam.cmd --live)`);
      for (const w of report.warnings) console.log(`[studio] outputs plan warning: ${w.code}`);
      const f = path.join(hostCfg.dataDir, 'outputs-params.json');
      mkdirSync(hostCfg.dataDir, { recursive: true });
      writeFileSync(f, JSON.stringify(params, null, 2));
      outputsParamsFile = f;
      hostParamsFile = f;
    }
    const spec = hostLaunchSpec({ hostCfg, hostDiscovery, args, alpha, corePort, coreApiToken: coreTokens.api, hostConfigFile, coreSystemToken: coreTokens.system, coreDataDir: dataDir, embedded: !!shellPaths });
    for (const n of spec.notes) console.log(`[studio] WARNING: ${n}`);
    const hostArgs = spec.argv;
    if (outputsParamsFile) hostArgs.push('--outputs', outputsParamsFile);
    const logsDir = path.join(dataDir, 'logs');
    // What spawnHost starts; an LU5 host update (D343) replaces it, a failed one puts the previous one back.
    hostRun = { exe: hostExe, args: hostArgs, script: /\.m?js$/i.test(hostExe), runtime: hostCfg.runtime, root: startupHost?.entry?.root ?? null };
    const spawnHost = () => {
      removeStaleDiscovery(hostDiscovery);
      // D512 amended: a plugin download or removal that waited for the old host to let go of its files is done now
      if (hostCfg.pluginRoot) {
        try { for (const a of applyPending(listPluginSpecs(), hostCfg.pluginRoot)) console.log(`[studio] plugin ${a.id}: ${a.did} before the host start`); } catch { /* the host starts with what is there */ }
      }
      const hostLog = openHostLog(logsDir);
      hostLogFile = hostLog.file;
      const { exe: runExe, args: runArgs, script } = hostRun;
      const child = spawn(script ? process.execPath : runExe, script ? [runExe, ...runArgs] : runArgs, {
        stdio: ['pipe', hostLog.fd, hostLog.fd], // stdin: the parent pipe (D234)
        env: { ...process.env, ...spec.env, ...PARENT_PIPE, UJWALAM_HOST_TOKEN: hostToken, UJWALAM_HOST_MARKERS_TOKEN: hostMarkersToken, UJWALAM_HOST_CLIPS_TOKEN: hostClipsToken, UJWALAM_HOST_DISCOVERY: hostDiscovery, UJWALAM_FACE_LINK_KEY: faceKey },
        windowsHide: true,
      });
      closeSync(hostLog.fd); // the child holds its own handle
      const i = children.indexOf(hostChild);
      if (i >= 0) children.splice(i, 1);
      children.push(child);
      hostChild = child;
      faceTell(); // a restarted host has a new pid: the face worker follows it
      console.log(`[studio] host log: ${hostLog.file}`);
      return child;
    };
    // A candidate's copy is hashed once more right before its spawn (Codex re-review); a changed copy is rejected and
    // the next candidate (finally the installed host) is used.
    const nextCandidate = () => {
      startupHost = startupCandidates.shift() ?? null;
      const e = startupHost?.entry ?? installedHost;
      if (startupHost) tryNote(startupHost); else console.log('[studio] starting the installed host');
      useHost(e);
      hostRun = { exe: e.exe, args: hostArgsFor(hostRun.args, { runtime: e.runtime, overlayScript: hostCfg.overlayScript }), script: /\.m?js$/i.test(e.exe), runtime: e.runtime, root: startupHost?.entry?.root ?? null };
    };
    const checkCandidate = () => {
      while (startupHost) {
        const bad = hostEntryProblem(startupHost.entry, { script: /\.m?js$/i.test(hostCfg?.exe ?? ''), runtime: hostCfg?.runtime ?? null });
        if (!bad) return;
        rejectHost(dataDir, startupHost.entry, bad, (l) => console.log(`[studio] ${l}`));
        console.log(`[studio] WARNING: host update ${startupHost.entry.version} not started (${bad}); it is not tried again`);
        nextCandidate();
      }
    };
    checkCandidate();
    clock.mark('plan');
    spawnHost();
    hostDiscoveryFile = hostDiscovery;
    // The UI server and the browser start only after the host has written its discovery file (up to 60 s), so the page never meets the fake backend first.
    let disc = await waitForDiscovery(hostDiscovery, hostChild, startupHost ? updateReadyMs() : undefined);
    clock.mark('host-ready');
    let projectLoaded = false;
    // LU5 startup trial (Codex review of D343): a host release from host-update.json must get ready and load the
    // project; otherwise it is rejected (never tried again) and the next candidate, finally the installed host, starts.
    while (startupHost) {
      let problem = disc ? null : 'the host did not get ready';
      if (!problem && alpha) {
        try {
          alphaClient = new HostClient({ port: disc.port, token: hostToken });
          await alphaProject({ client: alphaClient, dataDir, args, hostCfg, embedded: !!shellPaths });
          projectLoaded = true;
        } catch (e) { alphaClient = null; problem = `the project did not load on it (${String(e?.message ?? e).slice(0, 120)})`; }
      }
      if (!problem) {
        acceptHost(dataDir, startupHost.entry, (l) => console.log(`[studio] ${l}`));
        console.log(`[studio] host update ${startupHost.entry.version} started and is now the last good host`);
        break;
      }
      rejectHost(dataDir, startupHost.entry, problem, (l) => console.log(`[studio] ${l}`));
      console.log(`[studio] WARNING: host update ${startupHost.entry.version} did not start (${problem}); it is not tried again`);
      const failed = hostChild;
      if (!(await stopHostChild(disc ? new HostClient({ port: disc.port, token: hostToken }) : null, failed))) {
        console.log(`[studio] the failed host did not exit (pid ${failed.pid}); stopping`);
        await stopAll();
        return 1;
      }
      nextCandidate();
      checkCandidate();
      spawnHost();
      disc = await waitForDiscovery(hostDiscovery, hostChild, startupHost ? updateReadyMs() : undefined);
    }
    console.log(`[studio] libobs host ${disc ? 'started' : 'NOT ready (see the host log)'}${args['allow-devices'] === true ? ' (devices ALLOWED)' : ' (devices off)'}${alpha ? ', previews H and V' : ''}`);
    if (alpha) {
      if (!disc) { console.log('[studio] alpha: the host is not ready; stopping'); await stopAll(); return 1; }
      try {
        if (!projectLoaded) {
          alphaClient = new HostClient({ port: disc.port, token: hostToken });
          await alphaProject({ client: alphaClient, dataDir, args, hostCfg, embedded: !!shellPaths });
        }
        clock.mark('project');
        await alphaStatus(alphaClient);
        clock.mark('status');
        if (lt.bandwidthTest) {
          const bp = bandwidthTestProblems(await alphaClient.call('outputs.status'));
          if (bp.length) {
            for (const p of bp) console.log(`[studio] TWITCH BANDWIDTH TEST NOT ACTIVE: ${p}; stopping (nothing was started)`);
            await stopAll();
            return 1;
          }
          console.log('[studio] twitch bandwidth test: ON for every twitch sink (the stream is received by Twitch, not broadcast)');
        }
      } catch (e) {
        console.log(`[studio] alpha project failed: ${e.message}`);
        for (const x of (e.errors ?? e.details ?? []).slice(0, 10)) console.log(`[studio]   ${x.path ?? ''} ${x.message ?? x}`);
        await stopAll();
        return 1;
      }
    }
    // Live clipper state (LC1, D333 proposed): shown in the task panel and in clips/status.json (record-clips.mjs), read
    // by the readiness check. state: running | restarting (it stopped; a restart is scheduled) | gave-up (the last allowed
    // restart also stopped) | not-started (reason). Codex review of LC1: "gave-up" is set only when no restart is pending.
    const lcView = { state: 'not-started', reason: 'the studio is starting', restarts: 0, maxRestarts: LIVE_CLIPPER_MAX_RESTARTS };
    let syncWorkers = () => {};
    let lagFeed = () => {}; // D454 lag pause (set up with the workers below)
    let qualityFeed = () => {}; // D468 stream quality timeline (set up with the workers below)
    let loadFeed = () => {}; // D488 e per-stream load log (set up with the quality timeline)
    let lagPaused = () => false;
    let brakeFeed = () => {}; // D494 stream brake (set up with the lag pause below)
    let brakeStale = () => {};
    let brakeLevel = () => 0;
    let brakeReset = () => {};
    // Start-up time (2026-11-19): the live clipper and the face worker (Python, GPU models) start WORKER_START_DELAY_MS
    // after this point, so they do not compete with the studio window opening. Neither is needed before Go live is
    // clicked, and both only act while live or recording.
    const workersFrom = Date.now() + WORKER_START_DELAY_MS;
    // A stream or recording that starts inside the delay starts them at once (Codex, 2026-11-19: no missed first moments).
    let workersDue = false;
    const syncWorkersWhenDue = (status = null) => {
      if (!workersDue && (Date.now() >= workersFrom || (status && (isLive(status) || isRecording(status))))) workersDue = true;
      if (workersDue) syncWorkers();
    };
    // Feature settings (2026-11-26): finished features (BeatDrop, the long video, ...) are Settings toggles stored in
    // settings.json features; a value the user set with the old flag switch is copied there once (services/flags).
    try { const moved = migrateFeatureSettings({ dataDir }); if (moved.length) console.log(`[studio] feature switches moved to Settings: ${moved.join(', ')}`); } catch (e) { console.log(`[studio] feature switches not moved: ${e.message}`); }
    // One flags instance for the 5 s loops: isOn re-reads flags.local.json only when it changed (services/flags).
    let workerFlags = null;
    const flagIsOn = (id) => { try { workerFlags ??= createFlags({ dataDir }); return workerFlags.isOn(id); } catch { return false; } };
    if (disc && alpha) {
      // Clips from each finished recording (D283, flag clip-pipeline): outputs.status every 5 s; the discovery file is
      // read each time, so a restarted host is followed.
      const liveClipsFlag = () => flagIsOn('live-clips');
      // D494: kill snaps (posting, SM15) render from the live clipper's replay saves while live: on in stories.json, not
      // switched off by the user, and allowed with the user's click. Any read error: assume they need the saves.
      const killSnapsNeedSaves = () => {
        try {
          if (loadStoriesConfig().storyKinds?.['kill-snap'] === false) return false;
          const g = createStoryGate(dataDir);
          return g.switchOn('kill-snap') && g.allowed('kill-snap');
        } catch { return true; }
      };
      // D454: while live, late or skipped frames pause the live clipper and the face worker (lag-pause.mjs); they start
      // again once the stream is smooth. The clip jobs from the recording after the stream are not affected.
      let lagPause = null;
      // one reused host client for face.setRate / face.status (made again when the host's port changes), 3 s timeout
      let faceClient = null;
      const faceCall = (method, params) => {
        const d = JSON.parse(readFileSync(hostDiscovery, 'utf8'));
        if (!faceClient || faceClient.port !== d.port) faceClient = { port: d.port, c: new HostClient({ port: d.port, token: hostToken, timeoutMs: 3000 }) };
        return faceClient.c.call(method, params);
      };
      const faceRate = createFaceRateSync({ call: (m, p) => { try { return faceCall(m, p); } catch (e) { return Promise.reject(e); } } });
      try { lagPause = createLagPause(); } catch (e) { console.log(`[studio] lag pause off: ${String(e?.message ?? e).slice(0, 120)}`); }
      // D494 stream brake (stream-brake.mjs, data/outputs/guard/stream-brake.json): while live, late, skipped or dropped
      // frames or a GPU/NVENC load that stays high raise it. Level 1 pauses the live clipper and the face worker (as the
      // lag pause does); level 2 also calms the overlay effects (host overlay.brake). It steps down one level after a
      // healthy stretch. Every change goes to the studio log and the open load log; Settings shows it (live/stream-brake.json).
      // host.status at most once per tick, 2 s timeout, never awaited by the tick; errors drop the load part only.
      let brake = null;
      const onDrops = (pct, at) => { // network drops: logged only (D494 review), never a brake step
        console.log(`[studio] stream: ${pct} % of frames dropped on the way to a platform (network); the brake does not act on that`);
        try { loadLog?.note({ type: 'network-drops', pct }, at); } catch { /* the log is a record, never in the way */ }
      };
      try { brake = createStreamBrake({ onDrops }); } catch (e) { console.log(`[studio] stream brake off: ${String(e?.message ?? e).slice(0, 120)}`); }
      // D494 review: starts at -1, so the first tick tells the host (a level 2 kept from an earlier launcher is cleared)
      const brakeSender = brake ? createBrakeSender({ overlayBrake: (lv) => brake.overlayBrake(lv) }) : null;
      let brakeBusy = false; let brakeFedAt = null;
      const brakeHost = () => { const d = JSON.parse(readFileSync(hostDiscovery, 'utf8')); return new HostClient({ port: d.port, token: hostToken, timeoutMs: 2000 }); };
      const brakeChanged = (ch, at) => {
        console.log(`[studio] stream brake ${ch.from} -> ${ch.to} (${ch.why})${ch.to >= 2 ? ': live clips and face effects paused, overlay effects calmed' : ch.to === 1 ? ': live clips and face effects paused to protect the stream' : ': background work starts again'}`);
        try { loadLog?.note({ type: 'brake', from: ch.from, to: ch.to, why: ch.why, values: brake.view().values }, at); } catch { /* the log is a record, never in the way */ }
        writeBrakeState(dataDir, brake.view(), at);
        if ((ch.from >= 1) !== (ch.to >= 1)) syncWorkers();
      };
      const brakeSend = async (c, at) => { // the overlay guards follow the level; a failed or stale send is tried again
        try { await brakeSender.send((m, p) => c.call(m, p), brake.level(), at); } catch (e) {
          // overlay server off (UNAVAILABLE, -32004): no brake held there; level 0 counts as told. Else: next tick.
          if (e?.code === -32004 && brake.level() === 0) await brakeSender.release(async () => {}).catch(() => {});
        }
      };
      brakeFeed = (st, at) => {
        if (!brake || brakeBusy) return;
        const live = isLive(st);
        if (!live) { // off air: no host.status; the brake lets go at once (stream end) and the host hears level 0
          brakeFedAt = at;
          const ch = brake.feed(st, null, at);
          if (ch) brakeChanged(ch, at);
          if (!brakeSender.due(0, at)) return;
        }
        brakeBusy = true;
        void (async () => {
          let c = null; let host = null;
          try { c = brakeHost(); } catch { /* no discovery file: frames only */ }
          if (live) {
            if (c) host = await c.call('host.status').catch(() => null);
            brakeFedAt = at;
            const ch = brake.feed(st, host, at);
            if (ch) brakeChanged(ch, at);
            else if (brake.level() > 0) writeBrakeState(dataDir, brake.view(), at); // Settings: still fresh
          }
          if (c) await brakeSend(c, at);
        })().catch(() => {}).finally(() => { brakeBusy = false; });
      };
      // No stream status for 1.5 windows (host restarting or gone): the brake lets go, like the lag pause (D454 review).
      brakeStale = (at = Date.now()) => {
        if (!brake || !brake.level() || brakeFedAt === null || at - brakeFedAt <= 15_000) return;
        const ch = brake.reset();
        if (ch) brakeChanged({ ...ch, why: 'no stream status' }, at);
      };
      brakeLevel = () => brake?.level() ?? 0;
      brakeReset = () => { const ch = brake?.reset(); if (ch) { writeBrakeState(dataDir, brake.view()); console.log('[studio] stream brake released (studio stopping)'); } };
      // D494 review: the studio is stopping: level 0 to the host (it keeps the brake for its overlay child), 1 s at most
      brakeRelease = async () => {
        if (!brakeSender || brakeSender.sent() === 0) return;
        try { const c = brakeHost(); await Promise.race([brakeSender.release((m, p) => c.call(m, p)), new Promise((r) => setTimeout(r, 1000).unref())]); } catch { /* host gone: nothing holds the brake */ }
      };
      lagFeed = (st, at) => {
        const ch = lagPause?.feed(st, at);
        if (ch === 'paused') { console.log(`[studio] stream frames late or skipped (${lagPause.view().worstPct} % over the last seconds): live clipper and face worker paused`); syncWorkers(); }
        else if (ch === 'resumed') { console.log('[studio] stream smooth again: live clipper and face worker start again'); syncWorkers(); }
        // D470: the face link sends fewer frames while live (lag-pause.json faceFpsWhileLive). Sent on a change, and again
        // when face.status shows another interval (restarted host); one call at a time, never awaited, errors dropped.
        void faceRate.tick(lagPause?.faceFps(), at);
      };
      lagPaused = () => lagPause?.paused() === true || brakeLevel() >= 1;
      lagReset = () => { lagPause?.reset(); brakeReset(); };
      // D468 stream quality timeline (flag stream-quality, ON): while live, every sampleSec one row of counter deltas and
      // load from host.status (+ overlay.stats for effects) and the new host log lines as events; a report at the end.
      // Read-only RPCs with a short timeout, never awaited by this tick, one at a time; every error is dropped.
      // D488 e: the per-stream load log (load-log.mjs; same flag and folder): while live or recording, every 5 s one
      // host.processes call (one snapshot in the host, no process started), never awaited by this tick; its plain
      // summary goes into the quality report.
      let loadLog = null;
      try {
        loadLog = createLoadLog({ dataDir, log: (l) => console.log(`[studio] ${l}`), rootPid: process.pid,
          extraExe: { node: [path.basename(process.execPath).toLowerCase()] },
          call: (m, p) => { const d = JSON.parse(readFileSync(hostDiscovery, 'utf8')); return new HostClient({ port: d.port, token: hostToken, timeoutMs: 60_000 }).call(m, p); } }); // the log stops waiting at 2 s; the call stays in flight until the host answers, so calls never stack (D488 review)
      } catch (e) { console.log(`[studio] stream load log off: ${String(e?.message ?? e).slice(0, 120)}`); }
      loadFeed = (st, at) => { if (loadLog && flagIsOn(STREAM_QUALITY_FLAG)) void loadLog.tick(st, at).catch(() => {}); };
      let quality = null;
      try { quality = createStreamQuality({ dataDir, log: (l) => console.log(`[studio] ${l}`), loadSummary: () => loadLog?.summary()?.text ?? null }); } catch (e) { console.log(`[studio] stream quality off: ${String(e?.message ?? e).slice(0, 120)}`); }
      const qualityTail = createLogTail();
      let qualityBusy = false;
      qualityEnd = () => {
        try { loadLog?.end(); } catch { /* closing anyway */ }
        try { quality?.end(); } catch { /* closing anyway */ }
      };
      qualityFeed = (st, at) => {
        if (!quality || qualityBusy || !flagIsOn(STREAM_QUALITY_FLAG)) return;
        if (!isLive(st) && !quality.active()) { qualityTail.reset(); return; }
        if (isLive(st) && !quality.due(at)) return;
        qualityBusy = true;
        void (async () => {
          let host = null; let overlay = null; let logLines = [];
          if (isLive(st)) {
            try {
              const d = JSON.parse(readFileSync(hostDiscovery, 'utf8'));
              const c = new HostClient({ port: d.port, token: hostToken, timeoutMs: 2000 });
              host = await c.call('host.status').catch(() => null);
              overlay = await c.call('overlay.stats').catch(() => null);
            } catch { /* host restarting: counters only */ }
            logLines = await qualityTail.read(hostLogFile, { fromEnd: !quality.active() }).catch(() => []);
          }
          const rc = recordClips?.state?.();
          const state = { liveClipper: lcView.state, lagPaused: lagPaused(), clipJob: rc?.running ? `${rc.running.type ?? 'job'} ${rc.running.name ?? ''}`.trim() : null };
          const r = quality.tick({ outputs: st, host, overlay, state, logLines }, at);
          if (r?.ended) qualityTail.reset();
        })().catch(() => {}).finally(() => { qualityBusy = false; });
      };
      // D488 d: the host at Above Normal while a stream or recording runs, Normal otherwise (setting host-priority-live, ON).
      const hostPriority = createHostPriority({ log: (l) => console.log(`[studio] ${l}`) });
      let tidyOnAir = false; // the storage tidy's per-item live check: the last host status said live or recording (D497 review)
      const priorityFeed = (st) => {
        try { tidyOnAir = isLive(st) || isRecording(st); } catch { tidyOnAir = true; }
        try { hostPriority.tick({ pid: hostChild && hostChild.exitCode === null && hostChild.signalCode === null ? hostChild.pid : undefined, flagOn: flagIsOn(HOST_PRIORITY_FLAG), onAir: isLive(st) || isRecording(st) }); } catch { /* never in the way of the tick */ }
      };
      // D469 storage manager for the automatic tidy (the UI server has its own for Settings > Storage).
      const storageTidy = createStorage({ dataDir, log: (l) => console.log(`[studio] ${l}`),
        status: async () => { const d = JSON.parse(readFileSync(hostDiscovery, 'utf8')); return new HostClient({ port: d.port, token: hostToken }).call('outputs.status'); },
        clipBusy: () => { const s = recordClips?.state?.(); return !!s && (!!s.running || (s.queued?.length ?? 0) > 0 || (s.asks?.length ?? 0) > 0 || (s.waitingForYou ?? 0) > 0); },
        liveNow: () => tidyOnAir, clipState: () => { const s = recordClips?.state?.(); return { running: s?.running ?? null, queued: s?.queued ?? [], asks: s?.asks ?? [] }; },
        clipperWatching: () => recordClips?.state?.()?.liveClipper?.watching === true,
        recordingsFolder: () => hostCfg?.recordings ?? null, replaysFolder: () => replaysFolder(dataDir, readSettings(dataDir), hostCfg?.recordings ?? null), clipsFolder: () => clipsFolder(dataDir), longOn: () => flagIsOn('long-highlights-video'),
        flagOn: () => flagIsOn(STORAGE_FLAG), writeTask: writeTaskFile });
      // User 2026-12-04: copies go as soon as their posts are out, and uploads happen between clip jobs, so the tidy
      // also runs hourly (off air only: autoTidy checks live and recording itself; a clip job keeps run folders).
      setInterval(() => { storageTidy.autoTidy('timer').catch(() => {}); }, STORAGE_TIDY_EVERY_MS).unref();
      recordClips =createRecordClips({ clipRoot: CLIP_ROOT, dataDir, project: alpha ? alphaFile(dataDir) : null, log: (l) => console.log(`[studio] ${l}`), // D540 M1: the switch defers to the posting monitor while it runs (status forwarded, clip jobs handed over) and
        // posts itself otherwise; every pass of either runs inside the pass lock (no two passes at a hand-over).
        postChain: createPostingSwitch({ dataDir, log: (l) => console.log(`[studio] ${l}`), chain: createPostChain({ dataDir, log: (l) => console.log(`[studio] ${l}`), aiText: true, instagram: true, // D444 IP2: Instagram Reels (flag instagram-autopost; nothing until connected)
 // D443 T2: AI post text after the stream (flags ai-post-text + local-ai-model)
        passGuard: postingPassGuard(dataDir),
        // The launcher's own profile (2026-11-20): an install keeps it in <install>/data, not beside the version's code,
        // and without it every package kept {handles.x}/{links.x} unfilled, so auto-post approved nothing.
        profileFile: typeof args.profile === 'string' ? path.resolve(args.profile) : path.join(REPO, 'data', 'profile.local.json') }) }),
        liveClipper: () => ({ ...lcView, flagOn: liveClipsFlag() }),
        // LL4 (D342): the after-stream game pack check, last in the clip queue, only with its flag on.
        trainFlag: () => flagIsOn('learning-train'),
        // Start-up time (2026-11-19): last session's unfinished clip jobs wait until the studio is open (the 5 s tick starts them).
        resumeHoldMs: CLIP_RESUME_HOLD_MS,
        // D403 (flag delete-processed-recordings): processed recordings are deleted from the recordings folder in use
        // (Settings, else <host data>/recordings), never from anywhere else.
        recordingsFolder: () => hostCfg?.recordings ?? null,
        // Settings > Clips toggles (settings.json features; flagIsOn reads them first, services/flags):
        // Delete clipped recordings, Long highlights video, BeatDrop montage after each stream.
        cleanupFlag: () => flagIsOn('delete-processed-recordings'), longFlag: () => flagIsOn('long-highlights-video'), beatdropFlag: () => flagIsOn('beatdrop'),
        // D469 ST3 automatic tidy (Settings > Storage, flag storage-auto-tidy, on by default): unfinished render files,
        // uploaded post copies past their days and old versions after an update; off air, after each clip job and at start-up.
        tidy: (why) => storageTidy.autoTidy(why),
        // D494: the live clipper saves replays while live only for "Process clips while live" (Settings > Clips, off by
        // default) or for kill snaps that are on and allowed (they are cut from those saves while live; read-only check).
        liveSaves: () => flagIsOn(PROCESS_CLIPS_LIVE_FLAG) || killSnapsNeedSaves(),
        // Codex round 2 (main session): a fresh outputs.status right before each spawn (the same call as the tick's);
        // the clip queue starts the job only when it answers within 1 s that the outputs allow it.
        freshStatus: async () => {
          const d = JSON.parse(readFileSync(hostDiscovery, 'utf8'));
          return new HostClient({ port: d.port, token: hostToken }).call('outputs.status');
        } });
      const clipTick = async () => {
        if (stopping) return;
        // Idle load (2026-11-18): the live clipper and the face worker run only while wanted (flags and clip settings,
        // switched while live); a clipper that could not start (no capture device yet) starts once it can.
        syncWorkersWhenDue();
        try {
          // The host watch loop reads outputs.status every 2 s; a fresh answer from it is used (one call fewer).
          // Codex review: the clip queue gets the time of the answer, so a job never starts on an old status.
          const recent = hostSup?.recentSample?.(2500);
          if (recent) { priorityFeed(recent.outputs); lagFeed(recent.outputs, recent.at); brakeFeed(recent.outputs, recent.at); qualityFeed(recent.outputs, recent.at); loadFeed(recent.outputs, recent.at); recordClips.feed(recent.outputs, recent.at); syncWorkersWhenDue(recent.outputs); return; }
          const d = JSON.parse(readFileSync(hostDiscovery, 'utf8'));
          const st = await new HostClient({ port: d.port, token: hostToken }).call('outputs.status');
          priorityFeed(st);
          lagFeed(st, Date.now());
          brakeFeed(st, Date.now());
          qualityFeed(st, Date.now());
          loadFeed(st, Date.now());
          recordClips.feed(st, Date.now());
          syncWorkersWhenDue(st);
        } catch { // host restarting: next tick; a pause ends once no status came for 1.5 windows (D454 review)
          if (lagPause?.stale() === 'resumed') { console.log('[studio] no stream status for a while: live clipper and face worker start again'); syncWorkers(); }
          brakeStale();
        }
      };
      setInterval(clipTick, 5000).unref();
      void clipTick();
    }
    // LL2 learning signals (D338): label rows from what the user already does (clips kept, deleted or renamed in My
    // clips, feedback-hotkey moments) into the local learning store <dataDir>/learning-store/. Background only, no flag.
    learning = createLearningSignals({ dataDir, feedbackDir, log: (l) => console.log(`[studio] ${l}`) });
    learning.start();
    if (disc && alpha) {
      // A worker the launcher no longer wants: its parent pipe (stdin) is closed, so it ends itself (D234); one that is
      // still running 10 s later is ended with its tree. Its exit is not a crash (no restart, no restart count).
      const endWorker = (c) => {
        c.endedOnPurpose = true;
        try { c.stdin.end(); } catch { /* already gone */ }
        const t = setTimeout(() => { if (!hasExited(c)) killChildTree(c); }, 10_000);
        t.unref();
        c.once('exit', () => clearTimeout(t));
      };
      // Live clipper (D226): runs only while wanted (idle load 2026-11-18: the live-clips flag is on, or clips are set
      // to "while live" or "while recording"; checked every 5 s on the clip tick, so a switch made while live applies),
      // and scans only while live or recording (live_worker.py). Only the clips token reaches it. Restarted after a
      // crash at most LIVE_CLIPPER_MAX_RESTARTS times; never stops the stream. One that cannot start yet (e.g. no
      // capture device on the game layer) is tried again on every clip tick, so binding the device later starts it (LC1).
      let lastReason = null;
      const settingsCache = createStatCache(); // settings.json read again only when it changed
      // The scene file is read again only when it changed (it is read on every tick while the clipper cannot start).
      const specCache = createStatCache();
      const clipperSpec = () => {
        const file = alphaFile(dataDir);
        return specCache(file, () => {
          try { return liveClipsSpec({ project: loadProject(file).project, dataDir, repo: CLIP_ROOT }); } catch { return { spec: null, reason: 'the scene file could not be read' }; }
        });
      };
      const clipperWanted = () => liveClipperWanted({ flagOn: flagIsOn('live-clips'), clips: settingsCache(path.join(dataDir, SETTINGS_FILE), () => readSettings(dataDir)).clips });
      // Codex review: a clipper that was switched off keeps its slot until it has exited (it may be saving a replay);
      // a crash restart is cancelled by a switch-off and checks the settings and the scene again before it starts.
      const clipSlot = createWorkerSlot({ end: endWorker });
      const spawnWorker = (spec, env) => {
        const c = spawn(spec.exe, spec.argv, { stdio: ['pipe', 'inherit', 'inherit'], windowsHide: true, env });
        c.stdin.on('error', () => {}); // the pipe closed by endWorker after the process went, or a worker that died mid-write
        children.push(c);
        c.once('exit', () => { const i = children.indexOf(c); if (i >= 0) children.splice(i, 1); });
        return c;
      };
      const startClipper = (spec) => clipSlot.launch(() => spawnWorker(spec, { ...clipsEnv({ hostClipsToken, hostDiscovery }), ...PARENT_PIPE }), (code, gen) => {
        if (stopping) return;
        const next = clipperExited(lcView, code);
        Object.assign(lcView, next.view);
        if (!next.restart) {
          console.log(`[studio] live clipper exited (${code}); not restarted again`);
          return;
        }
        console.log(`[studio] live clipper exited (${code}); restart ${lcView.restarts}/${LIVE_CLIPPER_MAX_RESTARTS} in 10 s`);
        // Bound to this generation (a switch-off cancels it); the settings and the scene are checked again first.
        clipSlot.retry(gen, () => {
          if (stopping || lcView.state !== 'restarting') return;
          if (!clipperWanted()) { Object.assign(lcView, clipperStoppedView(lcView)); return; }
          const lc = clipperSpec();
          if (!lc.spec) { lcView.state = 'not-started'; lcView.reason = lc.reason; return; }
          if (startClipper(lc.spec)) { lcView.state = 'running'; lcView.reason = null; }
        });
      });
      const syncClipper = () => {
        if (stopping) return;
        if (lagPaused() && clipperWanted()) {
          const braked = brakeLevel() >= 1; // D494: the stream brake, else the D454 lag pause
          if (clipSlot.stop()) console.log(`[studio] live clipper paused (${braked ? 'stream brake' : 'stream frames late or skipped'})`);
          Object.assign(lcView, { state: 'paused', reason: braked ? BRAKE_REASON : LAG_PAUSE_REASON });
          return;
        }
        if (lcView.state === 'paused') Object.assign(lcView, { state: 'not-started', reason: null });
        if (!clipperWanted()) {
          if (clipSlot.stop()) console.log(`[studio] live clipper stopped (${LIVE_CLIPPER_OFF_REASON})`);
          if (lcView.reason !== LIVE_CLIPPER_OFF_REASON || lcView.state !== 'not-started') Object.assign(lcView, clipperStoppedView(lcView));
          lastReason = LIVE_CLIPPER_OFF_REASON;
          return;
        }
        // Running, still stopping after a switch-off, or a restart pending: the next tick checks again.
        if (clipSlot.busy() || lcView.state !== 'not-started') return;
        const lc = clipperSpec();
        if (!lc.spec) {
          lcView.reason = lc.reason;
          if (lc.reason !== lastReason) console.log(`[studio] live clipper not started: ${lc.reason}`);
          lastReason = lc.reason;
          return;
        }
        if (!startClipper(lc.spec)) return;
        lcView.state = 'running'; lcView.reason = null;
        console.log(`[studio] live clipper started (OCR ${lc.spec.gpu ? 'GPU, DirectML' : 'CPU'}; scans only while live or recording)`);
      };
      // Face AI worker (D295 proposed): runs only while the face-ai flag is on (idle load 2026-11-18; checked every
      // 5 s on the clip tick, switched while live); no host token. A crash only makes the host's face effects fall back
      // to the plain camera. Restarted at most 5 times; switching the flag off and on again starts it fresh.
      const fs_ = faceSpec({ dataDir, repo: CLIP_ROOT });
      let syncFace = () => {};
      if (!fs_.spec) console.log(`[studio] face worker not started: ${fs_.reason}`);
      else {
        let restarts = 0;
        // Same rules as the clipper (Codex review): a stopping worker keeps the slot until it exits; a crash restart is
        // cancelled by a switch-off and checks the flag again. faceChild is only the running worker (faceTell).
        const faceSlot = createWorkerSlot({ end: endWorker });
        const startFace = () => {
          // stdin: the parent pipe (D234) and the control line (host pid + face link key); never env, never argv
          const c = faceSlot.launch(() => spawnWorker(fs_.spec, { ...faceEnv(), ...PARENT_PIPE }), (code, gen) => {
            if (stopping) return;
            if (restarts >= 5) { console.log(`[studio] face worker exited (${code}); not restarted again`); return; }
            restarts += 1;
            console.log(`[studio] face worker exited (${code}); restart ${restarts}/5 in 10 s`);
            faceSlot.retry(gen, () => { if (!stopping && flagIsOn('face-ai') && !faceSlot.busy()) startFace(); });
          });
          if (!c) return;
          faceChild = c;
          c.once('exit', () => { if (faceChild === c) faceChild = null; });
          faceTell();
        };
        let gaveUp = false;
        const faceModels = createModelGate('face-ai-models', {
          log: (m) => console.log(`[studio] ${m}`),
          onChange: (ok) => {
            if (!ok) console.log('[studio] face worker not started: the Face AI models are missing or damaged; download them in Settings > Downloads');
            else syncFace();
          },
        });
        syncFace = () => {
          if (stopping) return;
          const on = flagIsOn('face-ai');
          if (on && lagPaused()) { // D454: the stream first; face effects show the plain camera meanwhile
            faceChild = null;
            if (faceSlot.stop()) console.log(`[studio] face worker paused (${brakeLevel() >= 1 ? 'stream brake' : 'stream frames late or skipped'})`);
            return;
          }
          if (!on) {
            faceChild = null;
            if (faceSlot.stop()) console.log('[studio] face worker stopped (the face-ai switch is off)');
            restarts = 0; gaveUp = false;
            return;
          }
          if (faceSlot.busy() || gaveUp) return;
          if (restarts >= 5) { gaveUp = true; return; }
          // First use in this run: every Face AI model file is hashed once (Codex review round 2); a mismatch reads as
          // missing in Settings > Downloads and the worker is not started (face effects show the plain camera). The gate
          // checks again once the download finishes (its marker changes), and this 5 s sync then starts the worker.
          if (faceModels.check() !== true) return;
          startFace();
          console.log('[studio] face worker started (the face-ai switch is on)');
        };
      }
      syncWorkers = () => { syncClipper(); syncFace(); };
      if (WORKER_START_DELAY_MS > 0) setTimeout(() => { if (!stopping) syncWorkers(); }, WORKER_START_DELAY_MS).unref();
      else syncWorkers();
    }
    if (disc) {
      const liveSync = Number.isInteger(corePort) && corePort > 0 && HEX64.test(coreTokens?.system ?? '')
        ? createLiveStateSync({ setState: (state) => rpc({ port: corePort, token: coreTokens.system, method: 'live.set', params: { state }, timeoutMs: 2000 }) })
        : null;
      hostSup = superviseHost({
        logsDir, dataDir, hostCfg, args, alpha, hostToken, hostDiscovery, spawnHost, embedded: !!shellPaths,
        getChild: () => hostChild, isStopping: () => stopping,
        initialClient: alphaClient ?? new HostClient({ port: disc.port, token: hostToken }),
        onClient: (c) => { if (alpha) alphaClient = c; },
        onOutputs: liveSync ? (st) => liveSync.observe(st) : null,
        endSession, liveSession, authority,
      });
      let adapterRe = null;
      try { adapterRe = loadReadinessConfig().gpu.adapter; } catch (e) { console.log(`[studio] NVENC check skipped: data/live/readiness.json not usable (${e.message})`); }
      if (adapterRe) {
        const sup = hostSup;
        void healNvencAtStart({
          info: () => sup.client().call('host.info'),
          outputs: () => sup.client().call('outputs.status'),
          restart: () => sup.restartPlanned(() => {}, () => {}),
          gate: startGate, adapterRe, log: (m) => console.log(`[studio] ${m}`),
        }).catch((e) => console.log(`[studio] NVENC check failed: ${e.message}`));
      }
    }
  } else {
    console.log('[studio] BLOCKED-ON-HOST: no libobs host executable (build it with node app/host/tools/build.mjs, or set UJWALAM_HOST_EXE / --host-exe); the UI uses its fake backend');
    if (alpha) { console.log('[studio] alpha needs the libobs host; stopping'); await stopAll(); return 1; }
  }

  // LU5/LU7 update queue (D343): versions per part on the control page; with the flag service-swap on, updates from the
  // launcher's parent are applied at once when nothing is live, wait for one click (services) or for the stop (host)
  // when something is. outputs() reads a fresh outputs.status from the running host (none: nothing can be live).
  updates = createUpdates({
    dataDir, session: liveSession, own: ownRelease, accepting: swapOn, startupHost,
    outputs: async () => {
      if (!hostSup) return null;
      if (hostSup.restarting()) throw new Error('host restarting');
      return hostSup.client().call('outputs.status');
    },
    applyHost: hostSup ? async (entry) => {
      // Maintenance lock (Codex review of D343): first no new stream or recording start can reach the host (the gate
      // refuses leases and waits for starts on their way), then the go-live authority is revoked (no stream recovery),
      // then a last fresh status; a stream or recording that started before the lock sends the update back to waiting.
      // The lock is held until the new host runs or the old one is back.
      if (!(await startGate.hold('the video engine (host) is being updated'))) return { result: 'busy' };
      try {
        await authority.revoke('host-update');
        let st = null;
        try { st = await hostSup.client().call('outputs.status'); } catch { st = null; }
        if (outputsBusy(st)) return { result: 'busy' };
        const prev = hostRun;
        return await hostSup.restartPlanned(
          () => { hostRun = { ...prev, exe: entry.exe, script: /\.m?js$/i.test(entry.exe), args: hostArgsFor(prev.args, entry), runtime: entry.runtime, root: entry.root ?? null }; },
          () => { hostRun = prev; },
          () => hostEntryProblem(entry, { script: prev.script === true, runtime: prev.runtime ?? null }));
      } finally { startGate.end(); }
    } : null,
    hostInfo: () => ({ script: hostRun?.script === true, runtime: hostRun?.runtime ?? null }),
    swapService: async (service, root) => {
      // studio-window (LU4, D346): the studio slot, with the same entry check as a direct swap (the copy holds
      // studio/ujwalam-studio.exe). The queue runs it alone: never during a host replacement or another swap.
      const slot = service === 'event-core' ? coreSlot : service === 'studio-ui' ? uiSlot : service === 'studio-window' ? studioSlot : null;
      if (!slot) return { result: 'refused', reason: 'not wired in the launcher yet' };
      if (service === 'studio-window' && !swapEntryOk('studio', root)) return { result: 'refused', reason: 'the update copy holds no studio exe' };
      return slot.swap(path.resolve(root));
    },
    log: (l) => console.log(`[studio] ${l}`),
    pollMs: Math.max(100, Number(process.env.UJWALAM_UPDATE_POLL_MS ?? 2000) || 2000),
  });
  updates.mirror();

  // D387: the facts a runtime Settings > Stream apply needs (paths and flags only); also clears a pending setup, as this
  // start planned from the saved setup. A --live start with a real host configured (even when its live plan was refused
  // and the record plan runs: a fixed setup then applies on Save).
  try {
    writeLiveStart(dataDir, { live: args.live === true && hostParamsFile !== null, planFile: livePlan, paramsFile: hostParamsFile, instagram: instagramLive, facebook: facebookLive,
      select: lt.select ?? null, bandwidthTest: lt.bandwidthTest, readSchemes: liveSchemes });
  } catch (e) {
    try { rmSync(path.join(dataDir, LIVE_START_FILE), { force: true }); } catch { /* an old file then still names an older start */ }
    console.log(`[studio] WARNING: live-start facts not written (${String(e?.code ?? 'error').slice(0, 40)}): a Settings > Stream save applies at the next start`);
  }

  // 3. UI server
  clock.mark('workers');
  const uiArgs =[path.join(REPO, 'services', 'studio-ui', 'cli.mjs'), 'serve', '--data-dir', dataDir, '--feedback-dir', feedbackDir];
  uiArgs.push('--profile', typeof args.profile === 'string' ? path.resolve(args.profile) : path.join(REPO, 'data', 'profile.local.json'), '--release', path.join(REPO, 'release.json'));
  if (hostCfg?.recordings) uiArgs.push('--recordings', hostCfg.recordings);
  if (hostCfg?.pluginRoot) uiArgs.push('--plugin-root', hostCfg.pluginRoot); // D512 amended: Settings > Transitions downloads here
  if (typeof args['ui-port'] === 'string') uiArgs.push('--port', args['ui-port']);
  if (livePlan) uiArgs.push('--live-plan', livePlan);
  if (args['fake-host'] === true) uiArgs.push('--fake-host');
  // P5b autosave: layer edits accepted by the host are written into the alpha project file (project-sync.mjs).
  else if (alpha) uiArgs.push('--project', alphaFile(dataDir));
  // Flag service-swap: the front takes --ui-port (the port the user chose); each UI server process gets a free one.
  let uiFront = null;
  if (swapOn) {
    const want = uiArgs.indexOf('--port');
    uiFront = createFront({ backendPort: null, name: 'studio-ui', log: track.log, ...(want >= 0 ? { port: Number(uiArgs[want + 1]) } : {}) });
    if (want >= 0) uiArgs.splice(want, 2);
    fronts.push(uiFront);
    await uiFront.listen();
  }
  let uiSlot = null;
  // Only the first UI process gets the one-time login key. A swap replacement starts with key login off and takes the
  // key's state (used or not, its age, failures, lock) from the old process inside the front's switch (Codex review P2,
  // security), so a login URL already used can never log in again after a swap.
  let uiSpawned = 0;
  const keepPosting = uiKeepPosting({ dataDir }); // root null in a checkout: nothing is registered or started
  const spawnUi = (root) => {
    const first = uiSpawned++ === 0;
    const c = spawnUiServer({
      root, args: uiArgs.slice(1), keepPosting,
      extraEnv: { [SESSION_ENV]: liveSession, UJWALAM_UI_LAUNCH_KEY: first ? launchKey : '', UJWALAM_UI_KEY_LOGIN: first ? '' : 'off', UJWALAM_HOST_TOKEN: hostToken, UJWALAM_EVENT_CORE_PORT: String(corePort), UJWALAM_EVENT_CORE_API_TOKEN: coreTokens.api, UJWALAM_EVENT_CORE_SYSTEM_TOKEN: '', UJWALAM_REMOTE_TOKEN: remoteToken ?? '' },
    });
    // Every UI server process serves the one authority; only the exit of the current one closes it (LU3).
    serveAuthority(c, authority, { isOwner: (x) => !uiSlot || x === uiSlot.child(), gate: startGate });
    serveUpdates(c, updates); // LU7: an Apply now click on the control page or in the studio
    return c;
  };
  let ui = null; // flag off: the UI server process; flag on: uiSlot owns it (uiChild() is the current one)
  let uiPort = null;
  if (uiFront) {
    uiSlot = createUiSlot({ front: uiFront, root: REPO, spawn: spawnUi, onLine: (l) => console.log(l), onUnexpectedExit: () => endSession(0), ...track });
    try { await uiSlot.start(); uiPort = uiFront.port(); } catch (e) { console.log(`[studio] UI server: ${e.message}`); }
  } else {
    ui = spawnUi(REPO);
    children.push(ui);
    uiPort = await portFrom(ui, /listening on http:\/\/127\.0\.0\.1:(\d+)\//);
  }
  const uiChild = () => uiSlot?.child() ?? ui;
  if (!uiPort) { console.log('[studio] UI server did not start; stopping'); await stopAll(); return 1; }
  clock.mark('ui');

  console.log(`[studio] UI at http://127.0.0.1:${uiPort}/ (the login key is one-time and not printed). ${process.env.UJWALAM_NO_CONSOLE === '1' ? 'Closing the studio window stops everything (started without a console: ujwalam-start.exe).' : 'Ctrl-C stops everything.'}`);
  // Headless (D191): no browser. One exception for scripted runs (F2 real-host test): UJWALAM_BROWSER naming this
  // Node runs that script (windowsHide, no window) with the login URL, so it can drive the page API like the browser.
  const wantShell = shellMode === 'qt';
  const shellLogs = path.join(dataDir, 'logs');
  const shellSpec = shellPaths ? shellSpawnSpec({ uiPort, launchKey, ...shellPaths, logsDir: shellLogs, version: releaseVersion() }) : null;
  if (wantShell && !shellSpec && args['no-open'] !== true && !isHeadless()) console.log('[studio] the Qt studio shell is not built (npm run build:studio); opening the browser instead');
  let studioSlot = null; // LU4 (flag service-swap): the Qt studio window behind a stop-start slot
  if (args['no-open'] !== true && shellSpec && (!isHeadless() || studioHidden())) {
    const crashTimes = [];
    // A new one-time login key for the next studio window, on the UI server's stdin (through the slot when swaps are
    // on: a rearm during a UI swap waits and goes to the process that serves after it).
    const rearm = (key) => {
      try {
        if (uiSlot) return uiSlot.control(`rearm ${key}`);
        if (!uiChild()?.stdin?.writable) return false;
        uiChild().stdin.write(`rearm ${key}\n`);
        return true;
      } catch { return false; }
    };
    // One close (D280): the window closed by the user (exit 0; while live too, D332) stops
    // everything. Any other exit is a crash: the studio keeps running (a stream is never cut by a UI crash) and the
    // window is opened again (at most SHELL_RELAUNCH_MAX times in SHELL_RELAUNCH_WINDOW_MS), with a new one-time key
    // the UI server gets on its stdin pipe. Without a console (ujwalam-start.exe) the window is the only way to stop.
    // LU4: an exit a studio swap planned (swap-close, a new build on probation or rolled back) is only recorded; a user
    // close (exit 0) during a swap reaches the slot's onUserClose below.
    const watchShell = (shell, shellStarted) => {
      shell.on('exit', (code, signal) => {
        const i = children.indexOf(shell);
        if (i >= 0) children.splice(i, 1);
        const swap = studioSlot?.isPlanned(shell) === true;
        // Every exit goes to <logs>/studio-exits.jsonl too (the console may be hidden or gone; 2026-11-08 crash).
        let rec = null;
        try {
          mkdirSync(shellLogs, { recursive: true });
          rec = shellExitRecord({ code, signal, startedAt: shellStarted, reports: readdirSync(shellLogs).filter((n) => n.startsWith('studio-crash-')) });
          appendFileSync(path.join(shellLogs, SHELL_EXITS_FILE), `${JSON.stringify({ ...rec, stopping, ...(swap ? { swap: true } : {}) })}\n`);
        } catch { /* best effort: the log line below still says it */ }
        if (stopping || swap) return;
        if (code === 0) {
          console.log('[studio] studio window closed: stopping Ujwalam');
          stopAll().then(() => process.exit(0));
          return;
        }
        const what = `exit ${code}${rec?.codeHex ? ` = ${rec.codeHex}` : ''}${rec?.report ? `; crash report logs/${rec.report}` : ''}`;
        const t = Date.now();
        crashTimes.push(t);
        if (!shellRelaunchAllowed(crashTimes, t) || !uiChild()?.stdin?.writable) {
          // Nothing may run on with no window (user 2026-11-09, D311 proposed): unless a stream is live (a UI crash
          // never cuts a stream), everything stops, the clip job's whole process tree included.
          console.log(`[studio] Qt shell ended unexpectedly (${what}); NOT reopened (more than ${SHELL_RELAUNCH_MAX} crashes in ${SHELL_RELAUNCH_WINDOW_MS / 60000} min).`);
          void (async () => {
            let live = true; // unreadable: assume live, never cut a stream
            try { live = alphaClient ? isLive(await alphaClient.call('outputs.status')) : false; } catch { /* keep live = true */ }
            if (live) { console.log('[studio] a stream is live, so the studio keeps running without its window; stop the stream from the control page, then end it'); return; }
            console.log('[studio] nothing is live: stopping Ujwalam so nothing runs on without a window');
            stopAll().then(() => process.exit(0));
          })();
          return;
        }
        const key = hex(32);
        // Through the slot when swaps are on: a rearm during a swap waits and goes to the process that serves after it.
        if (!rearm(key)) { console.log(`[studio] Qt shell ended unexpectedly (${what}); could not reopen it`); return; }
        console.log(`[studio] Qt shell ended unexpectedly (${what}); the studio keeps running. Reopening the window in 2 s.`);
        setTimeout(() => {
          if (stopping) return;
          if (studioSlot) { try { studioSlot.start(studioSlot.root(), key); } catch (e) { console.log(`[studio] Qt shell could not be reopened: ${e.message}`); } return; }
          const again = shellSpawnSpec({ uiPort, launchKey: key, ...shellPaths, logsDir: shellLogs, version: releaseVersion() });
          if (again) startShell(again);
        }, 2000).unref();
      });
    };
    const startShell = (spec) => {
      const shell = spawn(spec.cmd, [], {
        stdio: 'ignore', env: spec.env,
        windowsHide: false // GUI window: the Qt studio window (default, D277); a GUI exe, no console
      });
      shell.on('error', (e) => console.log(`[studio] Qt shell failed to start: ${e.code ?? 'error'}`));
      watchShell(shell, Date.now());
      children.push(shell);
    };
    if (swapOn) {
      // LU4 (D346): the studio window behind a stop-start slot. A swap closes it with "swap-close" (exit 75, planned:
      // no quit lock, nothing stopped), starts the new exe and waits until it is logged in and every preview it had is
      // embedded again; else the old version starts again. The exit handler below skips planned exits.
      studioSlot = createStudioSlot({
        spawn: (root, key) => {
          const shell = spawnStudio({ root, key, uiPort, logsDir: shellLogs, version: releaseVersion() });
          shell.on('error', (e) => console.log(`[studio] Qt shell failed to start: ${e.code ?? 'error'}`));
          watchShell(shell, Date.now());
          return shell;
        },
        rearm,
        waits: { healthMs: studioHealthMs() },
        // The user closed a window during a swap (exit 0 on probation, Codex review of D346): one close stops
        // everything (D280), the swap restores nothing.
        onUserClose: () => {
          if (stopping) return;
          console.log('[studio] studio window closed during a swap: stopping Ujwalam');
          stopAll().then(() => process.exit(0));
        },
        onLine: (l) => { if (/^studio (attach|swap):/.test(l)) console.log(`[studio] window: ${l}`); },
        ...track,
      });
      studioSlot.start(REPO, launchKey);
    } else if (early && early.shell.exitCode === null && early.shell.signalCode === null && early.shell.stdin?.writable) {
      // Early start: the studio has loaded (or is loading) its QML; from now on it is watched like any window (a crash
      // reopens it as before). The exit check above is synchronous, so an exit not yet seen still reaches watchShell.
      early.adopted = true;
      watchShell(early.shell, early.startedAt);
      try { early.shell.stdin.write(earlyUiLine(uiPort)); } catch { /* gone: its exit is handled by watchShell */ }
    } else {
      if (early) {
        console.log(`[studio] the early studio ended before the UI server was up (exit ${early.shell.exitCode ?? early.shell.signalCode}); starting it again`);
        dropEarly();
      }
      startShell(shellSpec);
    }
    console.log('[studio] Qt studio shell started');
    clock.mark('shell');
  } else if (args['no-open'] !== true && (!isHeadless() || headlessLoginScript())) openBrowser(`http://127.0.0.1:${uiPort}/login?k=${launchKey}`);
  console.log(`[studio] ${clock.line()}`);
  if (alphaClient) {
    // One line that answers "are the overlays fed?": bridge counters 10 s after start (counts only, never text).
    // UJWALAM_ALPHA_STATS_MS shortens the wait for tests.
    const statsMs = Number(process.env.UJWALAM_ALPHA_STATS_MS ?? 10_000);
    setTimeout(async () => {
      try {
        const s = await alphaClient.call('overlay.stats');
        console.log(`[studio] overlay feed after ${Math.round(statsMs / 1000)} s: ${s.clients ?? 0} overlay page(s) connected, ${s.chatFrames ?? 0} chat and ${s.busFrames ?? 0} event frame(s) delivered, ${s.effects ?? 0} effect(s)`);
      } catch (e) { console.log(`[studio] overlay feed stats unavailable: ${e.message}`); }
    }, statsMs).unref();
    if (probe) {
      try { await feedbackProbe({ client: alphaClient, uiPort, launchKey }); } catch (e) { console.log(`[studio] feedback probe failed: ${e.message}`); }
    }
    if (lt.minutes !== null) {
      // Live-test guard: never starts outputs; arms on the first stream started from the control page.
      runGuard({ getClient: () => alphaClient, budget: lt.budget, minutes: lt.minutes, sinkMinutes: lt.sinkMinutes, isCancelled: () => stopping, log: (l) => console.log(`[studio] ${l}`),
        onStop: (sinks) => (sinks ? authority.exclude(sinks) : authority.revoke('live-guard')) })
        .then((r) => {
          if (!r) return;
          const stamp = stampOf(new Date());
          const logsDir = path.join(dataDir, 'logs');
          try {
            mkdirSync(logsDir, { recursive: true });
            writeFileSync(path.join(logsDir, `live-test-${stamp}.json`), `${JSON.stringify(r.report, null, 2)}\n`);
            writeFileSync(path.join(logsDir, `live-test-${stamp}.txt`), r.text);
            console.log(`[studio] live-test report: ${path.join(logsDir, `live-test-${stamp}.json`)} (and .txt)`);
          } catch (e) { console.log(`[studio] WARNING: live-test report not written: ${e.message}`); }
          for (const l of r.text.trimEnd().split('\n')) console.log(`[studio] ${l}`);
          endSession(r.code);
        })
        .catch((e) => { console.log(`[studio] live-test guard failed: ${e.message}; stopping all outputs`); authority.revoke('live-guard').then(() => alphaClient.call('outputs.stop', {})).catch(() => {}).finally(() => endSession(GUARD_ABORT_EXIT)); });
    }
  }
  if (args['stop-on-stdin'] === true) {
    // Clean stop for scripts and tests: closing stdin (or any input) ends the session; Ctrl-C does not reach a child on Windows.
    process.stdin.resume();
    process.stdin.once('data', () => { stopAll().then(() => process.exit(0)); });
    process.stdin.once('end', () => { stopAll().then(() => process.exit(0)); });
  }
  if (swapOn) {
    const slots = { 'event-core': coreSlot, 'studio-ui': uiSlot, studio: studioSlot };
    serveSwaps({ slots, log: track.log, updates });
    // LU6 live install (D349): Install-Ujwalam.ps1, run while this launcher runs, hands the new version over through an
    // owner-only named pipe (services/supervisor/install-channel.mjs). Its requests take the same path as the parent's
    // IPC requests: serveSwaps on a local channel, then the update queue (a click for services while live, the host at
    // the stop). An installer that finds no channel installs side by side for the next start.
    try {
      installChannel = await createInstallChannel({
        dataDir, ask: localSwapAsker(slots, track.log, updates), running: () => updates.runningParts(), has: (s) => s === 'host' || !!slots[s], log: track.log, // the queue answers for the host
      });
      console.log('[studio] live install: an install while Ujwalam runs is handed to the update queue');
    } catch (e) { console.log(`[studio] live install channel not started (${e.message}); an install while running takes effect at the next start`); }
  }
  // Flag on: an exit of the current core or UI process that no swap planned ends the session through endSession.
  const code = await new Promise((resolve) => { core?.once('exit', () => resolve(0)); ui?.once('exit', () => resolve(0)); sessionEnded.then(resolve); });
  await stopAll();
  return code;
}

/**
 * LU3 swap requests (D337, flag service-swap). Only the process that started this launcher can ask, over its IPC
 * channel (no port, no file): { t: 'ujwalam-swap', id, service, root } -> { t, id, result, ... }. root is the folder
 * of the new version (a staged install, LU6) and must hold the service's entry file (the studio: studio/ujwalam-studio.exe,
 * or this checkout's development build; LU4, D346). One swap runs at a time; others are refused while it runs. The host and the overlay server
 * (a child of the host) are refused (LU5); the workers have a stop-start slot (slots.mjs) that is not wired here yet.
 */
export function serveSwaps({ slots, log, proc = process, updates = null, entryOk = swapEntryOk }) {
  if (typeof proc.send !== 'function') return false;
  let running = false; // one swap at a time over all services (a studio swap needs the UI server for its login key)
  proc.on('message', async (m) => {
    if (m?.t !== 'ujwalam-swap' || !Number.isInteger(m.id)) return;
    const reply = (r) => { try { if (proc.connected) proc.send({ t: 'ujwalam-swap', id: m.id, ...r }); } catch { /* the asker is gone */ } };
    if (updates) {
      // LU5/LU7 (D343): through the update queue. The host and the overlay server (its child) are staged while live and
      // applied at the stop; a service (the event core, the UI server, the studio window since LU4) waits for one click
      // while live. Workers are still refused (not wired). The queue runs one update at a time (host replacements, swaps
      // and clicks alike), so a studio swap never overlaps a host replacement; a second request while one is being
      // handled is refused, as without the queue (LU4).
      const known = Object.hasOwn(SERVICES, m.service);
      if (!known) { reply({ result: 'refused', reason: refuseReason(m.service, {}) }); return; }
      if (running) { reply({ result: 'refused', reason: refuseReason('studio', { busy: true }) }); return; }
      const mode = SERVICES[m.service].mode;
      if (mode && !slots[m.service]) { reply({ result: 'refused', reason: 'not wired in the launcher yet' }); return; }
      if (mode && (typeof m.root !== 'string' || !path.isAbsolute(m.root) || !entryOk(m.service, m.root))) { reply({ result: 'refused', reason: 'root must be an absolute folder that holds the service entry file' }); return; }
      const bad = mode ? serviceRootProblem(partFor(m.service), m.root) : null;
      if (bad) { reply({ result: 'refused', reason: bad }); return; }
      log(`update ${m.service} requested`);
      running = true;
      try {
        const r = await updates.request({ service: m.service, root: typeof m.root === 'string' ? path.resolve(m.root) : m.root });
        const checked = r.history?.find((h) => h.action === 'check-new' && h.ok)?.value;
        reply({ result: r.result, ms: r.ms, reason: r.reason, item: r.id, failed: r.history?.filter((h) => !h.ok).map((h) => `${h.action}: ${h.error}`), ...(checked && m.service === 'studio' ? { studio: checked } : {}) });
      } catch (e) { reply({ result: 'failed', reason: String(e?.message ?? e).slice(0, 200) }); } finally { running = false; }
      return;
    }
    const why = refuseReason(m.service, { busy: running });
    if (why) { reply({ result: 'refused', reason: why }); return; }
    const slot = slots[m.service];
    if (!slot) { reply({ result: 'refused', reason: SERVICES[m.service] ? 'not wired in the launcher yet' : 'unknown service' }); return; }
    if (typeof m.root !== 'string' || !path.isAbsolute(m.root) || !entryOk(m.service, m.root)) { reply({ result: 'refused', reason: 'root must be an absolute folder that holds the service entry file' }); return; }
    log(`swap ${m.service} requested`);
    running = true;
    try {
      const r = await slot.swap(path.resolve(m.root));
      const checked = r.history?.find((h) => h.action === 'check-new' && h.ok)?.value;
      reply({ result: r.result, ms: r.ms, reason: r.reason, failed: r.history?.filter((h) => !h.ok).map((h) => `${h.action}: ${h.error}`), ...(checked && m.service === 'studio' ? { studio: checked } : {}) });
    } catch (e) { reply({ result: 'failed', reason: String(e?.message ?? e).slice(0, 200) }); } finally { running = false; }
  });
  return true;
}

/**
 * LU6 (D349): the install channel's requests go through serveSwaps exactly like the parent's IPC requests (the same
 * checks, then the update queue), over a local in-process channel. -> ask(service, root) -> Promise<reply>
 */
export function localSwapAsker(slots, log, updates, { serve = serveSwaps } = {}) {
  const proc = new EventEmitter();
  proc.connected = true;
  const pending = new Map();
  proc.send = (m) => { const done = pending.get(m?.id); if (done) { pending.delete(m.id); done(m); } };
  serve({ slots, log, proc, updates });
  let id = 0;
  return (service, root) => new Promise((resolve) => {
    const my = ++id;
    pending.set(my, resolve);
    proc.emit('message', { t: 'ujwalam-swap', id: my, service, root });
  });
}

/** Whether root holds the entry of service (pure apart from the file checks): the service's cli.mjs, or for the
 *  studio window (LU4) its exe (studioRootPaths). */
export function swapEntryOk(service, root, { exists = existsSync, devQtDir = null } = {}) {
  if (service === 'studio') return !!studioRootPaths(path.resolve(root), { exists, devQtDir });
  const entry = service === 'event-core' ? ['services', 'event-core', 'cli.mjs'] : ['services', 'studio-ui', 'cli.mjs'];
  return exists(path.join(root, ...entry));
}

if (process.argv[1] && process.argv[1].endsWith('launch.mjs') && process.argv[1].includes('studio-ui')) process.exit(await main());
