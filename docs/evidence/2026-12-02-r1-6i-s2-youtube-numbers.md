# 1.0 Phase 6i S2 — the studio records its own YouTube numbers, 2026-12-02

Found in the YouTube Shorts views report (`2026-12-02-youtube-shorts-views-report.md`): the studio's YouTube numbers
store was empty, so no ranking or learning could use YouTube views.

## Causes

1. The numbers were read only when the Growth window's Refresh button was clicked (`/ui/api/growth/refresh`).
2. `postedVideos` listed uploads through the post store's `list()`, which skips a post whose package folder is gone.
   Uploaded packages are cleared after upload (D405), so most uploads were never read (43 of 263 on a scratch copy).

## Change

| File | Change |
|---|---|
| `services/analytics/index.mjs` | `postedVideos` also takes every uploaded ledger entry with a video id (kind from the clip id, no title); a stored title is kept when a later read has none. |
| `services/posting/auto-chain.mjs` | each chain step, with the flag `growth` on: one read an hour at most (`GROWTH_EVERY_MS`; a failed try waits the hour too), never while a stream is live or starting, Data API reads metered against the quota day; a repeated failure is logged once. |
| `tests/analytics.test.mjs` | ledger-only uploads, title kept, and the chain's hourly read (off air only, flag off = none). |

## Evidence

- `node --test tests/analytics.test.mjs`: tests 15, pass 15, fail 0.
- Every test file that imports the chain or the analytics module (28 files): tests 396, pass 396, fail 0.

## Limits

- UNVERIFIED on the real account: the first automatic read. It needs the statistics permission (Settings sign-in
  with the growth flag on); without it the log says "could not read YouTube numbers (analytics-scope-missing)" once.
- Videos uploaded outside Ujwalam are not in the ledger and are not read.
