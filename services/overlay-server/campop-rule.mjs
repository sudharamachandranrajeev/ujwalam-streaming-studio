// SPDX-License-Identifier: GPL-3.0-or-later
// Cam-pop rule (v1 F5, D487): when to pop the camera. Port of the trigger logic of the legacy cam-pop tool, as data + a
// small state machine. It only DECIDES; the pop itself goes through the same effect gate as every other effect
// (`fire({ name: 'campop', source })`), so budget, region and flash guards apply and refusals are audited. The camera
// layer itself is moved by the host (app/host/src/campop.h), never by a browser page.
//
// Behaviour copied from the legacy tool (values in data/effects/guards.json under rules.campop, with file:line):
//   - every live chat message is a trigger (chatMessage.enabled)
//   - a burst of `messages` chat messages inside `windowSec` is a trigger; the window is emptied when it fires
//   - a mic level at or above spikeLevel for at least holdMs is a trigger, then the hold timer resets
//   - a random pop: every checkEveryMs, fire with chance 1 / meanMin
//   - minGapSec since the last ADMITTED pop (0 = none)
// D487: a trigger while a pop is up keeps the camera up longer (fire() answers { ok: true, extended: true }); legacy
// dropped it. Each trigger kind can be switched off live: enabled(kind) is asked on every trigger, with kind one of
// voice | chatMessage | chatBurst | random (the studio switches, data/flags.json campop-*). spikeLevel() may give the
// voice threshold the user set with "Set from my voice" (null = rules.campop.voice.spikeLevel).
// The rule never reads chat text: it counts messages only.
// D491 b spotlight (kind 'spotlight', flag campop-fx-spotlight) and D491 c takeover (kind 'takeover', flag
// campop-fx-takeover): a big moment pops with source campop-spotlight-<why>; the host then dims the game and / or takes
// the V canvas over while the camera is up (app/host/src/campop.h; each at most once per its cooldownMs, kept by the
// host). Big moments (user rule 2026-12-05): EVERY chat message (any platform) and onHype('kill') (the host's live
// clipper saved a kill chain). The rule keeps the same cooldown (the smallest cooldownMs of the switched-on ones, plus
// BIG_MARGIN_MS so the host's own check has passed too): inside it a chat message is an ordinary chat-message trigger
// (when that switch is on) and a kill chain pops nothing.
// D491 d freeze-zoom (kind 'freeze', flag campop-fx-freeze): every saved kill chain freezes the game frame and zooms
// into it while the camera pops, at most once per effects.freeze.cooldownMs (plus BIG_MARGIN_MS). A kill chain that
// pops as a big moment carries it (the host freezes on source campop-spotlight-kill too); one inside the big-moment
// cooldown pops with source campop-freeze-kill.
//
// Mic level: the host feeds onMicLevel() every 50 ms with the libobs meter peak (10^(dB/20), 0..1) of the project audio
// source named in rules.campop.voice.audioSource (app/host/src/overlay.h, op "mic" in app/host/overlay/child.mjs).
// UNVERIFIED: that meter is post-fader and post-filter, while the legacy spikeLevel 0.12 was measured on the raw
// device peak; "Set from my voice" measures on the same meter the trigger reads. Without a host feed the voice trigger
// never fires.

export const TRIGGER_KINDS = Object.freeze(['voice', 'chatMessage', 'chatBurst', 'random', 'spotlight', 'takeover', 'freeze']);
export const BIG_KINDS = Object.freeze(['spotlight', 'takeover']);
export const BIG_MARGIN_MS = 250;

