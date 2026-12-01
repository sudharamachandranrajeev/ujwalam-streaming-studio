# Storage manager (ST1-ST4, D469), 2026-12-01

Plan: `docs/plan/2026-11-30-storage-and-socials-plan.md` "Storage manager". Decision: D469.

## What was built

- `services/studio-ui/storage.mjs`: sizes per kind (background async walk, off air only), plan per kind with
  plain-word reasons, one-click clear per kind, automatic tidy. Routes `GET /ui/api/storage[?fresh=1]` and
  `POST /ui/api/storage/clear` in `services/studio-ui/server.mjs`.
- Automatic tidy hooked into the recording cleanup's off-air slot (`record-clips.mjs` `tidy`, wired in `launch.mjs`):
  after each clip job and at start-up, not on the 15-minute idle check. Flag `storage-auto-tidy` ON by default.
- Limits as data: `data/studio/storage.json` (added to `tools/package/manifest.mjs`).
- Studio: `app/studio/qml/SettingsStorage.qml` (Settings > Storage, CLIPS group), storage line in the scheduling
  manager (`ScheduleCenter.qml` / `ScheduleView.qml`, objectName `schedStorage`).

## Tests

| Command | Result |
|---|---|
| `node --test tests/studio-storage.test.mjs` | 7/7 pass |
| `node --test tests/flags.test.mjs tests/record-clips.test.mjs tests/recording-cleanup.test.mjs tests/studio-ui-flags-feedback.test.mjs tests/package-alpha.test.mjs` | 110 pass, 0 fail, 1 skipped (after D469 was logged) |
| `npm run lint` | 0 findings |
| QML: `tests/studio-qml-settings.test.mjs` (new Storage test), `studio-qml-layout`, `studio-qml-schedule-manager` (headless) | 68/68 pass |

`studio-storage.test.mjs` covers, on a synthetic install + data folder in the temp folder:
- ST1: sizes equal an independent disk walk per kind; plain words, no decision numbers or file names; models shown,
  never clearable.
- ST2: each kind clears only its safe items; queued (upload queue waiting), labelled (Keep for labelling), not-posted,
  recent, not-yet-published, not-yet-on-Instagram items stay; running/current/previous versions stay; live `.jsonl`
  logs stay; a junction that leads out of the runs folder is never followed; log line per clear; task line "Freed X".
- Refusals: live, recording, unknown status, status error, clip job busy; going live between items stops the batch.
- An item changed after the scan is kept.
- ST4: the footage ledger file is byte-identical and keeps its rows after every kind is cleared.
- ST3: flag off = nothing; on = intermediates + old uploaded copies only; old versions only after an update.

## UNVERIFIED

- Not run on the real data folder (read-only for agents); real sizes come from the page on the next start.
- Limits in `data/studio/storage.json` are proposed, not measured.
- A run folder is offered only when every reel of the run in `clips/uploads.json` is posted, superseded or deleted;
  the real data shows many rows with `posted: []` though the posting ledger has them uploaded, so few run folders may
  qualify until that field is filled. Kept on purpose (fail closed).
