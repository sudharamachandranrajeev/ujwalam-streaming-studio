# Looks L4: Mission and mascot looks, Scene looks (D517), 2026-12-11

Branch `looks-l4` (from f596e0b2). Not merged.

## What was built

- `services/looks/mission.mjs`: the mission tones, palettes, SITREP lines per moment (line1..line8, same rules as the
  shipped pool: `[A-Za-z0-9 .,!?'{}-]{1,90}`, known values only, at least 2 lines, the moments that need one line with no
  value keep it) and the mascot packs (accent and glow are theme tokens only). Runtime reader `createMissionLooks` caches by
  file mtime and size; any failure gives the shipped answer.
- `services/looks/scenes.mjs`: the 7 realism grades (strength per effect; bloom only calmer than shipped), the user's own
  looks, the layer-filter presets, the grade choice and the filter starting values.
- `services/studio-ui/looks-mission-routes.mjs`: `ui/api/look-settings/mission-scenes` (page view, item, choice, imported
  mascot loop, pick, preview, filter-starts). Unknown keys and ids are refused; no path input.
- Runtime reads: the Mission overlay takes tone and palette per poll and SITREP lines per moment
  (`services/overlay-server/mission.mjs`, `sitrep.mjs`); the mascot director takes the choice, colours and imported loop
  per poll (`mascots.mjs`); grade strengths are used at the next scene look apply (`server.mjs` `sceneGrades`); the Look
  panel takes filter starting values when a filter is switched on (`LookPanel.qml`).
- QML: `SettingsMissionLooks.qml`, `SettingsSceneLooks.qml`, wired into `SettingsDialog.qml`; "Customise look" on
  Settings > Mission and on Settings > Editing (Realism looks).
- Packaging: the new files ship (`tests/package-alpha.test.mjs`).

## Commands and results

```
node --test tests/looks-mission-scenes.test.mjs tests/r1-phase1-looks.test.mjs tests/mission-sitrep.test.mjs tests/mascots.test.mjs
  pass 63, fail 0
node --test <28 related files: elements-*, looks-*, mascots, mission-*, overlay-server, project-scene-*, r1-phase1-*, realism-*, studio-ui-effects>
  pass 379, fail 0
node --test tests/package-alpha.test.mjs           pass 21, fail 0, skipped 3
npm run lint                                       0 finding(s)
node tools/live-check.mjs                          live-check: off air
npm run build:studio                               built out/studio/build/ujwalam-studio.exe
UJWALAM_HEADLESS=1 node --test --test-name-pattern="D517" tests/studio-qml-settings.test.mjs
  pass 9, fail 0 (includes the two new L4 page tests)
UJWALAM_HEADLESS=1 node --test tests/studio-qml-settings.test.mjs   pass 44, fail 0
  (the first run's glob studio-qml-*look* matched no file: no Look panel QML test ran in it)

Coordinator decisions (2026-12-11), second round:
node --test tests/realism-look.test.mjs tests/realism-looks.test.mjs tests/r1-phase1-looks.test.mjs
  tests/looks-mission-scenes.test.mjs tests/mascots.test.mjs tests/mission-sitrep.test.mjs tests/package-alpha.test.mjs
  pass 104, fail 0, skipped 1   (realism-look: scene.look while live is applied (200), effects sent to the host, saved;
  No look while live takes it off, no LUT left)
node tools/live-check.mjs                          live-check: off air
npm run build:studio                               built
UJWALAM_HEADLESS=1 node --test tests/studio-qml-editing.test.mjs tests/studio-qml-settings.test.mjs
  pass 102, fail 0   (studio-qml-editing holds the Look panel QML tests, 58 tests in the file; settings now 44 + the
  Game effects mascot note check inside the L4 mission test)
commit hook quick checks (first commit)            ci: 9/9 passed
```

"From the next use" is proven in `tests/looks-mission-scenes.test.mjs`: a saved override changes the next mission look,
SITREP moment, mascot poll and grade apply without a restart; an unchanged file returns the same cached object; a broken
file gives the shipped values.

## Independent review fixes (2026-12-11): 0 HIGH, 3 MED, 4 LOW

- MED 1 (`services/project/structure.mjs`, `services/looks/scenes.mjs`): a look's effects are recognised only exactly
  as shipped or at the user's current Scene looks strengths (`look.shipped` carries the shipped list when changed). An
  own effect of a look type at another amount (own Sharpen 0.6) and an own LUT at another strength stay the user's, and
  scene look detection no longer reports such a LUT as the look. No schema change was needed. Test:
  `review MED 1` in `tests/looks-mission-scenes.test.mjs`.
