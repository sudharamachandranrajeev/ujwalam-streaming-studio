# Military mission theme build (D495, 2026-12-06)

Research and approved samples: `docs/evidence/2026-12-06-military-mission-theme-research.md`, lab samples A1 to F5
(`<scratch>/military-lab/`, local only). Plan context: `docs/plan/2026-12-06-gameplay-live-fx-plan.md`. Decision: D495.

Status: built and tested headless (unit, server and page-render tests, flash test). Not yet used on a real stream, so
every live item is UNVERIFIED until a test stream with no high-severity feedback.

## What was built, per section

| Section | Effects / parts | Fired by | Switch (Settings > Mission) |
|---|---|---|---|
| A briefing | `mil-briefing`: satellite lock, operation, orders, squad, radio, infil, approved stamp (19 s) | Briefing button (on-air bar), control page Mission panel, Ctrl+Alt+B, first own kill of an unbriefed match | `mission-briefing`, `mission-briefing-first-kill` |
| B debrief | `mil-debrief` (a corner card: stamp, then after-action report from the match's counts; battle royale: exit status), `mil-medal` (MVP after a result, 10+ streak), service record card | D494 `win` / `loss` (one per match end, 20 s), `mvp`, `multikill` tier >= 10 | `mission-debrief`, `mission-record` |
| C timers | mission clock card, `mil-tminus`, `mil-round`, `mil-exfil` | hand (studio API, control page) | `mission-clock` |
| D scenes | six scene templates: command centre (starting), uplink lost (BRB), drone debrief (ending, over the game), ops board (lobby), night ops (over the game), radar | Add scene | (scenes are layers) |
| E HUD frames | helmet-cam frame (hidden while a camera pop moves it), compass tape, tactical feed frame, radio log, `mil-tango` (own kill), `mil-down` (own death), `mil-uav` | D494 `kill` / `death`, UAV reward or hand | `mission-helmet`, `mission-compass`, `mission-feed-frame`, `mission-kill-fx`, `mission-death-fx` |
| F chat | `!enlist` (`mil-enlist`, roster card), `!op 1-3` (`mil-opvote`), `!yes` / `!no` (`mil-predict`), `!intel <tip>` (`mil-intel`) | chat (untrusted, whitelist) | `mission-chat`, `mission-keep-callsigns` (off) |
| Looks | 3 tones, 3 palettes, one of each per stream (seeded pool) | going live | `mission-tone-*`, `mission-palette-*` |

Code: `services/overlay-server/mission.mjs` (state), `services/overlay-server/pages/ujwalam-mission/` (page and
scenes), `data/overlays/mission-theme.json` (boxes, looks, words, timing), guards in `data/effects/guards.json`,
`app/studio/qml/SettingsMission.qml`, Briefing button (`OnAirBar.qml`), Ctrl+Alt+B (`Main.qml`), control page panel
(`ui/index.html`, `ui/js/app.js`), host call `effect.fire` (`services/studio-ui/server.mjs`, enum of the hand
effects, refused while `mission` is off), scene template `page` slot (`data/schemas/scene-template.schema.json`,
`services/scene-builder/`), registry functions `mission-*`, 31 presets, pools `mission-tone`, `mission-palette`.

## Placement (H and V)

Boxes are fractions of the canvas, measured against the default scene presets (`scene-default-h`, `scene-default-v`)
and the CODM HUD zones (`data/games/codm/hud-zones.json`, MP default layout, unverified). Zones in game-frame
fractions: score-timer x .26-.60 y 0-.26; minimap x .76-.92 y 0-.20; right controls x .79-.92 y .20-.97; left fire
x .09-.33 y .38-.85; bottom centre x .33-.67 y .83-1.

| Canvas | Part | Box [x, y, w, h] | Why it is clear |
|---|---|---|---|
| H | corner (briefing, votes, cards) | 0.251, 0.047, 0.134, 0.318 | game x .01-.19, y .02-.37: left of the score and timer, above the left fire button and weapon slots (y .38). The left column outside the game holds chat, wordmark, test-broadcast box and camera, so it is not free. |
| H | compass | 0.712, 0.034, 0.09, 0.034 | game x .63-.75, top 4 %: between the score/timer and the minimap |
| H | centre (tango, T-minus) | 0.318, 0.373, 0.591, 0.308 | the middle of the picture below the corner (guards region only) |
| V | corner | 0.02, 0.078, 0.385, 0.155 | left of the camera, under the subscribe line (ends y .071), above the game band (starts y .239) |
| V | corner while the test-broadcast box shows | 0.655, 0.266, 0.232, 0.07 | game x .60-.74, y .06-.20: between score and minimap, left of the right buttons |
| V | compass | 0.655, 0.242, 0.24, 0.02 | the same gap, top of the game band; hidden while the corner uses the alternative box |

A test (`tests/mission-theme.test.mjs`, "boxes clear of the CODM HUD zones") checks that no corner, compass or
alternative box overlaps any HUD zone on either canvas. Schematic frames (game layer, camera, HUD zones in red,
the mission page on top): `docs/evidence/2026-12-06-military-theme/`. The check on a real CODM frame was done
locally on one frame (`docs/evidence/private/`, not committed: it shows real names).

## Guards

- No Mission page, no claims (review fix): mission effects are fired only while the Mission effects page draws. The
  page reads `/_ujwalam/mission.json?fx=1` every second; the overlay server counts it as drawing for 5 s after a
  read (`MISSION_PAGE_MS`). Scene pages read without `fx=1` and do not count. Without a page the counts, the report
  and chat state still run, but no `mil-*` effect reaches the guards, so the theme takes no region and no budget
  from other effects, even with every switch on.
- Regions `mission-corner`, `mission-centre`, `mission-game` follow the theme boxes per canvas (set by the overlay
  server from `mission-theme.json`).
- Corner effects share priority 60 (none cuts another; a second one is dropped or queued). The debrief is a corner
  card too (review fix: stamp, then the report, inside the corner box; it held the whole game picture before). At 65
  and interruptible it cuts a running corner card, and gg (70) or the big-moment takeover (90) cut it. A cut effect
  fades out in 340 ms (`ctx.cut`, under the 400 ms exit rule): the guards call `onPreempt`, the mission marks
  `fx[name].stopAtMs`, the page fades that effect. So nothing stacks and the debrief is never lost to the 3 s queue.
- A queued mission effect (medal, enlist, intel, debrief) is drawn when the guards release it (`mission.delivered`);
  one the guards drop (queue expired or full, budget, brake) is forgotten (`mission.dropped`, review fix).
- `mil-down` and `mil-uav` are `heavy`: the D494 brake refuses them at level 2. The page also lightens its loops at 2.
  `mil-down` is at 38, below every live game effect that can meet the game picture (edge arcs 40, emote fountain 45,
  voice word 50), which cut it; `mil-uav` (35) and `mil-tango` (30) are below them too.
- Tango and T-minus sit in `mission-centre`, so a kill during a vote or the briefing still shows tango down.
- Known overlap: the H corner box meets the D493 `lfx-center`, `lfx-fountain` and `edge` regions (they are wide). While
  a corner card runs, a voice word (50), emote fountain (45) or edge arcs (40) is queued or refused; gg (70) and the
  takeover (90) cut the card. The instant replay (`lfx-pip`) never meets the corner.

## Chat safety (security review 2026-12-06)

Only `!enlist`, `!op 1|2|3`, `!yes`, `!no`, `!intel <tip>` are read; the whole message must match. Text is folded
first: NFKD (fullwidth and styled letters become plain, accents split off), invisible format characters and combining
marks removed (zero-width space, joiners, U+034F, accents), then NFKC. A tip or a name is refused when anything in it
reads as a web address, on the text as typed and again after cleaning: a scheme or www; a word, a dot and 2+ letters
in any script, with spaces around the dot or inside the ending ("evil.ru", "bit . ly", "evil. c om"); the
ideographic, halfwidth, middle, bullet and katakana dots; spelled dots ("dot com", "dotcom", "d0t", "dawt", "(dot)",
"[.]"). A refused name shows as a generic word. Shown tips keep only letters, digits, space and `, ! ? ' -` (80 at
most); names only letters, digits, space, `_ -` (24 at most, no dot). Accepted cost: a tip with a sentence break
("push left. I go") is refused. One vote per viewer, intel once a minute per viewer. The page uses `textContent` only
(no innerHTML). Tests: "chat is untrusted".

## Restart while live

A restart of the overlay process while live (the host passes `liveSince`) keeps the session: the first "live" state
after the restart no longer starts a new one, so the roster and the after-action report survive (review fix).

## Tests run

Date 2026-12-06, after the merge of the D493/D494 branch.

- `node --test tests/mission-theme.test.mjs`: 20 pass, 0 fail (chat safety incl. the link bypass cases, AAR,
  first-kill briefing, medals, prediction, vote, queue and preempt, callsign reset/keep, placement, server path,
  guards/fx-test/registry coverage, host `effect.fire` enum).
- `node --test tests/effect-guards.test.mjs tests/mission-theme.test.mjs tests/fx-test.test.mjs tests/data-reload.test.mjs`:
  89 pass, 0 fail.
- `node --test tests/live-fx.test.mjs`: 22 pass (the merged D493 side still passes).
- `node --test --test-name-pattern "Settings" tests/studio-qml-settings.test.mjs` after `npm run build:studio`:
  5 pass, including "Settings > Mission (D495)" (19 switches on the page, search "briefing" finds Mission).
- The fx-test check needed six `lfx-*` page entries in `data/effects/fx-test.json` (missing on the merged branch);
  added with the D493 flash tool as their source.

After the review fixes (2026-12-06):

- `tests/mission-theme.test.mjs`: 25 pass, 0 fail. New: no Mission page means no `mil-*` guard claims (a scene
  read without `fx=1` and a 6 s old heartbeat do not count); a corner debrief leaves `lfx-replay` free and is cut by
  gg after it; a queued effect the guards drop is forgotten (server path, after the 3 s queue time); a restart while
  live keeps the roster; the new link bypass cases (combining marks incl. U+034F, split `c om` endings, middle dot,
  bullet and katakana dots, `dotcom`, `dawt`, `(dawt)`) for tips and names.
- 21 test files (mission, guards, fx-test, data reload, live-fx, overlay server, campop, D494 brake, elements,
  settings, flash detect, scene builder and templates, voice callout, stingers and others), run 3 times with
  `UJWALAM_HEADLESS=1 node --test --test-concurrency=2`: 371 pass, 0 fail each time. `npm run lint`: 0 findings.
- Cut fade on the page (headless Chrome, scratch script): a cut card fades and is cleared, and the next fire shows
  again.

Flash test, `node tools/mission-flash-test.mjs --workers 3 --save` (headless, manual clock, 30 fps, all 9 looks:
cinematic, realistic and arcade x olive, NVG and blue; review fix, the first run measured arcade + olive only and its
text said 60 fps by mistake): 342 runs (13 effects and 6 scenes, H and V, per look), worst 0.5 flashes/s
(`mil-enlist`, V in all 9 looks and H in realistic/NVG, general), 0 red flashes, 0 over the 3/s limit. The earlier
control run (`--control`) failed at 5.5 flashes/s as it should, so the analyser sees flashes. Results saved to
`data/effects/flash-measurements.json` (method `frames`, the worst look per effect and canvas); all 13 `mil-*` guard
entries carry `status.flashes: verified` with the worst look named in `flashesSource`.

## Files

Created: `services/overlay-server/mission.mjs`, `services/overlay-server/pages/ujwalam-mission/*`,
`data/overlays/mission-theme.json`, `data/scene-templates/mission-*.json` (6), `registry/functions/mission-*.json`
(7), `registry/presets/mission-*.json` (31), `registry/pools/mission-{tone,palette}.json`,
`app/studio/qml/SettingsMission.qml`, `tests/mission-theme.test.mjs`, `tools/mission-flash-test.mjs`, this file,
`docs/evidence/2026-12-06-military-theme/` (schematic frames).
Changed: `services/overlay-server/{index,static}.mjs`, `services/flags/index.mjs`,
`data/flags.json`, `data/effects/{guards,fx-test,flash-measurements}.json`, `data/schemas/{scene-template,reference-read}.schema.json`,
`services/scene-builder/{build,scenarios}.mjs`, `services/studio-ui/server.mjs`, `ui/index.html`, `ui/js/app.js`,
`app/studio/qml/{Main,OnAirBar,SettingsDialog,Store}.qml`, `app/studio/CMakeLists.txt`, `registry/tags.json`,
`tests/{effect-guards,feature-settings,scene-scenarios,studio-ui-scene-templates}.test.mjs`,
`docs/plan/2026-10-29-v1-decisions.md`, `data/release/CHANGELOG-1.0.md`.

## UNVERIFIED

- A real stream: none yet. Every guard timing, region and priority is a proposal.
- Placement on real CODM frames beyond the one checked locally; other control layouts, battle royale HUD.
- Thermal and night-vision looks are tinted washes over the game, not a recolour of the game layer.
- The V mission scene pages keep their text inside the V safe box; checked on schematic frames only.
- The Settings > Mission page, the Briefing button and Ctrl+Alt+B: the studio builds (quick CI), not opened on screen.
- Host `effect.fire` for `mil-*` names end to end through the host (tested through the overlay server only).
- The page uses the mission's own palette tokens (`theme.css`), ported from the lab, not the brand tokens.
- First-kill briefing, debrief and medals depend on D494 detectors, which are all unverified.
- "A Mission page draws" means the effects page read `mission.json` in the last 5 s. A Mission layer in a scene that
  is not on air still reads it while its browser source runs, so it counts as drawing (not checked in the host).
