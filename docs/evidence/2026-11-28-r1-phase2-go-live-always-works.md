# Release 1.0 phase 2: Go live always works (2026-11-28)

Decision: D451. Plan: `docs/plan/2026-11-28-release-1-0-plan.md`, Phase 2. Source: the 2026-11-28 stream logs.

## Done when, with evidence

| Item | Status | Evidence |
|---|---|---|
| (a) A failing Facebook or Instagram extra never blocks the start; one plain sentence; Facebook live video cleaned up | PASS (Node) | `tests/facebook-instagram-live.test.mjs` "beforeStart: Instagram without a paste or a failing Facebook is skipped..." and "facebookSkipText"; `tests/studio-ui-readiness.test.mjs` "Instagram ticked without a pasted key: the start goes live without it..." and "only the failing extra was switched on: refused..." |
| (b) No failure shown for a start that worked; server's real reason when it fails | PASS (structure), runtime UNVERIFIED | Studio waits `LIMITS.startWaitMs` (150 s) for stream.start and held actions; a lost answer polls status first and stays silent when live. Structure test "the studio waits as long as the server allows..." in `tests/studio-ui-readiness.test.mjs`. Studio compiled (`npm run build:studio`, qmlcache built). Runtime QML check not run (studio open). |
| (c) Confirm does not expire while open | PASS (Node), QML runtime UNVERIFIED | Confirm kept (D332 keeps the readiness override). `POST /ui/api/confirm/keep`; tests "confirm/keep: an open box keeps its held action..." and "confirm/keep, then Go live anyway 100 s later: it still goes live". ConfirmDialog Timer every 10 s. |
| (d) Ended events are not offered | PASS (Node) | `tests/golive-routes.test.mjs` "options: ended events are never offered" (complete, revoked and unknown lifeCycleStatus left out; ended saved pick not pre-selected; prepare refuses it with `youtube-event-ended`). |

## Commands

```
node --test tests/facebook-instagram-live.test.mjs tests/studio-ui-readiness.test.mjs tests/golive-routes.test.mjs tests/studio-ui-server.test.mjs
  tests 136, pass 136, fail 0
npm run build:studio   -> built out/studio/build/ujwalam-studio.exe
```

## Still to run with the studio closed

- `npm run ci` (full).
- `tests/studio-qml-golive.test.mjs`, `tests/studio-qml-controls.test.mjs` (QML regressions around Go live and confirm).
- A real Go live with Facebook ticked and not permitted: YouTube, Twitch and Kick go live, one "Facebook skipped" line.

## Not done here

- No runtime QML test that delays stream.start past 10 s; the wiring is checked by the structure test only.
