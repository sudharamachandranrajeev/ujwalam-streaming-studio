// SPDX-License-Identifier: GPL-3.0-or-later
// D473 (SM8): YouTube community post drafts. posts.insert is partner-only, so the app drafts text (+ a card image through
// ffmpeg) and "Open YouTube Studio" copies the text and opens Studio in the default browser. Node stdlib only.
//   createYoutubePosts({ dataDir, profile?, cfg?, nowMs?, copy?, openUrl?, renderStill? }) -> { list(), draft(kind, title?), open(id), remove(id) }
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { socialsLine } from './reach-text.mjs';
import { systemBrowserOpen } from '../platform-connect/index.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const YT_POSTS_CONFIG = path.join(REPO, 'data', 'posting', 'youtube-posts.json');
const CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f]/g;

/** Copies text to the Windows clipboard (clip.exe, no console window, text on stdin: never on the command line).
 *  Linux (D529): wl-copy (wl-clipboard, Wayland) by absolute path, UTF-8 on stdin. */
export function clipboardCopy(text, spawnFn = spawn, platform = process.platform) {
  return new Promise((resolve, reject) => {
    const win = platform === 'win32';
    let p; try { p = spawnFn(win ? 'clip.exe' : '/usr/bin/wl-copy', [], { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] }); } catch (e) { reject(e); return; }
    p.on('error', reject); p.on('close', (c) => (c === 0 ? resolve() : reject(new Error('clip-failed'))));
    if (!win) { p.stdin.end(Buffer.from(text, 'utf8')); return; }
    p.stdin.end(Buffer.from(`﻿${text}`, 'utf16le'));
  });
}

export function createYoutubePosts(opts) {
  const nowMs = opts.nowMs ?? (() => Date.now());
  const cfg = () => opts.cfg ?? JSON.parse(readFileSync(YT_POSTS_CONFIG, 'utf8'));
  const file = path.join(opts.dataDir, 'posting', 'youtube-post-drafts.json');
  const read = () => { try { const j = JSON.parse(readFileSync(file, 'utf8')); return Array.isArray(j?.drafts) ? j.drafts : []; } catch { return []; } };
  const write = (d) => { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(`${file}.tmp`, `${JSON.stringify({ version: 1, drafts: d }, null, 2)}\n`); renameSync(`${file}.tmp`, file); };
  return {
    list: () => read().map((d) => ({ id: d.id, kind: d.kind, text: d.text, image: d.image ?? null, createdAt: d.createdAt })),
    /** kind: live | ended | reel. title: the app's own title of a reel (never chat text). -> the draft */
    async draft(kind, title = '') {
      const c = cfg(); const head = c.kinds[kind];
      if (!head) throw Object.assign(new Error('Unknown post kind.'), { code: 'bad-kind' });
      let s = ''; try { s = socialsLine(opts.profile?.() ?? {}); } catch { s = ''; }
      const t = String(title ?? '').replace(CONTROL, ' ').trim().slice(0, 100);
      const text = [t ? `${head}: ${t}` : head, s].filter(Boolean).join('\n').slice(0, c.textMax);
      const id = `yp-${nowMs()}`; let image = null;
      if (opts.renderStill) { const out = path.join(opts.dataDir, 'posting', 'story-tmp', `${id}.png`); mkdirSync(path.dirname(out), { recursive: true }); try { if (await opts.renderStill({ out, text: head })) image = out; } catch { image = null; } }
      const d = [...read(), { id, kind, text, image, createdAt: new Date(nowMs()).toISOString() }].slice(-c.draftsMax); write(d);
      return { id, kind, text, image };
    },
    /** One click: copies the text, opens YouTube Studio. -> { copied, opened } (a failure of one does not stop the other) */
    async open(id) {
      const d = read().find((x) => x.id === id); if (!d) throw Object.assign(new Error('That draft is gone.'), { code: 'not-found' });
      const copy = opts.copy ?? clipboardCopy; const openUrl = opts.openUrl ?? systemBrowserOpen;
      const copied = await Promise.resolve(copy(d.text)).then(() => true, () => false);
      const opened = await Promise.resolve(openUrl(cfg().studioUrl)).then(() => true, () => false);
      return { copied, opened };
    },
    remove(id) { const d = read(); const n = d.filter((x) => x.id !== id); if (n.length === d.length) return false; write(n); return true; },
  };
}
