# Evidence — Chat Spotlight CS1 + CS2 + CS3 (2026-12-07, D507)

- Plan: `docs/plan/2026-12-07-chat-spotlight-plan.md`
- Decision: `docs/plan/2026-10-29-v1-decisions.md` (`## D507`)
- Status: **CS1 + CS2 + CS3 PASS (offline verified; live stream use UNVERIFIED until proven on a real stream)**

## 1. Summary of Implemented Scope

- **CS1 (Data Config, Registry, Guards, Flags & Local CPU Scorer):**
  - `data/effects/chat-spotlight.json` (packaged via `tools/package/manifest.mjs` `REPO_FILES`): weights (`question: 35`, `gameMoment: 25`, `substance: 15`, role tiers `0..30`), sliding window (`6000 ms`), auto/pin holds (`6000 ms` / `10000 ms`), global/per-user cooldowns (`10000 ms` / `30000 ms`), `noRepeatUsers: 3`, `gameWindowMs: 8000`, `questionCues`, `praiseWords`, `stopwords`, 6 styles, optional sound (`/_ujwalam/kill-sounds/hit-01.ogg`, `volume: 0.32`).
  - `registry/functions/chat-spotlight.json` upgraded to `1.0.0` (`format: "html"`, `status: "in-progress"`) plus 6 presets (`cs-neural-shard`, `cs-tactical-comms`, `cs-esports-vector`, `cs-kinetic-comic`, `cs-rarity-ping`, `cs-spark-legacy`) and `registry/presets/chat-spotlight.json` with `similar` tags.
  - `data/effects/guards.json`: dedicated `chat-spotlight` region (`H: [[0.24, 0.78, 0.52, 0.14]]`, `V: [[0.05, 0.44, 0.9, 0.058]]`) clear of cameras, mascots, and Live FX HUD regions, plus `chat-spotlight` effect (`kind: "layer"`, `durationMs: 6500`, `cooldownMs: 2500`, `priority: 55`, `interruptible: true`, `onOverlap: "queue"`, `flashes: []`).
  - `data/flags.json`: 8 flags (`chat-spotlight`, `chat-spotlight-sound`, `chat-spotlight-neural`, `chat-spotlight-comms`, `chat-spotlight-esports`, `chat-spotlight-comic`, `chat-spotlight-rarity`, `chat-spotlight-spark`), all `default: true`, `onBy: "D507"`, `setting: true`, `page: "chat"`.
  - `services/overlay-server/chat-spotlight.mjs` wired into `services/overlay-server/index.mjs` and `services/overlay-server/bridge.mjs` (`publishSpotlight` delivers exclusively on `/display` scope so chat text never leaks to `/` effects scope).
- **CS2 (Overlay Page, 6 Gaming Presets & Flash Proof):**
  - `services/overlay-server/pages/ujwalam-chat-spotlight/{index.html,spotlight.js}`: plain `<script>` IIFE, zero `innerHTML`, zero CDN, CSS brand tokens only, entrances `< 600 ms` (`320–450 ms`), exits `< 400 ms` (`260–340 ms`), optional H-only (`!V`) single reused `<audio>` ping (`volume <= 0.35`, silenced at `brake >= 2`), manual clock test hook `window.__csTest`.
- **CS3 (Studio & Control Page UI, One-Click Pin/Clear/Mode Routes, Settings > Chat & bots, Help):**
  - `services/overlay-server/chat-spotlight.mjs` & `services/overlay-server/index.mjs`: atomic `<dataDir>/chat-spotlight.json` preferences persistence, atomic `<dataDir>/chat-spotlight-ctl.json` one-click `pin`/`clear` queue polled cleanly via mtime/size/ino stamp, and bounded (<= 30) moderated `<dataDir>/chat-spotlight-recent.json` ring (cleared on `onLiveState`; never stores raw unmoderated chat, links, or PII).
  - `services/studio-ui/chat-spotlight-routes.mjs` mounted in `services/studio-ui/server.mjs` behind Host/Sec-Fetch-Site/session/Origin/CSRF checks with `sec(res)` headers on all JSON responses: `GET /ui/api/chat-spotlight`, `POST /ui/api/chat-spotlight/mode`, `POST /ui/api/chat-spotlight/pin` (by `id` or moderated payload), `POST /ui/api/chat-spotlight/clear`, and `POST /ui/api/chat-spotlight/add-layers` (obeys D240 live-lock).
  - `ui/index.html`, `ui/js/api.js`, `ui/js/app.js`: `#chat-spotlight` control page card with mode buttons (`Auto + Pin`, `Manual`, `Paused`), `Clear`, style picker, and live recent moderated chat list with one-click `Pin` buttons; plain `<script>`, safe DOM only (zero `innerHTML`).
  - `app/studio/qml/SettingsChat.qml` & `app/studio/qml/SettingsDialog.qml`: `CHAT SPOTLIGHT` card with `Add Chat Spotlight to this scene`, `Clear active spotlight`, H/V layer status, live Mode/Style selectors, and all 8 `D507` `FeatureSwitch` toggles; added `spotlight`, `highlight`, `pin` to `pageWords["Chat & bots"]`.
  - `data/help/topics.json`: added `chat-spotlight` help topic linked to `settings:Chat & bots`.

