# Ujwalam 1.0 changelog

The changes in release 1.0.

## 1.0.28 — 2026-12-18

### Posting tray auto-start, theme pack clips & stingers, and Studio polish

- **Posting tray & silent updates restart automatically:** Setup now starts `ujwalam-posting.exe` (and brings Studio back after an in-app silent update) right after the post-install step finishes, so updates never leave the background posting tray stopped.
- **Theme pack overlay clips, ambient loops & stingers (opt-in flag `theme-pack-clips`):** adds theme pack clip bindings for Solar Obsidian and Geiger Bunker, non-game scene ambient loops, pack stinger scene transitions, and improved alert-box contrast and line breaks on dark plates.
- **Cleaner Studio logs & steadier local API:** raises the local UI server keep-alive timeout above Qt's connection pool timeout to prevent random `HTTP 400` meter polls, guards closed replies in `ApiClient`, skips rebuilding the hidden `taskPanel` on every poll with a 160 px minimum height to stop geometry log spam, and forwards `probeBusy` through `LazyDialog`.

## 1.0.27 — 2026-12-17

### Faster navigation, lower idle load, and clearer error feedback

- **Faster Settings opening:** Settings pages now load their data only when you open that page instead of firing 15 requests all at once, eliminating the lag spike when opening Settings.
- **Lower idle CPU, disk, and GPU load:** audio meter polling, preview placement checks, and output panel refreshes pause automatically when you switch away from Streaming or minimize the window; button shimmer animations pause when the window is inactive; server status snapshots reuse cached settings and upload-queue files.
- **Clearer errors & tooltips:** Settings now reports failed feature-switch or overlay-preview loads instead of silently hiding them; the Growth Dashboard keeps hover tooltips and focus steady across 5-second refreshes; Settings > Show explains the 5-minute manual scene-click pause in plain words.
## 1.0.26 — 2026-12-16

### Background posting tray, local dashboard, and growth charts

- **Posting keeps running in the tray:** a lightweight background posting monitor (`ujwalam-posting.exe`) keeps scheduled YouTube and Instagram posts going out on time even when Ujwalam Studio is closed, and automatically pauses while you are live.
- **Local posting dashboard (127.0.0.1):** click the tray icon or Settings > Posting & growth to open a private local web dashboard showing Now, Queue, Posted, Errors (with one-click Retry and Clear), Schedule now, and Retry failed.
- **Multi-platform analytics & growth charts:** automatically collects audience totals and post stats every 6 hours while off air into a local SQLite database, with date-range SVG growth charts (`7d`, `30d`, `90d`, `1y`, `All`), top posts, and plain-English rule-based insights (no AI needed).
- **One-click "Connect again":** safely reconnects YouTube statistics permissions while verifying the main channel and protecting added channels.
## 1.0.25 — 2026-12-16

### Automatic mode titles, chat box on stream, faster BeatDrop, and stability fixes

- **Automatic game-mode title:** when a match starts, Ujwalam reads the mode label and plays the matching full-screen mode title on its own.
- **Chat box on stream & theme packs:** styled on-stream chat overlay with matching themes, chat word slam, and one shared "Only the selected one / Random from the ticked / Random from all" picker on every Looks page.
- **Faster BeatDrop & smoother character voice:** faster BeatDrop montage pipeline with optional GPU slow-motion (RIFE) and beat model, plus roleplay character voice refinements.
- **Stability & security fixes:** fixed a child-process stop storm in Ask AI (`runCli`), bounded LUT cache memory in the host, and hardened custom RTMP/OAuth error cleanup.
## 1.0.24 — 2026-12-14

### Every recording turns into clips or is reported, and tasks tell you what they are doing

- **Recordings are never stuck:** a failed clip job is tried again later (15 min, 1 h, 4 h, 12 h, 24 h). After 3 days the recording is kept and listed in Settings > Storage > "Recordings kept past 3 days" with the reason, its size on disk, and Try again or Delete now.
- **Tasks show real steps:** the Tasks card names the step it is on (for example "3D title frame 12 of 90"), how long it was held and why, and a time left based on your recent runs.
- **Only a full-screen game slows clip work:** a full-screen video player or browser no longer pauses it.
- **Memory alarm fixed:** the studio warns only when its memory keeps climbing for 30 minutes, not on normal ups and downs.
- **Lucky draw** with free stream points only, a cleaner recordings clean-up, an oldest-first Reels queue and post proof.
## 1.0.23 — 2026-12-12

### Your own effects on stream, and your face reacting to chat and the game

- **Your green-screen effects play on stream:** the clips in your elements folder are keyed (the green removed) and play on game moments: kill pops and sweeps next to the crosshair and under the score, streak and win badges in the top-left corner, follow/sub/raid banners, and frames around the camera. They stay clear of the game's on-screen info. New files dropped in the folder are picked up on their own while you are off air.
- **Mode titles, full screen:** More > Mode title… plays the title of the mode you are about to play (Control, Domination, S&D, BR and more).
- **Face reactions:** your own reaction clips pop up from the bottom on a death after a streak ends or 2 quick deaths, revenge, a multikill, a win or MVP, a loss, and when chat laughs, hypes, trash-talks or says gg. At most one every 45 seconds, never over the game's info. One message is enough to trigger it; the same viewer can't trigger the same one again for 5 minutes. Chat words are only matched, never shown.
- **Settings > Looks > What they play on:** a switch for every clip and every chat trigger, the number of viewers needed, and the death-reaction numbers.
- **Flash safety:** every clip's flashes now count toward the limit of 3 flashes a second on screen, together with everything else playing, so a few effects can be skipped when the screen is already busy.
## 1.0.22 — 2026-12-12

### Go live asks first, Looks for everything, and a lot more on screen

