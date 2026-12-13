# Theme packs TP0, TP1 tool, TP2 and the TP4 engine core: evidence (2026-12-13)

Plan: `docs/plan/2026-12-13-theme-packs-and-auto-theme.md`. Branch `feat/theme-packs`. Status: **unverified**
(no browser render, no host capture, no real stream yet).

## What was built

| Step | Files | What it does |
|---|---|---|
| TP0 | `data/overlay-themes/solar-obsidian.json`, `data/overlay-themes/geiger-bunker.json` | Overlay token values for the two new packs (same 35 token names as the brand token set every overlay page reads). |
| TP0 | `services/overlay-server/overlay-themes.mjs` | Loads and checks the files; builds `[data-theme="<id>"]` CSS blocks. Only known token names; values only hex, rgb()/rgba() or shadow lists. A file with anything else is left out whole. |
| TP0 | `services/overlay-server/static.mjs`, `index.mjs` | Serves the blocks at `/_ujwalam/overlay-themes.css` (404 when not wired). |
| TP0 | `services/overlay-server/pages/ujwalam-panel/index.html` | The token panel loads the sheet after the brand set, so the scene builder's `?theme=solar-obsidian` / `geiger-bunker` picks the pack. |
| TP1 | `tools/theme-pack-convert.mjs` | Reference MP4 clips to VP9 WebM: SHA-256 dedupe, probe, border classification, keyed on the measured key colour (alpha) or kept opaque for screen blending (black), manifest. Single-threaded, lowest process priority. Output to a folder outside the repo. |
| TP2 | `data/scene-templates/{gameplay-minimal,post-match-debrief,just-chatting,co-op-dual-cam,watch-party}.json` | Five new scene types, H and V, V inside the safe box. Co-op and Watch party use the screen role (`needsScreen`). |
| TP4 wiring | `overlay-themes.mjs` (`createThemeState`), `static.mjs` (`/_ujwalam/theme.json`), `index.mjs` (`theme` on the overlay server API), `relay/theme-follow.js`, 13 `pages/ujwalam-*/index.html` | The live overlay theme: set() takes only a checked id or null (brand). Every own page that reads brand tokens links the pack sheet after them and the follower script, which polls theme.json every 2 s and sets data-theme (a page opened with ?theme= keeps its fixed pick). No studio control calls set() yet. |
| TP4 core | `services/themes/theme-engine.mjs` | Eligibility (pack flag, light themes out of gameplay roles, seasonal window), score (game affinity + palette match in OKLab), seeded weighted pick with no-repeat-last-2 (the settled pool), and the automatic-change gate (lock, busy screen, 10-minute gap, scene switch or quiet moment). Not wired into the studio yet. |

## Tests (each file run alone, `UJWALAM_HEADLESS=1 node --test --test-concurrency=1 tests/<file>`)

| File | Result |
|---|---|
| overlay-themes.test.mjs | 8/8 pass (incl. live state, theme.json route, every page linked) |
| brb-reel, campop, chat-spotlight, element-flash-static, element-pops, elements-e5, elements-e6, elements, event-core-counters-direct, live-fx, looks-l3b-ports, mascots, mission-theme, test-broadcast (every test file that reads the page files) | all pass (19, 19, 17, 3, 20, 9, 18, 53, 9, 26, 14, 12, 25, 14) |
| theme-engine.test.mjs | 4/4 pass |
| theme-pack-convert.test.mjs | 4/4 pass |
| scene-scenarios.test.mjs | 40/40 pass (IDS extended; the screen-placeholder check now follows `needsScreen`) |
| studio-ui-scene-templates.test.mjs | 5/5 pass |
| scene-pack-rotation.test.mjs | 8/8 pass |
| studio-ui-scene-pack.test.mjs | 3/3 pass |
| overlay-server.test.mjs | 22/22 pass |
| brb-reel.test.mjs | 19/19 pass |
| scene-builder-theme.test.mjs, scene-builder-build.test.mjs | 17/17, 20/20 pass |
| `node tools/lint.mjs` | 0 findings (whole worktree, after all files above) |

NOT RUN: `studio-qml-scenarios.test.mjs` (needs the built Qt studio; its card list was extended to match), full CI,
host suites. The live lane (studio open) blocks native builds and full CI.

## TP1 key check

Generated green screens are not pure green: one clip's border measured rgb(17,184,30). Keying on pure `0x00FF00`
at similarity 0.16 left 10-25 % alpha on the background (grey noise); keying on the measured colour at 0.12 / 0.06
gave alpha 0 across the bottom 40 px strip (16 samples) and a clean frame (checked by eye on a PNG, kept local).
Dry run on the first theme: 28 clips to convert (19 green, 9 black), 1 byte-identical duplicate, 1 left out
(plasma ribbons: border is neither a key colour nor black, needs a look). Converted clips stay in the local
`_data` folder (the user's reference material, never committed).

Full run (2026-12-13, studio open, single thread, lowest priority, about 25 s per clip):

| Theme | Converted | Keyed | Black (screen blend) | Duplicates | Left out (background not a key colour) | Size |
|---|---|---|---|---|---|---|
| Solar Obsidian | 28 | 19 green | 9 | 1 | 1 (plasma ribbons) | 26 MB |
| Geiger Bunker | 36 | 30 magenta | 6 | 2 | 7 (both blast-door stingers, plaque, steel replay bezel, steel wings, tug-of-war bar, UI glide) | 24 MB |

Spot checks by eye (one frame each, PNG kept local): the amber header (green key) is clean; the goal bar (magenta
key) is clean apart from a faint magenta fringe on the top edge. Several clips have text baked in by the generator
(for example a sub-goal count): those are frame and motion references, not usable elements as they are.

## Open

- Trim points (entrance < 600 ms, exit < 400 ms) and stinger `pointMs` per clip: set when each clip is bound to an
  element in TP3; the manifest records full length.
- `fx test` (<= 3 flashes/s) on every converted clip: pending.
- Black-background clips are kept opaque for screen blending; the two black-background stingers need a decision
  (screen-blend layer or a luma key) before use as stingers.
- Engine wiring (flags `theme-auto`, `theme-pack-*`, live pickers, Keep-this-theme lock): done, see
  `docs/evidence/2026-12-13-theme-packs-tp4-auto-theme.md`. No `scene-types-v2` flag: the new roles act only when
  the user adds the matching scene.
