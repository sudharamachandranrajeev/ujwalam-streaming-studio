// SPDX-License-Identifier: GPL-3.0-or-later
// D512 amended: the in-app OBS plugin download (services/plugins/index.mjs) and its routes (services/studio-ui/
// plugins-routes.mjs). No network: fetch is faked. The zip fixture is built at test time with Windows tar.exe; the real
// Move release zip is used only when UJWALAM_MOVE_ZIP names it (never committed). Covers: the spec checks (traversal,
// https, pins), HTTPS-only redirects, the size cap, the zip hash before extraction, per-file hashes, only the mapped
// files copied, remove deleting <root>/<id> only, the work for the next host start, the routes (refused while live).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { applyPending, downloadZip, installPlugin, listSpecs, pendingOf, pluginRootFor, pluginState, removePlugin, safeRel, specProblem, workDirFor, zipEntryFor } from '../services/plugins/index.mjs';
import { createPluginRoutes, PLUGINS_ROUTES } from '../services/studio-ui/plugins-routes.mjs';
import { hostArgsFor } from '../services/supervisor/updates.mjs';
import { systemTool } from '../services/event-core/config.mjs';

const REPO = path.resolve(import.meta.dirname, '..');
const sha = (b) => createHash('sha256').update(b).digest('hex');
const WIN = process.platform === 'win32';
const tarExe = () => systemTool('tar.exe');

