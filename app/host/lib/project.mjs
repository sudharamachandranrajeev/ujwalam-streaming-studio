// SPDX-License-Identifier: GPL-3.0-or-later
// Project v1 into the host. services/project/validate.mjs is the authority: an invalid document is refused here and
// never reaches the host. The host then re-checks what it consumes (app/host/src/model.cpp) and lists what it
// cannot build (devices, browser, missing files) instead of guessing.
//   loadIntoHost(client, project, { bases, skipUnavailable })  -> project.load result
//   planInHost(client, project, { bases })                      -> project.plan result (dry run, creates nothing)
//   loadFileIntoHost(client, file, opts)                        -> reads, migrates and validates with
//                                                                  services/project/store.mjs, then loads
// bases: { data, luts, media, overlays, profile, userluts (RL5: <data>/looks, the user's own looks) } -> absolute directories that pathRefs resolve against. Callers pass
// them (from config or the profile); nothing here builds a path from the environment.
// Overlay browser layers (source.overlay): when the project has any, the host's overlay server ports are read with
// overlay.status and each layer gets http://127.0.0.1:<static>/overlays/<rel>?<layer query>&<feedQuery(feed, scope)>
// (services/overlay-server). Scope is display for the folders in data/overlays/feed-scopes.json (D72), else effects;
// the host adds one relay page (relayScope: display if any layer needs it). No token is ever part of a URL.
// overlays: false skips this (overlay layers are then listed as unavailable by the host).
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { feedQuery } from '../../../services/overlay-server/index.mjs';
import { validateProject } from '../../../services/project/validate.mjs';
import { loadProject } from '../../../services/project/store.mjs';
import { REPO_ROOT } from './config.mjs';

export const FEED_SCOPES_FILE = path.join(REPO_ROOT, 'data', 'overlays', 'feed-scopes.json');

export class ProjectRefused extends Error {
  constructor(message, errors = []) {
    super(message);
    this.name = 'ProjectRefused';
    this.errors = errors;
  }
}

function checkBases(bases) {
  if (bases == null) return undefined;
  const out = {};
  for (const [k, v] of Object.entries(bases)) {
    if (!['data', 'luts', 'media', 'music', 'overlays', 'profile', 'userluts'].includes(k)) throw new TypeError(`unknown pathRef base "${k}"`);
    if (typeof v !== 'string' || !path.isAbsolute(v)) throw new TypeError(`base "${k}" must be an absolute directory`);
    out[k] = path.resolve(v);
  }
  return out;
}

export function validateOrThrow(project) {
  const v = validateProject(project);
  if (!v.ok) throw new ProjectRefused(`project failed validation (${v.errors.length} error(s)); not sent to the host`, v.errors);
  return project;
}

function overlayLayers(project) {
  const out = [];
  for (const sc of project.scenes ?? []) {
    for (const l of sc.layers ?? []) if (l.type === 'browser' && typeof l.source?.overlay === 'string') out.push(l);
  }
  return out;
}

/** D489: a layer's own query never carries a way to reach Streamer.bot directly (sbHost, sbPort, sbPath, sources,
 *  streamerbot): a page that opened its own Streamer.bot socket could receive raw speech-to-text. feedQuery() appends the
 *  bridge feed, which is the only socket a page gets. Everything else in the query is kept as it is. */
export const BOT_QUERY_KEYS = Object.freeze(['sbhost', 'sbport', 'sbpath', 'streamerbot', 'sources', 'sbtoken', 'sbpassword']);
export function stripBotParams(query) {
  if (typeof query !== 'string' || !query) return '';
  return query.replace(/^\?/, '').split('&').filter((pair) => {
    if (!pair) return false;
    let k = pair.split('=', 1)[0];
    try { k = decodeURIComponent(k.replace(/\+/g, ' ')); } catch { /* keep the raw key */ }
    return !BOT_QUERY_KEYS.includes(k.trim().toLowerCase());
  }).join('&');
}