- **Go live always asks first:** pressing Go live now opens the Go live window every time, and nothing starts until you press Go. You pick the platforms for this stream there, and each one can have its own title, quality and game or category. Last stream's platforms are ticked for you.
- **One switch per platform:** the switch in the Go live window, the one in the side panel and "Turn on" in Settings are the same switch, so they always agree. While live, turning a platform off stops it at once; turning one on opens its details first, then "Go live on this one".
- **Add a platform while live,** including Instagram (paste the key for this stream) and your own custom RTMP servers. Custom server keys are kept in Windows Credential Manager only.
- **Looks in Settings:** a new LOOKS group lets you choose and customise the look of transitions, game effects, camera pops, chat effects, overlay and alert graphics, the mission and mascot, scene colour grades, reels and music, with a preview for each. You can also bring in your own graphics.
- **Colour grades change on air without a stutter:** switching a scene's grade while live no longer repeats frames.
- **Ask AI (More > Ask AI):** ask your own signed-in Claude (or Codex, agy, Gemini) for look ideas. It only suggests; nothing changes until you click Apply. You can check exactly what is sent first.
- **Gameplay rotation:** 5 gameplay scenes that change at random every 30–120 s or on fixed timers, with switches for kill streak, death, win/MVP and busy play.
- **Show presets with automatic scenes,** a reworked BRB, the Move plugin with 5 demo scenes and an "Add Move scenes" button, and a Move showcase scene pack.
- **Reels:** 3D name looks, no medal kills, the right BR kills, BeatDrop on your own kills and a clean H crop.
- **On-air bar** fits narrow windows while live with every label kept.
- Fix: a full stack of notices no longer pushes out "tasks are waiting for you" before you can click it.
## 1.0.21 — 2026-12-09

### Faster streams, and the Go live window changes the YouTube event

- **Delay to viewers:** Settings > Stream has "Stream latency (delay to viewers)": Ultra-low (most viewers under 5 s, up to 1080p), Low (under 10 s, not 4K) or Normal. A size YouTube does not allow for a mode gets the next one up, and Go live says so. Ultra-low also sets the video encoder to its low-latency mode with no B-frames, so each frame leaves at once. Twitch and Kick set their delay on their own websites.
- **Change the event at Go live:** the Go live window now has "Delay to viewers" for every way of going live, and a new title, description and privacy for your own event, a copied past stream or "like the last one". An empty box keeps what the event has.
- **No more silent processor encoding:** when the NVIDIA encoder did not start with the video engine, Ujwalam restarts the engine once at start, and the Go live check fails instead of streaming on the processor (which froze the picture and could crash the studio).
## 1.0.20 — 2026-12-08

### Scheduled posts: plain words and Remove for Instagram

- **Every Instagram row says what happened:** a post that could not go out now reads "Not posted" with the reason and whether the clip is on YouTube. Posts whose copy was deleted by the old clean-up bug (fixed in 1.0.8) say so, and that they cannot be sent.
- **Remove for Instagram posts:** waiting and failed Instagram posts now have a Remove button, and "Remove all failed" clears them too. Nothing is posted or deleted; the clip stays in the Posts window and on YouTube.
- **No pointless Retry:** a post whose copy is gone no longer shows Retry, which could only fail again.
- Clearer waiting reasons for posts that Instagram could not process or that were cut off when Ujwalam closed: they are tried again in turn.

## 1.0.19 — 2026-12-08

### Battle royale kills follow the game's own kill counter

- **Right kill count and streak in battle royale:** kills now come from the game's own kill counter at the top of the screen. A knock and the later elimination of the same enemy no longer count as two kills, so the streak can no longer run ahead of the real count.
- **New match, fresh start:** when the counter goes back to 0 for a new match, the streak, the match kills and the kill target start again.
- **No teammate kills after you die:** while you watch a teammate, their kills are not counted as yours. Counting starts again once your own count is back on screen.
- Multiplayer kills work as before.

## 1.0.18 — 2026-12-08

### Soft game sounds, Remove copies, direct follower counts

- **Softer game sounds:** the kill, multi-kill, streak, death, win and loss sounds are new: soft bells, marimba taps, a light shimmer and warm chords with gentle starts, about 11 dB quieter than before. The default sound volume is now 0.30 (was 0.45). Your own files in `data/sounds/kill-sounds/` still replace them.
- **Remove copies in Elements:** the Elements panel says how many counters are copies of another and removes them in one click; the newest stays. One `Ctrl+Z` puts them back. Tidy now leaves copies alone.
- **Direct follower counts:** Twitch, Instagram and Facebook counts are read straight from each platform once you are signed in; Streamer.bot stays the fallback. Kick has no official way to read followers, so Kick still comes from Streamer.bot.
- **Missing counts show a dash** instead of disappearing.

## 1.0.17 — 2026-12-08

### Elements: Tidy, direct counter editing, drag log

- **Tidy button in Elements:** one click spreads counters that sit on top of each other so none overlap and all stay on the canvas. One `Ctrl+Z` puts them all back. The button is greyed out with a reason when nothing overlaps.
- **Clicking the Elements layer goes straight to moving counters:** the preview no longer refuses the Elements layer ("not a visible layer with a placement"); the counter boxes show at once and a drag moves the counter, not the game capture under it.
- **Drag log:** the preview now writes one line per counter press and release (which counter, where it landed), so a drag problem can be traced from the logs.
- **Fixed:** the preview-mode answer now uses the same counter boxes the preview gets.
## 1.0.16 — 2026-12-08

### Per-platform Counter Add customiser & clean counter look

- **Add each platform counter separately & customise before adding:** When adding a counter in `Elements`, choose **YouTube**, **Twitch**, and/or **Kick** individually (one platform or any combo), set a custom label, suffix/noun, colour mode, size (`24`–`56 px`), and empty-count behaviour (`Show dash` or `Hide`) right before clicking **Add**.
- **No more white dashed placeholder boxes:** Removed the dashed border on off-air unpopulated counters so they render cleanly in their chosen pill/badge style without cluttered dashed outlines.
- **One-click `Remove all` & platform labels in `On your canvases`:** Shows the live element count (`On your canvases (N)`), names each counter's platforms (`Counter — YouTube`, etc.), and adds a one-click **Remove all** button to clear old duplicates cleanly.
- **Immediate live counter poll:** Turning on `live-counters` (or launching with it on) now polls YouTube/Streamer.bot within ~1.5 s instead of waiting 60 s.

