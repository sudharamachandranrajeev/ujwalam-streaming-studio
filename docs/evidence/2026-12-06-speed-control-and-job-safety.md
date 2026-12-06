# 2026-12-06 — Clip job safety: never stuck, recovers by itself (D502)

Branch `worktree-agent-aefd215806561e9aa`. Decision: D502 in `docs/plan/2026-10-29-v1-decisions.md`.
Rules kept: no full CI and no GPU tests (the user's installed studio was running); targeted `node --test`, Python
`unittest` and lint only; fixtures only, never the user's recordings or running job.

Status: **done** for the safety measures and the "never stuck" work below. **Not done**: the universal speed control
(Part 2: `clips.speed` four levels, Video quality setting, "Do this next", shared QML control) and the C++ task card
wording. See "Not done".

## Issues found, cause, fix, test

| # | Issue | Cause | Fix | Test |
|---|---|---|---|---|
| 1 | Fast / Very fast / Full jobs stopped at once with `invalid choice: 8` | the studio sent a `--threads` value the clipper's argparse refused; nothing checked the two sides together | 20e6d09e (earlier); contract test 1156d649 | `tests/clip-argv-contract.test.mjs` (every job type x speed stage x quality parsed by the real parser) |
| 2 | A function rebinding a module import alias (`import datetime` inside a function of a file that imports the `datetime` class) | no lint rule | `tools/py-shadow-check.py` in `npm run lint` (7e470368) | `tests/py/test_py_shadow_check.py`, `tests/lint.test.mjs` |
| 3 | The live montage test was red: "montage W01: not made: shares 100 % of its footage with another video" | the fixture was one 12 s recording the short used whole, so the D466 footage rule (correctly) refused the reel; the summary also counted planned reels as made | 40 s recording, separate 12 s save; summary counts videos made per kind and the ones the footage rule refused | `tests/py/test_clip_live_montage.py` (red then green, below) |
| 4 | An argparse error showed "Something went wrong; see the log" | the exit handler had one generic note | `failureNote`: exit 2 = "The clip maker could not read this job's settings. This is a bug in Ujwalam; the details are in the log."; other failures name the last error line | `tests/record-clips.test.mjs` "failureNote" |
| 5 | The same failure could repeat every start (resume, carry-over) | no memory of how a job failed | fingerprint (exit code + last error line + clip maker version) in `clips/failures.json`; an automatic restart with the same fingerprint is not run and says so; "Make clips again" and a new version run it | `tests/record-clips.test.mjs` "failure fingerprint" |
| 6 | Unfinished jobs waited for a click after a restart | `DEFAULT_NEXT_START` was `notify` | default `run`; `notify` only when the user chose it for that job (`nextStartChosen`); the live hold stays | `tests/record-clips.test.mjs` restart tests, `tests/task-manager-jobs.test.mjs` next-start |
| 7 | A game pack check task was made that could never pass (no labelled streams) | queued after every job without its precondition | `packCheckWanted`: at least 3 streams with confirmed review answers and labels changed since the last check (`clips/pack-check.json`); else one log line, no task; a carried-over impossible check is dropped | `tests/record-clips.test.mjs` "pack check" (none / logged once / carried-over dropped / same labels not requeued) |
| 8 | Log said "making clips from" for every job | one fixed verb | `jobAction(job)`: "making the long highlights video from", "making the BeatDrop montage from", ... | `tests/record-clips.test.mjs` "jobAction" |
| 9 | A task row stayed "running" after its process was gone (crash, kill, closed studio) | rows had no owner | rows carry `owner {pid, startMs}`; `reconcileTask` ends a running or waiting row whose owner is gone or silent past 2 min; the launcher rewrites last-session rows no queue holds | `tests/task-manager-jobs.test.mjs` "stale" (unit + list() + launcher orphan) |
| 10 | Steps with no progress: the moment finder, the BeatDrop montage, one kill-montage reel, each long-video part, publish ("how much is left is not known") | no progress lines in those steps | moment finder: frames then seconds of sound (`moments.Progress`, every 10 s or 2 %); reels, BeatDrop and long parts: seconds made from ffmpeg `-progress` (`clip_common.run_tool(progress=...)`); long: parts of all (was total 0); publish: files of all. Before the first line: "<step> (getting ready)" | `tests/py/test_moments.py` (2 new), `tests/py/test_render_watch.py` `FfmpegProgressTests` (a real 5 s lavfi encode reports seconds up to 5), `tests/record-clips.test.mjs` "in-reel seconds", stage words |
| 11 | The CPU-encoder retry and the repeated-frames fallback were silent | only an stderr line in the log | `clip_common.warn_line` -> `ujwalam-warn {code, reason}`; the task shows "Made with the slower backup method: <reason>" while running and on the finished row | `tests/py/test_render_watch.py` "never silent", `tests/record-clips.test.mjs` "backup method" |
| 12 | A truly stuck step (e.g. a hung GPU encoder) sat for hours | the stall warning only showed text | watchdog (below) | `tests/record-clips.test.mjs` "D502 watchdog" (2 tests) |

## Stall watchdog

`data/studio/tasks.json` `watchdog { floorMs 600000, gapFactor 3, maxGapMs 7200000 }`. On each status tick the clip
queue checks the running job: a measured step silent for `max(floorMs, gapFactor x slowest gap)` is ended. The slowest
gap between two progress lines of one step is kept per `<job type>:<step>` in `<dataDir>/clips/progress-gaps.json`.
Holds (live, Paused, full-screen game, presentation, battery), a pause or stop in flight and unmeasured steps are
never stalls. First stall: the job runs again on the safe path (`--encoder libopenh264`, at most 2 threads,
`UJWALAM_SAFE_PATH=1` so `frame_reader` skips the GPU decoder and `_render_job` uses the CPU encoder at once); the task
shows "Recovered: No progress for N min while <step>; started again the safe way ...". Second stall: the job ends,
"Stopped: no progress for N min while <step>, also on the safe path. Finished clips are kept.", and its fingerprint is
recorded. Files are never removed by the watchdog.

## Places a job could sit with no process, progress or reason (item 7)

- Task rows of a process that died (fixed: #9).
- A carried-over job waiting for a click by default (fixed: #6).
- A pack check queued with nothing to check (fixed: #7).
- The same failure re-run on every start (fixed: #5).
- Long steps with no lines (fixed: #10) and a hung child (fixed: watchdog).
- `HeavyJobLock` (one heavy job at a time) is an OS file lock the kernel frees when the process exits: it cannot go
  stale. Checked by reading the code; no change.
- UNVERIFIED gap: auto-chain and posting task rows carry no owner, so the stale rule does not cover them.
- Not audited: the presentation and busy pace holds (they are reported as holds, so a hold that never ends shows as
  held, not stuck).

## Commands and results

All from the worktree root. Python: `.venv\Scripts\python.exe -I -m unittest discover -s tests/py -t tests/py -p <file>`
with `TMP`/`TEMP` under `C:\AI\Claude\_data\Ujwalam\scratch\tmp`.

| Command | Result |
|---|---|
| `node --test tests/record-clips.test.mjs tests/task-manager-jobs.test.mjs tests/clips-again.test.mjs` | 96 pass, 0 fail |
| `node tools/lint.mjs` | 0 findings (one `user-path` hit in a new test fixture fixed, not allowed) |
| `test_clip_live_montage.py` | Ran 6 tests in 1597.9 s, OK |
| `test_render_watch.py` (incl. the real lavfi ffmpeg progress encode) | Ran 14, OK |
| `test_moments.py` | Ran 15, OK |
| `test_long_theme.py` | Ran 6, OK (its fake `_render_job` now takes the new `progress` keyword) |
| `test_clip_reel_style.py` | Ran 6, OK (same fake change) |
| `test_long_video.py` | Ran 24, OK |
| `test_task_resume.py` | Ran 16, OK |
| `test_beatdrop_publish.py` | Ran 8, OK |
| `test_clip_frame_reader.py` | Ran 40, OK |
| `test_clip_output_layout.py` | Ran 18, OK |
| `test_learning_mix.py` | Ran 9, OK |
| `test_py_shadow_check.py` | Ran 5, OK |
| `test_beatdrop.py` | Ran 69: 3 failures, all in `RenderedMontageTests` (beat timing: 43.8 % and 72.1 % within one frame, need 80 %; title still on at the drop). **Pre-existing**: the same 3 fail with the same numbers on the base commit 1156d649 (run in a temporary detached worktree, since removed). Not caused by this change; UNVERIFIED cause (the machine was loaded by the user's open studio). |

## Red then green

- `test_clip_live_montage.py`, old fixture: `montage W01: not made: shares 100 % of its footage with another video
  (limit 50 %)`, `montage: 0 montage video(s), 1 won-match reel video(s), 0 failed`, `FAILED (failures=1)`, 6 tests in
  708 s. New fixture: `Ran 6 tests in 1597.855s`, `OK`.
- `stageWords('publish')` / `stageWords('long')` asserted `measured: false` before; the assertions now pin the measured
  units (`file`, `part`).
- The watchdog, warn-line, pack-check, fingerprint and stale tests are new behaviour: each fails on the base commit
  (the functions or options do not exist there).

## Not done, and why

- **Universal speed control (Part 2)**: `clips.speed` with Paused / Gentle / Balanced / Fast, the migration map, Video
  quality in Settings > Clips, "Do this next", one shared QML control with its explanation line, removing gamingSpeed /
  taskPriority / taskQuality and the "New tasks start with" card. Not started: the "never stuck" scope additions were
  marked top priority and took this round. It needs QML, settings migration and a studio build.
- **C++ task card wording** (`taskbar.cpp`: "Time left unknown", "Working; how much is left is not known", "may be
  stuck"): not changed; it needs a studio build, not run while the user's studio is open. The task rows now carry the
  exact text and units the card shows.
- UNVERIFIED on a real run: the watchdog limits (10 min floor, 3x gap) and the safe-path retry on a real stalled GPU
  job; the time-left estimate on the long video, whose lines alternate between parts and seconds of a part.
- Known minor: when `run_tool`'s memory retry runs an ffmpeg command again, its argv already holds the removed
  `-progress` file path; ffmpeg recreates it, but that retry's progress is not read.
