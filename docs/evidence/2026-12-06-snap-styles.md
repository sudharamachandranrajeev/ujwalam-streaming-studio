# 2026-12-06 — Kill snaps in four 3D styles, rendered after the stream (D492)

Status: code, unit tests and product renders of A-D through `renderSnap3d` PASS (all at or under 2.5 flashes/s).
UNVERIFIED on a real stream.

## What was asked

The user rated the four lab styles "Good, polish it" and picked all four (2026-12-06). Ujwalam picks one at random per
snap (seeded, no repeat of the last 2). Blender GPU renders run only off air (user decision 2026-12-06).

## What was built

| Part | Where |
| --- | --- |
| Renderer (prep with ffmpeg, Blender EEVEE, encode, flash check, one calm re-render) | `services/posting/snap3d/snap3d.mjs` |
| Blender scripts, one per style plus the shared library | `services/posting/snap3d/snaplib.py`, `style_a.py` .. `style_d.py` |
| After-stream queue: kills queued while live, rendered off air | `services/posting/kill-snaps.mjs` (`queue3d`, `render3d`, `runQueued`, `observe`) |
| Full outputs status (stream and record) to the queue | `services/posting/auto-chain.mjs` |
| Call-to-action lines for after the stream (no "live") | `data/posting/snap-text.json` `ctaAfter`, checked in `snap-style.mjs` |
| Settings: "Snap style: random of A, B, C and D", one tick per style (all on), the Blender note | `app/studio/qml/SocialsBlock.qml`, `services/posting/stories.mjs` (`SWITCH_ONLY`), `services/studio-ui/instagram-routes.mjs` (`snaps`) |
| Evidence CLI through the product code | `tools/snap3d-render.mjs` |
| Packaging: the scripts ship (no Blender ships) | `tools/package/manifest.mjs` (`PY_DIRS`, `snap-text.json`) |

### The flow

1. A kill save while live: with Blender found, `snap3d.enabled` and at least one style ticked, the kill goes into
   `<data>/posting/snap3d-queue.json` (at most 12; older than 24 h are dropped). Nothing renders while live. Before
   "Allow kill snaps" only the draft marker is made, as before.
2. Off air (no stream and no recording; an unknown status counts as on air) for `quietSeconds` (120 s), the queue runs
   `node tools/live-check.mjs` as a hidden child. Not off air: wait a minute and ask again.
3. One job at a time, BelowNormal, hidden windows. An output that starts aborts the job; the kill stays queued and the
   wait starts again.
4. The style: `mulberry32(seed + n)` over the ticked styles, no repeat of the last 2 (fewer when fewer are ticked).
   `n` and the history live in the queue file, so the pick carries over app restarts. The hook text: `snap-text.json`
   only, no repeat of the last 3, filled from whitelisted save labels and the profile.
5. Source: the H save, the kill at `file length - anchorBack` (else `endBack`, else 1 s). Gameplay: the capture-card
   layer's rect on H. Face: the biggest camera layer (H or V), inset 5 % per side, cut from that canvas's file. No other
   layer is ever used, so no wordmark, alert or keyed media can show (the old green box).
6. Polish: face crop denoised lightly (`atadenoise=s=5`; `hqdn3d` is GPL-only and missing from the LGPL ffmpeg), scaled 2x with lanczos when under 720 px wide, sharpened
   lightly (`unsharp=5:5:0.7`). No AI upscaler.
7. Flash check: WCAG 2.3.1 analyser (`createFlashAnalyser`) on the encoded file. Over 3 flashes/s: one calm re-render
   (gentler speed curve, half-strength flashes, glitch and split). Still over: no snap, logged `dropped.flash`.
8. Done: the story goes into the queue with its style; the story pass posts it like every other kill snap.

Without Blender, or with all four ticks off, the D490 quick snap is made on the processor while live, as before.
Settings says which one applies.

### Polish per style

- A (speed ramp): unchanged look; calm brakes less hard (speed dip to about 0.35x instead of 0.22x) and runs in slower.
- B (3D text): depth of field settled OFF (it blurred the text in the lab). The fly-in and the fly-out stay in front
  of the lens. Calm halves the end brightening.
- C (reaction cut): calm keeps one punch instead of two.
- D (glitch HUD): glitch strength at 0.75 of the lab ("calm D a little"); calm stutters twice instead of three times.

## Tests

`node --test tests/posting-snap3d.test.mjs tests/posting-kill-snaps.test.mjs tests/posting-snap-style.test.mjs`
(2026-12-06): 47 tests, 47 pass. Covered:

- timing: every style and its calm variant puts the kill at source 0; calm A is gentler; C freezes the game while the
  face plays; D repeats.
- pickStyle: seeded and repeatable; never one of the last 2; unticked styles never; one style always; none gives null.
- snapTexts: only `snap-text.json` hooks; the CTA from `ctaAfter`, never "live"; only multi-kill labels; hooks vary.
- killAnchorSec, regionsFromProject (H gameplay, the bigger face, never the blurred backdrop or the keyed media),
  findBlender (env first, newest 5.x in `.vendor`, Program Files, never 4.x), the config checks.
