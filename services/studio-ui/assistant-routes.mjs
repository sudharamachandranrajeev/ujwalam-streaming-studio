// SPDX-License-Identifier: GPL-3.0-or-later
// D518 Ask AI: the routes of the studio's assistant window. A requested feature: on, no flag. Nothing here writes a
// setting, goes live or posts: an answer may carry one checked suggestion (services/assistant/suggest.mjs), and the
// window's Apply button sends it to the Looks route it names, as the Looks pages do (the user's click, D332).
//   GET  /ui/api/assistant          -> { providers, default, local, shotFile, job }
//   POST /ui/api/assistant/preview  {question, provider, include: {settings, state, logs, chat, screenshot}, chat}
//        -> { text, parts, picture: "sent"|"not-sent"|"none" }: exactly what would be sent
//   POST /ui/api/assistant/ask      (same body) -> { ok, job } | { error: busy|bad-params|bad-provider|needs-restricted }
// Chat text and logs only go to a provider whose tools are proven off (Claude) or the local model.
//   GET  /ui/api/assistant/job      -> { job }
//   POST /ui/api/assistant/cancel   -> { ok }
// The picture: the window saves a grab of the studio to shotFile (in the user's data folder) only when "A picture of
// the studio" is ticked; it is read for this one question and deleted, sent or not.
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { createAssistant } from '../assistant/assistant.mjs';
import { buildPrompt, scrubberFor } from '../assistant/context.mjs';
import { PROVIDERS, defaultProvider, maySeeUntrusted } from '../assistant/providers.mjs';

export const ASSISTANT_ROUTES = Object.freeze(['/ui/api/assistant', '/ui/api/assistant/preview', '/ui/api/assistant/ask', '/ui/api/assistant/job', '/ui/api/assistant/cancel']);
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const MAX_SHOT = 8 * 1024 * 1024;

export const ASSISTANT_ERROR_TEXT = Object.freeze({
  'bad-params': 'That request was not understood.',
  busy: 'A question is still being answered. Wait for it or click Stop.',
  'bad-provider': 'That AI is not known.',
  'no-question': 'Type a question first.',
  'needs-restricted': 'Chat text and log lines only go to an AI that cannot run tools: Claude or the local model. Untick them or pick one of those.',
});

export const LOCAL_SEES = 'Your question, the parts you tick and the studio picture if ticked. Runs on this PC, after the stream only.';

/** The newest log file's last lines in <logsDir> (text logs only), or ''. */
export function newestLog(logsDir) {
  try {
    const files = readdirSync(logsDir).filter((f) => /\.(log|txt|jsonl)$/i.test(f)).map((f) => path.join(logsDir, f))
      .map((f) => ({ f, t: statSync(f).mtimeMs, size: statSync(f).size })).sort((a, b) => b.t - a.t);
    if (!files.length) return '';
    const buf = readFileSync(files[0].f);
    return buf.subarray(Math.max(0, buf.length - 64 * 1024)).toString('utf8');
  } catch { return ''; }
}

/**
 * opts: { dataDir, profileFile?, apiTokens: () => string[], settings: () => object, state: () => object|null,
 *   logsDir?, assistant?, detect?, run?, localAsk? }
 */
