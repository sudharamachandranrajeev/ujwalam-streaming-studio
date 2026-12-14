// SPDX-License-Identifier: GPL-3.0-or-later
// Speed stages (D462, docs/plan/2026-11-29-staged-processing-speed.md): the studio side of data/clip/speed-stages.json.
// Settings > Clips "Processing speed" lists the stages with their cost line and a time estimate from this PC's own
// history (<data>/clips/speed-history.json, written by services/clip/speed_stages.py record_job). The estimate formula
// is the same as speed_stages.estimate_minutes: processor-seconds / (cores x share) / 60.
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const STAGES_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'clip', 'speed-stages.json');
export const HISTORY_FILE = path.join('clips', 'speed-history.json');
/** D502 Part 2: migrate older 8-stage ids to the 4 user-pickable levels (paused / gentle / balanced / fast). */
export const SPEED_MIGRATION = Object.freeze({
  'very-quiet': 'gentle',
  quiet: 'gentle',
  light: 'gentle',
  steady: 'balanced',
  'very-fast': 'fast',
});
const ID_RE = /^[a-z0-9-]{1,32}$/;

/** The stages document, or null when it is missing or wrong (the Python side checks it in full). */
export function loadStages(file = STAGES_FILE) {
  let j;
  try { j = JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
  const st = Array.isArray(j?.stages) ? j.stages : [];
  const ok = st.length > 0 && st.every((s) => ID_RE.test(s?.id) && typeof s.name === 'string' && typeof s.cost === 'string'
    && Number.isFinite(s.cpuPercent) && s.cpuPercent >= 0 && s.cpuPercent <= 100 && Number.isInteger(s.threads) && s.threads >= 1);
  const ids = st.map((s) => s?.id);
  if (!ok || new Set(ids).size !== ids.length || !ids.includes(j.defaultStage) || !ids.includes(j.defaultGamingStage)) return null;
  return j;
}

/** Ids the user may pick (away-only stages, Full, are not offered). */
export function pickableIds(cfg = loadStages()) {
  if (!cfg) return [];
  const away = Array.isArray(cfg.awayOnly) ? cfg.awayOnly : [];
  return cfg.stages.map((s) => s.id).filter((id) => !away.includes(id));
}

/** Map an older saved stage id to a current pickable stage id, or null when unknown/away-only. */
export function migrateSpeed(id, cfg = loadStages()) {
  if (typeof id !== 'string') return null;
  const mapped = SPEED_MIGRATION[id] ?? id;
  return pickableIds(cfg).includes(mapped) ? mapped : null;
}

/** The highest share any stage may use: the reserved cores stay free (speed_stages.reserve_cap). */
export function reserveCap(cfg, cores) {
  const n = Math.max(1, Math.floor(cores || 1));
  const keep = Math.min(Number(cfg?.reserve?.cores ?? 2), n - 1);
  return Math.max(1, (100 * (n - keep)) / n);
}

export function estimateMinutes(cpuSec, percent, cores) {
  if (!(cpuSec >= 0) || !(percent > 0) || !(cores > 0)) return null;
  return cpuSec / (cores * percent / 100) / 60;
}

/** "about 35 min" / "about 2.9 h", or null without history. */
export function estimateWords(cpuSec, percent, cores) {
  const m = estimateMinutes(cpuSec, percent, cores);
  if (m === null) return null;
  return m < 90 ? `about ${Math.max(1, Math.round(m))} min` : `about ${(m / 60).toFixed(1)} h`;
}

function readHistory(dataDir) {
  try { const j = JSON.parse(readFileSync(path.join(dataDir, HISTORY_FILE), 'utf8')); return j?.types && typeof j.types === 'object' ? j.types : {}; } catch { return {}; }
}

/** GET ui/api/settings `speed`: { stages: [{id, name, cost, cpuPercent, pickable, estimate}], defaultStage,
 *  defaultGamingStage, basis } . estimate is for one clip job of the usual size on this PC ("run" history first). */
export function speedInfo(dataDir, { cores = os.cpus().length, file = STAGES_FILE } = {}) {
  const cfg = loadStages(file);
  if (!cfg) return null;
  const h = dataDir ? readHistory(dataDir) : {};
  const type = h.run?.cpuSecPerJob ? 'run' : Object.keys(h).find((k) => h[k]?.cpuSecPerJob > 0) ?? null;
  const cpu = type ? Number(h[type].cpuSecPerJob) : null;
  const cap = reserveCap(cfg, cores);
  const pick = pickableIds(cfg);
  return {
    stages: cfg.stages.map((s) => ({ id: s.id, name: s.name, cost: s.cost, cpuPercent: s.cpuPercent, pickable: pick.includes(s.id),
      estimate: cpu === null ? null : estimateWords(cpu, Math.min(s.cpuPercent, cap), cores) })),
    defaultStage: cfg.defaultStage, defaultGamingStage: cfg.defaultGamingStage, basis: type,
    reserve: { cores: cfg.reserve?.cores ?? 2, ramGB: cfg.reserve?.ramGB ?? 3 },
  };
}

/** Threads for the clipper's --threads at the user's chosen stage (at least 2; the CPU cap does the limiting). */
export function stageThreads(speed, cfg = loadStages()) {
  const s = cfg?.stages.find((x) => x.id === speed) ?? cfg?.stages.find((x) => x.id === cfg.defaultStage);
  return Math.max(2, s?.threads ?? 4);
}

/** Plain words on the running task for a pace line { pace, note? } ("Balanced speed while you use the PC"). */
export function stagePaceText(pace, cfg = loadStages()) {
  const s = cfg?.stages.find((x) => x.id === pace);
  if (!s) return null;
  return pace === cfg.awayStage ? `${s.name} speed (you are away)` : `${s.name} speed while you use the PC`;
}

/** D532: the words when a full-screen game set the pace ("Gentle: a game is full screen (game.exe)"), or null. */
export function gamePaceText(pace, game, cfg = loadStages()) {
  const s = cfg?.stages.find((x) => x.id === pace);
  if (!s || typeof game !== 'string' || !game) return null;
  return `${s.name}: a game is full screen (${game.slice(0, 60)})`;
}
