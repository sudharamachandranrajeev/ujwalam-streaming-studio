# R1 phase 6b: BeatDrop flash budget, made-here credit, moments, montage memory (2026-11-29, D455)

Machine: the dev laptop, off air (`node tools/live-check.mjs`: off air). Every run went at BelowNormal under a memory
guard that stops it below 4 GB free RAM. Test runs used `UJWALAM_HEADLESS=1`.

## Tests

| Command | Result |
|---|---|
| `python -m unittest discover -s tests/py -p test_*.py` (the whole suite in one process) | 1291 OK, 13 skipped, 876 s, min free RAM 18.9 GB |
| `npm run ci` (quick, commit hook) | 9/9 PASS on every commit |

Key tests (tests/py/test_beatdrop.py unless named):

- `test_flash_budget_plans_a_4_per_sec_cut_list_down`: the old rule measures 4/s after the render; the planned version measures 2/s.
- `test_cut_in_one_third_window_counts`: a cut that jumps in only one third of the frame still counts.
- `test_flash_fail_is_planned_again_and_rendered_once_more`: a failed check leads to a new plan and one more render.
- `test_flash_replan_is_recorded_in_render_json`: render.json records `flashReplan` (the first rate, budget 2) and each file's measured rate.
- `FootageFlashTests`:
  - the Python zigzag matches `flash-detect.mjs generalTransitions`;
  - the scan builds one output timeline, with cuts and slow motion as rendered;
  - the V framing is scanned, and the V blurred fill is smoothed for BeatDrop only;
  - a piece with flashing footage is swapped.
- `test_letterbox_draws_bars_not_a_black_frame`, `test_whip_and_shake_never_show_a_black_edge`.
- Made-here music: the credits read "Music: made on this PC with Ujwalam" and no music warnings are logged (test_beatdrop_titles).
- Moments: the ffmpeg decode reads every frame and falls back to the CPU, and a guard stop ends the decoder (test_moments).

## End to end (25 Nov 60 min recording, read-only source, output in scratch)

| Run | H | V | Result |
|---|---|---|---|
| 28 Nov run, before | 4/s | - | dropped |
| budget fix only | 4.5/s | - | dropped (gunfire in the footage, one-third window) |
| footage counted, H only | 3/s | 3.5/s | V dropped |
| final (V scan, letterbox, mirrored edge, smoothed fill, kept-only-if-better swaps) | **3/s pass** | **2.5/s pass** | both produced |

- Final run:
  - 268 s in total; min free RAM 18.9 GB.
  - 2 pieces were swapped; the busiest second had 6 changes before the effects.
  - Neither file has a black frame (10 fps check).
- Before the letterbox fix, every slowed piece rendered black: 0-7.7 s, 20.8-26.2 s and 32.3-38.5 s were black in an earlier H file.
- Moments on the same recording (3603 s) took 583 s with min free RAM 21.5 GB. Before, a 3357 s recording took 6658 s.
- Montage render memory: a 73-piece test render went past 19 GB before the fix; afterwards it peaked at 0.75 GB.
- Title: the pin on piece 3 had low tracking confidence (inliers 52/94), so it fell back to screen space ("place": "screen").
  - The fallback covers frames 462-646, which is 7.70-10.77 s.
  - This is in the H file. The V file always draws the title in screen space.
  - No error appears in the log. The title has not been checked by eye (UNVERIFIED).

## Fixed on the way

- `test_clip_reel_style ... non_canvas_live_layouts` fails on master 74d47088 too. Its source check still expected `realism=rl` after c44f5b58 renamed the variable to `realism`. The test now follows the rename.
- The `test_moments` and `test_song_map` memory-guard stops in one process: the guard (`style_analyse.Guard`) now counts the job's own growth.
- Reel argv tests updated for the separate picture and sound inputs.

## Run 3 after the D459 merge: green frames bug (D461)

- Bug: in run 2 (after merging D459), about 0.7 s around 14.4-15.1 s of the H and V files was full-frame green, posterised garbage. The source was fine there.
- Bisect on the first 16.5 s of the same plan (signalstats mean U and V; green = both under 110):
  - Full graph: 55 green frames. Realism off: 55. Effects off: 0. Only footage-smooth removed: 0.
  - Alone on 4 s of the source: `tmix=frames=6:enable='between(t,1,2)'` gave 61 green frames (U about 21, V about 25) and 232 of 240 frames. Without `enable`: 0 green, 240 frames.
