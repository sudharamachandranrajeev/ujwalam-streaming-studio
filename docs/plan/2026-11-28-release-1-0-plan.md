# Ujwalam 1.0 — plan (2026-11-28)

User, 2026-11-28 (during the stream): finish all pending work phase by phase, check and test every phase, and ship
it as one release, **version 1.0**. No in-between builds unless the user asks. Setup screens in plain words, no
technical set-up steps. Steps are only given to the user after they were clicked through (or marked UNVERIFIED).

Order follows the priority rule: live-stream breakage first, then the user's bug reports, then annoyances, then
features. Each phase ends with its tests, evidence in `docs/evidence/`, a commit and (about hourly) the full checks.
Live-path phases (1, 2, 3, 5) are built on the strongest model and get an independent second review.

## Phase 1 — Smooth stream (live-stream breakage)

Stream of 2026-11-28 (56 min): about 15 % of frames late on every output, 25–33 % skipped for encoding lag;
only 0.1 % lost to the network. 85 overlay browser processes (3.9 GB) for 26 overlay pages.

- Find and remove the cause (investigation running): leftover overlay browsers, encoder load, GPU work while live.
- Done when: a one-hour loopback test with the real scene shows under 1 % late frames, and the next real stream
  confirms it.

## Phase 2 — Go live always works

- Facebook or Instagram failing never blocks the stream: the main outputs go live, the extra one is skipped with
  a plain message.
- The studio waits long enough for a start (YouTube events plus outputs) and shows the real reason, never
  "Operation canceled" for a start that worked.
- The confirm step does not expire while the user reads it.
- "Use an event on your channel" lists only upcoming or running events, never finished ones.

## Phase 3 — Facebook and Instagram as normal outputs

- Settings > Stream > Add output lists Facebook and Instagram next to YouTube, Twitch and Kick. No hidden switches,
  no restart.
- Facebook: Connect with Facebook and a Page picker inside the output; the live video is made at each Go live.
  Clear words when the sign-in lacks a permission ("Connect again and allow …").
- Instagram: two boxes in the output, **Stream URL** and **Stream key**, with "Open Instagram Live" to get them.
  A missing or old key means Instagram is skipped with a plain message; the main stream still goes live.
- The old Go live Facebook/Instagram cards and the old flags go away.
- "Paste key..." in Settings > Connections opens its box right under the row, with the cursor in it.
- A headless test clicks through Add output > Instagram > paste > OK, with screenshots (no key in them).
- Status 2026-11-29: merged (c6c164e1); `tests/studio-qml-r1-phase3.test.mjs` and the related QML/host suites pass
  81/81 headless. OPEN: the step screenshots (`UJWALAM_QML_SHOTS`) capture only the Settings window, not the Edit
  output window (its own window), so the new editor is not yet seen on screen. Fix the capture to grab the topmost
  studio window, re-run after Phase 1's measurements, look at every step, then give the user steps.

## Phase 4 — Game sound and capture card

- The game-sound watchdog's restart count resets after the sound has been steady for a while, so repeated capture
  card drops never leave the game silent for the rest of a stream.

- 2026-11-29 (alpha.55, studio start 12:08): game sound not heard in the headphones for a while, then fine. Host
  log 12:08:41–12:08:57: 9 × "Source ujw:lyr-67f71019(-copy-N) / lyr-34705fb3(-copy-N) audio is lagging ... at max
  audio buffering. Restarting source audio." These are the looping "Wordmark" media layer (H and V) and its look
  copies: 10 video decoders that also feed the audio mix. At start they push libobs audio buffering to its maximum,
  which delays all audio, the game cue included, until the sources restart. Fix for 1.0: a media layer with no
  wanted sound must not join the audio mix (no audio track decode / not added to audio); one Wordmark per canvas
  after the look merge; check that the cue never waits on media layers. Verify on the next studio start.

## Phase 5 — Spoken chat proven

- Check the 2026-11-28 stream: was chat read out, did viewers hear it? Fix what failed.
- Evidence from a real stream before it counts as done.
- 2026-11-29 stream (alpha.55): the user heard chat read aloud. Speaker.bot's own log shows every message spoken
  once, with the user's Streamer.bot voice alias and the "<name> said <text>" wording, so it was the user's existing
  Streamer.bot action, not Ujwalam. Ujwalam's link was connected (12:08) but no line from it was spoken (it sends no
  voice alias and no "said"). Two causes to check: Speaker.bot 0.1.5 may ignore a Speak request without a voice, or
  the alpha.55 reader passed nothing. Risk for 1.0: once Ujwalam's spoken chat works, every message is read twice
  (Streamer.bot plus Ujwalam). Fix: one reader only, the user's choice; the readiness check warns when both are on.
