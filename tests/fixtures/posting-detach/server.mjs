// SPDX-License-Identifier: GPL-3.0-or-later
// Test fixture (tests/posting-monitor-detach.test.mjs): stands in for the studio's UI server. It starts the posting tray
// the way monitor-autostart.mjs does (start-detached.mjs: the tray's --detach hand-over), writes the result once the
// hand-over has ended, then waits to be ended with its process tree.
//   node server.mjs <dir> <tray exe>
import { renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { startTrayDetached } from '../../../services/posting/start-detached.mjs';

const [dir, exe] = process.argv.slice(2);
const keep = setInterval(() => {}, 1000);
setTimeout(() => { clearInterval(keep); process.exit(0); }, 120_000).unref(); // never outlives a broken test
const r = await startTrayDetached(exe); // resolves on the hand-over's exit (or its cap)
writeFileSync(path.join(dir, 'server.tmp'), JSON.stringify({ pid: process.pid, ok: r.ok, code: r.code, detachPid: r.pid }));
renameSync(path.join(dir, 'server.tmp'), path.join(dir, 'server.json'));
