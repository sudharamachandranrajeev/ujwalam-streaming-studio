# Clip pipeline reliability: every recording processed or reported within 3 days (D531)

Date: 2026-12-13 (tests run 2026-12-14). Branch `fix/clip-pipeline-reliability`.

User, 2026-12-13: "make sure that this video not made error not happen again at any cause. videos needs to processed
and needs to be made. this indicates a flaw in design and needs to fixed asap for clip processing techniques", and
"job needs to completed as well. if clips are not processed report to user stating the exact clear reason and what
and which file is kept and why and the amount of storage cost on the disk as well".

Recording names use the placeholder prefix `alpha-`. Paths: `<data>` is the install data folder, `<old recordings
folder>` the recordings folder. No channel names, IGN or viewer names appear here. The evidence was read only; no clip
job ran on real footage.

## 1. Root causes

Sources (read only): `<data>/core/clips/run-*.log`, `<data>/core/clips/jobs.jsonl`, `<data>/core/clips/failures.json`,
`<data>/core/logs/host-*.log`, `<data>/core/studio-exits.jsonl`, and the file times in `<old recordings folder>`.

| # | Failure class | Log evidence | Why the design let it happen | Fix (D531) | Test |
|---|---|---|---|---|---|
| 1 | Long video thrown away for its picture format | `run-alpha-20261124-202332.log:1052`: `pixel format yuv444p (want yuv420p)` after a full render | The posting check failed the finished file, and nothing converted it. The render was lost and the recording waited for a click. | When the check fails **only** on the pixel format, the file is converted to 4:2:0 once (the clip maker's CPU encoder, a work file named by process id and a random part, swapped in only when it ends well), then checked again (`long_video.fix_pixel_format`, `clipper.py`). | py `PixelFormatFallback` (2 tests) |
| 2 | A file in use or a time-out treated like a bug | `run-alpha-20261129-121230.log:3232-3233, 3277`: `PermissionError: [WinError 32] ... soundtrack.wav`, `TimeoutExpired` | A killed encoder still held the file. Any Python exception counted as a deterministic bug, so the D502 fingerprint blocked the automatic retry. | `failureClass`: a file in use, a time-out, a busy lock, a full disk, low memory and a GPU reset are **transient**. Only bad arguments and code bugs block automatic starts. Transient failures retry with a growing wait. | node `failure classes`; `record-clips` D502 review 5 B |
| 3 | Heavy job lock busy, so reels "not made" | `run-alpha-20261129-121230.log:299`: `another heavy clip job is running (detector-pass ...)`, then `reelsNotMade: no detector hits`, exit 0 | The live review failed straight away when the lock was busy, then reported "no detector hits". The real cause was lost and the job counted as done. | In a launcher job the detector pass now **waits** up to 30 minutes for the lock (and says so; the wait comes from the job options file, `heavyWaitSec`, so a run by hand or a test still answers at once). If the kills still cannot be read, the reels reason names the cause (`the kills could not be read: ...`). That reason is transient, so the clip retry sweep runs the job again. | py `HeavyLockWait`; node `failure classes` |
| 4 | `--threads 8` refused | `run-alpha-20261205-142056.log:1115`, `run-alpha-20261205-190131.log:1463`, `run-alpha-20261206-132142.log:13`: `argument --threads: invalid choice: '8'` | The studio asked for more threads than the clip maker accepted. argparse stopped the whole job. | `MAX_THREADS` was already raised to 64 (commit 20e6d09e). `--threads` is now **clamped** to 1..64 and never refused. | py `ThreadsArg` |
| 5 | Code bug, fixed but never re-run | `run-*` of 30 Nov and 5-6 Dec: `AttributeError ... row_spans` (fixed earlier, `clipper.py` ~925) | Failed jobs waited in `clips/again/` for a click. After the fix nothing ran them again. | `retryDue`: a new clip-maker version **always** gets one more try, even after the 3 days. | node `retries` |
| 6 | Back-to-back recordings in one 5 s tick | `logs/host-2026-12-09T16-37-59-542Z.log:21153` (stop of 163917) and `:21214` (start of 175110), 4.4 s apart. 27 Nov 212940 to 212947 looks the same (UNVERIFIED). | `finishedRecording` fires only on active-to-stopped. Two ticks both showed "recording", so the first recording never got a job. | `recordingRollover`: a different H file while still recording means the earlier files have finished. They get their job, mapped by their own H and V. | node `back to back recordings` |
| 7 | Studio closed while recording | 8 Dec 170546: `studio-exits.jsonl` exit at 18:21:43 during the recording | The D494 pending marker covered only deferred recordings. A plain recording that ended while Ujwalam was closed was forgotten. | A **recording ledger** (`<data>/clips/recording-ledger.json`) notes every recording while it is written: path, V and file id. At start, any entry not being written now gets its full job, but only if the file id still matches. A gone, replaced or unproven file is never taken by its name. | node `studio closed while recording`, `ledger maps by file identity` |
| 8 | Job cut short, no record | 25 Nov 202128: the log ends 2026-11-27 06:36 with no exit line, so there is no `jobs.jsonl` record | Records are written only at exit, and the old "notify" default held the restarted job. Who killed it is UNVERIFIED. | The ledger and the unclipped sweep still see the recording. Every retry is due by `retryDue` until its deadline. After that the report lists it. | node `retries`, report tests |
| 9 | One open question blocked every retry | `record-clips.mjs` (D503/D530): both sweeps returned when `asks.length > 0` | One unanswered "Make clips?" stopped retries for every other recording. | The sweeps skip only the recording that is being asked about. | `record-clips` D503 review 5 test |
| 10 | Wrong words: "the long video step did not finish" | Launcher logs of 8-9 Dec | "Waiting for its job" and "failed" were told apart nowhere. | `LONG_NOT_YET`: "the long video is not made yet (its job has not run, or it was cut short)". | `recording-cleanup` D503 test |
| 11 | Silent delete after 3 days (D530) | D530 design | A recording that was still not made was deleted after 3 days, and the user was never asked. | Replaced. Past its deadline, a recording is **kept and reported**, never deleted by the cleanup. | `recording-cleanup` D531 tests |

Older history (already handled before D531): montage `TimeoutExpired` (12 Nov), `KeyError 'peakOut'` (14 Nov), NVENC
no-packets (5 Dec; the CPU fallback worked).

## 2. What changed

| File | Change |
|---|---|
| `services/studio-ui/clip-reliability.mjs` (new) | Failure classes, transient reasons, retry backoff (15 min, 1 h, 4 h, 12 h, 24 h) up to the 3-day deadline, step results `<out>/results/<step>.json`, and the recording ledger. |
| `services/studio-ui/recordings-report.mjs` (new) | The report `<data>/clips/recordings-report.json`, the task-bar notice `recordings-overdue`, the health check (`<data>/clips/health.json` and notice `clips-health`), and Delete now (safe-delete steps, refused while live, recording or while a job reads it; logged `deleted-by-you`). |
| `services/studio-ui/record-clips.mjs` | Rollover detection, the ledger (note while written, settle at start), `deterministicFailure` now built on `failureClass`, step results in each exit branch, retry sweeps on `retryDue` without the global `asks` gate (reels not made for a passing cause are retried too), the report and health check after each cleanup pass (and when the cleanup flag is off), and the make request `retry` (Try again). |
| `services/studio-ui/recording-cleanup.mjs` | No delete after 3 days. A soft reason always keeps the recording. The row has `deadlineMs` (end of recording + 3 days) and `overdue`. New notes. Cleanup stamp `<data>/clips/cleanup-last.json`. Dry run shows `report` or `retry`. |
| `services/studio-ui/clips-again.mjs` | Make request `op: 'retry'`. |
| `services/studio-ui/server.mjs` | `GET /ui/api/recordings/report`, `POST /ui/api/recordings/report/retry`, `POST /ui/api/recordings/report/delete`. |
| `app/studio/qml/SettingsStorage.qml` | New card "RECORDINGS KEPT PAST 3 DAYS": a summary (count and GB of files older than 3 days), then one line per recording: file names and sizes, what is not made, why, days kept, what to do, and **Try again** / **Delete now**. |
| `services/clip/clip_common.py` | `HeavyJobLock(wait_s, on_wait, poll_s)`: an optional wait. The default (no wait) is unchanged. `job_options()` also reads `heavyWaitSec` (0 to 2 h; anything else means no wait). |
| `services/clip/clipper.py` | Detector pass waits for the lock; a reels reason keeps the lock cause; the long video gets the 4:2:0 fix and a re-check; `--threads` is clamped. |
| `services/clip/long_video.py` | A copy join the muxer refuses falls back to the encoding join. Adds `only_pixel_format`, `pixel_format_argv` and `fix_pixel_format`. |

What the user sees for a recording that is still not made after 3 days:

- **Settings > Storage > Recordings kept past 3 days.** One line per recording: file names (with GB), "Not made:
  clips, montage, reels, long video", "Why: ...", "kept N days", what to do, and the **Try again** and **Delete now** buttons.
- **Task bar.** "N recording files older than 3 days: X GB kept", naming the first recording and what is missing.
- **`<data>/clips/recordings-report.json`.** The same lines: name, files, notMade, reason, gb, daysKept, deadline,
  action, buttons.
- **Health notice.** Shown if the cleanup has not run in 24 hours (with the reason it was refused), or if a recording
  past its deadline is neither processed nor reported.

## 3. Tests (single files, low priority, `UJWALAM_HEADLESS=1`)

| Command | Result |
|---|---|
| `node --test tests/clip-pipeline-reliability.test.mjs` | 11 pass, 0 fail |
| `node --test tests/recording-cleanup.test.mjs` | 42 pass, 0 fail (D530 3-day delete tests rewritten for D531) |
| `node --test tests/record-clips.test.mjs` | 59 pass, 0 fail (retry wording and backoff updated) |
| `python -m unittest tests/py/test_clip_pipeline_reliability.py` | 4 pass (synthetic lavfi clip, `-threads 1`) |
| `python -m unittest tests/py/test_speed_stages.py` | 30 pass |
| `python -m unittest tests/py/test_moments.py` | 15 pass (heavy lock unchanged by default) |
| `python -m unittest tests/py/test_job_options.py` | 12 pass (one new test: `heavyWaitSec` comes from the launcher only) |
| `python -m unittest tests/py/test_long_video.py` | 36 pass |
| `python -m unittest tests/py/test_long_paths.py` | 16 pass |
| `python -m unittest tests/py/test_clip_detector_pass.py` | 37 pass |
| `python -m unittest tests/py/test_clip_live_review_gate.py` | 7 pass |
| `python -m unittest tests/py/test_clip_live_montage.py` | 6 pass |
| `node --test tests/storage-optimiser.test.mjs` | 21 pass, 0 fail (long video words updated to D531) |
| `node --test tests/task-priority-quality.test.mjs` | 5 pass, 0 fail (job options now carry `heavyWaitSec: 1800`) |
| `node --test tests/studio-ui-server.test.mjs` | 40 pass, 0 fail |
| `node --test tests/clips-again.test.mjs` | 9 pass, 0 fail, 6 skipped (QML compile checks: no Qt path set in this worktree) |
| `qmlcachegen --only-bytecode app/studio/qml/SettingsStorage.qml` (Qt 6.8.3) | exit 0 |
| `node tools/lint.mjs` | 0 findings |

## 4. UNVERIFIED

- No real clip job ran (rule: no real jobs on real footage). The fixes are proven only by the unit tests and the
  synthetic tests above.
- The copy-join fallback in `long_video.py` (muxer refusal, then encoding join) has no test of its own. It was checked
  by reading the code only.
- The 4:2:0 fix was tested on a 1 s synthetic clip only, not on a full-length long video. On a long video it costs one
  more CPU encode.
- The QML card compiles (qmlcachegen) but was not rendered: no studio shell build in this worktree, and no screenshot.
- The three new server routes have no route test of their own and were not called against a running studio. The
  functions behind them (`deleteRecordingNow`, `readRecordingsReport`, the make request `retry`) are tested.
- Who killed the 25 Nov job, and why 27 Nov 212940 never got a job (most likely the same rollover gap as 9 Dec).
- The health check and report in the installed build: nothing is installed until the branch is merged and released.
