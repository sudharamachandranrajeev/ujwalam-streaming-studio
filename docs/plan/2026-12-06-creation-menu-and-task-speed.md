# Creation workspace: make-something menu, render jobs out of the way, per-task speed (plan, 2026-12-06)

Status: approved by the user 2026-12-06, not started. Starts after the camera pop round (D491 c) is committed.

## Why

User, 2026-12-06: "the creator studio is completely messed up. creator studio now works as rendering progress
visualiser and that's not it's purpose. also each resndering task speed should be able to be customised from the
task itself."

Cause: W1.2 of `2026-12-03-workspaces-design.md` put the TaskCenter (render job list) on the Creation page, so the job
list took over the page.

## User decisions (2026-12-06)

1. Creation opens on a **make-something menu**: big cards (New reel, New BeatDrop, New long video, New snap, and the
   other Creation items from the workspaces design). Each card opens its own guided flow.
2. Render jobs move out of the main page: a small queue button or panel showing a count, which opens the job list.
3. Each render task has its own controls, changeable while it waits or runs:
   - **Speed vs quality:** Fast / Balanced / Best quality.
   - **Priority:** Run now / Normal / Background (how much CPU and GPU it may take).
   Defaults come from Settings. A change on one task affects only that task.

## Rules kept

- Heavy jobs still run as separate worker processes, off air only (live check). A job's priority never lifts it above
  the stream.
- Plain words and toggles with visible text; no layout jumps (streamer-friendly UX).
- Evidence for each step in `docs/evidence/`.

## Open (ask when building)

- Which cards go on the menu first, and in what order.
- What "Run now" may preempt: it should only reorder the queue, never stop another job mid-render. UNVERIFIED with the user.
