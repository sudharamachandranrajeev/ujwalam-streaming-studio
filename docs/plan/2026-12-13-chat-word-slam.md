# Chat Word Slam (chat word highlight) — plan (2026-12-13, user request)

Status: **requested by the user 2026-12-13**: "chat word highlight in meld was requested and never implemented. It
should be implemented and turned on by default", with many styles drawn from every asset and reference set, and a
random style "every time, for all chats". Dropped in `docs/inbox/` (another session held the agent lock).

## Finding

- Legacy: `legacy/spark/comic-pop.html` "Word slam" (the POW AND BANG layer, a Meld Spark widget). Every chat
  message stamps ONE word from that message on an armour plate (Vanguard look); keywords (gg, clutch, headshot,
  wow, lol, omg, rip, sheesh, pow, bang, boom, crash, a masked swear) get their own text, accent and sound.
  Tunables: popEveryMessage true, 3000 ms on screen, 900 ms cooldown, 2 at once, queue 4 (oldest dropped),
  4 s per-user cooldown, word 2..16 chars, jitter 7 %, tilt <= 3 deg; stopwords; scoring (length, SHOUTING,
  "noooo" +, bare numbers -); links, @mentions, #channels and emotes skipped. Meld Firehose CDN script (not allowed
  in Ujwalam).
- Ujwalam: `registry/functions/text-slam.json` 0.1.0 "Word slams in with sparks and shake. Planned; behaviour not
  yet specified." No page, no presets. **Never built.**

## User decisions

- ON by default (user's explicit choice; exception to the "new features off by default" rule, logged like D406).
  Still a flag `chat-word-slam`, switchable from the control page while live.
- Every chat message is eligible; a random style per pop.
- Many styles built from all references: theme packs, scene-builder references, element assets, existing presets.

## Behaviour (port of legacy, values from legacy unless marked)

- Function `text-slam` 0.2.0 + page `ujwalam-word-slam` (one full-canvas browser layer per canvas, H and V,
  the same pop on both through the overlay server so they stay in step).
- Word pick and keyword table = legacy logic, as data in `data/effects/word-slam.json` (keywords, stopwords,
  scoring weights, timings). Keyword list extended per game from `data/games/<id>/` (UNVERIFIED words are proposals).
- Pacing: legacy cooldown/concurrency/queue/per-user values. Heavy chat cannot show every message: excess is
  dropped oldest-first (legacy behaviour); "every chat" means every message is eligible.
- Guards: own low-priority lane in the shared guards (does not starve kill FX / alerts); paused during takeover,
  clutch, big-moment and BRB-reel; claims its region; position jitter only inside a free region that avoids the
  game HUD zones (`services/project/hud-zones.mjs`) and the V safe zones; <= 3 flashes/s; entrance < 600 ms,
  exit < 400 ms, total hold 3000 ms.
- Sound: legacy synth pool (pow, bang, boom, crash, ding), H canvas only so it never plays twice; volume setting;
  sound off by default? (question 2).
- Theme follow: when the theme engine (`2026-12-13-theme-packs-and-auto-theme.md`) has a theme active, styles of
  that theme get higher weight; otherwise the full pool. Seeded weighted pick, no-repeat-last-3 (settled pool method).

## Safety (must have)

- Reads only the bridge `/display` scope; chat text is untrusted: `textContent` only, control / zero-width / bidi
  characters stripped, word capped at 16 chars.
- Only ONE word is shown, never the viewer's name or the full message.
- Swears: masked (legacy "F*CK!" style) or skipped (question 1). Slurs and the local blocklist (`engage-blocklist`,
  `chat-moderation`) are never shown. A message deleted, or a viewer timed out or banned, removes its pop at once.
- Links, @mentions, #channels, emotes, bare numbers and `!commands` (except keyword commands like !gg) never pop.
- Nothing is stored; the page keeps no history.

## Styles (first pool; each = a preset of `text-slam` with `similar` tags)

| # | Style | Source |
|---|---|---|
| 1 | Vanguard Plate (★ legacy parity) | legacy comic-pop (bone plate, brass hairline, ember slots, flame fringe) |
| 2 | Obsidian Glass Stamp | Solar Obsidian (frosted glass, amber hairline, cyan tick) |
| 3 | Prism Ribbon | Solar Obsidian subscriber prism ribbon |
| 4 | Carbon Bracket Lock | Solar Obsidian carbon webcam brackets |
| 5 | Solar Spark Burst | Solar Obsidian amber sparks loop |
| 6 | Geiger LCD | Geiger Bunker segmented green LCD digits |
| 7 | Steel Stamp Punch | Geiger Bunker steel stamp animation |
| 8 | Hazard Tape | Geiger Bunker hazard stripes |
| 9 | Dosimeter Ticket | Geiger Bunker dosimeter ticket |
| 10 | Neon Tube | neon-arcade theme |
| 11 | Chrome Wave | retro-wave theme / name-3d pink chrome |
| 12 | Molten Crack | molten-stone theme + texture |
| 13 | Holo Glitch | name-3d holographic / glitch, rgb-split |
| 14 | Ice Shard | name-3d ice + geometric shards loop |
| 15 | Comic Halftone POW | classic comic burst (cs-kinetic-comic family) |
| 16 | Esports Vector Cut | cs-esports-vector family |
| 17 | Tactical Stencil | mission family / tactical theme |
| 18 | Blood Moon (seasonal) | blood-moon theme, date window only |

Random per pop: style, entrance (slam, drop, stamp-spin, glitch-in, unfold), particle accent (sparks, embers,
shards, dust, none), tilt and jitter inside safe ranges, sound from the pool. All values within each preset's
`safeRanges`; every preset passes `fx test`.

## Steps

- WS0: capture legacy behaviour for ★ parity (timings, geometry, token colours, keyword responses) with the same test
  messages on H and V.
- WS1: `text-slam` 0.2.0 schema + `data/effects/word-slam.json`; word picker as a pure module with unit tests
  (fixtures: anonymised, synthetic text, no real chat committed).
- WS2: page `ujwalam-word-slam` on `/display`; guards lane; moderation removal; H-only sound.
- WS3: style presets (table above), seeded randomiser, theme-follow weights; Looks settings (L3) entry.
- WS4: flag `chat-word-slam` default ON; evidence (legacy side-by-side, fx test per preset, H and V captures);
  done only after one real stream with no high-severity feedback.

## User answers (2026-12-13)

1. Swears: shown **masked** (legacy "F*CK!" style). Slurs and blocklist words are still never shown.
2. Sound: **on by default**, subtle, light and modern (not the legacy comic synth: soft clicks/ticks/airy
   whooshes, low volume, short). Plays from the H page only so it is never doubled.
3. Canvases: **Horizontal and Vertical** (V inside its safe zones).
