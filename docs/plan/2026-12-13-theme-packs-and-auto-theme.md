# Theme packs, new scene types and automatic theme switching — plan (2026-12-13, user request)

Status: **requested by the user 2026-12-13** ("design scenes based on themes and turn on auto-switching to different
scenes and different theme sets automatically"). Dropped in `docs/inbox/` because another session held the agent
lock and the studio was running (resource guard blocks builds). Next session: summarise, confirm the defaults
marked DEFAULT below, then move to `docs/plan/` with an INDEX row.

Reference files (local only, never committed; brand-free placeholders): `C:\AI\Claude\_data\Ujwalam\scene builder reference\`
- `Gemini first theme\` (122 files) -> theme **Solar Obsidian**
- `second theme\` (66 files) -> theme **Geiger Bunker**

## User decisions (2026-12-13)

1. The engine picks the theme intelligently while live: game, the game feed's colour scheme, and seeded randomisation.
2. The theme may change at any time during a stream (guards below decide the exact moment).
3. Screen Share, Co-op Dual Cam and Watch Party stay manual. Just Chatting can be switched to while in Lobby.
4. Every scene type and every theme (new and existing) can be picked by the user while live, and also by the
   random automatic mode.
5. Green-screen and magenta-key MP4s are converted to transparent WebM locally (approved).
6. Theme names chosen by the agent: Solar Obsidian, Geiger Bunker.

## Defaults (agent's proposal, confirm)

- DEFAULT: an automatic theme change waits for the next scene switch or a quiet moment (no pop-up, takeover,
  clutch or alert on screen), with at least 10 minutes between automatic changes. A manual pick applies at once.
- DEFAULT: the random pool holds every dark theme; light themes (daylight-blue, mint-paper, studio-light,
  ujwalam-light) are left out of gameplay scenes; seasonal themes only inside their date window.
- DEFAULT: H and V always share one theme.
- DEFAULT: a theme pack that has its own stingers, ambient loops and alert sounds swaps them with the colours;
  a colour-only theme keeps the shared assets.
- DEFAULT: Just Chatting = a button shown only in Lobby, plus a one-click suggestion after 5 minutes in Lobby
  with the mic active (never switches on its own).
- DEFAULT: the Mission family stays manual, and is eligible for automatic picks only for games whose data tags
  them `tactical`.
- DEFAULT: the game feed's palette is sampled on the CPU every 30 s (existing `services/scene-builder/palette.mjs`
  / `colour.mjs`), nothing leaves the PC.

## Scene types

| Scene type | State | Switching |
|---|---|---|
| Starting Soon | exists | auto (starting) |
| Lobby | exists | auto (lobby) |
| Gameplay | exists | auto (match) |
| Gameplay Minimal | **new** | auto (match), alternates with Gameplay by seeded pick |
| Post-Match Debrief | **new** | auto (post-match) |
| BRB | exists | auto (brb) |
| BRB Replay Reel | exists | auto (long brb) |
| Ending Credits | exists | auto (ending) |
| Just Chatting | **new** | manual, Lobby only (+ suggestion) |
| Screen Share | exists | manual |
| Co-op Dual Cam | **new** | manual |
| Watch Party | **new** | manual |
| Mission (Board, Command, Drone, NVG, Radar, Uplink) | exists | manual (+ auto for `tactical` games) |

New scene types are templates in `data/scene-templates/` with a role for the auto-scenes state machine
(`data/live/auto-scenes.json`, D511). Every template is theme-agnostic: geometry + slots; the theme gives the look.

## Themes

| Theme | Kind | Notes |
|---|---|---|
| **Solar Obsidian** (new) | full pack | obsidian `#0B0D12`, frosted glass `#141821`, solar amber `#FF9F1C`, cyan `#2EC4B6`, white `#F4F6FA`; machined carbon + glass; 12 scene references, 13-piece element kit, 4-5 stingers, ~20 element animations, ambient loops (embers, hex grid, prisms, shards, sparks). Key colour: green. |
| **Geiger Bunker** (new) | full pack | rusted riveted steel, hazard-stripe amber, radioactive green, cyan edge light, segmented LCD digits; post-apocalyptic bunker. Key colour: magenta `#FF00FF` (good: no clash with its greens). References: starting soon, lobby, studio chat, BRB, post-match debrief, replay frame, ending; webcam frames (steel, octagonal, bunker); ~45 animations: blast-door stinger (2), dosimeter follower ticket, Geiger-segment goal bar, steel CTA capsule, gifted-subs, tug-of-war poll bar, scrolling zone-feed strip, mic-muted button, speaking-waveform pills, elimination punch, wings, crown, plaques, toasts, ambient (dust motes, radioactive ash, light leak, hex grid, neon halo). |
| aurora-glass, copper-graphite, molten-stone, neon-arcade, retro-wave, sand-teal, tactical, tactile-forge, teal-grid, violet-night, ujwalam-night | exist, dark | colour themes, shared assets |
| daylight-blue, mint-paper, studio-light, ujwalam-light | exist, light | not in gameplay random pool |
| blood-moon, halloween-2026 | exist, seasonal | date window only |

Each new theme = `data/themes/<id>.json` (theme.schema.json) + a theme pack folder (stingers H+V, element
animations, ambient loops, optional sounds) with a manifest; per-theme textures as in `data/theme-textures/molten-stone/`.

## Asset problems found (fix in the pack build)

- All animations are MP4 (no alpha): key to transparent WebM (VP9 alpha), one H and one V where needed.
  Solar Obsidian keys green (its cyan is near the key: check spill); Geiger Bunker keys magenta.
- Flow clips are ~8 s: trim each to entrance < 600 ms, idle loop, exit < 400 ms; stingers get a `pointMs` cut point
  where they are fully opaque (as `scene-transition-stinger` requires).
- Images are mock-ups with baked text (gibberish chat, placeholders): use as scene-builder references and style
  guides; rebuild elements as token-driven HTML. Usable directly after a check: the PNG webcam rings and replay
  windows (Solar Obsidian), the magenta-key webcam frames (Geiger Bunker, after keying).
- Solar Obsidian V starting screen puts chat in the right 140 px safe zone: move it.
- Duplicates to drop: `Plasma_ribbons_ignite_along_peri…_c5600e26 (1).mp4`, `Pill_waveform_speaking_slides_left_1c29f515 (1).mp4`,
  `Chip_slides_in_and_ticks_536def57 (1).mp4` (compare hashes first).
- Every animation must pass `fx test` (<= 3 flashes/s measured from rendered frames); blast doors and sparks are
  the likely risks.

## Theme engine (automatic picks)

- Score = game affinity (data per game: `data/games/<id>/` lists suited themes and tags) + palette match (game feed
  palette vs theme tokens, CPU) + seeded weighted random with no-repeat-last-N (the settled pool method).
- Live controls (studio + control page): theme picker, scene-type picker, **Keep this theme** lock, "Shuffle now".
- Guards: never during takeover / clutch / pop-up / alert; minimum gap; flash rule; one change applies to H and V
  on the same frame through the normal transition path.
- Flags (off by default, switchable while live): `theme-auto`, `theme-pack-solar-obsidian`, `theme-pack-geiger-bunker`,
  `scene-types-v2`.

## Steps

- TP0: theme JSONs for both themes; pack manifest schema; local reference path in `data/profile.local.json`.
- TP1: key + trim + WebM conversion tool run (ffmpeg already used by the project; studio closed; low priority),
  hash dedupe, `fx test` on every clip; evidence file.
- TP2: new scene templates (Gameplay Minimal, Post-Match Debrief, Just Chatting, Co-op Dual Cam, Watch Party),
  H and V, safe zones checked; scene-builder reads of the reference images as fixtures.
- TP3: element presets per theme (counter, CTA, goal, lower third, now playing, ticker, alerts, spotlight, poll,
  victory, kill banners, MVP crown, webcam frames, speaking waveform, mic-muted badge).
- TP4: theme engine + live pickers + lock; auto-scenes gains the new roles and the Lobby-only Just Chatting rule.
- TP5: evidence (H and V captures per scene per theme, fixture runs); done only after one real stream with no
  high-severity feedback.

Depends on: chat box plan (`2026-12-13-chat-box-on-stream.md`) — most references show a live chat panel.
