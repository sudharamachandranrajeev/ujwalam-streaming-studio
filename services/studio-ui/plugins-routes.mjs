// SPDX-License-Identifier: GPL-3.0-or-later
// Downloadable OBS plugins (D512 amended, user 2026-12-10): Settings > Transitions shows the Move plugin with its state
// and one Download / Remove button (services/plugins/index.mjs does the work). The click is the confirmation (D332).
// Refused while live: the host has the plugin folder loaded and a stream must never depend on a folder being changed.
// A new or removed plugin takes effect at the next engine start (the host loads plugins only when it starts).
//
// Routes (the server's token, Origin and CSRF checks apply as for every /ui/api route):
//   GET  /ui/api/plugins          { plugins: [{ id, name, version, licence, author, source, sourceCode, bytes, state:
//                                   installed|missing|changed, pending: install|remove|null }], busy, available,
//                                   loadsAtNextStart: true }
//   POST /ui/api/plugins/install  { id }  download, check, install -> { ok, placed: now|next-start, plugin }
//   POST /ui/api/plugins/remove   { id }  remove <root>/<id> -> { ok, placed: now|next-start, plugin }

import { PluginError, installPlugin, listSpecs, pluginView, removePlugin, workDirFor } from '../plugins/index.mjs';

export const PLUGINS_ROUTES = Object.freeze(['/ui/api/plugins', '/ui/api/plugins/install', '/ui/api/plugins/remove']);
const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
// download problems are the network's or the file's (502); the rest are ours (500)
const DOWNLOAD_CODES = new Set(['download-failed', 'not-https', 'bad-url', 'too-big', 'wrong-size', 'zip-hash', 'file-hash', 'file-missing', 'extract-failed']);

/**
 * opts: { root: string | null (the host's --plugin-root), dataDir: string | null, host: { call }, isLive: () => boolean,
 * json, log?, specs?: () => spec[], fetchImpl?, tarExe? }
 */
export function createPluginRoutes(opts) {
  const specs = opts.specs ?? (() => listSpecs());
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  let busy = null; // the id being installed or removed (one at a time)

  const available = () => typeof opts.root === 'string' && !!opts.root && typeof opts.dataDir === 'string' && !!opts.dataDir;

  /** Live now: the server's last status tick, then a fresh host.status (a host that answers without live:false counts
   *  as live). A host that does not answer is not live unless the last tick said so. */
  async function liveNow() {
    if (opts.isLive?.() === true) return true;
    let hs;
    try { hs = await opts.host.call('host.status', {}); } catch { return false; }
    return !(hs && hs.live === false);
  }

  async function handle(method, route, body, res) {
    if (!PLUGINS_ROUTES.includes(route)) return false;
    if (method === 'GET' && route === '/ui/api/plugins') {
      let list = [];
      try { list = specs().map((s) => pluginView(s, available() ? opts.root : null)); } catch { list = []; }
      opts.json(res, 200, { plugins: list, busy, available: available(), loadsAtNextStart: true });
      return true;
    }
    if (method !== 'POST' || route === '/ui/api/plugins') return false;
    if (!isPlain(body) || Object.keys(body).some((k) => k !== 'id') || typeof body.id !== 'string' || !ID_RE.test(body.id)) {
      opts.json(res, 400, { error: 'bad-params' }); return true;
    }
    if (!available()) { opts.json(res, 409, { error: 'no-data-dir', text: 'No plugin folder: the studio runs without a data folder.' }); return true; }
    const spec = specs().find((s) => s.id === body.id);
    if (!spec) { opts.json(res, 404, { error: 'no-plugin' }); return true; }
    if (busy) { opts.json(res, 409, { error: 'busy', text: 'Another plugin change is running.' }); return true; }
    busy = spec.id;
    try {
      if (await liveNow()) { opts.json(res, 409, { error: 'live-locked', text: 'Plugins cannot change while live. Try again after the stream.' }); return true; }
      const install = route === '/ui/api/plugins/install';
      try {
        const placed = install
          ? (await installPlugin(spec, { root: opts.root, workDir: workDirFor(opts.dataDir), fetchImpl: opts.fetchImpl, tarExe: opts.tarExe })).placed
          : removePlugin(spec, { root: opts.root });
        log(`plugin ${spec.id} ${install ? 'installed' : 'removed'} (${placed === 'now' ? 'loads' : 'changes'} at the next engine start)`);
        opts.json(res, 200, { ok: true, placed, plugin: pluginView(spec, opts.root) });
      } catch (e) {
        const code = e instanceof PluginError ? e.code : 'failed';
        log(`plugin ${spec.id} ${install ? 'install' : 'remove'} failed: ${code}`);
        opts.json(res, DOWNLOAD_CODES.has(code) ? 502 : 500, { error: code, text: e instanceof PluginError ? e.message : 'The plugin folder could not be changed.', plugin: pluginView(spec, opts.root) });
      }
      return true;
    } finally { busy = null; }
  }

  return { handle, liveNow };
}
