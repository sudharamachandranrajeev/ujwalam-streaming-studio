// SPDX-License-Identifier: GPL-3.0-or-later
// A lock between processes for a sign-in token that can be used only once (2026-12-08, D508). Node stdlib only.
//
//   const withLock = createFileLock(path.join(dataDir, TWITCH_LOCK_FILE));   await withLock(async () => { ... });
//
// Twitch gives a public client a new, single-use refresh token on every refresh. The studio (platform-connect) and the
// event core (follower counter, counters-direct.mjs) both refresh it, in different processes, so the read, the
// exchange and the write of the new token run while this lock file exists. The file is created with O_EXCL ('wx'),
// holds only a process id and a time (no token), and is removed after the work. A file older than staleMs is left
// from a crash and is taken over. Waiting longer than waitMs throws an Error with code 'lock-busy'.

import { open, rm, stat } from 'node:fs/promises';

export const TWITCH_LOCK_FILE = 'twitch-token.lock';

export function createFileLock(file, { staleMs = 60_000, waitMs = 20_000, stepMs = 150, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  async function take() {
    const until = now() + waitMs;
    for (;;) {
      try {
        const h = await open(file, 'wx');
        try { await h.writeFile(JSON.stringify({ pid: process.pid, at: now() })); } finally { await h.close(); }
        return;
      } catch (e) {
        // EPERM / EACCES on Windows: the file is being removed by its last holder; wait like for EEXIST
        if (e?.code !== 'EEXIST' && e?.code !== 'EPERM' && e?.code !== 'EACCES') throw e;
      }
      try {
        const st = await stat(file);
        if (now() - st.mtimeMs > staleMs) { await rm(file, { force: true }); continue; }
      } catch { /* removed meanwhile (or never there: a folder we cannot write) - wait below, bounded by waitMs */ }
      if (now() >= until) { const err = new Error('the sign-in token is busy in another part of Ujwalam'); err.code = 'lock-busy'; throw err; }
      await sleep(stepMs);
    }
  }
  return async function withLock(fn) {
    await take();
    try { return await fn(); } finally { await rm(file, { force: true }).catch(() => {}); }
  };
}
