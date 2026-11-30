# Staged processing speed for clip jobs (proposal, 2026-11-29)

Status: approved 2026-11-29 — user chose option B, ships in release 1.0 (D462).

## User request (2026-11-29)

A staged speed system for post-stream processing: the user picks the speed, Ujwalam says what each speed costs in
performance, predicts bottlenecks in advance, always leaves enough room so the studio never freezes under load, and
checks for memory leaks. Research similar issues and explain them.

## Today (D-pacing 2026-11-27, `services/clip/clip_common.py` pacing, `data/clip/pacing.json`)

- Two speeds: full after 5 min away; "gentle" while the user is at the PC = run ~1 s, NtSuspendProcess ~3 s (~25 %).
- Hold (suspended) during a full-screen D3D app, presentation mode, busy state or on battery.
- Below-normal priority, Windows background mode (low disk/memory priority), ~4 threads, one heavy job at a time.
- No user choice, no time estimate, no RAM/VRAM/disk prediction, no memory-growth watch.
- Observed 2026-11-29 20:09-20:24: the live-review job's ffmpeg sat suspended (hold-fullscreen, Steam game) with a
  0-byte output for 15+ min; correct by design, but the user cannot see why or choose otherwise.

## Research notes

- Windows job object CPU rate control, hard cap: once the job uses its share of a scheduling interval, none of its
  threads run until the next interval. Smooth, OS-enforced, no suspend bursts.
  https://learn.microsoft.com/en-us/windows/win32/api/winnt/ns-winnt-jobobject_cpu_rate_control_information
- EcoQoS (PROCESS_POWER_THROTTLING_EXECUTION_SPEED, Task Manager "Efficiency mode"): efficient frequency/cores,
  keeps thermal headroom for foreground work; not a ceiling. Combines with the hard cap (interaction UNVERIFIED).
  https://devblogs.microsoft.com/performance-diagnostics/introducing-ecoqos/
  https://devblogs.microsoft.com/performance-diagnostics/reduce-process-interference-with-task-manager-efficiency-mode/
- ffmpeg memory growth: complex trim/concat filtergraphs (trac #10550), long runs (#11629), a graph buffering ~7 GB for
  a 30 s clip (libav-user 2017). Growth is not always a leak (filters buffer on purpose); a leak is a steady rise across
  identical tasks that never returns. Usual defences: sample memory over time, per-job memory limit, fresh worker
  per task.
  https://trac.ffmpeg.org/ticket/10550
  https://ffmpeg.org/pipermail/ffmpeg-trac/2025-June/073870.html
  https://ffmpeg.org/pipermail/libav-user/2017-July/010459.html
- Ujwalam's own: 98 browser processes on the 2026-11-29 stream (look copies; 1.0 Phase 1 look merge).

## Parts (shared by every option)

1. Speed stages in Settings > Clips. User (2026-11-29): more stages can be added. Stages are data, not code:
   `data/clip/speed-stages.json` (id, plain name, CPU cap %, threads, short "what it costs" line), validated on
   load; a new stage needs no code change. First set: Paused 0 %, Very quiet 10 %, Quiet 25 %, Light 40 %,
   Balanced 50 %, Steady 60 %, Fast 75 %, Very fast 90 %, Full 100 % (only while away). Live and battery always
   hold; the reserved room (part 4) caps every stage.
2. Cost before the user picks: time per stage from this PC's own history (work seconds per output second, per job
   type), e.g. "Balanced: about 35 min, light games stay smooth".
3. Bottleneck prediction before a job starts: free RAM, VRAM, disk for temp files, NVENC free (not live), against the
   job type's measured peak; warn and suggest a lower stage.
4. Reserved room: keep >= 2 cores, ~3 GB RAM and VRAM for the studio free; when crossed the job drops a stage by
   itself and says so.
5. Memory watch: every 30 s private bytes of clip job, studio and host; steady growth flagged as a likely leak; a
   per-job memory limit (job object) ends and retries a runaway job instead of freezing the PC.

## Options

- A. Stages only, on today's suspend/resume duty cycle. Small; no prediction; stutter stays.
- B. (Recommended) All five parts; suspend/resume replaced by the job-object CPU hard cap + EcoQoS.
- C. B plus auto-tuning from the game's frame rate (needs frame-rate measuring; complex, needs real-game testing).
