# Elements pack 2: drop folder auto import, keying, element uses (D517 follow-up, D521)

Branch `elements-pack-2` (from `codex/reel-mix-long-video` 4e74e29c). The user's files stay local. No file name,
picture or face from the pack is in this repo. The scratch outputs (sheets, mocks, library) are in the agent scratch
folder only.

## Done

- **Drop folder pickup** (`services/looks/elements.mjs` `dropSignature`, `createDropWatch`; wired in
  `services/studio-ui/looks-routes.mjs`). Every 60 s the folder is fingerprinted (name, size and time of the
  importable kinds; links, junctions and dot folders skipped). On a change, the same one-job, off-air scan as the
  Import new files click runs. A refused scan (on air) or a stopped one is tried again on the next tick.
- **Keying** (`services/clip/elements_import.py`). Measured on 34 green clips (a frame at 45 % of each): the screen
  green is about (15-60, 180-237, 25-52), not 0x00FF00. The table shows screen left visible and holes in the graphic:

  | key | similarity/blend | screen left visible | holes in the graphic |
  |---|---|---|---|
  | 0x00FF00 (old) | 0.16/0.08 | 17-100 % (shows as grey after despill) | 0 % |
  | median border green | 0.16/0.03 | 0-5.6 % | 0-2.6 % |
  | median border green | **0.17/0.03 (picked)** | about 0-2.3 % | about 0-3 % |
  | median border green | 0.18/0.03 | 0-2.3 % | 0-9.6 % |

  The 0.17 row is between two measured rows (0.16 and 0.18); it was not measured on its own. Old imports (key 1) are
  keyed again once. Green detection also checks frames at 25 % and 50 %, with a 0.4 border share for videos. Two
  clips started on a full-frame flash or burst and were not keyed before this fix.
- **Flash rate on import**: WCAG-style opposing 10 % luminance swings over mid grey, worst second, 20 fps. The
  result is in the library as `flashPerSec`; a clip with no measurement or above 3/s is never admitted (`admit`). Pack
  result: 54 clips at 0/s, 1 at 2/s.
- **Element uses** (`data/look-settings/element-uses.json`, `services/looks/element-uses.mjs`): a suggested use from
  the file name. Only the mode title is full screen. Every other pop is placed in a box of the game picture that does
  not cover any HUD zone (`data/games/codm/hud-zones.json`). Boxes are mapped onto H and V with
  `data/overlays/mission-theme.json`, and the V game crop is respected. Events are existing live events, alert box
  kinds, or the manual mode-title button only (validated). Face reactions: private, never full screen, one at a
  time, 45 s cooldown. D521 chat bursts: words matched only, distinct viewers, the same viewer blocked for 5 min,
  default 1 viewer (setting 1-5).
- **Real run**: 55 files imported into a scratch library, 0 failed. Every keyed clip was rendered as a 6-frame sheet
  and as a mock H and V placement (agent scratch, not committed).

## Tests

- `node --test tests/elements-pack-2.test.mjs`: 11 pass. Covers the fingerprint, the watch (one job, retry, busy),
  the routes on and off air, flash pass-through, uses validation (made-up event, full-screen pop, HUD overlap, size,
  flash limit, maxMs), placement on H and V, file-name to use, mode title pick, face rules, cooldown, chat burst and
  the death rule.
- `tests/py/test_elements_import.py`: 12 pass. Covers the key colour, the flash count, re-keying old imports and the
  flash rate in the library.
- `tests/looks-routes.test.mjs`, `tests/assistant.test.mjs`: 33 pass. The commit hook quick CI passed 9/9.
- `tests/package-alpha.test.mjs`: assert added for the new data and service files (both folders are already globbed
  by the package). Not run in this session.

## Not done (UNVERIFIED / next)

- Playback: an overlay page that plays an admitted clip in its box through the guarded publish path (budget, claimed
  region, flash) on the existing events. Not built yet.
