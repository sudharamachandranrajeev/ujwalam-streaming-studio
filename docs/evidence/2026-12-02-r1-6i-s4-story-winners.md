# 1.0 Phase 6i S4 — story numbers before expiry; story winners to YouTube, 2026-12-02

User 2026-12-02 (D475): stories that rank higher with higher reach can also go to YouTube.

## Change

| File | Change |
|---|---|
| `services/analytics/instagram.mjs` | reels table gains `kind` ('story' for overflow clip stories; old rows = Reel, column added on open). `postedClipStories` lists posted clip stories from the story queue. `collectInstagram` reads a story once between `STORY_READ_FROM_HOURS` (12) and its expiry at 24 h, with `STORY_METRICS` (reach, views, replies, shares, total_interactions; core reach, replies). `storyScore`: the Reel formula with replies as comments and a low assumed watch ratio (`STORY_ASSUMED_WATCH` 0.25), so a story beats a Reel only with clearly more reach or engagement. `ranking` ranks stories and Reels together (same window, caps and never-on-YouTube checks); a story whose numbers were missed says `no-story-numbers`. |
| `services/posting/instagram-queue.mjs` | a clip sent out as a story (job state `story`) is held only while its story still waits to post (`opts.storyPending`; unknown = held). |
| `services/posting/auto-chain.mjs` | `storyPending` from the story queue. |
| `tests/instagram-winners.test.mjs` | read once in the window, never after expiry, story metrics asked; a high-reach story outranks a Reel and is promoted, a same-reach story does not, missing numbers named; file hold released after the story posts. |

## Evidence

- `node --test tests/instagram-winners.test.mjs`: tests 20, pass 20, fail 0.
- Every test file that imports Instagram analytics, the queue, stories, the chain, the scheduling manager or the
  analytics CLI (32 files): tests 481, pass 481, fail 0.

## Limits

- UNVERIFIED: the story insight metric names for Graph v24 STORY media (a refused full list falls back to reach and
  replies); story insights are only readable before the story expires (Meta), so a story live-blocked or with the
  studio closed for its whole 12–24 h window is never ranked.
- `STORY_ASSUMED_WATCH` and `STORY_READ_FROM_HOURS` are agent defaults (2026-12-02), not user instructions.
- Reel teaser stories are not ranked (their Reel is).
