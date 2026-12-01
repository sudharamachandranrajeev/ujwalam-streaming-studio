# Phase 3: Edit output window capture (2026-12-01)

## What was wrong
The Edit output window (`OutputDialog.qml`) is a `Popup.Window`: a window of its own. The probe picture
(`UJWALAM_STUDIO_PROBE_SHOT`, `QmlStudio::shot`) grabbed only the main window, and the step pictures
(`UJWALAM_QML_SHOTS`, `settings-shot`) only the Settings window. The editor was never in a picture.

## Fix
- `app/studio/src/qml_studio.cpp` `QmlStudio::shot`: after the main picture, every other visible `QQuickWindow`
  (popup windows, Edit output) is saved as `<name>-win2.png`, `<name>-win3.png`, ... Offscreen surface, nothing on a screen.
- Test `tests/studio-qml-r1-phase3.test.mjs` "Edit output window is captured headless": Settings > Stream > Add output >
  Instagram, then the final picture. Asserts the tree has `outputBox`, `outputPlatform`, `outputName`,
  `outputInstagramOpen`, `outputInstagramSave`, `outputCancel`, `outputOk`, and that `final.png` and `final-win2.png` exist and are not empty.
- Seen by eye (private folder, gitignored): `final-win2.png` shows "Add output" with Platform = Instagram, Name,
  Open Instagram Live, Stream URL, Stream key, Save, Cancel, OK. No key shown (password boxes, empty).

## Result
`node --test tests/studio-qml-r1-phase3.test.mjs`: 6 of 6 pass (the new test passes; earlier run 5 of 6 only while the
capture was still being built). `npm run build:studio` builds.

## How to check it yourself (studio open, not live)
1. Click **Settings** (top bar), then **Stream** in the left list.
2. Click **Add output**. A window called "Add output" opens.
3. Open the **Platform** list. You should see Facebook and Instagram next to YouTube, Twitch and Kick.
4. Pick **Instagram**. You should see **Open Instagram Live**, **Stream URL**, **Stream key** and **Save**. Both boxes
   hide what you type. Paste a test URL and key and click **Save**. The line above should say "Ready for your next stream".
5. Pick **Facebook** instead. If you are not connected it says "Facebook is not connected. Click Connect with Facebook."
   Click **Connect with Facebook** and sign in, then click **Pick your Page** and choose a Page. A Page you cannot post
   on shows "(you cannot post on this Page)".
6. Click **OK**, then **Save** in Settings. To change one later, click its row, then **Edit**. **Delete** removes it.
7. Settings > **Connections**: click **Paste key...** on a row. The box opens right under that row with the cursor in the key box.

## UNVERIFIED
- Real Meta sign-in, a real Facebook or Instagram live. Mocks only.
- The exact top-bar path to Settings on a normal window (traced from `OnAirBar.qml` text "Settings", not clicked).
- Step 3 and 5 wording beyond what the headless test and picture showed (Facebook status lines are from the QML source).
