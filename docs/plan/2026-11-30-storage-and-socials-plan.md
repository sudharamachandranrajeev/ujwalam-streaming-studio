# Storage manager and socials manager additions, 2026-11-30 (approved by the user, 2026-11-30)

User, 2026-11-30: "the size of Ujwalam in installed and project is getting higher. Add a feature inside Ujwalam to
remove cached data, already processed and useless video / footages if any. run a storage optimisation in the Ujwalam
project folder as well ... Check the possibility of posting more videos daily to instagram and posting stories in
instagram. also to post posts in youtube. these can be implemented along with the scheduling and socials manager".

Extends `2026-11-25-scheduling-manager.md` (SM1-SM5 built). Existing cleanup (D405): clipped recordings and posted
clips are already deleted with safe checks (`services/common/safe-delete.mjs`); this plan does not change those rules.

## Measured 2026-11-30 (read-only)

Installed app (`%LOCALAPPDATA%\Ujwalam`), about 66 GB:

| What | Size | Notes |
|---|---|---|
| `data/core/clips/runs` | 27.8 GB | render run folders: finished reels, intermediate files, attempts |
| `data/core/posting/packages` | 16.7 GB | upload packages (video copies); last changed 2026-11-22 |
| 11 app versions `0.1.0-alpha.42..55` | ~1.1 GB each, ~12 GB | only the running version (plus one for rollback) is needed |
| `data/models` | 6.1 GB | AI models in use: keep |
| `.setup-*` leftover | 1.6 GB | an installer's unpack folder |
| `data/host` | 1.5 GB | to check |

Project folder (`C:\AI\Claude\Ujwalam`), about 82 GB:

| What | Size | Notes |
|---|---|---|
| `.claude/worktrees` | 41 GB | 99 agent work copies (~0.45 GB each). 77 have no uncommitted change and no unmerged commit. 22 need a content check: the 2026-11-30 noreply rewrite changed commit ids, so commit counts overstate "unmerged" |
| `out/host/tests` | 20 GB | host test outputs, rebuilt by CI |
| `out/dist` | 13.3 GB | 26 release zips/setups alpha.34-55; only the newest is needed |
| `out/host/o1`, `o2`, `p1` | 2.4 GB | October spike outputs |

## Storage manager (in the studio)

| # | Step | Done when |
|---|---|---|
| ST1 | **Storage page** (Settings > Storage, and a line in the scheduling/socials manager): size per category, what it is in plain words, what is safe to remove. Sizes measured in the background, off air only, low priority. | Sizes match a disk scan on a test data dir. |
| ST2 | **Clear per category, one click** (D332): finished run folders whose reels are posted or deleted (keep anything queued, scheduled, labelled or still referenced by the footage ledger), intermediate render files and failed attempts, posting packages already uploaded, old app versions (keep the running one + one previous), leftover setup folders, old logs past N days, caches that rebuild themselves. Same safe-delete rules as D405 (inside the data dir, unchanged, not in use, never while live or recording). Each clear logged; a task-bar line "Freed X GB". | Route tests per category; a referenced/queued item is never removed; a live/recording refusal test. |
| ST3 | **Automatic tidy** (requested feature: ON by default): after each clip job and at start-up, off air: intermediates and failed attempts, uploaded packages after N days, old versions after an update succeeds. Limits as data. | Test with a synthetic data dir; nothing outside the data dir touched. |
| ST4 | **Footage ledger kept**: removing a video never removes its ledger rows (6h), so used footage stays known. | Test. |

## Project folder optimisation (agent work, needs the user's yes per item)

1. Remove the 77 clean worktrees (no uncommitted change, nothing unmerged): about 33 GB. Content-check the other 22
   (patch-level compare with the current branch); list any with real unmerged work before touching them.
2. Delete `out/host/tests` (20 GB, rebuilt by the next CI run).
3. Keep only the newest release in `out/dist` (frees about 12.8 GB).
4. Delete October spike outputs `out/host/o1`, `o2`, `out/p1` (2.4 GB) after checking nothing references them.
5. A `tools/tidy-project.mjs` with `--dry-run` that does 1-4 in future, so this does not build up again.

