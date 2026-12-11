// SPDX-License-Identifier: GPL-3.0-or-later
// D518 Ask AI: the routes of the studio's assistant window. A requested feature: on, no flag. Nothing here writes a
// setting, goes live or posts: an answer may carry one checked suggestion (services/assistant/suggest.mjs), and the
// window's Apply button sends it to the Looks route it names, as the Looks pages do (the user's click, D332).
//   GET  /ui/api/assistant          -> { providers, default, local, shotFile, job }
//   POST /ui/api/assistant/preview  {question, provider, include: {settings, state, logs, chat, screenshot}, chat}
//        -> { previewId, text, parts, picture: "sent"|"not-sent"|"none" }: exactly what would be sent
//   POST /ui/api/assistant/ask      {previewId} -> { ok, job } | { error: busy|bad-params|expired }
//        sends the text kept under previewId (the previewed text, byte for byte); a preview lives PREVIEW_TTL_MS, one use
//   GET  /ui/api/assistant/job      -> { job }
//   POST /ui/api/assistant/cancel   -> { ok }
//   POST /ui/api/assistant/close    -> { ok }: the window closed; kept previews and any studio picture are dropped
// Untrusted text (security reviews 2026-12-11): chat text and logs only go to a provider whose tools are proven off
// (Claude Code) or the local model. Every other provider gets settings and state as numbers and on/off values only, under
// plain keys: no text of any kind (task or clip titles, alert words, names) reaches a tool that could act on it.
// The picture: the window saves a grab of the studio to shotFile (in the user's data folder) only when "A picture of
// the studio" is ticked. /preview reads it into memory and deletes the file at once, sent or not; the picture then
// lives only with its preview (one use, PREVIEW_TTL_MS). shotFile is an absolute path in the user's data folder; it only
// goes to the studio window over the local, signed-in session, never into a prompt.
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { open, readdir, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { createAssistant } from '../assistant/assistant.mjs';
import { buildPrompt, scrubberFor } from '../assistant/context.mjs';
import { PROVIDERS, defaultProvider, maySeeUntrusted } from '../assistant/providers.mjs';

export const ASSISTANT_ROUTES = Object.freeze(['/ui/api/assistant', '/ui/api/assistant/preview', '/ui/api/assistant/ask', '/ui/api/assistant/job',
  '/ui/api/assistant/cancel', '/ui/api/assistant/close']);
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const MAX_SHOT = 8 * 1024 * 1024;
export const PREVIEW_TTL_MS = 10 * 60 * 1000;
const LOG_TAIL = 64 * 1024;

export const ASSISTANT_ERROR_TEXT = Object.freeze({
  'bad-params': 'That request was not understood.',
  busy: 'A question is still being answered. Wait for it or click Stop.',
  'bad-provider': 'That AI is not known.',
  'no-question': 'Type a question first.',
  'needs-restricted': 'Chat text and log lines only go to an AI that cannot run tools: Claude or the local model. Untick them or pick one of those.',
  expired: 'Click "Check what is sent" again first.',
});

export const LOCAL_SEES = 'Your question, the parts you tick and the studio picture if ticked. Runs on this PC, after the stream only.';

/** The last 64 KiB of the newest text log in <logsDir>, or ''. Reads only that tail (no whole-file read). */
export async function newestLog(logsDir) {
  try {
    let best = null;
    for (const f of await readdir(logsDir)) {
      if (!/\.(log|txt|jsonl)$/i.test(f)) continue;
      const full = path.join(logsDir, f);
      const st = await stat(full);
      if (st.isFile() && (!best || st.mtimeMs > best.t)) best = { f: full, t: st.mtimeMs, size: st.size };
    }
    if (!best) return '';
    const fh = await open(best.f, 'r');
    try {
      const len = Math.min(LOG_TAIL, best.size);
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, best.size - len);
      return buf.toString('utf8');
    } finally { await fh.close(); }
  } catch { return ''; }
}

const PLAIN_KEY = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
/** Pure: only number and on/off values under plain keys, nested; every string, and any key that is not plain, dropped. */
export function numbersOnly(v, depth = 0) {
  if (depth > 8) return undefined;
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'boolean') return v;
  if (Array.isArray(v)) { const a = v.slice(0, 50).map((x) => numbersOnly(x, depth + 1)).filter((x) => x !== undefined); return a.length ? a : undefined; }
  if (isPlain(v)) {
    const out = {};
    for (const [k, x] of Object.entries(v)) { if (!PLAIN_KEY.test(k)) continue; const y = numbersOnly(x, depth + 1); if (y !== undefined) out[k] = y; }
    return Object.keys(out).length ? out : undefined;
  }
  return undefined;
}

/**
 * opts: { dataDir, profileFile?, apiTokens: () => string[], settings: () => object, state: () => object|null,
 *   logsDir?, assistant?, detect?, run?, localAsk?, now? }
 */
