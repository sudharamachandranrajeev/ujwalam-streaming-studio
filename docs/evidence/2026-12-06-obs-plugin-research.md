# OBS plugin research for Ujwalam (top 10)

Date: 2026-12-06. Read-only desktop research. Nothing was downloaded or installed.

## Sources

- OBS forum plugin lists: most downloaded, top rated, recently updated (obsproject.com/forum/plugins/), read 2026-12-06.
- GitHub pages and the GitHub releases API for each candidate (release tag and date below come from there).
- A web search for shader and glitch plugins on OBS 32 (found Shadertastic).

Honest limits:
- "Min OBS" was usually not stated on the pages. Where the README lists 28/29/30 it is quoted. "Works on 32.x" is inferred from a recent release date, not tested. Mark everything UNVERIFIED until loaded in the Ujwalam host.
- Several newer releases mention the OBS 33 plugin folder layout. Ujwalam loads modules from its own plugin folders, so use the .zip builds (not the installers) and check the folder layout.
- Plugins that call obs-frontend-api in `obs_module_load` (menu items, docks, hotkeys UI) may do nothing or fail in the Ujwalam host. Sources, filters and transitions should work. All of this is UNVERIFIED until a load test.

## Ranked top 10

| # | Plugin | Author | Type | Last release | Licence | Fit |
|---|---|---|---|---|---|---|
| 1 | obs-shaderfilter | Exeldro | filter | 2.6.1, 2026-10-24 | GPL-2.0 | 9 |
| 2 | Shadertastic | xurei | filters + transitions | 1.3.1, 2026-10-20 | GPL-2.0 | 8.5 |
| 3 | Retro Effects | FiniteSingularity | filters | 1.1.1, 2026-10-24 | GPL-2.0 | 8 |
| 4 | Stroke Glow Shadow | FiniteSingularity | filter + source | 1.6.1, 2026-10-24 | GPL-2.0 | 7.5 |
| 5 | Composite Blur | FiniteSingularity | filter | 1.6.1, 2026-10-24 | GPL-2.0 (UNVERIFIED, same author family) | 7.5 |
| 6 | Replay Source | Exeldro | source | 1.8.2, 2026-11-02 | GPL-2.0 | 7 |
| 7 | 3D Effect | Exeldro | filter | 0.1.5, 2026-11-15 | GPL-2.0 | 7 |
| 8 | Advanced Masks | FiniteSingularity | filter | 1.6.1, 2026-10-24 | GPL-2.0 (UNVERIFIED) | 6.5 |
| 9 | Dynamic Delay | Exeldro | filter | no release found (repo only) | GPL-2.0 | 6 |
| 10 | Background Removal | royshilkrot | filter | forum: 2026-08-09 | GPL-2.0 (UNVERIFIED) | 6 |

All are GPL-compatible as far as seen. Ujwalam is a separate host that loads them as modules, so keep the licence list and source links in the third-party notes.

### 1. obs-shaderfilter - Exeldro
- Link: https://github.com/exeldro/obs-shaderfilter (forum: obsproject.com/forum/resources/obs-shaderfilter.1736/)
- Does: a "User-defined shader" filter. Type or load an HLSL shader. Many ready examples (glitch, bloom-like, chromatic, wobble). Exposes time and audio level to the shader.
- Serves: realism looks (bloom, grain), the camera pop, kill-flash effects, with new looks added as data files, matching "presets are data".
- Without frontend: filter type, should work. UNVERIFIED.
- Activity: top rated (5.00, 40 ratings), updated Oct 2026. Min OBS not stated. Active.
- GPU: low to medium, depends on the shader. Per-effect cost is one full-screen pass. Risk is low. Cap shader count with the safety brake.

### 2. Shadertastic - xurei
- Link: https://github.com/xurei/shadertastic (forum: obsproject.com/forum/resources/shadertastic.2114/)
- Does: shader-based filters and transitions with a metadata file per effect. Users add effects without rebuilding. Effect library at shadertastic.com. Has ONNX face detection for some effects.
- Serves: more transitions beyond fade/luma/stinger, and ready modern effects. A search result says an update renamed it for OBS 32.
- Without frontend: sources, filters and transitions should work. Its settings UI is Qt-free in the OBS properties panel. UNVERIFIED.
- Activity: 1.3.1 on 2026-10-20. Active.
- GPU: low for shaders. The ONNX face effects add model memory (small, but keep them off while live).
- Risk: ONNX Runtime bundled may clash with Ujwalam's own onnxruntime DLL. Test for DLL conflicts.

### 3. Retro Effects - FiniteSingularity
- Link: https://github.com/FiniteSingularity/obs-retro-effects
- Does: 15 effects: chromatic aberration, CRT, VHS, scanlines, digital and analog glitch, bloom, posterize, dither, matrix rain.
- Serves: eye-catching modern/retro effects and a ready bloom for the realism look. Good for hit/kill glitch bursts.
- Without frontend: filters, should work. UNVERIFIED.
- Activity: 1.1.1, 2026-10-24, rated 4.96 (28). README lists OBS 28-30, so 32.x is UNVERIFIED.
- GPU: low to medium. Bloom is the heaviest. Flash safety (3 flashes/s) must still be enforced by Ujwalam around glitch effects.

### 4. Stroke Glow Shadow - FiniteSingularity
- Link: https://github.com/FiniteSingularity/obs-stroke-glow-shadow
- Does: outline, glow and drop shadow for any masked or transparent source. Inner/outer, solid colour or another source as fill. Dual Kawase blur is cheaper.
- Serves: pop for face cutouts, mascots, name tags and kill banners on the H and V canvases.
- Without frontend: filter and source. UNVERIFIED.
- Activity: 1.6.1, 2026-10-24, rated 5.00 (20). README lists OBS 28-30.
- GPU: low to medium. Use the Fast stroke and Dual Kawase options, not More Accurate (doubles samples).

