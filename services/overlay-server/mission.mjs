// SPDX-License-Identifier: GPL-3.0-or-later
// D495 military mission theme: the server side of the Ujwalam Mission page (pages/ujwalam-mission). Node stdlib only.
//
// It keeps the mission state of one stream and hands the page a snapshot at /_ujwalam/mission.json:
//   - session and match counts from the live game events (D494 feed frame 'game': kill, death, medal, multikill, win,
//     loss, mvp, revenge), the after-action report (AAR) on each win or loss, the running service record;
//   - the operation name (generated from data/overlays/mission-theme.json words, or voted by chat with !op 1|2|3);
//   - the reserve roster (!enlist): one generated callsign per viewer, reset each stream unless the setting
//     mission-keep-callsigns keeps it in <dataDir>/mission-roster.json (default: reset);
//   - intel tips (!intel <tip>), the mission prediction (!yes / !no, settled by the next win or loss);
//   - the look (tone and palette), picked once per stream with the seeded pool from the switched-on looks.
// Effects (mil-*) are fired through `publish(name, meta)` (the bridge's guarded publishEffect), so the effect guards
// (budget, cooldown, region, flash, brake) decide every play. The page draws; nothing here touches the canvas.
//
// Chat text is untrusted. Only these commands are read: !enlist, !op <1-3>, !intel <tip>, !yes, !no. A name or tip
// keeps letters, digits and a few punctuation marks, is length-capped, and is rendered by the page with textContent.
// Anything that looks like a link is dropped. Nothing from chat is written to disk except the kept roster (opt-in).

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool, mulberry32 } from './guards.mjs';
import { createSitrep, loadSitrep, validateSitrep } from './sitrep.mjs';

export const DEFAULT_MISSION_THEME_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'overlays', 'mission-theme.json');
export const ROSTER_FILE = 'mission-roster.json';

export const MISSION_FLAGS = Object.freeze({
  master: 'mission', briefing: 'mission-briefing', firstKill: 'mission-briefing-first-kill', debrief: 'mission-debrief',
  clock: 'mission-clock', record: 'mission-record', helmet: 'mission-helmet', compass: 'mission-compass', frame: 'mission-feed-frame',
  kill: 'mission-kill-fx', death: 'mission-death-fx', chat: 'mission-chat', keep: 'mission-keep-callsigns',
  sitrep: 'mission-sitrep', sitrepVoice: 'mission-sitrep-voice', // D500
});
export const TONES = Object.freeze(['cinematic', 'realistic', 'arcade']);
export const PALETTES = Object.freeze(['olive', 'nvg', 'blue']);
export const toneFlag = (t) => `mission-tone-${t}`;
export const paletteFlag = (p) => `mission-palette-${p}`;
/** Every flag id the mission theme reads (data/flags.json must define each one). */
export const ALL_MISSION_FLAGS = Object.freeze([...Object.values(MISSION_FLAGS), ...TONES.map(toneFlag), ...PALETTES.map(paletteFlag)]);

export const MISSION_EFFECTS = Object.freeze({
  briefing: 'mil-briefing', debrief: 'mil-debrief', medal: 'mil-medal', kill: 'mil-tango', death: 'mil-down',
  enlist: 'mil-enlist', intel: 'mil-intel', uav: 'mil-uav', vote: 'mil-opvote', predict: 'mil-predict',
  tminus: 'mil-tminus', exfil: 'mil-exfil', round: 'mil-round', sitrep: 'mil-sitrep',
});
/** D500: the corner cards a SITREP line never covers (it is skipped while one shows). */
const SITREP_YIELDS_TO = Object.freeze(['mil-briefing', 'mil-debrief']);
const CARD_MS_FALLBACK = 20_000;
const SITREP_LOG_MS = 60_000;
/** Effects a person may fire by hand (studio button, control page, hotkey): host effect.fire with one of these names. */
export const MANUAL_EFFECTS = Object.freeze(['mil-briefing', 'mil-debrief', 'mil-tminus', 'mil-exfil', 'mil-round', 'mil-opvote', 'mil-predict', 'mil-uav']);

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const BOX = (b) => Array.isArray(b) && b.length === 4 && b.every((n) => typeof n === 'number' && n >= 0 && n <= 1) && b[2] > 0 && b[3] > 0 && b[0] + b[2] <= 1.0001 && b[1] + b[3] <= 1.0001;
const WORD = /^[A-Z][A-Z0-9-]{0,15}$/;