## 1.0.15 — 2026-12-08

### Clean single-element preview drag & counter visuals

- **Single clean selection box while dragging Elements:** Once an element is selected or dragged in Element Edit Mode, the preview now draws **only that single element's box and corner handles** (hiding unselected boxes so multiple elements no longer look like a cluttered stack of rectangles).
- **Tight, item-aware counter hitboxes:** Single counters now get a compact ~`288 px` hitbox (and 3-item counter rows ~`806 px`) instead of a 1500 px bar spanning the screen.
- **Auto-stagger newly added elements:** Adding multiple elements of the same type automatically staggers each new one downward so they never pile invisibly on top of each other.
- **Crisp SVG platform icons & clearer off-air labels:** Upgraded `T`/`Y`/`K` letter circles to bundled inline SVG icons (YouTube, Twitch, Kick, Discord, X) and replaced generic `Counter —` off-air placeholders with the platform name (e.g. `Twitch —`).

## 1.0.14 — 2026-12-08

### Modern theme revamp & 3 new themes

- **Three new Studio themes:** Added **Tactile Forge** (neo-skeuomorphic matte charcoal & burnt copper), **Mint Paper** (soft stone-paper clay with WCAG-compliant mint-jade accents), and **Aurora Glass** (deep cosmic midnight with luminous cyan-to-violet gradient glass rims). `Violet Night` stays the default theme.
- **All 12 existing themes modernized:** Refined surface separation, subtle native Qt gradients (`window`, `panel`, `accent`, `control`), and 1 px tactile top/edge rims across all 12 shipped themes while preserving every ID, WCAG contrast ratio, and `Molten Stone` textures/ambient gating. All 15 themes stay in sync with the web control page CSS tokens.
- **Memory & rendering efficiency:** Reduced `ShadowLayers` item count by ~57 % (`14` → `6` steps per stack, zero GPU shaders/blurs/`layer.enabled`), pre-built `Theme.grad` and `Theme.rim` maps once per theme switch (0 rebuilds on effects toggle, automatically flat in `High performance` mode), and cached `theme::available()` in `theme.cpp`.

## 1.0.13 — 2026-12-08

### Elements live data & platform wiring

- **Live stream uptime & on-air safety:** Wired `system.livestate` (`live.set`) so the `timer` element's uptime mode renders while live and off-air dashed counter/goal placeholders automatically hide the moment you go live.
- **Now Playing wired:** Bridged `element-now-playing` to scene music (`elements/now-playing.json`) so the active track displays cleanly and hides when stopped.
- **Direct YouTube stats & richer alerts:** Added direct YouTube Data API subscriber count polling (60 s cache, alongside Streamer.bot), formatted SuperChat tip amounts/currency, resub/membership months, and redemptions in `event-list`, preserved platform colours/icons on `text-label` and `ticker`, updated `element-ticker-social` to pull profile handles, added a Kick follower goal preset, and added Platform/Counter selectors in `Elements`.

### All-layers move, resize, lock & undo fixes

- **Crop Undo & empty-canvas deselect:** Fixed Alt+edge crop Undo to preserve and restore `crop` cleanly on `Ctrl+Z`/`Ctrl+Y`; fixed clicking empty canvas to deselect `Layers` & `Inspector` and exit Element Edit Mode cleanly.
- **Lock & overlay-host protection:** Blocked arrow-key nudge and `Inspector` edits on locked layers, blocked arrow-key nudge on managed overlay hosts (`Elements H/V`, `Live FX`, `Mascots`, `Chat Spotlight`), and blocked Element Edit Mode when `Elements H/V` is hidden or locked.
- **All-layer reliability:** Kept Camera Pop layers selectable in preview at rest, made custom top-fitted 16:9 browser overlays click-through on V canvas, clamped Inspector/host over-crops to source size, kept small layers grabbable for Move, added 45°-rotated resize cursors, kept V preview visible at minimum window width, and added `Screen` and `Window` to `Add layer`.

### Custom save folders & "Open folder" everywhere

- **Six configurable output folders in `Settings > Folders`:** Added dedicated custom save folders (each with **Browse**, **Reset**, and **Open folder**) for **Recordings**, **Replays** (`--replay-dir`), **Short clips & Reels**, **BeatDrop videos**, **Long videos / Highlights**, and **Post packages & covers**.
- **Visible saved paths in Creation Studio:** Added saved path display and **Open folder** buttons directly in **BeatDrop**, **Clip Library**, and **Clips from Recording**.

## 1.0.12 — 2026-12-08

### Direct Element drag/resize & instant Ctrl+Z Undo

- **Move and resize individual Elements directly in the preview:** Selecting `Elements H` or `Elements V` in `Layers` (or picking an element in the `Elements` panel) switches that preview into **Element Edit Mode** with native selection boxes and corner resize handles for every element on that canvas. Dragging moves the element, dragging a corner scales it, and clicks **never** pass through to grab Game Capture or any other layer underneath.
- **Instant `Ctrl+Z` / `Ctrl+Y` Undo everywhere:** Undo now flushes pending preview drags immediately before undoing (no 2-second wait), refreshes the Undo (`↶`) button right after every preview drag, works application-wide across panels (`Qt.ApplicationShortcut`) and immediately after clicking the preview (focus handoff fixed), and supports undoing and redoing both layer moves and element moves/resizes.

## 1.0.11 — 2026-12-07

### Elements reliability & placement

- **Reliable Add with instant feedback:** Add buttons disable while a request is in flight (preventing stacked duplicates), `Layers` refreshes immediately after adding/removing Elements, and `ensureLayers` reconciles with the running host so a transient error never blocks future Adds.
- **No more invisible counters or 10-minute waits:** Off air in Studio Preview, counter rows and goal bars with missing counts show a subtle dashed placeholder so you can see and position them immediately (on air they still hide missing counts cleanly). When `live-counters` is off, the Elements panel shows a clear one-click Enable notice. Newly added timed elements (`cta-pill`, `sticker`) show once right away instead of waiting 10 minutes, and hidden counters no longer block overlapping elements.
- **Per-element Position & Size controls:** Open Edit on any element to adjust its `X (%)`, `Y (%)`, `Anchor`, and `Size / Scale (%)` per canvas (H and V) with immediate mtime-cached preview updates (and 20-second background refreshes no longer wipe open Edit drawers).

