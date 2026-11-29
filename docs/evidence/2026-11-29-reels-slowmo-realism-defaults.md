# 2026-11-29 Slow motion and realism looks on every edit type by default (D459)

Status: code and unit tests PASS; render check UNVERIFIED (the user was live; no renders, builds or GPU work allowed).

## What changed

- `data/clip/reel-edit-defaults.json` (new, status proposed): edit types, realism default (random from filmic,
  cinematic, dark-cinematic, gritty-war), slow-motion default (on, factor 0.5, 0.5 s, catch up, cap 6 per long video).
- `services/clip/clip_realism.py`: defaults from the data file, per-type fallback, `for_render()` helper.
- `services/clip/clip_slowmo.py` (new): rules, effective per-type value, `ramp_spec()` precedence (user off wins).
- `services/clip/clipper.py`, `beatdrop.py`, `countdown.py`, `long_video.py`: slow motion and realism on every path.
- `services/studio-ui/user-settings.mjs`, `server.mjs`: `clips.slowMotion` checked, merged type by type, offered.
- `app/studio/qml/SettingsDialog.qml`, `SettingsClips.qml`: Slow motion rows (switch + speed), realism rows for all types.

## Tests (2026-11-29, light runs only; `node tools/live-check.mjs` said LIVE)

| Command | Result |
|---|---|
| venv `python -m unittest` test_long_video (Config, Merge, Fit, Plan, Render, Names), test_countdown (Check..Graph), test_beatdrop.PlannerTests, test_beatdrop_retake (RetakePlan, VerticalGraph), test_reel_slowmo_realism_defaults, test_clip_realism (LibraryAndSettings, Filter, MontageGraph) | 100 run, OK |
| venv `python -m unittest test_look_reference` | 9 run, OK |
| test_clip_reel_style.ClipperStyleTests (5 non-render tests) | 4 pass, 1 fail: `test_non_canvas_live_layouts...` expects `realism=rl)`; the base commit 658c54ab already has `realism=realism)` there, so it fails before this change too |
| `node --test tests/user-settings-slow-motion.test.mjs` | 3/3 pass |
| `node --test tests/user-settings-realism-looks.test.mjs` | 3/3 pass |
| `node --test tests/user-looks.test.mjs` | 5 pass, 0 fail, 2 skipped |
| `node --test tests/studio-qml-settings.test.mjs` | skipped: studio shell not built in this worktree (updated for the new defaults and a new slow-motion test) |
| `node tools/lint.mjs` | 0 findings |

## UNVERIFIED

- Rendered output: ramp timing, A/V sync and the realism look on a real reel, BeatDrop, countdown and long video.
- QML Settings probe tests (need the studio build).
- Flash-rate check with realism on BeatDrop and countdown renders.