/** Throws RangeError on a bad theme file; returns it. */
export function validateMissionTheme(t) {
  const errs = [];
  const bad = (m) => errs.push(m);
  if (!isObj(t) || t.version !== 1) throw new RangeError('mission theme: version must be 1');
  for (const cv of ['h', 'v']) {
    const c = t.canvases?.[cv];
    if (!isObj(c)) { bad(`canvases.${cv} missing`); continue; }
    for (const k of ['game', 'corner', 'compass', 'camera']) if (!BOX(c[k])) bad(`canvases.${cv}.${k} must be [x, y, w, h] inside the canvas`);
    if (c.cornerAlt !== undefined && !BOX(c.cornerAlt)) bad(`canvases.${cv}.cornerAlt`);
    if (c.altWhenFlag !== undefined && !/^[a-z0-9-]{1,40}$/.test(c.altWhenFlag)) bad(`canvases.${cv}.altWhenFlag`);
  }
  for (const k of ['opA', 'opB', 'callsigns']) if (!Array.isArray(t.words?.[k]) || t.words[k].length < 3 || !t.words[k].every((w) => WORD.test(w))) bad(`words.${k}: at least 3 capital words`);
  if (typeof t.words?.player !== 'string' || !WORD.test(t.words.player)) bad('words.player');
  for (const k of ['voteMs', 'predictMs', 'intelPerUserMs', 'resultDedupeMs', 'mvpAfterResultMs']) if (!Number.isInteger(t.timing?.[k]) || t.timing[k] < 1000 || t.timing[k] > 600000) bad(`timing.${k}`);
  if (errs.length) throw new RangeError(`invalid mission theme: ${errs.join('; ')}`);
  return t;
}
export function loadMissionTheme(file = DEFAULT_MISSION_THEME_FILE) { return validateMissionTheme(JSON.parse(readFileSync(file, 'utf8'))); }

/** The guards' mission-centre box: the middle of the game picture (game x 0.1..0.9, y 0.38..0.72), below the corner
 *  (which ends at game y 0.37 on H), where the tango-down lock and the T-minus ring draw. [x, y, w, h] canvas fractions. */
export function missionCentre(game) {
  const r = (v) => Math.round(v * 1e5) / 1e5;
  return [r(game[0] + 0.1 * game[2]), r(game[1] + 0.38 * game[3]), r(0.8 * game[2]), r(0.34 * game[3])];
}

/** Chat text as checked: compatibility forms folded and accents split off (NFKD: fullwidth and styled letters become
 *  plain ones, é becomes e + accent), then invisible format characters (zero-width space, joiners, direction marks)
 *  and combining marks (accents, the combining grapheme joiner U+034F) removed, so none of them can split or disguise
 *  a word; NFKC puts the rest back together. */
const fold = (s) => String(s ?? '').normalize('NFKD').replace(/[\p{Cf}\p{M}]/gu, '').normalize('NFKC');
// Anything that could read as a web address, whatever the ending and in any script: a scheme or www; a word, a dot
// (also the ideographic, halfwidth, middle and bullet dots NFKC keeps) and 2+ letters, even with spaces around the dot
// or inside the ending ("bit . ly", "evil. c om"); spelled-out dots ("dot com", "dotcom", "dawt", "(dot)", "[.]").
// A tip with a normal sentence break ("push left. I go") is refused too: a missed tip costs less than a link on air.
const LINKISH = [
  /https?|www|:\/\//i,
  /[\p{L}\p{N}-]\s*[.。｡․·•‧・]\s*\p{L}(?:\s*\p{L})+/u,
  /\b(?:d[o0]t|d[a@]wt|d[o0]wt)\b|(?:d[o0]t|d[a@]wt|d[o0]wt)\s*(?:c[o0]m|net|org)|[([{]\s*(?:d[o0]t|d[a@]wt|\.)\s*[)\]}]/i,
];
const linkish = (s) => LINKISH.some((re) => re.test(s));
/** A viewer display name as shown on stream: letters, digits, space, _ - only (no dot), 24 characters at most; ''
 *  when the name reads as a web address (the caller shows a generic word instead). */
