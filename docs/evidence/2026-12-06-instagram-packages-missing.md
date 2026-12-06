# 2026-12-06 — Instagram posts failed "The package was not found" (16 post copies removed while queued)

Decision: D498 (`docs/plan/2026-10-29-v1-decisions.md`). Status: root cause VERIFIED from live data (read only) and
code history; posting-side fix and recovery op tested; storage-side fix handed to the storage optimiser branch.
Placeholders: `<data>` = the install's `data\core` folder; `<home>` = the user's profile folder. No live file was
written; nothing was posted; the recovery op was not run against the live data.

## Symptom

After the 1.0.8 install (2026-12-06 12:15), 13 Instagram jobs failed at 12:18-12:19 with `unknown-post` ("The
package was not found", `services/posting/instagram-queue.mjs` `pass`: `store.get(id)` is null). 3 more jobs still
wait on the same condition. All 16 have a ledger entry `uploaded` (YouTube video id set, uploaded 2026-11-22..24),
but the package folder the entry names no longer exists.

## Root cause

`services/studio-ui/storage.mjs` (storage manager, D469; packages tidy made hourly and "at once" in D480) reads the
queues with:

```js
const queueItems = (f) => { if (!existsSync(f)) return []; const j = readJson(f); return Array.isArray(j?.items) ? j.items.filter(isPlain) : null; };
```

Both real queue files keep `items` as an **object keyed by post id** (`instagram-queue.mjs` `createInstagramQueue`
`items: {}`; `auto-chain.mjs` upload queue likewise). So `queueItems` returned `null` for both, `postingView` turned
that into `[]`, and:

- `pendingIds` was empty, so the `queued` guard never fired;
- `igUsed = ig.length > 0` was false, so the `instagram-not-posted` guard never fired;
- the packages rule did not check `ledgerOk`, so the unreadable queues did not fail closed either.

Every package whose ledger entry was `uploaded` with a video id (and, before 2026-12-04, already published) was
removed, whatever Instagram still had queued. The tests (`tests/studio-storage.test.mjs`) wrote the queues as arrays,
which hid it. The run-folder rule was saved by accident: `ledgerOk` was false there, so every run read `post-waiting`.

Not the cause (checked): `delete-uploaded.mjs` and `recording-cleanup.mjs` remove clips-folder files and recordings
only, never package folders; the Instagram queue was filled on 2026-11-26 (before every removal), not on 12-04; the
D481 move left ledger dirs pointing at the install data folder (the tidy found and removed them there).

## Evidence

1. Queue file shape (live, read only):

```
> node ig-bk.cjs <data>\..\backups\settings <data>\posting
20261127T0616398 igArr false ig {"done":1,"waiting":71,"posting":1} upArr false up {"done":263,"queued":1} ledger {"uploaded":263,"approved":1}
...
20261201T2110534 igArr false ig {"done":57,"failed":16} upArr false ...
20261203T2140097 igArr false ig {"done":61,"failed":13,"waiting":98} ...
LIVE igArr false ig {"done":69,"failed":13,"waiting":105} upArr false up {"done":268} ledger {"uploaded":268,"approved":110}
```

`igArr false` / `upArr false`: `items` is never an array, in any snapshot from 2026-11-27 to today.

2. The storage tidy's own log, `<data>\storage\cleared.jsonl` (the only removal log; no `queued` or
`instagram-not-posted` keep reason ever appears):

```
{"category":"packages","removed":219,"freedBytes":13969308791,"kept":{"not-published-yet":44,"not-uploaded":1},"auto":true,"at":"2026-12-02T07:22:32.219Z"}
{"category":"packages","removed":1,  ...,"kept":{"not-published-yet":43,"not-uploaded":46},"auto":true,"at":"2026-12-02T08:22:43.721Z"}
{"category":"packages","removed":43, ...,"kept":{"not-uploaded":115},"auto":true,"at":"2026-12-03T21:41:32.298Z"}
{"category":"packages","removed":3,  ...,"kept":{"not-uploaded":112},"auto":true,"at":"2026-12-05T18:14:54.278Z"}
{"category":"packages","removed":2,  ...,"kept":{"not-uploaded":110},"auto":true,"at":"2026-12-06T12:15:14.440Z"}
```

3. The 16 lost jobs were in the Instagram queue before every removal (history across the 10 settings backups,
w = waiting, p = posting, f = failed; all enqueued 2026-11-26T06:58):

