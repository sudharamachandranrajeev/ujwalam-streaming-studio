// SPDX-License-Identifier: GPL-3.0-or-later
// Stream Mascots routes in the studio UI server (2026-12-06). POSTs pass Origin + CSRF checks in server.mjs first.
//   GET  /ui/api/mascots            -> { packs, activeId, rotation: { mode, intervalMs }, canvases: { H, V }, flagOn }
//   POST /ui/api/mascots/select     -> { ok, activeId, rotation: { mode, intervalMs } }  (live switch & rotation mode)
//   POST /ui/api/mascots/add-layers -> { ok, added, note? }  (adds Mascot H / Mascot V browser layers to active scene)
import { elementsQuery } from '../elements/index.mjs';
import {
  DEFAULT_INTERVAL_MS,
  DEFAULT_PACKS_FILE,
  MASCOTS_FLAG,
  MASCOT_STATES,
  ROTATION_MODES,
  isSafeMascotId,
  loadMascotPacks,
  readMascotPrefs,
  scanMascotLoops,
  writeMascotPrefs,
} from '../overlay-server/mascots.mjs';

export const MASCOT_OVERLAY = 'ujwalam-mascot/index.html';
export const MASCOT_PAGE = Object.freeze({ rel: MASCOT_OVERLAY, overlay: 'Mascot', layer: 'Mascot', kind: 'mascot' });
const MIN_INTERVAL_MS = 10_000;
const MAX_INTERVAL_MS = 3_600_000;
const SELECT_KEYS = new Set(['id', 'rotationMode', 'intervalMs']);

/** Which canvases of the active scene already have the Mascot layer. */
export function mascotLayers(doc) {
  const out = { H: false, V: false };
  const scene = doc?.scenes?.find?.((s) => s.id === doc.activeScene);
  const ov = (doc?.overlays ?? []).find((o) => o.file?.base === 'overlays' && o.file?.rel === MASCOT_OVERLAY);
  if (!scene || !ov) return out;
  for (const c of ['H', 'V']) out[c] = scene.layers.some((l) => l.type === 'browser' && l.source?.overlay === ov.id && l.source?.query === elementsQuery(c));
  return out;
}

/** opts: { dataDir?, flags?, packsFile?, ensureLayers(canvases, page), projectSync, loadProject, onSelect? } */
export function createMascotRoutes(opts = {}) {
  const json = (res, code, obj) => {
    const body = JSON.stringify(obj);
    res.writeHead(code, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Resource-Policy': 'same-origin',
    });
    res.end(body);
  };
  let packsDoc = null;
  const getDoc = () => (packsDoc ??= loadMascotPacks(opts.packsFile ?? DEFAULT_PACKS_FILE));

  function currentPrefs(doc) {
    const saved = readMascotPrefs(opts.dataDir);
    const validIds = new Set(doc.packs.map((p) => p.id));
    const activeId = saved?.activeId && validIds.has(saved.activeId) ? saved.activeId : doc.defaultId;
    const mode = saved?.rotationMode ?? doc.rotation.mode;
    const intervalMs = saved?.intervalMs ?? doc.rotation.intervalMs ?? DEFAULT_INTERVAL_MS;
    return { activeId, mode, intervalMs };
  }

  async function handle(method, route, body, res) {
    if (method === 'GET' && route === '/ui/api/mascots') {
      let doc;
      try { doc = getDoc(); } catch { json(res, 500, { error: 'mascots-unreadable' }); return true; }
      const { activeId, mode, intervalMs } = currentPrefs(doc);
      let canvases = { H: false, V: false };
      try {
        const file = opts.projectSync?.status?.().file;
        if (typeof file === 'string') canvases = mascotLayers(opts.loadProject(file).project);
      } catch { /* no project */ }
      let flagOn = true;
      if (opts.flags) {
        try { flagOn = opts.flags.isOn(MASCOTS_FLAG) === true; } catch { flagOn = false; }
      }
      const packs = doc.packs.map((p) => {
        const loops = scanMascotLoops(opts.dataDir, p);
        return {
          id: p.id,
          name: p.name,
          mood: p.mood,
          speakerbotVoice: p.speakerbotVoice,
          loopsAvailable: Object.fromEntries(MASCOT_STATES.map((s) => [s, loops[s] !== null])),
        };
      });
      json(res, 200, { packs, activeId, rotation: { mode, intervalMs }, canvases, flagOn });
      return true;
    }

    if (method === 'POST' && route === '/ui/api/mascots/select') {
      if (typeof opts.dataDir !== 'string' || !opts.dataDir) {
        json(res, 503, { ok: false, error: 'data-dir-unavailable' });
        return true;
      }
      let doc;
      try { doc = getDoc(); } catch { json(res, 500, { error: 'mascots-unreadable' }); return true; }
      const validIds = new Set(doc.packs.map((p) => p.id));
      const cur = currentPrefs(doc);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        json(res, 400, { ok: false, error: 'bad-body' });
        return true;
      }
      const b = body;
      for (const k of Object.keys(b)) {
        if (!SELECT_KEYS.has(k)) {
          json(res, 400, { ok: false, error: 'unknown-field' });
          return true;
        }
      }

      let activeId = cur.activeId;
      if (b.id !== undefined) {
        if (!isSafeMascotId(b.id) || !validIds.has(b.id)) {
          json(res, 400, { ok: false, error: 'unknown-mascot' });
          return true;
        }
        activeId = b.id;
      }

      let mode = cur.mode;
      if (b.rotationMode !== undefined) {
        if (!ROTATION_MODES.includes(b.rotationMode)) {
          json(res, 400, { ok: false, error: 'bad-rotation-mode' });
          return true;
        }
        mode = b.rotationMode;
      }

      let intervalMs = cur.intervalMs;
      if (b.intervalMs !== undefined) {
        if (!Number.isInteger(b.intervalMs) || b.intervalMs < MIN_INTERVAL_MS || b.intervalMs > MAX_INTERVAL_MS) {
          json(res, 400, { ok: false, error: 'bad-interval' });
          return true;
        }
        intervalMs = b.intervalMs;
      }

      try {
        writeMascotPrefs(opts.dataDir, { activeId, rotationMode: mode, intervalMs });
      } catch {
        json(res, 500, { ok: false, error: 'write-failed' });
        return true;
      }
      try { opts.onSelect?.({ activeId, rotationMode: mode, intervalMs }); } catch { /* ignore */ }
      json(res, 200, { ok: true, activeId, rotation: { mode, intervalMs } });
      return true;
    }

    if (method === 'POST' && route === '/ui/api/mascots/add-layers') {
      let r;
      try { r = await opts.ensureLayers(['H', 'V'], MASCOT_PAGE); } catch (e) { r = { added: 0, note: `The layers could not be added (${String(e?.message ?? e).slice(0, 120)}).` }; }
      json(res, 200, { ok: true, added: r.added ?? 0, ...(r.note ? { note: r.note } : r.added ? {} : { note: 'This scene already has the mascot layers.' }) });
      return true;
    }

    return false;
  }

  return { handle };
}
