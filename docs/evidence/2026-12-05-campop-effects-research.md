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

## Second round (2026-12-05, after the user's choice)

The user built voice bounce, squash and stretch, slide-in and the spotlight reaction from the first shortlist, and
turned down the circle iris and the glitch / RGB split. This round looked at 2025-2026 gaming facecam and camera effects
again (streamers on Twitch, YouTube and Kick, Meld and OBS plugins, Streamer.bot camera actions, TikTok and Shorts
editing), for candidates that are not those two. Web searches on 2026-12-05; the dates are those the pages show.

| Source | What it shows | Date seen |
|---|---|---|
| OBS forum: Audio Waves Visualizer, updates (`obsproject.com/forum/resources/audio-waves-visualizer-plugin.2259/updates`) | Version 3.1.0 renamed its "Cartoon Frame" to "Reactive Camera Frame" (a camera border that moves with the voice) and added an "Audio Pulse" filter that pulses a source to the voice or music | undated changelog |
| OBS forum thread "Helped needed shader help" (`obsproject.com/forum/threads/helped-needed-shader-help-niche-coding-problem.186794/`) | A streamer building a glowing border around a round camera whose glow follows the audio level | undated |
| OBS forum: Composite Blur (`obsproject.com/forum/resources/composite-blur.1780`, `github.com/FiniteSingularity/obs-composite-blur`) | Blurs what is around a facecam while the facecam stays sharp; 1.6.0 adds OBS 33 support; a user reports frame drops with large Gaussian radii | 1.6.x, undated |
| OBS forum: Shadertastic (`obsproject.com/forum/resources/shadertastic.2114/`) | Face tracking with a "zoom to face" effect with tilt compensation; a 1.0 release | undated |
| OBS forum: 3D Effect (`obsproject.com/forum/resources/3d-effect.1692/`) | A static 3D rotate / move of a source on three axes (a tilted card look); 0.1.4; users report pixelation on newer versions | undated |
| OBS forum: Move thread (`obsproject.com/forum/threads/move.117568/`) | Streamers drive Move filters from Streamer.bot (show a source and its move filter together); a request for a facecam zoom held while a key is down | 2024-2025 posts |
| Streamer.bot docs: Webcam Set Zoom (`docs.streamer.bot/api/sub-actions/elgato/camera-hub/webcam/set-zoom`) | Sets the zoom (100-400 %) of an Elgato facecam through Camera Hub; a Zoom Changed trigger exists | current docs |
| TikTok newsroom "Oh No" (`newsroom.tiktok.com/en-us/trending-on-tiktok-oh-no`) | The freeze-frame-and-zoom edit started with gaming fails in September 2020 and is still the base of the freeze-zoom style | 2020-11-18 |
| TechTimes (`techtimes.com/articles/313453/...viral-gameplay-2026...`) | Short live gaming clips dominate Shorts and TikTok feeds going into 2026 | 2025-12-18 |
| Eklipse clip templates (`blog.eklipse.gg/featured/eklipse-clip-templates-branded-gaming-shorts.html`) | Vertical gaming shorts default to the facecam on top and gameplay below, or a blurred gameplay fill; clips with a face beat gameplay only | undated, vendor |
| Meld Studio effects (`meldstudio.co/effects`) | Built-in colour, blur, shadow and filter effects with export and import of effect presets; no new camera motion found | undated |

Not found: any 2025-2026 source naming a camera shake or "kill zoom" on the facecam as a trend, and any viewer study on
camera effects. The Streamer.bot camera zoom is a write action on a hardware camera; Ujwalam's Streamer.bot connection
stays read-only (AGENTS.md), so it is not a candidate.

### Shortlist, round 2 (not built)

| # | Effect | One line | Cost |
|---|---|---|---|
| 1 | Voice-reactive rim | The camera's edge glows a little brighter as you talk (the neon rim, driven by the smoothed mic level instead of on / off), like the Reactive Camera Frame | Low: the neon filter and the bounce's smoothed voice already exist; needs an fx-test flash run, since brightness follows the voice |
| 2 | Background blur spotlight | On a big moment the game around the camera blurs a little instead of darkening, the camera stays sharp | Low: a blur pass on the same game-layer wrapper as the dim (the host's Gaussian exists); watch the GPU cost at large radii |
| 3 | Facecam takeover (V) | On the vertical canvas the camera grows to the top half for a big moment, then goes back (the Shorts split layout, live) | Medium: a second placement per pop with region and budget rules, V only, no layout jump for the other layers |
| 4 | Card tilt | The camera comes in as a tilted 3D card that turns flat, a corner-pin "perspective" flip instead of the flat flip | Medium: the corner-pin filter exists (D259); needs an animated quad per frame on the wrapper |
| 5 | Freeze and zoom | On a big moment the game picture holds still for under a second while the camera punches in (the "Oh no" edit, live) | Medium: a frame hold of the game layer on the GPU plus the punch; one change of picture, no flash; check it never freezes while you play |
| 6 | Zoom to face | The pop zooms the camera picture onto your face (a crop that follows the face), then back | High: the face worker (services/face) would have to feed a live face box at frame rate; GPU and VRAM cost while live |