export function createAssistantRoutes(opts) {
  const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
  const err = (res, code, e) => json(res, code, { error: e, text: ASSISTANT_ERROR_TEXT[e] ?? ASSISTANT_ERROR_TEXT['bad-params'] });
  const assistant = opts.assistant ?? createAssistant({ dataDir: opts.dataDir, detect: opts.detect, run: opts.run, localAsk: opts.localAsk, log: opts.log });
  const shotFile = path.join(opts.dataDir, 'assistant', 'studio-shot.png');
  const logsDir = opts.logsDir ?? path.join(opts.dataDir, 'logs');
  const profile = () => { try { return opts.profileFile && existsSync(opts.profileFile) ? JSON.parse(readFileSync(opts.profileFile, 'utf8')) : null; } catch { return null; } };
  const providers = () => assistant.providers().map(({ exe, ...p }) => p); // the exe path holds the user's folder name

  function parse(body) {
    if (!isPlain(body) || typeof body.question !== 'string' || typeof body.provider !== 'string') return null;
    const inc = isPlain(body.include) ? body.include : {};
    const on = (k) => inc[k] === true;
    if (body.chat !== undefined && typeof body.chat !== 'string') return null;
    return { question: body.question, provider: body.provider, settings: on('settings'), state: on('state'), logs: on('logs'),
      chat: on('chat') ? (body.chat ?? '') : null, screenshot: on('screenshot') };
  }
  function canSeePicture(id) { return id === 'local' || PROVIDERS.find((p) => p.id === id)?.images === true; }
  function promptOf(q) {
    const scrub = scrubberFor({ profile: profile(), apiToken: opts.apiTokens?.() ?? [] });
    let settings = null; let state = null;
    if (q.settings) { try { settings = opts.settings?.() ?? {}; } catch { settings = {}; } }
    if (q.state) { try { state = opts.state?.() ?? {}; } catch { state = {}; } }
    const picture = q.screenshot && canSeePicture(q.provider) && existsSync(shotFile);
    return buildPrompt({ question: q.question, settings, state, logs: q.logs ? newestLog(logsDir) : null, chat: q.chat, screenshot: picture }, scrub);
  }
  function takeShot(q) {
    try {
      if (!q.screenshot || !existsSync(shotFile)) return null;
      if (!canSeePicture(q.provider)) return null;
      const st = statSync(shotFile);
      if (!st.isFile() || st.size > MAX_SHOT) return null;
      const b = readFileSync(shotFile);
      return b[0] === 0x89 && b[1] === 0x50 ? b : null; // PNG only
    } catch { return null; } finally { rmSync(shotFile, { force: true }); }
  }

  async function handle(method, route, body, res) {
    if (!ASSISTANT_ROUTES.includes(route)) return false;
    if (method === 'GET' && route === '/ui/api/assistant') {
      const list = providers();
      json(res, 200, { providers: list, default: defaultProvider(list) ?? 'local', local: { id: 'local', name: 'Local model (this PC)', sees: LOCAL_SEES }, shotFile, job: assistant.job() });
      return true;
    }
    if (method === 'GET' && route === '/ui/api/assistant/job') { json(res, 200, { job: assistant.job() }); return true; }
    if (method !== 'POST') return false;
    if (route === '/ui/api/assistant/cancel') { json(res, 200, { ok: assistant.cancel() }); return true; }
    const q = parse(body);
    if (!q) { err(res, 400, 'bad-params'); return true; }
    if (!q.question.trim()) { err(res, 400, 'no-question'); return true; }
    if (q.provider !== 'local' && !PROVIDERS.some((p) => p.id === q.provider)) { err(res, 400, 'bad-provider'); return true; }
    // viewer chat and logs are untrusted text: never to an AI whose tools are not proven off (security review 2026-12-11)
    if ((q.chat !== null || q.logs) && !maySeeUntrusted(q.provider)) { err(res, 400, 'needs-restricted'); return true; }
    const p = promptOf(q);
    const picture = !q.screenshot ? 'none' : p.parts.includes('screenshot') ? 'sent' : 'not-sent';
    if (route === '/ui/api/assistant/preview') { json(res, 200, { text: p.text, parts: p.parts, picture }); return true; }
    // ask
    const r = assistant.ask({ providerId: q.provider, prompt: p.text, imagePng: takeShot(q) });
    if (!r.ok) { err(res, r.error === 'busy' ? 409 : 400, r.error); return true; }
    json(res, 200, { ok: true, job: r.job, picture });
    return true;
  }

  return { handle, assistant, shotFile };
}

/** The local model fallback (D443): a JSON answer { answer } from the runner, off air only. */
export function localAskVia(makeRunner) {
  let runner = null;
  return async ({ prompt, image }) => {
    const { chatJson } = await import('../local-model/runner.mjs');
    runner ??= await makeRunner();
    const images = image && existsSync(image) ? [readFileSync(image)] : [];
    const schema = { type: 'object', additionalProperties: false, required: ['answer'], properties: { answer: { type: 'string' } } };
    const out = await runner.withModel((m) => chatJson({ url: m.url, prompt: `${prompt}\n\nAnswer as JSON: {"answer": "<your answer, the suggestion block inside it if any>"}`, images, schema, maxTokens: 1500 }));
    return typeof out?.answer === 'string' ? out.answer : '';
  };
}
