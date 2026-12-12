// SPDX-License-Identifier: GPL-3.0-or-later
// Elements pack 2 (D517 Looks follow-up, 2026-12-11): the drop folder is picked up on its own (fingerprint, one job,
// off air), imported elements get a suggested use from their file name (game mode titles full screen, every other
// pop in a box clear of the HUD), the uses file only names existing events, and the mode title pick.
// File names below are generic test names, not the user's files.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { createDropWatch, dropSignature, readLibrary } from '../services/looks/elements.mjs';
import { activeChatTriggers, admit, createChatBurst, deathReacts, elementsFor, faceMayPlay, loadUses, modeOf, modeTitleFor, placeRect, suggestUse, validateUses, USES_FILE, MISSION_THEME_FILE, hudZonesFile, liveEventsFile } from '../services/looks/element-uses.mjs';
import { createLooksRoutes } from '../services/studio-ui/looks-routes.mjs';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'ujw-ep2-'));
after(() => rmSync(tmp, { recursive: true, force: true }));
const uses = loadUses();
const theme = JSON.parse(readFileSync(MISSION_THEME_FILE, 'utf8')).canvases;
const zones = JSON.parse(readFileSync(hudZonesFile('codm'), 'utf8')).zones;
const liveEvents = JSON.parse(readFileSync(liveEventsFile('codm'), 'utf8')).events.map((e) => e.id);
const vid = (name, source = `${name}.mp4`, extra = {}) => ({ kind: 'video', name, source, ...extra });

