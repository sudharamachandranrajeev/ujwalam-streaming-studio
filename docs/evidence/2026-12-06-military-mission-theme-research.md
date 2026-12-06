# Military mission theme: research and options (2026-12-06)

Status: research only. Nothing here is approved, built into the product or wired. All options are proposals for the user's interview.

User request (2026-12-06): military-style mission text before each match and after each match end, more realism scenes based on military themes and military games, military mission timers and more, after comprehensive research, with options and an interview.

Local sample gallery (not committed, CPU only): `C:\AI\Claude\_data\Ujwalam\scratch\military-lab\index.html`. It plays each option over the local gameplay practice clip, with Trigger buttons, auto-play and an H / V (9:16) switch. 33 options: A 6, B 5, C 5, D 6, E 6, F 5. Generated text only, placeholder callsign `OPERATOR`, placeholder viewer handles.

## 1. What Ujwalam already knows about CODM

Source: `data/games/codm/{game.json, events.json, detectors.json, screens.json}` and `docs/evidence/2026-12-06-live-gameplay-fx-research.md`. Every detector in `detectors.json` has status `unverified`. None reaches overlays live today: per-frame hits are not routed to the overlay server (another agent is wiring this now; expected lag about 1-2 s at the 1 fps scan).

| Detector | Reads | Use for this theme | Status |
|---|---|---|---|
| W1 | VICTORY / DEFEAT banner, kind `round` and kind `match`, plus subtitle (ENEMIES ELIMINATED, SQUAD ELIMINATED, BOMB DEFUSED, SCORE LIMIT REACHED, ALL ZONES CAPTURED) | Match end and round end: debrief trigger, win or loss | exists, unverified, not wired |
| S1 | Top-3 screen: score, mode label, map name | Debrief score, mode name | exists, unverified, not wired |
| S2 | BR end card: MISSION COMPLETED / GAME OVER, Ranking #N/M | BR debrief, exit status | exists, unverified, not wired |
| M1 | MVP badge | Commendation | exists, unverified, not wired |
| M3, X1 | Medals, killstreak card | Valor citation | exists, unverified, not wired |
| M5, B1, B2 | MP kill feed, BR kill feed, ELIMINATED / KNOCKED DOWN | Kill callouts, AAR kill count | exists, unverified, not wired |
| N1, N2, N3 | KILLCAM label, HELP ME / revival, spectating | Death moment | exists, unverified, not wired |
| H1 | BR HUD players left, own kills | Hostiles remaining counter | exists, unverified, not wired |
| C1 | S&D round-start "DESTROY TARGET", PLANTS / DEFUSES headers | Round clock start | exists, unverified, not wired |
| C2 | Summary mode header | Mode name | exists, unverified, not wired |

Needs detector work (does not exist):

- W2 match start / loading screen (screen classifier not built). Every pre-match briefing depends on it for automatic firing.
- Lobby cue (`screens.json` "lobby" has no measured cue).
- In-game match timer and BR circle timer (no OCR region).
- Respawn moment.
- Player heading (compass is decorative only; never present it as live data).
- Attack or defend side in S&D.

Teammate and enemy names are never read for display and must never be shown or committed. All names in the samples are generated callsigns.

## 2. Research findings

Confirmed conventions (primary or reference sources):

- Five-paragraph order SMEAC: Situation, Mission, Execution, Admin and logistics, Command and signal. Source: https://unitedtaskforce.net/handbook/group/219/smeac-5-paragraph-operations-order ; Arma 3 briefing structure: https://community.bistudio.com/wiki/Arma_3_Briefing
- Date-time group format `DDHHMMZ MON YY`, Zulu time: https://en.wikipedia.org/wiki/Date-time_group , https://en.wikipedia.org/wiki/Military_time_zone
- NATO phonetic alphabet for callsigns: https://nato.int/en/about-us/nato-history/history-by-theme/symbols-of-nato/nato-phonetic-alphabet
- Operation names are two unrelated words, picked to carry no meaning: https://www.twz.com/29353/how-the-pentagon-comes-up-with-all-those-secret-project-nicknames-and-crazy-code-words , https://www.npr.org/2025/11/16/nx-s1-5610440/operation-names-charlottes-web-southern-spear
- Raid-shooter exit statuses (Survived, KIA, MIA, Run Through): https://escapefromtarkov.fandom.com/wiki/Found_in_raid

Game references (design inspiration; layouts described from articles, not measured):

