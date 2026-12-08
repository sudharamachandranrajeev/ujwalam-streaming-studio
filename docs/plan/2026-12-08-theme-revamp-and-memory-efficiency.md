# Theme Revamp, 3 New Reference Themes, and Memory Efficiency Plan

**Date:** 2026-12-08
**Status:** APPROVED (user interview 2026-12-08)
**Target Release:** Ujwalam 1.0.14 (immediately after 1.0.13 ships)

## Decisions (User Approved)
1. **Scope:** Full revamp of all 12 existing Studio themes (`data/themes/*.json`) + add 3 new reference-inspired themes (15 total) + wire subtle QML gradients and 1 px tactile bevel/rim accents so every theme looks modern and cohesive.
2. **Rendering & Memory Efficiency:** Lightweight GPU-free polish — native Qt `Gradient` + 1 px top/edge highlight rims + cut `ShadowLayers.qml` item count by ~60% (`steps: 14` -> `5–6`, zero `MultiEffect`/`DropShadow`/`ShaderEffect`/`layer.enabled: true`, zero blur textures), plus cache `theme::available()` in `app/studio/src/theme.cpp`.
3. **New Reference Themes & Default:**
   - **`tactile-forge`** (*Tactile Forge*) — Neo-Skeuomorphic Tactile Dark: matte obsidian/charcoal surfaces, crisp raised/inset bevels, warm burnt-copper accent, tactile pills and sliders.
   - **`mint-paper`** (*Mint Paper*) — Soft Tactile Mint Light: warm stone-paper surfaces, soft clay elevation, cool mint-jade primary accent with WCAG-compliant dark ink, recessed pill inputs.
   - **`aurora-glass`** (*Aurora Glass*) — Cosmic Aurora Dark: deep midnight-space backdrop, dark translucent glass cards with crisp cyan-to-violet gradient accents and luminous thin rims.
   - **Default theme:** keep `violet-night` as the default (`kDefaultId`).
4. **Compatibility & Zero Regressions:**
   - Keep all 12 existing theme IDs intact; preserve `molten-stone` 9-slice textures and ambient gating; preserve all WCAG contrast gates (`>= 4.5:1` text, `>= 3:1` UI/round controls) and unique-tuple assertions in `tests/studio-themes.test.mjs`; sync all 15 themes to `web-theme.mjs` (`/css/tokens.css`) and update `tests/web-theme.test.mjs` (`12 -> 15`).

## Implementation Tracks (1.0.14)
1. **Memory & QML Surface Engine (`app/studio/src/theme.cpp`, `qml_bridge.{h,cpp}`, `ShadowLayers.qml`, `Main.qml`, `UPanel.qml`, `UCard.qml`, `UButton.qml`, `UField.qml`, `USwitch.qml`, `USlider.qml`):**
   - Expose lightweight `Theme.grad` (`window`, `panel`, `accent`, `control` start/end hex pairs) and `Theme.rim` (subtle top highlight / bottom shade / glow border hex + alpha) in `QmlTheme` (cached once per theme switch, zero per-frame allocations, automatically flat in `Theme.fx === "plain"`).
   - Reduce `ShadowLayers.qml` `steps` from `14` to `6` (~57% fewer `QQuickRectangle` items per elevated control) while preserving smooth visual falloff and `performance.items <= full.items`.
   - Cache `theme::available()` in `theme.cpp` (invalidated on `QFileSystemWatcher` reload) so opening Settings doesn't re-read/parse 15 JSON files every call.
2. **Revamp All 12 Existing Theme Packs (`data/themes/*.json`):**
   - Upgrade surface separation, subtle `gradients`, `system.elevation`/`ring`, and palette harmony across all 12 existing packs while preserving each theme's identity, `depth.button` contract, unique tuple, and WCAG contrast.
3. **Add 3 New Theme Packs + CMake Embedding (`data/themes/tactile-forge.json`, `mint-paper.json`, `aurora-glass.json`, `app/studio/CMakeLists.txt`):**
   - Embed in `qrc:/themes/`, verify in `SettingsAppearance.qml` preview cards and `web-theme.mjs`.
4. **Full Verification Gate:**
   - `build:studio`, `lint`, `studio-themes`, `studio-theme-contrast`, `studio-theme-members`, `web-theme`, `molten-stone-theme`, `rareui-slice0/1/2`, `studio-qml-themes` (all 15 packs headless 1600×900), `studio-qml-performance-mode` (all 15 packs, confirming reduced item count & 0 stale reads), `studio-qml-layout`.
