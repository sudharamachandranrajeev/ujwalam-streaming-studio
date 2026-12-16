# CODM lucky draw with free stream points: evidence (2026-12-13)

Decision: D526 (`docs/plan/2026-10-29-v1-decisions.md`). Branch `feat/lucky-draw` (worktree), based on 2769ca0f.
The studio was running on this machine, so only single test files and small node tools were run (no `npm test`, no
`npm run ci`, no native builds, no browser, no GPU, no AI models).

Status: **in progress, not done.** Unit, page (fake DOM) and data checks pass; nothing has been seen on a rendered
page, in the studio window or on a real stream yet.

## What was built

| Part | Files |
|---|---|
| Engine values (points, rates, timings, viewer texts, flags, commands) | `data/effects/lucky-draw.json` |
| CODM game pack: supply-drop items, rarity weights and tokens, default kills line | `data/games/codm/lucky-draw.json` (+ `CHANGELOG.md` line) |
| Free points store: one local JSON file, keys are platform + pseudoId only, no names, atomic write, cap and eviction | `services/overlay-server/lucky-draw-points.mjs` |
| Streaming platforms file (studio writes, overlay reads, 30 s stale = unknown) | `services/overlay-server/live-platforms.mjs` |
| Director: chat commands, rate limits, prediction rounds, supply drops, toasts, guards queue, brake, platform hold | `services/overlay-server/lucky-draw.mjs` |
| Guards: lane `lucky-draw`, region `lucky-draw` (H + V rects), cards `lucky-draw-crate`, `-panel`, `-toast` | `data/effects/guards.json` |
| Bridge frame `luckydraw` (effects scope, as Word Slam) | `services/overlay-server/bridge.mjs` |
| Overlay server wiring (create, chat + live state subscription, game events, brake, preempt, stop) | `services/overlay-server/index.mjs` |
| Page, one side-column layer per canvas (`?canvas=h|v`, `clock=manual`, `preview=`) | `services/overlay-server/pages/ujwalam-lucky-draw/index.html`, `luckydraw.js` |
| Studio: GET + add-layers route; live platforms written from the on-air summary | `services/studio-ui/lucky-draw-routes.mjs`, `services/studio-ui/server.mjs` |
| Settings > Chat card "CHAT GAMES: LUCKY DRAW" (4 plain switches, the free-entry note, Add layers button) | `app/studio/qml/SettingsChat.qml`, `app/studio/qml/SettingsDialog.qml` |
| Flags `lucky-draw`, `lucky-draw-youtube` (ON, D526), `lucky-draw-twitch`, `lucky-draw-kick` (OFF) | `data/flags.json`, `tests/feature-settings.test.mjs` (list) |
| fx test entries (3 cards, unverified) | `data/effects/fx-test.json` |
| Core function + preset | `registry/functions/lucky-draw.json`, `registry/presets/lucky-draw-supply-drop.json` |
| Tests | `tests/lucky-draw-points.test.mjs`, `tests/lucky-draw.test.mjs`, `tests/lucky-draw-page.test.mjs`, `tests/lucky-draw-data.test.mjs`, `tests/effect-guards.test.mjs` (new-effect list) |

## Commands and results (2026-12-13, Node 26.12.1, one file at a time)

| Command | Result |
|---|---|
| `node --test tests/lucky-draw-points.test.mjs` | pass 8, fail 0 |
| `node --test tests/lucky-draw.test.mjs` | pass 18, fail 0 |
| `node --test tests/lucky-draw-page.test.mjs` | pass 10, fail 0 |
| `node --test tests/lucky-draw-data.test.mjs` | pass 9, fail 0 |
| `node --test tests/feature-settings.test.mjs` | pass 8, fail 0 |
| `node --test tests/word-slam.test.mjs` | pass 21, fail 0 |
| `node --test tests/fx-test.test.mjs` | pass 15, fail 0 (note below) |
| `node --test tests/effect-guards.test.mjs` | pass 42, fail 0 (after adding the D526 cards to its new-effect list) |
| `node --test tests/flags.test.mjs` | pass 10, fail 0 |
| `UJWALAM_HEADLESS=1 node --test tests/overlay-server.test.mjs` | pass 22, fail 0, skipped 1 |
| `UJWALAM_HEADLESS=1 node --test tests/studio-ui-server.test.mjs` | pass 40, fail 0 |
| `node --test tests/game-validate.test.mjs` | pass 20, fail 0 |
| `node tools/registry-validate.mjs registry <main checkout>` (legacy root read only) | `OK: registry valid` |
| `node tools/lint.mjs` | `lint: 0 finding(s), 45 allow marker(s), in 281.0s` |

