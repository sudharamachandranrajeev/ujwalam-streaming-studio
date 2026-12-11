# Reel content fixes A-D (D513) — evidence, 2026-12-10

Status: unit tests and a read-only replay on two real runs PASS. Real renders (a won reel, a BeatDrop H and V with the
crop) are UNVERIFIED: the studio was open, so no GPU, NVENC or real-reel render was run. The whole-box medal rule
(A2) needs the OCR text, which hit rows do not keep; it shows only after the next detector pass.

User approval 2026-12-10: "ok" (fixes A-C), "crop and scale" (fix D). Decision: D513 in
`docs/plan/2026-10-29-v1-decisions.md`.

## What changed

### A. No false medal kills (pack 0.10.0)

- `services/clip/detector_pass.py`: a detector signals only on frames of its pack `modes`. A hit on a frame of another
  mode keeps its row with `signal` false and `wrong_mode` in `why`. A frame of unknown mode keeps the old behaviour.
- `services/clip/g1_text.py` `match_medal(whole=True)`: the medal name must be the whole OCR box (a trailing "+N" score
  is stripped first); no partial match. M3 gets `textMatch: "whole"` (`data/games/codm/detectors.json`, schema
  `data/games/detector-pack.schema.json`); "Nuclear Plant" joins M3 `ignoreTexts`.
- `services/clip/clip_montage.py`: a medal alone is never a kill or a montage piece.

### B. Won reels show own kills

- `services/clip/match_gate.py`: `count_step` holds the H1 own-kills counter rules, shared with
  `services/clip/live_events.py`. `hud_kill_rises` replays the H1 readings; `merge_kill_times` pairs feed kills with
  rises; a BR match gets `hudKillTimes` and a merged `ownKillTimes`. `game_pack.load_pack` loads `live-events.json`.
- `services/clip/clip_montage.py` (`data/clip/montage.json` 0.3.0): `hud_kills` adds the rises to the kill groups;
  `match_reels` needs `minReelKills` 2 own kills and cuts the end screen to a `resultMaxSec` 4 s outro.

### C. BeatDrop from verified own kills (`data/clip/beatdrop.json` 1.1.0)

- `services/clip/clipper.py` `_beatdrop_own_kills`: own kills from the run's detector pass and match stats
  (`beatdrop.own_kills_from_matches`), passed in `moments.json` as `ownKills`.
- `services/clip/beatdrop.py` own-kill mode: each piece is one own kill (best streak first), 1.5-3 s with the lead-up,
  the kill on the last beat but one; a kill less than `tightSec` 1.0 s before the next one is in that piece's lead-up.
  The intro is one stretch of the best streak's build-up; the outro a slow replay of the drop kill. No calm breakdown
  pieces; gunshots and moves only inside a kill piece. Fewer than `minKills` 4 own kills: status `FEW_KILLS`, nothing
  written; the clipper prints `beatdrop B1: not made: <reason>` and `services/studio-ui/record-clips.mjs`
  `notMadeNote` shows it on the task row.
- `data/schemas/beatdrop-plan.schema.json`: `ownKills` count.

### D. Clean H picture fills 16:9 (crop and scale, no blur)

- Measured 2026-12-10 (read-only, `out/` probe): the clean gameplay recording is 1920x1080 with black bars of 176 px
  left and right (picture 1568x1080, about 1.45:1). The H stream recording has no bars. Only the BeatDrop H cut uses
  the clean file (`clipper.pick_h_source`), so only it changes.
- `services/clip/beatdrop.py`: `bars_box` finds bars on small grey frames (a column or row dark on every sampled
  frame, mean at most 16 of 255, each side at least 2 % and both sides equal); `picture_box` reads `samples` 5 frames
  at piece midpoints with ffmpeg rawvideo (the installed ffmpeg has no `cropdetect`); `clean_fill` returns a
  `fill-crop` layout and the record `res["hFill"]` (written to `render.json`).
- `services/clip/clip_render.py` `fill_crop` and layout kind `fill-crop`: `crop=1568:882:176:98,scale=1920:1080`.
  At `centerY` 0.5, 99 px (9.2 %) go off the top and bottom: the top HUD edge (about y 0-0.09) and the lowest
  kill-feed line and buttons (about y 0.91-1) are cut; the action and crosshair stay. `centerY` in
  `data/clip/beatdrop.json` `cleanFill` moves the window.
- `services/clip/beatdrop_titles.py`: the title tracker decodes with the same crop.

## Tests

Commands (worktree root, BelowNormal priority; `out/reelfix/run.py` runs named modules from `tests/py`):

