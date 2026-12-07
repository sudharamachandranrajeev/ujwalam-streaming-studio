// SPDX-License-Identifier: GPL-3.0-or-later
// Chat Spotlight routes in the studio UI server (D507, 2026-12-07). POSTs pass Origin + CSRF checks in server.mjs first.
//   GET  /ui/api/chat-spotlight            -> { canvases: { H, V }, mode, styleMode, fixedStyle, styles, recent, flagOn }
//   POST /ui/api/chat-spotlight/mode       -> { ok, mode, styleMode, fixedStyle }  (persisted atomically, works while live)
//   POST /ui/api/chat-spotlight/pin        -> { ok, seq, queued: true }            (one-click pin, moderated, works while live)
//   POST /ui/api/chat-spotlight/clear      -> { ok, seq, off: true }               (immediate clear, works while live)
//   POST /ui/api/chat-spotlight/add-layers -> { ok, added, note? }                 (adds Chat Spotlight H/V layers; obeys D240 live-lock)
import { elementsQuery } from '../elements/index.mjs';
import { compileBlocklist, loadBlocklistJson } from '../event-core/moderation/index.mjs';
import {
  DEFAULT_SPOTLIGHT_FILE,
  PLATFORMS,
  SPOTLIGHT_MODES,
  STYLE_MODES,
  loadChatSpotlightConfig,
  moderateSpotlightMessage,
  readSpotlightPrefs,
  readSpotlightRecent,
  writeSpotlightControl,
  writeSpotlightPrefs,
} from '../overlay-server/chat-spotlight.mjs';

export const SPOTLIGHT_OVERLAY = 'ujwalam-chat-spotlight/index.html';
export const SPOTLIGHT_PAGE = Object.freeze({
  rel: SPOTLIGHT_OVERLAY,
  overlay: 'Chat Spotlight',
  layer: 'Chat Spotlight',
  kind: 'chat-spotlight',
});

export const STYLE_LABELS = Object.freeze({
  'cs-neural-shard': 'Neural Shard (Cyberpunk)',
  'cs-tactical-comms': 'Tactical Comms (Military)',
  'cs-esports-vector': 'Esports Vector (Valorant)',
  'cs-kinetic-comic': 'Kinetic Comic (Persona)',
  'cs-rarity-ping': 'Rarity Ping (Apex)',
  'cs-spark-legacy': 'Spark Legacy (Armour Plate)',
});

const MODE_KEYS = new Set(['mode', 'styleMode', 'fixedStyle']);
const PIN_KEYS = new Set(['id', 'user', 'text', 'platform', 'roles', 'style']);
const MSG_ID_RE = /^cs-\d{1,12}$/;
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

/** Which canvases of the active scene already have the Chat Spotlight layer. */
export function spotlightLayers(doc) {
  const out = { H: false, V: false };
  const scene = doc?.scenes?.find?.((s) => s.id === doc.activeScene);
  const ov = (doc?.overlays ?? []).find((o) => o.file?.base === 'overlays' && o.file?.rel === SPOTLIGHT_OVERLAY);
  if (!scene || !ov) return out;
  for (const c of ['H', 'V']) {
    out[c] = scene.layers.some((l) => l.type === 'browser' && l.source?.overlay === ov.id && l.source?.query === elementsQuery(c));
  }
  return out;
}