Note on `fx-test.test.mjs`: its two small ffmpeg cases (3 s synthetic flicker clips) ran without `-threads 1`. The
same follow-up as in `2026-12-13-chat-word-slam.md` stands: the test file should pass `-threads 1`.

Not run here (blocked while the studio runs, or out of this task's limits): `npm run ci`, `npm test`, the Qt suite
`tests/studio-qml-settings.test.mjs` (needs the built studio shell), `fx test` on the page (needs the host), and the
pre-commit hook. The hook runs `tools/ci.mjs --quick`, whose `build`, `build-host` and `build-studio` steps are native
builds; this worktree has no `app/spike/build`, `app/host/host.local.json` or `app/studio/studio.local.json`, and native
builds were outside this task's limits, so the changes were staged but not committed.

`node tools/git-hooks/private-scan.mjs scan-files --profile <main checkout profile> <27 staged files>`: 27 items
scanned, no hits.

## What the tests show

- Points: welcome points once, chat points at most once per minute, cap, spend refuses below zero, credit, debounced
  atomic file write, a bad or foreign file is ignored row by row, least-recently-seen eviction at the viewer cap, no
  name or text ever stored, no transfer or cash-out call exists.
- Director: commands parsed from untrusted text (control and bidi characters, long text, unknown words refused); 3 s
  per viewer between commands; a round opens at go-live, locks at the first kill, death or medal or after 3 minutes,
  resolves on win or loss with the match's own kills (the game's counter when present), pays stake + 100 % to correct
  picks, returns all points on timeout, live end and switch off; one pick of each kind per viewer; the panel updates at
  most every 15 s; the next round opens after the result card; supply drops cost 100, one per viewer per 5 minutes, at
  most 5 waiting, and give back less than their cost on average (expected 94 of 100, checked over the whole roll
  range); blocked names show "A VIEWER"; switched-off platform chat is ignored; the games pause while a switched-off
  platform streams or the platform list is unknown; platforms without a switch (custom server) do not pause them;
  brake level 2 clears and holds the cards; preemption sends `off`; the guards queue retries and drops stale cards.
- Page (fake DOM in `node:vm`): no innerHTML, no remote URLs, no colour literals, tokens only, the theme CSS and
  theme-follow script linked; no bet, gamble, wager, odds, casino, slot, roulette or dice words; every card shows the
  free-entry note; the crate lands inside 580 ms, the lid opens, three beams rise over at least 250 ms each, the item
  card and shout-out follow, the exit is under 400 ms, the card is gone after its hold; every opacity track only rises
  or only falls (no blink); V keeps inside the safe area; preview cues decode and loop without opening the feed.
- Data: config and pack validate and bad values are refused (entrance >= 600 ms, exit >= 400 ms, banned words, a note
  without "free entry" and "no purchase"); guards cards match the hold times, priority 20 under 50, drop on overlap,
  no flashes; H region in the left quarter (x 0.01..0.255, y 0.12..0.37), clear of the camera and every CODM HUD zone
  both on a full-canvas game and mapped through the default scene's game layer, overlapping the game picture by only
  0.011 of the canvas width; it touches the left edge of the guards' broad `center` region, so the guards keep a
  centre effect and a card from showing at once; V region inside the safe area, above the game band, left of the
  facecam; flags and Settings toggles present; fx test entries present; the registry validates the new function and
  preset.

## UNVERIFIED / gaps

1. **Nothing rendered.** The page has not been opened in a browser or the host; the crate look, text fit and rarity
   colours under each theme are unchecked. `window.__luckyDrawTest` exists for the fx test but was not driven.
2. **Studio UI.** The Settings card was checked by text only; no studio screenshot, no QML run.
3. **Flash rate** not measured from rendered frames (the design has no flashes; beams fade over 450 ms).
4. **Placement.** The H and V rects come from the default scene and the HUD zone file (itself unverified); V
   placement needs a real stream.
5. **Kill counts and results** depend on the live detectors (D494/D510), which are unverified on real streams.
6. **All values** (points, costs, rates, kills line, weights, times) are agent defaults (D526) for the user to tune.
7. **Platform rules.** Twitch and Kick are off by default; their policies on channel-points-style games were not
   re-checked here.
8. **Real stream.** Not used on a stream; a live feature is done only after one real stream with no high-severity
   feedback.
