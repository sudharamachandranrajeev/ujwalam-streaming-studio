# Footage duplication across videos: research and design (2026-11-30)

For phase C0 of `2026-11-30-creator-studio.md`. Asked by the user 2026-11-30: the same footage appears in
several uploads. Web research by an agent; numbers marked UNVERIFIED were not checked against a primary source.

## Cause in Ujwalam (first look, UNVERIFIED until checked against the posted files)

Every output type (clips, reels, montage, BeatDrop, match reels, long video) picks the top-scored moments of the
same recording on its own. Nothing records which source seconds an earlier output already used. BeatDrop also
reuses footage on purpose when short of pieces.

## What platforms say (official pages)

- YouTube "inauthentic content" (renamed from "repetitious content" 15 July 2025): "repetitive or mass-produced"
  content, judged on the channel as a whole. Own footage is not "reused content", but the same kills repeated
  across uploads matches the pattern. https://support.google.com/youtube/answer/1311392
- Instagram: own footage is original; unoriginal accounts lose recommendations to non-followers (rolling 30 days).
  Speed changes, borders and watermarks count as minor edits.
  https://creators.instagram.com/original-content-guidelines/ ,
  https://creators.instagram.com/recommendations-and-originality
- Meta (July 2025): demotes repeated reposting without meaningful changes.
  https://creators.facebook.com/blog/combating-unoriginal-content
- No platform gives a number for "duplicate". Thresholds below are our own.

## Design: prevent at selection time (main fix)

Data (SQLite, owned by the clip worker):
- `recording(id, content_hash, duration)`
- `moment(id, rec_id, t0, t1, score, match_id)`
- `output(id, type, platform, status planned|rendered|posted, posted_at)`
- `segment(output_id, rec_id, src_t0, src_t1, out_t0)`: written by the renderer from the same plan it renders;
  this is the used-footage ledger.

Selection: one allocator per batch for all output types, not one per type.
1. Fill order: reels/Shorts, match reels, montages, long video.
2. Greedy pick with an overlap penalty (MMR): `gain = 0.7 * score - 0.3 * maxOverlap`, where maxOverlap is the
   time overlap (IoU) with segments already chosen or posted on that platform in the last 30 days. Moments within
   10 s in the same match count as one.
3. Hard limits (our heuristics, tunable):
   - a source second is in at most one short-form post per platform per 30 days;
   - the long video reuses at most 30 % of its seconds from posted Shorts;
   - two outputs sharing >= 50 % of the shorter one's seconds are blocked.
4. The same reel on Instagram and later on YouTube (the winners flow) is one video on two platforms: logged,
   not blocked.

Post-render check: overlaps recomputed from `segment` rows against posted outputs (milliseconds).

## Detection for reels posted before the ledger (one-off backfill)

- Global frame hashes (pHash, PDQ, TMK+PDQF, ffmpeg `signature`) fail on a 16:9 to 9:16 crop (about 32 % of the
  frame kept; TMK+PDQF 0.017 and vPDQ 0.000 at a 50 % crop, https://arxiv.org/pdf/2610.04151). Use them only
  for same-aspect pairs.
- Audio first: audfprint (MIT, https://github.com/dpwe/audfprint) finds a reel's audio inside the source
  recording with its offset. Fails where music covers the game audio (montages, BeatDrop).
- Then picture: DINOv2 ViT-S/14 (Apache-2.0, https://github.com/facebookresearch/dinov2) embeddings, source at
  1 fps over about 5 horizontal 9:16 windows, reel at 2 fps; match at cosine >= about 0.85 (UNVERIFIED, tune on
  known pairs); a run of >= 3 s counts as duplicated. Found ranges are written into `segment` as posted.
- Cost for a 3 h source (UNVERIFIED estimates): about 1-2 min on the RTX 4050, 20-45 min on CPU; cache about
  40 MB. Off air only.

## Licences

Use: audfprint (MIT), DINOv2 (Apache-2.0), ThreatExchange PDQ/TMK (BSD), imagehash (BSD-2).
Avoid: Panako (AGPL-3.0); Chromaprint built with FFTW (GPL). SSCD weights licence not stated (UNVERIFIED).
