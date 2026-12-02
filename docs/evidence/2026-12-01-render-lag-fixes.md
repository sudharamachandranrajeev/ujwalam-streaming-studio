# 2026-12-01 Render lag fixes (D470)

Source: render-lag analysis of the 2026-11-30 stream (local scratch notes, not committed). Decision: D470 in
`docs/plan/2026-10-29-v1-decisions.md`. Status: built and tested headless; the effect on a stream is UNVERIFIED.

## What changed

| Fix | Where | Data |
|---|---|---|
| Media layers decode on the GPU (closing while not shown is opt-in, review fix) | `app/host/src/model.cpp` (media source) | project source spec `hwDecode`, `closeWhenInactive` (hwDecode default true, closeWhenInactive default false; `data/schemas/project.schema.json`) |
| Twitch/Kick re-encoder rung: p4, one pass, no lookahead | `services/studio-ui/stream-setup.mjs` `toPlan` | `data/stream/stream-options.json` `reencodeRung.nvenc` |
| Live clipper OCR on the CPU while a stream is live | `services/clip/live_worker.py` `set_streaming` | `data/clip/live-clips.json` `ocrWhileLive` |
| Face link 12 frames/s while live, 30 after | `app/host/src/face.*` (`face.setRate`), `services/studio-ui/launch.mjs`, `lag-pause.mjs` | `data/outputs/guard/lag-pause.json` `faceFpsWhileLive`, `faceFpsIdle` |