```
e8d67c84aec0c6f3.youtube-shorts failed unknown-post  publishAt 2026-11-23 |hist wwwwwwwfff
...  (13 failed, publishAt 2026-11-23 .. 2026-12-01)  -> removed 2026-12-02 07:22 (published, 219 removed)
105ce43a9825250e.youtube-shorts waiting               publishAt 2026-12-02T15:00 |hist wwwwwwwfww
62a62ec9f4110de4.youtube-shorts waiting               publishAt 2026-12-02T21:00
4cc571d29a6cc6de.youtube-shorts waiting               publishAt 2026-12-03T04:00 -> kept "not-published-yet" on 12-02, removed 2026-12-03 21:41 (43 removed)
```

Runs: `practice-h-20261109-234443`, `alpha-20261111-211046`, `alpha-20261112-190716`, `alpha-20261114-174508`,
`alpha-20261118-192145`, `alpha-20261119-190026`, `alpha-20261120-190644`.

4. Code history: `git log --format='%h %ad %s' -- services/studio-ui/storage.mjs` -> 91f50b89 (2026-12-01, ST1-ST4,
D469) introduced `queueItems` with the array-only read; f777fdb9 (2026-12-04, D480) set `afterDays` 0 and the hourly
tidy; no later commit changed the read.

5. Tests that fail on the old code (new file `tests/posting-packages-kept.test.mjs`, run with the old storage read and
old `instagram-queue.mjs`; the first test then read the queue through storage's `queueItems`, now through
`queueEntries`). On this branch the two storage tests run as `todo` until storage.mjs adopts `queueEntries`:

```
> node --test tests/posting-packages-kept.test.mjs        (UJWALAM_HEADLESS=1, temp root in the scratch folder)
  ✖ the queue files as the app writes them (items keyed by id) are read, ids from the key too
      TypeError: Cannot read properties of null (reading 'length')
  ✖ uploaded on YouTube but an Instagram job waiting or failed, or a YouTube job queued: kept; posted everywhere: removed
      AssertionError: an Instagram job is waiting for it   actual: false  expected: true
  ✖ a queue file that cannot be read keeps every post copy
      actual: 4  expected: 0          (a broken queue file let every copy go)
  ✖ sync adds a job only when the package still has its video
      actual: 2  expected: 1
  ✖ a job whose package is gone fails as package-missing (the ledger knows it), not unknown-post
      actual: { skipped: 'unknown-post' }  expected: { skipped: 'package-missing' }
```

UNVERIFIED: what put the 13 failed jobs back to `waiting` with `dueAt` 2026-12-04T09:47:06-16 (attempts 0, reason
cleared, container id kept: the shape of `queueInstagramNow`, i.e. the Retry / "Post now" route or `cli.mjs instagram
post`). No log line names it. It only resurfaced the loss; it did not cause it.

## Fix (D498)

- Shared reader `services/posting/queue-entries.mjs` `queueEntries(json)`: accepts the object shape (id from the key
  when missing) and a list; anything else -> null (unreadable, fail closed). The storage optimiser branch adopts it in
  `storage.mjs` (and makes the packages rule fail closed when a queue or the ledger cannot be read). The storage
  behaviour test in `tests/posting-packages-kept.test.mjs` is marked todo until then.
- Posting side (`instagram-queue.mjs` `sync`): a clip gets an Instagram job only while its package has its video
  (`store.media(id, 'video')`); otherwise it is not added and the pass logs "N clip(s) not added to the Instagram
  queue: their post copy is missing".
- A job whose package is gone while the ledger knows the post now fails as `package-missing` with plain words that
  name the fix (Instagram pass and the YouTube upload loop in `auto-chain.mjs`), not the vague `unknown-post`.
  `createPostStore` gains `missing(id)`.

## Recovery (not run against the live data)

`node services/posting/cli.mjs repackage-missing [--apply] [--requeue] [--data-dir DIR]`
(`services/posting/repackage-missing.mjs`). Without `--apply` it only reads. With `--apply` (studio closed) it
re-makes each package with the normal packager (`packageUploads`) into the folder the ledger names, from the clip's
surviving copy, using a throwaway ledger so the real entry (uploaded, video id, publish time) is untouched. `--requeue`
puts the Instagram jobs that failed for it back to waiting. It never posts.

