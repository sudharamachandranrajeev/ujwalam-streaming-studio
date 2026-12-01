// SPDX-License-Identifier: GPL-3.0-or-later
// D473: the user's safe Instagram pages (SM13/SM14). Node stdlib only.
//   loadSafeConfig(file)          -> data/posting/safe-pages.json (rules only)
//   createSafePages(dataDir)      -> { list(), add({handle,type,note}), update(id, patch), remove(id), find(handle), creditFor(handle),
//                                      newsSources() }   stored in <data>/posting/safe-pages.json (local only, never committed)
// A handle is stored without the @. Handles and notes are the user's own local data; fixtures use placeholders.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const SAFE_CONFIG = path.join(REPO, 'data', 'posting', 'safe-pages.json');
const HANDLE = /^[A-Za-z0-9._]{1,30}$/;
const CONTROL = /[\u0000-\u001f\u007f<>]/g;

export class SafePageError extends Error { constructor(code, text) { super(text); this.code = code; } }
export const loadSafeConfig = (file = SAFE_CONFIG) => JSON.parse(readFileSync(file, 'utf8'));
export const cleanHandle = (h) => String(h ?? '').trim().replace(/^@/, '');

export function createSafePages(dataDir, { cfg = null, nowMs = () => Date.now() } = {}) {
  const file = path.join(dataDir, 'posting', 'safe-pages.json');
  const c = () => cfg ?? loadSafeConfig();
  const read = () => { try { const j = JSON.parse(readFileSync(file, 'utf8')); return Array.isArray(j?.pages) ? j.pages.filter((p) => p && HANDLE.test(p.handle ?? '')) : []; } catch { return []; } };
  const write = (pages) => { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(`${file}.tmp`, `${JSON.stringify({ version: 1, pages }, null, 2)}\n`); renameSync(`${file}.tmp`, file); };
  function check({ handle, type, note }) {
    const h = cleanHandle(handle);
    if (!HANDLE.test(h)) throw new SafePageError('bad-handle', 'The page name is letters, numbers, dots and underscores, up to 30 characters.');
    if (!c().types.includes(type)) throw new SafePageError('bad-type', `The type is one of: ${c().types.join(', ')}.`);
    const n = String(note ?? '').replace(CONTROL, ' ').trim().slice(0, c().noteMax);
    return { handle: h, type, note: n };
  }
  const idOf = (h) => `sp-${h.toLowerCase()}`;
  return {
    list: () => read().map((p) => ({ id: idOf(p.handle), handle: p.handle, type: p.type, note: p.note ?? '' })),
    add(body) {
      const v = check(body); const pages = read();
      if (pages.length >= c().maxPages) throw new SafePageError('full', 'The list is full. Remove a page to add another.');
      if (pages.some((p) => p.handle.toLowerCase() === v.handle.toLowerCase())) throw new SafePageError('duplicate', 'That page is already in the list.');
      pages.push({ ...v, addedAt: new Date(nowMs()).toISOString() }); write(pages); return idOf(v.handle);
    },
    update(id, patch) {
      const pages = read(); const i = pages.findIndex((p) => idOf(p.handle) === id);
      if (i < 0) throw new SafePageError('not-found', 'That page is not in the list.');
      const v = check({ handle: patch?.handle ?? pages[i].handle, type: patch?.type ?? pages[i].type, note: patch?.note ?? pages[i].note });
      if (pages.some((p, k) => k !== i && p.handle.toLowerCase() === v.handle.toLowerCase())) throw new SafePageError('duplicate', 'That page is already in the list.');
      pages[i] = { ...pages[i], ...v }; write(pages); return idOf(v.handle);
    },
    remove(id) { const pages = read(); const n = pages.filter((p) => idOf(p.handle) !== id); if (n.length === pages.length) return false; write(n); return true; },
    find: (handle) => read().find((p) => p.handle.toLowerCase() === cleanHandle(handle).toLowerCase()) ?? null,
    newsSources: () => read().filter((p) => c().newsTypes.includes(p.type)),
    creditFor: (handle) => `${c().creditPrefix}${cleanHandle(handle)}`,
  };
}