```
python -I out/reelfix/run.py test_reel_content_fixes test_clip_montage test_game_pack test_live_events test_long_video
  Ran 127 tests  OK
python -I out/reelfix/run.py test_clip_detector_pass test_clip_match_gate test_g1_detector_pass test_match_gate_scenarios test_lobby_mode_and_kill_dedup test_g1 test_clip_pipeline
  Ran 177 tests  OK (skipped=7)
.venv\Scripts\python.exe -I out/reelfix/run.py test_beatdrop_own_kills test_beatdrop_retake
  Ran 31 tests  OK   (includes the synthetic CPU renders with libopenh264)
.venv\Scripts\python.exe -I out/reelfix/run.py test_beatdrop_clean_fill test_beatdrop_own_kills test_beatdrop.PlannerTests test_beatdrop_retake test_beatdrop_titles
  Ran 76 tests  OK except 4 rendered retake tests (no detector pass in their fixture: fixed, see below; rerun 31 OK)
.venv\Scripts\python.exe -I out/reelfix/run.py test_beatdrop
  Ran 69 tests  3 failures, then after the test changes below:
  BD3 kills on beats: 26 kills rendered, 18 piece kills, 16 rendered within one frame of a beat (88.9 %); first kill
      on the drop (error 0.0 ms)  PASS
  BD5 title: onset frame 375 vs last downbeat 375; title gone by frame 494 (drop 495)  PASS
  D413 clean source with a 0.5 s offset: FAIL (21 of 48 piece kills within one frame; the kills render 1-2 frames
      late). Old (non own-kill) plan, so fixes C and D do not run on this path (no render_size: clean_fill returns
      before probing). The same plan from the H file: 44 of 48 within one frame. Superseded 2026-12-11, see
      "D413 resolved" below: PASS once Blender is present.
node --test tests/game-validate.test.mjs tests/g0-schemas.test.mjs tests/record-clips.test.mjs tests/beatdrop-review.test.mjs
  tests 114  pass 114  fail 0
```

New tests: `tests/py/test_reel_content_fixes.py` (A, B), `tests/py/test_beatdrop_own_kills.py` (C, 12 tests),
`tests/py/test_beatdrop_clean_fill.py` (D), new cases in `tests/py/test_clip_montage.py` and
`tests/record-clips.test.mjs`. The rendered BeatDrop tests now write a synthetic detector pass (own MP kill-feed
hits at the synthetic kills), because a BeatDrop is no longer made without verified own kills. The synthetic kills
are 1.2 s apart, so each 1.5-3 s piece also shows the kill before its own, off the beat: BD3 and D413 now measure the
plan's piece kills (a rendered kill within one frame of each anchor, the anchor within one frame of a beat), not every
rendered kill. BD5 checks the title's last frame (drop - 1): the drop frame carries the drop kill's centre effects.
`out/reelfix/run.py` is a local runner (gitignored): the named modules with `tests/py` on the path, as
`python -I -m unittest` from that folder.

## Review fixes (independent review, 2026-12-11)

- Own-kill streaks use the match's mode family (`family`, "br"/"mp") for `chainGapSecByMode`: `mode` is the game mode
  read first ("battle royale" from S2), so BR streaks got the 12 s MP gap. Test: mode "battle royale" gives 30 s.
- `hud_kill_rises`: a deadWhen row (N1 killcam) counts when it is on screen at any time since the previous H1 reading,
  as on the live path (the HUD is hidden in the killcam, so no reading falls inside it). Test: a spectated teammate's
  counter after a killcam is not 2 own kills. The count before a rise is read after an end-screen reset.
- Retakes are never refused for too few kills; another-take keeps the build-up and replay pieces as they are; a swap
  of one of them is refused (it would become calm footage). Tests in `test_beatdrop_own_kills.py`.
- The cold open is built after the drop is anchored, ending at the drop piece's real source start.
- One pairing window for a HUD rise and a kill-feed line: the pack's `killLineHoldSec` (6 s), recorded on the match
  as `hudKillPairSec` and used by the montages (`clip_montage.hud_kills`); `montage.json` `hudKillMatchSec` (3 s) is
  gone.
- The detector-pass checkpoint key leaves `liveEvents` out (the pass never reads them). `hud_count_source` documents
  that the live event's `enabled` is ignored on purpose (switching a live overlay event off never removes kills).
- M3 `textMatch` "whole" is noted UNVERIFIED for MP medal recall (measure on the labelled MP corpus later). It was
  not measured now: that needs OCR over footage.
- Tests: D413 is back to its old assertion (every rendered kill to the nearest true beat; it runs the legacy
  planner). BD3 measures the rendered kill nearest each piece anchor to the nearest true beat. BD5 masks the centre
  kill effects and checks the drop frame again.

