# D523 TP3 clips: theme pack clips, stingers and ambient loops (2026-12-17)

Branch `feat/theme-pack-assets`. Decision entry: D523 in `docs/plan/2026-10-29-v1-decisions.md`.
Status: built and tested headless; behind the flag `theme-pack-clips` (OFF by default). Not used on a real stream.

## What was built

| Part | Where |
|---|---|
| Bindings (clip ids only, no media) | `data/theme-packs/solar-obsidian.json`, `data/theme-packs/geiger-bunker.json` |
| Resolver, pack state, trims | `services/themes/theme-pack-assets.mjs` |
| Converter prepare mode (stinger and alpha variants, marks, cut point) | `tools/theme-pack-convert.mjs --prepare <pack root> [--theme <id>]` |
| Routes `/_ujwalam/theme-pack.json` and `/_ujwalam/theme-pack-clip/<theme>/<file>.webm` | `services/overlay-server/static.mjs`, `index.mjs` |
| Element clip layer | `services/overlay-server/pages/ujwalam-elements/elements.js`, `index.html` |
| Ambient page | `services/overlay-server/pages/ujwalam-ambient/` |
| Pack stinger as scene transition | `services/studio-ui/theme-pack-stinger.mjs`, `services/studio-ui/server.mjs` (transitionSync) |
| Flag and switch | `data/flags.json` (`theme-pack-clips`), `app/studio/qml/SettingsShow.qml` |
| Alert box: readable on a dark plate, tidy line breaks | `services/overlay-server/pages/ujwalam-alert-box/alerts.js`, `index.html` |
| Registry | `registry/functions/theme-pack-{ambient,stinger}.json`, `registry/presets/theme-pack-*.json` |
| Tests | `tests/theme-pack-assets.test.mjs` |

The pack media stay local in the pack folder (`paths.theme_packs` in the local profile, else `<data root>/theme-packs`).
Nothing from that folder is committed.

## How the cut point (pointMs) is checked

1. A stinger window (`inMs`..`outMs`) is picked by eye from contact sheets at 8 frames a second: the span where the
   clip covers the whole frame. The windows are written in each binding's `stingerWindows`.
2. `theme-pack-convert --prepare` makes the stinger file: trim to the window, scale to 1920x1080 (V: centre crop
   `crop=ih*9/16:ih` then 1080x1920), alpha fade in and out (`fade=...:alpha=1`), VP9 with alpha, one thread.
3. It decodes the made file's alpha plane at 96x54 (nearest) and finds the frames whose lowest alpha is 255 (the
   opaque span). `pointMs` from the binding is kept only if it falls inside that span; otherwise the item is marked
   "needs a look" and the command exits 1.
4. The made file also goes through the fx test's flash detector (`services/overlay-server/flash-detect.mjs`, at most 3
   flashes per second); its peak is written next to the cut point.

| Solar Obsidian stinger | window (ms) | fades in/out (ms) | opaque span (ms) | pointMs | flashes/s H / V |
|---|---|---|---|---|---|
| camera-aperture-blades-closing-t (not used) | 0-1000 | 200 / 300 | 208-708 | 600 | 0 / 1 |
| obsidian-panels-closing-transition (bound) | 375-1625 | 250 / 300 | 250-958 | 600 | 1 / 1 |
| broadcast-stinger-transition-sweep (not used) | 500-1250 | 150 / 200 | 167-583 | 375 | 0 / 0 |
| transparent-broadcast-stinger-tr (not used) | 375-1125 | 150 / 200 | 167-583 | 375 | 0 / 0 |

Only the panels stinger is bound. The other three have colour codes (`#141821`, `#2EC4B6`, `#FF9F1C` and others) and
made-up numbers drawn in them by the clip maker; on stream they read as stray text. They are listed in the binding's
`notUsed` with that reason. The panels clip was checked on a contact sheet of the whole source at 4 frames a second: dark
panels, an amber flare and sparks, no words, numbers or codes.

