# D540 M2 posting dashboard: tests and memory, 2026-12-15

Status:
- Design, tests and memory measurement: done on the developer checkout (below).
- **UNVERIFIED:** screenshots of the pages. No headless browser is installed in the repo (no Playwright or Puppeteer
  in `node_modules`), so no page was rendered and looked at. The page structure, the safe DOM and the JSON it reads
  are tested; the look is not.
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
  link in the default browser (`rundll32 url.dll,FileProtocolHandler`, `windowsHide`). If the dashboard is not up, it
  opens the studio (the M1 behaviour). No C++ change.
- Studio: `GET ui/api/posts/dashboard-link` hands over the one-time link only while the monitor record is alive.
  Settings > Posting & growth has an "Open dashboard" row with its own busy text, result line and Retry. The link is
  never logged or shown.

## Security

- Listens on `127.0.0.1`, port 0 (a random free port). The port and a one-time link code are written to
  `<data>\posting\dashboard.json` (mode 0600). On Windows the mode is ignored; the file is in the user's data folder,
  whose ACL (the user's profile) keeps other users out. The session token is never written to any file or log.
- A random 32-byte token per monitor start. Every request needs it: either the `x-ujwalam-token` header or the
  `ujw_dash` cookie (HttpOnly, SameSite=Strict, Path=/). The cookie is set by `GET /open?c=<code>`, and the code
  is replaced after each use, so a link works once. Tokens and codes are compared in constant time.
- A Host header other than `127.0.0.1:<port>` or `localhost:<port>` gets 421 (DNS rebinding). Any method other than
  GET and POST gets 405 before the auth check, and there are no CORS headers at all.
- A POST also needs `x-ujwalam-dash: 1` and `content-type: application/json`, and an `Origin`, when sent, must be the
  page's own (CSRF). Bodies are capped at 4 KB. Ids are checked against `^[A-Za-z0-9._-]{1,64}$`.
- Headers on every answer: a strict CSP (`default-src 'none'; script-src 'self'; ...; frame-ancestors 'none'`),
  `nosniff`, `no-referrer`, `no-store` and `DENY` framing.

## Tests

`node tools/run-tests.mjs tests/posting-dashboard.test.mjs` (light: in-process servers on 127.0.0.1, temp dirs, a
fixed clock, fake timers; no process started):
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
- the tray's open (fake spawn: only a dashboard link, `windowsHide`), the monitor's `view()` and `liveStatus()` (no
  process scan: unreadable), and the studio's `dashboard-link` route (link while the monitor runs, 409 otherwise).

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
