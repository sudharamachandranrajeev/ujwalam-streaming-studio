// SPDX-License-Identifier: GPL-3.0-or-later
// Studio UI server (v1 F2, decision D1). Node stdlib only.
//
// Serves ui/ (plain <script>, no CDN) on 127.0.0.1 and offers the page a NARROW same-origin API. The page never gets
// a backend token: this process holds the event-core and host credentials (see backends.mjs) and calls them itself.
//
// Browser trust model (the opposite of the event-core API, which refuses browsers):
//   - Host must be exactly 127.0.0.1:<port> (DNS-rebinding defence). No CORS headers, OPTIONS is refused.
//   - Login: GET /login?k=<launch key> trades the one-time launch key (from the launcher, via env) for a session
//     cookie: HttpOnly, SameSite=Strict, Path=/. The key is single use, expires, and failed tries are rate limited.
//   - Every other request needs the session cookie. Mutating requests (POST) also need Origin == our origin,
//     Content-Type application/json and the X-Ujwalam-Csrf header (value from GET /ui/api/session, never in a cookie).
//   - Sec-Fetch-Site, when present, must be same-origin (or none for the login navigation).
//   - Static files: GET only, extension allowlist, no dotfiles, no traversal (checked on the decoded path and again
//     on the real path), nothing outside ui/.
//
// Confirmation channel (ADR 2026-10-29-confirmation-channel.md, D7; D332 2026-11-10): this server is the human-facing
// surface. A request from the page or the studio window is the user's own click and acts at once: no typed phrase, no
// "are you sure", offline or live. Two cases still keep a pending record on the server and wait for one more click
// (POST /ui/api/confirm { pendingId }, no text): a go-live whose readiness check failed ("Go live anyway", logged as an
// override) and an event-core confirmation (a rule / remote / system write that needs the user's approval). The
// event-core confirmId and actionHash stay on the server.
// TODO(main): event-core still accepts actions.confirm from the api token. When the confirm role exists (ADR option
// 2) this server must be given the separate confirm credential (env, in memory, never in api.json) and use it in
// backends.mjs core.confirm(). The api token is used for it today, as the ADR's interim statement says.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createReadStream, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BOTS, BOT_LABELS, GRACEFUL_MS, createBots } from '../bots/index.mjs';
import { createFlags } from '../flags/index.mjs';
import { LEDGER_NAME, POSTING_FLAG, createPostStore, limitsFit, loadLimits } from '../posting/index.mjs';
import { ANALYTICS_SCOPE, CAPTIONS_SCOPE, READONLY_SCOPE, SCOPE as UPLOAD_SCOPE, createYoutubeAuth, joinScopes, REFRESH_TARGET } from '../posting/oauth.mjs';
import { readAnalyticsView, requestRecheck } from '../posting/analytics-collector.mjs';
import { createQuotaBudget } from '../posting/quota-budget.mjs';
import { QUEUE_NAME, RETRY_SKIP_TEXT, clearStuckLock, createUploadQueue, requestRunNow, requestScheduleNow, retryFailedUploads, stuckLock, readQueueSummary, reasonText, shownPublishAt, streamOnly } from '../posting/auto-chain.mjs';
import { postingStatus } from '../posting/posting-status.mjs';
import { readDashboardLink } from '../posting/dashboard.mjs';
import { monitorView } from '../posting/monitor-owner.mjs';
import { MONITOR_FLAG, keepPostingClient, keepPostingWhy } from '../posting/monitor-autostart.mjs';
import { IG_FLAG } from '../posting/instagram.mjs';
import { MAIN as MAIN_CHANNEL, readAccounts, updateAccounts } from '../posting/accounts.mjs';
import { AUTO_FLAG, AUTO_LOG_NAME, NOTICE_TASK, NOTICE_TEXT, createAutoLog, createRulesSource, describeMode, liveBlock, planAuto, rankerMinScore } from '../posting/auto-post.mjs';
import { previewRules } from '../posting/preview.mjs';
import { CLEANUP_FLAG, cleanupPlan, readKeepList, setKeep } from './recording-cleanup.mjs';
import { listRecordings, writeMakeRequest } from './clips-again.mjs';
import { deleteRecordingNow, readRecordingsReport } from './recordings-report.mjs';
import { moveQueueItem, readAutoPostSettings, readChannelForPreview, readRulesEditor, removeQueueItem, saveAutoPostSettings, saveRulesEdit, scheduleConfigFor, scheduleNextFree, schedulePreview } from '../posting/auto-settings.mjs';
import { DELETE_FLAG } from '../posting/delete-uploaded.mjs';
import { applyTextPrefs, readPrefs, savePrefs } from '../posting/post-prefs.mjs';
import { analyseTiming, applySuggestion, dismissSuggestion, loadTimingConfig, readRecord as readGrowthRecord, refreshSuggestion, undoSuggestion } from '../analytics/timing.mjs';
import { SCHEDULE_FLAG, userScheduleFile } from '../posting/schedule.mjs';
import { UploadError, checkPostStatus } from '../posting/youtube.mjs';
import { createInstagramRoutes } from './instagram-routes.mjs';
import { createChannelRoutes } from './channels-routes.mjs';
import { igReasonText, queueInstagramNow, readInstagramStates, createInstagramQueue, IG_QUEUE_NAME, retryFailedInstagram } from '../posting/instagram-queue.mjs';
import { scheduleManagerView } from '../posting/schedule-manager.mjs';
import { postingPlan } from '../posting/posting-plan.mjs';
import { retryMissing } from '../posting/post-proof.mjs';
import { GROWTH_FLAG, DB_NAME as GROWTH_DB, collect as growthCollect, openStore as openGrowthStore, view as growthView, postedVideos } from '../analytics/index.mjs';
import { MIX_FLAG, step as mixStep, undo as mixUndo, view as mixView, weeklyReport as mixReport } from '../learning/mix.mjs';
import { AnalyticsError } from '../analytics/youtube.mjs';
import { createFeedback } from './feedback.mjs';
import { createLearningStore } from '../learning/store.mjs';
import { createReview } from '../learning/review.mjs';
import { UNDOABLE, afterOf, beforeOf, createEditHistory, paramsOf } from './edit-history.mjs';
import { planLookMerge, mergeLookCopies } from '../project/look-merge.mjs';
import { addLayer, addScene, duplicateLayer, duplicateScene, moveLayer, realismScene, sceneLook, setSceneLook, removeLayer, removeScene, renameLayer, renameScene } from '../project/structure.mjs';
import { LOOKS_DIR, loadLooks, lookSummary, userLooksDir } from '../project/looks.mjs';
import { listAssets } from './assets.mjs';
import { loadProject, saveProject } from '../project/store.mjs';
import { EASED_TYPES, SHADER_TRANSITIONS, TRANSITION_RANGES, TRANSITION_TYPES, ownFields, validateProject } from '../project/validate.mjs';
import { listStingerPresets, stingerTransition } from '../project/stinger-presets.mjs';
import { MAX_NOTE, MAX_TITLE, REPORT_FLAG, createReporter } from './report.mjs';
import { MANUAL_EFFECTS } from '../overlay-server/mission.mjs';
import { countsOnly, importSession, resolveSessionFile } from './import.mjs';
import { tokensCssFor, WEB_THEME_FLAG } from './web-theme.mjs';
import { createReelStyles } from './reel-styles.mjs';
import { createUserLooks } from './user-looks.mjs';
import { createMontageMusic } from './montage-music.mjs';
import { createBeatdropReview } from './beatdrop-review.mjs';
import { clipsFolder, defaultFolders, EDIT_TYPES, FOLDER_KEYS, folderProblem, guideOnly, lookInfo, lookOverrideProblems, montageMusicInfo, postPackagesFolder, readSettings, realismDefault, reelHookInfo, reelLengthInfo, reelTransitionInfo, replaysFolder, resolvedFolders, SETTINGS_FILE, settingsProblems, slowMotionInfo, speedOnly, writeSettings } from './user-settings.mjs';
import { cleanGameplayInfo } from './clean-gameplay.mjs';
import { readBrakeState } from './stream-brake.mjs'; // D494: Settings > Clips shows the stream brake
import { speedInfo } from './speed-stages.mjs'; // D462: Settings > Clips Processing speed
import { NEXT_START, TASKS_CONFIG, TASK_CONTROLS, createTasks, currentClipTaskIds, loadTaskConfig, parseTaskConfig, readTaskFiles, writeTaskControl, writeTaskFile } from './tasks.mjs';
import { createDataNotifier, createDataSource, parseJsonText } from '../common/data-reload.mjs';
import { READINESS_FLAG, createReadiness, diskFreeBytes, lastCiPass, listProcessNames, loadReadinessConfig, logOverride, planTargets, readinessSummary } from './readiness.mjs';
import { STOP_TASKS_FILE, clipTools, pythonIn } from './record-clips.mjs';
import { createRecordLive } from './record-live.mjs';
import { authorityClient, readRecoveryStatus, recoveryStatusFile, SESSION_ENV, SESSION_RE } from './stream-recovery.mjs';
import { createStatCache } from '../common/stat-cache.mjs';
import { readUpdatesStatus, updatesClient } from '../supervisor/updates.mjs';
import { TEST_KIT_FLAG, createFeedbackAutoCollect, liveAlerts, loadTestKitConfig } from './live-test-kit.mjs';
import { createCredentialStore } from '../event-core/streamerbot/credential.mjs';
import { loadBotConfig, tcpAnswers } from '../bots/index.mjs';
import { CONNECT_FLAG, ERROR_TEXT as CONNECT_ERROR_TEXT, PROBLEM_TEXT as CONNECT_PROBLEM_TEXT, STREAM_REF_RE, createConnect, outputsFromPlan, systemBrowserOpen } from '../platform-connect/index.mjs';
import { ID_RE as YT_ID_RE, cleanCategoryId as ytCleanCategoryId, cleanDescription as ytCleanDescription, cleanPrivacy as ytCleanPrivacy, cleanTags as ytCleanTags, cleanTitle as ytCleanTitle, createYoutubeEvents, readAutoEvent as readYtAuto, readChoices as readYtChoices, readMode as readYtMode, withoutTemplate as ytWithoutTemplate, writeAutoEvent as writeYtAuto, writeChoices as writeYtChoices } from '../platform-connect/youtube-events.mjs';
import { createYoutubeControl, setLive as setYtLive } from '../platform-connect/youtube-control.mjs';
import { GET_ROUTES as YT_GET_ROUTES, POST_ROUTES as YT_POST_ROUTES, createYoutubeRoutes } from './youtube-routes.mjs';
import { createSetupUpdate } from './setup-update.mjs';
import { createDownloads, FLAG as DOWNLOADS_FLAG } from './downloads.mjs';
import { STORAGE_FLAG, createStorage } from './storage.mjs';
import { connectRow as instagramRow, createUseWatcher as createInstagramWatcher, freshnessText as instagramText, keyFreshness as instagramFreshness, loadAddon as instagramAddon, noteKeyStarted as instagramStarted } from '../outputs/instagram.mjs';
import { INTEGRATIONS_FLAG, STREAM_SETTINGS_FLAG, createSettingsRoutes } from './settings-routes.mjs';
import { createStreamPresetRoutes } from './stream-preset-routes.mjs';
import { createYoutubePresets } from './youtube-presets.mjs';
import { createYoutubeQuality } from './youtube-quality.mjs';
import { createGoLiveRoutes } from './golive-routes.mjs';
import { createSceneBuilderRoutes } from './scene-builder-routes.mjs';
import { addLayerParams, createSceneInHost } from './scene-layers.mjs';
import { DEFAULT_PRESETS_DIR, createAudioRoutes, sameDeviceRows } from './audio-routes.mjs';
import { createSpokenChatRoutes } from './spoken-chat-routes.mjs';
import { createCamPop } from './campop.mjs';
import { createAutoScenes } from './auto-scenes.mjs'; // D511 automatic scenes
import { createPluginRoutes } from './plugins-routes.mjs'; // D512 amended: in-app Move plugin download
import { MOVE_FIELDS, createMoveLayers } from './move-layers.mjs'; // MV1 (D515): Settings > Scenes Move layers between scenes
import { pluginRootFor } from '../plugins/index.mjs';
import { createVoiceRoutes } from './voice-routes.mjs';
import { createMusicRoutes } from './music-routes.mjs';
import { libraryDirOf } from '../project/scene-music.mjs';
import { createDeviceRoutes } from './device-routes.mjs';
import { connectTargets, missingSizeKeys, readSetup, youtubeLatencyOf, LATENCY_LABEL } from './stream-setup.mjs';
import { integrationsInEffect } from './integrations.mjs';
import { isHostError } from './backends.mjs';
import { createLiveExtras } from './live-extras-routes.mjs';
import { createGoLivePlatforms, readDetails as readGlDetails, titleFor as glTitleFor } from './golive-platforms.mjs';
import { ELEMENTS_FLAG } from '../elements/index.mjs';
import { createElementsRoutes, projectLayerOps } from './elements-routes.mjs';
import { createLiveFxRoutes } from './livefx-routes.mjs';
import { createChatLayerRoutes } from './chat-layer-routes.mjs'; // D535 chat layer
import { createLooksRoutes } from './looks-routes.mjs';
import { createAssistantRoutes, localAskVia } from './assistant-routes.mjs';
import { createTransitionLooks } from './looks-transition-routes.mjs'; // D517 L1
import { createEffectLooks } from './looks-effect-routes.mjs'; // D517 L2
import { createChatLooks } from './looks-chat-routes.mjs'; // D517 L3
import { createMissionLooks } from './looks-mission-routes.mjs'; // D517 L4
import { createReelLooks } from './looks-reel-routes.mjs'; // D517 L5
import { gradesWithLooks } from '../looks/scenes.mjs'; // D517 L4
import { loadRegistry as loadLooksRegistry, readLooks as readLookStore } from '../looks/overrides.mjs'; // D517 L4
import { importedTransitionClips } from '../looks/elements.mjs';
import { createMascotRoutes } from './mascot-routes.mjs';
import { createChatSpotlightRoutes } from './chat-spotlight-routes.mjs';
import { createAutoTheme } from './auto-theme.mjs';
import { createPackStinger } from './theme-pack-stinger.mjs'; // D523 TP3 clips
import { pickTransition } from './transition-pick.mjs';
import { createOverlayPreviewRoutes } from './overlay-preview-routes.mjs';
import { createWordSlamRoutes } from './word-slam-routes.mjs';
import { createLuckyDrawRoutes } from './lucky-draw-routes.mjs';
import { createLivePlatformsWriter, platformsOf } from '../overlay-server/live-platforms.mjs';
import { newId as newProjectId } from '../project/index.mjs';

