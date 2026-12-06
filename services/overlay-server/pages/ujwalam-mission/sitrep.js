// SPDX-License-Identifier: GPL-3.0-or-later
// Mission SITREP line (D500): a short military radio line in the mission corner on a game moment (effect mil-sitrep).
// The words come from the server's mission state (json sitrep.text: plain text from data/overlays/mission-sitrep.json,
// never chat); this page only sets textContent. A more important line that comes while one shows replaces its text
// (sitrep.seq changes), within the same guard time. Entrance 360 ms, exit 300 ms, no flash.
'use strict';
(function () {
  const G = LAB.gen;
  const D = () => LAB.data || {};
  const FALLBACK = 'Contact down. Streak 1.'; // only for the headless test hook (?fire=mil-sitrep) with no state
  const textOf = (d) => String((d.sitrep && d.sitrep.text) || FALLBACK).slice(0, 120);

  LAB.fx({
    id: 'SR', dur: 5000, // = showMs in data/overlays/mission-sitrep.json and the guards' mil-sitrep durationMs (PAGE_SHOW_MS)
    fire(ctx) {
      const d = D();
      const w = ctx.add('sr panel'); LAB.ui.corners(w);
      const h = ctx.add('sr-h', null, w);
      ctx.add('sr-k', 'SITREP', h);
      ctx.add('sr-t', G.dtg(), h);
      const tx = ctx.add('sr-x', '', w);
      ctx.state.seq = d.sitrep ? d.sitrep.seq : null;
      ctx.state.tx = tx;
      ctx.state.text = textOf(d);
      ctx.state.n = 0;
      ctx.enter(w, [{ opacity: 0, transform: 'translateX(-6%)', clipPath: 'inset(0 100% 0 0)' }, { opacity: 1, transform: 'none', clipPath: 'inset(0 0 0 0)' }], 360);
      // typed at 45 characters a second; it always types ctx.state.text, so a replaced line continues in the new words
      const step = () => {
        ctx.state.n++;
        tx.textContent = ctx.state.text.slice(0, ctx.state.n);
        if (ctx.state.n < ctx.state.text.length) ctx.after(1000 / 45, step);
      };
      ctx.after(200, step);
      ctx.after(4600, () => ctx.out(w, 300));
    },
    // the data poll: a more important line replaced the text on the server while this one shows
    update(ctx, d) {
      if (!ctx.busy() || !ctx.state.tx || !d.sitrep || d.sitrep.seq === ctx.state.seq) return;
      ctx.state.seq = d.sitrep.seq;
      ctx.state.text = textOf(d);
      ctx.state.tx.textContent = ctx.state.text; // shown whole: no second typing run
      ctx.state.n = ctx.state.text.length;
    },
  });
})();
