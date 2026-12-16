// SPDX-License-Identifier: GPL-3.0-or-later
// What goes into the Alpha 0 zip (D133), and the checks that keep everything else out.
//
//   repoFiles(repo)                 -> [rel]   repo files the installed app needs at run time (allowlisted dirs and
//                                              files; no tests, fixtures, docs, Python, *.local.*)
//   importProblems(repo, rels)      -> [msg]   every relative import of a packaged .mjs resolves to a packaged file;
//                                              bare specifiers other than node:* are refused (no node_modules ships)
//   dataRefProblems(repo, rels)     -> [msg]   every repo data/*.json a packaged .mjs names by literal path ships
//   disabledModules(repo)           -> [name]  the host's always-disabled libobs modules, read from
//                                              app/host/src/obs_runtime.cpp (one source of truth)
//   selectObsRuntime(runtime, opts) -> { files: [{ src, dest, why }], modules, systemDlls, skipped }
//     Exactly the runtime files the host can load: the import closure (normal + delay-load tables, tools/package/pe.mjs)
//     of the host exe, its helper exes, the d3d11 graphics module and every libobs module it does not disable, plus
//     the CEF data files when obs-browser ships (en-US locale only), data/libobs and data/obs-plugins/<shipped module>.
//     Never: .pdb, the Qt frontend (obs64.exe), Qt plugin folders, disabled modules, data/obs-studio, scripting.
//     The Qt studio shell does not use the runtime's Qt (OBS's own Qt build, no offscreen plugin): it ships
//     self-contained in studio/ with the Qt 6.8.3 kit it was built with (STUDIO_FILES, D277).
//   allowProblems(paths) / forbiddenProblems(paths, { fontNames }) -> [msg]   (package-relative paths, '/' separators)
//   OFL_FONTS / OFL_FONT_LICENCES  the only font files that ship (D344), pinned by SHA-256
//   KILL_SOUNDS / KILL_SOUND_META  bundled CC0 1.0 kill sound effects (data/audio/kill-sounds/), pinned by SHA-256
//   fontNamesFromLicenceDoc(text)   -> ['Corbel', 'Consolas', ...]   bold names on "fonts" lines of docs/licence-headers.md
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { peInfo } from './pe.mjs';

export const HELPER_EXES = Object.freeze(['obs-ffmpeg-mux.exe', 'obs-nvenc-test.exe', 'obs-amf-test.exe', 'obs-qsv-test.exe']);

