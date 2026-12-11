// SPDX-License-Identifier: GPL-3.0-or-later
// Release 1.0 phase 3 (D453): Facebook and Instagram are normal outputs of Settings > Stream.
//   - Add output lists them; add / remove through the Settings > Stream save route over a fake host: the plan the host
//     gets has (or no longer has) their sinks at once, no restart (D387 apply path); refusals in plain words;
//   - the Instagram two-field save (Stream URL + Stream key; the full URL with the key on its end in the URL box) with
//     its status sentences and refusal texts; the Facebook status sentences;
//   - the one-time move of the old facebook-live / instagram-live flags into the setup.
// Memory credential stores and a fake host only: no Credential Manager, no Meta call. Every value is a throwaway string.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { noteKeySaved } from '../services/outputs/instagram.mjs';
import { createLiveExtras, facebookStatusText, INSTAGRAM_NEED_TEXT, INSTAGRAM_READY_TEXT } from '../services/studio-ui/live-extras-routes.mjs';
import { MIGRATED_FILE, migrateLiveExtras } from '../services/studio-ui/live-extras-migrate.mjs';
import { createSettingsRoutes } from '../services/studio-ui/settings-routes.mjs';
import { writeLiveStart } from '../services/studio-ui/stream-apply.mjs';
import { FACEBOOK_OWN_ENCODE, newOutputId, outputSummary, readOptions, readSetup, seedSetup, setupProblems, writeSetup } from '../services/studio-ui/stream-setup.mjs';

const dirs = [];
const mk = () => { const d = mkdtempSync(path.join(os.tmpdir(), 'ujw-r1p3-')); dirs.push(d); return d; };
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const memStore = (v = null) => { let x = v; return { get: async () => x, set: async (s) => { x = s; }, delete: async () => { const had = x !== null; x = null; return had; }, peek: () => x }; };
const FB = { id: 'facebook', name: 'Facebook', platform: 'facebook', canvas: 'H', enabled: true };
const IG = { id: 'instagram', name: 'Instagram', platform: 'instagram', canvas: 'V', enabled: true };
const IG_SERVER = 'rtmps://edgetee-upload.test.example:443/rtmp/';
const IG_KEY = '17999999999999999?s_bl=1&s_test=1'; // throwaway

function fakeHost() {
  const h = {
    configures: [], states: { 'youtube-h': 'idle', 'youtube-v': 'idle', twitch: 'idle', kick: 'idle', record: 'idle' },
    async call(m, p) {
      if (m === 'outputs.status') return { sinks: Object.entries(h.states).map(([id, state]) => ({ id, kind: id.startsWith('record') ? 'record' : 'stream', state })) };
      if (m === 'outputs.configure') { h.configures.push(p); return { configured: true }; }
      if (m === 'host.status') return { live: false };
      throw Object.assign(new Error('method-not-found'), { code: 'NO_METHOD' });
    },
  };
  return h;
}
function boot() {
  const dataDir = mk();
  const host = fakeHost();
  writeLiveStart(dataDir, { live: true, planFile: path.join(dataDir, 'outputs', 'stream-setup-plan.json'), paramsFile: path.join(dataDir, 'host', 'outputs-params.json') });
  const routes = createSettingsRoutes({ dataDir, host, flags: { isOn: (id) => id === 'stream-settings' || id === 'outputs-panel' }, json: (res, status, body) => { res.status = status; res.body = body; } });
  const call = async (method, route, body) => { const res = {}; await routes.handle(method, route, body, res); return res; };
  return { dataDir, host, call, save: (setup) => call('POST', '/ui/api/stream/setup', { setup }) };
}
const multi = () => { const s = seedSetup(); s.canvasMode = 'multi'; return s; };
const sinkIds = (params) => params.sinks.map((s) => s.id);

