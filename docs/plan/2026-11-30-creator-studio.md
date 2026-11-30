# Creator studio: Ujwalam + Pakarnattam (plan, 2026-11-30)

Status: **proposed, waiting for the user's yes.** Starts after the 1.0 release. Nothing in 1.0 changes.

## Why

The user asked (email and chat, 2026-11-30) to split Ujwalam into a live studio and a creator studio, and to
check whether Pakarnattam can join the creator side. Goals: flexibility and stability.

- **Stability:** the live studio must never share a process, a GPU budget or an update with heavy video work.
- **Flexibility:** generated reels, game reels, explainers with the creator on camera, and scripted videos all
  come from one place, for live and non-live content.

## What exists today

| Part | Where | What it does |
|---|---|---|
| Ujwalam live studio | `app/host`, `app/studio` | libobs, scenes, outputs, elements, chat, spoken chat |
| Ujwalam clip pipeline | `services/clip` | kill detection, clips, reels, montage, BeatDrop, long video, captions, music, looks, slow motion |
| Ujwalam posting | `services/posting` | YouTube and Instagram queues, schedules, insights, post text |
| Pakarnattam (its own local project folder, not in this repo) | separate project | ComfyUI-based lab plus a browser app with step presets: silhouette replica, room composite, quality checks; planned: auto edit for talking videos, talking photo, image to video, a self-updating model list |

Pakarnattam was formed from three earlier projects with the same goal (a video replicator, a lab, and a merge
note). Its idea: analyse a **reference reel** into a recipe (cuts, camera, light, grade, beat, captions) and
rebuild it with the creator's own footage.

## Decision: option C (two apps, one shared core)

| App | Contains | Rule |
|---|---|---|
| **Ujwalam Studio** | live: scenes, outputs, elements, chat, recording, replay, live clip markers | Never loads heavy models. Ships alone. Its update never waits on the creator app. |
| **Ujwalam Creator** | clip pipeline, reel styles, posting and scheduling, plus Pakarnattam's generation and editing steps | Runs only when off air for heavy steps (the existing live check). One shared clip library. |

Rejected: one app with three workspaces (no stability gain), three apps (three installers for one person).

## How Pakarnattam fits

- Its **step runner** (each step its own process, finished steps skipped, crash loses one step) matches the
  clip pipeline's design. The Creator app uses one runner for both.
- **No duplicate engines.** Speech to text, word captions, music, loudness, looks and ffmpeg rendering come from
  Ujwalam's clip pipeline. Pakarnattam keeps what Ujwalam lacks: matting, plates, relight, camera moves, image
  and video generation, the reference-reel recipe.
- **Two Python runtimes** (Ujwalam 3.14, ComfyUI embedded 3.13) talk through job folders and a local API only.
- **GPU:** ComfyUI uses about 5.5 GB of 6 GB. It loads only off air, one model at a time, and is stopped before a
  stream (same rule as D1 and the live check).

## Phases (after 1.0)

| Phase | What | Done when |
|---|---|---|
| C0 (moved into 1.0 by the user, 2026-11-30) | Used-footage ledger and diversity pick across every output type (`2026-11-30-footage-dedup-research.md`); one-off backfill of already-posted reels | No two posted videos share more footage than the limit; test plus one real week of posts |
| C1 | Kill-type banners ("one shot one kill", operator skills) collected from footage, approved by the user, used as reel themes | User approves the list; themed reels made from a real recording |
| C2 | Creator app shell: clip library, job runner, posting moved out of the studio process | Studio runs a full stream with the Creator app closed and open; no change to live |
| C3 | Guided explainer: teleprompter, record takes, best-take pick, word captions, code-drawn graphics | One real explainer made from raw takes |
| C4 | Reference reel to recipe (Pakarnattam idea) for game reels: cut timing, camera, grade, captions | A style example rebuilt from own footage, scored by the user |
| C5 | Generated extras (matting, relight, camera moves, short generated shots) through Pakarnattam steps | Works off air on 6 GB; every post with generated visuals carries the AI label |

## Rules carried in

- Local first. Cloud only as an opt-in for models that cannot fit 6 GB.
- AI content label set on every post with generated visuals or voice (YouTube and Instagram rules).
- Only the creator's own face and voice are cloned, with consent recorded.
- yt-dlp only for the creator's own or Creative Commons videos.
- Licences: no code from repos without a licence; Remotion not used (company licence above 3 people).
- YouTube "inauthentic content" (2025, updated July 2026): C0 comes first because repeated footage is the
  biggest risk to the channel.

## Open questions for the user

1. Yes to option C and phase order C0 to C5?
2. Pakarnattam stays its own repo and joins as a plug-in step pack, or moves into this repo?
