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