- User's choice (2026-11-29): **Ujwalam reads chat** (filter, Mute, Skip, Facebook comments). The user turns off the
  Streamer.bot TTS action themselves (Ujwalam stays read-only towards Streamer.bot). For 1.0: find why Speaker.bot
  0.1.5 spoke nothing from Ujwalam (test with and without a voice alias, offer the user's existing alias in
  Settings > Chat), and warn in readiness when Speaker.bot is also getting speech from another client.

## Phase 6 — Posting

- Instagram Reel posts failing with `graph-error`: log Meta's own reason (no tokens), retry only what can work.

## Phase 6b — BeatDrop montage finishes (user, 2026-11-29: "complete the beatdrop video edit")

- 2026-11-28 run: `beatdrop B1: FAILED: flash limit: the rendered montage measures 4 flashes/s (limit 3)`. The edit
  must plan its flashes inside the 3/s budget before rendering (AGENTS.md flash safety), so a montage is never thrown
  away after a full render. Also: no song title / credit for made-here music beds handled in plain words; low title
  tracking confidence falls back cleanly.
- 2026-11-27 run: `moments: stopped: took longer than 2123 s` — find why and fix.
- Done when: the 2026-11-28 session's BeatDrop renders, measures ≤ 3 flashes/s, and is saved to the clips folder.

## Phase 6c — Facial mocap and character voices (user, 2026-11-29)

User's answers (2026-11-29):
- Voice: a **character-style voice effect** per CODM character, made from the user's own mic on this PC (pitch,
  formant, mask/armour/radio colouring), not a copy of the game's voice actors. Examples: Templar deep and armoured
  with a metal ring, Manta Ray through a dive mask, Urban Tracker a gritty radio voice. Processor only, under 30 ms,
  no extra GPU load live. Tunable in the app. Characters and their voice settings are data (`data/games/codm/`),
  never hardcoded.
- Character: **auto from the game screen + manual override** (picker and hotkey). Learning the screens needs a few
  local screenshots per character (ask at the start of the phase: which screens, how many).
- Facial mocap: **tf2onnx install approved** (project-local Python only) for the 52 face expressions.
- Avatar: **from the user's photo** (as decided 2026-11-21, D407); only the voice changes per character.
- Follows `docs/plan/2026-11-21-ujwalam-facial-mocap-addendum.md` F-M0..F-M5 (offline body mocap included).
- Live budget: the tracker and voice must not bring back the stutter fixed in Phase 1 (measured on a loopback test).

## Phase 6d — Reels: slow motion and realism on by default, searchable help (user, 2026-11-29)

- Every reel type (match reel, impact play, live clip, montage, BeatDrop, Top-N countdown, long highlights) gets
  slow motion and a realism look by default; both are switchable per type in Settings > Clips.
- User's answers: slow motion on the first (best) kill only, half speed for about half a second, then catch up
  (BeatDrop keeps its own rhythm and obeys the switch); realism Random from the natural looks only (Filmic,
  Cinematic, Dark cinematic, Gritty war); the strong looks can be ticked in Settings.
- Searchable help: a search box in the "?" panel and on F1, topics as data (`data/help/topics.json`), help topics
  in Ctrl+K too.
- Done when: tests pass, and after the stream one rendered reel per type is checked by eye (slow moment on the kill,
  look applied once, ≤ 3 flashes/s).

## Phase 6e — Staged processing speed (user, 2026-11-29: option B of `2026-11-29-staged-processing-speed.md`, D462)

- Settings > Clips "Processing speed": the user picks how hard post-stream clip work may use the PC (stages as data in
  `data/clip/speed-stages.json`: Paused, Very quiet … Very fast; Full only while away), with the cost line and a time
  estimate from this PC's own history next to each stage, and a separate speed for while a game is full screen.
- Windows job-object CPU hard cap plus Efficiency mode replace the suspend/resume duty cycle; live and battery still hold.
- Bottleneck warnings before a job (memory, graphics memory, disk, encoder busy), reserved room (2 cores, 3 GB) with
  automatic step-down, memory watch (steady growth flagged) and a per-job memory limit with one retry a stage slower.
- Done when: unit tests pass (stage data, estimates, bottlenecks, room watcher, leak slope, real job-object cap and
  memory limit), and one real post-stream job runs at Balanced while the user plays, with the game smooth and the
  estimate within reason.

## Phase 6f — Element library (user, 2026-11-29)