### Preview move & resize rework

- **Full-canvas handles always reachable:** Added a 32 px overscan margin around the H and V preview canvases so corner, edge, and rotate handles stay 100 % visible and clickable even on full-canvas and edge-aligned layers.
- **Smooth corner shrinking & reliable clicks:** Fixed aspect-locked corner dragging so inward drags shrink smoothly in all directions; fixed `Editor::down` so lock contention (`busy`) never drops selection mid-click; fixed H/V cross-canvas clicks and drags so `Layers` and `Inspector` follow whichever preview you interacted with.
- **Clear full-canvas overlay host guidance & per-layer Lock:** Clicking shared full-canvas overlay layers (`Elements H/V`, `Live FX H/V`, `Mascots H/V`, `Chat Spotlight H/V`) no longer silently bounces selection off after 2 seconds — Inspector explains clearly where to edit individual elements. Added a per-layer **Lock** button in `Layers` so background/capture layers stay put while you arrange overlays, and protected focused Inspector inputs from background overwrites.

## 1.0.10 — 2026-12-07

### Chat Spotlight

- **Highlight the most relevant chat message on stream (D507):** Automatically picks the best message from YouTube, Twitch, Kick and Facebook Live using a fast local CPU scorer (questions, gameplay-moment reactions, supporters/mods, substance and anti-hogging cooldowns) — zero GPU/VRAM cost while live, with hardened moderation against links, PII, bots and commands.
- **Six modern gaming-title-inspired styles:** Neural Shard (Cyberpunk-inspired), Tactical Comms (Call of Duty-inspired), Esports Vector (Valorant-inspired), Kinetic Comic (Persona-inspired), Rarity Ping (Apex-inspired, colour-coded by sender/message tier), and Spark Legacy (native zero-CDN parity rebuild). Rotate randomly across your ticked styles, match your active theme, or lock one style. All 6 styles flash-checked on worst-case black at 0 flashes/s.
- **One-click pin, clear & mode control:** Pin any recent moderated message immediately, dismiss the active card, or switch between Auto + Pin, Manual pin only, and Paused from Settings > Chat & bots or the web control page while live. Optional subtle CC0 UI ping sound plays on the main H canvas only so audio never doubles on H+V streams.

### Studio UI fixes

- **Fixed YouTube Channels "Posting on" toggle overlap:** Switches placed inside a flow or row without a fixed width no longer collapse their text over the ON/OFF pill (fixed in Settings > Posting & growth, YouTube window, and the shared `USwitch` control).

## 1.0.9 — 2026-12-06

### Clip jobs, speed and storage

- **One speed control everywhere:** Settings > Clips, the task panel and the task manager now share one 4-level speed picker (Paused, Gentle, Balanced, Fast; Full automatically when you are away, Gentle automatically while a game is full screen). Changing it applies right away to running jobs.
- **Video quality in Settings > Clips:** Pick Standard, High or Best quality once in Settings. Waiting tasks have a single "Do this next" button to move a job to the front of the queue without stopping the one running.
- **Clip jobs never look stuck and recover by themselves:** Measured progress on every step (moment finder, each reel, BeatDrop, long video parts and publish), automatic safe-path recovery if a step stalls, failure memory so a repeated bug does not loop forever, and calm task wording ("Taking longer than usual").
- **Smooth montage slow motion and resume:** Fixed the mixed time-base error that caused smooth slow-motion montages to fail and fall back; finished reels are remembered across restarts.
- **Storage optimiser and recordings cleanup:** Settings > Storage shows why each kept recording is still on disk, automatically retries failed long videos safely, keeps separate logs per step, and tidies processed replay saves off air.
- **Instagram package protection:** Fixed storage cleanup mistakenly treating keyed Instagram queue files as empty and added a safe repackage check.
- **Get 3D snaps:** One-click optional Blender download in Settings > Posting & growth (checked against a pinned SHA-256) so Setup stays small.

### Live game effects, mascots and kill sounds

- **Gameplay Live FX (waves 3–5):** 17 new live effects reacting to kills, streaks, deaths, revenges, matches and MVP (kill slam, spark hitmarker, medal mirror, flame meter, streak ring, heat glow, session stats chip, death scrim, revenge plate, death counter + chat F, victory/defeat wipe, post-match card, MVP crown, win/loss ribbon, reactive border, ember atmosphere, lock-on + victory gold), plus read-only chat prediction (`!win`/`!loss`) and kill bounty (`!bounty`), and Search & Destroy clutch mode (off by default until tested on real S&D footage). All flash-checked at 0 flashes/s.
- **Mission SITREP:** Short military radio-style lines on game moments, shown in the Mission corner and spoken over Speaker.bot.
- **Bundled CC0 kill sounds:** 17 built-in CC0 Kenney sound effects wired to the live kill stinger (H canvas only so sound never doubles), with custom `.ogg`/`.wav`/`.mp3` overrides in `data/sounds/kill-sounds/` and in-app help.
- **Stream mascots:** Three original mascots (VEIN, ASHFANG, JADEWARD) with local-only 3D video loops, filtered chat greetings (never echoing viewer text), game reactions, per-match or 5-minute rotation, and Speaker.bot voices.

## 1.0.8 — 2026-12-06

### Camera pops

