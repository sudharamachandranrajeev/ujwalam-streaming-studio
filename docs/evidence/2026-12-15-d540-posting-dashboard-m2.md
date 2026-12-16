# D540 M2 posting dashboard: tests and memory, 2026-12-15

Status:
- Design, tests and memory measurement: done on the developer checkout (below).
- Screenshots: done (headless Microsoft Edge, a throwaway profile; see "Screenshots"). Dark theme only; the light
  themes' amber text was not looked at (UNVERIFIED).
- **UNVERIFIED:** the tray's "Open dashboard" and the studio's "Open dashboard" button opening a real browser (tests
  check the link and a fake spawn; hidden mode never opens a browser), and the installed app.
- Nothing was posted, no platform was called and nothing was registered on this PC.

User request (2026-12-15, M2 of the approved D540 plan): a small local web dashboard served by the same posting
monitor process (no new process, memory-lean), 127.0.0.1 only with a token, pages Now / Queue / Posted / Errors,
Schedule now, Retry and Clear, auto-refresh at most every 5 s and paused while the tab is hidden; "Open dashboard" in
the tray menu and in the studio's Settings > Posting card.

## What was built

- `services/posting/dashboard.mjs`: the server and the state JSON. Started by `monitor.mjs main()` after the monitor
  claims posting; stopped when the monitor ends.
- `services/posting/dashboard/`: `index.html`, `dashboard.css`, `dashboard.js`, `poller.js`. Plain scripts, no CDN,
  only `createElement` and `textContent` (no `innerHTML`). The colours come from `/tokens.css`, built from the
  user's studio theme (`web-theme.mjs tokensCssFor`, the same as the control page). Short transitions only
  (150 and 300 ms).
- Views: **Now** (on / waiting / paused and why, for example "a stream is live"; the next YouTube and Instagram post;
  an upload in progress with its percent and time left from the chain's task file), **Queue** (what is left per
  platform, soonest first, with the time and any waiting reason), **Posted** (the 50 newest, YouTube with a watch
  link), **Errors** (the reason in plain words, Retry and Clear on each row). "Schedule now" and "Retry failed" sit
  at the top.
- Actions call the same chain functions as the studio's card: `requestScheduleNow` (with its 5-minute cooldown),
  `retryFailedUploads` + `retryFailedInstagram`, the upload queue's `retryNow`, `queueInstagramNow`,
  `removeQueueItem`, and the Instagram queue's drop. Write actions run only on a click (D332, no confirm). With
  posting off, all of them are refused. Schedule now, Retry failed and Retry are refused while a stream is live or
  starting, or when the live state cannot be read (the monitor's own `liveView`, fail closed). Clear is not live-gated,
  the same as the studio's Remove.
- Tray: the existing "Open dashboard" menu item (`open` on the monitor's stdin) now opens the dashboard's one-time
  link in the default browser (`explorer.exe <url>`, `windowsHide`; rundll32 was dropped after the security review: it
  is a LOLBin that security tools flag). If the dashboard is not up, or opening fails, it opens the studio (the M1
  behaviour; `monitor.mjs openDashboardOr`). No C++ change.
- While a stream is live or starting, or the live state is unknown, or posting is off, the page shows Schedule now,
  Retry failed and every row's Retry as disabled with the reason as visible text (a banner under the header and a
  line in Errors); Clear stays on. The state JSON carries `now.blocked` from the same live check the actions use.
- Studio: `GET ui/api/posts/dashboard-link` hands over the one-time link only while the monitor record is alive.
  Settings > Posting & growth has an "Open dashboard" row with its own busy text, result line and Retry. The link is
  never logged or shown.

## Security

Hardened after the security review of b8697722 (same day; items 1-9 of that review).

- Listens on `127.0.0.1`, port 0 (a random free port). The port, the monitor's pid and a one-time link code are
  written to `<data>\posting\dashboard.json` (mode 0600). Windows ignores the mode: the file is protected only by
  the data folder's ACL (normally the user's profile). The token is never written to any file or log. A file left
  by an earlier monitor is removed before the new one listens.
- The studio hands out the link only when the file's pid is the posting monitor's owner-record pid, that pid is
  running (`pidAliveOs` by default) and the code is at most 2 minutes old. The monitor writes a fresh code every
  minute and on each tray "Open dashboard"; a code works once.
- A random 32-byte token per monitor start, for the `x-ujwalam-token` header (tests, tools). The browser gets a
  separate random session id (never the token) in the cookie `ujw_dash_<port>` (HttpOnly, SameSite=Strict, Path=/;
  the port is in the name because browsers do not separate cookies by port). Every cookie of that name is checked;
  at most 8 sessions are kept. Everything is compared in constant time.
