# Footage ledger backfill (phase 6h D3, D466) — 2026-12-01

Result: PASS for unit tests and a read-only dry run on real data. Awaiting real use: the first write on the real data
folder happens at the next clip job while off air.

## What was built

- `services/clip/footage_ledger.py`: `backfill(data_dir, dry_run, max_sec, cfg, live)`, `backfill_once(data_dir)` and
  the CLI `python services/clip/footage_ledger.py backfill --data <dir> [--dry-run]`. Two new tables (`backfill`: one
  row per render.json done; `meta`: completion marker) and two new `output` columns (`origin` render|backfill,
  `evidence` = the render.json path relative to the data folder), added to older ledgers on open.
- `record_render` takes `origin`, `evidence` and an open connection (used by the backfill); render-time behaviour is
  unchanged.
- `services/clip/clipper.py` `main`: `fl.backfill_once(data_dir, log=eprint)` after the job lowers its own priority.
  Runs only while the flag `no-repeated-footage` is on, the studio is off air (unknown counts as on air) and the
  backfill has not completed; bounded by `backfill.maxSec` (20 s); never fails the job.
- `data/clip/footage-ledger.json`: `backfill.maxSec` 20 (agent heuristic; file already in the package manifest).

Rules: idempotent (each render.json once; a run folder already recorded at render time is left alone); never deletes
or supersedes; a missing source recording is still recorded by name and source seconds; posted state comes from the
file SHA-256 and the post store (read-only), as for D1.

## Tests

`.venv\Scripts\python.exe -m unittest tests/py/test_footage_backfill.py tests/py/test_footage_ledger.py tests/py/test_clip_output_layout.py`
-> `Ran 51 tests ... OK`. New file `tests/py/test_footage_backfill.py` (6 tests, synthetic temp data folders):
origin/evidence/segments/SHA-256, re-run adds nothing and supersedes nothing, render-time rows left alone, dry run
writes no file, time bound stops and resumes, `backfill_once` skips on air and unknown and runs once, a backfilled
reel counts as posted through the post store.

`npm run lint` -> `lint: 0 finding(s)`.

## Real data (read-only dry run, counts only)

`footage_ledger.py backfill --data <app data> --dry-run` (no ledger file was made):

| | count |
|---|---|
| run folders | 27 |
| run folders with render.json | 18 (all have usable pieces) |
| run folders without render.json (would need the fallback) | 9 |
| render.json files | 38 (34 with pieces, 4 with no made video with pieces) |
| outputs that would be recorded | 436 |
| upload-list rows | 391 (6 point at runs without render.json) |

## UNVERIFIED / not built

- The audfprint/DINOv2 fallback for the 9 runs without render.json: not built (no installs).
- BeatDrop rows record their whole start..end window (the plan's moments are not in render.json): stricter than at
  render time.
- Wall-clock times come from the recording name stamp; a renamed recording is compared on its own clock only.
- How long the first real backfill takes (SHA-256 of 436 video files): UNVERIFIED; it resumes across jobs.
