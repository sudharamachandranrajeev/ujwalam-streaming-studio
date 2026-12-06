# Storage optimiser (D497), 2026-12-06

Tests use a temp data root under the project scratch folder only. No real install data, no %LOCALAPPDATA%.

- `node --test tests/storage-optimiser.test.mjs tests/studio-storage.test.mjs`: 18 of 18 pass (8 new, 10 existing).
- New tests cover: sizes and plain words per kind and off-air-only measuring; recordings (processed goes; pending marker,
  unreadable marker, labelled, unclipped, clip job waiting stay); posted clips (posted and ledger-uploaded go; unposted,
  held, queued, recent, unreadable ledger stay); replays, kill-snap leftovers, temp, old caches (old only); never-removed
  sentinels (models, backups, settings, learning store, profile, footage ledger, outside file) through every clear and the
  tidy; refusals while live, recording or state unreadable; automatic cleanup on by default and off with the switch; the
  limits route validation, keep days obeyed, and the size cap clearing a 1.1 GB replay but not a fresh one or any unposted reel.
- The log lines hold category, count and bytes only (a test asserts no path in them).
- QML: `tests/studio-qml-settings.test.mjs` Storage test (all 14 rows, no button for models or backups) passes headless
  against a studio built in the worktree.
- Layout at 1100x680 and 1920x1080, light and night: `tests/studio-qml-layout.test.mjs`, 29 of 29 pass (all Settings pages incl. Storage, 1100x680 and 1920x1080, light and night).

## Review fixes (same day)

`node --test tests/storage-optimiser.test.mjs tests/studio-storage.test.mjs`: 28 of 28 pass. Ten new tests in
"storage optimiser review fixes" (packages with the real object-shaped queues, unreadable queue, size limit with the recordings
switch off and models not counted, a "make clips?" ask and an unreadable queue, a stream starting mid-tidy, replay names and
saves.jsonl, "Free X" for recordings limited to the shown list, no temp kind, the shared lock, the QML pause before saving).
Run against the code before the fixes, 13 of 18 tests in the file failed (the new ones, and the ones whose fixtures changed
to the real shapes). Fixtures use the real object-shaped queue files. The temp kind is gone.
