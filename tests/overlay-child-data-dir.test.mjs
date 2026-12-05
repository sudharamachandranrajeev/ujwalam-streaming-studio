// SPDX-License-Identifier: GPL-3.0-or-later
// D491: the overlay child reads the feature switches from the data dir the host passes (--data-dir, the event core's
// data dir). On 2026-12-05 the installed app had no profile file, the child had no switches, every overlay switch read
// as off and the camera never popped. The ready line now says whether the child can decide camera pops (campop).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHILD = path.join(REPO, 'app', 'host', 'overlay', 'child.mjs');
const dirs = [];
const tmp = (p) => { const d = mkdtempSync(path.join(os.tmpdir(), p)); dirs.push(d); return d; };
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

function run(extra) {
  const root = tmp('ujw-child-dd-root-');
  mkdirSync(path.join(root, 'overlays'));
  const env = { ...process.env, UJWALAM_HEADLESS: '1' };
  delete env.UJWALAM_EVENT_CORE_API_TOKEN;
  const child = spawn(process.execPath, [CHILD, '--root', root, '--port', '0', '--feed-port', '0', ...extra], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env });
  let out = '';
  let err = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { err += d; });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill(); reject(new Error(`no ready line: ${err}`)); }, 15000);
    child.stdout.on('data', (d) => {
      out += d;
      const i = out.indexOf('\n');
      if (i < 0) return;
      clearTimeout(timer);
      const ready = JSON.parse(out.slice(0, i));
      child.once('exit', () => resolve({ ready, err }));
      child.stdin.end();
    });
    child.once('exit', (code) => { clearTimeout(timer); if (!out.includes('\n')) resolve({ code, err }); });
  });
}

test('--data-dir: the switches come from that dir; the ready line says the child can pop the camera', async () => {
  const d = tmp('ujw-child-dd-');
  writeFileSync(path.join(d, 'settings.json'), JSON.stringify({ features: { campop: true, 'campop-voice': true } }));
  const { ready, err } = await run(['--data-dir', d]);
  assert.equal(ready.type, 'ready');
  assert.equal(ready.campop, true, err);
  assert.doesNotMatch(err, /overlay flags off/);
});

test('a relative --data-dir is refused (exit 64), never resolved against the working folder', async () => {
  const r = await run(['--data-dir', 'relative/core']);
  assert.equal(r.code, 64);
  assert.equal(r.ready, undefined);
});