- A Host header other than `127.0.0.1:<port>` or `localhost:<port>` gets 421 (DNS rebinding). A `Sec-Fetch-Site`
  other than `same-origin` or `none` gets 403. Any method other than GET and POST gets 405 before the auth check,
  and there are no CORS headers at all.
- A POST also needs `x-ujwalam-dash: 1` and `content-type: application/json`, and an `Origin`, when sent, must be the
  page's own (CSRF). Bodies over 4 KB get 413 with `connection: close` (checked from `content-length` first, and
  while streaming); the body read always settles. Ids are checked against `^[A-Za-z0-9._-]{1,64}$`.
- Server limits as the studio's server: headers 5 s, request 10 s, header size 8 KB, at most 16 connections, a
  `clientError` handler (400 and close), and after listen a logging `error` handler.
- Row Retry runs the live check first; after it, the row is read, checked and changed with no await in between.
- "Uploading now" shows only upload tasks whose owner process is alive (the chain's upload task now names its owner;
  `tasks.mjs reconcileTask`, D502); an ownerless old file (over 10 minutes) is not shown; time-left samples of
  ended uploads are dropped.
- Headers on every answer: a strict CSP (`default-src 'none'; script-src 'self'; ...; frame-ancestors 'none'`),
  `nosniff`, `no-referrer`, `no-store` and `DENY` framing.

## Tests

`node tools/run-tests.mjs tests/posting-dashboard.test.mjs` (light: in-process servers on 127.0.0.1, temp dirs, a
fixed clock, fake timers; no process started; each test stops its own server in `t.after`). 22 tests, 22 pass
(after the security fixes). Added with them: the browser path (POST with cookie and Origin, no token header), the
cookie is not the token and is named per port, Sec-Fetch-Site, the code's 2-minute limit and refresh timer, the
owner-pid and dead-pid checks with the production `pidAliveOs`, the stale file removed at start, Instagram row
Retry (refused while live, then queued), the body cap (declared and streamed), the server limits and a malformed
request (400), the time-left maths, ownerless and dead-owner upload tasks, `now.blocked`, and the tray fallback
(`openDashboardOr`). Earlier tests:
- auth: no token, a wrong token and a shorter token give 401; a wrong Host (another name, another port) gives 421
  even with the token; `localhost:<port>` works; OPTIONS gives 405; no CORS header on any answer; CSP and no-store
  are present;
- the one-time link: a wrong code gives 403; the right one gives 303 with an HttpOnly SameSite=Strict cookie; the
  cookie opens the page and the JSON; the same link a second time gives 403; the file then holds a new code; a
  dead pid's file is ignored; stop removes the file; the token is not in the file;
- CSRF: a POST without the dashboard header, with another Origin, or with a non-JSON type gives 403;
- the state JSON: Now (on, next post lines, upload progress 25 %), Queue per platform soonest first, Posted newest
  first with the YouTube link, Errors with plain-sentence reasons; a held monitor's reason;
- actions: Schedule now refused while live and while unreadable (nothing written), then a recording-only sink is not
  live, the run-now request is written with `fill`, a second ask gets the cooldown; refused with auto post off and
  with posting off; row Retry refused while live, Clear works while live (YouTube removed, Instagram dropped); Retry
  after the stream; not-failed, unknown, bad platform and bad id; Retry failed for all;
- refresh (poller.js in a vm with fake timers, order not time): one timer at 5 s; no timer and no load while hidden;
  a load at once when shown again; one load at a time; a tab hidden at start loads nothing;
- the tray's open (fake spawn: only a dashboard link, `explorer.exe`, `windowsHide`), the monitor's `view()` and `liveStatus()` (no
  process scan: unreadable), and the studio's `dashboard-link` route (link while the monitor runs, 409 otherwise).

Also run after the fixes: all posting, studio-ui, auto- and instagram test files through `tools/run-tests.mjs`
(71 light, 20 heavy files): 366 tests, 365 pass, 0 fail. `tests/studio-qml-posting.test.mjs` after a studio rebuild
(`build:studio`, BelowNormal, off air): 19 of 19 pass. Full lint: 0 findings.

## Screenshots

Headless Microsoft Edge (`--headless=new`, a throwaway `--user-data-dir` in scratch, deleted after; every Edge
process it started had ended, checked by command line), BelowNormal, a scratch data dir with fake queues (no
platform calls). Desktop 1400x900 and narrow 500x900 (headless Edge does not lay out narrower). Folder:
`C:\AI\Claude\_data\Ujwalam\scratch\m2-shots\` (kept, not committed): `now`, `queue`, `posted`, `errors`,
`now-held-live` and `errors-held-live`, each `-desktop` and `-narrow`.

Fixed after looking at them: cards and rows ran off the right edge at narrow width (grid `min(340px, 100%)`, row
basis, a narrow-width block with less padding and full-width buttons); the "Waiting" amber was too dim (`#e8b84f`);
while live, the write buttons now show as disabled (opacity 0.4, not-allowed cursor) with the reason as text, and
the banner lines up with the cards.