## 2. Flash-Safety Measurements (`tools/chat-spotlight-flash-test.mjs --save`)

Command:
```text
node tools/chat-spotlight-flash-test.mjs --root C:\AI\Claude\Ujwalam\legacy --save
```
Method: WCAG 2.3.1 general + red flash thresholds (`wcag2-2.3.1-general+red`, limit `<= 3 flashes/s`), 30 fps, 90 frames per run on worst-case `#000000` black backdrop (matching `fx-test.json`), saved to `data/effects/flash-measurements.json` for both `chat-spotlight` and `chat-spotlight-pin`.

| Preset | H Flashes/s | V Flashes/s | General Peak | Red Peak | Result |
|---|---:|---:|---:|---:|---|
| `cs-neural-shard` | 0 | 0 | 0 | 0 | PASS |
| `cs-tactical-comms` | 0 | 0 | 0 | 0 | PASS |
| `cs-esports-vector` | 0 | 0 | 0 | 0 | PASS |
| `cs-kinetic-comic` | 0 | 0 | 0 | 0 | PASS |
| `cs-rarity-ping` | 0 | 0 | 0 | 0 | PASS |
| `cs-spark-legacy` | 0 | 0 | 0 | 0 | PASS |

Summary: **12 runs, worst 0 flashes/s, 0 over the limit.**

## 3. ★ Legacy Parity Check (`cs-spark-legacy` vs `legacy/spark/chat-spotlight.html`)

Per `AGENTS.md`, ★ parity compares behaviour (timing, geometry, token colours, trigger response, and guard behaviour) rather than pixels:

| Dimension | `legacy/spark/chat-spotlight.html` | Ujwalam `cs-spark-legacy` | Status |
|---|---|---|---|
| Dependencies | Meld Firehose CDN + GSAP 3.13 CDN | Zero CDN; local `/display` WS + native WAAPI | PASS (improved) |
| Safe DOM | Used `confetti.innerHTML = confettiField(10)` | Zero `innerHTML` (`createElement` + `textContent` only) | PASS (hardened) |
| Armour plate & tokens | `--plate-bone` / `--plate-bone-deep` chamfered plate, `--soot` left/right caps, `--brass` top trim, `--ember`/`--flare` lit slot with light sweep, `--ink-shadow` uppercase word, `--soot` sender bar with `--threat` red initial disc (`FROM <NAME>`) | Identical brand tokens (`--plate-bone`, `--plate-bone-deep`, `--soot`, `--brass`, `--ember`, `--flare`, `--threat`, `--chat-name`, `--ink-shadow`) and structural elements | PASS |
| Entrance / Exit timing | `IN_WORD = 450 ms`, `leave = 340 ms` | `enterMs: 450` (`< 600 ms`), `exitMs: 340` (`< 400 ms`) | PASS |
| Keyword extraction | `pickWord`: praise words `+100`, stopwords `-50`, length penalty `-2*len - idx`, preserves `\p{M}` combining marks (Malayalam) | `extractKeyword`: same scoring formula + question cues `+45`, preserves `\p{M}` combining marks (verified on `അത് കളി`) | PASS |
| Cooldowns & guards | Local `COOLDOWN_MS = 2500`, `USER_COOLDOWN_MS = 15000`, no shared budget | Guard floor `cooldownMs: 2500`, scorer global `10000 ms`, per-user `30000 ms`, shared `30/min` budget, region-clear H & V, `onPreempt` (`off: true`), brake L2 | PASS (upgraded to shared guards) |
| Audio | WebAudio synth on every canvas | Optional bundled CC0 ping (`<= 0.35`), H canvas only (`!V`), silenced at `brake >= 2` | PASS (no H+V doubling) |

