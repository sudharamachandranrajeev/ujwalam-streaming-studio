# Live gameplay effects: research and visual samples (2026-12-06)

Status: research only. No product code changed. Nothing here is approved; the user picks from the gallery.

Gallery (local only, not in the repo): `C:\AI\Claude\_data\Ujwalam\scratch\live-fx-lab\index.html`.
It has 42 cards in 8 sections. Every card plays a 17 s segment of a practice recording of the user (CODM Hardpoint)
with a real animation on top. Each card has a Trigger button and auto-fire: auto-fire hits the real kill at about 3.9 s
in the clip and a demo hit at 11.2 s. An H 16:9 / V 9:16 switch is in the header. The gallery is built the overlay way:
plain script, safe DOM (no innerHTML), Web Animations API, entrances under 600 ms, exits under 400 ms, and a flash guard
of 3 per second per stage. It needs no CDN and no network.

Checked: headless Chrome in software-only mode (`--disable-gpu`, SwiftShader) gave no console errors in any section.
Screenshots of sections A to H, taken mid-animation, plus section A in V, were looked at by eye.

## 1. What Ujwalam can detect live today

Sources: `data/games/codm/detectors.json`, `events.json`, `screens.json`, `services/clip/live_worker.py`,
`services/clip/live_chain.py`, `services/overlay-server/campop-rule.mjs` (read only), `data/clip/live-clips.json`,
`services/event-core/`.

Key facts:

- The live worker scans the game layer at 1 fps with CPU OCR (D470). Hits feed `LiveChain`, which saves H/V replays
  and markers when a kill chain closes.
- The only gameplay signal that reaches overlays is `{"op":"hype","kind":"kill"}`. It is sent when a kill chain is
  saved, so it arrives about 12-15 s after the action (quietSec 12).
- Per-frame detector hits are not routed to overlays.
- Every CODM detector has status `unverified` in data. `data/clip/live-clips.json` is `proposed`. Its live evidence is
  "awaiting live test".

| Gameplay event | Detector | Data status | Reaches overlays live? | Gallery label |
|---|---|---|---|---|
| Kill chain saved (any multi-kill) | LiveChain over M3/B2/M5 | unverified | Yes, late (12-15 s), `hype kill` | Live today, late |
| Own kill (instant) | B2 ELIMINATED / KNOCKED DOWN text, M5 MP kill feed, B1 BR kill feed | unverified | No (1 fps hit, not wired) | Detector exists, not wired |
| Multi-kill medal name (Double ... Ultra, Revenge) | M3 medals | unverified; several classes seen on footage | No | Detector exists, not wired |
| Killstreak card (5/10/20/25) | X1 | unverified | No | Detector exists, not wired |
| Points (+N) | M4 | unverified | No | Detector exists, not wired |
| Impact play | M2 | unverified | No | Detector exists, not wired |
| Death (killcam) | N1 KILLCAM, K1 FINAL KILLCAM | unverified | No | Detector exists, not wired |
| Downed / redeploy | N2 | unverified | No | Detector exists, not wired |
| Spectating | N3 | unverified | No | Detector exists, not wired |
| Match result VICTORY / DEFEAT | W1 | unverified | No | Detector exists, not wired |
| MVP | M1 | unverified | No | Detector exists, not wired |
| Top-3 stats, BR end screen | S1, S2 | unverified | No | Detector exists, not wired |
| BR players left, own kill count | H1 | unverified | No | Detector exists, not wired |
| Mode cues | C1, C2 | unverified | No | Detector exists, not wired |
| Match start / intro | none (W2 screen classifier not built) | - | No | Needs detector work |
| Exact respawn moment | none measured | - | No | Needs detector work |
| Clutch (last alive vs N) in MP | none | - | No | Needs detector work |
| Low health | none | - | No | Needs detector work |
| Live gunfire | none live (BD1 in moments.py is post-stream, synthetic-tuned, unverified) | - | No | Needs detector work |
| Chat messages and commands (YouTube, Twitch, Kick) | Streamer.bot, read-only | working | Yes | Live today |
| Alerts (follow, sub, gift, raid, bits, super chat, membership, redemption) | Streamer.bot, read-only | working | Yes | Live today |
| Mic level | host meter every 50 ms | working | Yes (camera pop) | Live today |
| Voice callout word | D489 via Streamer.bot STT | working | Yes | Live today |
| Native Twitch Predictions, YouTube polls | none (needs platform write access) | - | No | Needs platform access |

