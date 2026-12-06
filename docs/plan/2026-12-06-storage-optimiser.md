# Storage optimiser in Ujwalam (plan, 2026-12-06)

Status: approved by the user 2026-12-06 ("Yes, build it"), not started. Queued after D491 c and the Creation menu.

## Why

User, 2026-12-06: "there is a large pile of data keeps on building as part of Ujwalam project, in the build folder,
install folder and data folder as well. Ujwalam needs to have a storage optimiser or you can let me know when these
files can be cleared up once it's not needed anymore".

Measured 2026-12-06: the app data folder held about 42 GB, of which clips were 28 GB and posting 6 GB.
Dev leftovers came to about 109 GB (scratch test output, installer sandboxes, old builds, old dist zips, one merged
worktree). Those were deleted with the user's yes on 2026-12-06.

## What to build

Extend the existing Settings > Storage page; check what it does first, and reuse it.

1. **What uses space:** sizes by kind (raw recordings, replay files, clips, posting renders, caches, models, logs,
   backups), each with a plain one-line explanation.
2. **One-click cleanup per kind**, with what it frees shown before the click (no "are you sure", D332):
   - posted clips older than N days;
   - raw recordings that are already clipped;
   - render leftovers and temp files;
   - old caches.
3. **Optional automatic cleanup** with the user's limits (keep N days, keep at most X GB). Runs off air only.
4. **Never deleted:** unposted favourites, held posts, anything not yet clipped or posted, models in use, settings,
   and the learning store.
5. A log line per cleanup (what, how much), with no file names that carry private names in committed evidence.

## Rules kept

- Heavy file scans run off air at low priority (resource limits).
- Feature ships ON (requested feature), with a visible toggle for automatic cleanup.

## Dev-side note (not the app)

Agent scratch, installer sandboxes and old dist builds keep growing. At each session end, list scratch folders older
than 7 days and old dist builds, and ask the user before deleting.

Open worktrees with uncommitted work, kept 2026-12-06 for the user's decision:
- capture-audio-off
- a4146c
- popup-click-steal
- codex-theme-stage
- feat-x-autopost
- ui-defects

Unmerged worktrees, kept:
- r1-speed-stages
- r1-beatdrop-ghosting
- r1-elements-e5
- float-self-open
- a5f747
- a8b4af
