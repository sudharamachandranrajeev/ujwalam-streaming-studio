// SPDX-License-Identifier: GPL-3.0-or-later
// Read-only static server for the overlay folder, 127.0.0.1 only. Node stdlib only.
//
// Layout (kept from the legacy server so imported browser layers resolve unchanged):
//   <root>/overlays/<name>/index.html?<query>   the overlays
//   <root>/brand/..., <root>/kit/...            what the overlays load with ../../brand and ../../kit
//   /_ujwalam/<file>                            the relay page, from this service (never from the legacy folder)
//   /overlays/ujwalam-<name>/...                pages authored in this repo (opts.ownOverlays), looked up before <root>/overlays;
//                                               only folders named ujwalam-* are taken from there, so they never shadow a legacy page
//   /_ujwalam/flags.json                        live state of the overlay feature flags (opts.flagsJson), read-only
//   /_ujwalam/counters.json                     latest audience counts while flag live-counters is on (opts.countersJson, D250)
//   /_ujwalam/elements.json?canvas=h|v          the element list for one canvas (opts.elementsJson(canvas), D463)
//   /_ujwalam/element-pops.json?canvas=h|v      the element pops now playing (opts.elementPopsJson(canvas), D521)
//   /_ujwalam/element-pop/<token>              an imported .webm clip by token only (opts.elementPopFile(token), D521)
//   /_ujwalam/campop.json?canvas=h|v            camera pop state for the Cam-Pop Frame page (opts.campopJson(canvas), D487)
//   /_ujwalam/mission.json?canvas=h|v[&fx=1]    mission theme state for the Mission page (opts.missionJson(canvas, { fx }),
//                                               D495; fx=1: the effects page, which tells the server it is drawing)
//   /_fonts/<file>                              the bundled open-licence fonts (data/fonts), when opts.extraMounts names it (D495)
//   /_ujwalam/livefx-replay/<token>             D493: the saved replay file a live game effect plays, by a random token
//                                               only (opts.livefxReplay(token) -> path | null); byte ranges for seeking
//   /_ujwalam/brb.json?canvas=h|v[&after=<token>]   D511 BRB highlights page state (opts.brbJson(canvas, { after }))
//   /_ujwalam/brb-clip/<token>                  D511: one of the user's own reels for the BRB page, by a random token only
//                                               (opts.brbClip(token) -> path | null; .mp4 only); byte ranges for seeking
//   /_ujwalam/overlay-themes.css                theme packs TP0 (2026-12-13): checked [data-theme] token blocks (opts.overlayThemesCss)
//   /_ujwalam/theme.json                        theme packs TP4: the live overlay theme (opts.themeJson); pages follow it
//   /_ujwalam/theme-pack.json                   D523 TP3 clips: the live pack's element clips, ambient loops and notes
//                                               (opts.themePackJson); { on: false } while flag theme-pack-clips is off
//   /_ujwalam/theme-pack-clip/<theme>/<file>    one pack clip the live pack handed out (opts.themePackClip); byte ranges
//   /_ujwalam/looks.json?page=storm|charge|alerts   D517 L3b: the user's looks for the storm, charge and alert ports
//                                               (opts.looksJson(page)); any other query is 404
//   /overlays/chat-storm|chat-charge|alert-box/  L3b: redirected (302) to the repo port, same options
//   /_ujwalam/kill-sounds/manifest.json        bundled CC0 kill sounds + optional user overrides (<dataDir>/sounds/kill-sounds/)
//   /_ujwalam/kill-sounds/<name>                one kill sound (.ogg/.wav/.mp3), preferring user override over bundled pack
// Only the top-level folders in `allowDirs` are served; nothing else under <root> is reachable.
//
// Refused: any method but GET and HEAD (405), a Host that is not 127.0.0.1:<port> or localhost:<port> (421),
// dot segments / backslash / NUL / colon / dotfiles / double slash in the decoded path (400), a path whose real
// location (symlinks resolved) is outside the allowed folder (403), an extension outside the allowlist (404).
// A directory is never listed: "/overlays/name/" serves its index.html, any other directory is 404.
// No CORS headers (a page on another origin cannot read these files in a script).