Unit tests after the review fixes: 248 passed, 19 skipped (system Python: own kills, HUD, montage, match gate,
detector pass, live events, long video, game pack, planner); 111 passed, 1 skipped (project venv: BeatDrop planner,
retake plans, vertical graph, stop guard, music, flash, clean fill, own kills, titles).

## D413 resolved (2026-12-11)

The D413 render depends on Blender (the BeatDrop 3D title, `beatdrop_title3d.py`, finds it in the repo's `.vendor`,
which a git worktree does not have). Same test, same venv, same ffmpeg 8.1.3, `-m unittest discover -k
test_clean_source_with_its_time_offset`, libopenh264 on CPU:

```
base 01c9770b, worktree without .vendor     48 kills, 43.8 % within one frame   FAIL
branch 7b5078c5, worktree without .vendor   48 kills, 43.8 % within one frame   FAIL
main checkout (base + later commits)        48 kills, 100.0 % within one frame  OK (309 s)
branch 7b5078c5, worktree with .vendor      48 kills, 100.0 % within one frame  OK (265 s)
```

So the branch does not change D413; it passes. Final rendered results on the branch: D413 PASS, BD3 PASS (88.9 %,
first kill on the drop, 0.0 ms), BD5 PASS (title on the last downbeat, 0 frames). Open, separate from D513: without
Blender (the 2D title fallback) the same reel scores 43.8 %; whether the fallback title is counted as kill flashes by
the test or really shifts kills is not yet known (follow-up). Resolved in the next section.

## Review follow-ups (2026-12-11, second pass)

### Weak tests made strict

- `test_a_retake_is_never_refused_for_few_kills` (`tests/py/test_beatdrop_own_kills.py`) passed on any `OSError` or
  `ClipError`. It now stubs `beatdrop._make_locked` (the render step: no music, probe or render runs), checks that the
  doc alone is too few kills, and asserts the status is the stub's and the stub ran once with the given retake.
- BD3 `anchored_on_beats` (`tests/py/test_beatdrop.py`) took the rendered kill nearest each anchor and measured it to
  any beat. Now each own-kill piece's anchor beat is the true beat nearest its planned time (asserted within half a
  frame: the planner puts the anchor on that beat's frame), and the piece counts only when a rendered kill lands
  within one frame (1/fps + 1 ms, the tolerance of every on-beat check in the file) of that beat. A lead-up kill near
  the anchor never stands in for it.

### Build-up bounded by the drop kill's own match, never in posted footage

`services/clip/beatdrop.py`: `buildup_floor(drop)` gives the earliest second the build-up may show: the `from` (match
start) of the drop kill's own record (`own_by_frame`, keyed by the moment frame with the same rounding as
`own_kill_moments`), not `self.best["from"]` (the drop is not the best streak's kill when that kill is in posted
footage or does not fit), then past the end of any posted span (`cfg["footage"]["posted"]`, the hard ledger rule of
every other piece) that starts before the drop piece. `buildup(merged, end_src, lo)` slows to fit or leaves the rest
of the intro to calm shots (which skip posted footage already), with a plain log line.

New tests (both fail on the old code: build-up from 88.69 s):

- `test_build_up_stays_in_the_drop_kills_own_match`: best streak (match 0, from 5 s) posted; the drop is match 1's
  95 s kill; match 1 starts at 90 s; the build-up starts at or after 90 s, ends at the drop piece's start, slowed.
- `test_build_up_skips_posted_footage`: match 1 from 80 s with posted footage 88-90.5 s: the build-up starts at or
  after 90.5 s and no piece but the outro replay touches posted footage.

### D413 without Blender: cause found, timing is the same

Measured on the D413 render (a local scratch probe, not committed: the test's fixture, `beatdrop.make` with and without Blender, the
plans, the rendered frames and the filter graph kept):

