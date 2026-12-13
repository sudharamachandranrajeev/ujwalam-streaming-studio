# Theme packs TP4: automatic stream theme, new scene types live, controls (evidence, 2026-12-13)

Plan: `docs/plan/2026-12-13-theme-packs-and-auto-theme.md`; decision D523. Branch `feat/theme-packs`, uncommitted.
Status: **unverified** (no Qt build in this worktree, no browser render, no real stream yet). Earlier steps:
`docs/evidence/2026-12-13-theme-packs-tp0-tp2.md`.

## What was built

| Part | Files | What it does |
|---|---|---|
| Theme list | `services/overlay-server/overlay-themes.mjs` | `liveThemes()` = the 2 packs, the 3 brand themes (`data/live/auto-theme.json`, accents from the brand token set) and the 15 studio colour themes (`data/themes`, mapped to the 35 overlay tokens). `createThemeState()` is file-backed (`<data>/live/overlay-theme.json`, atomic write) so the studio process writes and the overlay server reads (stat cache). |
| Engine | `services/studio-ui/auto-theme.mjs` | Runs on the studio status tick only while live with `theme-auto` on. Picks with the TP4 core (game affinity from `data/games/<id>/themes.json`, palette match from the live clipper's accent, seeded pick, no repeat of the last 2). Changes only after the 10-minute gap, never during a camera pop or SITREP card, and in a match only with a scene switch. Routes: `GET /ui/api/theme`, `POST /set`, `/lock`, `/shuffle`. |
| Palette input | `services/clip/picture_still.py`, `live_worker.py` | The live clipper's still-picture check also writes the frame's accent (mean of the most colourful tenth; none for a grey picture) into its state file. No extra frame reads. |
| Scene types | `services/event-core/auto-scenes.mjs`, `data/live/auto-scenes.json` | New role `post-match` (debrief scene after a match, only if the project has one); Just Chatting, Co-op and Watch party are manual-only templates (never guessed from a name); `gameplay-minimal` joins the gameplay rotation as tag `minimal`. |
| Just Chatting | `services/studio-ui/auto-scenes.mjs` | `POST /ui/api/auto-scenes/just-chatting`: live and in the lobby only (409 otherwise), puts the project's Just Chatting scene on air and starts the usual wait after a scene click. |
| Flags | `data/flags.json` | `theme-auto`, `theme-pack-solar-obsidian`, `theme-pack-geiger-bunker`: on by default (D523), plain toggles in Settings > Show. |
| Studio UI | `app/studio/qml/SettingsShow.qml`, `Store.qml`, `OnAirBar.qml` | STREAM THEME card: the three switches, the theme picker, Keep this theme, Shuffle now, the current theme line. On-air bar: Just chatting button, shown only live in the lobby when a Just Chatting scene exists and is not already on air. |
| Just Chatting suggestion | `services/studio-ui/auto-scenes.mjs`, `Store.qml`, `OnAirBar.qml` | After 5 minutes in the lobby with a Just Chatting scene, the status view sets `suggestJustChatting`: the studio says so once and the on-air bar button turns primary. |
| Clip fx test (TP3) | `tools/theme-pack-convert.mjs --check` | Decodes each converted clip small over black (keyed alpha applied), single-threaded at the lowest priority, through the effects' flash detector; writes flash { peak, pass } and visibleMs { first, last } into the local manifest. |
| Control page | `ui/index.html`, `ui/js/api.js`, `ui/js/app.js` | Stream theme panel: picker, Keep this theme, Shuffle now; refreshes every 15 s so automatic changes show. |
| Package | `tools/package/manifest.mjs` | Ships `services/themes`, `data/live/auto-theme.json`, `data/overlay-themes/*.json` and `data/themes/*.json`. |

## Tests (each file run alone, `UJWALAM_HEADLESS=1 node --test --test-concurrency=1 tests/<file>`)

| File | Result |
|---|---|
| studio-ui-auto-theme.test.mjs | 10/10 pass (incl. the 5-minute suggestion) |
| theme-pack-convert.test.mjs | 6/6 pass (incl. check arguments, drawn share, visible span) |
| studio-ui-theme-panel.test.mjs (new: control page panel) | 1/1 pass |
| overlay-themes.test.mjs, theme-engine.test.mjs | 8/8, 4/4 pass |
| auto-scenes.test.mjs, auto-scenes-rotation.test.mjs | 31/31, 31/31 pass |
| studio-ui-auto-scenes.test.mjs, studio-ui-auto-scenes-rotation.test.mjs | 15/15, 6/6 pass |
| flags.test.mjs, feature-settings.test.mjs, studio-ui-flags-feedback.test.mjs | 10/10, 8/8, 16/16 pass |
| overlay-server.test.mjs, element-pops.test.mjs | 23/23, 20/20 pass |
| live-updates, studio-ui-layer-remove, studio-ui-nudge, studio-ui-elements-card, studio-ui-golive-list (control page in a vm) | 27/27, 3/3, 3/3, 2/2, 2/2 pass (three stub Apis gained `theme`) |
| scene-scenarios.test.mjs, studio-ui-scene-templates.test.mjs | 40/40, 5/5 pass |
| package-alpha.test.mjs | 21 pass, 3 skipped (no build) |
| `tests/py/test_picture_still.py` | 16 tests OK |
| `node tools/lint.mjs` | 0 findings |
| qmllint (Qt 6.8.3) on SettingsShow, OnAirBar, Store | parses (exit 0); a broken sample file gives a non-zero exit, so the check is real. Only the usual import-resolution warnings. |

## Clip fx test run (2026-12-13, off air, one clip at a time, lowest priority)

`node tools/theme-pack-convert.mjs --check` on both local pack folders: Solar Obsidian 28/28 pass, Geiger Bunker 36/36
pass, 0 not measured; highest peak 1.5 flashes per second (limit 3). Control: a generated 5 Hz black/white clip
through the same path reports 5/s and OVER, so the path sees flashes. Measured over black only; over a bright game
picture the contrast is lower. Results live in the local manifests (the clips are the user's references, not committed).

NOT RUN: the studio QML probe tests (no Qt build in this worktree), full CI, host suites, a real stream.

## Open

- TP3: element presets per theme, final trim points and stinger `pointMs` per clip, black-background stingers.
- Pack stingers, ambient loops and sounds that change with the theme.
- In-app check of the STREAM THEME card and the Just chatting button once a studio build runs.

## Follow-up (2026-12-13, after the merge with Chat Word Slam)

| Change | Proof |
|---|---|
| TP3 element presets: one Solar Obsidian and one Geiger Bunker look for each of 11 element kinds (22 presets; image badge and sticker carry the user's own images and are left out). Colours stay the live theme's tokens; the pack sets shape, edge, glow and motion. | `validate-registry` PASS; elements.test.mjs 53/53 (the CTA count now names the theme presets); every other elements test file passes; `node tools/element-flash-test.mjs --only "(solar-obsidian\|geiger-bunker)$"`: 44 runs (H and V), worst 0 flashes/s |
| Status snapshot `theme` no longer reads a flag (it turned the user's own settings save into an extra data-reload task). | studio-tasks.test.mjs 12/12 (failed in the full CI before) |
| scene-pack-rotation test counts the Gameplay minimal template among the rotation templates. | scene-pack-rotation.test.mjs 8/8 |
| In-app check of the STREAM THEME card (built studio, headless probe): card, three switches ON, picker loaded, Keep this theme, Shuffle now, plain words; no Just chatting button off air. | studio-qml-stream-theme.test.mjs 1/1 |
| The Word Slam page follows the live theme; the package ships its settings file. | overlay-themes 8/8, package-alpha 23/23 |
