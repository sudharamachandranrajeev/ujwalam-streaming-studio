# MV2: the "Move showcase" scene pack and the "Add Move scenes" button (D516), 2026-12-11

Result: **PASS** for the MV2 items of `docs/plan/2026-12-06-move-plugin-and-scenes.md` that can be checked without a
real stream. Six new scenes on H and V share the game, camera, chat, alerts, wordmark and two bars. Under Move every
shared layer glides between every pair of the pack's cycle on H and V, or stays still or parked where it does not move.
The pack and its scenes stay `status: unverified` until they are used on a real stream (see the end).

Setup: studio closed (`node tools/live-check.mjs` said `live-check: off air` before every host, GPU and QML run). Host
and studio built from this branch (`worktree-agent-a69a0b120c0f573d2`, based on `codex/reel-mix-long-video` at
`8b8cea4c`). Move 3.2.2 is in the gitignored dev plugin root `.vendor/obs-plugins/move-transition`. RTX 4050 Laptop GPU
with NVENC. Tests are headless (`UJWALAM_HEADLESS=1`, `--headless`). All test projects use the fixture profile
(placeholder brand); no real names, footage or faces.

## Commands

```
node tools/live-check.mjs
node --test tests/scene-pack-move.test.mjs
node --test tests/studio-ui-scene-pack.test.mjs
UJWALAM_HEADLESS=1 node --test tests/studio-qml-scene-pack.test.mjs
UJWALAM_HEADLESS=1 MV2_PNG_DIR=<scratch>/png node --test app/host/tests/host-move-mv2.test.mjs
UJWALAM_HEADLESS=1 node --test app/host/tests/host-move-d512.test.mjs      (re-run: shared frame helpers)
node tools/ci.mjs
```

## 1. The pack (data)

`data/scene-templates/packs/move-showcase/`: `pack.json` (schema `data/schemas/scene-pack.schema.json`) and one
scenario template per scene (`move-gameplay`, `move-face-focus`, `move-split-duo`, `move-highlight`, `move-lobby-grid`,
`move-cinematic`), each `status: unverified`, `pack: move-showcase`, scene names "Move: Gameplay" and so on.

| Scene | H | V |
|---|---|---|
| Gameplay | game full height, camera bottom left, chat right, alerts top, wordmark top left; bars parked | camera top left, wordmark and alerts beside it, game, chat under it |
| Face focus | camera big in the middle, game small top right, chat left column, wordmark right, alerts bottom | camera across the top, chat and game side by side, alerts and wordmark under them |
| Split duo | game left, camera top right, chat under the camera, wordmark top left, alerts under the game | game top, camera and chat side by side, alerts and wordmark under them |
| Highlight | game full height, camera small top centre, alerts bottom centre, wordmark top left; chat slides out right | camera small top, game, alerts, wordmark; chat slides out right |
| Lobby grid | game, camera, chat and alerts as four tiles, wordmark between them | game and camera tiles, chat and alerts tiles, wordmark under them |
| Cinematic | bars slide in top and bottom, game fills the band, camera small bottom right, alerts in the top bar, wordmark in the bottom bar; chat out | bars around the game, camera and alerts under them, wordmark; chat out |

Rules checked by `tests/scene-pack-move.test.mjs` (13 tests, all pass):

- The pack and the six templates validate against the JSON schemas and the loaders (`templateProblems`, `packProblems`,
  `listPacks`). Pack templates are not listed as single scenario cards.
- Every scene holds every shared slot (game, camera, chat, alerts, brand, bar-top, bar-bottom) once on H and on V.
- Each shared slot has one shape per canvas in all six scenes (within 1 %). The host draws an item stretched to its box,
  so the same shape means no stretch during or after a glide, and the same crop in every scene.
- All boxes lie inside the canvas. On V every shown box lies inside the youtube-shorts safe zone and no two shown boxes
  overlap. On H only the game sits under other layers.
