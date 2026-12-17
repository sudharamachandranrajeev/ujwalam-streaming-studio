// SPDX-License-Identifier: GPL-3.0-or-later
// Theme pack stinger (D523 TP3 clips): while a theme pack is the live overlay theme and flag theme-pack-clips is on,
// that pack's stinger is the scene transition of each canvas. Node stdlib only.
//
// The engine reads files only from its fixed bases (data, luts, media, overlays, profile, userluts); a pack lives in
// its own folder (paths.theme_packs). So the made stinger files are copied, once and checked, into
// <dataDir>/looks/theme-packs/<theme>/ and played from base userluts (decision logged under D523, 2026-12-17: no new
// engine base, no native rebuild). Portrait plays the centre-crop file; when it is not made, the portrait canvas keeps
// its own transition (null here).

import { copyFileSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { readThemeLive } from '../overlay-server/overlay-themes.mjs';
import { PACK_CLIPS_FLAG, createPackState, packRootFor } from '../themes/theme-pack-assets.mjs';

export const STINGER_SUBDIR = 'theme-packs';

/** The copy of a made stinger inside <looksDir>/theme-packs/<theme>/ (same size: kept). -> rel path or null. */
export function placeStinger(looksDir, theme, src, name) {
  if (typeof looksDir !== 'string' || !path.isAbsolute(looksDir) || !/^[a-z0-9-]{1,40}$/.test(theme) || !/^[a-z0-9][a-z0-9._-]{0,90}\.webm$/.test(name)) return null;
  const dir = path.join(looksDir, STINGER_SUBDIR, theme);
  const dst = path.join(dir, name);
  try {
    const s = statSync(src);
    let same = false;
    try { const d = statSync(dst); same = d.isFile() && d.size === s.size && d.mtimeMs >= s.mtimeMs; } catch { /* not copied yet */ }
    if (!same) {
      mkdirSync(dir, { recursive: true });
      const tmp = `${dst}.part`;
      copyFileSync(src, tmp);
      renameSync(tmp, dst);
    }
  } catch { try { rmSync(`${dst}.part`, { force: true }); } catch { /* nothing to clear */ } return null; }
  return `${STINGER_SUBDIR}/${theme}/${name}`;
}

/**
 * opts: { flags: { isOn(id) }, dataDir, looksDir, packRoot?, bindingsDir?, now?, log? } -> { want(canvas 'h'|'v') ->
 * project-style stinger transition | null, notes() -> plain words }. A colour-only theme, the switch off, a pack with no
 * stinger or a copy that fails: null (the canvas's own transition plays).
 */
export function createPackStinger({ flags, dataDir, looksDir, packRoot = packRootFor({ dataDir }), bindingsDir, now = Date.now, log = () => {} } = {}) {
  const state = createPackState({ theme: () => readThemeLive(dataDir).theme, on: () => flags?.isOn(PACK_CLIPS_FLAG) === true, packRoot, now, ...(bindingsDir ? { bindingsDir } : {}) });
  const placed = new Map(); // src|name -> rel (null: failed, not tried again for this file)
  function rel(theme, f) {
    const key = `${f.file}|${f.name}`;
    if (!placed.has(key)) {
      const r = placeStinger(looksDir, theme, f.file, f.name);
      if (!r) log(`[studio] theme pack stinger: could not copy ${f.name}; the canvas keeps its own transition`);
      placed.set(key, r);
    }
    return placed.get(key);
  }
  return {
    want(canvas) {
      let r;
      try { r = state.current(); } catch { return null; }
      const s = r?.stinger;
      if (!s) return null;
      const f = canvas === 'v' ? s.v : canvas === 'h' ? s.h : null;
      if (!f) return null;
      const rp = rel(r.theme, f);
      return rp ? { type: 'stinger', durationMs: 0, file: { base: 'userluts', rel: rp }, pointMs: s.pointMs, audio: false } : null;
    },
    notes() { try { return state.current()?.notes ?? []; } catch { return []; } },
  };
}
