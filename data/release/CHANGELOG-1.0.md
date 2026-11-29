# Ujwalam 1.0 changelog (draft)

The changes in release 1.0, gathered while it is built.

## 1.0.0 — unreleased

- Smoother stream: both YouTube outputs now send their real size, 1920x1080 at 60 fps (17 Mbps) and portrait 1080x1920, instead of 2K. Your setup is moved once when the studio starts (Settings > Stream shows the new size); the encoder also does one pass per frame instead of two, which leaves the graphics chip room to spare.
- Looks are now a setting of a scene: right-click a scene > Look puts the look on that scene, and "No look" takes it off. Old look copies can be merged into one scene with "Merge look copies into one scene" in the Scenes panel; the project is backed up first and the list shows everything the merge changes.
- While live, if the stream has late or skipped frames, live clips and face effects pause by themselves and start again once the stream is smooth. Live clips shows "paused while the stream catches up".
