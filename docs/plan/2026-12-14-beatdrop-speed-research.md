# BeatDrop montage: why it is slow, and how to make it fast without losing quality

Date: 2026-12-14. Scope: read-only research. No code was changed. Nothing was installed or downloaded. No heavy jobs were run.
Code read: worktree `feat-theme-packs` (`services/clip/*`, `data/clip/*`). Run read: `alpha-20261213-190109` and older BeatDrop logs in `data/core/clips/`.
Every web fact has a link and "seen 2026-12-14". Anything not checked is marked **UNVERIFIED**.

---

## 1. Short answer

1. **Pauses cost the most time, not the work itself.** Ujwalam fully pauses its helper programs whenever Windows reports
   "busy". Windows reports "busy" for any full-screen app, borderless windows included. This run spent most of its 90+ minutes paused.
2. **The biggest real cost is the slow-motion pre-pass.** It runs on the CPU, about 7-8 min for H plus 7-8 min for V
   (older logs). That is about half of a normal run.
3. **The planning checks are wasteful.** Each brightness probe and each piece scan starts a new ffmpeg process. Each one
   seeks into a 2.6 GB recording and decodes up to 2 s of 1440p video on the CPU, just to read a 16x9 or 192x108 picture.
4. **The 3D title and kill effects are re-rendered for every new recording.** Their cache lives inside each run folder.
5. **Models are not the cure.** The game-specific kill and moment detectors are better for this job than any general
   highlight model. Only one model is a real quality upgrade: "Beat This!" for beats and bars. It is not a speed fix.
6. **The "4-9 min" history is not the job length.** `progress-gaps.json` stores the longest silence *between* progress
   lines (245-522 s), not the total. The logs show real totals of **26-73 min** (table 2.3).

---

## 2. What happened on this run, and on earlier runs

### 2.1 This run (alpha-20261213-190109), from file times in the run folder

| Time (local) | Evidence file | What it means |
|---|---|---|
| 00:33:40 | render log line 1 | Job starts. Pace "fast" (75 %). |
| 00:37:12 | `library.json` written | Music library refresh about **3.5 min** (104 tracks, 0 errors). |
| 01:08:52 | `beatdrop-luma.json` (41 probes) | Song map and plan done: about **31.5 min**, for only 41 probes. |
| 01:47:06 | `music.wav` | Footage flash guard done: about **38 min**. |
| 01:47:34 | title `job.json` | 3D title starts. |
| 01:49:20 to 01:50:48 | `f_0001`..`f_0029` | About 2.2 s per frame, with 6-9 s gaps every ~5 frames (pause pattern). |
| 02:05:13 | log last write | Task shows "Paused while a full-screen app runs", stage "montage" 0 of 1. |

The log shows about 20 switches between `hold-busy` and `fast`. That is the pause gate at work (section 3.1).
UNVERIFIED: the exact paused minutes per phase, because the log does not stamp times on each pace line.

### 2.2 Phase times measured in older logs (no long holds)

| Phase | Measured | Source |
|---|---|---|
| Slow-motion pre-pass, H | about 7 min ("span 1 of 1, 7 min so far") | `run-alpha-20261208-160216-beatdrop-render.log` |
| Slow-motion pre-pass, V | about 7 min (second run of the same lines) | same log |
| Slow-motion pre-pass, H + V | about 8 + 7 min | `run-alpha-20261209-011110-...log` |
| 3D title H (112 frames, 1920x1080) | 72-90 s | logs 12-08, 12-09 (two runs) |
| 3D title V (112 frames, 1080x1920) | 52-70 s | same logs |
| Title compositing H / V | 26-34 s each | same logs |
| Kill fx, 5 Blender renders (first time) | about 69 s total (7.7-20.1 s each) | log 12-08 |
| Kill fx, V or a retake | 0.1-0.7 s each (cache hit) | logs 12-08, 12-10 |

The heartbeat lines count whole minutes, so slow-motion times are accurate to about +/-1 min.

### 2.3 Whole-job wall times (start line to last log write)

| Run | Start | Last write | Total | Result |
|---|---|---|---|---|
| 2026-12-08 | 20:13 | 20:51 | 38 min | published, 22 shots |
| 2026-12-09 a | 04:32 | 05:14 | 42 min | slow-mo 8+7 min |
| 2026-12-09 b | 23:51 | 00:17 | 26 min | published, 11 shots, one hold |
| 2026-12-10 a | 02:33 | 03:46 | 73 min | many memory warnings |
| 2026-12-10 b | 04:10 | 04:59 | 49 min | **failed**: flash 3.5/s > 3, not published |
| 2026-12-13 (this) | 00:33 | 02:05+ | 90+ min | still paused at the last write |

