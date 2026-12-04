// SPDX-License-Identifier: GPL-3.0-or-later
// Windows Sandbox only (in-sandbox-inno.ps1, scenario g): starts an update exactly the way the studio's "Update
// available" button does, from a Node process inside the install folder. It runs with the installed build's own
// node.exe (<root>\program\runtime\node\node.exe, D481) and the installed build's own setup-update.mjs, sends the same
// POST the button sends, writes the answer to --out, then stays alive like the studio's server until the studio
// window (--studio-pid) is gone. The installer it starts is its child (detached), so the installer must neither close
// itself through this parent nor be killed with it (review M1, 2026-12-04). Its node.exe holds the program folder
// open until it ends, so the installer must wait for it before it replaces that folder (D481).
//   <root>\program\runtime\node\node.exe studio-update-sim.mjs --install-dir <root>\program --update-dir DIR
//     --out FILE [--studio-pid PID]
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const a = {};
for (let i = 2; i < process.argv.length; i += 2) a[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
const { createSetupUpdate, ROUTE } = await import(pathToFileURL(path.join(a['install-dir'], 'services', 'studio-ui', 'setup-update.mjs')).href);
const answer = {};
const su = createSetupUpdate({
  installDir: a['install-dir'],
  updateDir: a['update-dir'],
  hostStatus: async () => ({ live: false, recording: false, starting: false }),
  json: (_res, status, body) => { answer.status = status; answer.body = body; },
  log: (s) => { answer.log = [...(answer.log ?? []), s]; },
});
const before = await su.state(true);
await su.handle('POST', ROUTE, {}, null);
writeFileSync(a.out, JSON.stringify({ pid: process.pid, before: { ...before, zip: undefined }, ...answer }, null, 2));
const studio = Number(a['studio-pid'] ?? 0);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const timer = setInterval(() => { if (!studio || !alive(studio)) { clearInterval(timer); process.exit(0); } }, 500);
setTimeout(() => process.exit(0), 10 * 60_000).unref();
