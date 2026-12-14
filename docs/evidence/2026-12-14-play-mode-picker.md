# One shared "which one plays" menu (D537), 2026-12-14

- Component: `app/studio/qml/PlayModePicker.qml`, used by the eight looks pages (transition, camera pop, game effect,
  chat, mission and mascot, overlay, reel and music, scene looks). Buttons: Only the selected one, Random from the ticked,
  Random from all, and where the page has it the switches choice; one plain sentence; Tick all / Untick all in random mode.
- Build: `node app/studio/tools/build.mjs` in the worktree (313 steps, no QML warnings in the log).
- Test: `node --test tests/studio-qml-settings.test.mjs` at low priority: 50 tests, 47 pass. Three failed:
  Transition looks (D517 L1) and Camera pop looks (D517 L2) failed with the studio shell killed by the 40 s timeout
  while other agents loaded the machine; both pass when run again alone. "Settings previews while the studio runs (D527)"
  fails on `livefx-preview:kill-stinger:h` (Settings > Game effects page, a file this change does not touch) and fails the
  same way with another worktree's build that does not contain this change.
- New test: "Settings > Transition looks, play mode menu": Random from all ticks every look that can be in the mix (never
  Move), the sentence says "any one of the N looks", the four buttons and Tick all / Untick all show, and after Select the
  sentence names the look ("Every scene switch plays Fade."). No "Always this one" / "Use this one" text is left in the tree.
- No route changed: "Random from all" is the stored choice `random` with every pickable look ticked.
- UNVERIFIED: a screenshot of the Transition looks page (no screenshot harness for the settings pages was used); the
  look of the picker on the other seven pages beyond the probe tree.
