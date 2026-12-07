// SPDX-License-Identifier: GPL-3.0-or-later
// Chat Spotlight CS3 routes, live file sync, live-lock, and safe DOM tests (D507, 2026-12-07).
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createFlags } from '../services/flags/index.mjs';
import { createChatSpotlight, SPOTLIGHT_CTL_FILE, SPOTLIGHT_PREFS_FILE, SPOTLIGHT_RECENT_FILE } from '../services/overlay-server/chat-spotlight.mjs';
import { createProject, saveProject } from '../services/project/index.mjs';
import { createFakeHost } from '../services/studio-ui/backends.mjs';
import { createProjectSync } from '../services/studio-ui/project-sync.mjs';
import { createStudioServer } from '../services/studio-ui/server.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UI = path.join(REPO, 'ui');

function req(port, method, route, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : null;
    const h = { Host: `127.0.0.1:${port}`, ...headers };
    if (payload !== null) {
      h['Content-Type'] = 'application/json';
      h['Content-Length'] = Buffer.byteLength(payload);
    }
    const r = http.request({ host: '127.0.0.1', port, method, path: route, headers: h }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        let json = null;
        try { json = raw ? JSON.parse(raw) : null; } catch { json = null; }
        resolve({ status: res.statusCode, headers: res.headers, raw, json });
      });
    });
    r.on('error', reject);
    if (payload !== null) r.write(payload);
    r.end();
  });
}

async function login(port, key) {
  const r = await req(port, 'GET', `/login?k=${key}`);
  assert.equal(r.status, 302);
  const cookie = String(r.headers['set-cookie']?.[0] ?? '').split(';')[0];
  assert.ok(cookie.startsWith('ujwalam_ui='));
  const s = await req(port, 'GET', '/ui/api/session', { headers: { Cookie: cookie } });
  assert.equal(s.status, 200);
  const csrf = s.json.csrf;
  const origin = `http://127.0.0.1:${port}`;
  return {
    cookie,
    csrf,
    origin,
    get: (p) => req(port, 'GET', p, { headers: { Cookie: cookie, 'Sec-Fetch-Site': 'same-origin' } }),
    post: (p, body, extra = {}) => req(port, 'POST', p, {
      headers: { Cookie: cookie, Origin: origin, 'X-Ujwalam-Csrf': csrf, 'Sec-Fetch-Site': 'same-origin', ...extra },
      body,
    }),
  };
}