/** opts: { dataDir?, flags?, configFile?, blocklist?, ensureLayers(canvases, page), projectSync?, loadProject?, now?, getRecent?, onMode?, onPin?, onClear? } */
export function createChatSpotlightRoutes(opts = {}) {
  const now = opts.now ?? Date.now;
  const sec = (res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  };
  const json = (res, code, obj) => {
    sec(res);
    const body = JSON.stringify(obj);
    res.writeHead(code, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
  };

  let cfgCache = null;
  let blCache = null;
  const getCfg = () => (cfgCache ??= loadChatSpotlightConfig(opts.configFile ?? DEFAULT_SPOTLIGHT_FILE));
  const getBl = () => (blCache ??= compileBlocklist(opts.blocklist ?? loadBlocklistJson().json));
  const flagOn = (id) => {
    if (!opts.flags) return true;
    try { return opts.flags.isOn(id) === true; } catch { return false; }
  };

  function currentPrefs(cfg) {
    const saved = readSpotlightPrefs(opts.dataDir, cfg.styles);
    const validIds = new Set(cfg.styles.map((s) => s.id));
    const mode = saved?.mode && SPOTLIGHT_MODES.includes(saved.mode) ? saved.mode : 'auto';
    const styleMode = saved?.styleMode && STYLE_MODES.includes(saved.styleMode) ? saved.styleMode : 'random';
    const fixedStyle = saved?.fixedStyle && validIds.has(saved.fixedStyle) ? saved.fixedStyle : cfg.styles[0].id;
    return { mode, styleMode, fixedStyle };
  }

  function currentRecent() {
    if (typeof opts.getRecent === 'function') {
      try {
        const list = opts.getRecent();
        return Array.isArray(list) ? list.slice(0, 30) : [];
      } catch { return []; }
    }
    return readSpotlightRecent(opts.dataDir);
  }

  async function handle(method, route, body, res) {
    if (method === 'GET' && route === '/ui/api/chat-spotlight') {
      let cfg;
      try { cfg = getCfg(); } catch { json(res, 500, { error: 'spotlight-unreadable' }); return true; }
      const { mode, styleMode, fixedStyle } = currentPrefs(cfg);
      let canvases = { H: false, V: false };
      try {
        const file = opts.projectSync?.status?.().file;
        if (typeof file === 'string') canvases = spotlightLayers(opts.loadProject(file).project);
      } catch { /* no project */ }
      const styles = cfg.styles.map((s) => ({
        id: s.id,
        label: STYLE_LABELS[s.id] ?? s.id,
        flag: s.flag,
        enabled: flagOn(s.flag),
      }));
      const recent = currentRecent();
      json(res, 200, {
        canvases,
        mode,
        styleMode,
        fixedStyle,
        styles,
        recent,
        flagOn: flagOn(cfg.flags?.master ?? 'chat-spotlight'),
      });
      return true;
    }

    if (method === 'POST' && route === '/ui/api/chat-spotlight/mode') {
      if (typeof opts.dataDir !== 'string' || !opts.dataDir) {
        json(res, 503, { ok: false, error: 'data-dir-unavailable' });
        return true;
      }
      if (!isPlain(body)) {
        json(res, 400, { ok: false, error: 'bad-body' });
        return true;
      }
      for (const k of Object.keys(body)) {
        if (!MODE_KEYS.has(k)) {
          json(res, 400, { ok: false, error: 'unknown-field' });
          return true;
        }
      }
      let cfg;
      try { cfg = getCfg(); } catch { json(res, 500, { ok: false, error: 'spotlight-unreadable' }); return true; }
      const validIds = new Set(cfg.styles.map((s) => s.id));
      const cur = currentPrefs(cfg);

      let mode = cur.mode;
      if (body.mode !== undefined) {
        if (!SPOTLIGHT_MODES.includes(body.mode)) {
          json(res, 400, { ok: false, error: 'bad-mode' });
          return true;
        }
        mode = body.mode;
      }

      let styleMode = cur.styleMode;
      if (body.styleMode !== undefined) {
        if (!STYLE_MODES.includes(body.styleMode)) {
          json(res, 400, { ok: false, error: 'bad-style-mode' });
          return true;
        }
        styleMode = body.styleMode;
      }

      let fixedStyle = cur.fixedStyle;
      if (body.fixedStyle !== undefined) {
        if (typeof body.fixedStyle !== 'string' || !validIds.has(body.fixedStyle)) {
          json(res, 400, { ok: false, error: 'unknown-style' });
          return true;
        }
        fixedStyle = body.fixedStyle;
      }

      try {
        writeSpotlightPrefs(opts.dataDir, { mode, styleMode, fixedStyle });
      } catch {
        json(res, 500, { ok: false, error: 'write-failed' });
        return true;
      }
      try { opts.onMode?.({ mode, styleMode, fixedStyle }); } catch { /* ignore */ }
      json(res, 200, { ok: true, mode, styleMode, fixedStyle });
      return true;
    }

    if (method === 'POST' && route === '/ui/api/chat-spotlight/pin') {
      if (typeof opts.dataDir !== 'string' || !opts.dataDir) {
        json(res, 503, { ok: false, error: 'data-dir-unavailable' });
        return true;
      }
      if (!isPlain(body)) {
        json(res, 400, { ok: false, error: 'bad-body' });
        return true;
      }
      for (const k of Object.keys(body)) {
        if (!PIN_KEYS.has(k)) {
          json(res, 400, { ok: false, error: 'unknown-field' });
          return true;
        }
      }
      let cfg;
      try { cfg = getCfg(); } catch { json(res, 500, { ok: false, error: 'spotlight-unreadable' }); return true; }
      const validIds = new Set(cfg.styles.map((s) => s.id));
      let style;
      if (body.style !== undefined) {
        if (typeof body.style !== 'string' || !validIds.has(body.style)) {
          json(res, 400, { ok: false, error: 'unknown-style' });
          return true;
        }
        style = body.style;
      }

      let ctlCmd = null;
      if (body.id !== undefined) {
        if (body.user !== undefined || body.text !== undefined || body.platform !== undefined || body.roles !== undefined) {
          json(res, 400, { ok: false, error: 'bad-params' });
          return true;
        }
        if (typeof body.id !== 'string' || !MSG_ID_RE.test(body.id)) {
          json(res, 400, { ok: false, error: 'bad-id' });
          return true;
        }
        const recent = currentRecent();
        const hit = recent.find((r) => r.id === body.id);
        if (!hit) {
          json(res, 404, { ok: false, error: 'not-found' });
          return true;
        }
        ctlCmd = {
          op: 'pin',
          msgId: hit.id,
          msg: { platform: hit.platform, user: { displayName: hit.user, roles: hit.role ? [hit.role] : [] }, text: hit.text },
          ...(style ? { style } : {}),
        };
      } else {
        if (typeof body.user !== 'string' || body.user.length === 0 || body.user.length > 64) {
          json(res, 400, { ok: false, error: 'bad-user' });
          return true;
        }
        if (typeof body.text !== 'string' || body.text.length === 0 || body.text.length > 400) {
          json(res, 400, { ok: false, error: 'bad-text' });
          return true;
        }
        const platform = typeof body.platform === 'string' ? body.platform.toLowerCase() : '';
        if (!PLATFORMS.includes(platform)) {
          json(res, 400, { ok: false, error: 'bad-platform' });
          return true;
        }
        let roles = [];
        if (body.roles !== undefined) {
          if (!Array.isArray(body.roles) || body.roles.length > 8 || !body.roles.every((r) => typeof r === 'string' && r.length > 0 && r.length <= 24)) {
            json(res, 400, { ok: false, error: 'bad-roles' });
            return true;
          }
          roles = body.roles.map((r) => r.toLowerCase());
        }
        let bl;
        try { bl = getBl(); } catch { json(res, 500, { ok: false, error: 'moderation-unavailable' }); return true; }
        const rawEv = { platform, user: { displayName: body.user, roles }, text: body.text };
        const mod = moderateSpotlightMessage(rawEv, { bl, cfg, nowMs: now() });
        if (!mod.ok) {
          json(res, 400, { ok: false, error: 'moderated', reason: mod.reason });
          return true;
        }
        ctlCmd = {
          op: 'pin',
          msg: { platform: mod.clean.platform, user: { displayName: mod.clean.user, roles: mod.clean.roles }, text: mod.clean.text },
          ...(style ? { style } : {}),
        };
      }

      let written;
      try {
        written = writeSpotlightControl(opts.dataDir, ctlCmd, now());
      } catch {
        json(res, 500, { ok: false, error: 'write-failed' });
        return true;
      }
      try { opts.onPin?.(written); } catch { /* ignore */ }
      json(res, 200, { ok: true, id: written.id, queued: true });
      return true;
    }

    if (method === 'POST' && route === '/ui/api/chat-spotlight/clear') {
      if (typeof opts.dataDir !== 'string' || !opts.dataDir) {
        json(res, 503, { ok: false, error: 'data-dir-unavailable' });
        return true;
      }
      if (!isPlain(body) || Object.keys(body).length > 0) {
        json(res, 400, { ok: false, error: 'unknown-field' });
        return true;
      }
      let written;
      try {
        written = writeSpotlightControl(opts.dataDir, { op: 'clear' }, now());
      } catch {
        json(res, 500, { ok: false, error: 'write-failed' });
        return true;
      }
      try { opts.onClear?.(written); } catch { /* ignore */ }
      json(res, 200, { ok: true, id: written.id, off: true });
      return true;
    }

    if (method === 'POST' && route === '/ui/api/chat-spotlight/add-layers') {
      if (!isPlain(body) || Object.keys(body).length > 0) {
        json(res, 400, { ok: false, error: 'unknown-field' });
        return true;
      }
      let r;
      try { r = await opts.ensureLayers(['H', 'V'], SPOTLIGHT_PAGE); } catch (e) {
        r = { added: 0, note: `The layers could not be added (${String(e?.message ?? e).slice(0, 120)}).` };
      }
      const rawNote = typeof r.note === 'string' ? r.note : '';
      const note = !r.added && /live/i.test(rawNote)
        ? 'Scenes cannot be edited while live. Stop the stream first, then click Add Chat Spotlight to this scene.'
        : (rawNote || (r.added ? undefined : 'This scene already has the Chat Spotlight layers.'));
      json(res, 200, {
        ok: true,
        added: r.added ?? 0,
        ...(note ? { note } : {}),
      });
      return true;
    }

    return false;
  }

  return { handle };
}