import { createReadStream, existsSync, realpathSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DEFAULT_KILL_SOUNDS_DIR, KILL_SOUNDS_MANIFEST_PATH, KILL_SOUNDS_PATH, listKillSounds, overrideDirFor, resolveKillSoundFile } from './kill-sounds.mjs';
import { ELEMENT_POPS_PATH, ELEMENT_POP_FILE_PATH } from './element-pops.mjs';
import { MASCOTS_JSON_PATH, MASCOT_MEDIA_PATH, resolveMascotMediaFile } from './mascots.mjs';
import { CLIP_PATH, PACK_JSON_PATH } from '../themes/theme-pack-assets.mjs';

export const LOOPBACK = '127.0.0.1';

const MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.webm': 'video/webm', '.mp4': 'video/mp4', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
  '.txt': 'text/plain; charset=utf-8',
});

/** The overlays are plain pages with inline scripts, so script-src stays open. What is pinned is where a page may
 *  connect (this machine only), so a page cannot send what it receives to another host.
 *  UNVERIFIED inside the libobs browser source (CEF): check with a real layer before relying on it. */
export const OVERLAY_CSP = "connect-src 'self' ws://127.0.0.1:* ws://localhost:* http://127.0.0.1:* http://localhost:*; frame-ancestors 'self'";

function safeSegments(decoded) {
  if (decoded.includes('\0') || decoded.includes('\\') || decoded.includes(':') || decoded.includes('//')) return null;
  const parts = decoded.split('/').filter((s, i, a) => !(s === '' && (i === 0 || i === a.length - 1)));
  for (const p of parts) if (p === '' || p === '.' || p === '..' || p.startsWith('.')) return null;
  return parts;
}

/** Live feature-flag state for overlay pages (D196): GET returns { <id>: true|false } for the overlay flags only. */
export const FLAGS_PATH = '/_ujwalam/flags.json';
export const COUNTERS_PATH = '/_ujwalam/counters.json';
export const ELEMENTS_PATH = '/_ujwalam/elements.json';
export const ELEMENT_IMAGES_PATH = '/_ujwalam/element-images/';
export const CAMPOP_PATH = '/_ujwalam/campop.json';
export const MISSION_PATH = '/_ujwalam/mission.json';
export const LIVEFX_REPLAY_PATH = '/_ujwalam/livefx-replay/';
export const BRB_PATH = '/_ujwalam/brb.json';
export const BRB_CLIP_PATH = '/_ujwalam/brb-clip/';
export const LOOKS_PATH = '/_ujwalam/looks.json';
/** Theme packs TP0 (2026-12-13): [data-theme="<id>"] token blocks from data/overlay-themes (opts.overlayThemesCss). */
export const OVERLAY_THEMES_CSS_PATH = '/_ujwalam/overlay-themes.css';
/** TP4: the overlay theme the pages show now ({ theme: id | null, source, at, rev }; opts.themeJson). */
export const THEME_PATH = '/_ujwalam/theme.json';
/** D523 TP3 clips: the live pack's clips for the pages (opts.themePackJson) and one clip file (opts.themePackClip). */
export const THEME_PACK_JSON_PATH = PACK_JSON_PATH;
export const THEME_PACK_CLIP_PATH = CLIP_PATH;
export const LOOK_PAGE_NAMES = Object.freeze(['storm', 'charge', 'alerts', 'chat']);
/** L3b: legacy page folder -> its repo port (old addresses are redirected, D517). */
export const PORTED_PAGES = Object.freeze({ 'chat-storm': 'ujwalam-chat-storm', 'chat-charge': 'ujwalam-chat-charge', 'alert-box': 'ujwalam-alert-box' });
export { KILL_SOUNDS_MANIFEST_PATH, KILL_SOUNDS_PATH, MASCOTS_JSON_PATH, MASCOT_MEDIA_PATH };
const REPLAY_MIME = Object.freeze({ '.mkv': 'video/x-matroska', '.mp4': 'video/mp4', '.webm': 'video/webm' });