Design: `docs/plan/2026-11-29-element-library.md`; decisions D463. Meld-style on-stream elements with many style presets,
drawn by one shared page per canvas (two browser layers in total). Flag `elements`, on by default.

- E0 schemas + registry entries; E1 shared renderer, counter row, social bar, text label (this branch, feat/r1-elements).
- E2 presets for the user's five examples + image import; E3 scheduler, rotation, budget regions; E4 studio Elements
  panel; E5 rest of the catalogue; E6 move the legacy social ticker onto the shared page and count browser processes.

## Phase 6g — Instagram feed and pacing (user, 2026-11-30)

New reels go straight into the Instagram queue (no longer only through the held YouTube queue), a random 3–6
Instagram posts a day under the account's live publishing limit, BeatDrop included, one fresh try for stuck uploads.

## Phase 6h — No repeated footage across videos (user, 2026-11-30: moved into 1.0)

Design: `docs/plan/2026-11-30-footage-dedup-research.md` (phase C0 of `2026-11-30-creator-studio.md`).
- D1 used-footage ledger: every render records the source seconds it used; posted state from the post store.
- D2 one allocator for all output types (Shorts, match reels, montages, BeatDrop, long video) with an overlap
  penalty and hard limits (one short-form use per source second per platform per 30 days; long video at most
  30 % from posted Shorts; two outputs sharing half their footage are blocked).
- D3 one-off backfill of reels posted before the ledger (audio match first, picture embeddings where music covers
  the game audio), off air only.
- Done when: tests, plus one real week of posts with no blocked-limit breach.

## Phase 6i — Socials push (user, 2026-12-02, D475)

Report: `docs/evidence/2026-12-02-youtube-shorts-views-report.md`.
- S1 YouTube winners only: Reels and stories never on the channel, 1-2 a day, single moments first; new clips go to
  Instagram first.
- S2 the studio records YouTube numbers again (store empty today; find why).
- S3 Instagram stays 8-10 a day, schedule filled up to 30 days ahead; clips beyond 30 days go out as stories.
- S4 story numbers read before expiry; high-reach stories count as YouTube winners.
- S5 story interactions: drawn-on prompt; stickers only if the API offers them (UNVERIFIED).
- S6 TikTok plan document (no build in 1.0).
- Phase 6c (facial mocap) moves to 1.1 (user, 2026-12-02).

## Phase 7 — Release 1.0

- Version 1.0.0 in the release files, changelog in plain words, README updated (install first).
- Found 2026-12-02: every version check accepts only `X.Y.Z-alpha.N` (`app/setup/src/setup.cpp` parseVer/cmpVer,
  `tools/package/Install-Ujwalam.ps1` lines 156/342/421/757, `services/studio-ui/setup-update.mjs` ZIP_RE/EXE_RE,
  `services/studio-ui/storage.mjs` VERSION_RE, `tools/package/build-alpha.mjs` version = base-channel.n, shortcut names
  "(alpha)"). 1.0 needs a stable version form ("1.0.0", ordered after every 0.x alpha) in all of them, with tests;
  installer work, so strongest model + independent review. An installed alpha.56 does not see "Ujwalam-Setup-1.0.0.exe"
  in its in-app update (old EXE_RE): the user runs the 1.0.0 Setup.exe once by hand (no in-between alpha, user's rule).
- Full checks, Setup.exe, the user pushes and installs.
- A real test stream (only after the user's "start stream test").

Still blocking 1.0 (updated 2026-12-02):
- Phase 1: one-hour loopback test PASSED 2026-12-01 with the real scene and devices (0.01 % late frames,
  docs/evidence/2026-12-01-render-lag-fixes.md); the user merged the look copies in the real project on 2026-12-02
  (1 scene, 29 layers, as tested); still to do: a real stream to confirm.
- Phase 3: done 2026-12-01 (headless capture of every window incl. Edit output; steps can go to the user).
- Phase 5: spoken chat and the Streamer.bot connection unproven on a real stream.
- Phase 6b: flash limit and moments decode fixed 2026-11-29 (docs/evidence/2026-11-29-r1-phase6b-beatdrop.md);
  one render per reel type for D459 still to be judged by eye (user).
- SM15 kill snaps (2026-12-02, D474) and the story render encoder fix: real Instagram story post and a real stream
  UNVERIFIED; first post needs the user's "Allow kill snaps" click.
- Phase 6c: moved to 1.1 (user, 2026-12-02, D475).
- Phase 6i: socials push S1-S6.
- Release files: version 1.0.0, full checks, Setup.exe, user push and install, "start stream test".
- README: Releases link and SmartScreen wording to confirm.

Items found during the work are added here, in priority order.
