# Gameplay Live FX Waves 3b, 4 and 5 (D506) — evidence (2026-12-06)

Plan: `docs/plan/2026-12-06-gameplay-live-fx-plan.md` (Wave 3b kill stinger, Wave 4 read-only chat games, Wave 5 Search & Destroy clutch mode).
Decision: `docs/plan/2026-10-29-v1-decisions.md` (`D506`).

## Summary of 4 new effects

| Wave | Option | Effect / Function | Preset & Guard | Flag (`page: livefx`, `setting: true`) | Default | Heavy (Brake L2) | Region | Triggers |
|---|---|---|---|---|---|---|---|---|
| 3b | F1 | `kill-stinger` | `lfx-kill-stinger` | `live-fx-kill-stinger` (`onBy: D506`) | ON | yes | `lfx-audio` | `kill`, `multikill`, `streak`, `death`, `win`, `loss` |
| 4 | G1 | `chat-predict` | `lfx-chat-predict` | `live-fx-chat-predict` (`onBy: D506`) | ON | no | `lfx-predict` | `!win` / `!loss` chat regex, resolves on `win` / `loss` |
| 4 | G4/G5 | `bounty` | `lfx-bounty` | `live-fx-bounty` (`onBy: D506`) | ON | no | `lfx-bounty` | `!bounty` chat boost, completes at match kill target (default 5) |
| 5 | C4 | `clutch` | `lfx-clutch` | `live-fx-clutch` (no `onBy`) | **OFF** | yes | `lfx-clutch` | `clutch` (`mode: 'snd'`, `alive: 1`, `enemies >= 1`), clears on `death`/`win`/`loss`/`brake >= 2`/`onLiveState` |

## Safety & privacy guarantees

- **Kill stinger (`F1`)**: uses bundled CC0 sounds (or user overrides from `<dataDir>/sounds/kill-sounds/`) via `/_ujwalam/kill-sounds/manifest.json` and `/_ujwalam/kill-sounds/<name>`. Plays on the H canvas only (`!V`) using one reused persistent `<audio>` element, verifies `/^\/_ujwalam\/kill-sounds\/[A-Za-z0-9][A-Za-z0-9._-]{0,115}\.(ogg|wav|mp3)$/i` in both `livefx.mjs` and `livefx.js`, caps volume at `0.55`, wraps `.play().catch(() => {})` for autoplay safety, enforces seeded non-repeating pick per group and cooldown (`cooldownMs: 450`), and silences cleanly at `brake >= 2`.
- **Chat games (`G1`, `G4/G5`)**: strictly read-only. Matches only boolean regexes (`/^\s*!(win|loss)\b/i` and `/^\s*!bounty\b/i`); zero chat text or viewer names stored, logged or emitted. `chat-predict` extracts viewer identity from real `event-core` `ev.user` objects (`pseudoId` → `platform:platformUserId` → `platform:displayName` → string fallbacks, dropping unidentified events), enforces at most 1 vote per ephemeral per-match salted SHA-256 viewer hash capped at `MAX_PREDICT_VOTERS = 2000`, updates DOM in place, and resets on match end (`win`/`loss`) and `onLiveState`.
- **Clutch mode (`C4`)**: Search & Destroy only (`mode === 'snd'`, `alive === 1`, `enemies >= 1`). Ships OFF by default until proven on real S&D footage. Renders a bounded `1vN CLUTCH` badge (no full-screen edge overlay), updates in place on `1v3 -> 1v2 -> 1v1`, and clears cleanly (`off: true`) on `death`, `win`, `loss`, `brake >= 2`, and `onLiveState`.
- **Overlay page**: plain `<script>` IIFE, safe DOM (`createElement` / `textContent` only, zero `innerHTML`), CSS tokens only, entrances <= 600 ms, exits <= 380 ms, `off: true` handled before `brake >= 2` gate, `MAX_MS` and `HEAVY` synced with `data/effects/guards.json`.
- **Regions**: all 4 new regions (`lfx-audio`, `lfx-predict`, `lfx-bounty`, `lfx-clutch`) are camera-clear, mascot-clear, `lfx-frame`-clear, `lfx-pip`-clear, `lfx-hype`-clear, and pairwise non-overlapping on both H and V.

## Verification

1. **Flash measurement** (`node tools/live-fx-flash-test.mjs --root C:\AI\Claude\Ujwalam\legacy --only "lfx-(kill-stinger|chat-predict|bounty|clutch)" --save`):
   - `PASS  lfx-kill-stinger lfx-look-esports H  0 flashes/s  general 0 red 0`
   - `PASS  lfx-kill-stinger lfx-look-esports V  0 flashes/s  general 0 red 0`
   - `PASS  lfx-chat-predict lfx-look-esports H  0 flashes/s  general 0 red 0`
   - `PASS  lfx-chat-predict lfx-look-esports V  0 flashes/s  general 0 red 0`
   - `PASS  lfx-bounty lfx-look-esports H  0 flashes/s  general 0 red 0`
   - `PASS  lfx-bounty lfx-look-esports V  0 flashes/s  general 0 red 0`
   - `PASS  lfx-clutch lfx-look-esports H  0 flashes/s  general 0 red 0`
   - `PASS  lfx-clutch lfx-look-esports V  0 flashes/s  general 0 red 0`
   - Result: `8 runs, worst 0 flashes/s, 0 over the limit`, saved to `data/effects/flash-measurements.json`.
2. **Lint** (`npm run lint`): `0 finding(s)`.
3. **Registry validation** (`node C:\AI\Claude\Ujwalam\tools\registry-validate.mjs registry`): `0` schema/tag/reference errors on all 4 new functions and 4 new presets (only worktree-missing gitignored `legacy/` path checks).
4. **Tests** (`node --test tests/live-fx.test.mjs tests/live-fx-feed.test.mjs tests/effect-guards.test.mjs tests/flags.test.mjs tests/feature-settings.test.mjs tests/package-alpha.test.mjs tests/kill-sounds.test.mjs`):
   - `115 tests, 112 pass, 0 fail, 3 skipped` (prebuilt studio/start exe and `UJWALAM_PACKAGE_E2E=1` gates).

## Status

- **UNVERIFIED** on a real live stream (gameplay detectors remain `unverified` in data; `live-fx-clutch` remains OFF by default until proven on real S&D footage).
