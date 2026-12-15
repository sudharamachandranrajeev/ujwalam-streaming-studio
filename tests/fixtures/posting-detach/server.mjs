// SPDX-License-Identifier: GPL-3.0-or-later
// Test fixture (tests/posting-monitor-detach.test.mjs): stands in for the studio's UI server. It starts target.mjs the
// way monitor-autostart.mjs starts the posting tray (start-detached.mjs), then waits to be ended with its process tree.
//   node server.mjs <dir>
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startDetached } from '../../../services/posting/start-detached.mjs';

const dir = process.argv[2];
const target = path.join(path.dirname(fileURLToPath(import.meta.url)), 'target.mjs');
startDetached(process.execPath, [target, dir], { cwd: dir });
writeFileSync(path.join(dir, 'server.json'), JSON.stringify({ pid: process.pid }));
const keep = setInterval(() => {}, 1000);
setTimeout(() => { clearInterval(keep); process.exit(0); }, 120_000).unref(); // never outlives a broken test