Panels stinger, alpha per frame of the made files (24 fps, 30 frames, lowest alpha over an 8x4 nearest grid), H and V
the same: frames 0-5 rise 0, 43, 85, 127, 170, 212; frames 6-22 are 255 (250-958 ms); frames 23-29 fall 248 to 36. The
cut at 600 ms is frame 14, fully opaque. The earlier remark that the 600 ms picture "showed no panel" was a misreading:
at that point the frame is the dark panel face with the flare starting; the new cut-point pictures show the flare across
the full frame with no game showing through.

Geiger Bunker has no stinger: both blast-door clips were left out by the converter (background neither a key colour
nor black). The canvas keeps its own transition (the shared stingers in `data/transitions/stingers`).

Prepare runs (all ended `0 need a look`, exit 0): whole pack folder twice, then `--theme solar-obsidian` after the
victory banner was rebound (the first pick, chevron wings, has the word RAID drawn in it).

## Element clip marks (box = drawn area as fractions of the frame; full = first-last frame where the drawn area is full)

| Clip | role | box (x, y, w, h) | full (ms) |
|---|---|---|---|
| animated-amber-header-unfolding (lower third) | backplate | 0.0833, 0.037, 0.875, 0.8889 | 625-5250 |
| carbon-brackets-sliding-and-fading (webcam frame) | backplate | 0, 0, 1, 1 | 3833-3917 |
| ticket-animation-on-green-screen (spotlight) | backplate | 0.1667, 0, 0.6771, 0.7593 | none |
| vinyl-rotating-on-green-screen (now playing) | accent | 0.0313, 0.1296, 0.7708, 0.7963 | none |
| geometric-crown-drops-and-hovers (MVP crown) | accent | 0.2292, 0.1111, 0.5208, 0.7778 | 750-958 |
| emblem-wings-unfold-on-green (victory banner) | accent | 0.0104, 0.037, 0.9792, 0.7037 | 5625-5917 |
| vertical-bars-animating-to-speech (Geiger, speaking) | accent | 0.1146, 0.1667, 0.7708, 0.6667 | none |
| mic-muted-button-on-magenta (Geiger, mic muted) | accent | 0.2396, 0.3704, 0.5208, 0.2593 | none |
| crown-hovers-and-drops-in (Geiger, MVP crown) | accent | 0.2917, 0, 0.4167, 1 | none |

Box method: alpha plane at 96x54, a pixel counts at alpha 64 or more, a row or column counts with 2 or more pixels
(sparks and noise do not widen the box). Black-backed clips get a luma alpha `clip((val-20)*3,0,255)`.

Trims: entrance plays start..full-from at a speed that fits 550 ms, holds on that frame while the element is up, and
the exit plays full-to..end in at most 350 ms (rule: entrances under 600 ms, exits under 400 ms).

## Ambient only where no game is shown

Ambient loops are drawn only in the scenes a pack lists in `ambientScenes` (data, in each binding):
`starting-soon`, `brb`, `brb-highlights`, `ending`, `just-chatting`. The ambient page is given the scene as
`?scene=<scene template id>` and shows nothing for any other scene, or with no scene. The resolver also checks each
listed scene's template in `data/scene-templates/`: a template with a `game` or `screen` slot, or one that is missing or
unreadable, is dropped with a plain note, so a binding cannot put ambient over the game by mistake. `lobby` is left out
because its template has a game slot. Reason: over gameplay the loops looked like dirt on the lens.

## Alert box text

