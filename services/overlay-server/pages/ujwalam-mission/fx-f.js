// SPDX-License-Identifier: GPL-3.0-or-later
// Mission chat play (D495, lab section F): enlistment slip and reserve roster (F1, !enlist), operation-name vote (F2,
// !op 1-3), intel drop (F3, !intel), UAV sweep (F4, a reward with UAV in its name or by hand) and the mission
// prediction (F5, !yes / !no). Chat text is untrusted: the server reads only these commands, keeps letters, digits and
// simple punctuation, caps the length and drops links (services/overlay-server/mission.mjs); this page only ever sets
// textContent. The bars and counts come from the server's vote state; nothing is simulated.
'use strict';
(function () {
  const { ri, pick } = LAB.u;
  const { corners } = LAB.ui;
  const G = LAB.gen;
  const D = () => LAB.data || {};
  const pct = (a, t) => (t ? Math.round((a / t) * 100) : 0);

  // F1 enlistment slip (mission corner)
  LAB.fx({
    id: 'F1', dur: 3600,
    fire(ctx) {
      const e = D().enlisted || { callsign: G.callsign(1), name: 'RECRUIT' };
      const fx = (D().fx || {})['mil-enlist'] || {};
      const cs = fx.callsign || e.callsign;
      const slip = ctx.add('f1-slip');
      ctx.add('f1-k', 'ENLISTMENT CONFIRMED', slip);
      ctx.add('f1-n', String(e.name).slice(0, 24), slip);
      const row = ctx.add('f1-row', null, slip); ctx.add('k', 'CALLSIGN', row); const v = ctx.add('v', '', row);
      ctx.add('f1-f', 'FIRETEAM ' + pick(['ALPHA', 'BRAVO', 'CHARLIE']) + ' · RESERVE ' + String(D().rosterCount || 1).padStart(2, '0'), slip);
      ctx.enter(slip, [{ opacity: 0, transform: 'translateY(-50%) rotate(-3deg) scale(.9)' }, { opacity: 1, transform: 'translateY(-50%) rotate(-1deg) scale(1)' }], 380);
      ctx.after(300, () => ctx.decode(v, cs, 520));
      ctx.after(3100, () => ctx.out(slip, 300));
    },
  });

  // F1 reserve roster (always on, in the mission corner rotation)
  LAB.fx({
    id: 'F1R', dur: 0,
    init(ctx) {
      const r = ctx.el('div', 'f1-roster panel', null, ctx.keep); corners(r);
      ctx.state.head = ctx.el('div', 'f1-rh', 'RESERVE ROSTER', r);
      ctx.state.list = ctx.el('div', 'f1-list', null, r);
      ctx.state.key = '';
    },
    update(ctx, d) {
      const list = Array.isArray(d.roster) ? d.roster : [];
      const key = list.map((x) => x.callsign).join(',');
      if (key === ctx.state.key) return;
      ctx.state.key = key;
      ctx.state.head.textContent = 'RESERVE ROSTER · ' + (d.rosterCount || 0);
      while (ctx.state.list.firstChild) ctx.state.list.firstChild.remove();
      if (!list.length) { ctx.el('div', 'f1-li', 'TYPE !enlist TO JOIN', ctx.state.list); return; }
      for (const x of list) { const li = ctx.el('div', 'f1-li', null, ctx.state.list); ctx.el('b', null, String(x.callsign).slice(0, 20), li); ctx.el('span', null, String(x.name).slice(0, 24), li); }
    },
  });

  // F2 chat names the next operation: options and counts from the server; it closes on the server's clock
  LAB.fx({
    id: 'F2', dur: 60000,
    fire(ctx) {
      const w = ctx.add('f2 panel'); corners(w);
      ctx.add('f2-h', 'NAME THE NEXT OPERATION', w);
      ctx.add('f2-s', 'TYPE !op 1, !op 2 OR !op 3', w);
      const v0 = D().vote || { options: [G.opShort(), G.opShort(), G.opShort()], counts: [0, 0, 0], leftMs: 60000 };
      const rows = v0.options.map((o, i) => { const r = ctx.add('f2-r', null, w); ctx.add('n', String(i + 1), r); ctx.add('o', o, r); const b = ctx.add('b', null, r); const f = ctx.add('f', null, b); const p = ctx.add('p', '0%', r); return { r, f, p }; });
      const tm = ctx.add('f2-t', 'VOTE CLOSES ' + G.clock(v0.leftMs / 1000), w);
      ctx.enter(w, [{ opacity: 0, transform: 'translateX(-8%)' }, { opacity: 1, transform: 'none' }], 420);
      let done = false;
      ctx.state.draw = (d) => {
        const v = d.vote; if (!v || done) return;
        const tot = v.counts.reduce((a, b) => a + b, 0);
        rows.forEach((x, k) => { x.f.style.transform = 'scaleX(' + (tot ? v.counts[k] / tot : 0).toFixed(3) + ')'; x.p.textContent = pct(v.counts[k], tot) + '%'; });
        tm.textContent = v.closed ? '' : 'VOTE CLOSES ' + G.clock(Math.ceil(v.leftMs / 1000)) + ' · ' + tot + ' VOTES';
        if (v.closed) {
          done = true;
          if (v.winner == null) { tm.textContent = 'NO VOTES · OPERATION ' + G.opShort() + ' STANDS'; ctx.after(2400, () => ctx.out(w, 340)); return; }
          rows.forEach((x, k) => x.r.classList.add(k === v.winner ? 'win' : 'lose'));
          tm.textContent = 'OPERATION ' + v.options[v.winner] + ' · APPROVED BY CHAT';
          const st = ctx.add('f2-stamp stamp', 'APPROVED', rows[v.winner].r);
          ctx.anim(st, [{ opacity: 0, transform: 'rotate(-8deg) scale(2)' }, { opacity: 1, transform: 'rotate(-8deg) scale(1)' }], 300, { easing: 'cubic-bezier(.5,0,.75,0)' });
          ctx.after(2400, () => ctx.out(w, 340));
        }
      };
      ctx.state.draw(D());
    },
    // the frame loop's data poll calls this while the vote is on screen
    update(ctx, d) { if (ctx.state.draw && ctx.busy()) ctx.state.draw(d); },
  });

  // F3 intel drop: a crate lands in the corner and opens into the tip card
  LAB.fx({
    id: 'F3', dur: 6000,
    fire(ctx) {
      const it = D().intel || { tip: 'Hold the line.', by: 'COMMAND' };
      const w = ctx.add('f3');
      const crate = ctx.add('f3-crate', null, w);
      const sv = ctx.svg('svg', { viewBox: '0 0 80 120' }, crate);
      ctx.svg('path', { d: 'M8 40C8 14 72 14 72 40z', fill: '#d8cfa8', stroke: '#6b6240', 'stroke-width': 2 }, sv);
      ctx.svg('path', { d: 'M8 40l26 46M72 40L46 86M40 40v46', stroke: '#cfc7a8', 'stroke-width': 1.2 }, sv);
      ctx.svg('rect', { x: 24, y: 84, width: 32, height: 28, rx: 2, fill: '#4b5a2e', stroke: '#22280f', 'stroke-width': 2 }, sv);
      ctx.svg('path', { d: 'M24 98h32M40 84v28', stroke: 'var(--amber)', 'stroke-width': 2 }, sv);
      const card = ctx.add('f3-card panel', null, w); corners(card);
      ctx.add('f3-k', 'INTEL RECEIVED', card);
      const tip = ctx.add('f3-tip', '', card);
      ctx.add('f3-by', 'SOURCE: ' + String(it.by).slice(0, 24) + ' · ' + G.dtg(), card);
      ctx.anim(crate, [{ transform: 'translateY(-130%) rotate(-6deg)' }, { transform: 'translateY(0) rotate(4deg)', offset: 0.85 }, { transform: 'translateY(0) rotate(0)' }], 1300, { easing: 'cubic-bezier(.3,.6,.4,1)' });
      ctx.after(1300, () => {
        ctx.anim(crate, [{ opacity: 1 }, { opacity: 0, transform: 'scale(.8)' }], 300);
        ctx.enter(card, [{ opacity: 0, transform: 'scale(.6)', clipPath: 'inset(40% 40% 40% 40%)' }, { opacity: 1, transform: 'none', clipPath: 'inset(0 0 0 0)' }], 420);
        ctx.after(300, () => ctx.type(tip, '"' + String(it.tip).slice(0, 80) + '"', 55));
      });
      ctx.after(5500, () => ctx.out(card, 340));
    },
  });

  // F4 UAV sweep over the game box (cosmetic); the banner sits in the game's top-left free space
  LAB.fx({
    id: 'F4', dur: 4200,
    fire(ctx) {
      const w = ctx.add('f4');
      const sw = ctx.add('f4-sweep', null, w);
      const ban = ctx.add('f4-ban', null, w); ctx.add('k', 'UAV ONLINE', ban); ctx.add('v', D().uavBy ? 'CALLED IN BY ' + String(D().uavBy).slice(0, 24) : 'CALLED IN BY COMMAND', ban);
      ctx.enter(ban, [{ opacity: 0, transform: 'translateY(-60%)' }, { opacity: 1, transform: 'none' }], 360);
      ctx.anim(sw, [{ transform: 'translateX(-30%)' }, { transform: 'translateX(260%)' }], 2600, { easing: 'linear' });
      for (let i = 0; i < 7; i++) {
        const x = ri(8, 92), y = ri(14, 86);
        ctx.after((x / 130 + 0.23) * 2600, () => { const p = ctx.add('f4-ping', null, w); p.style.left = x + '%'; p.style.top = y + '%'; ctx.anim(p, [{ transform: 'translate(-50%,-50%) scale(.3)', opacity: 0.9 }, { transform: 'translate(-50%,-50%) scale(1.6)', opacity: 0 }], 1100); });
      }
      ctx.after(3500, () => ctx.out(ban, 300, [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateY(-60%)' }]));
    },
  });

  // F5 mission prediction: !yes / !no counts from the server; it locks on the server's clock and is settled in the AAR
  LAB.fx({
    id: 'F5', dur: 45000,
    fire(ctx) {
      const w = ctx.add('f5 panel'); corners(w);
      ctx.add('f5-h', 'WILL THE OPERATION SUCCEED?', w);
      const bars = ctx.add('f5-bars', null, w);
      const y = ctx.add('f5-y', null, bars), n = ctx.add('f5-n', null, bars);
      const yl = ctx.add('f5-yl', '!yes  0%', w); const nl = ctx.add('f5-nl', '0%  !no', w);
      const tm = ctx.add('f5-t', 'VOTING', w);
      ctx.enter(w, [{ opacity: 0, transform: 'translate(-50%, 20%)' }, { opacity: 1, transform: 'translate(-50%, 0)' }], 420);
      let shut = false;
      ctx.state.draw = (d) => {
        const p = d.predict; if (!p || shut) return;
        const t = p.yes + p.no, q = t ? p.yes / t : 0.5;
        y.style.flexGrow = q.toFixed(3); n.style.flexGrow = (1 - q).toFixed(3);
        yl.textContent = '!yes  ' + pct(p.yes, t) + '%'; nl.textContent = pct(p.no, t) + '%  !no';
        tm.textContent = p.locked ? 'LOCKED · ' + t + ' CALLS · RESULT IN THE DEBRIEF' : 'VOTING · ' + G.clock(Math.ceil(p.leftMs / 1000)) + ' · ' + t + ' CALLS';
        if (p.locked) { shut = true; ctx.after(3000, () => ctx.out(w, 340, [{ opacity: 1, transform: 'translate(-50%,0)' }, { opacity: 0, transform: 'translate(-50%,20%)' }])); }
      };
      ctx.state.draw(D());
    },
    update(ctx, d) { if (ctx.state.draw && ctx.busy()) ctx.state.draw(d); },
  });
})();
