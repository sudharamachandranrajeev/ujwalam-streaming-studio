# 2026-12-06 — Clip job safety: never stuck, recovers by itself (D502)

Branch `worktree-agent-aefd215806561e9aa`. Decision: D502 in `docs/plan/2026-10-29-v1-decisions.md`.
Rules kept: no full CI and no GPU tests (the user's installed studio was running); targeted `node --test`, Python
`unittest` and lint only; fixtures only, never the user's recordings or running job.

Status: **done** (Part 1 safety measures + Part 2 universal speed control, Video quality setting, "Do this next", shared
QML `SpeedControl.qml`, and calm C++ task card wording).

## Issues found, cause, fix, test

| # | Issue | Cause | Fix | Test |
|---|---|---|---|---|
| 1 | Fast / Very fast / Full jobs stopped at once with `invalid choice: 8` | the studio sent a `--threads` value the clipper's argparse refused; nothing checked the two sides together | 20e6d09e (earlier); contract test 1156d649 | `tests/clip-argv-contract.test.mjs` (every job type x speed stage x quality parsed by the real parser) |
| 2 | A function rebinding a module import alias (`import datetime` inside a function of a file that imports the `datetime` class) | no lint rule | `tools/py-shadow-check.py` in `npm run lint` (7e470368) | `tests/py/test_py_shadow_check.py`, `tests/lint.test.mjs` |
| 3 | The live montage test was red: "montage W01: not made: shares 100 % of its footage with another video" | the fixture was one 12 s recording the short used whole, so the D466 footage rule (correctly) refused the reel; the summary also counted planned reels as made | 40 s recording, separate 12 s save; summary counts videos made per kind and the ones the footage rule refused | `tests/py/test_clip_live_montage.py` (red then green, below) |
| 4 | An argparse error showed "Something went wrong; see the log" | the exit handler had one generic note | `failureNote`: exit 2 = "The clip maker could not read this job's settings. This is a bug in Ujwalam; the details are in the log."; other failures name the last error line | `tests/record-clips.test.mjs` "failureNote" |
| 5 | The same failure could repeat every start (resume, carry-over) | no memory of how a job failed | fingerprint (exit code + last error line + clip maker version) in `clips/failures.json`; an automatic restart is not run only after the same deterministic failure twice (review 5, below); "Make clips again" and a new version run it | `tests/record-clips.test.mjs` "failure fingerprint" |
| 6 | Unfinished jobs waited for a click after a restart | `DEFAULT_NEXT_START` was `notify` | default `run`; `notify` only when the user chose it for that job (`nextStartChosen`); the live hold stays | `tests/record-clips.test.mjs` restart tests, `tests/task-manager-jobs.test.mjs` next-start |
| 7 | A game pack check task was made that could never pass (no labelled streams) | queued after every job without its precondition | `packCheckWanted`: at least 3 streams with confirmed review answers and labels changed since the last check (`clips/pack-check.json`); else one log line, no task; a carried-over impossible check is dropped | `tests/record-clips.test.mjs` "pack check" (none / logged once / carried-over dropped / same labels not requeued) |
| 8 | Log said "making clips from" for every job | one fixed verb | `jobAction(job)`: "making the long highlights video from", "making the BeatDrop montage from", ... | `tests/record-clips.test.mjs` "jobAction" |
| 9 | A task row stayed "running" after its process was gone (crash, kill, closed studio) | rows had no owner | rows carry `owner {pid, startMs}` (the process start); `reconcileTask` ends a running or waiting row whose owner process is gone or whose pid now belongs to a later process (review 4: row age alone never ends a row); the launcher rewrites last-session rows no queue holds | `tests/task-manager-jobs.test.mjs` "stale" (unit + list() + launcher orphan) |
| 10 | Steps with no progress: the moment finder, the BeatDrop montage, one kill-montage reel, each long-video part, publish ("how much is left is not known") | no progress lines in those steps | moment finder: frames then seconds of sound (`moments.Progress`, every 10 s or 2 %); reels, BeatDrop and long parts: seconds made from ffmpeg `-progress` (`clip_common.run_tool(progress=...)`); long: parts of all (was total 0); publish: files of all. Before the first line: "<step> (getting ready)" | `tests/py/test_moments.py` (2 new), `tests/py/test_render_watch.py` `FfmpegProgressTests` (a real 5 s lavfi encode reports seconds up to 5), `tests/record-clips.test.mjs` "in-reel seconds", stage words |
| 11 | The CPU-encoder retry and the repeated-frames fallback were silent | only an stderr line in the log | `clip_common.warn_line` -> `ujwalam-warn {code, reason}`; the task shows "Made with the slower backup method: <reason>" while running and on the finished row | `tests/py/test_render_watch.py` "never silent", `tests/record-clips.test.mjs` "backup method" |
| 12 | A truly stuck step (e.g. a hung GPU encoder) sat for hours | the stall warning only showed text | watchdog (below) | `tests/record-clips.test.mjs` "D502 watchdog" (2 tests) |

## Stall watchdog

`data/studio/tasks.json` `watchdog { floorMs 600000, gapFactor 3, maxGapMs 7200000 }`. On each status tick the clip
queue checks the running job: a measured step silent for `max(floorMs, gapFactor x slowest gap)` is ended. The slowest
gap between two progress lines of one step is kept per `<job type>:<step>` in `<dataDir>/clips/progress-gaps.json`.
Holds (live, Paused, full-screen game, presentation, battery), a pause or stop in flight and unmeasured steps are
never stalls. First stall: the job runs again on the safe path: the same argv (so the resume keys still match the finished rows),
plus `UJWALAM_SAFE_PATH=1`, so `frame_reader` skips the GPU decoder and `_render_job` uses the CPU encoder at once
(review 1); the task
shows "Recovered: No progress for N min while <step>; started again the safe way ...". Second stall: the job ends,
"Stopped: no progress for N min while <step>, also on the safe path. Finished clips are kept.", and its fingerprint is
recorded. Files are never removed by the watchdog.

## Review fixes (independent review, verdict "merge with fixes")

Each fix has a test that fails on the commit before the review fixes (64e7bdea) and passes now. Red runs: the new test
files were copied into a temporary detached worktree at 64e7bdea (since removed). Where a test file could not load
there (missing exports), the missing names were stubbed in that scratch copy only, so each test failed on its own
assertion.

| # | Review item | Fix | Commit | Test (red at 64e7bdea, green now) |
|---|---|---|---|---|
| 1 | HIGH: the safe-path retry rewrote `--encoder`/`--threads`; the resume keys name the encoder, so the retry re-rendered everything and re-ran the moment finder | argv unchanged; `UJWALAM_SAFE_PATH=1` alone switches to the processor; `cmd_detect` keeps a finished detector pass of the same key (`passKey` in `detector-pass.json`, hits file present, no checkpoint) | 28fa6e30 | `clip-argv-contract` "review 12" (argv equal with `safePath`), `test_render_watch` `DetectKeptTests` |
| 2 | HIGH: laptop sleep counted as silence | a jump of more than 30 s between status ticks restarts the silence count, skips the gap across it, resets a pending pause clock; per-run gaps merged into `progress-gaps.json`, newest 10 runs per key | 28fa6e30 | `record-clips` "review 2" (fake clock jump; decay) |
| 3 | MED: steps silent for over 10 min (smooth slow motion spans, music, loudness pre-pass, teaching notes) | `run_tool` heartbeat: every 60 s repeats the step's last progress line with what runs and the minutes so far ("Smoothing slow motion: span 2 of 3, 4 min so far"); only while the child is alive, not suspended, and its processor time rose (job accounting on Windows, `/proc` elsewhere); the first look only sets the base; `with doing(...)` names the work | db5ab474 | `test_render_watch` `HeartbeatTests` (busy child beats, idle child never beats, nothing before any progress) |
| 4 | MED: rows ended "closed or crashed" when the host did not answer for 2 min | row age rule removed; stale = owner pid gone, or the pid is this process started at another time (`SELF_OWNER` from `performance.timeOrigin`). The launcher timer the review suggested is not needed once age is not a rule | 60c37f68 | `task-manager-jobs` "review 4" (host silent 5 min, row keeps Stop) and the updated stale unit test |
| 5 | MED: fingerprints | blocks only a deterministic failure (argparse, a Python exception other than `ClipError`) seen twice the same way (exit code, error line, version); transient ones (heavy-job lock busy, disk full, out of memory, CUDA/NVENC/driver reset) never block; a user start clears the record; `userStarted` kept in status.json; a job with 3 starts and no finish waits for Resume with "Held: it started 3 times and Ujwalam closed or crashed each time before it finished. Press Resume to try again."; a clean close is not counted | 9650b3e2 | `record-clips` "failure fingerprint" (A: a restart after a user retry runs), "review 5 B" (transient), "started 3 times" |
| 6 | MED: no stall while a pause was pending | a pause that meets no safe point within the stall limit ends the job and parks it as paused | 28fa6e30 | `task-manager-jobs` "review 6" |
| 7 | LOW: stall mark kept; exit 0 after a stall kill | `stallKill` deleted on every exit; exit 0 counts as done | 28fa6e30 | `record-clips` "review 7" |
| 8 | LOW: BeatDrop render step inherited the safe path | `safePath`, `recovered`, `stallKill` stripped when chaining | 28fa6e30 | `task-manager-jobs` "review 8" |
| 9 | LOW/MED: publish copy not atomic, list written at the end | copy to `<name>.part` then `os.replace` (hard links are atomic already); `published.json` written after each file; a retry reuses the name of an unlisted file with the same bytes (size and first/last MiB) | 4d11a13c | `test_clip_output_layout` `PublishCutShortTests` |
| 10 | LOW: migration turned a saved `ask` into `run` | a saved `ask` is kept; only the old default `notify` (or unknown) becomes `run` | 9650b3e2 | `record-clips` "review 10" |
| 11 | LOW: `ujw-progress-*` temp files left by killed runs | made in the job's work folder when there is one; `sweep_progress_files` removes ones older than 1 h from the temp folder at clipper start; no file left when the child cannot start | 5e86a32c | `test_render_watch` `ProgressFileTests` |
| 12 | LOW: argv contract without the safe path | `safePath: true` variants for every job type; argv must be equal | 28fa6e30 | `clip-argv-contract` "review 12" |

Red results at 64e7bdea: `record-clips` 7 fail (watchdog, review 2, review 7, fingerprint, 5 B, 3 starts, review 10);
`task-manager-jobs` + `clip-argv-contract` 5 fail (review 12, stale unit, review 6, review 8, review 4);
`test_render_watch` 6 fail/error (`DetectKeptTests`, 3 `HeartbeatTests`, 2 `ProgressFileTests`). For 9:
`PublishCutShortTests` failed on the commit before 4d11a13c (1 failure, 1 error).

Skipped: keeping the laptop awake during a clip job (review 2, "if cheap via the existing host path"). No existing
`SetThreadExecutionState` path was found in the repo (host or services), so it was not added; the sleep fix makes sleep
harmless to the watchdog instead.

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
| `node --test tests/record-clips.test.mjs tests/task-manager-jobs.test.mjs tests/clips-again.test.mjs tests/clip-argv-contract.test.mjs` | 107 pass, 0 fail (after the review fixes) |
| `node tools/lint.mjs` | 0 findings (one `user-path` hit in a new test fixture fixed, not allowed) |
| `test_clip_live_montage.py` | Ran 6 tests in 1597.9 s, OK |
| `test_render_watch.py` (incl. the real lavfi ffmpeg progress encode) | Ran 21, OK |
| `test_moments.py` | Ran 15, OK |
| `test_long_theme.py` | Ran 6, OK (its fake `_render_job` now takes the new `progress` keyword) |
| `test_clip_reel_style.py` | Ran 6, OK (same fake change) |
| `test_long_video.py` | Ran 24, OK |
| `test_task_resume.py` | Ran 16, OK |
| `test_beatdrop_publish.py` | Ran 8, OK |
| `test_clip_frame_reader.py` | Ran 40, OK |
| `test_clip_output_layout.py` | Ran 28, OK |
| `test_clip_slowmo_smooth.py`, `test_music_gen.py`, `test_long_teaching.py`, `test_clip_loudness.py`, `test_countdown.py`, `test_montage_music.py` | Ran 20 / 22 (1 skipped) / 36 / 12 / 37 / 18, all OK |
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

## Part 2 — Universal speed control, Video quality, "Do this next" and calm task card wording (2026-12-06)

- **Universal speed (`clips.speed`)**: `data/clip/speed-stages.json` simplified to 4 user-pickable levels — `paused`
  ("Paused", 0%), `gentle` ("Gentle", 25%, `defaultGamingStage`), `balanced` ("Balanced", 50%, `defaultStage`), `fast`
  ("Fast", 75%) — plus away-only `full` ("Full", 100%, `awayOnly: ["full"]`).
- **Backward-compatible migration**: older saved stage ids (`very-quiet`/`quiet`/`light` -> `gentle`, `steady` ->
  `balanced`, `very-fast` -> `fast`, legacy `goEasy: false` -> `fast`) and older `clips.taskQuality` (`fast` ->
  `standard`, `balanced` -> `high`, `best` -> `best`) migrate cleanly on read in both `services/studio-ui/user-settings.mjs`
  and `services/clip/speed_stages.py`.
- **Live updates on running jobs**: `PaceGate` in `services/clip/clip_common.py` re-reads `clips.speed` from
  `settings.json` (`speed_stages.read_speed_live`) on every step, so changing speed in Settings > Clips or the task
  panel/manager applies immediately to running jobs without restarting them (and never lifts a hold or full-screen game
  slow-down). `POST /ui/api/settings` accepts `speedOnly` patches quietly even while live.
- **Video quality (`clips.quality`)**: moved to Settings > Clips only (`Standard`, `High` default, `Best`) and passed to
  `clip_render.py` via `UJWALAM_JOB_OPTIONS`. Removed per-task quality buttons, `gamingSpeed`, `taskPriority`,
  `taskQuality`, and the `"NEW TASKS START WITH"` card from `SettingsClips.qml` / `SettingsDialog.qml`.
- **"Do this next" (`op: 'front'`)**: replaced per-task Priority selectors on waiting clip tasks with a single
  `"Do this next"` button that moves a waiting job to the front of the queue behind any running job without interrupting
  it or lifting above the stream.
- **Shared QML control**: `app/studio/qml/SpeedControl.qml` (registered in `app/studio/CMakeLists.txt`, replacing
  `TaskPace.qml`) is used in `SettingsClips.qml`, `TaskCenter.qml` and `TaskView.qml`. `CreationPage.qml` tooltip and
  `data/help/topics.json` (`processing-speed`) updated to match.
- **C++ task card wording (`app/studio/src/taskbar.cpp`, `app/studio/src/taskbar.h`, `app/studio/qml/TaskCenter.qml`)**:
  replaced `"Time left unknown"`, `"Working; how much is left is not known for this step"`, and `"may be stuck"` with
  calm wording (`"Working on this step"`, `"Checking progress..."`, `"Taking longer than usual (<t>) — Ujwalam will
  recover it if stuck"`, and `"taking longer than usual"` on the task chip and notification).

### Part 2 commands and results

| Command | Result |
|---|---|
| `npm run lint` | 0 findings |
| `npm run build:studio` | Built `out/studio/build/ujwalam-studio.exe` cleanly (Qt 6.8.3 / MSVC) |
| `python -I -m unittest discover -s tests/py -t tests/py -p "test_speed_stages.py"` | Ran 30 tests, OK |
| `python -I -m unittest discover -s tests/py -t tests/py -p "test_job_pacing.py"` | Ran 10 tests, OK |
| `python -I -m unittest discover -s tests/py -t tests/py -p "test_job_options.py"` | Ran 11 tests, OK |
| `node --test tests/speed-stages.test.mjs tests/task-priority-quality.test.mjs tests/clip-argv-contract.test.mjs tests/record-clips.test.mjs tests/task-manager-jobs.test.mjs tests/package-alpha.test.mjs` | 130 pass, 0 fail (1 skipped: E2E full build) |
| `UJWALAM_HEADLESS=1 node --test tests/studio-qml-settings.test.mjs tests/studio-qml-tasks.test.mjs tests/studio-qml-creation-menu.test.mjs tests/studio-qml-workspaces.test.mjs` | All D502 Part 2 tests (`studio-qml-tasks`, `studio-qml-creation-menu`, `studio-qml-workspaces`, and `Settings > Clips` speed/quality) pass; 1 unrelated pre-existing failure in `Settings > Mission (D495)` (`21 !== 19`) |

## Remaining notes

- UNVERIFIED on a real run: the watchdog limits (10 min floor, 3x gap) and the safe-path retry on a real stalled GPU
  job; the time-left estimate on the long video, whose lines alternate between parts and seconds of a part.
- Known minor: when `run_tool`'s memory retry runs an ffmpeg command again, its argv already holds the removed
  `-progress` file path; ffmpeg recreates it, but that retry's progress is not read.
