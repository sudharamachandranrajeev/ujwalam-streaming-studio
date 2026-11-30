# No repeated footage across uploads (phase 6h D1+D2, D466) — 2026-11-30

Result: PASS for unit tests. Awaiting real use: the phase is done only after one real week of posts with no
blocked-limit breach (release plan, Phase 6h "Done when").

## What was built

- `services/clip/footage_ledger.py`: overlap math, the allocator (`allocate`), the long video limit (`long_limit`,
  `long_penalty`), BeatDrop's view (`beatdrop_view`), the SQLite ledger (`record_render`, `View.load`) and the
  read-only posted-state reader (`posted_shas`).
- `data/clip/footage-ledger.json`: weights 0.7/0.3, 30 days, fill order, limits (posted tolerance 1.0 s, 50 % shared,
  30 % long). Status unverified.
- `data/flags.json`: flag `no-repeated-footage`, default on (D466).
- `services/clip/clipper.py`: selection and ledger write in `render`, `live-review`, `montage` (montages, match reels,
  impact-play reels), the long video and `beatdrop`.
- `services/clip/long_video.py`: `fit(..., penalty)` and `plan(..., penalty, limit)`.
- `services/clip/beatdrop.py`: `_Planner` reads `cfg["footage"]`: kill and move queues without posted footage, in
  gain order; calm shots and the reuse fallback take unused footage first, then the least used; a shot around a
  moment never reaches into posted footage.

## Commands

```
set UJWALAM_HEADLESS=1
set UJWALAM_DATA_ROOT=C:\AI\Claude\_data\Ujwalam\scratch\fl-6h-test
python -m unittest tests/py/test_footage_ledger.py -v
python -m unittest tests/py/test_beatdrop_publish.py tests/py/test_beatdrop_retake.py tests/py/test_beatdrop_titles.py tests/py/test_beatdrop.py tests/py/test_clip_live_montage.py tests/py/test_clip_live_review_gate.py tests/py/test_clip_montage.py tests/py/test_countdown.py tests/py/test_long_video.py tests/py/test_montage_music.py
node --test tests/flags.test.mjs tests/feature-settings.test.mjs tests/studio-qml-settings.test.mjs tests/studio-ui-flags-feedback.test.mjs tests/guide.test.mjs
```

## Output (decisive lines)

```
test_footage_ledger.py: Ran 27 tests in 0.118s  OK
  OverlapMath (6): same-recording and wall-clock overlap, IoU, shared seconds counted once, gain, config is data
  Allocator (7): empty ledger keeps every candidate in its order; posted seconds block; 100 % shared -> the montage
    after the match reel is not made; 25 % shared is penalised, not blocked; the penalty changes the pick order; a
    rendered unposted video blocks at 50 %; the long video is not blocked by shared footage
  LongVideoLimit (3): 37.5 % from posted -> the most-posted segment dropped, <= 30 % left; fit with no overlap = fit
    as before; reused segment dropped first
  LedgerStore (6): rows written from the render.json plan (pieces, wall clock, SHA-256); row without a file not
    recorded; same run folder excluded then superseded; posted from posting/ledger.json (uploaded counts, draft
    does not, older than 30 days does not); Instagram queue done counts; live clip rows use their save + wall clock
  ClipperHooks (4): trim with empty ledger changes nothing; posted pieces and their peaks/medals left out; a reel
    below its minimum is not made; _footage_pick keeps item order
  BeatDropOrder (2): posted kill gone, used moment after a fresh one; empty ledger = strength order
related clip tests: Ran 239 tests in 10.955s  OK (skipped=91)
node flag tests, before the worktree's Qt/OBS junctions: 5 files, 48 tests, 47 pass, 1 fail (flags.test.mjs
  "decision D466 is in the log"); after the D466 entry: flags.test.mjs pass 10 fail 0, feature-settings.test.mjs
  pass 8 fail 0. A rerun of studio-qml-settings.test.mjs after the junctions were added did not finish in 180 s and
  was stopped (it now finds the Qt build; not caused by this change, UNVERIFIED)
commit hook (ci --quick): 9/9 passed
```

## What each output type does

| Type | Where | Rule |
| --- | --- | --- |
| Short clips (`render`) | `cmd_render` | `allocate` over the candidates: posted seconds blocked, 50 % shared blocked, MMR order |
| Live clips (`live-review`) | `cmd_live_review` | same; save file + wall clock, so they meet montages cut from the full recording |
| Match reels, impact-play reels, montages | `cmd_montage` | posted pieces trimmed before the hook/split (`_footage_trim`), then `allocate` over all reels of the batch in fill order (match reels before montages) |
| BeatDrop | `cmd_beatdrop` -> `beatdrop._Planner` | single moments, not whole videos: no kill/move from posted footage, gain order, unused-then-least-used calm shots and reuse |
| Long video | `_long_video_steps` -> `long_video.plan` | gain-based drop order in `fit`, then at most 30 % from posted short videos; skipped with a plain reason if too short |
| Countdown | not routed | a compilation of finished clips by design; open question for the user |

Every type writes the ledger after its render.json (`_footage_record`, never fails the render).

## Not checked / UNVERIFIED

- No real render was run (load rules: another agent works in parallel; no GPU, no ffmpeg on real recordings).
- The weights, 30 days, 1.0 s tolerance, 50 % and 30 % are heuristics (no platform number); not tuned on real posts.
- Wall-clock matching between live clips (save file times) and montages (recording name stamp, 1 s resolution,
  local time) is UNVERIFIED on a real session.
- Hashing each finished file (SHA-256) adds disk reads after every render; the time for a long video is UNVERIFIED.
- Reels posted before this version are unknown to the ledger (D3 backfill not built).
- Posting state "approved" counted as posted (it will be uploaded): UNVERIFIED that every approved item is posted.
