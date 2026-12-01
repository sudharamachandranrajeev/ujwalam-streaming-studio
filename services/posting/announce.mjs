// SPDX-License-Identifier: GPL-3.0-or-later
// D472: going-live announcements (SM10) and the stream-ended story. Node stdlib only.
//   createAnnouncer({ story (createStoryPoster), storiesCfg?, profile: () => profile, nowMs?, log?, links?: () => ({ ... }) })
//     .observe(outputsStatus) -> called with the outputs status on every chain tick; never throws, never waits for a post.
// Rules: a stream counts as live and stable when an output has been active (active === true) for goLive.stableSeconds in a
// row. Then, once per stream: an Instagram story ("live now" + the socials line) and a Facebook Page post (text + socials
// line), both queued through the story poster (drafts until the user's first click) and sent in the background, best
// effort: a failure is logged and never touches the stream. When a stream that was announced ends: one story "stream
// ended, highlights coming". A stream that never became stable posts nothing. Texts come from data and the profile only.
import { socialsLine } from './reach-text.mjs';
import { loadStoriesConfig } from './stories.mjs';

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function createAnnouncer(opts) {
  const nowMs = opts.nowMs ?? (() => Date.now());
  const log = opts.log ?? (() => {});
  const cfg = () => opts.storiesCfg ?? loadStoriesConfig();
  let liveSince = null; let announced = null; // announced = stream key while an announcement was made
  let seq = 0; let current = null; let timer = null;
  // Fallback clock (D472): while an output is live, a light unref'd timer re-reads the status every timerMs (default 15 s), so the
  // 60 s mark is met even when status ticks are rare. It is off the stream path and stops when the stream is not live.
  const startTimer = () => { if (timer || !opts.getStatus) return; timer = (opts.setIntervalFn ?? setInterval)(() => { Promise.resolve().then(() => opts.getStatus()).then((st) => observe(st)).catch(() => {}); }, opts.timerMs ?? 15000); timer?.unref?.(); };
  const stopTimer = () => { if (timer) { (opts.clearIntervalFn ?? clearInterval)(timer); timer = null; } };

  const lines = (head) => { let s = ''; try { s = socialsLine(opts.profile?.() ?? {}); } catch { s = ''; } return s ? `${head}\n${s}` : head; };
  const background = (fn) => { Promise.resolve().then(fn).catch((e) => log(`posting: announcement failed (${String(e?.code ?? e?.name ?? 'error').slice(0, 40)})`)); };

  function observe(status) {
    try {
      const live = isPlain(status) && Array.isArray(status.sinks) && status.sinks.some((s) => isPlain(s) && s.active === true);
      const t = nowMs();
      if (live) {
        startTimer();
        if (liveSince === null) { liveSince = t; current = `s${++seq}-${t}`; }
        if (announced !== current && t - liveSince >= cfg().goLive.stableSeconds * 1000) {
          announced = current; const key = current; const g = cfg().goLive;
          const q = opts.story;
          background(async () => {
            q.enqueueNow('golive-story', key, { text: lines(g.liveText) });
            q.enqueueNow('facebook-post', key, { text: lines(`${g.liveText}. Join the stream.`) });
            await q.pass(opts.store?.() ?? null, { kinds: ['golive-story'] });
            await q.pass(null, { kinds: ['facebook-post'] });
          });
        }
      } else {
        if (liveSince !== null && announced === current && current) {
          const key = current; const g = cfg().goLive;
          background(async () => { opts.story.enqueueNow('ended-story', key, { text: g.endedText }); await opts.story.pass(null, { kinds: ['ended-story'] }); });
        }
        liveSince = null; announced = null; current = null; stopTimer();
      }
    } catch (e) { log(`posting: announcement check failed (${String(e?.code ?? 'error').slice(0, 40)})`); }
  }
  return { observe, timerRunning: () => timer !== null };
}
