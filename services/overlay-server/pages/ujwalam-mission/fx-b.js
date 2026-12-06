// SPDX-License-Identifier: GPL-3.0-or-later
// Mission debrief (D495, lab section B): mission stamp (B1), after-action report (B2), commendation (B3), exit status
// for battle royale (B4) and the service record (B5). Every number is from the mission state (LAB.data.aar, record);
// the lab's made-up scores, placements and experience bars are left out because no detector reads them.
'use strict';
(function () {
  const { corners, kv, hazard } = LAB.ui;
  const G = LAB.gen;
  const aar = () => (LAB.data && LAB.data.aar) || { result: null, op: G.opShort(), kills: 0, deaths: 0, kd: 0, bestStreak: 0, mvp: false, n: 0 };

  // B1 mission status stamp. kind: 'win' | 'loss' | 'manual' (by hand: no result, a neutral stamp)
  LAB.fx({
    id: 'B1', dur: 5400,
    fire(ctx, kind) {
      const a = aar();
      const cls = kind === 'loss' ? 'loss' : kind === 'win' ? 'win' : 'neutral';
      const w = ctx.add('b1 ' + cls);
      ctx.add('b1-dim', null, w);
      const f = ctx.add('b1-frame', null, w); corners(f);
      ctx.add('b1-op', 'OPERATION ' + a.op, f);
      const st = ctx.add('b1-stamp stamp', kind === 'win' ? 'MISSION ACCOMPLISHED' : kind === 'loss' ? 'MISSION FAILED' : 'MISSION COMPLETE', f);
      const sub = ctx.add('b1-sub', null, f);
      ctx.add('s', (kind === 'win' ? 'OBJECTIVE SECURED' : kind === 'loss' ? 'OBJECTIVE LOST' : 'OPERATION LOGGED') + ' · ' + LAB.modeName(a.mode), sub);
      ctx.add('s', 'ENDEX ' + G.dtg(), sub);
      ctx.enter(w, [{ opacity: 0 }, { opacity: 1 }], 260);
      ctx.enter(f, [{ clipPath: 'inset(48% 0 48% 0)' }, { clipPath: 'inset(0 0 0 0)' }], 420);
      ctx.after(300, () => ctx.anim(st, [{ opacity: 0, transform: 'rotate(-4deg) scale(2)' }, { opacity: 1, transform: 'rotate(-4deg) scale(.96)', offset: 0.75 }, { opacity: 1, transform: 'rotate(-4deg) scale(1)' }], 360, { easing: 'cubic-bezier(.5,0,.75,0)' }));
      ctx.after(4900, () => ctx.out(w, 340));
    },
  });

  // B2 after-action report from the match counts
  LAB.fx({
    id: 'B2', dur: 9600,
    fire(ctx) {
      const a = aar();
      const w = ctx.add('b2 panel'); corners(w);
      const h = ctx.add('b2-h', null, w); hazard(h, 'thin'); ctx.add('b2-t', 'AFTER-ACTION REPORT', h); ctx.add('b2-n', 'AAR-' + String(a.n || 0).padStart(4, '0'), h);
      const res = a.result === 'win' ? 'SUCCESS' : a.result === 'loss' ? 'FAILURE' : 'IN PROGRESS';
      const rows = [
        ['OPERATION', a.op, 0], ['MODE', LAB.modeName(a.mode), 0], ['RESULT', res, 0],
        ['CONFIRMED KILLS', null, a.kills || 0], ['KIA (TIMES DOWN)', null, a.deaths || 0],
        ['K/D', null, Number(a.kd) || 0], ['BEST STREAK', null, a.bestStreak || 0], ['MVP', a.mvp ? 'YES' : 'NO', 0],
      ];
      if (a.predict) rows.push(['CHAT CALL', (a.predict.right === 'yes' ? '!yes' : '!no') + ' WAS RIGHT · ' + a.predict.yes + ' / ' + a.predict.no, 0]);
      const body = ctx.add('b2-rows', null, w);
      rows.forEach((r, i) => {
        const row = ctx.add('b2-r', null, body); ctx.add('k', r[0], row); ctx.add('dots', null, row); const v = ctx.add('v', '', row);
        ctx.enter(row, [{ opacity: 0, transform: 'translateX(-4%)' }, { opacity: 1, transform: 'none' }], 300, { delay: 500 + i * 340 });
        ctx.after(560 + i * 340, () => {
          if (r[1] != null) { ctx.type(v, String(r[1]), 60); if (r[0] === 'RESULT' && a.result) v.classList.add(a.result === 'win' ? 'ok' : 'bad'); }
          else if (r[0] === 'K/D') ctx.count(v, 0, r[2], 700, (x) => x.toFixed(2));
          else ctx.count(v, 0, r[2], 700);
        });
      });
      const sig = ctx.add('b2-sig', null, w); ctx.add('k', 'REPORTING OFFICER', sig); const sv = ctx.add('v', '', sig);
      ctx.after(500 + rows.length * 340 + 300, () => ctx.type(sv, LAB.PLAYER + ' · ' + G.dtg(), 40));
      ctx.enter(w, [{ opacity: 0, transform: 'translateY(6%)' }, { opacity: 1, transform: 'none' }], 440);
      ctx.after(9000, () => ctx.out(w, 340, [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateY(-4%)' }]));
    },
  });

  // B3 commendation medal. kind: 'mvp' | 'valor'
  LAB.fx({
    id: 'B3', dur: 7000,
    fire(ctx, kind) {
      const mvp = kind !== 'valor';
      const w = ctx.add('b3');
      const m = ctx.add('b3-medal', null, w); LAB.icon.medal(m); ctx.add('b3-shine', null, m);
      const c = ctx.add('b3-card panel', null, w); corners(c);
      ctx.add('b3-k', 'COMMENDATION', c);
      ctx.add('b3-t', mvp ? 'DISTINGUISHED SERVICE' : 'CITATION FOR VALOR', c);
      const cit = ctx.add('b3-cit', '', c);
      ctx.add('b3-to', 'AWARDED TO ' + LAB.PLAYER + ' · ' + G.dtg(), c);
      ctx.enter(m, [{ transform: 'translateY(-120%) rotate(-14deg)', opacity: 0 }, { transform: 'translateY(4%) rotate(5deg)', opacity: 1, offset: 0.7 }, { transform: 'translateY(0) rotate(0)', opacity: 1 }], 560, { easing: 'cubic-bezier(.3,.7,.3,1)' });
      ctx.after(560, () => ctx.anim(m, [{ transform: 'rotate(0)' }, { transform: 'rotate(-3deg)' }, { transform: 'rotate(2deg)' }, { transform: 'rotate(0)' }], 1600, { fill: 'none', easing: 'ease-in-out' }));
      ctx.enter(c, [{ opacity: 0, transform: 'translateX(-6%)' }, { opacity: 1, transform: 'none' }], 420, { delay: 250 });
      ctx.after(700, () => ctx.type(cit, mvp ? 'For the highest score of the operation and leadership under fire.' : 'For ten eliminations without falling, holding the line alone.', 48));
      ctx.after(1100, () => ctx.anim(m.lastChild, [{ transform: 'translateX(-120%) skewX(-20deg)' }, { transform: 'translateX(220%) skewX(-20deg)' }], 900, { easing: 'ease-in-out' }));
      ctx.after(6200, () => { ctx.out(m, 300, [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateY(-30%)' }]); ctx.out(c, 300); });
    },
  });

  // B4 exit status (battle royale): the result word and the match counts
  LAB.fx({
    id: 'B4', dur: 7000,
    fire(ctx, kind) {
      const a = aar();
      const ok = kind === 'win';
      const w = ctx.add('b4 ' + (ok ? 'ok' : 'bad'));
      const bar = ctx.add('b4-bar', null, w);
      ctx.add('b4-l', 'EXIT STATUS', bar);
      const word = ctx.add('b4-w', '', bar);
      const grid = ctx.add('b4-grid', null, w);
      const kl = kv(grid, 'ELIMINATIONS', '0'), dn = kv(grid, 'TIMES DOWN', '0'), st = kv(grid, 'BEST STREAK', '0');
      ctx.enter(bar, [{ clipPath: 'inset(0 100% 0 0)' }, { clipPath: 'inset(0 0 0 0)' }], 420);
      ctx.after(260, () => ctx.decode(word, ok ? 'EXTRACTED' : 'KILLED IN ACTION', 520));
      ctx.enter(grid, [{ opacity: 0, transform: 'translateY(20%)' }, { opacity: 1, transform: 'none' }], 380, { delay: 700 });
      ctx.after(900, () => { ctx.count(kl, 0, a.kills || 0, 900); ctx.count(dn, 0, a.deaths || 0, 900); ctx.count(st, 0, a.bestStreak || 0, 900); });
      ctx.after(6400, () => ctx.out(w, 340));
    },
  });

  // B5 service record (always on in the mission corner rotation): tonight's results from the mission state
  LAB.fx({
    id: 'B5', dur: 0,
    init(ctx) {
      const w = ctx.el('div', 'b5 panel', null, ctx.keep); corners(w);
      const h = ctx.el('div', 'b5-h', null, w); ctx.el('span', 'k', 'SERVICE RECORD', h); ctx.el('span', 'v', 'TONIGHT', h);
      ctx.state.tiles = ctx.el('div', 'b5-tiles', null, w);
      ctx.state.stat = ctx.el('div', 'b5-stat', null, w);
      const rank = ctx.el('div', 'b5-rank', null, w); LAB.icon.chevron(ctx.el('span', 'ic', null, rank), 'var(--amber)', 2); const rb = ctx.el('div', 'rb', null, rank); ctx.state.rf = ctx.el('div', 'f', null, rb);
      ctx.state.key = '';
    },
    update(ctx, d) {
      const rec = Array.isArray(d.record) ? d.record : [];
      const s = d.session || {};
      const key = rec.join('') + '/' + s.ops;
      if (key === ctx.state.key) return;
      const fresh = ctx.state.key !== '';
      ctx.state.key = key;
      const tiles = ctx.state.tiles;
      while (tiles.firstChild) tiles.firstChild.remove();
      rec.forEach((r, i) => { const t = ctx.el('span', 't ' + (r === 'W' ? 'w' : 'l'), r === 'W' ? '✓' : '✕', tiles); if (fresh && i === rec.length - 1) ctx.anim(t, [{ transform: 'rotateY(90deg) scale(1.3)' }, { transform: 'none' }], 420); });
      if (!rec.length) ctx.el('span', 'none', 'NO OPERATIONS YET', tiles);
      const n = s.ops || 0, wn = s.won || 0;
      ctx.state.stat.textContent = 'OPS ' + n + '  ·  WON ' + wn + '  ·  ' + (n ? Math.round((wn / n) * 100) : 0) + '%';
      ctx.state.rf.style.transform = 'scaleX(' + ((wn % 5) / 5 + 0.06).toFixed(2) + ')';
    },
  });
})();