Caveat: the last write can include lines added after the montage stage (validation, publish), so totals are an upper bound.

---

## 3. Phase-by-phase cost (code references)

All paths are under `services/clip/` unless shown otherwise. Order taken from `beatdrop.py` `_make_locked` (L1922-2153).

| # | Phase | Code | What it costs | Estimate, no pauses | This run, with pauses |
|---|---|---|---|---|---|
| 1 | Pick music + library refresh | `beatdrop.py` L1939-1941; `music_library.py` `refresh`/`_scan` | Hashes every track and analyses up to 40 new tracks in the main process. It is not paced. | 0-3.5 min (3.5 min when new tracks arrive) | 3.5 min |
| 2 | Song map | `beatdrop.py` L1951; `song_map.py` | Numpy DSP on one track. | seconds (UNVERIFIED timing) | part of 31.5 min |
| 3 | Plan + brightness probes | `beatdrop.py` L1947, L1953-1954; `LumaProbe` L953-1023; `cut_jumps` L538-553 | One ffmpeg per probe: `-ss t -i rec -frames:v 1 scale=16:9`. Each seek starts at the last keyframe (2 s GOP), so it decodes up to ~120 frames at 1440p on the CPU for one tiny frame. 2 probes per cut. | about 1-2 min for 40-80 probes | about 31.5 min (41 probes) |
| 4 | Footage flash guard | `footage_guard` L1642-1728; `footage_scanner` L1625-1639; `footage_luma` L1459-1496 | One ffmpeg per piece, for H **and then** V (one after the other). CPU decode, `-threads 2`, scale to 192x108. Up to 24 swaps, each one re-scans. Probes made here are **not saved** to the probe cache. | about 1-3 min | about 38 min |
| 5 | Clean fill, title pin, music bed, look | L1965-2011 | Small. | under 1 min | - |
| 6 | 3D title H, then V | `beatdrop_title3d.py` `render_line` L153-194, `prepare` L406; `blender/title3d.py` (Eevee) | One cold Blender start per line, per orientation. The cache is in the run folder, so a new recording always re-renders. Compositing then writes a PNG per frame. | 2-2.5 min render + 1 min compositing | still running |
| 7 | Kill fx | `beatdrop_killfx.py` `prepare` L389-456 | Up to 5 Blender renders. Cached per run folder only (`CACHE_DIR`, L44). | about 1.2 min first time, near 0 for V | not reached |
| 8 | Slow-motion pre-pass, H then V | `clip_slowmo.py` `smooth_prepare` L240, `span_argv` L199-216, `interp_filters` L186-196 | `minterpolate` (motion compensation) at 4x oversample (240 fps), then a shutter blend back to 60 fps. CPU only, done twice. | **about 14-16 min** (H+V) | not reached |
| 9 | Render H, then V | `beatdrop.py` `_render_smooth_run` L1101-1120; `clip_montage.py` `render_argv` ~L596-680 | One input per piece (`-ss -t -i src`) with CPU decode, NVENC encode. | about 2-5 min (UNVERIFIED, no time stamps) | not reached |
| 10 | Flash check + fix pass | L2084-2112; `smooth_rendered` L1734; `make()` L1313-1420 | Node `fx-test` per output. On failure `make()` runs the **whole job again** (replan). | about 0.5-1 min, or a full second run on failure | not reached |

The pause gate: `clip_common.py` `run_tool` L945-1214 and `PaceGate` L659-723; `speed_stages.py` `choose_stage` L177-195;
`data/clip/speed-stages.json` (`holdOn: ["presentation","busy"]`).

### 3.1 Why "busy" pauses everything

- Windows' `QUNS_BUSY` means "A full-screen application is running or Presentation Settings are applied".
  `QUNS_RUNNING_D3D_FULL_SCREEN` means a game in exclusive full screen.
  Source: https://learn.microsoft.com/en-us/windows/win32/api/shellapi/ne-shellapi-query_user_notification_state (seen 2026-12-14).
- Ujwalam maps exclusive-mode games to "gentle" (25 % CPU), but maps "busy" to a full hold (`speed-stages.json`).
- Most modern games, browsers in full screen, and video players run borderless. They report "busy", not exclusive mode.
  So the job freezes in exactly the case that the "gentle while gaming" rule (D502) was meant to cover.
  UNVERIFIED: which app was full screen during this run.

