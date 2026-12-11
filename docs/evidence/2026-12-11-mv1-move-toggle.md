# MV1: one effects wrapper per canvas (D515), Move settings and the Settings > Scenes switch, 2026-12-11

Result: **PASS** for the MV1 items of `docs/plan/2026-12-06-move-plugin-and-scenes.md` that can be checked without a
real stream, and for the D515 fix of the MV0 finding: the three effects layers of the MV0 swap case now each glide on
their own line on H and V. A real stream is still to come (see the end).

Setup: studio closed (`node tools/live-check.mjs` said `live-check: off air` before every GPU run), host and studio
built from this branch (`worktree-agent-a425fb50719578782`, based on `codex/reel-mix-long-video` at `13811e5c`).
Move 3.2.2 is in the gitignored dev plugin root `.vendor/obs-plugins/move-transition`. RTX 4050 Laptop GPU with NVENC.
Tests are headless (`UJWALAM_HEADLESS=1`, `--headless`).

## Commands

```
node tools/live-check.mjs
UJWALAM_HEADLESS=1 node --test app/host/tests/host-move-d512.test.mjs
node --test tests/move-layers.test.mjs
UJWALAM_HEADLESS=1 node --test tests/studio-qml-scenes-move.test.mjs
```

Re-runs of the existing tests are listed in section 6.

## 1. D515: one effects wrapper per canvas

What changed in the host (`app/host/src/studio.cpp`, `studio.h`, `studio_campop.cpp`):

- An item with effects asks for a wrapper through `fx_wrapper_locked`. Another item on the same canvas with the same
  share key gets the same wrapper, with its own libobs reference. The key holds the canvas, the source, the item's crop,
  the item's box (only for a shadow or glow effect), the effects JSON and the resolved effect files.
- The last item's release frees the wrapper. There is no registry, and nothing runs on a scene switch.
- An effects edit restages the edited scene's items onto a wrapper for the new chain. A crop edit on a shared wrapper
  restages that one item. A camera pop target gets a wrapper of its own.
- `layers.list` reports `fxWrap` (the wrapper's name) and `fxShare` (how many items show it).

Load check (`host-move-d512.test.mjs`): on H and V, each pair has one wrapper in both scenes (`fxShare` 2, the same
`fxWrap`, named after the first item). The pairs are green `fx` / `fx-b`, blue `tile-5e3a9c1f` / `copy-8b2d4e7a` and
yellow `mark-3f9a1b2c` / `sign-7c4e0d5b`. The yellow pair is now a duplicate with the same effects. In MV0 it was a
separate colour source, which can never share a wrapper.

## 2. Glide: the MV0 swap case, H and V (1000 ms, plugin defaults)

The same recorded switch as MV0 (H 640x360, V 360x640, 30 fps, NVENC to file, every frame read back with ffmpeg):

| Canvas | Layer | Kind | Frames in between | Largest step | Largest distance off its own line | Start / end centre (expected) |
|---|---|---|---|---|---|---|
| H | camera (no effects) | glide | 23 | 38.5 of 404.8 px | 1.4 px | (79.5,53.5) / (479.5,115.5) ((80,54) / (480,116)) |
| H | green card (effects) | glide | 23 | 40 of 420 px | 0.5 px | (509.5,209.5) / (89.5,209.5) ((510,210) / (90,210)) |
| H | blue tile (effects) | glide | 23 | 40 of 420 px | 0.5 px | (89.6,264.5) / (509.6,264.5) ((90,265) / (510,265)) |
| H | yellow mark (effects) | glide | 23 | 40 of 420 px | 0.5 px | (509.6,319.5) / (89.6,319.5) ((510,320) / (90,320)) |
| V | camera (no effects) | glide | 22 | 25 of 256.1 px | 1.3 px | (89.5,89.5) / (249.5,289.5) ((90,90) / (250,290)) |
| V | green card (effects) | glide | 21 | 22 of 230 px | 0.5 px | (64.6,424.5) / (294.6,424.5) ((65,425) / (295,425)) |
| V | blue tile (effects) | glide | 21 | 22 of 230 px | 0.5 px | (294.5,494.5) / (64.5,494.5) ((295,495) / (65,495)) |
| V | yellow mark (effects) | glide | 21 | 22 of 230 px | 0.5 px | (64.6,564.5) / (294.6,564.5) ((65,565) / (295,565)) |

In MV0, green and yellow were 34.5-70.5 px off their lines, because they swapped partners. Now every effects layer
stays within 0.5 px of its own line, and the progress steps match the camera's (H: 0.01, 0.02, 0.03, 0.05, 0.07, 0.1,
0.14, 0.19, 0.25, 0.32, 0.39, 0.48, 0.58, ...). The MV0 one-frame hold of the blue tile is gone too: the largest step
is 40-41.3 px over two full runs, against the camera's 38.5 px. The table shows the first run. The second run had the
same kinds and the same 0.5 px off the line. The test now holds `kind: glide`, start and end within 4 px for all four
layers on both canvases. The fade control is unchanged (`crossfade`, 9 frames in between, on H and V).