// Repo -> package (same relative paths, so the code's own REPO-relative lookups keep working in the install dir).
export const REPO_DIRS = Object.freeze([
  'app/host/lib', 'app/host/overlay',
  'services/analytics', // studio-ui's Growth API imports it (AN1b, D372)
  'services/bots', 'services/common', 'services/event-core', 'services/flags', 'services/learning', 'services/outputs', 'services/overlay-server', 'services/platform-connect', 'services/posting', 'services/project', 'services/studio-ui',
  'services/scene-builder', // studio-ui's scene builder routes import read.mjs and build.mjs (flag scene-builder)
  'services/supervisor', // launch.mjs imports the LU3 swap fronts and slots (D337)
  'services/elements', // overlay-server, the host overlay child and studio-ui's Elements routes import it (D463)
  'services/themes', // D523: studio-ui's automatic stream theme imports theme-engine.mjs (pick rules)
  'services/looks', // studio-ui's Looks settings routes import it (D517 L0 overrides, elements, previews; L1 transitions and the preview worker)
  'services/voice', // studio-ui's voice routes import voices.mjs
  'services/local-model', // posting's AI text, cover and rewrite run the local model through runner.mjs (D443 T1-T4)
  'services/assistant', // D518 Ask AI: studio-ui's assistant routes import providers, context, suggestions and the queue
  'services/plugins', // D512 amended: the in-app plugin download (studio-ui plugins routes, launch.mjs plugin root); no plugin files
  'ui', 'registry', 'tools/diag',
]);
// Bundled open-licence fonts (D344, 2026-11-11; replaces the blanket font ban). Only these exact files ship, each pinned by
// SHA-256 (sources and licence: docs/third-party-notices.md); every one is SIL Open Font Licence 1.1 with its licence text
// beside it. Any other font file is forbidden, and Microsoft fonts (docs/licence-headers.md) stay forbidden by name.
export const OFL_FONTS = Object.freeze({
  'data/fonts/Barlow-Bold.ttf': '84e6a4d61e7c3e21f3c50ea6a4f7e5303a3467864c038be6ea3759bab8d547f9',
  'data/fonts/Barlow-Regular.ttf': '95aa02c7c43096e0dd44d787ba6216864a67157e402adab59b35572e0c1577ea',
  'data/fonts/Barlow-SemiBold.ttf': '86577cb32f8abe3673db53ca0f4221e6856751a4f6730c867e00f720f8bb1fc5',
  'data/fonts/Exo2-Bold.ttf': '0bae8c900d1c84abfb5264c6867ec2113fd0507680861f79b206093ebe0ce374',
  'data/fonts/Exo2-Regular.ttf': 'b00c1abe9cccdaef971fb79d2445220ae53ab11643558d48063cb002e7e60293',
  'data/fonts/Exo2-SemiBold.ttf': '20a233e8c4b109c1203d9de6b126afff8b383eff0ccbc2bcfd7f5fde48b917f7',
  'data/fonts/Inter-Bold.ttf': '288316099b1e0a47a4716d159098005eef7c0066921f34e3200393dbdb01947f',
  'data/fonts/Inter-Regular.ttf': '40d692fce188e4471e2b3cba937be967878f631ad3ebbbdcd587687c7ebe0c82',
  'data/fonts/Inter-SemiBold.ttf': '78a843fade9d4612a5567302fb595b56976eb5fcebf4fea5a5912d638bafcde3',
  // BeatDrop titles, HUD text and captions (D413 item 3, user yes 2026-11-21); google/fonts @ 06bfe0d6
  'data/fonts/Anton-Regular.ttf': 'a4ba3a92350ebb031da0cb47630ac49eb265082ca1bc0450442f4a83ab947cab',
  'data/fonts/ChakraPetch-Bold.ttf': '65fbf76d95651697275e19db4d717c0e95a789ddd3476478b05292104db278a0',
  'data/fonts/ChakraPetch-SemiBold.ttf': '45264de3204ddbd5fb3e14a2402acd5c630d16650ae5fc221d2c52da46a6734b',
  'data/fonts/Rajdhani-Bold.ttf': '691470dd3286a14e9677940d0bf75796179841ba5215cbda1a2c8910a3226afd',
  'data/fonts/Rajdhani-SemiBold.ttf': '94bbd25a18ca665999feb05a537de9fd2b860dcfb78bbe9ca00270825bf235da',
  // Malayalam captions (C4, user yes 2026-11-24); google/fonts @ c1339027, the variable font as published
  'data/fonts/BalooChettan2-Variable.ttf': '8f0de4f81b40d314a129c55a3a9e58411868ca9a452edb57537488853f46db86',
  // 3D reel name looks (user yes 2026-12-10); google/fonts @ 0971bed9, Orbitron as the published variable font
  'data/fonts/Audiowide-Regular.ttf': 'c7c0f2b0f6fad8c623e31772ce79f94a4edb9321ffce9fce978ea892d20ae730',
  'data/fonts/BlackOpsOne-Regular.ttf': '282a825b5f294377387e3969f765408157dbea8da0f5d0aae68c6bc704b145b3',
  'data/fonts/Bungee-Regular.ttf': 'c4f5361ce120af3e6b9156d0bf379fa19cda2ea0cd18ac01fd99596c6bf66e3f',
  'data/fonts/Orbitron-Variable.ttf': 'f42db2dd16e642258e35782916eceb1dcdbea06fb958d77ad71dc5963587e8fd',
  'data/fonts/RussoOne-Regular.ttf': 'bc0abcc660bd8b7ad3000ecb2898a27c58a29a50f7ec81652fa12e75148d09df',
});
export const OFL_FONT_LICENCE_SHA = Object.freeze({
  'data/fonts/Barlow-OFL.txt': '186d750eb496a4c17a76385f82be6aea2ac1cf2de074a811d63786cf374ea73f',
  'data/fonts/Exo2-OFL.txt': 'cecc43de8bf5449d88fb03a6d33b0b569df304545d3b57760863e833a6434d45',
  'data/fonts/Inter-OFL.txt': '262481e844521b326f5ecd053e59b98c8b2da78c8ee1bdbb6e8174305e54935a',
  'data/fonts/Anton-OFL.txt': 'eee1d24ff8f553eb732237c7dd9b945a78313ed49ad6de02872a47277741b44a',
  'data/fonts/ChakraPetch-OFL.txt': '13831d02389d917d22fcfa6c79f98f8acbf61d230add0e73a4d4dc5f3bfb9e56',
  'data/fonts/Rajdhani-OFL.txt': 'f62ef357d3a1c3d27edd35a6e1ba350e8a8d13499797964eeadefbf0b3b15d1f',
  'data/fonts/BalooChettan2-OFL.txt': 'ad09b05dc8bc678c9daf7c4c5f7ef1f55e5726127f4330b2e98e40b9dffcb860',
  'data/fonts/Audiowide-OFL.txt': '4fe01b13ffb41faa8f030d84843a95dab32792dfeeca7c072abbfd3f4d6896ad',
  'data/fonts/BlackOpsOne-OFL.txt': 'f67ca4a200424868ee8fcd5464d7b35ac1cbf7723f6bfdbd19a8524689fab9a8',
  'data/fonts/Bungee-OFL.txt': 'ff43f39d2143afa2ef0a7009629d25f62de23f0614ecdaea6dd07f6c58c5d2b1',
  'data/fonts/Orbitron-OFL.txt': 'ab609b0e110d622435ff337cdf233288556e011bbf9bd0550be98846c0630819',
  'data/fonts/RussoOne-OFL.txt': '3ac1301549523d9861fedca12871f24e575fbd26d520632fc00ba849b471d275',
});
export const OFL_FONT_LICENCES = Object.freeze(Object.keys(OFL_FONT_LICENCE_SHA));
// Bundled CC0 1.0 kill sounds (2026-12-08; made here by tools/sounds/make-kill-sounds.mjs, docs/third-party-notices.md). Only these
// 17 .ogg files ship alongside manifest.json and LICENSE-CC0.txt; any other .ogg or arbitrary media stays forbidden.
export const KILL_SOUNDS = Object.freeze({
  'data/audio/kill-sounds/death-01.ogg': '4765a9fac4c083b22d867483b12ae31c198c06005e1e057cb888f5d80fbb97c5',
  'data/audio/kill-sounds/death-02.ogg': '2f1389280be774db9f7e16aa6fbe5afb40314befe3f06e0858583d0aec7c16e2',
  'data/audio/kill-sounds/death-03.ogg': '6809a11cc085647235ed3b5bf0590ce2189005890757497cbb689b937bd99508',
  'data/audio/kill-sounds/hit-01.ogg': '36280d6e107ebd950c5b9199976d33c315539074aacfa01c6a1bea12f08ecfeb',
  'data/audio/kill-sounds/hit-02.ogg': 'd953d632732de769a3217140a80c6ded2bbe1950091a1771e4eea99244ace646',
  'data/audio/kill-sounds/hit-03.ogg': 'a010c5f51bd62ac79248c3abd3b8ab4f3d77b5ef9454e50aa973205488ff6643',
  'data/audio/kill-sounds/kill-01.ogg': '2a1daa96652b05f7ba397daba97cae60b54558a586730412dcd994dd4a13a6bf',
  'data/audio/kill-sounds/kill-02.ogg': '149e267f9791353245b9345c037e868d35b596c9557a0617412e6d9c0edce9dd',
  'data/audio/kill-sounds/kill-03.ogg': 'c73b68f3ef07de170741e9fac4ca91761cbed8484a969627cf317795fdb1bd46',
  'data/audio/kill-sounds/loss-01.ogg': '7d25b937ff07910a51adfc1aca5e09d0d5276bfab947c5ce666ebd86e19ce407',
  'data/audio/kill-sounds/multi-2.ogg': '510efbc14eef17f4f0d2cf648322c3586642ab2b5dbf9343e6634b8ba0ce716e',
  'data/audio/kill-sounds/multi-3.ogg': '5168f2b8c87440877fb50038a83bb46691e970b84b179b79bea0eca7e712c87d',
  'data/audio/kill-sounds/multi-4.ogg': '22bca833f98c2473bac94af944ebdb5b4f0aba4d12fd2b2d3b3d29612cf06f5c',
  'data/audio/kill-sounds/streak-01.ogg': '1200e39f326a1f3c5c73e977795b920d599d300dcd1a04bd65d91451fb5b58c3',
  'data/audio/kill-sounds/streak-02.ogg': 'c48a1c1384d6222f1d5c98b6ccba5293aff8a68344f2d5d0441886ef9ee0172d',
  'data/audio/kill-sounds/streak-03.ogg': '1c9e3b51f0019982596c4c2c9c913428b4469a82d170373b5ec0529afa9a4e13',
  'data/audio/kill-sounds/win-01.ogg': 'de52556b2a7e15337fd88be0dceb2feb1d8b44047f82d1261a89083390d3535a',
});
export const KILL_SOUND_META = Object.freeze(['data/audio/kill-sounds/manifest.json', 'data/audio/kill-sounds/LICENSE-CC0.txt']);
export const REPO_FILES = Object.freeze([
  'LICENSE',
  'app/host/projects/test-card.project.json',
  'data/flags.json',
  'data/audio/health.json', // audio health watchdog values (launch.mjs loadAudioHealth; D297 proposed)
  'data/guide/tour.json', 'data/guide/hints.json', // tips and tours in the studio window (D294 proposed)
  'data/studio/tasks.json', // task panel: stall warning threshold (2026-11-10)
  'data/studio/storage.json', // storage manager limits and automatic tidy (services/studio-ui/storage.mjs, D469)
  // F6 live markers (services/event-core/live-markers.mjs): shared ranking rules + live-only values
  'data/clip/ranking.json', 'data/clip/live-markers.json',
  'data/clip/themes/cyberpunk.json', 'data/clip/themes/nuclear-wasteland.json', 'data/clip/themes/hellish-underground.json',
  'data/clip/themes/romance-pink.json', 'data/clip/themes/moods/wasteland-drone.json', 'data/clip/themes/moods/underground-dread.json',
  'data/clip/themes/moods/romance-glow.json', 'data/music/moods/starting-soon.json', 'data/schemas/music-mood.schema.json',
  'data/actions/catalogue.json', 'data/actions/catalogue.schema.json',
  'data/effects/fx-test.json', // the host render settings of the Looks game effect previews (services/looks/host-render.mjs, D517)
  'data/effects/guards.json', 'data/effects/flash-measurements.json', 'data/effects/live-fx.json', 'data/effects/chat-spotlight.json', 'data/effects/word-slam.json', 'data/effects/lucky-draw.json', // D493 live FX + D507 Chat Spotlight + D522 Chat Word Slam + D526 Lucky draw
  'data/mascots/packs.json', 'data/mascots/mascot-pack.schema.json', // Mascots product feature (services/overlay-server/mascots.mjs)
  'data/moderation/blocklist.json', 'data/moderation/blocklist.schema.json',
  'data/overlays/feed-scopes.json', 'data/overlays/mission-theme.json', 'data/overlays/mission-sitrep.json', // D495/D500 mission theme + SITREP
  'data/outputs/alpha-live.json', 'data/outputs/alpha-practice.json', 'data/outputs/guard/live-test-budget.json', 'data/outputs/guard/lag-pause.json', 'data/outputs/guard/stream-brake.json', // D494 (services/studio-ui/stream-brake.mjs)
  'data/outputs/guard/stream-quality.json', 'data/outputs/guard/load-log.json', 'data/outputs/addons/instagram-live.json', 'data/outputs/addons/facebook-live.json',
  'data/posting/templates.json', 'data/posting/limits.json',
  'data/posting/instagram-audience.json', 'data/posting/stories.json', 'data/posting/safe-pages.json', 'data/posting/youtube-posts.json', 'data/posting/kill-snaps.json', // D472 audience hours, stories
  'data/posting/instagram.json', // D444 Instagram Reels autopost (services/posting/instagram.mjs)
  'data/posting/post-text-library.json', // 2026-11-27 reach text library (services/posting/reach-text.mjs)
  'data/posting/channels.json', // YM several YouTube channels: per-channel posts a day (services/posting/accounts.mjs)
  // read at run time by shipped services; missing before alpha.23 (dataRefProblems below now catches this)
  'data/posting/auto-post-rules.json', 'data/posting/schedule.json', 'data/posting/quota.json', 'data/clip/targets.json', 'data/stream/stream-options.json',
  'data/stream/stream-presets.json', // D486 stream presets (services/studio-ui/stream-presets.mjs)
  'data/clip/learning-mix.json', // RP5 self-learning limits (services/learning/mix.mjs, D373)
  'data/schemas/project.schema.json',
  'data/profile.example.json', 'data/profile.schema.json',
  ...Object.keys(OFL_FONTS), ...OFL_FONT_LICENCES, // bundled theme fonts, the studio loads them from data/fonts (D344)
  ...Object.keys(KILL_SOUNDS), ...KILL_SOUND_META, // bundled CC0 kill sounds (data/audio/kill-sounds/)
  'data/release/alpha.json',
  // posting text style and growth timing (PT1/PT5, D409/D410): read at run time, missing from the package until now
  'data/posting/text-style.json', 'data/posting/growth-timing.json',
  'data/posting/ai-text.json', 'data/posting/ai-text-vocab.json', // AI post text prompt and checker vocabulary (D443 T2)
  'data/posting/snap-text.json', // kill snap hooks and call-to-action lines (D490, D492; services/posting/snap-style.mjs)
  'data/voice-callouts.json', // the voice call-out trigger words (D489; services/event-core/voice-callout.mjs), missing until D492
  'tools/package/run-installed.mjs', 'tools/package/zip.mjs',
  'tools/package/inno-post.mjs', // the Inno Setup installer's after-install step (tools/package/ujwalam.iss, 2026-12-04)
  // D483: what Setup can bring over from an earlier install, by group; the wizard, inno-post and the uninstaller use them
  'tools/package/import-groups.mjs', 'data/install/import-groups.json',
  'tools/package/settings-backup.mjs', // settings backup before an update, restore on rollback (Install-Ujwalam.ps1)
  // Qt shell exe path (services/studio-ui/launch.mjs imports EXE and qtDir)
  'app/studio/tools/build.mjs',
  // --mock (event core without Streamer.bot): imported by services/event-core/api/service.mjs
  'tools/mock/mock-streamerbot.mjs', 'tools/mock/mock-chat.mjs',
  // Live test kit (D305 proposed): texts and action name; the feedback collector imported by services/studio-ui/server.mjs
  'data/live/test-kit.json', 'data/live/chat-feedback-topics.json', 'tools/collect-stream-feedback.mjs',
  // Pre-stream readiness (D299) and stream recovery (D303) limits: read at run time, missing from the package before
  'data/live/readiness.json', 'data/live/recovery.json',
  // missing from the package until alpha.28 (the data check did not see paths built from import.meta.url): the host
  // watchdog (D374), the audience counters (F7) and the reel length, hook and transition limits (Settings > Clips)
  'data/live/host-watch.json', 'data/counters.json', 'data/clip/reel-length.json', 'data/clip/reel-hook.json', 'data/clip/transitions.json',
  'data/scene-builder/build-rules.json', // the scene builder's placement rules (services/scene-builder/build.mjs)
  'data/audio-tools/presets.json', // mixer strip tool presets (D399; services/studio-ui/audio-routes.mjs)
  'data/live/clean-gameplay.json', // clean gameplay recording bitrate and disk use (D413; services/studio-ui/clean-gameplay.mjs)
  'data/live/auto-scenes.json', // automatic scenes: states, holds, signals, role guesses (D511; services/event-core/auto-scenes.mjs)
  'data/live/picture-still.json', // BRB picture-still meter values (D511; services/clip/picture_still.py in the live clipper)
  'data/live/auto-theme.json', // D523 automatic stream theme: brand themes, gap, no-repeat (services/overlay-server/overlay-themes.mjs)
  'data/live/brb-reel.json', // BRB highlights page: clip kinds, pool, text, fades (D511; services/overlay-server/brb-reel.mjs)
  'data/plugins/move.json', // D512 amended: the Move download spec (URL + pinned SHA-256s) for the in-app download; never the plugin itself
  // local AI model runner (D443 T1): services/local-model/runner.mjs imports the live-check rule and reads its config
  'tools/live-check.mjs', 'data/ai/local-model.json',
]);
// data/luts: the app's own .cube LUTs, base "luts" of the alpha load (D381; services/studio-ui/alpha.mjs LUTS_DIR)
// data/looks: the realism looks (D445; services/project/looks.mjs), read by the UI server for Make realism scene
// data/look-settings: the Looks settings data (D517: categories.json, transition-looks.json), read by the UI server and
// the clip maker (services/clip/looks.py)
// data/scene-templates: the "Add a scene for a scenario" templates (services/scene-builder/scenarios.mjs); missing from
// every build up to alpha.53, so that window showed "HTTP 500: templates-unreadable". MV2 (D516): the scene packs in
// data/scene-templates/packs/<id>/ (pack.json + its templates) ship too: the "Add Move scenes" button reads them.
// Single-file setup (2026-11-19): the clip maker and face worker ship with the bundled Python, so their data ships too:
// every data/clip/*.json, the committed game packs (data/games/<id>/*.json and the pack schemas; never local/), the
// face-model list and the download manager's list (data/downloads).
export const REPO_GLOB_DIRS = Object.freeze([['data/platforms', /\.json$/], ['data/outputs/presets', /\.json$/], ['data/luts', /\.cube$/], ['data/looks', /^[a-z0-9-]+\.json$/], ['data/look-settings', /^[a-z0-9-]+\.json$/], ['data/transitions', /\.(json|webm)$/],
  ['data/scene-templates', /^(packs\/[a-z0-9-]+\/)?[a-z0-9-]+\.json$/], ['data/chat', /^[a-z0-9-]+\.json$/], ['data/clip', /^[a-z0-9-]+\.json$/], ['data/games', /^([a-z0-9-]+\/)?[a-z0-9-]+(\.schema)?\.json$/], ['data/models', /^[a-z0-9-]+\.json$/], ['data/downloads', /^[a-z0-9-]+\.json$/],
  // D523: the overlay theme packs and the studio colour themes the overlays can take (services/overlay-server/overlay-themes.mjs)
  ['data/overlay-themes', /^[a-z0-9-]+\.json$/], ['data/themes', /^[a-z0-9-]+\.json$/]]);
