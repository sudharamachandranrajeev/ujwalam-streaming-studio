# BeatDrop speed plan (D534), 2026-12-14

Result: PASS for the automated tests and the off-air benches listed below; awaiting a real BeatDrop run in the studio
(see "Not checked"). Research: `docs/plan/2026-12-14-beatdrop-speed-research.md`. User approval 2026-12-14: the plan;
RIFE download and test "Yes, test off air"; Beat This! "Yes, as an option".

All benches ran on synthetic clips and tracks (lavfi test patterns, tones) or on free-music-pack songs (CC0), never on
the user's recordings or private music. Every ffmpeg in the benches ran with `-threads 1` and every bench at below-normal
priority, because the studio was open; the times below are therefore slower than an unthrottled run, and old and new
were throttled the same way.

## A. Brightness checks: fewer ffmpeg starts, decoded on the graphics card, cached

What changed (`services/clip/beatdrop.py`): `LumaProbe` and `footage_scanner` decode with `-hwaccel cuda` first and fall
back to the CPU (`luma_decoders`, `_run_decoders`); the H and V footage scans run side by side; every scanned span is
kept in the job folder (`ScanCache`, float32 per span), so the flash replan of the same job and the guard's swaps read
it again instead of decoding again; the probes are saved as they are made. The checker windows and the values are the
same: the CPU argv is the old argv byte for byte, and the values were compared exactly.

Test (old against new on a synthetic libopenh264 clip):

```
python -I -m unittest discover -s tests/py -t tests/py -p test_beatdrop_speed.py
Ran 6 tests ... OK (skipped=1)      # the CUDA test runs with UJWALAM_TEST_GPU=1:
UJWALAM_TEST_GPU=1 ... test_cuda_values_equal_cpu ... CUDA vs CPU: largest difference 0.0 ... OK
```

Bench (`bench_luma.py`, scratchpad; synthetic 24 s clips, H 2560x1440 and V 1080x1920 h264_nvenc; 20 probes; 10 footage
spans of 1.6 s):

| Step | Old | New | Values |
|---|---|---|---|
| 20 brightness probes | 28.3 s (CPU, one ffmpeg each) | 20.2 s (CUDA) | largest difference 0.0 |
| Footage scans H then V | 55.3 s (CPU, one after the other) | 19.8 s (CUDA, side by side) | largest difference 0.0 |
| The same scans again (flash replan) | 55.3 s | 0.23 s (scan cache) | identical |
| New code, CPU only, side by side | 55.3 s | 43.4 s | largest difference 0.0 |

## B. 3D titles and kill effects: one shared cache, one Blender run

