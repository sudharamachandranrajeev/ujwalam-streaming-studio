// SPDX-License-Identifier: GPL-3.0-or-later
// Mission timers (D495, lab section C): mission clock (C1, from the stream start), T-minus (C2), exfil window (C3,
// 60 s by hand) and the round plate (C4, by hand). C5 "hostiles remaining" is not built: no detector sends the
// players-left number yet. Nothing here shows a match clock or a score the game did not give us.
'use strict';
(function () {
  const { corners } = LAB.ui;
  const G = LAB.gen;

  // C1 mission clock: T+ since the stream went live, the Zulu date-time group and a phase line from the match counts
  LAB.fx({
    id: 'C1', dur: 0,
    init(ctx) {
      const w = ctx.el('div', 'c1 panel', null, ctx.keep); corners(w);
      const r1 = ctx.el('div', 'c1-r1', null, w); ctx.el('i', 'rec', null, r1); ctx.el('span', 'k', 'MISSION CLOCK', r1);
      const t = ctx.el('div', 'c1-t', 'T+00:00:00', w);
      const d = ctx.el('div', 'c1-d', '', w);
      const p = ctx.el('div', 'c1-p', 'STANDBY', w);
      ctx.state.phase = p;
      ctx.every(1000, () => {
        const data = LAB.data || {};
        const start = Number(data.startedAtMs) || Date.now();
        t.textContent = 'T+' + G.clock((Date.now() - start) / 1000, true);
        d.textContent = 'DTG ' + G.dtg();
      });
    },
    update(ctx, d) {
      const m = d.match || {}, a = d.aar;
      const recent = a && a.atMs && (Number(d.nowMs) || Date.now()) - a.atMs < 60000;
      const txt = recent ? (a.result === 'win' ? 'ENDEX · RTB' : a.result === 'loss' ? 'ENDEX · REGROUP' : 'ENDEX')
        : (m.kills || m.deaths) ? 'ENGAGED · ' + (m.kills || 0) + ' CONFIRMED' : 'STANDBY · ' + G.opShort();
      if (ctx.state.phase.textContent !== txt) {
        ctx.state.phase.textContent = txt;
        ctx.anim(ctx.state.phase, [{ opacity: 0, transform: 'translateX(-10%)' }, { opacity: 1, transform: 'none' }], 320, { fill: 'none' });
      }
    },
  });

  // C2 T-minus to deploy (lobby, by hand)
  LAB.fx({
    id: 'C2', dur: 12500,
    fire(ctx) {
      const w = ctx.add('c2');
      const sv = ctx.svg('svg', { viewBox: '0 0 200 200', class: 'c2-ring' }, w);
      const ticks = [];
      for (let i = 0; i < 60; i++) { const a = (i / 60) * Math.PI * 2 - Math.PI / 2; const r0 = i % 5 ? 84 : 80; ticks.push(ctx.svg('line', { x1: 100 + Math.cos(a) * r0, y1: 100 + Math.sin(a) * r0, x2: 100 + Math.cos(a) * 94, y2: 100 + Math.sin(a) * 94, class: 'tk' }, sv)); }
      ctx.add('c2-k', 'T-MINUS', w);
      const n = ctx.add('c2-n', '00:10', w);
      const s = ctx.add('c2-s', 'SQUAD LOCKED · ' + G.opShort(), w);
      ctx.enter(w, [{ opacity: 0, transform: 'translate(-50%,-50%) scale(.85)' }, { opacity: 1, transform: 'translate(-50%,-50%) scale(1)' }], 380);
      const t0 = performance.now(), T = 10000;
      ctx.loop(() => {
        const left = Math.max(0, T - (performance.now() - t0));
        const sec = Math.ceil(left / 1000);
        n.textContent = '00:' + String(sec).padStart(2, '0');
        n.classList.toggle('hot', sec <= 3);
        const on = Math.ceil((left / T) * 60);
        for (let i = 0; i < 60; i++) ticks[i].classList.toggle('on', i < on);
        if (left <= 0) {
          n.textContent = 'DEPLOY'; n.classList.remove('hot'); n.classList.add('go'); s.textContent = 'GOOD LUCK, ' + LAB.PLAYER;
          ctx.anim(n, [{ transform: 'scale(1.3)', letterSpacing: '.5em' }, { transform: 'scale(1)', letterSpacing: '.12em' }], 420, { fill: 'none' });
          ctx.after(1500, () => ctx.out(w, 320, [{ opacity: 1, transform: 'translate(-50%,-50%) scale(1)' }, { opacity: 0, transform: 'translate(-50%,-50%) scale(1.2)' }]));
          return false;
        }
        return true;
      });
    },
  });

  // C3 exfil window: a 60 s countdown with the helicopter running to the LZ (by hand)
  LAB.fx({
    id: 'C3', dur: 60000,
    fire(ctx) {
      const w = ctx.add('c3 panel'); corners(w);
      const h = ctx.add('c3-h', null, w); ctx.add('k', 'EXFIL WINDOW', h); const v = ctx.add('v', '01:00', h);
      const segs = ctx.add('c3-segs', null, w); const sg = []; for (let i = 0; i < 30; i++) sg.push(ctx.add('s', null, segs));
      const track = ctx.add('c3-track', null, w); const heli = ctx.add('c3-heli', null, track); LAB.icon.heli(heli, '#e9e3cc'); ctx.add('c3-lz', 'LZ', track);
      ctx.enter(w, [{ opacity: 0, transform: 'translate(-50%,-60%)' }, { opacity: 1, transform: 'translate(-50%,0)' }], 380);
      const t0 = performance.now(), T = 58000, from = 60;
      ctx.loop(() => {
        const k = Math.min(1, (performance.now() - t0) / T);
        const left = from * (1 - k);
        v.textContent = G.clock(Math.ceil(left));
        const on = Math.ceil((left / from) * 30);
        sg.forEach((s, i) => { s.classList.toggle('on', i < on); s.classList.toggle('red', left <= 10); });
        heli.style.left = (k * 88).toFixed(2) + '%';
        if (k >= 1) { v.textContent = 'INBOUND'; h.firstChild.textContent = 'EXFIL'; w.classList.add('done'); ctx.after(1500, () => ctx.out(w, 320)); return false; }
        return true;
      });
    },
  });

  // C4 round plate (by hand): ROUND n from the mission state, a short drain, then the round is live
  LAB.fx({
    id: 'C4', dur: 8500,
    fire(ctx) {
      const n = ((LAB.data || {}).match || {}).round || 1;
      const w = ctx.add('c4 panel'); corners(w);
      const l = ctx.add('c4-l', null, w); ctx.add('k', 'ROUND', l); ctx.add('n', String(n), l);
      const m = ctx.add('c4-m', null, w); ctx.add('k', 'OBJECTIVE · ' + G.opShort(), m); const clk = ctx.add('clk', 'STAND BY', m);
      const bar = ctx.add('c4-bar', null, m); const f = ctx.add('f', null, bar);
      ctx.enter(w, [{ opacity: 0, transform: 'translate(-50%, 40%)' }, { opacity: 1, transform: 'translate(-50%, 0)' }], 380);
      const t0 = performance.now(), T = 5200;
      ctx.loop(() => {
        const k = Math.min(1, (performance.now() - t0) / T);
        f.style.transform = 'scaleX(' + (1 - k).toFixed(3) + ')';
        clk.textContent = k < 1 ? 'GO IN ' + Math.ceil((1 - k) * 5) : 'ROUND LIVE';
        if (k >= 1) {
          const res = ctx.add('c4-res ok', 'WEAPONS FREE', w);
          ctx.enter(res, [{ clipPath: 'inset(0 50% 0 50%)' }, { clipPath: 'inset(0 0 0 0)' }], 320);
          ctx.after(2200, () => ctx.out(w, 320, [{ opacity: 1, transform: 'translate(-50%,0)' }, { opacity: 0, transform: 'translate(-50%,40%)' }]));
          return false;
        }
        return true;
      });
    },
  });
})();