describe('drop folder pickup', () => {
  test('the fingerprint changes on a new or changed file only, and skips other kinds and dot folders', () => {
    const d = path.join(tmp, 'drop');
    mkdirSync(path.join(d, 'sub'), { recursive: true });
    mkdirSync(path.join(d, '.hidden'), { recursive: true });
    writeFileSync(path.join(d, 'a.mp4'), 'x');
    const s1 = dropSignature(d);
    assert.match(s1, /^a\.mp4\|1\|\d+$/);
    writeFileSync(path.join(d, 'notes.txt'), 'ignored');
    writeFileSync(path.join(d, '.hidden', 'b.mp4'), 'ignored');
    assert.equal(dropSignature(d), s1, 'text files and dot folders do not count');
    writeFileSync(path.join(d, 'sub', 'c.png'), 'yy');
    const s2 = dropSignature(d);
    assert.notEqual(s2, s1);
    utimesSync(path.join(d, 'a.mp4'), new Date(), new Date(Date.now() + 5000));
    assert.notEqual(dropSignature(d), s2, 'a changed file counts');
    assert.equal(dropSignature(path.join(tmp, 'missing')), null);
  });

  test('the watch starts one import per change, retries a refused one, and never runs two at once', async () => {
    let sig = 'a', calls = 0, answer = { ok: true };
    const w = createDropWatch({ folder: () => 'x', signature: () => sig, startScan: async () => { calls++; return answer; }, setTimer: () => null, clearTimer: () => {} });
    assert.deepEqual(await w.tick(), { started: true, why: 'changed' });
    assert.equal((await w.tick()).why, 'busy', 'one run at a time');
    w.ended(true);
    assert.equal((await w.tick()).why, 'unchanged');
    sig = 'b'; answer = { ok: false, error: 'on-air' };
    assert.deepEqual(await w.tick(), { started: false, why: 'on-air' });
    answer = { ok: true };
    assert.equal((await w.tick()).started, true, 'after the stream it tries again');
    w.ended(true);
    assert.equal(calls, 3);
    sig = 'c';
    let release;
    const slow = createDropWatch({ folder: () => 'x', signature: () => sig, startScan: () => new Promise((r) => { release = r; }), setTimer: () => null, clearTimer: () => {} });
    const first = slow.tick();
    assert.equal((await slow.tick()).why, 'busy');
    release({ ok: true });
    assert.equal((await first).started, true);
    sig = '';
    assert.equal((await w.tick()).why, 'no-files');
  });

  test('review MED 3: an import stopped mid-run (going live) is retried; a clean run is kept over a restart', async () => {
    let calls = 0, saved = null;
    const store = { read: () => saved, write: (v) => { saved = v; } };
    const mk = (onAir = async () => false) => createDropWatch({ folder: () => 'x', signature: () => 's1', startScan: async () => { calls++; return { ok: true }; }, store, isOnAir: onAir, setTimer: () => null, clearTimer: () => {} });
    const w = mk();
    assert.equal((await w.tick()).started, true);
    w.ended(false); // stopped for the stream
    assert.equal(saved, null, 'a stopped run keeps no fingerprint');
    assert.equal((await w.tick()).started, true, 'retried');
    w.ended(true);
    assert.equal(saved, 's1');
    const again = mk();
    assert.equal((await again.tick()).why, 'unchanged', 'LOW 6: a restart with nothing new runs no pass');
    assert.equal(calls, 2);
    let reads = 0;
    const live = createDropWatch({ folder: () => 'x', signature: () => { reads++; return 's2'; }, startScan: async () => ({ ok: true }), isOnAir: async () => true, setTimer: () => null, clearTimer: () => {} });
    assert.equal((await live.tick()).why, 'on-air');
    assert.equal(reads, 0, 'LOW 7: the folder is not walked on air');
  });

  test('the looks routes import a new file on their own, off air only, through the one-job scan', async () => {
    const dataDir = path.join(tmp, 'data');
    mkdirSync(path.join(dataDir, 'elements'), { recursive: true });
    writeFileSync(path.join(dataDir, 'elements', 'new.mp4'), 'z');
    let onAir = true, scans = 0;
    const r = createLooksRoutes({ dataDir, isOnAir: async () => onAir, autoScanMs: 3_600_000, python: () => 'py',
      scan: async () => { scans++; return { ok: true, added: 1, failed: 0, skipped: 0 }; }, previews: { request: () => ({ state: 'none' }), status: () => ({ state: 'none' }) } });
    try {
      assert.equal((await r.watch.tick()).why, 'on-air');
      assert.equal(scans, 0, 'nothing runs on air');
      onAir = false;
      assert.equal((await r.watch.tick()).started, true);
      await new Promise((res) => setTimeout(res, 20));
      assert.equal(scans, 1);
      assert.equal((await r.watch.tick()).why, 'unchanged');
    } finally { r.watch.stop(); }
    const off = createLooksRoutes({ dataDir, isOnAir: async () => false, autoScanMs: 0, previews: { request: () => ({}), status: () => ({}) } });
    assert.equal(off.watch, null, 'autoScanMs 0 turns it off');
  });

  test('readLibrary passes the measured flash rate through', () => {
    const dataDir = path.join(tmp, 'lib');
    mkdirSync(path.join(dataDir, 'looks', 'elements'), { recursive: true });
    writeFileSync(path.join(dataDir, 'looks', 'elements', 'library.json'), JSON.stringify({ items: [{ id: 'imp-0123456789ab-1', kind: 'video', file: 'items/imp-0123456789ab.webm', flashPerSec: 1 }, { id: 'imp-0123456789ac-1', kind: 'video' }] }));
    const items = readLibrary(dataDir).items;
    assert.equal(items[0].flashPerSec, 1);
    assert.equal(items[1].flashPerSec, null);
  });
});