export function createCamPopRule({ config, fire, now = Date.now, rng = Math.random, setInterval: si = setInterval, clearInterval: ci = clearInterval, enabled = () => true, spikeLevel = () => null }) {
  if (typeof fire !== 'function') throw new TypeError('fire must be a function');
  let c = config;
  const chatTimes = [];
  let lastPopAt = -Infinity;
  let lastBigAt = -Infinity;
  let lastFreezeAt = -Infinity;
  let loudSince = 0;
  let timer = null;
  const counts = { triggers: 0, admitted: 0, extended: 0, refused: 0, gap: 0, big: 0, freeze: 0 };
  const on = (kind) => { try { return enabled(kind) === true; } catch { return false; } };
  const level = () => {
    let v = null;
    try { v = spikeLevel(); } catch { v = null; }
    return typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 1 ? v : c.voice.spikeLevel;
  };

  // A big moment now? Some big-moment effect on, and the shortest cooldown of the switched-on ones (plus the margin)
  // since the last big moment that popped.
  function bigReady(t) {
    const cds = BIG_KINDS.filter((k) => c.effects?.[k] && on(k)).map((k) => c.effects[k].cooldownMs);
    if (!cds.length) return false;
    return t - lastBigAt >= Math.min(...cds) + BIG_MARGIN_MS;
  }
  function bigPop(reason) {
    const t = now();
    if (!bigReady(t)) return false;
    const ok = maybePop(`spotlight-${reason}`);
    if (ok) { lastBigAt = t; counts.big++; }
    return ok;
  }

  function maybePop(reason) {
    const t = now();
    counts.triggers++;
    if ((t - lastPopAt) / 1000 < c.minGapSec) { counts.gap++; return false; }
    const r = fire({ name: c.effect, source: `campop-${reason}` });
    const ok = r?.ok === true || r?.allow === true;
    if (ok && r?.extended === true) counts.extended++;
    else if (ok) { lastPopAt = t; counts.admitted++; } else counts.refused++;
    return ok;
  }

  return {
    /** A live chat message arrived (any platform). Only the fact of a message is used. */
    onChat() {
      // D491 b/c (user rule 2026-12-05): a chat message is a big moment (spotlight, takeover) once their cooldown is
      // over; that pop is also this message's chat-message pop
      if (!bigPop('chat') && c.chatMessage.enabled && on('chatMessage')) maybePop('chat-message');
      const t = now();
      chatTimes.push(t);
      while (chatTimes.length && t - chatTimes[0] > c.chatBurst.windowSec * 1000) chatTimes.shift();
      if (chatTimes.length >= c.chatBurst.messages) {
        chatTimes.length = 0; // one burst, one pop
        if (on('chatBurst')) maybePop('chat-burst');
      }
    },
    /** D491 b: a big moment the host saw ('kill': a saved kill chain). Pops with the spotlight / takeover when one of
     *  their switches is on and their cooldown is over; D491 d: and freezes the game frame when the freeze-zoom is on
     *  and its own cooldown is over (popping by itself when the big moment did not). */
    onHype(kind) {
      if (kind !== 'kill') return;
      const t = now();
      const ready = c.effects?.freeze && on('freeze') && t - lastFreezeAt >= c.effects.freeze.cooldownMs + BIG_MARGIN_MS;
      const big = bigPop('kill');
      if (ready && (big || maybePop('freeze-kill'))) { lastFreezeAt = t; counts.freeze++; }
    },
    /** One mic level reading (0..1). Call at the meter rate (legacy polled every 50 ms). */
    onMicLevel(lv) {
      if (!c.voice.enabled || !on('voice')) { loudSince = 0; return; }
      if (lv >= level()) {
        const t = now();
        loudSince ||= t;
        if (t - loudSince >= c.voice.holdMs) { loudSince = 0; maybePop('voice-spike'); }
      } else loudSince = 0;
    },
    /** One random check (legacy: once a minute). */
    tickRandom() {
      if (c.random.enabled && on('random') && rng() < 1 / c.random.meanMin) maybePop('random');
    },
    start() { if (!timer && c.random.enabled) { timer = si(() => this.tickRandom(), c.random.checkEveryMs); timer.unref?.(); } },
    stop() { if (timer) ci(timer); timer = null; },
    stats: () => ({ ...counts, spikeLevel: level() }),
    /** LU2: a new rules.campop config while running; counters and the last pop time carry over. */
    setConfig(next) {
      const running = timer !== null;
      this.stop();
      c = next;
      if (running) this.start();
    },
  };
}
