# 2026-12-06 Kill montage: smooth slow motion with crossfades, reel resume, reel progress (D500)

Result: PASS (synthetic inputs, CPU encoder). Real job on the user's recordings with NVENC: UNVERIFIED (not run).

User report 2026-12-06: "this task is stuck - fix it now". A review job with `--montage` showed "Step 5 of 5: Making the
kill montage ... how much is left is not known" for hours. Its log: every montage reel ran the smooth pre-pass, then
the NVENC render with the smooth spans failed ("Nothing was written into output file, because at least one of its
streams received no packets."), then the CPU retry failed, then the render with frames repeated worked. Two restarts
rendered every reel again.

## 1. Root cause, reproduced on synthetic inputs

Source: lavfi `testsrc2` 320x180 60 fps 8 s + two `sine` tracks (scratch folder
`C:\AI\Claude\_data\Ujwalam\scratch\montage-fix`, never the user's recordings). Three pieces, a speed-ramp on one,
smooth pre-pass (`clip_slowmo.smooth_prepare`, oversample 2), render with `clip_montage.render_argv(smooth=...)`,
`libopenh264` + AAC, 2 audio tracks, `-threads 2`.

```
python repro.py cut     # hard cuts
rc 0
python repro.py xfade   # crossfaded joins (the montage's normal case)
rc 4294967274 [Parsed_xfade_62] First input link main timebase (1/1000000) do not match the corresponding second input link xfade timebase (1/60)
[Parsed_xfade_62] Failed to configure output pad on Parsed_xfade_62
[fc#0] Error reinitializing filters!
...
[out#0/mp4] Nothing was written into output file, because at least one of its streams received no packets.
```

`_smooth_splice` joins the piece's own frames and the smooth file with `concat`, whose output time base is 1/1000000.
Every other piece ends at `fps=60` (1/60). `xfade` needs equal time bases, so the graph never configured; the encoder
choice did not matter, which is why the CPU retry failed the same way. Fix: `settb=1/60` after that concat.

```
python repro.py xfade   # after the fix
rc 0
ffprobe -v error -show_entries stream=codec_type,nb_frames,duration -of compact out.mp4
stream|codec_type=video|duration=5.700000|nb_frames=342
stream|codec_type=audio|duration=5.648000|nb_frames=266
stream|codec_type=audio|duration=5.646000|nb_frames=266
```

5.7 s = 3.0 + 2.0 + 1.3 s minus two 0.3 s crossfades.

## 2. Tests

```
/c/AI/Claude/Ujwalam/.venv-gpu/Scripts/python.exe -m unittest tests/py/test_task_resume.py tests/py/test_clip_look.py \
  tests/py/test_clip_montage.py tests/py/test_clip_live_montage.py tests/py/test_clip_slowmo_smooth.py tests/py/test_clip_match_gate.py
Ran 132 tests in 431.690s
FAILED (failures=1)
FAIL: test_live_review_makes_and_publishes_the_montage (test_clip_live_montage.LiveMontageEndToEnd)
montage W01: not made: shares 100 % of its footage with another video (limit 50 %)
```

131 of 132 pass. The one failure is not from this change: the same test on the unchanged files (`git show HEAD:...`
for clipper.py, clip_common.py, clip_montage.py) fails the same way (`Ran 1 test in 321.725s`, `FAILED (failures=1)`,
same "shares 100 % of its footage" line): the D466 footage rule leaves the match reel out of that end-to-end test.
Pre-existing; not fixed here.

```

node --test tests/record-clips.test.mjs tests/task-manager-jobs.test.mjs tests/beatdrop-review.test.mjs
ℹ tests 85
ℹ pass 85
ℹ fail 0
```

New or changed tests:

- `test_clip_slowmo_smooth.SyntheticMontageRender`: three pieces (smooth ramp span in the middle), crossfades, two
  audio tracks, CPU encoder; the render must exit 0 and write video + audio + audio packets, with the same picture
  frame count as the render without the span. Checked to fail without the fix:
  `AssertionError: 4294967274 != 0 : ... Could not open encoder before EOF` (`FAILED (failures=1)`), pass with it.
- `test_clip_slowmo_smooth.Splice.test_spliced_piece_is_back_on_the_60_fps_time_base` and the updated whole-piece
  splice string.
- `test_task_resume.MontageReelResume`: same plan and inputs = same key and the reel is kept; the look history is not
  part of the key; a changed plan, setting, montage config or replaced V recording is not kept; `montage` safe point
  and progress lines.
- `record-clips.test.mjs`: `stageWords('montage')` = unit `reel`, measured (review and full jobs), unmeasured for a
  BeatDrop job; `parseProgress` of a reel line; the task panel calls a montage silent for 20 min stuck.
- `task-manager-jobs.test.mjs`: a `montage` safe point (done >= 1) can end a clip job for a pause; never a BeatDrop job.

## 3. Not checked

- UNVERIFIED: a real review job on the user's recordings with NVENC at 1080x1920 (the user's studio and job run from
  the installed app; no run, no process touched).
- Reels the running job already made have no `done-row.json` (the old code writes none), so the first run with the new
  code renders them once more; after that they are kept.
- The smooth pre-pass time (about 6 min per reel on the user's log, one span over 600 s) is unchanged.
