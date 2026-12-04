# D479 BeatDrop sparks and smoke on kills: evidence (2026-12-04)

User 2026-12-04: "a slight addition to beatdrop if it's not already there - particle effects, slight screen shake
effects, realistic smoke effects". Decision: D479 in `docs/plan/2026-10-29-v1-decisions.md`.

Status: **unverified** (tests and off-air sample renders only; not yet seen on a real BeatDrop montage with labelled
kills, and not yet used after a real stream).

## What was built

| Part | Where |
|---|---|
| Shake | Already there: `shot-shake-tight` (1.2 % of height, 6 frames, 12 Hz, decaying). Not changed. |
| Core functions | `registry/functions/kill-particles.json`, `registry/functions/kill-smoke.json` (flashesPerSec 0) |
| Presets | `kill-particles-sparks-subtle` (default), `kill-particles-embers`, `kill-smoke-wisp-subtle` (default), `kill-smoke-puff`; tags and `similar` lists set |
| Blender renderer | `services/clip/blender/killfx.py`: Eevee, transparent film, ortho camera. Sparks = emissive spheres with motion blur and baked glow; debris = dark diffuse chips; smoke = Principled Volume (4D noise x soft sphere), lit by a soft sun, never emissive |
| Planner, cache, fallback, flash guard | `services/clip/beatdrop_killfx.py` |
| Planning | `services/clip/beatdrop.py` `_on_anchor`: particles on every on-beat kill (and the drop), smoke on the drop and every second kill, alternating sides |
| Compositing | `services/clip/clip_montage.py` `render_argv(..., sprites=)`: PNG sequences overlaid at their start frame with straight alpha and a fixed opacity, after the grade; H and V both |
| Config | `data/clip/beatdrop.json` (`effects`, `killFx`), `data/schemas/beatdrop-plan.schema.json` (new fns, `variant`, `side`) |
| Switch | `data/flags.json` `beatdrop-kill-fx` ON by default; `app/studio/qml/SettingsClips.qml` switch "BeatDrop sparks and smoke" |
| Tests | `tests/py/test_beatdrop_killfx.py` (18), `tests/feature-settings.test.mjs` (MOVED list) |

Renders are cached in the work folder (`beatdrop-killfx/<key>`, key = job + Blender version) and shared by H and V.
Sizes: particles 0.26 x the shorter side (280 px on 1080), smoke 0.34 (366 px).

Fallback chain: Blender missing, failing or over the title time limit gives a light 2D version (numpy + OpenCV, cached
as version `2d`); after the first Blender failure the rest of the clip goes straight to 2D. If 2D fails too the
effect is skipped with a plan log line. On air: the render stops (same `OnAir` path as the 3D titles). The clip always
renders.

## Flash safety

No flashes are added. Before compositing, each sprite's opacity is lowered until the worst change in mean relative
luminance inside any one-third window (W/3 x H/3), over grey backgrounds from black to white, stays at or below
`maxSwing` 0.04. The checker counts a flash at 0.1. Measured window swings: particles 0.000 (Blender) and 0.005-0.006
(2D); smoke 0.011-0.012 (Blender) and 0.012-0.014 (2D).

## Commands and results

Unit tests (venv Python, BelowNormal, TEMP in scratch):

```
python -m unittest test_beatdrop_killfx.* (6 classes) test_beatdrop.PlannerTests.{3 schema tests}
  test_beatdrop_retake.RetakePlanTests test_beatdrop_titles.SlotTests.test_title_on_downbeats_and_schema
Ran 32 tests in 17.455s
OK
```

Earlier full file run with the real-Blender class (64 px render): `Ran 18 tests in 18.202s OK`.

```
npm run validate:registry      -> OK: registry valid
node --test tests/feature-settings.test.mjs  -> pass 8, fail 0
node --test tests/flags.test.mjs             -> pass 10, fail 0 (after the D479 log entry)
node tools/lint.mjs            -> 0 finding(s)
```

## Sample renders (local only, never committed)

Footage: 4 s of existing real gameplay already in scratch (`trackD-H.mp4`, `trackD-V.mp4`, with a placeholder 3D
title). Effects placed by hand at 1.0 s and 2.4 s: these are **not labelled kills**. Sample script:
`C:\AI\Claude\_data\Ujwalam\scratch\d479\sample.py OUT [2d]`.

| Set | Path (under `C:\AI\Claude\_data\Ujwalam\scratch\d479\`) | Result |
|---|---|---|
| Blender, first defaults | `s1\d479-H.mp4`, `s1\d479-V.mp4`, `s1\sheet-H.jpg`, `s1\sheet-V.jpg`, `s1\zoom-H.jpg`, `s1\report.json` | rc 0; Blender 4.5-11.5 s per effect; V from the cache |
| 2D fallback, tuned defaults | `s2d\d479-H-2d.mp4`, `s2d\d479-V-2d.mp4`, `s2d\zoom-H.jpg`, `s2d\zoom-V.jpg`, `s2d\report-2d.json` | rc 0; 2.3-3.4 s per effect; log line "Blender not found: the 2D version instead" |

Flash measure (BeatDrop checker, same clip with and without the effects): H peak 1.5 flashes/s both, V 1.0 both,
pass. The effects added no flash transitions.

Look: the first Blender defaults were too faint on real footage (sparks barely visible, smoke too thin), so the
defaults were raised: particles count 24, sparkSize 0.012, speed 1.3, opacity 0.85; smoke colour lighter
(`#D2D2CE`), density 14, opacity 0.45, placed low beside the kill (posX 0.3, posY 0.62, posYV 0.6) instead of a
lower corner. The 2D samples use the tuned values: small orange sparks around the centre, a soft grey puff to the side.

## UNVERIFIED

- Blender look with the tuned defaults: not re-rendered. The studio was open from the install folder during this
  work, so GPU renders and the full `npm run ci` were not run (rule: no CI or GPU-heavy work next to the studio).
- Look on a real BeatDrop montage with labelled kills, on H and V.
- V placement: `posYV` assumes the gameplay band sits around the middle of the V frame.
- Flash check of a full montage render with the effects (only the 4 s samples were measured).
- Real stream use (a live feature is done only after use on a real stream with no high-severity feedback).

## Full CI and tuned Blender re-render (2026-12-04, studio closed, off air)

- Tuned defaults re-rendered in Blender (`scratch\d479\sample.py`, out `scratch\d479\s3\`): flash check H peak 1.5/s,
  V 1.0/s, pass, the same with and without the effects; window swing 0.001-0.026.
- `npm run ci` (tree 0999be7b): 15/17. `test`: 4 of 3540 failed under parallel load (live-install "1.0 plan Phase 7",
  posting-e2e "D409-3", posting-kill-snaps "still and clip snaps", service-swap-launcher "swap over IPC"); each file
  run alone passed (14/14, 69/69, 13/13, 4/4). `bench`: registry-validate-wall 140 -> 164 ms, private-scan-worktree
  4.0 -> 5.1 s, event-core-audit-full events/s -11.4 %; baseline not changed (needs the user's yes). Studio tests
  538/538 of the run, test-py, test-host, test-capture PASS.