---

## 4. Engineering alternatives (same quality, same flash guarantee)

"Flash guarantee" = the final rendered files are still measured by `fx-test` at <=3 flashes/s. None of the items below removes that check.

| # | Change | Speed-up | Effort | Risk | Quality impact |
|---|---|---|---|---|---|
| E1 | Treat "busy" like exclusive full screen: run at "gentle" (25 %, below-normal priority, EcoQoS) instead of a full hold. Keep a full hold only for "presentation". | Removes most of the 70+ paused minutes. | Small (one data line plus a test) | Low. Gentle is already the agreed in-game mode. Live lane is user-only to change: ask first. | None |
| E2 | Slow-motion pre-pass on the GPU: RIFE through `rife-ncnn-vulkan` (MIT, portable, no CUDA), or a RIFE ONNX model on the DirectML runtime that is already installed. The code already reserves this slot (`clip_slowmo.py` L221-222). | 14-16 min down to an estimated 1-3 min (UNVERIFIED, needs a timing test) | Medium | Medium: new binary or model (needs the user's yes to download). GPU is shared with live streaming, so only off air. | Usually better than `minterpolate` on fast motion (fewer warped edges). Needs the visual gate (H+V pictures + user look). |
| E3 | Do the slow-motion pre-pass once and reuse it: cache spans by (source, span, settings) so a retake or a failed-flash replan does not redo them. If V is cut from the same source, run H and V spans in parallel at gentle pace. | Up to 2x on the pre-pass; saves 14+ min on every replan | Small-medium | Low | None |
| E4 | One decode for all brightness reads: build a 192x108 grey "luma proxy" of the recording once (GPU decode via the existing `frame_reader.py` / `moments.py` `decode_argv` CUDA path), then read every probe and every piece scan from it in memory. | Probes + guard: from tens of minutes (paused) or 2-5 min (unpaused) to about 1-2 min once per recording, then near 0 for retakes | Medium | Low-medium: the proxy must give the same numbers. Keep the `area` scale on the CPU after download, and compare old vs new on 3 recordings. | None if the numbers match. The final `fx-test` still runs. |
| E5 | Cheaper version of E4: keep one ffmpeg process per scan but use `-hwaccel cuda` or `d3d11va`, scan H and V in parallel, and save probes made during the guard to `beatdrop-luma.json`. | About 2-5x on decode CPU (repo evidence: NVDEC with frame download 0.18 CPU-s per frame vs CPU decode 1.21-1.45 CPU-s per video second; `docs/evidence/2026-11-18-clip-scan-speed.md`) | Small | Low | None |
| E6 | One shared Blender cache for all runs (by job + Blender version), not per run folder. The "presents" title and all 5 kill-fx variants are the same on every run. | Saves about 3-4 min per new recording | Small | Low: add a size cap (`cacheKeep` already exists). | None (same files) |
| E7 | Render all title lines in one Blender process, and confirm Eevee uses the NVIDIA GPU (Windows Graphics settings, "High performance"). | Saves 5-15 s cold start per line; maybe 2-3x on frames if Eevee was on the Intel GPU (UNVERIFIED) | Small | Low | None |
| E8 | Decode the render inputs on the GPU (`-hwaccel cuda` with frames downloaded for the CPU filters). | Maybe 1.5-2x on renders (UNVERIFIED) | Small-medium | Medium: filter graph changes | None |
| E9 | Avoid the full replan after a failed flash check: fix only the failing seconds (a longer dissolve or a swap of that one piece), then re-render. | Saves one full job on failure (the 12-10 run failed at 3.5/s) | Medium | Medium | None. The check stays. |

The Windows per-app GPU setting is at Settings > System > Display > Graphics. Options: "Let Windows decide", "Power saving", "High performance".
Sources: https://support.microsoft.com/en-us/topic/3f006843-2c7e-4ed0-9a5e-f9389e535952 ,
https://pureinfotech.com/set-default-gpu-apps-windows-11/ (both seen 2026-12-14).
Why a seek decodes extra frames: ffmpeg seeks "to the closest seek point before position", and "this extra segment between the seek
point and position will be decoded and discarded". Source: https://ffmpeg.org/ffmpeg.html (seen 2026-12-14).

---

## 5. Models (2025-2026) compared with what Ujwalam does now

Rules applied: local only, 6 GB VRAM shared with streaming, Windows, Python 3.14 in `.venv-gpu`.
`.venv-gpu` has onnxruntime-directml 1.24.4, PyAV 18, numpy, OpenCV, RapidOCR, faster-whisper. **No PyTorch.**

| Job | Ujwalam now | Best open model found | Licence / size | Runs here? | Better? |
|---|---|---|---|---|---|
| Beats + downbeats | `song_map.py`: own DSP (flux tempo, kick-band grid fit, loudest phase = bar 1). Docstring: real tracks UNVERIFIED. | **Beat This!** (ISMIR 2024). GTZAN beat F1 89.1, downbeat F1 78.3 (small model: 88.8 / 77.2). | MIT. About 20M params (small about 2M). | Yes, via the community ONNX export on onnxruntime-directml. Not via the original (needs PyTorch). | **Yes, for downbeats** on music with tempo changes or weak kicks. Not faster (both take seconds). Make it optional; test on the real library first. |
| Music sections (intro, build, drop) | Loud/quiet bar runs. | All-In-One (WASAPI 2023): beats, downbeats and labelled sections. | MIT. | No: needs PyTorch, NATTEN built from source on Windows, madmom from git, demucs. | Better labels, but too heavy to install. Current rule is fine for the EDM-style library. |
| Kill / moment detection | Game-specific: OCR, hit markers, gunshot audio, scope ring, flick and slide motion (data in `data/games/codm/`), with verified own kills. | Gameplay highlight model (arXiv 2505.07721, May 2025): X-CLIP fine-tune, ONNX + DirectML on Windows, ">90 % accuracy" on its own FPS data. | Code and weights not found (UNVERIFIED). | Unknown | **No.** Ujwalam's own detectors know exactly who got the kill. A general model only says "this looks exciting". |
| Moment search by text | Not used. | Lighthouse (Moment-DETR, QD-DETR, CG-DETR, others). | Apache-2.0 | No: PyTorch, tested Python 3.9, clips up to 150 s, no gameplay data. | No. |
| Scene tags / ranking | Rules + YAMNet audio + chat rate (`excitement.py`). | Qwen3-VL-2B-Instruct (GGUF runs in llama.cpp); SmolVLM2 256M-2.2B. | Apache-2.0 (Qwen3-VL). SmolVLM2 licence not stated in the blog (UNVERIFIED). | Only off air, one model at a time (AGENTS VRAM rule). Video input in llama.cpp UNVERIFIED. | Only as an optional "suggest a title / tag" step, off the critical path. Not for picking kills. |
| Frame quality (blur, dull shots) | Not scored. | DOVER-Mobile: 9.86M params, under 1.9 GB GPU, 1.4 s per video on CPU, ONNX script. | Licence UNVERIFIED. | Probably (ONNX), UNVERIFIED. | Maybe a small tie-breaker between two equal moments. Low priority. |
| Slow-motion frames | `minterpolate` on the CPU (~7-8 min per orientation). | RIFE: Practical-RIFE v4.25/4.26 (PyTorch, Python <=3.11); **rife-ncnn-vulkan** (portable, models up to v4.6); NVIDIA Optical Flow SDK 5.0 FRUC (Ada supported). | RIFE: MIT. FRUC: NVIDIA licence limits redistribution. | rife-ncnn-vulkan: yes (no CUDA, no Python). FRUC: needs driver >=528.24 and a licence check. | **Yes: faster and usually cleaner.** The one model swap that fixes real time. Visual gate required. |
| Music-to-video generation | Not used. | MVAA (arXiv 2506.18881): CogVideoX-5b, about 10 min per video on an RTX 4090. | - | No (needs far more than 6 GB). | No. |

Beat tracking caution: a May 2026 study found that top beat trackers fail on hard music in "confident-but-wrong" ways, and that the
55 BPM floor of the usual post-processing causes 21 % of failures (https://arxiv.org/abs/2605.12287, seen 2026-12-14). So keep
Ujwalam's tempo prior and off-beat check as a guard, even if Beat This is added.

### 5.1 Sources (all seen 2026-12-14)

- Beat This!: https://github.com/CPJKU/beat_this ; paper https://arxiv.org/html/2407.21658v1 (Table 2: 89.1 / 78.3, small 88.8 / 77.2).
- Beat This ONNX: https://huggingface.co/musetric/beat-this-onnx . MIT, `beat_this.onnx` 190,649,026 bytes, input `[windows, 1500, 128]` log-mel,
  beat and downbeat counts the same as PyTorch on 20/20 tracks. It needs its own mel front end (`mel-filterbank.bin`).
  A second export exists: https://huggingface.co/ashudesai/songbird-models (opset 14; its parity claim is UNVERIFIED by me).
- Beat-tracker failure study: https://arxiv.org/abs/2605.12287 (12 May 2026; does not name Beat This).
- All-In-One: https://github.com/mir-aidj/all-in-one (MIT; RTX 4090: 10 songs, 33 min of audio in 73 s).
- Gameplay highlights: https://arxiv.org/abs/2505.07721 (May 2025).
- Lighthouse: https://github.com/line/lighthouse (Apache-2.0).
- Qwen3-VL-2B: https://huggingface.co/Qwen/Qwen3-VL-2B-Instruct ; llama.cpp support: https://unsloth.ai/docs/models/tutorials/qwen3-how-to-run-and-fine-tune/qwen3-vl-how-to-run-and-fine-tune
- SmolVLM2: https://huggingface.co/blog/smolvlm2 (20 Feb 2025).
- DOVER: https://github.com/VQAssessment/DOVER
- Practical-RIFE: https://github.com/hzwer/Practical-RIFE (MIT). rife-ncnn-vulkan: https://github.com/nihui/rife-ncnn-vulkan (MIT, "portable, so no CUDA or PyTorch runtime environment is needed").
- NVIDIA FRUC: https://docs.nvidia.com/video-technologies/optical-flow-sdk/nvfruc-programming-guide/index.html
- MVAA: https://arxiv.org/abs/2506.18881
- PyAV hardware decode (`d3d11va` works in the normal Windows wheels; `cuda` needs a custom ffmpeg): https://sources.debian.org/src/python-av/14.2.0-1/examples/basics/hw_decode.py
- Ultralytics YOLO is AGPL-3.0 (source of the whole app must be released, or pay): https://www.ultralytics.com/license . Not recommended.
- Found only by search, not read: BEAT trailer paper arXiv 2605.27067, VeM (AAAI 2025). **UNVERIFIED.**

---

## 6. How other tools report progress, and a step model for BeatDrop

| Tool | What it reports | Source (seen 2026-12-14) |
|---|---|---|
| ffmpeg | `-progress url`: key=value lines (frame, out_time, speed) ending with `progress=continue` or `progress=end`; every 0.5 s by default (`-stats_period`). | https://ffmpeg.org/ffmpeg.html |
| HandBrake | State object per job: `Progress`, `Pass` of `PassCount`, `Rate`, `RateAvg`, `ETASeconds`, `Paused`; a separate SCANNING state with `Preview` of `PreviewCount`; MUXING; WORKDONE with `Error`. | https://raw.githubusercontent.com/HandBrake/HandBrake/master/libhb/hb_json.c |
| MLT `melt` | `-progress` / `-progress2` print percent done. | https://man.archlinux.org/man/melt-7.1.en |
| Shotcut | Job list with percent and time left. Details secondhand. | https://shotcut.org/download/releasenotes/ |
| Auto-Editor | Progress text on stderr. Weak evidence. **UNVERIFIED.** | https://www.videohelp.com/software/Auto-Editor/version-history |

Common pattern: **named pass N of M + percent inside the pass + ETA + a separate "paused" state.** HandBrake is the closest model.

Ujwalam today: BeatDrop sends `montage 0/1` at the start and `1/1` at the end (`clipper.py` L2900, L3061). In between there are only
the render "seconds" lines, a slow-motion heartbeat ("N min so far"), and "making the BeatDrop montage, N min so far".
The render progress resets from 51/51 to 0/51 for V, which looks like going backwards.

### 6.1 Proposed steps (one list, shown in the job card)

Weights are a first guess from section 2.2. Re-fit them from the logs after 5 runs.

| Step | Unit shown | Weight |
|---|---|---|
| 1. Music: pick + library check | tracks N of M (only if new tracks) | 3 % |
| 2. Song map | done / not done | 1 % |
| 3. Plan + brightness probes | probes N of M | 5 % |
| 4. Footage flash check H, then V | pieces N of M (swaps shown: "swap 2 of 24 max") | 10 % |
| 5. 3D title H / V | frames N of M | 10 % |
| 6. Kill effects | effects N of M ("from cache" shown) | 5 % |
| 7. Slow motion H / V | frames N of M (from ffmpeg `-progress`) | 35 % |
| 8. Render H | seconds N of M | 13 % |
| 9. Render V | seconds N of M | 13 % |
| 10. Flash check + publish | files N of M | 5 % |

Rules for the card:
- Show the step name, "step 7 of 10", the percent in the step, and one ETA for the whole job.
- Count paused time on its own line: "Paused: full-screen app open, 12 min so far". Do not add paused time to the ETA.
- On failure, show the reason and Retry. For a flash failure, say which second failed and the measured rate.
- Keep the existing heartbeat as a fallback when a step has no counter.

---

## 7. Top 5 recommendations (ranked)

| Rank | What | Saves (estimate) | Quality | Needs from the user |
|---|---|---|---|---|
| 1 | **E1: run at "gentle" when Windows says "busy"**, instead of a full pause. Show paused time separately. | Most of the paused 60-80 min on runs like this one | None | Yes: it changes the speed stages that touch the live lane. |
| 2 | **E2 + E3: GPU slow-motion (RIFE) behind a flag, cached and shared between H and V.** Until then, at least do E3 with `minterpolate`. | 14-16 min down to about 1-3 min (UNVERIFIED until timed) | Same or better; visual gate first | Yes: download of `rife-ncnn-vulkan` or a RIFE ONNX file. |
| 3 | **E4/E5: one GPU-decoded luma pass for probes and the flash guard**; H and V in parallel; save guard probes. | 2-5 min unpaused, far more when paused | None (numbers checked old vs new; `fx-test` still final) | No |
| 4 | **E6 + E7: one shared Blender cache across runs, one Blender process for all lines, Blender on the NVIDIA GPU.** | About 3-4 min per new recording | None | No (the GPU setting is a one-time Windows click) |
| 5 | **Step model from section 6.1**, with a separate paused line and ETA. | No time saved, but the user sees what is happening. | None | No |

Optional quality item (not speed): **Beat This! (ONNX, MIT) as a second opinion for downbeats**, behind a flag, tested on the real music library.

### 7.1 Expected time for one BeatDrop on this laptop (estimates)

| Case | Total |
|---|---|
| Measured so far (logs, 5 runs) | 26-73 min; this run 90+ min and still paused |
| After ranks 1, 3, 4, 5 (keep `minterpolate`, share H/V) | about 10-15 min (UNVERIFIED) |
| After all of ranks 1-5 (RIFE on the GPU) | about 5-9 min (UNVERIFIED) |
| A retake of the same recording (caches warm) | about 3-6 min (UNVERIFIED) |

Basis: slow motion 1-3 min, renders 2-5 min, titles from cache plus compositing about 1 min, luma pass 1-2 min, the rest under 1 min.
All of these are estimates and need a timing run off air.

---

## 8. Verification pass (links re-opened on 2026-12-14)

| Claim | Re-opened | Result |
|---|---|---|
| Beat This GTZAN F1 89.1 / 78.3; small 88.8 / 77.2; about 20M / 2M params | https://arxiv.org/html/2407.21658v1 | Confirmed (Table 2, mean over 3 seeds) |
| Beat This ONNX: MIT, 190.6 MB, input `[windows,1500,128]`, 20/20 tracks match | https://huggingface.co/musetric/beat-this-onnx | Confirmed |
| rife-ncnn-vulkan: MIT, portable Windows build, no CUDA or PyTorch, models up to v4.6 | https://github.com/nihui/rife-ncnn-vulkan | Confirmed. Latest release date (20221029, seen earlier) was **not shown** on the re-check: UNVERIFIED. |
| ffmpeg input seek decodes from the seek point before the position | https://ffmpeg.org/ffmpeg.html | Confirmed (quote in section 4) |
| Windows per-app "High performance" GPU setting | Microsoft support + pureinfotech links | Confirmed |
| QUNS_BUSY / D3D full-screen meanings | Microsoft Learn link | Read earlier in this session; not re-opened a second time |
| Other model facts (All-In-One, Lighthouse, Qwen3-VL, SmolVLM2, DOVER, FRUC, MVAA, PyAV) | Read once earlier in this session | Not re-opened a second time |

Not checked at all (UNVERIFIED): the recording's codec and exact keyframe gap (ffprobe was blocked by the resource guard
because the studio was busy; the 2 s GOP is taken from the output presets); whether Eevee rendered on the Intel or the NVIDIA GPU;
how fast RIFE runs on an RTX 4050 at 1080p; ffmpeg `scale_cuda` options; the render-step times.