// Help topics (searchable help, data/help/topics.json), read once; a missing or broken file gives no topics.
let helpCache = null;
export const helpTopics = () => {
  if (helpCache) return helpCache;
  try {
    const d = JSON.parse(readFileSync(path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'), 'data', 'help', 'topics.json'), 'utf8'));
    helpCache = { topics: Array.isArray(d.topics) ? d.topics : [] };
  } catch { return { topics: [] }; }
  return helpCache;
};

// Scene transition types and easing curves (D327 TR1, data/transitions/easing.json), read once.
let easingCache = null;
export const easingChoices = () => (easingCache ??= JSON.parse(readFileSync(path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'), 'data', 'transitions', 'easing.json'), 'utf8')));

// D394 (proposed): the luma wipe patterns with readable names (data/transitions/luma-wipes.json), read once.
let lumaCache = null;
export const lumaWipes = () => (lumaCache ??= JSON.parse(readFileSync(path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'), 'data', 'transitions', 'luma-wipes.json'), 'utf8')).wipes.map((w) => ({ id: w.id, label: w.label })));

// The app folder (repo or install): settings folders may not point into it (D284).
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const LOOPBACK = '127.0.0.1';
export const COOKIE = 'ujwalam_ui';
export const CSRF_HEADER = 'x-ujwalam-csrf';

export const LIMITS = Object.freeze({
  maxBodyBytes: 16_384,
  maxHeaderBytes: 8_192,
  launchKeyTtlMs: 120_000,
  loginFailMax: 5,
  loginLockMs: 60_000,
  sessionMax: 8,
  sseMaxClients: 8,
  sseHeartbeatMs: 15_000,
  statusPollMs: 1_000,
  pendingMax: 8,
  pendingTtlMs: 30_000,
  // D451 (release 1.0 phase 2): an open confirm box keeps its record alive (POST /ui/api/confirm/keep), at most this long in all.
  pendingKeepMaxMs: 600_000,
  // How long the studio waits for a stream.start answer (Store.qml startWaitMs; a structure test keeps them equal). Every
  // step on the server is bounded by its own timeout (launcher authority 10 s, host RPC 30 s, each YouTube HTTP request
  // 15 s, Facebook Graph requests); this is the studio's existing long-action cap (ApiClient::LONG_TIMEOUT_MS).
  startWaitMs: 150_000,
  // D451 review: the steps before the host call (settings apply, YouTube events, Facebook) must end by this deadline;
  // the host call after it is bounded by the host client's own 30 s, so the whole start answers inside startWaitMs.
  startDeadlineMs: 110_000,
  loadRetryMs: [1000, 2000, 4000], // project.load right after record.stop can answer -32009 under load
});

const MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
});

const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self'; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const digest = (s) => createHash('sha256').update(String(s), 'utf8').digest();
const sameSecret = (a, b) => timingSafeEqual(digest(a), digest(b));
const newId = (n = 32) => randomBytes(n).toString('hex');
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const pickKeys = (o, ks) => Object.fromEntries(ks.flatMap((k) => {
  if (!Object.hasOwn(o, k)) return [];
  if (Number.isFinite(o[k])) return [[k, o[k]]];
  if (k === 'crop' && isPlain(o[k])) {
    const cr = pickKeys(o[k], ['left', 'top', 'right', 'bottom']);
    return Object.keys(cr).length ? [[k, cr]] : [];
  }
  return [];
}));

// Calls the page may make on the host. Everything else the page sends is refused. Schema: see validate(). confirm /
// liveConfirm mark stream, recording and live layout changes: they run at once on the user's click (D332); the marks
// keep their summary text and the stream.start readiness check.
const ID = /^[A-Za-z0-9_.:-]{1,64}$/;
const MIXER_ID = /^(?:[A-Za-z0-9_.:-]{1,64}\/[A-Za-z0-9_.:-]{1,64}|audio:[A-Za-z0-9_.:-]{1,64})$/; // "<scene>/<layer>" or "audio:<id>"
const OPT_CANVAS = { type: 'enum', values: ['h', 'v'] };
const CANVAS = { type: 'enum', values: ['h', 'v'], required: true };
const SCENE = { type: 'string', pattern: ID, required: true };
const LAYER = { type: 'string', pattern: ID, required: true };
// Inspector patch (host layers.setPlacement): canvas pixels, degrees, crop in source pixels; same ranges as the host.
const CROP_PX = { type: 'num', min: 0, max: 16384 };
const PLACEMENT = { type: 'object', required: true, schema: {
  x: { type: 'num', min: -16384, max: 16384 }, y: { type: 'num', min: -16384, max: 16384 },
  width: { type: 'num', min: 1, max: 16384 }, height: { type: 'num', min: 1, max: 16384 },
  rotation: { type: 'num', min: -360, max: 360 },
  crop: { type: 'object', schema: { left: CROP_PX, top: CROP_PX, right: CROP_PX, bottom: CROP_PX } },
} };
// Names follow the host contract (docs/evidence/2026-10-29-v1-host-o1.md section 8).
export const HOST_CALLS = Object.freeze({
  'scenes.list': { schema: {} },
  'scenes.activate': { schema: { scene: SCENE, canvas: OPT_CANVAS } },
  'layers.list': { schema: { scene: SCENE, canvas: OPT_CANVAS } },
  'layers.setVisible': { schema: { scene: SCENE, canvas: OPT_CANVAS, layer: LAYER, visible: { type: 'bool', required: true } } },
  'layers.setLocked': { schema: { scene: SCENE, canvas: OPT_CANVAS, layer: LAYER, locked: { type: 'bool', required: true } } },
  // liveConfirm: a layout change while live (live-lock, D233); since D332 it runs at once on the user's click too.
  // Scene switches, visibility and the mixer stay instant: they are the controls a live show needs.
  'layers.move': { schema: { scene: SCENE, canvas: OPT_CANVAS, layer: LAYER, index: { type: 'int', min: 0, max: 255, required: true } }, liveConfirm: true, summary: 'Change the layer order while live' },
  'layers.setPlacement': { schema: { scene: SCENE, canvas: OPT_CANVAS, layer: LAYER, placement: PLACEMENT }, liveConfirm: true, summary: 'Move or resize a layer while live' },
  // Layer effects (D260; the Look panel, D290, no flag): the whole effects list of a layer on every canvas (no canvas field).
  // Flag effect-editor now only shows the Advanced list in the studio window.
  'layers.setEffects': { schema: { scene: SCENE, layer: LAYER, effects: { type: 'effects', required: true } }, liveConfirm: true, summary: 'Change a layer\'s effects while live' },
  // parent/x/y/width/height: the Qt shell embeds the preview in its window (decimal window handle, client pixels).
  'preview.open': { schema: { canvas: CANVAS, parent: { type: 'string', pattern: /^[1-9][0-9]{0,19}$/ }, x: { type: 'int', min: 0, max: 16384 }, y: { type: 'int', min: 0, max: 16384 }, width: { type: 'int', min: 120, max: 8192 }, height: { type: 'int', min: 90, max: 8192 } } },
  'preview.focus': { schema: { canvas: CANVAS } },
  // D335 F8: the layer selected in the studio's layer list is the one the mouse edits on the preview (no layer: none).
  // Only changes what the preview's mouse acts on, never the picture: no confirm, allowed while live (the host refuses).
  'preview.select': { schema: { canvas: CANVAS, layer: { type: 'string', pattern: ID } } },
  'preview.close': { schema: { canvas: CANVAS } },
  // Clipping from the studio (D281): save the replay buffer (the last 60 s of H and V, or one canvas) as clip files, and
  // write a moment marker for the post-stream clipper. Neither changes the stream or the recording: no confirm.
  'replay.save': { schema: { canvas: OPT_CANVAS } },
  'marker.add': { schema: { source: { type: 'enum', values: ['api'], required: true } } },
  'mixer.list': { schema: {} },
  // Read-only lists for the add-layer and transition pickers (D390, D391 proposed): nothing is created or changed.
  // capture.listTargets carries window titles (personal): the server passes it to the page, it never logs it.
  'capture.listTargets': { schema: {} },
  'transitions.types': { schema: {} },
  // The meters only (B9, 2026-11-18): ids and peaks, never blocking the host's model lock; mixer.list stays for structure.
  'mixer.levels': { schema: {} },
  // -100..+12 dB: the project's own range (audio-sources.mjs, project schema); the fader shows -60..+12 (B5, 2026-11-18).
  'mixer.setVolume': { schema: { id: { type: 'string', pattern: MIXER_ID, required: true }, db: { type: 'num', min: -100, max: 12, required: true } } },
  'mixer.setMute': { schema: { id: { type: 'string', pattern: MIXER_ID, required: true }, muted: { type: 'bool', required: true } } },
  // CUE (headphone monitoring, Meld's per-channel button): not a stream change, applied at once.
  'mixer.setCue': { schema: { id: { type: 'string', pattern: MIXER_ID, required: true }, cue: { type: 'bool', required: true } } },
  // Track routing (D273, flag mixer-routing): which project audio tracks a source goes to. Every output encodes track 1,
  // so this changes what the stream and recording hear. Applied on the click, offline or live (D332). Saved to the project.
  'mixer.setTracks': { schema: { id: { type: 'string', pattern: MIXER_ID, required: true }, tracks: { type: 'ids', max: 6, required: true } }, liveConfirm: true, flag: 'mixer-routing', summary: 'Change which tracks a sound goes to while live' },
  // D495: the military mission theme's manual effects (Briefing button, Ctrl+Alt+B, the control page). Only these names:
  // the overlay server's effect guards still decide, and the mission state makes the effect's numbers. No confirm: an
  // overlay effect never changes the stream's outputs.
  // D521: plus the Mode title button (el-mode-title, meta.mode: a game mode from data/look-settings/element-uses.json or
  // empty for the generic title), under its own flag.
  'effect.fire': { schema: { name: { type: 'enum', values: [...MANUAL_EFFECTS, 'el-mode-title'], required: true }, meta: { type: 'object', schema: { mode: { type: 'string', pattern: /^[a-z0-9 -]{0,40}$/ } } } },
    flag: 'mission', flagFor: (p) => (p.name === 'el-mode-title' ? 'element-pops' : 'mission') },
  'stream.start': { schema: {}, confirm: 'onair', summary: 'Start the stream' },
  'stream.stop': { schema: {}, confirm: 'live', summary: 'Stop the stream' },
  'record.start': { schema: {}, confirm: 'live', summary: 'Start recording' },
  'record.stop': { schema: {}, confirm: 'live', summary: 'Stop recording' },
});

/** The on-air summary for the studio's bar (D355 Q2; pure, tested): from an outputs.status answer, how long the
 *  streams and the recording have run (the longest live sink of each kind), the summed stream bitrate, and per stream
 *  sink its platform, state and bitrate. Numbers and short ids only: never a URL, key, path or error text. */
export function onAirSummary(st) {
  const sinks = Array.isArray(st?.sinks) ? st.sinks.filter((s) => s && typeof s === 'object') : [];
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
  const longest = (kind) => sinks.filter((s) => s.kind === kind && s.state === 'live').reduce((m, s) => Math.max(m, num(s.liveForMs) ?? -1), -1);
  const streams = sinks.filter((s) => s.kind === 'stream');
  const live = streams.filter((s) => s.state === 'live');
  const out = {
    liveForMs: longest('stream') >= 0 ? longest('stream') : null,
    recordForMs: longest('record') >= 0 ? longest('record') : null,
    kbps: live.length ? Math.round(live.reduce((a, s) => a + (num(s.kbps) ?? 0), 0)) : null,
    sinks: streams.slice(0, 12).map((s) => ({
      id: String(s.id).slice(0, 64), platform: typeof s.platform === 'string' ? s.platform.slice(0, 32) : null,
      state: String(s.state).slice(0, 16), kbps: num(s.kbps) === null ? null : Math.round(s.kbps),
    })),
  };
  return out;
}

export const DEFAULT_FEEDBACK_DIR =path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'feedback');
const FLAG_SET_SCHEMA = { id: { type: 'string', pattern: /^[a-z][a-z0-9-]{0,47}$/, required: true }, on: { type: 'bool', required: true } };
const NOTE_KEYS = ['id', 'text', 'tag', 'severity'];

export const BOT_FLAG = 'bot-manager';
// Mouse editing on the preview (P5, D230): the host does the editing; this server keeps the host's switch equal to the
// flag and saves the host's committed edits (preview.edits) into the project file like inspector edits.
export const PREVIEW_EDIT_FLAG = 'preview-edit';
// Scene transitions (D239): while on, the host's per-canvas transition follows the project's canvases[].transition
// (Meld import: fade of Meld's duration); off (default) = cut.
export const TRANSITIONS_FLAG = 'transitions';
// D391: the transition types with their own fields (as services/project/validate.mjs); the host reports colours in
// upper case, so a colour compares without case.
const trOwn = (type) => { const f = ownFields(type); return f.length ? f : null; }; // never an inherited key (the validator's table)
const TR_OWN_KEYS = [...new Set(TRANSITION_TYPES.flatMap(ownFields))];
const trSame = (a, b) => (typeof a === 'string' && typeof b === 'string' ? a.toLowerCase() === b.toLowerCase() : a === b);
// Scene and layer structure edits (D240): add/remove scenes and layers from the control page, saved into the project.
export const SCENE_EDIT_FLAG = 'scene-edit';
// D292 (proposed): adding, duplicating and renaming lose nothing, so they work without the scene-edit flag (still
// refused while live). D330 (user request 2026-11-10): deleting a layer (the studio asks first) and the saved layer
// order (Move up/down, drag in the layer list) need no flag either. Removing a scene stays behind the flag.
// D381: scene.realism (a copy of a scene with the realism grade on its game layers) loses nothing either; it needs flag
// realism-look instead.
export const REALISM_FLAG = 'realism-look';
/** RL4 (D445): what Settings > Clips > Clip look > Realism look offers: the looks (data/looks) and the reel types. */
// RL5: with a data folder the user's own looks (<data>/looks) come after the built-in ones
export const allLooks = (dataDir) => loadLooks(LOOKS_DIR, typeof dataDir === 'string' ? userLooksDir(dataDir) : null);
// D517 L4: the looks a scene gets (scene.look, scene.realism, the look merge): with the strengths the user set on
// Settings > Scene looks. Read at each op, so a change is used the next time a grade is applied. A failing read: as shipped.
let looksRegistry = null;
export function sceneGrades(dataDir) {
  const list = allLooks(dataDir);
  if (typeof dataDir !== 'string') return list;
  try { looksRegistry ??= loadLooksRegistry(); return gradesWithLooks(looksRegistry, list, readLookStore(dataDir)); } catch { return list; }
}
/** D454: a copy of the project file in projects/_old/<name>.<why>-<stamp>.json (never deleted); returns its path. */
export function backupProjectFile(file, why) {
  const dir = path.join(path.dirname(file), '_old');
  mkdirSync(dir, { recursive: true });
  // milliseconds in the stamp, plus a counter: two backups in one moment never overwrite each other (wx)
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('.', '').replace(/Z$/, '');
  let out = path.join(dir, `${path.basename(file, '.json')}.${why}-${stamp}.json`);
  for (let i = 2; existsSync(out); i++) out = path.join(dir, `${path.basename(file, '.json')}.${why}-${stamp}-${i}.json`);
  writeFileSync(out, readFileSync(file), { flag: 'wx' });
  return out;
}
// D459: every edit type, and the default a type with nothing saved gets (data/clip/reel-edit-defaults.json)
export const realismLookInfo = (dataDir) => ({ looks: allLooks(dataDir).map(lookSummary), types: [...EDIT_TYPES], defaults: realismDefault() });
const FREE_STRUCTURE_OPS = ['scene.add', 'layer.add', 'layer.duplicate', 'layer.rename', 'scene.duplicate', 'scene.rename', 'layer.remove', 'layer.move', 'scene.realism', 'scene.look', 'scenes.mergeLooks'];
const STRUCTURE_OPS = ['scene.add', 'scene.remove', 'layer.add', 'layer.remove', 'layer.move', ...FREE_STRUCTURE_OPS];
/** Host calls that start a stream or a recording: refused while Ujwalam is closing (closing lock, D311 proposed). */
const START_METHODS = new Set(['stream.start', 'record.start']);
const STRUCTURE_KEYS = { 'scene.add': ['name'], 'scene.remove': ['scene'], 'layer.add': ['scene', 'kind', 'of', 'color', 'text', 'device', 'overlay', 'file', 'display', 'window', 'match'], 'layer.remove': ['scene', 'layer'], 'layer.move': ['scene', 'layer', 'canvas', 'direction', 'target', 'place'],
  'layer.duplicate': ['scene', 'layer'], 'layer.rename': ['scene', 'layer', 'name'], 'scene.duplicate': ['scene'], 'scene.rename': ['scene', 'name'], 'scene.realism': ['scene', 'look'], 'scene.look': ['scene', 'look'], 'scenes.mergeLooks': [] };
const BOT_SCHEMA = { bot: { type: 'enum', values: BOTS, required: true } };
const POST_ERR = { 'unknown-post': 404, 'over-limit': 409, 'unresolved-placeholders': 409, 'empty-title': 409, 'video-changed': 409, 'already-uploaded': 409 };
const YT_ERR = { 'unknown-post': 404, 'not-approved': 409, 'video-changed': 409, 'over-limit': 409, 'unresolved-placeholders': 409, 'already-uploaded': 409, 'stream-active': 409, 'not-uploaded': 409, 'video-missing': 409, 'status-not-permitted': 403 };
const POST_EDIT_KEYS = ['id', 'title', 'description', 'tags', 'hashtags'];

// "Open folder" for a package (local only, no shell). explorer.exe comes from SystemRoot, never from PATH.
function defaultOpenFolder(dir) {
  if (process.env.UJWALAM_HEADLESS === '1') return true;
  let cmd; let args = [dir];
  if (process.platform === 'win32') {
    const root = process.env.SystemRoot;
    cmd = typeof root === 'string' && path.isAbsolute(root) ? path.join(root, 'explorer.exe') : null;
    if (!cmd || !existsSync(cmd)) return false;
  } else if (process.platform === 'darwin') cmd = '/usr/bin/open';
  else { cmd = 'xdg-open'; args = [dir]; }
  try {
    spawn(cmd, args, {
      detached: true, stdio: 'ignore', windowsHide: true,
    }).on('error', () => {}).unref();
    return true;
  } catch { return false; }
}

const CORE_ACTION_ID =/^[a-z][a-z0-9]*(\.[a-z0-9]+)+$/;

/** Returns an error string or null. */
export function validate(schema, p) {
  if (!isPlain(p)) return 'params must be an object';
  for (const k of Object.keys(p)) if (!Object.hasOwn(schema, k)) return `unknown field ${JSON.stringify(k.slice(0, 32))}`;
  for (const [k, d] of Object.entries(schema)) {
    if (!Object.hasOwn(p, k)) { if (d.required) return `missing field ${k}`; continue; }
    const v = p[k];
    switch (d.type) {
      case 'string': if (typeof v !== 'string' || v.length > 64 || (d.pattern && !d.pattern.test(v))) return `bad field ${k}`; break;
      case 'int': if (!Number.isSafeInteger(v) || v < (d.min ?? 0) || v > (d.max ?? 1e9)) return `bad field ${k}`; break;
      case 'num': if (typeof v !== 'number' || !Number.isFinite(v) || v < (d.min ?? 0) || v > (d.max ?? 1e9)) return `bad field ${k}`; break;
      case 'bool': if (typeof v !== 'boolean') return `bad field ${k}`; break;
      // A layer's effects list (D260): shape and size only here; the host checks each effect in full (model.cpp)
      // and the project file is validated again when it is saved.
      case 'effects': if (!Array.isArray(v) || v.length > 6 || !v.every((e) => isPlain(e) && typeof e.type === 'string')
        || JSON.stringify(v).length > 4096) return `bad field ${k}`; break;
      case 'enum': if (!d.values.includes(v)) return `bad field ${k}`; break;
      // A list of distinct ids (track routing, D273).
      case 'ids': if (!Array.isArray(v) || v.length > (d.max ?? 6) || new Set(v).size !== v.length
        || !v.every((x) => typeof x === 'string' && ID.test(x))) return `bad field ${k}`; break;
      case 'object': {
        if (!isPlain(v) || Object.keys(v).length === 0) return `bad field ${k}`;
        const e = validate(d.schema, v);
        if (e) return `${k}: ${e}`;
        break;
      }
      default: return 'internal schema error';
    }
  }
  return null;
}

/** opts: { uiRoot, core, host, launchKey, port?, limits?, now? }
 *  core:  { call(method, params) -> Promise, describe() -> { available } }   (event core; may be unavailable)
 *  host:  { call(method, params) -> Promise, describe() -> { kind: 'host'|'fake', available, blockedOnHost? } } */
/** host.status audioHealth -> the page's readiness view (pure; tested): ok, warnings and per source state only. */
export function audioReadiness(ah) {
  const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : null);
  const sources = (Array.isArray(ah?.sources) ? ah.sources : []).slice(0, 16).map((s) => ({
    id: str(s.id, 80), name: str(s.name, 64), state: str(s.state, 16),
    receiving: typeof s.receiving === 'boolean' ? s.receiving : null,
    lastDataMs: Number.isFinite(s.lastDataMs) ? s.lastDataMs : null,
    recreates: Number.isInteger(s.recreates) ? s.recreates : 0,
  }));
  const warnings = (Array.isArray(ah?.warnings) ? ah.warnings : []).filter((w) => typeof w === 'string').slice(0, 16).map((w) => w.slice(0, 96));
  return { ok: warnings.length === 0, warnings, sources };
}

// A confirmed start overtaken by a Stop is stopped again (D303): waits between the tries, and the page's text when
// every try failed.
const STOP_AGAIN_WAITS = [300, 1000];
const STOP_AGAIN_FAILED = 'Streams may still be live: press Stop or End all';

/**
 * LU5 maintenance lock (Codex review of D343): every stream.start / record.start this server sends to the host (a click,
 * a confirmed pending action, an automatic recording start, a per-output switch) first takes a lease from the
 * launcher (getAuthority().lease, over the authority channel) and gives it back after the host answered. While the
 * launcher replaces the host the lease is refused and the start is not sent (code HOST_UPDATING). Without the launcher
 * (no authority, or a test seam without lease) nothing changes.
 */
export function gateStarts(host, getAuthority) {
  if (!host) return host;
  const call = async (method, params) => {
    const a = START_METHODS.has(method) ? getAuthority() : null;
    if (!a || typeof a.lease !== 'function') return host.call(method, params);
    const l = await a.lease();
    if (!l?.ok) throw Object.assign(new Error(`start refused: ${l?.reason ?? 'refused'}`), { code: 'HOST_UPDATING' });
    try { return await host.call(method, params); } finally { await a.release(l.lease); }
  };
  return new Proxy(host, { get(t, k) { if (k === 'call') return call; const v = t[k]; return typeof v === 'function' ? v.bind(t) : v; } });
}

/** PT4: the suggestion record without the saved schedule text (that stays in the data folder for Undo). */
const publicRecord = (r) => { const { before, appliedText, ...rest } = r; return rest; };

export function createStudioServer(opts) {
  const limits = { ...LIMITS, ...(opts.limits ?? {}) };
  const now = opts.now ?? Date.now;
  const serverStartedAt = now(); // D540: the studio's start (the launcher makes the server at once), for the closed line
  const root = realpathSync(path.resolve(opts.uiRoot));
  const { core } = opts;
  // LU5 maintenance lock (D343): every stream or recording start to the host holds a launcher lease (authority below).
  const host = gateStarts(opts.host, () => authority);
  // P5b autosave of layer edits into the project file (project-sync.mjs); null: edits stay live-only.
  const projectSync = opts.projectSync ?? null;
  // The user's stream assets folder (D241; base "media" of the alpha load); null: no image or video layers.
  const assetsDir = typeof opts.assetsDir === 'string' ? opts.assetsDir : null;
  // Undo / redo of layer edits (P5b, D238): in memory, newest 50; inspector, layer-list and preview-mouse edits.
  const history = opts.history ?? createEditHistory();
  // Feature flags (D149) and the post-stream feedback form (D150). opts.flags / opts.feedback are test seams.
  // LU2 (D324): data files this server owns reload from disk when they change (also while live); a broken file keeps
  // the last good version and shows why in the task area (a task file data-<kind>) and the log. GET /ui/api/data
  // lists each one's state. opts.dataReport is a test seam.
  const dataReport = opts.dataReport ?? createDataNotifier({ dataDir: typeof opts.dataDir === 'string' ? opts.dataDir : null, writeTask: writeTaskFile, log: (m) => (typeof opts.log === 'function' ? opts.log : console.log)(`[studio-ui] ${m}`) });
  const flags = opts.flags ?? (typeof opts.dataDir === 'string' ? createFlags({ dataDir: opts.dataDir, report: dataReport }) : null);
  const rulesSrc = createRulesSource({ dataDir: opts.dataDir, explicit: opts.autoRulesFile, report: dataReport });
  const tasksCfg = opts.tasks || opts.stallAfterMs !== undefined ? null
    : createDataSource({ kind: 'studio-tasks', file: opts.tasksConfigFile ?? TASKS_CONFIG, parse: (t) => parseTaskConfig(parseJsonText(t)), report: dataReport, minCheckMs: 1000 });
  const guideSrc = Object.fromEntries([['tour.json', 'tours', 'guide-tour'], ['hints.json', 'hints', 'guide-hints']].map(([n, key, kind]) => [n, createDataSource({
    kind, file: path.join(opts.guideDir ?? path.join(REPO_ROOT, 'data', 'guide'), n), report: dataReport, minCheckMs: 1000,
    parse: (t) => { const j = parseJsonText(t); if (!j || !Array.isArray(j[key])) throw new Error(`needs a "${key}" list`); return j[key]; },
  })]));
  const dataSources = () => [...(flags?.dataStatus?.() ?? []), rulesSrc.status(), ...(tasksCfg ? [tasksCfg.status()] : []), ...Object.values(guideSrc).map((s) => s.status())];
  let stopDataWatch = null;
  function startDataWatch() {
    if (stopDataWatch) return;
    const stops = [];
    try { if (flags?.watch) stops.push(flags.watch()); } catch { /* flags without files (tests) */ }
    for (const s of [rulesSrc, tasksCfg, ...Object.values(guideSrc)]) { if (!s) continue; try { stops.push(s.watch()); } catch { /* no good version yet: get() reports */ } }
    stopDataWatch = () => { for (const f of stops) { try { f(); } catch { /* gone */ } } };
  }
  // Stream recovery (D303 proposed, stream-recovery.mjs): the launcher owns the go-live authority; this server reaches
  // it over the IPC channel the launcher opens (only when started by the launcher: parent pipe and session id). A
  // Start stream click takes a generation before the host call and arms it after (refused when a Stop came
  // in between); a confirmed Stop or End all revokes it BEFORE the host is asked and waits for the answer, so an
  // in-flight recovery start reaches the host first and the stop wins. A revoke the launcher does not answer closes
  // the channel, which closes the authority (fail closed). Done whatever the flag; the launcher reads the flag.
  // A start whose generation is no longer current right before the host call is not sent; one that the host accepted
  // but that can no longer arm (a Stop came in meanwhile) is stopped again at once, so the newer Stop always wins.
  // opts.authority: test seam ({ begin, arm, revoke } or null).
  const liveSession = (() => { const v = opts.liveSession ?? process.env[SESSION_ENV]; return typeof v === 'string' && SESSION_RE.test(v) ? v : null; })();
  const authority = opts.authority !== undefined ? opts.authority
    : liveSession && process.env.UJWALAM_PARENT_PIPE === '1' ? authorityClient() : null;
  // LU5/LU7 (D343): the launcher's update queue. A waiting update is applied on one click (POST /ui/api/updates/apply);
  // the state comes from the launcher's mirror file (versions per part, waiting items). opts.updates: test seam.
  const updatesLink = opts.updates !== undefined ? opts.updates
    : liveSession && process.env.UJWALAM_PARENT_PIPE === '1' ? updatesClient() : null;
  // D540 M1 round 5: the launcher applies "Keep posting when Ujwalam is closed" (no launcher link: nothing applied).
  const keepPostingLink = keepPostingClient();
  const updatesState = () => (opts.updatesStatus ? opts.updatesStatus() : typeof opts.dataDir === 'string' ? readUpdatesStatus(opts.dataDir, liveSession) : null);
  // Idle load (2026-11-18): the status tick reads settings.json, clips/status.json and the recovery status again only
  // when the file changed (services/common/stat-cache.mjs); dataDir must be a string to call these.
  const statCache = createStatCache();
  const settingsNow = () => statCache(path.join(opts.dataDir, SETTINGS_FILE), () => readSettings(opts.dataDir));
  const log =typeof opts.log === 'function' ? opts.log : (m) => console.log(m);
  // Test only (race tests): a pause right before a confirmed stream.start goes to the host. 0 = none.
  const startPauseMs = Math.min(10_000, Math.max(0, Number(opts.startPauseMs ?? process.env.UJWALAM_TEST_START_PAUSE_MS ?? 0) || 0));
  const feedback = opts.feedback ?? createFeedback({ feedbackDir: opts.feedbackDir ?? DEFAULT_FEEDBACK_DIR, now: () => new Date(now()) });
  // Live test kit (flag `live-test-kit`, D305 proposed; live-test-kit.mjs): plain-words alerts in the status snapshot
  // (audio sources that stopped, stream recovery, the Streamer.bot test-action reminder, the feedback result) and, when
  // a stream ends, the viewers' replies collected read-only from <dataDir>/event-core.db into the feedback folder.
  // Never posts, speaks or triggers anything. opts.testKit = { kit, collect } are test seams.
  const testKitOn = () => !!flags && flags.isOn(TEST_KIT_FLAG);
  let kitCfg;
  const testKit = () => {
    if (kitCfg === undefined) { try { kitCfg = opts.testKit?.kit ?? loadTestKitConfig(); } catch (e) { kitCfg = null; log(`[studio-ui] live test kit: ${e.message}`); } }
    return kitCfg;
  };
  const feedbackCollect = createFeedbackAutoCollect({
    ...(opts.testKit?.collect ? { collect: opts.testKit.collect } : {}), // default: the collector in a child process
    dbFile: typeof opts.dataDir === 'string' ? path.join(opts.dataDir, 'event-core.db') : null,
    outDir: opts.feedbackDir ?? DEFAULT_FEEDBACK_DIR,
    learningDataDir: typeof opts.dataDir === 'string' ? opts.dataDir : null, // LL2 label rows (D338)
    kit: () => { const k = testKit(); if (!k) throw new Error('data/live/test-kit.json could not be read'); return k; },
    enabled: testKitOn, now, log: (m) => log(`[studio-ui] ${m}`),
  });
  // Export-only posting (P16a, flag `posting`): packages are listed from <dataDir>/posting/ledger.json. Nothing is uploaded.
  const posting = opts.posting ?? (typeof opts.dataDir === 'string' ? createPostStore({ ledgerFile: path.join(opts.dataDir, 'posting', LEDGER_NAME), dataDir: opts.dataDir }) : null);
  // YouTube private upload (P16b, behind `posting`). Sign-in stays CLI-only: tokens live in the Credential Manager and never
  // reach the browser. opts.youtube = { auth, fetchImpl, outputsStatus } are test seams.
  let ytAuth = opts.youtube?.auth ?? null;
  const youtubeAuth = () => (ytAuth ??= createYoutubeAuth({ browserOpen: async () => { throw new Error('sign-in runs from the command line'); } }));
  // D540 M3 "Connect again" (Settings > Posting & growth): the posting monitor's analytics found that the main channel's
  // saved sign-in lacks a read permission. On the user's click Google opens in the browser and asks for upload, captions,
  // youtube.readonly and yt-analytics.readonly; the new sign-in replaces the old one in the Credential Manager. The token
  // never reaches the page. opts.analyticsReconnect = { auth } is the test seam.
  let reconnect = { running: false, error: null, doneAt: null };
  // The new sign-in is held in memory first; it replaces the saved main posting sign-in only when its channel
  // (channels.list mine=true, 1 unit in the shared budget) is the main channel already on record. Any other channel, an
  // unknown main channel or a failed read: the new token is dropped and the old sign-in stays (fail closed). Neither the
  // channel id nor the token is logged. opts.analyticsReconnect = { makeAuth(refreshStore), saveStore, fetchImpl } seams.
  const RECONNECT_TEXT = Object.freeze({
    'reconnect-other-channel': 'That Google account is a different channel; nothing changed. Sign in with the posting channel.',
    'reconnect-channel-unconfirmed': 'The posting channel could not be confirmed; nothing changed. Try again.',
    'reconnect-scope-not-granted': 'Google did not allow everything Ujwalam asked for; nothing changed. Click Connect again and tick every box on the Google page.',
  });
  // a Connect again whose channel nothing on record can confirm, kept in memory for one click ("Use this channel for
  // posting"); never logged, never answered except its title, dropped at the next Connect again
  let choice = null;
  // the choice lasts 15 minutes; after that the page no longer offers it (choice and reconnect.choose are cleared)
  const CHOICE_TTL_MS = 15 * 60 * 1000;
  // a use-channel click in flight: Connect again and a second click wait (409), and the offer never runs out under it
  let using = false;
  const dropStaleChoice = () => {
    if (using) return;
    if (choice && now() - choice.at > CHOICE_TTL_MS) clearChoice();
    if (!choice && reconnect.choose) { const { choose, ...rest } = reconnect; reconnect = { ...rest, error: rest.error === 'reconnect-choose-channel' ? null : rest.error, text: rest.error === 'reconnect-choose-channel' ? 'The offer to use that channel ran out; click Connect again.' : rest.text }; }
  };
  // the held token leaves memory after 15 minutes even when nobody opens the page; clearing the choice stops that timer
  // and drops the token from the cleared object too
  let choiceTimer = null;
  function clearChoice() {
    if (choiceTimer) { clearTimeout(choiceTimer); choiceTimer = null; }
    if (choice) choice.held = null;
    choice = null;
  }
  const offerChoice = (c) => {
    clearChoice();
    choice = c;
    choiceTimer = setTimeout(() => { choiceTimer = null; if (choice === c && !using) clearChoice(); }, CHOICE_TTL_MS); choiceTimer.unref?.();
  };
  // an id that is already an added channel is never the main channel
  const isAddedChannel = (d, id) => d.accounts.some((x) => x.id !== MAIN_CHANNEL && x.channelId === id);
  const codeErr = (code) => Object.assign(new Error(code), { code });
  // the main channel id on record; a channel list that exists but cannot be read is no answer (throws)
  const mainIdOnRecord = () => readAccounts(opts.dataDir, { strict: true }).accounts.find((x) => x.id === MAIN_CHANNEL)?.channelId ?? null;
  // records the main id; an id already on record that differs refuses (checked inside the same read-change-write)
  const recordMain = (id) => updateAccounts(opts.dataDir, (d) => {
    const m = d.accounts.find((x) => x.id === MAIN_CHANNEL);
    if (isAddedChannel(d, id)) throw codeErr('reconnect-other-channel');
    if (m?.channelId && m.channelId !== id) throw codeErr('reconnect-other-channel');
    if (m) m.channelId = id;
  });
  async function useChosenChannel() {
    dropStaleChoice();
    const c = choice;
    if (!c) throw codeErr('reconnect-nothing-to-use');
    using = true;
    try {
      // checked again at the click: the main channel may have been learned, or the saved sign-in may work again
      let onRecord;
      try { onRecord = mainIdOnRecord(); } catch { throw codeErr('reconnect-channel-unconfirmed'); }
      if (typeof onRecord === 'string' && onRecord && onRecord !== c.id) { clearChoice(); throw codeErr('reconnect-other-channel'); }
      try { await ((opts.analyticsReconnect ?? {}).savedAuth ?? youtubeAuth()).accessToken(); clearChoice(); throw codeErr('reconnect-saved-works'); } catch (e) {
        if (e?.code === 'reconnect-saved-works') throw e;
        // only Google's refusal of the saved sign-in counts as gone (as Connect again); anything else: try again
        if (!(e?.code === 'oauth-reauth-needed' && e.transient !== true)) throw codeErr('reconnect-check-failed');
      }
      // the id is recorded first, so a failed save never leaves a sign-in saved with "nothing changed"
      try { recordMain(c.id); } catch (e) { if (e?.code === 'reconnect-other-channel') { clearChoice(); throw e; } throw codeErr('reconnect-save-failed'); }
      try { await ((opts.analyticsReconnect ?? {}).saveStore ?? createCredentialStore(REFRESH_TARGET)).set(c.held); } catch (e) {
        // nothing saved: the recorded id goes back, only if it is still the one recorded here
        try { updateAccounts(opts.dataDir, (d) => { const m = d.accounts.find((x) => x.id === MAIN_CHANNEL); if (m && m.channelId === c.id) { if (onRecord) m.channelId = onRecord; else delete m.channelId; } }); } catch { /* the next Connect again compares with it */ }
        throw Object.assign(codeErr('reconnect-save-failed'), { cause: e });
      }
      clearChoice();
    } finally { using = false; }
    try { requestRecheck(opts.dataDir, 'youtube', now()); } catch { /* read at its normal time */ }
  }
  const reconnectText = (code) => RECONNECT_TEXT[code] ?? 'The sign-in did not finish; nothing changed. Click Connect again to try once more.';
  async function reconnectMain() {
    const seam = opts.analyticsReconnect ?? {};
    // captions (youtube.force-ssl) are asked for again only when the saved sign-in had them or reel captions are on;
    // when its permissions cannot be read, captions count as held (fail closed: the new sign-in must keep them)
    let before = null;
    try { before = await (seam.savedAuth ?? youtubeAuth()).grantedScopes(); } catch { before = null; }
    const hadCaptions = !Array.isArray(before) || before.includes(CAPTIONS_SCOPE);
    let captionsOn = false; try { captionsOn = !!flags && flags.isOn('reel-captions'); } catch { captionsOn = false; }
    const scope = joinScopes(UPLOAD_SCOPE, (hadCaptions || captionsOn) && CAPTIONS_SCOPE, READONLY_SCOPE, ANALYTICS_SCOPE);
    let held = null;
    const mem = { get: async () => held, set: async (v) => { held = v; }, delete: async () => { held = null; } };
    const auth = seam.makeAuth ? seam.makeAuth(mem, scope) : createYoutubeAuth({ refreshStore: mem, browserOpen: systemBrowserOpen, scope });
    try {
      await auth.signIn();
      let granted = null; try { granted = await auth.grantedScopes(); } catch { granted = null; }
      const need = [UPLOAD_SCOPE, READONLY_SCOPE, ANALYTICS_SCOPE, ...(hadCaptions ? [CAPTIONS_SCOPE] : [])];
      if (!Array.isArray(granted) || !need.every((x) => granted.includes(x))) throw Object.assign(new Error('scope'), { code: 'reconnect-scope-not-granted' });
      const unconfirmed = () => Object.assign(new Error('unconfirmed'), { code: 'reconnect-channel-unconfirmed' });
      const otherChannel = () => Object.assign(new Error('other channel'), { code: 'reconnect-other-channel' });
      const meter = createQuotaBudget({ dataDir: opts.dataDir, nowMs: now }).meter(seam.fetchImpl ?? fetch);
      const getJson = async (token, url) => {
        const r = await meter(url, { method: 'GET', headers: { Authorization: `Bearer ${token}` } });
        return r.ok ? await r.json().catch(() => null) : null;
      };
      // channels.list mine=true for one sign-in -> { id, title }, or null when the read fails (1 unit, shared budget)
      let savedDead = false;
      const mineOf = async (a, saved = false) => {
        try {
          let token;
          // the saved sign-in refused by Google (invalid_grant, or none stored): not a passing failure
          try { token = await a.accessToken(); } catch (e) { if (saved && e?.code === 'oauth-reauth-needed' && e.transient !== true) savedDead = true; throw e; }
          const b = await getJson(token, 'https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true');
          const it = Array.isArray(b?.items) ? b.items[0] : null;
          return typeof it?.id === 'string' && it.id ? { id: it.id, title: typeof it.snippet?.title === 'string' ? it.snippet.title.slice(0, 100) : '' } : null;
        } catch { return null; }
      };
      let mainId = null;
      try { mainId = mainIdOnRecord(); } catch { throw unconfirmed(); }
      const mine = await mineOf(auth);
      if (!mine || typeof held !== 'string' || !held) throw unconfirmed();
      if (typeof mainId !== 'string' || !mainId) {
        // not learned yet: read it with the SAVED main sign-in (as Add channel does) and record it
        mainId = (await mineOf(seam.savedAuth ?? youtubeAuth(), true))?.id ?? null;
        if (!mainId && savedDead) {
          // the saved sign-in is gone: a video Ujwalam posted to the main channel names it (videos.list with the NEW token)
          // the newest 4 main videos (one may have been deleted on YouTube); a failed read of the list is no answer
          let videos;
          try {
            const list = (seam.posted ?? (() => postedVideos(opts.dataDir, { strict: true })))().filter((v) => (v?.account ?? 'main') === MAIN_CHANNEL && typeof v.videoId === 'string');
            videos = list.sort((x, y) => String(y.uploadedAt ?? '').localeCompare(String(x.uploadedAt ?? ''))).slice(0, 4);
          } catch { throw unconfirmed(); }
          if (videos.length === 0) {
            // an added channel's sign-in is never offered as main
            let added = true;
            try { added = isAddedChannel(readAccounts(opts.dataDir, { strict: true }), mine.id); } catch { throw unconfirmed(); }
            if (added) throw otherChannel();
            // nothing to compare with: the user picks with one click ("Use this channel for posting")
            offerChoice({ held, id: mine.id, title: mine.title, at: now() });
            held = null;
            throw Object.assign(new Error('choose'), { code: 'reconnect-choose-channel', title: mine.title });
          }
          // uploads are private: another channel's token sees main's videos as missing. So at least half of the ids must
          // come back, and every owner returned must be the same channel; else nothing is confirmed.
          let owners = [];
          try {
            const ids = videos.map((v) => encodeURIComponent(v.videoId)).join(',');
            const items = (await getJson(await auth.accessToken(), `https://www.googleapis.com/youtube/v3/videos?part=snippet&id=${ids}`))?.items;
            const wanted = new Set(videos.map((v) => v.videoId));
            owners = (Array.isArray(items) ? items : []).filter((x) => wanted.has(x?.id)).map((x) => x?.snippet?.channelId);
          } catch { owners = []; }
          if (owners.length === 0 || owners.length * 2 < videos.length || !owners.every((x) => typeof x === 'string' && x)) throw unconfirmed();
          if (owners.every((x) => x === mine.id)) mainId = mine.id;
          else if (owners.every((x) => x === owners[0])) throw otherChannel();
          else throw unconfirmed();
        }
        if (!mainId) throw unconfirmed();
        try { recordMain(mainId); } catch (e) { throw e?.code === 'reconnect-other-channel' ? e : unconfirmed(); }
      }
      if (mine.id !== mainId) throw otherChannel();
      await (seam.saveStore ?? createCredentialStore(REFRESH_TARGET)).set(held);
    } finally { held = null; }
    // the posting monitor reads YouTube again at its next check instead of after 6 h
    try { requestRecheck(opts.dataDir, 'youtube', now()); } catch { /* read at its normal time */ }
  }
  // D444 Instagram section (Settings > Posting & growth): Connect opens Facebook Login in the browser; the secret and the
  // token stay in the Credential Manager. opts.instagram = { auth, browserOpen } are test seams.
  const igRoutes = createInstagramRoutes({ dataDir: opts.dataDir, flags, auth: opts.instagram?.auth, browserOpen: opts.instagram?.browserOpen });
  // YM6 YouTube channels (Settings > Posting & growth): Add channel opens Google sign-in in the browser; each channel's token
  // stays in the Credential Manager. opts.channels = { authFor, browserOpen, fetchImpl, newId } are test seams; main's
  // status comes from opts.youtube.auth when a test gives one.
  const chRoutes = createChannelRoutes({ dataDir: opts.dataDir, flags, nowMs: now, browserOpen: opts.channels?.browserOpen, fetchImpl: opts.channels?.fetchImpl, newId: opts.channels?.newId,
    authFor: (id) => opts.channels?.authFor?.(id) ?? (id === 'main' && opts.youtube?.auth ? opts.youtube.auth : null) });
  // D375 Auto-post card: a fresh channel read for "Next posting times" at most every 10 minutes (quota), else the saved one.
  const CHANNEL_READ_EVERY_MS = 10 * 60 * 1000;
  // { at, promise } -> { channel } | { error }. The promise is stored before it is awaited, so requests that arrive while a
  // read runs share it (one read, one set of quota units; Codex review 2026-11-13).
  let channelRead = null;
  // Live check, fail closed: outputs.status (any stream sink running), falling back to host.status.live; both failing = refuse.
  async function ytOutputsStatus() {
    if (opts.youtube?.outputsStatus) return opts.youtube.outputsStatus();
    try { return await host.call('outputs.status', {}); } catch { /* try host.status */ }
    const hs = await host.call('host.status', {});
    return { sinks: hs?.live === true ? [{ kind: 'stream', active: true }] : [] };
  }
  // Task bar (progress of what the software is doing): its own long actions here, launcher jobs as files in <dataDir>/tasks.
  const stallAfter = () => { if (!tasksCfg) return opts.stallAfterMs ?? null; try { return tasksCfg.get().stallAfterMs; } catch { return loadTaskConfig().stallAfterMs; } };
  const tasks = opts.tasks ?? createTasks({ dataDir: typeof opts.dataDir === 'string' ? opts.dataDir : null, now, stallAfterMs: stallAfter });
  const openFolder = opts.openFolder ?? defaultOpenFolder;
  function safeResolveOpenDir(target, { createDir = true } = {}) {
    if (typeof target !== 'string' || !target || target.length > 400) return { ok: false, status: 400, error: 'unsafe-path' };
    if (folderProblem(target, { forbidden: [REPO_ROOT] })) return { ok: false, status: 400, error: 'unsafe-path' };
    const resolved = path.resolve(target);
    const badProblem = folderProblem(resolved, { forbidden: [REPO_ROOT] });
    if (badProblem) return { ok: false, status: 400, error: 'unsafe-path', detail: badProblem };
    const isSafeDir = (d) => {
      try {
        const st = lstatSync(d);
        if (st.isSymbolicLink() || !st.isDirectory()) return false;
        return !folderProblem(d, { forbidden: [REPO_ROOT] });
      } catch { return false; }
    };
    let candidate = null;
    if (existsSync(resolved)) {
      try {
        const st = lstatSync(resolved);
        if (st.isSymbolicLink()) return { ok: false, status: 400, error: 'unsafe-path' };
        if (st.isFile()) {
          const parent = path.dirname(resolved);
          if (isSafeDir(parent)) candidate = parent;
        } else if (st.isDirectory()) {
          candidate = resolved;
        }
      } catch { candidate = null; }
    } else {
      if (createDir) {
        try { mkdirSync(resolved, { recursive: true }); } catch { /* fall back to nearest valid ancestor */ }
      }
      if (isSafeDir(resolved)) candidate = resolved;
      else {
        let cur = path.dirname(resolved);
        while (cur) {
          if (isSafeDir(cur)) { candidate = cur; break; }
          const next = path.dirname(cur);
          if (next === cur) break;
          cur = next;
        }
      }
    }
    if (!candidate || !isSafeDir(candidate)) return { ok: false, status: 404, error: 'folder-unavailable' };
    return { ok: true, dir: candidate };
  }
  // Bot manager (BM2, flag `bot-manager`): Streamer.bot and Speaker.bot. opts.bots is a test seam (see createFakeBots).
  const bots = opts.bots ?? (typeof opts.dataDir === 'string' ? createBots({ dataDir: opts.dataDir }) : null);
  const botsOn = () => !!bots && !!flags && flags.isOn(BOT_FLAG);
  const postingOn = () => !!posting && !!flags && flags.isOn(POSTING_FLAG);
  // Growth window (AN1b, flag `growth`, D372): reads <dataDir>/analytics/analytics.db; Refresh runs services/analytics collect.
  // Read only towards YouTube. opts.growth = { auth, fetchImpl, now } are test seams.
  const growthOn = () => typeof opts.dataDir === 'string' && !!flags && flags.isOn(GROWTH_FLAG);
  let growthBusy = false;
  // RP5 self-learning (flag `self-learning` on top of `growth`, D373): the learned mix and its log, one-call undo; the weekly
  // change runs after a successful Growth refresh. opts.learning = { cfg, rows, posts, now, hourOf } are test seams.
  const mixOn = () => growthOn() && flags.isOn(MIX_FLAG);
  const mixIo = () => ({ dataDir: opts.dataDir, ...(opts.learning ?? {}), now: opts.learning?.now ?? now() });
  // Report button (flag `report-button`, D199): builds a prefilled GitHub new-issue link; the page opens it. No network here.
  const reporter = opts.reporter ?? createReporter({ profileFile: opts.profileFile, releaseFile: opts.releaseFile });
  const reportOn = () => !!flags && flags.isOn(REPORT_FLAG);
  async function reportContext(q) {
    const h = lastSnapshot ?? await snapshot();
    let outputs = null; let crashes = null;
    try { outputs = await host.call('outputs.status', {}); } catch { outputs = null; }
    try {
      if (typeof opts.dataDir === 'string') crashes = readFileSync(path.join(opts.dataDir, 'logs', 'host-crashes.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean).length;
    } catch { crashes = 0; }
    return { title: q.get('title') ?? '', note: q.get('note') ?? '', flags: flagList(), host: h.host, outputs, crashes };
  }
  // Pre-stream readiness (D299 proposed, flag `readiness`): readiness.mjs. Built on first use (the config file is read
  // then). opts.readiness = { run({ maxAgeMs }), config } is a test seam; opts.readinessDeps overrides single probes.
  const readinessOn = () => !!flags && flags.isOn(READINESS_FLAG);
  let readinessRunner = opts.readiness ?? null;
  // The Streamer.bot and Speaker.bot ports in effect (D327 IN1: Settings > Integrations with the `integrations` flag on).
  function botPortsNow(bc = loadBotConfig(opts.profileFile ? { profilePath: opts.profileFile } : {})) {
    return flags?.isOn(INTEGRATIONS_FLAG) && typeof opts.dataDir === 'string'
      ? (({ bots }) => ({ streamerbot: bots.streamerbot.port, speakerbot: bots.speakerbot.port }))(integrationsInEffect(opts.dataDir, bc, true))
      : { streamerbot: bc.streamerbot?.port ?? null, speakerbot: bc.speakerbot?.port ?? null };
  }
  function readiness() {
    if (readinessRunner) return readinessRunner;
    const config = loadReadinessConfig(opts.readinessConfigFile);
    const bc = loadBotConfig(opts.profileFile ? { profilePath: opts.profileFile } : {});
    const clipRoot = opts.clipRoot ?? (process.env.UJWALAM_CLIP_ROOT || REPO_ROOT);
    readinessRunner = createReadiness({
      host, core, config, now, dataDir: typeof opts.dataDir === 'string' ? opts.dataDir : null,
      flagOn: (id) => !!flags && flags.isOn(id),
      store: (ref) => createCredentialStore(ref), listProcesses: listProcessNames, diskFree: diskFreeBytes, tcp: tcpAnswers,
      // D327 IN1: with the `integrations` flag on, the ports from Settings > Integrations.
      botPorts: botPortsNow(bc),
      ciPass: () => lastCiPass(REPO_ROOT), clipTools: () => clipTools({ clipRoot }), planTargets: () => planTargets(planInEffect()),
      // LC1: is live clipping wanted (flag or Settings > Clips "while live"), and the launcher's live clipper state.
      clipRoot,
      liveClips: () => {
        const flag = !!flags && flags.isOn('live-clips');
        let setting = false; let status = null;
        if (typeof opts.dataDir === 'string') {
          try { setting = readSettings(opts.dataDir).clips?.live === 'while'; } catch { setting = false; }
          try {
            const j = JSON.parse(readFileSync(path.join(opts.dataDir, 'clips', 'status.json'), 'utf8'));
            status = j?.liveClipper && typeof j.liveClipper === 'object' ? { ...j.liveClipper, at: j.at } : null;
          } catch { status = null; }
        }
        return { wanted: flag || setting, flag, setting, status };
      },
      // Platform sign-in (flag platform-connect): the fix points at Settings > Connections; expired sign-ins are warnings.
      connect: () => (connectOn() ? { fix: 'Studio: Settings > Connections (sign in, or paste the key)', warnings: () => connect().readinessWarnings() } : null),
      // IG1 (D351): with instagram-live on, a key that is not this broadcast's fails the check (null = flag off).
      instagram: () => {
        if (!instagramOn()) return null;
        // D453: only when the Instagram output is switched on in Settings > Stream (it is left out of the start otherwise).
        if (setupOutput('instagram')?.enabled !== true) return null;
        const f = instagramFreshness(opts.dataDir);
        return f.fresh ? { fresh: true, state: f.state } : { fresh: false, state: f.state, ...instagramText(f, { connectOn: connectOn() }) };
      },
      // D447: the facebook key is made at Go live (never present before); instagram is checked above only when ticked.
      skipKeys: () => ['facebook', ...(setupOutput('instagram')?.enabled === true ? [] : ['instagram'])],
      ...(opts.readinessDeps ?? {}),
    });
    return readinessRunner;
  }
  // Platform sign-in (D327 PC1-PC3, flag `platform-connect`; services/platform-connect). Built on first use. The keys and
  // tokens it writes never pass through a response: status gives presence, the address scheme and at most the last 4
  // characters. opts.connect is a test seam (extra createConnect options: storeFor, fetchImpl, endpoints, browserOpen,
  // sleep) or a ready object ({ connect }).
  const connectOn = () => !!flags && flags.isOn(CONNECT_FLAG) && typeof opts.dataDir === 'string';
  let connectSvc = opts.connect?.connect ?? null;
  // Per-output live state from outputs.status (fail closed: unreadable throws; a fallback "something is live" with no
  // sink ids counts as live for every output).
  async function outputLive(id) {
    const st = await ytOutputsStatus();
    const sinks = Array.isArray(st?.sinks) ? st.sinks.filter((s) => s && s.kind === 'stream') : [];
    const busy = (s) => s.active === true || ['starting', 'live', 'retrying', 'stopping', 'reconnecting'].includes(s.state);
    return sinks.some((s) => busy(s) && (s.id === id || s.id === undefined)) ? 'live' : 'idle';
  }
  // Start gate (Codex review, D327): a stream key / server update and a stream start never overlap. An update waits for no
  // start to be on its way (else 'output-starting'), and while it holds the gate a confirmed start is refused (409
  // credentials-updating). The service re-checks the output after its write and puts the old values back if it went live.
  let credWrites = 0;
  const connectGate = {
    enter() {
      if (startsInFlight > 0) throw Object.assign(new Error('output-starting'), { code: 'output-starting' });
      credWrites += 1;
      let left = false;
      return () => { if (!left) { left = true; credWrites -= 1; } };
    },
  };
  // The outputs the sign-in service knows, read on every call: the live plan's targets, plus (flag stream-settings on and a
  // saved Settings > Stream setup) every output of that setup, so an output added there can be connected before the next
  // start. A setup output replaces a plan row with the same id. Platform ids come from the setup, not from the id's text.
  // D453 (release 1.0 phase 3): Facebook and Instagram are outputs of Settings > Stream (no flags, no restart). Each
  // check reads the saved setup, so adding or removing one there takes effect at once (the plan follows through the D387
  // apply). setupOutput(platform): that output of the setup, or null.
  // Only while the live plan comes from that setup (flag stream-settings on and a saved setup file, as livePlanFile):
  // otherwise the start uses alpha-live.json, which has no Facebook or Instagram sink (D453 review).
  const setupOutput = (platform) => {
    if (typeof opts.dataDir !== 'string' || !flags || !flags.isOn(STREAM_SETTINGS_FLAG)) return null;
    try {
      const r = readSetup(opts.dataDir);
      return r.exists ? (r.setup.outputs.find((o) => o && o.platform === platform) ?? null) : null;
    } catch { return null; }
  };
  const instagramOn = () => setupOutput('instagram') !== null;
  const facebookOn = () => setupOutput('facebook') !== null;
  // The Facebook and Instagram outputs' stream start / stop hooks and status (D447, D453). opts.liveExtras: test seams.
  const liveExtras = typeof opts.dataDir === 'string' ? createLiveExtras({
    dataDir: opts.dataDir, facebookOn, instagramOn: () => instagramOn(), enabledOf: (p) => setupOutput(p)?.enabled === true, log: (m) => log(m), ...(opts.liveExtras ?? {}),
    outputLive: (id) => outputLive(id),
    // Title and description of the Facebook live video: the YouTube Go live choice's fields when there are any.
    templateText: () => {
      // D520: Facebook's own title from the Go live window (or the shared title) first.
      const own = glTitleFor(readGlDetails(opts.dataDir), 'facebook');
      const c = Object.values(readYtChoices(opts.dataDir) ?? {}).find((x) => x && (x.fields?.title || x.title));
      if (own) return { title: own, description: c ? (c.fields?.description ?? c.description) : undefined };
      return c ? { title: c.fields?.title ?? c.title, description: c.fields?.description ?? c.description } : {};
    },
  }) : null;
  // Element library (D463, phase 6f E1): add / remove / enable elements; the first add on a canvas puts the shared
  // element layer for that canvas into the active scene (not while live: the element is saved, its layer comes later).
  const elementCanvasSizes = () => {
    try {
      const file = projectSync?.status?.().file;
      if (typeof file !== 'string') return undefined;
      const doc = loadProject(file).project;
      const h = doc.canvases?.find((c) => c.id === 'h');
      const v = doc.canvases?.find((c) => c.id === 'v');
      return {
        ...(h ? { H: { width: h.width, height: h.height } } : {}),
        ...(v ? { V: { width: v.width, height: v.height } } : {}),
      };
    } catch { return undefined; }
  };
  const elementsRoutes = typeof opts.dataDir === 'string' ? createElementsRoutes({ dataDir: opts.dataDir, flags, assetsDir, host,
    canvasSizes: elementCanvasSizes,
    onPlacementEdit: ({ element, beforePlacements, changedCanvases }) => {
      const before = Object.fromEntries(changedCanvases.filter((c) => beforePlacements[c]).map((c) => [c, beforePlacements[c]]));
      const after = Object.fromEntries(changedCanvases.filter((c) => element.placements?.[c]).map((c) => [c, element.placements[c]]));
      if (Object.keys(before).length && Object.keys(after).length && history.record({
        method: 'elements.setPlacement',
        elementId: element.id,
        elementName: element.name || element.id,
        canvas: changedCanvases.length === 1 ? changedCanvases[0] : undefined,
        before: { placements: before },
        after: { placements: after },
      })) broadcast('edits', history.state());
    },
    // the Tidy click: every element it moved is ONE undo step
    onPlacementBatch: ({ label, items }) => {
      if (history.record({ method: 'elements.setPlacements', label, items })) broadcast('edits', history.state());
      broadcast('elements', { source: 'tidy' });
    },
    // the Remove copies click: every element it removed is ONE undo step (Ctrl+Z puts them back whole)
    onElementsRemoved: ({ label, removed }) => {
      if (history.record({ method: 'elements.removeCopies', label, removed })) broadcast('edits', history.state());
      broadcast('elements', { source: 'remove-copies' });
    },
    overlayPorts: async () => { try { return await host.call('overlay.status', {}); } catch { return null; } },
    ...projectLayerOps({ projectSync, host, loadProject, saveProject, validateProject, addLayerParams, newId: newProjectId, backup: backupProjectFile }),
    ...(opts.elements ?? {}),
  }) : null;
  // Live game effects (D493): Settings > Game effects' "Add game effects to this scene" (the element layer flow)
  const liveFxRoutes = createLiveFxRoutes({ projectSync, loadProject,
    ensureLayers: projectLayerOps({ projectSync, host, loadProject, saveProject, validateProject, addLayerParams, newId: newProjectId, backup: backupProjectFile }).ensureLayers });
  // Settings > Chat layer (D535): the chat list on stream, its style and options, and its layers on the ticked scenes
  const chatLayerRoutes = typeof opts.dataDir === 'string' ? createChatLayerRoutes({ dataDir: opts.dataDir, projectSync, loadProject,
    ports: async () => { try { return await host.call('overlay.status', {}); } catch { return null; } },
    ensureLayers: projectLayerOps({ projectSync, host, loadProject, saveProject, validateProject, addLayerParams, newId: newProjectId, backup: backupProjectFile }).ensureLayers }) : null;
  // Settings > Looks (D517, L0): overrides per look, previews (never on air) and the imported elements library.
  // On air = the host says live, or tools/live-check.mjs does not say off air (unknown counts as on air).
  const looksOnAir = opts.looksOnAir ?? (async () => {
    let hs = null;
    try { hs = await host.call('host.status', {}); } catch { hs = null; }
    if (!hs || hs.live !== false) return true;
    try { const lc = await import('../../tools/live-check.mjs'); return lc.decide(lc.installedHosts(), lc.readHostLog).code !== 0; } catch { return true; }
  });
  // A game-effect preview starts a headless host of its own: never beside a running host (the studio's, or an installed
  // one), as a headless NVENC host next to the studio's reset the GPU on 2026-11-12. Unknown = busy. Rendering through
  // the studio's own host comes in L2.
  const looksEngineBusy = opts.looksEngineBusy ?? (async () => {
    try { await host.call('host.status', {}); return true; } catch { /* the studio's host is not answering */ }
    try { const lc = await import('../../tools/live-check.mjs'); const hs = lc.installedHosts(); return hs === null || hs.length > 0; } catch { return true; }
  });
  const looksRoutes = typeof opts.dataDir === 'string' ? createLooksRoutes({ dataDir: opts.dataDir, profileFile: opts.profileFile, isOnAir: looksOnAir,
    engineBusy: looksEngineBusy, tasks,
    python: () => pythonIn(REPO_ROOT)?.exe ?? null, ...(opts.looks ?? {}) }) : null;
  // Settings > Transition looks (D517 L1): writes the canvas transition through transitionApply (the Transitions panel's
  // route) and picks the random mix in transitionSync. Wipe previews read the engine's own luma pictures.
  const trLooks = looksRoutes ? createTransitionLooks({ dataDir: opts.dataDir, info: () => transitionInfo(), kinds: () => transitionKinds(), apply: (b) => transitionApply(b), previews: looksRoutes.previews,
    moveLayersOn: async () => !!(await moveLayers.want()),
    lumaDir: opts.lumaDir ?? (async () => {
      const { resolveConfig } = await import('../../app/host/lib/config.mjs');
      const rt = resolveConfig().runtime;
      return typeof rt === 'string' ? path.join(rt, 'data', 'obs-plugins', 'obs-transitions', 'luma_wipes') : null;
    }) }) : null;
  // Settings > Game effect looks and Camera pop looks (D517 L2): the overlay child's live effects and the camera pop sync
  // read the same store, so a click plays from the next cue or pop, also on air
  const fxLooks = looksRoutes ? createEffectLooks({ dataDir: opts.dataDir, previews: looksRoutes.previews }) : null;
  // Settings > Chat effect looks and Overlay and alert looks (D517 L3): the spotlight, the elements page and the overlay
  // server's page addresses read the same store, so a click plays from the next card, poll or page load, also on air
  const chatLooks = looksRoutes ? createChatLooks({ dataDir: opts.dataDir, previews: looksRoutes.previews }) : null;
  // Settings > Mission and mascot looks and Scene looks (D517 L4): the Mission page, the mascot, the SITREP and the scene
  // look op read the same store, so a click shows from the next poll, moment or apply, also on air
  const missionLooks = looksRoutes ? createMissionLooks({ dataDir: opts.dataDir, previews: looksRoutes.previews, grades: () => allLooks(opts.dataDir) }) : null;
  // Settings > Reel looks and Music (D517 L5): the clip renderer reads the same store from its next reel; reel previews
  // are drawn by the clip renderer (L0 queue: on a click only, never on air); imported tracks become scene music moods
  const reelLooks = looksRoutes ? createReelLooks({ dataDir: opts.dataDir, previews: looksRoutes.previews, python: () => pythonIn(REPO_ROOT)?.exe ?? null,
    ...(opts.musicDir ? { libraryDir: opts.musicDir } : {}), ...(opts.reelLooks ?? {}) }) : null;
  // Stream mascots (2026-12-06): live mascot selection, rotation mode, and adding Mascot H/V layers
  const mascotRoutes = createMascotRoutes({ dataDir: opts.dataDir, flags, projectSync, loadProject,
    ensureLayers: projectLayerOps({ projectSync, host, loadProject, saveProject, validateProject, addLayerParams, newId: newProjectId, backup: backupProjectFile }).ensureLayers });
  // Chat Spotlight (D507, 2026-12-07): live mode/style prefs, one-click pin/clear, recent moderated messages, H/V layers
  const chatSpotlightRoutes = createChatSpotlightRoutes({ dataDir: opts.dataDir, flags, projectSync, loadProject, now,
    ensureLayers: projectLayerOps({ projectSync, host, loadProject, saveProject, validateProject, addLayerParams, newId: newProjectId, backup: backupProjectFile }).ensureLayers,
    ...(opts.chatSpotlight ?? {}) });
  // Chat Word Slam (D522, 2026-12-13): H/V layers on the active scene (the switches are feature settings, page chat)
  const wordSlamRoutes = createWordSlamRoutes({ projectSync, loadProject,
    ensureLayers: projectLayerOps({ projectSync, host, loadProject, saveProject, validateProject, addLayerParams, newId: newProjectId, backup: backupProjectFile }).ensureLayers });
  // CODM lucky draw (D526, 2026-12-13): H/V layers on the active scene (the switches are feature settings, page chat)
  const luckyDrawRoutes = createLuckyDrawRoutes({ projectSync, loadProject,
    ensureLayers: projectLayerOps({ projectSync, host, loadProject, saveProject, validateProject, addLayerParams, newId: newProjectId, backup: backupProjectFile }).ensureLayers });
  // D526: which platforms stream now, for the overlay server (<dataDir>/live/live-platforms.json): the lucky draw pauses
  // while a platform whose switch is off streams (Twitch and Kick get the same H picture as YouTube).
  const livePlatformsWriter = createLivePlatformsWriter({ dataDir: opts.dataDir, now });
  const flagList = () => (flags ? flags.list() : []);
  // Reads outputs.status and brings the Instagram key state up to date (a start on its way is not judged as ended).
  // outputs: the status tick's shared outputs.status read (one per tick); without it a fresh one is read.
  async function instagramReconcile(outputs = () => host.call('outputs.status', {})) {
    if (!instagramOn()) return;
    igWatcher ??= createInstagramWatcher({ dataDir: opts.dataDir, now });
    igWatcher.observe(await outputs(), { startInFlight: startsInFlight > 0 || now() - lastStartAt < RECENT_START_MS });
  }
  function connectOutputs() {
    // IG1 (D351): with instagram-live on (or in the running plan), the Instagram output is listed even before a --live
    // start (the URL and key are pasted before each broadcast); a plan row with that id is replaced by it.
    const ig = instagramOn() ? (() => { try { return instagramRow(); } catch { return null; } })() : null;
    // D447: the facebook output is not listed: its address and key are made at each Go live, never pasted or signed in here.
    const rows = planTargets(planInEffect()).filter((r) => (!ig || r.id !== ig.id) && r.id !== 'facebook').concat(ig ? [ig] : []);
    // D385: also before the first Save (the setup is then the seed from the live plan, same output ids), so the 2K and 4K
    // YouTube key rows can be filled before the setup that uses them is saved.
    if (flags && flags.isOn(STREAM_SETTINGS_FLAG) && typeof opts.dataDir === 'string') {
      try {
        const { setup } = readSetup(opts.dataDir);
        // A key row (sinkId) never replaces a stream output of the running plan with the same id (Codex review, D385).
        const planIds = new Set(rows.map((r) => r.id));
        const mine = connectTargets(setup).filter((t) => !t.sinkId || !planIds.has(t.id));
        const ids = new Set(mine.map((t) => t.id));
        return outputsFromPlan([...rows.filter((r) => !ids.has(r.id)), ...mine]);
      } catch { /* an unreadable setup: the plan's outputs only */ }
    }
    return outputsFromPlan(rows);
  }
  function connect() {
    if (connectSvc) return connectSvc;
    const { connect: _ignored, ...extra } = opts.connect ?? {};
    connectSvc = createConnect({ dataDir: opts.dataDir, outputs: connectOutputs, outputLive, gate: connectGate, ...extra });
    return connectSvc;
  }
  const CONNECT_STATUS = { 'output-starting': 409, cancelled: 409, 'output-live': 409, 'live-unknown': 409, 'sign-in-busy': 409, 'job-not-waiting': 409, 'unknown-output': 404, 'unknown-job': 404, 'unknown-stream': 404, 'sign-in-not-offered': 400, 'bad-client-id': 400, 'twitch-no-client': 409, 'oauth-no-client': 409 };
  const connectFail = (res, e) => {
    const code = typeof e?.code === 'string' ? e.code : 'connect-failed';
    const status = CONNECT_STATUS[code] ?? (Object.hasOwn(CONNECT_PROBLEM_TEXT, code) ? 400 : 502);
    return json(res, status, { error: code, message: CONNECT_ERROR_TEXT[code] ?? CONNECT_PROBLEM_TEXT[code] ?? 'Not done.' });
  };
  // YouTube live events per go-live (D386; services/platform-connect/youtube-events.mjs) and in-app YouTube control (D388;
  // youtube-control.mjs, youtube-routes.mjs). No feature flag (D388): on by default, switched by the toggle "New YouTube
  // event at every Go live" (autoEvent in <dataDir>/youtube-events.json). Uses the platform sign-in's Google client
  // (connect().youtube); built on first use. Choices per YouTube output live in the same file. Logs counts and codes only:
  // never a title, chat text, author, key or token.
  const ytEventsOn = () => typeof opts.dataDir === 'string';
  const ytSignedIn = async () => { try { return (await connect().youtube?.signedIn?.()) === true; } catch { return false; } };
  let ytEventsSvc = null;
  let ytControlSvc = null;
  function ytControl() {
    if (ytControlSvc) return ytControlSvc;
    const y = connect().youtube;
    if (!y) throw Object.assign(new Error('youtube-events-off'), { code: 'youtube-events-off' });
    ytControlSvc = createYoutubeControl({ fetchImpl: y.fetchImpl, accessToken: y.accessToken, endpoints: y.endpoints, now: y.now, onUnauthorized: y.onUnauthorized });
    return ytControlSvc;
  }
  function ytEvents() {
    if (ytEventsSvc) return ytEventsSvc;
    const y = connect().youtube;
    if (!y) throw Object.assign(new Error('youtube-events-off'), { code: 'youtube-events-off' });
    ytEventsSvc = createYoutubeEvents({ fetchImpl: y.fetchImpl, accessToken: y.accessToken, readKey: y.readKey, endpoints: y.endpoints, now: y.now, sleep: y.sleep, onUnauthorized: y.onUnauthorized });
    return ytEventsSvc;
  }
  // The live plan file the host streams with: after a Settings > Stream apply without a restart (D387) the regenerated
  // one, else the one the launcher passed. settingsRoutes is built further down; a call before that reads the launcher's.
  function planInEffect() {
    try { return settingsRoutes.planFileInEffect?.() ?? opts.livePlanFile; } catch { return opts.livePlanFile; }
  }
  // The YouTube rows of the live plan (the sinks the host streams with; keyRef = the key it really uses, D385).
  function ytOutputs() {
    return planTargets(planInEffect()).filter((r) => /^youtube(-|$)/.test(r.id) && /^[a-z0-9-]{1,32}$/.test(r.id) && typeof r.keyRef === 'string' && STREAM_REF_RE.test(r.keyRef)).map((r) => {
      const canvas = /-v$/.test(r.id) ? 'V' : 'H';
      const quality = /-2160p$/.test(r.keyRef) ? '2160p' : /-1440p$/.test(r.keyRef) ? '1440p' : '1080p';
      return { id: r.id, label: `YouTube ${canvas}`, canvas, quality, keyRef: r.keyRef };
    });
  }
  // D389 "Help me write it": the game's public name (data/games/<id>/game.json) for the first game in the profile. Local
  // only; the profile's private names (IGN, channel) are never read here.
  function profileGameName() {
    try {
      const prof = opts.profileFile && existsSync(opts.profileFile) ? JSON.parse(readFileSync(opts.profileFile, 'utf8')) : null;
      const id = Object.keys(prof?.games ?? {}).find((k) => /^[a-z0-9-]{1,32}$/.test(k));
      if (!id) return null;
      const name = JSON.parse(readFileSync(path.join(REPO_ROOT, 'data', 'games', id, 'game.json'), 'utf8'))?.name;
      return typeof name === 'string' ? name.slice(0, 80) : null;
    } catch { return null; }
  }
  async function ytEventsView() {
    const signedIn = await ytSignedIn();
    const choices = readYtChoices(opts.dataDir);
    return { signedIn, autoEvent: readYtAuto(opts.dataDir), outputs: ytOutputs().map((o) => ({ id: o.id, label: o.label, canvas: o.canvas, quality: o.quality, choice: choices[o.id] ?? null })) };
  }
  const YT_EVENTS_STATUS = { 'youtube-unauthorized': 401, 'oauth-reauth-needed': 401, 'youtube-not-signed-in': 401, 'oauth-no-client': 409, 'youtube-live-not-enabled': 409, 'youtube-events-off': 404, 'youtube-quota': 429, 'unknown-output': 404, 'unknown-template': 404, 'youtube-bad-title': 400, 'bad-params': 400 };
  const ytEventsFail = (res, e) => {
    const code = typeof e?.code === 'string' ? e.code : 'youtube-api-failed';
    return json(res, YT_EVENTS_STATUS[code] ?? 502, { error: code, message: CONNECT_ERROR_TEXT[code] ?? 'Not done.' });
  };
  async function ytEventsRoute(req, res, route, body) {
    if (!ytEventsOn()) return json(res, 404, { error: 'youtube-events-off' });
    try {
      if (route === '/ui/api/youtube/events') {
        if (req.method !== 'GET') return text(res, 405, 'method-not-allowed');
        return json(res, 200, await ytEventsView());
      }
      if (req.method !== 'POST') return text(res, 405, 'method-not-allowed');
      const only = (keys) => Object.keys(body).every((k) => keys.includes(k));
      if (route === '/ui/api/youtube/templates') {
        if (!only(['refresh']) || (body.refresh !== undefined && typeof body.refresh !== 'boolean')) return json(res, 400, { error: 'bad-params' });
        if ((await connect().youtube?.signedIn?.()) !== true) return ytEventsFail(res, { code: 'youtube-not-signed-in' });
        return json(res, 200, { templates: await ytEvents().listTemplates({ refresh: body.refresh === true }) });
      }
      if (route === '/ui/api/youtube/event/auto') {
        if (!only(['on']) || typeof body.on !== 'boolean') return json(res, 400, { error: 'bad-params' });
        return json(res, 200, { ok: true, autoEvent: writeYtAuto(opts.dataDir, body.on) });
      }
      if (route === '/ui/api/youtube/event/set') {
        // D388 overrides (description, privacy, tags, categoryId): null or absent = the template's value is used.
        const ov = (k, ok) => body[k] === undefined || body[k] === null || ok(body[k]);
        if (!only(['output', 'templateId', 'title', 'description', 'privacy', 'tags', 'categoryId']) || typeof body.output !== 'string' || body.output.length > 32
          || !(body.templateId === null || (typeof body.templateId === 'string' && YT_ID_RE.test(body.templateId)))
          || !(body.title === undefined || body.title === null || (typeof body.title === 'string' && body.title.length <= 400))
          || !ov('description', (v) => typeof v === 'string' && (v === '' || ytCleanDescription(v) !== null)) || !ov('privacy', (v) => ytCleanPrivacy(v) !== null)
          || !ov('tags', (v) => Array.isArray(v) && (v.length === 0 || ytCleanTags(v) !== null)) || !ov('categoryId', (v) => ytCleanCategoryId(v) !== null)) return json(res, 400, { error: 'bad-params' });
        if (!ytOutputs().some((o) => o.id === body.output)) return ytEventsFail(res, { code: 'unknown-output' });
        const choices = readYtChoices(opts.dataDir);
        // D389: the Go live chooser's parts of the choice (size, event, new-event fields) are kept.
        const keep = ytWithoutTemplate(choices[body.output]);
        if (body.templateId === null) { if (keep) choices[body.output] = keep; else delete choices[body.output]; }
        else {
          const wantsTitle = typeof body.title === 'string' && body.title.trim() !== '';
          const title = wantsTitle ? ytCleanTitle(body.title) : null;
          if (wantsTitle && !title) return ytEventsFail(res, { code: 'youtube-bad-title' });
          const t = await ytEvents().knownTemplate(body.templateId); // re-listed once when it is not in the last list
          if (!t) return ytEventsFail(res, { code: 'unknown-template' });
          choices[body.output] = {
            ...(keep ?? {}),
            templateId: t.id, templateTitle: t.title, title,
            // '' and [] are kept: the user cleared the template's description / tags (Codex review of D388).
            ...(typeof body.description === 'string' ? { description: body.description } : {}), ...(body.privacy ? { privacy: body.privacy } : {}),
            ...(Array.isArray(body.tags) ? { tags: body.tags.length ? ytCleanTags(body.tags) : [] } : {}), ...(body.categoryId ? { categoryId: body.categoryId } : {}),
          };
        }
        // A picked template makes "copy a past stream" the Go live mode (D389); clearing one leaves the mode alone.
        writeYtChoices(opts.dataDir, choices, body.templateId === null ? {} : { mode: 'copy' });
        const view = await ytEventsView();
        return json(res, 200, { ok: true, outputs: view.outputs });
      }
      return text(res, 404, 'not-found');
    } catch (e) { return ytEventsFail(res, e); }
  }
  // D388: the other YouTube routes (account, sign-in, live, details, thumbnail, categories, chat, broadcasts, end, delete).
  // json and text are declared further down; the wrappers read them when a request comes.
  const ytRoutes = createYoutubeRoutes({
    dataDir: opts.dataDir, json: (...a) => json(...a), text: (...a) => text(...a), control: ytControl, connect, signedIn: ytSignedIn,
    ytOutputs, outputsStatus: ytOutputsStatus, now, log: (m) => log(m), starting: () => startsInFlight > 0,
  });
  // Public form of a readiness result for the page (the Qt shell reads the summary text of the confirm window).
  const publicReadiness = (r) => ({ at: r.at, ok: r.ok, counts: r.counts, items: r.items.map((i) => ({ id: i.id, title: i.title, status: i.status, message: i.message, ...(i.fix ? { fix: i.fix } : {}), ...(i.unknown ? { unknown: true } : {}) })) });
  // End all streams (D299): the host's stream.stop with no sinks stops every stream sink (both YouTube, Twitch, Kick) and
  // closes their connections; the recording is not touched. Then outputs.status is polled until every stream sink is
  // stopped or the wait ends. Returns ids, platforms and states only.
  async function endAllStreams() {
    let waitMs = 6000; let pollMs = 500;
    try { ({ waitMs, pollMs } = readiness().config.endAll ?? { waitMs, pollMs }); } catch { /* defaults */ }
    await host.call('stream.stop', {});
    const until = now() + waitMs;
    let sinks = []; let recording = null;
    for (;;) {
      let st = null;
      try { st = await host.call('outputs.status', {}); } catch { st = null; }
      const all = Array.isArray(st?.sinks) ? st.sinks : [];
      sinks = all.filter((s) => s?.kind === 'stream').map((s) => ({ id: String(s.id).slice(0, 64), platform: typeof s.platform === 'string' ? s.platform.slice(0, 32) : null, state: String(s.state).slice(0, 16) }));
      recording = all.some((s) => s?.kind === 'record' && ['starting', 'live', 'retrying'].includes(s.state));
      const busy = sinks.some((s) => ['starting', 'live', 'retrying', 'stopping'].includes(s.state));
      if (!busy || now() >= until) return { allStopped: !busy, sinks, recording };
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }
  // launchKey null (LU3 swap replacement, D337): key login is off until the previous process's key state is imported
  // (importLogin) or the launcher arms a new key, so a key already used can never log in again on a new process.
  if (opts.launchKey !== null && (typeof opts.launchKey !== 'string' || opts.launchKey.length < 32)) throw new Error('launchKey must be at least 32 characters');
  let launchKey = opts.launchKey;
  let launchBorn = now(); // reset by rearmLaunchKey
  let loginFails = 0;
  let loginLockedUntil = 0;
  const sessions = new Map(); // sid -> { csrf }
  const pending = new Map(); // pendingId -> record
  const sseClients = new Set();
  let origin = null;
  let hostHeader = null;
  let pollTimer = null;
  let lastSnapshot = null;
  let live = false;
  // RS3 (D412) Settings > Clips > Reel styles: analysis and preview run hidden, off air, one at a time; a stream or
  // recording that starts ends their process tree (outputs.status, the record-clips rule)
  const reelStyles = typeof opts.dataDir === 'string' ? createReelStyles({ dataDir: opts.dataDir, clipRoot: opts.clipRoot ?? (process.env.UJWALAM_CLIP_ROOT || REPO_ROOT), tasks,
    isLive: () => live === true, status: () => host.call('outputs.status', {}), flagOn: () => !!flags && flags.isOn('reel-styles') }) : null;
  // D414 Settings > Clips > Montage music: the NCS library's tracks and their credits (montage_music.py, hidden)
  const montageMusic = typeof opts.dataDir === 'string' ? createMontageMusic({ dataDir: opts.dataDir, clipRoot: opts.clipRoot ?? (process.env.UJWALAM_CLIP_ROOT || REPO_ROOT) }) : null;
  // BD7b (D420, flag beatdrop): the BeatDrop review card (summary, song strip, one-click retakes)
  // RL5: New look from a reference (measured in Python), rename and delete of the user's own looks
  const userLooks = typeof opts.dataDir === 'string' ? createUserLooks({ dataDir: opts.dataDir, clipRoot: opts.clipRoot ?? (process.env.UJWALAM_CLIP_ROOT || REPO_ROOT),
    flagOn: () => !!flags && flags.isOn(REALISM_FLAG) }) : null;
  const beatdropReview = typeof opts.dataDir === 'string' ? createBeatdropReview({
    dataDir: opts.dataDir,
    flagOn: () => !!flags && flags.isOn('beatdrop'),
    openFile: (p) => openFolder(p),
    openDir: (d) => {
      const r = safeResolveOpenDir(d, { createDir: true });
      if (!r.ok) return { ok: false, status: r.status, error: r.error, ...(r.detail ? { detail: r.detail } : {}) };
      return openFolder(r.dir) ? { ok: true, path: r.dir } : { ok: false, status: 502, error: 'open-failed' };
    },
  }) : null;
  const renamed = new Map(); // 'layer:<id>' | 'scene:<id>' -> new name, until the host reloads the project (D292)
  let lastImport = null; // { file, project, bases }: server side only, never sent to the page
  let previewSeen = null; // last host preview edit seq handled (null: not read yet)
  let previewBusy = null; // one previewSync at a time
  let previewLast = null; // { seq, scene, canvas, layer } of the newest host preview edit, for the status snapshot
  let devicesSeen = null; // last host.status devices.seq seen (D329): a change reloads the layer list and device picker
  let devList = null; // { seq, list }: the newest host devices.list, for the mixer's same-device rows (withSameDevice)
  let devListBusy = null;

  const sec = (res) => {
    res.setHeader('Content-Security-Policy', CSP);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Cache-Control', 'no-store');
  };
  const text = (res, code, msg) => { sec(res); res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end(msg); };
  const json = (res, code, obj) => {
    sec(res);
    const b = JSON.stringify(obj);
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(b) });
    res.end(b);
  };

  function cookieSid(req) {
    const h = req.headers.cookie;
    if (typeof h !== 'string' || h.length > 512) return null;
    for (const part of h.split(';')) {
      const i = part.indexOf('=');
      if (i > 0 && part.slice(0, i).trim() === COOKIE) {
        const v = part.slice(i + 1).trim();
        return /^[0-9a-f]{64}$/.test(v) && sessions.has(v) ? v : null;
      }
    }
    return null;
  }

  function readBody(req, res) {
    return new Promise((resolve) => {
      const ct = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
      if (ct !== 'application/json') { text(res, 415, 'json-only'); return resolve(null); }
      const len = Number(req.headers['content-length']);
      if (!Number.isFinite(len) || len > limits.maxBodyBytes) { text(res, 413, 'too-large'); return resolve(null); }
      const chunks = []; let n = 0;
      req.on('data', (c) => {
        n += c.length;
        if (n > limits.maxBodyBytes) { text(res, 413, 'too-large'); req.destroy(); resolve(null); } else chunks.push(c);
      });
      req.on('end', () => {
        try { const v = JSON.parse(Buffer.concat(chunks).toString('utf8')); resolve(isPlain(v) ? v : (text(res, 400, 'bad-json'), null)); } catch { text(res, 400, 'bad-json'); resolve(null); }
      });
      req.on('error', () => resolve(null));
    });
  }

  // Clips (D283, D284): the launcher's <dataDir>/clips/status.json plus the user's settings. Names, counts and the
  // clips folder only.
  function clipStatus() {
    if (typeof opts.dataDir !== 'string') return null;
    const st = settingsNow();
    const base = { settings: st.clips, settingsSaved: st.exists, folder: clipsFolder(opts.dataDir, st), available: null, reason: null, fix: null, missing: null, state: 'idle', stateText: null, running: null, queued: 0, waitingForYou: 0, asks: [], last: null };
    try {
      const file = path.join(opts.dataDir, 'clips', 'status.json');
      const s = statCache(file, () => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } });
      if (!s || typeof s !== 'object') return base;
      const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : null);
      const l = s.last && typeof s.last === 'object' ? s.last : null;
      return { ...base, available: s.available === true, reason: str(s.reason, 200), fix: str(s.fix, 200), missing: ['root', 'python', 'script'].includes(s.missing) ? s.missing : null, state: str(s.state, 16) ?? 'idle', stateText: str(s.stateText, 160), // 2026-11-26: running | paused | waiting | queued | idle
        running: s.running ? { name: str(s.running.name, 120), kind: str(s.running.kind, 16) } : null,
        queued: Array.isArray(s.queued) ? s.queued.length : 0,
        // D442: unfinished jobs that wait for the user's choice (the studio's start notice)
        waitingForYou: Number.isInteger(s.waitingForYou) && s.waitingForYou > 0 ? Math.min(s.waitingForYou, 99) : 0,
        asks: (Array.isArray(s.asks) ? s.asks : []).slice(0, 5).map((a) => ({ id: str(a.id, 160), name: str(a.name, 120), kind: str(a.kind, 16), minutes: Number.isFinite(a.minutes) ? a.minutes : null })),
        posting: (() => {
          try {
            if (!flags || !flags.isOn('posting')) return null;
            const cached = statCache(path.join(opts.dataDir, 'posting', QUEUE_NAME), () => readQueueSummary(opts.dataDir, flags));
            return cached ? { ...cached, enabled: flags.isOn(AUTO_FLAG) } : null;
          } catch { return null; }
        })(),
        last: l ? { name: str(l.name, 120), kind: str(l.kind, 16), result: str(l.result, 16), reason: str(l.reason, 200), clips: Number(l.clips) || 0, out: str(l.out, 400), folder: str(l.folder, 400),
        // RS4: the reel styles the last clips used and what each layout could not take (plain words)
        ...(l.styles && typeof l.styles === 'object' ? { styles: { names: (Array.isArray(l.styles.names) ? l.styles.names : []).slice(0, 5).map((x) => str(x, 40)).filter(Boolean), notApplied: (Array.isArray(l.styles.notApplied) ? l.styles.notApplied : []).slice(0, 5).map((x) => str(x, 160)).filter(Boolean) } } : {}) } : null };
    } catch { return base; }
  }

  // Settings (D284): clip choices and folders. Refused while live (a change would load the GPU or move files mid-show).
  // Platform sign-in writes (D327). Every credential write is a studio write done on the user's click (D332); a live
  // output's own key is refused (checked now and again right before the write). A pasted key is held in a closure for
  // the call only and is never in a response.
  async function connectRoute(res, route, body) {
    const op = route.slice('/ui/api/connect/'.length);
    const only = (keys) => Object.keys(body).every((k) => keys.includes(k));
    const str = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max;
    let c;
    try { c = connect(); } catch (e) { return connectFail(res, e); }
    const label = (id) => c.outputs().find((o) => o.id === id)?.label ?? id;
    const ask = (summary, rec) => runAction({ kind: 'connect', summary, ...rec }, res); // the click is the decision (D332)
    // A 2K / 4K key row (D385) is live-checked as the stream output it belongs to (sinkId).
    const sinkOf = (id) => c.outputs().find((o) => o.id === id)?.sinkId ?? id;
    const notLive = async (id) => { try { return (await outputLive(sinkOf(id))) === 'idle' ? null : 'output-live'; } catch { return 'live-unknown'; } };
    try {
      if (op === 'paste') {
        if (!only(['output', 'key', 'server']) || !str(body.output, 32) || (body.key !== undefined && !str(body.key, 2048)) || (body.server !== undefined && !str(body.server, 512))) return json(res, 400, { error: 'bad-params' });
        const bad = c.checkPaste(body.output, { key: body.key, server: body.server });
        if (bad) return json(res, 400, { error: bad, message: CONNECT_PROBLEM_TEXT[bad] ?? 'Not valid.' });
        const busy = await notLive(body.output);
        if (busy) return connectFail(res, { code: busy });
        const values = { key: body.key, server: body.server };
        const what = [values.key !== undefined ? 'stream key' : null, values.server !== undefined ? 'server address' : null].filter(Boolean).join(' and ');
        return ask(`Store the ${what} for ${label(body.output)} in Windows Credential Manager (replaces what is stored)`, { op: 'paste', output: body.output, values: () => values });
      }
      if (op === 'sign-in') {
        if (!only(['output', 'platform']) || !str(body.output, 32) || !['youtube', 'twitch'].includes(body.platform)) return json(res, 400, { error: 'bad-params' });
        const o = c.outputs().find((x) => x.id === body.output);
        if (!o) return json(res, 404, { error: 'unknown-output' });
        if (o.signIn !== body.platform) return connectFail(res, { code: 'sign-in-not-offered' });
        const busy = await notLive(body.output);
        if (busy) return connectFail(res, { code: busy });
        const who = body.platform === 'youtube' ? 'Google (YouTube)' : 'Twitch';
        return ask(`Sign in with ${who} and store the stream key for ${o.label} in Windows Credential Manager (replaces the stored key). A browser opens for the sign-in.`, { op: 'sign-in', output: body.output, platform: body.platform });
      }
      if (op === 'disconnect') {
        if (!only(['output']) || !str(body.output, 32)) return json(res, 400, { error: 'bad-params' });
        if (!c.outputs().some((x) => x.id === body.output)) return json(res, 404, { error: 'unknown-output' });
        const busy = await notLive(body.output);
        if (busy) return connectFail(res, { code: busy });
        return ask(`Disconnect ${label(body.output)}: delete its stream key (and server address) from Windows Credential Manager, and the sign-in when no other output uses it. It cannot stream until connected again.`, { op: 'disconnect', output: body.output });
      }
      if (op === 'twitch-client') {
        if (!only(['clientId']) || !str(body.clientId, 64)) return json(res, 400, { error: 'bad-params' });
        if (!/^[a-z0-9]{20,64}$/.test(body.clientId.trim())) return connectFail(res, { code: 'bad-client-id' });
        const clientId = body.clientId.trim();
        return ask('Store the Twitch app client ID in Windows Credential Manager', { op: 'twitch-client', values: () => ({ clientId }) });
      }
      if (op === 'choose') {
        if (!only(['jobId', 'streamId']) || !str(body.jobId, 64) || !(body.streamId === null || str(body.streamId, 64))) return json(res, 400, { error: 'bad-params' });
        return json(res, 200, { job: await c.choose(body.jobId, body.streamId) });
      }
      if (op === 'cancel') {
        if (!only(['jobId']) || !str(body.jobId, 64)) return json(res, 400, { error: 'bad-params' });
        return json(res, 200, { job: c.cancelJob(body.jobId) });
      }
      if (op === 'check') {
        if (Object.keys(body).length) return json(res, 400, { error: 'bad-params' });
        return json(res, 200, { tokens: await c.checkTokens() });
      }
      return text(res, 404, 'not-found');
    } catch (e) { return connectFail(res, e); }
  }
  // A platform sign-in write (kind 'connect').
  async function connectConfirmed(res, p) {
    if (!connectOn()) return json(res, 404, { error: 'platform-connect-off' });
    const c = connect();
    try {
      if (p.op === 'paste') { const v = p.values(); return json(res, 200, { verdict: 'allow', result: await c.paste(p.output, { key: v.key, server: v.server }) }); }
      if (p.op === 'sign-in') return json(res, 200, { verdict: 'allow', job: await c.startSignIn(p.platform, p.output) });
      if (p.op === 'disconnect') return json(res, 200, { verdict: 'allow', result: await c.disconnect(p.output) });
      if (p.op === 'twitch-client') return json(res, 200, { verdict: 'allow', result: await c.setTwitchClientId(p.values().clientId) });
      return json(res, 400, { error: 'unknown-op' });
    } catch (e) { return connectFail(res, e); }
  }
  async function settingsRoute(res, body) {
    if (typeof opts.dataDir !== 'string') return json(res, 404, { error: 'no-data-dir' });
    if (live && !guideOnly(body) && !speedOnly(body)) return json(res, 409, { error: 'live', detail: 'Change settings after the stream.' }); // guide & clip speed never touch the live stream
    const problems = settingsProblems(body, { forbidden: [REPO_ROOT] });
    if (problems.length) return json(res, 400, { error: 'bad-settings', detail: problems.join('; ').slice(0, 400) });
    if (guideOnly(body) || speedOnly(body)) { try { const settings = writeSettings(opts.dataDir, body); if (lastSnapshot && body.clips?.speed) lastSnapshot.clipSpeed = settings.clips.speed ?? 'balanced'; return json(res, 200, { settings }); } catch (e) { return json(res, 500, { error: 'not-saved', detail: String(e.message).slice(0, 200) }); } } // guide & clip speed: no task, no toast
    const t = tasks.start({ title: 'Saving your settings', kind: 'settings' });
    let settings;
    try { settings = writeSettings(opts.dataDir, body); t.done(); } catch (e) { t.fail('Could not save'); return json(res, 500, { error: 'not-saved', detail: String(e.message).slice(0, 200) }); }
    // D413: the clean gameplay switch reaches the host at once (applied now when nothing records, else at the next
    // start). Best effort: a host that is not there or refuses only logs; the setting is saved and goes with the next
    // host start (host config).
    if (typeof body.clips?.cleanGameplay === 'boolean') {
      try { await host.call('outputs.clean', { on: body.clips.cleanGameplay }); } catch (e) { log(`[studio-ui] clean gameplay switch not sent to the host: ${String(e?.message ?? e).slice(0, 160)}`); }
    }
    // D488 b: pause the clean gameplay recording while streaming (sent on its own: a host without it refuses only this)
    if (typeof body.clips?.cleanGameplayPauseLive === 'boolean') {
      try { await host.call('outputs.clean', { pauseWhileLive: body.clips.cleanGameplayPauseLive }); } catch (e) { log(`[studio-ui] clean gameplay pause switch not sent to the host: ${String(e?.message ?? e).slice(0, 160)}`); }
    }
    return json(res, 200, { settings });
  }
  // Tips and tours (D294 proposed): data/guide/tour.json and hints.json, plain text for the studio window. A missing or
  // broken file gives an empty list: the window then shows no tips, and nothing else changes. LU2: a file that breaks
  // while the app runs keeps its last good version.
  function guideData() {
    const read = (n) => { try { return guideSrc[n].get(); } catch { return []; } };
    return { tours: read('tour.json'), hints: read('hints.json') };
  }
  // The answer to "make clips from it?": the launcher picks it up (record-clips.mjs).
  function clipAnswer(res, body) {
    if (typeof opts.dataDir !== 'string') return json(res, 404, { error: 'no-data-dir' });
    const keys = ['id', 'make', 'remember', 'look'];
    if (typeof body.id !== 'string' || body.id.length > 160 || typeof body.make !== 'boolean' || (body.remember !== undefined && typeof body.remember !== 'boolean') || Object.keys(body).some((k) => !keys.includes(k))) return json(res, 400, { error: 'bad-params' });
    // FX (D411): the clip look for this recording only ({ music?, transitions?, name? }: an option id or off; nothing is saved)
    if (body.look !== undefined && lookOverrideProblems(body.look).length) return json(res, 400, { error: 'bad-params', problems: lookOverrideProblems(body.look) });
    const dir = path.join(opts.dataDir, 'clips');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'answer.json.tmp'), JSON.stringify({ id: body.id, make: body.make, remember: body.remember === true, ...(body.look !== undefined ? { look: body.look } : {}) }));
    renameSync(path.join(dir, 'answer.json.tmp'), path.join(dir, 'answer.json'));
    return json(res, 200, { ok: true });
  }

  // Closing lock (tray exits, D311 proposed; Codex review round 2). The studio quits only with a granted lock, and
  // quitting makes the launcher stop the host, so the grant and every stream/recording start are serialized here (the
  // one writer of starts to the host; the go-live authority is revoked too, so no stream recovery starts meanwhile):
  //   - quitBegin sets the lock FIRST (synchronously), so every start that arrives after it is refused (409 closing);
  //   - a start already under way (or one that ended in the last RECENT_START_MS, the host may still report it idle)
  //     refuses the grant;
  //   - then a fresh host.status: a stream or recording running, or a status that cannot be read, refuses (fail closed);
  //   - a refused or cancelled quit releases the lock;
  //   - a granted lock never expires (round 3): only a cancel with its token, or the end of this process, releases
  //     it. A studio that hangs holding it leaves every start refused ("Ujwalam is closing"): fail safe, never a quit
  //     that ends a stream. The lock exists before its grant only while quitBegin itself runs, and each of its waits
  //     is bounded (QUIT_WAIT_MS: no answer = refused and released), so nothing can expire or clear it meanwhile;
  //   - the studio exits only after quitCommit confirms, at that moment, that its token is still the held, granted lock.
  const RECENT_START_MS = 5000; const QUIT_WAIT_MS = Number.isFinite(limits.quitWaitMs) && limits.quitWaitMs > 0 ? limits.quitWaitMs : 10_000; // limits.quitWaitMs: tests
  let closing = null; let streamStartsInFlight = 0; let startsInFlight = 0; let lastStartAt = -Infinity;
  let stopEpoch = 0; // goes up before a confirmed Stop / End all reaches the host (D327 OS3 output starts check it)
  const isClosing = () => !!closing;
  // Record while live (LC2, D334 proposed; record-live.mjs): the recording starts with an accepted stream start and
  // stops when the stream ends, when Settings > Clips "Record while live" is on (default). Needs the data folder.
  const recordLive = createRecordLive({
    call: (m, p) => host.call(m, p), epoch: () => stopEpoch, closing: () => !!closing, tasks, log, now,
    enabled: () => typeof opts.dataDir === 'string' && settingsNow().clips.recordLive === true,
  });
  const CLOSING_REFUSAL = { error: 'closing', detail: 'Ujwalam is closing' };
  const bounded = (p) => Promise.race([Promise.resolve(p), new Promise((_, rej) => { const t = setTimeout(() => rej(new Error('timeout')), QUIT_WAIT_MS); t.unref?.(); })]);
  async function quitBegin(res) {
    if (isClosing()) return json(res, 200, { granted: false, reason: 'already-closing' });
    const token = randomBytes(16).toString('hex');
    const lock = { token, granted: false };
    closing = lock;
    const refuse = (reason) => { if (closing === lock) closing = null; return json(res, 200, { granted: false, reason }); };
    if (startsInFlight > 0 || now() - lastStartAt < RECENT_START_MS) return refuse('starting');
    let hs = null;
    try { hs = await bounded(host.call('host.status', {})); } catch { hs = null; }
    if (closing !== lock) return json(res, 200, { granted: false, reason: 'cancelled' });
    if (!hs || typeof hs.live !== 'boolean' || typeof hs.recording !== 'boolean') return refuse('unreadable');
    if (hs.live) return refuse('live');
    if (hs.recording) return refuse('recording');
    if (startsInFlight > 0) return refuse('starting'); // cannot happen (starts are refused while closing): fail closed anyway
    if (authority) {
      let revoked = false;
      try { revoked = (await bounded(authority.revoke('closing'))) !== false; } catch { revoked = false; }
      if (closing !== lock) return json(res, 200, { granted: false, reason: 'cancelled' });
      if (!revoked) return refuse('unreadable'); // the launcher did not confirm: no grant (the revoke itself fails closed)
    }
    lock.granted = true;
    return json(res, 200, { granted: true, token });
  }
  function quitCancel(res, body) {
    if (typeof body.token !== 'string' || Object.keys(body).some((k) => k !== 'token')) return json(res, 400, { error: 'bad-params' });
    if (closing?.token === body.token) closing = null;
    return json(res, 200, { ok: true });
  }
  // Right before it exits, the studio checks that its grant still stands (synchronous: no start can slip in between).
  function quitCommit(res, body) {
    if (typeof body.token !== 'string' || Object.keys(body).some((k) => k !== 'token')) return json(res, 400, { error: 'bad-params' });
    if (!closing || !closing.granted || closing.token !== body.token) return json(res, 409, { error: 'stale-quit', detail: 'This quit is no longer granted' });
    return json(res, 200, { ok: true });
  }
  // Stop the background tasks only (the tray's Stop all while live or recording): the launcher reads the request
  // (<dataDir>/clips/stop-tasks.json) and ends the clip job's whole tree and any upload; the studio and host stay.
  function stopTasks(res) {
    if (typeof opts.dataDir !== 'string') return json(res, 404, { error: 'no-data-dir' });
    const dir = path.join(opts.dataDir, 'clips');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'stop-tasks.json.tmp'), JSON.stringify({ atMs: now() }));
    renameSync(path.join(dir, 'stop-tasks.json.tmp'), path.join(dir, STOP_TASKS_FILE));
    return json(res, 200, { ok: true });
  }
  // D442/D502: one task's control from the task manager: { id, op: stop | pause | resume | next | front, nextStart? (op next:
  // run | ask | notify) }. Only a control the task offers (its controls list) is accepted; pause also needs pausable
  // (else 409 not-pausable with the task's plain reason). The launcher applies it on its next status tick
  // (<dataDir>/clips/control/<id>.json, atomic). 202: asked; the task list shows the result.
  function taskControl(res, body) {
    if (typeof opts.dataDir !== 'string') return json(res, 404, { error: 'no-data-dir' });
    if (!body || typeof body !== 'object' || Object.keys(body).some((k) => !['id', 'op', 'nextStart'].includes(k))) return json(res, 400, { error: 'bad-params' });
    if (typeof body.id !== 'string' || !/^[A-Za-z0-9._-]{1,80}$/.test(body.id)) return json(res, 400, { error: 'bad-id' });
    if (!TASK_CONTROLS.includes(body.op)) return json(res, 400, { error: 'bad-op' });
    if (body.op === 'next' ? !NEXT_START.includes(body.nextStart) : body.nextStart !== undefined) return json(res, 400, { error: 'bad-next-start' });
    const t = tasks.list().find((x) => x.id === body.id);
    // Codex round 3: only a job the launcher has running or queued now (a row left from a gone job is not controllable)
    if (!t || !currentClipTaskIds(opts.dataDir).has(body.id)) return json(res, 404, { error: 'no-task' });
    if (body.op === 'pause' && !t.pausable) return json(res, 409, { error: 'not-pausable', reason: t.pauseReason ?? 'This task cannot be paused' });
    if (!t.controls?.includes(body.op)) return json(res, 409, { error: 'not-offered', reason: `This task cannot ${body.op === 'next' ? 'change its next start' : body.op === 'front' ? 'move to the front' : body.op} now` });
    writeTaskControl(opts.dataDir, body.id, { op: body.op, ...(body.op === 'next' ? { nextStart: body.nextStart } : {}), atMs: now() });
    return json(res, 202, { ok: true, id: body.id, op: body.op });
  }

  // 2026-11-27 Make clips again (clips-again.mjs). The recordings folder is the one the launcher passed (--recordings), else Settings.
  const recordingsDir = () => (typeof opts.recordingsFolder === 'function' ? opts.recordingsFolder() : opts.recordingsFolder) ?? readSettings(opts.dataDir).folders.recordings ?? null;
  function clipsAgain(res, body) { // { id }: a stopped or failed clip task offering it
    if (typeof opts.dataDir !== 'string') return json(res, 404, { error: 'no-data-dir' });
    if (!body || typeof body !== 'object' || Object.keys(body).some((k) => k !== 'id') || typeof body.id !== 'string' || !/^[A-Za-z0-9._-]{1,80}$/.test(body.id)) return json(res, 400, { error: 'bad-params' });
    const t = tasks.list().find((x) => x.id === body.id);
    if (!t) return json(res, 404, { error: 'no-task' });
    if (!t.again) return json(res, 409, { error: 'not-offered', reason: 'This task cannot be made again' });
    if (!writeMakeRequest(opts.dataDir, { op: 'again', id: body.id, atMs: now() })) return json(res, 500, { error: 'not-saved' });
    return json(res, 202, { ok: true, id: body.id });
  }
  function clipsMake(res, body) { // { name }: a recording listed by GET ui/api/clips/recordings
    if (typeof opts.dataDir !== 'string') return json(res, 404, { error: 'no-data-dir' });
    if (!body || typeof body !== 'object' || Object.keys(body).some((k) => k !== 'name') || typeof body.name !== 'string' || body.name.length > 120) return json(res, 400, { error: 'bad-params' });
    if (!listRecordings({ folder: recordingsDir(), dataDir: opts.dataDir, limit: 200 }).some((r) => r.name === body.name)) return json(res, 404, { error: 'no-recording' });
    if (!writeMakeRequest(opts.dataDir, { op: 'recording', name: body.name, atMs: now() })) return json(res, 400, { error: 'bad-params' });
    return json(res, 202, { ok: true, name: body.name });
  }
  // D531 Settings > Storage "Recordings kept past 3 days": the launcher's <dataDir>/clips/recordings-report.json (file
  // names and plain reasons, no paths), Try again (a make request, op retry) and Delete now (deleted here, on the click).
  const reportBody = (body) => body && typeof body === 'object' && Object.keys(body).every((k) => k === 'name') && typeof body.name === 'string' && body.name.length > 0 && body.name.length <= 120 && !/[\\/:*?"<>|\x00-\x1f]/.test(body.name);
  const reportLine = (name) => (readRecordingsReport(opts.dataDir)?.lines ?? []).find((l) => typeof l?.name === 'string' && l.name.toLowerCase() === name.toLowerCase()) ?? null;
  function recordingsReport(res) {
    if (typeof opts.dataDir !== 'string') return json(res, 404, { error: 'no-data-dir' });
    const r = readRecordingsReport(opts.dataDir);
    if (!r) return json(res, 200, { at: null, deadlineDays: 3, olderThan3Days: { count: 0, gb: 0 }, overdue: { count: 0, gb: 0 }, waiting: { count: 0, gb: 0 }, lines: [] });
    const { $comment: _c, ...body } = r;
    return json(res, 200, body);
  }
  function recordingsRetry(res, body) {
    if (typeof opts.dataDir !== 'string') return json(res, 404, { error: 'no-data-dir' });
    if (!reportBody(body)) return json(res, 400, { error: 'bad-params' });
    const line = reportLine(body.name);
    if (!line || !line.buttons?.includes('try-again')) return json(res, 404, { error: 'not-in-report' });
    if (!writeMakeRequest(opts.dataDir, { op: 'retry', name: line.name, atMs: now() })) return json(res, 500, { error: 'not-saved' });
    return json(res, 202, { ok: true, name: line.name });
  }
  const clipStateNow = () => { const f = path.join(opts.dataDir, 'clips', 'status.json'); if (!existsSync(f)) return { running: null, queued: [], asks: [] }; try { const s = JSON.parse(readFileSync(f, 'utf8')); return { running: s.running ?? null, queued: Array.isArray(s.queued) ? s.queued : [], asks: Array.isArray(s.asks) ? s.asks : [] }; } catch { return null; } };
  async function recordingsDelete(res, body) {
    if (typeof opts.dataDir !== 'string') return json(res, 404, { error: 'no-data-dir' });
    if (!reportBody(body)) return json(res, 400, { error: 'bad-params' });
    if (!reportLine(body.name)) return json(res, 404, { error: 'not-in-report' });
    let status = null; try { status = await host.call('outputs.status', {}); } catch { status = null; }
    const state = clipStateNow();
    if (!state) return json(res, 409, { error: 'clip-state-unknown', reason: 'The clip queue could not be read; nothing deleted' });
    try {
      const r = await deleteRecordingNow({ dataDir: opts.dataDir, folder: recordingsDir(), name: body.name, status, state, nowMs: now(),
        recheck: () => ({ status: live === true ? { sinks: [{ kind: 'stream', state: 'active' }] } : status, state: clipStateNow() }) });
      if (r.refused) {
        const reason = { 'live-or-recording': 'Not while live or recording', 'state-unknown': 'The studio state is unknown; nothing deleted', 'job-running': 'A clip job is using it now', 'no-recording': 'That recording is gone already', 'no-recordings-folder': 'The recordings folder is not found' }[r.refused] ?? r.refused;
        return json(res, 409, { error: r.refused, reason });
      }
      log(`storage: recording ${body.name} deleted by you (${r.deleted.length} file(s), ${Math.round(r.freedBytes / 1048576)} MB)${r.kept.length ? `; ${r.kept.length} kept (${r.kept.map((k) => k.reason).join(', ')})` : ''}`);
      return json(res, r.ok ? 200 : 207, { ok: r.ok, deleted: r.deleted.length, kept: r.kept.map((k) => ({ name: path.basename(k.file), reason: k.reason })), freedGb: Math.round(r.freedBytes / 1024 ** 3 * 100) / 100 });
    } catch { return json(res, 500, { error: 'delete-failed' }); }
  }

  // ---- status snapshot (text-free: counts, flags and numbers only; never chat text) ----
  // outputs: the status tick's shared outputs.status read (idle load, 2026-11-18); without it a fresh one is read.
  async function snapshot(outputs = () => host.call('outputs.status', {})) {
    const h = host.describe();
    let hs = null; let cs = null;
    try { hs = await host.call('host.status', {}); } catch { hs = null; }
    try { cs = core.describe().available ? await core.call('core.status', {}) : null; } catch { cs = null; }
    if (hs && typeof hs.live === 'boolean') live = hs.live;
    // D486 review L-a: a Twitch speed test reaches no viewer, so it starts no viewer-feedback collection
    if (hs) feedbackCollect.observe(hs.live && !streamPresets.speedTestRunning());
    if (hs) await syncPreviewEdits(hs);
    if (hs) await transitionSync(hs);
    if (hs) await camPop.sync(hs); // D487
    if (hs) void autoScenes.sync(hs); // D511: never holds the snapshot (one sync at a time inside)
    if (hs) void autoTheme.sync(hs); // D523 theme packs TP4 (one at a time inside)
    const dev = hs ? devicesInfo(hs) : null;
    if (dev) devicesSync(dev);
    // The on-air bar's timers and bitrate (D355 Q2), read only while something runs.
    let onAir = null;
    if (hs && (hs.live === true || hs.recording === true)) {
      try { onAir = onAirSummary(await outputs()); } catch { onAir = null; }
    }
    // D526: live -> the streaming platforms (an unreadable outputs answer writes nothing, so the file goes stale and the
    // lucky draw pauses); not live -> none; host unreachable -> nothing written
    if (hs) livePlatformsWriter.observe(hs.live === true ? (onAir ? platformsOf(onAir) : null) : []);
    const pick = (o, ks) => Object.fromEntries(ks.filter((k) => o && Object.hasOwn(o, k)).map((k) => [k, o[k]]));
    const snap = {
      at: now(),
      host: { kind: h.kind, available: hs !== null, blockedOnHost: h.kind === 'fake',
        ...(hs ? pick(hs, ['live', 'recording', 'droppedFrames', 'totalFrames', 'fps', 'cpuPct', 'gpuPct', 'outputsReady', 'previewEditing', 'previewSnap', 'previewSelection', 'uptimeMs', 'streamMs', 'recordMs']) : {}),
        ...(hs && hs.audioHealth ? { audioHealth: audioReadiness(hs.audioHealth) } : {}),
        ...(previewLast ? { previewEdit: previewLast } : {}),
        ...(dev ? { devices: { seq: dev.seq, waiting: dev.waiting, connectable: deviceRoutes.connectable() } } : {}),
        ...(onAir ? { onAir } : {}),
        effectEditing: !!flags && flags.isOn('effect-editor') },
      clips: clipStatus(),
      clipSpeed: typeof opts.dataDir === 'string' ? (settingsNow().clips.speed ?? 'balanced') : 'balanced',
      recovery: typeof opts.dataDir === 'string' ? statCache(recoveryStatusFile(opts.dataDir), () => readRecoveryStatus(opts.dataDir, liveSession)) : null,
      updates: updatesState(),
      tasks: tasks.list(),
      core: { available: cs !== null, ...(cs ? { liveState: typeof cs.live?.liveState === 'string' ? cs.live.liveState : null, panic: cs.live?.panic === true } : {}) },
      autoScenes: autoScenes.view(), // D511: state, pause and the Ending scene's stop time (ids and numbers only)
      theme: autoTheme.brief(), // D523: the stream theme now, Keep this theme, automatic on (ids only)
    };
    if (testKitOn()) snap.alerts = liveAlerts(snap, { kit: testKit(), liveSinceMs: feedbackCollect.liveSince(), nowMs: now(), feedback: feedbackCollect.last() });
    return snap;
  }
  // Host preview mouse edits (D230). Called with each host.status: (1) the host's editing switch follows flag
  // preview-edit (a restarted host starts off and is switched on again here), and its snapping follows settings.json
  // ui.snap (D335); (2) when previewEditSeq moved, the new
  // edits are read with preview.edits and recorded into the project file through the same projectSync.record as an
  // inspector layers.setPlacement (they already went through the host's layer_set_placement). The first read only
  // notes the current seq: edits from before this server started are not replayed over newer saves. A host restart
  // (seq went down) reads from 0. Pages and the Qt shell see the newest edit in the status snapshot (previewEdit) and
  // as an SSE 'layers' event, and reload the layer list. Failures are ignored here and retried on the next poll.
  // The project's transitions, re-read when the project file changes (mtime). opts.transitions = { h, v } is a test seam.
  let projTr = { mtimeMs: -1, value: {} };
  function projectTransitions() {
    if (opts.transitions) return opts.transitions;
    const file = projectSync?.status?.().file;
    if (typeof file !== 'string') return {};
    try {
      const m = statSync(file).mtimeMs;
      if (m !== projTr.mtimeMs) {
        const doc = JSON.parse(readFileSync(file, 'utf8'));
        const value = {};
        for (const c of Array.isArray(doc?.canvases) ? doc.canvases : []) if (isPlain(c?.transition) && (c.id === 'h' || c.id === 'v')) value[c.id] = c.transition;
        // 2026-11-28: a scene's own transition (a realism scene gets its look's), used when switching to that scene
        const scenes = {};
        for (const sc of Array.isArray(doc?.scenes) ? doc.scenes : []) if (isPlain(sc?.transition) && typeof sc.id === 'string') scenes[sc.id] = sc.transition;
        Object.defineProperty(value, 'scenes', { value: scenes, enumerable: false });
        projTr = { mtimeMs: m, value };
      }
    } catch { /* unreadable: keep the last value */ }
    return projTr.value;
  }
  // Keeps host.status.transitions equal to what flag + project want; a mismatch is set again on the next poll.
  // A stinger the host refused (file missing, module absent) is not asked for again until the project changes it; the
  // canvas cuts meanwhile (D242).
  // MV1 review: the refusals of each canvas are kept per type (a refused Move and a refused canvas transition no longer
  // overwrite each other, which made every poll ask for both again).
  const trRefused = {};
  const trKey = (t) => JSON.stringify([t.type, t.durationMs, t.file ?? null, t.pointMs ?? null, t.audio ?? null, t.easing ?? null,
    ...TR_OWN_KEYS.map((k) => t[k] ?? null), ...MOVE_FIELDS.map((k) => t[k] ?? null)]);
  const refused = (hid, t) => trRefused[hid]?.[t.type] === trKey(t);
  const refuse = (hid, t) => { (trRefused[hid] ??= {})[t.type] = trKey(t); };
  // target (optional): { <canvas id lower case>: scene id } about to be activated (scenes.activate goes through here first,
  // so the switch runs with that scene's own transition). Otherwise each canvas's active scene from host.status counts.
  let trLooksWarned = false;
  async function transitionSync(hs, target = null) {
    if (!isPlain(hs.transitions)) return; // older host or fake: nothing to sync
    const on = !!flags && flags.isOn(TRANSITIONS_FLAG);
    const want = on ? projectTransitions() : {};
    const sceneTr = on && isPlain(want.scenes) ? want.scenes : {};
    const activeOf = (hid) => {
      const k = hid.toLowerCase();
      if (target && Object.hasOwn(target, k)) return target[k];
      const cv = Array.isArray(hs.canvases) ? hs.canvases.find((x) => typeof x?.id === 'string' && x.id.toLowerCase() === k) : null;
      return typeof cv?.active === 'string' ? cv.active : null;
    };
    // D327 TR1 (flag stream-settings): easing curves and "Mirror main canvas transitions" for the portrait canvas.
    const tr1 = !!flags && flags.isOn(STREAM_SETTINGS_FLAG);
    // MV1 (D515): Move layers between scenes (flag move-layers, Settings > Scenes): while the host runs the Move plugin,
    // Move replaces each canvas's transition (a scene's own transition still wins). Not running, or the host refused it:
    // the canvas's transition, as before.
    const mv = await moveLayers.want();
    for (const [hid, cur] of Object.entries(hs.transitions)) {
      let own = want[hid.toLowerCase()];
      if (tr1 && hid.toLowerCase() === 'v' && own?.mirror === true) own = want.h;
      // D523 TP3 clips (flag theme-pack-clips): the live theme pack's stinger replaces the canvas's transition and Move
      // while that pack is on air; the random mix and a scene's own transition still win. None ready: as before.
      let pk = null;
      if (on && packStinger) { try { pk = packStinger.want(hid.toLowerCase()); } catch { pk = null; } }
      const sid = activeOf(hid);
      // D517 L1: "Random from the ones ticked" (Settings > Transition looks): the pick plays instead of the canvas's own
      // and Move's (the user chose the mix). A pick the engine refuses plays a 500 ms fade at once and is left out of the
      // mix; it never enters the refused list of the project's own transitions. A failing pick: the project's own plays.
      let rnd = null;
      if (on && trLooks) {
        try { rnd = trLooks.want(hid.toLowerCase(), sid, !!target && Object.hasOwn(target, hid.toLowerCase())); }
        catch (e) { if (!trLooksWarned) { trLooksWarned = true; log(`[studio] transition looks: the random pick failed, the canvas's own transition plays: ${e?.message ?? e}`); } }
      }
      // the order (transition-pick.mjs): own < Move < pack stinger < random pick < the scene's own transition
      const t = pickTransition({ own, move: mv && !refused(hid, mv) ? mv : null, pack: pk && !refused(hid, pk) ? pk : null, random: rnd,
        scene: sid && Object.hasOwn(sceneTr, sid) ? sceneTr[sid] : undefined });
      const fromRnd = !!rnd && t === rnd;
      let p = { type: 'cut', durationMs: 0 };
      if (t?.type === 'fade' && Number.isInteger(t.durationMs)) {
        p = { type: 'fade', durationMs: Math.min(10000, Math.max(0, t.durationMs)) };
        if (tr1 && typeof t.easing === 'string' && t.easing !== 'linear' && !refused(hid, { ...p, easing: t.easing })) p.easing = t.easing;
      }
      else if (t?.type === 'stinger' && isPlain(t.file) && typeof t.file.base === 'string' && typeof t.file.rel === 'string' && Number.isInteger(t.pointMs)) {
        p = { type: 'stinger', durationMs: 0, file: { base: t.file.base, rel: t.file.rel }, pointMs: Math.min(10000, Math.max(0, t.pointMs)), audio: t.audio !== false };
      }
      // 2026-11-28 shader styles: durationMs, easing (any curve, no flag needed), motionSwipe direction
      else if (SHADER_TRANSITIONS.includes(t?.type) && Number.isInteger(t.durationMs)) {
        p = { type: t.type, durationMs: Math.min(10000, Math.max(0, t.durationMs)) };
        if (typeof t.easing === 'string' && t.easing !== 'linear') p.easing = t.easing;
        for (const k of ownFields(t.type)) if (t[k] !== undefined) p[k] = t[k];
      }
      // D391: slide, swipe, wipe, fadeColor pass through with their own fields (the project validator checked them;
      // the host checks them again and refuses a wipe image it does not ship). Host defaults fill absent fields.
      else if (trOwn(t?.type) && Number.isInteger(t.durationMs)) {
        p = { type: t.type, durationMs: Math.min(10000, Math.max(0, t.durationMs)) };
        for (const k of trOwn(t.type)) if (t[k] !== undefined) p[k] = t[k];
      }
      // D512: Move plugin (the host runs a fade when the plugin is missing); MV1: Move layers between scenes adds its settings
      else if (t?.type === 'move' && Number.isInteger(t.durationMs)) {
        p = { type: 'move', durationMs: Math.min(10000, Math.max(0, t.durationMs)) };
        if (t === mv) for (const k of MOVE_FIELDS) if (t[k] !== undefined) p[k] = t[k];
      }
      const ownKind = p.type === 'stinger' || p.type === 'move' || !!trOwn(p.type) || SHADER_TRANSITIONS.includes(p.type);
      if (ownKind && !fromRnd && refused(hid, p)) p = { type: 'cut', durationMs: 0 };
      const same = cur?.type === p.type && cur?.durationMs === p.durationMs && (cur?.easing ?? 'linear') === (p.easing ?? 'linear')
        && (p.type !== 'stinger' || (cur?.file === `${p.file.base}:${p.file.rel}` && cur?.pointMs === p.pointMs && (cur?.audio ?? true) === p.audio))
        && (!trOwn(p.type) || trOwn(p.type).every((k) => p[k] === undefined || trSame(cur?.[k], p[k])))
        && (p.type !== 'move' || MOVE_FIELDS.every((k) => (cur?.[k] ?? null) === (p[k] ?? null)));
      // MV1 review: Move layers between scenes that the host runs as a fade (the plugin made no transition) counts as
      // refused: the canvas's own transition runs instead, and Settings > Scenes says why.
      const moveFaded = (x) => t === mv && x?.type === 'move' && x?.fallback === true;
      if (same && moveFaded(cur)) { refuse(hid, p); moveLayers.noteFallback(cur.why); continue; }
      if (same) continue;
      // A refused stinger, D391 type or easing (older host, unknown curve or wipe) is not asked for again until the
      // project changes it; the canvas cuts meanwhile.
      try {
        const r = await host.call('transitions.set', { canvas: hid, ...p });
        if (moveFaded(r?.[hid])) { refuse(hid, p); moveLayers.noteFallback(r[hid].why); }
      } catch {
        if (!fromRnd) { if (ownKind || p.easing) refuse(hid, p); continue; }
        trLooks.refused(hid.toLowerCase()); // the next poll sets the new pick
        try { await host.call('transitions.set', { canvas: hid, type: 'fade', durationMs: 500 }); } catch { /* the next poll tries again */ }
      }
    }
  }
  // Device hot-plug (D329). The host has no push channel: its device watcher bumps host.status devices.seq after each
  // plug or unplug pass. Here a moved seq becomes SSE 'devices' {seq} and 'layers' {source: 'devices'}, so the pages
  // and the Qt shell reload the layer list (a capture layer's "waiting" state) and the add-layer device picker. The
  // first read only notes the seq. devicesInfo keeps the numbers and the per-device connected flags only.
  function devicesInfo(hs) {
    const d = hs.devices;
    if (!isPlain(d) || !Number.isSafeInteger(d.seq) || d.seq < 0) return null;
    const connected = isPlain(d.connected) ? Object.fromEntries(Object.entries(d.connected).filter(([, v]) => typeof v === 'boolean')) : {};
    return { seq: d.seq, waiting: Array.isArray(d.waiting) ? d.waiting.length : 0, connected, listed: d.listed === true };
  }
  function devicesSync(dev) {
    // Placeholder layers whose device is listed now (A1, 2026-11-18): recomputed at the first read and on every move.
    if (devicesSeen === null) { devicesSeen = dev.seq; if (dev.listed) { deviceRoutes.refresh(); refreshDevList(); } return; }
    if (dev.seq === devicesSeen) return;
    devicesSeen = dev.seq; // a restarted host (lower seq) is a change too
    if (dev.listed) { deviceRoutes.refresh(); refreshDevList(); }
    broadcast('devices', { seq: dev.seq, waiting: dev.waiting });
    broadcast('layers', { source: 'devices' });
  }
  async function previewSync(hs) {
    if (host.describe().kind !== 'host') return;
    if (previewBusy) return previewBusy;
    previewBusy = (async () => {
      try {
        // Off while live (live-lock, D233; the host also refuses a press while a stream output is live).
        const want = !!flags && flags.isOn(PREVIEW_EDIT_FLAG) && hs.live !== true;
        if (typeof hs.previewEditing === 'boolean' && hs.previewEditing !== want) {
          try { await host.call('preview.setEditing', { enabled: want }); } catch { /* next poll */ }
        }
        // D335 F10: snapping follows settings.json ui.snap (off unless the user turned it on in Settings).
        if (typeof hs.previewSnap === 'boolean') {
          const snapWant = typeof opts.dataDir === 'string' && settingsNow().ui?.snap === true;
          if (hs.previewSnap !== snapWant) {
            try { await host.call('preview.setSnap', { enabled: snapWant }); } catch { /* older host or busy: next poll */ }
          }
        }
        const seq = hs.previewEditSeq;
        if (!Number.isSafeInteger(seq) || seq < 0) return;
        if (previewSeen === null) { previewSeen = seq; return; }
        if (seq < previewSeen) previewSeen = 0;
        if (seq === previewSeen) return;
        const r = await host.call('preview.edits', { since: previewSeen });
        const edits = Array.isArray(r?.edits) ? r.edits : [];
        let layerCount = 0;
        let elCount = 0;
        const elCanvases = new Set();
        for (const e of edits) {
          if (e?.kind === 'element') {
            if (typeof e.elementId !== 'string' || typeof e.canvas !== 'string' || !isPlain(e.placement) || !elementsRoutes) continue;
            const resEl = await elementsRoutes.applyPreviewPlacement(e.elementId, e.canvas, e.placement);
            if (!resEl?.ok) continue;
            history.record({
              method: 'elements.setPlacement',
              elementId: e.elementId,
              elementName: resEl.element.name || resEl.element.id,
              canvas: resEl.canvas,
              before: { placements: { [resEl.canvas]: resEl.beforePlacement } },
              after: { placements: { [resEl.canvas]: resEl.afterPlacement } },
            });
            elCanvases.add(resEl.canvas);
            previewLast = { seq: e.seq, kind: 'element', elementId: e.elementId, canvas: resEl.canvas.toLowerCase() };
            elCount += 1;
            continue;
          }
          if (!e || typeof e.scene !== 'string' || typeof e.layer !== 'string' || typeof e.canvas !== 'string' || !isPlain(e.placement)) continue;
          const params = { scene: e.scene, canvas: e.canvas.toLowerCase(), layer: e.layer, placement: e.placement };
          if (projectSync) projectSync.record('layers.setPlacement', params);
          if (isPlain(e.before)) {
            const prev = pickKeys(e.before, Object.keys(e.placement));
            if (isPlain(e.placement.crop) && !isPlain(prev.crop)) prev.crop = { left: 0, top: 0, right: 0, bottom: 0 };
            remember('layers.setPlacement', params, { placement: prev });
          }
          previewLast = { seq: e.seq, scene: e.scene, canvas: params.canvas, layer: e.layer };
          layerCount += 1;
        }
        if (elCount > 0) {
          for (const cv of elCanvases) await elementsRoutes.syncPreviewBoxes(cv);
          broadcast('edits', history.state());
          broadcast('elements', { source: 'preview', edit: previewLast });
        }
        if (layerCount > 0) broadcast('layers', { source: 'preview', edit: previewLast });
        previewSeen = Number.isSafeInteger(r?.seq) ? r.seq : seq;
      } catch { /* host busy or gone: next poll */ }
    })().finally(() => { previewBusy = null; }); // after the assignment, even when the body never awaited
    return previewBusy;
  }

  // Ensures any committed host preview drag/resize is flushed into history before Undo/Redo/GET edits runs.
  async function syncPreviewEdits(hs = null) {
    if (host.describe().kind !== 'host') return;
    let waited = false;
    while (previewBusy) { waited = true; await previewBusy; }
    let status = waited ? null : hs;
    if (!status) {
      try { status = await host.call('host.status', {}); } catch { return; }
    }
    await previewSync(status);
  }

  function broadcast(event, data) {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const c of sseClients) { if (!c.write(frame)) { /* slow client: dropped by the stall timer below */ } }
  }
  // Idle load (2026-11-18): one outputs.status per tick, shared by the on-air bar, record while live and Instagram
  // (it was up to three). Off air, with no event-stream page open and no recording owned, every second interval is
  // skipped: the Qt shell polls /ui/api/status every 2 s, so it still gets a fresh snapshot each time.
  let lastTickAt = -Infinity;
  async function tick() {
    const idle = sseClients.size === 0 && live !== true && lastSnapshot?.host?.recording !== true && !recordLive.owner();
    const t = performance.now(); // not opts.now: a test clock may stand still
    if (idle && t - lastTickAt < limits.statusPollMs * 1.5) return;
    lastTickAt = t;
    // Record while live (LC2): a recording started with the stream stops once no stream sink runs any more.
    // The owner is taken before the status is read, so an older status never judges a newer recording (Codex review).
    const owner = recordLive.owner();
    let outs = null;
    const outputs = () => (outs ??= host.call('outputs.status', {}));
    try { lastSnapshot = await snapshot(outputs); broadcast('status', lastSnapshot); } catch { /* keep polling */ }
    if (owner) { try { await recordLive.observe(await outputs(), owner); } catch { /* next poll */ } }
    // IG1 (D351): the Instagram key counts as used once the broadcast it started has ended (ids, states, start counts).
    try { await instagramReconcile(outputs); } catch { /* next poll */ }
  }
  let igWatcher = null;

  // Host call with a retry on CONFLICT (-32009) for project.load.
  // Undo history (D238): the layer's value before an edit, read from the host just before the call. A failed read
  // only means the edit is not undoable; the edit itself goes ahead.
  // What the project file records for an accepted edit: the request, except track routing, which is keyed by the
  // project audio source the host resolved (a mixer id names a scene/layer or a device, D273).
  // Volume, mute and CUE (D358) are recorded from the host's answer too: the value it applied, keyed the same way.
  const syncParams = (method, params, result) => method === 'mixer.setTracks'
    ? { audioSource: result?.audioSource, tracks: result?.tracks, monitoring: result?.monitoring }
    : method === 'mixer.setVolume' ? { audioSource: result?.audioSource, volumeDb: result?.volumeDb }
      : method === 'mixer.setMute' ? { audioSource: result?.audioSource, muted: result?.muted }
        : method === 'mixer.setCue' ? { audioSource: result?.audioSource, monitoring: result?.monitoring } : params;
  async function readBefore(method, params) {
    if (!UNDOABLE.includes(method)) return null;
    try { return beforeOf(method, params, await host.call('layers.list', { scene: params.scene, ...(params.canvas ? { canvas: params.canvas } : {}) })); } catch { return null; }
  }
  function remember(method, params, before) {
    if (before && history.record({ method, scene: params.scene, canvas: params.canvas, layer: params.layer, before, after: afterOf(method, params) })) broadcast('edits', history.state());
  }
  // Structure edits (D240). Order: fresh host.status (refused while live, fail closed) -> pending layer edits written ->
  // project file read -> pure change (services/project/structure.mjs, validated) -> host -> file saved. The host goes
  // first so a refusal there saves nothing; a failed save leaves the host change live-only and says so. Undo history
  // is cleared: its entries may name a layer or scene that is gone.
  // Transitions form (D242, flag transitions): each canvas's project transition, and the videos a stinger may use (the
  // stream assets folder, base "media").
  // What this host can run (kinds and wipe pictures), read only: no project read or write. The Transition looks random
  // pick asks for it from the status poll (D517 L1 review).
  async function transitionKinds() {
    // D394 (proposed): what this host can run (transitions.types, read only). A host that does not answer leaves every
    // type offered; the click then gives the host's own refusal. A type the host lists as unavailable is shown off, with the reason.
    let hostTypes = null;
    try { const r = await host.call('transitions.types', {}); if (isPlain(r) && Array.isArray(r.types)) hostTypes = r; } catch { hostTypes = null; }
    const kinds = easingChoices().kinds.map((k) => {
      const h = hostTypes?.types?.find((t) => t?.type === k.id);
      const missing = !!hostTypes && (!h || h.available !== true);
      return { id: k.id, label: k.label, help: k.help, fields: ownFields(k.id), available: !missing, ...(k.shader === true ? { shader: true } : {}),
        ...(missing ? { reason: k.id === 'move' ? 'The Move plugin did not load, so layers cannot glide between scenes. Switches run as a fade.'
          : `This copy of the studio engine does not include the ${k.label.toLowerCase()} transition.` } : {}) };
    });
    const hostWipes = Array.isArray(hostTypes?.wipes) ? new Set(hostTypes.wipes) : null;
    const wipes = lumaWipes().map((w) => ({ ...w, available: !hostWipes || hostWipes.has(w.id) }));
    return { available: true, kinds, wipes, stingers: listStingerPresets().map((p) => ({ id: p.id, label: p.label, description: p.description, pointMs: p.pointMs, default: p.default })),
      ...(flags?.isOn(STREAM_SETTINGS_FLAG) ? { easing: easingChoices() } : {}) };
  }
  async function transitionInfo() {
    const on = !!flags && flags.isOn(TRANSITIONS_FLAG);
    const file = projectSync?.status?.().file;
    if (!on || typeof file !== 'string') return { on, available: false };
    let doc;
    try { projectSync.flush(); doc = loadProject(file).project; } catch { return { on, available: false }; }
    const { kinds, wipes } = await transitionKinds();
    return { on, available: true, kinds, wipes, ranges: TRANSITION_RANGES, directions: ['left', 'right', 'up', 'down'], canvases: doc.canvases.map((c) => ({ id: c.id, transition: c.transition ?? { type: 'cut', durationMs: 0 } })),
      // 2026-11-28: each scene's own transition (null: the canvas's), and the curves a shader style takes (no flag needed)
      scenes: doc.scenes.map((sc) => ({ id: sc.id, name: sc.name, transition: sc.transition ?? null })), curves: easingChoices().easing,
      videos: listAssets(assetsDir).filter((a) => a.kind === 'media').map((a) => a.rel),
      // D391: the built-in cyberpunk stingers, picked by id (`preset`), never by path
      stingers: listStingerPresets().map((p) => ({ id: p.id, label: p.label, description: p.description, pointMs: p.pointMs, default: p.default })),
      // D517 L1: clips the user imported into the Transitions category (Imported elements), picked by id
      elements: importedTransitions().map((x) => ({ id: x.id, name: x.name, durationSec: x.durationSec, rel: `elements/${x.file}` })),
      ...(flags.isOn(STREAM_SETTINGS_FLAG) ? { easing: easingChoices() } : {}) };
  }
  async function transitionChoices(res) { return json(res, 200, await transitionInfo()); }
  // D517 L1: the imported clips in the Transitions category that have an output file (alpha WebM), as library items
  function importedTransitions() { return importedTransitionClips(opts.dataDir); }
  // Sets one canvas's project transition, also while live (D332/D394: a click acts on air); the status poll then applies it to the host.
  async function transitionEdit(res, body) {
    const t = tasks.start({ title: 'Applying the scene transition', kind: 'transition' });
    try { return await transitionEditRun(res, body); } finally { if (res.statusCode < 400) t.done(); else t.fail('Not applied'); }
  }
  async function transitionEditRun(res, body) { const [code, out] = await transitionApply(body); return json(res, code, out); }
  // -> [http code, answer]; Settings > Transition looks (D517 L1) applies through it too, so both write the project the same way
  async function transitionApply(body) {
    if (!flags || !flags.isOn(TRANSITIONS_FLAG)) return [404, { error: 'transitions-off' }];
    const file = projectSync?.status?.().file;
    if (typeof file !== 'string') return [409, { error: 'no-project-file' }];
    // easing / mirror (D327 TR1) only with flag stream-settings.
    // easing / mirror (D327 TR1) with flag stream-settings; a shader style's easing needs no flag (2026-11-28).
    // scene (2026-11-28): set that scene's own transition instead of a canvas's; type 'inherit' takes it off again.
    const keys = ['canvas', 'scene', 'type', 'durationMs', 'file', 'pointMs', 'audio', 'preset', 'element', 'easing', ...TR_OWN_KEYS, ...(flags.isOn(STREAM_SETTINGS_FLAG) ? ['mirror'] : [])];
    const forScene = isPlain(body) && body.scene !== undefined;
    if (!isPlain(body) || Object.keys(body).some((k) => !keys.includes(k))) return [400, { error: 'bad-params' }];
    if (forScene ? (typeof body.scene !== 'string' || body.canvas !== undefined || body.mirror !== undefined || (body.type !== 'inherit' && !TRANSITION_TYPES.includes(body.type)))
      : (!['h', 'v'].includes(body.canvas) || !TRANSITION_TYPES.includes(body.type))) return [400, { error: 'bad-params' }];
    if (body.easing !== undefined && (!EASED_TYPES.includes(body.type) || (body.type === 'fade' && !flags.isOn(STREAM_SETTINGS_FLAG)) || !easingChoices().easing.some((e) => e.id === body.easing))) return [400, { error: 'bad-params' }];
    if (body.mirror !== undefined && (typeof body.mirror !== 'boolean' || body.canvas !== 'v')) return [400, { error: 'bad-params' }];
    const ms = (v) => Number.isInteger(v) && v >= TRANSITION_RANGES.durationMs[0] && v <= TRANSITION_RANGES.durationMs[1];
    const timed = (type) => type === 'fade' || type === 'move' || !!trOwn(type) || SHADER_TRANSITIONS.includes(type);
    if (timed(body.type) && !ms(body.durationMs)) return [400, { error: 'bad-params' }];
    // a stinger is either a video from the stream assets folder (`file` + `pointMs`) or a built-in preset by id (`preset`, D391; its own pointMs)
    if (body.preset !== undefined && (forScene || body.type !== 'stinger' || typeof body.preset !== 'string' || body.file !== undefined || body.pointMs !== undefined)) return [400, { error: 'bad-params' }];
    // D517 L1: or a clip the user imported (Imported elements, category Transitions) by its id (`element` + `pointMs`), never by path
    if (body.element !== undefined && (forScene || body.type !== 'stinger' || typeof body.element !== 'string' || body.file !== undefined || body.preset !== undefined || !ms(body.pointMs))) return [400, { error: 'bad-params' }];
    const element = body.element !== undefined ? importedTransitions().find((x) => x.id === body.element) ?? null : null;
    if (body.element !== undefined && !element) return [409, { error: 'unknown-element' }];
    if (body.type === 'stinger' && ((body.preset === undefined && !element && (!ms(body.pointMs) || typeof body.file !== 'string')) || (body.audio !== undefined && typeof body.audio !== 'boolean'))) return [400, { error: 'bad-params' }];
    if (body.type !== 'stinger' && body.audio !== undefined) return [400, { error: 'bad-params' }];
    if (body.preset !== undefined && !listStingerPresets().some((p) => p.id === body.preset)) return [409, { error: 'unknown-stinger' }];
    if (body.type === 'stinger' && body.preset === undefined && !element && !listAssets(assetsDir).some((a) => a.kind === 'media' && a.rel === body.file)) return [409, { error: 'unknown-asset' }];
    if (body.type === 'wipe' && body.pattern !== undefined && !lumaWipes().some((w) => w.id === body.pattern)) return [409, { error: 'unknown-pattern' }];
    let hs = null;
    try { hs = await host.call('host.status', {}); } catch { hs = null; }
    // D394 (proposed): a click acts on air as well (D332); only a host that does not answer refuses.
    if (!hs) return [409, { error: 'host-unavailable' }];
    // A type or wipe image this host lists as unavailable is refused with its name (an older host that cannot list them is asked directly later).
    try {
      const ht = await host.call('transitions.types', {});
      const t = Array.isArray(ht?.types) ? ht.types.find((x) => x?.type === body.type) : null;
      if (Array.isArray(ht?.types) && body.type !== 'cut' && body.type !== 'inherit' && (!t || t.available !== true)) return [409, { error: 'type-unavailable' }];
      if (body.type === 'wipe' && body.pattern !== undefined && Array.isArray(ht?.wipes) && !ht.wipes.includes(body.pattern)) return [409, { error: 'unknown-pattern' }];
    } catch { /* no list: the host's own refusal comes from the status poll */ }
    projectSync.reload();
    let doc;
    try { doc = loadProject(file).project; } catch { return [409, { error: 'project-unreadable' }]; }
    const c = forScene ? doc.scenes.find((x) => x.id === body.scene) : doc.canvases.find((x) => x.id === body.canvas);
    if (!c) return [409, { error: forScene ? 'unknown-scene' : 'unknown-canvas' }];
    if (forScene && body.type === 'inherit') {
      delete c.transition;
      try { saveProject(file, doc); } catch { return [409, { error: 'not-saved' }]; }
      projectSync.reload();
      return [200, { ok: true, scene: c.id, transition: null }];
    }
    c.transition = body.type === 'stinger' && body.preset !== undefined ? { ...stingerTransition(body.preset, c.id), ...(body.audio === false ? { audio: false } : {}) }
      : element ? { type: 'stinger', durationMs: 0, file: { base: 'userluts', rel: `elements/${element.file}` }, pointMs: body.pointMs, ...(body.audio === false ? { audio: false } : {}) }
      : body.type === 'stinger' ? { type: 'stinger', durationMs: 0, file: { base: 'media', rel: body.file }, pointMs: body.pointMs, ...(body.audio === false ? { audio: false } : {}) }
      : { type: body.type, durationMs: timed(body.type) ? body.durationMs : 0, ...(body.easing && body.easing !== 'linear' ? { easing: body.easing } : {}),
        ...Object.fromEntries(TR_OWN_KEYS.filter((k) => body[k] !== undefined).map((k) => [k, body[k]])) };
    if (body.mirror === true) c.transition.mirror = true;
    // The project validator is the one rule set (services/project/validate.mjs): every problem it finds on this transition is a bad request.
    const bad = validateProject(doc).errors.filter((e) => e.path.includes('.transition'));
    if (bad.length > 0) return [400, { error: 'bad-params', problems: bad.slice(0, 5).map((e) => `${e.path}: ${e.message}`) }];
    try { saveProject(file, doc); } catch { return [409, { error: 'not-saved' }]; }
    projectSync.reload();
    return [200, { ok: true, ...(forScene ? { scene: c.id } : { canvas: c.id }), transition: c.transition }];
  }
  // What the add-layer form can offer (D240): ids and names from the project file only (shown on this local page).
  // Each device carries `connected` (true / false) when the host's device watcher has listed devices (D329); absent
  // when it has not (devices not allowed, or no host): the picker then shows no state.
  async function structureChoices(res) {
    const on = !!flags && flags.isOn(SCENE_EDIT_FLAG); // `on` now only says whether removing is allowed; choices need no flag (D292)
    const file = projectSync?.status?.().file;
    if (typeof file !== 'string') return json(res, 200, { on, available: false });
    let doc;
    try { projectSync.flush(); doc = loadProject(file).project; } catch { return json(res, 200, { on, available: false }); }
    let dev = null;
    try { dev = devicesInfo(await host.call('host.status', {})); } catch { dev = null; }
    const connected = dev?.listed ? dev.connected : {};
    return json(res, 200, { on, available: true, canvases: doc.canvases.map((c) => c.id),
      scenes: doc.scenes.map((s) => ({ id: s.id, name: s.name, active: s.id === doc.activeScene })),
      layers: doc.scenes.flatMap((s) => s.layers.map((l) => ({ id: l.id, name: l.name, scene: s.id, sceneName: s.name, type: l.type }))),
      devices: (doc.devices ?? []).filter((d) => d.kind === 'camera' || d.kind === 'capture-card').map((d) => ({ id: d.id, name: d.name, ...(typeof connected[d.id] === 'boolean' ? { connected: connected[d.id] } : {}) })),
      overlays: (doc.overlays ?? []).map((o) => ({ id: o.id, name: o.name })),
      assets: listAssets(assetsDir) });
  }
  // review MED 2: one structure edit at a time (two quick clicks, or the control page and the studio): each reads the
  // project file, changes it and saves it, so a second one waits for the first
  let structureChain = Promise.resolve();
  function structureEdit(res, body) {
    const run = structureChain.then(() => structureEditNow(res, body));
    structureChain = run.catch(() => {});
    return run;
  }
  async function structureEditNow(res, body) {
    if (!isPlain(body) || !STRUCTURE_OPS.includes(body.op)) return json(res, 400, { error: 'bad-params' });
    if (!FREE_STRUCTURE_OPS.includes(body.op) && (!flags || !flags.isOn(SCENE_EDIT_FLAG))) return json(res, 404, { error: 'scene-edit-off' });
    if ((body.op === 'scene.realism' || body.op === 'scene.look') && (!flags || !flags.isOn(REALISM_FLAG))) return json(res, 404, { error: 'realism-look-off' });
    const file = projectSync?.status?.().file;
    if (typeof file !== 'string') return json(res, 409, { error: 'no-project-file' });
    if (!isPlain(body) || !STRUCTURE_OPS.includes(body.op) || Object.keys(body).some((k) => k !== 'op' && !STRUCTURE_KEYS[body.op].includes(k))) return json(res, 400, { error: 'bad-params' });
    const maxLen = { text: 2000, file: 260, display: 127, window: 1024 }; // display, window: D390 (display ids: OBS takes at most 127 bytes)
    for (const k of ['name', 'scene', 'kind', 'of', 'color', 'text', 'device', 'overlay', 'layer', 'file', 'canvas', 'direction', 'target', 'place', 'display', 'window', 'match', 'look']) {
      if (body[k] !== undefined && (typeof body[k] !== 'string' || body[k].length > (maxLen[k] ?? 120))) return json(res, 400, { error: 'bad-params' });
    }
    // An asset layer may only name a file the assets listing offers right now (never a path the page made up).
    if (body.kind === 'image' || body.kind === 'media') {
      const hit = listAssets(assetsDir).find((a) => a.rel === body.file);
      if (!hit || hit.kind !== body.kind) return json(res, 409, { error: 'unknown-asset' });
    }
    let hs = null;
    try { hs = await host.call('host.status', {}); } catch { hs = null; }
    // D517 L4: a grade put on (or taken off) a scene in place acts on air (D332; D445 measured 0.03-0.10 ms/frame, 0 flashes/s)
    const onAir = body.op === 'scene.look';
    if (!hs || (hs.live !== false && !onAir)) return json(res, 409, { error: hs ? 'live-locked' : 'host-unavailable' });
    projectSync.reload();
    let doc;
    try { doc = loadProject(file).project; } catch { return json(res, 409, { error: 'project-unreadable' }); }
    const { op } = body;
    // review MED 3: the effects each game layer had before a scene look, for its undo step (and MED 2's restore)
    const lookBefore = new Map(op === 'scene.look' ? (doc.scenes.find((x) => x.id === body.scene)?.layers ?? []).map((l) => [l.id, structuredClone(l.effects ?? [])]) : []);
    const r = op === 'scene.add' ? addScene(doc, body) : op === 'scene.remove' ? removeScene(doc, body)
      : op === 'layer.add' ? addLayer(doc, body) : op === 'layer.move' ? moveLayer(doc, body)
      : op === 'layer.duplicate' ? duplicateLayer(doc, body) : op === 'layer.rename' ? renameLayer(doc, body)
      : op === 'scene.duplicate' ? duplicateScene(doc, body) : op === 'scene.rename' ? renameScene(doc, body)
      : op === 'scene.realism' ? realismScene(doc, body, sceneGrades(opts.dataDir))
      : op === 'scene.look' ? setSceneLook(doc, body, sceneGrades(opts.dataDir))
      : op === 'scenes.mergeLooks' ? mergeLookCopies(doc, sceneGrades(opts.dataDir)) : removeLayer(doc, body);
    // D454: the look merge removes scenes: the project file is copied to projects/_old/ first (never a silent change)
    let backup = null;
    if (op === 'scenes.mergeLooks') {
      if (!r.error) try { backup = backupProjectFile(file, 'before-look-merge'); } catch { return json(res, 409, { error: 'backup-failed' }); }
    }
    if (r.error) return json(res, 409, { error: r.error, ...(r.errors ? { detail: r.errors.map((e) => `${e.path}: ${e.message}`).join('; ').slice(0, 300) } : {}) });
    const canvases = doc.canvases.map((c) => c.id.toUpperCase());
    let waiting = null; // a capture layer added while its device is not connected: the host's plain sentence (D329)
    let note = null; // the host's plain sentence when an added overlay shows fully only after the next start
    let later = []; // new-scene layers the host shows only after the next start (2026-11-26 scene-loss fix)
    try {
      if (op === 'scene.add') for (const canvas of canvases) await host.call('scenes.create', { scene: { id: r.scene.id, canvas, name: r.scene.name } });
      else if (op === 'scene.remove') await host.call('scenes.remove', { scene: body.scene });
      else if (op === 'layer.add') {
        const a = await host.call('layers.addFromProject', await addLayerParams(host, { project: r.project, scene: body.scene, layer: r.layer.id }));
        if (typeof a?.waiting?.message === 'string') waiting = a.waiting.message.slice(0, 300);
        if (typeof a?.note === 'string') note = a.note.slice(0, 200);
      }
      else if (op === 'layer.move') await host.call('layers.orderFromProject', { project: r.project, scene: body.scene });
      else if (op === 'layer.duplicate') {
        const a = await host.call('layers.addFromProject', await addLayerParams(host, { project: r.project, scene: body.scene, layer: r.layer.id }));
        if (typeof a?.note === 'string') note = a.note.slice(0, 200);
        await host.call('layers.orderFromProject', { project: r.project, scene: body.scene }); // the copy lands just above its source
      } else if (op === 'scene.duplicate' || op === 'scene.realism') {
        // a layer the host cannot show yet is saved and shows after the next start; any other refusal undoes the scene
        const made = await createSceneInHost(host, { project: r.project, scene: { id: r.scene.id, name: r.scene.name, layers: r.layers }, canvases });
        later = made.later;
        if (made.notes.length) note = made.notes[0];
      } else if (op === 'scene.look') {
        // a layer the host has not built (its device is off: "no such layer") takes the saved effects when it is built.
        // D517 L4b: one layers.setEffectsMany call, so every layer of the scene changes on the same frame and the host
        // builds the new chains once; it refuses whole (nothing changed on screen, nothing saved). A layer it has not
        // built is left for later and the rest is sent again. A host without the call (older build) takes the layers
        // one call each, as before (review MED 2: a refusal there puts the layers already changed back).
        const isUnbuilt = (e) => /no such layer|unknown-layer/i.test(`${e?.code ?? ''} ${e?.message ?? ''}`);
        let pending = r.layers.slice();
        let many = true;
        while (many && pending.length) {
          try {
            await host.call('layers.setEffectsMany', { scene: body.scene, items: pending.map((l) => ({ layer: l.id, effects: l.effects ?? [] })) });
            pending = [];
          } catch (e) {
            const msg = `${e?.code ?? ''} ${e?.message ?? ''}`;
            if (/method-not-found|unknown-method|METHOD_NOT_FOUND/i.test(msg)) { many = false; break; }
            const miss = isUnbuilt(e) ? pending.find((l) => msg.endsWith(`: ${l.id}`)) : null;
            if (!miss) return json(res, 502, { error: 'look-refused', restored: true, detail: String(e?.message ?? e?.code ?? 'error').slice(0, 160) });
            later.push(miss.id);
            pending = pending.filter((l) => l !== miss);
          }
        }
        const done = [];
        for (const l of many ? [] : pending) {
          try {
            await host.call('layers.setEffects', { scene: body.scene, layer: l.id, effects: l.effects ?? [] });
            done.push(l.id);
          } catch (e) {
            if (/no such layer|unknown-layer/i.test(`${e?.code ?? ''} ${e?.message ?? ''}`)) { later.push(l.id); continue; } // host / fake host
            const undone = [];
            for (const id of done) await host.call('layers.setEffects', { scene: body.scene, layer: id, effects: lookBefore.get(id) ?? [] }).then(() => undone.push(id), () => {});
            return json(res, 502, { error: 'look-partly-applied', restored: undone.length === done.length, detail: String(e?.message ?? e?.code ?? 'error').slice(0, 160) });
          }
        }
      } else if (op === 'scenes.mergeLooks') {
        if (r.look) {
          for (const l of r.look.layers) await host.call('layers.setEffects', { scene: r.look.scene, layer: l.id, effects: l.effects }).catch(() => later.push(l.id));
        }
        // D454 review: a host refusal midway never leaves the file behind the host: every step is tried, the merged project
        // is saved anyway (the host takes the scenes from the file at its next load) and the user is told what is left
        const left = [];
        if (doc.activeScene !== r.project.activeScene) {
          for (const canvas of canvases) await host.call('scenes.activate', { scene: r.project.activeScene, canvas: canvas.toLowerCase() }).catch(() => left.push('switch'));
        }
        for (const id of r.removed) await host.call('scenes.remove', { scene: id }).catch(() => left.push(id));
        if (left.length) {
          const n = left.filter((x) => x !== 'switch').length;
          note = `Merged and saved, but the studio engine did not ${n ? `remove ${n} look cop${n === 1 ? 'y' : 'ies'}` : 'switch to the merged scene'} yet; restart Ujwalam to finish. Backup: ${path.basename(backup ?? '')} in projects/_old.`;
        }
      } else if (op === 'layer.rename' || op === 'scene.rename') {
        // The host has no rename call: it takes the name from the saved project at its next load. Until then the lists
        // below carry the new name (renamed), so the studio shows it at once.
        renamed.set(op === 'layer.rename' ? `layer:${body.layer}` : `scene:${body.scene}`, r.layer?.name ?? r.scene.name);
      } else await host.call('layers.remove', { scene: body.scene, layer: body.layer });
    } catch (e) {
      return json(res, 502, { error: 'host-error', detail: String(e?.message ?? e?.code ?? 'error').slice(0, 160) });
    }
    let saved = true;
    try { saveProject(file, r.project); } catch { saved = false; }
    projectSync.reload(); // its cached document is older than the file now
    if (op === 'scene.look') {
      // review MED 3: a scene look is one undo step (every changed layer back to its effects before), also on air
      history.record({ method: 'scene.look', label: r.look ? 'Scene look' : 'No look', scene: body.scene,
        items: r.layers.filter((l) => !later.includes(l.id)).map((l) => ({ layer: l.id, before: { effects: lookBefore.get(l.id) ?? [] }, after: { effects: structuredClone(l.effects ?? []) } })) });
    } else history.clear();
    broadcast('edits', history.state());
    broadcast('layers', { source: 'structure', edit: { op, scene: r.scene?.id ?? body.scene, layer: r.layer?.id ?? body.layer ?? null } });
    return json(res, 200, { ok: true, op, ...(r.scene ? { scene: { id: r.scene.id, name: r.scene.name } } : {}), ...(r.layer ? { layer: { id: r.layer.id, name: r.layer.name, type: r.layer.type } } : {}), ...(waiting ? { waiting } : {}), ...(note ? { note } : {}), ...(r.graded ? { graded: r.graded.length } : {}), ...(r.look !== undefined ? { look: op === 'scenes.mergeLooks' ? (r.look?.look ?? null) : r.look } : {}), ...(r.removed ? { removed: r.removed.length } : {}), ...(backup ? { backup: path.basename(backup) } : {}), ...(r.dropped?.length ? { dropped: r.dropped } : {}), ...(later.length ? { later: later.length } : {}), saved });
  }
  // B7 (2026-11-18): a capture layer's own sound whose card's audio input is in the mix already carries sameAs (the name
  // of that sound), so the studio shows it once instead of offering it twice. The project file is read only for this.
  // Only a pair that is certain in the device list counts (two cards of one model are never merged; Codex review P2).
  // The device list comes from a cache read again when devices.seq moves (Codex review round 2, P3): a mixer read never
  // waits for a second host call. Until the first list arrives nothing is paired (rows unchanged).
  function withSameDevice(result) {
    const file = projectSync?.status?.().file;
    if (!isPlain(result) || !Array.isArray(result.sources) || typeof file !== 'string') return result;
    if (!devList || devList.seq !== devicesSeen) refreshDevList();
    try { return { ...result, sources: sameDeviceRows(loadProject(file).project, result.sources, devList?.list ?? null) }; } catch { return result; }
  }
  function refreshDevList() {
    if (devListBusy) return devListBusy;
    const seq = devicesSeen;
    devListBusy = host.call('devices.list', {}).then((list) => { devList = { seq, list }; }, () => { devList = { seq, list: null }; })
      .then(() => { devListBusy = null; });
    return devListBusy;
  }
  function withRenames(method, result) {
    if (!renamed.size || !isPlain(result)) return result;
    const fix = (o, kind) => (isPlain(o) && typeof o.id === 'string' && renamed.has(`${kind}:${o.id}`) ? { ...o, name: renamed.get(`${kind}:${o.id}`) } : o);
    if (method === 'layers.list' && Array.isArray(result.layers)) return { ...result, layers: result.layers.map((l) => fix(l, 'layer')) };
    if (method === 'scenes.list' && Array.isArray(result.scenes)) return { ...result, scenes: result.scenes.map((x) => fix(x, 'scene')) };
    return result;
  }
  async function callHost(method, params) {
    const waits = method === 'project.load' ? limits.loadRetryMs : [];
    for (let i = 0; ; i++) {
      try { return await host.call(method, params); } catch (e) {
        if (i >= waits.length || !isHostError(e, -32009)) throw e;
        await new Promise((r) => setTimeout(r, waits[i]));
      }
    }
  }

  // ---- confirmations ----
  function addPending(rec) {
    const t = now();
    for (const [id, p] of pending) if (p.expiresAt <= t) pending.delete(id);
    if (pending.size >= limits.pendingMax) return null;
    const id = newId(16);
    pending.set(id, { ...rec, bornAt: t, expiresAt: t + limits.pendingTtlMs });
    return id;
  }
  // No phrase (D332): the page shows the summary (and the readiness list) with one button.
  const publicPending = (id, p) => ({ pendingId: id, summary: p.summary, expiresAt: p.expiresAt, ...(p.readiness ? { readiness: publicReadiness(p.readiness) } : {}) });
  // D327 OS3: a live switch-on of one output is a start like Start stream, so a Stop or End all confirmed after it
  // began wins. stopEpoch goes up before any confirmed Stop / End all reaches the host (works without the launcher);
  // with the launcher, the go-live authority generation is checked too. Not armed: the stream was armed at go-live,
  // and arming again would clear the launcher's excluded sinks.
  const outputStartGuard = {
    closing: isClosing,
    credentialsUpdating: () => credWrites > 0, // the sign-in start gate (connectGate) holds a key write
    enter() { startsInFlight += 1; return () => { startsInFlight -= 1; lastStartAt = now(); }; },
    starting: () => startsInFlight > 0, // D387: a Save does not apply while a start is on its way to the host
    async begin() { return { epoch: stopEpoch, gen: authority ? await authority.begin() : null }; },
    async still(t) {
      if (t.epoch !== stopEpoch) return false;
      if (!authority) return true;
      return Number.isInteger(t.gen) && (await authority.begin()) === t.gen; // a closed authority fails closed
    },
    pause: () => (startPauseMs ? new Promise((r) => setTimeout(r, startPauseMs)) : Promise.resolve()),
    async stopAgain(sinks) {
      for (let i = 0; ; i++) {
        try { await callHost('stream.stop', { sinks }); return true; } catch (e) {
          if (i >= STOP_AGAIN_WAITS.length) { log(`[studio-ui] WARNING: an output started after a Stop could not be stopped again (${String(e?.code ?? e?.message ?? 'error').slice(0, 80)})`); return false; }
        }
        await new Promise((r) => setTimeout(r, STOP_AGAIN_WAITS[i]));
      }
    },
  };
  // Q4 G: the scene builder in the studio (scene-builder-routes.mjs, flag scene-builder). A scene it adds is a structure
  // edit: the undo history is cleared and the lists reload, as after "Duplicate scene".
  const sceneBuilderRoutes = createSceneBuilderRoutes({
    flags, host, json, projectSync, assetsDir, tasks,
    ...(opts.sceneBuilder ?? {}), // test seams: read, build
    moveView: () => moveLayers.view(true), // MV2 (D516): what "Add Move scenes" says about the glide (moveLayers is made below)
    afterEdit: (scene) => {
      history.clear();
      broadcast('edits', history.state());
      broadcast('layers', { source: 'structure', edit: { op: 'scene.build', scene, layer: null } });
    },
  });
  // D393 (proposed): the mixer's Add audio, Add to stream and Remove (audio-routes.mjs). No flag; works while live.
  const audioRoutes = createAudioRoutes({ host, json, projectSync, assetsDir, profileFile: opts.profileFile, presetsDir: opts.presetsDir ?? DEFAULT_PRESETS_DIR, log,
    speakerbotExe: () => (opts.botConfig ?? (() => loadBotConfig(opts.profileFile ? { profilePath: opts.profileFile } : {})))()?.speakerbot?.exe ?? null });
  // D450 Spoken chat (spoken-chat-routes.mjs): Settings > Chat toggle, Skip, Mute speech, the Spoken chat strip. No flag.
  const spokenChatRoutes = createSpokenChatRoutes({ dataDir: opts.dataDir, json, audio: audioRoutes, log });
  // D487 camera pops: host sync on the status tick, Settings > Camera routes (campop.mjs)
  const camPop = createCamPop({ host, flags, dataDir: opts.dataDir, projectFile: () => projectSync?.status?.().file ?? null, json, guardsFile: opts.campopGuardsFile });
  // D511 automatic scenes (auto-scenes.mjs): state machine fed on the status tick, switches through autoActivate (the
  // user click path), Settings > Show routes, the Ending scene before Stop / End all
  const autoScenes = createAutoScenes({ host, flags, dataDir: opts.dataDir, projectFile: () => projectSync?.status?.().file ?? null, json, activate: (p) => autoActivate(p), log,
    ...(opts.autoScenes ?? {}) });
  // Theme packs TP4 (D523): the stream theme picker, Keep this theme, Shuffle now and the automatic theme (auto-theme.mjs),
  // fed on the status tick after automatic scenes; the game is the profile's first game (as profileGameName)
  const autoTheme = createAutoTheme({ flags, dataDir: opts.dataDir, json, log, autoScenes,
    packNotes: () => packStinger?.notes() ?? [], // D523 TP3 clips (packStinger is made below; read on each GET only)
    gameId: () => { try { const prof = opts.profileFile && existsSync(opts.profileFile) ? JSON.parse(readFileSync(opts.profileFile, 'utf8')) : null; return Object.keys(prof?.games ?? {}).find((k) => /^[a-z0-9-]{1,32}$/.test(k)) ?? null; } catch { return null; } },
    ...(opts.autoTheme ?? {}) });
  // Settings previews while the studio runs (D527): overlay page addresses for the browser, from the looks' own pages
  const overlayPreview = createOverlayPreviewRoutes({ ports: async () => { try { return await host.call('overlay.status', {}); } catch { return null; } },
    links: { 'game-effects': fxLooks?.pageLink, 'chat-effects': chatLooks?.pageLink, overlays: chatLooks?.pageLink, mission: missionLooks?.pageLink }, themeIds: autoTheme.themeIds, ...(opts.overlayPreview ?? {}) });
  // D512 amended: Settings > Transitions Move plugin download (plugins-routes.mjs). The root is the host's --plugin-root
  // (launch.mjs passes the same one as --plugin-root to this server), else <dataDir>/obs-plugins. Refused while live.
  const pluginRoutes = createPluginRoutes({ root: pluginRootFor({ configured: opts.pluginRoot, dataDir: opts.dataDir }), dataDir: typeof opts.dataDir === 'string' ? opts.dataDir : null,
    host, isLive: () => live === true, json, log, ...(opts.plugins ?? {}) });
  // MV1 (D515): Settings > Scenes Move layers between scenes (move-layers.mjs); transitionSync asks it what to run
  const moveLayers = createMoveLayers({ host, flags, dataDir: opts.dataDir, json, log });
  const packStinger = typeof opts.dataDir === 'string' && opts.dataDir && opts.packStinger !== false
    ? createPackStinger({ flags, dataDir: opts.dataDir, looksDir: userLooksDir(opts.dataDir), log, ...(opts.packStinger ?? {}) }) : null;
  // D518 Ask AI: the user's own signed-in AI tools, local model fallback; suggestions only, Apply is the user's click
  const assistantRoutes = typeof opts.dataDir === 'string' ? createAssistantRoutes({ dataDir: opts.dataDir, profileFile: opts.profileFile, log,
    apiTokens: () => [launchKey, ...sessions.keys(), ...[...sessions.values()].map((v) => v.csrf)],
    settings: () => readSettings(opts.dataDir), state: () => lastSnapshot,
    localAsk: localAskVia(async () => { const { createModelRunner, FLAG } = await import('../local-model/runner.mjs'); return createModelRunner({ isOn: () => !!flags && flags.isOn(FLAG), log }); }),
    ...(opts.assistant ?? {}) }) : null;
  // The user click path of scenes.activate (/ui/api/host below), for an automatic switch: the scene's own transition is
  // set first, then the host switches, the now-playing music follows and the project records the active scene. Not an
  // undo step, and it does not pause automatic scenes (only a click does).
  async function autoActivate(params) {
    if (host.describe().kind === 'host') {
      try {
        const hs = await host.call('host.status', {});
        if (isPlain(hs)) await transitionSync(hs, { h: params.scene, v: params.scene });
      } catch { /* the status poll applies it later */ }
    }
    const result = await host.call('scenes.activate', params) ?? null;
    void musicRoutes.syncNowPlaying();
    if (projectSync && host.describe().kind === 'host') projectSync.record('scenes.activate', syncParams('scenes.activate', params, result));
    return result;
  }
  // D511: the answer of a stop that runs after the Ending scene has no page waiting for it (the click was answered).
  const quietRes = () => ({ setHeader() {}, writeHead() {}, end() {} });
  // D458 Character voice (voice-routes.mjs): the mixer's Character button. No flag; works while live. D536: the voice
  // follows the roleplay, that is a chosen character while the face tracking (flag face-ai) is on.
  let voiceTimer = null;
  const voiceRoutes = createVoiceRoutes({ dataDir: opts.dataDir, host, json, projectSync, log, mocapOn: () => !!flags && flags.isOn('face-ai') });
  // MU2 scene music (music-routes.mjs): per-scene mood, level and on/off; the library is <dataDir>/music. No flag.
  const musicRoutes = createMusicRoutes({ host, json, projectSync, dataDir: opts.dataDir, log, libraryDir: opts.musicDir ?? (typeof opts.dataDir === 'string' ? libraryDirOf(opts.dataDir) : null), moodsDir: opts.moodsDir });
  // Devices that arrive after the start (2026-11-18 bug report): Connect a placeholder layer, Try again (device-routes.mjs).
  const deviceRoutes = createDeviceRoutes({
    host, json, projectSync, flags, profileFile: opts.profileFile, presetsDir: opts.presetsDir ?? DEFAULT_PRESETS_DIR, log,
    afterEdit: () => {
      history.clear();
      broadcast('edits', history.state());
      broadcast('layers', { source: 'devices' });
    },
  });
  // D327: Stream settings, Outputs panel, Integrations, Force complete transition (settings-routes.mjs).
  const settingsRoutes = createSettingsRoutes({
    dataDir: opts.dataDir, flags, host, json, log,
    remoteToken: typeof opts.remoteToken === 'string' ? opts.remoteToken : undefined,
    startGuard: outputStartGuard,
    ...(opts.tcpAnswers ? { tcpAnswers: opts.tcpAnswers } : {}),
    botConfig: opts.botConfig ?? (() => loadBotConfig()),
    canvases: () => {
      // The project's canvas sizes (the Stream page shows them read-only; rungs never upscale them).
      const file = projectSync?.status?.().file;
      if (typeof file !== 'string') return undefined;
      const doc = loadProject(file).project;
      const c = (id) => doc.canvases.find((x) => x.id === id);
      return c('h') && c('v') ? { H: { w: c('h').width, h: c('h').height }, V: { w: c('v').width, h: c('v').height } } : undefined;
    },
  });

  // D520: the Go live window's platform rows (titles, categories, quality per platform, custom RTMP servers). The on/off
  // state is not here: it stays the stream setup's nabled (offline) / the host's sink state (live), written only by
  // POST /ui/api/outputs/toggle. opts.goLivePlatforms: test seams (storeFor).
  const goLivePlatforms = createGoLivePlatforms({
    dataDir: opts.dataDir, host, json, log, saveSetup: (s) => settingsRoutes.saveSetup(s),
    extrasView: async () => { if (!liveExtras) return null; let v = null; await liveExtras.handle('GET', '/ui/api/golive/extras', {}, null, (_r, _c, b) => { v = b; }); return v; },
    storeFor: opts.goLivePlatforms?.storeFor ?? opts.connect?.storeFor ?? ((ref) => createCredentialStore(ref)),
  });
  // D486: stream presets (Settings > Stream > Preset) and their checks. opts.presetChecks = { deps, loopback } are test
  // seams; the real checks read key presence only, contact the ingest servers (no key, no video) and ask YouTube read-only.
  const streamPresets = createStreamPresetRoutes({
    dataDir: opts.dataDir, flags, host, json, log, settings: settingsRoutes,
    canvases: () => { try { return settingsRoutes.planOptions?.().canvases; } catch { return undefined; } },
    ...(opts.presetChecks?.loopback ? { loopback: opts.presetChecks.loopback } : {}),
    checkDeps: () => ({
      store: (ref) => createCredentialStore(ref), tcp: opts.tcpAnswers ?? tcpAnswers, botPorts: botPortsNow(),
      twitchSuggested: connectOn() ? () => connect().twitchSuggestedServer(['rtmps', 'rtmp']) : null,
      ytInfo: async (refs) => ((await ytSignedIn()) ? ytEvents().keyStreamInfo(refs) : null),
      encoders: async (need) => host.call('encoders.probe', { codec: 'h264', max: Math.min(32, need + 1) }),
      hags: async () => (await host.call('host.info', {}))?.hags ?? null, // D488 f: read only
      ...(opts.presetChecks?.deps ?? {}),
    }),
  });

  // D388 A: named YouTube quality presets. No flag. Key presence from the Connections status rows (presence only).
  // D389: the presets and the Go live chooser share one quality path (youtube-quality.mjs: sizes, limits, key presence,
  // shared-rung refusal, saveSetup). Built here once; it makes no file path (a server without a data folder starts).
  const ytQuality = createYoutubeQuality({
    dataDir: opts.dataDir, settings: settingsRoutes, readSetup,
    keyPresence: async () => new Map((await connect().status()).outputs.map((o) => [o.id, o.key?.present === true])),
  });
  const ytPresets = createYoutubePresets({
    dataDir: opts.dataDir, json, log, settings: settingsRoutes, readSetup, quality: ytQuality,
    events: () => ytEventsView(),
  });
  // D389: Go live chooser (options, prepare, "Help me write it"). opts.golive = { aiFetch, aiTimeoutMs } are test seams.
  const goLive = createGoLiveRoutes({
    dataDir: opts.dataDir, json, log, quality: ytQuality, ytOutputs, signedIn: ytSignedIn, events: () => ytEvents(),
    outputsStatus: ytOutputsStatus, gameName: profileGameName, now,
    ...(opts.golive?.aiFetch ? { aiFetch: opts.golive.aiFetch } : {}), ...(opts.golive?.aiTimeoutMs ? { aiTimeoutMs: opts.golive.aiTimeoutMs } : {}),
  });

  // Update available (setup installer, 2026-11-18): a newer verified package in the build folder, installed with one
  // click through the Inno Setup installer (2026-12-04); never while live or recording. opts.setupUpdate = { installDir, updateDir,
  // hostStatus, spawnImpl } are test seams.
  const setupUpdate = createSetupUpdate({
    json, log, now, updateDir: opts.setupUpdate?.updateDir ?? process.env.UJWALAM_UPDATE_DIR ?? null,
    ...(opts.setupUpdate?.installDir ? { installDir: opts.setupUpdate.installDir } : {}),
    ...(opts.setupUpdate?.spawnImpl ? { spawnImpl: opts.setupUpdate.spawnImpl } : {}),
    hostStatus: opts.setupUpdate?.hostStatus ?? (() => host.call('host.status', {})),
  });

  // Download manager (single-file setup, 2026-11-19): optional models from data/downloads/*.json into the data root
  // (<data root>\models, where the clip and face workers look). Never while live or recording. opts.downloads =
  // { dataRoot, items, hostStatus, retryDelays, watchMs } are test seams.
  const downloadsRoot = opts.downloads?.dataRoot ?? (process.env.UJWALAM_MODELS_DIR ? path.dirname(path.resolve(process.env.UJWALAM_MODELS_DIR))
    : typeof opts.dataDir === 'string' ? path.dirname(path.resolve(opts.dataDir)) : null);
  const downloads = downloadsRoot ? createDownloads({
    json, log, dataRoot: downloadsRoot, now,
    ...(opts.downloads?.items ? { items: opts.downloads.items } : {}),
    ...(opts.downloads?.retryDelays ? { retryDelays: opts.downloads.retryDelays } : {}),
    ...(opts.downloads?.watchMs ? { watchMs: opts.downloads.watchMs } : {}),
    isOn: () => !flags || !flags.ids().includes(DOWNLOADS_FLAG) || flags.isOn(DOWNLOADS_FLAG),
    hostStatus: opts.downloads?.hostStatus ?? (() => host.call('host.status', {})),
  }) : null;

  // Storage manager (ST1-ST3, D469): Settings > Storage sizes per kind of data and one-click clears, never while live or
  // recording or (run folders) while a clip job runs. opts.storage = { installRoot, runningDir, limits, status } are test seams.
  const storage = typeof opts.dataDir === 'string' ? createStorage({
    json, log, now, dataDir: opts.dataDir, ...(opts.storage ?? {}),
    liveNow: () => live === true,
    status: opts.storage?.status ?? (() => host.call('outputs.status', {})),
    clipBusy: () => { const s = clipStatus(); return !!s && (s.state !== 'idle' || s.waitingForYou > 0 || (s.asks?.length ?? 0) > 0); },
    flagOn: () => !flags || !flags.ids().includes(STORAGE_FLAG) || flags.isOn(STORAGE_FLAG),
    // the launcher's status file as written (job h/v paths and asks), not the page's trimmed view; unreadable = busy
    clipState: () => { const f = path.join(opts.dataDir, 'clips', 'status.json'); if (!existsSync(f)) return { running: null, queued: [], asks: [] }; try { const s = JSON.parse(readFileSync(f, 'utf8')); return { running: s.running ?? null, queued: Array.isArray(s.queued) ? s.queued : [], asks: Array.isArray(s.asks) ? s.asks : [] }; } catch { return null; } },
    clipperWatching: () => { const f = path.join(opts.dataDir, 'clips', 'status.json'); if (!existsSync(f)) return false; try { return JSON.parse(readFileSync(f, 'utf8'))?.liveClipper?.watching === true; } catch { return true; } },
    recordingsFolder: () => recordingsDir(), replaysFolder: () => replaysFolder(opts.dataDir, settingsNow(), recordingsDir()), clipsFolder: () => clipsFolder(opts.dataDir),
    longOn: () => !!flags && flags.isOn('long-highlights-video'),
    writeTask: writeTaskFile,
  }) : null;

  async function handleCoreOutcome(r, summary) {
    // r: { verdict, reason, confirm?, dispatch? } from the event core. The page gets verdict/reason and, when the core
    // asks for an approval (a rule / remote / system write), a pending id for one Allow click. confirmId and actionHash
    // stay on the server.
    if (r && r.confirm && typeof r.confirm.confirmId === 'string') {
      const id = addPending({ kind: 'core', summary, confirmId: r.confirm.confirmId, actionHash: r.confirm.actionHash });
      if (!id) return { verdict: 'refuse', reason: 'too-many-pending' };
      return { verdict: 'confirm', reason: r.reason, pending: publicPending(id, pending.get(id)) };
    }
    return { verdict: r?.verdict ?? 'unknown', reason: r?.reason ?? null, ...(r && r.dispatch !== undefined ? { dispatch: r.dispatch } : {}) };
  }

  function applyFlag(id, on) {
    flags.set(id, on);
    const out = flagList();
    // Preview mouse editing switches at once (off is instant safety); previewSync re-checks on every poll anyway.
    if (id === PREVIEW_EDIT_FLAG && host.describe().kind === 'host') host.call('preview.setEditing', { enabled: on && !live }).catch(() => {});
    if (id === ELEMENTS_FLAG && !on && elementsRoutes) elementsRoutes.clearPreviewMode().catch(() => {});
    // D540 M1 "Keep posting when Ujwalam is closed": the sign-in start and the monitor follow the toggle (installed
    // copies only). The launcher applies it (its install root and data folder; the tray is its child, never this
    // process's: round 5); this process only asks (opts.keepPosting is the test seam). The toggle is saved either way.
    if (id === MONITOR_FLAG && typeof opts.dataDir === 'string') {
      // Awaited off the request; the log says what happened (handed over: Windows started the tray program).
      Promise.resolve().then(() => (opts.keepPosting ?? keepPostingLink.apply)({ on, dataDir: opts.dataDir })).then((r) => {
        log(`posting monitor ${on ? 'on' : 'off'}: ${r.applied ? (on ? `sign-in start ${r.registered ? 'added' : 'NOT added'}, ${r.handedOver ? 'handed over to the tray program' : 'the tray program did not start (it starts at the next sign-in)'}` : `sign-in start ${r.removed ? 'removed' : 'not ours or absent'}, asked to quit`) : keepPostingWhy(r.why)}`);
      }).catch(() => { /* the toggle is saved; the monitor checks it on its heartbeat */ });
    }
    broadcast('flags', { flags: out });
    return out;
  }

  // ---- API routes ----
  async function api(req, res, url, sid) {
    const s = sessions.get(sid);
    const route = url.pathname;
    if (req.method === 'GET' && route === '/ui/api/session') {
      return json(res, 200, { csrf: s.csrf, host: host.describe(), core: core.describe(), limits: { confirmTtlMs: limits.pendingTtlMs, startWaitMs: limits.startWaitMs } });
    }
    if (req.method === 'GET' && route === '/ui/api/status') return json(res, 200, lastSnapshot ?? await snapshot());
    if (req.method === 'GET' && route === '/ui/api/events') return sse(req, res);
    if (req.method === 'GET' && route === '/ui/api/tasks') return json(res, 200, { tasks: tasks.list() });
    if (req.method === 'GET' && route === '/ui/api/updates') return json(res, 200, { updates: updatesState() });
    if (req.method === 'GET' && route === '/ui/api/flags') return json(res, 200, { flags: flagList() });
    if (req.method === 'GET' && route === '/ui/api/help') return json(res, 200, helpTopics());
    if (req.method === 'GET' && route === '/ui/api/guide') return json(res, 200, guideData()); // guide (D294 proposed)
    if (req.method === 'GET' && route === '/ui/api/data') { // LU2: each live-reloaded data file (base names only)
      try { rulesSrc.get(); } catch { /* the status says why */ }
      try { tasksCfg?.get(); } catch { /* idem */ }
      guideData(); flags?.list();
      return json(res, 200, { sources: dataSources() });
    }
    if (req.method === 'GET' && route === '/ui/api/readiness') {
      if (!readinessOn()) return json(res, 404, { error: 'readiness-off' });
      try { return json(res, 200, publicReadiness(await readiness().run({ maxAgeMs: 0 }))); } catch { return json(res, 500, { error: 'readiness-failed' }); }
    }
    if (req.method === 'GET' && route === '/ui/api/montage-music') return montageMusic ? json(res, 200, await montageMusic.info()) : json(res, 404, { error: 'no-data-dir' }); // D414
    if (req.method === 'GET' && route === '/ui/api/beatdrop') { if (!beatdropReview) return json(res, 404, { error: 'no-data-dir' }); const r = beatdropReview.info(url.searchParams.get('run') ?? ''); return json(res, r.status, r.body); } // BD7b
    if (req.method === 'GET' && route === '/ui/api/reel-styles') return reelStyles ? json(res, 200, await reelStyles.info()) : json(res, 404, { error: 'no-data-dir' }); // RS3
    const foldersView = () => {
      const st = readSettings(opts.dataDir);
      const rec = recordingsDir();
      return {
        ...resolvedFolders(opts.dataDir, { settings: st, recordingsDir: rec }),
        configured: st.folders,
        defaults: defaultFolders(opts.dataDir, { settings: st, recordingsDir: rec }),
      };
    };
    if (req.method === 'GET' && route === '/ui/api/folders') return typeof opts.dataDir === 'string' ? json(res, 200, foldersView()) : json(res, 404, { error: 'no-data-dir' });
    if (req.method === 'GET' && route === '/ui/api/settings') return json(res, 200, typeof opts.dataDir === 'string' ? { settings: readSettings(opts.dataDir), folders: foldersView(), clips: clipStatus(), reelLengths: reelLengthInfo(opts.dataDir), reelHooks: reelHookInfo(opts.dataDir), reelTransition: reelTransitionInfo(opts.dataDir), look: lookInfo(opts.dataDir), montageMusic: montageMusicInfo(opts.dataDir), realismLooks: realismLookInfo(opts.dataDir), slowMotion: slowMotionInfo(opts.dataDir), speed: speedInfo(opts.dataDir), cleanGameplay: cleanGameplayInfo(), brake: readBrakeState(opts.dataDir) } : { settings: null });
    if (req.method === 'GET' && route === '/ui/api/edits') {
      await syncPreviewEdits();
      return json(res, 200, history.state());
    }
    if (req.method === 'GET' && route === '/ui/api/project/structure') return structureChoices(res);
    // D454: what Merge look copies into one scene would change (read only): the copies, their looks, and every difference
    // from the main scene besides the look, so nothing is dropped without the user seeing it first
    if (req.method === 'GET' && route === '/ui/api/looks/merge-plan') {
      const file = projectSync?.status?.().file;
      if (typeof file !== 'string') return json(res, 409, { error: 'no-project-file' });
      try { const doc = loadProject(file).project; const looks = allLooks(opts.dataDir); return json(res, 200, { ...planLookMerge(doc, looks), current: Object.fromEntries(doc.scenes.map((s) => [s.id, sceneLook(doc, s.id, looks)])) }); } catch { return json(res, 409, { error: 'project-unreadable' }); }
    }
    // D445: the realism looks for the scene menu's Look submenu (data/looks; read only, also while live)
    if (req.method === 'GET' && route === '/ui/api/looks') return json(res, 200, { looks: allLooks(opts.dataDir).map(lookSummary) });
    if (req.method === 'GET' && route === '/ui/api/project/transitions') return transitionChoices(res);
    if (req.method === 'GET' && route === '/ui/api/feedback') return json(res, 200, { moments: feedback.list() });
    if (route === '/ui/api/report-url') {
      if (!reportOn()) return json(res, 404, { error: 'report-button-off' });
      if (req.method !== 'GET') return text(res, 405, 'method-not-allowed');
      if ([...url.searchParams.keys()].some((k) => k !== 'title' && k !== 'note')
        || (url.searchParams.get('title') ?? '').length > MAX_TITLE * 4 || (url.searchParams.get('note') ?? '').length > MAX_NOTE * 4) return json(res, 400, { error: 'bad-params' });
      try { return json(res, 200, reporter.build(await reportContext(url.searchParams))); } catch { return json(res, 500, { error: 'report-failed' }); }
    }
    if (route.startsWith('/ui/api/connect') && !connectOn()) return json(res, 404, { error: 'platform-connect-off' });
    if (req.method === 'GET' && route === '/ui/api/connect') {
      // Presence, scheme and last 4 characters only; never a key, token, address or account name.
      try {
        const c = connect(); const st = await c.status({ fresh: url.searchParams.get('fresh') === '1' });
        // D454: a YouTube output whose key for the size it streams at is missing (after the move to 1080p): one sentence
        let sizeKeys = [];
        try { sizeKeys = missingSizeKeys(readSetup(opts.dataDir).setup, Object.fromEntries((st.outputs ?? []).map((x) => [x.id, x.key?.present === true]))); } catch { sizeKeys = []; }
        return json(res, 200, { ...st, ...(sizeKeys.length ? { sizeKeys } : {}), job: c.currentJob() });
      } catch (e) { return connectFail(res, e); }
    }
    if (req.method === 'GET' && route === '/ui/api/youtube/events') return ytEventsRoute(req, res, route, null); // D386
    if (req.method === 'GET' && await setupUpdate.handle('GET', route, res, url)) return undefined; // Update available (2026-11-18)
    if (req.method === 'GET' && downloads && await downloads.handle('GET', route, res, null)) return undefined; // download manager (2026-11-19)
    if (req.method === 'GET' && storage && await storage.handle('GET', route, res, null, url)) return undefined; // storage manager (D469)
    if (req.method === 'GET' && await ytPresets.handle('GET', route, null, res)) return undefined; // D388
    if (req.method === 'GET' && await goLive.handle('GET', route, null, res, url)) return undefined; // D389
    if (req.method === 'GET' && YT_GET_ROUTES.includes(route)) return ytRoutes.handle(req, res, route, null, url); // D388
    if (route.startsWith('/ui/api/growth') && !growthOn()) return json(res, 404, { error: 'growth-off' });
    if (route.startsWith('/ui/api/posts') && !postingOn()) return json(res, 404, { error: 'posting-off' });
    if (route.startsWith('/ui/api/bots') && !botsOn()) return json(res, 404, { error: 'bot-manager-off' });
    if (req.method === 'GET' && route === '/ui/api/bots') {
      try { return json(res, 200, { bots: await bots.statusAll() }); } catch { return json(res, 502, { error: 'bots-error' }); }
    }
    if (route.startsWith('/ui/api/learning/')) {
      // LL3 review of low-confidence reads (D340, flag learning-review): list, frame, confirm. Local files only.
      if (!flags || !flags.isOn('learning-review')) return json(res, 404, { error: 'learning-review-off' });
      if (typeof opts.dataDir !== 'string') return json(res, 404, { error: 'no-data-dir' });
      const review = createReview({ dataDir: opts.dataDir });
      if (req.method === 'GET' && route === '/ui/api/learning/review') {
        try { return json(res, 200, await review.list()); } catch { return json(res, 500, { error: 'review-failed' }); }
      }
      if (req.method === 'GET' && route === '/ui/api/learning/frame') {
        const buf = await review.frame(url.searchParams.get('session') ?? '', url.searchParams.get('id') ?? '');
        return buf ? json(res, 200, { jpeg: buf.toString('base64') }) : json(res, 404, { error: 'no-frame' });
      }
    }
    if (req.method === 'GET' && route === '/ui/api/posts') {
      // D300: each post carries its auto-upload queue state; `queue` is the plain-language summary (e.g. not signed in to YouTube).
      let qs = new Map(); let queue = null; let igs = {};
      // D444: each post's Instagram Reels state (instagram-queue.json), with the reason in plain words.
      if (typeof opts.dataDir === 'string') { try { igs = readInstagramStates(opts.dataDir); } catch { igs = {}; } }
      const withIg = (p, o) => (Object.hasOwn(igs, p.id) ? { ...o, instagram: { ...igs[p.id], reasonText: igReasonText(igs[p.id].reason) } } : o);
      if (typeof opts.dataDir === 'string') {
        try { qs = new Map(createUploadQueue(path.join(opts.dataDir, 'posting', QUEUE_NAME)).items().map((i) => [i.id, i])); queue = readQueueSummary(opts.dataDir, flags); } catch { /* the list still works */ }
      }
      return json(res, 200, { posts: posting.list().map((p) => { const q = qs.get(p.id); const url = p.videoId ? `https://youtu.be/${p.videoId}` : null; return withIg(p, q ? { ...p, videoUrl: url, queueState: q.state, queueAttempts: q.attempts, queueNextAt: q.nextAt, queueReason: q.reason, queueReasonText: reasonText(q.reason), queuePublishAt: shownPublishAt(q) } : { ...p, videoUrl: url }); }), queue });
    }
    if (req.method === 'GET' && route === '/ui/api/posts/auto/preview') {
      // Read-only dry run: what the rules WOULD queue, with rendered text and skip reasons. No write, no request to Google.
      try {
        const rulesFile = rulesSrc.file();
        const rules = rulesSrc.get();
        let profile = {};
        try { if (opts.profileFile && existsSync(opts.profileFile)) profile = JSON.parse(readFileSync(opts.profileFile, 'utf8')); } catch { /* placeholders show as unresolved */ }
        const log = typeof opts.dataDir === 'string' ? createAutoLog(path.join(opts.dataDir, 'posting', AUTO_LOG_NAME)).list() : [];
        return json(res, 200, await previewRules({ dataDir: opts.dataDir, rules, rulesFile, profile, log, flagOn: !!flags && flags.isOn(AUTO_FLAG), now: () => new Date(now()), outputsStatus: streamOnly(ytOutputsStatus), scheduleOn: !!flags && flags.isOn(SCHEDULE_FLAG), scheduleFile: opts.scheduleFile }));
      } catch { return json(res, 200, { error: 'preview-unavailable', queued: [], skipped: [] }); }
    }
    if (req.method === 'GET' && route === '/ui/api/clips/recordings') { // recent recordings with no finished run (names, sizes, whether V exists; no paths)
      if (typeof opts.dataDir !== 'string') return json(res, 404, { error: 'no-data-dir' });
      try { return json(res, 200, { recordings: listRecordings({ folder: recordingsDir(), dataDir: opts.dataDir }).map((r) => ({ name: r.name, hasV: !!r.v, at: Math.round(r.at), sizeMb: Math.round(r.size / 1048576) })) }); } catch { return json(res, 500, { error: 'recordings-unreadable' }); }
    }
    if (req.method === 'GET' && route === '/ui/api/recordings/report') return recordingsReport(res);
    if (req.method === 'GET' && route === '/ui/api/recordings/keep') {
      // D403 Settings > Clips > Recordings: the recordings Ujwalam made clips from, whether each may be deleted now (or
      // why not) and whether it is on the Keep for labelling list. Read only.
      if (typeof opts.dataDir !== 'string') return json(res, 404, { error: 'no-data-dir' });
      try {
        const keepList = readKeepList(opts.dataDir);
        const sessions = cleanupPlan({ dataDir: opts.dataDir, folder: recordingsDir(), keepList: { all: false, names: new Set() }, longOn: !!flags && flags.isOn('long-highlights-video') })
          .map((s) => ({ name: s.name, hasV: !!s.v, reason: s.reason, keep: keepList.all || keepList.names.has(s.name.toLowerCase()) }));
        return json(res, 200, { sessions, keepUnreadable: keepList.all, flag: !!flags && flags.isOn(CLEANUP_FLAG) });
      } catch { return json(res, 500, { error: 'recordings-unreadable' }); }
    }
    if (req.method === 'GET' && route === '/ui/api/posts/auto/settings') {      // D375 Settings > Posting & growth > Auto-post: the card's values, defaults, limits and quota fit. Read only.
      if (typeof opts.dataDir !== 'string') return json(res, 404, { error: 'no-data-dir' });
      try {
        const on = (id) => !!flags && flags.isOn(id);
        return json(res, 200, { ...readAutoPostSettings(opts.dataDir), flags: { autoPost: on(AUTO_FLAG), schedule: on(SCHEDULE_FLAG), deleteUploaded: on(DELETE_FLAG) } });
      } catch { return json(res, 500, { error: 'settings-unreadable' }); }
    }
    if (req.method === 'GET' && route === '/ui/api/posts/growth-suggestion') {
      // PT4 (D410): one growth-led schedule suggestion from the stored AN1 numbers (flag growth, read only towards YouTube;
      // nothing is fetched here). Only the suggestion record is written; the schedule changes only on Apply.
      if (typeof opts.dataDir !== 'string') return json(res, 404, { error: 'no-data-dir' });
      if (!growthOn()) return json(res, 200, { enabled: false, why: 'growth-off', record: null });
      let prefsOn = true; try { prefsOn = readPrefs(opts.dataDir).prefs.growthSuggestions !== false; } catch { prefsOn = true; }
      if (!prefsOn) return json(res, 200, { enabled: false, why: 'suggestions-off', record: readGrowthRecord(opts.dataDir)?.status === 'applied' ? readGrowthRecord(opts.dataDir) : null });
      let store;
      try {
        const cfg = loadTimingConfig();
        // Codex (D410): the fingerprinted text must be the text the schedule was loaded from. Read it before and after
        // loading; a change in between means a save raced this read, so no suggestion is made from a mixed view.
        const readSource = () => { try { return readFileSync(userScheduleFile(opts.dataDir), 'utf8'); } catch { return null; } };
        const source = readSource();
        const sched = scheduleConfigFor(opts.dataDir);
        if (readSource() !== source) return json(res, 409, { error: 'schedule-changed' });
        store = openGrowthStore(path.join(opts.dataDir, GROWTH_DB));
        const videos = growthView(store, now()).videos;
        const analysis = analyseTiming({ videos, cfg, schedule: sched, source, tz: sched.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone });
        const record = refreshSuggestion({ dataDir: opts.dataDir, analysis, cfg, now: now() });
        return json(res, 200, { enabled: true, count: analysis.count, minPosts: analysis.minPosts, reason: analysis.reason, byBand: analysis.byBand, record: record ? publicRecord(record) : null });
      } catch { return json(res, 500, { error: 'suggestion-unavailable' }); } finally { try { store?.close(); } catch { /* closed */ } }
    }
    if (req.method === 'GET' && route === '/ui/api/posts/prefs') {      // PT5 (D410) Settings > Posting & growth: post text, kind shares, growth suggestions. Read only.
      if (typeof opts.dataDir !== 'string') return json(res, 404, { error: 'no-data-dir' });
      try { return json(res, 200, readPrefs(opts.dataDir)); } catch { return json(res, 500, { error: 'settings-unreadable' }); }
    }
    if (req.method === 'GET' && route === '/ui/api/posts/auto/rules') {      // user 2026-11-20 "What gets posted": the rules in use, unchanged, plus what stops uploads (never silent). Read only.
      if (typeof opts.dataDir !== 'string') return json(res, 404, { error: 'no-data-dir' });
      const on = (id) => !!flags && flags.isOn(id);
      let view;
      try { view = readRulesEditor(opts.dataDir); } catch { return json(res, 500, { error: 'rules-unreadable' }); }
      const notices = [];
      if (on(AUTO_FLAG)) {
        if (view.notice) notices.push(view.notice);
        const auth = youtubeAuth();
        let st = { signedIn: false, hasClient: false };
        try { st = (await auth.status?.()) ?? st; } catch { /* shown as not signed in */ }
        if (st.hasClient === false) notices.push(NOTICE_TEXT['no-oauth-client']);
        else if (st.signedIn !== true) notices.push(NOTICE_TEXT['not-signed-in']);
        // The read scope needs a token refresh (a Google call), so the card shows what the upload pass last found instead.
        let chain = null;
        try { chain = readTaskFiles(opts.dataDir, now()).find((t) => t.id === NOTICE_TASK) ?? null; } catch { chain = null; }
        if (chain && !notices.includes(chain.title)) notices.push(chain.title);
      }
      return json(res, 200, { ...view, autoPostOn: on(AUTO_FLAG), notices });
    }
    if (req.method === 'GET' && route === '/ui/api/posts/auto/schedule') {
      // D375 "Next posting times": the channel's scheduled posts, the queue's times and the next free slots. fresh=1 reads
      // the channel again (read-only scope, at most every 10 minutes); otherwise the times saved at the chain's last read.
      if (typeof opts.dataDir !== 'string') return json(res, 404, { error: 'no-data-dir' });
      const t = now();
      let channel = null; let liveError = null; let liveDetail = null;
      if (url.searchParams.get('fresh') === '1') {
        if (!channelRead || t - channelRead.at >= CHANNEL_READ_EVERY_MS) {
          // D540: the result (and the reader's own message) is kept as the channel's last read, for the Posting status card
          const noteRead = (r) => { try { createUploadQueue(path.join(opts.dataDir, 'posting', QUEUE_NAME), now).setLastReadOf(MAIN_CHANNEL, r); } catch { /* the card only */ } };
          channelRead = { at: t, promise: (async () => readChannelForPreview({ dataDir: opts.dataDir, auth: youtubeAuth(), fetchImpl: opts.youtube?.fetchImpl ?? fetch, nowMs: t }))()
            .then((c) => {
              noteRead(c.truncated ? { ok: false, code: 'schedule-read-incomplete', detail: 'stopped at the page limit with more uploads left' } : { ok: true, code: null, detail: null });
              return { channel: c };
            }, (e) => {
              const code = String(e?.code ?? 'schedule-read-failed').slice(0, 40);
              const detail = typeof e?.message === 'string' && e.message && e.message !== code ? e.message.slice(0, 200) : null;
              noteRead({ ok: false, code, detail });
              return { error: code, detail };
            }) };
        }
        const r = await channelRead.promise;
        channel = r.channel ?? null; liveError = r.error ?? null; liveDetail = r.detail ?? null;
      }
      const count = Number(url.searchParams.get('count') ?? 10);
      // Fifth Codex review (D409): a stuck posting lock (crash-left claim, both owners dead) is shown with its one-click clear.
      let stuck = null; try { const s = stuckLock(opts.dataDir, opts.procStart ? { procStart: opts.procStart } : {}); stuck = s ? { id: s.id } : null; } catch { stuck = null; }
      try {
        const pv = schedulePreview(opts.dataDir, { nowMs: t, count: Number.isFinite(count) ? count : 10, channel });
        // brief=1 (the Settings line, SM1): counts and the next time instead of every row; the list lives in the scheduling manager.
        if (url.searchParams.get('brief') === '1') {
          const times = [...pv.queue.map((q) => Date.parse(q.publishAt)), ...pv.channel.map((c) => Date.parse(c))].filter(Number.isFinite).sort((x, y) => x - y);
          const { queue, channel: ch, next, ...rest } = pv;
          return json(res, 200, { ...rest, queueCount: queue.length, channelCount: ch.length, nextAt: times.length ? new Date(times[0]).toISOString() : null, liveError, liveDetail, stuckLock: stuck });
        }
        return json(res, 200, { ...pv, liveError, liveDetail, stuckLock: stuck });
      } catch { return json(res, 500, { error: 'schedule-unavailable' }); }
    }
    if (req.method === 'GET' && route === '/ui/api/posts/schedule/list') {
      // SM1-SM4 scheduling manager: every scheduled post as one flat list (YouTube queue, Instagram queue, the channel's own
      // scheduled times). brief=1 sends only the counts and the next time (the Settings line). Read only; no network.
      if (typeof opts.dataDir !== 'string') return json(res, 404, { error: 'no-data-dir' });
      try { return json(res, 200, scheduleManagerView(opts.dataDir, { posts: url.searchParams.get('brief') === '1' || !posting ? [] : posting.list(), nowMs: now(), brief: url.searchParams.get('brief') === '1', channel: /^(main|ch-[a-z0-9]{6,12})$/.test(url.searchParams.get('channel') ?? '') ? url.searchParams.get('channel') : '' })); } catch { return json(res, 500, { error: 'schedule-unavailable' }); }
    }
    if (req.method === 'GET' && route === '/ui/api/posts/plan') {
      // D530 posting plan: per platform, what went out today and this week (marked and confirmed), what waits, what failed,
      // how far ahead it is scheduled and when it runs out at the current pace; plus the status strip line. Files only.
      if (typeof opts.dataDir !== 'string') return json(res, 404, { error: 'no-data-dir' });
      try { return json(res, 200, postingPlan(opts.dataDir, { nowMs: now() })); } catch { return json(res, 500, { error: 'plan-unavailable' }); }
    }
    if (req.method === 'GET' && route === '/ui/api/posts/posting-status') {
      // D540 Posting status card: per platform the next post (or why it is held), YouTube's source and last channel read,
      // Instagram's pacing for today, and a line after a long close. Files only, no network.
      if (typeof opts.dataDir !== 'string') return json(res, 404, { error: 'no-data-dir' });
      let rules = null; try { rules = rulesSrc.get(); } catch { rules = null; }
      try {
        const s = postingStatus(opts.dataDir, { nowMs: now(), rules, igOn: !!flags && flags.isOn(IG_FLAG), startedAt: opts.startedAt ?? serverStartedAt,
          monitorOn: !flags || flags.isOn(MONITOR_FLAG), ...(opts.monitorView ? { monitorView: opts.monitorView } : {}) });
        return json(res, 200, { ...s, autoPostOn: !!flags && flags.isOn(AUTO_FLAG) });
      } catch { return json(res, 500, { error: 'status-unavailable' }); }
    }
    if (req.method === 'GET' && route === '/ui/api/posts/dashboard-link') {
      // D540 M2 "Open dashboard": the posting monitor's one-time dashboard link (its file in the data folder), only while
      // the monitor runs. The link is handed to the page and never logged. Files only.
      if (typeof opts.dataDir !== 'string') return json(res, 404, { error: 'no-data-dir' });
      let running = false; try { running = (opts.monitorView ?? monitorView)(opts.dataDir, { nowMs: now() }).running === true; } catch { running = false; }
      const link = running ? readDashboardLink(opts.dataDir, { nowMs: now(), ...(opts.dashboardPidAlive ? { pidAlive: opts.dashboardPidAlive } : {}) }) : null;
      if (link?.tooOld) return json(res, 409, { error: 'dashboard-link-old', text: 'The dashboard link is being renewed. Try again in a few seconds.' });
      return link?.url ? json(res, 200, { url: link.url }) : json(res, 409, { error: 'dashboard-off', text: 'The posting dashboard is not running: the posting monitor is off or still starting.' });
    }
    if (req.method === 'GET' && route === '/ui/api/posts/analytics') {
      // D540 M3: the posting monitor's analytics status per platform (its database opened read only) and a Connect again
      // in progress. Files only, no network.
      if (typeof opts.dataDir !== 'string') return json(res, 404, { error: 'no-data-dir' });
      let v = null; try { v = readAnalyticsView(opts.dataDir); } catch { v = null; }
      dropStaleChoice();
      return json(res, 200, { platforms: v?.platforms ?? [], reconnect: { ...reconnect } });
    }
    if (req.method === 'GET' && route === '/ui/api/posts/auto') {
      // Read-only: the auto-post mode and what a run would do now. Enabling stays a flag; nothing is changed here.
      const rulesFile = rulesSrc.file();
      try {
        const rules = rulesSrc.get();
        const mode = describeMode({ flagOn: !!flags && flags.isOn(AUTO_FLAG), rules });
        const log = typeof opts.dataDir === 'string' ? createAutoLog(path.join(opts.dataDir, 'posting', AUTO_LOG_NAME)).list() : [];
        return json(res, 200, { mode, rulesFile, plan: planAuto({ posts: posting.list(), rules: rules.rules, autoUpload: rules.autoUpload, log, now: new Date(now()), maxUploadsPerDay: rules.maxUploadsPerDay ?? null, unscoredFloor: rankerMinScore() }).filter((x) => x.action !== 'skip' || x.reason === 'max-per-day') });
      } catch { return json(res, 200, { mode: { enabled: false, flagOn: false, autoUpload: false, ruleCount: 0, privacy: 'private', error: 'rules-unreadable' }, rulesFile, plan: [] }); }
    }
    if (route.startsWith('/ui/api/growth/mix') && !mixOn()) return json(res, 404, { error: 'self-learning-off' });
    if (req.method === 'GET' && route === '/ui/api/growth/mix') {
      // Read only: the mix in use, why it is (not) applied, the numbers behind it, the change log and the weekly report text.
      try { const v = await mixView(mixIo()); return json(res, 200, { ...v, report: mixReport(v, opts.learning?.cfg) }); } catch { return json(res, 500, { error: 'mix-failed' }); }
    }
    if (req.method === 'GET' && route === '/ui/api/growth') {
      // Numbers per posted video + the sign-in state. Never a token; the store is opened per call and closed again.
      let st = { signedIn: false, hasClient: false };
      try { st = await (opts.growth?.auth ?? youtubeAuth()).status?.() ?? st; } catch { /* shown as not signed in */ }
      const store = openGrowthStore(path.join(opts.dataDir, GROWTH_DB));
      try { return json(res, 200, { ...growthView(store, now()), signedIn: st.signedIn === true, hasClient: st.hasClient === true, busy: growthBusy }); } catch { return json(res, 500, { error: 'growth-failed' }); } finally { store.close(); }
    }
    if (req.method === 'GET' && route === '/ui/api/posts/media') return postMedia(req, res, url);
    if (req.method === 'GET' && await igRoutes.handle('GET', route, null, res, json)) return undefined; // D444
    if (req.method === 'GET' && liveExtras && await liveExtras.handle('GET', route, { for: url.searchParams.get('for') ?? '' }, res, json)) return undefined; // D447
    if (req.method === 'GET' && elementsRoutes && await elementsRoutes.handle('GET', route, {}, res, json)) return undefined; // D463
    if (req.method === 'GET' && await chRoutes.handle('GET', route, null, res, json)) return undefined; // YM6
    if (req.method === 'GET' && route === '/ui/api/posts/youtube/status') {
      try { const st = await youtubeAuth().status(); return json(res, 200, { signedIn: st.signedIn === true, hasClient: st.hasClient === true }); } catch { return json(res, 502, { error: 'youtube-status-failed' }); }
    }
    if (req.method === 'GET' && await settingsRoutes.handle('GET', route, null, res)) return undefined; // D327 pages
    if (req.method === 'GET' && await goLivePlatforms.handle('GET', route, null, res)) return undefined; // D520 Go live platforms
    if (req.method === 'GET' && await streamPresets.handle('GET', route, null, res)) return undefined; // D486 stream presets
    if (req.method === 'GET' && await sceneBuilderRoutes.handle('GET', route, null, res)) return undefined; // Q4 G
    if (req.method === 'GET' && await audioRoutes.handle('GET', route, null, res)) return undefined; // D393 mixer Add audio
    if (req.method === 'GET' && await spokenChatRoutes.handle('GET', route, null, res)) return undefined; // D450 spoken chat
    if (req.method === 'GET' && await camPop.handle('GET', route, null, res)) return undefined; // D487 camera pops
    if (req.method === 'GET' && await autoScenes.handle('GET', route, null, res)) return undefined; // D511 automatic scenes
    if (req.method === 'GET' && await autoTheme.handle('GET', route, null, res)) return undefined; // D523 stream theme
    if (req.method === 'GET' && await overlayPreview.handle('GET', route, url.searchParams, res)) return undefined; // D527 Settings previews
    if (req.method === 'GET' && await pluginRoutes.handle('GET', route, null, res)) return undefined; // D512 plugin download
    if (req.method === 'GET' && await moveLayers.handle('GET', route, null, res)) return undefined; // MV1 Move layers
    if (req.method === 'GET' && await liveFxRoutes.handle('GET', route, null, res)) return undefined; // D493 game effects
    if (req.method === 'GET' && chatLayerRoutes && await chatLayerRoutes.handle('GET', route, null, res, url.searchParams)) return undefined; // D535 chat layer
    if (req.method === 'GET' && trLooks && await trLooks.handle('GET', route, null, res, url.searchParams)) return undefined; // D517 L1
    if (req.method === 'GET' && fxLooks && await fxLooks.handle('GET', route, null, res, url.searchParams)) return undefined; // D517 L2
    if (req.method === 'GET' && chatLooks && await chatLooks.handle('GET', route, null, res, url.searchParams)) return undefined; // D517 L3
    if (req.method === 'GET' && missionLooks && await missionLooks.handle('GET', route, null, res, url.searchParams)) return undefined; // D517 L4
    if (req.method === 'GET' && reelLooks && await reelLooks.handle('GET', route, null, res, url.searchParams)) return undefined; // D517 L5
    if (req.method === 'GET' && looksRoutes && await looksRoutes.handle('GET', route, null, res, url.searchParams)) return undefined; // D517 Looks
    if (req.method === 'GET' && assistantRoutes && await assistantRoutes.handle('GET', route, null, res)) return undefined; // D518 Ask AI
    if (req.method === 'GET' && await mascotRoutes.handle('GET', route, null, res)) return undefined; // Stream mascots
    if (req.method === 'GET' && await chatSpotlightRoutes.handle('GET', route, null, res)) return undefined; // D507 Chat Spotlight
    if (req.method === 'GET' && await wordSlamRoutes.handle('GET', route, null, res)) return undefined; // D522 Chat Word Slam
    if (req.method === 'GET' && await luckyDrawRoutes.handle('GET', route, null, res)) return undefined; // D526 CODM lucky draw
    if (req.method === 'GET' && await voiceRoutes.handle('GET', route, null, res)) return undefined; // D458 character voice
    if (req.method === 'GET' && await musicRoutes.handle('GET', route, null, res)) return undefined; // MU2 scene music
    if (req.method !== 'POST') return text(res, 405, 'method-not-allowed');
    // Mutating: Origin == our origin, CSRF header (timing-safe), JSON body.
    if (req.headers.origin !== origin) return text(res, 403, 'bad-origin');
    const h = req.headers[CSRF_HEADER];
    if (typeof h !== 'string' || !sameSecret(h, s.csrf)) return text(res, 403, 'bad-csrf');
    const body = await readBody(req, res);
    if (body === null) return undefined;
    if (route === '/ui/api/posts/analytics/use-channel') {
      // the user's one click on "Use this channel for posting" (D332: no typed confirmation)
      if (reconnect.running || using) return json(res, 409, { error: 'reconnect-running', text: 'Google is already open in your browser. Finish the sign-in there.' });
      const USE_TEXT = {
        'reconnect-channel-unconfirmed': RECONNECT_TEXT['reconnect-channel-unconfirmed'],
        'reconnect-check-failed': 'The saved sign-in could not be checked; nothing changed. Click Use this channel for posting again.',
        'reconnect-nothing-to-use': 'Nothing to use: click Connect again first.',
        'reconnect-other-channel': RECONNECT_TEXT['reconnect-other-channel'],
        'reconnect-saved-works': 'The saved posting sign-in works again; nothing changed.',
      };
      try { await useChosenChannel(); } catch (e) {
        const code = USE_TEXT[e?.code] ? e.code : 'reconnect-save-failed';
        const t = USE_TEXT[code] ?? 'The sign-in could not be saved; nothing changed. Click Connect again.';
        // a Connect again started meanwhile keeps its own status
        if (!reconnect.running) reconnect = { running: false, error: code, doneAt: null, text: t };
        return json(res, 409, { error: code, text: t });
      }
      ytAuth = opts.youtube?.auth ?? null;
      const ok = 'This channel now posts. Statistics are read again within a few minutes.';
      if (!reconnect.running) reconnect = { running: false, error: null, text: ok, doneAt: new Date(now()).toISOString() };
      return json(res, 200, { ok: true, text: ok });
    }
    if (route === '/ui/api/posts/analytics/reconnect-youtube') {
      // D540 M3 "Connect again": runs on the user's click only; the answer comes later (GET /ui/api/posts/analytics).
      if (reconnect.running || using) return json(res, 409, { error: 'reconnect-running', text: 'Google is already open in your browser. Finish the sign-in there.' });
      reconnect = { running: true, error: null, doneAt: null };
      clearChoice();
      const p = (async () => {
        try { await reconnectMain(); ytAuth = opts.youtube?.auth ?? null; reconnect = { running: false, error: null, text: 'Connected again. Statistics are read again within a few minutes.', doneAt: new Date(now()).toISOString() }; } catch (e) {
          const code = typeof e?.code === 'string' && /^[a-z0-9-]{1,40}$/.test(e.code) ? e.code : 'sign-in-failed';
          reconnect = code === 'reconnect-choose-channel'
            ? { running: false, error: code, doneAt: null, choose: { title: e.title || 'this channel' },
              text: `Google signed in as "${e.title || 'this channel'}". The saved posting sign-in no longer works and no video Ujwalam posted shows which channel is the posting one. Click Use this channel for posting if this is it; otherwise click Connect again and pick the posting channel.` }
            : { running: false, error: code, text: reconnectText(code), doneAt: null };
        }
      })();
      opts.analyticsReconnect?.settled?.(p); // test seam: the sign-in's end, awaited instead of polled
      return json(res, 202, { ok: true, text: 'Google opened in your browser. Sign in with the main channel and allow reading statistics, then come back here.' });
    }
    if (await settingsRoutes.handle('POST', route, body, res)) return undefined;
    if (await goLivePlatforms.handle('POST', route, body, res)) return undefined; // D520
    if (await streamPresets.handle('POST', route, body, res)) return undefined; // D486
    if (await sceneBuilderRoutes.handle('POST', route, body, res)) return undefined;
    if (await audioRoutes.handle('POST', route, body, res)) return undefined;
    if (await spokenChatRoutes.handle('POST', route, body, res)) return undefined;
    if (await camPop.handle('POST', route, body, res)) return undefined; // D487
    if (await autoScenes.handle('POST', route, body, res)) return undefined; // D511
    if (await autoTheme.handle('POST', route, body, res)) return undefined; // D523 stream theme
    if (await pluginRoutes.handle('POST', route, body, res)) return undefined; // D512 plugin download
    if (await moveLayers.handle('POST', route, body, res)) return undefined; // MV1 Move layers
    if (await liveFxRoutes.handle('POST', route, body, res)) return undefined; // D493
    if (chatLayerRoutes && await chatLayerRoutes.handle('POST', route, body, res)) return undefined; // D535 chat layer
    if (trLooks && await trLooks.handle('POST', route, body, res)) return undefined; // D517 L1
    if (fxLooks && await fxLooks.handle('POST', route, body, res)) return undefined; // D517 L2
    if (chatLooks && await chatLooks.handle('POST', route, body, res)) return undefined; // D517 L3
    if (missionLooks && await missionLooks.handle('POST', route, body, res)) return undefined; // D517 L4
    if (reelLooks && await reelLooks.handle('POST', route, body, res)) return undefined; // D517 L5
    if (looksRoutes && await looksRoutes.handle('POST', route, body, res)) return undefined; // D517 Looks
    if (assistantRoutes && await assistantRoutes.handle('POST', route, body, res)) return undefined; // D518 Ask AI
    if (await mascotRoutes.handle('POST', route, body, res)) return undefined; // Stream mascots
    if (await chatSpotlightRoutes.handle('POST', route, body, res)) return undefined; // D507 Chat Spotlight
    if (await wordSlamRoutes.handle('POST', route, body, res)) return undefined; // D522 Chat Word Slam
    if (await luckyDrawRoutes.handle('POST', route, body, res)) return undefined; // D526 CODM lucky draw
    if (await voiceRoutes.handle('POST', route, body, res)) return undefined;
    if (await musicRoutes.handle('POST', route, body, res)) return undefined;
    if (await deviceRoutes.handle('POST', route, body, res)) return undefined;

    if (route === '/ui/api/edits/undo' || route === '/ui/api/edits/redo') {
      // Not while live (D238): undo there is the inspector's job. Fresh host.status, fail closed.
      let hs = null;
      try { hs = await host.call('host.status', {}); } catch { hs = null; }
      const undo = route.endsWith('/undo');
      // D517 L4 (review MED 3): a scene look step undoes and redoes on air, as the scene look itself does (D332)
      const onAir = (undo ? history.peekUndo() : history.peekRedo())?.method === 'scene.look';
      if (!hs || (hs.live !== false && !onAir)) return json(res, 409, { error: hs ? 'live-locked' : 'host-unavailable', edits: history.state() });
      await syncPreviewEdits(hs);
      const e = undo ? history.peekUndo() : history.peekRedo();
      if (!e) return json(res, 409, { error: undo ? 'nothing-to-undo' : 'nothing-to-redo', edits: history.state() });
      if (e.method === 'scene.look') {
        const side = undo ? 'before' : 'after';
        const set = [];
        for (const it of e.items) {
          try { await host.call('layers.setEffects', { scene: e.scene, layer: it.layer, effects: it[side].effects }); set.push(it); } catch (err) {
            for (const d of set) await host.call('layers.setEffects', { scene: e.scene, layer: d.layer, effects: d[undo ? 'after' : 'before'].effects }).catch(() => {});
            history.clear();
            broadcast('edits', history.state());
            return json(res, 409, { error: 'edit-gone', detail: String(err?.code ?? err?.message ?? 'error').slice(0, 80), edits: history.state() });
          }
        }
        if (undo) history.commitUndo(); else history.commitRedo();
        let saved = false;
        if (projectSync && host.describe().kind === 'host') for (const it of e.items) saved = projectSync.record('layers.setEffects', { scene: e.scene, layer: it.layer, effects: it[side].effects }) || saved;
        broadcast('edits', history.state());
        broadcast('layers', { source: undo ? 'undo' : 'redo', edit: { scene: e.scene, canvas: null, layer: e.items[0]?.layer ?? null } });
        return json(res, 200, { ok: true, method: e.method, scene: e.scene, layers: e.items.length, edits: history.state(), ...(saved ? { saved: 'pending' } : {}) });
      }
      if (e.method === 'elements.removeCopies') {
        const applied = !elementsRoutes ? { error: 'elements unavailable' }
          : undo ? await elementsRoutes.restoreElements(e.removed) : await elementsRoutes.removeElements(e.removed.map((x) => x.element.id));
        if (!applied?.ok) {
          history.clear();
          broadcast('edits', history.state());
          return json(res, 409, { error: 'edit-gone', detail: String(applied?.error ?? 'error').slice(0, 80), edits: history.state() });
        }
        if (undo) history.commitUndo(); else history.commitRedo();
        broadcast('edits', history.state());
        broadcast('elements', { source: undo ? 'undo' : 'redo', edit: null });
        return json(res, 200, { ok: true, method: e.method, elements: e.removed.length, edits: history.state() });
      }
      if (e.method === 'elements.setPlacements') {
        const items = e.items.map((x) => ({ elementId: x.elementId, placements: (undo ? x.before : x.after)?.placements }));
        const applied = elementsRoutes ? await elementsRoutes.applyStoredPlacements(items) : { error: 'elements unavailable' };
        if (!applied?.ok) {
          history.clear();
          broadcast('edits', history.state());
          return json(res, 409, { error: 'edit-gone', detail: String(applied?.error ?? 'error').slice(0, 80), edits: history.state() });
        }
        if (undo) history.commitUndo(); else history.commitRedo();
        for (const cv of new Set(items.flatMap((x) => Object.keys(x.placements ?? {})))) await elementsRoutes.syncPreviewBoxes(cv);
        broadcast('edits', history.state());
        broadcast('elements', { source: undo ? 'undo' : 'redo', edit: null });
        return json(res, 200, { ok: true, method: e.method, elements: items.length, edits: history.state() });
      }
      if (e.method === 'elements.setPlacement') {
        const target = undo ? e.before : e.after;
        if (!elementsRoutes) {
          history.clear();
          broadcast('edits', history.state());
          return json(res, 409, { error: 'edit-gone', detail: 'elements unavailable', edits: history.state() });
        }
        const applied = await elementsRoutes.applyStoredPlacement(e.elementId, target?.placements);
        if (!applied?.ok) {
          history.clear();
          broadcast('edits', history.state());
          return json(res, 409, { error: 'edit-gone', detail: String(applied?.error ?? 'error').slice(0, 80), edits: history.state() });
        }
        if (undo) history.commitUndo(); else history.commitRedo();
        for (const cv of Object.keys(target?.placements ?? {})) await elementsRoutes.syncPreviewBoxes(cv);
        broadcast('edits', history.state());
        broadcast('elements', { source: undo ? 'undo' : 'redo', edit: { elementId: e.elementId, canvas: e.canvas ?? null } });
        return json(res, 200, { ok: true, method: e.method, elementId: e.elementId, ...(e.canvas ? { canvas: e.canvas } : {}), edits: history.state() });
      }
      const params = paramsOf(e, undo ? 'before' : 'after');
      try { await host.call(e.method, params); } catch (err) {
        // The layer or scene is gone (or the host refused): this edit cannot be undone any more; drop the history.
        history.clear();
        broadcast('edits', history.state());
        return json(res, 409, { error: 'edit-gone', detail: String(err?.code ?? err?.message ?? 'error').slice(0, 80), edits: history.state() });
      }
      if (undo) history.commitUndo(); else history.commitRedo();
      const saved = projectSync && host.describe().kind === 'host' ? projectSync.record(e.method, params) : false;
      broadcast('edits', history.state());
      broadcast('layers', { source: undo ? 'undo' : 'redo', edit: { scene: e.scene, canvas: e.canvas ?? null, layer: e.layer } });
      return json(res, 200, { ok: true, method: e.method, scene: e.scene, layer: e.layer, edits: history.state(), ...(saved ? { saved: 'pending' } : {}) });
    }
    if (route === '/ui/api/settings') return settingsRoute(res, body);
    if (route === '/ui/api/montage-music') { if (!montageMusic) return json(res, 404, { error: 'no-data-dir' }); const r = await montageMusic.run(body); return json(res, r.status, r.body); } // D414
    if (route === '/ui/api/looks') { if (!userLooks) return json(res, 404, { error: 'no-data-dir' }); const r = await userLooks.run(body); return json(res, r.status, r.body); } // RL5
    if (route === '/ui/api/reel-styles') { if (!reelStyles) return json(res, 404, { error: 'no-data-dir' }); const r = await reelStyles.run(body); return json(res, r.status, r.body); } // RS3
    if (route === '/ui/api/clips/answer') return clipAnswer(res, body);
    if (route === '/ui/api/beatdrop/retake' || route === '/ui/api/beatdrop/play' || route === '/ui/api/beatdrop/open') {
      if (!beatdropReview) return json(res, 404, { error: 'no-data-dir' });
      const r = route.endsWith('retake') ? beatdropReview.retake(body) : route.endsWith('play') ? beatdropReview.play(body) : beatdropReview.open(body);
      return json(res, r.status, r.body);
    } // BD7b
    if (route === '/ui/api/clips/again') return clipsAgain(res, body);
    if (route === '/ui/api/clips/make') return clipsMake(res, body);
    if (route === '/ui/api/recordings/report/retry') return recordingsRetry(res, body);
    if (route === '/ui/api/recordings/report/delete') return recordingsDelete(res, body);
    if (route === '/ui/api/tasks/stop') return stopTasks(res);
    if (route === '/ui/api/tasks/control') return taskControl(res, body); // D442
    if (route === '/ui/api/updates/apply') {
      // LU7 (D343): one click applies a waiting update (D332: no typed phrase, no "are you sure"). Only a logged-in page
      // or the studio window reaches this (session cookie, same origin, CSRF); the launcher decides (a host update is
      // never applied while a stream or recording runs).
      if (typeof body.id !== 'string' || !/^u\d{1,9}$/.test(body.id)) return json(res, 400, { error: 'bad-id' });
      if (!updatesLink) return json(res, 503, { error: 'no-launcher' });
      // An update of this server itself (LU6 E2E, D349): the swap's hand-over waits for every request in flight on the
      // front, this click included, so waiting for the result here would always end in kept-old. The click is answered
      // first (202, started); the swap starts once the answer has gone out. The page gets the new state from the new
      // server's event stream (it starts with the whole state, retry 500).
      const self = (() => { try { return updatesState()?.waiting?.find((w) => w.id === body.id)?.part === 'studio-ui'; } catch { return false; } })();
      if (self) {
        res.once('finish', () => setImmediate(() => {
          updatesLink.apply(body.id).then((r) => log(`[studio-ui] control page server update: ${r?.result ?? 'failed'}`), (e) => log(`[studio-ui] control page server update failed: ${e?.message ?? e}`));
        }));
        return json(res, 202, { result: 'started', reason: 'The control page server is being updated; this page reconnects in a few seconds.', updates: updatesState() });
      }
      const r = await updatesLink.apply(body.id);
      const ok = r.result === 'swapped';
      try { lastSnapshot = await snapshot(); broadcast('status', lastSnapshot); } catch { /* the next poll sends it */ }
      const why = r.reason ? String(r.reason).slice(0, 300) : null;
      return json(res, ok ? 200 : 409, { result: r.result, ...(why ? { reason: why } : {}), ...(ok ? {} : { error: String(r.result ?? 'failed').slice(0, 24), ...(why ? { detail: why } : {}) }), updates: updatesState() });
    }
    if (route === '/ui/api/quit/begin') return quitBegin(res);
    if (route === '/ui/api/quit/cancel') return quitCancel(res, body);
    if (route === '/ui/api/quit/commit') return quitCommit(res, body);
    if (route === '/ui/api/folders/open') {
      if (typeof opts.dataDir !== 'string') return json(res, 404, { error: 'no-data-dir' });
      if (typeof body.kind !== 'string' || !FOLDER_KEYS.includes(body.kind) || Object.keys(body).some((k) => k !== 'kind')) {
        return json(res, 400, { error: 'bad-params' });
      }
      const target = resolvedFolders(opts.dataDir, { settings: readSettings(opts.dataDir), recordingsDir: recordingsDir() })[body.kind];
      const r = safeResolveOpenDir(target, { createDir: true });
      if (!r.ok) return json(res, r.status, { error: r.error, ...(r.detail ? { detail: r.detail } : {}) });
      return openFolder(r.dir) ? json(res, 200, { ok: true, path: r.dir }) : json(res, 502, { error: 'open-failed' });
    }
    if (route === '/ui/api/clips/open') {
      if (typeof opts.dataDir !== 'string') return json(res, 404, { error: 'no-data-dir' });
      const r = safeResolveOpenDir(clipsFolder(opts.dataDir), { createDir: true });
      if (!r.ok) return json(res, r.status, { error: r.error, ...(r.detail ? { detail: r.detail } : {}) });
      return openFolder(r.dir) ? json(res, 200, { ok: true }) : json(res, 502, { error: 'open-failed' });
    }
    if (route === '/ui/api/project/structure') return structureEdit(res, body);
    if (route === '/ui/api/project/transition') return transitionEdit(res, body);
    if (route === '/ui/api/host') {
      const spec = typeof body.method === 'string' && Object.hasOwn(HOST_CALLS, body.method) ? HOST_CALLS[body.method] : null;
      if (!spec) return json(res, 400, { error: 'unknown-method' });
      const params = body.params ?? {};
      const bad = validate(spec.schema, params);
      if (bad) return json(res, 400, { error: bad });
      const needFlag = typeof spec.flagFor === 'function' ? spec.flagFor(params) : spec.flag;
      if (needFlag && !(flags && flags.isOn(needFlag))) return json(res, 404, { error: `${needFlag}-off` });
      if (START_METHODS.has(body.method) && isClosing()) return json(res, 409, CLOSING_REFUSAL);
      // D389: a "Help me write it" model call on its way is stopped at once (the model must not load while live; the
      // suggestion falls back to the smart fill).
      if (START_METHODS.has(body.method)) goLive.abortSuggest();
      if (spec.confirm || (live && spec.liveConfirm)) {
        // Stream and recording changes, and layout changes while live: the click is the decision (D332), so they run
        // now through the same path as before (closing lock, stop-wins generation, autosave).
        let summary = spec.summary; let ready = null; let warning = null;
        // Stop wins (Codex review of D332): a Start's stop generation is taken when the click arrives, before the
        // readiness and audio checks below await, so a Stop / End all clicked during those checks still wins.
        const startEpoch = body.method === 'stream.start' ? stopEpoch : null;
        const startGen = body.method === 'stream.start' && authority ? await authority.begin() : null;
        // Go-live readiness (flag readiness): run first. A failed item does not start the stream: the answer lists the
        // problems with a pending id for one "Go live anyway" click (logged as an override). Warnings never block.
        if (body.method === 'stream.start' && readinessOn()) {
          try { await instagramReconcile(); } catch { /* readiness reads the last known key state */ }
          try { ready = await readiness().run({ maxAgeMs: readiness().config?.goLiveMaxAgeMs ?? 0 }); } catch { ready = null; }
          if (!ready) return json(res, 503, { error: 'readiness-failed', detail: 'The readiness check could not run; switch the readiness flag off to go live without it.' });
          summary = `${spec.summary}.\n\n${readinessSummary(ready)}`;
        }
        // Pre-stream / pre-recording audio readiness (D297): a device sound that delivers nothing is named in the
        // answer (warning), so "Game audio missing" is seen. Never blocks the start by itself.
        if (body.method === 'stream.start' || body.method === 'record.start') {
          let hs = null;
          try { hs = await host.call('host.status', {}); } catch { hs = null; }
          const w = hs && hs.audioHealth ? audioReadiness(hs.audioHealth).warnings : [];
          if (w.length) { warning = `WARNING: ${w.join(', ')}`; summary = `${summary}. ${warning}`; }
        }
        // Readiness warnings never block; they come back with the answer so the user still sees them (D332).
        if (ready && ready.ok && ready.counts?.warn > 0) warning = [warning, readinessSummary(ready)].filter(Boolean).join('\n');
        const rec = { kind: 'host', summary, method: body.method, params, ...(warning ? { warning } : {}), ...(ready ? { readiness: ready, readinessOverride: !ready.ok } : {}) };
        if (ready && !ready.ok) {
          const id = addPending(rec);
          if (!id) return json(res, 429, { error: 'too-many-pending' });
          return json(res, 200, { verdict: 'readiness-failed', pending: publicPending(id, pending.get(id)) });
        }
        // D511 move ending: Stop while live with an Ending scene puts it on air and stops ending.holdSec later (a second
        // Stop stops at once). null: no Ending scene, the switch is off or paused: the stop runs now as before.
        // Never while a Go live is on its way or Ujwalam is closing (the stop must win at once there).
        if (body.method === 'stream.stop' && streamStartsInFlight === 0 && !isClosing()) {
          const held = await autoScenes.endRequested(() => runAction(rec, quietRes()));
          if (held) return json(res, 200, held);
        }
        // Not stored in a pending record: a later "Go live anyway" click is a new decision and takes a fresh one.
        return runAction({ ...rec, ...(startEpoch !== null ? { startEpoch, startGen } : {}) }, res);
      }
      let result;
      const before = await readBefore(body.method, params);
      // 2026-11-28: a scene with its own transition switches with it: the canvas transition is set first.
      if (body.method === 'scenes.activate' && host.describe().kind === 'host') {
        try {
          const hs = await host.call('host.status', {});
          const target = params.canvas ? { [String(params.canvas).toLowerCase()]: params.scene } : { h: params.scene, v: params.scene };
          if (isPlain(hs)) await transitionSync(hs, target);
        } catch { /* the status poll applies it later */ }
      }
      const pt = body.method === 'preview.open' ? tasks.start({ title: `Opening the ${params.canvas === 'v' ? 'vertical' : 'horizontal'} preview`, kind: 'preview' }) : null;
      try { result = await host.call(body.method, params) ?? null; } catch (e) { pt?.fail('Could not open'); return json(res, 502, { error: 'host-error', detail: String(e?.code ?? e?.message ?? 'error').slice(0, 80) }); }
      pt?.done();
      result = withRenames(body.method, result);
      if (body.method === 'mixer.list') result = withSameDevice(result);
      if (body.method === 'scenes.activate') void musicRoutes.syncNowPlaying();
      if (body.method === 'scenes.activate') autoScenes.manual(params.scene); // D511: the user's click pauses automatic scenes
      remember(body.method, params, before);
      // P5b autosave: only after the host accepted the edit; the real host only (the fake has no project file).
      const saved = projectSync && host.describe().kind === 'host' ? projectSync.record(body.method, syncParams(body.method, params, result)) : false;
      return json(res, 200, saved ? { result, saved: 'pending' } : { result });
    }
    if (route === '/ui/api/streams/end-all') {
      // End all streams (D299, no flag: it is the host's existing stream.stop, plus a check that every stream sink
      // stopped). A studio write like Stop stream: runs on the click (D332). Recording keeps running.
      if (Object.keys(body).length) return json(res, 400, { error: 'bad-params' });
      const endAll = { kind: 'end-all', summary: 'End all streams: both YouTube outputs, Twitch and Kick stop and their connections close. A recording you started keeps running (stop it separately); one started with the stream (Record while live) stops with it.' };
      const held = streamStartsInFlight === 0 && !isClosing() ? await autoScenes.endRequested(() => runAction(endAll, quietRes())) : null; // D511 move ending (as Stop above)
      if (held) return json(res, 200, held);
      return runAction(endAll, res);
    }
    if (route === '/ui/api/bots/start' || route === '/ui/api/bots/stop') {
      // Studio write on the click (D332). Stop only ever ends a copy Ujwalam started (checked in the module).
      const bad = validate(BOT_SCHEMA, body);
      if (bad) return json(res, 400, { error: bad });
      const verb = route.endsWith('/start') ? 'start' : 'stop';
      // Stop asks the bot to close, then force-closes it after the grace time (Streamer.bot 0.2.8 ignores the request,
      // BM1 runtime evidence): a forced close can lose unsaved bot changes; the page says so next to the button.
      const summary = verb === 'start' ? `Start ${BOT_LABELS[body.bot]}`
        : `Stop ${BOT_LABELS[body.bot]}. If it does not close within ${GRACEFUL_MS / 1000} s it is force-closed: save your ${BOT_LABELS[body.bot]} changes first.`;
      return runAction({ kind: 'bot', summary, bot: body.bot, verb }, res);
    }
    if (route === '/ui/api/flags/set') {
      if (!flags) return json(res, 503, { error: 'flags-unavailable' });
      const bad = validate(FLAG_SET_SCHEMA, body);
      if (bad) return json(res, 400, { error: bad });
      if (!flags.ids().includes(body.id)) return json(res, 404, { error: 'unknown-flag' });
      if (!body.on) return json(res, 200, { verdict: 'allow', flags: applyFlag(body.id, false) }); // OFF is instant safety
      if (flags.isOn(body.id)) return json(res, 200, { verdict: 'allow', flags: flagList() });
      return json(res, 200, { verdict: 'allow', flags: applyFlag(body.id, true) }); // ON: the click is the decision (D332)
    }
    if (await igRoutes.handle('POST', route, body, res, json)) return undefined; // D444 Instagram (Origin + CSRF checked above)
    if (liveExtras && await liveExtras.handle('POST', route, body, res, json)) return undefined; // D447 Go live Facebook / Instagram cards
    if (elementsRoutes && await elementsRoutes.handle('POST', route, body, res, json)) return undefined; // D463 element library
    if (await chRoutes.handle('POST', route, body, res, json)) return undefined; // YM6 YouTube channels (Origin + CSRF checked above)
    if (route.startsWith('/ui/api/connect/')) return connectRoute(res, route, body);
    if (route === '/ui/api/youtube/templates' || route === '/ui/api/youtube/event/set' || route === '/ui/api/youtube/event/auto') return ytEventsRoute(req, res, route, body); // D386, D388
    if (await setupUpdate.handle('POST', route, res, null)) return undefined; // Update available (2026-11-18)
    if (downloads && await downloads.handle('POST', route, res, body)) return undefined; // download manager (2026-11-19)
    if (storage && await storage.handle('POST', route, res, body)) return undefined; // storage manager (D469)
    if (await ytPresets.handle('POST', route, body, res)) return undefined; // D388
    if (await goLive.handle('POST', route, body, res, null)) return undefined; // D389
    if (YT_POST_ROUTES.includes(route)) return ytRoutes.handle(req, res, route, body, null); // D388
    if (route === '/ui/api/learning/confirm') {
      if (Object.keys(body).some((k) => !['session', 'id', 'value'].includes(k)) || typeof body.session !== 'string' || typeof body.id !== 'string' || typeof body.value !== 'string') return json(res, 400, { error: 'bad-params' });
      const r = await createReview({ dataDir: opts.dataDir }).confirm(body);
      if (typeof r === 'string') return json(res, r === 'unknown-item' ? 404 : (r === 'write-failed' ? 500 : 400), { error: r });
      return json(res, 200, { ok: true, label: r });
    }
    if (route === '/ui/api/feedback/note') {
      if (Object.keys(body).some((k) => !NOTE_KEYS.includes(k))) return json(res, 400, { error: 'bad-params' });
      const err = feedback.saveNote(body.id, { text: body.text, tag: body.tag, severity: body.severity });
      if (err) return json(res, err === 'unknown-moment' ? 404 : (err === 'write-failed' ? 500 : 400), { error: err });
      // LL2 (D338): the note's tag and severity (never its text) as a "feedback" label row in the local learning store.
      if (typeof opts.dataDir === 'string') {
        try { createLearningStore({ dataDir: opts.dataDir }).add({ action: 'feedback', source: 'feedback-form', session: `day-${body.id.slice(0, 10)}`, ref: { moment: body.id, tag: body.tag, severity: body.severity } }); } catch { /* best effort */ }
      }
      return json(res, 200, { ok: true, moments: feedback.list() });
    }
    if (route === '/ui/api/posts/youtube/upload' || route === '/ui/api/posts/youtube/check') {
      const isUpload = route.endsWith('/upload');
      if (typeof body.id !== 'string' || body.id.length > 64 || Object.keys(body).some((k) => k !== 'id')) return json(res, 400, { error: 'bad-params' });
      const fail = (e) => {
        if (e instanceof UploadError) return json(res, YT_ERR[e.code] ?? 502, { error: e.code, detail: e.message.slice(0, 200) });
        if (e?.code === 'oauth-no-client' || e?.code === 'oauth-reauth-needed') return json(res, 401, { error: e.code === 'oauth-no-client' ? 'youtube-no-client' : 'youtube-not-signed-in' });
        return json(res, 502, { error: 'youtube-failed' });
      };
      const v = posting.get(body.id);
      if (!v) return json(res, 404, { error: 'unknown-post' });
      if (!isUpload) {
        try { return json(res, 200, await checkPostStatus({ id: body.id, store: posting, auth: youtubeAuth(), fetchImpl: opts.youtube?.fetchImpl })); } catch (e) { return fail(e); }
      }
      // The Upload click is the decision (D332): no typed phrase. D409 (second Codex review, 2026-11-21): nothing is sent
      // from here. No video goes up without a checked publish time, so the click puts the approved clip in the upload
      // queue at the next free time (the one hard rule: an hour or more from any other post) and asks the auto-post chain
      // for a pass at once. The chain is the only sender: one schedule-lock hold, a fresh channel read right before the
      // session, the 60-min check and the upload budget gate (auto-chain.mjs sendGated). Refused while live or starting.
      if (v.status === 'uploaded') return json(res, 409, { error: 'already-uploaded', videoId: v.videoId });
      if (v.status !== 'approved') return json(res, 409, { error: 'not-approved' });
      if (typeof opts.dataDir !== 'string') return json(res, 404, { error: 'no-data-dir' });
      if (!flags || !flags.isOn(AUTO_FLAG)) return json(res, 409, { error: 'auto-post-off' });
      // A live (or unreadable) stream state refuses with the route's old code, 'stream-active' (fail closed).
      const blocked = await liveBlock(streamOnly(ytOutputsStatus));
      if (blocked) return json(res, 409, { error: 'stream-active', detail: blocked });
      const r = scheduleNextFree(opts.dataDir, body.id, { nowMs: now() });
      if (!r.ok) return json(res, 409, { error: r.code, text: r.text });
      try { requestRunNow(opts.dataDir, now()); } catch { return json(res, 500, { error: 'save-failed' }); }
      return json(res, 200, { queued: true, publishAt: r.item.publishAt, privacy: 'private', queue: readQueueSummary(opts.dataDir, flags) });
    }
    if (route === '/ui/api/growth/refresh') {
      // Reads the user's own numbers from YouTube (read only; nothing is posted or changed). One run at a time; a run within
      // the hour of the last one is skipped unless `force` is true. Not tied to live: it is never needed while live, only allowed.
      if (Object.keys(body).some((k) => k !== 'force') || (body.force !== undefined && typeof body.force !== 'boolean')) return json(res, 400, { error: 'bad-params' });
      if (growthBusy) return json(res, 409, { error: 'refresh-in-progress' });
      growthBusy = true;
      try {
        const a = opts.growth?.auth ?? youtubeAuth();
        const r = await growthCollect({ dataDir: opts.dataDir, auth: a, fetchImpl: opts.growth?.fetchImpl ?? opts.youtube?.fetchImpl ?? fetch, now: opts.growth?.now ?? now, force: body.force === true });
        // RP5 (D373): the weekly change of the learned mix, on its own (at most once a week, inside the limits)
        let mix;
        if (mixOn()) { try { const m = await mixStep(mixIo()); mix = { changed: m.changed, reason: m.reason }; } catch { mix = { changed: false, reason: 'mix-failed' }; } }
        return json(res, 200, { ok: true, ...r, ...(mix ? { mix } : {}) });
      } catch (e) {
        if (e instanceof AnalyticsError) return json(res, e.code === 'analytics-scope-missing' ? 401 : 502, { error: e.code });
        if (e?.code === 'oauth-no-client' || e?.code === 'oauth-reauth-needed') return json(res, 401, { error: e.code === 'oauth-no-client' ? 'youtube-no-client' : 'youtube-not-signed-in' });
        return json(res, 502, { error: 'growth-failed' });
      } finally { growthBusy = false; }
    }
    if (route === '/ui/api/growth/mix/undo') {
      // RP5 one-click undo (D364): the newest change still in effect goes back to the mix before it. Local file only.
      if (Object.keys(body).length) return json(res, 400, { error: 'bad-params' });
      try {
        const u = mixUndo(mixIo());
        if (!u.undone) return json(res, 409, { error: 'nothing-to-undo' });
        const v = await mixView(mixIo());
        return json(res, 200, { ok: true, undoes: u.entry.undoes, ...v });
      } catch { return json(res, 500, { error: 'mix-failed' }); }
    }
    if (route === '/ui/api/recordings/keep') {
      // D403: one click ticks or unticks a recording on the Keep for labelling list (D332, no confirm).
      if (typeof opts.dataDir !== 'string') return json(res, 404, { error: 'no-data-dir' });
      if (Object.keys(body).some((k) => k !== 'name' && k !== 'keep') || typeof body.name !== 'string' || typeof body.keep !== 'boolean') return json(res, 400, { error: 'bad-params' });
      try { return json(res, 200, { ok: true, sessions: setKeep(opts.dataDir, body.name, body.keep) }); } catch (e) {
        return json(res, e?.code === 'bad-name' ? 400 : 500, { error: e?.code === 'bad-name' || e?.code === 'keep-unreadable' ? e.code : 'save-failed' });
      }
    }
    if (route === '/ui/api/posts/auto/settings') {      // D375: one click saves the card (D332, no confirm). Every value is checked first; nothing is written on a problem.
      // The rules and the schedule settings go to the user's files in the data dir; the next pass uses them (no restart).
      if (typeof opts.dataDir !== 'string') return json(res, 404, { error: 'no-data-dir' });
      if (Object.keys(body).some((k) => !['card', 'doc', 'keepRules', 'resetRules'].includes(k)) || (body.card === undefined) === (body.doc === undefined)
        || ['keepRules', 'resetRules'].some((k) => body[k] !== undefined && (typeof body[k] !== 'boolean' || body.card === undefined)) || (body.keepRules === true && body.resetRules === true)) return json(res, 400, { error: 'bad-params' });
      let r;
      try { r = saveAutoPostSettings(opts.dataDir, body); } catch { return json(res, 500, { error: 'save-failed' }); }
      return r.ok ? json(res, 200, { ok: true, ...r.settings }) : json(res, 400, { error: 'invalid', problems: r.problems });
    }
    if (route === '/ui/api/posts/growth-suggestion/apply' || route === '/ui/api/posts/growth-suggestion/dismiss' || route === '/ui/api/posts/growth-suggestion/undo') {
      // PT4 (D410): each acts on its own click (D332). Apply writes the user's schedule settings (60-minute floor checked),
      // Undo puts them back exactly; both are logged. Dismiss only marks the record.
      if (typeof opts.dataDir !== 'string' || typeof body.id !== 'string' || body.id.length > 40 || Object.keys(body).some((k) => k !== 'id')) return json(res, 400, { error: 'bad-params' });
      if (!growthOn()) return json(res, 409, { error: 'growth-off' });
      const fn = route.endsWith('/apply') ? applySuggestion : route.endsWith('/dismiss') ? dismissSuggestion : undoSuggestion;
      let r;
      try { r = fn(opts.dataDir, body.id, { now: now() }); } catch { return json(res, 500, { error: 'save-failed' }); }
      return r.ok ? json(res, 200, { ok: true, record: publicRecord(r.record) }) : json(res, r.code === 'unknown' ? 404 : 409, { error: r.code, text: r.text });
    }
    if (route === '/ui/api/posts/prefs') {      // PT5 (D410): one click saves the post text card (D332). Every value is checked; nothing is written on a problem.
      if (typeof opts.dataDir !== 'string') return json(res, 404, { error: 'no-data-dir' });
      if (Object.keys(body).some((k) => k !== 'prefs')) return json(res, 400, { error: 'bad-params' });
      let r;
      try { r = savePrefs(opts.dataDir, body); } catch { return json(res, 500, { error: 'save-failed' }); }
      return r.ok ? json(res, 200, r) : json(res, 400, { error: 'invalid', problems: r.problems });
    }
    if (route === '/ui/api/posts/prefs/preview') {
      // PT5 (D410): the post text choices (not saved yet) applied to the newest clips' text. Read only: nothing is written.
      if (Object.keys(body).some((k) => k !== 'text') || body.text === null || typeof body.text !== 'object' || Array.isArray(body.text)) return json(res, 400, { error: 'bad-params' });
      const t = body.text;
      const text = { tone: t.tone === 'clean' ? 'clean' : 'hype', emoji: t.emoji === true,
        hashtags: Array.isArray(t.hashtags) ? t.hashtags.filter((h) => typeof h === 'string' && /^#[\p{L}\p{N}_]{1,39}$/u.test(h)).slice(0, 10) : [],
        footer: typeof t.footer === 'string' ? t.footer.slice(0, 500) : '' };
      try {
        let lim = null; try { lim = loadLimits(); } catch { lim = null; }
        const newest = posting.list().filter((p) => typeof p.title === 'string').sort((a, b) => String(b.madeAt ?? '').localeCompare(String(a.madeAt ?? ''))).slice(0, 3);
        return json(res, 200, { items: newest.map((p) => ({ id: p.id, kind: p.kind, ...applyTextPrefs(p, text, { kind: p.kind, seed: p.id, titleMax: lim?.targets?.[p.target]?.fields?.title?.max ?? null, fits: lim ? limitsFit({ title: p.title, description: p.description, tags: p.tags ?? [], hashtags: p.hashtags ?? [], target: p.target }, lim) : () => true }) })) });
      } catch { return json(res, 500, { error: 'preview-unavailable' }); }
    }
    if (route === '/ui/api/posts/auto/rules') {      // user 2026-11-20: one click saves "What gets posted" (D332). Only the listed fields change; unknown rules and keys stay.
      if (typeof opts.dataDir !== 'string') return json(res, 404, { error: 'no-data-dir' });
      let r;
      try { r = saveRulesEdit(opts.dataDir, body); } catch { return json(res, 500, { error: 'save-failed' }); }
      return r.ok ? json(res, 200, { ok: true, ...r.rules }) : json(res, 400, { error: 'invalid', problems: r.problems });
    }
    if (route === '/ui/api/posts/auto/queue/move' || route === '/ui/api/posts/auto/queue/remove') {
      // D375: move a queued clip to another free time, or take it out of the queue. Local file only; nothing is sent.
      const move = route.endsWith('/move');
      const keys = move ? ['id', 'at'] : ['id'];
      if (typeof opts.dataDir !== 'string' || typeof body.id !== 'string' || body.id.length > 64 || (move && (typeof body.at !== 'string' || body.at.length > 40))
        || Object.keys(body).some((k) => !keys.includes(k))) return json(res, 400, { error: 'bad-params' });
      const r = move ? moveQueueItem(opts.dataDir, body.id, body.at, { nowMs: now() }) : removeQueueItem(opts.dataDir, body.id);
      return r.ok ? json(res, 200, { ok: true, state: r.item.state, publishAt: r.item.publishAt ?? null, queue: readQueueSummary(opts.dataDir, flags) })
        : json(res, r.code === 'unknown' ? 404 : 409, { error: r.code, text: r.text });
    }
    if (route === '/ui/api/posts/auto/clear-lock') {
      // "Clear stuck posting lock": one click, no confirm (D332). Removes that exact lock and its claim only after checking
      // again that both are the same files and both owners are dead; otherwise refused and nothing is removed.
      if (typeof opts.dataDir !== 'string' || typeof body.id !== 'string' || body.id.length > 200 || Object.keys(body).some((k) => k !== 'id')) return json(res, 400, { error: 'bad-params' });
      const r = await clearStuckLock(opts.dataDir, body.id, opts.procStart ? { procStart: opts.procStart } : {});
      if (!r.cleared) return json(res, 409, { error: r.code });
      try { requestRunNow(opts.dataDir, now()); } catch { /* the next tick runs a pass anyway */ }
      return json(res, 200, { cleared: true });
    }
    if (route === '/ui/api/posts/auto/run') {
      // PT3 (D408) "Run auto-post now": one click asks the chain for a pass at once (request file; the chain's next tick
      // runs it). Refused while a stream is live or starting, or when that cannot be read (fail closed).
      if (typeof opts.dataDir !== 'string' || Object.keys(body).length) return json(res, 400, { error: 'bad-params' });
      if (!flags || !flags.isOn(AUTO_FLAG)) return json(res, 409, { error: 'auto-post-off' });
      const blocked = await liveBlock(streamOnly(ytOutputsStatus));
      if (blocked) return json(res, 409, { error: blocked === 'output-live' ? 'stream-live' : blocked });
      try { requestRunNow(opts.dataDir, now()); } catch { return json(res, 500, { error: 'save-failed' }); }
      return json(res, 200, { ok: true });
    }
    if (route === '/ui/api/posts/auto/schedule-now') {
      // D540 "Schedule now" (user 2026-12-15: run the scheduling when Ujwalam did not): one click asks the chain for a pass
      // at once that also gives the clips waiting on a read, a sign-in or a busy lock their free times now (fill). Every
      // rule still applies in that pass (the 60-minute gap, the quota, the day's caps). Refused while live or unreadable.
      // A fill is refused within BASE_DELAY_MS of the last one or of the last channel read try (cooldown, plain text).
      if (typeof opts.dataDir !== 'string' || Object.keys(body).length) return json(res, 400, { error: 'bad-params' });
      // (posting off: every /ui/api/posts route is refused above with posting-off)
      if (!flags.isOn(AUTO_FLAG)) return json(res, 409, { error: 'auto-post-off', text: 'Auto post is off (Settings > Features), so nothing is scheduled by itself.' });
      const blocked = await liveBlock(streamOnly(ytOutputsStatus));
      if (blocked) return json(res, 409, { error: blocked === 'output-live' ? 'stream-live' : blocked });
      let cool;
      try { cool = requestScheduleNow(opts.dataDir, now()); } catch { return json(res, 500, { error: 'save-failed' }); }
      if (cool) return json(res, 409, { error: cool.code, text: cool.text, untilAt: new Date(cool.untilMs).toISOString() });
      return json(res, 200, { ok: true });
    }
    if (route === '/ui/api/posts/retry-failed') {
      // D540 "Retry failed": every failed YouTube upload and Instagram post that can work again goes back in its queue with
      // a fresh try count (one that needs a fix first keeps its own row). Pacing still applies. Local files only; refused
      // while a stream is live or starting, or when that cannot be read (fail closed).
      if (typeof opts.dataDir !== 'string' || Object.keys(body).length) return json(res, 400, { error: 'bad-params' });
      const blocked = await liveBlock(streamOnly(ytOutputsStatus));
      if (blocked) return json(res, 409, { error: blocked === 'output-live' ? 'stream-live' : blocked });
      // In winners mode only Instagram winners are queued again (the rules in use decide), as the pass itself does.
      let rules = null; try { rules = rulesSrc.get(); } catch { rules = null; }
      let yt; let ig;
      try { yt = retryFailedUploads(opts.dataDir, now(), { rules }); ig = retryFailedInstagram(opts.dataDir, now()); } catch { return json(res, 500, { error: 'save-failed' }); }
      const skippedText = Object.entries(yt.why ?? {}).map(([k, n]) => `${n} YouTube: ${RETRY_SKIP_TEXT[k] ?? k}`).join('; ');
      let s = null; try { s = postingStatus(opts.dataDir, { nowMs: now(), rules, igOn: !!flags && flags.isOn(IG_FLAG) }); } catch { s = null; }
      return json(res, 200, { ok: true, youtube: yt, instagram: ig, skippedText, youtubeNext: s?.youtube.nextText ?? null, instagramNext: s?.instagram.nextText ?? null });
    }
    if (route === '/ui/api/posts/schedule-next') {
      // PT3 per-clip "Schedule next free slot": the click approves the clip (D332) and queues it at the next free time.
      if (typeof opts.dataDir !== 'string' || typeof body.id !== 'string' || body.id.length > 64 || Object.keys(body).some((k) => k !== 'id')) return json(res, 400, { error: 'bad-params' });
      const v = posting.get(body.id);
      if (!v) return json(res, 404, { error: 'unknown-post' });
      if (v.status === 'uploaded') return json(res, 409, { error: 'already-uploaded' });
      if (v.status !== 'approved') { const s = await posting.setStatus(body.id, 'approved'); if (typeof s === 'string') return json(res, POST_ERR[s] ?? 409, { error: s }); }
      const r = scheduleNextFree(opts.dataDir, body.id, { nowMs: now() });
      return r.ok ? json(res, 200, { ok: true, publishAt: r.item.publishAt, queue: readQueueSummary(opts.dataDir, flags) }) : json(res, 409, { error: r.code, text: r.text });
    }
    if (route === '/ui/api/posts/queue/retry') {
      // D301 "Retry now": puts a failed (or waiting) item back in the upload queue at once; the chain's next tick uploads it.
      // Nothing is sent from here. Refused while a stream is live or when the live state cannot be read (fail closed).
      if (typeof body.id !== 'string' || body.id.length > 64 || Object.keys(body).some((k) => k !== 'id') || typeof opts.dataDir !== 'string') return json(res, 400, { error: 'bad-params' });
      const q = createUploadQueue(path.join(opts.dataDir, 'posting', QUEUE_NAME));
      const cur = q.get(body.id);
      if (!cur) return json(res, 404, { error: 'unknown-queue-item' });
      if (cur.state !== 'failed' && cur.state !== 'queued') return json(res, 409, { error: 'not-retryable', state: cur.state });
      const blocked = await liveBlock(streamOnly(ytOutputsStatus));
      if (blocked) return json(res, 409, { error: blocked === 'output-live' ? 'stream-live' : blocked });
      const it = q.retryNow(body.id);
      return it ? json(res, 200, { ok: true, state: it.state, queue: readQueueSummary(opts.dataDir, flags) }) : json(res, 409, { error: 'not-retryable' });
    }
    if (route === '/ui/api/posts/schedule/instagram-remove') {
      // 2026-12-08 (user): "Remove" for an Instagram job that is waiting or failed: it leaves the Instagram queue (state
      // dropped, reason dropped-by-user; the queue never adds the same id again). Nothing is posted or deleted; the post
      // and its YouTube state stay. One click (D332); a job being posted right now is refused.
      if (typeof body.id !== 'string' || body.id.length > 64 || Object.keys(body).some((k) => k !== 'id') || typeof opts.dataDir !== 'string') return json(res, 400, { error: 'bad-params' });
      const q = createInstagramQueue(path.join(opts.dataDir, 'posting', IG_QUEUE_NAME));
      const cur = q.get(body.id);
      if (!cur) return json(res, 404, { error: 'unknown-queue-item' });
      if (cur.state !== 'waiting' && cur.state !== 'failed') return json(res, 409, { error: 'not-removable', state: cur.state });
      q.patch(body.id, { state: 'dropped', reason: 'dropped-by-user', nextAt: null });
      return json(res, 200, { ok: true, state: 'dropped' });
    }
    if (route === '/ui/api/posts/proof/retry') {
      // D530: Retry on a "Not on Instagram" row posts the Reel again; "Check again" on a "Not on YouTube" row asks again at
      // the next check. Only for a post its platform said is not there; refused while live or unreadable (fail closed).
      if (typeof body.key !== 'string' || body.key.length > 80 || Object.keys(body).some((k) => k !== 'key') || typeof opts.dataDir !== 'string') return json(res, 400, { error: 'bad-params' });
      const blocked = await liveBlock(streamOnly(ytOutputsStatus));
      if (blocked) return json(res, 409, { error: blocked === 'output-live' ? 'stream-live' : blocked });
      const r = retryMissing(opts.dataDir, body.key, { nowMs: now(), igQueue: createInstagramQueue(path.join(opts.dataDir, 'posting', IG_QUEUE_NAME)), ytQueue: createUploadQueue(path.join(opts.dataDir, 'posting', QUEUE_NAME)) });
      return r.ok ? json(res, 200, r) : json(res, r.error === 'bad-params' ? 400 : 409, r);
    }
    if (route === '/ui/api/posts/schedule/instagram-now') {
      // Scheduling manager: "Post now" / "Retry" for a clip already waiting in the Instagram queue (the same call as the posting
      // CLI's instagram post). One click (D332); refused while a stream is live or when that cannot be read (fail closed).
      if (typeof body.id !== 'string' || body.id.length > 64 || Object.keys(body).some((k) => k !== 'id') || typeof opts.dataDir !== 'string') return json(res, 400, { error: 'bad-params' });
      const cur = createInstagramQueue(path.join(opts.dataDir, 'posting', IG_QUEUE_NAME)).get(body.id);
      if (!cur) return json(res, 404, { error: 'unknown-queue-item' });
      if (cur.state !== 'waiting' && cur.state !== 'failed') return json(res, 409, { error: 'not-retryable', state: cur.state });
      const blocked = await liveBlock(streamOnly(ytOutputsStatus));
      if (blocked) return json(res, 409, { error: blocked === 'output-live' ? 'stream-live' : blocked });
      const it = queueInstagramNow(opts.dataDir, body.id, now());
      return json(res, 200, { ok: true, state: it.state });
    }
    if (route === '/ui/api/posts/edit' || route === '/ui/api/posts/status' || route === '/ui/api/posts/open') {
      // Local files only: post.json and the ledger. Nothing is uploaded; approving only marks the package.
      if (route.endsWith('/open')) {
        const hasId = Object.hasOwn(body, 'id');
        if (Object.keys(body).some((k) => k !== 'id') || (hasId && (typeof body.id !== 'string' || body.id.length > 64))) {
          return json(res, 400, { error: 'bad-params' });
        }
        if (!hasId) {
          if (typeof opts.dataDir !== 'string') return json(res, 404, { error: 'no-data-dir' });
          const r = safeResolveOpenDir(postPackagesFolder(opts.dataDir), { createDir: true });
          if (!r.ok) return json(res, r.status, { error: r.error, ...(r.detail ? { detail: r.detail } : {}) });
          return openFolder(r.dir) ? json(res, 200, { ok: true, path: r.dir }) : json(res, 502, { error: 'open-failed' });
        }
        const dir = posting.dir(body.id);
        if (!dir) return json(res, 404, { error: 'unknown-post' });
        return openFolder(dir) ? json(res, 200, { ok: true }) : json(res, 502, { error: 'open-failed' });
      }
      const keys = route.endsWith('/edit') ? POST_EDIT_KEYS : ['id', 'status'];
      if (typeof body.id !== 'string' || body.id.length > 64 || Object.keys(body).some((k) => !keys.includes(k))) return json(res, 400, { error: 'bad-params' });
      let r;
      if (route.endsWith('/edit')) { const { id, ...fields } = body; r = posting.edit(id, fields); } else r = await posting.setStatus(body.id, body.status);
      if (typeof r === 'string') return json(res, POST_ERR[r] ?? 400, { error: r });
      return json(res, 200, { post: r });
    }
    if (route === '/ui/api/core/request') {
      if (typeof body.id !== 'string' || body.id.length > 64 || !CORE_ACTION_ID.test(body.id)) return json(res, 400, { error: 'bad-action-id' });
      if (body.params !== undefined && !isPlain(body.params)) return json(res, 400, { error: 'bad-params' });
      if (!core.describe().available) return json(res, 503, { error: 'core-unavailable' });
      try { return json(res, 200, await handleCoreOutcome(await core.call('actions.request', { id: body.id, params: body.params ?? {} }), `Action ${body.id}`)); } catch (e) { return json(res, 502, { error: 'core-error', detail: String(e?.code ?? e?.message ?? 'error').slice(0, 80) }); }
    }
    if (route === '/ui/api/project/import-meld') {
      let r;
      const it = tasks.start({ title: 'Reading your Meld session', kind: 'import' });
      try { r = importSession({ dataDir: opts.dataDir, sessionFile: opts.sessionFile === undefined ? resolveSessionFile() : opts.sessionFile, now: () => new Date(now()) }); } catch (e) {
        it.fail(e.code === 'NO_SESSION' ? 'No Meld session found' : 'Could not read it');
        return json(res, e.code === 'NO_SESSION' ? 503 : 502, { error: String(e.code ?? 'IMPORT_FAILED').toLowerCase().replace('_', '-'), detail: e.code === 'NO_SESSION' ? 'Set UJWALAM_MELD_SESSION or paths.meld_session in the local profile.' : undefined });
      }
      lastImport = { file: r.file, project: r.project, bases: r.bases };
      let plan = null; let planError = null;
      it.update({ note: 'Checking it against the studio' });
      try { plan = countsOnly(await callHost('project.plan', { project: r.project, bases: r.bases })); } catch (e) { planError = String(e?.code ?? 'error').slice(0, 40); }
      if (planError) it.fail('Read, but the check did not finish'); else it.done();
      return json(res, 200, { imported: r.summary, plan, planError });
    }
    if (route === '/ui/api/project/load') {
      if (!lastImport) return json(res, 409, { error: 'nothing-imported' });
      if (Object.keys(body).some((k) => k !== 'skipUnavailable') || (body.skipUnavailable !== undefined && typeof body.skipUnavailable !== 'boolean')) return json(res, 400, { error: 'bad-params' });
      const params = { project: lastImport.project, bases: lastImport.bases, ...(body.skipUnavailable === true ? { skipUnavailable: true } : {}) };
      return runAction({ kind: 'host', summary: 'Load the imported project into the studio (replaces the current scenes)', method: 'project.load', params, countsOnly: true }, res);
    }
    // D451 (release 1.0 phase 2): the confirm box is open; its record stays valid for another pendingTtlMs (no expiry while the
    // user reads it), up to pendingKeepMaxMs after it was made. { pendingId } only.
    if (route === '/ui/api/confirm/keep') {
      if (Object.keys(body).some((k) => k !== 'pendingId') || typeof body.pendingId !== 'string') return json(res, 400, { error: 'bad-params' });
      const p = pending.get(body.pendingId);
      const t = now();
      if (!p || p.expiresAt <= t) { pending.delete(body.pendingId); return json(res, 410, { error: 'expired-or-unknown' }); }
      const keep = limits.pendingKeepMaxMs ?? LIMITS.pendingKeepMaxMs;
      p.expiresAt = Math.min(t + limits.pendingTtlMs, (p.bornAt ?? t) + keep);
      return json(res, 200, { expiresAt: p.expiresAt });
    }
    if (route === '/ui/api/confirm' || route === '/ui/api/cancel') {
      const p = typeof body.pendingId === 'string' ? pending.get(body.pendingId) : undefined;
      if (!p || p.expiresAt <= now()) { pending.delete(body.pendingId); return json(res, 410, { error: 'expired-or-unknown' }); }
      if (route === '/ui/api/cancel') { pending.delete(body.pendingId); return json(res, 200, { verdict: 'cancelled' }); }
      // One click (D332): { pendingId } only; no typed text. Single use.
      if (Object.keys(body).some((k) => k !== 'pendingId')) return json(res, 400, { error: 'bad-params' });
      pending.delete(body.pendingId);
      return runAction(p, res);
    }
    return text(res, 404, 'not-found');
  }

  // Runs one studio write: the user's click (D332), or the "Go live anyway" / Allow click on a pending record.
  async function runAction(p, res) {
    try {
      if (p.kind === 'connect') return connectConfirmed(res, p);
      if (p.kind === 'output') return settingsRoutes.confirm(p, res); // D327 OS3: one output while live
      if (p.kind === 'bot') {
        if (!botsOn()) return json(res, 404, { error: 'bot-manager-off' }); // the flag may have been switched off meanwhile
        const r = p.verb === 'start' ? await bots.start(p.bot) : await bots.stop(p.bot);
        return json(res, 200, { verdict: r.ok ? 'allow' : 'refuse', reason: r.ok ? null : r.reason, forced: r.forced === true, bots: await bots.statusAll() });
      }
      if (p.kind === 'host') {
        // A stream or recording start: refused while Ujwalam is closing; counted from here (before any await) so a
        // quit request in between sees it (closing lock above).
        const starting = START_METHODS.has(p.method);
        if (starting && isClosing()) return json(res, 409, CLOSING_REFUSAL);
        if (starting && credWrites > 0) return json(res, 409, { error: 'credentials-updating', detail: 'A stream key is being changed; start again in a moment' });
        if (starting) goLive.abortSuggest();
        // D451 review: one Go live at a time; a second click while one is on its way would overlap it.
        if (p.method === 'stream.start' && streamStartsInFlight > 0) return json(res, 409, { error: 'start-in-progress', detail: 'Go live is already on its way. Wait for it to finish.' });
        if (starting) startsInFlight += 1;
        if (p.method === 'stream.start') streamStartsInFlight += 1;
        // D451 review: one overall deadline for the steps before the host call. A step still running at the deadline is
        // left to finish on its own; what it makes later is cleaned up by its late handler (below).
        const startDeadlineAt = now() + limits.startDeadlineMs;
        let pastDeadline = false;
        const beforeDeadline = (promise, late) => {
          const left = startDeadlineAt - now();
          if (left <= 0) { pastDeadline = true; promise.then(late, () => {}); return Promise.reject(Object.assign(new Error('start-deadline'), { code: 'start-deadline' })); }
          let t = null;
          return Promise.race([promise, new Promise((_, rej) => { t = setTimeout(() => { pastDeadline = true; promise.then(late, () => {}); rej(Object.assign(new Error('start-deadline'), { code: 'start-deadline' })); }, left); })]).finally(() => clearTimeout(t));
        };
        // D386: YouTube events made for this start; deleted again (finally) unless the start is accepted.
        let ytMade = []; let ytKept = false; let ytSent = false;
        try {
        const fl = HOST_CALLS[p.method]?.flag; // switched off meanwhile: refuse
        if (fl && !(flags && flags.isOn(fl))) return json(res, 404, { error: `${fl}-off` });
        // D327 OS3 (flag outputs-panel): Start stream starts the outputs switched on in the panel only.
        let callParams = p.params;
        // D486 review: Go live (and a recording start) ends a Twitch speed test or a preset test encode first: the user's
        // click wins over a check, and the host never starts a real stream on a sink still in test mode.
        if (starting) await streamPresets.yieldToGoLive();
        if (p.method === 'stream.start') {
          // D387: a Settings > Stream save that could not be applied then (something was live) is applied now, before
          // the sinks and the YouTube events (D386) are read, so both follow the setup the host streams with. A pending
          // setup that cannot be applied stops the start (Codex review: never go live on the old setup unasked); it stays
          // pending, so the next Go live tries again.
          const ap = await settingsRoutes.applyPendingBeforeStart();
          if (ap.error) {
            const why = {
              busy: 'A recording or stream is running, and new stream settings can only be put in use while nothing runs. Stop it, then Go live.',
              unreadable: 'The output state could not be read. Try Go live again.',
              'host-refused': 'The video engine did not take them. Try Go live again; if it repeats, open Settings > Stream and Save again.',
              'plan-refused': 'They could not be built into outputs. Open Settings > Stream and fix them.',
            }[ap.error] ?? (ap.detail ?? '');
            return json(res, 200, { verdict: 'refuse', reason: 'stream-setup-not-applied', detail: `The saved stream settings could not be put in use, so nothing went live. ${why}`.trim() });
          }
          const sinks = await settingsRoutes.startSinks();
          if (Array.isArray(sinks)) {
            if (!sinks.length) return json(res, 200, { verdict: 'refuse', reason: 'no-outputs-enabled', detail: 'No output is switched on. Switch one on in the Outputs panel or Settings > Stream.' });
            callParams = { ...p.params, sinks };
          }
        }
        // A go-live past a failed readiness item ("Go live anyway" click): logged before the stream starts.
        let overrideLogged;
        if (p.readinessOverride) { try { overrideLogged = logOverride(opts.dataDir, p.readiness, new Date(now())); } catch { overrideLogged = false; } }
        if (p.method === 'stream.stop') stopEpoch += 1;
        if (p.method === 'stream.stop' && authority) await authority.revoke('stream.stop');
        // stopEpoch: the same check without the launcher (no authority); a Stop / End all confirmed meanwhile wins.
        // A click's own snapshot (taken before its readiness checks) when it has one, else taken now.
        const startEpoch = p.method === 'stream.start' ? (Number.isInteger(p.startEpoch) ? p.startEpoch : stopEpoch) : null;
        const startGen = p.method === 'stream.start' && authority
          ? (Number.isInteger(p.startGen) ? p.startGen : await authority.begin()) : null;
        const before = await readBefore(p.method, p.params);
        // D386 / D388: a fresh YouTube live event per YouTube output of this start, before the stop-wins checks below (a
        // Stop during the creation still wins; the events are then deleted again). Twitch and Kick are never touched. A
        // start without a YouTube output, without a YouTube sign-in, or with the toggle autoEvent off makes no YouTube
        // call and streams exactly as before D386.
        if (p.method === 'stream.start' && ytEventsOn()) {
          const all = ytOutputs();
          const want = Array.isArray(callParams?.sinks) ? all.filter((o) => callParams.sinks.includes(o.id)) : all;
          // Codex review of D388: a sign-in state that cannot be read stops the start (never a silent go-live without the
          // event the user set up); only a sign-in that is surely absent streams without one.
          let ytSignIn = false;
          if (want.length && readYtAuto(opts.dataDir)) {
            try { ytSignIn = (await connect().youtube?.signedIn?.()) === true; } catch {
              return json(res, 200, { verdict: 'refuse', reason: 'youtube-signin-unknown', detail: "The YouTube sign-in could not be read, so no YouTube event was made and nothing went live. Try Go live again, or turn off 'New YouTube event at every Go live' in the YouTube window." });
            }
          }
          if (ytSignIn) {
            // D389: the saved Go live choice decides how each YouTube output gets its event: existing (the user's own event,
            // bound, never deleted by Ujwalam: ours false), copy (a past stream as template), last (the newest finished
            // stream, resolved now) or new (the user's fields, no template).
            const choices = readYtChoices(opts.dataDir);
            const mode = readYtMode(opts.dataDir);
            const has = { existing: (c) => !!c?.broadcastId, copy: (c) => !!c?.templateId, last: () => true, new: (c) => !!c?.fields?.title }[mode];
            const missing = want.filter((o) => !has(choices[o.id]));
            if (missing.length) return json(res, 200, { verdict: 'refuse', reason: 'youtube-event-missing', detail: `No YouTube event is chosen for ${missing.map((o) => o.label).join(' and ')}. Press Go live and choose one in the Go live window (or turn off 'New YouTube event at every Go live' in the YouTube window), then go live.` });
            if (mode === 'existing' && new Set(want.map((o) => choices[o.id].broadcastId)).size !== want.length) {
              return json(res, 200, { verdict: 'refuse', reason: 'youtube-event-same', detail: 'The same YouTube event is chosen for both YouTube outputs, and one event can go live on one output only. Press Go live and pick a different event for each output.' });
            }
            const yt = tasks.start({ title: mode === 'existing' ? 'Linking your YouTube events' : 'Creating the YouTube events', kind: 'youtube' });
            let svc = null;
            try { svc = ytEvents(); } catch { svc = null; }
            const thumb = async (broadcastId, file) => { await ytControl().setThumbnail({ broadcastId, path: file }); };
            // Stream latency (Settings > Stream, 2026-12-09): absent = the event's own / Normal as before; else the chosen
            // mode, stepped up per output where YouTube does not allow it at that size (1440p, 4K).
            let chosenLatency;
            try { chosenLatency = readSetup(opts.dataDir).setup?.video?.latency; } catch { chosenLatency = undefined; }
            // The Go live window's changes (2026-12-09, choice.edit): its latency wins over Settings > Stream; its title,
            // description and privacy win over the event's / template's, in every go-live type ("new" has its own fields).
            const latencyOf = (o, want) => (want ? youtubeLatencyOf(want, Number.parseInt(o.quality, 10)) : null);
            const one = async (o) => {
              const c = choices[o.id] ?? {}; // mode "last" needs no saved choice
              const ed = c.edit ?? {};
              const lat = latencyOf(o, ed.latency ?? chosenLatency);
              const latency = lat?.mode;
              const note = lat?.stepped ? [`${o.label} streams at ${o.quality}, where YouTube does not allow ${LATENCY_LABEL[lat.chosen]} latency, so its event uses ${LATENCY_LABEL[lat.mode]}.`] : [];
              const add = (r) => ({ ...r, warnings: [...note, ...(r.warnings ?? [])] });
              if (mode === 'existing') return { ...add(await svc.bindExisting({ broadcastId: c.broadcastId, keyRef: o.keyRef, latency, title: ed.title, description: ed.description, privacy: ed.privacy })), ours: false };
              if (mode === 'new') return { ...add(await svc.createFromFields({ fields: c.fields, keyRef: o.keyRef, thumbnail: thumb, latency })), ours: true };
              if (mode === 'last') return { ...add(await svc.createEvent({ templateId: await svc.resolveLast({ keyRef: o.keyRef }), keyRef: o.keyRef, latency, title: ed.title, description: ed.description, privacy: ed.privacy })), ours: true };
              return { ...add(await svc.createEvent({ templateId: c.templateId, title: ed.title ?? c.title ?? undefined, keyRef: o.keyRef, description: ed.description ?? c.description, privacy: ed.privacy ?? c.privacy, tags: c.tags, categoryId: c.categoryId, latency })), ours: true };
            };
            // Past the deadline: events that are made later are Ujwalam's own new ones and are deleted again.
            const lateYt = (rs) => { const ids = rs.filter((r) => r.status === 'fulfilled' && r.value?.ours === true).map((r) => r.value.broadcastId); if (ids.length) Promise.all(ids.map((id) => svc.deleteEvent(id))).catch(() => {}); log(`[studio-ui] youtube-events: start past its deadline, ${ids.length} late event(s) deleted again`); };
            // Run YouTube outputs sequentially (H then V) rather than firing concurrent liveBroadcasts.insert/bind
            // mutations on the same channel at the same millisecond (which caused transient youtube-api-failed refusals).
            const runYt = async () => {
              const out = [];
              for (const o of want) {
                if (pastDeadline || now() >= startDeadlineAt) { out.push({ status: 'rejected', reason: { code: 'start-deadline' } }); continue; }
                try { out.push({ status: 'fulfilled', value: await one(o) }); } catch (reason) { out.push({ status: 'rejected', reason }); }
              }
              return out;
            };
            let made;
            try { made = svc ? await beforeDeadline(runYt(), lateYt) : want.map(() => ({ status: 'rejected', reason: { code: 'youtube-events-off' } })); } catch (e) { yt.fail('Took too long'); throw e; }
            made.forEach((r, i) => { if (r.status === 'fulfilled') ytMade.push({ output: want[i].id, ...r.value }); });
            const safeWord = (v) => (typeof v === 'string' && /^[A-Za-z0-9_.-]{1,48}$/.test(v) ? v : null);
            const failNote = (r) => {
              const parts = [safeWord(r?.step), Number.isInteger(r?.httpStatus) ? `HTTP ${r.httpStatus}` : null, safeWord(r?.apiReason)].filter(Boolean);
              return parts.length ? `[${parts.join(' ')}]` : '';
            };
            const failed = made.map((r, i) => (r.status === 'rejected' ? { o: want[i], code: typeof r.reason?.code === 'string' ? r.reason.code : 'youtube-api-failed', note: failNote(r.reason) } : null)).filter(Boolean);
            if (failed.length) {
              yt.fail(mode === 'existing' ? 'Not linked' : 'Not made');
              // Only Ujwalam's own new events are deleted again; a user's existing event never is (D389).
              const undo = ytMade.filter((e) => e.ours === true); ytMade = [];
              await Promise.all(undo.map((e) => svc.deleteEvent(e.broadcastId)));
              log(`[studio-ui] youtube-events: start refused (${mode}), ${failed.length} event(s) failed (${failed.map((f) => `${f.code}${f.note}`).join(', ').slice(0, 180)}), ${undo.length} deleted again`);
              const verb = mode === 'existing' ? 'could not be used' : 'could not be made';
              return json(res, 200, { verdict: 'refuse', reason: 'youtube-event-failed', detail: failed.map((f) => `${f.o.label}: the YouTube event ${verb}. ${CONNECT_ERROR_TEXT[f.code] ?? 'YouTube did not answer as expected; try again later.'}`).join(' ') });
            }
            yt.done();
            log(`[studio-ui] youtube-events: ${ytMade.length} event(s) ${mode === 'existing' ? 'linked' : 'made'} (${mode}), ${ytMade.reduce((n, e) => n + e.warnings.length, 0)} warning(s)`);
          }
        }
        // D447: the Go live Facebook and Instagram ticks decide whether those sinks are in this start; with Facebook in it,
        // its live video is made now (server address and key to Credential Manager for this broadcast; ended again in
        // finally when the start is not accepted).
        let extrasSkipped = [];
        if (p.method === 'stream.start' && liveExtras && (facebookOn() || instagramOn())) {
          let planned = null;
          try { const st = await host.call('outputs.status', {}); planned = Array.isArray(st?.sinks) ? st.sinks.filter((s) => s && s.kind === 'stream').map((s) => String(s.id)) : null; } catch { planned = null; }
          const ex = await beforeDeadline(liveExtras.beforeStart({ sinks: Array.isArray(callParams?.sinks) ? callParams.sinks : null, planned }), () => { liveExtras.startFailed().catch(() => {}); });
          if (!ex.ok) return json(res, 200, { verdict: 'refuse', reason: ex.reason, detail: ex.detail });
          // D451 (release 1.0 phase 2): a failing Facebook / Instagram extra is skipped, never a refusal of the whole start.
          extrasSkipped = Array.isArray(ex.skipped) ? ex.skipped : [];
          if (Array.isArray(ex.sinks) && !ex.sinks.length && extrasSkipped.length) {
            return json(res, 200, { verdict: 'refuse', reason: 'extras-skipped-nothing-left', detail: `${extrasSkipped.map((s) => s.text).join(' ')} No other output is switched on, so nothing went live.` });
          }
          if (Array.isArray(ex.sinks)) {
            if (!ex.sinks.length) return json(res, 200, { verdict: 'refuse', reason: 'no-outputs-enabled', detail: 'No output is switched on. Switch one on in the Outputs panel or Settings > Stream.' });
            callParams = { ...(callParams ?? {}), sinks: ex.sinks };
          }
        }
        if (Number.isInteger(startGen) || startEpoch !== null) {
          if (startPauseMs) await new Promise((r) => setTimeout(r, startPauseMs));
          // A Stop / End all confirmed since this start began wins: the start is not sent.
          if (startEpoch !== stopEpoch) return json(res, 200, { verdict: 'refuse', reason: 'stopped-meanwhile' });
          if (Number.isInteger(startGen) && (await authority.begin()) !== startGen) return json(res, 200, { verdict: 'refuse', reason: 'stopped-meanwhile' });
        }
        // Record while live (LC2): a Record / Stop recording click owns the recording from the moment it is sent, so an
        // automatic start working from an older status can never claim it while this answer is on its way (Codex
        // re-review of LC2). Handed off again after the answer (below) in case a start read the status meanwhile.
        if (p.method === 'record.start' || p.method === 'record.stop') recordLive.handOff();
        const ht = p.method === 'project.load' ? tasks.start({ title: 'Loading your scenes into the studio', kind: 'project' }) : null;
        // IG1 (D351, Codex review): a start that includes the instagram sink consumes its key: marked before it is sent.
        if (p.method === 'stream.start' && instagramOn() && (!Array.isArray(callParams?.sinks) || callParams.sinks.includes(instagramAddon().sink.id))) {
          try { instagramStarted(opts.dataDir, { now }); } catch (e) { log('[studio-ui] WARNING: the Instagram key state could not be written (' + String(e?.code ?? 'error').slice(0, 40) + ')'); }
        }
        if (now() >= startDeadlineAt && p.method === 'stream.start') pastDeadline = true;
        if (pastDeadline) throw Object.assign(new Error('start-deadline'), { code: 'start-deadline' });
        let out;
        ytSent = ytMade.length > 0; // from here the host may be sending, even when its answer never comes (D386 cleanup)
        try { out = await callHost(p.method, callParams); } catch (e) { ht?.fail('Did not finish'); throw e; }
        ht?.done();
        if ((startEpoch !== null && startEpoch !== stopEpoch) || (Number.isInteger(startGen) && !(await authority.arm(startGen)))) {
          // A Stop / End all came in while this start was on its way to the host (after the check above): the newer
          // stop wins, so the streams this start turned on are stopped again at once.
          // Tried STOP_AGAIN_WAITS.length + 1 times; if every try fails the streams may still be live: a loud error.
          let lastErr = null;
          for (let i = 0; ; i++) {
            try { await callHost('stream.stop', {}); lastErr = null; break; } catch (e) { lastErr = e; }
            if (i >= STOP_AGAIN_WAITS.length) break;
            await new Promise((r) => setTimeout(r, STOP_AGAIN_WAITS[i]));
          }
          if (lastErr) {
            log(`[studio-ui] WARNING: a start overtaken by a Stop could not be stopped again (${String(lastErr?.code ?? lastErr?.message ?? 'error').slice(0, 80)}); streams may still be live`);
            return json(res, 502, { error: STOP_AGAIN_FAILED, detail: 'stop-again-failed' });
          }
          return json(res, 200, { verdict: 'refuse', reason: 'stopped-meanwhile', stoppedAgain: true });
        }
        remember(p.method, p.params, before);
        // Record while live (LC2): after an accepted start (the stop-wins checks above passed) the recording starts too;
        // a failed record.start leaves the stream live and comes back as a warning. A Stop stream also stops a
        // recording that was started this way once a fresh status shows no stream running; a Record / Stop recording click hands the recording back to the user.
        let recordWarning = null;
        // The click's own stop epoch: a Stop that came in at any point after it wins (Codex review of LC2).
        if (p.method === 'stream.start') recordWarning = (await recordLive.afterStreamStart({ epoch: startEpoch })).warning ?? null;
        if (p.method === 'stream.stop') await recordLive.streamEnded('the stream was stopped');
        if (p.method === 'stream.stop' && liveExtras && (!Array.isArray(p.params?.sinks) || p.params.sinks.some((s) => s === 'facebook' || s === 'instagram'))) await liveExtras.streamEnded(); // D447
        if (p.method === 'stream.start' && liveExtras) liveExtras.startAccepted();
        if (p.method === 'record.start' || p.method === 'record.stop') recordLive.handOff();
        const warning = [p.warning, recordWarning, ...extrasSkipped.map((s) => s.text)].filter(Boolean).join(' ') || null;
        // A layout change confirmed while live autosaves like an instant one (P5b).
        const saved = HOST_CALLS[p.method]?.liveConfirm && projectSync && host.describe().kind === 'host' ? projectSync.record(p.method, syncParams(p.method, p.params, out)) : false;
        ytKept = true;
        // D388: the events this accepted start made are the outputs' current events (youtube-live.json); a write failure never touches the stream.
        if (ytMade.length) { try { setYtLive(opts.dataDir, ytMade.map((e) => ({ output: e.output, broadcastId: e.broadcastId, title: e.title })), new Date(now()).toISOString()); } catch { log('[studio-ui] WARNING: the current YouTube events could not be written'); } }
        return json(res, 200, { verdict: 'allow', result: p.countsOnly ? countsOnly(out) : (out ?? null), ...(saved ? { saved: 'pending' } : {}), ...(warning ? { warning } : {}), ...(p.readinessOverride ? { override: true, overrideLogged: overrideLogged === true } : {}),
          ...(extrasSkipped.length ? { skipped: extrasSkipped.map((s) => ({ id: s.id, reason: s.reason, text: s.text })) } : {}),
          ...(ytMade.length ? { youtubeEvents: ytMade.map((e) => ({ output: e.output, title: e.title, warnings: e.warnings })) } : {}) });
        } finally {
          // D386: a start refused, stopped meanwhile or failed at the host: its new YouTube events go again (best effort).
          // Once the start was sent to the host (Codex review of D386), an event is deleted only when a fresh status shows
          // its output idle: a lost answer can hide a stream that went live, and deleting its event would cut it off. An
          // unreadable state keeps the event (a spare upcoming event is harmless; YouTube Studio lists it).
          if (ytMade.length && !ytKept) {
            const all = ytMade; ytMade = [];
            // Strict (Codex re-review): the output must be listed with a known stopped state; missing, malformed or
            // unknown keeps the event.
            let sinks = null;
            if (ytSent) { try { const st = await ytOutputsStatus(); sinks = Array.isArray(st?.sinks) ? st.sinks : null; } catch { sinks = null; } }
            const surelyIdle = (id) => !!sinks && sinks.some((s) => s && s.id === id && s.active !== true && ['idle', 'stopped', 'failed'].includes(s.state))
              && !sinks.some((s) => s && s.id === id && (s.active === true || !['idle', 'stopped', 'failed'].includes(s.state)));
            // D389: an event that is not Ujwalam's (mode existing, ours false) is never deleted, whatever happened.
            const mine = all.filter((e) => e.ours === true);
            const idle = mine.map((e) => !ytSent || surelyIdle(e.output));
            const undo = mine.filter((_, i) => idle[i]);
            if (undo.length) { try { const svc = ytEvents(); await Promise.all(undo.map((e) => svc.deleteEvent(e.broadcastId))); } catch { /* best effort */ } }
            log(`[studio-ui] youtube-events: start not accepted, ${undo.length} event(s) deleted again, ${mine.length - undo.length} kept (output not shown idle), ${all.length - mine.length} not ours kept`);
          }
          // D447: a start not accepted ends the Facebook live video it made (best effort; else a left-over at the next start).
          if (p.method === 'stream.start' && liveExtras && !ytKept) await liveExtras.startFailed();
          if (starting) { startsInFlight -= 1; lastStartAt = now(); }
          if (p.method === 'stream.start') streamStartsInFlight -= 1;
        }
      }
      if (p.kind === 'end-all') {
        stopEpoch += 1;
        if (authority) await authority.revoke('end-all');
        const endAll = await endAllStreams();
        if (liveExtras) await liveExtras.streamEnded(); // D447: Facebook live video ended, Instagram's one-time key deleted
        // Record while live (LC2): a recording started with the stream ends with it; one started by hand keeps running.
        const recordingStopped = await recordLive.streamEnded('all streams were ended');
        return json(res, 200, { verdict: 'allow', endAll: recordingStopped ? { ...endAll, recording: false, recordingStopped: true } : endAll });
      }
      if (p.kind !== 'core') return json(res, 400, { error: 'unknown-kind' });
      const r = await core.confirm({ confirmId: p.confirmId, actionHash: p.actionHash });
      return json(res, 200, await handleCoreOutcome(r, p.summary));
    } catch (e) {
      // D451 review: the start passed its overall deadline before the host call; what it made was cleaned up (finally).
      if (e?.code === 'start-deadline') return json(res, 200, { verdict: 'refuse', reason: 'start-timeout', detail: 'Go live took too long (YouTube or Facebook did not answer in time), so nothing went live. Try Go live again.' });
      return json(res, 502, { error: 'backend-error', detail: String(e?.code ?? e?.message ?? 'error').slice(0, 80) });
    }
  }

  // GET /ui/api/posts/media?id=<post id>&kind=video|cover. The file name never comes from the request: the store maps
  // id + kind to a plain file with an allowlisted extension inside the package folder (see createPostStore.media).
  function postMedia(req, res, url) {
    const m = posting.media(url.searchParams.get('id'), url.searchParams.get('kind'));
    if (!m) return text(res, 404, 'not-found');
    let start = 0; let end = m.size - 1; let code = 200;
    const range = req.headers.range;
    if (typeof range === 'string') {
      const r = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (!r || (r[1] === '' && r[2] === '')) { sec(res); res.writeHead(416, { 'Content-Range': `bytes */${m.size}` }); return res.end(); }
      if (r[1] === '') { start = Math.max(0, m.size - Number(r[2])); } else { start = Number(r[1]); if (r[2] !== '') end = Math.min(end, Number(r[2])); }
      if (start > end || start >= m.size) { sec(res); res.writeHead(416, { 'Content-Range': `bytes */${m.size}` }); return res.end(); }
      code = 206;
    }
    sec(res);
    const h = { 'Content-Type': m.type, 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes' };
    if (code === 206) h['Content-Range'] = `bytes ${start}-${end}/${m.size}`;
    res.writeHead(code, h);
    if (m.size === 0) return res.end();
    createReadStream(m.file, { start, end }).on('error', () => res.destroy()).pipe(res);
    return undefined;
  }

  function sse(req, res) {
    if (sseClients.size >= limits.sseMaxClients) return text(res, 429, 'too-many-streams');
    sec(res);
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    const client = { write: (f) => res.write(f) };
    sseClients.add(client);
    // LU3 service swap (D337): a swap cuts this stream; the page reconnects after `retry` ms and every stream starts with
    // the whole state it listens to (status, flags, edits), so a change made during the gap is never missed.
    res.write('retry: 500\n: open\n\n');
    if (lastSnapshot) res.write(`event: status\ndata: ${JSON.stringify(lastSnapshot)}\n\n`);
    if (flags) res.write(`event: flags\ndata: ${JSON.stringify({ flags: flagList() })}\n\n`);
    res.write(`event: edits\ndata: ${JSON.stringify(history.state())}\n\n`);
    const hb = setInterval(() => res.write(': hb\n\n'), limits.sseHeartbeatMs);
    hb.unref();
    const done = () => { clearInterval(hb); sseClients.delete(client); };
    req.on('close', done); res.on('error', done);
  }

  // ---- static ----
  function serveStatic(req, res, url) {
    if (req.method !== 'GET') return text(res, 405, 'method-not-allowed');
    let rel;
    try { rel = decodeURIComponent(url.pathname); } catch { return text(res, 400, 'bad-path'); }
    if (rel === '/') rel = '/index.html';
    // Web theme (Q5, flag web-theme): the page's tokens follow the studio theme the user chose, read on every request so a
    // switch shows on the next load. A missing, unknown or broken theme leaves the static file below in place.
    if (rel === '/css/tokens.css' && flags && flags.isOn(WEB_THEME_FLAG)) {
      let css = null;
      try { css = tokensCssFor(typeof opts.dataDir === 'string' ? readSettings(opts.dataDir).ui?.theme : undefined, opts.themeDirs); } catch { css = null; }
      if (css !== null) {
        sec(res);
        res.writeHead(200, { 'Content-Type': MIME['.css'], 'Content-Length': Buffer.byteLength(css), 'Cache-Control': 'no-store' });
        return res.end(css);
      }
    }
    if (/[\0\\]/.test(rel) || rel.includes('//') || !rel.startsWith('/')) return text(res, 400, 'bad-path');
    const parts = rel.slice(1).split('/');
    if (parts.some((p) => p === '' || p === '.' || p === '..' || p.startsWith('.'))) return text(res, 404, 'not-found');
    const ext = path.extname(rel).toLowerCase();
    if (!Object.hasOwn(MIME, ext)) return text(res, 404, 'not-found');
    let real;
    try { real = realpathSync(path.join(root, ...parts)); } catch { return text(res, 404, 'not-found'); }
    if (real !== root && !real.startsWith(root + path.sep)) return text(res, 404, 'not-found');
    let st;
    try { st = statSync(real); } catch { return text(res, 404, 'not-found'); }
    if (!st.isFile()) return text(res, 404, 'not-found');
    sec(res);
    res.writeHead(200, { 'Content-Type': MIME[ext], 'Content-Length': st.size });
    createReadStream(real).on('error', () => res.destroy()).pipe(res);
    return undefined;
  }

  // ---- request entry ----
  async function onRequest(req, res) {
    try {
      if (req.headers.host !== hostHeader) return text(res, 403, 'bad-host');
      const sfs = req.headers['sec-fetch-site'];
      let url;
      try { url = new URL(req.url, origin); } catch { return text(res, 400, 'bad-url'); }
      if (url.origin !== origin) return text(res, 400, 'bad-url');
      if (req.method === 'OPTIONS') return text(res, 405, 'no-cors');
      if (url.pathname === '/login') {
        if (req.method !== 'GET') return text(res, 405, 'method-not-allowed');
        if (sfs !== undefined && sfs !== 'none' && sfs !== 'same-origin') return text(res, 403, 'cross-site');
        const t = now();
        if (t < loginLockedUntil) return text(res, 429, 'locked');
        const k = url.searchParams.get('k');
        const fresh = launchKey !== null && t - launchBorn <= limits.launchKeyTtlMs;
        if (!fresh || typeof k !== 'string' || !sameSecret(k, launchKey)) {
          if (++loginFails >= limits.loginFailMax) { loginFails = 0; loginLockedUntil = t + limits.loginLockMs; }
          return text(res, 401, 'unauthorized');
        }
        launchKey = null; // single use
        if (sessions.size >= limits.sessionMax) sessions.delete(sessions.keys().next().value);
        const sid = newId(32);
        sessions.set(sid, { csrf: newId(24) });
        sec(res);
        res.writeHead(302, { Location: '/', 'Set-Cookie': `${COOKIE}=${sid}; HttpOnly; SameSite=Strict; Path=/`, 'Content-Length': 0 });
        return res.end();
      }
      if (sfs !== undefined && sfs !== 'same-origin' && sfs !== 'none') return text(res, 403, 'cross-site');
      const sid = cookieSid(req);
      if (!sid) return text(res, 401, 'unauthorized');
      if (url.pathname.startsWith('/ui/api/')) return await api(req, res, url, sid);
      if (url.pathname.startsWith('/ui/')) return text(res, 404, 'not-found');
      return serveStatic(req, res, url);
    } catch {
      if (!res.headersSent) text(res, 500, 'internal'); else res.destroy();
      return undefined;
    }
  }

  const server = http.createServer({ maxHeaderSize: limits.maxHeaderBytes }, (req, res) => { onRequest(req, res); });
  // Longer than Qt QNetworkAccessManager's idle keep-alive pool so loopback sockets are not closed mid-reuse
  // (which triggered clientError HTTP 400 on mixer.levels polls). close() calls closeAllConnections().
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 70_000;
  server.requestTimeout = 10_000;
  server.maxConnections = 64;
  server.on('clientError', (e, sock) => { if (e?.code === 'ECONNRESET' || !sock.writable) sock.destroy(); else sock.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); });

  return {
    server,
    /** Starts listening on 127.0.0.1 only. Resolves { port, origin }. */
    listen(port = opts.port ?? 0) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, LOOPBACK, () => {
          const p = server.address().port;
          origin = `http://${LOOPBACK}:${p}`; hostHeader = `${LOOPBACK}:${p}`;
          pollTimer = setInterval(tick, limits.statusPollMs); pollTimer.unref();
          // D458: the saved character voice comes back after a host restart (read-only while the host matches)
          if (opts.voiceSync !== false) { voiceTimer = setInterval(() => { voiceRoutes.sync().catch(() => {}); }, 5000); voiceTimer.unref(); }
          tick();
          if (opts.watchData !== false) startDataWatch();
          resolve({ port: p, origin });
        });
      });
    },
    async close() {
      clearInterval(pollTimer);
      clearInterval(voiceTimer);
      await autoScenes.close(); // D511: a stop held for the Ending scene runs now (the click asked for it)
      reelStyles?.close(); // RS3: the preview folder in temp is emptied
      ytControlSvc?.close(); // D388: the YouTube chat readers and their timers
      stopDataWatch?.(); stopDataWatch = null;
      looksRoutes?.watch?.stop(); // D521 review: the drop folder watch ends with the server
      projectSync?.flush(); // write a pending layer edit now rather than lose it
      await musicRoutes.stopPreview(); // MU2: Listen stops with the UI server
      for (const c of sseClients) c.write(': bye\n\n');
      server.closeAllConnections?.();
      await new Promise((r) => server.close(() => r()));
    },
    /** A new one-time login key, same rules as the first (single use, launchKeyTtlMs from now); replaces an unused one.
     *  Only the launcher calls it, over the UI server's stdin pipe (cli.mjs), to reopen a crashed studio window. */
    rearmLaunchKey(k) {
      if (typeof k !== 'string' || k.length < 32) return false;
      launchKey = k; launchBorn = now(); loginFails = 0;
      return true;
    },
    /** LU3 service swap (D337): the login sessions, for the next UI server process of a swap. Sent over the launcher's
     *  IPC channel only (cli.mjs), never written or printed. Pending confirmations and undo history are not carried. */
    exportSessions() { return [...sessions].map(([sid, v]) => ({ sid, csrf: v.csrf })); },
    /** LU3 service swap (Codex review P2, security): the one-time login key's state for the next process: the key
     *  (null once used), its absolute expiry, the failure count and the lock's absolute end. Sent with the sessions
     *  over the launcher's IPC channel only, inside the front's switch (requests held), so a used key stays used and an
     *  unused one keeps its deadline. Times are absolute wall-clock ms (both processes run on the same machine), so the
     *  time between export and import counts and a swap never extends the key's life or shortens the lock
     *  (Codex re-review P2). */
    exportLogin() {
      return { key: launchKey, expiresAt: launchBorn + limits.launchKeyTtlMs, fails: loginFails, lockedUntil: loginLockedUntil };
    },
    /** Takes exportLogin() of the previous process. Returns false (and keeps key login off) on anything malformed.
     *  The deadlines are kept as sent; they are only capped so that they never lie further ahead than a fresh key's
     *  time limit or a fresh lock would. */
    importLogin(s) {
      if (!s || typeof s !== 'object') return false;
      const okKey = s.key === null || (typeof s.key === 'string' && /^[0-9a-f]{32,256}$/.test(s.key));
      const num = (v) => Number.isFinite(v) && v >= 0;
      if (!okKey || !num(s.expiresAt) || !Number.isInteger(s.fails) || s.fails < 0 || !num(s.lockedUntil)) { launchKey = null; return false; }
      const t = now();
      launchKey = s.key;
      launchBorn = Math.min(s.expiresAt, t + limits.launchKeyTtlMs) - limits.launchKeyTtlMs;
      loginFails = Math.min(s.fails, limits.loginFailMax);
      loginLockedUntil = Math.min(s.lockedUntil, t + limits.loginLockMs);
      return true;
    },
    /** Takes the sessions of the previous process (exportSessions). Malformed entries are skipped; at most sessionMax.
     *  Returns the number taken. */
    importSessions(list) {
      if (!Array.isArray(list)) return 0;
      let n = 0;
      for (const e of list.slice(-limits.sessionMax)) {
        if (!e || !/^[0-9a-f]{64}$/.test(e.sid ?? '') || typeof e.csrf !== 'string' || !/^[0-9a-f]{16,128}$/.test(e.csrf)) continue;
        if (sessions.size >= limits.sessionMax && !sessions.has(e.sid)) sessions.delete(sessions.keys().next().value);
        sessions.set(e.sid, { csrf: e.csrf });
        n++;
      }
      return n;
    },
    /** Test seam: current pending confirmations (server-side records, never sent to the page). */
    _pending: () => pending,
  };
}
