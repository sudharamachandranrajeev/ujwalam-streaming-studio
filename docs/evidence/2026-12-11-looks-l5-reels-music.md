# Looks L5 (D517): Reel looks and Music pages

Date: 2026-12-11. Branch: `looks-l5`. Status: tests pass; not yet used in the real studio or on a reel made from a real recording.

## What was built

- **Settings > Reel looks.** One group per part, each with "Use the Clips page switches", "Always this one" or "Random from the ticked":
  - transition sets and join sounds;
  - 2D and 3D name looks;
  - K.O. cards, captions and the hook;
  - BeatDrop titles and title depth;
  - long video themes.
- **Reel looks controls.** Change opens controls built from the schema (numbers, on/off and lists only), with Reset. This covers the BeatDrop effects, the reel thumbnail picture and the join sound level.
- **Settings > Music.** Clip music has a mode and a source. The Starting, BRB and Ending scenes can each take one imported track, or keep the scene's own setting.
- **Music volume and Listen.** There is a volume for each part, held to the scene music limits (-40 to 0 dB). Listen plays about 10 s on the headphones, off air only, using the host's own Listen.
- **Customise buttons.** Settings > Clips has "Customise look" and "Customise music" buttons, and its switches stay as they were.
- **Clip renderer.** `services/clip/reel_looks.py` reads the store from the next reel. The reader is cached by file time and size; a broken file gives the shipped looks. It covers:
  - `clip_look.effective`
  - `beatdrop_fx.params_for`
  - `beatdrop_titles`
  - `reel_name3d.looks`
  - `reel_captions.load_style`
  - `reel_hook.effective_hooks`
  - `reel_thumbnail`
  - `long_theme.pick`
  - `reel_transition.plan_set`
- **Previews.** `services/clip/looks_preview.py` draws a 15-frame loop at 240 px for transition sets, 2D names and captions. It runs only when Show preview is clicked, through the L0 queue (never on air, one job at a time). The other parts say where they show.
- **Imported tracks.** A track is converted once with ffmpeg (hidden window) to `<data>/music/track-<item id>.wav`. The scene music routes then offer it as a mood. Made-here synth beds are never offered on the Music page.

## Guards

- **Calmer only.** Flash, glow, alpha, brightness, saturation and rate keys cannot go above the shipped value.
- **Entrance and exit times.** Entrances are kept under 600 ms and exits under 400 ms.
- **No colour, text or file controls.**
- **Strict routes.** Routes refuse unknown keys and unknown ids. There is no path input; tracks are picked by library id only.

## Tests

- `node --test tests/looks-reels-music.test.mjs`: 14 pass. Covers the model, parity, routes, previews only on click, and imported tracks as scene music.
- `python -m unittest tests/py/test_reel_looks.py`: 9 pass. Covers parity, the cache, a broken store, every pick point, and real ffmpeg preview loops.
- The related Python clip modules: 219 tests pass (2 skipped).
- The node and Python resolvers both pass the shared fixture `tests/fixtures/looks-parity.json` ("reels").
- `node --test tests/package-alpha.test.mjs`: 23 pass, 1 skipped. The new files ship.
- `npm run build:studio` built. Then `UJWALAM_HEADLESS=1 node --test tests/studio-qml-settings.test.mjs` passed:
  - the L0, L5 Reel looks, L5 Music, search, nav, sideways and Settings > Clips tests.
  - `node tools/live-check.mjs` said "off air" before the run.
- The commit hook ran ci 9/9.

## UNVERIFIED

- **Text-only previews.** 3D names, K.O. cards, the hook, BeatDrop effects and titles, the thumbnail and long video themes have no picture preview; their cards say where they show.
- **Real use.** Nothing has been tried in the real studio or on a reel from a real recording.
- **Random captions.** The random captions pick is seeded by time, so it is not repeatable per reel.
- **Imported tracks as reel music.** They are not yet a clip music source; they are used for scene music only.
- **Scenes by name.** The track is set on scenes whose names contain start/starting/intro, brb/be right back/break or end/ending/outro. It is not applied to scenes added later.
