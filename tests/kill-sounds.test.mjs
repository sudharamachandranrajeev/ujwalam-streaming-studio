// SPDX-License-Identifier: GPL-3.0-or-later
// Bundled CC0 kill sounds (data/audio/kill-sounds/, made here), group listing, custom override precedence, path safety and HTTP serving.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_KILL_SOUNDS_DIR,
  KILL_SOUND_GROUPS,
  KILL_SOUNDS_MANIFEST_PATH,
  KILL_SOUNDS_PATH,
  isSafeSoundName,
  listKillSounds,
  resolveKillSoundFile,
} from '../services/overlay-server/kill-sounds.mjs';
import { createOverlayServer, createStaticServer } from '../services/overlay-server/index.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const tmp = (name) => mkdtempSync(path.join(os.tmpdir(), `ujw-ks-${name}-`));

function httpReq(port, reqPath, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: reqPath, method, headers: { Host: `127.0.0.1:${port}` } },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

test('bundled kill sounds: manifest integrity, SHA-256 hashes and group counts', () => {
  const raw = readFileSync(path.join(DEFAULT_KILL_SOUNDS_DIR, 'manifest.json'), 'utf8');
  const manifest = JSON.parse(raw);
  assert.equal(manifest.files.length, 17);
  for (const f of manifest.files) {
    assert.ok(KILL_SOUND_GROUPS.includes(f.group), `known group for ${f.name}`);
    assert.equal(f.licence, 'CC0 1.0 Universal', f.name);
    const bytes = readFileSync(path.join(DEFAULT_KILL_SOUNDS_DIR, f.name));
    assert.equal(sha256(bytes), f.sha256, `sha256 match for ${f.name}`);
  }
  const listed = listKillSounds();
  assert.deepEqual(Object.keys(listed.groups), [...KILL_SOUND_GROUPS]);
  assert.equal(listed.files.length, 17);
  assert.deepEqual(
    Object.fromEntries(KILL_SOUND_GROUPS.map((g) => [g, listed.groups[g].length])),
    { hit: 3, kill: 3, multi: 3, streak: 3, death: 3, win: 1, loss: 1 },
  );
  for (const f of listed.files) {
    assert.equal(f.source, 'bundled');
    assert.equal(f.url, `${KILL_SOUNDS_PATH}${f.name}`);
  }
});

