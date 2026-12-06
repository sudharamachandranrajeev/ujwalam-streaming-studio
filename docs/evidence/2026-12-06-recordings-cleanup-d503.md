# 2026-12-06 — Processed recordings and replay saves really go; kept ones say why (D503)

Branch `d503-recordings-cleanup` (from 8b37ec4e). Decision: D503 in `docs/plan/2026-10-29-v1-decisions.md`.
Rules kept: no full CI and no GPU tests (the user's studio may be open; `node tools/live-check.mjs` said "off air"
before every commit); targeted `node --test`, Python `unittest`, `npm run lint` and the commit hook's quick CI only;
temp fixtures only. The user's recordings, clips and install data were read (job records, logs, long.json) and never
changed.

Status: **done** in code and tests. **Not checked on the real data**: the effect on the user's folders (see
"UNVERIFIED").

## What was found (read-only, from the real job records and logs)

`cleanupPlan` over the real `jobs.jsonl` (scratch helper outside the repo, reads only):

| Sessions | Verdict | Cause |
|---|---|---|
| 3 (2026-11-24, 2026-11-29, 2026-12-05) | long-video-not-made | 11-24: the final encode came out yuv444p (fixed 039da719, test `tests/py/test_clip_montage.py` `test_render_argv_last_video_step_is_yuv420p`). 11-29: PermissionError removing `attempt-*/soundtrack.wav` (a4c3fba4, then the soundtrack was removed by D476). 12-05: no long.json; the step log line was `clipper long: error: argument --threads: invalid choice: '8' (choose from '1', '2', '3', '4')` (fixed by speed_stages.MAX_THREADS). Nothing ever tried them again. |
| 1 (2026-11-22) | long-video-not-made | its long.json is "made"; likely the sandbox could not read the recording's identity (UNVERIFIED) |
| 3 (2026-11-30, two on 2026-12-05/06) | job-failed | failed review or full jobs (exit 1 and 2). A later finished full job did not clear a failed review. |

(d) The shared `run-<session>.log` was appended, not overwritten, so the long error was still there; the real fault
was that the failure note and fingerprint read the last 16 KB of a file several steps wrote, so one step could report
another step's error.

(e) `<recordings>\replay\replay-{H|V}-<stamp>.mkv` is written by the host's `replay.save`, called by the live
clipper (`services/clip/live_worker.py` `_save`), which names each file in `<data>/live-clips/<session>/saves.jsonl`
with the row time `at`. Only a review job deletes the saves it used (`--drop-used-saves`, after a clean run; a file in
use is silently kept). A full job (D494 deferred stream, "after" mode) never deletes them, and Settings > Storage kept
every file any `saves.jsonl` names, for ever ("a live clip still needs it"). So the folder only grew. The real folder
was not visible to this session (UNVERIFIED how much of the 20.7 GB each case holds).

## Changes, with tests (red first, then green)

| # | Change | Test |
|---|---|---|
| 1 | One log per step `run-<session>-<step>.log`, a start header, rotation at 8 MB, failure note reads after the last header; argparse `clipper long: error:` is an error line | `tests/record-clips.test.mjs` "D503: one log per step", "runLogName and logSince", "rotated to .log.1"; `tests/task-manager-jobs.test.mjs` log name |
| 2 | Long video retry: idle, off air, lowest priority, 2 tries per clip maker version, then "Tried 2 times by itself" + Make long video again | `tests/record-clips.test.mjs` "D503: a long video not made is tried again by itself"; `tests/clips-again.test.mjs` "D503: a long video can be made again" |
| 3 | Kept reasons: plain words for every reason, one log line per change, a line per kept file on Settings > Storage, V files with their own verdict | `tests/recording-cleanup.test.mjs` "D503: one log line per kept recording"; `tests/storage-optimiser.test.mjs` "D503 kept reasons" |
| 4 | A later finished full job supersedes a failed review (not the reverse) | `tests/recording-cleanup.test.mjs` "D503: a later finished whole-recording clip job supersedes" |
| 5 | Replay saves used by a finished clip job of their recording go; unproven, labelled or pending ones stay and say so; limits in `data/studio/storage.json` | `tests/storage-optimiser.test.mjs` "D503 replays", and the updated "replays: only the host-named" test |
| 6 | Regression guards for the long-video causes | `tests/py/test_long_theme.py` `LongRetryCauses` (threads 1-16 accepted by `clipper long`; no `soundtrack.wav` in the long job). These fixes predate this branch, so these two were green at once (no red run). |

## Review fixes (independent review, 2026-12-06)