### 5. Composite Blur - FiniteSingularity
- Link: https://github.com/FiniteSingularity/obs-composite-blur
- Does: blur filter with several blur types and masks (gaussian, box, Kawase, pixelate, and others).
- Serves: the 9:16 canvas. A blurred copy of the H frame behind the V framing looks modern. Also a focus-pull on a pop.
- Without frontend: filter. UNVERIFIED.
- Activity: 1.6.1, 2026-10-24. Active.
- GPU: medium for big radii. Use Kawase on the V canvas and a small radius. Ujwalam may already have its own blur, so check before adding.

### 6. Replay Source - Exeldro
- Link: https://github.com/exeldro/obs-replay-source
- Does: keeps the last N seconds of a source in memory and plays it back at slow or fast speed.
- Serves: the replay picture-in-picture. Kill replays in slow motion straight from memory, without disk.
- Without frontend: the source works. The hotkey and "save replay" buttons use the properties panel and frontend hotkeys, so trigger them through Ujwalam's own calls. UNVERIFIED.
- Activity: 1.8.2, 2026-11-02, note "fix crash with internal frames for OBS 32+" (good sign for 32.x).
- GPU/RAM: main cost is system RAM (seconds x resolution), not VRAM. Keep the buffer short (10-20 s) on this laptop.

### 7. 3D Effect - Exeldro
- Link: https://github.com/exeldro/obs-3d-effect
- Does: 3D tilt, rotate, perspective and (new) shear for a source.
- Serves: camera pop and entrance/exit motion, card flips for alerts.
- Without frontend: filter. UNVERIFIED.
- Activity: 0.1.5, 2026-11-15, rated 4.83 (24). Young plugin (0.x), so fewer users.
- GPU: low.

### 8. Advanced Masks - FiniteSingularity
- Link: https://github.com/FiniteSingularity/obs-advanced-masks
- Does: build masks from shapes, gradients and sources, then apply to filters.
- Serves: reveal wipes, vignette-style focus, shaped camera frames for H and V.
- Without frontend: filter. UNVERIFIED.
- Activity: 1.6.1, 2026-10-24, rated 4.77 (26).
- GPU: low. Medium value: Ujwalam already has luma wipes and shader transitions, so this is an add-on only.

### 9. Dynamic Delay - Exeldro
- Link: https://github.com/exeldro/obs-dynamic-delay
- Does: delays a source with a filter, changeable while running.
- Serves: lip-sync between a camera and the game card feed (known libobs video-sync delay on the game input). Replaces fixed offsets.
- Without frontend: filter. UNVERIFIED.
- Activity: no release entry found on the page (UNVERIFIED), small repo (44 stars). Low activity.
- GPU/RAM: holds frames in memory. Keep delays short.

### 10. Background Removal - royshilkrot (obs-backgroundremoval)
- Link: https://github.com/royshilkrot/obs-backgroundremoval (forum resource, 1.7M downloads, rated 3.5)
- Does: AI removes the background behind a person, plus low-light enhance, via ONNX models.
- Serves: the background-removal idea without a green screen, and camera cutouts for the 3D mascot or pop layouts.
- Without frontend: filter. UNVERIFIED.
- Activity: forum update 2026-08-09. Moderately active. Licence UNVERIFIED (believed GPL-2.0).
- GPU: this is the riskiest. The model runs on CPU or GPU. On a 6 GB card that is already running NVENC, Whisper and face AI, a GPU model competes for VRAM. Use the CPU or smallest model, test with the safety brake, never turn it on while other AI is loaded.
- Overlap: Ujwalam already has face AI and may build its own segmentation. Treat this as a stop-gap.

## Practical notes

- The plugin manager should list each plugin with its filter, source and transition ids, and mark frontend-dependent ones as "UI parts disabled".
- Add every plugin to the per-plugin disable list by default, and enable one at a time with a load test (a crash in a plugin must not stop the stream).
- Use zip builds, not Windows installers (installers write to Program Files and, in newer releases, the OBS 33 folder layout).
- Before using any shader or glitch effect live, run the flash-rate check.

## Considered but rejected

| Plugin | Reason |
|---|---|
| Move (Exeldro) | Already chosen for the layer-move work, so excluded from the 10. |
| Aitum Vertical / Aitum Multistream / Aitum Stream Suite | Ujwalam already streams H and V to four platforms natively. These are dock based (Qt), so mostly unusable here. |
| Multiple RTMP outputs (sorayuki) | Native multi-output exists. Dock UI. Last update 2020. |
| Source Record (Exeldro) | Ujwalam has its own recording and clip path. Duplicates it. |
| StreamFX (Xaymar) | Latest releases seen are 2023, built for OBS 29. Stale and risky on 32.x. |
| Advanced Scene Switcher | Heavy on the frontend and docks. Ujwalam has its own rules and event system. |
| Input Overlay | Keyboard and mouse overlay. A mobile game has no keys. Last update 2024. |
| DistroAV (NDI) | Not needed for a local-first host. Pulls in the NDI runtime. |
| Scene as Transition (Exeldro) | Native transitions already cover this. Licence not stated on the page. |
| Downstream Keyer / Scene Notes Dock | Docks only. Do not work without the OBS window. |
| Bongobs Cat, win-capture-audio | Not a fit for the mobile-game focus, and the last update was 2020 and 2022. |
