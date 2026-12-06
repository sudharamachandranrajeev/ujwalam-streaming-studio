# Gameplay-reactive live effects (plan, 2026-12-06)

Status: approved by the user 2026-12-06 (interview over the live-fx-lab gallery). Not started.
Research: `docs/evidence/2026-12-06-live-gameplay-fx-research.md` (option ids A1-H5, sources, detect status).
Gallery (local only): `<scratch>/live-fx-lab/index.html`.

## User picks (all 32 shown in the interview)

- A kills: A1 kill slam, A4 spark + hitmarker, A5 medal mirror, A6 big-moment takeover.
- B streaks: B1 flame meter, B3 streak ring badge, B4 heat glow edge, B5 session stats chip.
- C deaths: C1 grey + ELIMINATED, C3 revenge plate, C4 clutch mode, C5 death counter + chat F.
- D match: D2 victory/defeat wipe, D3 post-match card, D4 MVP crown, D5 win/loss ribbon.
- E camera: E1 kill zoom punch, E2 + E3 shake and colour split, E4 instant replay PiP, E6 hype layout swap.
- F audio: F1 kill stinger (user-supplied sounds only), F2 music lift/muffle, F3 mic-reactive ring, F4 voice word.
- G chat games: G1 chat prediction, G2 hype meter, G3 emote fountain, G4/G5 viewer arms / bounty.
- H frames: H1 reactive border, H2 edge arcs, H3 ember atmosphere, H4/H5 lock-on + victory gold.

## Decisions

1. **Order: wiring first, then waves.**
   1. Effects that work today, on events already live: A6, E4, E6, F3, F4, G2, G3, H2.
   2. Shared wiring: send each detector hit to overlays as its own event, about 1-2 s after it happens. Covers
      kill, death, medal, multi-kill tier, win, MVP, revenge. Today only the kill-chain save reaches overlays, 12-15 s
      late. Test it on a real stream before building on it. All CODM detectors are still unverified; verify them
      with evidence first (AGENTS.md).
   3. Kill, streak, death and match effects (A, B, C1/C3/C5, D, E1-E3, F1/F2, H1/H3/H4/H5).
   4. Chat games G1, G4/G5. Native platform predictions or polls need write access and are a separate yes.
   5. C4 clutch mode, which needs new detector work (players alive).
2. **Mixing: effect sets, picked at random.** Effects are grouped into matched looks (for example Esports, Neon, Fire).
   One look is picked per stream or per moment, with the seeded pool and no-repeat rule. The shared effect budget
   still queues or drops overlaps, never stacks. Flashes stay at 3/s or less per canvas.
3. **Blender for 3D snaps (D492): optional in-app download.** Settings shows "Get 3D snaps (955 MB)". One click
   downloads Blender into Ujwalam's own folder, checked against a pinned SHA-256. The setup stays small. Without
   Blender, the plain CPU snap is used and Settings says so.

4. **Resource plan for the added effects (user 2026-12-06, "yes add it to the plan").**
   - Light kill spotting (about 1 fps detectors) stays live, because the gameplay effects and live clips depend on it.
   - Heavy clip work moves to after the stream by default: cutting, rendering, scoring and ranking clips, reels and
     long videos. A Settings switch "Process clips while live" (off by default) keeps the old behaviour. Live
     stories and snaps keep their own switches.
   - Automatic safety brake. While live, Ujwalam watches stream health: late or skipped frames, encoder lag,
     GPU and NVENC load, and dropped frames. When the stream starts to suffer:
     1. pause background work (clip jobs, AI workers);
     2. then calm effects (fewer at once, heavy shader effects off);
     3. resume step by step once healthy.
     The stream always wins. Every brake action is logged in the load log (`live/quality`), and Settings shows
     "paused to protect the stream".
   - Measured on the next test stream with the new effects on (D468 quality report). Thresholds come from the
     numbers, not guesses. Baseline 2026-12-05: 0 % late frames, GPU 37 % mean (60 % max), NVENC 32 % mean, clip and
     AI workers 29 % CPU.

## Mascots (user 2026-12-06)

- The agents will not build versions of existing game characters (Alias, Ghost, Kui Ji). Three original
  mascots on the same moods are used instead: VEIN (marble knight), ASHFANG (fire-wolf ranger), JADEWARD (jade warden).
  Lab: `<scratch>/mascot3d-lab/`.
- Now: a quick polish draft of the three originals for the user's review.
- **User 2026-12-06: all mascot heads are designed on the streamer's own head** (a stylised 3D caricature
  from the user's own reference photos). Each mascot keeps its own body and theme. Face photos and every render
  with the face stay local (`<scratch>/mascot3d-lab/ref-face/`, gitignored data only); nothing with the face is committed.
- **Parked for later: the complete premium redesign** (estimated about 1 day, ceiling about 7/10 by script).
  The other routes are user-supplied art or models (about half a day to rig, animate and voice), or a local AI
  3D-model generator (needs an install yes).
- Decided: Blender 3D, a Speaker.bot voice per mascot, viewer names in the bubble and the voice (filtered),
  random mode each match or every 5 min (default each match). Pick before the stream, switch any time live.

## Rules kept

- New features ship ON with visible toggles (user-requested features), each in Settings, switchable while live.
- Overlays: plain script, safe DOM, entrances under 600 ms, exits under 400 ms, no CDN.
- Live path cost measured on the stream laptop; no new GPU model while live.
- Gameplay event names and weights come from footage and labels and are approved by the user, never invented.
