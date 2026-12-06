// SPDX-License-Identifier: GPL-3.0-or-later
// Mission HUD (D495, lab section E): helmet-cam frame (E1, on the camera box), compass tape (E2, in the gap between
// the game's score and minimap; decoration, the game's heading is not read), radio log (E3, mission corner, lines
// from the mission state: command lines and chat intel after the whitelist), tactical feed frame (E4, the stream brake
// instead of made-up bitrate), operator down (E5) and tango down (E6).
// A browser layer cannot recolour the game layer under it: the lab's thermal game filter is a tinted wash here.
'use strict';
(function () {
  const { corners } = LAB.ui;
  const G = LAB.gen;

  // E1 helmet-cam frame: brackets and burned-in labels at the camera's edges; the camera picture itself stays clear
  LAB.fx({
    id: 'E1', dur: 0,
    init(ctx) {
      const cam = ctx.el('div', 'e1 prod', null, ctx.keep); corners(cam);
      const tl = ctx.el('div', 'e1-tl', null, cam); ctx.el('i', 'rec', null, tl); ctx.state.unit = ctx.el('span', null, 'HELMET CAM 01 · ' + LAB.PLAYER, tl);
      const ts = ctx.el('div', 'e1-ts', '', cam);
      ctx.el('div', 'e1-bat', 'CAM 01 · LIVE', cam);
      const upd = () => { ts.textContent = new Date().toISOString().replace('T', '  ').slice(0, 21) + 'Z'; };
      upd(); ctx.every(1000, upd);
    },
    update(ctx) { ctx.state.unit.textContent = 'HELMET CAM 01 · ' + LAB.PLAYER; },
  });

  // E2 compass tape (decoration: drifts slowly; no objective marker, no distance)
  LAB.fx({
    id: 'E2', dur: 0,
    init(ctx) {
      const w = ctx.el('div', 'e2 prod', null, ctx.keep);
      const tape = ctx.el('div', 'e2-tape', null, w);
      const strip = ctx.el('div', 'e2-strip', null, tape);
      const lbl = { 0: 'N', 45: 'NE', 90: 'E', 135: 'SE', 180: 'S', 225: 'SW', 270: 'W', 315: 'NW' };
      for (let r = 0; r < 2; r++) for (let d = 0; d < 360; d += 5) { const t = ctx.el('span', 't' + (d % 15 ? '' : ' m') + (lbl[d] != null ? ' c' : ''), null, strip); if (d % 15 === 0) t.textContent = lbl[d] != null ? lbl[d] : String(d); }
      ctx.el('div', 'e2-caret', null, w);
      const hd = ctx.el('div', 'e2-hd', '000', w);
      const st = { t: 0 };
      ctx.loopKeep((dt) => {
        st.t += dt;
        const h = (200 + Math.sin(st.t * 0.25) * 40 + Math.sin(st.t * 0.9) * 6 + 360) % 360;
        strip.style.transform = 'translateX(' + (-(h / 720) * 100 + 25).toFixed(3) + '%)';
        hd.textContent = String(Math.round(h)).padStart(3, '0');
        return true;
      });
    },
  });

  // E3 radio log: the last radio lines of the mission state (plain text, already whitelisted on the server)
  LAB.fx({
    id: 'E3', dur: 0,
    init(ctx) {
      ctx.state.log = ctx.el('div', 'e3 prod', null, ctx.keep);
      const h = ctx.el('div', 'e3-h', null, ctx.state.log); ctx.el('i', 'rec', null, h); ctx.el('span', null, 'SQUAD NET · CH 3', h);
      ctx.state.key = '';
    },
    update(ctx, d) {
      const lines = Array.isArray(d.radio) ? d.radio : [];
      const key = lines.map((l) => l.from + l.text).join('|');
      if (key === ctx.state.key) return;
      const fresh = ctx.state.key !== '';
      ctx.state.key = key;
      for (const old of Array.from(ctx.state.log.querySelectorAll('.e3-l'))) old.remove();
      if (!lines.length) { const l = ctx.el('div', 'e3-l', null, ctx.state.log); ctx.el('b', null, 'OVERLORD', l); ctx.el('i', 'burst', null, l); ctx.el('span', null, 'All units, radio check. Type !enlist to join. Over.', l); return; }
      lines.forEach((ln, i) => {
        const l = ctx.el('div', 'e3-l', null, ctx.state.log);
        ctx.el('b', null, String(ln.from || '').slice(0, 20), l);
        ctx.el('i', 'burst', null, l);
        const t = ctx.el('span', null, '', l);
        if (fresh && i === lines.length - 1) { ctx.type(t, String(ln.text || '').slice(0, 90), 60); ctx.anim(l, [{ opacity: 0, transform: 'translateY(40%)' }, { opacity: 1, transform: 'none' }], 300, { fill: 'none' }); }
        else t.textContent = String(ln.text || '').slice(0, 90);
      });
    },
  });

  // E4 tactical feed frame around the game: the stream brake shows as UPLINK DEGRADED
  LAB.fx({
    id: 'E4', dur: 0,
    init(ctx) {
      const w = ctx.el('div', 'e4', null, ctx.keep); corners(w);
      ctx.el('div', 'e4-rl top', null, w); ctx.el('div', 'e4-rl bot', null, w); ctx.el('div', 'e4-rl lft', null, w); ctx.el('div', 'e4-rl rgt', null, w);
      ctx.state.tl = ctx.el('div', 'e4-tl', 'FEED 01 · PRIMARY · ' + LAB.MODE, w);
      const tr = ctx.el('div', 'e4-tr', '', w);
      ctx.el('div', 'e4-bl', 'GRID ' + G.grid(), w);
      ctx.state.br = ctx.el('div', 'e4-br', 'UPLINK NOMINAL', w);
      const upd = () => { tr.textContent = G.dtg(); };
      upd(); ctx.every(1000, upd);
    },
    update(ctx, d) {
      ctx.state.tl.textContent = 'FEED 01 · PRIMARY · ' + LAB.MODE;
      const b = (d.brake || 0) + (LAB.brake || 0) > 0;
      ctx.state.br.textContent = b ? 'UPLINK DEGRADED · EFFECTS CALMED' : 'UPLINK NOMINAL';
      ctx.state.br.classList.toggle('warn', b);
    },
  });

  // E5 operator down: a white-hot wash over the game box, OPERATOR DOWN and a flatline
  LAB.fx({
    id: 'E5', dur: 4200,
    fire(ctx) {
      const wash = ctx.add('e5-wash');
      ctx.anim(wash, [{ opacity: 0 }, { opacity: 1 }], 250);
      const w = ctx.add('e5');
      const t = ctx.add('e5-t', 'OPERATOR DOWN', w);
      const vit = ctx.add('e5-vit', null, w);
      const sv = ctx.svg('svg', { viewBox: '0 0 200 40', preserveAspectRatio: 'none' }, vit);
      const p = ctx.svg('path', { d: 'M0 20h40l6-14 8 28 7-22 5 8h40l4-6 4 6h86', class: 'ecg' }, sv);
      p.style.strokeDasharray = 400; p.animate([{ strokeDashoffset: 400 }, { strokeDashoffset: 0 }], { duration: 1500, easing: 'linear', fill: 'forwards' });
      const s = ctx.add('e5-s', 'KIA · REDEPLOYING', w);
      ctx.enter(t, [{ opacity: 0, transform: 'translateX(-6%)' }, { opacity: 1, transform: 'none' }], 300);
      ctx.enter(s, [{ opacity: 0 }, { opacity: 1 }], 300, { delay: 300 });
      ctx.after(3500, () => { ctx.out(w, 300); ctx.out(wash, 300); });
    },
  });

  // E6 tango down: n = the match kill count the server sent with the effect
  LAB.fx({
    id: 'E6', dur: 2400,
    fire(ctx) {
      const fx = ((LAB.data || {}).fx || {})['mil-tango'] || {};
      const n = Number.isInteger(fx.n) ? fx.n : ((LAB.data || {}).match || {}).kills || 1;
      const w = ctx.add('e6');
      const lk = ctx.add('e6-lock', null, w); corners(lk);
      const c = ctx.add('e6-c', null, w);
      ctx.add('e6-t', 'TANGO DOWN', c);
      ctx.add('e6-s', 'CONFIRMED ' + String(n).padStart(2, '0') + ' · ' + G.grid(), c);
      ctx.anim(lk, [{ transform: 'translate(-50%,-50%) scale(2.2)', opacity: 0 }, { transform: 'translate(-50%,-50%) scale(1)', opacity: 1 }], 220, { easing: 'cubic-bezier(.2,.9,.3,1)' });
      ctx.enter(c, [{ opacity: 0, clipPath: 'inset(0 100% 0 0)' }, { opacity: 1, clipPath: 'inset(0 0 0 0)' }], 300, { delay: 120 });
      ctx.after(1700, () => { ctx.out(lk, 200); ctx.out(c, 260); });
    },
  });
})();