describe('Add output: Facebook and Instagram next to YouTube, Twitch and Kick', () => {
  test('listed in the platform choices, one each, Facebook landscape and Instagram portrait', () => {
    const p = readOptions().platforms;
    assert.deepEqual(p.map((x) => x.label), ['YouTube', 'Twitch', 'Kick', 'Facebook', 'Instagram', 'Custom server']); // D520
    assert.deepEqual(p.find((x) => x.id === 'facebook').canvases, ['H']);
    assert.deepEqual(p.find((x) => x.id === 'instagram').canvases, ['V']);
    const s = multi();
    assert.equal(newOutputId(s, 'facebook'), 'facebook');
  });

  test('add both: saved and applied at once (no restart); Facebook shares the Twitch rung, Instagram the portrait canvas', async () => {
    const c = boot();
    const s = multi();
    s.outputs.push(FB, IG);
    const r = await c.save(s);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual([r.body.appliesAt, r.body.applied], ['now', true]);
    const sent = c.host.configures.at(-1);
    assert.ok(sinkIds(sent).includes('facebook') && sinkIds(sent).includes('instagram'), sinkIds(sent).join());
    const fb = sent.sinks.find((x) => x.id === 'facebook');
    assert.equal(fb.rung, sent.sinks.find((x) => x.id === 'twitch').rung, 'no new encoder for Facebook');
    assert.deepEqual(fb.target, { transport: 'rtmps', urlRef: 'Ujwalam/stream/facebook-server', keyRef: 'Ujwalam/stream/facebook' });
    const ig = sent.sinks.find((x) => x.id === 'instagram');
    assert.equal(sent.rungs.find((x) => x.id === ig.rung).canvas, 'V');
    assert.ok(!/rtmps?:\/\//.test(JSON.stringify([fb, ig])), 'target names only (no address, no key)');
    assert.match(r.body.summaries.facebook, /Main canvas$/);
    assert.match(r.body.summaries.instagram, /Portrait canvas$/);
    // The Outputs panel lists them as normal outputs.
    const panel = await c.call('GET', '/ui/api/outputs/panel', null);
    const rows = panel.body.outputs.filter((o) => o.platform === 'facebook' || o.platform === 'instagram');
    assert.deepEqual(rows.map((o) => [o.id, o.enabled, o.inPlan]), [['facebook', true, true], ['instagram', true, true]]);

    // Remove Facebook, switch Instagram off: Facebook leaves the plan at once; Instagram stays configured but off.
    const next = { ...s, outputs: s.outputs.filter((o) => o.id !== 'facebook').map((o) => (o.id === 'instagram' ? { ...o, enabled: false } : o)) };
    const r2 = await c.save(next);
    assert.equal(r2.body.applied, true);
    assert.deepEqual([sinkIds(c.host.configures.at(-1)).includes('facebook'), sinkIds(c.host.configures.at(-1)).includes('instagram')], [false, true]);
    const toggle = await c.call('POST', '/ui/api/outputs/toggle', { id: 'instagram', on: true });
    assert.deepEqual([toggle.status, toggle.body.enabled], [200, true]);
    assert.equal(readSetup(c.dataDir).setup.outputs.find((o) => o.id === 'instagram').enabled, true);
  });

  test('refusals in plain words: a second Facebook, Facebook with its own bitrate, Instagram on the main canvas', () => {
    const two = multi(); two.outputs.push(FB, { ...FB, id: 'facebook-2' });
    assert.ok(setupProblems(two, { upscale: true }).some((p) => p.message === 'Only one Facebook output can be added.'));
    const own = multi(); own.outputs.push({ ...FB, video: { output: '1080p', bitrateKbps: 6000 } });
    assert.ok(setupProblems(own, { upscale: true }).some((p) => p.message === 'Facebook uses a shared stream and has no bitrate of its own.'));
    const igH = multi(); igH.outputs.push({ ...IG, canvas: 'H' });
    assert.ok(setupProblems(igH, { upscale: true }).some((p) => /Instagram takes the V canvas/.test(p.message)));
  });

  test('"Main canvas only" keeps the Instagram output listed but out of the plan (like every portrait output)', async () => {
    const c = boot();
    const s = seedSetup(); s.canvasMode = 'main'; s.outputs.push(IG);
    const r = await c.save(s);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(sinkIds(c.host.configures.at(-1)).includes('instagram'), false);
    assert.equal(r.body.summaries.instagram, 'Needs Main + portrait · Portrait canvas');
  });
});

describe('Instagram output: two boxes, Open Instagram Live, status', () => {
  const res = () => { const r = { status: null, body: null }; return [r, (_x, code, body) => { r.status = code; r.body = body; }]; };
  const rig = () => {
    const d = mk(); const server = memStore(); const key = memStore(); const opened = [];
    const ex = createLiveExtras({ dataDir: d, facebookOn: () => false, instagramOn: () => true, enabledOf: () => true, igServerStore: server, igKeyStore: key,
      browserOpen: async (u) => { opened.push(u); }, outputLive: async () => 'idle',
      facebook: { status: async () => ({ connected: false }), readState: () => ({ live: [] }) } });
    const post = async (route, body) => { const [r, json] = res(); await ex.handle('POST', route, body, null, json); return r; };
    const get = async () => { const [r, json] = res(); await ex.handle('GET', '/ui/api/golive/extras', null, null, json); return r.body; };
    return { d, server, key, opened, post, get };
  };

  test('before a paste: "Paste a new key"; Open Instagram Live opens instagram.com', async () => {
    const c = rig();
    assert.equal((await c.get()).instagram.text, INSTAGRAM_NEED_TEXT);
    assert.equal(INSTAGRAM_NEED_TEXT, 'Paste a new key: Instagram gives a new one for every live');
    await c.post('/ui/api/golive/instagram/open', {});
    assert.deepEqual(c.opened, ['https://www.instagram.com/']);
  });

  test('Stream URL + Stream key in two boxes: saved, never echoed, "Ready for your next stream"', async () => {
    const c = rig();
    const r = await c.post('/ui/api/golive/instagram/paste', { server: IG_SERVER, key: IG_KEY });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual([c.server.peek(), c.key.peek()], [IG_SERVER, IG_KEY]);
    assert.ok(!JSON.stringify(r.body).includes('17999999999999999') && !JSON.stringify(r.body).includes('edgetee'), 'nothing pasted is echoed');
    assert.equal(r.body.instagram.text, INSTAGRAM_READY_TEXT);
    assert.equal(INSTAGRAM_READY_TEXT, 'Ready for your next stream');
  });

  test('the full URL with the key on its end in the Stream URL box (key box empty, or the same key in both)', async () => {
    for (const body of [{ server: IG_SERVER + IG_KEY, key: '' }, { server: IG_SERVER + IG_KEY, key: IG_KEY }, { server: IG_SERVER.slice(0, -1), key: IG_KEY }]) {
      const c = rig();
      const r = await c.post('/ui/api/golive/instagram/paste', body);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.deepEqual([c.server.peek(), c.key.peek()], [IG_SERVER, IG_KEY]);
    }
  });

  test('refusal texts: no key, not a secure address, key with spaces', async () => {
    const c = rig();
    let r = await c.post('/ui/api/golive/instagram/paste', { server: IG_SERVER, key: '' });
    assert.deepEqual([r.status, r.body.text], [400, 'The stream address has no stream key at its end.']);
    r = await c.post('/ui/api/golive/instagram/paste', { server: 'rtmp://edgetee-upload.test.example/rtmp/', key: IG_KEY });
    assert.deepEqual([r.status, r.body.text], [400, 'The stream URL must start with rtmps:// (a secure address).']);
    r = await c.post('/ui/api/golive/instagram/paste', { server: IG_SERVER, key: 'two words' });
    assert.deepEqual([r.status, r.body.text], [400, 'The stream key looks wrong: it should be one piece of text with no spaces.']);
    assert.deepEqual([c.server.peek(), c.key.peek()], [null, null], 'nothing stored on a refusal');
  });

  test('a missing or used key at Go live: Instagram skipped with one sentence, the rest goes live', async () => {
    const c = rig();
    const d = mk();
    const ex = createLiveExtras({ dataDir: d, facebookOn: () => false, instagramOn: () => true, enabledOf: () => true, igServerStore: memStore(), igKeyStore: memStore() });
    const r = await ex.beforeStart({ sinks: null, planned: ['youtube-h', 'instagram'] });
    assert.deepEqual([r.ok, r.sinks], [true, ['youtube-h']]);
    assert.equal(r.skipped[0].text, 'Instagram skipped: no new stream key was pasted for this stream. Paste the new key in Settings > Stream, Instagram output.');
    noteKeySaved(d);
    assert.deepEqual((await ex.beforeStart({ sinks: null, planned: ['youtube-h', 'instagram'] })).skipped, []);
    // switched off in Settings: not in the start, no skip sentence
    const off = createLiveExtras({ dataDir: c.d, facebookOn: () => false, instagramOn: () => true, enabledOf: () => false, igServerStore: memStore(), igKeyStore: memStore() });
    assert.deepEqual(await off.beforeStart({ sinks: null, planned: ['youtube-h', 'instagram'] }), { ok: true, sinks: ['youtube-h'], skipped: [] });
    // one output switched on while live: the start names it, so it counts as on
    const one = await off.beforeStart({ sinks: ['instagram'], planned: ['youtube-h', 'instagram'] });
    assert.deepEqual(one.skipped.map((s) => s.reason), ['instagram-key-missing']);
  });
});

describe('Facebook output: status sentences', () => {
  test('not connected, sign-in without Page live permission, no Page, ready', () => {
    assert.equal(facebookStatusText(null), 'Facebook is not connected. Click Connect with Facebook.');
    assert.equal(facebookStatusText({ connected: true, scopesOk: false }), 'Your Facebook sign-in cannot go live on a Page yet. Click Connect with Facebook and allow it.');
    assert.equal(facebookStatusText({ connected: true, scopesOk: true, page: null }), 'Pick the Page to go live on.');
    assert.equal(facebookStatusText({ connected: true, scopesOk: true, page: { id: '1', name: 'Test Page' } }), 'Goes live on your Page "Test Page". The live video is made at each Go live.');
  });
  test('the Page list and Page pick work before the output is saved (the editor shows them)', async () => {
    const picked = [];
    const ex = createLiveExtras({ dataDir: mk(), facebookOn: () => false, instagramOn: () => false, igServerStore: memStore(), igKeyStore: memStore(),
      facebook: { listPages: async () => [{ id: '7', name: 'Test Page', canLive: true }], choosePage: async (id) => { picked.push(id); return { pageId: id, name: 'Test Page' }; }, status: async () => ({ connected: true, scopesOk: true, page: null }), readState: () => ({ live: [] }) } });
    const out = {};
    await ex.handle('GET', '/ui/api/golive/facebook/pages', null, null, (_r, code, body) => Object.assign(out, { code, body }));
    assert.deepEqual([out.code, out.body.pages.map((p) => p.name)], [200, ['Test Page']]);
    await ex.handle('POST', '/ui/api/golive/facebook/page', { pageId: '7' }, null, (_r, code, body) => Object.assign(out, { code, body }));
    assert.deepEqual([out.code, picked], [200, ['7']]);
  });
});

describe('the old flags move into the setup once', () => {
  const ON = { streamSettingsOn: true };
  const saved = (d) => assert.equal(writeSetup(d, seedSetup(), { upscale: true }).ok, true);
  const ticks = (d, v) => { mkdirSync(path.join(d, 'outputs'), { recursive: true }); writeFileSync(path.join(d, 'outputs', 'golive-extras.json'), JSON.stringify(v)); };
  test('flag on and ticked: the output appears switched on; once only (a removed output stays removed)', async () => {
    const d = mk();
    saved(d);
    ticks(d, { facebook: true, instagram: true });
    const r = await migrateLiveExtras(d, ON);
    assert.deepEqual(r.moved, ['facebook', 'instagram']);
    const outs = readSetup(d).setup.outputs;
    assert.deepEqual(outs.filter((o) => o.id === 'facebook' || o.id === 'instagram').map((o) => [o.id, o.canvas, o.enabled]), [['facebook', 'H', true], ['instagram', 'V', true]]);
    assert.ok(existsSync(path.join(d, MIGRATED_FILE)));
    const s = readSetup(d).setup;
    writeSetup(d, { ...s, outputs: s.outputs.filter((o) => o.id !== 'facebook') }, { upscale: true });
    assert.deepEqual(await migrateLiveExtras(d, ON), { moved: [], skipped: 'already' });
    assert.equal(readSetup(d).setup.outputs.some((o) => o.id === 'facebook'), false);
  });
  test('a key pasted before (not ticked): Instagram appears switched off; a Facebook live made before: Facebook appears', async () => {
    const d = mk();
    saved(d);
    noteKeySaved(d);
    writeFileSync(path.join(d, 'outputs', 'facebook-live-state.json'), JSON.stringify({ live: [] }));
    assert.deepEqual((await migrateLiveExtras(d, ON)).moved, ['facebook', 'instagram']);
    assert.deepEqual(readSetup(d).setup.outputs.filter((o) => o.id === 'instagram').map((o) => o.enabled), [false]);
  });
  test('flag stream-settings off (the start uses alpha-live.json): nothing written, no marker, tried again later', async () => {
    const d = mk(); saved(d);
    ticks(d, { facebook: true, instagram: true });
    assert.deepEqual(await migrateLiveExtras(d, { streamSettingsOn: false }), { moved: [], skipped: 'flag-off' });
    assert.equal(existsSync(path.join(d, MIGRATED_FILE)), false);
    assert.equal(readSetup(d).setup.outputs.some((o) => o.platform === 'facebook'), false);
    assert.deepEqual((await migrateLiveExtras(d, ON)).moved, ['facebook', 'instagram'], 'moved once the flag is on');
  });
  test('no saved stream setup: no setup file is made (the next start keeps its plan), no marker, one log line', async () => {
    const d = mk();
    ticks(d, { facebook: true, instagram: true });
    const lines = [];
    assert.deepEqual(await migrateLiveExtras(d, { ...ON, log: (l) => lines.push(l) }), { moved: [], skipped: 'no-setup' });
    assert.equal(existsSync(path.join(d, 'stream-setup.json')), false);
    assert.equal(existsSync(path.join(d, MIGRATED_FILE)), false);
    assert.equal(lines.length, 1);
  });
  test('a settings file that cannot be read: one log line, the old switch taken as on', async () => {
    const d = mk(); saved(d);
    ticks(d, { facebook: true, instagram: false });
    writeFileSync(path.join(d, 'settings.json'), '{ not json');
    const lines = [];
    assert.deepEqual((await migrateLiveExtras(d, { ...ON, log: (l) => lines.push(l) })).moved, ['facebook']);
    assert.ok(lines.some((l) => /settings\.json could not be read/.test(l)), lines.join('|'));
  });
  test('flag switched off before, or never used: nothing added', async () => {
    const d = mk();
    saved(d);
    ticks(d, { facebook: true, instagram: false });
    writeFileSync(path.join(d, 'flags.local.json'), JSON.stringify({ flags: { 'facebook-live': false } }));
    assert.deepEqual((await migrateLiveExtras(d, ON)).moved, []);
    assert.equal(readSetup(d).setup.outputs.some((o) => o.platform === 'facebook' || o.platform === 'instagram'), false);
    assert.equal(readFileSync(path.join(d, MIGRATED_FILE), 'utf8').includes('"moved": []'), true);
  });
});

describe('D453 review', () => {
  test('Facebook with no Twitch or Kick output to share: the summary says it adds one more video encode', () => {
    const s = seedSetup();
    const withTw = { ...s, outputs: [...s.outputs, FB] };
    assert.ok(!outputSummary(withTw, FB).includes(FACEBOOK_OWN_ENCODE), outputSummary(withTw, FB));
    const alone = { ...s, outputs: [...s.outputs.filter((o) => o.platform !== 'twitch' && o.platform !== 'kick'), FB] };
    assert.ok(outputSummary(alone, FB).endsWith(FACEBOOK_OWN_ENCODE), outputSummary(alone, FB));
  });
  test('no Facebook / Instagram output: GET extras makes no Facebook status call and reads no key file; the editor asks', async () => {
    let calls = 0;
    const ex = createLiveExtras({ dataDir: mk(), facebookOn: () => false, instagramOn: () => false, igServerStore: memStore(), igKeyStore: memStore(),
      facebook: { status: async () => { calls++; return { connected: false }; }, readState: () => ({ live: [] }) } });
    const out = {};
    const get = (q) => ex.handle('GET', '/ui/api/golive/extras', q, null, (_r, code, body) => Object.assign(out, { code, body }));
    await get(null);
    assert.equal(calls, 0);
    await get({ for: '' });
    assert.equal(calls, 0);
    await get({ for: 'facebook' });
    assert.deepEqual([calls, out.body.facebook.text], [1, 'Facebook is not connected. Click Connect with Facebook.']);
    await get({ for: 'instagram' });
    assert.equal(calls, 1);
    assert.equal(out.body.instagram.text, INSTAGRAM_NEED_TEXT);
  });
});
