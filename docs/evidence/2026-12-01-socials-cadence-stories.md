# Socials cadence, stories and going-live announcements (D472)

Date: 2026-12-01. Mocked HTTP and mocked ffmpeg only; nothing real was posted, no app run.

## Commands and results
- `node tools/live-check.mjs` -> `live-check: off air`.
- `UJWALAM_DATA_ROOT=<temp> node --test tests/posting-stories.test.mjs tests/posting-instagram-pacing.test.mjs tests/posting-instagram.test.mjs tests/posting-instagram-errors.test.mjs tests/posting-instagram-feed.test.mjs tests/posting-e2e.test.mjs tests/studio-ui-posting-instagram.test.mjs tests/facebook-instagram-live.test.mjs tests/posting-reach-text.test.mjs` -> all pass.
- `tests/package-alpha.test.mjs`: 2 Install-Ujwalam.ps1 tests fail with and without this change (pre-existing, not touched); the repo-file-set test passes with the new data files in `tools/package/manifest.mjs`.
- `npm run lint` -> 0 findings.

## What the tests show
- 8-10 posts per full day, 144 min apart, any hour of day; audience-weighted slot is deterministic and respects the gap.
- Story per reel: draft until the click, then one STORIES container (no caption), once per reel, own daily cap, held while live, render failure fails only that story.
- Announcer: nothing before 60 s; once per stream; drafts before the click; ended story once; unstable stream posts nothing; errors never escape `observe`.
- Facebook: no `pages_manage_posts` -> "Reconnect Facebook to allow posts", no request; with it, POST /{page}/feed.

## UNVERIFIED
- Video stories via media_type=STORIES with resumable upload on the real account; ffmpeg drawtext with the Windows font path on this PC; the chain tick frequency (announce observes once per chain step, so the 60 s mark is met only if steps run about every minute or faster); Facebook Page stories (off).

## D473 follow-up
- Added tests: announcer fake-clock timer, font resolution without a font, safe pages, news and reshare gates, YouTube drafts (tests/posting-stories.test.mjs, 22 pass); headless QML tests/studio-qml-socials.test.mjs (4 pass: Allow click reaches the route and is recorded; switch; manager safe page, news draft, YouTube draft).
- UNVERIFIED: story-mention webhook (feed off); real clipboard and Studio open on this PC (tested with seams); drawtext with the shipped Barlow font on this PC.