- Camera pop switches moved to their own page, Settings > Camera (before: Settings > Chat > Camera pops).
- Four pop looks, each with its own switch in Settings > Camera: grow (the old one), zoom punch with a short shake, flip and swing, and a neon glow around the camera. Each pop picks one of the ones you have on, never the same one twice in a row.
- Fixed: on the 5 December stream the camera stayed hidden and never popped. The pop switches were not read by the part that decides the pops. Now they are, and if nothing can pop the camera it stays on screen.
- The log now says when Streamer.bot itself has lost its connection to Twitch, YouTube or Kick (that is why Kick chat read nothing on 5 December), and again when it is back. It only warns about the platforms you stream to.
- Three more pop looks, each with its own switch: voice bounce (the camera gets a little bigger as you talk), squash and stretch (a cartoon landing), and slide in from the nearest screen edge.
- New "Spotlight on big moments": on a chat message or a kill chain, your camera pops and the game picture dims gently for a few seconds. Alerts, overlays and other cameras never dim. At most once every 2 minutes. If the studio cannot tell which layer is your game, Settings > Camera lets you pick it.
- Three more camera looks, each with its own switch: a voice rim (the glowing edge follows your voice), a card tilt (the camera turns in like a trading card with a light sweep), and a camera takeover on the vertical canvas (on a big moment your camera grows over the game for about 3 seconds, never over counters or banners).
- Safer: if the part that decides the pops stops or hangs, Ujwalam itself shows your camera again (within a few frames, or 5 seconds for a hang). Turning camera pops off always works. The neon glow now stays on that one camera and never on the same camera in another scene or the vertical canvas.
- New "Freeze-zoom on kill chains" (Settings > Camera, on): when the clipper saves a kill chain, the game picture freezes for about 2 seconds and zooms in a little while your camera pops, then the live game fades back. At most once every 30 seconds. It uses about 16 MB of graphics memory only while it shows, and nothing in the encoders. It freezes only the scene that is on air: switching scenes during it never freezes a second picture.
- Smoother camera looks: turning a look off in the middle of a pop now fades it out instead of cutting it. The dim and the takeover no longer slow down when chat keeps the pop going. The takeover on the vertical canvas keeps clear of counters and banners all the way in, and the tilt no longer jumps when the camera grows back. If the layer you picked as your game has since become your camera, Settings > Camera says so and uses the game layer it finds.

### Kill snaps

- Kill snaps in four new 3D styles: speed ramp, 3D text, reaction cut and glitch HUD. Each snap picks one of the styles you have ticked in Settings > Posting & growth ("Snap style: random of A, B, C and D", all on), never the same as the last two.
- These snaps are made after the stream ends, with Blender on the graphics card, so they never slow your stream. Kills wait in a list until then. Without Blender, each kill gets the quick snap while you are live, as before; Settings says which one you get.
- Every snap is checked for flashing: more than 3 flashes a second gets a calmer version, or no snap.

### Smoother streams

- New stream brake: if the stream starts to stutter (late or skipped frames) or the graphics card stays too busy, Ujwalam pauses live clips and face effects first, then plays fewer overlay effects at once. It lets go step by step once the stream is smooth, writes each step in the load log, and Settings > Clips says "Paused to protect the stream" while it holds.
- Clip work now waits for the end of the stream: while you stream and record, kill streaks are only marked, and the clips are cut from the recording afterwards. "Process clips while live" in Settings > Clips brings back the old way (off by default). Kill snaps keep their own switch. If Ujwalam closes during such a stream, the clips are made from its recording the next time it opens.
- Kills, deaths, medals, multi-kills, wins, losses and MVP seen in the game are now sent to the overlays about a second after they happen, so overlay effects can react to them (only the moments the game pack turns on).

### Mission theme

- New military mission theme (Settings > Mission, on): a mission briefing card in a corner that never covers the minimap, kill feed, buttons or your info layers; a debrief stamp and after-action report in the same corner after each win or loss, from the match's real kills and deaths; a mission clock, service record, helmet-cam frame and compass; "tango down" on kills and "operator down" on deaths. Start the briefing with the Briefing button, the control page's Mission panel or Ctrl+Alt+B, or let the first kill start it.
- Chat joins in: !enlist gives a viewer a callsign, !op 1-3 names the next operation, !yes / !no predicts the match, !intel leaves a short tip. Plain text only, no links; callsigns reset each stream unless you switch on "Keep callsigns next stream".
- Three looks (cinematic, realistic, arcade) and three colour sets (olive and amber, night-vision green, blue tactical): each stream picks one of the ones you have on.
- Six new mission scenes to add from the scene list: command centre (starting soon), uplink lost (be right back), drone debrief (ending), ops board (lobby), night ops and radar. Your own scenes are never changed.
- The mission effects play only while a scene has the Mission layer, so they never hold back the other game effects when you do not use the theme.

### Game effects

- New page Settings > Game effects: effects that react to your game while you are live. Click "Add game effects to this scene" once to put the effect layers on your scene (H and V).
- When Ujwalam saves a kill chain, the screen reacts. A big moment (a Fury Kill or bigger medal) gets the takeover: cinema bars, the medal name as a giant word and speed lines for about 2 seconds. Your camera stays clear.
- Any other kill chain gets a short burst: an emote fountain or electric arcs along the screen edges.
- Instant replay: the saved clip plays without sound at half speed in a framed box for 4 seconds, from just before the kill.
- Your voice callout words land as big moving letters. Only the word is shown.
- A hype meter at the bottom fills with chat messages and kill chains and cools down slowly. When it is full the stream levels up. Chat is counted, never read.
- Three matched looks, Esports, Neon and Fire, in your theme's colours. One is picked at random for each stream, or for each moment if you switch that on.
- Each effect and each look has its own switch, all on. Effects take turns and never pile up, and none flashes more than 3 times a second.

### Creation

- Creation now opens on a menu of big cards: New reel, New BeatDrop, New long video, New snap, then Clip settings, Open clips folder and Review reads. Each card opens the flow you already know.
- The job list has left the page. The "Queue (N)" button shows how many jobs run or wait and opens the task panel.
- Each job has its own speed: Run now (moves it to the front of the line, never stops another job), Normal or Background (slower, stays out of the way). Run now and Normal never put a job above your stream.
- Each job has its own quality: Fast, Balanced (as before) or Best quality. A job that makes no video says why quality does not apply. The defaults for new jobs are in Settings > Clips; a change on one job never changes the others.

## 1.0.7 — 2026-12-05

### Stream presets