"Wiring" means sending each 1 fps detector hit to the overlay server as its own event, with about 1-2 s lag.
That is one shared piece of work. It unlocks most cards marked "Detector exists, not wired". The detectors still
need live verification before any of those effects can be called done.

## 2. Options by section

Cost is the extra live-path load on the RTX 4050 (6 GB) with the stream GPU at about 40 %. Low means DOM or CSS, or a
canvas 2D layer that runs under 2 s. Med means one extra host shader pass or a media layer. No option loads a model.
Flash: every option stays at 3 flashes per second or fewer. The few soft flashes (peak 18-22 %) fire once per event.
Build: S is about 1 day, M is 2-4 days. "+ wiring" means the work also needs the shared wiring step above.

### A. Kill and multi-kill reactions (6)
| ID | Option | Trigger / status | Cost | Flash | Build | Seen at |
|---|---|---|---|---|---|---|
| A1 | Broadcast kill slam: angled glass plate with the tier word and points | B2/M5/M3 - not wired | Low | none | S + wiring | VALORANT Champions 2025, Streamlabs Game Pulse |
| A2 | Multi-kill tier ladder with multiplier | M3 per kill - not wired | Low | none | S + wiring | CS events for Streamer.bot, Game Pulse |
| A3 | Own kill-feed chips (own kills only; no victim names) | M5/B1 - not wired | Low | none | S + wiring | ALGS 2025, Reactive Overlays |
| A4 | Crosshair spark burst + hit-marker + floating points | own kill under 1 s - not wired | Low | none | S + wiring | Reactive Overlays, Game Pulse |
| A5 | Medal mirror in big 3D type | M3 - not wired | Low | none | S + wiring | VALORANT Champions 2025, CODM WC 2025 |
| A6 | Big-moment takeover for 4+ chains (cinema bars, giant word) | kill-chain save - live, late | Low | 1 soft (22 %) | S | VALORANT Champions 2025, PUBG Mobile 2025 |

### B. Streak and momentum (5)
| B1 | Streak flame meter, shatters on death | own kills + N1 - not wired | Low | none | S + wiring | Game Pulse, Reactive Overlays |
| B2 | Momentum tug-of-war bar | own kills/deaths - not wired | Low | none | S + wiring | LCS HUD, ALGS 2025 |
| B3 | Killstreak ring badge with milestones | per kill, X1 confirm - not wired | Low | none | S + wiring | Game Pulse, CODM WC 2025 |
| B4 | Heat glow on the frame edge | streak count - not wired | Low | none (slow breathing) | S + wiring | Reactive Overlays, Meld effects |
| B5 | Live session stats chip (K, D, K/D, best) | kills/deaths, H1 - not wired | Low | none | S + wiring | Reactive Overlays, OBS Death Counter |

### C. Death and clutch moments (5)
| C1 | Death drain to grey + ELIMINATED stamp | N1/N2 - not wired | Med (host filter 2 s) | none | M + wiring | OBS Death Counter, OBS ShaderFilter |
| C2 | Respawn countdown ring | respawn timing - needs detector work | Low | none | S + detector | ALGS multiview, Reactive Overlays |
| C3 | Revenge payoff plate | M3 "Revenge" class - not wired | Low | none | S + wiring | VALORANT Champions 2025, Game Pulse |
| C4 | Clutch tension mode (bars, vignette, heartbeat) | players alive - needs detector work | Low | soft pulse, edges only | M + detector | Pulsoid widgets, LCS HUD |
| C5 | Death counter with chat "F" glyphs | N1/N2 - not wired; chat count live | Low | none | S + wiring | OBS Death Counter, KappaGen |

