# Release 1.0 phase 3: Facebook and Instagram as normal outputs (D453)

Date: 2026-11-28/29. Branch: agent worktree. Plan: `docs/plan/2026-11-28-release-1-0-plan.md`, phase 3.
Status: Node tests PASS; studio compiles; QML tests written, NOT RUN (the user's studio was open: no QML studio runs).

## What changed

- Settings > Stream > Add output lists Facebook (landscape, shares the Twitch/Kick rung) and Instagram (portrait).
  One of each; no bitrate of their own. Added, removed or switched like other outputs: applied at once while idle (D387),
  no flag, no restart.
- Edit output, Facebook: "Connect with Facebook" (the Meta sign-in of Settings > Posting & growth), "Pick your Page" /
  "Change Page", one-sentence status ("Facebook is not connected. Click Connect with Facebook." / "Your Facebook sign-in
  cannot go live on a Page yet. Click Connect with Facebook and allow it." / "Pick the Page to go live on.").
- Edit output, Instagram: "Stream URL" and "Stream key" (both password boxes), "Open Instagram Live", "Save". The URL box
  also takes the whole URL with the key on its end. Status: "Ready for your next stream" / "Paste a new key: Instagram
  gives a new one for every live". A missing key at Go live skips only Instagram (D451 path).
- Go live window: the old Facebook/Instagram cards and ticks are gone. They show in the "and on ..." line like the
  others, plus one status line each when switched on and not ready.
- Flags `facebook-live` and `instagram-live` removed, with the `--facebook-live` / `--instagram-live` launcher arguments.
- One-time move (`outputs/live-extras-migrated.json`): an output is added for an old flag that was on and used; switched
  on when it was ticked. Files only; the saved Page token and Instagram key stay in Credential Manager untouched.
- Settings > Connections "Paste key...": the box opens under the clicked row, with the cursor in the key box.

## Evidence

| Check | Command | Result |
|---|---|---|
| New Node tests | `node --test tests/r1-phase3-fb-ig-outputs.test.mjs` | 14 pass, 0 fail |
| Touched Node suites | `node --test tests/r1-phase3-fb-ig-outputs.test.mjs tests/facebook-instagram-live.test.mjs tests/instagram-live.test.mjs tests/studio-ui-readiness.test.mjs tests/studio-ui-alpha.test.mjs tests/spoken-chat.test.mjs tests/flags.test.mjs tests/stream-url.test.mjs` | 180 tests: 179 pass, 0 fail, 1 skipped |
| Lint | `node tools/lint.mjs` | 0 findings |
| Studio compile | `npm run build:studio` | linked `ujwalam-studio.exe` |
| Quick CI (commit hook) | `node tools/ci.mjs --quick` | 9/9 passed |

## To run later (studio closed)

`UJWALAM_HEADLESS=1 node --test tests/studio-qml-r1-phase3.test.mjs` (optionally `UJWALAM_QML_SHOTS=<folder>` for a PNG
after each step; the URL/key boxes are password boxes and the probe line shows `stream-ig-key:(hidden)`). Also rerun
`tests/studio-qml-stream.test.mjs`, `tests/studio-qml-connections.test.mjs`, and the full CI.

## UNVERIFIED

- All QML behaviour (not run). Real Meta sign-in and a real Instagram/Facebook live (mocks only).
- The Connect with Facebook flow inside Edit output (poll of `ui/api/posts/instagram`) has no QML test (needs the sign-in mock).
- The move against a real user data folder (tested on temp folders only).
