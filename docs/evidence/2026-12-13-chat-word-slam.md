# Chat Word Slam, WS1-WS3: evidence (2026-12-13)

Plan: `docs/plan/2026-12-13-chat-word-slam.md`. Decision: D522 (`docs/plan/2026-10-29-v1-decisions.md`).
Branch `feat/chat-word-slam` (worktree), based on 938ff8f8. The studio may have been live on this machine, so only
single test files and small node tools were run (no `npm test`, no `npm run ci`, no native builds, no browser, no GPU).

Status: **in progress, not done.** Unit and static checks pass; nothing has been seen on a rendered page or a real
stream yet.

## What was built

| Part | Files |
|---|---|
| Values with sources (legacy `file:line` or "proposal, UNVERIFIED") | `data/effects/word-slam.json` |
| Pure word picker (no DOM): message -> keyword job, word job or null | `services/overlay-server/word-slam-picker.mjs` |
| Director: pacing, guards slots, pause, brake, seeded styles, remove calls | `services/overlay-server/word-slam.mjs` |
| Guards: new optional budget `lanes`; lane `word-slam`; slots `word-slam-a/-b` with own regions | `services/overlay-server/guards.mjs`, `data/effects/guards.json` |
| Bridge frame `wordslam` (effects scope, as Chat Spotlight) | `services/overlay-server/bridge.mjs` |
| Overlay server wiring (onPreempt, onDecision, onBrake, bus `chat.message`, stop) | `services/overlay-server/index.mjs` |
| Page, one full-canvas layer per canvas (`?canvas=h|v`) | `services/overlay-server/pages/ujwalam-word-slam/index.html`, `wordslam.js` |
| Function 0.2.0 schema + 10 presets (Vanguard Plate parity pending) | `registry/functions/text-slam.json`, `registry/presets/word-slam-*.json` |
| Flags (ON by D522, page chat, switch live) | `data/flags.json` |
| fx test entries (both slots, unverified) | `data/effects/fx-test.json` |
| Studio: GET + add-layers route, Settings > Chat card | `services/studio-ui/word-slam-routes.mjs`, `services/studio-ui/server.mjs`, `app/studio/qml/SettingsChat.qml`, `app/studio/qml/SettingsDialog.qml` |
| Tests | `tests/word-slam-picker.test.mjs`, `tests/word-slam.test.mjs`, `tests/feature-settings.test.mjs` (list) |

The two planned presets that already targeted `text-slam` (`gg-burst`, `voice-callout-hud-bar`, empty params) now
target `^0.2.0` (nothing to migrate: their params are empty).

## Commands and results (2026-12-13, Node 26.12.1, `UJWALAM_HEADLESS=1`, one file at a time)

| Command | Result |
|---|---|
| `node --test --test-concurrency=1 tests/word-slam-picker.test.mjs` | pass 18, fail 0 |
| `node --test --test-concurrency=1 tests/word-slam.test.mjs` | pass 21, fail 0 |
| `node --test --test-concurrency=1 tests/effect-guards.test.mjs` | pass 42, fail 0 |
| `node --test --test-concurrency=1 tests/flags.test.mjs` | pass 10, fail 0 |
| `node --test --test-concurrency=1 tests/feature-settings.test.mjs` | pass 8, fail 0 |
| `node --test --test-concurrency=1 tests/fx-test.test.mjs` | pass 15, fail 0 (note below) |
| `node --test --test-concurrency=1 tests/chat-spotlight.test.mjs` | pass 17, fail 0 |
| `node --test --test-concurrency=1 tests/chat-spotlight-routes.test.mjs` | pass 5, fail 0 |
| `node --test --test-concurrency=1 tests/overlay-server.test.mjs` | pass 22, fail 0, skipped 1 |
| `node --test --test-concurrency=1 tests/registry.test.mjs` | pass 12, fail 2: pre-existing in a worktree (`legacy/` is gitignored, so every `legacySource` "does not exist on disk"); the same 2 fail on the unchanged base |
| `node tools/registry-validate.mjs registry C:/AI/Claude/Ujwalam` (legacy root = the main checkout, read only) | `OK: registry valid` |
| `node tools/lint.mjs` | `lint: 0 finding(s), 45 allow marker(s)` |
| `node tools/git-hooks/private-scan.mjs scan-files --profile <main checkout profile> <33 changed files>` | 33 items scanned, no hits |

