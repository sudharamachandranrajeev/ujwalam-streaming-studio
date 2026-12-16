# Recordings deleted once processed, Reels queue oldest first, proof of posts (D530)

Date: 2026-12-13. Result: **PASS** for the unit and integration tests below. The live behaviour (a real clip job
followed by a real delete, a real Reels post, real API checks) is **awaiting live test**.

Recording names below use the placeholder prefix `alpha-`. No captions, hashtags, channel names or ids appear here.

## 1. Bug 1: recordings never deleted

### Root cause (read-only check of the live data folder)

- The clip job records (`clips/jobs.jsonl`) and the long-video files (`clips/runs/<run>/long/long.json`) name the
  recordings folder from before it was moved. The file identity (size, device, inode, mtime) still matched, but the
  path did not exist, so every recording was kept as "file gone", and the long-video retry never ran.
- Four recordings never got a clip job at all (25 Nov, 27 Nov, 8 Dec, 9 Dec). Why: UNVERIFIED.
- The old dry run (before this change) said: would delete 0, keep 26.

### New dry run against the real folder (read only)

```
node services/studio-ui/recording-cleanup.mjs --dry-run --data <data>/core --recordings <recordings folder>
```

Output (folder trimmed; nothing was changed):

| File | Action | Size (GB) | Why |
|---|---|---|---|
| alpha-20261122-115949 H / V | KEEP | 31.19 / 15.67 | kept for labelling |
| alpha-20261124-202332 H / V | LATER (Wed 16 Dec) | 10.07 / 5.06 | long video failed its check (yuv444p) |
| alpha-20261125-202128 H / V | CLIP | 14.34 / 7.20 | never clipped: first clip job |
| alpha-20261127-212940 H / V | CLIP | 0.01 / 0.01 | never clipped: first clip job |
| alpha-20261129-121230 H / V | LATER (Wed 16 Dec) | 46.41 / 23.32 | long video failed (file in use) |
| alpha-20261130-203816 H / V | RETRY | 18.74 / 9.42 | clip job failed: try 1 of 2 |
| alpha-20261205-142056 H / V | LATER (Wed 16 Dec) | 5.75 / 5.75 | long video step did not finish |
| alpha-20261205-190131 H / V | RETRY | 3.88 / 4.82 | clip job failed: try 1 of 2 |
| alpha-20261206-132142 H / V | RETRY | 3.82 / 4.75 | clip job failed: try 1 of 2 |
| alpha-20261208-170546 H / V | CLIP | 3.27 / 4.07 | never clipped: first clip job |
| alpha-20261209-163917 H / V | CLIP | 3.09 / 3.84 | never clipped: first clip job |
| alpha-20261213-190109 H / V | LATER (Wed 16 Dec) | 2.43 / 3.02 | long video step did not finish |
| alpha-g-20261205-142056 | LATER | 0.01 | goes with its H |
| alpha-g-20261208-170546 | CLIP | 5.40 | goes with its H |

```
dry run: would delete 0 file(s), 0.00 GB now; 9 get their first clip job, 6 a clip job tried again, 9 wait their 3 days, 2 kept. Nothing was changed.
```

Nothing is deleted on the first sweep. After the update the studio clips the unclipped recordings by itself (off
air, nothing else running), deletes each once its jobs finish well, and deletes the "LATER" ones after 16 Dec unless
the user presses Make long video again. The 22 Nov recording stays (Keep for labelling).

## 2. Bug 2: Reels queue showed past times as "Waiting to post"

### Root cause (read-only check of `posting/instagram-queue.json`)

- 243 items: 103 done, 13 dropped, 127 waiting. 44 waiting items were past their planned time: 29 failed at upload
  with Meta `ProcessingFailedError` (recorded as a graph error), 5 network errors, 10 never tried.
- The 2026-11-27 fairness sort put every job with a retry time behind all untried due jobs. Posting runs at about 4
  a day (why: UNVERIFIED), slower than the plan, so the retried jobs never came round.
- The list showed the planned time, already in the past, instead of the real next try.

### Failed versus posted files (`ffprobe -threads 1`, read only)

| | Failed (ProcessingFailedError) | Posted |
|---|---|---|
| Container | MP4, moov at the front, edit lists present | same |
| Video | H.264 Main 4.2, 1080x1920, 60 fps, about 14 Mbps | same |
| Audio | AAC 48 kHz stereo, about 162 kbps | same |
| Median size / length | 66.9 MB / 39.3 s | 51.2 MB / 30.2 s |

Two breaks of Meta's Reels spec (edit lists, audio above 128 kbps) are in posted files too. Failed files are larger
and longer, but there is no clean threshold. Cause: UNVERIFIED. Fix: the next try after a processing failure sends a
cleaned-up copy (video copied, audio AAC 128 kbps 48 kHz stereo, no edit lists, moov at the front); after 2 such
failures of the same file it is failed with plain words and a "Try again" button. Whether the copy is accepted:
UNVERIFIED (no real post was made).

The 5 network-error items: covered by the test "the 5 network-error jobs go first, oldest first, then the untried",
which shows they are tried again in order, one per pass with the gap.

## 3. Proof of posts and the Posting plan

- Read-only checks: YouTube `videos.list` (upload status, privacy, publish time), Instagram Graph media by id
  (permalink). Both use the sign-in the code already has. No real API call was made in this work: all checks ran
  against fakes. Live checks: UNVERIFIED.
- More > Scheduled posts: Posting plan card per platform; status line "Posts planned until <day> · N failed";
  task-bar notice for a failed or missing post that says what to do. The QML was not rendered here (studio shell not
  built in this worktree): UNVERIFIED on screen.

## 4. Commands and results

Each file was run alone, low priority:

```
UJWALAM_HEADLESS=1 nice -n 19 node --test --test-reporter=spec tests/<file>.test.mjs
```

| Test file | Pass / total |
|---|---|
| recording-cleanup | 42 / 42 |
| record-clips | 59 / 59 |
| storage-optimiser | 21 / 21 |
| studio-storage | 10 / 10 |
| clips-again | 9 / 15 (6 skipped: Qt not found) |
| posting-instagram-d530 (new) | 14 / 14 |
| posting-instagram | 35 / 35 |
| posting-instagram-errors | 15 / 15 |
| posting-instagram-pacing | 14 / 14 |
| posting-proof (new) | 9 / 9 |
| studio-ui-schedule-manager | 6 / 6 |
| posting-auto-chain | 16 / 16 |
| posting-auto-d375 | 51 / 51 |
| posting-auto | 14 / 14 |
| studio-ui-posting-auto | 8 / 8 |
| posting-e2e | 69 / 69 |
| instagram-winners | 20 / 20 |
| posting-stories | 27 / 27 |
| posting-packages-kept | 10 / 10 |
| posting-pt3-actions / pt4-growth / pt5-settings | 9 / 9, 17 / 17, 12 / 12 |
| molten-stone-theme / rareui-slice1 | 7 / 7, 6 / 6 |
| studio-qml-posts, studio-qml-schedule-manager | 0 run (studio shell not built) |

## 5. Not checked (UNVERIFIED)

- A real clip job followed by a real delete on the real folder (not run on purpose).
- A real Reels post with the cleaned-up copy; real YouTube and Instagram read checks.
- The QML views on screen (headless probes skipped: shell not built).
- Why four recordings never got a clip job; why Meta refuses some files; the 4-a-day posting rate.