// Python sources of the clip maker and the face worker (run by runtime/python): .py only, no tests.
// D492: the Blender scripts of the 3D kill snaps (run by a Blender the user has; none ships) live in services/posting/snap3d.
export const PY_DIRS = Object.freeze(['services/clip', 'services/face', 'services/posting/snap3d']);
const PY_FILE = /^[a-z0-9_]+\.py$/;
const PY_TEST = /^(test_.*|.*_test)\.py$/;
// D391: the generated cyberpunk stingers (data/transitions/stingers/<id>-<h|v>.webm) are the only media that ships
export const STINGER_WEBM = /^data\/transitions\/stingers\/[a-z][a-z0-9-]*-[hv]\.webm$/;

const SKIP_IN_DIRS = [/\.test\.m?js$/i, /(^|\/)(tests?|fixtures|__pycache__|node_modules)\//i, /\.py$/i, /\.md$/i, /\.local\./i, /(^|\/)\./];

const posix = (p) => p.split(path.sep).join('/');

function walk(dir, base = dir, out = []) {
  for (const n of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, n.name);
    if (n.isSymbolicLink()) continue; // links never ship
    if (n.isDirectory()) walk(p, base, out);
    else if (n.isFile()) out.push(posix(path.relative(base, p)));
  }
  return out;
}

