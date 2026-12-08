# Evidence: Theme Revamp, 3 New Reference Themes & Memory Efficiency (1.0.14)

**Date:** 2026-12-08
**Plan:** [2026-12-08-theme-revamp-and-memory-efficiency.md](../plan/2026-12-08-theme-revamp-and-memory-efficiency.md)

## Scope

Implemented the Theme Revamp, 3 New Reference Themes, and Memory Efficiency work for Ujwalam 1.0.14:

1. **Memory Efficiency & GPU-Free Modern Surface Engine** (`app/studio/src/theme.h`, `app/studio/src/theme.cpp`, `app/studio/src/qml_bridge.h`, `app/studio/src/qml_bridge.cpp`, `app/studio/qml/ShadowLayers.qml`, `Main.qml`, `UPanel.qml`, `UCard.qml`, `UButton.qml`, `UField.qml`, `USwitch.qml`, `USlider.qml`)
2. **3 New Reference Themes** (`data/themes/tactile-forge.json`, `data/themes/mint-paper.json`, `data/themes/aurora-glass.json`; embedded via `app/studio/CMakeLists.txt` glob `CONFIGURE_DEPENDS`)
3. **Modern Revamp of All 12 Existing Themes** (`data/themes/*.json`, preserving every ID, `kDefaultId = "violet-night"`, `molten-stone` textures/ambient, unique tuples, `depth.button` invariants, and WCAG contrast gates)
4. **Tests** (`tests/web-theme.test.mjs`, `tests/studio-themes.test.mjs`, `tests/theme-revamp.test.mjs`)

## Design Choices

- **`theme::available()` Caching (`app/studio/src/theme.cpp`)**:
  - Cached parsed `QList<Info>` in `g_availCache` keyed by `g_availDirs` (`searchDirs()`) so repeated calls from `Settings > Appearance` (`QmlTheme::themes()`) avoid re-reading and re-parsing all 15 JSON files.
  - Invalidated automatically via `invalidateAvailableCache()` in `QFileSystemWatcher` (`kick` on `fileChanged` / `directoryChanged`), `reloadCurrent()`, and `apply()`.
- **Pre-Built `Theme.grad` & `Theme.rim` (`app/studio/src/qml_bridge.{h,cpp}`)**:
  - Added `theme::gradientsBlock()` and `theme::depthBlock()` in `theme.h` / `theme.cpp`.
  - Pre-built `grad_`, `gradPlain_`, `rim_`, `rimPlain_` once inside `QmlTheme::rebuild()` (never inside `effectsSwitched()`, keeping `rebuilds` and `Theme.c` / `sp` / `ty` / `family` read counts unaffected by effects toggles), and added `grad` & `rim` to `checkCache()`.
  - Both properties notify on `fxChanged` and return valid pre-built flat/zeroed maps (`gradPlain_` / `rimPlain_`) when `Theme.fx === "plain"` so QML never reads `undefined` or invalid colors.
- **Reduced `ShadowLayers` Item Count (`app/studio/qml/ShadowLayers.qml`)**:
  - Reduced `steps` from `14` to `6` (~57% fewer `QQuickRectangle` items per elevated control: 12 instead of 28 for `level > 0`, 6 instead of 14 per explicit stack) using a calibrated non-linear spread (`pow(1 - index / n, 1.25)`) and Gaussian alpha curve (`exp(-3.25 * t^2)`) so shadows stay smooth without sub-1/255 wasted steps.
- **Native Qt `Gradient` + 1 px Rim Wiring (Zero GPU/Shader Effects)**:
  - Added subtle native `Gradient` + 1 px top/edge rim highlights gated on `Theme.fx !== "plain"` across `Main.qml`, `UPanel.qml`, `UCard.qml`, `UButton.qml`, `UField.qml`, `USwitch.qml`, and `USlider.qml` with zero `MultiEffect`, `DropShadow`, `Glow`, `FastBlur`, `ShaderEffect`, `OpacityMask`, or `layer.enabled: true`.
  - All `molten-stone` 9-slice `UTexture` surfaces (`!cardTex.on`, `!btex.on`, `!fieldTex.on`, `!trackTex.on`, `!fillTex.on`) and `RareUI` button looks (`b.look === ""`) remain untouched.
  - Rim `Loader` components wrap their 1 px `Rectangle`s inside an `Item` root and read only `Theme.fx`, `Theme.rim`, and local geometry (zero reads of `Theme.c` / `sp` / `ty` / `family` on `fxChanged`).
