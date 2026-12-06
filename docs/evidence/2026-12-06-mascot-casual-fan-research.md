# Mascot and casual-fan features: research notes (2026-12-06)

Status: research and concept only. Nothing is built in the product. No product code changed.
Visual samples: `C:\AI\Claude\_data\Ujwalam\scratch\mascot-lab\index.html` (local, gitignored scratch, open in a browser).

## 1. Method

- Inputs: 4 reference videos in `data/leak videos/` (read only).
- Frames: ffmpeg on the CPU, 1 frame per 2 s (shorts) or 3 to 6 s (long videos), plus contact sheets with timestamps.
  Output: `C:\AI\Claude\_data\Ujwalam\scratch\mascot-lab\frames\` (227 frames, 15 sheets).
- Speech: faster-whisper `small` (already in `.venv`, model already in `_data/Ujwalam/models`), CPU int8, 4 threads.
  Transcripts: `...\mascot-lab\transcripts\`. No installs, no downloads, no GPU.
- Gameplay loop for the gallery: 16 s of a practice recording, re-encoded on the CPU. The installed ffmpeg is an
  LGPL build without libx264, so libopenh264 (also CPU) was used: `...\mascot-lab\media\gameplay-loop.mp4`.
- Web research: search and reading only (sources in section 9).
- Gallery checked in headless Chrome with `--disable-gpu` (5 screenshots in `...\mascot-lab\shots\`).

## 2. The four reference videos

| Video | What it is | Key finding |
|---|---|---|
| "Mythic ALIAS Complete Showcase" (233 s, 1080p) | Screen capture of the Chinese-server armoury page; no narration, one short Chinese voice line. Opens and closes with an ad for a third-party "game recharge" store. | The new Mythic operator is shown first on the CN client (the in-game name reads roughly "Alice Galatea"). Theme: a statue that comes to life. Bone-white marble shell, crimson glowing core and cracks, red dust, ruined city, slow-motion shatter, 8 colour variants, themed crate, watch, gesture, MVP and parachute animations. |
| "MYTHIC ALIAS vs MYTHIC GHOST" (62 s, 9:16) | Creator short marked "Sponsored by Call of Duty Mobile". Narrated comparison of three Mythics (Alias, Ghost, Specter). | Format: "which is better?" across fixed categories (weapon, loot box, execution, animations). Execution lines: "You were not essential to the mission." (Alias), "Thought you'd get away." (Ghost), "Ripper, shed some blood." (Specter). Ghost's execution uses a flaming black wolf; Specter is lime and violet armour with an energy blade. |
| "Mythic Templar vs Mythic Kui Ji" (53 s, 9:16) | Split-screen comparison, no narration, title cards MVP / EXECUTION / GUN / MELEE / GESTURE. | One line: "The only thing that can save you from the past is death." Kui Ji: jade-teal spirit giant, white flowing hair, horns. Templar: black armour with yellow lightning veins. Pure visual "A vs B", the comments do the work. |
| "Season 11 FREE GHOST Skin / Collab Legendary / Mythic Event & 12 Days Of Deals" (544 s, 1080p) | Narrated news video: B-roll of gameplay, kinetic captions with one highlighted word, screenshots of an official community-manager reply, roadmap lists. | Casual hooks are "free" and "dates": a Fallout collab season (Winter Wasteland, from 9 Dec), a huge collab vault with its own CP rebate, a 4-week Mythic Free Trial with refresh tokens, a list of returning lucky draws with dates, "12 Days of Deals" discounts, and free Ghost / Price collab skins from a 3-chapter event with a bottle-cap exchange store. The official season blog confirms the season name and date. |

### Character notes (look, vibe, what is mascot-worthy)

| Character | Look | Personality cues | Mascot-worthy part (as mood only) |
|---|---|---|---|
| Mythic Alias | Female operator; marble/porcelain armour plates over crimson glowing suit; half skull-mask in some states; red crystal shards; statue-to-life awakening | Cold, superior ("You were not essential to the mission") | The idea "stone cracks, light shows through" and the bone + crimson + gold palette |
| Mythic Ghost (this cycle) | Dark operator with a black, fire-maned wolf in the execution | Menacing hunter ("Thought you'd get away") | A fire-wolf companion, made cute (pup) |
| Mythic Specter | Insect-like lime armour, violet energy blade, glowing visor | Aggressive, fast | Neon lime + violet, a visor face, energy |
| Mythic Kui Ji | Translucent jade spirit giant, white hair, horns | Calm, ancient power | A calm jade spirit; "oracle" energy |
| Mythic Templar | Black armour with yellow lightning veins, cross motif | Grim, final | Black + electric yellow (not used yet; a sixth option) |
| Collab operators (Season 11) | Wasteland collab skins, vault suits, bottle-cap tokens | Retro-futuristic, scavenging | Only the "loot scavenger" idea; collab art, logos and mascots are off limits |

### Why these videos pull casual viewers

- Short, single-question formats: "A vs B, which is better?" invites a one-word comment.
- Slow reveals: crate opens, colour variants one after another, execution and MVP animations in slow motion.
- Big emotions in titles and thumbnails (emoji, "FREE", "NEW", caps).
- Free stuff and dates beat stats: the news video spends most of its time on what is free and when.
- Credibility signals (official community-manager screenshots, "sponsored by" tag) reduce the "is it fake?" doubt.
- Note for the user: the third-party "recharge store" ads in one video are a known scam and ban risk; never mention them on stream.

## 3. Competitive streamer research: chat-reactive characters

| Example | What it does | Why it works | Where |
|---|---|---|---|
| Stream Avatars | Each chatter gets an animated avatar; !dance, !duel, games | Every viewer becomes visible; chat feels like co-creating | Twitch, YouTube, Kick, Facebook, Trovo |
| Evotars (OBS forum) | Light chat avatars | Same, lighter | OBS browser source |
| Marbles on Stream | One chat command enters a race | Entry costs one message | Twitch |
| PNGTuber sidekick via Streamer.bot + Speaker.bot (PNGTuber-GPT) | A character answers chat with TTS and a talking PNG | Personality and voice on stream | Twitch, works with Speaker.bot |
| Neuro-sama (AI VTuber) | AI character that talks to chat | Most subscribed Twitch channel in Jan 2026; shows demand for a talking character | Twitch |
| Twitch Predictions and Polls | Viewers bet free points on outcomes | Twitch calls them among its most popular tools; a stake in the moment | Twitch (YouTube has polls) |
| Channel-point gacha (Toaken Roller, vending-machine overlays), Chance Wheel | Viewers roll for drops | Mirrors gacha culture; anticipation | Twitch, OBS |
| TikTok LIVE interactive gifts and games (Crowd Control, TikFinity, EarnOnLIVE) | Gifts trigger effects and games | Visible cause and effect | TikTok LIVE |
| YouTube Live polls and Q&A | 2 to 4 options, Q&A pinned | Native, no setup | YouTube |

Most engagement claims for these tools come from vendors; no independent numbers were found. Treat them as direction, not proof.

## 4. CODM community research

- Leaks spread through dataminers and leak accounts that post draw lists and draw names from game files before the official reveal; Chinese-server footage (as in the Alias video) is a common early source.
- Mythic culture is about spectacle and cost at the same time: players love the reveals but complain about price (Mythic Fennec: over USD 500 to fully unlock and upgrade, hidden upgrade costs, odds not shown at first).
- What casual players respond to: free events, free trials, comparisons, "is it worth it?", draw openings, funny moments. Sweaty content (rank grinding, meta loadouts) is a different audience.
- Reddit r/CallOfDutyMobile has boycott threads about draws: a free, fun draw with honest odds plays to that mood instead of against it.
- Reliability warning: several leak-news sites are low quality or AI-written and contradict themselves. Only official posts should be stated as fact on stream.

## 5. Rights and safety

### 5.1 Leaked and official characters

- Character designs, names and voice lines belong to Activision (developer TiMi). A speaking copy of Alias or Ghost on a monetized stream is a derivative character: a likely claim, strike or takedown target, and it can look like an official partnership.
- Activision has sent cease-and-desist letters to Call of Duty leakers and leak hosts (TheGhostOfHope, Black Ops 6 leak sites). Rebroadcasting datamined or unreleased assets is the riskiest form of leak content.
- No current Activision "fan content policy" for CODM was found (UNVERIFIED). Gameplay streaming is broadly tolerated; using characters as your own mascot is not covered by anything found.
- Collab content (the Fallout season) adds a second rights owner.

Recommended path: **original mascots inspired by a theme (palette, archetype, mood words), never by shape, mask, armour, weapon, name or voice line.** Leaks may be discussed in your own words as rumour; show official reveals only from official sources or your own gameplay. Reference frames stay in a local mood board and are never shipped or traced.

### 5.2 Chat text is untrusted

- The mascot never repeats viewer text. It picks a line from its own pack by intent (greet, leak, hype, laugh, question, loadout, luck, sad, fallback).
- Slots allowed: a cleaned viewer name (letters, digits, `_`, max 14, block-list -> "friend"), your hot topic (set before the stream), a prize name from the draw pool, and a number. Nothing else.
- Links, blocked words and messages over 200 characters get no reply. Commands (`!draw`, `!w`) never reach TTS.
- Rate limit: one reply per 2.5 s, queue of one.
- Leak questions get "wait for the official reveal" lines; the mascot never states a leak as fact.
- Reuse the existing spoken-chat filter (`services/event-core/spoken-chat.mjs`) and moderation stage before the mascot.

### 5.3 The live VRAM rule

- Reply generation: templates + slot filling + a regex intent classifier. Zero GPU, under 1 ms.
- Optional later: a tiny CPU model only to pick the intent (not to write text). New lines are drafted offline after the stream and approved by the user before they enter a pack.
- Voice: Speaker.bot (already connected through `spoken-chat.mjs`) with one voice alias per mascot, plus Ujwalam's `character-voice` preset for tone. No local neural TTS on the GPU while live.
- Art: SVG/CSS or pre-rendered sprite loops (Blender renders are made offline). One DOM overlay; no WebGL.

### 5.4 Free draw and the law

- India's Promotion and Regulation of Online Gaming Act 2025 bans online real-money games, and analysts say randomised rewards that can be converted to money may be caught. The draw must stay free, with no points, money, prizes or redeemable items, and odds on screen.

## 6. Design proposal: the Ujwalam MASCOT feature

### 6.1 User flow

- Before the stream: Studio > Mascot. Pick one mascot or "Random". Set the hot topic (for example "the new season").
- Live: switch with one click on the control page; a switch plays exit (320 ms) then entrance (480 ms) and one tag-in line.
- Random mode: off / every message / every N minutes (default 5). Never the same mascot twice in a row.
- Feature flag `mascot`, user-requested so on by default per the user's rule, switchable while live.

### 6.2 Pack format (data, not code)

```json
{
  "id": "kintsu", "version": "1.0.0", "function": "mascot@1",
  "name": "KINTSU", "role": "The Porcelain Ember",
  "art": { "kind": "svg-rig", "file": "kintsu.svg", "parts": ["head", "eyes", "mouth", "aura"],
           "alt": { "kind": "sprite-loop", "idle": "idle.webp", "talk": "talk.webp", "fps": 24 } },
  "colors": { "accent": "#ff4a3a", "accent2": "#f3c56b" },
  "voice": { "speakerbotAlias": "Mascot-Kintsu", "characterVoicePreset": "low-hall", "rate": 0.92 },
  "placement": { "H": { "anchor": "bottom-right", "heightPct": 42 }, "V": { "anchor": "bottom-right", "heightPct": 25, "safeZone": "above-captions" } },
  "timing": { "enterMs": 480, "exitMs": 320, "bubbleMinMs": 2400, "bubbleMaxMs": 7000, "cooldownMs": 2500 },
  "triggers": { "chat": true, "kill": true, "multikill": true, "death": true, "follow": true, "draw": true, "drip": true, "predict": true },
  "lines": { "greet": ["Welcome, {name}. Every crack lets the light in."], "leak": ["Whispers of {hot}? I trust only what the boss shows on stream."] },
  "slots": ["name", "hot", "item", "score"],
  "provenance": { "moodSource": "local mood board, 2026-12-06", "originalityCheck": "pending user approval" }
}
```

- Proposed home: `data/mascots/<id>/` plus `registry/functions/mascot.json` (core function) and one preset per mascot. It can absorb the planned `engagement-bot` (template pools, rate limits) and `keyed-character-clip` (alpha video + bubble) functions.
- Pack validator: every line has only known slots, length under 120 characters, passes the moderation list.

### 6.3 From a leak video to a new mascot

1. The user drops a video into a folder (after the stream).
2. Ujwalam extracts frames and speech on the CPU and writes a mood card: 3 to 5 colours, archetype, FX words, voice vibe. No outlines kept.
3. It proposes three original mascots assembled from Ujwalam's own part library (heads, bodies, FX, palettes) plus a draft line pack.
4. Originality sheet: reference vs proposal side by side (different silhouette, no logos, no names, no masks or weapons copied).
5. One click from the user adds it as a data pack, versioned with a changelog.

### 6.4 Live cost, flash safety, timing

- One overlay page, SVG + CSS transforms and opacity only; idle animations are 2 to 5 s loops. Expected well under 1 percent CPU (UNVERIFIED until measured with `fx test`).
- No strobes: glows pulse once every 2 to 4 s; the draw beam fades in over 300 ms; confetti only on rare results. `fx test` must confirm under 3 flashes per second.
- Entrance 480 ms (limit 600), exit 320 ms (limit 400), bubble in 260 ms, out 220 ms.
- Shares the effect budget and claims its screen region (bottom-right H, lower-right V above captions).

## 7. Other casual-fun features, ranked

| Rank | Feature | Why it pulls casual viewers | Effort | Live cost |
|---|---|---|---|---|
| 1 | Free chat lucky draw (`!draw`) | Mirrors CODM draw culture without money; odds shown; session "luckiest chatter" | 1 to 2 days | One overlay |
| 2 | Rate the drip (1 to 10) | Fits skin and mythic showcases; one number per viewer | 1 day | One overlay |
| 3 | Chat squad critters (`!jump`, `!dance`) | Every chatter becomes visible (Stream Avatars idea) | 2 to 3 days | Cap 12 critters |
| 4 | Win or lose prediction (`!w`, `!l`) | A stake in each match; works on all platforms | 1 day, auto-resolve later from the HUD detector | One overlay |
| 5 | Guess the mythic (silhouette) | Turns leak hype into a guessing game without showing leaked art | 1 day | One overlay |
| 6 | Season calendar ticker read by the mascot | Casual viewers want "what is free and when" | Half a day | Existing ticker |

With about 13 chat messages per 90 minutes, every feature must work with one viewer and one message: one command, instant visible result, no minimum crowd.

## 8. Questions for the user (with options)

1. Which mascot first? A) KINTSU (dramatic duelist) B) ZIPP (hype bot) C) JADE (calm oracle) D) CINDER (cute pup) E) SCRAP (loot drone) F) build all five and let Random pick.
2. Art style? A) SVG/CSS like the samples (lightest, editable) B) Blender 3D render loops as sprite videos (premium, made offline) C) both: SVG now, Blender later.
3. Voice? A) Speaker.bot voice per mascot B) your own voice through character-voice presets C) text bubble only, no voice D) voice only for events, bubble for chat.
4. Random mode default? A) off B) every message C) every 5 minutes D) a new mascot each match.
5. Which feature after the mascot? A) free lucky draw B) rate the drip C) chat squad D) predictions E) guess the mythic.
6. Leak policy on stream? A) talk about leaks only in your own words as rumour, show nothing leaked B) show only official reveals C) avoid leaks entirely, focus on official news and free events.
7. Should mascots say viewer names aloud? A) yes, cleaned names B) only in the bubble, not in voice C) never.
8. Languages for mascot lines? A) English only B) English + Malayalam C) English + Malayalam + Hindi.

## 9. Sources (read 2026-12-06)

- Call of Duty: Mobile Season 11, Winter Wasteland (official): https://www.callofduty.com/blog/2026/12/call-of-duty-mobile-season-11-winter-wasteland
- Stream Avatars (Steam): https://store.steampowered.com/app/665300/Stream_Avatars
- PC Gamer, interactive VTuber streams: https://www.pcgamer.com/uk/hardware/streaming/vtubers-are-doing-next-level-stuff-on-twitch-says-streamer-who-invites-viewers-to-help-break-his-helldivers-2-streams/
- Evotars (OBS forum): https://obsproject.com/forum/resources/evotars-%E2%80%93-lightweight-stream-avatars-for-chat.2146/
- Marbles on Stream (Steam): https://store.steampowered.com/app/1170970/Marbles_on_Stream/
- PNGTuber-GPT docs (Streamer.bot + Speaker.bot sidekick): https://pngtubergpt-com.pages.dev/docs/intro
- Speaker.bot changelog: https://docs.streamer.bot/changelogs/speaker.bot
- Neuro-sama most subscribed on Twitch (Tubefilter): https://tubefilter.com/2026/01/05/neuro-sama-vedal987-most-subscribed-hype-train-record
- Twitch Predictions (official blog): https://blog.twitch.tv/en/2020/12/12/channel-points-predictions-let-your-viewers-guess-your-destiny
- Twitch polls and predictions popularity: https://blog.twitch.tv/en/2021/05/24/polls-and-channel-points-predictions-have-leveled-up-with-twitch-api-and-eventsub-support
- Toaken Roller (gacha for Twitch): https://oakheartsoftware.itch.io/toaken-roller
- Chance Wheel overlay: https://obsproject.com/forum/resources/chance-wheel-overlay.1668
- Crowd Control on TikTok: https://www.gamedeveloper.com/press-release/crowd-control-launches-tiktok-support-with-exclusive-interactive-features
- TikFinity: https://tikfinity.zerody.one
- TikTok LIVE gifts: https://support.tiktok.com/en/live-gifts-wallet/tiktok-live-gifts
- YouTube live chat, polls and Q&A: https://support.google.com/youtube/answer/15268877
- CODM leak culture (draw lists from dataminers): https://sportskeeda.com/esports/cod-mobile-season-5-leaks-upcoming-legendary-lucky-draws
- Mythic Fennec price backlash (Charlie Intel): https://www.charlieintel.com/call-of-duty-mobile/cod-mobile-fans-furious-by-overpriced-mythic-fennec-gun-64096/
- Activision C&D to a leaker (GamesRadar): https://www.gamesradar.com/games/call-of-duty/activision-shuts-down-popular-call-of-duty-leaker-rubs-salt-in-the-wound-by-saying-they-werent-always-right-anyway-even-when-leaks-are-wrong-they-still-hurt-the-people-building-the-game-and-mess-with-player-expectations
- Activision C&D to Black Ops 6 leakers (Insider Gaming): https://insider-gaming.com/black-ops-6-c-and-d/
- CODM Creator Club terms: https://www.callofduty.com/mobile/creatorclub/terms-and-conditions
- India Online Gaming Act 2025 (Legal500): https://www.legal500.com/developments/thought-leadership/indias-online-money-gaming-ban-how-social-gaming-gains-traction-but-doesnt-escape-regulation/

## 10. Files created

- `docs/evidence/2026-12-06-mascot-casual-fan-research.md` (this file)
- Outside the repo, local scratch only: `C:\AI\Claude\_data\Ujwalam\scratch\mascot-lab\` (`index.html`, `media/gameplay-loop.mp4`, `moodboard/`, `frames/`, `audio/`, `transcripts/`, `shots/`, `transcribe.py`, `shot.sh`).