## Second security re-review (after 73a46c46)

- Link codes: each stays valid until its own time + 2 min (used once), so a click spanning a refresh works; the
  timer ticks every 30 s and writes a new code when the newest is 60 s old in either direction (a clock moved back);
  the studio hands out a code only with at least 30 s left.
- Session cookie: Max-Age 12 h (the server ends the session at 12 h too); `/open` expires every other
  `ujw_dash_<port>` cookie the browser sent; a header overflow gets 431 with plain words.
- Open in browser: `%SystemRoot%\explorer.exe` by absolute path (an odd SystemRoot falls back to C:\Windows); a
  later spawn error is logged and opens the studio, its notice to the tray.
- Posting off: Clear is disabled too, with the reason; "Clear still works" only while live or unknown.
- A stale upload task says the poster picks the upload up again (`tasks.mjs UPLOAD_STALE_NOTE`).
- Tests: `posting-dashboard` + `task-manager-jobs` 67/67; posting, studio-ui, auto-, instagram, monitor and
  task-manager files via `tools/run-tests.mjs`: 407 tests, 406 pass, 0 fail. Lint of changed files: 0 findings.
  The streamed body-cap test now awaits the response and drops the request; both raw sockets close in `t.after`.
- Screenshot `errors-posting-off-desktop.png` (same folder): banner and Clear disabled read clearly. It first showed
  the header "On: posts go out on time" while posting was off; fixed: the state JSON has `now.headline` (off,
  paused, held, on), the header reads "Off: posting is off (Ujwalam Settings > Features)" and the Now card "Posting
  is off". Tested (`posting-dashboard` 26/26) and the screenshot retaken and checked.

## Final review (same day)

- The studio opener (`studioOpener`) logs a later spawn error instead of ending the monitor (test: fake child emits
  `error`, the monitor goes on).
- A link too old for the studio comes back as `{ tooOld: true }`; the studio says "The dashboard link is being
  renewed. Try again in a few seconds." The refresh timer ticks every 15 s (a quarter of the refresh time). Up to 8
  codes are kept.
- `/open` signing out other dashboards' cookies is accepted and noted in the code.
- Tests: the chunked body-cap test settles once (an error before the answer fails it); the raw-socket tests reject
  on an error before any answer. `posting-dashboard` + `posting-monitor` via `tools/run-tests.mjs`: 95/95. Lint of
  the changed files: 0 findings.

## Memory

Method: as M1. Both runs used `node services/posting/<file> --data-dir <scratch> --no-tray` at BelowNormal priority,
with an empty scratch data dir under `C:\AI\Claude\_data\Ujwalam\scratch\m2`, `Get-Process` `WorkingSet64` and
`PrivateMemorySize64`, MB = 2^20 bytes. The M1 run used the monitor file of commit 0dd12a42 (a temporary copy
next to it, removed after). This is the monitor alone, without the tray's working-set trim, so the numbers are
comparable with M1's "B" row (71 MB WS, 30 MB private), not with the 41-49 MB trimmed pair.

| Run | Working set | Private bytes |
|---|---|---|
| M1 monitor (0dd12a42), idle 40 s | 70.4 MB | 28.5 MB |
| M2 monitor + dashboard listening, idle 40 s (first run) | 72.6 MB | 29.9 MB |
| M2, the same after opening the page (6 files) and 12 polls of `/api/state` 5 s apart | 78.4 MB | 33.5 MB |
| M2 with the theme read raw (final code), idle 40 s | 72.4 MB | 29.7 MB |
| M2 final, after the page and 12 polls | 78.2 MB | 33.4 MB |

- The dashboard costs about 2 MB of working set (about 1.2 MB private) while nobody looks at it.
- With the page open and polling, about 6 MB more (about 4 MB private): the HTTP answers, the queue reads and
  V8's heap growing for them. Reading `settings.json` raw instead of loading the studio's settings module did
  not change this (78.4 vs 78.2 MB), so the growth is the request work itself.
- The tray's working-set trim (every 10 minutes) hands idle pages back to Windows as in M1. The trimmed pair was
  not measured again for M2 (UNVERIFIED; expected about 2 MB above M1's 41-49 MB while the page is closed).
- Script: `measure.ps1` in the scratch folder (not committed, deleted after).