export function repoFiles(repo) {
  const out = new Set();
  for (const d of REPO_DIRS) {
    const abs = path.join(repo, d);
    if (!existsSync(abs)) throw new Error(`package: missing repo dir ${d}`);
    for (const r of walk(abs)) {
      const rel = `${d}/${r}`;
      if (SKIP_IN_DIRS.some((re) => re.test(rel))) continue;
      out.add(rel);
    }
  }
  for (const f of REPO_FILES) {
    if (!existsSync(path.join(repo, f))) throw new Error(`package: missing repo file ${f}`);
    out.add(f);
  }
  for (const [d, re] of REPO_GLOB_DIRS) {
    if (!existsSync(path.join(repo, d))) continue;
    for (const r of walk(path.join(repo, d))) if (re.test(r) && !SKIP_IN_DIRS.some((x) => x.test(r))) out.add(`${d}/${r}`);
  }
  for (const d of PY_DIRS) {
    for (const n of readdirSync(path.join(repo, d))) if (PY_FILE.test(n) && !PY_TEST.test(n)) out.add(`${d}/${n}`);
  }
  return [...out].sort();
}

const IMPORT_RE = /(?:^|[\s;])(?:import|export)\s[^'"`;]*?from\s*['"]([^'"]+)['"]|(?:^|[\s;(=])import\s*\(\s*['"]([^'"]+)['"]\s*\)|^\s*import\s+['"]([^'"]+)['"]/gm;

export function importProblems(repo, rels) {
  const set = new Set(rels);
  const problems = [];
  for (const rel of rels) {
    if (!/\.m?js$/.test(rel) || rel.startsWith('ui/')) continue; // ui/ holds plain browser scripts
    const text = readFileSync(path.join(repo, rel), 'utf8');
    for (const m of text.matchAll(IMPORT_RE)) {
      const spec = m[1] ?? m[2] ?? m[3];
      if (spec.startsWith('node:')) continue;
      if (!spec.startsWith('.')) { problems.push(`${rel}: bare import "${spec}" (no node_modules ships)`); continue; }
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec));
      if (!set.has(target)) problems.push(`${rel}: import "${spec}" -> ${target} is not in the package`);
    }
  }
  return problems;
}