export function cleanName(s) {
  const raw = fold(s);
  if (linkish(raw)) return '';
  const t = raw.replace(/[^A-Za-z0-9 _-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 24);
  return linkish(t) ? '' : t;
}
/** An intel tip: plain words and , ! ? ' - only, 80 characters at most, needs 3 letters; null when it is not usable
 *  (nothing left, or anything in it looks like a link, before or after cleaning). Dots are never shown. */
export function cleanTip(s) {
  const raw = fold(s);
  if (linkish(raw)) return null;
  const t = raw.replace(/[^A-Za-z0-9 ,!?'-]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80).trim();
  if (linkish(t)) return null;
  return (t.match(/[A-Za-z]/g) ?? []).length >= 3 ? t : null;
}
/** The one chat command a message carries, or null. Only the whitelist is read; anything else is ignored. */
export function parseCommand(text) {
  const s = String(text ?? '').trim();
  if (s.length > 200 || !s.startsWith('!')) return null;
  const m = /^!([a-z]+)(?:\s+(.*))?$/is.exec(s);
  if (!m) return null;
  const cmd = m[1].toLowerCase();
  const arg = (m[2] ?? '').trim();
  if (cmd === 'enlist' && !arg) return { cmd };
  if (cmd === 'op' && /^[1-3]$/.test(arg)) return { cmd, choice: Number(arg) - 1 };
  if ((cmd === 'yes' || cmd === 'no') && !arg) return { cmd };
  if (cmd === 'intel') { const tip = cleanTip(arg); return tip ? { cmd, tip } : null; }
  return null;
}

/** opts: { flags: { isOn(id) }, publish(name, meta) -> { ok }, theme?, now?, liveSince?, dataDir? (for the kept roster),
 *  pageLive?() -> boolean, log? }. pageLive (D495 review): true while a Mission page is drawing (the overlay server: it
 *  read mission.json in the last few seconds); without one, no mil-* effect is fired, so the theme never takes screen
 *  regions or effect budget from other effects. The counts, AAR and chat state still run. Absent: always true (tests).
 *  D500 SITREP: sitrep? (a loaded data/overlays/mission-sitrep.json, or false for none; default: the repo file),
 *  speak?({ text, atMs }) -> promise of { ok, reason } (the event core's Speaker.bot link; fire-and-forget here),
 *  effectMs?(name) -> ms | null (the guards' duration of a card, so a SITREP line knows when a briefing or debrief ends).
 *  D517 L4: looks? (services/looks/mission.mjs createMissionLooks): the user's tone, palette and SITREP lines. */
export function createMission(opts = {}) {
  const theme = opts.theme ?? loadMissionTheme();
  const now = opts.now ?? Date.now;
  const publish = typeof opts.publish === 'function' ? opts.publish : () => ({ ok: false, reason: 'no-publish' });
  const flagOn = (id) => { try { return opts.flags?.isOn(id) === true; } catch { return false; } };
  const on = (k) => flagOn(MISSION_FLAGS.master) && flagOn(MISSION_FLAGS[k]);
  const T = theme.timing;
  const W = theme.words;
  const rosterFile = opts.dataDir ? path.join(opts.dataDir, ROSTER_FILE) : null;
  let s; // the session

  function readKeptRoster() {
    if (!rosterFile || !flagOn(MISSION_FLAGS.keep) || !existsSync(rosterFile)) return [];
    try {
      const d = JSON.parse(readFileSync(rosterFile, 'utf8'));
      return (Array.isArray(d?.roster) ? d.roster : []).slice(0, 60)
        .filter((r) => isObj(r) && typeof r.key === 'string' && r.key.length <= 80 && WORD.test(String(r.callsign).split('-')[0]))
        .map((r) => ({ key: r.key, callsign: String(r.callsign).slice(0, 20), name: cleanName(r.name) || 'RECRUIT', atMs: 0 }));
    } catch { return []; }
  }
  function writeKeptRoster() {
    if (!rosterFile || !flagOn(MISSION_FLAGS.keep)) return;
    try {
      mkdirSync(path.dirname(rosterFile), { recursive: true });
      const tmp = `${rosterFile}.tmp`;
      writeFileSync(tmp, JSON.stringify({ version: 1, roster: s.roster.map(({ key, callsign, name }) => ({ key, callsign, name })) }));
      renameSync(tmp, rosterFile);
    } catch (e) { opts.log?.(`mission roster not saved: ${e?.message ?? e}`); }
  }

  function pickLook(rng) {
    const pickFrom = (all, flag) => {
      const items = all.filter((x) => flagOn(flag(x)));
      return createPool({ items: (items.length ? items : all).map((id) => ({ id, weight: 1 })), noRepeatLast: 0, rng }).pick();
    };
    return { tone: pickFrom(TONES, toneFlag), palette: pickFrom(PALETTES, paletteFlag) };
  }
  const opName = (rng) => `${W.opA[Math.floor(rng() * W.opA.length)]} ${W.opB[Math.floor(rng() * W.opB.length)]}`;
  const freshMatch = () => ({ kills: 0, deaths: 0, streak: 0, bestStreak: 0, mvp: false, mode: null, briefed: false, round: 0, valor: false });

  function newSession(startedAtMs) {
    const seed = (Math.floor(startedAtMs / 1000) ^ 0x6d1) >>> 0;
    const rng = mulberry32(seed);
    s = {
      seed, rng, startedAtMs, look: pickLook(rng), op: opName(rng), nextOp: null,
      match: freshMatch(), kills: 0, deaths: 0, bestStreak: 0, record: [], aar: null, lastResultAt: -Infinity,
      roster: readKeptRoster(), intel: [], radio: [], vote: null, predict: null, brake: 0, seq: 0,
      intelBy: new Map(), fx: {},
    };
  }
  newSession(typeof opts.liveSince === 'number' ? opts.liveSince : now());
  // a restart while live (liveSince known) keeps this session: the first livestate "live" must not wipe it
  s.live = typeof opts.liveSince === 'number';
  const pageLive = () => { if (typeof opts.pageLive !== 'function') return true; try { return opts.pageLive() === true; } catch { return false; } };

  // D500 SITREP: its own seeded rng (repeatable per run, apart from the session's), so line picks never change the
  // operation names or looks the session draws
  let sitrep = null;
  if (opts.sitrep !== false) {
    try {
      let guardMs = null;
      try { guardMs = opts.effectMs?.(MISSION_EFFECTS.sitrep) ?? null; } catch { guardMs = null; }
      const config = opts.sitrep ? validateSitrep(opts.sitrep, { guardMs }) : loadSitrep(undefined, { guardMs });
      // D517 L4: the user's SITREP lines (Settings > Mission and mascot looks), asked on each moment
      sitrep = createSitrep({ config, rng: mulberry32((s.seed ^ 0x51e7) >>> 0), linesFor: opts.looks ? (mo) => opts.looks.sitrepLines(mo) : null });
    } catch (e) { opts.log?.(`mission sitrep off: ${e?.message ?? e}`); }
  }
  let line = null; // the SITREP line on screen: { text, moment, priority, atMs, until, seq }
  let lineSeq = 0;
  const sr = { lines: 0, shown: 0, upgraded: 0, yielded: 0, refused: 0, voiceAsked: 0, voiceSpoken: 0, voiceDropped: 0 };
  let srLogged = { ...sr };
  let srLogAt = now();

  const bump = () => { s.seq++; };
  function radio(from, text) {
    s.radio.push({ from: String(from).slice(0, 20), text: String(text).slice(0, 90), atMs: now() });
    if (s.radio.length > 6) s.radio.shift();
  }
  const queued = new Map(); // effect name -> how to draw it, while the guards hold it in their queue
  function fire(name, meta = {}) {
    if (!pageLive()) return { ok: false, reason: 'no-page' };
    let r;
    try { r = publish(name, { source: 'mission', ...meta }) ?? { ok: false }; } catch { r = { ok: false, reason: 'error' }; }
    // the bus frame carries only the name: the page reads how to draw it (kind, count, callsign) from json().fx
    const how = { kind: typeof meta.kind === 'string' ? meta.kind : null, n: Number.isInteger(meta.n) ? meta.n : null, callsign: typeof meta.callsign === 'string' ? meta.callsign : null };
    if (r?.ok) s.fx[name] = { ...how, atMs: now() };
    else if (r?.reason === 'queued') queued.set(name, how); // drawn when the guards release it (delivered)
    bump();
    return r;
  }

  // ---- D500 SITREP ----
  /** True while a briefing or debrief card shows (it was played, is not cut, and its guard time has not passed). */
  function cardUp(t) {
    return SITREP_YIELDS_TO.some((name) => {
      const f = s.fx[name];
      if (!f || f.stopAtMs) return false;
      let ms = null;
      try { ms = opts.effectMs?.(name); } catch { ms = null; }
      return t - f.atMs < (Number.isFinite(ms) && ms > 0 ? ms : CARD_MS_FALLBACK);
    }) || SITREP_YIELDS_TO.some((name) => queued.has(name)); // a card waiting in the guards' queue comes first too
  }
  /** The corner line: a new one through the guards (mil-sitrep), or a more important one replaces the text of the line
   *  on screen within its time (no second guard claim). Skipped while a briefing or debrief card shows. */
  function showLine(l, t) {
    const f = s.fx[MISSION_EFFECTS.sitrep];
    if (line && t < line.until && !(f && f.stopAtMs)) {
      if (l.priority > line.priority) {
        line = { ...line, text: l.text, moment: l.moment, priority: l.priority, seq: ++lineSeq };
        sr.upgraded++; bump();
        return 'upgraded';
      }
      sr.refused++;
      return 'busy';
    }
    if (cardUp(t)) { sr.yielded++; return 'yield'; }
    const r = fire(MISSION_EFFECTS.sitrep, { kind: l.moment });
    if (r?.ok) {
      line = { text: l.text, moment: l.moment, priority: l.priority, atMs: t, until: t + sitrep.config.showMs, seq: ++lineSeq };
      sr.shown++; bump();
      return 'shown';
    }
    sr.refused++;
    return r?.reason ?? 'refused';
  }
  /** Numbers only, at most once a minute, and only when something happened (no timer: checked on each game event). */
  function logSitrep(t) {
    if (t - srLogAt < SITREP_LOG_MS || typeof opts.log !== 'function') return;
    const d = Object.fromEntries(Object.keys(sr).map((k) => [k, sr[k] - srLogged[k]]));
    srLogAt = t; srLogged = { ...sr };
    if (!Object.values(d).some((v) => v > 0)) return;
    opts.log(`mission sitrep: last ${Math.round(SITREP_LOG_MS / 1000)} s: lines ${d.lines}, shown ${d.shown}, upgraded ${d.upgraded}, yielded to a card ${d.yielded}, refused ${d.refused}, voice asked ${d.voiceAsked}, spoken ${d.voiceSpoken}, dropped ${d.voiceDropped}`);
  }
  /** A game moment: picks a line, shows it (flag mission-sitrep) and asks the event core to speak it (flag
   *  mission-sitrep-voice). Only while a Mission page draws (the same rule as every mission effect). Returns what it
   *  did, for tests: { text, moment, screen, voice } or null. */
  function sitrepMoment(moment, vars, d) {
    if (!sitrep || !flagOn(MISSION_FLAGS.master)) return null;
    const screen = flagOn(MISSION_FLAGS.sitrep);
    const voice = flagOn(MISSION_FLAGS.sitrepVoice);
    if ((!screen && !voice) || !pageLive()) return null;
    // the newest enlisted callsign, only when its word is one of the theme's callsign words (a kept roster file is data)
    const cs = s.roster.length ? s.roster[s.roster.length - 1].callsign : undefined;
    const callsign = typeof cs === 'string' && W.callsigns.includes(cs.split('-')[0]) ? cs : undefined;
    const l = sitrep.line(moment, { ...vars, callsign });
    if (!l) return null;
    const t = now();
    sr.lines++;
    const out = { text: l.text, moment, screen: screen ? showLine(l, t) : 'off', voice: 'off' };
    if (voice && !l.voice) out.voice = 'not-spoken';
    else if (voice && typeof opts.speak !== 'function') out.voice = 'no-link';
    else if (voice) {
      // the moment's own time (the frame grab), so a line that reached us late is dropped as stale, not read late
      const at = typeof d?.atMs === 'number' && Number.isFinite(d.atMs) && d.atMs <= t && d.atMs > t - 600_000 ? Math.round(d.atMs) : t;
      sr.voiceAsked++;
      out.voice = 'asked';
      try {
        Promise.resolve(opts.speak({ text: l.text, atMs: at })).then((r) => { if (r?.ok) sr.voiceSpoken++; else sr.voiceDropped++; }, () => { sr.voiceDropped++; });
      } catch { sr.voiceDropped++; }
    }
    logSitrep(t);
    return out;
  }

  // Votes and predictions close lazily: every read or write checks the clock first, so no timer is needed.
  function settleVotes() {
    const t = now();
    if (s.vote && !s.vote.closed && t >= s.vote.endsAtMs) {
      s.vote.closed = true;
      const max = Math.max(...s.vote.counts);
      if (max > 0) {
        const win = s.vote.counts.indexOf(max);
        s.vote.winner = win;
        s.nextOp = s.vote.options[win];
        radio('OVERLORD', `Chat named the next operation: ${s.nextOp}.`);
      }
      bump();
    }
    if (s.predict && !s.predict.locked && t >= s.predict.endsAtMs) { s.predict.locked = true; bump(); }
  }

  function startBriefing(source) {
    if (!on('briefing')) return { ok: false, reason: 'flag-off' };
    if (s.nextOp) { s.op = s.nextOp; s.nextOp = null; }
    s.match.briefed = true;
    return fire(MISSION_EFFECTS.briefing, { source });
  }

  function onResult(win, d) {
    const t = now();
    if (t - s.lastResultAt < T.resultDedupeMs) return null; // one result per match end
    s.lastResultAt = t;
    const m = s.match;
    s.aar = {
      result: win ? 'win' : 'loss', op: s.op, mode: d.mode ?? m.mode, kills: m.kills, deaths: m.deaths,
      kd: m.deaths ? Math.round((m.kills / m.deaths) * 100) / 100 : m.kills, bestStreak: m.bestStreak, mvp: m.mvp,
      atMs: t, n: s.record.length + 1, detector: d.detector, status: d.status,
    };
    s.record.push(win ? 'W' : 'L');
    if (s.record.length > 40) s.record.shift();
    if (s.predict && !s.predict.settled) {
      s.predict.settled = win ? 'yes' : 'no';
      s.predict.locked = true;
      s.aar.predict = { yes: s.predict.yes, no: s.predict.no, right: s.predict.settled };
    }
    radio('OVERLORD', win ? `${s.op}: objective secured. RTB.` : `${s.op}: objective lost. Regroup.`);
    const r = on('debrief') ? fire(MISSION_EFFECTS.debrief, { kind: s.aar.result }) : null;
    // D500: after the debrief, so the corner line yields to the card (the voice still reads it)
    sitrepMoment(win ? 'win' : 'loss', { op: s.op, kills: m.kills, deaths: m.deaths, streak: m.bestStreak }, d);
    s.match = freshMatch();
    s.op = s.nextOp ?? opName(s.rng); // the next operation
    s.nextOp = null;
    bump();
    return r;
  }

  // D517 L4: the user's tone and palette choice, read on each use (a failing read: the stream's own pick)
  const lookNow = () => { if (!opts.looks) return { ...s.look }; try { return opts.looks.look(s.look); } catch { return { ...s.look }; } };

  return {
    get look() { return lookNow(); },
    /** A D494 game frame's data ({ event, detector, label, status, mode, tier, atMs, seq }), after the bridge checked it. */
    onGame(d) {
      if (!isObj(d) || !flagOn(MISSION_FLAGS.master)) return null;
      settleVotes();
      let m = s.match;
      if (d.mode === 'mp' || d.mode === 'br') m.mode = d.mode;
      switch (d.event) {
        case 'kill': {
          // D510: a count (the BR HUD kill counter) is the match's own kills; a count not above the last is a new
          // match (BR has no VICTORY/DEFEAT result to end the last one)
          let add = 1;
          if (Number.isInteger(d.count) && d.count >= 1) {
            if (d.count <= m.kills) { s.match = freshMatch(); m = s.match; if (d.mode === 'br') m.mode = 'br'; }
            add = Math.max(1, Math.min(d.count - m.kills, 3));
          }
          m.kills = Number.isInteger(d.count) && d.count >= 1 ? d.count : m.kills + 1;
          m.streak += add; s.kills += add;
          m.bestStreak = Math.max(m.bestStreak, m.streak);
          s.bestStreak = Math.max(s.bestStreak, m.bestStreak);
          // fallback start (D495): the first own kill of a match that was not briefed starts the briefing
          if (!m.briefed && on('firstKill')) startBriefing('first-kill');
          bump();
          const r = on('kill') ? fire(MISSION_EFFECTS.kill, { n: m.kills }) : null;
          // D500: the first kill of a match, a streak step, or a plain kill
          sitrepMoment(m.kills === 1 ? 'firstKill' : sitrep?.streakStep(m.streak) ? 'streak' : 'kill', { kills: m.kills, deaths: m.deaths, streak: m.streak }, d);
          return r;
        }
        case 'death': {
          const lost = m.streak;
          m.deaths++; m.streak = 0; s.deaths++; bump();
          const r = on('death') ? fire(MISSION_EFFECTS.death) : null;
          sitrepMoment('death', { kills: m.kills, deaths: m.deaths, streak: lost }, d); // D500
          return r;
        }
        case 'medal':
        case 'revenge':
          if (typeof d.label === 'string') radio('OVERLORD', `${d.label.toUpperCase()} confirmed.`);
          bump();
          if (typeof d.label === 'string') sitrepMoment('medal', { medal: d.label, kills: m.kills, streak: m.streak }, d); // D500
          return null;
        case 'multikill': {
          if (typeof d.tier === 'number') radio('OVERLORD', `${d.tier} streak. Keep moving.`);
          bump();
          let r = null;
          if (d.tier >= 10 && !m.valor && on('debrief')) { m.valor = true; r = fire(MISSION_EFFECTS.medal, { kind: 'valor' }); }
          if (Number.isInteger(d.tier)) sitrepMoment('multikill', { tier: d.tier, kills: m.kills, streak: m.streak }, d); // D500
          return r;
        }
        case 'mvp':
          if (s.aar && now() - s.aar.atMs < T.mvpAfterResultMs) {
            s.aar.mvp = true; bump();
            const r = on('debrief') ? fire(MISSION_EFFECTS.medal, { kind: 'mvp' }) : null;
            sitrepMoment('mvp', {}, d); // D500
            return r;
          }
          m.mvp = true; bump();
          sitrepMoment('mvp', {}, d); // D500
          return null;
        case 'win': return onResult(true, d);
        case 'loss': return onResult(false, d);
        default: return null;
      }
    },
    /** D500: SITREP counts (numbers only). */
    // D511: up = a briefing or debrief card or a SITREP line is on screen now (automatic scenes wait for it to pass)
    sitrepStats() { const t = now(); return { on: Boolean(sitrep), ...sr, up: cardUp(t) || (line !== null && t < line.until) }; },
    /** D494 brake level 0..2: the page lightens its own loops at 2 (the guards already refuse heavy effects). */
    onBrake(level) { if (Number.isInteger(level) && level >= 0 && level <= 2) { s.brake = level; bump(); } },
    /** The guards cut a running mission effect for a higher one (e.g. the debrief over a vote card): the page stops
     *  drawing it (fx[name].stopAtMs), so the two never stack. */
    onPreempt(p) {
      const f = s.fx[p?.name];
      if (f && !f.stopAtMs) { f.stopAtMs = now(); bump(); }
    },
    /** True for the mission's own effect names (the overlay server routes a guards release here first). */
    owns(name) { return queued.has(name); },
    /** The guards released a queued mission effect: record it, so the page draws it with its details. */
    delivered(name) {
      const how = queued.get(name);
      if (!how) return;
      queued.delete(name);
      s.fx[name] = { ...how, atMs: now() };
      bump();
    },
    /** The guards dropped a queued mission effect (queue expired or full, budget, brake): forget how to draw it. */
    dropped(name) { queued.delete(name); },
    /** system.livestate: going live starts a new session (counts, roster unless kept, operation, look). */
    onLive(live) {
      if (live === true && !s.live) newSession(now());
      s.live = live === true;
    },
    /** Event-core chat.message (untrusted). Returns what it did, for tests. */
    onChat(ev) {
      if (ev?.kind !== 'chat.message' || !on('chat')) return null;
      const c = parseCommand(ev.text);
      if (!c) return null;
      settleVotes();
      const name = cleanName(ev.user?.displayName) || 'RECRUIT';
      const key = `${String(ev.platform ?? '').slice(0, 10)}:${String(ev.user?.pseudoId ?? name.toLowerCase()).slice(0, 64)}`;
      const t = now();
      if (c.cmd === 'enlist') {
        if (s.roster.some((r) => r.key === key)) return { cmd: 'enlist', ok: false, reason: 'already' };
        if (s.roster.length >= 60) return { cmd: 'enlist', ok: false, reason: 'full' };
        const i = s.roster.length;
        const callsign = `${W.callsigns[i % W.callsigns.length]}-${Math.floor(i / W.callsigns.length) + 1}`;
        s.roster.push({ key, callsign, name, atMs: t });
        writeKeptRoster();
        radio(callsign, 'Checking in. Ready to deploy.');
        bump();
        return { cmd: 'enlist', ok: true, callsign, effect: fire(MISSION_EFFECTS.enlist, { callsign }) };
      }
      if (c.cmd === 'op') {
        if (!s.vote || s.vote.closed || s.vote.voters.has(key)) return { cmd: 'op', ok: false };
        s.vote.voters.add(key); s.vote.counts[c.choice]++; bump();
        return { cmd: 'op', ok: true };
      }
      if (c.cmd === 'yes' || c.cmd === 'no') {
        if (!s.predict || s.predict.locked || s.predict.voters.has(key)) return { cmd: c.cmd, ok: false };
        s.predict.voters.add(key); s.predict[c.cmd]++; bump();
        return { cmd: c.cmd, ok: true };
      }
      if (c.cmd === 'intel') {
        if (t - (s.intelBy.get(key) ?? -Infinity) < T.intelPerUserMs) return { cmd: 'intel', ok: false, reason: 'cooldown' };
        s.intelBy.set(key, t);
        const by = s.roster.find((r) => r.key === key)?.callsign ?? name;
        s.intel.push({ tip: c.tip, by, atMs: t });
        if (s.intel.length > 5) s.intel.shift();
        radio(by, c.tip);
        bump();
        return { cmd: 'intel', ok: true, effect: fire(MISSION_EFFECTS.intel) };
      }
      return null;
    },
    /** Event-core alert.redemption: a reward named like "UAV" calls the UAV sweep (cosmetic). */
    onAlert(ev) {
      if (ev?.kind !== 'alert.redemption' || !on('chat') || typeof ev.reward !== 'string') return null;
      if (!/\buav\b/i.test(ev.reward)) return null;
      s.uavBy = cleanName(ev.user?.displayName) || 'A VIEWER';
      bump();
      return fire(MISSION_EFFECTS.uav);
    },
    /** True when `name` is a mission effect a person may fire by hand (fire() below handles it). */
    handles(name) { return MANUAL_EFFECTS.includes(name); },
    /** A hand-fired mission effect (host effect.fire): opens a vote or prediction first, then plays it. */
    fire(name, meta = {}) {
      if (!flagOn(MISSION_FLAGS.master)) return { ok: false, reason: 'flag-off' };
      settleVotes();
      const t = now();
      const source = typeof meta.source === 'string' ? meta.source.slice(0, 40) : 'manual';
      if (name === MISSION_EFFECTS.briefing) return startBriefing(source);
      if (name === MISSION_EFFECTS.debrief) {
        if (!on('debrief')) return { ok: false, reason: 'flag-off' };
        // by hand: the match so far, no result (the detector did not see the end, or a test)
        const m = s.match;
        s.aar = { result: null, op: s.op, mode: m.mode, kills: m.kills, deaths: m.deaths, kd: m.deaths ? Math.round((m.kills / m.deaths) * 100) / 100 : m.kills, bestStreak: m.bestStreak, mvp: m.mvp, atMs: t, n: s.record.length };
        return fire(name, { source, kind: 'manual' });
      }
      if (name === MISSION_EFFECTS.vote) {
        if (!on('chat')) return { ok: false, reason: 'flag-off' };
        if (s.vote && !s.vote.closed) return { ok: false, reason: 'busy' };
        const r = fire(name, { source });
        if (r.ok) s.vote = { options: [opName(s.rng), opName(s.rng), opName(s.rng)], counts: [0, 0, 0], voters: new Set(), endsAtMs: t + T.voteMs, closed: false, winner: null };
        return r;
      }
      if (name === MISSION_EFFECTS.predict) {
        if (!on('chat')) return { ok: false, reason: 'flag-off' };
        if (s.predict && !s.predict.settled) return { ok: false, reason: 'busy' };
        const r = fire(name, { source });
        if (r.ok) s.predict = { yes: 0, no: 0, voters: new Set(), endsAtMs: t + T.predictMs, locked: false, settled: null };
        return r;
      }
      if (name === MISSION_EFFECTS.round) { s.match.round++; bump(); }
      if (name === MISSION_EFFECTS.uav) s.uavBy = null;
      return fire(name, { source });
    },
    /** The page's snapshot (numbers, generated words and cleaned chat words only). canvas: 'h' | 'v'. */
    json(canvas) {
      settleVotes();
      const cv = canvas === 'v' ? 'v' : 'h';
      const t = now();
      const show = (k) => on(k);
      const v = s.vote;
      const p = s.predict;
      return {
        on: flagOn(MISSION_FLAGS.master),
        show: { clock: show('clock'), record: show('record'), helmet: show('helmet'), compass: show('compass'), frame: show('frame'), chat: show('chat') },
        seq: s.seq, nowMs: t, brake: s.brake,
        look: lookNow(),
        place: theme.canvases[cv],
        // the V corner moves to its spare spot while the named layer (the test-broadcast banner) is on
        alt: typeof theme.canvases[cv].altWhenFlag === 'string' && flagOn(theme.canvases[cv].altWhenFlag),
        player: W.player,
        startedAtMs: s.startedAtMs,
        op: s.op,
        match: { kills: s.match.kills, deaths: s.match.deaths, streak: s.match.streak, bestStreak: s.match.bestStreak, mode: s.match.mode, round: s.match.round },
        session: { kills: s.kills, deaths: s.deaths, bestStreak: s.bestStreak, ops: s.record.length, won: s.record.filter((r) => r === 'W').length },
        record: s.record.slice(-8),
        aar: s.aar ? { ...s.aar } : null,
        roster: s.roster.slice(-5).map(({ callsign, name }) => ({ callsign, name })),
        rosterCount: s.roster.length,
        enlisted: s.roster.length ? { callsign: s.roster[s.roster.length - 1].callsign, name: s.roster[s.roster.length - 1].name } : null,
        intel: s.intel.slice(-1).map(({ tip, by }) => ({ tip, by }))[0] ?? null,
        radio: s.radio.slice(-4).map(({ from, text }) => ({ from, text })),
        vote: v ? { options: [...v.options], counts: [...v.counts], leftMs: Math.max(0, v.endsAtMs - t), closed: v.closed, winner: v.winner } : null,
        predict: p ? { yes: p.yes, no: p.no, leftMs: Math.max(0, p.endsAtMs - t), locked: p.locked, settled: p.settled } : null,
        uavBy: s.uavBy ?? null,
        // D500: the SITREP line while it shows (plain text from the data file); seq changes when a more important
        // line replaces it on screen
        sitrep: line && t < line.until && !s.fx[MISSION_EFFECTS.sitrep]?.stopAtMs && flagOn(MISSION_FLAGS.sitrep) ? { text: line.text, moment: line.moment, seq: line.seq, leftMs: line.until - t } : null,
        fx: Object.fromEntries(Object.entries(s.fx).map(([k, v]) => [k, { ...v }])),
      };
    },
  };
}