- MED 2 (`services/studio-ui/server.mjs`): in the scene look apply, "no such layer" (layer not built) is applied later;
  any other host refusal puts the layers already changed back to their effects before, saves nothing and answers
  `502 look-partly-applied` with `restored`; the page says so in plain words. Structure edits now run one at a time
  (one queue for the studio server, which has one project file). Tests in `tests/realism-look.test.mjs`.
- MED 3: a scene look is one undo step (every changed layer back to its effects before; redo puts the look back), and
  that step undoes and redoes on air; other structure edits still clear the history. `services/studio-ui/edit-history.mjs`
  entry `scene.look`. Test in `tests/realism-look.test.mjs`.
- LOW 4: measured (below).
- LOW 5 (`services/studio-ui/looks-mission-routes.mjs`): the imported mascot loop is copied async, capped at 64 MB
  (`MASCOT_LOOP_MAX_BYTES`, 413), accepted only as a webm with a VP8/VP9 video stream with alpha (ffprobe, FFPROBE or
  PATH, hidden, 415), and a file already there is kept only when its SHA-256 matches. Tests include a real ffprobe check
  on ffmpeg-made VP9 files with and without alpha.
- LOW 6: test that `createLooksReader` returns the same object while settings.json is unchanged and that a random
  mission pick stays the same.

### LOW 4: frame time of a scene look swap

live-check said "live-check: off air" (studio not open). Command:
`UJWALAM_FX_BENCH=1 UJWALAM_HEADLESS=1 node --test --test-timeout=600000 --test-name-pattern="scene look swap" app/host/tests/host-fx-bench.test.mjs`
(new test in `app/host/tests/host-fx-bench.test.mjs`: the D445 game + backdrop scene at 1080p60, no output running,
20 swaps through the 7 looks, one every 500 ms, `layers.setEffects` per layer). Second run:

| run | frames | render lagged | encode skipped | frame ms avg / max | swap calls ms avg / max |
|---|---|---|---|---|---|
| no swap (baseline, same 10 s) | 605 | 0 | 0 | | |
| 20 swaps | 617 | 34 | 0 | 2.217 / 2.409 | 10.5 / 14.2 |

First run: 621 frames, 33 lagged, 0 skipped, 2.356 / 2.547 ms, calls 12.9 / 33.6 ms. Average frame time stays far
inside a 60 fps frame, and no encoder frame was skipped, but **each swap costs about 1.7 lagged render frames** (the
render thread misses its tick while the layers are restaged; viewers would see a repeated frame, not a black one).
Not fixed here (no native host work in this task); a host-side batch or restage off the render tick would be the fix.

### Test runs after the review fixes

`
node --test <68 files: edit-history, studio-ui-* (not quit-lock), project-*, realism*, r1-phase1-*, looks-*, mascot*,
  mission*, elements*, overlay-server, package-alpha>          pass 953, fail 0, skipped 1
node --test tests/studio-ui-quit-lock.test.mjs                  pass 2, fail 3 (also fails with this branch's server
  and edit-history changes taken out: not caused by L4; not investigated)
npm run lint                                                    0 finding(s)
node tools/live-check.mjs                                       live-check: off air
npm run build:studio                                            built
UJWALAM_HEADLESS=1 node --test tests/studio-qml-editing.test.mjs tests/studio-qml-settings.test.mjs   pass 102, fail 0
`

The first QML run found one failure (editing "scene menu: Look": the fake host answers `unknown-layer` for a layer it
has not built, the real host "no such layer"); both now count as a layer to apply later.

## UNVERIFIED

- No run in the real studio or on a real stream. Mission, mascot and grade changes on air are tested only in unit tests.
- Applying a grade while live is now allowed (decision below); on air with a real stream not tried. The bench above
  shows about 1.7 lagged render frames per swap. The host has no
  batch RPC (`batch-not-supported`), so the grade goes as one `layers.setEffects` call per game layer of the scene,
  not one host batch. Frame cost on a real stream not measured again (D445 measured 0.03-0.10 ms/frame).
- The Look panel starting values from Scene looks have no QML test of their own.
- Mission tone, palette and grade cards show no rendered preview (text only). Imported mascot loops preview through the
  L0 queue; not checked with a real webm.
- The imported mascot loop copy (`<data>/mascots/<pack>/<item>.webm`) is tested with a temp folder only.

## Decisions (coordinator, 2026-12-11)

1. `scene.look` (in place, Scene looks page) acts on air (D332), superseding D445's live refusal for this op only;
   `scene.realism` (copy) stays refused while live. Line added under D517 in `docs/plan/2026-10-29-v1-decisions.md`.
2. The Looks mascot choice wins while fixed or random; "Follow the switches" leaves the old selection in charge.
   Settings > Game effects (where the Mascots switch is) shows "Set on Settings > Looks > Mission and mascots" with
   Customise look while the Looks page is in charge.
