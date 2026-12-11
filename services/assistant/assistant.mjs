// SPDX-License-Identifier: GPL-3.0-or-later
// D518 AI assistant: one question at a time, off the stream's critical path. The provider runs as its own process at
// below-normal priority (providers.mjs); this queue only awaits it, so nothing in the studio waits on an answer. The
// user can cancel; a cancelled or timed-out tool is killed with its process tree.
//
// Fallback: when the picked tool gives no answer (not installed, failed, timed out, empty), the local model (D443,
// services/local-model/runner.mjs) is asked instead. It runs off air only (6 GB VRAM): while live the answer says so.
// The picture of the studio is written to the user's data folder only for this one question and deleted after it.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { MAX_ARG_PROMPT, PROVIDERS, childEnv, detectProviders, providerArgs, runCli } from './providers.mjs';
import { parseAnswer } from './suggest.mjs';

const REASON_TEXT = {
  timeout: 'took too long and was stopped',
  'too-big': 'sent too much text and was stopped',
  spawn: 'could not be started',
  exit: 'stopped with an error (is it signed in?)',
  empty: 'gave an empty answer',
  'not-installed': 'is not installed',
  'too-long': 'cannot take a question this long',
};

/**
 * opts: { dataDir, detect?: () => providers list, run?: runCli, localAsk?: async ({ prompt, image }) => answer text
 *   (throws { code, message } when it cannot), timeoutMs?, maxBytes?, log? }
 */
export function createAssistant(opts) {
  const log = opts.log ?? (() => {});
  const detect = opts.detect ?? (() => detectProviders());
  const run = opts.run ?? runCli;
  const work = path.join(opts.dataDir, 'assistant');
  let job = null; // { id, state: running|done|failed|cancelled, provider, used, answer, suggestion, refused, error, started, ac }

  const view = (j) => (j ? { id: j.id, state: j.state, provider: j.provider, used: j.used, text: j.text ?? '', suggestion: j.suggestion ?? null,
    refused: j.refused ?? null, error: j.error ?? null, note: j.note ?? null, started: j.started } : null);

  async function viaCli(p, prompt, image, signal) {
    const meta = PROVIDERS.find((x) => x.id === p.id);
    if (!p.installed || !p.exe) return { ok: false, why: 'not-installed' };
    if (meta.promptVia === 'arg' && prompt.length > MAX_ARG_PROMPT) return { ok: false, why: 'too-long' };
    const dir = path.join(work, `run-${randomUUID()}`);
    mkdirSync(dir, { recursive: true });
    try {
      const args = providerArgs(p.id, { workDir: dir, image: meta.images ? image : null, prompt });
      const r = await run({ exe: p.exe, args, stdin: meta.promptVia === 'stdin' ? prompt : '', cwd: dir, env: childEnv(), signal,
        timeoutMs: opts.timeoutMs, maxBytes: opts.maxBytes });
      if (r.reason === 'cancelled') return { ok: false, why: 'cancelled' };
      if (!r.ok) { log(`assistant: ${p.id} ${r.reason} (exit ${r.code})`); return { ok: false, why: r.reason ?? 'exit' }; }
      const text = r.out.trim();
      return text ? { ok: true, text } : { ok: false, why: 'empty' };
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  async function go(j, { providerId, prompt, imagePng }) {
    let image = null;
    try {
      if (imagePng) { mkdirSync(work, { recursive: true }); image = path.join(work, `shot-${j.id}.png`); writeFileSync(image, imagePng); }
      const list = detect();
      const p = list.find((x) => x.id === providerId);
      let notes = [];
      if (p) {
        const r = await viaCli(p, prompt, image, j.ac.signal);
        if (j.ac.signal.aborted) return;
        if (r.ok) return finish(j, p.id, r.text);
        notes.push(`${p.name} ${REASON_TEXT[r.why] ?? 'gave no answer'}.`);
      }
      if (opts.localAsk) {
        try {
          const text = await opts.localAsk({ prompt, image, signal: j.ac.signal });
          if (j.ac.signal.aborted) return;
          if (typeof text === 'string' && text.trim()) { j.note = notes.length ? `${notes.join(' ')} The local model answered instead.` : null; return finish(j, 'local', text.trim()); }
          notes.push('The local model gave an empty answer.');
        } catch (e) {
          if (j.ac.signal.aborted) return;
          notes.push(e?.code === 'on-air' ? 'The local model waits until the stream and recording stop.' : `The local model could not answer (${String(e?.message ?? e).slice(0, 160)}).`);
        }
      }
      j.state = 'failed'; j.error = `No AI answered. ${notes.join(' ')}`.trim();
    } catch (e) {
      j.state = 'failed'; j.error = `The question could not be asked (${String(e?.message ?? e).slice(0, 160)}).`;
    } finally { if (image) rmSync(image, { force: true }); }
  }

  function finish(j, used, raw) {
    const a = parseAnswer(raw);
    Object.assign(j, { state: 'done', used, text: a.text, suggestion: a.suggestion, refused: a.refused });
  }

  /** Start one question. -> { ok, job } | { ok: false, error: 'busy'|'bad-provider' } */
  function ask({ providerId, prompt, imagePng = null }) {
    if (job && job.state === 'running') return { ok: false, error: 'busy' };
    if (providerId !== 'local' && !PROVIDERS.some((p) => p.id === providerId)) return { ok: false, error: 'bad-provider' };
    const j = { id: randomUUID(), state: 'running', provider: providerId, used: null, started: Date.now(), ac: new AbortController() };
    job = j;
    j.promise = go(j, { providerId, prompt, imagePng }).catch(() => {});
    return { ok: true, job: view(j) };
  }

  function cancel() {
    if (!job || job.state !== 'running') return false;
    job.state = 'cancelled'; job.error = 'Stopped.'; job.ac.abort();
    return true;
  }

  return { ask, cancel, job: () => view(job), wait: () => job?.promise ?? Promise.resolve(), providers: () => detect() };
}