## 3. Move settings from the plugin's own properties

The host reads the plugin's `obs_properties` once per run and offers four settings. Their lists, ranges and defaults
are read from the plugin, never written into the host:

```
MV1 SETTINGS: moveEasing (easing_match): none | in | out | inOut, default inOut
              moveFunction (easing_function_match): quadratic, cubic, quartic, quintic, sine, circular,
                exponential, elastic, bounce, back (10), default cubic
              curve (curve_match): -2..2, step 0.01, default 0
              zoom (zoom_in and zoom_out, one value): 0..200, step 1, default 0
```

- The length is the transition length (`durationMs`). The plugin has no length property of its own.
- `transitions.types` move: `fields` = `durationMs, moveEasing, moveFunction, curve, zoom`, plus `settings` as above.
  When Move cannot run, there is `why` instead: `disabled`, `failed` or `missing`.
- `host.info.failedModules` is new. It lists every module that libobs reported as failed during this run.
- Refused with the plugin's own range in the message: `curve 2.5`, `zoom -1`, `moveEasing wobble`,
  `moveFunction linear`. `zoom` on a fade is refused as "not a field of a fade transition".
- The settings reach the plugin: `moveEasing none` (with `moveFunction sine`, `curve 0.5`, `zoom 20` set and then
  `moveEasing none` alone recorded). The camera's progress steps are even, at 0.03-0.04 per frame:

```
MV1 H camera, moveEasing none: kind glide, 29 frames in between, prog 0.04, 0.07, 0.1, 0.14, ... 0.94, 0.97, step ratio 1.33
MV1 V camera, moveEasing none: kind glide, 29 frames in between, prog 0.03, 0.07, 0.1, 0.13, ... 0.93, 0.97, step ratio 1.33
```

With the default ease-in-out, 23 frames are in between and the middle step is about 10 times the first. With
`none`, 29 frames are in between and the largest step is 1.33 times the median, so the glide is linear.

## 4. Lifetime (D515): no use-after-free, the other scene keeps its look

Each case ends with `host.status`. It shows the render thread still drawing 15 frames in 0.5 s at 30 fps, with 0
lagged frames.

| Case | Result |
|---|---|
| Remove scene A's card while Move draws both scenes (300 ms into a 1500 ms switch) | Scene B keeps the wrapper, now its own (`fxShare` 1, still `ujw:fx:H:fx`); 15 frames, 0 lagged |
| Then remove scene B's card (the wrapper's last item) while it is drawn mid-switch | 15 frames, 0 lagged; a later full switch: 15 frames, 0 lagged; the other two pairs are still shared |
| Reload the project 300 ms into a 1500 ms Move switch | 15 frames, 0 lagged; all three pairs share again; a switch after it: 15 frames, 0 lagged |
| Effects edit on scene B's card (radius 6 to 14) | Scene B gets its own wrapper `ujw:fx:<C>:fx-b`. Scene A keeps `ujw:fx:<C>:fx`, alone (`fxShare` 1), with effects unchanged (radius 6), on H and V |
| The same chain again on scene B | One wrapper again (`fxShare` 2), on H and V |
| Crop on scene B's tile (H only) | H: the cropped item gets its own wrapper; scene A has no crop. V: still shared |
| A place and size change on scene B's mark (no crop, no shadow) | Still shared |
| Camera pop on scene A's mark (tilt) | The pop target gets its own wrapper (`fxShare` 1). Scene B's mark keeps the old wrapper, now its own |