### D. Match flow (5)
| D1 | Match intro sting | match start - needs detector work (W2) | Low | none | S + detector | esports broadcasts |
| D2 | Victory / defeat wipe | W1 - not wired | Low | none | S + wiring | PUBG Mobile 2025, VALORANT Champions 2025 |
| D3 | Post-match summary card | S1/S2 + session counts - not wired | Low | none | M + wiring | LCS HUD, Game Pulse |
| D4 | MVP crown on the camera | M1 - not wired | Low | none | S + wiring | CODM WC 2025 |
| D5 | Session win/loss ribbon | W1 - not wired | Low | none | S + wiring | Reactive Overlays |

### E. Camera and scene reactions (6; these run in the host on the game layer)
| E1 | Kill zoom punch (7 %, 0.4 s) | own kill - not wired | Low | none | S + wiring | OBS ShaderFilter, Meld effects |
| E2 | Multi-kill screen shake (under 1 %, 0.3 s) | M3/X1 - not wired | Low | none | S + wiring | OBS ShaderFilter, Reactive Overlays |
| E3 | Chromatic hit split (0.26 s) | own kill - not wired | Med (1 shader pass) | none | S-M + wiring | OBS ShaderFilter, Meld effects |
| E4 | Instant replay picture-in-picture (0.5x, 4 s) | kill-chain save + replay.save - live, late | Med (media layer) | none | M | OBS Instant Replay script, KillClipper |
| E5 | Freeze-frame telestrator | kill-chain save - live, late (builds on D491 d) | Med | none | M | ALGS multiview, OBS ShaderFilter |
| E6 | Hype layout swap (game shrinks, camera grows, 3 s) | kill-chain save - live, late | Low | none | S-M | StreamInterakt, Meld effects |

### F. Audio and sound reactions (5; no made-here synth sound, per the 2026-12-03 rule)
| F1 | Kill stinger with a cue chip (user-supplied sound only) | own kill - not wired | Low | none | S + wiring | StreamInterakt, Game Pulse |
| F2 | Music lift on a streak, muffle on death | kills/deaths - not wired | Low (audio filter) | none | S-M + wiring | Meld effects |
| F3 | Mic-reactive camera ring | mic level - live today | Low | none | S | Pulsoid widgets, Meld effects |
| F4 | Voice callout as a kinetic word | D489 voice word - live today | Low | none | S | Meld effects |
| F5 | Gunfire edge meter | gunfire - needs detector work | Low | none | M + detector | OBS ShaderFilter |

### G. Chat and viewers tied to gameplay (5)
| G1 | Chat prediction on the next life (!yes / !no), settled by the game | votes live; settle not wired; native = platform access | Low | none | M + wiring | Twitch Predictions, YouTube polls |
| G2 | Hype meter fed by chat and kills | chat live; kills late | Low | 1 soft (20 %) at level-up | S-M | Twitch Hype Train, Twitch Power-ups |
| G3 | Chat emote fountain on multi-kills (emoji or user images) | kill-chain save - live, late | Low | none | S | KappaGen, Crowd Control |
| G4 | Viewer arms your next kill (redeem, then the next kill fires it) | arm live; fire not wired | Low | 1 soft (18 %) | M + wiring | Twitch Power-ups, Crowd Control |
| G5 | Viewer bounty with a timer | start live; progress not wired | Low | none | M + wiring | Crowd Control, Twitch Power-ups |

### H. Ambient and reactive frames (5)
| H1 | Reactive running border (calm, kill, death states) | kills/deaths - not wired | Low | none | S + wiring | Meld effects, Reactive Overlays |
| H2 | Edge discharge arcs (planned edge-discharge function) | kill-chain save - live, late | Low | arcs under 3 % of frame, steady brightness | S | OBS ShaderFilter, Meld effects |
| H3 | Ember atmosphere that heats with the streak (planned atmosphere-layer) | kills - not wired | Low | none | S | Meld effects, Reactive Overlays |
| H4 | Lock-on brackets | own kill under 1 s - not wired | Low | none | S + wiring | LCS HUD, VALORANT Champions 2025 |
| H5 | Victory light sweep and gold frame | W1 - not wired | Low | none | S + wiring | PUBG Mobile 2025, LCS HUD |

