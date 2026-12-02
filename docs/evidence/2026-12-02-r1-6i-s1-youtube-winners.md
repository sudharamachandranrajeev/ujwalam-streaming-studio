# 2026-12-02 R1 Phase 6i S1: YouTube gets only Instagram winners never on YouTube (D475)

Status: built and tested with fakes (no request to Meta or YouTube; the user's data folder was only read, through a
copy in the scratch folder). Live behaviour on the real channel: UNVERIFIED until the first daily winner goes out.

## What was broken (traced flow for a new clip under `youtubeSource: "instagram-winners"`)

approved (auto-post rules) -> Instagram queue (`auto-chain.mjs` igFeed -> `instagram-queue.mjs` sync) -> posted Reel ->
insights read hourly (`collectInstagram`) -> 48 h snapshot -> ranking -> YouTube queue -> upload.

1. Package of a new clip: NOT broken. The post copy lives in `<data>/posting/packages/...`; the storage tidy clears a
   package only when the post ledger says `uploaded` (`services/studio-ui/storage.mjs`, packages: `not-uploaded` kept),
   and the D375 delete pass only touches YouTube-done items. An Instagram-posted clip stays `approved`, so its package
   (and video) is there for its whole 2..9-day window. Covered by a test now (below).
2. Why the 2026-11-30 run promoted nothing: every ranked Reel came from the YouTube backlog, was uploaded, and its
   package was later cleared (correctly). The ranking said `package-missing` because it only knew the post through the
   package. It now checks the post ledger by SHA-256 first and says "already on YouTube".
3. Weekly batch: up to 21 a week in one go; the YouTube schedule then spread them at its own 3-6 a day. Now daily, at
   most `youtubeWinnersPerDay` (default 2).
4. A clip's footage on YouTube in another video (other layout, overlapping cut, live clip of the same moment) was never
   checked. Now checked against the D466 used-footage ledger.
5. A winner queued on an earlier day that could not upload (quota, sign-in) got no upload pass on a day without a new
   winner. Fixed.
6. Found, NOT changed (open question): in winners mode any other item already queued for YouTube uploads with the next
   winner pass. Real data (read-only, 2026-12-02): one long video queued 2026-11-26 (state queued, reason
   quota-day-used). The 14 already-scheduled items in the upload queue are done items and are not touched.

## Design chosen

- Daily run (`dailyWinners`, `services/analytics/instagram.mjs`): the first pass of each local day ranks the Reels
  posted 2..9 days before 00:00 (48 h numbers) and records the top `perDay` eligible (promotions table; `week` column
  now holds the day key; meta `lastDay`). Each Reel is in the window on seven days. `youtubeWinnersPerWeek`, when set,
  caps the last seven days on top. Simpler than a weekly batch drip-fed 2 a day: nothing waits between promotion and
  queueing.
- Kind preference: a `short` goes first only when its score is within 5 % (`SHORT_PREFER_WITHIN`) of the best one left;
  otherwise plain score order.
- Never promoted (`services/analytics/youtube-footage.mjs`, read-only): same SHA-256 uploaded/scheduled to a YouTube
  target, in the YouTube upload queue (not failed) or promoted before -> `on-youtube`; while `no-repeated-footage` is on,
  source seconds shared with a short-form video on YouTube above `postedToleranceSec` (1 s), on the source or wall
  clock, other layouts of the same clip included, no 30-day window, long videos left out -> `footage-on-youtube`; an
  unreadable footage ledger -> `footage-unknown` (fail closed).
- Rules file key `youtubeWinnersPerDay` (1..MAX_PER_DAY), validated in `auto-post.mjs`.
- `node services/analytics/cli.mjs instagram winners --dry-run` reads the per-day count from the user's rules file and
  gives every skip in plain words (`WHY_TEXT`).

## Files

