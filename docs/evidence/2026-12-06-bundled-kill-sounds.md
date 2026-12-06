# 2026-12-06 — Bundled CC0 kill sounds pack + custom override serving

Branch: `subagent-Kill-Sounds-Bundler-self-b36bac27`.
Status: **done** in repo data, packager allowlist, overlay static server, help topics, and tests.

## What was built

1. **Bundled CC0 1.0 audio pack (`data/audio/kill-sounds/`)**:
   - Bundled all 17 `.ogg` files (`hit-01..03`, `kill-01..03`, `multi-2..4`, `streak-01..03`, `death-01..03`, `win-01`, `loss-01`) alongside `manifest.json` and `LICENSE-CC0.txt`.
   - Verified every `.ogg` file's SHA-256 against `manifest.json` (17/17 match).
   - Recorded author (`Kenney Vleugels (Kenney.nl)`), CC0 1.0 Universal licence, source pack URLs, filenames, and all 17 SHA-256 hashes in `docs/third-party-notices.md`.
   - Added `*.ogg binary` to `.gitattributes`.
2. **Packaging allowlist & integrity (`tools/package/manifest.mjs`, `tools/package/build-alpha.mjs`, `tests/package-alpha.test.mjs`)**:
   - Added `KILL_SOUNDS` (pinned SHA-256 map for all 17 `.ogg` files) and `KILL_SOUND_META` (`manifest.json`, `LICENSE-CC0.txt`) to `REPO_FILES` in `tools/package/manifest.mjs`.
   - Added `ogg` to the `FORBIDDEN` media-extension rule in `tools/package/manifest.mjs` while exempting `KILL_SOUNDS`, so the 17 pinned kill sounds ship cleanly while arbitrary `.ogg` files remain rejected by both `allowProblems` and `forbiddenProblems`.
   - Added `KILL_SOUNDS` staged SHA-256 verification to `tools/package/build-alpha.mjs` and a dedicated test in `tests/package-alpha.test.mjs`.
3. **Static serving & user overrides (`services/overlay-server/kill-sounds.mjs`, `services/overlay-server/static.mjs`, `services/overlay-server/index.mjs`)**:
   - Added stdlib helper `services/overlay-server/kill-sounds.mjs` listing sounds across the 7 groups (`hit`, `kill`, `multi`, `streak`, `death`, `win`, `loss`) with optional overrides from `dataDir/sounds/kill-sounds/`.
   - Validates basenames strictly (`.ogg`/`.wav`/`.mp3` only, no slashes, colons, NUL bytes, `..`, or dotfiles) and rejects symlinks and path escapes (`403`).
   - Wired `/_ujwalam/kill-sounds/manifest.json` and `/_ujwalam/kill-sounds/<name>` into `services/overlay-server/static.mjs` (preferring user overrides, falling back to the bundled CC0 pack) and passed `dataDir` through from `services/overlay-server/index.mjs`.
4. **In-app Help (`data/help/topics.json`)**:
   - Appended the `kill-sounds` topic in plain words explaining the 17 bundled sounds and how to override or extend them in `data/sounds/kill-sounds/`.

## Verification

- `npm run lint`: 0 finding(s)
- `node --test tests/help-topics.test.mjs`: 8/8 passed
- `node --test tests/kill-sounds.test.mjs tests/package-alpha.test.mjs` (run outside sandbox because Windows loopback sockets and WMI process queries in `Install-Ujwalam.ps1` are blocked in sandbox): 24 passed, 0 failed, 3 skipped (prebuilt `ujwalam-studio.exe`/`ujwalam-start.exe`/`UJWALAM_PACKAGE_E2E=1` suite gates).