On a pack theme the plate token `--plate-bone` is dark (Solar `#1b2029`) while the shared alert card writes in
`--ink-shadow`, so the last line was dark on dark. The page now reads the plate token per alert; a dark plate (relative
luminance under 0.18) switches the card text to `--ink`. Tokens only, no colour in the page. Line breaks: a platform
chip and the name after it never break apart, and a short closing phrase (24 characters or fewer, such as "a Tier 1
subscription!") stays on one line. The gift alert now reads "ViewerOne just gifted / ViewerTwo / a Tier 1
subscription!" instead of leaving "subscription!" alone on the last line.

## Tests

All runs headless: `UJWALAM_HEADLESS=1`, `UJWALAM_DATA_ROOT=<data root>\scratch\2026-12-17-theme-packs`, one file at a
time, lowest priority.

```
node --test tests/theme-pack-assets.test.mjs
# tests 16  pass 16  fail 0    (after the ambient-scenes, stinger and alert changes)

node --test --test-concurrency=1 --test-reporter=tap <27 touched-area files: theme-pack-assets, theme-pack-convert,
  feature-settings, flags, elements*, element-flash-static, overlay-server, overlay-themes, registry*,
  studio-qml-stream-theme, studio-ui-transitions(-d394), theme-css-follow, theme-engine, studio-ui-auto-theme,
  transitions-stingers, looks-transitions>
# tests 279  pass 274  fail 4  skipped 1
```

The 4 failures:

- `elements.test.mjs` "parseCanvas and run": the page asked for the pack before the elements, so the test's first fake
  answer went to the pack. Fixed (elements first, then the pack). Re-run of `elements.test.mjs` and
  `theme-pack-assets.test.mjs`: 67 tests, 66 pass, 1 fail (the registry one below).
- `elements.test.mjs` "registry validates", `registry.test.mjs` "real registry passes" and "base fixture passes": every
  error is `legacySource "legacy/..." does not exist on disk`. The worktree has no `legacy/` folder (private, not in
  git); no other error in the output. Same in `npm run validate:registry` (67 errors, all legacySource).

`node tools/lint.mjs`: `lint: 0 finding(s), 47 allow marker(s)`.

`node tools/run-tests.mjs` was not run: the resource guard holds the full runner while the studio is open.

## Visual gate

Rendered with Edge headless (`--headless=new --virtual-time-budget=9000`) from the real element, ambient and alert pages
served by `createStaticServer`, H 1920x1080 and V 1080x1920. The pictures hold game footage, so they stay in the
gitignored `docs/evidence/private/2026-12-17-theme-packs/`.

Second round (after review): each scene is laid out from the real scene template's slots (`data/scene-templates/`).

- Gameplay (`gameplay.json`): the game frame in the game slot (H full frame, V the band at 0.26), the webcam frame at
  the camera slot with a plain person-shaped stand-in inside (no face), the alert at the alerts slot, CTA pill and goal
  bar in the chat slot (H right-aligned to its right edge). The ambient page is loaded with `?scene=gameplay` and draws
  nothing. No lower third, so no "Be right back". Nothing covers the scoreboard (top left) or the minimap (top right).
- BRB (`brb.json`): the stage token as backdrop, ambient with `?scene=brb`, the lower third ("Be right back") at the
  graphics slot, CTA pill and goal bar in the chat slot.
- Solar stinger: the made panels stinger at its 600 ms cut point over the game frame, H and V.

Pictures (both packs, H and V): `2026-12-17-<theme>-<h|v>-gameplay.png`, `2026-12-17-<theme>-<h|v>-brb.png`,
`2026-12-17-solar-obsidian-<h|v>-stinger-cut-600ms.png`. Checked by eye: alert text light on the dark plate and broken
as above; the webcam frame sits inside the camera slot (its brackets are drawn a little inside the slot edge); BRB
ambient fills the backdrop behind the text; the stinger covers the whole frame at the cut.

First round, what the pictures showed and what was changed:

- Ambient loops at the first opacities (embers 0.6, dust 0.6) covered the game with large blobs. Lowered to embers 0.2,
  Solar grid 0.15, dust 0.3, Geiger grid 0.12.
- Geiger CTA pill: white text on a solid lime plate was hard to read. The preset now uses the dark glass plate.
- Goal bar with the tag shape had no padding (text against the top and left edge). The page now pads goal bar boxes
  and draws the tag edge.
- The first screenshots were taken while the page server was blocked by a synchronous child process, and with a wall
  clock timeout; they came out blank or half drawn. The gate now runs Edge asynchronously with a virtual time budget.
- Every Solar Obsidian stinger but the panels one has colour codes drawn in it: those three are no longer bound (see
  the stinger table).
- Ambient over the game, the alert text and the scene layout were sent back in review; fixed as described above.

## Review fixes (fresh reviewer, 2026-12-17)

- A stinger plays on a canvas only when the converter passed it there: `opaqueAtPoint === true`, `flash.pass === true`
  and a `pointMs` on that canvas's made-file entry. That `pointMs` is the binding's cut point as the converter checked
  it on the made file (the converter does not pick its own point; it leaves `pointMs` out when the frame there is not
  fully covered). Otherwise that canvas keeps its own transition and a plain note says why; an entry without
  `pointMs` never falls back to the binding's value.
- Ambient fades follow the overlay limits: in at most 550 ms, out at most 350 ms. The page holds any fade to those
  limits, both a `?fadeMs=` in its address and a fade handed to `createAmbient`. The registry range is now 100-550
  (default 550, safe 300-550). Open: nothing builds `?fadeMs=` from the preset yet, so the preset's `fadeMs` does not
  reach the page; the page runs its default (550 in, 350 out).
- The plain notes (what falls back to the shared look and why) show in Settings > Show under the "Theme pack clips"
  switch, from `packNotes` in `GET ui/api/theme`. None while the switch is off.
- The studio's stinger copy is keyed by the made file's hash, so a new prepare run is copied again; a failed copy is
  tried again after 30 s. A copy already on disk is kept only when its own sha256 matches the made file's (the hash is
  cached by size and change time); a same-size copy with other content is copied again.