- The Looks page items (tick and untick per element, a switch per chat trigger, the burst-size setting) and their
  QML test. Not built yet.
- Mode title: there is no match-start or mode event. A manual button (studio and control page) is still to come. A
  detector event (S1 `mode_label` read at match start) needs the user's approval.
- The death rule values (streak 3, 2 deaths in 60 s) are agent values to confirm.
- Despill shifts cyan towards blue on one burst clip. Not yet judged by the user.

## Playback, Looks switches and Mode title (2026-12-12)

Built (code only; no QML, host, studio, GPU or ffmpeg run yet, by the coordinator's hold):

- `services/overlay-server/element-pops.mjs`: picks one ticked clip per existing event (game events, alert kinds
  follow/sub/gift/raid/member/donation, D521 chat bursts, the Mode title button) and asks the shared guards
  (`bridge.publishEffect`, new effects `el-*`, regions `el-pop-right`, `el-pop-corner`, `el-pop-band`, `el-face`).
  Face reactions: own flag, 45 s cooldown, death only after a streak or quick deaths (numbers from Looks).
- Page `services/overlay-server/pages/ujwalam-element-pops/` (plain script, safe DOM, video element, entrance 280 ms,
  exit 240 ms). Clips served only by token (`/_ujwalam/element-pop/<token>`, .webm inside the library folder).
- Looks: `/ui/api/look-settings/uses` (GET; POST switch, burst 1-5, death rule) and the card in SettingsLooks.qml.
- Mode title: OnAirBar menu (Store.fireModeTitle) and the control page panel; host `effect.fire el-mode-title` with
  `meta.mode`, flag `element-pops`. No mode detection.
- Flags `element-pops`, `element-face-reactions` ON by default (D521).

Node unit tests (2026-12-12): `node --test tests/element-pops.test.mjs` 12 pass; together with elements-pack-2,
effect-guards, mission-theme, overlay-server, studio-ui-server, flags and the rest of the touched suites: 404+ pass,
0 fail. `node tools/lint.mjs`: 0 findings. Package file set test: pass.

Still to run when cleared: QML tests (Looks card, Mode title menu), host and studio build, the page in the host
(fx-test flash measure on H and V), a real stream.

## QML and host checks (2026-12-12, after the hold was lifted)

- Merged codex/reel-mix-long-video (da9b8bd8): one conflict (the D519 flag wording), taken from that branch.
- `node tools/live-check.mjs`: "live-check: off air" (no studio open) before each run; `npm run build:studio` built.
- QML (headless probe): `node --test tests/studio-qml-settings.test.mjs tests/studio-qml-shell.test.mjs` 53 pass, 0 fail,
  including two new tests: the Looks "What they play on" card (each clip with its use and switch, chat triggers, burst
  box, death rule boxes; a switch and the burst save at once to settings.json) and the top bar Mode title menu (a pick
  sends host `effect.fire {name: "el-mode-title", meta: {mode: "control"}}`).
- Host page flash check, `node tools/fx-test.mjs --effect <e> --host --canvas <c> --query canvas=<c> --seed-library
  <local imported library> --write` (the user's 55 imported clips in a scratch copy; none committed):
  - el-mode-title H: PASS 1.5 flashes/s (240 frames, 30 fps), drawn peak 75 % (full screen as designed)
  - el-mode-title V: PASS 1.5 flashes/s (240 frames), drawn peak 24 %
  - el-ko-pop H: PASS 0 flashes/s (180 frames), drawn peak 1.4 % (a small box)
  - el-ko-pop V: PASS 0 flashes/s (180 frames), drawn peak 1.8 %
  Stored in data/effects/flash-measurements.json. One clip each (the director's fixed seed); other clips are only
  gated by their import-time flash rate (UNVERIFIED on the page).
- fx-test gained `--seed-library` (copies a local library into the host's own data folder and points the overlay child
  at it with --overlay-data-dir); every el-* effect has a page entry in data/effects/fx-test.json.