describe('uses data', () => {
  test('the shipped file is valid: only existing events, no box over the HUD, only the mode title full screen', () => {
    for (const [id, u] of Object.entries(uses.uses)) {
      for (const e of u.events) assert.ok(liveEvents.includes(e) || /^alert:(follow|sub|gift|raid|member|donation)$/.test(e) || ['manual:mode-title', 'look:camera-pops'].includes(e), `${id}: ${e}`);
      assert.equal(u.fullScreen, id === 'mode-title', `${id}: full screen only for the mode title`);
      assert.ok(u.maxMs <= (u.fullScreen ? 5000 : 3000));
    }
    assert.ok(uses.maxFlashPerSec <= 3);
    for (const p of Object.values(uses.places).filter((x) => x.space === 'game')) {
      for (const z of zones) {
        const [x, y, w, h] = p.box;
        assert.ok(!(x < z.box.x1 && x + w > z.box.x0 && y < z.box.y1 && y + h > z.box.y0), `clear of ${z.id}`);
      }
    }
  });

  test('a made-up event, a pop over the whole canvas, a box over the HUD or too big are refused', () => {
    const base = JSON.parse(readFileSync(USES_FILE, 'utf8'));
    const check = (mut) => { const u = structuredClone(base); mut(u); return () => validateUses(u, { liveEvents, hudZones: zones }); };
    assert.throws(check((u) => { u.uses['kill-pop'].events = ['match-start']; }), /match-start does not exist/);
    assert.throws(check((u) => { u.uses['kill-pop'].place = 'full'; }), /only a full-screen use/);
    assert.throws(check((u) => { u.places['game-right-mid'].box = [0.5, 0.7, 0.2, 0.2]; }), /HUD zone bottom-centre/);
    assert.throws(check((u) => { u.places['game-top-band'].box = [0.34, 0.27, 0.42, 0.2]; }), /maxAreaFrac|HUD/);
    assert.throws(check((u) => { u.maxFlashPerSec = 4; }), /flash safety/);
    assert.throws(check((u) => { u.uses['kill-pop'].maxMs = 9000; }), /maxMs/);
  });

  test('placement: pops stay inside the game picture on H and inside the visible part on V; the title fills the canvas', () => {
    for (const cv of ['h', 'v']) {
      const [gx, gy, gw, gh] = theme[cv].game;
      for (const [id, u] of Object.entries(uses.uses)) {
        const r = placeRect(uses, u.place, cv, theme);
        assert.ok(r, `${id} ${cv}`);
        assert.ok(r.every((n) => n >= -1e-9 && n <= 1 + 1e-9) && r[0] + r[2] <= 1 + 1e-6 && r[1] + r[3] <= 1 + 1e-6, `${id} ${cv} inside the canvas`);
        if (u.fullScreen) { assert.deepEqual(r, [0, 0, 1, 1]); continue; }
        if (uses.places[u.place].space === 'camera') { assert.deepEqual(r, theme[cv].camera, 'the camera frame fits the camera'); continue; }
        assert.ok(r[2] * r[3] < 0.1, `${id} ${cv}: not full screen (${r})`);
        if (uses.places[u.place].space === 'game' && !(cv === 'v' && uses.places[u.place].vCanvasBox)) {
          assert.ok(r[0] >= gx - 1e-6 && r[0] + r[2] <= gx + gw + 1e-6 && r[1] >= gy - 1e-6 && r[1] + r[3] <= gy + gh + 1e-6, `${id} ${cv} inside the game`);
        }
      }
    }
  });
});

