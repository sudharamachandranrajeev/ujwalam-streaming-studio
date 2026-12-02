# TikTok integration — plan (2026-12-02, proposed, not in 1.0)

User, 2026-12-02: "Add tiktok integration to plan." Decision D475: plan only; no build in 1.0.

## What TikTok allows (research 2026-12-02)

- **Content Posting API**, two ways in:
  - *Direct Post* (`video.publish` scope): the app posts the video itself.
  - *Upload to inbox* (`video.upload` scope): the video lands in the creator's TikTok inbox as a draft and the user
    finishes it in the TikTok app.
- **Unaudited apps post privately only.** Until TikTok audits the app, every Direct Post is private (SELF_ONLY), the
  account itself must be private at posting time, and at most 5 users can post through the app in 24 h. Posting to a
  public account fails (`unaudited_client_can_only_post_to_private_accounts`). Source:
  https://developers.tiktok.com/doc/content-posting-api-reference-direct-post
- **Audit** lifts the private-only limit. It checks the intended use and the posting screen. The full criteria were not
  found in TikTok's own pages (third-party summaries only: UNVERIFIED).
- **Required posting screen** (TikTok's content sharing guidelines): a preview of the video, the creator's chosen privacy
  level and interaction settings (comments, duet, stitch), no added promotional watermarks or logos, and posting only
  after the user's explicit consent. https://developers.tiktok.com/doc/content-sharing-guidelines
- **Daily cap:** about 15 posts a day per creator account, shared across all apps (TikTok says it varies: UNVERIFIED for
  this account).
- Videos are uploaded from a file (chunked) or pulled from a verified URL domain. A local app uses file upload.

## How it fits Ujwalam

TikTok becomes a third short-form target next to Instagram Reels and YouTube Shorts. It uses the same pieces:

| # | Step | Done when |
|---|---|---|
| TT0 | The user registers a TikTok developer app (their own account; Ujwalam never ships a shared client secret). Keys go to Windows Credential Manager. Plain-words setup screen in Settings > Connections. | Sign-in works with a test account. |
| TT1 | OAuth sign-in (PKCE, local loopback redirect), tokens in Credential Manager, refresh, "Connect again" when a scope is missing. | Mocked tests; one real sign-in. |
| TT2 | Upload-to-inbox first (`video.upload`): no audit needed, and the user taps Post in the TikTok app. This is the safe default while unaudited. | Mocked upload test; one real draft lands in the inbox. |
| TT3 | Direct Post (`video.publish`) behind a switch, only after TikTok's audit passes. The posting screen follows TikTok's guidelines (preview, privacy level, comment/duet/stitch switches, consent click). | UI flow test; audit passed. |
| TT4 | Queue and pacing like Instagram (data file `data/posting/tiktok.json`: posts a day, gap, live cap read before each post, held while live). Footage ledger (Phase 6h) applies per platform. | Pacing tests. |
| TT5 | Insights (`video.list` stats) feed the same winners ranking as Instagram, so a TikTok hit can also go to YouTube. | Ranking test with synthetic numbers. |
| TT6 | Captions and hashtags from the existing reach-text library, TikTok length limits as data in `data/platforms/tiktok.json` (source + checked date). | Text tests. |

## Open questions for the user (ask at the start of the TikTok phase)

1. Is the TikTok account a business or a personal (creator) account, and is it public?
2. Start with drafts in the TikTok inbox (one tap each in the app) until the audit passes. OK?
3. How many TikTok posts a day, and the same clips as Instagram or only winners?

## Risks

- The audit can take time or be refused; until then TikTok posting is drafts only.
- The same clip on three platforms is fine for originality on each platform, but repeated footage on one platform is not
  (Phase 6h rules stay per platform).