- **3 New + 12 Revamped Packs (`data/themes/*.json`)**:
  - Added `tactile-forge` (*Tactile Forge*, dark), `mint-paper` (*Mint Paper*, light), and `aurora-glass` (*Aurora Glass*, dark), keeping `violet-night` as `kDefaultId`.
  - Tuned accent / gradient / `accentHi` / `danger` tokens for WCAG `>= 4.5:1` text & gradient contrast and `>= 3:1` control/round-control/spinner contrast across all variants (`mint-paper` uses deep jade `#12573f` for `accentHi` on light stone-paper; `tactile-forge` uses `#b8522a` / `#bd552c -> #9e411d` for `onAccent: #ffffff`; `aurora-glass` pairs `#634ef5` + `#0b728e -> #5b45ee` with `#22d3ee` cyan rim/highlights and `#f05670` danger).
  - Upgraded all 12 existing packs with full `gradients` (`window`, `panel`, `accent`, `control`) and `system.elevation` / `system.ring` while keeping all 15 `sig(t)` tuples unique.

## Files Created / Changed

- **New theme packs**:
  - `data/themes/tactile-forge.json`
  - `data/themes/mint-paper.json`
  - `data/themes/aurora-glass.json`
- **Updated theme packs (all 12)**:
  - `data/themes/violet-night.json`, `data/themes/ujwalam-night.json`, `data/themes/ujwalam-light.json`, `data/themes/molten-stone.json`
  - `data/themes/copper-graphite.json`, `data/themes/daylight-blue.json`, `data/themes/neon-arcade.json`, `data/themes/retro-wave.json`
  - `data/themes/sand-teal.json`, `data/themes/studio-light.json`, `data/themes/tactical.json`, `data/themes/teal-grid.json`
- **C++ / QML studio**:
  - `app/studio/src/theme.h`
  - `app/studio/src/theme.cpp`
  - `app/studio/src/qml_bridge.h`
  - `app/studio/src/qml_bridge.cpp`
  - `app/studio/qml/ShadowLayers.qml`
  - `app/studio/qml/Main.qml`
  - `app/studio/qml/UPanel.qml`
  - `app/studio/qml/UCard.qml`
  - `app/studio/qml/UButton.qml`
  - `app/studio/qml/UField.qml`
  - `app/studio/qml/USwitch.qml`
  - `app/studio/qml/USlider.qml`
- **Tests & evidence**:
  - `tests/web-theme.test.mjs`
  - `tests/studio-themes.test.mjs`
  - `tests/theme-revamp.test.mjs` (new)
  - `docs/evidence/2026-12-08-theme-revamp.md` (this file)

## Verification Results

Observed in the isolated worktree:

1. **Linter (`node tools/lint.mjs`)**:
   - **PASS**: `lint: 0 finding(s), 43 allow marker(s), in 24.5s`.
2. **Non-Qt JS Theme Suites**:
   - `node --test tests/web-theme.test.mjs tests/studio-theme-members.test.mjs tests/rareui-slice1.test.mjs tests/rareui-slice2.test.mjs tests/theme-revamp.test.mjs`
   - **PASS**: 43 passed, 0 failed across 8 suites (headless Qt probe sub-suites skipped because `ujwalam-studio.exe` is not built in this worktree).
   - `node --test tests/user-settings-theme.test.mjs tests/mission-theme.test.mjs`
   - **PASS**: 29 passed, 0 failed (`user-settings-theme`: 4/4, `mission-theme`: 25/25).
3. **Full Ajv Draft 2020-12 Schema + Contrast + Tuple Verification (via scratch script referencing main repo `ajv`)**:
   - **PASS**: All 15 packs validated cleanly against `data/themes/theme.schema.json`, cleared all `theme-contrast.mjs` base + variant + RareUI checks, cleared `molten-stone` texture face contrast checks, cleared unique `sig(t)` across all 15 packs, and cleared `rareui-slice0` & `molten-stone` C++/QML regex checks.

## Unverified / Pending Main-Repo Checks

- `npm run build:studio` (MSVC / CMake / Qt 6.8.3 build; VS Build Tools unavailable inside worktree sandbox): **UNVERIFIED** (pending coordinator build in main repo).
- `node --test tests/studio-themes.test.mjs tests/studio-theme-contrast.test.mjs tests/molten-stone-theme.test.mjs tests/rareui-slice0.test.mjs tests/scene-builder-theme.test.mjs` (require `node_modules/ajv` in main repo): **UNVERIFIED** directly via `npm test` in worktree (all assertions verified via scratch script using main repo `ajv`).
- `node --test tests/studio-qml-themes.test.mjs tests/studio-qml-performance-mode.test.mjs tests/studio-qml-layout.test.mjs tests/theme-revamp.test.mjs` (headless Qt probes after `build:studio`): **UNVERIFIED** (pending main-repo build).
