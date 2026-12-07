# Chat Spotlight — Relevant Message Highlight with Gaming-Inspired Effects (Plan, 2026-12-07)

Status: **APPROVED** (user interview & approval 2026-12-07; queued for 1.0.10 right after 1.0.9 Setup).

## 1. Goal & Scope

Automatically surface the **most relevant chat message** from YouTube, Twitch, Kick, and Facebook Live onto the stream with modern gaming-title-inspired animated cards, while giving the streamer **one-click pin / dismiss / pause** control from both Ujwalam Studio and the web control page.

Replaces the legacy CDN-dependent `legacy/spark/chat-spotlight.html` (Meld Firehose + GSAP) with a 100% local, zero-CDN, flash-safe, budget-guarded native Ujwalam overlay (`ujwalam-chat-spotlight`).

## 2. Selection (Local CPU Scorer + One-Click Override)

Per `AGENTS.md`: `services/local-model/` is forbidden while live (6 GB VRAM shared with NVENC), and raw chat/viewer names are never sent to Jev. Live relevance selection runs on local CPU (< 1 ms per message, 0 GPU/VRAM):

1. **Moderation & Hygiene Gate (fail-closed):** reuses `event-core` moderation + `mascots` hardening — drops bots (`dropUser`), blocklisted words, `!`/`/` commands, links/obfuscated domains (`LINKISH`), PII, emote-only spam, bad display names; NFKD + invisible-char stripping; display name `<= 22` chars, message `<= 140` chars at word boundary.
2. **Sliding-Window Relevance Scorer (`services/overlay-server/chat-spotlight.mjs`, weights in `data/effects/chat-spotlight.json`):**
   - Buffers clean candidates over `windowMs: 6000` and scores on: questions/help cues (`+35`), gameplay-moment relevance within `8 s` of a D494 game event (`+25`), sender role/support tier (`+10..+30`), substance sweet spot 4–22 words (`+15`), per-user cooldown (`30 s`), global cooldown (`10 s`), no-repeat-last-3-users preference, duplicate-text suppression.
   - Extracts a punchy keyword for presets that feature a kinetic keyword slam.
3. **One-Click Studio & Control Page Override (D332):**
   - **Pin now** (`priority: 75`, bypasses auto-score threshold, still obeys moderation & flash safety), **Dismiss / Clear** (`< 350 ms`), **Mode toggle** (`Auto + Pin` | `Manual pin only` | `Paused`).

## 3. Six Modern Gaming-Title-Inspired Effect Presets (Data-Driven)

All 6 presets live in `registry/presets/` backed by core function `registry/functions/chat-spotlight.json` (with `similar` tags), rendered by `services/overlay-server/pages/ujwalam-chat-spotlight/{index.html,spotlight.js}` using plain `<script>`, safe DOM (`createElement`/`textContent` only, zero `innerHTML`), CSS token variables only, zero CDN, entrances `< 600 ms`, exits `< 400 ms`, `<= 3 flashes/s` per canvas:

1. `cs-neural-shard` (**Cyberpunk 2077**): translucent dark holographic shard, scanline sweep, micro-glitch entrance (`420 ms`), depleting hold bar, platform + role tag.
2. `cs-tactical-comms` (**Call of Duty**): brushed dark-metal military card, callsign/platform header, animated radio waveform bars, corner stencil brackets (`360 ms`).
3. `cs-esports-vector` (**Valorant**): sharp diagonal cut corners, minimal high-contrast vector frame, monospaced role chip, line wipe (`320 ms`) + keyword slam.
4. `cs-kinetic-comic` (**Persona 5**): skewed high-contrast 2D panel, jagged speech-tail accent, diagonal slam-in (`380 ms`) + angled keyword pop.
5. `cs-rarity-ping` (**Apex Legends**): chamfered tactical card with rarity-tier colour coding (Common = viewer, Rare = question/gameplay reaction, Epic = sub/member/VIP, Legendary = mod/superchat/pinned).
6. `cs-spark-legacy` (**Legacy Parity**): native zero-CDN rebuild of `legacy/spark/chat-spotlight.html` verified side-by-side against `legacy/`.

Style picker: seeded random rotation across user-ticked styles (`noRepeatLastN: 1`), with options to match active theme / Live FX look or lock one style.

## 4. Audio Cue (Optional, H Canvas Only)

Visual card + optional subtle CC0 UI ping sound (switchable in Settings > Chat, separate from Spoken Chat). H canvas only (`!V`, never doubled on H+V), single reused `<audio>` element, volume `<= 0.35`, silenced at `brake >= 2`.

## 5. Layout, Guards & Shared Budget

- Dedicated camera-clear & mascot-clear region `chat-spotlight` in `data/effects/guards.json`: H `[0.24, 0.78, 0.52, 0.14]`, V `[0.05, 0.38, 0.90, 0.11]`.
- Shares the central `30/min` effect budget (`priority: 55` auto, `75` manual pin, `interruptible: true`, `onOverlap: 'queue'`, `ttlMs: 3000`), wired to `onPreempt` (`off: true`, zero stacking), calms at `brake >= 2`.
- Default timings: `6 s` hold (auto), `10 s` hold (manual pin), `10 s` global cooldown, `30 s` per-user cooldown.

## 6. Phases

- **CS1** — Scorer, data config, registry & guards + unit/privacy/moderation tests.
- **CS2** — Overlay page & all 6 gaming-inspired presets + headless Chrome flash measurements + ★ legacy parity check.
- **CS3** — Studio & control page one-click pin/clear/mode routes + Settings UI + manifest/help.
- **CS4** — Independent `pro` security & live-path review + fixes + evidence (`docs/evidence/2026-12-07-chat-spotlight.md`).