1. The 43.8 % was not the 2D title. Per anchor, the first frame with the green kill square is the same in both
   renders (48 of 48 anchors at +2 frames, Blender and 2D alike). The test's clean fixture was one frame late:
   `tpad=start_duration=0.5` left a gap in the clone timestamps (0.400 s, then 0.433 s on Matroska's 1 ms clock), so
   the kill at H 55.800 s was at clean 56.317 s, not 56.300 s, and with `src_offset` 0.5 every kill rendered one frame
   after its beat. That frame is under the 2-frame impact flash (desaturated); its green onset value was about +14
   with Blender's sparks and +7 to +9 with the 2D ones against the test's threshold of 8, so Blender passed at +1 and
   the fallback failed at +2.
2. A/B on the kept graph (first 10.5 s, one stage replaced by `null`): the subtitles (2D title) stage changes nothing
   (anchor, +1, +2: 9.3, 6.7, 111.6 both with and without it); without the kill sprites the same frames read 9.3,
   11.7, 146.0. So the 2D kill sparks over the crosshair dim the flashed kill frames; they do not move them.
3. Fixes (test only; the render path was right): the clean fixture is made with `tpad=start=30:start_mode=clone,
   setpts=N/(60*TB)` and the test asserts the first kill shows exactly 0.5 s later in it (`first_green_at`);
   `green_onsets` counts one onset per kill (a rise within 3 frames of the last green frame continues the same
   4-frame square, instead of reading on, off, on under the 2D sparks).

Rendered results after the fixes (same venv, ffmpeg 8.1.3, libopenh264 on CPU, `-k test_clean_source_with_its_time_offset
-k test_kills_on_beats_and_first_on_the_drop`; Blender hidden by removing the worktree's `.vendor` junction, which is
where `beatdrop_title3d.settings` finds it):

```
                          D413 (48 kills)            BD3 (18 own-kill pieces)
before, without Blender   43.8 %  FAIL               -
fixture fixed, no Blender 72.1 %  FAIL (61 onsets)   88.9 %
+ one onset per kill,     91.7 %  OK                 88.9 %  OK, first kill on the drop (0.0 ms)
  without Blender
+ one onset per kill,     100.0 % OK                 94.4 %  OK, first kill on the drop (0.0 ms)
  with Blender
```

The 4 D413 kills without Blender that stay outside one frame are kills whose two flashed frames both read under the
threshold with the 2D sparks on top; their picture is on time (first unflashed green frame +2, as with Blender).

### Test runs (2026-12-11, branch d513-review-fixes)

```
.venv\Scripts\python.exe -I -m unittest discover -s tests/py -t tests/py -p test_beatdrop.py
  Ran 69 tests  OK (skipped=1)   with Blender; D413 100.0 %, BD3 94.4 %, BD5 title onset 0 frames
.venv\Scripts\python.exe -I -m unittest discover -s tests/py -t tests/py -p <file>
  test_beatdrop_own_kills.py   18 OK
  test_beatdrop_retake.py      19 OK
  test_beatdrop_clean_fill.py  11 OK
  test_beatdrop_titles.py      17 OK
  test_reel_content_fixes.py   17 OK
```

Open:

- The 2D kill sparks (no Blender) are about three times brighter in the flash-window measure than Blender's (window
  swing 0.006-0.009 against 0.002) and sit over the crosshair; on a real reel they may hide the kill's first frames
  more than the Blender look does. A look question, not timing; UNVERIFIED on real footage.
- The outro replay of the drop kill (`replay`) does not check posted footage; it reuses footage on purpose, but its
  window around the kill may reach into a posted span. Not changed here.

## Replay on real runs (read-only, numbers only)

`python -I out/reelfix/replay.py <run>` on the install's runs of 2026-12-09 (16:20 and 01:11): the old hit rows with
the mode gate applied, matches segmented again, won reels and montage groups rebuilt, and the BeatDrop kill check.

| | run 16:20 (991 s, 151 hit rows) | run 01:11 (3865 s, 404 hit rows) |
|---|---|---|
| M3 medal signals | 10, of which 8 on BR frames (now `wrong_mode`) | 10, of which 8 on BR frames |
| "Nuclear" medal signals | 10, 8 on BR frames | 10, 8 on BR frames |
| all signals on a wrong-mode frame | 9 | 9 |
| matches | 2 (BR, MP) | 5 (all BR) |
| BR HUD kill rises | 4 (match 1) | 6, 11, 0, 2, 0 |
| won reels | 0 (no win) | 1: match 1, 6 kills, 7 pieces, 31.0 s, end-screen outro 4.0 s |
| montage groups with no feed or HUD kill | 0 of 5 | 0 of 12 |
| BeatDrop verified own kills | 4 (best streak 1): made | 19 (best streak 2): made |

The 2 remaining "Nuclear" signals per run are on frames classified MP; the whole-box rule decides them on the next
detector pass. Run 01:11 match 3 reads a final own-kills value of 80 with no counter rise (an OCR misread of the
end-screen value); it adds no kill time.

## Risks

- A frame classified in the wrong mode now mutes that frame's detectors (before, they signalled anyway).
- The first H1 reading of a match is the counter's baseline: kills before it get no time.
- `game_pack.load_pack` now includes `live-events.json`, so the detector-pass checkpoint key changes and old runs are
  detected again on their next pass.
- A won rule with only 1 own kill (for example a Search and Destroy win) now gives no won reel.
- The crop removes the edges of the top HUD and the lowest kill-feed line in the BeatDrop H cut.
- Own-kill BeatDrop pacing and the crop look are UNVERIFIED on a real render.