- Modern Warfare (2019) tactical infils and match intros: https://apptrigger.com/2019/07/26/call-duty-modern-warfare-infiltrations , https://gamingbolt.com/call-of-duty-modern-warfare-multiplayer-match-intros-channel-titanfall
- Modern Warfare NVG realism and spectral night rendering: https://www.pcgamesn.com/call-of-duty-modern-warfare/campaign-hands-on , https://www.gamepressure.com/editorials/call-of-duty-modern-warfare-ready-for-next-gen-we-visited-infinit/spectral-rendering-night-time-revolution/z31a1
- Black Ops 6 evidence board briefings in the safehouse: https://www.callofduty.com/blog/2024/10/call-of-duty-black-ops-6-campaign-part-2-character-bio-intel , https://callofduty.fandom.com/wiki/Safehouse_(Black_Ops_6)
- Warzone exfil and tactical HUD: https://www.gfinityesports.com/article/warzone-covert-exfil-explained , https://news.xbox.com/en-us/2022/11/16/call-of-duty-warzone-2-0-tactical-guide-new-features-dmz-and-more/
- Ghost Recon Breakpoint intel board: https://gamedeveloper.com/design/ghost-recon-breakpoint-another-way-to-give-the-intel-to-the-players , https://medium.com/@infidelied/ghost-recon-breakpoint-fighting-against-the-ui-instead-of-ai-ef70b2aa5c6
- Squad commander and squad leader roles: https://squad.gamepedia.com/Commander
- Insurgency: Sandstorm minimal HUD and radio immersion: https://news.xbox.com/en-us/2021/09/13/creating-immersion-and-intensity-in-insurgency-sandstorm/
- Helldivers 2 mission structure and extraction: https://helldivers.wiki.gg/wiki/Helldivers_Wiki:Manual_Of_Style/Page_Structures/Missions , https://www.playstation.com/en-us/editorial/a-beginner-s-guide-to-helldivers-2/
- Rainbow Six Siege round flow: https://www.ubisoft.com/en-us/game/rainbow-six/siege/news-updates/1iA0mBrzRBQjtnEhHSlC5G/launch-game-guide-part-2
- Battlefield 6 end-of-round feedback (forum, UNVERIFIED as design source): https://forums.ea.com/discussions/battlefield-6-general-discussion-en/post-game-scoreboard-and-stats/12778920
- CODM Battle Royale and ranked: https://support.activision.com/cod-mobile/articles/battle-royale-in-call-of-duty-mobile , https://blog.activision.com/call-of-duty/2020-01/Introducing-Ranked-Mode-to-Call-of-Duty-Mobile

Visual language (film and stream-pack inspiration):

- Territory Studio military FUI: https://territorystudio.com/project/tom-clancys-jack-ryan/ ; sci-fi UI in real design: https://builtin.com/design-ux/sci-fi-ui
- Commercial stream packs (style only, nothing copied): StreamSpell Phantom Ops https://store.streamspell.com/products/phantom-ops-stream-package , BF6 HUD https://store.streamspell.com/products/bf6-hud-stream-package , Signal Break https://store.streamspell.com/products/signal-break-stream-package , Elgato Warfare https://marketplace.elgato.com/product/warfare-f78062c5-9052-46e1-a40c-9eadb32b8438

Chat interaction:

- Viewer queue and join commands: https://docs.streamelements.com/chatbot/commands/default/queue , https://docs.streamelements.com/chatbot/commands/default/join
- Chat avatars overlay (open source): https://github.com/goldzulu/twitch-avatars
- Twitch Predictions: https://blog.twitch.tv/en/2020/12/12/channel-points-predictions-let-your-viewers-guess-your-destiny ; YouTube live chat polls: https://support.google.com/youtube/answer/15268877

Common patterns across the references: a short typed briefing (name, area, objective), a stamp-like result, a terse after-action list, clocks in Zulu or T-plus form, radio-style text, and dark olive or amber palettes with corner brackets and thin rules. Realism comes from restraint (small type, few colours, no glow spam) more than from effects.

## 3. Options

Legend. Trigger status: Works today = no detector needed; Wire = detector exists, not wired; Need = needs detector work. Cost is on the live path (6 GB RTX 4050): all options are DOM, SVG or a small 2D canvas in the browser overlay layer; D3, D5 and E5 also use a colour filter on a game or replay picture. Flash: every option was designed to stay at 0 flashes (limit 3 per second); no option uses a white frame or a brightness pulse. Entrances are capped at 580 ms and exits at 380 ms by the gallery engine.

### A. Pre-match briefing

All need W2 (match start) for automatic firing. Today they can fire from a control-page button or hotkey.

