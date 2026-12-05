// SPDX-License-Identifier: GPL-3.0-or-later
// Voice callout (D489, user 2026-12-05). Streamer.bot's speech-to-text events (SpeechToText.Command / Dictation) are read
// here, matched against the trigger words in data/voice-callouts.json, and DROPPED. Node stdlib only.
//
// Privacy rule (the user's decision): what the streamer says is used in memory only, to fire the callout.
//   - The transcript is a local variable of handle(). It is never stored, logged, counted by content, put in an event,
//     sent to the event core, the audit, the overlay, an AI or any other service. Not in stats() either.
//   - The only thing that leaves this module is the matched trigger WORD (data/voice-callouts.json), as a `voice.callout`
//     event. The overlay then shows that word; it never receives the sentence.
//   - stats() holds numbers and a timestamp only (heard, matched, ...), so a status call cannot leak speech.
// A switch (flag `voice-callout`, Settings > Chat > Voice callouts, on by default) is read on every event; off = the
// connector is not even subscribed to speech (wanted() is empty) and a stray event is dropped before anything is
// counted or timed. Dictation needs its own switch (voice-callout-dictation, off by default).
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const VOICE_FLAG = 'voice-callout';
/** D489 review: Dictation is a separate opt-in (off by default). Speaker.bot reading viewer chat aloud can reach the mic, and
 *  Dictation hears everything said, so viewers could trigger callouts with one-word phrases. Command events only otherwise. */
export const VOICE_DICTATION_FLAG = 'voice-callout-dictation';
export const DEFAULT_WORDS_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'voice-callouts.json');
const MODES = ['command', 'dictation'];
const WORD_RE = /^[A-Z0-9][A-Z0-9 '-]{0,31}$/;

// Speech comes back with punctuation and casing that vary; compare on a flattened form (as the legacy overlay did).
const norm = (s) => String(s == null ? '' : s).toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').replace(/\s+/g, ' ').trim();
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Validate parsed words data; throws RangeError with a plain message. */
export function parseVoiceWords(j) {
  if (!j || typeof j !== 'object' || j.version !== 1 || !Array.isArray(j.words) || j.words.length === 0 || j.words.length > 200) throw new RangeError('voice-callouts: bad file');
  const words = j.words.map((w) => {
    if (!w || typeof w.word !== 'string' || !WORD_RE.test(w.word)) throw new RangeError('voice-callouts: bad word');
    const phrases = (Array.isArray(w.phrases) ? w.phrases : [w.word]).map(norm).filter(Boolean);
    if (!phrases.length || phrases.length > 20) throw new RangeError('voice-callouts: bad phrases');
    return { word: w.word, phrases: phrases.map((p) => ({ p, re: new RegExp(`(^| )${esc(p)}($| )`) })) };
  });
  const modes = Array.isArray(j.modes) && j.modes.length ? j.modes.map((m) => String(m).toLowerCase()).filter((m) => MODES.includes(m)) : MODES;
  const cooldownMs = Number.isInteger(j.cooldownMs) && j.cooldownMs >= 0 && j.cooldownMs <= 60_000 ? j.cooldownMs : 1500;
  const minConfidence = typeof j.minConfidence === 'number' && j.minConfidence >= 0 && j.minConfidence <= 1 ? j.minConfidence : 0;
  return { words, modes, cooldownMs, minConfidence };
}
export const loadVoiceWords = (file = DEFAULT_WORDS_FILE) => parseVoiceWords(JSON.parse(readFileSync(file, 'utf8')));

/**
 * opts: { config: parseVoiceWords(...), enabled(): boolean, dictation?(): boolean, onCallout(word): void, now?: () => ms }
 * wanted(): the SpeechToText event types the connector should be subscribed to right now ([] while the switch is off).
 * handle(type, data): type 'Command' | 'Dictation', data = the Streamer.bot payload ({ text, confidence }). Returns nothing.
 */
export function createVoiceCallout(opts) {
  const { words, modes, cooldownMs, minConfidence } = opts.config;
  const enabled = typeof opts.enabled === 'function' ? opts.enabled : () => false;
  const dictation = typeof opts.dictation === 'function' ? opts.dictation : () => false;
  const safe = (f) => { try { return f() === true; } catch { return false; } };
  const wanted = () => (!safe(enabled) ? [] : modes.includes('dictation') && safe(dictation) ? ['Command', 'Dictation'] : ['Command']);
  const now = opts.now ?? Date.now;
  const lastAt = new Map();
  const counts = { heard: 0, matched: 0, fired: 0, cooldown: 0, lowConfidence: 0, failed: 0 };
  let lastHeardAt = null;

  function match(text) {
    const t = norm(text);
    if (!t) return null;
    let best = null; // longest phrase wins: "let's play some domination" beats a bare "domination"
    for (const entry of words) {
      for (const { p, re } of entry.phrases) {
        if ((t === p || (t.includes(p) && re.test(t))) && (!best || p.length > best.len)) best = { word: entry.word, len: p.length };
      }
    }
    return best && best.word;
  }

  function handle(type, data) {
    // Not wanted (switch off, or Dictation without its switch): nothing is recorded, not even that something was said.
    if (!wanted().includes(type === 'Dictation' ? 'Dictation' : 'Command')) return;
    counts.heard++;
    lastHeardAt = now();
    const d = data && typeof data === 'object' ? data : {};
    if (minConfidence > 0 && typeof d.confidence === 'number' && d.confidence < minConfidence) { counts.lowConfidence++; return; }
    const word = typeof d.text === 'string' ? match(d.text) : null; // d.text goes no further than this line
    if (!word) return;
    counts.matched++;
    const t = now();
    if (t - (lastAt.get(word) ?? -Infinity) < cooldownMs) { counts.cooldown++; return; }
    lastAt.set(word, t);
    try { opts.onCallout(word); counts.fired++; } catch { counts.failed++; }
  }

  return { handle, wanted, stats: () => ({ ...counts, lastHeardAt, on: safe(enabled) }) };
}

/**
 * Service wiring: callouts become `voice.callout` events (the word only) on the event core. flags: { isOn(id) }.
 * Returns null (and says why through log) when the words file is unusable; the connector then ignores speech.
 */
export function buildVoiceCallout({ core, flags, file = DEFAULT_WORDS_FILE, log = () => {} }) {
  let config;
  try { config = loadVoiceWords(file); } catch (e) { log(`[serve] warn: voice callouts off (${e instanceof RangeError ? e.message : 'words file unreadable'})`); return null; }
  return createVoiceCallout({
    config,
    enabled: () => { try { return flags?.isOn(VOICE_FLAG) === true; } catch { return false; } },
    dictation: () => { try { return flags?.isOn(VOICE_DICTATION_FLAG) === true; } catch { return false; } },
    onCallout: (word) => { core.ingest({ kind: 'voice.callout', platform: 'local', source: 'streamerbot', word }); },
  });
}