## 5. Settings > Scenes: "Move layers between scenes"

- Flag `move-layers`: a Settings feature, ON by default (onBy D515, from the MV1 plan "ON once the plugin is
  present"), page `scenes` (a new Settings page in the LIVE group, after Show).
- While it is on and the host runs Move, the UI server sets Move on both canvases. It uses the length and settings saved
  on the page (`<data>/move-layers.json`, default 1 s), and they replace the canvas's own transition. A scene's own
  transition still wins. The flag off, the plugin not running, or the host refusing Move: the canvas's own transition
  runs (a refused Move is not asked for again).
- The settings are checked against the host's list on save (`POST ui/api/move-layers/settings`) and again on every use.
  A value the plugin no longer offers is left out, so the plugin uses its own default.
- When the plugin is missing, failed or disabled, the state line on the page says why in plain words. For example,
  missing: "The Move plugin is not installed. Download it in Settings > Transitions; it loads the next time the studio
  starts. Until then your scene transition runs." The Move settings are then hidden and refused.
- Move is still never in a random pick or pool (`POOL_EXCLUDED_TRANSITIONS`; tested again in `move-layers.test.mjs`).

```
tests/move-layers.test.mjs: tests 10, pass 10, fail 0
tests/studio-qml-scenes-move.test.mjs: tests 4, pass 4, fail 0
  - the switch shows "Move layers between scenes", checked; the state line says Running; 1.5 s, easing none and zoom
    40 save on their own click; zoom 250 and easing wobble are refused; nothing for Save to ask about
  - switch off + Save: the flag is stored off; the state line says "Off: your scene transition runs"
  - plugin missing / failed: the state line shows the reason; the settings card is hidden; a setting is refused
```

## 6. Frame time with effects layers moving (1080p60 H + V, NVENC recording)

This is MV0's perf case with one change: the camera and the chat now carry effects in both scenes (one shared wrapper
each). Each row is six switches of 1000 ms:

| Kind | Rendered | Lagged | Encoder skipped | frameMs mean | frameMs max | gpu% mean / max |
|---|---|---|---|---|---|---|
| idle (2 s) | 120 | 0 | 0 | 0.682 | | |
| fade | 478 | 0 | 0 | 0.739 | 0.813 | 13.5 / 23 |
| move | 478 | 0 | 0 | 0.864 | 1.099 | 22.6 / 25 |
| fade | 477 | 0 | 0 | 1.017 | 1.169 | 19.9 / 26 |
| move | 477 | 0 | 0 | 1.414 | 1.777 | 7.9 / 8 |

Second full run (the final test run, section 7):

| Kind | Rendered | Lagged | Encoder skipped | frameMs mean | frameMs max | gpu% mean / max |
|---|---|---|---|---|---|---|
| idle (2 s) | 120 | 0 | 0 | 1.132 | | |
| fade | 476 | 0 | 0 | 1.269 | 1.703 | 8.5 / 9 |
| move | 477 | 0 | 0 | 1.256 | 1.855 | 8.0 / 8 |
| fade | 476 | 0 | 0 | 1.346 | 1.498 | 8.6 / 9 |
| move | 477 | 0 | 0 | 1.157 | 1.567 | 9.7 / 15 |

There were no lagged or skipped frames in 24 Move and 24 fade switches over the two runs. The spread between runs is
larger than any difference between the two kinds. The frame time is the render thread's average
(`obs_get_average_frame_time_ns`), and it stays under 1.8 ms against the 16.7 ms frame at 60 fps. `gpu%` is NVML for the
whole GPU, all processes included, so it moves with whatever else runs.

## 7. Existing tests (re-run)

Headless, `live-check: off air` before each host file, one file at a time:

```
app/host/tests/host-move-d512.test.mjs: tests 8, pass 8, fail 0 (first run 7 of 8: the camera pop case used
  "always visible", which adds no pop filters; fixed to a plain pop, then 8 of 8)
app/host/tests/host-transitions-d391.test.mjs: tests 10, pass 10, fail 0
app/host/tests/host-transitions.test.mjs: tests 4, pass 4, fail 0
app/host/tests/host-shader-transitions.test.mjs: tests 12, pass 11, fail 0, skipped 1 (the render-cost bench, needs UJWALAM_TR_BENCH=1)
app/host/tests/host-campop.test.mjs: tests 9, pass 9, fail 0
app/host/tests/host-campop-fx.test.mjs: tests 25, pass 25, fail 0
app/host/tests/host-realism-fx.test.mjs: tests 3, pass 3, fail 0
tests/flags, studio-ui-transitions, auto-scenes, plugins-download, shader-transitions, transitions-stinger-defaults,
  rareui-slice0, move-layers: tests 108, pass 107, fail 0, skipped 1 (the real Move zip install, needs UJWALAM_MOVE_ZIP)
tests/studio-qml-transitions.test.mjs + studio-qml-settings.test.mjs + studio-qml-layout.test.mjs: tests 78, pass 74, fail 4
```

The four failures:

- `studio-qml-settings`: the page list and the page count (2 tests). The list already missed the Show page (D511)
  before MV1. Both now name Show and Scenes (19 pages), and the two tests pass when run again (2 of 2).
- `studio-qml-layout` "main window, live ... at 1100x680" (light and night): the Tasks and LIVE chips of the on-air bar
  are drawn outside the window and over the workspace tabs. MV1 does not change the main window or the on-air bar.
  This failure is older than MV1: the independent review reproduced it on the merge base `13811e5c`.

`tests/shader-transitions.test.mjs` "form: a scene's own transition ..." turns `move-layers` off. Its fake host lists
every type as available, Move included, so Move layers between scenes would replace its fade.

## 8. Review fixes (independent Opus review, 2026-12-11)

```
node tools/live-check.mjs
UJWALAM_HEADLESS=1 node --test app/host/tests/host-mv1-review.test.mjs
```

The new host test uses two test seams. Each works only with `UJWALAM_HEADLESS=1`, and each only makes things plainer:

- `UJWALAM_TEST_CAMPOP_RESTAGE_FAIL=1` makes the step that gives camera pop targets a wrapper of their own fail.
- `UJWALAM_TEST_MOVE_CREATE_FAIL=1` makes the loaded Move plugin make no transition.