## 4. CS3 Verification Results (2026-12-07)

- `npm run lint`: **PASS** (`0 finding(s)`).
- `npm run build:studio`: **PASS** (`ujwalam-studio.exe` built cleanly with Qt 6.8.3 MSVC 2022).
- `node --test tests/chat-spotlight.test.mjs tests/chat-spotlight-routes.test.mjs tests/help-topics.test.mjs tests/package-alpha.test.mjs tests/studio-qml-chat.test.mjs`: **PASS** (`64 pass, 0 fail, 1 skipped` — only `UJWALAM_PACKAGE_E2E=1` skipped; all 5 CS3 route/sync/safe-DOM tests, all 17 CS1/CS2/CS4 unit & regression tests, all 8 help topic tests, all packaging manifest/import/data-ref checks, and all 12 headless QML `Settings > Chat & bots` probe tests passed with zero QML errors).

## 5. CS4 Security & Live-Path Review Fixes (2026-12-07)

All 5 HIGH, 6 MEDIUM, and 1 LOW findings from the independent `pro` review were resolved and covered by regression tests:
- **HIGH 1 + LOW `capText`:** hardened `moderateSpotlightMessage` to check `hasPii`, `hasLink`, `bl.rejectReply`, and compact bot names on `displayName`; fullwidth `！`/`／` commands via `deobfuscate`; 1-char domains (`x.com`, `t.co`, `promo_x.com`), `hxxp://`/`hxxps://`, bracketed dots (`site[.]com`, `site(.)gg`); Indian 5+5 mobile numbers (`+91 98765 43210` / `98765 43210`); code-point `[...text]` slicing in `capText` so emoji surrogate pairs never split.
- **HIGH 2:** added dedicated `chat-spotlight-pin` guard in `data/effects/guards.json` (`priority: 75`, `durationMs: 10500`, `cooldownMs: 0`, region `chat-spotlight`); `pin()` checks `extend()` return value and falls back to `gate('chat-spotlight-pin')` if `extend()` returns `false`.
- **HIGH 3:** `setMode('manual'|'paused')` and `onBrake(2)` cancel queued auto `pendingCue`; `setMode('paused')` dismisses active auto cue (`off: true`); `deliver()` enforces `masterOn()`, `mode`, and `brake`.
- **HIGH 4:** `spotlight.js` enforces `if (!allowFlash()) return false;`.
- **HIGH 5:** `bridge.publishSpotlight` broadcasts on `/` (`effects`) scope (matching `publishLiveFx`, keeping `feed-scopes.json` untouched) and `spotlight.js` respects `sbPath || '/'` instead of hardcoding `/display`.
- **MEDIUM 1:** `chat-spotlight-ctl.json` uses a bounded `cmds` array (max 10) with bounded processed-ID tracking so rapid POSTs never drop; `atomicWriteJson` adds Windows `EPERM`/`EBUSY`/`EACCES` retries + `.tmp` cleanup.
- **MEDIUM 2:** stale `chat-spotlight-recent.json` cleared on `createChatSpotlight()` startup; disk writes skipped when paused/off; `recentMax` validated in `validateChatSpotlightConfig`.
- **MEDIUM 3:** H `chat-spotlight` region moved to `[0.24, 0.725, 0.52, 0.14]` (clear of persistent `hype-state` bar at `0.88..0.95` and `lfx-center` ending `0.72`); `.cs-stage` and `.style-cs-spark-legacy` enforce `overflow: hidden`.
- **MEDIUM 4:** `createChatSpotlight` reads `ui.theme` from `<dataDir>/settings.json` on startup and `syncControl()` to drive `styleMode: 'theme'`.
- **MEDIUM 5:** `tools/chat-spotlight-flash-test.mjs` updated to `#000000` black backdrop and re-run (`12/12 PASS`, `0 flashes/s`, saved for both `chat-spotlight` and `chat-spotlight-pin`).
- **MEDIUM 6:** `SettingsChat.qml` `reset()` resets spotlight state; `add-layers` returns a clear live-lock message; `ui/js/app.js` only rebuilds `<select id="cs-style">` when the style signature changes.