Not changed:
- Look copies: D454 already stopped making them and offers a one-click merge with a backup. An automatic merge at load
  was not built (D454: never on its own; removing scenes needs the user's click). The user's project keeps its
  4 copies until "Merge look copies into one scene" is clicked. Run B below needs that click on a copy of the project.
- Browser layers keep `shutdown` false (a hidden page is already paused by obs-browser, measured 2026-11-18; shutdown
  reloads pages and loses alerts).
- YouTube H/V rungs: unchanged (the user decides on 1440p).

## Tests (2026-12-01, headless, devices off)

| Command | Result |
|---|---|
| `npm run build:host` | built |
| `node --test app/host/tests/host-render-lag.test.mjs` | 2/2 pass (media settings in `project.plan`; `face.setRate` 12 -> 83 ms, 1 -> 1000 ms, 30 -> 33 ms; 0, 31, "x", extra key refused) |
| `node --test app/host/tests/host-media-audio.test.mjs host-face.test.mjs host-project.test.mjs` (with the render-lag test: 41 tests) | pass; D460 confirmed in the build |
| `node --test tests/stream-setup.test.mjs tests/r1-phase1-size.test.mjs tests/r1-phase1-lag-pause.test.mjs` | 20/20 pass (Twitch rung p4 + no lookahead, YouTube rungs p5; x264 unchanged; face rate data and switching) |
| `node --test tests/outputs/validate.test.mjs tests/package-alpha.test.mjs` | pass (rung config validation) |
| `node --test tests/project-schema.test.mjs project-structure project-store r1-phase1-looks studio-launch-d327 package-alpha` | 206/206 pass |
| `python -I -m unittest discover -s tests/py -t tests/py -p test_live_worker.py` | 15 pass, 2 skipped (no numpy) |
| `npm run lint` | 0 findings |

Full CI was not run (coordinator's instruction).

## One-hour loopback test: run D PASSED 2026-12-01 (see the result below; runs A-C not run)

Rules: `node tools/live-check.mjs` says off air; the installed app is closed (checked by its install path); outputs go
to local RTMP loopback sinks only (never a real platform); `UJWALAM_DATA_ROOT` points at a test data folder holding a
copy of the real project and stream setup; real capture card and facecam; D468 stream-quality timeline on.

Measurement: the D468 timeline of each run (per-second rows: render-lagged and encoder-skipped deltas per mix, NVENC
and GPU load) plus the host log end totals. Each run 60 minutes, same scene on air, 6 scene switches at fixed minutes
(10, 20, 30, 40, 50, 55), 3 replay saves.

| Run | Setup |
|---|---|
| A baseline | Build before D470 (or D470 values switched back: `hwDecode`/`closeWhenInactive` false on the Wordmark layers, `reencodeRung` removed, `ocrWhileLive` "gpu", `faceFpsWhileLive` 30); project with the 4 look copies |
| B no copies | A plus "Merge look copies into one scene" on the test copy of the project, and the D470 media settings |
| C lighter rung | B plus `reencodeRung` p4 / one pass / no lookahead |
| D AI throttled | C plus `ocrWhileLive` "cpu" and `faceFpsWhileLive` 12 (the shipped D470 state) |

Pass (each of B, C, D reported; D is the release target):
- render-lagged frames < 1 % of rendered frames over the 60 minutes;
- encoder-skipped frames < 1 % per mix (H native, H scaled, V) over the 60 minutes;
- no `Restarting source audio` / `audio is lagging` line for any media layer in the host log;
- the loopback ffprobe checks of each sink pass.

Record per run: the D468 report file, the host log end totals, browser and media source counts, and the difference
against A. Until then the expected effects are UNVERIFIED: fewer CPU decoders (GPU decode for all 10 Wordmark copies; about 2 after the merge), lower NVENC time on
the 6 Mbps rung, and less GPU contention from DirectML OCR and face grabs.

## Review fixes (2026-12-01)

See D470 review fixes. Tests after them: host-render-lag + host-media-audio 6/6, r1-phase1-size + stream-setup 15/15 (YouTube own-size rung stays p5), r1-phase1-lag-pause + studio-launch-d327 11/11 (face rate sync: on change only, one call at a time, restart caught), test_live_worker 16 pass 2 skipped (flapping and unknown polls keep the mode).

## Scripted 60-minute loopback soak on alpha.56 code (2026-12-01)

`node tools/soak/live-soak.mjs --minutes 60` (synthetic input, loopback sinks only; not the user's project or devices).
Report: `docs/evidence/2026-12-01-live-soak-60min-2209.md`.

- 0 dropped frames on all four sinks (216 262-216 270 frames each); 0 timestamp gaps at every listener; no error line,
  crash, overlay restart or leftover process; 238/238 scene switches, 12/12 clip saves, every hot reload passed.
- Render-lagged 213 frames (0.10 %), encoder-skipped 404 (0.19 %): under the 1 % target of this test, above the soak
  gate's 0. Nearly all of it came in one burst at minute 12.5-13 (machine CPU 14 % -> 60 %, encoder load 99 % for one
  sample, cause not identified); flat for the remaining 47 minutes.
- The two recording checks failed in the harness, not the recording: `ptsGaps` called `Math.max(...steps)` on ~216k
  packets ("Maximum call stack size exceeded"). Fixed with a loop and a one-hour regression test
  (`tests/live-soak.test.mjs`, fails on the old code). The run's recordings were deleted with the run, so they are
  UNVERIFIED for this run.
- Still to run: the loopback with the real scene and devices (above), which this soak does not replace.

## One-hour loopback with the real scene and devices: run D PASS (2026-12-01 23:24 - 00:27 UTC)

User's go ("capture card and face cam free"). Command: `node tools/soak/smooth-check.mjs --setup <copy of the
user's stream-setup.json> --project <copy of the user's project> --minutes 60 --merge-looks --devices` (copies in the
local scratch folder; the user's own files untouched). alpha.56 code = the shipped D470 state (run D). New harness
switch `--devices` (`tools/soak/stack.mjs`): the host gets `--allow-devices` and the project's devices are listed and
bound as at a real start; the check reads "devices on (asked for), real targets off". Every output loopback.

| Measure | Result | Target |
|---|---|---|
| Look copies merged on the copy | 4 removed: 1 scene, 29 layers, 16 browser layers | |
| Layers not built | 0 (capture card, facecam, mic, game audio all opened) | |
| Render-lagged | 23 of 216 100 (0.01 %), average frame time 1.38 ms | < 1 % |
| Encoder-skipped | YouTube H 0.01 %, YouTube V 0.02 %, Twitch 0.01 %, Kick 0.01 %, recordings 0.01 / 0.02 % | < 1 % each |
| Dropped | 0 on every sink | |
| Received streams | every probe 60 fps at the planned size | |
| Media audio restart / audio lagging lines | 0 | 0 |
| GPU | max 38 %, avg 31 %; NVENC avg 80 %; VRAM max 2 336 MB; 3 sessions | |
| Browser processes | 21 (live: 451 MB private) | |

Before (the user's streams of 28-30 Nov, same project with the 4 look copies): 7-15 % render lag. Run D: 0.01 %.

Not done, so not claimed: runs A-C (the per-fix split, so how much each fix gave is UNVERIFIED); the scripted
scene switches and replay saves of the procedure (smooth-check measures the steady cost; the scripted soak covered
switches and saves on synthetic input); a real platform (that is the next real stream). The NVENC load of 80 % with
the user's 1440p 34 Mbps YouTube rung leaves limited room for more encoders.