- New in Settings > Stream: the "Performance 1080p" preset. One 1080p60 stream at 6000 kbps that YouTube, Twitch, Kick and Facebook all accept, encoded once and shared, plus YouTube vertical and Instagram at their own sizes.
- Loading a preset checks every platform and tells you in plain words what is fine and what is not: stream key saved (the key itself is never shown or read out), server reachable, the best Twitch server, YouTube status, graphics card encoder, Streamer.bot and Speaker.bot, and a 10-second test encode that goes nowhere.
- "Run Twitch speed test" sends 20 seconds of test video to Twitch that viewers never see. Clicking Go live during the test ends the test first.

### Camera pops

- With "Camera pops in when you talk or chat is busy" on, your camera stays hidden and pops in when you talk, when chat writes, when chat gets busy, or now and then at random. It grows in, stays 5 seconds, and shrinks away, like your old setup.
- One switch for each trigger, and "Camera always visible" if you want it to stay. Find them in Settings > Chat > Camera pops and on the control page; they work while live.
- "Set from my voice": talk normally for 10 seconds and Ujwalam sets how loud you must be to pop the camera. Only the level is kept, never any sound.
- The Cam-Pop frame comes back around the camera while it shows.

### Smoother streams

- Ujwalam's video engine gets a higher priority while you stream or record ("Give the studio priority while live or recording" in Settings > Stream, on).
- Psycho visual tuning is off on every graphics card encode: less work for the encoder, the same picture.
- The clean gameplay recording pauses while you stream (Settings > Clips), so streaming gets the encoder.
- Every stream now writes a load log: which program used the most processor, graphics card and memory, and why frames dropped. A one-line summary shows in the stream report.
- The checks show whether Windows GPU scheduling is on, and where to change it.

## 1.0.6 — 2026-12-05

### Starting again right after a stop is safe

- Stop a recording and start one again within a second: before, Ujwalam's video engine could crash, or the new recording had no sound and never stopped. Now a start waits until the old recording has let go of the shared sound and video encoders (usually a few hundredths of a second).
- A stream that is still connecting when another output stops now checks it got sound and picture once it is live. If not, it restarts itself cleanly instead of staying live with no sound or no picture.
- Stopping a stream on a bad network gives up after about 3 seconds instead of 30, so your Stop and Start clicks never wait on it.
## 1.0.5 — 2026-12-05

### A customised installer

- Setup finds the Ujwalam you have now and asks what to do: "Update this install", "Install a fresh copy in another folder" or "Repair this install". Not listed? Click "Add a folder..." to find it.
- For a fresh copy, you choose what to bring over: settings, scenes, recordings, projects, the posting queue, clip work folders, AI models and logs. Each item says what it is, how big it is, and what happens if you leave it out.
- Move (the default) is fast and needs no extra space. Copy keeps the old folder as it is. If the move stops half way, nothing is lost: the next Setup offers to finish it.
- New options: Start menu entries, and "Start Ujwalam when Windows starts" (off unless you tick it; going live still needs your Start stream click).
- The Welcome page shows what is new and how much space Setup needs. The Ready page shows all your choices and stops you if the drive is too full.
- At the end you can start Ujwalam, open the install log, or see what changed.
- Uninstall asks: keep all your data (the default), or remove only the parts you tick.
- Setup follows the Windows light or dark mode.
- Your stream keys stay in Windows Credential Manager. Setup never touches them.

### Install folder

- The folder page now always shows, also on an update, so you always see where Ujwalam goes.
- Old version folders from 1.0.2 and 1.0.3 are removed even when Windows will not let Setup rename them: Setup deletes them file by file. Anything still in use is left and shown in Settings > Storage.

## 1.0.4 — 2026-12-04

### One install folder

- Ujwalam now keeps everything in the one folder you picked: the program in its "program" folder, your settings in its "data" folder. There are no more folders named after each version.
- An update replaces the program files in place. Files of the older version are not left behind. Your settings are kept.
- If you installed 1.0.2 or 1.0.3, this Setup changes that folder for you: it removes the old version folders, and keeps your "data" folder and anything else of yours that is there.
- To go back to an earlier version, run that version's Ujwalam-Setup from your build folder (1.0.4 or newer). It installs into the same folder and keeps your settings. Setups older than 1.0.4 refuse the folder and change nothing.
- If Setup cannot replace the program files because one is still in use, it stops and says so. Nothing is changed. Close Ujwalam (or restart the PC) and run Setup again.

### Storage

- Post copies are removed as soon as the video is on YouTube (scheduled uploads count), unless it still waits for Instagram or another post. Clip work folders are removed as soon as all their reels are posted. Ujwalam tidies this every hour while you are not live, and after each clip job.
- In Settings > Storage, "Old app versions" now shows nothing to clear: an update leaves no old versions behind.

## 1.0.3 — 2026-12-04

### Fixes

- Opening Ujwalam from a taskbar pin or by double-clicking ujwalam-start.exe now turns on the capture card, camera and mic, the same as the "Ujwalam" shortcut. Before, the game capture and camera layers were missing after such a start.
- When Setup copies your settings from the old install, posts waiting to go out now use the copied videos in the new folder. Before, they still pointed at the old folder and would have stopped loading once it was removed.

### BeatDrop

- Small sparks on each kill and a soft smoke puff on the drop and every second kill. Turn them off in Settings > Clips.

## 1.0.2 — 2026-12-04

### A normal installer

