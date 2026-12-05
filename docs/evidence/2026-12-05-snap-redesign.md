# Kill snap redesign: V save, random filter, 3D element, modern text (D490, 2026-12-05)

User request (2026-12-05): "the snaps needs to posted from vertical. and add random effects, filters and good modern
advanced 3d elements either related to streamer or game. the text getting added is still basic." The user's choices:
3D from Blender; themes game, streamer (brand name and logo, local only) and trending formats.

Status: tests and local sample renders PASS. UNVERIFIED on a real stream and on a real Instagram story.

## What changed

- **From the V save:** already fixed in 932d9dcc (the save's canvas is matched case-blind). Every styled snap below was
  rendered from a 1080x1920 V recording.
- **3D element library** (`tools/snap-elements.mjs`, `services/clip/blender/snapfx.py`, recipes in
  `data/posting/snap-elements.json`): rendered offline with the portable Blender 5.3 (Eevee, transparent film), then
  encoded as WebM VP9 with alpha. Output and `manifest.json` go to the gitignored `data/posting/local/snap-elements/`.
  Each job: `tools/live-check.mjs` first (LIVE or unknown stops the run), one Blender job at a time, BelowNormal, 4
  threads; ffmpeg encode with 2 threads. The streamer elements take `{brand}` / `{initials}` from
  `data/profile.local.json` at render time; the brand text exists only in the local folder.
- **Random per snap** (`services/posting/snap-style.mjs`): one filter (the 7 existing looks plus 6 new CPU recipes:
  glow, chroma split, grain, punch zoom), one 3D element and one of 6 text styles. Seeded RNG (`style.seed`), weighted,
  no repeat of the last 2 filters, 3 elements, 2 text styles, 3 hooks. Elements over 3 flashes/s are never loaded or
  picked. An element that needs a streak or a multi-kill is picked only when the save's labels show one.
- **Modern text** (`data/posting/snap-text.json`, research in `2026-12-05-snap-text-research.md`): a 1-3 word hook,
  animated (pop, slide-up, word by word), with a stroke, highlight word, 3D bevel, neon halo or colour block; plus one
  call-to-action line and the socials line. Values are filled only from whitelisted labels and the profile.
- **Switch:** Settings, Socials block: "New kill snap style: each snap gets a random filter, a 3D effect and bold modern
  text (off = the plain snap)". ON by default (`kill-snap-style`, switch only; `stories.mjs` `SWITCH_ONLY`).
- **Not done:** speed ramp. A still snap has no motion to ramp, and a clip snap would need re-timed audio. Left out.

## Element library (rendered 2026-12-05, studio open, off air)

Folder: `C:\AI\Claude\Ujwalam\data\posting\local\snap-elements\` (gitignored). Blender and encode times are wall
seconds on the laptop (RTX 4050 Laptop, Eevee).

| id | theme | slot | s | Blender s | encode s | KiB | flashes/s |
|---|---|---|---|---|---|---|---|
| ring-energy-cyan | game | centre | 1.4 | 24.9 | 5.4 | 452 | 0 |
| ring-double-gold | game | centre | 1.6 | 15.2 | 2.9 | 395 | 0 |
| shards-glass | game | centre | 1.6 | 14.2 | 3.2 | 493 | 0 |
| burst-sparks | game | centre | 1.0 | 13.1 | 1.6 | 140 | 0 |
| hud-reticle | game | centre | 2.0 | 27.7 | 6.0 | 546 | 0 |
| streaks-dof | trend | centre | 1.4 | 23.5 | 2.0 | 164 | 0 |
| holo-frame | trend | full | 2.0 | 20.1 | 5.3 | 443 | 0 |
| chevrons-rank | game | top | 1.8 | 11.8 | 1.5 | 155 | 0.5 |
| callout-multikill | game | top | 1.8 | 11.3 | 2.0 | 208 | 0.5 |
| callout-streak | game | top | 1.8 | 11.4 | 1.7 | 184 | 0.5 |
| brand-title | streamer | top | 2.0 | 11.7 | 1.6 | 248 | 0 |
| brand-emblem | streamer | top | 1.8 | 14.1 | 3.2 | 159 | 1.5 |

12 elements, 199 s Blender in all. The first holo-frame (with a scan-line panel) was 9013 KiB and took 52.8 s to
encode; the panel was dropped (`panelAlpha: 0`), giving 443 KiB. Chevrons and the three top callouts were made larger
and re-rendered after the contact-sheet check. Each element was looked at on a contact sheet over grey
(`C:\AI\Claude\_data\Ujwalam\scratch\snap-dev\sheet-*.png`).

## Render time and budget (CPU only, libopenh264, 2 threads)

Six saves cut (stream copy) from a local V practice recording under `C:\AI\Claude\_data\Ujwalam\install\data\host\recordings\`
(read-only), each given real-style labels. The real replay saves are under the user's Videos folder (outside C:\AI), so
they were not read. Same kill-snaps code path as live (`createKillSnaps`, `observe`), with a story stub that posts nothing.

| # | labels | plain ms (look) | styled ms (filter, element, text) | styled flashes/s |
|---|---|---|---|---|
| 1 | Triple Kill | 1512 (cinematic) | 2202 (punch-cold, ring-double-gold, bevel-3d) | 0.5 |
| 2 | 4X MULTI-KILL | 2420 (dark-cinematic) | 2744 (dark-cinematic, ring-energy-cyan, kinetic) | 0.5 |
| 3 | On a 5 killstreak | 968 (gritty-war) | 6660 (punch-cinematic, holo-frame, neon) | 0.5 |
| 4 | Fury Kill, On a 10 killstreak | 899 (cold-high-key) | 3000 (glow-night-neon, callout-streak, pop-stroke) | 0 |
| 5 | none | 941 (cinematic) | 3786 (grain-filmic, burst-sparks, highlight) | 0 |
| 6 | Double Kill | 956 (hdr-vivid) | 1242 (glow-hdr, ring-double-gold, kinetic) | 0.5 |

Before: 0.9-2.4 s. After: 1.2-6.7 s (worst: punch zoom with the full-frame holo frame). The budget is
`renderBudgetMs` 30000 and the ffmpeg timeout 90000, so no light-only fallback was needed; `style.lightOnly: true`
keeps only elements up to 480 px high if a slower machine needs it. No NVENC, CUDA or GPU filter in any argv (test).
All plain and styled samples measure at most 0.5 flashes/s (limit 3).

Samples (local only, not posted): `C:\AI\Claude\_data\Ujwalam\scratch\snap-samples\styled-1.mp4` to `styled-6.mp4`,
`plain-1.mp4` to `plain-6.mp4`, with `styled-results.json` and `plain-results.json`.

## Tests

`node --test tests/posting-snap-style.test.mjs tests/posting-kill-snaps.test.mjs tests/posting-stories.test.mjs`
(BelowNormal, TEMP in scratch): 58 tests, 58 pass, 0 fail, 0 skipped. `node tools/lint.mjs`: 0 findings.

New in `tests/posting-snap-style.test.mjs`: data checks; seeded pick is the same for the same seed and never repeats the
last N filters, elements and text styles; element needs, brand and flash limit (an element at 3.5 flashes/s is never
picked; the library drops one at 4); light-only; template fill and whitelist-only labels (a player-like name and chat
text are ignored); every style x band x hook (longest values) and every CTA inside the safe zone; every element recipe
inside the safe top and bottom bands; CPU-only argv with the VP9 decoder before the element input; no time-varying
brightness in the recipes; the switch on by default and in the summary; brand values from the profile only; a real
styled CPU render (1080x1920, at most 3 flashes/s). `tests/posting-kill-snaps.test.mjs`: the style-on snap records
filter, element and text; the switch off gives the plain snap.

## UNVERIFIED

- Instagram story safe zone (250 px top, 340 px bottom, 40 px sides): third-party guides; Meta gives no figure.
- The top text band (440 px) suits the user's current V layout (facecam ends near 430 px); other layouts not checked.
- Element sides: elements are 1080 px wide with transparent margins; the drawn content was checked by eye only.
- The "logo" is a 3D monogram of the brand initials: the profile has no logo file. Not compared with the real logo.
- Real stream: no styled snap has been made or posted live yet. Viewer reaction to the new text: unknown.
