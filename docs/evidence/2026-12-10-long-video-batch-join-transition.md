# Long video: batch joins use the transition, not a hard cut — evidence, 2026-12-10

Status: unit tests and a small real CPU render PASS. A full-length render on a real recording, NVENC parts and the
theme slide on real footage are UNVERIFIED (no GPU test was run; CPU encoder only).

Open item closed: `docs/plan/2026-11-22-handover.md` "Open: batch joins are a hard cut, not the theme's slide."

## What changed

- `services/clip/long_video.py`
  - `join_frames(prev, next, tr)`: the batch join's cross fade in whole frames at 60 fps: the transition's `ms`, at
    most half of each touching piece (`crossfade_sec`, as inside a batch), and one frame under half of each touching
    piece (a one-piece batch with a join at both ends keeps its own middle). `tr` None or no `xfade`: 0, a cut.
  - `batch_layout(segs, batchPieces, tr)`: every batch on the video's timeline (`seconds`, `frames`, `head`, `tail`,
    `start`). With at least one cross-faded batch join every batch is made exactly `round(seconds * 60)` frames and
    the next one starts `frames - tail` frames later. With none (a cut, or one batch) it is the old end-to-end layout.
  - `video_seconds` uses the layout, so `plan` / `fit` / the cap now count the batch joins' overlap. `render()` returns
    that length as `expected`.
  - `render()`: each part (MOV, PCM) is rendered with a `split`: the body goes to the part file as before (picture
    encoded once by the part's encoder); its first `head` and last `tail` frames go to `part-NNN.mov.head.mkv` /
    `.tail.mkv` (FFV1 + PCM in Matroska: lossless). Then one short render per batch join
    (`clip_montage.join_argv`): picture `xfade` (the same kind as `tr`, e.g. `slideleft`) and per track the same
    triangular `acrossfade` as inside a batch, exactly `tail` frames and `tail * 800` samples. The concat list is
    `part-000, join-000, part-001, join-001, ...`; the picture is still copied, the sound still encoded to AAC once.
  - A batch edge that is cross-faded into its neighbour has no `afade` in/out (as at a join inside a batch); the
    video's first and last edge keep theirs.
  - D442 resume: the part key includes the frame count, head, tail and lossless format; the manifest binds the head
    and tail files (size + mtime) with the part; a missing or rewritten head/tail makes the part again. The joins are
    made on every run (under a second of video each).
  - Music bed: each batch's bed starts at the batch's `start` in the video, so both sides of a batch join carry the
    same stretch of the song; the cross fade of two copies of the same signal is the signal (continuous).
  - D440 single gain: unchanged (same gain in every batch; the pre-pass `batch_parts` uses the same edge fades).
- `services/clip/clip_montage.py`: `render_argv(..., edge_fade=(True, True), split=None)` (defaults = before) and
  `join_argv(...)`.
- `services/clip/clipper.py`: C1 caption cues of each batch move to `lv.batch_starts(...)[batch]` (they were moved by
  the sum of the earlier batches' own lengths, which would drift by one join per batch now).
- Tests: `tests/py/test_long_video.py` (new: frame-exact layout, join size limits, argv of parts and joins, concat
  order, a cut stays a cut, resume with changed join frames, and `RealBatchJoin`: two real renders);
  `test_long_teaching.py`, `test_long_theme.py` (fake renders write every output; joins counted).

## Commands and results

```
node tools/live-check.mjs
live-check: off air
(no Ujwalam process from %LOCALAPPDATA%\Ujwalam was running; CPU encoder libopenh264 only, no GPU test)

ffmpeg -version
ffmpeg version n8.1.3-9-g29e619e767-20260930

.venv-gpu\Scripts\python.exe -I tests\py\test_long_video.py
Ran 29 tests in 2.727s
OK

.venv-gpu\Scripts\python.exe -I tests\py\test_long_video.py RealBatchJoin -v
test_batch_join_is_a_cross_fade_with_the_planned_length_and_no_sound_gap ... ok
test_music_bed_runs_on_across_the_batch_join ... ok
Ran 2 tests in 3.027s
OK

.venv-gpu\Scripts\python.exe -I tests\py\test_long_teaching.py      Ran 36 tests  OK
.venv-gpu\Scripts\python.exe -I tests\py\test_task_resume.py        Ran 16 tests  OK
.venv-gpu\Scripts\python.exe -I tests\py\test_clip_montage.py       Ran 36 tests  OK
.venv-gpu\Scripts\python.exe -I tests\py\test_clip_loudness.py      Ran 12 tests  OK
.venv-gpu\Scripts\python.exe -I -m unittest discover -s tests\py -p test_long_theme.py   Ran 8 tests  OK
.venv-gpu\Scripts\python.exe -I -m unittest discover -s tests\py -p <file>
test_clip_live_montage.py     Ran 6 tests in 345.587s  OK
test_montage_music.py         Ran 18 tests  OK
test_reel_transition.py       Ran 9 tests   OK
test_reel_transition_sets.py  Ran 14 tests  OK
test_long_paths.py            Ran 16 tests  OK

npm run lint
lint: 0 finding(s), 43 allow marker(s), in 21.8s
```

## The real render (`RealBatchJoin`)

Synthetic recording: 24 s, 320x180 at 60 fps, 6 s each of red, blue, lime and yellow; two white-noise sound tracks
(seeds 1 and 2). Four 4 s moments (one per colour), `batchPieces` 2, fade 250 ms (15 frames), CPU encoder
`libopenh264` at the "high" quality args. So two batches of 7.75 s = 465 frames, one batch join of 15 frames.

- Length: expected `(465 * 2 - 15) / 60 = 15.25 s` = `16 - 3 * 0.25` (every join cross-faded, as one batch would
  give). Probed: 915 frames; format duration and both AAC tracks within one frame of the picture; H.264 yuv420p.
- Picture: frame 445 is pure blue, frame 457 (the middle of the batch join, frames 450-464) is a blend
  (R < 60, G > 60, B > 60), frame 468 is pure lime. The in-batch join (frame 232) blends the same way.
- Sound: 10 ms RMS windows from 0.1 s to the end minus 0.1 s, both tracks: the lowest is above 0.4 of the median, and
  over the batch join (7.45-7.80 s) above 0.5 of the median.
- Music: a second render from a silent recording with a 20 s rising-tone bed (`loopFrames` = 20 s, gain 0 dB, no
  duck). The output follows one bed timeline from 0: correlation with the expected tone > 0.98 in the first batch
  (1-2 s), over the batch join (7.40-7.85 s) and in the second batch (12-13 s); the 10 ms level over 7.30-7.95 s stays
  within 10 % (min/max > 0.9): no dip, no doubling.

Comparison, same render with the batch join forced to a cut (the behaviour before this change; scratch script
`C:\AI\Claude\_data\Ujwalam\scratch\lvjoin\hardcut_compare.py`, not committed):

```
hard cut (before): expected 15.5000 s, frames 930, pixels at join frames 464/472: (0, 0, 255) (2, 255, 1), lowest 10 ms level at the join 0.000 of the median
cross fade (now): expected 15.2500 s, frames 915, pixels at join frames 449/457: (0, 0, 255) (0, 119, 135), lowest 10 ms level at the join 0.662 of the median
```

Before: blue straight to lime and a silent 10 ms at the join (the 80 ms fade out and in of each batch edge). Now: a
blend and no dip.

## Risks and limits

- UNVERIFIED: NVENC parts with NVENC joins in one concat (same encoder args; the CPU retry of `_render_job` could mix
  encoders between parts and joins, as it already could between parts).
- UNVERIFIED on real footage: the theme slides (`slideleft` etc.) at batch joins; only the fade was rendered here
  (the slide argv is covered by `test_long_theme.py`).
- Each batch is held or cut at its end to its exact frame count (at most the rounding of its pieces, a few frames).
- Disk: the head/tail files are lossless (about 0.25 s of 1080p FFV1 each, tens of MB); they live in the parts folder,
  which goes after the join.
- Resume: parts saved by an older build have a different key and are made again once.
