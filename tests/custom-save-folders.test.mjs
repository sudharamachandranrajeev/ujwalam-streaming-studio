// SPDX-License-Identifier: GPL-3.0-or-later
// Custom Save Folders in Settings + "Open folder" Everywhere (1.0.13): tests settings persistence/validation/resolvers,
// HTTP endpoints (/ui/api/folders, /ui/api/settings, /ui/api/folders/open, /ui/api/beatdrop/open, /ui/api/posts/open),
// host/launcher replay-dir wiring, record-clips --publish-beatdrop / --publish-long wiring, posting/storage custom paths,
// and QML static checks across SettingsDialog, BeatDropWindow, ClipLibrary, and ClipsFromRecording.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveConfig as resolveHostConfig } from '../app/host/lib/config.mjs';
import { createMemoryStores } from '../services/platform-connect/index.mjs';
import { LEDGER_NAME, packageUploads, postId } from '../services/posting/index.mjs';
import { createFakeHost } from '../services/studio-ui/backends.mjs';
import { hostLaunchSpec } from '../services/studio-ui/launch.mjs';
import { clipRunSpec } from '../services/studio-ui/record-clips.mjs';
import { createStudioServer } from '../services/studio-ui/server.mjs';
import { loadLimits, planCategory, storageRoots } from '../services/studio-ui/storage.mjs';
import {
  FOLDER_KEYS, OPTIONAL_FOLDER_KEYS, beatdropFolder, clipsFolder, defaultFolders,
  longVideosFolder, postPackagesFolder, readSettings, recordingsFolder, replaysFolder,
  resolvedFolders, settingsProblems, writeSettings,
} from '../services/studio-ui/user-settings.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UI = path.join(REPO, 'ui');
const QML = path.join(REPO, 'app', 'studio', 'qml');
const KEY = 'k'.repeat(48);

