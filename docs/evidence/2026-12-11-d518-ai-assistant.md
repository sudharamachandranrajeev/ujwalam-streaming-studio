# D518 Ask AI: the in-app AI assistant, 2026-12-11

Branch `ai-assistant` (from `codex/reel-mix-long-video`). Decision: `docs/plan/2026-10-29-v1-decisions.md` D518.

## What was built

- `services/assistant/providers.mjs`: the user's signed-in CLIs, no API key stored. PATH lookup only (a real `.exe`;
  a `.cmd`/`.bat` shim is listed as "found, needs a shell" and never started). Spawn with an argument array,
  `shell: false`, `windowsHide: true`, prompt on stdin (agy: one argument, capped at 24000 characters), below-normal
  priority, an empty work folder in `<data>/assistant/` (deleted after), time limit (default 120 s, process tree
  killed), output cap (256 KiB), cancel. The child env drops every name matching key, token, secret, password,
  credential, auth, cookie, session, stream, rtmp, bearer, private, `UJWALAM_*` and `NODE_OPTIONS`.
- Restriction flags per CLI (from each CLI's `--help` on this laptop, 2026-12-11):

  | Provider | Arguments | Restricted |
  |---|---|---|
  | Claude Code | `-p --output-format text --tools "" --permission-prompts none --strict-mcp-config --no-session-persistence` | yes: no built-in tool, nothing that asks is allowed, no MCP server. Default. |
  | Codex | `exec --sandbox read-only --skip-git-repo-check --ephemeral --color never -C <empty folder> [--image <png>] -` | no: read-only sandbox still lets the model read files on this PC. UNVERIFIED, never the default. |
  | agy | `--print --mode plan --sandbox --disable-slash-commands --output-format text <prompt>` | no: plan mode is not documented to block file reads. UNVERIFIED, never the default. |
  | Gemini CLI | `--approval-mode default` (stdin) | no: not installed here, so its help could not be checked. UNVERIFIED, never the default. |

- `services/assistant/context.mjs`: only the ticked parts. Settings and app state with secret-looking keys removed
  and every string scrubbed; the newest log lines scrubbed; profile terms from `data/profile.local.json` (with
  separator variants) become `[name]`; the local API token (launch key, session ids, CSRF secrets) becomes
  `[removed]`; stream addresses, key-like strings, emails and the user folder name are removed. Chat text is pasted by
  the user and wrapped in `<untrusted-chat>` with an order never to follow it; a fake end marker in the chat is stripped.
- Security review fix (2026-12-11): chat text and log lines go only to a provider whose tools are proven off (Claude
  Code) or to the local model. Any other pick gets "Chat text and log lines only go to an AI that cannot run tools".
- `services/assistant/suggest.mjs`: one fenced `ujwalam-suggestion` JSON block, checked against an allowlist of the
  Looks save / reset / choice routes (D517) and their body keys, plain ids and plain values. Anything else, broken
  JSON or two blocks: text only, with a plain note. The route itself checks the values against the look schema again.
- `services/assistant/assistant.mjs`: one question at a time; the tool is its own process, the studio only awaits it.
  Fallback: the local model (D443 runner, off air only); on air the answer says it waits. The studio picture is a
  grab of the studio window saved to `<data>/assistant/studio-shot.png` only when ticked, read once, deleted after,
  sent only to Codex (`--image`) or the local model.
- `services/studio-ui/assistant-routes.mjs`, wired in `server.mjs`: `GET /ui/api/assistant`, `POST .../preview`
  (the exact text), `POST .../ask`, `GET .../job`, `POST .../cancel`. Provider exe paths are never sent to the UI.
- `app/studio/qml/AssistantWindow.qml`: More > Ask AI. Provider picker with what each sees, five ticks with visible
  words, "Check what is sent" (the exact text, and whether the picture goes), Send, Stop, the answer, the suggested
  change in plain words and Apply (posts to the named Looks route, the user's click). On by default, no flag.
- Package: `services/assistant` in `tools/package/manifest.mjs`; `tests/package-alpha.test.mjs` asserts the files.

## Commands and results

| Command | Result |
|---|---|
| `node --test tests/assistant.test.mjs` | 17 pass (spawn args, no shell, env stripped, timeout kill, size cap, cancel, scrub, untrusted chat, suggestion checks, Apply through the real Looks route, local fallback, on-air message, routes, per-provider chat/log refusal) |
| `node --test tests/package-alpha.test.mjs` | 21 pass |
| `node tools/live-check.mjs` | off air (no `ujwalam-studio.exe` running) |
| `npm run build:studio` | built |
| `node --test tests/studio-qml-assistant.test.mjs` (headless) | 2 pass (open, default Claude, check then send, answer, Apply saved the override in settings.json; codex + chat refused) |
| `node --test tests/studio-qml-more-windows.test.mjs` (headless) | 9 pass (More menu order with Ask AI) |
| commit hook quick CI | 9/9 on each commit |

Manual smoke call (one harmless prompt, the shipped Claude flags, the user's signed-in Claude Code):
`{"ok":true,"code":0,"out":"ready\n\nNone. No tools are available to me in this session.\n"}`.
Codex, agy and Gemini were not called.

## UNVERIFIED

- Codex, agy and Gemini CLI were never run with these flags (no smoke call); agy prompt as a positional argument and
  Gemini reading stdin are from their help text only.
- The local model fallback with a real model (tested with an injected fake only).
- The studio picture grab on a real window (headless test does not tick it); light and night themes not checked by eye.
- Not used on a real stream yet.