- New: `services/analytics/youtube-footage.mjs`
- Changed: `services/analytics/instagram.mjs`, `services/analytics/cli.mjs`, `services/posting/auto-post.mjs`,
  `services/posting/auto-chain.mjs`, `services/posting/schedule-manager.mjs`, `tests/instagram-winners.test.mjs`,
  `docs/plan/2026-10-29-v1-decisions.md` (D475 S1 note)

## Tests

```
UJWALAM_HEADLESS=1 node --test tests/instagram-winners.test.mjs
ℹ tests 17  ℹ pass 17  ℹ fail 0
```

New or changed cases: daily window, reasons and recorded-once-a-day; per-day cap (default 2) and weekly cap on top
(2, 2, 1 then week-cap); short preference on a near tie only; youtubeCheck (same video in ledger / queue / promoted,
overlapping footage, other layout, wall clock, 0.5 s tolerance, long video left out, flag off, unreadable ledger fails
closed); dailyWinners skips a better Reel whose footage is on YouTube; package of an Instagram-posted, never-uploaded
clip kept by the storage tidy after 60 days; full chain: two new clips approved -> posted as Reels (fake Graph) ->
48 h numbers read -> promoted one a day (`youtubeWinnersPerDay: 1`), the better first, 2..9 days after the Reel, its
package video present at promotion, nothing else in the YouTube queue; CLI dry run with plain-words skips.

```
UJWALAM_HEADLESS=1 node --test tests/posting-hold.test.mjs tests/posting-instagram-feed.test.mjs tests/posting-auto-chain.test.mjs tests/posting-instagram.test.mjs tests/studio-ui-schedule-manager.test.mjs tests/analytics.test.mjs tests/studio-storage.test.mjs
ℹ tests 90  ℹ pass 90  ℹ fail 0
```

Full CI: see the end of this file.

## Dry run on a copy of the real data (read-only copy in the scratch folder)

```
node services/analytics/cli.mjs instagram winners --dry-run --data-dir <scratch copy of data\core>
instagram winners for 2026-12-02, at most 2 a day (dry run: Reels 2 to 9 days old now, nothing recorded)
  none goes to YouTube
  56 x "-- <post id> score N not sent: this clip is already on YouTube (uploaded, scheduled or queued there)"
```

The 99 approved Shorts still waiting for Instagram: all 99 pass the YouTube check today. None of them is in the footage
ledger by file SHA-256 (70 of 263 uploaded ones are), so for these the footage overlap check cannot see anything:
UNVERIFIED (likely made before the ledger or a different file than the one rendered; not built here). The exact-video
check still applies.

## Full CI

`npm run ci` refused: the user's installed Ujwalam was running (CI's own guard: GPU steps next to it can reset the
driver). Ran the non-GPU steps instead:

```
node tools/ci.mjs --only build,lint,test,test-py,test-ocr,validate-registry,validate-outputs,validate-games,private-scan,legacy-verify,stray-mocks
build PASS, lint PASS, test-ocr PASS, validate-registry PASS, validate-outputs PASS, validate-games PASS,
private-scan PASS, legacy-verify PASS, stray-mocks PASS
test     FAIL  run-tests: refused: your installed Ujwalam is running (the full JS suite has the same guard)
test-py  FAIL  test_caption_gpu_hang HungChild (unrelated Python test; passes alone: "Ran 7 tests ... OK")
```

Instead of the full JS suite, every test file that imports a changed module was run (headless):

```
UJWALAM_HEADLESS=1 node --test --test-concurrency=2 <26 files: posting-*, studio-qml-posting/posts/instagram/schedule-manager/youtube-channels, studio-ui-*, data-reload, learning-mix, montage-music>
ℹ tests 387  ℹ pass 387  ℹ fail 0
```

Full CI (GPU steps, whole JS suite) is still owed with the studio closed: NOT RUN.

## UNVERIFIED

- Real Instagram insights at 48 h for the new clips and the first real daily promotion.
- Footage check for clips the footage ledger does not know (see above).
- YouTube videos not uploaded through Ujwalam are not known to either ledger.
