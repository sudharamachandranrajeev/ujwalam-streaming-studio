# Snap text research: modern short-form text for game kill clips (D490, 2026-12-05)

Why: the user said on 2026-12-05 that the snap text "is still basic" and asked for text "improved and modernised taking
inspiration from modern contents in relevant game". This file records the formats found and where they came from. The
searches used the game title only (no brand, channel or player names). Formats were taken, not lines: every hook in
`data/posting/snap-text.json` is written here, short and generic.

Status: research notes; the chosen styles are agent proposals, UNVERIFIED on a real stream and with real viewers.

## Sources (all accessed 2026-12-05)

| # | Source | Date on page | What it says that we used |
|---|---|---|---|
| 1 | autoclip.dev, "How to clip Call of Duty highlights" (`autoclip.dev/blog/how-to-clip-call-of-duty-highlights`) | updated 2026-11-16 | Kill-count and killstreak text overlays help viewers who do not play the game follow the clip; keep them short. The page says the effect on reach is not proven. |
| 2 | blitzcutai.com, "TikTok caption trends 2026" (`blitzcutai.com/blog/tiktok-caption-trends-2026`) | 2026-02-27, updated 2026-11-11 | Word-by-word captions of 1-3 words; "Bold Highlight" (one key word in yellow); "Word Pop" (scale-in); outlined text; coloured block behind the text; bold sans-serif caps; text in the lower-middle third; avoid rainbow gradients. |
| 3 | blog.eklipse.gg, stream hook strategy for the first two seconds | modified 2026-05-03 | The hook text must appear in second 0-1, 3-5 words at most, in a large font. |
| 4 | blog.eklipse.gg (`?p=27936`), CODM highlight editing | no date seen | Game highlight editors add auto captions and a channel-name sticker; the streamer's own mark is part of the format. |
| 5 | dev.to (clamper_ai), caption placement for short video | no date seen | Captions sit about 60 % down from the top, clear of the platform buttons. |
| 6 | Instagram story safe-zone guides (superprofile.bio; maketecheasier.com) | 2025-2026 | Keep text out of the top ~250 px and the bottom ~340 px of a 1080x1920 story. Meta publishes no organic-story figure, so this is UNVERIFIED. |
| 7 | opus.pro, editing aesthetics 2026 | 2026 | A counter-trend toward less text: one strong line beats a wall of captions. |

## What we took

- **One hook, 1-3 words, in the first 0.15 s** (sources 2, 3). Hooks are 24 characters at most when filled.
- **Numbers and medal names are the hook** (source 1): `{kills} DOWN`, `{killWord}`, `{streak} STREAK`. Values come
  only from the save's labels that match the game's medal names or the `nX MULTI-KILL` / `On a N killstreak` patterns.
- **Six text styles** (source 2): white caps with a thick black stroke (`pop-stroke`), the last word in yellow
  (`highlight`), word by word with the last word in cyan (`kinetic`), a stacked 3D bevel (`bevel-3d`), a neon halo
  (`neon`) and a coloured block (`block`). Bold sans-serif display fonts already shipped: Anton, Rajdhani, Chakra Petch.
- **Animated in, not flashing:** pop (scale 1.3 to 1 in 0.22 s), slide-up with fade (0.25 s), word by word (0.16 s gap).
  No style changes brightness over time, so the 3 flashes/s limit holds (measured, see the redesign evidence).
- **Short slang hooks with no value** for snaps without a medal: TOO CLEAN, LOCKED IN, CAUGHT LACKING, SIT DOWN,
  NO SECOND CHANCES.
- **One small call-to-action line** (LIVE NOW / WATCH LIVE / STREAMING NOW · TAP MY PROFILE), then the socials line.
- **Placement:** the hook goes in the top band (440 px, under the facecam of the user's V layout) or, when a 3D element
  takes the top band, in the lower band (1150 px). Both stay inside the safe zone of source 6.
- **The streamer mark** (source 4): the `{brand}` hook and the streamer-theme 3D elements, filled from
  `data/profile.local.json` only.

## Not used

- Rainbow gradients (source 2 says they look dated).
- Emoji in drawn text: the shipped fonts have no emoji glyphs.
- Chat text and other players' names: never, by rule.
- `{weapon}` hooks stay in the data but are never picked: no detector gives a weapon yet.
