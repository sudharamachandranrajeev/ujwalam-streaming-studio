# 1.0 Phase 6i S3 — Instagram planned 30 days ahead, the rest as stories, 2026-12-02

User 2026-12-02 (D475): keep 8–10 Reels a day, schedule up to 30 days ahead, post the remaining clips as stories.

## Change

| File | Change |
|---|---|
| `data/posting/instagram.json` | `pacing.horizonDays: 30`. |
| `services/posting/instagram-pacing.mjs` | `pacingProblem` checks `horizonDays` (1–60). |
| `services/posting/instagram-queue.mjs` | `slotNow` plans slots only inside the horizon; `sync` sends a clip with no free slot to `opts.onOverflow` and keeps its job as state `story` (never added as a Reel later; the file stays held); stories not allowed or off = the clip is not queued and waits for a Reel slot; `summary().story`; reason text `overflow-story`. |
| `services/posting/stories.mjs` | new kind `clip-story` (gate "Allow automatic stories"): `enqueueClip(postId)` only while allowed and on (no drafts, so a trimmed draft can never strand a clip); the whole clip up to `clipStorySeconds` (60) with one reply prompt drawn on; goes behind every other kind; shares `perDayMax` with reel teasers. |
| `services/posting/auto-chain.mjs` | `onOverflow: (id) => stories.enqueueClip(id)`. |
| `data/posting/stories.json` | `clipStorySeconds: 60`, `storyKinds["clip-story"]: true`. |

## Evidence

- `node --test tests/posting-instagram-pacing.test.mjs tests/posting-stories.test.mjs`: tests 41, pass 41, fail 0
  (new: horizon of 2 days with 40 clips: no Reel past the horizon, the rest stored as `story` once and never asked
  again, file held; stories refuse -> nothing queued; clip story only after the Allow click, teaser first, 60 s with a
  prompt, shared daily count, switch off).
- Every test file that imports the queue, stories, pacing, chain or scheduling manager (32 files): tests 478, pass 478,
  fail 0.

## Limits

- With 98 clips waiting at 8–10 a day (about 11 days), nothing overflows yet on the real data.
- UNVERIFIED on the real account: a full-length story post (same STORIES publish path as reel teasers).
- A clip story's numbers and story winners to YouTube are S4.