- Root cause: in ffmpeg 8.1, tmix with a timeline window (`enable=`) drops frames and outputs garbage once the window opens. The footage-smooth effect and the after-render smoothing (`smooth_rendered`) both used it. The realism look was not involved. Run 1 had no smoothing window there, so it did not show.
- Fix: `beatdrop_fx.smooth_lines`. tmix runs on a split copy of the picture with no `enable`; an overlay with the timeline window puts the mixed copy over the picture inside the spans only. Both callers use it.
- Test: `test_footage_smooth_renders_every_frame_with_true_colour` renders moving colour (testsrc2) through the effects graph and through `smooth_rendered`. It checks that every frame is kept and that the plane means stay near the source. On the old code it fails (172 of 180 frames). `test_beatdrop` and `test_beatdrop_retake`: 82 tests OK (1 skipped).
- Run 3 (full e2e, same recording and data dir, realism random -> dark-cinematic): 2138 s wall time (run 2: 718 s; not investigated).
  - Flash: H 2.5/s pass, V 2.5/s pass (limit 3). No after-render smoothing pass was needed.
  - Green check over all 3600 frames of each file: 0 green frames. blackdetect (0.05 s, pix_th 0.08): no black spans.
  - By eye: contact sheets every 5 s, 4 fps over 12.5-16.5 s and 27.5-30.5 s, 8 frames per file. No green, garbage, black or strobing frames. The title "presents" line shows at 8.5 and 10 s (H and V). Credits and the hero name show at the end. The slow intro looks normal.
  - Seen by eye: frames around 14.7 s and 30 s are heavily blurred (whip/smoothing on fast motion), and a loadout menu screen appears in a piece at about 16.3 s in H. Neither is a render fault; both are content choices to review.

## Run 4: menu pieces and blur (2026-11-30, D464)

- Root causes (run3 plan and frames):
  - Menu at 16.3 s (H): an off-beat `flick` anchor at 376.5 s (camera-motion, strength 1.0). It was the loadout and gunsmith menu opening; the D455 in-match rule covered calm shots only, not move anchors. No kill, hit or gunshot from 344.2 s to after 376.5 s.
  - Blur at 14.7 s and 30 s: footage smoothing (tmix, 6 frames, spans 13.9-14.7 s and 29.4-31.65 s) ghosts fast motion; the whip-pan dblur at 30 px smears whole frames (16.15 s, 30.77 s). The realism look and slow motion were not involved (no ramp or frame blend there).
  - Also found: after a failed render (forced spans), the smoothing loop always kept the largest frame count; and `smooth_lines` (D461) trimmed the mixed copy, so the overlay held every earlier frame in memory. The first run4 render stalled ("no output for 300 s"), ffmpeg grew 0.6-1.4 GB/min. This is why run3 took 2138 s.
- Menu measurement: 20 off-beat moves with no own play within 4 s were looked at by eye (frames at each move time). 3 were menus (376.5 s, 1780.9 s, 2325.2 s), 17 gameplay. Rule: `moveInMatchKinds` kill/hit/gunshot within `moveInMatchSec` 10 s on each side (data/games/codm/beatdrop.json). All 3 menus rejected; 80 of 137 moves stay usable. Status unverified (one recording).
- Fixes: the move rule above; whip-pan blur 12 px (data/clip/beatdrop.json effectParams); fewest smoothing frames that fit, also on a replan; smoothing copy never trimmed (one untrimmed tmix copy per frame count, overlay inside its spans).
- Tests: test_beatdrop 65 OK, 1 skipped (before the smoothing-graph fix, 1349 s); then the footage, smoothing, menu and whip tests: 15 OK.
- Render (same recording, read-only; data dir and output in scratch run4): 1852 s, min free RAM 10.7 GB. Flash 2.5/s (limit 3), validate 2/2 PASS. Green check over 3600 frames of each file: 0 green.
- By eye (contact sheets 4 fps 13-17 s and 28-31 s, every 5 s): no menu or loadout piece. Move anchors used: 604.2, 627.2, 710.8, 773.6, 883.3 and 1390.0 s, all gameplay. Whip frames are lighter.
- Still blurred (UNVERIFIED as fixed): the flash guard still needs 6-frame smoothing over wider spans (13.9-17.8 s, 26.7-28.5 s, 29.4-31.6 s). The ghosting there remains; 3 or 4 frames did not bring the scan under the limit. Next step: prefer swapping out flicker-heavy pieces before smoothing, or a weighted mix. This needs the user's call: flash safety comes first.

## Run 5: smoothing order and shape (2026-11-30, D464 update)

- Change:
  - swaps first, up to 24 tries;
  - then a centre-heavy weighted tmix (3-6 frames, fewest that fit), only around the transitions that break the limit;
  - kill frames +-1 are never smoothed.
- Tests: test_beatdrop footage, smoothing, replan, menu and whip tests, 26 run, 25 OK. The one failure was a badly built case in the new test; after fixing it, the 5 affected tests are OK.
- Render: started only with CI idle and off air, 1574 s, min free RAM 11.8 GB.
  - Plan: 7 pieces swapped, then 36 narrow smoothing spans at 3 frames, 10.1 s in total (run4: 6 frames over whole windows). No kill frame inside a span.
  - The first H render measured 3.5/s, so the after-render pass smoothed the failing second (3 frames, kill frames spared). The final file is 3/s pass, V 3/s pass. validate 2/2 PASS.
  - Green check: 0 of 3600 frames in H and in V.
- By eye (H contact sheets 13-18 s at 4 fps, 26-32 s at 3 fps): HUD, weapons and kill text are readable. The heavy double images of run3/run4 are gone. The blur that is left follows the camera's own motion and the 12 px whips. Sheets: scratch `r1p6b/frames5`.
- UNVERIFIED: the flash rate sits at the limit (3/s). Judged on one recording.