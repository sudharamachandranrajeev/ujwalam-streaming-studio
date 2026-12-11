# Looks in Settings: choose and customise every look, with previews (D517)

Approved by the user on 2026-12-11 ("yes approved. these settings to choose asset for different type elements should
be in the settings with previews"). Source survey: every transition, effect and element in the app, 2026-12-11
(summary below). New assets: the user's local elements folder (`paths` in the local profile; never committed).

## Why

Many looks can only be switched on or off, or are picked at random. Their real values (durations, words, colours,
styles) are fixed in `registry/presets/*.json` and `data/**.json`. Settings shows no preview, except the theme cards
and the Elements panel's browser preview.

## What

A new Settings group **Looks**, one page per category:

| # | Page | Covers |
|---|---|---|
| 1 | Scene transitions | type, easing, length, direction, colour, luma wipe, stinger (built-in + imported), per scene; the 6 shader kinds |
| 2 | Game effects | the 27 live-fx effects (timing, words, colours, volume, cooldown), looks Esports/Neon/Fire + user colour sets |
| 3 | Camera pops | the 12 pop effects and frames |
| 4 | Chat effects | 6 Chat Spotlight styles, 8 chat storms, chat charge |
| 5 | Overlay elements and alerts | 14 element types, start/BRB/end cards, viewer alerts (follow, sub, raid), imported banners, ticker, badges, frames |
| 6 | Mission and mascots | tones, palettes, SITREP lines (editable), mascot pack |
| 7 | Scene looks | 7 realism grades, user looks, layer filters |
| 8 | Reel looks | reel transition sets, SFX, 2D and 3D name looks, K.O. cards, captions, thumbnails, hook, BeatDrop effects and titles, long-video themes |
| 9 | Music | clip music, imported tracks, BRB/start/end music |
| 10 | App themes | unchanged (Appearance) |

Every page, the same pattern:

- Choice per item: "Always this one" or "Random from the ones ticked" (same rules as the pools: seeded, no-repeat-last-N).
- Controls are generated from each function's parameter schema and ranges (slider, colour, text, list); nothing is
  hand-built per item. "Reset to default" on each item.
- User changes are stored as overrides in user settings (survive updates). Presets and data files are never changed.
- Flash safety (≤ 3 flashes/s) stays enforced; a control cannot go past a guard.
- Changes apply on air from the next time the effect plays (live-first).
- Imported assets are choices inside their category, each with a preview; picking one is how an asset is chosen for
  an element type.
- The old pages (Game effects, Camera, Chat, Mission, Transitions, Clips) keep their on/off switches and gain a
  "Customise look" link to the Looks page.

## Previews

- A preview card plays a short loop of the real look, rendered by the existing renderers: the host effect renderer
  (`tools/fx-test.mjs` path) for live effects and transitions, the clip renderer for reel looks, Blender for 3D names.
  Stingers and imported clips play their own file.
- Loops are cached locally (not committed); Settings opens instantly.
- After a change, only that card re-renders (one job at a time, low priority).
- While live: cards show the cached loop only; no preview renders on air (GPU rule, D1 and the 2026-11-12 reset).
  Default, not yet confirmed by the user.

## Imported elements

- Drop folder: the user's elements folder. New files are found, processed once and added to the library.
- Green screen removed once offline: videos become alpha WebM loops, image sheets are split into one PNG per graphic.
  Originals are never changed; outputs stay local and gitignored.
- Each item gets kind, length, suggested category and a preview; the app asks the user to confirm the category.
- Text baked into images stays as it is; dynamic text (viewer name) goes beside or under the graphic.

## Build order

One part at a time, each with tests and evidence, on by default (user-requested feature):

- L0: shared parts: schema-driven controls, override store, preview card and render queue, elements import.
- L1: Scene transitions.
- L2: Game effects and camera pops.
- L3: Chat effects, overlay elements and viewer alerts.
- L4: Mission, mascots and scene looks.
- L5: Reel looks and music.

Routing: host and render parts on Opus; pages on Sonnet; each part gets an independent review before merge.

## Open

- AI assistant in the app: decided (D518): the user's Claude, Google and OpenAI subscriptions through their signed-in tools, suggest-then-Apply; built after the first Looks pages.
- Previews on air: cached only (default above) unless the user says otherwise.