Where the copy comes from: the clips-folder files were removed after their YouTube upload, but the clip maker's run
folder copy survives. The footage ledger names it by SHA-256 (at the pre-D481 location: read at the same place under
the install data folder); the run's `published.json` names the clips-folder file it was published as (a hard link),
which gives the uploads.json row (kind, length, facts). The op stages a hard link under that name, so the clip's
times are its own.

Read-only check on the live data (`findMissingPackages`, 2026-12-06):

```
found 16 copies 16 pass music 13
e8d67c84aec0c6f3 failed run-folder refuse unknown     (short)
fe6626b627a61d9e failed run-folder refuse unknown     (montage)
0d1f0f500b7b7687 failed run-folder refuse unknown     (won-reel)
7c46c4472eccb651 failed run-folder none   none
4105b82fc1323700 .. 4cc571d29a6cc6de (12) run-folder none generated
```

- 16 of 16 have a copy with the exact SHA-256 and an exact publish record.
- 13 of 16 pass the music check (D414) from the run's render.json record (1 "no song", 12 `generated`).
- 3 have no music record anywhere (render.json has no music key for them, no sidecar survives; their run copies got a
  new creation time in the D481 move, so the legacy rule cannot apply). The packager holds them as `music-unknown`
  until the user decides; the op never guesses.
- The 12 `generated` clips carry the made-here synth bed, which the user banned from renders on 2026-12-03. They are
  already public on YouTube with it.

### User decision (2026-12-06) and the filtered check

User: make again and re-queue only the lost posts that have a music record and do not carry the made-here synth bed;
the rest stay out. `repackage-missing` now does that by default (`musicSkip`): a post with no music record of its own
(the legacy rule alone does not count) is skipped as `no-music-record`, one with the synth bed as
`made-here-synth-bed`, each with a plain reason. Skipped posts are never made and never re-queued.

Read-only run against the live data (no `--apply`; the posting folder's files had the same times and sizes before and
after; no stage folder made):

```
> node 2026-12-06-d498-check.mjs <repo> <data>        (repackageMissing({ dataDir }) with apply false)
e8d67c84aec0c6f3 skipped no-music-record music=unknown kind=short ig=failed
fe6626b627a61d9e skipped no-music-record music=unknown kind=montage ig=failed
0d1f0f500b7b7687 skipped no-music-record music=unknown kind=won-reel ig=failed
7c46c4472eccb651 kept    - music=none kind=won-reel ig=failed
4105b82fc1323700 skipped made-here-synth-bed music=generated kind=won-reel ig=failed
bb103bf0cf7da880 skipped made-here-synth-bed music=generated kind=won-reel ig=failed
46a70e209a1747ef skipped made-here-synth-bed music=generated kind=won-reel ig=failed
f770db0c18e47a97 skipped made-here-synth-bed music=generated kind=won-reel ig=failed
627a53da7c008dd1 skipped made-here-synth-bed music=generated kind=won-reel ig=failed
8e1c5fe70b04e10f skipped made-here-synth-bed music=generated kind=won-reel ig=failed
95ac9a890c6ca71b skipped made-here-synth-bed music=generated kind=won-reel ig=failed
ad8b0a74045ef6dc skipped made-here-synth-bed music=generated kind=won-reel ig=failed
93a33ac060982af8 skipped made-here-synth-bed music=generated kind=won-reel ig=failed
105ce43a9825250e skipped made-here-synth-bed music=generated kind=montage ig=waiting
62a62ec9f4110de4 skipped made-here-synth-bed music=generated kind=won-reel ig=waiting
4cc571d29a6cc6de skipped made-here-synth-bed music=generated kind=won-reel ig=waiting
found 16 kept 1 skipped 15 made 0
posting files unchanged: True
```

Result: 1 post is kept (`7c46c4472eccb651`, its record says no song). 15 stay out: 3 with no music record and 12 with
the synth bed. The 3 skipped jobs that still read `waiting` stay in the Instagram queue and will fail as
`package-missing` on their turn (plain reason, no retry); dropping them is a separate click.

## Tests

`tests/posting-packages-kept.test.mjs` (new) and the fixture update in `tests/posting-instagram.test.mjs` (the fake
store gets `media()`, as the real store has). Focused run with the fix: see the commit; storage, Instagram, auto-chain,
posting and e2e files all pass (UJWALAM_HEADLESS=1, `UJWALAM_TEST_TMP` in the scratch folder). No full CI (studio open).