export function createAssistantRoutes(opts) {
  const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
  const err = (res, code, e) => json(res, code, { error: e, text: ASSISTANT_ERROR_TEXT[e] ?? ASSISTANT_ERROR_TEXT['bad-params'] });
  const assistant = opts.assistant ?? createAssistant({ dataDir: opts.dataDir, detect: opts.detect, run: opts.run, localAsk: opts.localAsk, log: opts.log });
  const shotFile = path.join(opts.dataDir, 'assistant', 'studio-shot.png');
  const logsDir = opts.logsDir ?? path.join(opts.dataDir, 'logs');
  const now = opts.now ?? Date.now;
  const previews = new Map(); // id -> { provider, text, image, at }
  const profile = () => { try { return opts.profileFile && existsSync(opts.profileFile) ? JSON.parse(readFileSync(opts.profileFile, 'utf8')) : null; } catch { return null; } };
  const providers = () => assistant.providers().map(({ exe, ...p }) => p); // the exe path holds the user's folder name
  const dropShot = () => rmSync(shotFile, { force: true });
  const prune = () => { for (const [k, v] of previews) if (now() - v.at > PREVIEW_TTL_MS) previews.delete(k); };

  function parse(body) {
    if (!isPlain(body) || typeof body.question !== 'string' || typeof body.provider !== 'string') return null;
    const inc = isPlain(body.include) ? body.include : {};
    const on = (k) => inc[k] === true;
    if (body.chat !== undefined && typeof body.chat !== 'string') return null;
    return { question: body.question, provider: body.provider, settings: on('settings'), state: on('state'), logs: on('logs'),
      chat: on('chat') ? (body.chat ?? '') : null, screenshot: on('screenshot') };
  }
  // the picture can show chat and names on screen: free text too, so only for a provider that may see untrusted text
  const canSeePicture = (id) => maySeeUntrusted(id) && (id === 'local' || PROVIDERS.find((p) => p.id === id)?.images === true);
  /** The studio picture as PNG bytes, read once; the file is always deleted. */
  function takeShot(q) {
    try {
      if (!q.screenshot || !canSeePicture(q.provider) || !existsSync(shotFile)) return null;
      const st = statSync(shotFile);
      if (!st.isFile() || st.size > MAX_SHOT) return null;
      const b = readFileSync(shotFile);
      return b[0] === 0x89 && b[1] === 0x50 ? b : null; // PNG only
    } catch { return null; } finally { dropShot(); }
  }
  async function promptOf(q, image) {
    const scrub = scrubberFor({ profile: profile(), apiToken: opts.apiTokens?.() ?? [] });
    const trusted = maySeeUntrusted(q.provider);
    const pick = (fn) => { let v; try { v = fn?.() ?? {}; } catch { v = {}; } return trusted ? v : (numbersOnly(v) ?? {}); };
    const settings = q.settings ? pick(opts.settings) : null;
    const state = q.state ? pick(opts.state) : null;
    return buildPrompt({ question: q.question, settings, state, logs: q.logs ? await newestLog(logsDir) : null, chat: q.chat, screenshot: image !== null }, scrub);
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
    if (route === '/ui/api/assistant/close') { previews.clear(); dropShot(); json(res, 200, { ok: true }); return true; }
    prune();
    if (route === '/ui/api/assistant/ask') {
      const id = isPlain(body) && typeof body.previewId === 'string' ? body.previewId : null;
      const pv = id ? previews.get(id) : null;
      if (!pv) { err(res, 400, id ? 'expired' : 'bad-params'); return true; }
      const r = assistant.ask({ providerId: pv.provider, prompt: pv.text, imagePng: pv.image });
      if (!r.ok) { err(res, r.error === 'busy' ? 409 : 400, r.error); return true; }
      previews.delete(id); // one use
      json(res, 200, { ok: true, job: r.job });
      return true;
    }
    // preview
    const q = parse(body);
    if (!q) { dropShot(); err(res, 400, 'bad-params'); return true; }
    if (!q.question.trim()) { dropShot(); err(res, 400, 'no-question'); return true; }
    if (q.provider !== 'local' && !PROVIDERS.some((p) => p.id === q.provider)) { dropShot(); err(res, 400, 'bad-provider'); return true; }
    if ((q.chat !== null || q.logs) && !maySeeUntrusted(q.provider)) { dropShot(); err(res, 400, 'needs-restricted'); return true; }
    const image = takeShot(q);
    const p = await promptOf(q, image);
    const previewId = randomUUID();
    previews.set(previewId, { provider: q.provider, text: p.text, image, at: now() });
    json(res, 200, { previewId, text: p.text, parts: p.parts, picture: !q.screenshot ? 'none' : image ? 'sent' : 'not-sent' });
    return true;
  }

  return { handle, assistant, shotFile };
}

/** The local model fallback (D443): a JSON answer { answer } from the runner, off air only. Stop ends the model run. */
export function localAskVia(makeRunner, { timeoutMs = 120000 } = {}) {
  let runner = null;
  return async ({ prompt, image, signal }) => {
    const { chatJson } = await import('../local-model/runner.mjs');
    runner ??= await makeRunner();
    if (signal?.aborted) return '';
    const onStop = () => runner.stop();
    signal?.addEventListener('abort', onStop, { once: true });
    try {
      const images = image && existsSync(image) ? [readFileSync(image)] : [];
      const schema = { type: 'object', additionalProperties: false, required: ['answer'], properties: { answer: { type: 'string' } } };
      const out = await runner.withModel((m) => chatJson({ url: m.url, prompt: `${prompt}\n\nAnswer as JSON: {"answer": "<your answer, the suggestion block inside it if any>"}`, images, schema, maxTokens: 1500, timeoutMs }));
      return typeof out?.answer === 'string' ? out.answer : '';
    } finally { signal?.removeEventListener('abort', onStop); }
  };
}