function tmp(t, name = 'plg') {
  mkdirSync(path.join(REPO, 'out'), { recursive: true });
  const d = mkdtempSync(path.join(REPO, 'out', `tmp-${name}-`));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

const FILES = {
  'obs-plugins/64bit/demo-plugin.dll': 'MZ demo dll bytes',
  'obs-plugins/64bit/demo-plugin.pdb': 'debug symbols, never copied',
  'data/obs-plugins/demo-plugin/locale/en-US.ini': 'Name="Demo"\n',
  'data/obs-plugins/demo-plugin/locale/de-DE.ini': 'Name="Demo (de)"\n',
  'data/obs-plugins/demo-plugin/effects/x.effect': 'uniform float4x4 ViewProj;\n',
};

/** A real zip (tar.exe -a) of FILES and the spec that pins it. */
function fixture(t, over = {}) {
  const dir = tmp(t);
  const src = path.join(dir, 'src');
  for (const [rel, body] of Object.entries(FILES)) { mkdirSync(path.dirname(path.join(src, rel)), { recursive: true }); writeFileSync(path.join(src, rel), body); }
  const zip = path.join(dir, 'demo.zip');
  const r = spawnSync(tarExe(), ['-a', '-cf', zip, '-C', src, 'obs-plugins', 'data'], { windowsHide: true });
  assert.equal(r.status, 0, String(r.stderr));
  const bytes = readFileSync(zip);
  const files = {
    'bin/64bit/demo-plugin.dll': sha(FILES['obs-plugins/64bit/demo-plugin.dll']),
    'data/locale/en-US.ini': sha(FILES['data/obs-plugins/demo-plugin/locale/en-US.ini']),
    'data/effects/x.effect': sha(FILES['data/obs-plugins/demo-plugin/effects/x.effect']),
  };
  const spec = {
    id: 'demo-plugin', name: 'Demo', version: '1.0.0', licence: 'GPL-2.0', author: 'Someone',
    download: { file: 'demo.zip', url: 'https://example.invalid/releases/demo.zip', sha256: sha(bytes), bytes: bytes.length },
    layout: { module: 'demo-plugin', fromZip: { 'obs-plugins/64bit/demo-plugin.dll': 'bin/64bit/demo-plugin.dll', 'data/obs-plugins/demo-plugin/': 'data/' } },
    files, packageFiles: Object.keys(files), ...over,
  };
  return { dir, bytes, spec, root: path.join(dir, 'user', 'obs-plugins'), workDir: path.join(dir, 'user', 'obs-plugins-work') };
}

/** A fake fetch: https://example.invalid/... redirects once to https://cdn.invalid/..., which answers with bytes. */
function fakeFetch(bytes, { calls = [], redirectTo = 'https://cdn.invalid/blob' } = {}) {
  return async (url, init) => {
    calls.push({ url, redirect: init?.redirect });
    if (url.startsWith('https://example.invalid/')) return new Response(null, { status: 302, headers: { location: redirectTo } });
    if (url === redirectTo) return new Response(bytes, { status: 200 });
    return new Response('no', { status: 404 });
  };
}

describe('spec checks', () => {
  test('the real data/plugins/move.json is valid and maps to the release zip entries', () => {
    const problems = [];
    const specs = listSpecs(undefined, problems);
    assert.deepEqual(problems, []);
    const move = specs.find((s) => s.id === 'move-transition');
    assert.ok(move);
    assert.equal(specProblem(move), null);
    assert.equal(move.download.url, 'https://github.com/exeldro/obs-move-transition/releases/download/3.2.2/move-transition-3.2.2-windows.zip');
    assert.equal(move.download.sha256, 'c17e17d0e47466c6b98a0df229ec6796e3b436324cc95874bb05450515819b99');
    // entries as `tar -tf move-transition-3.2.2-windows.zip` lists them (2026-12-10)
    assert.deepEqual(move.packageFiles.map((f) => zipEntryFor(move, f)), [
      'obs-plugins/64bit/move-transition.dll', 'data/obs-plugins/move-transition/manifest.json',
      'data/obs-plugins/move-transition/effects/unorm.effect', 'data/obs-plugins/move-transition/locale/en-US.ini',
    ]);
    assert.match(move.licenceNote, /not bundled in the setup/);
  });
  test('safeRel refuses traversal, absolute, drive, backslash and dot or dash starts', () => {
    for (const bad of ['../x', 'a/../b', '/abs', 'C:/x', 'a\\b', '.hidden', 'a/./b', '-x', '', 'a//b']) assert.equal(safeRel(bad), false, bad);
    assert.equal(safeRel('bin/64bit/x.dll'), true);
    assert.equal(safeRel('data/', { dir: true }), true);
    assert.equal(safeRel('data', { dir: true }), false);
  });
  test('a spec with a traversal path, http, a missing pin or a foreign module is refused', (t) => {
    const ok = { id: 'p', layout: { module: 'p', fromZip: { 'a/p.dll': 'bin/64bit/p.dll' } }, download: { url: 'https://x.invalid/p.zip', sha256: '0'.repeat(64), bytes: 10 },
      files: { 'bin/64bit/p.dll': '1'.repeat(64) }, packageFiles: ['bin/64bit/p.dll'] };
    assert.equal(specProblem(ok), null);
    const v = (o) => specProblem({ ...ok, ...o });
    assert.match(v({ packageFiles: ['../evil.dll'] }), /bad package file/);
    assert.match(v({ layout: { module: 'p', fromZip: { '../a/p.dll': 'bin/64bit/p.dll' } } }), /bad layout/);
    assert.match(v({ download: { ...ok.download, url: 'http://x.invalid/p.zip' } }), /not https/);
    assert.match(v({ download: { ...ok.download, bytes: 1e12 } }), /size/);
    assert.match(v({ files: {} }), /no pinned sha256/);
    assert.match(v({ id: 'Bad Id' }), /bad id/);
    assert.match(v({ layout: { module: 'other', fromZip: ok.layout.fromZip } }), /layout.module/);
    assert.match(v({ layout: { module: 'p', fromZip: {} } }), /no zip entry/);
  });
  test('plugin root: the configured one wins, else <dataDir>/obs-plugins', () => {
    assert.equal(pluginRootFor({ configured: 'C:/x/plugins', dataDir: 'C:/d' }), path.resolve('C:/x/plugins'));
    assert.equal(pluginRootFor({ dataDir: 'C:/d' }), path.join(path.resolve('C:/d'), 'obs-plugins'));
    assert.equal(pluginRootFor({}), null);
    assert.equal(workDirFor('C:/d'), path.join(path.resolve('C:/d'), 'obs-plugins-work'));
  });
  test('an update relaunch keeps --plugin-root (hostArgsFor changes only runtime and overlay script)', () => {
    const argv = ['--runtime', 'C:/old', '--plugin-root', 'C:/d/obs-plugins', '--data-dir', 'C:/h'];
    assert.deepEqual(hostArgsFor(argv, { runtime: 'C:/new', overlayScript: 'C:/o.mjs' }), ['--runtime', 'C:/new', '--plugin-root', 'C:/d/obs-plugins', '--data-dir', 'C:/h']);
  });
});

describe('download', () => {
  const spec = (bytes, url = 'https://example.invalid/releases/demo.zip') => ({ download: { url, bytes } });
  test('follows an https redirect manually and returns exactly the pinned bytes', async () => {
    const calls = [];
    const b = Buffer.from('zipbytes');
    const got = await downloadZip(spec(b.length), { fetchImpl: fakeFetch(b, { calls }) });
    assert.deepEqual(got, b);
    assert.deepEqual(calls.map((c) => c.redirect), ['manual', 'manual']);
  });
  test('refuses an http start and a redirect to http', async () => {
    const b = Buffer.from('zipbytes');
    await assert.rejects(downloadZip(spec(b.length, 'http://example.invalid/x.zip'), { fetchImpl: fakeFetch(b) }), { code: 'not-https' });
    await assert.rejects(downloadZip(spec(b.length), { fetchImpl: fakeFetch(b, { redirectTo: 'http://cdn.invalid/blob' }) }), { code: 'not-https' });
  });
  test('refuses more than the pinned size (header or stream) and a short file', async () => {
    const big = Buffer.alloc(100, 1);
    await assert.rejects(downloadZip(spec(10), { fetchImpl: async () => new Response(big, { status: 200, headers: { 'content-length': '100' } }) }), { code: 'too-big' });
    const stream = () => new ReadableStream({ start(c) { for (let i = 0; i < 10; i++) c.enqueue(new Uint8Array(10)); c.close(); } });
    await assert.rejects(downloadZip(spec(10), { fetchImpl: async () => new Response(stream(), { status: 200 }) }), { code: 'too-big' });
    await assert.rejects(downloadZip(spec(200), { fetchImpl: async () => new Response(big, { status: 200 }) }), { code: 'wrong-size' });
    await assert.rejects(downloadZip(spec(10), { fetchImpl: async () => new Response('x', { status: 404 }) }), { code: 'download-failed' });
  });
});

describe('install, remove, next start', { skip: !WIN && 'needs Windows tar.exe' }, () => {
  test('installs only the mapped, pinned files into <root>/<id>; the work folder is emptied', async (t) => {
    const f = fixture(t);
    assert.equal(pluginState(f.spec, f.root), 'missing');
    const r = await installPlugin(f.spec, { root: f.root, workDir: f.workDir, fetchImpl: fakeFetch(f.bytes) });
    assert.equal(r.placed, 'now');
    assert.equal(r.state, 'installed');
    assert.equal(r.pending, null);
    const dir = path.join(f.root, 'demo-plugin');
    assert.equal(readFileSync(path.join(dir, 'bin', '64bit', 'demo-plugin.dll'), 'utf8'), FILES['obs-plugins/64bit/demo-plugin.dll']);
    assert.ok(!existsSync(path.join(dir, 'bin', '64bit', 'demo-plugin.pdb')));
    assert.ok(!existsSync(path.join(dir, 'data', 'locale', 'de-DE.ini')));
    assert.deepEqual(readdirSync(f.root), ['demo-plugin']);
    assert.deepEqual(readdirSync(f.workDir), []);
  });
  test('a zip that is not the pinned one is refused before anything is extracted', async (t) => {
    const f = fixture(t);
    const spec = { ...f.spec, download: { ...f.spec.download, sha256: '0'.repeat(64) } };
    // tarExe points nowhere: had it run, the error would be extract-failed
    await assert.rejects(installPlugin(spec, { root: f.root, workDir: f.workDir, fetchImpl: fakeFetch(f.bytes), tarExe: path.join(f.dir, 'no-tar.exe') }), { code: 'zip-hash' });
    assert.equal(pluginState(spec, f.root), 'missing');
    assert.deepEqual(readdirSync(f.workDir), []);
  });
  test('a file that is not its pinned one stops the install and leaves no folder behind', async (t) => {
    const f = fixture(t);
    const spec = { ...f.spec, files: { ...f.spec.files, 'data/locale/en-US.ini': '0'.repeat(64) } };
    await assert.rejects(installPlugin(spec, { root: f.root, workDir: f.workDir, fetchImpl: fakeFetch(f.bytes) }), { code: 'file-hash' });
    assert.deepEqual(readdirSync(f.root), []);
    assert.deepEqual(readdirSync(f.workDir), []);
  });
  test('a mapped entry missing from the zip fails closed', async (t) => {
    const f = fixture(t);
    const files = { ...f.spec.files, 'data/manifest.json': '1'.repeat(64) };
    const spec = { ...f.spec, files, packageFiles: Object.keys(files) };
    await assert.rejects(installPlugin(spec, { root: f.root, workDir: f.workDir, fetchImpl: fakeFetch(f.bytes) }), (e) => ['extract-failed', 'file-missing'].includes(e.code));
    assert.deepEqual(readdirSync(f.root), []);
  });
  test('a changed copy is repaired by a new download; remove deletes <root>/<id> only', async (t) => {
    const f = fixture(t);
    await installPlugin(f.spec, { root: f.root, workDir: f.workDir, fetchImpl: fakeFetch(f.bytes) });
    writeFileSync(path.join(f.root, 'demo-plugin', 'data', 'locale', 'en-US.ini'), 'tampered');
    assert.equal(pluginState(f.spec, f.root), 'changed');
    const r = await installPlugin(f.spec, { root: f.root, workDir: f.workDir, fetchImpl: fakeFetch(f.bytes) });
    assert.equal(r.placed, 'now');
    assert.equal(pluginState(f.spec, f.root), 'installed');
    mkdirSync(path.join(f.root, 'other-plugin', 'bin'), { recursive: true });
    assert.equal(removePlugin(f.spec, { root: f.root }), 'now');
    assert.equal(pluginState(f.spec, f.root), 'missing');
    assert.deepEqual(readdirSync(f.root), ['other-plugin']);
  });
  test('next host start: a waiting install is checked and placed, a waiting remove is done, a bad copy is dropped', async (t) => {
    const f = fixture(t);
    await installPlugin(f.spec, { root: f.root, workDir: f.workDir, fetchImpl: fakeFetch(f.bytes) });
    // as if the running host held the folder: the checked copy waits in .pending-<id>
    const pend = path.join(f.root, '.pending-demo-plugin');
    mkdirSync(pend);
    const src = path.join(f.root, 'demo-plugin');
    for (const pf of f.spec.packageFiles) { mkdirSync(path.dirname(path.join(pend, pf)), { recursive: true }); writeFileSync(path.join(pend, pf), readFileSync(path.join(src, pf))); }
    writeFileSync(path.join(src, 'data', 'locale', 'en-US.ini'), 'old copy');
    assert.equal(pendingOf(f.spec, f.root), 'install');
    assert.deepEqual(applyPending([f.spec], f.root), [{ id: 'demo-plugin', did: 'installed' }]);
    assert.equal(pluginState(f.spec, f.root), 'installed');
    assert.deepEqual(readdirSync(f.root), ['demo-plugin']);
    writeFileSync(path.join(f.root, '.remove-demo-plugin'), 'x');
    assert.equal(pendingOf(f.spec, f.root), 'remove');
    assert.deepEqual(applyPending([f.spec], f.root), [{ id: 'demo-plugin', did: 'removed' }]);
    assert.deepEqual(readdirSync(f.root), []);
    mkdirSync(path.join(pend, 'bin', '64bit'), { recursive: true });
    writeFileSync(path.join(pend, 'bin', '64bit', 'demo-plugin.dll'), 'not the pinned dll');
    assert.deepEqual(applyPending([f.spec], f.root), [{ id: 'demo-plugin', did: 'dropped' }]);
    assert.deepEqual(readdirSync(f.root), []);
  });
  test('the real Move release zip installs its four pinned files (UJWALAM_MOVE_ZIP names the downloaded zip)', { skip: !process.env.UJWALAM_MOVE_ZIP && 'UJWALAM_MOVE_ZIP not set' }, async (t) => {
    const move = listSpecs().find((s) => s.id === 'move-transition');
    const bytes = readFileSync(process.env.UJWALAM_MOVE_ZIP);
    const dir = tmp(t, 'move');
    const root = path.join(dir, 'obs-plugins');
    const fetchImpl = async (url) => (url === move.download.url ? new Response(null, { status: 302, headers: { location: 'https://objects.invalid/x' } }) : new Response(bytes, { status: 200 }));
    const r = await installPlugin(move, { root, workDir: path.join(dir, 'work'), fetchImpl });
    assert.equal(r.state, 'installed');
    assert.ok(existsSync(path.join(root, 'move-transition', 'bin', '64bit', 'move-transition.dll')));
    assert.ok(!existsSync(path.join(root, 'move-transition', 'bin', '64bit', 'move-transition.pdb')));
  });
});

describe('routes', { skip: !WIN && 'needs Windows tar.exe' }, () => {
  function rig(t, { live = false, hostLive = false, hostDown = false } = {}) {
    const f = fixture(t);
    const logs = [];
    const routes = createPluginRoutes({
      root: f.root, dataDir: path.join(f.dir, 'user'), specs: () => [f.spec], isLive: () => live,
      host: { call: async (m) => { if (hostDown) throw new Error('down'); assert.equal(m, 'host.status'); return { live: hostLive }; } },
      json: (res, code, body) => { res.code = code; res.body = body; }, log: (m) => logs.push(m), fetchImpl: fakeFetch(f.bytes),
    });
    const call = async (method, route, body = null) => { const res = {}; const hit = await routes.handle(method, route, body, res); return { hit, ...res }; };
    return { f, call, logs };
  }
  test('GET lists the plugin with its state; install then remove by click', async (t) => {
    const { f, call } = rig(t);
    let r = await call('GET', '/ui/api/plugins');
    assert.equal(r.code, 200);
    assert.equal(r.body.plugins[0].state, 'missing');
    assert.equal(r.body.loadsAtNextStart, true);
    assert.ok(!JSON.stringify(r.body).includes(f.root), 'no paths in the answer');
    r = await call('POST', '/ui/api/plugins/install', { id: 'demo-plugin' });
    assert.equal(r.code, 200);
    assert.equal(r.body.placed, 'now');
    assert.equal(r.body.plugin.state, 'installed');
    r = await call('POST', '/ui/api/plugins/remove', { id: 'demo-plugin' });
    assert.equal(r.code, 200);
    assert.equal(r.body.plugin.state, 'missing');
  });
  test('refused while live (the last tick or a fresh host.status), nothing changes', async (t) => {
    for (const o of [{ live: true }, { hostLive: true }]) {
      const { f, call } = rig(t, o);
      const r = await call('POST', '/ui/api/plugins/install', { id: 'demo-plugin' });
      assert.equal(r.code, 409);
      assert.equal(r.body.error, 'live-locked');
      assert.ok(!existsSync(f.root) || readdirSync(f.root).length === 0);
    }
  });
  test('a host that does not answer is not live (the engine may be closed)', async (t) => {
    const { call } = rig(t, { hostDown: true });
    const r = await call('POST', '/ui/api/plugins/install', { id: 'demo-plugin' });
    assert.equal(r.code, 200);
  });
  test('bad input and unknown ids are refused; other routes are not handled', async (t) => {
    const { call } = rig(t);
    assert.equal((await call('POST', '/ui/api/plugins/install', { id: '../x' })).code, 400);
    assert.equal((await call('POST', '/ui/api/plugins/install', { id: 'demo-plugin', url: 'https://evil.invalid' })).code, 400);
    assert.equal((await call('POST', '/ui/api/plugins/install', null)).code, 400);
    assert.equal((await call('POST', '/ui/api/plugins/remove', { id: 'nope' })).code, 404);
    assert.equal((await call('GET', '/ui/api/other')).hit, false);
    assert.deepEqual([...PLUGINS_ROUTES], ['/ui/api/plugins', '/ui/api/plugins/install', '/ui/api/plugins/remove']);
  });
  test('a download problem answers 502 with plain text', async (t) => {
    const f = fixture(t);
    const routes = createPluginRoutes({ root: f.root, dataDir: path.join(f.dir, 'user'), specs: () => [f.spec], isLive: () => false,
      host: { call: async () => ({ live: false }) }, json: (res, code, body) => { res.code = code; res.body = body; },
      fetchImpl: fakeFetch(f.bytes, { redirectTo: 'http://cdn.invalid/blob' }) });
    const res = {};
    await routes.handle('POST', '/ui/api/plugins/install', { id: 'demo-plugin' }, res);
    assert.equal(res.code, 502);
    assert.equal(res.body.error, 'not-https');
    assert.equal(typeof res.body.text, 'string');
  });
});
