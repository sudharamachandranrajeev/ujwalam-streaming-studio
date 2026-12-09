// SPDX-License-Identifier: GPL-3.0-or-later
// NVENC self-heal at startup (launch.mjs healNvencAtStart, 2026-12-09): a host whose obs-nvenc start test failed is
// restarted once, only while nothing streams or records, with Go live held. Fakes only: no host, no device.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { healNvencAtStart } from '../services/studio-ui/launch.mjs';
import { createStartGate } from '../services/supervisor/updates.mjs';

const NV = 'NVIDIA GeForce RTX 4050 Laptop GPU';
const withNv = { adapter: NV, encoders: ['obs_x264', 'obs_nvenc_h264_tex'] };
const noNv = { adapter: NV, encoders: ['obs_x264'] };
const idle = { sinks: [{ id: 'record', kind: 'record', state: 'idle' }, { id: 'twitch', kind: 'stream', state: 'idle' }] };

function run({ infos, outputs = idle, restart = { result: 'swapped', running: 'new' }, gate = createStartGate() }) {
  const seq = [...infos];
  const calls = { restart: 0, log: [] };
  const p = healNvencAtStart({
    info: async () => { const i = seq.length > 1 ? seq.shift() : seq[0]; if (i instanceof Error) throw i; return i; },
    outputs: async () => { if (outputs instanceof Error) throw outputs; return outputs; },
    restart: async () => { calls.restart++; return restart; },
    gate, adapterRe: /nvidia/i, log: (m) => calls.log.push(m),
  });
  return p.then((r) => ({ r, calls, gate }));
}

describe('healNvencAtStart', () => {
  test('NVENC loaded: nothing happens', async () => {
    const { r, calls } = await run({ infos: [withNv] });
    assert.equal(r, 'ok');
    assert.equal(calls.restart, 0);
  });

  test('not an NVIDIA adapter, or no encoder list: not judged', async () => {
    assert.equal((await run({ infos: [{ adapter: 'Intel(R) UHD Graphics', encoders: ['obs_x264'] }] })).r, 'ok');
    assert.equal((await run({ infos: [{ adapter: NV }] })).r, 'ok');
  });

  test('NVENC missing and nothing on air: one planned restart, gate released, healed', async () => {
    const { r, calls, gate } = await run({ infos: [noNv, withNv] });
    assert.equal(r, 'healed');
    assert.equal(calls.restart, 1);
    assert.equal(gate.state().held, null);
  });

  test('still missing after the restart: reported, no second restart', async () => {
    const { r, calls } = await run({ infos: [noNv, noNv] });
    assert.equal(r, 'still-missing');
    assert.equal(calls.restart, 1);
    assert.match(calls.log.at(-1), /still missing/);
  });

  test('a recording runs, or the state cannot be read: never restarted', async () => {
    const rec = { sinks: [{ id: 'record', kind: 'record', state: 'live' }] };
    for (const outputs of [rec, new Error('host busy'), null]) {
      const { r, calls, gate } = await run({ infos: [noNv], outputs });
      assert.equal(r, 'busy');
      assert.equal(calls.restart, 0);
      assert.equal(gate.state().held, null);
    }
  });

  test('a start already holds the gate: not restarted', async () => {
    const gate = createStartGate();
    await gate.hold('something else');
    const { r, calls } = await run({ infos: [noNv], gate });
    assert.equal(r, 'busy');
    assert.equal(calls.restart, 0);
  });

  test('restart refused or throwing: failed, gate released', async () => {
    const { r, gate } = await run({ infos: [noNv], restart: { result: 'refused', reason: 'the host is restarting' } });
    assert.equal(r, 'failed');
    assert.equal(gate.state().held, null);
  });

  test('host.info fails: unchecked', async () => {
    assert.equal((await run({ infos: [new Error('timeout')] })).r, 'unchecked');
  });
});
