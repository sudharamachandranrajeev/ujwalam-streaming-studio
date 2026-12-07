# Evidence — Chat Spotlight CS1 + CS2 (2026-12-07, D507)

- Plan: `docs/plan/2026-12-07-chat-spotlight-plan.md`
- Decision: `docs/plan/2026-10-29-v1-decisions.md` (`## D507`)
- Status: **CS1 + CS2 PASS (offline verified; live stream use UNVERIFIED until proven on a real stream)**

## 1. Summary of Implemented Scope

- **CS1 (Data Config, Registry, Guards, Flags & Local CPU Scorer):**
  - `data/effects/chat-spotlight.json` (packaged via `tools/package/manifest.mjs` `REPO_FILES`): weights (`question: 35`, `gameMoment: 25`, `substance: 15`, role tiers `0..30`), sliding window (`6000 ms`), auto/pin holds (`6000 ms` / `10000 ms`), global/per-user cooldowns (`10000 ms` / `30000 ms`), `noRepeatUsers: 3`, `gameWindowMs: 8000`, `questionCues`, `praiseWords`, `stopwords`, 6 styles, optional sound (`/_ujwalam/kill-sounds/hit-01.ogg`, `volume: 0.32`).
  - `registry/functions/chat-spotlight.json` upgraded to `1.0.0` (`format: "html"`, `status: "in-progress"`) plus 6 presets (`cs-neural-shard`, `cs-tactical-comms`, `cs-esports-vector`, `cs-kinetic-comic`, `cs-rarity-ping`, `cs-spark-legacy`) and `registry/presets/chat-spotlight.json` with `similar` tags.
  - `data/effects/guards.json`: dedicated `chat-spotlight` region (`H: [[0.24, 0.78, 0.52, 0.14]]`, `V: [[0.05, 0.44, 0.9, 0.058]]`) clear of cameras, mascots, and Live FX HUD regions, plus `chat-spotlight` effect (`kind: "layer"`, `durationMs: 6500`, `cooldownMs: 2500`, `priority: 55`, `interruptible: true`, `onOverlap: "queue"`, `flashes: []`).
  - `data/flags.json`: 8 flags (`chat-spotlight`, `chat-spotlight-sound`, `chat-spotlight-neural`, `chat-spotlight-comms`, `chat-spotlight-esports`, `chat-spotlight-comic`, `chat-spotlight-rarity`, `chat-spotlight-spark`), all `default: true`, `onBy: "D507"`, `setting: true`, `page: "chat"`.
  - `services/overlay-server/chat-spotlight.mjs` wired into `services/overlay-server/index.mjs` and `services/overlay-server/bridge.mjs` (`publishSpotlight` delivers exclusively on `/display` scope so chat text never leaks to `/` effects scope).
- **CS2 (Overlay Page, 6 Gaming Presets & Flash Proof):**
  - `services/overlay-server/pages/ujwalam-chat-spotlight/{index.html,spotlight.js}`: plain `<script>` IIFE, zero `innerHTML`, zero CDN, CSS brand tokens only, entrances `< 600 ms` (`320–450 ms`), exits `< 400 ms` (`260–340 ms`), optional H-only (`!V`) single reused `<audio>` ping (`volume <= 0.35`, silenced at `brake >= 2`), manual clock test hook `window.__csTest`.

## 2. Flash-Safety Measurements (`tools/chat-spotlight-flash-test.mjs --save`)

Command:
```text
node tools/chat-spotlight-flash-test.mjs --root C:\AI\Claude\Ujwalam\legacy --save
```
Method: WCAG 2.3.1 general + red flash thresholds (`wcag2-2.3.1-general+red`, limit `<= 3 flashes/s`), 30 fps, 90 frames per run on dark backdrop (`#303030`), saved to `data/effects/flash-measurements.json`.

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
