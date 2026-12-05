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
// D491 b spotlight (kind 'spotlight', flag campop-fx-spotlight): a big moment pops with source campop-spotlight-<why>,
// and the host then dims the game while the camera is up (app/host/src/campop.h; at most one per cooldown, kept by the
// host). Big moments: a hype chat burst (rules.campop.effects.spotlight.chatBurst: messages inside windowSec, its own window,
// emptied when it fires) and onHype('kill') (the host's live clipper saved a kill chain).
//
// Mic level: the host feeds onMicLevel() every 50 ms with the libobs meter peak (10^(dB/20), 0..1) of the project audio
// source named in rules.campop.voice.audioSource (app/host/src/overlay.h, op "mic" in app/host/overlay/child.mjs).
// UNVERIFIED: that meter is post-fader and post-filter, while the legacy spikeLevel 0.12 was measured on the raw
// device peak; "Set from my voice" measures on the same meter the trigger reads. Without a host feed the voice trigger
// never fires.

export const TRIGGER_KINDS = Object.freeze(['voice', 'chatMessage', 'chatBurst', 'random', 'spotlight']);

export function createCamPopRule({ config, fire, now = Date.now, rng = Math.random, setInterval: si = setInterval, clearInterval: ci = clearInterval, enabled = () => true, spikeLevel = () => null }) {
  if (typeof fire !== 'function') throw new TypeError('fire must be a function');
  let c = config;
  const chatTimes = [];
  const hypeTimes = [];
  let lastPopAt = -Infinity;
  let loudSince = 0;
  let timer = null;
  const counts = { triggers: 0, admitted: 0, extended: 0, refused: 0, gap: 0 };
  const on = (kind) => { try { return enabled(kind) === true; } catch { return false; } };
  const level = () => {
    let v = null;
    try { v = spikeLevel(); } catch { v = null; }
    return typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 1 ? v : c.voice.spikeLevel;
  };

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
      if (c.chatMessage.enabled && on('chatMessage')) maybePop('chat-message');
      const t = now();
      chatTimes.push(t);
      while (chatTimes.length && t - chatTimes[0] > c.chatBurst.windowSec * 1000) chatTimes.shift();
      if (chatTimes.length >= c.chatBurst.messages) {
        chatTimes.length = 0; // one burst, one pop
        if (on('chatBurst')) maybePop('chat-burst');
      }
      const hb = c.effects?.spotlight?.chatBurst;
      if (hb) {
        hypeTimes.push(t);
        while (hypeTimes.length && t - hypeTimes[0] > hb.windowSec * 1000) hypeTimes.shift();
        if (hypeTimes.length >= hb.messages) {
          hypeTimes.length = 0;
          if (on('spotlight')) maybePop('spotlight-chat');
        }
      }
    },
    /** D491 b: a big moment the host saw ('kill': a saved kill chain). Pops with the spotlight when its switch is on. */
    onHype(kind) {
      if (kind === 'kill' && c.effects?.spotlight && on('spotlight')) maybePop('spotlight-kill');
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