What changed: the rendered title lines and kill-effect sequences live in `<data>/clips/cache/` (`sharedCacheDir`), keyed
by a content hash (the job, the font bytes, the Blender script and the module), shared by every run, H and V, and
size-capped (`titles.blender.cacheMaxMB` 1024, `killFx.cacheMaxMB` 256, oldest first; the storage cleaner already
sweeps `<data>/clips/cache`). All missing title lines of a run (the V cut's lines too) render in one Blender process
(`beatdrop_title3d.run_batch`, `render_lines`); all missing kill-effect sequences in another (`beatdrop_killfx.render_many`).
A crash in the shared run costs only the unfinished lines (they are retried alone); a timeout or a stop is not retried.
`blender/title3d.py` and `blender/killfx.py` accept one job or `{"jobs": [...]}` and write `rendered.json` per finished job.

Bench (`bench_blender.py`, scratchpad; Blender 5.3.0 from the main checkout's `.vendor`, read only):

| Step | Old (one Blender per item) | New (one Blender) | Again (shared cache) |
|---|---|---|---|
| 3 title lines, 540x960 x 30 frames | 40.0 s | 23.7 s | 0.01 s |
| 4 kill-effect sequences (27, 27, 66, 66 frames, 280 px) | 49.7 s | 22.7 s | - |

Largest pixel difference of the title frames, old against new: 1/255.

Graphics card: Blender reported `NVIDIA Corporation | NVIDIA GeForce RTX 4050 Laptop GPU | VULKAN` (the new
`ujwalam-gpu:` line, logged per run). Blender already draws on the NVIDIA card, so nothing was forced and no Windows
graphics setting was changed.

## C. Smooth slow motion on the graphics card (RIFE), off by default

What changed (`services/clip/clip_slowmo.py`): with Settings > Clips "Slow motion on graphics card"
(`beatdrop-rife-slowmo`, off by default) and the Settings > Downloads item "rife-slowmo" installed, a smooth slow-motion
span is made in three steps under one time limit: ffmpeg writes the span's frames as PNG (`rife_extract_argv`),
`rife-ncnn-vulkan` (model `rife-v4.6`) makes the in-between frames on the graphics card (`rife_argv`), ffmpeg blends
and encodes them exactly as the minterpolate path does (`rife_assemble_argv`: the same oversample, tmix blur, 60 fps
output, FFV1). The colour goes through RGB with the source's own matrix and range (`source_color`) and exact scaler
rounding (`RGB_FLAGS`). The frames folder is deleted after each span (and by `smooth_cleanup` after a crash). A failed
RIFE step makes that span with minterpolate (noted in the job log as `rifeFailed`); "on air" is never retried. Spans
are kept per job (`slowmo-span-cache`), so the flash replan reuses them. Download: the official 20221029 Windows release
(MIT), SHA-256 checked, in `data/downloads/rife-slowmo.json`.

Frame mapping, measured with a moving bar: RIFE output frame j sits at input position j x N/n (the frame count is
`rife_frames_needed`); past the end it repeats the last frame. Graphics card reported by RIFE: `[0 NVIDIA GeForce RTX
4050 Laptop GPU]` (Vulkan).

Quality (`bench_rife.py`, scratchpad; synthetic scrolling testsrc2 rendered at 120 fps as the truth, the 60 fps copy
slowed 2x; luma PSNR in dB against the truth, 1280x720, oversample 1, no blur, 60 frames):

| Method | Made frames (odd) | Kept frames (even) | Worst made frame | Time |
|---|---|---|---|---|
| Repeat (no smoothing) | 25.6 | 99 (exact) | - | - |
| minterpolate (today) | 32.1 | 74.6 | 31.6 | 14.6 s |
| RIFE | 32.4 | 47.9 | 31.5 | 5.0 s |

The made frames are as good or slightly better; the kept frames lose a little through the RGB trip (47.9 dB is far
above what can be seen). Before the colour fix (a fixed BT.709 matrix, default rounding) the kept frames were 36.2 dB
and the mean colour was off by up to 1.7 of 255 levels; that is why `source_color` and `RGB_FLAGS` exist.

Speed and flash safety (the real defaults: 1920x1080, oversample 4, blur 0.75, a 0.5 s span slowed to 1 s, 60 output
frames; the project's flash analyser on every output frame):

| Method | Time | Flash check | Mean RGB (source 123.72 / 129.94 / 124.87) |
|---|---|---|---|
| minterpolate (today) | 106.7 s (other runs 118.0 s, 138.7 s) | pass, peak 0.5/s (limit 3) | 123.72 / 129.93 / 124.88 |
| RIFE | 17.6 s, 18.1 s | pass, peak 0.5/s (limit 3) | 123.72 / 129.95 / 124.84 |

A BT.709-tagged source: RIFE mean RGB 122.83 / 129.47 / 124.11 against the source's 122.77 / 128.73 / 123.96 (largest
difference 0.74 of 255). Temporary frames peaked at 101.6 MB per span and were deleted. Frames of both methods for a
look by eye: `docs/evidence/private/2026-12-14-beatdrop-speed/` (gitignored, synthetic pattern only).

## D. Beats from the beat model (Beat This!), off by default

What changed: `services/clip/beat_this.py` runs the Beat This! ONNX model (revision 2530870 of the published ONNX
export, MIT) through onnxruntime (DirectML first, then CPU), with the export's own front end: 22050 Hz mean downmix,
STFT 1024 / hop 441 periodic Hann, centre reflect padding, magnitude / sqrt(1024), its mel filter bank, log1p(1000 x);
1500-frame windows with a 6-frame border (keep first); peaks above 0 within +-3 frames, merged within 1 frame;
downbeats snapped to the nearest beat. `song_map` uses the model's beats and downbeats with Settings > Clips "Beats
from the beat model" (`beatdrop-beat-this`, off by default) and the Downloads item "beat-this-model", but only
when they pass today's tempo checks (`model_beats_problem`: at least 16 beats, a tempo inside the music library's range,
80 % of the gaps near the median gap, 4 beats a bar, two downbeats) and the grid's own off-beat check (more kick half a
beat later = rejected). Otherwise today's grid is used, with the reason in `beatSource.note`; the song map always says
which was used (`beatSource`). On air, time and memory stops are never caught. The model loads only for the call.

Front end check (`test_beat_this.py`, real model): a synthetic kick and snare track at 120 BPM gave 77 of 77 beats
within 70 ms and 1 extra (DirectML). The DirectML and CPU results were identical on two pack songs (largest difference
0.0 s), so the graphics card path changes nothing.

Comparison (`bench_beats.py`, `bench_kick.py`, scratchpad; five songs from the free music pack, CC0, read-only copies).
There are no hand-marked beats for these songs, so two views: agreement with today's grid (F-measure, +-70 ms), and
how well each method's beats sit on the kick ("kick share": the low-band energy right after each beat divided by the
same at random times; higher is better, 1.0 = no better than random):

