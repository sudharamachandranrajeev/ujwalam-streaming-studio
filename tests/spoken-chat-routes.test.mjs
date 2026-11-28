// SPDX-License-Identifier: GPL-3.0-or-later
// Spoken chat UI routes (D450, spoken-chat-routes.mjs) and the Spoken chat mixer strip (audio-routes op speaker-strip):
// settings saved for the event core, Skip and Mute, the strip added once and never twice. Fake host; placeholder names.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createProject, saveProject } from '../services/project/index.mjs';
import { createProjectSync } from '../services/studio-ui/project-sync.mjs';
import { createStudioServer } from '../services/studio-ui/server.mjs';
import { effectiveSettings } from '../services/event-core/spoken-chat-settings.mjs';

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui');
const KEY = 'k'.repeat(48);

function raw(port, { method = 'GET', url = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const h = { host: `127.0.0.1:${port}`, ...headers };
    if (body !== undefined) h['content-length'] = Buffer.byteLength(body);
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => { const t = Buffer.concat(chunks).toString('utf8'); let b = null; try { b = JSON.parse(t); } catch { b = t; } resolve({ status: res.statusCode, body: b }); });
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('spoken chat routes: settings, Skip, Mute, the strip added once', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ujw-spoken-routes-'));
  const file = path.join(dir, 'p.project.json');
  const doc = createProject({ name: 'T', fps: 30 });
  saveProject(file, doc);
  const calls = [];
  const state = { apps: [] };
  const host = { describe: () => ({ kind: 'host', available: true }), call: async (m, p) => {
    if (m === 'host.status') return { live: true };
    if (m === 'mixer.list') return { sources: [], tracks: doc.audio.tracks };
    if (m === 'audio.apps') return { apps: state.apps };
    if (!m.startsWith('audio.')) return {};
    calls.push([m, p.audio]);
    return { audio: p.audio, cueDelayed: false };
  } };
  const core = { describe: () => ({ available: false }), call: async () => { throw new Error('x'); } };
  const projectSync = createProjectSync({ file, delayMs: 1 });
  const srv = createStudioServer({ uiRoot: UI, core, host, launchKey: KEY, projectSync, dataDir: dir, botConfig: () => ({}), limits: { statusPollMs: 50 }, presetsDir: path.join(dir, 'none') });
  const { port } = await srv.listen();
  try {
    const cookie = await new Promise((resolve) => http.get({ host: '127.0.0.1', port, path: `/login?k=${KEY}` }, (res) => { res.resume(); resolve(res.headers['set-cookie'][0].split(';')[0]); }));
    const csrf = (await raw(port, { url: '/ui/api/session', headers: { cookie } })).body.csrf;
    const post = (url, body) => raw(port, { method: 'POST', url, body: JSON.stringify(body),
      headers: { cookie, origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json', 'x-ujwalam-csrf': csrf } });
    const get = async () => (await raw(port, { url: '/ui/api/spoken-chat', headers: { cookie } })).body;

    let g = await get();
    assert.equal(g.value.enabled, true, 'ships on');
    assert.equal(g.exists, false);
    assert.equal(g.strip, false);

    assert.equal((await post('/ui/api/spoken-chat', { value: { skipSeq: 3 } })).status, 400, 'skipSeq only through Skip');
    assert.equal((await post('/ui/api/spoken-chat', { value: { maxChars: 2 } })).status, 422);
    assert.equal((await post('/ui/api/spoken-chat', { value: { enabled: false, words: ['placeholderword'] } })).status, 200);
    assert.equal(effectiveSettings(dir).enabled, false, 'the event core reads the same file');

    // turned on while Speaker.bot is not running: saved, the strip is not added (nothing to capture)
    let r = await post('/ui/api/spoken-chat', { value: { enabled: true } });
    assert.deepEqual([r.status, r.body.strip], [200, 'not-added']);
    assert.equal((await post('/ui/api/spoken-chat/strip', {})).body.error, 'no-speakerbot');

    state.apps = [{ exe: 'OtherApp.exe', sound: true }, { exe: 'Speaker.bot.exe', sound: true }];
    await post('/ui/api/spoken-chat', { value: { enabled: false } });
    r = await post('/ui/api/spoken-chat', { value: { enabled: true } });
    assert.deepEqual([r.status, r.body.strip], [200, 'added']);
    const src = JSON.parse(readFileSync(file, 'utf8')).audio.sources.find((a) => a.app?.exe === 'Speaker.bot.exe');
    assert.equal(src.name, 'Spoken chat');
    assert.deepEqual(src.tracks, [doc.audio.tracks[0].id], 'on the stream mix');
    r = await post('/ui/api/spoken-chat/strip', {});
    assert.deepEqual([r.status, r.body.existed], [200, true], 'never twice');
    assert.equal(calls.filter((c) => c[0] === 'audio.addFromProject').length, 1);
    assert.equal((await get()).strip, true);

    assert.equal((await post('/ui/api/spoken-chat/skip', {})).status, 200);
    assert.equal((await post('/ui/api/spoken-chat/skip', {})).status, 200);
    assert.equal(effectiveSettings(dir).skipSeq, 2);
    assert.equal((await post('/ui/api/spoken-chat/mute', { on: 'yes' })).status, 400);
    assert.equal((await post('/ui/api/spoken-chat/mute', { on: true })).body.muted, true);
    g = await get();
    assert.equal(g.value.muted, true);
    assert.deepEqual(g.value.words, ['placeholderword']);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
