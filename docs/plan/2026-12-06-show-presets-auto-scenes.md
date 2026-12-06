# Show presets with automatic scenes (proposed 2026-12-06)

Status: PROPOSED, waiting for the user's approval. Decision number when approved: next free D number.

## What the user asked (2026-12-06)

Automatic scene switching for four moments: lobby <-> gameplay, Starting soon at go-live, BRB when away, and Ending at
stream end. Then: "this should be a preset based implementation. when one of these preset is selected the whole system
needs to be applied streamwide for scenes, layers, effects and scene switch and layer activation and toggle should be
according to gameplay".

## The two ways to know which scene is which (the question the user asked to have explained)

Auto-switching must know which scene plays which role: Starting soon, Lobby, Gameplay, BRB, Ending.

1. **Pick in Settings.** Settings shows one dropdown per role. Each dropdown lists the project's scenes. Scenes made
   from a scenario or mission template already know their role (the template says "starting", "brb" and so on), so
   their dropdowns start filled in; the user changes any of them. Exact and predictable; it needs one look at Settings.
2. **Guess from names.** Ujwalam reads scene names ("BRB", "Be right back", "Lobby", "Ending", "Starting") and the
   template type, and picks the role itself. Nothing to fill in, but a scene named "Main" or "Neon" has no clear role,
   so guesses can be wrong, and a renamed scene changes behaviour without the user seeing it.

With presets (below) the question mostly goes away: a preset makes its own scenes, and each one is tagged with its role
when it is made. Option 1 stays only for the user's own scenes: a role dropdown per scene, prefilled by option 2's guess.
So the plan uses both: the preset tags its own scenes, the guess prefills, and Settings is where the user can correct it.

## Show preset: one choice, applied to the whole stream

A show preset is one data file (`data/show-presets/<id>.json`, presets are data, not code). It holds:

- **Scenes by role**: which template makes each role's scene on H and V (for example Military mission: Command centre
  = starting, Ops board = lobby, the gameplay scene with the Mission HUD = gameplay, Uplink lost = BRB, Drone debrief =
  ending).
- **Layers per game state**: for each layer, the states it shows in (for example: chat list and goal bar in lobby only;
  kill-feed frame, SITREP and Live FX in a match only; social ticker always; the camera pops follow their own rules).
- **Effects**: which effect sets are on (Live FX look, camera pop looks, mission tone and colours, transitions between
  roles).
- **Switch rules**: which game moment moves to which role, with wait times (below).

Choosing a preset (Settings > Show, one click, off air) first shows a plan in plain words (a dry run, nothing written):
the scenes it adds, the layers it adds to them, the switches it turns on. "Apply" then adds the preset's scenes next to
the user's own. Existing scenes, layers, devices and settings are never changed (AGENTS.md: a package import never
modifies existing scenes). Switching presets later adds or re-uses that preset's own scenes; the user's scenes stay.
While live, a preset can be switched only between presets already applied (no new scenes while live).

Proposed first presets: **Military mission** (the D495 theme scenes), **Default** (the scenario scenes: starting soon,
lobby, gameplay, BRB, ending), later Esports / Neon / Fire to match the Live FX looks.

## Game state, read from the game

A small state machine in the event core: off air -> starting -> lobby -> match -> post-match -> lobby ...; BRB and
ending can come from any state.

| Move | Signal | Status |
|---|---|---|
| go live -> starting | the stream starts (live state) | exists |
| starting -> lobby | the game shows a lobby or menu screen | detector UNVERIFIED (the clipper's menu/loadout skip, D476) |
| lobby -> match | a match starts: first HUD/kill-feed detections, or the loading screen ends | NEW detector, needs footage |
| match -> post-match | win, loss or MVP seen (D494 events) | exists, detectors unverified |
| post-match -> lobby | after the result, the lobby screen | as starting -> lobby |
| any -> BRB | no mic for N minutes AND the game picture barely changes | mic level exists; frame change new |
| BRB -> back | mic or picture changes again: back to the last scene | as above |
| any -> ending | the user clicks End stream: Ending scene for about 20 s, then the stream ends | new, one click as today |

Safety rules (data values, proposed):
- **Hold times**: a state must hold a few seconds before a switch (no flapping on one misread frame).
- **Never mid-moment**: no switch during a kill chain being tracked, a camera takeover or a SITREP card.
- **The user wins**: a manual scene click pauses auto-switching for 5 minutes (setting); a "Pause auto scenes" button on
  the top bar and the control page; every switch and pause goes in the log with its reason.
- **Stream brake**: no switching to heavier scenes while the brake holds.
- Each of the four auto moves has its own switch in Settings, on by default (the user's "requested features on" rule).

## Phases

- **S1 state machine + logs (shadow)**: the event core works out the state and logs what it WOULD switch and why, with
  times; no switching. One real stream gives the evidence (AGENTS.md: every detector value needs evidence).
- **S2 live switching**: Settings > Show (roles, four switches, hold times, pause), top-bar pause, control page.
- **S3 show presets**: the preset file format, the dry-run plan, Apply, layer activation per state, effect sets;
  presets Military mission and Default.
- **S4** more presets; the lobby and match-start detectors tuned on the user's footage.

Training data needed at S1 start (ask the user): two or three recorded sessions with several lobby -> match -> result
cycles, full screen from the capture card (the clip corpus is vertical cutouts only).

## Open questions for the user

1. Approve the plan and the phase order?
2. S1 in shadow mode for one stream first (recommended, the lobby and match-start detectors are unverified), or switch
   live from the first stream?