| # | Finding | Fix | Test |
|---|---|---|---|
| R1 HIGH | A save of an unclipped recording B could go when its time fell inside the 120 s slack of a clipped recording A (the pending, keep and job checks looked at A) | `recordingSpans` builds a span for every known H recording (recordings folder: name stamp, or the file's creation if earlier, to last write; every jobs.jsonl session; the pending marker, open-ended). A save goes only when exactly one span covers its time and that span is clipped, not pending and not kept; slack after the end only. `stampStartMs` starts a name in the autumn repeated hour at its earlier reading, so that span is wide and overlaps resolve to "kept" | `tests/storage-optimiser.test.mjs` "D503 review 1" (A clipped; B starts 1 min after A ends, unclipped; C unclipped, ends just before A; then B clipped and on the Keep list: the overlap save still stays); `tests/recording-cleanup.test.mjs` "D503 review 1: a name stamp in the autumn repeated hour" (fake zone) |
| R2 MED | The retry count was cleared on any `long.json` that longNotMade calls fine (`off`, or a made file of another recording identity) | Cleared only when `longVideoDone(dataDir, name, h).done` | `tests/record-clips.test.mjs` "D503 review 2/3/5" (`off`, then an identity mismatch: count 1, 2, then no third try); the first retry test now writes a real identity |
| R3 LOW | An automatic retry could post the long video | `postChain.afterRun` skipped for `autoRetry` jobs | same test (nothing posted) |
| R4 LOW | The rotated `run-*.log.1` was not a log for Storage or import | Regex `/^run-.+\.log(\.1)?$/i`; `core/clips/run-*.log.1` in `data/install/import-groups.json` | `tests/studio-storage.test.mjs` (a `.log.1` counted and cleared), `tests/import-groups.test.mjs` |
| R5 NIT | The sweep could start while a "make clips?" question waited | `asks.length` in the sweep guard | same record-clips test |

Each was red first, then green. Commits: b2c05d19 (R1), cafb4f29 (R2, R3, R5), 1c20fcff (R4).

## Commands and results (2026-12-06)

- `node --test` over every test file that imports record-clips, tasks, clips-again, recording-cleanup or storage:
  508 pass, 2 fail. Both failures predate this branch and are in code it does not touch: `tests/beatdrop-review.test.mjs`
  "beatdrop job argv" (expects `jobStages({type:'beatdrop'})` = montage; the base commit's jobStages already returns
  moments) and `tests/package-alpha.test.mjs` "repo file set" (`services/overlay-server/sitrep.mjs` reads a file the
  package leaves out).
- `python -m unittest tests.py.test_long_theme tests.py.test_clip_montage tests.py.test_no_synth_bed`: 51 tests, OK.
- `npm run lint`: 0 findings.
- Commit hook quick CI: 9/9 passed on every commit.
- After the review fixes: the targeted files (import-groups, studio-storage, storage-optimiser, recording-cleanup,
  install-root, record-clips, clips-again, tasks, task-manager-jobs): 214 pass, 0 fail. `npm run lint`: 0 findings.

## Studio build

TaskCenter.qml, TaskView.qml (button words from `againText`) and SettingsStorage.qml (the per-file kept lines; the row
grows to fit) changed: a studio build is needed for them. The services work without it (the old button says "Make
clips again" and still queues the long video).

## UNVERIFIED

- The effect on the user's real folders: how many recordings and replay saves go at the next idle pass, and the GB
  freed. The real recordings folder was not visible here.
- That the retry makes the three long videos on the real recordings (each cause is fixed and tested; the renders were
  not run here: no GPU work).
- The 2026-11-22 "long-video-not-made" verdict on the real data (probably a sandbox artefact).
- The QML changes were not built or seen (no studio build here).

## Files

Changed: `services/studio-ui/record-clips.mjs`, `services/studio-ui/clips-again.mjs`, `services/studio-ui/tasks.mjs`,
`services/studio-ui/recording-cleanup.mjs`, `services/studio-ui/storage.mjs`, `data/studio/storage.json`,
`app/studio/qml/TaskCenter.qml`, `app/studio/qml/TaskView.qml`, `app/studio/qml/SettingsStorage.qml`,
`tests/record-clips.test.mjs`, `tests/clips-again.test.mjs`, `tests/task-manager-jobs.test.mjs`,
`tests/recording-cleanup.test.mjs`, `tests/storage-optimiser.test.mjs`, `tests/py/test_long_theme.py`,
`tests/studio-storage.test.mjs`, `tests/import-groups.test.mjs`, `data/install/import-groups.json`,
`docs/plan/2026-10-29-v1-decisions.md`. Created: this file.
