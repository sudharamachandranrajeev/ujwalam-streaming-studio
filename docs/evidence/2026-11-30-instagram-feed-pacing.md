# 2026-11-30 Instagram feed, music gate and 3-6 a day pacing

Decision: D465 (`docs/plan/2026-10-29-v1-decisions.md`). Request: user, 2026-11-30, "new reels go straight into the
Instagram queue at 3-6 a day, plus BeatDrop". Status of every number below: unverified on a real account.

## What was found (read-only, the user's data folder, 2026-11-30)

- `posting/instagram-queue.json`: 73 jobs, all added 2026-11-26 06:58; none since. `posting/auto-log.json`: last approve 2026-11-26.
- `posting/packages/`: the newest package folder is `alpha-20261122-115949`. Nothing was packaged for the runs of 23, 24, 27, 28 and 29 Nov,
  although `clips/uploads.json` lists their finished videos (e.g. `alpha-20261129-121230`: 18 shorts).
- Launcher log: `posting: packaged 0 clip(s) and 0 finished video(s) from alpha-20261127-212947` (same for 20261128-162339 and 20261129-121230).
- Reproduced on a COPY of `uploads.json` (scratch folder, `packageUploads({ run })`, nothing written to the user's folder):
  before the fix `alpha-20261129-121230` -> 0 packaged, 18 x `render-only` ("the montage song is not from your NCS library").
  Cause: those rows carry `music: { source: "user-folder", track: <id> }`; `musicOf` returned `{ library: null }` (`post-text.mjs`, the `user-folder` line).
- The music folder's files are named with NCS's own pattern (104 files; the library `music/library.json` keeps each track's file path and id).

## Root cause

`services/posting/post-text.mjs` `musicOf`: `user-folder` -> `{ library: null }` -> `musicCredit` -> `refuse, renderOnly` ->
`packageUploads` (`index.mjs`, the music check before packaging) skips the clip. The clip-look music (D411) writes `user-folder` for every
folder track; only the montage-library path (D417) ever carried an NCS credit. No post -> no auto-approval -> nothing in the feed.
Not a fault of `auto-chain.mjs`, the approval rules or the Instagram queue.

## After the fix (same copy, current code)

- `alpha-20261129-121230`: 18 packaged. Runs 23-29 Nov together: 66 packaged; the only skips were 7 x `flag-off` (impact-play flag is off in the scratch copy, state of the real flag UNVERIFIED).
- Tests (all fakes, temp dirs, `UJWALAM_HEADLESS=1`, `UJWALAM_DATA_ROOT` in the scratch folder):
  `node --test tests/posting-folder-ncs.test.mjs tests/posting-instagram-pacing.test.mjs tests/posting-instagram-feed.test.mjs tests/posting-instagram.test.mjs tests/posting-instagram-errors.test.mjs tests/posting-e2e.test.mjs tests/posting-auto-chain.test.mjs tests/posting-auto.test.mjs tests/posting-hold.test.mjs tests/instagram-winners.test.mjs tests/montage-music.test.mjs tests/posting-backlog-order.test.mjs tests/posting-live-check.test.mjs tests/help-topics.test.mjs`
  -> 241 tests, 240 pass, 0 fail, 1 skipped (the skip is an existing Python-dependent test).

## What each test shows

| File | Shows |
|---|---|
| `tests/posting-folder-ncs.test.mjs` | strict NCS name parse (both bar kinds, genre or none; unsafe, over-long, wrong extension, short id refused); an NCS-named folder track gets the credit record and text; non-NCS name, unknown id, no id, unreadable library: stay render only |
| `tests/posting-instagram-pacing.test.mjs` | shipped pacing data valid, bad blocks refused; 80 slots: every full day 3-6, counts differ by day, in window, >= 90 min apart, spread; seeded; live total caps a day; daily count blocks a due job without any request; live total (read earlier) lowers the day; unreadable limit read posts (count only) while a 190 sign-in answer and a "none left" answer still stop; container-stuck revived once after 24 h (not at 23 h, not twice, other reasons untouched), stuck again after revival fails for good |
| `tests/posting-instagram-feed.test.mjs` | full chain, winners hold: 2 NCS-folder reels (one a BeatDrop montage kind) packaged with credit, approved, YouTube queue empty, 2 seeded Instagram slots in the window >= 90 min apart; nothing posts before its slot; one per pass; nothing while live; autoUpload-off rules still feed Instagram |

## Not verified

- A real Instagram post, the real `content_publishing_limit` answer and whether its read is what failed behind the 4 waiting `graph-error` jobs.
- NCS's terms for Instagram (their policy names YouTube and Twitch; wording per D417 is UNVERIFIED).
- The 13 failed `container-stuck` jobs: they have no `failedAt`; their `updatedAt` is used, so they are all older than 24 h and get their one fresh upload at the first pass after the update (their video files must still exist).
- The user's real `schedule.json` seed is mixed with the word "instagram"; the real day counts are not known until run.