## 3. Sources

- Streamlabs Game Pulse: https://streamlabs.com/content-hub/post/how-to-setup-game-pulse-widget (kills, deaths,
  victory, streaks via Streamlabs vision AI; Fortnite, CS2, Marvel Rivals, VALORANT, Warzone)
- Streamlabs Reactive Overlays: https://streamlabs.com/content-hub/post/how-to-set-up-reactive-overlays-streamlabs
  (about 25 games; kill, win and death counters)
- StreamInterakt (Overwolf): https://overwolf.com/app/heavy-streaminterakt (game events drive OBS scenes, Streamer.bot
  and Meld workflows)
- Counter-Strike Events for Streamer.bot: https://extensions.streamer.bot/t/counter-strike-events-for-streamer-bot/2208
- VALORANT Champions 2025 collection: https://valorantesports.com/news/introducing-the-champions-2025-collection
- ALGS 2025 broadcast: https://esports-news.co.uk/?p=94850
- ALGS multiview: https://esports.gg/news/apex-legends/algs-command-centre-no-more-to-be-replaced-by-faceit
- LCS broadcast HUD: https://lolesports.com/news/summer-broadcast-updates-the-hud
- CODM World Championship 2025: https://liquipedia.net/callofduty/Call_of_Duty_Mobile_World_Championship/2025
- PUBG Mobile 2025 finals: https://www.pocketgamer.com/pubg-mobile/pmgc-2025-bangkok-takeover
- Twitch Predictions: https://blog.twitch.tv/en/2020/12/12/channel-points-predictions-let-your-viewers-guess-your-destiny
- Twitch Hype Train / Treasure Train: https://win.gg/how-to-make-subs-cheaper-new-treasure-trains-twitch/
- Twitch 2025 community updates (Power-ups): https://www.cgmagonline.com/news/twitch-unveils-upcoming-community-updates
- Crowd Control on TikTok LIVE: https://crowdcontrol.live/tiktok
- StreamElements KappaGen: https://docs.streamelements.com/chatbot/commands/default/kappagen
- YouTube live chat polls: https://support.google.com/youtube/answer/15268877
- Pulsoid: https://pulsoid.net/
- OBS ShaderFilter: https://github.com/Q-mii/obs-shaderfilter
- OBS Instant Replay script: https://obsproject.com/forum/resources/instant-replay.575/
- OBS Death Counter: https://obsproject.com/forum/resources/death-counter.1614
- Meld Studio effects: https://meldstudio.co/effects
- KillClipper: https://modrinth.com/mod/killclipper

## 4. Limits and deviations

- The task asked for a CPU libx264 re-encode. The ffmpeg on PATH (LGPL build) has no libx264. The install-folder
  ffmpeg needs a yes, so it was not used. The sample was cut by stream copy instead: 17 s, H.264 1080p60, about
  38 MB, no encode and no GPU. Audio was dropped for mic privacy.
- The sample is the composed H canvas. The gallery crops to the game area with CSS. The V view is a centre crop of
  that game area, not the real V canvas.
- Only the Game Pulse, Reactive Overlays and StreamInterakt pages were opened in full. The esports broadcast sources
  (VALORANT, ALGS, LCS, CODM WC, PUBG Mobile) come from search-result summaries: UNVERIFIED in detail. The broadcast
  looks in the gallery are our own designs in that style, not copies.
- Section E, C1 and F2 change the game picture or audio. In Ujwalam they must run in the host (a browser overlay
  cannot touch game pixels). The gallery only imitates them.
- No cost figure was measured on the stream machine. Costs are estimates from the technique used.
- The gameplay in the gallery shows in-game player names. The gallery is local only and is not committed.
