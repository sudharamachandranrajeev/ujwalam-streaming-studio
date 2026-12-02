# Why YouTube Shorts get few views — report, 2026-12-02

User, 2026-12-02: "Report on why youtube shorts not getting views."

Source: read-only YouTube Data API v3 and YouTube Analytics API v2 calls with the app's own sign-in, on 2026-12-02
~20:00 UTC, for every video in the posting ledger (263 uploads). Instagram numbers from the app's own Instagram
insights store (`analytics/instagram.db`, 61 Reels). Scripts and raw output are local only
(`C:\AI\Claude\_data\Ujwalam\scratch\yt-report\`), not committed. No ids or names in this file.

## The numbers

| | YouTube Shorts | Instagram Reels (same clips) |
|---|---|---|
| Posted and public | 231 (2026-11-22 to 2026-12-02) | 61 (2026-11-26 to 2026-12-02) |
| Median views per video | **2** | **242** |
| Total views | about 4,200 | about 36,200 |
| Videos with 0 or 1 view | 98 of 231 (42 %) | — |

Shorts published per day: 11, 24, 24, 25, 21, 12, 24, 24, 24, 23, 23 (2026-11-22 to 2026-12-02), every hour around the
clock. 32 more are scheduled, the last on 2026-12-03.

By kind (public Shorts, median):

| Kind | Count | Median views | Average viewed | Average watch |
|---|---|---|---|---|
| short (single moment) | 60 | 4 | 64 % | 14 s |
| montage | 85 | 2 | 37 % | 13 s |
| won-reel | 77 | 1 | 35 % | 16 s |
| impact-play | 9 | 2 | 0 % | 0 s |

Channel views by traffic source since 2026-11-01: Shorts feed 11,867; live 3,607; search 621; subscribers 373;
channel page 167. The best day in the Shorts era was 2026-11-23 (1,751 views); since then 280–480 a day.

## Why (most likely first)

1. **Too many Shorts a day from a small channel.** About 24 a day for 11 days. YouTube shows each new Short to a small
   test group first; with a new channel and two dozen Shorts a day, the channel's own Shorts compete for the same small
   test audience and most never leave the test (42 % have 0–1 view). The 2026-11-26 note already saw views drop when
   the flood started; the data since then confirms it. Instagram, with the same clips at 8–10 a day, gets 100× more
   views per clip, so the clips themselves are watchable.
2. **The same footage several times.** Each stream session was cut into shorts, montages, won-reels and impact plays,
   so the same kills appear in several Shorts on the same channel. YouTube treats near-repeats as low value. The
   no-repeated-footage rule (Phase 6h) did not exist when this backlog was made.
3. **Most uploads are the weaker kinds.** 171 of 231 are montages, won-reels and impact plays, which keep viewers only
   35–37 % of the way (impact plays 0 %). Single-moment shorts keep 64 %. Shorts that people swipe away early are not
   pushed further.
4. **The "Instagram winners to YouTube" step has never sent anything.** The week of 2026-11-30 ran and picked no
   winner: every well-performing Reel was already uploaded to YouTube from the old backlog (its package is gone), so it
   is skipped. YouTube is still getting the whole backlog, not the best of it.
5. **The app does not record YouTube numbers.** The studio's YouTube statistics store is empty (the growth flag is on;
   cause UNVERIFIED), so nothing in the app learns from YouTube results.
6. **Titles: not the cause.** About half the uploads still carry placeholder titles ("Stream highlight 9 (date)"), and
   the top five Shorts are among them; the rewritten "#codm #shorts" titles are among the lowest. Titles and timing
   matter much less than points 1–3 here.

## What to change

- After the last scheduled Short (2026-12-03), YouTube gets only Instagram winners: at most 1–2 Shorts a day, single
  moments first, never footage already on the channel.
- Fix the winners step so it can pick Reels that were never on YouTube (new clips go to Instagram first and wait).
- Record YouTube numbers in the studio again, so winners and kinds can be judged on both platforms.
- Consider making the weakest public Shorts private (0–1 view after 7 days). UNVERIFIED whether this helps a channel;
  it is not reversible in reach terms, so only with the user's yes.