describe('Chat Spotlight CS3 routes & sync', () => {
  const dirs = [];
  after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

  async function startEnv({ live = false } = {}) {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'ujw-cs-routes-'));
    dirs.push(dataDir);
    const flags = createFlags({ dataDir });
    const projFile = path.join(dataDir, 'test.project.json');
    saveProject(projFile, createProject({ name: 'Test', fps: 60 }));
    const fake = createFakeHost({ outputsReady: true });
    let isLive = live;
    const host = {
      describe: () => fake.describe(),
      call: async (m, p) => {
        const res = await fake.call(m, p);
        if (m === 'host.status' && res && typeof res === 'object') return { ...res, live: isLive };
        return res;
      },
    };
    const core = { describe: () => ({ available: false }), call: async () => null, confirm: async () => null };
    const key = 's'.repeat(40);
    const srv = createStudioServer({
      uiRoot: UI,
      core,
      host,
      launchKey: key,
      dataDir,
      flags,
      projectSync: createProjectSync({ file: projFile }),
      limits: { statusPollMs: 5000 },
    });
    const { port } = await srv.listen();
    const client = await login(port, key);
    return { srv, port, dataDir, flags, projFile, client, setLive: (v) => { isLive = v; } };
  }

  test('auth, CSRF, Origin, and security headers are enforced', async () => {
    const env = await startEnv();
    try {
      const noAuth = await req(env.port, 'GET', '/ui/api/chat-spotlight');
      assert.equal(noAuth.status, 401);

      const noCsrf = await req(env.port, 'POST', '/ui/api/chat-spotlight/mode', {
        headers: { Cookie: env.client.cookie, Origin: env.client.origin },
        body: { mode: 'manual' },
      });
      assert.equal(noCsrf.status, 403);

      const badOrigin = await env.client.post('/ui/api/chat-spotlight/mode', { mode: 'manual' }, { Origin: 'http://evil.example' });
      assert.equal(badOrigin.status, 403);

      const ok = await env.client.get('/ui/api/chat-spotlight');
      assert.equal(ok.status, 200);
      assert.equal(ok.headers['x-content-type-options'], 'nosniff');
      assert.equal(ok.headers['cache-control'], 'no-store');
      assert.equal(ok.headers['referrer-policy'], 'no-referrer');
      assert.equal(ok.headers['cross-origin-resource-policy'], 'same-origin');
      assert.deepEqual(ok.json.canvases, { H: false, V: false });
      assert.equal(ok.json.mode, 'auto');
      assert.equal(ok.json.styleMode, 'random');
      assert.equal(ok.json.styles.length, 6);
      assert.deepEqual(ok.json.recent, []);
    } finally {
      await env.srv.close();
    }
  });

  test('mode/style strict validation, atomic persistence, and live operation', async () => {
    const env = await startEnv({ live: true });
    try {
      // Unknown field rejected
      const u = await env.client.post('/ui/api/chat-spotlight/mode', { mode: 'manual', extra: 1 });
      assert.equal(u.status, 400);
      assert.equal(u.json.error, 'unknown-field');

      // Bad mode / styleMode / fixedStyle rejected
      assert.equal((await env.client.post('/ui/api/chat-spotlight/mode', { mode: 'turbo' })).status, 400);
      assert.equal((await env.client.post('/ui/api/chat-spotlight/mode', { styleMode: 'rainbow' })).status, 400);
      assert.equal((await env.client.post('/ui/api/chat-spotlight/mode', { fixedStyle: 'nonexistent' })).status, 400);

      // Valid update works while live and persists atomically
      const ok = await env.client.post('/ui/api/chat-spotlight/mode', {
        mode: 'manual',
        styleMode: 'fixed',
        fixedStyle: 'cs-esports-vector',
      });
      assert.equal(ok.status, 200);
      assert.deepEqual(ok.json, { ok: true, mode: 'manual', styleMode: 'fixed', fixedStyle: 'cs-esports-vector' });

      const disk = JSON.parse(readFileSync(path.join(env.dataDir, SPOTLIGHT_PREFS_FILE), 'utf8'));
      assert.deepEqual(disk, { mode: 'manual', styleMode: 'fixed', fixedStyle: 'cs-esports-vector' });

      const got = await env.client.get('/ui/api/chat-spotlight');
      assert.equal(got.json.mode, 'manual');
      assert.equal(got.json.styleMode, 'fixed');
      assert.equal(got.json.fixedStyle, 'cs-esports-vector');
    } finally {
      await env.srv.close();
    }
  });

  test('pin and clear control delivery into createChatSpotlight (moderated, live, end-to-end)', async () => {
    const env = await startEnv({ live: true });
    const frames = [];
    let t = 100_000;
    const director = createChatSpotlight({
      dataDir: env.dataDir,
      pollMs: 0,
      now: () => t,
      flagOn: () => true,
      publish: (f) => frames.push(f),
      flushDelayMs: 0,
    });
    try {
      // Feed a clean moderated chat message into director -> persisted to recent.json
      const chatRes = director.onChat({
        platform: 'youtube',
        user: { id: 'u1', displayName: 'ViewerOne', roles: ['member'] },
        text: 'What loadout attachments are you running on that rifle?',
      });
      assert.equal(chatRes.ok, true);
      const recentDisk = JSON.parse(readFileSync(path.join(env.dataDir, SPOTLIGHT_RECENT_FILE), 'utf8'));
      assert.equal(recentDisk.items.length, 1);
      assert.equal(recentDisk.items[0].id, chatRes.id);

      // GET returns recent moderated message
      const got = await env.client.get('/ui/api/chat-spotlight');
      assert.equal(got.json.recent.length, 1);
      assert.equal(got.json.recent[0].user, 'ViewerOne');

      // Reject unknown fields, unknown id, and unsafe direct pins (link / PII / bot / command)
      assert.equal((await env.client.post('/ui/api/chat-spotlight/pin', { id: chatRes.id, nope: 1 })).status, 400);
      assert.equal((await env.client.post('/ui/api/chat-spotlight/pin', { id: 'cs-9999' })).status, 404);
      const linkPin = await env.client.post('/ui/api/chat-spotlight/pin', {
        platform: 'twitch', user: 'ViewerTwo', text: 'check out https://spam.example right now',
      });
      assert.equal(linkPin.status, 400);
      assert.equal(linkPin.json.error, 'moderated');
      assert.equal(linkPin.json.reason, 'link');

      const piiPin = await env.client.post('/ui/api/chat-spotlight/pin', {
        platform: 'twitch', user: 'ViewerTwo', text: 'email me at person@example.com please',
      });
      assert.equal(piiPin.status, 400);
      assert.equal(piiPin.json.reason, 'pii');

      // Switch mode to manual + fixed style via route, sync into director
      await env.client.post('/ui/api/chat-spotlight/mode', {
        mode: 'manual',
        styleMode: 'fixed',
        fixedStyle: 'cs-tactical-comms',
      });
      director.syncControl();
      assert.equal(director.state().mode, 'manual');
      assert.equal(director.state().styleMode, 'fixed');
      assert.equal(director.state().fixedStyle, 'cs-tactical-comms');

      // Pin by id -> control file written -> syncControl publishes pinned frame
      frames.length = 0;
      t += 1000;
      const pinById = await env.client.post('/ui/api/chat-spotlight/pin', { id: chatRes.id });
      assert.equal(pinById.status, 200);
      assert.equal(pinById.json.ok, true);
      assert.equal(pinById.json.queued, true);
      const ctl1 = JSON.parse(readFileSync(path.join(env.dataDir, SPOTLIGHT_CTL_FILE), 'utf8'));
      assert.ok(Array.isArray(ctl1.cmds) && ctl1.cmds.length === 1);
      assert.equal(ctl1.cmds[0].op, 'pin');
      assert.equal(ctl1.cmds[0].msgId, chatRes.id);

      director.syncControl();
      assert.equal(frames.length, 1);
      assert.equal(frames[0].pinned, true);
      assert.equal(frames[0].priority, 75);
      assert.equal(frames[0].style, 'cs-tactical-comms');
      assert.equal(frames[0].user, 'ViewerOne');

      // MEDIUM 1 regression: two rapid POSTs before a single syncControl() BOTH execute in order (pin then clear)
      t += 1000;
      const pinDirect = await env.client.post('/ui/api/chat-spotlight/pin', {
        platform: 'kick',
        user: 'KickFan',
        text: 'Insane clutch on that final round!',
        roles: ['vip'],
        style: 'cs-kinetic-comic',
      });
      assert.equal(pinDirect.status, 200);

      // Clear rejects unknown fields, succeeds with {}, queued right after pinDirect
      assert.equal((await env.client.post('/ui/api/chat-spotlight/clear', { extra: true })).status, 400);
      const cleared = await env.client.post('/ui/api/chat-spotlight/clear', {});
      assert.equal(cleared.status, 200);
      assert.equal(cleared.json.off, true);

      director.syncControl();
      assert.equal(frames.length, 3, 'both rapid pin and clear executed in order');
      assert.equal(frames[1].pinned, true);
      assert.equal(frames[1].user, 'KickFan');
      assert.equal(frames[1].style, 'cs-kinetic-comic');
      assert.equal(frames[2].off, true);

      // MEDIUM 4 regression: settings.json ui.theme drives styleMode: 'theme'
      writeFileSync(path.join(env.dataDir, 'settings.json'), JSON.stringify({ ui: { theme: 'mission' } }), 'utf8');
      await env.client.post('/ui/api/chat-spotlight/mode', { mode: 'manual', styleMode: 'theme' });
      director.syncControl();
      t += 1000;
      await env.client.post('/ui/api/chat-spotlight/pin', {
        platform: 'youtube', user: 'ThemeFan', text: 'Loving the tactical vibe tonight!',
      });
      director.syncControl();
      assert.equal(frames[frames.length - 1].style, 'cs-tactical-comms');

      // onLiveState clears recent on disk
      director.onLiveState(false);
      const afterReset = await env.client.get('/ui/api/chat-spotlight');
      assert.deepEqual(afterReset.json.recent, []);

      // MEDIUM 2 regression: stale chat-spotlight-recent.json is cleared on startup
      writeFileSync(path.join(env.dataDir, SPOTLIGHT_RECENT_FILE), JSON.stringify({ at: 1, items: [{ id: 'cs-old', at: 1, platform: 'twitch', user: 'Old', role: 'viewer', text: 'stale', keyword: '', rarity: 'common', score: 1 }] }), 'utf8');
      const restarted = createChatSpotlight({ dataDir: env.dataDir, pollMs: 0, flagOn: () => true });
      try {
        const afterRestart = await env.client.get('/ui/api/chat-spotlight');
        assert.deepEqual(afterRestart.json.recent, [], 'stale recent file cleared on director startup');
      } finally {
        restarted.stop();
      }
    } finally {
      director.stop();
      await env.srv.close();
    }
  });

  test('add-layers adds H & V offline, is idempotent, and obeys D240 live-lock', async () => {
    // Live-locked first
    const liveEnv = await startEnv({ live: true });
    try {
      assert.equal((await liveEnv.client.post('/ui/api/chat-spotlight/add-layers', { bad: 1 })).status, 400);
      const r = await liveEnv.client.post('/ui/api/chat-spotlight/add-layers', {});
      assert.equal(r.status, 200);
      assert.equal(r.json.added, 0);
      assert.match(String(r.json.note ?? ''), /live/i);
      const st = await liveEnv.client.get('/ui/api/chat-spotlight');
      assert.deepEqual(st.json.canvases, { H: false, V: false });
    } finally {
      await liveEnv.srv.close();
    }

    // Offline adds both H & V, second click is idempotent
    const offEnv = await startEnv({ live: false });
    try {
      const r1 = await offEnv.client.post('/ui/api/chat-spotlight/add-layers', {});
      assert.equal(r1.status, 200);
      assert.equal(r1.json.added, 2);
      const st = await offEnv.client.get('/ui/api/chat-spotlight');
      assert.deepEqual(st.json.canvases, { H: true, V: true });

      const r2 = await offEnv.client.post('/ui/api/chat-spotlight/add-layers', {});
      assert.equal(r2.status, 200);
      assert.equal(r2.json.added, 0);
      assert.match(String(r2.json.note ?? ''), /already/i);
    } finally {
      await offEnv.srv.close();
    }
  });

  test('web control page Chat Spotlight card uses safe DOM only (zero innerHTML)', () => {
    const html = readFileSync(path.join(UI, 'index.html'), 'utf8');
    const appJs = readFileSync(path.join(UI, 'js', 'app.js'), 'utf8');
    const apiJs = readFileSync(path.join(UI, 'js', 'api.js'), 'utf8');

    assert.match(html, /id="chat-spotlight"/);
    assert.match(html, /data-cs-mode="auto"/);
    assert.match(html, /data-cs-mode="manual"/);
    assert.match(html, /data-cs-mode="paused"/);
    assert.match(html, /id="cs-clear"/);
    assert.match(html, /id="cs-style"/);
    assert.match(html, /id="cs-recent"/);

    for (const [name, src] of [['app.js', appJs], ['api.js', apiJs]]) {
      assert.doesNotMatch(src, /\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/, `${name} must use safe DOM`);
      assert.doesNotMatch(src, /\b(eval|new Function)\b/, `${name} must not eval`);
    }
  });
});