// A data file a packaged module names by literal parts, e.g. path.join(REPO, 'data', 'posting', 'x.json').
// The base must be the repo root by name (REPO, REPO_ROOT, ROOT): a join on another folder (a cache, the data dir) names
// a file the app writes, not a shipped one. Either quote style. Comments are stripped first (Codex review).
const DATA_REF_RE = /path\.(?:join|resolve)\(\s*(?:REPO|REPO_ROOT|ROOT)\s*,\s*((?:(?:'[^'\n]+'|"[^"\n]+")\s*,?\s*)+)\)/g;
// The same parts after any base that climbs to the repo root from the module's own folder, e.g.
// path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'live', 'host-watch.json') (missed until
// alpha.27, which shipped without data/live/host-watch.json: the host watchdog was off in the install).
const DATA_REF_UP_RE = /path\.(?:join|resolve)\([^;]*?,\s*(?:(?:'\.\.'|"\.\.")\s*,\s*)+((?:'data'|"data")\s*,\s*(?:(?:'[^'\n]+'|"[^"\n]+")\s*,?\s*)+)\)/g;
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"\\])\/\/.*$/gm, '$1');
// Local-only files (gitignored, the user's own): never shipped, never a problem.
const LOCAL_ONLY_DATA = /\.local\./;

/** Every data file a packaged .mjs reads by a literal path (and that exists in the repo) is in the package. */
export function dataRefProblems(repo, rels) {
  const set = new Set(rels);
  const problems = [];
  for (const rel of rels) {
    if (!/\.m?js$/.test(rel) || rel.startsWith('ui/')) continue;
    const text = stripComments(readFileSync(path.join(repo, rel), 'utf8'));
    for (const m of [...text.matchAll(DATA_REF_RE), ...text.matchAll(DATA_REF_UP_RE)]) {
      const target = [...m[1].matchAll(/'([^']+)'|"([^"]+)"/g)].map((x) => x[1] ?? x[2]).join('/');
      if (!target.startsWith('data/') || !/\.json$/.test(target) || LOCAL_ONLY_DATA.test(target)) continue;
      if (!existsSync(path.join(repo, target))) continue; // a file the user or the app writes, not a shipped one
      if (!set.has(target)) problems.push(`${rel}: reads ${target}, which is not in the package`);
    }
  }
  return problems;
}

export function disabledModules(repo) {
  const src = readFileSync(path.join(repo, 'app', 'host', 'src', 'obs_runtime.cpp'), 'utf8');
  const m = /disabled_for\([^)]*\)\s*\{\s*std::vector<std::string>\s+d\s*=\s*\{([^}]*)\}/.exec(src);
  if (!m) throw new Error('package: cannot read the always-disabled module list from obs_runtime.cpp');
  const names = [...m[1].matchAll(/"([a-z0-9-]+)"/g)].map((x) => x[1]);
  if (names.length < 5) throw new Error('package: disabled module list looks wrong');
  return names;
}

export function selectObsRuntime(runtime, { hostExe, disabled, cefLocales = ['en-US'] }) {
  const bin = path.join(runtime, 'bin', '64bit');
  const plug = path.join(runtime, 'obs-plugins', '64bit');
  if (!existsSync(path.join(bin, 'obs.dll'))) throw new Error('package: obs.dll not found under <runtime>/bin/64bit');
  const pool = new Map(); // lower-case basename -> { abs, dest }
  for (const [dir, destDir] of [[bin, 'obs/bin/64bit'], [plug, 'obs/obs-plugins/64bit']]) {
    for (const n of readdirSync(dir)) {
      if (!/\.(dll|exe)$/i.test(n) || !statSync(path.join(dir, n)).isFile()) continue;
      pool.set(n.toLowerCase(), { abs: path.join(dir, n), dest: `${destDir}/${n}`, name: n });
    }
  }
  const info = new Map();
  const pe = (abs) => { if (!info.has(abs)) info.set(abs, peInfo(readFileSync(abs))); return info.get(abs); };

  const modules = [];
  for (const n of readdirSync(plug)) {
    if (!/\.dll$/i.test(n)) continue;
    if (pe(path.join(plug, n)).exports.includes('obs_module_load')) modules.push(n.replace(/\.dll$/i, ''));
  }
  const dis = new Set(disabled);
  const shipped = modules.filter((m) => !dis.has(m)).sort();
  const browser = shipped.includes('obs-browser');

  const files = new Map(); // dest -> { src, dest, why }
  const add = (src, dest, why) => { if (!files.has(dest)) files.set(dest, { src, dest, why }); };
  const queue = [];
  const systemDlls = new Set();
  const enqueue = (key, why) => {
    const e = pool.get(key.toLowerCase());
    if (!e) { systemDlls.add(key.toLowerCase()); return; }
    if (files.has(e.dest)) return;
    add(e.abs, e.dest, why);
    queue.push(e.abs);
  };
  // Roots
  queue.push(hostExe);
  for (const h of HELPER_EXES) {
    const abs = path.join(bin, h);
    if (!existsSync(abs)) throw new Error(`package: helper ${h} missing from the runtime`);
    add(abs, `bin/${h}`, 'helper exe (next to the host exe)');
    queue.push(abs);
  }
  enqueue('libobs-d3d11.dll', 'graphics module (loaded by name)');
  // libobs LoadLibrary()s libobs-winrt at startup (no import entry); without it the host logs "LoadLibrary failed".
  enqueue('libobs-winrt.dll', 'loaded by name by libobs (WinRT helpers)');
  for (const m of shipped) enqueue(`${m}.dll`, 'libobs module');
  if (browser) {
    for (const n of ['obs-browser-page.exe', 'libEGL.dll', 'libGLESv2.dll']) enqueue(n, 'CEF (obs-browser)');
  }
  while (queue.length) {
    const abs = queue.shift();
    const i = pe(abs);
    for (const d of [...i.imports, ...i.delayImports]) {
      const e = pool.get(d.toLowerCase());
      const why = `import of ${path.basename(abs)}`;
      if (e && /^obs-plugins/.test(path.relative(runtime, e.abs)) && modules.includes(e.name.replace(/\.dll$/i, '')) && dis.has(e.name.replace(/\.dll$/i, ''))) {
        throw new Error(`package: ${path.basename(abs)} imports the disabled module ${e.name}`);
      }
      enqueue(d, why);
    }
  }
  if (browser) {
    for (const n of readdirSync(plug)) {
      const abs = path.join(plug, n);
      if (statSync(abs).isFile() && /\.(pak|dat|bin)$/i.test(n)) add(abs, `obs/obs-plugins/64bit/${n}`, 'CEF data (obs-browser)');
    }
    for (const l of cefLocales) {
      const abs = path.join(plug, 'locales', `${l}.pak`);
      if (!existsSync(abs)) throw new Error(`package: CEF locale ${l}.pak missing`);
      add(abs, `obs/obs-plugins/64bit/locales/${l}.pak`, 'CEF locale');
    }
  }
  const dataRoot = path.join(runtime, 'data');
  // Not from data/: .pdb files, and the virtual camera DirectShow filter (it needs an admin registration by the OBS
  // frontend; the host never uses it).
  const dataSkip = (r) => /\.pdb$/i.test(r) || /(^|\/)obs-virtualcam-module/i.test(r);
  for (const r of walk(path.join(dataRoot, 'libobs'))) if (!dataSkip(r)) add(path.join(dataRoot, 'libobs', r), `obs/data/libobs/${r}`, 'libobs data (effects)');
  for (const m of shipped) {
    const d = path.join(dataRoot, 'obs-plugins', m);
    if (existsSync(d)) for (const r of walk(d)) if (!dataSkip(r)) add(path.join(d, r), `obs/data/obs-plugins/${m}/${r}`, `data of ${m}`);
  }
  // Everything else in the runtime is skipped; summarised for the evidence.
  const taken = new Set([...files.values()].map((f) => path.resolve(f.src).toLowerCase()));
  const skipped = { files: 0, bytes: 0, byReason: {}, notImported: [] };
  const reason = (rel) => {
    if (/\.pdb$/i.test(rel)) return 'debug symbols (.pdb)';
    const base = path.posix.basename(rel).replace(/\.dll$/i, '');
    if (rel.startsWith('obs-plugins/') && dis.has(base)) return 'disabled module';
    if (rel.startsWith('data/obs-plugins/') && dis.has(rel.split('/')[2])) return 'data of a disabled module';
    if (/^obs-plugins\/64bit\/locales\//.test(rel)) return 'CEF locale other than en-US';
    if (/^bin\/64bit\/(platforms|imageformats|styles|iconengines)\//.test(rel)) return 'Qt plugin folder (no Qt UI in the host)';
    if (/^data\/(obs-studio|obs-scripting)\//.test(rel)) return 'OBS frontend / scripting data';
    if (/obs-virtualcam-module/i.test(rel)) return 'virtual camera filter (not used)';
    return 'not imported by anything the host loads';
  };
  for (const rel of walk(runtime)) {
    if (taken.has(path.resolve(runtime, rel).toLowerCase())) continue;
    const r = reason(rel);
    skipped.files++;
    skipped.bytes += statSync(path.join(runtime, rel)).size;
    skipped.byReason[r] = (skipped.byReason[r] ?? 0) + 1;
    if (r === 'not imported by anything the host loads') skipped.notImported.push(rel);
  }
  return { files: [...files.values()].sort((a, b) => a.dest.localeCompare(b.dest)), modules: { all: modules.sort(), shipped, disabled: [...dis].sort() }, systemDlls: [...systemDlls].sort(), skipped };
}

// ujwalam-start.exe: the shortcuts' windowless start (app/studio/src/start_stub.cpp; 2026-11-08, no console window).
// ujwalam-posting.exe: the posting monitor's tray program (app/studio/src/posting_tray.cpp; D540 M1, 2026-12-15).
// Ujwalam-Setup.exe (app/setup, 2026-11-18) is no longer packaged from 1.0.2 on: the Inno Setup installer
// (tools/package/ujwalam.iss, 2026-12-04) installs, updates and uninstalls.
export const TOP_FILES = Object.freeze(['Install-Ujwalam.ps1', 'Ujwalam.cmd', 'ujwalam-start.exe', 'ujwalam-posting.exe', 'ujwalam.ico', 'README.txt', 'HOW-TO.md', 'CHANGELOG-alpha.md', 'SHA256SUMS.txt', 'release.json', 'package.json', 'LICENSE']);

/** Every packaged path must match the allowlist (package-relative, '/' separators). */
export function allowProblems(paths) {
  const exact = new Set([...TOP_FILES, ...REPO_FILES]);
  const dirPrefixes = REPO_DIRS.map((d) => `${d}/`);
  const ok = (p) => exact.has(p)
    || dirPrefixes.some((d) => p.startsWith(d))
    || REPO_GLOB_DIRS.some(([d, re]) => p.startsWith(`${d}/`) && re.test(p.slice(d.length + 1)))
    || /^notices\/[A-Za-z0-9._-]+$/.test(p)
    // the build's own changelog section: CHANGELOG-alpha.md for an alpha, the release's file (CHANGELOG-1.0.md) for a release
    || /^CHANGELOG-[A-Za-z0-9.]{1,20}\.md$/.test(p)
    || new RegExp(`^bin/(ujwalam-host\\.exe|${HELPER_EXES.map((h) => h.replace(/[.-]/g, '\\$&')).join('|')})$`).test(p)
    || /^obs\/bin\/64bit\/[^/]+\.(dll|exe)$/i.test(p)
    || /^studio\/(ujwalam-studio\.exe|Qt6(Core|Gui|Widgets|Network)\.dll|platforms\/q(windows|offscreen)\.dll)$/.test(p)
    // JPEG decoder for the review frames (2026-11-22: without it Review reads showed no picture)
    || /^studio\/imageformats\/qjpeg\.dll$/.test(p)
    // Qt Quick for the QML studio window (D360): its DLLs and the imports under studio/qml (QtQml, QtQuick only)
    || /^studio\/Qt6(Qml|QmlModels|QmlMeta|QmlWorkerScript|Quick|QuickControls2|QuickControls2Basic|QuickControls2BasicStyleImpl|QuickControls2Impl|QuickTemplates2|OpenGL|QuickDialogs2|QuickDialogs2QuickImpl|QuickDialogs2Utils|QuickLayouts)\.dll$/.test(p)
    || /^studio\/qml\/(QtQml|QtQuick)(\/[A-Za-z0-9_.-]+)*\/[A-Za-z0-9_.-]+\.(dll|qml|qmltypes|js|mjs|json|png|svg)$|^studio\/qml\/(QtQml|QtQuick)(\/[A-Za-z0-9_.-]+)*\/qmldir$/.test(p)
    || /^obs\/obs-plugins\/64bit\/([^/]+\.(dll|exe|pak|dat|bin)|locales\/[A-Za-z-]+\.pak)$/i.test(p)
    || /^obs\/data\/(libobs|obs-plugins)\/[^]+$/.test(p)
    // Single-file setup (2026-11-19): bundled runtimes (data/runtime/bundle.json), the Python workers' sources, and the
    // Visual C++ runtime DLLs next to the top folder, bin/ and studio/ (obs/ folders are covered above).
    || /^runtime\/(node|python|ffmpeg)\/[^]+$/.test(p)
    || PY_DIRS.some((d) => p.startsWith(`${d}/`) && PY_FILE.test(p.slice(d.length + 1)) && !PY_TEST.test(p.slice(d.length + 1)))
    || /^((bin|studio)\/)?(concrt140|msvcp140(_1|_2|_atomic_wait|_codecvt_ids)?|vccorlib140|vcruntime140(_1|_threads)?)\.dll$/i.test(p);
  return paths.filter((p) => !ok(p)).map((p) => `not on the allowlist: ${p}`);
}

const FONT_EXT = /\.(ttf|otf|ttc|woff2?|fon|eot)$/i;
const FORBIDDEN = [
  [/(^|\/)legacy(\/|$)/i, 'legacy/ (private reference, never distributed)'],
  [/\.local\./i, '*.local.* (local-only file)'],
  [/(^|\/)profile\.local/i, 'local profile'],
  [/(^|\/)docs\//i, 'docs/ (only notices and README ship)'],
  [/(^|\/)evidence\/private(\/|$)/i, 'docs/evidence/private'],
  [/(^|\/)feedback\//i, 'feedback/ (live feedback captures)'],
  [/(^|\/)out\//i, 'out/ (build output; only the built host exe (bin/) and studio exe (studio/) ship)'],
  [/(^|\/)(recordings|replay|markers|logs|projects\/_old)\//i, 'user data folder'],
  [/(^|\/)(\.git|\.claude|\.venv|node_modules|secrets|session file)(\/|$)/i, 'repo-internal or secret folder'],
  [/(^|\/)(\.env[^/]*|\.agent-lock|host\.local\.json|flags\.local\.json|host-config\.json|outputs-params\.json|system\.json|host\.json)$/i, 'local state or secret file'],
  [/\.(mkv|mp4|mov|flv|ts|webm|wav|m4a|mp3|ogg|log|pdb|pem|key|pfx|p12|sqlite|db)$/i, 'media, log, symbols, key or database file'],
  [/(^|\/)data\/(labels|datasets)(\/|$)/i, 'labels or datasets'],
  // Committed game packs ship (the clip maker reads them, 2026-11-19); a pack's local/ folder (training data) never does.
  [/(^|\/)data\/games\/[^/]+\/local(\/|$)/i, 'local game-pack data (training footage, crops)'],
];
// Third-party package files inside the bundled Python (e.g. certifi's public CA bundle cacert.pem) are not user media,
// keys or logs: only the extension rule is lifted there; every other rule still applies.
const SITE_PACKAGES = /^runtime\/python\/Lib\/site-packages\//;
const EXT_RULE = FORBIDDEN.find(([, why]) => why.startsWith('media'))[0];

export function forbiddenProblems(paths, { fontNames = [] } = {}) {
  const out = [];
  const fontRes = fontNames.map((n) => new RegExp(`(^|/)${n.toLowerCase().slice(0, 6)}[^/]*$`, 'i'));
  for (const p of paths) {
    for (const [re, why] of FORBIDDEN) if (re.test(p) && !STINGER_WEBM.test(p) && !Object.hasOwn(KILL_SOUNDS, p) && !(re === EXT_RULE && SITE_PACKAGES.test(p))) out.push(`forbidden (${why}): ${p}`);
    if (FONT_EXT.test(p) && !Object.hasOwn(OFL_FONTS, p)) out.push(`forbidden (font file not on the OFL allowlist OFL_FONTS; Microsoft fonts are never redistributable): ${p}`);
    if (fontRes.some((re) => re.test(p)) && (FONT_EXT.test(p) || !/\.(m?js|json|css|html|txt)$/i.test(p))) out.push(`forbidden (Microsoft font named in docs/licence-headers.md): ${p}`);
  }
  return out;
}

export function fontNamesFromLicenceDoc(text) {
  const names = new Set();
  for (const line of text.split(/\r?\n/)) {
    if (!/font/i.test(line)) continue;
    if (!/never|not redistributable|microsoft/i.test(line)) continue;
    for (const m of line.matchAll(/\*\*([A-Z][A-Za-z]+)\*\*/g)) names.add(m[1]);
  }
  return [...names];
}
