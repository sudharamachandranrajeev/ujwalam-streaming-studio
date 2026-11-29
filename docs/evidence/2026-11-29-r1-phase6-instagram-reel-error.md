# R1 phase 6: Instagram Reel `graph-error` (2026-11-29)

Decision: D457. Plan: `docs/plan/2026-11-28-release-1-0-plan.md` Phase 6. Status: code and tests PASS; the real cause
UNVERIFIED until the next failure is logged.

## What the user's data showed (counts only)

| Source | Finding |
|---|---|
| `data/core/posting/instagram-queue.json` | 73 jobs: 51 done, 22 waiting (20 `graph-error`, 1 `rate-limited`, 1 `container-stuck`). Every waiting job has a container id. One posted job needed 3 tries. |
| launcher logs | 73 lines "posting: Instagram: Instagram post failed (graph-error)"; 0 lines with Meta's code, subcode or message. |

Why the reason was lost: `graph()` reduced every error to HTTP status + numeric code on the error object, and the queue
logged only the code. The failures came after the container was made (upload, status read or publish).

## Fixes

- Meta's fields kept on every error (`metaError`, `metaErrorText`): code, subcode, type, message, user title/message,
  fbtrace_id, is_transient (rupload: debug_info retriable/type/message). Cleaned: no URLs, nothing token-like, at most
  200 characters. Logged with the step and kept on the job as `lastError`.
- Classes (`classifyGraphError`): retryable (`graph-transient`, rate limit, container gone), not ready after FINISHED
  (2207027: poll status again with a growing wait, then publish again inside `pollMaxMs`), permanent
  (`media-rejected`: failed at once), needs the user (`reauth-needed`, `not-permitted`, `account-restricted`: waits,
  tries not counted, plain text "Click Connect Instagram again ..."). The subcode list is from Meta's error tables,
  agent knowledge, UNVERIFIED.
- Media limits: none hardcoded; `data/clip/targets.json` already holds the Reel limits (unverified) and the logs do
  not point at the video spec.

## Tests

`node --test tests/posting-instagram-errors.test.mjs` -> 13 pass, 0 fail (recorded-shape Graph and rupload answers
through a fake fetch; no request leaves the process). With posting-instagram, instagram-winners,
studio-ui-posting-instagram, facebook-instagram-live, spoken-chat, spoken-chat-routes: 104 pass, 0 fail.
`posting-instagram.test.mjs`: one expectation changed (HTTP 500 code 2 is now `graph-transient`). Lint: 0 findings.

## Not done here

- No real Graph call was made. Which Meta error the 20 waiting jobs hit is UNVERIFIED; the next failure's log line
  will name it.
