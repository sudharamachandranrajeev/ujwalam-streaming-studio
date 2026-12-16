# Task progress tells the truth (D532), 2026-12-14

Result: PASS for the automated tests listed below; awaiting a real BeatDrop run and a look at the card in the
studio (see "Not checked").

## What was wrong

A BeatDrop task card for one recording ("alpha-recording") showed, after more than an hour and a half:

- state "Running", stage "Making the BeatDrop montage", "0 of 1 seconds (0%)";
- "Elapsed 1:34:10", "Estimating time left...", "Last progress 21 s ago".

Its log had one real progress line ("montage 0 of 1"), two heartbeats and 30 pace lines that switched between
"held for a full-screen app" and "fast", with no times. File times in its run folder showed 35 min to the plan,
38 min of footage flash scans, then 3D title frames at about 2.2 s a frame. A normal whole montage takes 245-522 s.

Windows said "busy" (any full-screen window) the whole time, because a video player showed a TV episode full screen
on the main screen. No game was running. Every clip child was held for that.

## What changed

| Cause | Where | Fix |
|---|---|---|
| A made-up "0 of 1" start line, shown as "seconds" | `services/clip/clipper.py`, `services/studio-ui/record-clips.mjs` (`stageWords`, `parseProgress`) | Start lines say "not known yet"; the BeatDrop stage has no default unit |
| No progress for most of the montage | `services/clip/beatdrop.py` (`_make_locked`, probes, flash scans) | 10 named steps with details ("Planning the cuts: brightness check 37") |
| The 3D title frames were not counted | `services/clip/beatdrop_title3d.py` (`render_line`), `clip_common.run_tool(on_poll=...)` | "3D title frame k of n" from the frames Blender has written |
| A hold showed "Running"; held and queue time counted as work | `record-clips.mjs`, `services/studio-ui/tasks.mjs`, `app/studio/qml/TaskCenter.qml` | A work clock; the hold is the card's state |
| Held time was not shown | `record-clips.mjs` (`heldNoteOf`), `app/studio/qml/TaskView.qml` | "Held N min while ..." on the card and in the finished note |
| Time left always "Estimating" | `tasks.mjs` (`createTiming`) | A per-stage rate on the work clock; the stage's usual time from earlier runs |
| Heartbeats moved "Last progress" | `clip_common.heartbeat_line`, `record-clips.mjs` | Heartbeats are marked and are not progress |
| No times in the log | `clip_common.pace_line`, `clip_common.Steps.go` | Pace lines carry `at`; each finished step logs how long it took |
| A video player held clip work | `clip_common.read_user_signals`, `speed_stages.choose_stage`, `data/clip/fullscreen-apps.json`, `data/clip/speed-stages.json` | Games only (user decision): a player or browser changes nothing; a game sets Gentle and is named |

## Checks run

All runs one file at a time at low priority, with `PYTHONUTF8=1` and `UJWALAM_HEADLESS=1`. Python tests run with the
shared project venv (no pytest in it, so each file runs through its own `unittest.main`):

```
nice -n 10 C:/AI/Claude/Ujwalam/.venv-gpu/Scripts/python.exe -I tests/py/<file>.py
nice -n 10 node --test --test-concurrency=1 tests/<file>.test.mjs
```

| Test file | Before the change | After the change |
|---|---|---|
| `tests/py/test_render_watch.py` | 21 tests OK | 28 tests OK |
| `tests/py/test_speed_stages.py` | 30 tests OK | 33 tests OK |
| `tests/py/test_job_pacing.py` | 10 tests OK | 12 tests: 1 failure in the first run, then OK in two more runs (see below) |
| `tests/py/test_job_options.py` | 11 tests OK | 11 tests OK |
| `tests/py/test_task_resume.py` | 16 tests OK | 16 tests OK |
| `tests/py/test_countdown.py` | 37 tests OK | 37 tests OK |
| `tests/py/test_beatdrop_title3d.py` | 16 tests OK (2 skipped) | 16 tests OK (2 skipped) |
| `tests/py/test_reel_name3d.py` | 34 tests OK (1 skipped) | 34 tests OK (1 skipped) |
| `tests/py/test_beatdrop.py` | 69 tests, 15 failures (1 skipped) | 69 tests, the same 15 failures (1 skipped) |
| `tests/studio-tasks.test.mjs` | 12 pass | 14 pass |
| `tests/record-clips.test.mjs` | 59 pass | 62 pass |
| `tests/task-manager-jobs.test.mjs` | 40 pass | 41 pass |
| `tests/speed-stages.test.mjs` | 5 pass | 5 pass |
| `tests/studio-qml-tasks.test.mjs` | 0 tests (the studio shell is not built here) | 0 tests |
| `tests/studio-qml-task-window.test.mjs` | 0 tests (the studio shell is not built here) | 0 tests |

- `test_beatdrop.py`: the same 15 `RenderedMontageTests` fail before and after the change with
  `AssertionError: 1 != 0 : footage ledger backfill: 0 render file(s), 0 output(s) added`. This is not from this
  change.
- `test_job_pacing.py`: `test_held_child_is_not_stalled_and_finishes_when_hold_ends` failed once (`-2 != 0`, the
  1 s stall limit hit) while the studio was rendering on the same PC. It passed in the two runs right after. The
  cause of the one failure is UNVERIFIED (most likely a slow child start under load).

New tests, one for each cause:

- `tests/record-clips.test.mjs`: a count not known yet is never "0 of 1"; the work clock (holds, sleep, runs, held
  time per kind); a held job's state, Elapsed, Last progress, held time on the card and in the finished note, stage
  times.
- `tests/studio-tasks.test.mjs`: the time left on the work clock and from the usual stage time; no stall while held.
- `tests/task-manager-jobs.test.mjs`: a BeatDrop card counts its named steps, then the seconds of the render.
- `tests/py/test_render_watch.py`: heartbeats are marked; named steps; each finished step logs how long it took; the
  3D title frames are counted; `run_tool(on_poll=...)` is asked while the child runs and an error in it never stops
  the child; no "0 of 1" start line is left.
- `tests/py/test_speed_stages.py`: games only (a player changes nothing, a game sets Gentle, an unknown program is the
  careful side, `holdOn` may still list busy); the app lists; one GPU sample per program.
- `tests/py/test_job_pacing.py`: the game is named and a player changes nothing; pace lines carry their time and the
  game.

Read-only probe on the studio PC (Windows "GPU Engine" counters, one 1 s sample each): the studio window 2.5 %, the
desktop compositor 0.4 % of the GPU's 3D engines. At that moment no window was full screen (Windows said "accepts
notifications"), so the window finder found none.

## Not checked (UNVERIFIED)

- The QML card was not seen in a running studio (the studio shell is not built in this worktree).
- No real BeatDrop was run with the new lines.
- The program names in `data/clip/fullscreen-apps.json` were not seen running on this PC.
- The 15 % GPU 3D line was not measured against a real game or a playing video player.
- The full-screen window finder was not seen finding a full-screen window (none was full screen during the probe).
- Why the hold switched on and off during the run: the old lines had no times. A new child never starts at "fast"
  while Windows says busy, so the switching came from the signal itself.