/** One "bytes=a-b" range of a file of `size` bytes -> { start, end } (inclusive), null for none, false when unsatisfiable. */
export function byteRange(header, size) {
  if (typeof header !== 'string' || !header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === '' && m[2] === '')) return false;
  let start, end;
  if (m[1] === '') { const n = Number(m[2]); if (!(n > 0)) return false; start = Math.max(0, size - n); end = size - 1; }
  else { start = Number(m[1]); end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1); }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) return false;
  return { start, end };
}

/** opts: { root, allowDirs?: string[], extraMounts?: { '/_ujwalam': absDir }, ownOverlays?: absDir, flagsJson?: () => object, countersJson?: () => object,
 *  elementsJson?: (canvas: string) => object, campopJson?: (canvas: string) => object, missionJson?: (canvas: string) => object, elementImagesDir?: absDir (imported element images, served flat),
 *  livefxReplay?: (token: string) => string | null (D493: the replay file path for a token), looksJson?: (page) => object | null (L3b),
 *  brbJson?: (canvas: string, { after }) => object, brbClip?: (token: string) => string | null (D511 BRB highlights),
 *  killSounds?: boolean, killSoundsDir?: absDir, killSoundsOverrideDir?: absDir, dataDir?: absDir,
 *  port, csp?: string|false }. root is the folder that holds overlays/, brand/ and kit/. Returns { server, port, listen(), close() }. */
