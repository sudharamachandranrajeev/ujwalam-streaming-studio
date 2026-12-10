# Move plugin in Ujwalam, with a scene pack that shows it off (plan, 2026-12-06)

Status: **APPROVED 2026-12-10 as D512** (user: "Yes, download and build"); was plan only (user 2026-12-06). Packaging decided: **bundled in the setup** (MV4). The download and the
build wait for the user's word. User request 2026-12-06: "if the ability in
relation to compatability of Ujwalam to obs plugins is good then add a plan to implement the move plugin
(https://obsproject.com/forum/resources/move.913/) … add at least 5 different scenes … which can show the potential
of the move plugin capability while switching to different scenes."

## Compatibility check (2026-12-06): good

- **libobs version:** Ujwalam embeds libobs 32.1.2 (`data/release/alpha.json`). Move 3.2.x needs OBS 31.1 or newer.
- **Plugin loading exists:** the host loads OBS plugins from the runtime's `obs-plugins/64bit` and from extra plugin
  roots (`obs_runtime.cpp`, `plugin_roots` with `%module%/bin/64bit` + `%module%/data`). It also has a per-plugin
  disable list and logs load failures (`obs_add_disabled_module`, `obs_load_all_modules2`).
- **Frontend library present:** `obs-frontend-api.dll` is in the vendored runtime (`_Vendor/obs-32.1.2/runtime/bin/64bit`), so
  a plugin that links it loads. With no OBS main window the frontend calls return nothing; only features that drive
  OBS's own window (frontend actions in the Move Action filter, OBS hotkeys UI) do nothing. Scene-to-scene moves do not
  need them.
- **Scene switches already use real libobs transitions:** one per canvas (H and V), `obs_transition_start` in
  `studio.cpp`. So the Move transition (`move_transition`) can replace fade or shader transitions per canvas.
- **Licence:** Move is GPL-2.0, like libobs, so loading it is fine. Distribution follows the same rules as the libobs
  runtime: a licence notice plus a source link.
- **Limits (from the plugin pages):**
  - Layers are matched between scenes by source name, so the scene pack must use the same shared sources in every
    scene.
  - Bounding-box type and alignment must match.
  - It does not work in Studio mode with duplicate sources.
  - Reviews report lag next to the StreamElements plugin, which Ujwalam does not load.
  - The project has 123 open issues upstream, so stability is measured on our own stream laptop.

## Steps

- **MV0. Download and load test (needs the user's yes).**
  - Get the Move 3.2.2 Windows build from the official GitHub release, with its SHA-256 pinned in
    `data/plugins/move.json` (source + checked date).
  - Put it in a gitignored plugin root (`.vendor/obs-plugins/move-transition/`).
  - The host log must show it loaded with no module failure.
  - Headless test: two test scenes with the same layers in different boxes; a Move switch. Frames sampled mid-switch
    show the camera box between its start and end place (no jump), on H and V.
  - Measure GPU time and frame lag during a switch against fade.
- **MV1. Host + settings.**
  - The host lists plugin transition types (`obs_enum_transition_types`) and can use `move_transition` per canvas.
  - Its settings (length, easing, curve, zoom) are wrapped from the plugin's own `obs_properties` with their safe
    ranges.
  - It is never in the random pick until tagged (AGENTS.md plugin rule).
  - Settings > Scenes gets a "Move layers between scenes" toggle with visible text, ON once the plugin is present.
  - If the plugin is missing or fails to load, the current transition is used and Settings says why.
  - Plugin crash safety: the existing disable list and no-plugin safe mode.
- **MV2. Scene pack "Move showcase" (6 scenes, H and V).**
  - Every scene uses the same shared layers (game, camera, chat, alerts, brand), so Move can glide each one from its
    old place to its new one.
  - "Add Move scenes" adds them as new scenes and never changes the user's own scenes (import rule).
  - The table below has the H layouts. Each V layout is laid out for 9:16, nothing important cut.
- **MV3. In-scene moves (later, needs the user's word).** The Move Source filter can glide a layer without a scene
  change, triggered by D494 game events. It overlaps the camera pop (D491), so it is only built if the user wants both.
- **MV4. Packaging (user 2026-12-06): bundled in the setup**, so it works right after install. Licence notice in
  `docs/licence-headers.md`, plus a source link (GPL-2).

| # | Scene | H layout (what moves on the switch) |
|---|---|---|
| 1 | Gameplay | Game full screen, camera small bottom-left, chat right, alerts top. (Exists; becomes the pack's home.) |
| 2 | Face focus | Camera grows to centre-large; game shrinks to a top-right card; chat slides to the bottom strip. |
| 3 | Split duo | Game 2/3 left; camera top-right and chat bottom-right as a column. Layers slide sideways. |
| 4 | Highlight | Game full screen, slightly zoomed; camera flies to a small top-centre bubble; chat slides off-canvas. |
| 5 | Lobby grid | Game, camera, chat and alerts as four tiles (2x2); every layer glides into its tile. |
| 6 | Cinematic | Letterbox bars slide in; the game fills the band; the camera drops to a thin bottom-right strip; chat off-canvas. |
| 7 | Be right back | Game and chat shrink into the centre logo card; the camera fades to a corner bubble. (Optional, uses BRB.) |

## Rules kept

- No download or install without the user's yes. The plugin's files never go in the repo; versions and hashes live in
  `data/plugins/`.
- New feature ON with a visible toggle (user-requested); switchable while live.
- Measured on the stream laptop before it is used live; never tested on real platforms before loopback passes.
- Each scene template carries `status: unverified` until it is used on a real stream.
