# Looks L2: Game effect looks and Camera pop looks (D517), 2026-12-11

Branch `looks-l2` (from 83957e5a). Commits 591af166 (model, routes, runtime, host previews) and e0924fe1 (QML pages, links, package).

## What was built

- `services/looks/effects.mjs`: the model.
  - Game effects: the 27 live effects, the looks Esports, Neon and Fire, named colour sets (`set-*`), and the big-moment burst pool.
  - Camera pops: the 12 pops and the frame. Their controls and safe ranges are in `data/look-settings/camera-pop-looks.json`. Defaults come from `data/effects/guards.json`.
  - The flash guard: a flash strength control can only go down from the shipped value. The runtime clamps any stored value.
- `services/studio-ui/looks-effect-routes.mjs`: routes under `/ui/api/look-settings/effects*`, mounted in `server.mjs`.
  - Save and reset. Out-of-range values are refused, and nothing is saved.
  - Choice: switches, "Always this one", or "Random from the ticked" (seeded, no repeat of the last one).
  - Colour sets: save and delete.
  - Previews.
- Runtimes read the store (the L0 `settings.json` `looks`), on the next cue or tick, also on air:
  - `services/overlay-server/livefx.mjs` reads params, the look choice, palettes and the moment order.
  - `services/studio-ui/campop.mjs` reads the motion and effects values and the pop choice. Big-moment pops are always kept.
- Previews are host-drawn in `services/looks/host-render.mjs`.
  - Kinds: `host-livefx` (an overlay page preview mode), `host-campop`, and `host-fx` for the frame.
  - The L0 queue renders them only off air and only while the engine is idle.
- QML:
  - New pages `SettingsGameFxLooks.qml` and `SettingsCameraPopLooks.qml`.
  - New "Customise look" buttons on Settings > Game effects and Settings > Camera.
- `services/looks/previews.mjs`: the queue's wait poll timer is now unref'd. Before this fix, a job waiting for the engine kept the Node process open, and the QML test run hung.

## Commands and results

| Command | Result |
|---|---|
| `node --test tests/looks-effects.test.mjs` | 17 pass, 0 fail |
| `node --test tests/live-fx.test.mjs tests/live-fx-feed.test.mjs tests/campop.test.mjs tests/looks-routes.test.mjs tests/looks-overrides.test.mjs tests/looks-transitions.test.mjs` | 84 pass, 0 fail |
| `node --test tests/fx-test.test.mjs tests/posting-snap-style.test.mjs` | 32 pass, 0 fail |
| `node tools/lint.mjs` | 0 findings |
| `node tools/live-check.mjs` | `live-check: off air` |
| `npm run build:studio` | built `out/studio/build/ujwalam-studio.exe` |
| `UJWALAM_HEADLESS=1 node --test --test-name-pattern=looks tests/studio-qml-settings.test.mjs` | 6 pass, 0 fail (L1 and both L2 pages included) |
| `node --test tests/package-alpha.test.mjs` | 22 pass, 0 fail |
| commit hook (quick CI) | 9/9 passed, on both commits |

Full CI was not run (per the brief).

## Review fixes (independent review: 0 HIGH, 3 MED, 5 LOW)

All 8 findings were fixed in two commits after e0924fe1.

- **MED 1, flash safety on camera pops** (`data/look-settings/camera-pop-looks.json`). Brightness was measured only at the shipped values (flash-measurements campop-neon, -neon-extend, -spotlight, -rim and -tilt, 0 flashes/s each). Each brightness control can now only go calmer than that value:
  - Neon: `glowPct` at most 4. The colour is a theme-token list (`colorToken`, no free hex). `tokenHex` maps each token to the hex the host draws.
  - Rim: `min` at least 0.35, `attackMs` at least 120, `releaseMs` at least 400.
  - Spotlight: `dim` at most 0.4, fades at least 450 ms down and 350 ms back.
  - Tilt: `sheen` at most 0.35, `sheenMs` at least 700, `sheenEveryMs` at least 2600.
  - The server refuses values outside these ranges and the runtime clamps them. The `$comment` now says that the motion ranges are unmeasured agent values.
- **MED 2, guards file read on every pop.** `loadGuards` now caches by file mtime and size. `campopWithLooks` passes the guards in.
- **MED 3, preview cost.**
  - Previews render only when the user clicks "Show preview". A cached preview is shown at once without a new render.
  - Effect previews are always drawn in the shipped Esports look, so a colour or look change no longer invalidates them.
  - A newer request for the same card drops the older job that is still waiting (queue `slot`).
  - Frames are sent only in the answer to a preview request. The page list and item answers carry the preview state only.
- **LOW 4:** the live effects model is built when `createLiveFx` starts (`warm()`).
- **LOW 5:** the random pick keeps one pool per choice.
- **LOW 6:** the camera pop model is rebuilt when the guards rule changes, in both `campop.mjs` and the routes.
- **LOW 7:** the live-fx page's preview mode holds `flashPeak` at its shipped value (takeover 0.22, hype-level 0.2).
- **LOW 8:** measured with `scratch/l2/measure-key.mjs` (every pop on, every param at its maximum): the wanted state is 1335 characters. The 4096 cut-off was removed: the change key is now the whole state, and only its short hash (9 characters) goes to the host, whose limit is 128.

After the fixes:

| Command | Result |
|---|---|
| node suites (live-fx, live-fx-feed, campop, looks-routes, looks-overrides, looks-transitions, looks-effects, fx-test) | 118 pass, 0 fail |
| `node tools/lint.mjs` | 0 findings |
| `node tools/live-check.mjs` | `live-check: off air` |
| `npm run build:studio` | built |
| looks QML tests (studio-qml-settings, pattern `looks`) | 6 pass, 0 fail |
| `tests/package-alpha.test.mjs` | 22 pass, 0 fail |
| commit hook | 9/9 passed, on both commits |

## UNVERIFIED

- Real host renders of the `host-livefx` and `host-campop` previews. In the tests the renderers are fakes, or the engine counts as busy.
- The look and feel on a real stream. Done needs use on one real stream with no high-severity feedback.
- On-screen layout of the new pages at real sizes. Only the headless probe was run.