describe('suggested use and mode title', () => {
  test('file names map to uses; game mode titles first', () => {
    const s = (n, src) => suggestUse(uses, vid(n, src));
    assert.deepEqual(s('Team_Deathmatch_typography_title_00000000_1080p'), { use: 'mode-title', mode: 'team deathmatch' });
    assert.deepEqual(s('Search_and_destroy_match_intro'), { use: 'mode-title', mode: 'search and destroy' });
    assert.deepEqual(s('Kill_confirmed_street_art_title'), { use: 'mode-title', mode: 'kill confirmed' });
    assert.deepEqual(s('Ranked_match_shield_emblem_display'), { use: 'mode-title', mode: 'ranked' });
    assert.deepEqual(s('Snipers Only'), { use: 'mode-title', mode: 'snipers only' });
    assert.deepEqual(s('Title_animation_displaying_text'), { use: 'mode-title', mode: null }, 'title words: the generic title');
    assert.deepEqual(s('intro_7', 'videos/game modes announcement/intro_7.mp4'), { use: 'mode-title', mode: null }, 'mode folder: the generic title');
    assert.equal(s('KO_street_poster_impact_burst').use, 'ko-pop');
    assert.equal(s('Cracked_skull_comic_shockwave').use, 'ko-pop');
    assert.equal(s('Winged_street_poster_medal_badge').use, 'win-badge');
    assert.equal(s('Shield_slamming_down_with_wings').use, 'win-badge');
    assert.equal(s('Tactical_emblem_popping_in').use, 'streak-badge');
    assert.equal(s('Animating_bottlecap_emblem_on_green').use, 'streak-badge');
    assert.equal(s('Badge_sliding_on_green_background').use, 'alert-banner');
    assert.equal(s('Three_vertical_banners_snapping').use, 'alert-banner');
    assert.equal(s('CRT_mini_frame_animation').use, 'camera-frame');
    assert.equal(s('frame').use, 'camera-frame');
    assert.equal(s('Brush_slashes_slicing_across_frame').use, 'sweep', 'slash words come before frame');
    assert.equal(s('Glitch_slashes_on_green_background').use, 'sweep');
    assert.equal(s('Comic_arrows_snapping_forward').use, 'sweep');
    assert.equal(s('Tactical_targeting_reticles_lock').use, 'kill-pop');
    assert.equal(s('Beam_trajectory_lines_on_green').use, 'kill-pop');
    assert.equal(s('Graphic_bursts_on_green_background').use, 'kill-pop');
    assert.equal(s('something_else'), null);
    assert.equal(suggestUse(uses, { kind: 'image', name: 'Stream_ticker_banner' }), null, 'only videos are pops');
    assert.equal(modeOf(uses, 'Free_For_All_typography_smash'), 'free for all');
  });

  test('mode title pick: the mode\'s own title, else the generic one, else none; unticked ones never play', () => {
    const e = [
      { id: 'imp-b-1', use: 'mode-title', mode: 'control' },
      { id: 'imp-a-1', use: 'mode-title', mode: null },
      { id: 'imp-c-1', use: 'mode-title', mode: 'domination', ticked: false },
      { id: 'imp-d-1', use: 'kill-pop', mode: null },
    ];
    assert.equal(modeTitleFor(e, 'Control').id, 'imp-b-1');
    assert.equal(modeTitleFor(e, 'domination').id, 'imp-a-1', 'unticked: the generic title');
    assert.equal(modeTitleFor(e, 'gun game').id, 'imp-a-1', 'unknown mode: the generic title');
    assert.equal(modeTitleFor(e, null).id, 'imp-a-1');
    assert.equal(modeTitleFor(e.filter((x) => x.mode), 'gun game'), null);
    assert.deepEqual(elementsFor(uses, e, 'kill').map((x) => x.id), ['imp-d-1']);
    assert.deepEqual(elementsFor(uses, e, 'medal'), []);
  });

  test('face reactions: private, never full screen, existing events only, one at a time with a 45 s cooldown; D521 chat bursts', () => {
    const f = (n) => suggestUse(uses, vid(n, `videos/streamer face based chat reactions/${n}.mp4`));
    assert.deepEqual(f('Streamer_performing_facepalm'), { use: 'face-reaction', mode: null, private: true, events: ['death'] });
    assert.deepEqual(f('Streamer_celebrating_with_fist_pump').events, ['multikill']);
    assert.deepEqual(f('Streamer_cheering_with_audience').events, ['win', 'mvp']);
    assert.deepEqual(f('Streamer_making_shushing_gesture').events, ['revenge']);
    assert.deepEqual(f('Comic_cutout_double_take').events, ['loss']);
    assert.deepEqual(f('Streamer_leaning_in_sharing_secret').events, [], 'chat-only reactions follow no game event');
    assert.equal(f('Team_Deathmatch_face').use, 'face-reaction', 'the face folder wins over title words');
    assert.equal(uses.uses['face-reaction'].fullScreen, false);
    const e = [{ id: 'imp-f-1', use: 'face-reaction', events: ['death'] }];
    assert.equal(elementsFor(uses, e, 'death').length, 1);
    assert.equal(elementsFor(uses, e, 'win').length, 0);
    assert.equal(faceMayPlay(uses, {}, 0), true);
    assert.equal(faceMayPlay(uses, { lastAt: 0, showingUntil: 3000 }, 2000), false, 'one at a time');
    assert.equal(faceMayPlay(uses, { lastAt: 0, showingUntil: 3000 }, 44_999), false, 'cooldown');
    assert.equal(faceMayPlay(uses, { lastAt: 0, showingUntil: 3000 }, 45_000), true);
    assert.deepEqual(activeChatTriggers(uses).map((r) => r.id), ['chat-laugh', 'chat-hype', 'chat-trash', 'chat-gg'], 'D521: the four approved bursts');
    assert.equal(uses.chatTriggers.burst.minViewers, 1, 'user 2026-12-12: one viewer');
    const one = createChatBurst(uses.chatTriggers.rules[0], uses.chatTriggers.burst);
    assert.equal(one.hit('v1', 'lol', 0), true, 'one message fires');
    assert.equal(one.hit('v1', 'lol', 60_000), false, 'the same viewer cannot loop it');
    assert.equal(one.hit('v2', 'lol', 61_000), true, 'another viewer can (the face cooldown still holds)');
    assert.equal(one.hit('v1', 'lol', 300_001), true, 'after 5 minutes again');
    const laugh = createChatBurst(uses.chatTriggers.rules[0], { ...uses.chatTriggers.burst, minViewers: 3 });
    assert.equal(laugh.hit('v1', 'LOL', 0), false);
    assert.equal(laugh.hit('v1', 'lol lol', 1000), false, 'one viewer repeating counts once');
    assert.equal(laugh.hit('v2', 'hello', 2000), false, 'no word, no count');
    assert.equal(laugh.hit('v2', 'lollipop', 2500), false, 'whole words only');
    assert.equal(laugh.hit('v2', 'lmao', 3000), false);
    assert.equal(laugh.hit('v3', 'that was \u{1F602}', 4000), true, 'three different viewers within 20 s');
    assert.equal(laugh.hit('v4', 'lol', 30_000), false, 'the window starts again');
    const gg = createChatBurst(uses.chatTriggers.rules[3], { minViewers: 2, windowSec: 20 });
    assert.equal(gg.hit('a', 'gg', 0) || gg.hit('b', 'gg', 1), false, 'gg counts only after a match');
    gg.gameEvent('win', 10);
    assert.equal(gg.hit('a', 'gg', 20), false);
    assert.equal(gg.hit('b', 'GG wp', 30), true);
    const ds = { streak: 0 };
    assert.equal(deathReacts(uses, ds, 0), false, 'a lone death after no streak: no face');
    assert.equal(deathReacts(uses, ds, 30_000), true, 'the second quick death');
    const ds2 = { streak: 3 };
    assert.equal(deathReacts(uses, ds2, 500_000), true, 'a streak ended');
    const u = JSON.parse(readFileSync(USES_FILE, 'utf8'));
    u.chatTriggers.rules[0].approved = false;
    assert.throws(() => validateUses(u, { liveEvents, hudZones: zones }), /approves/);
    const u2 = JSON.parse(readFileSync(USES_FILE, 'utf8'));
    u2.uses['face-reaction'].cooldownMs = 10000;
    assert.throws(() => validateUses(u2, { liveEvents, hudZones: zones }), /cooldown/);
  });

  test('admit: an unmeasured or too-flashy clip never plays; the length is held to the use', () => {
    assert.deepEqual(admit(uses, { flashPerSec: 0, durationSec: 8 }, 'kill-pop'), { ok: true, ms: uses.uses['kill-pop'].maxMs });
    assert.deepEqual(admit(uses, { flashPerSec: 1, durationSec: 0.9 }, 'kill-pop'), { ok: true, ms: 900 });
    assert.equal(admit(uses, { flashPerSec: 4 }, 'kill-pop').why, 'flash');
    assert.equal(admit(uses, { flashPerSec: null }, 'kill-pop').why, 'flash-unmeasured');
    assert.equal(admit(uses, { flashPerSec: 0 }, 'nope').why, 'unknown-use');
  });
});