| Finding | Fix | Check |
|---|---|---|
| MED 1: if the own-wrapper step failed, a pop filter went on a wrapper another scene's item shares | A target that still shows a shared wrapper gets no pop filter, and the host logs why | `host-mv1-review` MED 1: mark (scene A) and sign (scene B) still share one wrapper (`fxShare` 2). There is no tilt filter, and the filter count stays at its value from before. Both log lines are there. With the guard taken out (a local build, not committed) the test fails: "no tilt filter for the target on a shared wrapper" |
| LOW 2: the Settings > Scenes state line followed the unsaved switch | It shows the applied state (`view.on`). An unsaved change adds "Click Save to switch Move off/on." | `studio-qml-scenes-move`: unsaved off shows `Running: ... Click Save to switch Move off.`; stored off shows `Off: your scene transition runs. ...` |
| LOW 3: one refusal per canvas, so a refused Move and a refused canvas transition overwrote each other, and every poll asked for both again | Refusals are kept per canvas and type | `move-layers.test.mjs`: Move refused and stinger refused give H calls `move, stinger`, then nothing more over about ten polls |
| LOW 4: the plugin loaded but made no transition, the host faded silently, and Settings said Running | `transitions.types` move: `available: false, why: "broken"`. `transitions.set` move: `fallback: true, why: "broken"`. The UI server treats a faded Move as refused (the canvas's own transition runs). Settings shows the `broken` reason until the studio restarts. A failed Move settings read is not kept, and is tried again at most every 30 s | `host-mv1-review` LOW 4 (plugin loaded, seam on): `available false`, `why broken`, no settings, the same on a second read; `set` gives `fallback true, why broken`, plus the log line. `move-layers.test.mjs`: a faded Move gives one Move call, then the project fade; the reason shows and settings are refused (409). `studio-qml-scenes-move`: the `broken` reason, settings hidden |
| LOW 5: the grain seed of a shared wrapper depends on which item made it | Not changed. The wrapper is named after the first item in project order, so the seed is the same for the same project on every run. A seed from the share key would change every run, because the key holds the source's address in memory. Grain is a new pattern every frame anyway | none |
| LOW 9: a TAB in this file | Fixed | none |

Notes:

- `transitions.types` does not use `obs_enum_transition_types` (the plan's wording). It keeps its own list of the types
  Ujwalam wraps. Each type is checked with `obs_source_get_display_name` (registered or not). Move also needs a test
  instance (`move_schema`).
- The `studio-qml-layout` on-air bar failure (section 7) is older than MV1. The review reproduced it on the merge base
  `13811e5c`.
- `host-move-d512` "moveEasing none" checked the first mid frame > 0.02. That value depends on where the switch starts
  inside a frame (0.02 to 0.04 seen), so one run failed at 0.02 while every step was linear (step ratio 1.33). The check
  is now that the first step is a full one (> 0.02; eased in-out gives about 0.01).

Re-runs after the fixes (`live-check: off air` before each):

```
app/host/tests/host-mv1-review.test.mjs: tests 2, pass 2, fail 0
app/host/tests/host-move-d512.test.mjs: tests 8, pass 8, fail 0 (perf: 0 lagged, 0 skipped; frameMs mean fade
  1.403 / 1.342, move 1.333 / 1.429, max 1.648)
app/host/tests/host-transitions-d391.test.mjs: tests 10, pass 10, fail 0
app/host/tests/host-transitions.test.mjs: tests 4, pass 4, fail 0
app/host/tests/host-campop.test.mjs: tests 9, pass 9, fail 0
app/host/tests/host-campop-fx.test.mjs: tests 25, pass 25, fail 0
tests/flags, studio-ui-transitions, auto-scenes, plugins-download, shader-transitions, transitions-stinger-defaults,
  rareui-slice0, move-layers: tests 111, pass 110, fail 0, skipped 1 (the real Move zip install)
tests/studio-qml-scenes-move.test.mjs: tests 5, pass 5, fail 0
tests/studio-qml-transitions.test.mjs: tests 14, pass 14, fail 0
```

## Not checked / UNVERIFIED

- A real stream with real layers (game capture, camera, browser overlays): Move is used live only after the plan's
  measurement on the stream laptop.
- A camera with camera-pop looks on (neon, tilt, spotlight, freeze) gets a private wrapper, so Move does not match it
  while those looks are on: it cross-fades. MV2 must decide this for the showcase scenes.
- An effects layer whose crop differs between the scenes, or a shadow or glow layer whose size differs, does not
  share, so Move cross-fades it (as before D515).
- A private wrapper that becomes shareable again (after a crop is taken off, or a camera pop target stops being one)
  stays private until the next project load.
- `zoom` unit: the plugin's property is 0..200 with no unit shown. The page shows a plain number.
- The `disabled` and `failed` reasons were tested with a stubbed host answer; the real host path (`failedModules`,
  the per-plugin disable list) was not exercised with a broken or blocked plugin. `broken` was tested on the real host
  through a test seam, not with a plugin that fails on its own.
- The host log line `error: Failed to get nvARPose.dll version info size` when Move loads is still there (MV0 note).

Commits: `97316796` (host: D515 shared wrappers, Move settings, why Move cannot run), `b401126c` (Settings >
Scenes, the UI server, the flag, tests), `991dbd7d` (this file), `eb8d0b77` (host review fixes), then the UI review
fixes and this update.

Files: `app/host/src/{obs_runtime.h,obs_runtime.cpp,methods.cpp,studio.h,studio.cpp,studio_campop.cpp}`,
`app/host/tests/{host-move-d512.test.mjs,host-mv1-review.test.mjs (new)}`, `app/studio/qml/{SettingsScenes.qml (new),SettingsDialog.qml}`,
`app/studio/CMakeLists.txt`, `services/studio-ui/{move-layers.mjs (new),server.mjs}`, `services/flags/index.mjs`,
`data/flags.json`, `docs/plan/2026-10-29-v1-decisions.md`, `tests/{move-layers.test.mjs (new),
studio-qml-scenes-move.test.mjs (new),shader-transitions.test.mjs,studio-qml-settings.test.mjs}`, this file.
