# Evidence: Track A — Elements Live Data Fixes (2026-12-08)

## Scope

Production live-data fixes for the Ujwalam element library (1.0.13 Track A):

1. **`system.livestate` production wiring** (`services/studio-ui/launch.mjs`)
2. **`now-playing` production wiring** (`app/host/overlay/child.mjs`, `services/elements/index.mjs`, `services/studio-ui/music-routes.mjs`, `services/studio-ui/server.mjs`)
3. **Element fixes** (`services/elements/events.mjs`, `services/elements/index.mjs`, `services/overlay-server/pages/ujwalam-elements/elements.js`, `services/overlay-server/pages/ujwalam-elements/index.html`, `registry/presets/element-ticker-social.json`, `registry/presets/element-goal-kick-thin.json`, `app/studio/qml/ElementsPanel.qml`)
4. **Direct YouTube API live stats alongside Streamer.bot** (`services/platform-connect/youtube-control.mjs`, `services/event-core/counters.mjs`, `services/event-core/api/service.mjs`)

## Design Choices

- **Live state (`system.livestate`)**: `live.set` remains restricted to the `system` role in `services/event-core/api/methods.mjs` (preserving all action-gate security tests). `createLiveStateSync` in `services/studio-ui/launch.mjs` observes `outputs.status` from `superviseHost` (every 2 s) and calls `live.set` (`'live'` / `'offline'`) with `coreTokens.system` immediately on state transition and every 5 s while unchanged (keeping event-core's 15 s staleness window fresh). Failures when event-core is absent or offline are caught safely with no unhandled rejections, and it works under `UJWALAM_HEADLESS=1`.
- **Now playing (`element-now-playing`)**: Bridged via `<dataDir>/elements/now-playing.json` (`NOW_PLAYING_FILE`, `writeNowPlaying`, `readNowPlaying`) and `createMtimeCache` in `app/host/overlay/child.mjs` (zero-latency stat invalidation, no extra IPC or console windows). `services/studio-ui/music-routes.mjs` updates `now-playing.json` whenever `music.status` is read (`GET /ui/api/music`, scene music edits, and `musicRoutes.syncNowPlaying()` triggered on `scenes.activate` in `services/studio-ui/server.mjs`). `nowPlayingOf` accepts both legacy strings and `{ title, artist, playing }`, emitting `{ label, title, artist?, disc }` and hiding cleanly when stopped.
- **Element fixes**:
  - `services/elements/events.mjs`: formats `row.detail` for `alert.superchat` (`$5.00`, `€`, `£`, `₹`, `¥`, etc. or `CUR amount`), `alert.resub` and `alert.membership` (`1 month` / `N months`), and adds `alert.redemption` (`redeem` / `redeemed`, cleaned reward name in `detail`).
  - `services/overlay-server/pages/ujwalam-elements/elements.js` & `index.html`: preserves `e.platform` on `text-label` (applies `pf-<platform>` class), preserves `it.platform` on `ticker` items (applies `item pf-<platform>` + platform icon in both `scroll` and `rotate` modes), preserves `artist` on `now-playing`, and adds CSS tokens for `instagram`, `tiktok`, and `x`.
  - `services/elements/index.mjs`: `profileHandles()` falls back to `profile.links?.discord` when `profile.handles?.discord` is unset (still rejecting placeholders and URLs); adds `platform` and `counter` to `EDITABLE` (enabling editing on `element-goal-bar` and `platform` on `element-cta-pill`).
  - `registry/presets/element-ticker-social.json`: uses `platforms: ["twitch", "youtube", "kick", "discord"]` with `colourMode: "platform"` and gracefully falls back to its preset `messages` when profile handles are empty (while keeping E6 migrated `overrides.platforms` hide-when-empty behaviour intact).
  - `registry/presets/element-goal-kick-thin.json`: added Kick follower goal preset (`platform: "kick"`, `counter: "followers"`).
  - `app/studio/qml/ElementsPanel.qml`: added Platform (`Twitch` / `YouTube` / `Kick`) and Counter (`Followers` / `Subscribers`) selectors in the Edit drawer for editable fields.
- **Direct YouTube API stats**: Added `channelStats()` (`channels?part=statistics&mine=true`, 1 quota unit, 60 s cache, respects `hiddenSubscriberCount`) to `services/platform-connect/youtube-control.mjs`, and `createYoutubeSubscribersReader` + optional `readDirect(platform, counter)` to `services/event-core/counters.mjs`. Direct API fills/overrides `youtube.subscribers` with `source: 'api'` while Streamer.bot `GetGlobal` stays the source for Twitch/Kick and fallback for YouTube. Wired in `services/event-core/api/service.mjs` only on real runs (`opts.chatExtras` truthy; never in mock or headless tests).

## Verification

### Automated tests

1. `node --test tests/elements-live-data.test.mjs tests/elements-e5.test.mjs tests/elements-e6.test.mjs tests/elements-scheduler.test.mjs tests/music-routes.test.mjs tests/youtube-control.test.mjs`
   - **PASS**: 78 / 78 tests passed, 0 failed.
2. `node --test tests/event-core-counters.test.mjs`
   - **PASS** on all 10 unit tests including the 2 new mocked tests (`youtube channelStats: caches >= 60 s and handles hidden subscriber counts` and `direct YouTube API stats alongside Streamer.bot GetGlobal fallback`).
   - Note: 1 pre-existing test (`overlay server: counters.json serves the latest counts only while the flag is on`) requires the gitignored `legacy/` directory which is absent in this isolated worktree.
3. `tests/elements.test.mjs`
   - Updated with the same Track A assertions; cannot run inside this isolated worktree because gitignored `node_modules/` (`ajv`) is absent here (all Track A assertions were executed and verified in stdlib-only `tests/elements-live-data.test.mjs`).
4. `npm run lint` (`node tools/lint.mjs`)
   - **PASS**: `lint: 0 finding(s), 43 allow marker(s)`.

## Status

- Live-stream verification: **UNVERIFIED** (pending real stream test after merge).