## Socials manager additions

Research 2026-11-30 (official pages; see links; second-hand summaries marked UNVERIFIED):

- **More Instagram posts a day.** API limit: 100 API-published posts per moving 24 h on one Meta page, 50 on another
  part of the same page: UNVERIFIED which; the live value is read from `content_publishing_limit` before each post
  (built in D465). Today's 3-6 a day is far below either. The real risk is originality: an account that mainly posts
  unoriginal or repeated content stops being recommended to non-followers (rolling 30 days)
  (https://creators.instagram.com/original-content-guidelines/). With the 6h no-repeated-footage rule in place, a higher
  daily count is reasonable. Proposal: Settings > Posting > Instagram "posts a day" range (default stays 3-6; up to
  the live limit), with a note on originality. No official Meta number for "too many a day" was found.
- **Instagram Stories.** Supported by the API (`media_type=STORIES`, image JPEG or video; no alt text, no shopping
  tags; link stickers, music and mentions not available through the API: UNVERIFIED). The media must be reachable on a
  public URL or the resumable upload (UNVERIFIED for Stories). Proposal: a "Story" output type: a 9:16 teaser of each
  new reel (first 10-15 s with "new reel" text) or a "going live" story before a stream; own daily count; stories do
  not count as feed posts for originality (UNVERIFIED).
  https://developers.facebook.com/docs/instagram-platform/content-publishing
- **YouTube Posts (community posts).** `posts.insert` exists but is a pilot "limited to select launch partners"; no
  scheduling. Not available to this channel now. Proposal: Ujwalam drafts the post text + image and the manager offers
  "Open YouTube Studio" with the text copied, one click by the user; switch to the API if access opens.
  https://developers.google.com/youtube/data/reference/rest/v3/posts/insert
- **YouTube uploads a day.** API quota: `videos.insert` has its own bucket (about 100 calls a day, UNVERIFIED: check
  the quota page in the Google Cloud console); channel daily upload caps exist but are not published.
  https://developers.google.com/youtube/v3/determine_quota_cost , https://support.google.com/youtube/answer/57407

### Instagram posting study (2026-11-30; secondary reports of Meta statements are UNVERIFIED as to wording)

- Meta (Mosseri, via https://routenote.com/blog/how-often-you-should-post-on-instagram/ , 2024-12): no single
  schedule; more posts give more total reach; consistency over bursts. No official statement of a per-post penalty.
- Originality: accounts that post unoriginal content 10+ times in 30 days lose recommendations (2026 extended to
  photos/carousels) (https://techcrunch.com/2026/04/30/instagram-restricts-reach-of-content-aggregators-in-new-crackdown/).
  Meta's Reels ranking uses "similarity to other reels" (https://transparency.meta.com/features/explaining-ranking/ig-reels-chaining/).
- Buffer, 2.1M posts / ~102k accounts (2025-08): per-post reach vs 1-2 a week: +12 % at 3-5, +18 % at 6-9, +24 % at
  10+ a week; diminishing gains, no drop at the top; nothing measured above ~10 a week
  (https://buffer.com/library/how-often-to-post-on-instagram/).
- Dash Social, ~700k Reels (2026-08): best engagement RATE at 1-3 Reels a week (rate, not reach)
  (https://www.dashsocial.com/blog/how-often-should-you-post-on-instagram).
- Timing: Buffer 9.6M posts (2026-09): evenings 18:00-23:00 best, 01:00-05:00 worst; quality beats timing. India-only
  sources are vendor blogs (evening ~19:00-21:30 IST): UNVERIFIED. No evidence on minimum gap or cannibalisation.
- Conclusion: 3-6 a day is already far beyond any studied range; raising it is a test, not a known gain.

| # | Step | Done when |
|---|---|---|
| SM6 | Instagram posts-a-day range in Settings (data-driven, capped by the live limit), with originality note, plus a **measured trial** (user, 2026-11-30: "increase posts number after a detailed study on optimal posting for instagram reach metrics"). Study 2026-11-30 (below): no evidence for or against more than ~10 a week, so the app tests it on the user's own account: alternating weeks, control 3-6/day vs trial 6-8/day (cap 8), gap 90 min (2 h in the trial band), window 09:00-23:00 IST weighted to 09:00-12:00 and 19:00-22:30; at least 60 reels per arm. Metric: median per-reel reach/views at 72 h (Insights API), plus shares, saves, follows per reel and total weekly reach. Keep the higher band only if median per-reel reach falls < 15 % and weekly reach/follows rise; stop at once on a > 25 % median drop or an originality warning. Only distinct footage (6h rule). Result shown in the socials manager; the switch to the higher band waits for the user's yes. | Pacing tests at 3-6, 6-8 and above the live limit; trial arm assignment and decision-rule tests on synthetic insights. |
| SM7 | Instagram Story output: teaser-of-new-reel and going-live story, own queue and count, shown in the manager. | Mocked API tests; first real story only with the user's yes. |
| SM8 | YouTube post drafts: text + image made after each new upload; "Open YouTube Studio" with text copied. | UI flow test; nothing posted automatically. |
| SM9 | Manager shows all socials (YouTube Shorts/videos/post drafts, Instagram Reels/Stories) with per-platform counts per day. | List tests. |

| SM10 | **Going-live announcements** (user, 2026-11-30: "when starting live - automatic updates can be pushed as stories to socials like instagram as stories and youtube as posts, facebook as posts and stories as well"). When the first stream output is live and stable (e.g. 60 s, never before, never in the go-live path, never delaying or failing the stream): Instagram Story, Facebook Page post + Page story, YouTube post (draft + one click while the Posts API is partner-only; YouTube already notifies subscribers of the live itself). Per-platform switches and a text/image template (title, game, link) in the socials manager; each announcement once per stream; skipped with a plain reason when a token lacks a permission (Facebook needs `pages_manage_posts`; Page stories API: UNVERIFIED, check at build). Requested feature: ON by default, but the first real announcement waits for the user's yes (real posts rule). | Mocked tests: fires once after live is stable, never before; a stream that fails to start posts nothing; an API error never touches the stream. |

| SM11 | **Instagram gap 3 h** (user, 2026-11-30: "for instagram after all the no-repeat and duplicate fixes - a post should go in 3 hours apart"). `pacing.minGapMinutes` 180 once 6h is live. In the 09:00-23:00 window that allows at most 5 reels a day; the SM6 trial band (6-8) then needs a wider window or is dropped (user's choice). | Pacing test: no two reels < 180 min apart. |
| SM12 | **A story for each reel**: when a reel posts, a story with a 9:16 teaser of it (the API cannot reshare a reel to a story with the tap-through card: UNVERIFIED; teaser video instead). | Mocked test: one story per posted reel. |
| SM13 | **CODM news/leak stories**: only from sources the user names, credited, never copied media (originality and copyright); text-card stories made here. Source list as data; each story needs the user's one click until the sources are trusted. | Source list + render test. |
| SM14 | **Supporting followers and followed accounts**: the Instagram API has no way to reshare other people's stories, and mentions/tags in API stories are UNVERIFIED (likely not available). Offer: the manager lists recent stories that mention the user (mention webhooks: UNVERIFIED) and opens the Instagram app on one click; no automatic reshare. Account names stay in local data only. | Flow test with placeholder names. |
| SM15 | **Kill snaps while live**: on a live kill (live clipper moment), one still frame (or a 3-5 s clip) from the replay save with a random realism look, posted as a story with "live now" text. Live budget: CPU only, below-normal priority, one at a time, at most N an hour (data), never while the quality timeline shows lag; it never touches the stream. Measured on a loopback test first (Phase 1 rule). | Loopback: no change in late/skipped frames with snaps on; rate-limit and lag-pause tests. |

## High performance mode rework (user, 2026-11-30: "turning it on at an earlier stage found to slow Ujwalam more. needs a detailed check and proper rework")

Read-only findings (confirmed in code): the switch is visual only. `theme.cpp` `setEffects` emits the same
`notifier()->changed()` as a full theme switch, and `qml_bridge.cpp` fans that into `changed`, `fxChanged` and
`lookChanged`, so one toggle re-runs about 1,900 theme bindings (`Theme.c` 863, `sp` 439, `ty` 273, `family` 294),
each read building a fresh map (`colors()` etc.). Decorations are torn down and rebuilt by Loaders; shadows stay
created (only hidden). Polling, previews and pages are unchanged, so there is no steady saving. Going live/stopping
fires `fxChanged` again even when fx is already plain. Logged GUI blocks (2026-11-28/29, up to 5.3 s) come mostly from
`ui/api/status`, `ui/api/flags` and bindings; the link to the toggle is UNVERIFIED (effects changes are not logged).

| # | Step | Done when |
|---|---|---|
| HP1 | Log effects/on-air changes; probe counts GUI blocks and the longest | a log line per toggle; probe output |
| HP2 | `setEffects` emits only `fxChanged` (+ own `motionChanged`); `setOnAir` only when fx really changes | no `Theme.c/sp/ty` re-evaluation on a toggle (eval counter); toggle block < 50 ms on Settings |
| HP3 | Cache the token maps; rebuild on theme load only | theme switch block < 200 ms |
| HP4 | No decoration items in plain (Loaders, not `visible:`) | lower item count in plain on a fixed page |
| HP5 | Real savings: slower cosmetic status/flags polls (live-health polls stay fast), slower preview refresh, lazy pages | studio CPU and GUI-block count lower with the mode on than off |
| HP6 | Fixed headless scenario (start, Settings, toggle x5, mock live, stop) in both modes | performance <= full on every metric |

Risks: a property left on the wrong signal shows stale colours (test every theme in all three modes); stream/encode
priority is never touched (UI only).

## User answers 2026-11-30 (after approval)

- Reels a day: "8 - 10 reels a day" (replaces the SM6 trial). Open: gap and window (2 h over 08:00-02:00 as a start,
  then the audience's online hours from Insights; or 3 h around the clock). Supply-limited by the 6h no-repeat rule.
- Story sources: "official codm and other leakers and other codm news and other mobile gaming and pc gaming news, memes,
  gameplays - with credits of course and let them know that the user is supporting them as well". Open: reposting
  others' media is copyright infringement even with credit, and hurts the originality score; proposed safe version:
  text-card stories in the user's words with "via @source" credit; media only where the owner's terms allow.
- Resharing: "automatic sharing required". Instagram's API has no reshare of others' stories; unofficial automation
  breaks Instagram's terms (ban risk) and is not built. Proposed safe automatic version: when an account mentions the
  user in its story, the mention notice (messaging API, UNVERIFIED) is reposted to the user's story with credit.
  Unsolicited "supporting you" messages or tags are not built (spam rules; the API cannot message people first).

- Window (user, 2026-11-30): "can be posted around the clock. when posting use hashtags for reaching maximum countries.
  at the time posting the country or section of the world which has most viewers and awake should be targeted".
  SM16: 8-10 reels a day around the clock (about 2.4-3 h apart). Each slot targets the region that is awake and holds
  the most of the user's viewers at that hour: audience country/city split and online hours from Instagram Insights
  (follower demographics need 100+ followers: UNVERIFIED), refreshed weekly; until read, a data table of time zones.
  Caption language/hashtags chosen per target region (a few relevant tags, not dozens; hashtag counts as data,
  status proposed); the post time itself cannot be geo-targeted by the API, so targeting = timing + text.
  Done when: slot-to-region tests on synthetic Insights; tag set per region from data.

Order: after Phase 1 (lag) and the 1.0 must-haves; ST1-ST3 and the project tidy first (disk space is a live risk:
recordings need about 7.5 GB an hour).