- The queue: a live kill is queued and not rendered; not inside the quiet time; one render from H after it; live-check
  not off air waits a minute; an output starting aborts and keeps the kill; a recording counts as on air; a flash fail
  drops; all ticks off or no Blender gives the CPU snap; only ticked styles are picked and the history persists.
- renderSnap3d with faked child processes: 4 flashes/s, then calm 2.5: ok with `calm: true`; 4 then 3.5: no file.

Also run: `tests/posting-stories.test.mjs`, `tests/posting-auto-chain.test.mjs`,
`tests/studio-ui-posting-instagram.test.mjs`, `tests/package-alpha.test.mjs`, `tests/lint.test.mjs`: pass.
`node tools/lint.mjs`: 0 findings. `tests/studio-qml-socials.test.mjs` (headless probe on the studio built by the
commit hook of 5c542b47): 5 tests, 5 pass, including the new one (the four ticks start on, unticking B is kept, the
note says where snaps are made).

`tests/package-alpha.test.mjs` also found `data/voice-callouts.json` (D489) missing from the package; added to
`REPO_FILES`.

## Lab measurements (2026-12-06, before the product code)

Source: a practice H recording (22 s, 1920x1080), kill at 14.35 s. RTX 4050 Laptop, EEVEE, 1080x1920 at 60 fps,
encoder `h264_nvenc`. Peak flashes per second from the WCAG analyser.

| Style | Prep | Blender | Encode | Total | Peak flashes/s |
| --- | --- | --- | --- | --- | --- |
| A | 0.5 s | 82.6 s | 1.6 s | 84.7 s | 2.5 |
| B | | | | 122.4 s | 2 |
| C | | | | 84.4 s | 2 |
| D | | | | 88.3 s | 2.5 |

All four stay under 3 flashes/s without the calm re-render.

## Product renders (2026-12-06, through `renderSnap3d`)

`node tools/live-check.mjs` said off air first. Then:

```
node tools/snap3d-render.mjs --h <practice H recording> --anchor-back 7.698 --project <scratch project.json> --out <scratch folder> --labels "4X MULTI-KILL" --styles A,B,C,D
```

The same practice H recording as the lab (22.048 s, the kill at 14.35 s). The project in scratch has the lab rects:
gameplay 453,41 1418x978 and camera 27,611 387x373 on H (inset 5 % by `regionsFromProject`). Output is 1080x1920
at 60 fps for 6 s, with `h264_nvenc`. No cache (the lab's times reused a cached prep). Videos stay in scratch.

| Style | Words | Prep | Blender | Encode | Total | Peak flashes/s | Calm |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A | 4 DOWN / 4X MULTI-KILL | 62.8 s | 78.7 s | 1.6 s | 143.8 s | 2.5 | no |
| B, first run | NO SECOND CHANCES / SIT DOWN | 76.5 s | 135.0 s | 1.9 s | 435.6 s with calm | 3.5, calm 3.5 | dropped, no file |
| B, after the fix | the same words | 79.8 s | 156.0 s | 1.5 s | 238.0 s | 2 | no |
| C | THAT'S 4 / 4X MULTI-KILL | 4.3 s | 95.6 s | 1.6 s | 102.3 s | 2 | no |
| D | TOO CLEAN / 4X MULTI-KILL | 3.0 s | 83.8 s | 1.6 s | 89.1 s | 2.5 | no |

Most of A's and B's prep is the 240 fps interpolation of their slow-motion window. The flash check takes about 0.55 s.

Found and fixed by these renders:

- **`hqdn3d` is missing from the LGPL ffmpeg** (the first run stopped at the face crop). The face denoise is now
  `atadenoise=s=5`.
- **B: 3.5 flashes/s with two longer lines of words.** The worst window was 4.68 s to 5.68 s. On the way out, the
  letters flew toward the camera and through the lens, the same full-frame flash the lab had fixed for the way in. The
  calm try did not help, because calm does not change that path, so the snap was dropped with no file (the safety
  worked). The letters now fly out sideways and stay in front of the lens, and calm also halves B's end brightening.
  With the same words, B now measures 2 flashes/s.

Frames checked by eye (A, B, C, D, early and late): gameplay and the face cut-in only. There is no wordmark and no
green box. The after-stream call to action is on the sticker.

## Not shipped, and why

- No Blender ships. The installed app finds one through `UJWALAM_BLENDER`, a `.vendor/blender-5.x` folder next to the
  app, or `Program Files\Blender Foundation\Blender 5.x`. The current install has none, so it makes the quick CPU snap
  and Settings says so. Bundling Blender (the portable 5.3 folder is 955 MB) is the user's decision.

## UNVERIFIED

- Every style on a real stream's save, and the story it posts.
- The D490 quick snap (still used without Blender) cuts the V recording. The chroma key of a V media layer is applied
  in the host before encoding (`chroma_key_filter_v2`, `app/host/src/effects.cpp`), so a V recording should carry it;
  not checked on a real V save frame here (the install data folder is read-only for this work).
- The face crop's look on the real camera (the lab face was soft; the denoise and sharpen are light on purpose).
- 120 s as the quiet time after the stream.