test('kill-sounds helper: user override precedence, extra group files and fallback', () => {
  const dataDir = tmp('override');
  try {
    const ovDir = path.join(dataDir, 'sounds', 'kill-sounds');
    mkdirSync(ovDir, { recursive: true });
    const customOgg = Buffer.from('OggS-custom-kill-01');
    const customWav = Buffer.from('RIFF-custom-hit-02');
    const extraMp3 = Buffer.from('ID3-extra-kill-04');
    const unrelatedTxt = Buffer.from('ignore me');
    writeFileSync(path.join(ovDir, 'kill-01.ogg'), customOgg);
    writeFileSync(path.join(ovDir, 'hit-02.wav'), customWav);
    writeFileSync(path.join(ovDir, 'kill-04.mp3'), extraMp3);
    writeFileSync(path.join(ovDir, 'notes.txt'), unrelatedTxt);
    writeFileSync(path.join(ovDir, '.hidden.ogg'), customOgg);

    const listed = listKillSounds({ dataDir });
    const k1 = listed.groups.kill.find((x) => x.name === 'kill-01.ogg');
    assert.deepEqual({ source: k1.source, replaces: k1.replaces, url: k1.url }, {
      source: 'override', replaces: 'kill-01.ogg', url: '/_ujwalam/kill-sounds/kill-01.ogg',
    });
    const h2 = listed.groups.hit.find((x) => x.name === 'hit-02.wav');
    assert.deepEqual({ source: h2.source, replaces: h2.replaces, url: h2.url }, {
      source: 'override', replaces: 'hit-02.ogg', url: '/_ujwalam/kill-sounds/hit-02.wav',
    });
    const k4 = listed.groups.kill.find((x) => x.name === 'kill-04.mp3');
    assert.equal(k4.source, 'override');
    assert.equal(listed.files.some((x) => x.name === 'notes.txt' || x.name === '.hidden.ogg'), false);

    // Resolution prefers override and falls back to bundled for untouched files
    const r1 = resolveKillSoundFile('kill-01.ogg', { dataDir });
    assert.equal(r1.ok, true);
    assert.equal(r1.source, 'override');
    assert.deepEqual(readFileSync(r1.file), customOgg);

    const r2 = resolveKillSoundFile('hit-02.wav', { dataDir });
    assert.equal(r2.ok, true);
    assert.equal(r2.source, 'override');
    assert.deepEqual(readFileSync(r2.file), customWav);

    const rFallback = resolveKillSoundFile('kill-02.ogg', { dataDir });
    assert.equal(rFallback.ok, true);
    assert.equal(rFallback.source, 'bundled');

    // Removing the override falls back to bundled
    rmSync(path.join(ovDir, 'kill-01.ogg'));
    const rAfter = resolveKillSoundFile('kill-01.ogg', { dataDir });
    assert.equal(rAfter.ok, true);
    assert.equal(rAfter.source, 'bundled');
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test('kill-sounds helper: safe basename validation, traversal and symlink rejection', (t) => {
  for (const good of ['kill-01.ogg', 'hit-02.WAV', 'streak_custom.mp3', 'a.ogg']) {
    assert.equal(isSafeSoundName(good), true, good);
  }
  for (const bad of [
    '', '.', '..', '../kill-01.ogg', '..\\kill-01.ogg', 'sub/kill-01.ogg', 'a\\b.ogg',
    '.hidden.ogg', 'kill-01.txt', 'kill-01.exe', 'manifest.json', 'C:kill-01.ogg', 'a\0.ogg',
  ]) {
    assert.equal(isSafeSoundName(bad), false, bad);
    assert.equal(resolveKillSoundFile(bad).ok, false, bad);
  }

  const dataDir = tmp('symlink');
  try {
    const ovDir = path.join(dataDir, 'sounds', 'kill-sounds');
    mkdirSync(ovDir, { recursive: true });
    const outside = path.join(dataDir, 'secret.ogg');
    writeFileSync(outside, 'secret');
    try {
      symlinkSync(outside, path.join(ovDir, 'kill-01.ogg'));
    } catch (e) {
      if (e.code === 'EPERM' || e.code === 'EACCES') { t.skip('symlink creation requires elevated privilege on this host'); return; }
      throw e;
    }
    const r = resolveKillSoundFile('kill-01.ogg', { dataDir });
    assert.equal(r.ok, false);
    assert.equal(r.status, 403);
    assert.equal(r.reason, 'symlink');
    const listed = listKillSounds({ dataDir });
    assert.equal(listed.groups.kill.find((x) => x.name === 'kill-01.ogg').source, 'bundled', 'symlinks are skipped when scanning overrides');
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test('static server & overlay server: serves /_ujwalam/kill-sounds/manifest.json and audio with override precedence and security checks', async () => {
  const dir = tmp('http');
  try {
    const root = path.join(dir, 'legacy');
    const dataDir = path.join(dir, 'data');
    const ovDir = path.join(dataDir, 'sounds', 'kill-sounds');
    mkdirSync(path.join(root, 'overlays'), { recursive: true });
    mkdirSync(ovDir, { recursive: true });

    const overrideKill = Buffer.from('OggS-override-kill-01');
    const overrideWav = Buffer.from('RIFF-override-win');
    writeFileSync(path.join(ovDir, 'kill-01.ogg'), overrideKill);
    writeFileSync(path.join(ovDir, 'win-01.wav'), overrideWav);

    const s = createStaticServer({ root, port: 0, dataDir });
    const port = await s.listen();
    try {
      const mRes = await httpReq(port, KILL_SOUNDS_MANIFEST_PATH);
      assert.equal(mRes.status, 200);
      assert.match(mRes.headers['content-type'], /application\/json/);
      assert.equal(mRes.headers['cache-control'], 'no-store');
      const mJson = JSON.parse(mRes.body.toString('utf8'));
      assert.equal(mJson.groups.kill.find((x) => x.name === 'kill-01.ogg').source, 'override');
      assert.equal(mJson.groups.win.find((x) => x.name === 'win-01.wav').source, 'override');
      assert.equal(mJson.groups.hit.find((x) => x.name === 'hit-01.ogg').source, 'bundled');

      // Override file wins
      const ovRes = await httpReq(port, `${KILL_SOUNDS_PATH}kill-01.ogg`);
      assert.equal(ovRes.status, 200);
      assert.equal(ovRes.headers['content-type'], 'audio/ogg');
      assert.deepEqual(ovRes.body, overrideKill);

      const wavRes = await httpReq(port, `${KILL_SOUNDS_PATH}win-01.wav`);
      assert.equal(wavRes.status, 200);
      assert.equal(wavRes.headers['content-type'], 'audio/wav');
      assert.deepEqual(wavRes.body, overrideWav);

      // Bundled fallback
      const bunExpected = readFileSync(path.join(REPO, 'data', 'audio', 'kill-sounds', 'hit-01.ogg'));
      const bunRes = await httpReq(port, `${KILL_SOUNDS_PATH}hit-01.ogg`);
      assert.equal(bunRes.status, 200);
      assert.equal(bunRes.headers['content-type'], 'audio/ogg');
      assert.deepEqual(bunRes.body, bunExpected);

      // HEAD request
      const headRes = await httpReq(port, `${KILL_SOUNDS_PATH}hit-01.ogg`, 'HEAD');
      assert.equal(headRes.status, 200);
      assert.equal(Number(headRes.headers['content-length']), bunExpected.length);
      assert.equal(headRes.body.length, 0);

      // Traversal, dotfiles, bad extensions and missing files are refused
      for (const bad of [
        `${KILL_SOUNDS_PATH}../manifest.json`,
        `${KILL_SOUNDS_PATH}%2e%2e/manifest.json`,
        `${KILL_SOUNDS_PATH}.hidden.ogg`,
        `${KILL_SOUNDS_PATH}sub/kill-01.ogg`,
        `${KILL_SOUNDS_PATH}LICENSE-CC0.txt`,
        `${KILL_SOUNDS_PATH}does-not-exist.ogg`,
      ]) {
        const res = await httpReq(port, bad);
        assert.ok([400, 403, 404].includes(res.status), `${bad} -> ${res.status}`);
      }
    } finally { await s.close(); }

    // Also verify createOverlayServer passes dataDir through to static server
    const ovSrv = createOverlayServer({ root, dataDir, mission: false });
    await ovSrv.start();
    try {
      const r = await httpReq(ovSrv.staticPort, `${KILL_SOUNDS_PATH}kill-01.ogg`);
      assert.equal(r.status, 200);
      assert.deepEqual(r.body, overrideKill);
    } finally { await ovSrv.stop(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