| ID | Option | Trigger | Cost | Flash | Effort | Reference |
|---|---|---|---|---|---|---|
| A1 | Operation order card: name decodes, five SMEAC-style lines type out, wipe out | Need W2; button today | Low | 0 | S (1 day) | SMEAC, Arma 3 briefing |
| A2 | Satellite lock-on, full frame over the loading screen, "AO ACQUIRED" | Need W2 | Low | 0 (300 ms wipe) | S-M | Territory FUI, MW infils |
| A3 | Redacted dossier with a recon still from the game frame, APPROVED stamp | Need W2 | Low | 0 | S-M | BO6 evidence board, Breakpoint intel |
| A4 | Infil HUD: altitude tape, helicopter or HALO (BR), GREEN LIGHT, BOOTS ON THE GROUND | Need W2 (BR also a plane cue) | Low | 0 | S-M | MW infils, Warzone guide |
| A5 | Squad manifest: callsign cards tick to READY | Need W2 | Low | 0 | S | R6 round flow, Squad roles |
| A6 | Radio orders subtitle with waveform, optional Speaker.bot voice | Need W2 | Low | 0 | S | Insurgency radio, NATO alphabet |

### B. Post-match debrief

| ID | Option | Trigger | Cost | Flash | Effort | Reference |
|---|---|---|---|---|---|---|
| B1 | Mission status stamp: MISSION ACCOMPLISHED / FAILED, operation name, ENDEX DTG | Wire W1 match, S2 for BR | Low | 0 (1 % shake) | S + wiring | Tarkov exit, Helldivers |
| B2 | After-action report: result, score, kills, deaths, K/D, best streak, MVP | Wire W1, S1, M1, kill and death counts | Low | 0 | M + wiring | SMEAC, BF6 feedback |
| B3 | Commendation medal with citation (MVP, 10-streak valor) | Wire M1, X1, M3 | Low | 0 | S-M + wiring | BF6, Helldivers |
| B4 | Exit status bar: EXTRACTED / KILLED IN ACTION, placement, XP bar (BR) | Wire S2 | Low | 0 | S-M + wiring | Tarkov exit |
| B5 | Service record: session tally tiles, win rate, rank chevron | Wire W1 | Low | 0 | S + wiring | BF6, Helldivers |

### C. Timers

| ID | Option | Trigger | Cost | Flash | Effort | Reference |
|---|---|---|---|---|---|---|
| C1 | Mission clock: T+ since live, DTG, REC lamp, phase line | Works today | Low | 0 (0.5 Hz breathing) | S (half a day) | DTG, Zulu |
| C2 | T-minus ring countdown to DEPLOY | Need lobby or W2; button today | Low | 0 | S | MW intros, CODM ranked |
| C3 | Exfil window bar with helicopter to LZ | Need timer OCR | Low | 0 | S + OCR (M) | Warzone exfil, Helldivers |
| C4 | S&D round clock, ROUND WON / LOST | Wire C1 cue + W1 round | Low | 0 | S + wiring | R6, Insurgency |
| C5 | Hostiles remaining counter with threat level (BR) | Wire H1 | Low | 0 | S + wiring | CODM BR |

### D. Realism scenes (full-frame pages)

| ID | Option | Use | Trigger | Cost | Flash | Effort | Reference |
|---|---|---|---|---|---|---|---|
| D1 | Command centre: theatre map with radar sweep, readiness checklist, intel ticker, OPERATION BEGINS IN countdown, camera slot | Starting soon | Works today (scene switch) | Low | 0 | M (scene builder) | Territory FUI, Phantom Ops, BO6 Rook |
| D2 | Uplink lost: drifting satellite terrain, SIGNAL LOST, re-establishing bar | BRB | Works today | Low | 0 | S-M | Signal Break, FUI |
| D3 | Drone feed debrief: last gameplay in white-hot thermal, telemetry, tonight's totals, RTB | Ending | Works today (totals need B wiring) | Med (1 video decode + filter) | 0 | M | MW NVG, Territory FUI |
| D4 | Ops board: pinned map, target card, notes, red string, field-photo camera | Lobby / Just chatting | Works today | Low | 0 | M | BO6 evidence board, Breakpoint |
| D5 | NVG intermission: replay through dual-tube green or white phosphor | Intermission | Works today | Med (replay + filter; host LUT cheaper) | 0 | S-M | MW NVG |
| D6 | Radar room: chatters become radar contacts | Just chatting | Works today (chat) | Low (2D canvas, 15-30 fps) | 0 | S-M | Chat avatars, FUI |

### E. HUD frames and tactical overlays

