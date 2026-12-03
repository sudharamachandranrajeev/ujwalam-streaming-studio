# Ujwalam workspaces: Streaming, Creation, Socials (design, 2026-12-03)

Status: **design started** (user 2026-12-03, D477). Builds on `2026-11-30-creator-studio.md` (option C).

User: "start designing and training Ujwalam creator studio for this as well. let me know when will I get the
workspace based Ujwalam setup - for streaming, for creation and scheduling socials manager".

## What the user sees

One Ujwalam window with three workspaces, switched from a bar at the top:

| Workspace | What it holds | Exists today in |
|---|---|---|
| **Streaming** | scenes, outputs, elements, chat, spoken chat, recording, replay, live clip markers | the studio (all of it) |
| **Creation** | clip library, BeatDrop, reels, long video, captions, music, looks, slow motion, 3D titles, cinematic scenes (track E), reference-video recipes (C4) | clip pipeline (`services/clip`), settings pages |
| **Socials** | queues and calendar for YouTube and Instagram, schedules, post text, insights, comment replies | `services/posting`, settings pages |

## What stays underneath (stability, option C)

- Streaming lives in the host process with libobs, as today. Nothing heavy loads there.
- Creation jobs run as separate worker processes (the existing job runner), heavy steps only off air (live check).
  A crash or GPU spike in Creation never reaches the stream.
- Socials is the posting service; it keeps running in the background while the window shows another workspace.
- Switching workspace never restarts a process and never touches the live outputs.

## "Training" the creator side

- Reference videos (local only, never committed) are analysed into recipes: cut timing on the beat, camera moves,
  grade, title style, effect per moment (C4).
- The user scores rendered results; scores tune the recipe weights. No invented labels.
- Track E scene kinds (3D title fly-past, hero shot with operator cut-out, floating weapon card, depth fly-through,
  particle kill effects, logo sting) become recipe steps that Blender renders off air.

## Order

1. D476 tracks A-D (BeatDrop fixes now in progress).
2. W1: workspace bar and the three workspaces wired to what exists (no new features). Done when a full stream
   runs with Creation and Socials open and busy, with no dropped frames from them.
3. W2: Creation library and job view (one list of all clips and renders, progress, retry).
4. W3: Socials calendar (drag a post to a day; the queue follows).
5. Track E and C4 inside Creation.

W1 steps (from `app/studio/qml/Main.qml` today: the main window is the streaming layout; Posts, YouTube,
TaskCenter and ScheduleCenter open as separate dialogs or panels):

| Step | What | Effort |
|---|---|---|
| W1.1 | Workspace bar in `Main.qml`; Streaming = today's layout unchanged | small |
| W1.2 | Creation page hosts TaskCenter + clip settings + clip library list | medium |
| W1.3 | Socials page hosts PostsWindow, YoutubeWindow and ScheduleCenter content (no dialogs) | medium |
| W1.4 | Live guard: Creation heavy buttons wait for off air; switching never touches outputs | small |
| W1.5 | Test stream with all three workspaces in use (needs "start stream test") | one stream |

Estimate (UNVERIFIED): D476 A-D about 2-3 working sessions; W1.1-W1.4 about 2 sessions after that; W1.5 is
the next test stream the user starts.

## Open for the user

- Downloads for track E: RIFE (smooth slow motion), a background-removal model, a depth model. Yes?