export function createStaticServer(opts) {
  const root = realpathSync(opts.root);
  const allowDirs = opts.allowDirs ?? ['overlays', 'brand', 'kit'];
  const mounts = new Map(Object.entries(opts.extraMounts ?? {}).map(([k, v]) => [k.replace(/^\/|\/$/g, ''), realpathSync(v)]));
  const own = opts.ownOverlays ? realpathSync(opts.ownOverlays) : null;
  const csp = opts.csp === undefined ? OVERLAY_CSP : opts.csp;
  const killSoundsEnabled = opts.killSounds !== false;
  const killSoundsBundled = killSoundsEnabled ? (opts.killSoundsDir ?? (existsSync(DEFAULT_KILL_SOUNDS_DIR) ? DEFAULT_KILL_SOUNDS_DIR : null)) : null;
  const killSoundsOverride = killSoundsEnabled ? (opts.killSoundsOverrideDir ?? overrideDirFor(opts.dataDir)) : null;
  let boundPort = opts.port ?? 0;

  const hostOk = (h) => typeof h === 'string' && (h === `${LOOPBACK}:${boundPort}` || h === `localhost:${boundPort}`);

  function send(res, status, headers = {}) {
    res.writeHead(status, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers });
    res.end();
  }

  function scopeOf(parts) {
    if (parts.length && mounts.has(parts[0])) return { base: mounts.get(parts[0]), rest: parts.slice(1), scope: mounts.get(parts[0]) };
    if (own && parts[0] === 'overlays' && /^ujwalam-[a-z0-9-]+$/.test(parts[1] ?? '') && existsSync(path.join(own, parts[1]))) {
      return { base: own, rest: parts.slice(1), scope: path.join(own, parts[1]) };
    }
    if (parts.length && allowDirs.includes(parts[0])) return { base: root, rest: parts, scope: path.join(root, parts[0]) };
    return null;
  }

  const server = http.createServer((req, res) => {
    if (!hostOk(req.headers.host)) return send(res, 421);
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { Allow: 'GET, HEAD' });
    // The raw request path, not new URL().pathname: the URL parser silently folds dot segments, and those are refused here.
    const rawPath = String(req.url).split(/[?#]/, 1)[0];
    let decoded;
    try { decoded = decodeURIComponent(rawPath); } catch { return send(res, 400); }
    if (!decoded.startsWith('/')) return send(res, 400);
    const parts = safeSegments(decoded);
    if (!parts) return send(res, 400);
    // Imported element images (D463 E2): one flat folder, names checked, images only; nothing else under the data dir.
    if (decoded.startsWith(ELEMENT_IMAGES_PATH) && opts.elementImagesDir) {
      const name = decoded.slice(ELEMENT_IMAGES_PATH.length);
      if (!/^[a-z0-9][a-z0-9._-]{0,80}\.(png|jpg|jpeg|gif|webp)$/.test(name)) return send(res, 404);
      try {
        const dir = realpathSync(opts.elementImagesDir);
        const real = realpathSync(path.join(dir, name));
        if (path.dirname(real) !== dir) return send(res, 403);
        const st = statSync(real);
        if (!st.isFile()) return send(res, 404);
        res.writeHead(200, {
          'Content-Type': MIME[path.extname(real)], 'Content-Length': st.size, 'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
        });
        if (req.method === 'HEAD') return res.end();
        const stream = createReadStream(real);
        stream.on('error', () => res.destroy());
        return stream.pipe(res);
      } catch { return send(res, 404); }
    }
    // D493 live game effects: a saved replay file, only by a token the live-fx module handed out for it. D511 BRB
    // highlights: one of the user's own reels, only by a token the BRB reel handed out for it (.mp4 only).
    const tokenRoute = decoded.startsWith(LIVEFX_REPLAY_PATH) && typeof opts.livefxReplay === 'function' ? { prefix: LIVEFX_REPLAY_PATH, fn: opts.livefxReplay, exts: ['.mkv', '.mp4'] }
      : decoded.startsWith(BRB_CLIP_PATH) && typeof opts.brbClip === 'function' ? { prefix: BRB_CLIP_PATH, fn: opts.brbClip, exts: ['.mp4'] }
        // D521 element pops: an imported clip (.webm in the elements library), only by a token the director handed out
        : decoded.startsWith(ELEMENT_POP_FILE_PATH) && typeof opts.elementPopFile === 'function' ? { prefix: ELEMENT_POP_FILE_PATH, fn: opts.elementPopFile, exts: ['.webm'] } : null;
    // D523 TP3 clips: a theme pack clip, only a file the live pack handed out a url for (opts.themePackClip(theme, name)
    // -> path | null); .webm only, byte ranges for seeking.
    const packClip = decoded.startsWith(THEME_PACK_CLIP_PATH) && typeof opts.themePackClip === 'function'
      ? /^([a-z0-9]+(?:-[a-z0-9]+)*)\/([a-z0-9][a-z0-9._-]{0,90}\.webm)$/.exec(decoded.slice(THEME_PACK_CLIP_PATH.length)) : null;
    if (decoded.startsWith(THEME_PACK_CLIP_PATH) && !packClip) return send(res, 404);
    if (tokenRoute || packClip) {
      let real = null;
      if (packClip) {
        try { real = opts.themePackClip(packClip[1], packClip[2]); } catch { real = null; }
      } else {
        const token = decoded.slice(tokenRoute.prefix.length);
        if (!/^[a-f0-9]{16}$/.test(token)) return send(res, 404);
        try { real = tokenRoute.fn(token); } catch { real = null; }
      }
      const exts = packClip ? ['.webm'] : tokenRoute.exts;
      const ext = typeof real === 'string' ? path.extname(real).toLowerCase() : '';
      const type = exts.includes(ext) ? REPLAY_MIME[ext] : null;
      if (!type) return send(res, 404);
      let st;
      try { st = statSync(real); } catch { return send(res, 404); }
      if (!st.isFile()) return send(res, 404);
      const r = byteRange(req.headers.range, st.size);
      if (r === false) return send(res, 416, { 'Content-Range': `bytes */${st.size}` });
      const base = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
      if (r) res.writeHead(206, { ...base, 'Content-Length': r.end - r.start + 1, 'Content-Range': `bytes ${r.start}-${r.end}/${st.size}` });
      else res.writeHead(200, { ...base, 'Content-Length': st.size });
      if (req.method === 'HEAD') return res.end();
      const stream = createReadStream(real, r ? { start: r.start, end: r.end } : undefined);
      stream.on('error', () => res.destroy());
      return stream.pipe(res);
    }
    if (decoded === KILL_SOUNDS_MANIFEST_PATH && killSoundsBundled) {
      let body;
      try { body = JSON.stringify(listKillSounds({ bundledDir: killSoundsBundled, overrideDir: killSoundsOverride })); } catch { body = '{}'; }
      res.writeHead(200, { 'Content-Type': MIME['.json'], 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
      return res.end(req.method === 'HEAD' ? undefined : body);
    }
    if (decoded.startsWith(KILL_SOUNDS_PATH) && killSoundsBundled) {
      const name = decoded.slice(KILL_SOUNDS_PATH.length);
      const resolved = resolveKillSoundFile(name, { bundledDir: killSoundsBundled, overrideDir: killSoundsOverride });
      if (!resolved.ok) return send(res, resolved.status);
      const type = MIME[resolved.ext];
      if (!type) return send(res, 404);
      res.writeHead(200, {
        'Content-Type': type, 'Content-Length': resolved.size, 'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
      });
      if (req.method === 'HEAD') return res.end();
      const stream = createReadStream(resolved.file);
      stream.on('error', () => res.destroy());
      return stream.pipe(res);
    }
    if (decoded.startsWith(MASCOT_MEDIA_PATH)) {
      const rel = decoded.slice(MASCOT_MEDIA_PATH.length);
      const segs = rel.split('/');
      if (segs.length !== 2) return send(res, 400);
      const resolved = resolveMascotMediaFile(opts.mascotMediaDataDir ?? opts.dataDir, segs[0], segs[1]);
      if (!resolved.ok) return send(res, resolved.status);
      const MAX_MASCOT_MEDIA_BYTES = 50 * 1024 * 1024;
      if (resolved.size > MAX_MASCOT_MEDIA_BYTES) return send(res, 413);
      const r = byteRange(req.headers.range, resolved.size);
      if (r === false) return send(res, 416, { 'Content-Range': `bytes */${resolved.size}` });
      const base = {
        'Content-Type': MIME['.webm'], 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
      };
      if (r) res.writeHead(206, { ...base, 'Content-Length': r.end - r.start + 1, 'Content-Range': `bytes ${r.start}-${r.end}/${resolved.size}` });
      else res.writeHead(200, { ...base, 'Content-Length': resolved.size });
      if (req.method === 'HEAD') return res.end();
      const stream = createReadStream(resolved.file, r ? { start: r.start, end: r.end } : undefined);
      stream.on('error', () => res.destroy());
      return stream.pipe(res);
    }
    const query = decoded === ELEMENTS_PATH || decoded === CAMPOP_PATH || decoded === MISSION_PATH || decoded === MASCOTS_JSON_PATH || decoded === BRB_PATH || decoded === ELEMENT_POPS_PATH ? new URLSearchParams(String(req.url).split('?')[1] ?? '') : null;
    const canvasQ = query ? (query.get('canvas') ?? '').slice(0, 4) : '';
    const jsonFn = decoded === FLAGS_PATH ? opts.flagsJson : decoded === COUNTERS_PATH ? opts.countersJson : decoded === THEME_PATH ? opts.themeJson
      : decoded === THEME_PACK_JSON_PATH && typeof opts.themePackJson === 'function' ? opts.themePackJson
      : decoded === ELEMENTS_PATH && typeof opts.elementsJson === 'function' ? () => opts.elementsJson(canvasQ)
        : decoded === CAMPOP_PATH && typeof opts.campopJson === 'function' ? () => opts.campopJson(canvasQ)
          : decoded === MISSION_PATH && typeof opts.missionJson === 'function' ? () => opts.missionJson(canvasQ, { fx: query.get('fx') === '1' })
            : decoded === MASCOTS_JSON_PATH && typeof opts.mascotsJson === 'function' ? () => opts.mascotsJson(canvasQ)
              : decoded === ELEMENT_POPS_PATH && typeof opts.elementPopsJson === 'function' ? () => opts.elementPopsJson(canvasQ)
              : decoded === BRB_PATH && typeof opts.brbJson === 'function' ? () => opts.brbJson(canvasQ, { after: (query.get('after') ?? '').slice(0, 16) || null }) : null;
    if (typeof jsonFn === 'function') {
      let body;
      try { body = JSON.stringify(jsonFn()); } catch { body = '{}'; } // a failed read reads as "all off"
      res.writeHead(200, { 'Content-Type': MIME['.json'], 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
      return res.end(req.method === 'HEAD' ? undefined : body);
    }
    // Theme packs TP0: the overlay theme token blocks. Values were checked by overlay-themes.mjs (colours and shadow
    // lists only), so the body cannot carry anything but declarations. Any query is ignored.
    if (decoded === OVERLAY_THEMES_CSS_PATH) {
      if (typeof opts.overlayThemesCss !== 'function') return send(res, 404);
      let body;
      try { body = String(opts.overlayThemesCss()); } catch { body = ''; }
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
      return res.end(req.method === 'HEAD' ? undefined : body);
    }
    // D517 L3b: the user's looks for the storm, charge and alert ports (Settings > Chat effect looks, Overlay and alert
    // looks) and the chat layer (D535, Settings > Chat layer). Only ?page=storm|charge|alerts|chat, nothing else in the
    // query; the answer is the routes' checked values.
    if (decoded === LOOKS_PATH) {
      if (typeof opts.looksJson !== 'function') return send(res, 404);
      const lq = new URLSearchParams(String(req.url).split('?')[1]?.split('#', 1)[0] ?? '');
      const keys = [...lq.keys()];
      const page = lq.get('page');
      if (keys.length !== 1 || keys[0] !== 'page' || !LOOK_PAGE_NAMES.includes(page)) return send(res, 404);
      let body;
      try { const v = opts.looksJson(page); body = v ? JSON.stringify(v) : null; } catch { body = JSON.stringify({ page, options: {} }); }
      if (!body) return send(res, 404);
      res.writeHead(200, { 'Content-Type': MIME['.json'], 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
      return res.end(req.method === 'HEAD' ? undefined : body);
    }
    // L3b: the legacy storm, charge and alert pages moved to their repo ports. An address saved in a user's scene (or a
    // bookmark) still works: it is sent to the port with the same options (the port clamps every value itself).
    // case-insensitive: the Windows file system would serve /overlays/Chat-Storm/ from the legacy folder otherwise
    const portOf = parts.length >= 2 && String(parts[0]).toLowerCase() === 'overlays' ? PORTED_PAGES[String(parts[1]).toLowerCase()] : undefined;
    if (typeof portOf === 'string' && Object.hasOwn(PORTED_PAGES, String(parts[1]).toLowerCase()) && own && existsSync(path.join(own, portOf)) && (parts.length === 2 ? decoded.endsWith('/') : parts.length === 3 && String(parts[2]).toLowerCase() === 'index.html')) {
      // re-encoded, so the Location header only ever carries plain ASCII
      const qs = new URLSearchParams(String(req.url).includes('?') ? String(req.url).slice(String(req.url).indexOf('?') + 1).split('#', 1)[0] : '').toString();
      res.writeHead(302, { Location: `/overlays/${portOf}/index.html${qs ? `?${qs}` : ''}`, 'Cache-Control': 'no-store', 'Content-Length': 0 });
      return res.end();
    }
    const s = scopeOf(parts);
    if (!s) return send(res, 404);
    try {
      const scopeReal = realpathSync(s.scope);
      let real = realpathSync(path.join(s.base, ...s.rest));
      if (real !== scopeReal && !real.startsWith(scopeReal + path.sep)) return send(res, 403);
      let st = statSync(real);
      if (st.isDirectory()) {
        if (!decoded.endsWith('/')) return send(res, 404);
        real = realpathSync(path.join(real, 'index.html'));
        if (!real.startsWith(scopeReal + path.sep)) return send(res, 403);
        st = statSync(real);
      }
      if (!st.isFile()) return send(res, 404);
      const type = MIME[path.extname(real).toLowerCase()];
      if (!type) return send(res, 404);
      const headers = {
        'Content-Type': type, 'Content-Length': st.size, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      };
      if (csp && type.startsWith('text/html')) headers['Content-Security-Policy'] = csp;
      res.writeHead(200, headers);
      if (req.method === 'HEAD') return res.end();
      const stream = createReadStream(real);
      stream.on('error', () => res.destroy());
      stream.pipe(res);
    } catch { send(res, 404); }
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  server.maxHeadersCount = 50;
  server.on('clientError', (_e, socket) => { try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch { /* gone */ } });

  return {
    server,
    get port() { return boundPort; },
    listen() {
      return new Promise((ok, fail) => {
        server.once('error', fail);
        server.listen(opts.port ?? 0, LOOPBACK, () => { boundPort = server.address().port; server.off('error', fail); ok(boundPort); });
      });
    },
    close() { return new Promise((ok) => { server.closeAllConnections?.(); server.close(() => ok()); }); },
  };
}
