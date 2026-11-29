# R1 phase 6b: BeatDrop flash budget, made-here credit, moments, montage memory (2026-11-29, D455)

Machine: the dev laptop, off air (`node tools/live-check.mjs`: off air), runs at BelowNormal under a memory guard that
stops a run below 4 GB free RAM. Test runs used `UJWALAM_HEADLESS=1`.

## Tests

| Command | Result |
|---|---|
| `python -m unittest discover -s tests/py -p test_beatdrop*.py` | 97 tests OK (1 skipped), 351 s, min free RAM 16.4 GB |
| `python -m unittest tests.py.test_moments` | 12 OK |
| `python -m unittest tests.py.test_clip_montage` | OK |
| `npm run ci` (quick, commit hook) | 9/9 PASS |

Key tests:
- `test_flash_budget_plans_a_4_per_sec_cut_list_down`: the old rule rendered and measured 4/s; the planned version measures 2/s (limit 3).
- `test_cut_in_one_third_window_counts`: a cut that jumps in one third of the frame counts.
- `test_flash_fail_is_planned_again_and_rendered_once_more`: a failed check leads to one more plan and render, not a dropped montage.
- `FootageFlashTests`: the Python zigzag matches `flash-detect.mjs generalTransitions`; flashes make room for footage transitions; a piece with fast flashing footage is swapped.
- Made-here music: the credits read "Music: made on this PC with Ujwalam" and no music warnings are logged (`test_beatdrop_titles`).
- Moments: `test_ffmpeg_decode_reads_every_frame_and_falls_back_to_cpu` and `test_guard_stop_ends_the_decoder`.

## End to end (25 Nov 60 min recording, read-only source, output in scratch)

| Run | Flash rate (H) | Result |
|---|---|---|
| 28 Nov run, before | 4/s | montage dropped |
| 25 Nov, budget fix only | 4.5/s (worst window 28.2 s, one-third window r128_72, gunfire in the footage) | montage dropped after the re-plan |
| 25 Nov, footage counted (8 pieces swapped) | **3/s, pass** | H montage produced, 237 s total, min free RAM 18.3 GB |

- V file: 3.5/s, failed and not published (UNVERIFIED fix; the V crop is not scanned yet).
- Moments on the same recording (3603 s): 583 s, min free RAM 21.5 GB. Before: 3357 s took 6658 s.
- Benchmark (120 s of 1440p60): CPU 41.5 s, GPU 19.1 s.
- Montage render memory: a 73-piece test render went past 19 GB before the fix; after the fix it peaked at 0.75 GB.
- Title: piece 3 had low tracking confidence, so the title fell back to screen space ("place": "screen"). The render log shows no error. UNVERIFIED by eye.

## Known issues

- `test_clip_reel_style ... non_canvas_live_layouts`: a source-text check on clipper.py. It fails before this work too.
- `test_moments` setUpClass `GuardStop` (1500 MB) happens only when it runs in one process after other modules. It passes alone.