Note on `fx-test.test.mjs`: it has two small ffmpeg cases (3 s, 192x108 synthetic flicker clips) that run when ffmpeg
is on the PATH, without `-threads 1`. They ran here. They are tiny, but they break the "ffmpeg only with -threads 1"
limit for this session; the test file should pass `-threads 1` (follow-up, not changed here).

Not run (blocked on this machine while the studio may be live; must run later): `npm run ci` (full), `npm test`,
the Qt suite `tests/studio-qml-settings.test.mjs` (needs the built studio shell; SettingsChat.qml changed),
`fx test` on the page (needs the host), and the pre-commit hook (it runs `tools/ci.mjs --quick`, which includes
`build-host` and `build-studio`, both native builds).

## What the tests show

- Picker: legacy scoring (length up to 10, ALL CAPS +6, a letter three times +4), stopwords, keywords anywhere with
  or without `!` (first mention wins), keyword commands (`!gg`) show and other commands never; links, @mentions,
  #channels, emotes (event emote names and `:code:`), bare numbers never pop; control, zero-width and bidi
  characters stripped first; 16-character cap (15 + ellipsis); blocked terms, personal details and blocked senders
  give no pop; only the one word is returned; ties broken by the seeded rng.
- Director: 900 ms between pops, 2 at once (slot b while a is on), queue of 4 drops the oldest, words older than
  4 s dropped, 4 s per viewer, flag off clears and switching back on works, sound flag off sends no sound, brake 2
  clears and pauses, an admitted takeover pauses for its length, preemption sends `off`, the lane keeps word slam off
  the shared budget and caps it, styles never repeat within 3 and repeat exactly with the same seed, the sender never
  travels in a frame.
- Data: slots never overlap; H slots clear of the CODM HUD zones and the spotlight band; V slots inside the safe area
  (top 220, bottom 420, right 140 px of 1080x1920) and clear of the spotlight and clutch bands.
- Page (static): no innerHTML or similar, no remote URLs, no colour literals (tokens only), entrance cap 580 ms,
  exit cap 380 ms, sound only when not V, not manual clock and brake < 2, loopback feed only, CSS for every style.

## UNVERIFIED / gaps

1. **Nothing rendered yet.** The page has not been opened in a browser or the host; looks, fit of long words, the
   particle accents and the WebAudio sounds are unchecked. The manual-clock hook (`window.__wordSlamTest`) exists
   for the fx test but was not driven.
2. **Masked swear vs blocklist.** The shared blocklist (`data/moderation/blocklist.json`) drops any
   message with that swear in the event core, before Word Slam sees it. So "F*CK!" never shows unless the user
   changes the blocklist. The keyword stays in the data (user answer 1); the picker is fail-closed either way.
   The same list drops any message with a link, so link messages give no pop at all (stricter than the plan asks).
3. **Delete / timeout / ban.** The event core has no such events (only `chat.message`, `chat.intent`,
   `chat.velocity`, `chat.ratio`). `removeByMessage(id)` and `removeByUser('<platform>:<pseudoId>')` exist and are
   tested, but nothing calls them on the live path. Event names must not be invented.
4. **BRB reel.** No clean live signal for "BRB reel playing" was found. Word Slam layers only live in scenes they were
   added to, so a BRB scene without them shows nothing; a BRB scene that has them is not paused.
5. **Feed scope.** Frames go on the effects scope (as Chat Spotlight), not `/display` as the plan says. Widening
   `data/overlays/feed-scopes.json` needs the user's yes. Only the one picked word travels.
6. **Values to confirm on a stream:** V slot placement, H slot placement on other games, lane size 40/min, sound
   volume 0.12, job age 4 s, retry 300 ms.
7. **Guards reload:** `reloadGuards` updates the guards, but the director keeps the slot rects it read at start
   (restart to pick up moved regions).
8. **Theme-follow weights** (plan WS3) not built: styles are picked by preset weight only.

## Deferred

- The other 8 styles of the plan's 18 (Solar Spark Burst, Dosimeter Ticket, Chrome Wave, Molten Crack, Ice Shard,
  Esports Vector Cut, Tactical Stencil, Blood Moon seasonal).
- WS0: side-by-side capture against `legacy/spark/comic-pop.html` with the same test messages on H and V; until then
  Vanguard Plate stays `parity: pending`.
- `fx test` per preset on H and V (flash rate; the slots are `status: unverified` in `fx-test.json`).
- Looks settings (L3) entry for Word Slam.
- Done needs one real stream with no high-severity feedback (AGENTS.md).