- An element keeps its own plate until its clip has a frame (`loadeddata`); a clip that fails to load is removed and
  the shared plate stays.
- A clip part too long even at 16x speed is shortened (the entrance starts later, the exit ends sooner), so the time
  on screen stays inside 550 / 350 ms.
- The transition order is one pure function (`services/studio-ui/transition-pick.mjs`): own < Move < pack stinger <
  random pick < the scene's own. Tested with the real pack stinger on H and V, and the switch off on the same instance.
  One studio-server test drives `transitionSync` with a fake host, by order only (the status read at listen, then one
  scene click; the timed poll never runs): with Move and the pack both on, the host refuses the pack stinger on H and V,
  and the next switch asks for Move on both, not the canvas's own fade.

Second review round (same day): `node --test tests/theme-pack-assets.test.mjs`: 25 tests, 25 pass. Touched area, 13
files (theme-pack-assets, theme-pack-convert, feature-settings, overlay-themes, studio-qml-elements,
studio-qml-stream-theme, studio-ui-auto-theme, theme-engine, studio-ui-transitions(-d394), move-layers,
looks-transitions, transitions-stingers): 132 tests, 132 pass, 0 fail. `npm run validate:registry`: OK.

Noted, not changed:

- A changed main clip (not a made variant) is not detected: main files are checked by name and presence only, because
  the record's hash is the source video's. A re-run of `--prepare` after changing a source is needed.
- The ambient page trusts its own `?scene=`: a browser layer added by hand to a gameplay scene with `?scene=brb` would
  show the loops. The server only checks that the pack's list holds no game scene.
- The alert box contrast and line-break fixes, the goal bar padding and the Geiger CTA plate apply to every theme and
  are not behind the flag: they are bug fixes to the shared pages.

## Open (UNVERIFIED)

- Not used on a real stream.
- The host playing a pack stinger from the user looks base (`userluts`) is not tested live; only the transition
  choice and the copy are tested.
- Alert, spotlight, poll, victory and kill banner, MVP crown, speaking waveform and mic-muted pages do not draw their
  bound clips yet; the bindings are served in `theme-pack.json` only.
- The ambient page is not in `data/effects/fx-test.json`, so its flash rate is not measured on rendered frames; each
  loop clip passed `theme-pack-convert --check` (64 of 64 clips under 3 flashes per second).
- No scene template adds the ambient page yet: it is added by hand as a browser layer with `?scene=<template id>`,
  and shows nothing without one.
- The preset's `fadeMs` does not reach the ambient page: nothing builds `?fadeMs=` from it yet, so the page runs its
  default fades (550 ms in, 350 ms out).
- Sounds: the swap path is data only (`sounds` is empty in both bindings); no audio was made.