function tmp(prefix = 'ujw-csf-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function raw(port, { method = 'GET', url = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const h = { host: `127.0.0.1:${port}`, ...headers };
    if (body !== undefined) h['content-length'] = Buffer.byteLength(body);
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { json = text; }
        resolve({ status: res.statusCode, headers: res.headers, body: json, text });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

describe('user-settings: custom save folders, validation, and resolvers', () => {
  test('defaults keep backwards-compatible readSettings.folders while resolving all 6 paths cleanly', () => {
    const d = tmp();
    try {
      assert.deepEqual([...FOLDER_KEYS], ['recordings', 'replays', 'clips', 'beatdrop', 'longVideos', 'postPackages']);
      assert.deepEqual([...OPTIONAL_FOLDER_KEYS], ['replays', 'beatdrop', 'longVideos', 'postPackages']);
      const st = readSettings(d);
      assert.deepEqual(st.folders, { recordings: null, clips: null });

      assert.equal(recordingsFolder(d, st), path.join(d, 'recordings'));
      assert.equal(replaysFolder(d, st), path.join(d, 'recordings', 'replay'));
      assert.equal(clipsFolder(d, st), path.join(d, 'clips'));
      assert.equal(beatdropFolder(d, st), path.join(d, 'clips'));
      assert.equal(longVideosFolder(d, st), path.join(d, 'clips'));
      assert.equal(postPackagesFolder(d, st), path.join(d, 'posting', 'packages'));

      const baseRec = path.join(d, 'host-rec');
      assert.equal(recordingsFolder(d, st, baseRec), baseRec);
      assert.equal(replaysFolder(d, st, baseRec), path.join(baseRec, 'replay'));

      assert.deepEqual(defaultFolders(d, { settings: st, recordingsDir: baseRec }), {
        recordings: baseRec,
        replays: path.join(baseRec, 'replay'),
        clips: path.join(d, 'clips'),
        beatdrop: path.join(d, 'clips'),
        longVideos: path.join(d, 'clips'),
        postPackages: path.join(d, 'posting', 'packages'),
      });
      assert.deepEqual(resolvedFolders(d, { settings: st, recordingsDir: baseRec }), defaultFolders(d, { settings: st, recordingsDir: baseRec }));
    } finally { rmSync(d, { recursive: true, force: true }); }
  });

  test('recordings -> replays fallback and clips -> beatdrop/longVideos fallback, with custom overrides persisted cleanly', () => {
    const d = tmp();
    const rec = path.join(d, 'custom-rec');
    const rpl = path.join(d, 'custom-replays');
    const clp = path.join(d, 'custom-clips');
    const bd = path.join(d, 'custom-beatdrop');
    const lng = path.join(d, 'custom-long');
    const pkg = path.join(d, 'custom-packages');
    try {
      // Setting recordings & clips propagates to active defaults of replays / beatdrop / longVideos when unset.
      writeSettings(d, { folders: { recordings: rec, clips: clp } });
      let st = readSettings(d);
      assert.deepEqual(st.folders, { recordings: rec, clips: clp });
      assert.equal(replaysFolder(d, st), path.join(rec, 'replay'));
      assert.equal(beatdropFolder(d, st), clp);
      assert.equal(longVideosFolder(d, st), clp);
      assert.equal(postPackagesFolder(d, st), path.join(d, 'posting', 'packages'));

      // Explicit overrides for all 4 optional folders are saved and created on disk.
      writeSettings(d, { folders: { replays: rpl, beatdrop: bd, longVideos: lng, postPackages: pkg } });
      st = readSettings(d);
      assert.deepEqual(st.folders, {
        recordings: rec,
        clips: clp,
        replays: rpl,
        beatdrop: bd,
        longVideos: lng,
        postPackages: pkg,
      });
      for (const dir of [rec, clp, rpl, bd, lng, pkg]) assert.equal(existsSync(dir), true, dir);
      assert.deepEqual(resolvedFolders(d, { settings: st }), {
        recordings: rec,
        replays: rpl,
        clips: clp,
        beatdrop: bd,
        longVideos: lng,
        postPackages: pkg,
      });

      // Resetting optional folders to null/blank deletes them from settings.json rather than storing nulls.
      writeSettings(d, { folders: { replays: null, beatdrop: '', longVideos: null, postPackages: null } });
      st = readSettings(d);
      assert.deepEqual(st.folders, { recordings: rec, clips: clp });
      const rawDoc = JSON.parse(readFileSync(path.join(d, 'settings.json'), 'utf8'));
      for (const k of OPTIONAL_FOLDER_KEYS) assert.equal(Object.hasOwn(rawDoc.folders, k), false, `${k} omitted when reset`);
    } finally { rmSync(d, { recursive: true, force: true }); }
  });

  test('settingsProblems enforces same folderProblem checks for all 6 folder keys and rejects unknown keys', () => {
    const d = tmp();
    const corpus = path.join(d, 'corpus');
    mkdirSync(corpus, { recursive: true });
    try {
      for (const k of FOLDER_KEYS) {
        assert.equal(settingsProblems({ folders: { [k]: path.join(d, `ok-${k}`) } }).length, 0, `${k} valid`);
        assert.equal(settingsProblems({ folders: { [k]: null } }).length, 0, `${k} null valid`);
        assert.ok(settingsProblems({ folders: { [k]: 'relative/dir' } }).some((m) => m.includes(`${k} folder`)), `${k} relative`);
        assert.ok(settingsProblems({ folders: { [k]: '\\\\server\\share\\x' } }).some((m) => m.includes(`${k} folder`)), `${k} unc`);
        assert.ok(settingsProblems({ folders: { [k]: path.join(d, 'bad*dir') } }).some((m) => m.includes(`${k} folder`)), `${k} bad char`);
        assert.ok(settingsProblems({ folders: { [k]: path.join(REPO, 'app') } }, { forbidden: [REPO] }).some((m) => m.includes(`${k} folder`)), `${k} inside repo`);
        assert.ok(settingsProblems({ folders: { [k]: corpus } }, { forbidden: [corpus] }).some((m) => m.includes(`${k} folder`)), `${k} corpus`);
      }
      assert.ok(settingsProblems({ folders: { unknownDir: d } }).some((m) => m.includes('unknown folder setting')));
    } finally { rmSync(d, { recursive: true, force: true }); }
  });
});

describe('studio-ui server routes: folders view, safe open, beatdrop/open, posts/open', () => {
  test('GET /ui/api/folders & /ui/api/settings expose all 6 resolved paths and defaults', async () => {
    const d = tmp();
    const rec = path.join(d, 'Rec');
    const bd = path.join(d, 'BD');
    const pkg = path.join(d, 'Pkg');
    writeSettings(d, { folders: { recordings: rec, beatdrop: bd, postPackages: pkg } });
    const fake = createFakeHost({});
    const srv = createStudioServer({
      uiRoot: UI,
      core: { describe: () => ({ available: false }), call: async () => null, confirm: async () => null },
      host: { describe: () => fake.describe(), call: (m, p) => fake.call(m, p) },
      launchKey: KEY,
      dataDir: d,
      recordingsFolder: () => rec,
      connect: { storeFor: createMemoryStores().storeFor },
    });
    const { port } = await srv.listen();
    try {
      const cookie = (await raw(port, { url: `/login?k=${KEY}` })).headers['set-cookie'][0].split(';')[0];
      const f = await raw(port, { url: '/ui/api/folders', headers: { cookie } });
      assert.equal(f.status, 200);
      assert.equal(f.body.recordings, rec);
      assert.equal(f.body.replays, path.join(rec, 'replay'));
      assert.equal(f.body.clips, path.join(d, 'clips'));
      assert.equal(f.body.beatdrop, bd);
      assert.equal(f.body.longVideos, path.join(d, 'clips'));
      assert.equal(f.body.postPackages, pkg);
      assert.equal(f.body.defaults.recordings, rec);
      assert.equal(f.body.defaults.replays, path.join(rec, 'replay'));
      assert.equal(f.body.defaults.postPackages, path.join(d, 'posting', 'packages'));
      const st = await raw(port, { url: '/ui/api/settings', headers: { cookie } });
      assert.equal(st.status, 200);
      assert.deepEqual(st.body.folders, f.body);
    } finally { await srv.close(); rmSync(d, { recursive: true, force: true }); }
  });

  test('POST /ui/api/folders/open enforces CSRF/Origin/cookie, validates kind, creates missing dir, opens nearest valid ancestor, and refuses unsafe paths', async () => {
    const d = tmp();
    const rec = path.join(d, 'MyRec');
    const clp = path.join(d, 'MyClips');
    const bd = path.join(d, 'MyBD');
    const lng = path.join(d, 'MyLong');
    const pkg = path.join(d, 'MyPkg');
    // Leave directories uncreated on disk initially to verify creation on open.
    writeFileSync(path.join(d, 'settings.json'), JSON.stringify({
      clips: { recording: 'ask', live: 'ask' },
      folders: { recordings: rec, clips: clp, beatdrop: bd, longVideos: lng, postPackages: pkg },
    }));
    const opened = [];
    const fake = createFakeHost({});
    const srv = createStudioServer({
      uiRoot: UI,
      core: { describe: () => ({ available: false }), call: async () => null, confirm: async () => null },
      host: { describe: () => fake.describe(), call: (m, p) => fake.call(m, p) },
      launchKey: KEY,
      dataDir: d,
      openFolder: (p) => { opened.push(p); return true; },
      connect: { storeFor: createMemoryStores().storeFor },
    });
    const { port } = await srv.listen();
    try {
      assert.equal((await raw(port, { method: 'POST', url: '/ui/api/folders/open', body: JSON.stringify({ kind: 'clips' }) })).status, 401);
      const cookie = (await raw(port, { url: `/login?k=${KEY}` })).headers['set-cookie'][0].split(';')[0];
      const csrf = (await raw(port, { url: '/ui/api/session', headers: { cookie } })).body.csrf;
      const hdr = { cookie, origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json', 'x-ujwalam-csrf': csrf };
      const post = (route, body, extra = {}) => raw(port, { method: 'POST', url: route, body: JSON.stringify(body), headers: { ...hdr, ...extra } });

      assert.equal((await post('/ui/api/folders/open', { kind: 'clips' }, { origin: 'http://evil.test' })).status, 403);
      assert.equal((await post('/ui/api/folders/open', { kind: 'clips' }, { 'x-ujwalam-csrf': 'wrong' })).status, 403);
      assert.equal((await post('/ui/api/folders/open', { kind: 'unknown' })).status, 400);
      assert.equal((await post('/ui/api/folders/open', { kind: 'clips', path: d })).status, 400);

      for (const [kind, want] of [
        ['recordings', rec],
        ['replays', path.join(rec, 'replay')],
        ['clips', clp],
        ['beatdrop', bd],
        ['longVideos', lng],
        ['postPackages', pkg],
      ]) {
        const res = await post('/ui/api/folders/open', { kind });
        assert.equal(res.status, 200, `${kind} open`);
        assert.deepEqual(res.body, { ok: true, path: want });
        assert.equal(existsSync(want), true, `${kind} created on disk`);
      }
      assert.equal(opened.length, 6);

      // If configured leaf is an existing regular file, it falls back to nearest valid parent dir rather than failing or launching a file.
      const blocker = path.join(d, 'file-blocker');
      writeFileSync(blocker, 'not a dir');
      writeFileSync(path.join(d, 'settings.json'), JSON.stringify({
        clips: { recording: 'ask', live: 'ask' },
        folders: { recordings: rec, clips: clp, beatdrop: path.join(blocker, 'sub') },
      }));
      const nearest = await post('/ui/api/folders/open', { kind: 'beatdrop' });
      assert.equal(nearest.status, 200);
      assert.deepEqual(nearest.body, { ok: true, path: d });

      // Unsafe path inside repo root (even if manually tampered into settings.json) is refused cleanly.
      writeFileSync(path.join(d, 'settings.json'), JSON.stringify({
        clips: { recording: 'ask', live: 'ask' },
        folders: { clips: path.join(REPO, 'app') },
      }));
      const unsafe = await post('/ui/api/folders/open', { kind: 'clips' });
      assert.equal(unsafe.status, 400);
      assert.equal(unsafe.body.error, 'unsafe-path');

      // POST /ui/api/posts/open with {} opens configured postPackagesFolder (and still enforces posting flag + bad params).
      const customPkg = path.join(d, 'PkgOpen');
      writeFileSync(path.join(d, 'flags.local.json'), JSON.stringify({ flags: { posting: true, beatdrop: true } }));
      writeFileSync(path.join(d, 'settings.json'), JSON.stringify({
        clips: { recording: 'ask', live: 'ask' },
        folders: { postPackages: customPkg, beatdrop: bd },
      }));
      const postsRoot = await post('/ui/api/posts/open', {});
      assert.equal(postsRoot.status, 200);
      assert.deepEqual(postsRoot.body, { ok: true, path: customPkg });
      assert.equal(existsSync(customPkg), true);

      // POST /ui/api/beatdrop/open opens beatdropFolder when no runs exist, and rejects unknown params/runs.
      const bdOpen = await post('/ui/api/beatdrop/open', {});
      assert.equal(bdOpen.status, 200);
      assert.deepEqual(bdOpen.body, { ok: true, path: bd });
      assert.equal((await post('/ui/api/beatdrop/open', { run: 'missing-run' })).status, 404);
      assert.equal((await post('/ui/api/beatdrop/open', { extra: 1 })).status, 400);
    } finally { await srv.close(); rmSync(d, { recursive: true, force: true }); }
  });

  test('default openFolder is a safe no-op under UJWALAM_HEADLESS=1', async () => {
    const d = tmp();
    const prev = process.env.UJWALAM_HEADLESS;
    process.env.UJWALAM_HEADLESS = '1';
    const fake = createFakeHost({});
    const srv = createStudioServer({
      uiRoot: UI,
      core: { describe: () => ({ available: false }), call: async () => null, confirm: async () => null },
      host: { describe: () => fake.describe(), call: (m, p) => fake.call(m, p) },
      launchKey: KEY,
      dataDir: d,
      connect: { storeFor: createMemoryStores().storeFor },
    });
    const { port } = await srv.listen();
    try {
      const cookie = (await raw(port, { url: `/login?k=${KEY}` })).headers['set-cookie'][0].split(';')[0];
      const csrf = (await raw(port, { url: '/ui/api/session', headers: { cookie } })).body.csrf;
      const res = await raw(port, {
        method: 'POST',
        url: '/ui/api/folders/open',
        headers: { cookie, origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json', 'x-ujwalam-csrf': csrf },
        body: JSON.stringify({ kind: 'recordings' }),
      });
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, { ok: true, path: path.join(d, 'recordings') });
    } finally {
      if (prev === undefined) delete process.env.UJWALAM_HEADLESS;
      else process.env.UJWALAM_HEADLESS = prev;
      await srv.close();
      rmSync(d, { recursive: true, force: true });
    }
  });
});

describe('backend publishers & storage wiring for custom save folders', () => {
  test('host config & hostLaunchSpec wire --replay-dir only when replays differs from <recordings>/replay', () => {
    const d = tmp();
    try {
      const rec = path.join(d, 'rec');
      const customReplay = path.join(d, 'replays-fast');
      const defCfg = resolveHostConfig({ dataDir: d, recordings: rec });
      assert.equal(defCfg.replays, path.join(rec, 'replay'));
      const customCfg = resolveHostConfig({ dataDir: d, recordings: rec, replays: customReplay });
      assert.equal(customCfg.replays, customReplay);

      const baseSpec = hostLaunchSpec({
        hostCfg: { runtime: d, dataDir: d, recordings: rec, replays: path.join(rec, 'replay'), overlayRoot: '' },
        hostDiscovery: path.join(d, 'host.json'),
        args: {},
        headless: true,
      });
      assert.equal(baseSpec.argv.includes('--replay-dir'), false);

      const customSpec = hostLaunchSpec({
        hostCfg: { runtime: d, dataDir: d, recordings: rec, replays: customReplay, overlayRoot: '' },
        hostDiscovery: path.join(d, 'host.json'),
        args: {},
        headless: true,
      });
      const idx = customSpec.argv.indexOf('--replay-dir');
      assert.ok(idx >= 0, '--replay-dir present');
      assert.equal(customSpec.argv[idx + 1], customReplay);
    } finally { rmSync(d, { recursive: true, force: true }); }
  });

  test('clipRunSpec passes --publish-beatdrop and --publish-long only when distinct from clipsFolder', () => {
    const d = tmp();
    const clipRoot = path.join(d, 'clip');
    const dataDir = path.join(d, 'core');
    const recH = path.join(d, 'h.mkv');
    const recV = path.join(d, 'v.mkv');
    const bdDir = path.join(d, 'bd-out');
    const longDir = path.join(d, 'long-out');
    try {
      mkdirSync(path.join(clipRoot, '.venv', 'Scripts'), { recursive: true });
      mkdirSync(path.join(clipRoot, 'services', 'clip'), { recursive: true });
      mkdirSync(path.join(dataDir, 'live-clips', 's1'), { recursive: true });
      writeFileSync(path.join(clipRoot, '.venv', 'Scripts', 'python.exe'), '');
      writeFileSync(path.join(clipRoot, 'services', 'clip', 'clipper.py'), '');
      writeFileSync(path.join(clipRoot, 'services', 'clip', 'moments.py'), '');
      writeFileSync(path.join(dataDir, 'live-clips', 's1', 'saves.jsonl'), '');
      writeFileSync(recH, '');
      writeFileSync(recV, '');

      const has = (p) => existsSync(p);

      // Default settings: neither flag added
      writeSettings(dataDir, { clips: { recording: 'after', live: 'ask' } });
      assert.equal(clipRunSpec({ clipRoot, dataDir, job: { type: 'full', h: recH, name: 'r1' }, exists: has }).spec.argv.includes('--publish-long'), false);
      assert.equal(clipRunSpec({ clipRoot, dataDir, job: { type: 'beatdrop', step: 'render', h: recH, name: 'r1' }, exists: has }).spec.argv.includes('--publish-beatdrop'), false);

      // Explicit beatdrop/longVideos folders passed through cleanly
      writeSettings(dataDir, { folders: { beatdrop: bdDir, longVideos: longDir } });
      const bdRender = clipRunSpec({ clipRoot, dataDir, job: { type: 'beatdrop', step: 'render', h: recH, v: recV, name: 'r1' }, exists: has });
      assert.equal(bdRender.spec.folder, bdDir);
      assert.equal(bdRender.spec.argv[bdRender.spec.argv.indexOf('--publish-beatdrop') + 1], bdDir);

      const bdRetake = clipRunSpec({ clipRoot, dataDir, job: { type: 'beatdrop', step: 'retake', retake: 'slower-intro', h: recH, name: 'r1' }, exists: has });
      assert.equal(bdRetake.spec.argv[bdRetake.spec.argv.indexOf('--publish-beatdrop') + 1], bdDir);

      for (const job of [
        { type: 'full', h: recH, v: recV, name: 'r1' },
        { type: 'review', h: recH, v: recV, name: 'r2' },
        { type: 'long', h: recH, name: 'r1' },
      ]) {
        const sp = clipRunSpec({ clipRoot, dataDir, job, exists: has });
        assert.equal(sp.spec.argv[sp.spec.argv.indexOf('--publish-long') + 1], longDir, job.type);
      }

      // Setting beatdrop/longVideos equal to clipsFolder omits redundant flags
      writeSettings(dataDir, { folders: { beatdrop: path.join(dataDir, 'clips'), longVideos: path.join(dataDir, 'clips') } });
      assert.equal(clipRunSpec({ clipRoot, dataDir, job: { type: 'long', h: recH, name: 'r1' }, exists: has }).spec.argv.includes('--publish-long'), false);
      assert.equal(clipRunSpec({ clipRoot, dataDir, job: { type: 'beatdrop', step: 'render', h: recH, name: 'r1' }, exists: has }).spec.argv.includes('--publish-beatdrop'), false);
    } finally { rmSync(d, { recursive: true, force: true }); }
  });

  test('packageUploads and storage categories read/write custom postPackages and replays folders', async () => {
    const d = tmp();
    const core = path.join(d, 'core');
    const customPkg = path.join(d, 'my-packages');
    const customRec = path.join(d, 'my-recordings');
    const customRep = path.join(d, 'my-replays');
    const clips = path.join(core, 'clips');
    try {
      mkdirSync(clips, { recursive: true });
      writeFileSync(path.join(clips, 'music-provenance.json'), JSON.stringify({ version: 1, since: '2026-12-01T00:00:00.000Z' }));
      writeSettings(core, { folders: { recordings: customRec, replays: customRep, postPackages: customPkg } });

      // packageUploads writes package folder into customPkg by default when packageRoot is omitted.
      const runDir = path.join(clips, 'runs', 'sess-1');
      mkdirSync(runDir, { recursive: true });
      const mp4 = path.join(clips, '2026-12-08', 'game_won-reel_20261208-120000_win_01_v.mp4');
      mkdirSync(path.dirname(mp4), { recursive: true });
      writeFileSync(mp4, 'fake-video-bytes');
      const sha = createHash('sha256').update(Buffer.from('fake-video-bytes')).digest('hex');
      writeFileSync(path.join(runDir, 'render.json'), JSON.stringify({
        clips: [{ id: 'c01', kind: 'won-reel', files: [{ layout: 'full-crop', file: 'full-crop.mp4' }] }],
      }));
      const uploads = [{ run: 'sess-1', clipId: 'c01', layout: 'full-crop', file: mp4, kind: 'won-reel', score: 0.9, seconds: 20, music: { source: 'none' } }];
      const res = await packageUploads({
        dataDir: core,
        ledgerFile: path.join(core, 'posting', LEDGER_NAME),
        rows: uploads,
        profile: {},
        ffmpeg: process.execPath,
        flags: { isOn: () => true },
      });
      assert.equal(res.packaged.length, 1, JSON.stringify(res));
      const id = postId({ sha256: sha, target: 'youtube-shorts' });
      const pkgDir = res.packaged[0].dir;
      assert.ok(pkgDir.startsWith(customPkg), `expected ${pkgDir} under ${customPkg}`);
      assert.equal(existsSync(path.join(pkgDir, 'post.json')), true);

      // Mark ledger entry uploaded so storage 'packages' scans inside customPkg.
      const ledgerFile = path.join(core, 'posting', LEDGER_NAME);
      const ledger = JSON.parse(readFileSync(ledgerFile, 'utf8'));
      const key = Object.keys(ledger.entries)[0];
      const oldStamp = new Date(Date.now() - 10 * 86_400_000).toISOString();
      ledger.entries[key].status = 'uploaded';
      ledger.entries[key].videoId = 'vid123';
      ledger.entries[key].updatedAt = oldStamp;
      writeFileSync(ledgerFile, JSON.stringify(ledger, null, 2));

      // Write an old replay save in customRep so storage 'replays' finds it there.
      const replayFile = path.join(customRep, 'replay-H-20261201-120000.mkv');
      writeFileSync(replayFile, 'replay-bytes');
      const oldTime = new Date(Date.now() - 5 * 86_400_000);
      utimesSync(replayFile, oldTime, oldTime);

      const roots = {
        ...storageRoots({ dataDir: core, dataRoot: d, installRoot: null }),
        recordings: customRec,
        replays: customRep,
        clips,
      };
      const ctx = { roots, limits: loadLimits(), nowMs: Date.now(), clipBusy: false, watching: false, clipState: {}, longOn: false, live: () => false };
      const pkgScan = await planCategory('packages', ctx);
      assert.equal(pkgScan.items.some((x) => x.path === path.resolve(pkgDir) && x.reason === null), true, `pkgScan found ${id}`);
      const repScan = await planCategory('replays', ctx);
      assert.equal(repScan.items.some((x) => x.path === path.resolve(replayFile) && x.reason === null), true);
    } finally { rmSync(d, { recursive: true, force: true }); }
  });
});

describe('QML custom save folder controls & open buttons (static source checks)', () => {
  const qml = (name) => readFileSync(path.join(QML, name), 'utf8');

  test('SettingsDialog.qml renders all 6 folder rows with Browse, Reset, Open folder, and active defaults', () => {
    const s = qml('SettingsDialog.qml');
    for (const kind of ['recordings', 'replays', 'clips', 'beatdrop', 'longVideos', 'postPackages']) {
      assert.ok(s.includes(`kind: "${kind}"`), `SettingsDialog row kind ${kind}`);
    }
    for (const label of ['Recordings', 'Replays', 'Short clips & Reels', 'BeatDrop videos', 'Long videos / Highlights', 'Post packages & covers']) {
      assert.ok(s.includes(`label: "${label}"`), `SettingsDialog row label ${label}`);
    }
    assert.ok(s.includes('text: "Browse"'));
    assert.ok(s.includes('text: "Reset"'));
    assert.ok(s.includes('text: "Open folder"'));
    assert.ok(s.includes('objectName: "folderOpen" + fr.modelData.name'));
    assert.ok(s.includes('Api.post("ui/api/folders/open"'));
    assert.ok(s.includes('Text.ElideMiddle'));
  });

  test('BeatDropWindow, ClipLibrary, and ClipsFromRecording show paths and wire Open folder buttons cleanly', () => {
    const bd = qml('BeatDropWindow.qml');
    assert.ok(bd.includes('objectName: "beatdropSavedPath"'));
    assert.ok(bd.includes('objectName: "beatdropOpenFolder"'));
    assert.ok(bd.includes('Api.post("ui/api/beatdrop/open"'));
    assert.ok(bd.includes('ToolTip.text: dlg.savedDisplayPath'));

    const lib = qml('ClipLibrary.qml');
    assert.ok(lib.includes('Api.get("ui/api/folders"'));
    assert.ok(lib.includes('objectName: "libOpenFolder"'));
    assert.ok(lib.includes('objectName: "libFolderPath"'));
    assert.ok(lib.includes('objectName: "libRowOpen:" + row.modelData.id'));
    assert.ok(lib.includes('Api.post("ui/api/folders/open", { kind: "clips" }'));
    assert.ok(lib.includes('Api.post("ui/api/posts/open", { id: id }'));
    assert.ok(lib.includes('p.sourceName'));

    const rec = qml('ClipsFromRecording.qml');
    assert.ok(rec.includes('Api.get("ui/api/folders"'));
    assert.ok(rec.includes('objectName: "clipsRecordingFolder"'));
    assert.ok(rec.includes('objectName: "clipsRecordingOpenFolder"'));
    assert.ok(rec.includes('Api.post("ui/api/folders/open", { kind: "recordings" }'));
  });
});
