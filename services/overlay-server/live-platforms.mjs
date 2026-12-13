// SPDX-License-Identifier: GPL-3.0-or-later
// Which platforms are streaming now (D526). Node stdlib only.
//
// Twitch and Kick get a re-encode of the same H canvas as YouTube, so an overlay cannot be hidden on one platform
// only. A feature with a per-platform switch (the lucky draw) therefore pauses while any platform whose switch is off
// is streaming. The studio UI server knows the live outputs (outputs.status, its status tick) and writes the list here;
// the overlay server reads it.
//   <dataDir>/live/live-platforms.json  { platforms: ['youtube', ...], at: <ms since epoch> }
// The writer rewrites the file when the list changes and at least every refreshMs (also an empty list), so a reader
// that finds it older than its staleMs (a studio that stopped) treats the list as unknown.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const LIVE_PLATFORMS_FILE = path.join('live', 'live-platforms.json');
const PLATFORM_RE = /^[a-z][a-z0-9-]{0,31}$/;
const BUSY = ['starting', 'live', 'retrying', 'reconnecting'];

/** The streaming platforms of an onAirSummary (studio-ui server) answer, sorted and unique. */
export function platformsOf(onAir) {
  const sinks = Array.isArray(onAir?.sinks) ? onAir.sinks : [];
  const out = new Set();
  for (const s of sinks) if (s && BUSY.includes(s.state) && typeof s.platform === 'string' && PLATFORM_RE.test(s.platform)) out.add(s.platform);
  return [...out].sort();
}

/** The list written by the studio, or null when missing, bad or older than staleMs. */
export function readLivePlatforms(dataDir, { now = Date.now, staleMs = 30_000 } = {}) {
  if (typeof dataDir !== 'string' || !dataDir) return null;
  try {
    const j = JSON.parse(readFileSync(path.join(dataDir, LIVE_PLATFORMS_FILE), 'utf8'));
    if (!j || !Array.isArray(j.platforms) || !Number.isSafeInteger(j.at)) return null;
    if (now() - j.at > staleMs) return null;
    return j.platforms.filter((p) => typeof p === 'string' && PLATFORM_RE.test(p)).slice(0, 16);
  } catch { return null; }
}

/** opts: { dataDir, now?, refreshMs? }. observe(platforms[] | null): null = the host could not be read (nothing is
 *  written, so the file goes stale and readers fail closed). Returns true when it wrote. */
export function createLivePlatformsWriter({ dataDir, now = Date.now, refreshMs = 10_000 } = {}) {
  let last = null;
  let lastAt = -Infinity;
  return {
    observe(platforms) {
      if (typeof dataDir !== 'string' || !dataDir || !Array.isArray(platforms)) return false;
      const list = [...new Set(platforms.filter((p) => typeof p === 'string' && PLATFORM_RE.test(p)))].sort();
      const key = list.join(',');
      const t = now();
      if (key === last && t - lastAt < refreshMs) return false;
      try {
        const file = path.join(dataDir, LIVE_PLATFORMS_FILE);
        mkdirSync(path.dirname(file), { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        writeFileSync(tmp, `${JSON.stringify({ platforms: list, at: t })}\n`);
        renameSync(tmp, file);
        last = key; lastAt = t;
        return true;
      } catch { return false; }
    },
  };
}
