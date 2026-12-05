# 2026-12-05 — Camera pop effects: what other streaming tools offer (research, D491)

Scope: web research only, to find more camera pop effects worth building later. Nothing here was built. All pages were
read on 2026-12-05. Download counts and dates are what each page showed that day.

## Sources

| Source | What it shows | Date on the page |
|---|---|---|
| OBS forum: Scale To Sound (`obsproject.com/forum/resources/scale-to-sound.1336/`) | Scales a source with the mic level, frame by frame ("bounce while you talk"); about 133k downloads | updated 2025-07-13 (the GitHub README is undated) |
| OBS forum: Move Transition (`obsproject.com/forum/resources/move.913/`) | Moves, scales and rotates sources with easing curves, including overshoot ("back", "elastic", "bounce") and slide-ins; 2.7M downloads, the most used OBS motion plugin | updated 2026-11-14 |
| OBS forum: obs-shaderfilter (`obsproject.com/forum/resources/obs-shaderfilter.1736/`) | Shader filters: glow, chromatic aberration (RGB split), glitch, rounded and circle masks; 351k downloads | updated 2026-10-24 (a chromatic aberration forum thread is undated) |
| OBS forum: Retro Effects (`obsproject.com/forum/resources/retro-effects.1972/`) | CRT, scan lines, colour bleed, digital glitch filters | not recorded |
| OBS forum: BetterStreams (`obsproject.com/forum/resources/betterstreams-stream-automation.918/`) | Automation that shows or enlarges a camera on events (a "reaction cam") | not recorded |
| Meld Studio effects (`meldstudio.co/effects`, `meldstudio.co/blog/docs/layers`) | Layer effects and animated layer transforms (scale, slide, fade) | undated |
| Animated facecam borders (`influencermarketinghub.com/animated-twitch-overlays/`, `own3d.tv/shop/webcam-overlays`) | Paid animated camera frames: glowing or neon borders, light sweeps around the frame | 2025 / undated |

No viewer survey on camera pop effects was found. The only evidence on annoyance found is that fast shake and blur look
worse at low bitrate (blocky, smeared), which argues for small, short motion; the D491 punch and flip follow that
(a shake of 2.5 % fading over 420 ms; a swing of 4 degrees that dies out in about 1.2 s).

## Shortlist (not built)

| # | Effect | One line | Cost |
|---|---|---|---|
| 1 | Voice bounce | While the camera is up, its size follows the mic level a little (1.00 to 1.08 at most), like Scale To Sound | Low here: the studio already reads the mic level for the pop trigger; High without that feed |
| 2 | Squash and stretch | The camera lands wide and short, then springs back to its shape, a cartoon "boing" | Low: one more curve in `campop.h` (sx and sy apart, both already sent) |
| 3 | Slide in from the edge | The camera slides in from the nearest canvas edge and back out | Low: the move (dx, dy) already exists for the shake |
| 4 | Glitch / RGB split burst | A short colour-split and glitch on the way in only | Medium: a new shader kind; medium flash risk, keep it under 400 ms and measure with `tools/fx-test.mjs` |
| 5 | Spotlight reaction cam | For a big moment the camera grows to a large centre spot, then goes back | Low for the move; Medium with a dim layer behind it (budget and region rules) |
| 6 | Circle iris reveal | The camera opens from a small circle to its full box | Medium: a mask shader kind with an animated radius |

All six would ship the D491 way: one switch each in Settings > Camera, values in `data/effects/guards.json` with a
source and a status, picked at random among the switched-on effects, and inside the flash, budget, region and
no-layout-jump rules.