| Song | Grid BPM | Model BPM | Beat F | Downbeat F | Kick share beats grid / model | Kick share downbeats grid / model | Used with the switch on |
|---|---|---|---|---|---|---|---|
| 01 | 122.3 | 150.0 | 0.33 | 0.33 | 1.07 / 1.27 | 1.36 / 2.07 | grid (43 % steady gaps) |
| 03 | 80.1 | 157.9 | 0.40 | 0.30 | 1.91 / 1.78 | 2.00 / 2.89 | beat model |
| 05 | 120.6 | 133.3 | 0.31 | 0.07 | 1.04 / 1.95 | 1.10 / 2.00 | grid (66 % steady gaps) |
| 07 | 124.7 | 125.0 | 0.35 | 0.03 | 1.08 / 1.34 | 1.14 / 2.31 | beat model |
| 09 | 120.3 | 120.0 | 0.23 | 0.17 | 1.25 / 1.43 | 1.34 / 1.76 | grid (79 % steady gaps) |

Reading: the two methods often disagree. The model's downbeats sit on the kick far more than the grid's on all five
songs, and its beats on four of five. On song 03 the model hears double the grid's tempo (157.9 against 80.1 BPM); the
song map then found 5 drops instead of 3. On three songs the model's beats were not steady enough, so the switch keeps
today's grid there. Which beats sound right to a listener was not checked (UNVERIFIED).

Time per song (DirectML, at below-normal priority): song map today 2.0 to 4.7 s; the model alone 8.2 to 19.6 s; the
song map with the model 7.9 to 24.4 s. The model adds time; it is a quality option, not a speed gain. On the CPU only
the model took 73.9 s and 106.7 s for two songs.

## The 15 failing RenderedMontageTests (test_beatdrop.py)

Cause: a test-environment issue, not a product bug. The clipper children the tests start take the global heavy-job lock
in the system temp folder (`clip_common.HeavyJobLock`); while the studio's own BeatDrop job held it, every test child
stopped with "clipper: another heavy clip job is running". Fix: the tests give their children a private TEMP/TMP/TMPDIR
(`child_env` in `tests/py/test_beatdrop.py`). Before: `Ran 69 tests ... FAILED (failures=15, skipped=1)`, each
failure ending in "clipper: another heavy clip job is running (beatdrop since ...)". After, with the studio open again:
`Ran 69 tests in 465.439s ... OK (skipped=1)`.

## Tests run

One file at a time, below-normal priority, the studio open; Python with
`python -I -m unittest discover -s tests/py -t tests/py -p <file>` (`PYTHONUTF8=1`, `UJWALAM_HEADLESS=1`), Node with
`node --test --test-concurrency=1 <file>`:

| File | Result |
|---|---|
| test_beatdrop.py | 69 tests OK (1 skipped) |
| test_beatdrop_speed.py | 6 OK (1 skipped; the CUDA test passed separately with `UJWALAM_TEST_GPU=1`) |
| test_beatdrop_title3d.py | 20 OK (2 skipped) |
| test_beatdrop_killfx.py | 19 OK (1 skipped) |
| test_beatdrop_titles.py | 17 OK |
| test_reel_name3d.py | 34 OK (1 skipped) |
| test_clip_slowmo_rife.py | 13 OK (1 skipped: the real RIFE test, `UJWALAM_TEST_GPU=1`) |
| test_clip_slowmo_smooth.py | 20 OK |
| test_reel_slowmo_realism_defaults.py | 16 OK |
| test_song_map.py | 12 OK |
| test_beat_this.py | 10 OK (the real-model tests ran: the model was present) |
| test_beatdrop_clean_fill, own_kills, publish, retake | 11, 18, 8, 19 OK |
| test_moments, test_reel_looks, test_reel_title, test_style_analyse | 15, 9, 15, 18 OK |
| tests/flags.test.mjs | 10 pass |
| tests/feature-settings.test.mjs | 8 pass |
| tests/downloads.test.mjs, downloads-unpack.test.mjs | 19, 17 pass |
| tests/beatdrop-schemas.test.mjs, user-settings-slow-motion.test.mjs | 3, 3 pass |
| tests/studio-ui-flags-feedback.test.mjs, guide.test.mjs, studio-storage.test.mjs, data-reload.test.mjs | 16, 14, 10, 13 pass |
| `node tools/lint.mjs` | 0 findings |

The flags test first failed on the two new labels (longer than 28 characters); they are now "Slow motion on graphics
card" and "Beats from the beat model".

## Not checked (UNVERIFIED)

- A real BeatDrop run in the studio with the new code (only synthetic clips, songs from the free pack and unit tests).
- RIFE and the beat model on real game footage and the user's own music.
- The V cut (1080x1920) RIFE times (H 1920x1080 measured; V has the same pixel count).
- RIFE on a PC without a Vulkan-capable graphics card (it then fails and the span is made with minterpolate; tested
  with a fake failure only).
- The Settings > Downloads install of the two items (the files were checked by size and SHA-256 by hand; the download
  manager's own tests ran on their test items).
- Which beats sound right to a listener, the beat model's or today's grid (no hand-marked beats for the pack songs).
- The real RIFE unit test (`UJWALAM_TEST_GPU=1`) was not re-run after the colour fix; the bench covers the same path.
- The full CI (`npm run ci`, its native builds) was not run here.
- Copies of the downloads in a worktree's `.vendor` or `data/models` are not durable: a new checkout needs them again.