| ID | Option | Trigger | Cost | Flash | Effort | Reference |
|---|---|---|---|---|---|---|
| E1 | Helmet-cam camera frame: unit line, UTC stamp, REC, COMMS pulse on voice | Works today (voice level exists for camera pop) | Low | 0 | S | Territory FUI, Signal Break |
| E2 | Compass heading tape, decorative only | Works today (decorative) | Low | 0 | S | Warzone, Insurgency |
| E3 | Radio chatter subtitles from chat (moderated, capped, plain text) | Works today | Low | 0 | S | Insurgency, NATO alphabet |
| E4 | Tactical feed frame: brackets, rulers, grid, DTG, uplink health | Works today (health API) | Low | 0 | S | Territory FUI, BF6 pack |
| E5 | Thermal down-cam: OPERATOR DOWN, flatline, REDEPLOYING | Wire N1 / N2 | Med (host filter about 3 s) | 0 (250 ms cross-fade) | M + wiring | MW NVG |
| E6 | Tango down callout: lock brackets and confirmed-kill count | Wire B2 / M5 / B1 | Low | 0 | S + wiring | NATO alphabet, Insurgency |

### F. Interactive with chat

| ID | Option | Trigger | Cost | Flash | Effort | Reference |
|---|---|---|---|---|---|---|
| F1 | Enlist: `!enlist` prints a slip with a generated callsign, reserve roster | Works today (chat) | Low | 0 | S-M | StreamElements queue and join |
| F2 | Chat names the next operation: vote on three generated names | Works today (chat); auto after match needs W1 | Low | 0 | S-M | YouTube polls, Twitch Predictions, NPR naming |
| F3 | Intel drop: channel-point redeem drops a crate and a tip card | Works today (Streamer.bot) | Low | 0 | S | Twitch Predictions |
| F4 | Viewer-called UAV sweep, cosmetic, edges only, 120 s cooldown | Works today (Streamer.bot) | Low | 0 | S | Warzone guide |
| F5 | Mission prediction: !yes / !no, settled by the match result | Votes today; settle needs W1 | Low | 0 | M + wiring | Twitch Predictions |

Safety notes for F: chat text is untrusted; only after the existing moderation filter, length-capped, as plain text, never innerHTML. Viewer names stay local; nothing about viewers is committed. Native platform polls and predictions need platform write access and the user's approval; chat votes do not.

## 4. Detector needs summary

- Works today: D1-D6 scenes (scene switch), E1-E4 frames, F1-F4 chat input, C1 mission clock, and all A options from a button or hotkey.
- Needs wiring only (detector exists, unverified): W1 (B1, B2, B5, C4, F2 auto, F5), S1 (B2), S2 (B1 BR, B4), M1 / X1 / M3 (B3), H1 (C5), N1 / N2 (E5), B2 / M5 / B1 (E6), C1 cue (C4). The wiring work in progress by another agent covers routing; each still needs a verified accuracy check.
- New detectors: W2 match start or loading screen (all of A automatic, B4 time in AO), lobby cue (C2 auto), match and circle timer OCR (C3), respawn timing (E5 end), S&D side.

## 5. Top 5 (proposal)

1. B1 mission status stamp: the clearest "military" moment, W1 already exists, Low cost, S effort.
2. A1 operation order card: the core of the request; works from a button now and goes automatic when W2 lands.
3. D1 command centre (Starting soon): works today with no detector, biggest visual change per day of work.
4. F2 chat names the operation: makes the theme interactive and feeds A1 and B1 with the chosen name.
5. B2 after-action report: strongest debrief once W1, S1 and kill counts are wired; one panel, no flash.

Runner-up: C1 mission clock (works today, half a day).

## 6. Interview questions

1. Tone: realistic (muted olive, small type), cinematic (bigger type, film-style moves) or arcade (bold colour, bigger callouts)?
2. Briefing length before a match: 3 s, 6 s or 9 s? And may it cover gameplay during CODM's own loading screen (A2), or only sit in a corner (A1)?
3. Palette: olive and amber (current tactical theme), NVG green, or blue tactical (satellite cyan)?
4. Voice: should Speaker.bot read radio orders and results (A6, B1), or keep it silent text only?
5. Operation names: generated two-word list, chat vote (F2), or a fixed list you write?
6. Debrief detail after each match: stamp only (B1), after-action report only (B2), or stamp first then report?
7. Which scene to replace first: Starting soon (D1), BRB (D2), Ending (D3) or Lobby / Just chatting (D4 or D6)?
8. Viewer callsigns from `!enlist` (F1): reset every stream, or kept across streams in a local file?

## 7. Files

Created (local, not committed): `C:\AI\Claude\_data\Ujwalam\scratch\military-lab\` with `index.html`, `mil.css`, `mil.js`, `sec-a.js` to `sec-f.js`, `boot.js`, `shot.sh`, `fonts\` (OFL copies from `data/fonts`), `shots\` (H and V screenshots per section; local only, they show the practice clip).

Created (repo, not committed): `docs/evidence/2026-12-06-military-mission-theme-research.md` (this file).

Test: headless Chrome with `--disable-gpu`, H and V screenshots for all six sections, and a console scan with auto-play on for all sections in H and V: no console errors (the method was checked with a probe page that logs an error).