/** Page URLs for the project's overlay layers on the host's overlay server.
 *  ports: { staticPort, feedPort } (overlay.status). Returns { browserUrls: { layerId: url }, relayScope }. */
export function overlayUrls(project, ports, { scopesFile = FEED_SCOPES_FILE } = {}) {
  const { staticPort, feedPort } = ports ?? {};
  if (!Number.isInteger(staticPort) || staticPort < 1 || staticPort > 65535) throw new RangeError('bad overlay static port');
  const scopes = JSON.parse(readFileSync(scopesFile, 'utf8'));
  const display = new Set(scopes.display ?? []);
  const effectPages = scopes.effectPages ?? {}; // folder -> effect name: chat-fired plays pass the guards (D204)
  const ported = scopes.ported ?? {}; // legacy folder -> repo port (D517 L3b)
  const byId = new Map((project.overlays ?? []).map((o) => [o.id, o]));
  const browserUrls = {};
  let relayScope = '';
  for (const l of overlayLayers(project)) {
    const ov = byId.get(l.source.overlay);
    if (!ov || ov.file?.base !== 'overlays' || typeof ov.file.rel !== 'string') continue; // the host lists it
    let segs = ov.file.rel.split(/[\/]/);
    let relQuery = '';
    // L3b: a legacy page with a repo port is given the port's address (older saved scenes keep working). Matched without
    // case, as <folder>, <folder>/ or <folder>/index.html, also with a ?query on the rel (kept, before the layer's query)
    {
      const qi = ov.file.rel.indexOf('?');
      const relPath = qi < 0 ? ov.file.rel : ov.file.rel.slice(0, qi);
      const p = relPath.split(/[\/]/);
      const port = Object.hasOwn(ported, String(p[0]).toLowerCase()) ? ported[String(p[0]).toLowerCase()] : null;
      if (port && (p.length === 1 || (p.length === 2 && (p[1] === '' || p[1].toLowerCase() === 'index.html')))) {
        segs = [port, 'index.html'];
        relQuery = qi < 0 ? '' : stripBotParams(ov.file.rel.slice(qi + 1));
      }
    }
    const scope = display.has(segs[0]) ? 'display' : 'effects';
    if (scope === 'display' || !relayScope) relayScope = scope;
    const cleaned = stripBotParams(l.source.query);
    const q = [relQuery, cleaned].filter(Boolean).map((s) => s + '&').join('');
    browserUrls[l.id] = `http://127.0.0.1:${staticPort}/overlays/${segs.map(encodeURIComponent).join('/')}?${q}${feedQuery(feedPort, scope, scope === 'effects' && Object.hasOwn(effectPages, segs[0]) ? effectPages[segs[0]] : '')}`;
  }
  return { browserUrls, relayScope };
}

async function params(client, project, opts = {}) {
  const p = { project: validateOrThrow(project) };
  const bases = checkBases(opts.bases);
  if (bases) p.bases = bases;
  if (opts.skipUnavailable) p.skipUnavailable = true;
  if (opts.overlays !== false) Object.assign(p, await overlayParams(client, project, opts));
  return p;
}

/** { browserUrls, relayScope } for project.load / project.plan / layers.addFromProject, built from the host's own
 *  overlay.status ports; {} when the project has no overlay layer or the overlay server is not running. */
export async function overlayParams(client, project, opts = {}) {
  if (!overlayLayers(project).length) return {};
  const st = await client.call('overlay.status');
  if (!st?.staticPort || !st?.feedPort) return {};
  const { browserUrls, relayScope } = overlayUrls(project, st, opts);
  return relayScope ? { browserUrls, relayScope } : { browserUrls };
}

export async function loadIntoHost(client, project, opts = {}) {
  return client.call('project.load', await params(client, project, opts));
}

export async function planInHost(client, project, opts = {}) {
  return client.call('project.plan', await params(client, project, opts));
}

export async function loadFileIntoHost(client, file, opts = {}) {
  const { project } = loadProject(file); // migrate + validate (throws ProjectError with the validator's errors)
  return loadIntoHost(client, project, opts);
}