- Loader problems are named in plain words: a missing shared slot, an unshared extra slot, a wrong pack id.

## 2. Adding the pack never changes the user's own things

`planScenePack` (`services/project/scene-package.mjs`), checked in `tests/scene-pack-move.test.mjs` with the alpha-style
test project (Default H + V, capture card, camera, wordmark, chat and alert layers):

- Six NEW scenes in pack order, each with H and V. The input project object is not touched.
- Existing scenes, devices, the active scene, every other project key and every existing overlay are byte for byte the
  same; the state hash before equals the hash of the result without the added scenes and overlays.
- In scenes 2 to 6 every shared layer is a duplicate of scene 1's layer with the same share name and canvas, with
  scene 1's crop: one source per shared layer and canvas. The brand shows the project's own wordmark layer.
- No wordmark in the project: the brand is a placeholder in scene 1 that the other scenes share; still nothing else
  changes.
- Second click: `pack-present` with the six scene names; nothing is added (decision D516).

Route `POST /ui/api/scene-templates/pack` (`tests/studio-ui-scene-pack.test.mjs`, 3 tests, stub host, all pass):
listed under `packs` in `GET /ui/api/scene-templates`; bad params 400; unknown pack 409; live 409 `live-locked` with no
host call; one click adds six scenes host first and in order (each scene `scenes.create` on H then V, then its layers;
scene 1's layers before the scenes that show them); one save; existing state hash unchanged; the second click answers
`pack-present` with no host call and the file unchanged; a host refusal at scene 3 removes scenes 2 and 1 (in that
order) and saves nothing. Text: without Move "download the Move plugin: Settings > Transitions > Move plugin >
Download ..."; with Move and the switch on "every layer glides from its old place to its new one"; with the switch off
"switch on Settings > Scenes > "Move layers between scenes" and click Save".

## 3. The button (QML)

"Add Move scenes" sits in the footer of Add scene > "From a scenario..." next to Close and Add scene, with visible text
and a tip. `tests/studio-qml-scene-pack.test.mjs` (3 tests, headless probe against the real UI server and the fake host,
which does not list Move; all pass):

- Opening the window shows the button on and writes nothing.
- One click adds the six "Move: ..." scenes, host first; other scenes and devices unchanged; the project validates.
  The window says "Added 6 Move scenes." and lists the words, including the Move download line; the status line says
  "Move scenes added: 6 new scenes. Download the Move plugin in Settings > Transitions for the glide." The button is then
  off; its text stays the same (no layout jump).
- A project that already has the pack: the button is off and a click adds nothing.
- Live: the button is off, "Off air only." shows, no host call.

The existing scenario tests still pass (`tests/studio-qml-scenarios.test.mjs`, `tests/studio-ui-scene-templates.test.mjs`,
`tests/scene-scenarios.test.mjs`: the 13 scenario cards are unchanged).

## 4. Glide in the host: every pair, H and V

`app/host/tests/host-move-mv2.test.mjs` builds and plans the pack exactly as the button does, then makes it drawable
without devices: every layer that is not a duplicate becomes a colour layer, the planned duplicates (which carry the
sharing) stay, crops and effects go, everything is scaled to H 480x270 and V 270x480 at 30 fps. One recording per
shared layer: only that layer is drawn (red). The recording runs the cycle 1 > 2 > 3 > 4 > 5 > 6 > 1 under Move
(1000 ms, plugin defaults), 1.7 s per scene, on H and V (NVENC). Each switch is read back from the frames: every frame
between the two scenes must be one solid box that matches the start box moved and sized towards the end box by one
progress value (clipped at the canvas edge, so a parked layer slides in or out), within 3 px, with the progress rising
in steps of at most 0.3 and at least 8 frames in between.

Result (9 tests, all pass; "off" = parked outside the canvas in both scenes, nothing to move):

| Switch | game | camera | chat | alerts | brand | bar top | bar bottom |
|---|---|---|---|---|---|---|---|
| Gameplay > Face focus | glide | glide | glide | glide | glide | off | off |
| Face focus > Split duo | glide | glide | glide | glide | glide | off | off |
| Split duo > Highlight | glide | glide | glide (slides out) | glide | glide | off | off |
| Highlight > Lobby grid | glide | glide | glide (slides in) | glide | glide | off | off |
| Lobby grid > Cinematic | glide | glide | glide (slides out) | glide | glide | glide (slides in) | glide (slides in) |
| Cinematic > Gameplay | glide | glide | glide (slides in) | glide | glide | glide (slides out) | glide (slides out) |

The table is the same on H and on V (the `MV2 PAIR` log lines). No shared layer cross-fades in any pair.

Control: the same camera under a fade (1000 ms) reads as `crossfade` or `other` in every switch on H and V, never as
`glide`, so the reading tells the two apart.

Contact sheets (colour blocks: game blue, camera red, chat green, alerts yellow, wordmark purple, bars grey; cut
switches; one frame per scene, 3 x 2): written to the scratch folder only (`mv2-sheet-h.png`, `mv2-sheet-v.png`), not
committed. They show the six layouts above; on V nothing lies below the safe zone.

The MV0/MV1 frame helpers moved to `app/host/tests/move-frames.mjs` (shared). `host-move-d512.test.mjs` re-run after
the move: 8 tests, all pass.

## 5. What cross-fades instead of gliding (by design or known limit)

- Nothing in the pack itself: every shared layer has one source, one crop and no effects in all six scenes.
- A layer the user adds to one of these scenes later is not shared: Move fades it in or out.
- A camera pop target gets a wrapper of its own (D515), so the camera cross-fades while camera pop looks are on.
  UNVERIFIED with the pack (camera pop was not part of these runs).
- Links show sources without the user's own effects on those layers (as every scenario scene). If the user adds the
  same effects to the camera in every Move scene, D515 shares one wrapper again; if the effects differ, that layer
  cross-fades. UNVERIFIED with the pack.

## 6. Deviations from the plan's MV2 table

- Face focus: chat in a left column, not a bottom strip (chat keeps one shape across scenes).
- Highlight: the game stays at its Gameplay size, not slightly zoomed (boxes stay inside the canvas).
- The bars are the theme's panel page (`ujwalam-panel`, no corner radius), not plain black.
- The optional BRB scene 7 is not in the pack.

## 7. Full CI

`node tools/ci.mjs` on the branch after the last code commit (`48311522`): 15 of 17 steps pass, including
`test-host` (all host tests, the new MV2 test among them), `test-capture`, lint, the builds and the private scan.
`test`: 4122 of 4126 other tests and 589 of 593 studio tests pass. The 4 failures are not from MV2 (no MV2 file is
involved, and none of these tests or their inputs changed on this branch):

- `tests/feature-settings.test.mjs` "the finished, user-requested features are Settings toggles": the list lacks
  `move-layers`, which MV1 (D515, already on the base) added as a Settings feature.
- `tests/ci.test.mjs` "build step recompiles a touched source": `'vswhere.exe' is not recognized` in this shell.
- Main window live layout at 1100x680 (ujwalam-light and ujwalam-night): the on-air bar layout failure that predates
  MV1 (handover); another agent owns that bar.

`test-py`: 4 failures in `test_label_suggestions` output guard tests (`refusing: C:\AI\Claude\Ujwalam\.c...`): the
worktree's path and its junctioned `data/games/codm/local`; not MV2 code.

## Not done here (UNVERIFIED)

- The look of the scenes with real sources (capture card, camera, chat, alerts, wordmark): only colour blocks were
  recorded. The real-source look and framing need the studio and devices.
- Use on a real stream (a live feature is done only after that, AGENTS.md); the pack stays `status: unverified`.
- Move with the Settings > Scenes switch inside the running studio across the six scenes (the host test sets the
  transition directly; the switch itself was checked in MV1).
- The camera pop and own-effects cases in section 5.