- Ujwalam now installs like other Windows programs. Double-click Ujwalam-Setup-1.0.2.exe and follow the steps: Welcome, choose the folder, shortcuts, Install, Finish. No administrator rights are needed.
- You choose where Ujwalam goes. The default is your user's Programs folder; click Browse to pick another one. Ujwalam keeps its settings in a "data" folder inside the folder you choose.
- If you already have Ujwalam 1.0.1 or older, Setup offers "Copy my settings from the old install" (ticked). It copies your settings, projects, profile and history into the new folder. The old install is only read, never changed. Your stream keys stay in Windows Credential Manager and keep working.
- Ujwalam is listed in Settings > Apps. Uninstall it from there. It asks if you want to keep your settings; Yes (the default) keeps them.
- If Ujwalam is open when you install, Setup offers to close it for you.
- "Update available" in the studio now runs the new installer: Ujwalam closes, updates and opens again by itself. Your settings are kept.
- Shortcuts: "Ujwalam" and "Ujwalam (practice)" in the Start menu, and a desktop shortcut if you tick it.
- The old install (in your AppData\Local\Ujwalam folder) is not removed by the new installer. When the new one works, remove the old one with its Start menu shortcut "Ujwalam setup (update, repair, uninstall)", then Uninstall.
## 1.0.1 — 2026-12-04

### Workspaces

- One window, three workspaces: Streaming, Creation and Socials. Switch with the tabs in the On Air bar, or press Ctrl+Alt+1, 2 or 3 (scene keys stay on Ctrl+1 to 9). The studio remembers the last one.
- Streaming is the studio you know, unchanged.
- Creation: make clips from a recording, BeatDrop, Review, open the clips folder, clip settings, the running clip jobs and the finished clips. While you are live, clip jobs wait and start after the stream.
- Socials: Posts, YouTube and Schedule inside the window. The old windows still open from the same buttons.
- Switching workspace never touches the stream or the recording. The previews stay ready in the background, so going back to Streaming is instant.
- On a narrow window the workspace button shows only its icon; point at it to see the name.
- While you type in a text box, Ctrl+Alt+1, 2 and 3 type their character (AltGr keyboards) instead of switching.

### Recording

- New: "Also record the game alone" (Settings > Clips, on by default). Next to your stream recording, Ujwalam records the capture card by itself, full 16:9 with no overlays, so clips can use clean gameplay. About 4.6 GB per hour.
- It stops by itself if the stream starts to skip frames or the drive runs low, and never stops the stream or your main recording.

### Clips and BeatDrop

- No made-here music in any clip.
- No credit text at the end of BeatDrop.
- Smoother slow motion with motion blur, instead of repeated frames.
- Vertical BeatDrop is made only from the vertical recording.
- 3D titles in BeatDrop, placed in the shot. They need Blender, and this installer does not carry it. An installed build that makes clips by itself uses the flat titles. The 3D titles appear only when the clip maker runs from a developer folder that holds Blender (the clipRoot setting).
- Battle Royale matches on Krai are skipped for clips (the map is mostly bots). A match is skipped only when the end screen shows both the mode and the map.

### Socials

- Stories no longer carry a reply prompt; only the reel text is shown.

### Fixes

- The command palette shows first the commands whose name holds every word you typed.

## 1.0.0 — 2026-12-02

### Streaming

- Smoother stream: both YouTube outputs now send their real size, 1920x1080 at 60 fps (17 Mbps) and portrait 1080x1920, instead of 2K. Your setup is moved once when the studio starts (Settings > Stream shows the new size). The encoder also does one pass per frame instead of two, which leaves the graphics chip room to spare.
- Looks are now a setting of a scene: right-click a scene > Look puts the look on that scene, and "No look" takes it off. Old look copies can be merged into one scene with "Merge look copies into one scene" in the Scenes panel. The project is backed up first and the list shows everything the merge changes.
- While live, if the stream has late or skipped frames, live clips and face effects pause by themselves and start again once the stream is smooth. Live clips shows "paused while the stream catches up".
- Every stream is measured: every 10 seconds Ujwalam notes late, skipped and dropped frames with the graphics and encoder load and what happened (scene switches, clip saves, sound restarts). After the stream a short report with the worst minutes and a one-line verdict is saved (Settings > Stream > "Stream quality report", on by default).

### Going live

- Go live always works: if Facebook or Instagram fails, the other outputs still go live and you get one plain sentence saying what was skipped. Only when nothing else is switched on is the start refused.
- The studio waits longer for a start (YouTube event plus outputs, up to 2.5 minutes) and shows the real reason. A start that worked is never shown as "Operation canceled".
- The "Go live anyway" question no longer expires while you read it.
- "Use an event on your channel" lists only upcoming or running events, never finished ones.

### Outputs

- Facebook and Instagram are normal outputs: Settings > Stream > Add output lists them next to YouTube, Twitch and Kick. No hidden switches and no restart.
- Facebook: "Connect with Facebook", then pick your Page inside the output. The live video is made at each Go live. If a permission is missing, it says so in plain words.
- Instagram: paste the "Stream URL" and "Stream key" in the output; "Open Instagram Live" opens Instagram's page to get them. Instagram gives a new key for every live. A missing or old key skips Instagram only.
- Your old Facebook and Instagram setup is moved over once, by itself. The old Go live cards and switches are gone.
- Settings > Connections > "Paste key..." now opens its box right under the row, with the cursor in it.
- Game sound: if the capture card drops again and again, the sound watchdog now forgets old restarts once the sound has been steady for a while, so the game is never left silent for the rest of a stream.

### Chat

- Settings > Chat shows one status line for spoken chat, for example "listening on YouTube, Twitch and Kick" or "no chat coming in (Streamer.bot not connected)".
- "Test spoken chat" makes Speaker.bot say one test sentence, even when spoken chat is off.
- The Go live readiness check warns you when Streamer.bot cannot be reached or is not connected, because chat and alerts would not come in.
- The log now says when each chat reader (YouTube, Twitch, Kick) connects or drops, and gives a clear line when Streamer.bot is not reachable.
- Spoken chat needs your Speaker.bot voice name: type it in Settings > Chat ("Speaker.bot voice name"). The readiness check warns while it is empty, because Speaker.bot may stay silent without it.
- Spoken chat, Facebook comments and the new status are not yet proven on a real stream.

### Clips & posting

