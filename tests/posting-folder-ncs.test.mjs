// SPDX-License-Identifier: GPL-3.0-or-later
// 2026-11-30: a clip-look music-folder track whose own file name is an NCS name posts with its credit (it was render only,
// so no reel made after 2026-11-22 was ever packaged). Mocks only; temp dirs only; no network.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { folderTrackResolver, musicCredit, musicOf, parseNcsName } from '../services/posting/post-text.mjs';

const tmp = [];
const mk = () => { const d = mkdtempSync(path.join(process.env.UJWALAM_DATA_ROOT || os.tmpdir(), 'ujw-fncs-')); tmp.push(d); return d; };
after(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });

const NCS = 'Alex Skrindo - Jumbo ｜ House ｜ NCS - Copyright Free Music [v4Za061pQac].opus';
const NO_GENRE = 'Cartoon, Jéja - C U Again ft. Mikk Mäe (VIP) ｜ NCS - Copyright Free Music [NJNp6DnAAIo].opus';
const ID = '434d9dcafe17414b';
function dataWith(tracks) {
  const d = mk();
  mkdirSync(path.join(d, 'music'), { recursive: true });
  writeFileSync(path.join(d, 'music', 'library.json'), JSON.stringify({ version: 1, folder: 'C:\\Music', tracks }));
  return d;
}

describe('parseNcsName (same rule as montage_music.py parse_ncs_name)', () => {
  test('both bar kinds, with and without genre', () => {
    assert.deepEqual(parseNcsName(NCS), { artist: 'Alex Skrindo', title: 'Jumbo', youtubeId: 'v4Za061pQac' });
    assert.deepEqual(parseNcsName(NO_GENRE), { artist: 'Cartoon, Jéja', title: 'C U Again ft. Mikk Mäe (VIP)', youtubeId: 'NJNp6DnAAIo' });
    assert.equal(parseNcsName(NCS.replaceAll('｜', '|'))?.title, 'Jumbo');
  });
  test('anything else is not NCS: nothing repaired', () => {
    for (const n of ['My Song.mp3', 'A - B ｜ NCS - Copyright Free Music [short].opus', 'A - B ｜ NCS - Copyright Free Music [v4Za061pQac].exe',
      'A - B<x> ｜ NCS - Copyright Free Music [v4Za061pQac].opus', 'A - B ｜ NCS - Copyright Free Music [v4Za061pQac]x.opus', 7, null]) assert.equal(parseNcsName(n), null, String(n));
    assert.equal(parseNcsName(`${'A'.repeat(200)} - B ｜ NCS - Copyright Free Music [v4Za061pQac].opus`), null, 'artist over its limit');
  });
});

describe('musicOf with a folder track resolver', () => {
  const lib = (file) => folderTrackResolver(dataWith([{ id: ID, file, name: 'x' }]));
  test('an NCS-named folder track gets the NCS credit record and posts with its credit text', () => {
    const mm = musicOf({ kind: 'short', music: { source: 'user-folder', track: ID } }, { folderTrack: lib(`C:\\Music\\${NCS}`) });
    assert.equal(mm.library, 'ncs'); assert.equal(mm.origin, 'ncs-filename'); assert.equal(mm.trackId, ID);
    assert.equal(mm.credit.link, 'https://youtu.be/v4Za061pQac');
    const c = musicCredit(mm);
    assert.equal(c.use, 'credit');
    assert.match(c.text, /Alex Skrindo - Jumbo/);
  });
  test('without a resolver, or a non-NCS name, or an unknown id, it stays render only', () => {
    const row = { kind: 'short', music: { source: 'user-folder', track: ID } };
    assert.equal(musicCredit(musicOf(row)).renderOnly, true);
    assert.equal(musicCredit(musicOf(row, { folderTrack: lib('C:\\Music\\my own beat.mp3') })).renderOnly, true);
    assert.equal(musicCredit(musicOf({ ...row, music: { source: 'user-folder', track: 'ffffffffffffffff' } }, { folderTrack: lib(`C:\\Music\\${NCS}`) })).renderOnly, true);
    assert.equal(musicCredit(musicOf({ ...row, music: { source: 'user-folder' } }, { folderTrack: lib(`C:\\Music\\${NCS}`) })).renderOnly, true);
  });
  test('an unreadable library or a bad id never throws and never posts', () => {
    const r = folderTrackResolver(mk());
    assert.equal(r(ID), null);
    assert.equal(folderTrackResolver(undefined)(ID), null);
    assert.equal(lib(`C:\\Music\\${NCS}`)('../../etc'), null);
  });
});