- Instagram Reels: when a post fails, the log and the job now show Meta's own reason in plain text (no tokens). Only errors that can work next time are tried again, with growing waits. A video Instagram rejects is not tried again, and a problem you can fix (for example sign in again) says "Click Connect Instagram again".
- Instagram: new reels go straight into the Instagram queue again. Since 22 Nov no new reel had been posted: songs from your music folder were treated as "render only", so nothing was packaged. A song whose file name is NCS's own is now credited from that name and posts with its credit (BeatDrop montages included); any other song stays render only. The daily number of posts is never above the number Instagram allows your account (if Instagram cannot be asked, the daily number alone is the limit). A reel whose upload "never finished" gets one fresh upload 24 hours later, then stops. Nothing is posted while you are live. Not yet proven on a real account.
- Instagram: 8 to 10 reels a day, around the clock (no night break), at least 2 hours 24 minutes apart, never twice from the same footage; when too few unused reels are ready, fewer post and the manager says why. Times lean toward hours when big gaming regions are awake. Every posted reel also gets a short story teaser, going live posts an Instagram story and a Facebook Page post once the stream is stable, and ending a stream posts a story. Each kind needs your one click the first time ("Allow automatic stories").
- Scheduling manager and Settings: a Stories and socials block with one-click Allow buttons for stories, going-live stories, Facebook Page posts, reshares and news stories, a switch for each kind, a Safe pages list (kept only on this PC; reshares and news stories are credited "via @page") and YouTube post drafts with an Open YouTube Studio button that copies the text for you. Story text uses the fonts that ship with Ujwalam.
- Slow motion and realism on every reel by default: the best kill plays at half speed for about half a second, and each reel gets a natural look at random (Filmic, Cinematic, Dark cinematic or Gritty war). Settings > Clips has a slow motion switch and speed, and a realism choice (Off, one look, or Random), for each reel type. Reels with burned-in captions get no slow motion.
- Settings > Storage: see how much room each kind of Ujwalam data takes (clip work folders, unfinished render files, uploaded post copies, old app versions, setup leftovers, old logs, caches, AI models), what it is and what is safe to remove. One click frees a kind; anything still waiting to post, kept for labelling or in use stays, and nothing is removed while you are live or recording. "Tidy storage automatically" (on) clears leftover render files, uploaded post copies and old versions by itself. The scheduling manager shows a one-line storage summary.
- No repeated footage: Ujwalam now remembers which seconds of your recordings each video used. New clips, reels, montages and BeatDrop skip moments you already posted as a Short or Reel in the last 30 days, two short videos that share half their footage are not both made, and the long highlights video takes at most 30 % from posted Shorts. On by default; switch "No repeated footage" off among the feature switches on the control page to pick moments as before. Videos posted before this version are not known yet.
- Older videos count too: the first time a clip job runs while you are off air, Ujwalam reads the plans of the clips, reels and montages it made before this version, so footage you used before is also skipped. It takes a few seconds per job and picks up where it stopped.
- Reel stories ask viewers to reply: each "New reel" story now has a short question under it, for example "Would you clutch this?", picked at random without repeats. Replies come to your Instagram messages. (Instagram does not let apps add poll or question stickers.)
- YouTube now gets only your Instagram winners: each day the best one or two Reels (2 to 9 days old) go to YouTube, never a clip that is already on your channel and never one whose footage is already in another YouTube short. Rules file key `youtubeWinnersPerDay` (default 2).
- Instagram is planned up to 30 days ahead (still 8 to 10 Reels a day). When those 30 days are full, a new clip goes out whole as an Instagram story instead, with a reply question on it, and is never posted as a Reel later. This uses the same "Allow automatic stories" click.
- Stories count too: the numbers of those clip stories are read before the story disappears, and a story with clearly more reach than your Reels can go to YouTube as a winner.
- The studio records your YouTube numbers by itself, once an hour while you are off air (with the growth switch on), for every video it ever uploaded. Before, only the Growth window's Refresh button read them, and only for some videos.
- BeatDrop montage: a new reel type that cuts your plays to the beat of the music. Its flashes stay inside the safe limit (at most 3 a second), menu and loadout footage is skipped, and fast cuts get a light whip blur.
- Included from the alpha builds: Make clips again, several YouTube channels, Instagram Reels auto-post, post text made for reach, clip jobs that go easy while you use the PC, captions that cannot freeze a job, Instagram Live setup, six new scene transitions, the Molten Stone theme, realism looks and scenes. See the alpha changelog for details.

### Voice & face

- Character voices on your mic (Templar, Manta Ray, Urban Tracker): pick one from "Character voice" in the mixer. It uses only the processor, adds about 10 ms and no graphics load. Default is Off. The voices are first guesses to tune by ear.
- Facial motion capture moves to the next version (1.1).

### Help

- Searchable help: press F1 or click "?" and type what you are looking for. Each topic explains a feature in plain words, and "Open setting" takes you to its page. Ctrl+K finds help topics too.

### Installing 1.0

- Ujwalam now has a normal version number, 1.0.0. If you have an alpha installed, run Ujwalam-Setup-1.0.0.exe once yourself: the alpha's "Check for updates" does not know the new number yet. Your settings and data stay. From 1.0.0 on, updates show in the studio again.
- Close the alpha before you run it. If the alpha is still open, Setup stops and asks you to close Ujwalam and run Setup again; until then the alpha stays as it was and starts as before.

### Fixes

- Overlay and encoder load that made about 15 % of frames late in the 2026-11-28 stream is reduced (see Streaming).
- Live clips no longer pause for ever: they restart once the stream is smooth.
- Less work for the graphics card while live: logo videos decode on the graphics card and rest while not shown, the Twitch/Kick stream uses a lighter encoder setting, and live clip reading and face effects use less of the graphics card while you stream.
- High performance mode now really saves work: switching it on or off no longer redraws every colour and size in the studio, it removes shadows and glows instead of only hiding them, and it reads background details (feature switches, undo counts) less often. Live, recording and error messages still update every 2 seconds.

### Test streams

- Viewer feedback now comes from the whole chat, not only from replies to the feedback question. After a stream the studio reads all chat, picks out lines about lag, sound, picture quality, layout or things that are broken (and praise), and saves them grouped by topic with a short summary. The end-of-stream notice says how many messages were read and how many hinted at a problem, and tells you if a platform sent no chat at all (is Streamer.bot running?).
