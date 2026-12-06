// SPDX-License-Identifier: GPL-3.0-or-later
// Mission briefing card (D495, user 2026-12-06: the full briefing as a corner card on H and V). One card in the mission
// corner (data/overlays/mission-theme.json; it never covers the game's minimap, score, kill feed or controls, nor
// Ujwalam's info layers) plays the lab's section A in about 18.6 s:
//   A2 satellite lock -> A1 operation name and date-time group -> A3 orders with redaction peel (SMEAC) ->
//   A5 squad manifest (you + the first enlisted callsigns) -> A6 radio call with waveform -> A4 infil lamp and
//   BOOTS ON THE GROUND -> A3 APPROVED stamp -> exit.
// Every entrance is 580 ms or less, the exit 380 ms; no flash.
'use strict';
(function () {
  const { ri, rnd, pick } = LAB.u;
  const { corners, hazard, terrain } = LAB.ui;
  const G = LAB.gen;
  const PAGE_IN = [{ opacity: 0, transform: 'translateX(6%)' }, { opacity: 1, transform: 'none' }];

  LAB.fx({
    id: 'BRIEF', dur: 19000,
    fire(ctx) {
      const d = LAB.data || {};
      const br = (d.match || {}).mode === 'br';
      const card = ctx.add('mb panel'); corners(card);
      // header: tag line, operation name
      const head = ctx.add('mb-head', null, card);
      const top = ctx.add('mb-top', null, head); hazard(top, 'thin'); ctx.add('mb-tag', 'PRIORITY // BRIEFING', top); ctx.add('mb-dtg', G.dtg(), top);
      ctx.add('mb-opl', 'OPERATION', head);
      const op = ctx.add('mb-op', '', head);
      const body = ctx.add('mb-body', null, card);
      const foot = ctx.add('mb-foot', null, card);
      const bar = ctx.add('mb-bar', null, foot); const fill = ctx.add('f', null, bar); const pc = ctx.add('mb-pct', 'BRIEFING 0%', foot);
      ctx.enter(card, [{ clipPath: 'inset(0 100% 0 0)' }, { clipPath: 'inset(0 0 0 0)' }], 480);
      ctx.anim(fill, [{ transform: 'scaleX(0)' }, { transform: 'scaleX(1)' }], 15800, { easing: 'linear', delay: 300 });
      ctx.count(pc, 0, 100, 16000, (v) => 'BRIEFING ' + Math.round(v) + '%');
      const page = (cls, at, until) => {
        const p = ctx.add('mb-page ' + cls, null, body);
        p.style.visibility = 'hidden';
        ctx.after(at, () => { p.style.visibility = ''; ctx.anim(p, PAGE_IN, 360); });
        if (until) ctx.after(until, () => ctx.out(p, 260));
        return p;
      };

      // A2 satellite lock (0 - 3.4 s)
      const map = page('mb-map', 0, 3400);
      const tz = ctx.add('mb-zoom', null, map); terrain(tz, { seed: ri(1, 9999), hills: 8, color: 'rgba(150,230,205,', fill: true });
      ctx.add('scan', null, map);
      const ret = ctx.add('mb-ret', null, map); corners(ret);
      const coords = ctx.add('mb-coord', G.latlon(), map);
      const sat = ctx.add('mb-sat', 'ACQUIRING AO', map);
      ctx.anim(tz, [{ transform: 'scale(1)' }, { transform: 'scale(2.6) translate(' + rnd(-6, 6).toFixed(1) + '%,' + rnd(-6, 6).toFixed(1) + '%)' }], 3000, { easing: 'cubic-bezier(.5,0,.2,1)' });
      ctx.anim(ret, [{ width: '80%', height: '80%', opacity: 0.4 }, { width: '30%', height: '34%', opacity: 1 }], 2000, { delay: 500, easing: 'cubic-bezier(.6,0,.2,1)' });
      const t0 = performance.now();
      ctx.loop(() => { if (Math.random() < 0.3) coords.textContent = G.latlon(); return performance.now() - t0 < 2600; });
      ctx.after(2600, () => { sat.textContent = 'AO ACQUIRED · ' + LAB.MODE; sat.classList.add('lock'); ret.classList.add('lock'); });

      // A1 operation name decodes in at 0.4 s
      ctx.after(400, () => ctx.decode(op, G.opShort(), 700));

      // A3 orders, redaction bars peel line by line; SUPPORT stays redacted (3.6 - 7.6 s)
      const ord = page('mb-orders', 3600, 7600);
      const lines = [
        ['SIT', 'Hostiles hold the area of operations.'],
        ['MSN', br ? 'Insert, survive the circle, extract.' : 'Take the objective. Hold it.'],
        ['EXE', pick(['Flank east, rotate early.', 'Push centre, hold high ground.', 'Stack the zone, trade kills.'])],
        ['SPT', '███████ ███ ██████'],
        ['CMD', 'Overlord actual.'],
      ];
      lines.forEach(([k, s], i) => {
        const l = ctx.add('mb-line', null, ord); ctx.add('k', k, l); const tx = ctx.add('tx', s, l); const red = ctx.add('red', null, tx);
        if (i !== 3) ctx.after(3900 + i * 480, () => ctx.anim(red, [{ transform: 'scaleX(1)' }, { transform: 'scaleX(0)' }], 340, { easing: 'cubic-bezier(.7,0,.3,1)' }));
      });

      // A5 squad manifest: you, then the first enlisted callsigns (or a generic squad) (7.8 - 10.8 s)
      const sq = page('mb-squad', 7800, 10800);
      ctx.add('mb-h', 'SQUAD MANIFEST · FIRETEAM ALPHA', sq);
      const roster = Array.isArray(d.roster) ? d.roster.slice(-3) : [];
      const names = [LAB.PLAYER].concat(roster.map((r) => r.callsign));
      while (names.length < 4) names.push(G.callsign(names.length + 1));
      const roles = ['POINT', 'ASSAULT', 'SUPPORT', 'MARKSMAN'];
      names.slice(0, 4).forEach((n, i) => {
        const c = ctx.add('mb-c' + (i === 0 ? ' me' : ''), null, sq);
        LAB.icon.chevron(ctx.add('mb-rank', null, c), i === 0 ? 'var(--amber)' : 'var(--sand-dim)', i === 0 ? 3 : 1 + (i % 3));
        const t = ctx.add('mb-n', null, c); ctx.add('n', String(n).slice(0, 20) + (i === 0 ? ' (YOU)' : ''), t); ctx.add('r', roles[i], t);
        const st = ctx.add('mb-st', 'STANDBY', c);
        ctx.enter(c, [{ opacity: 0, transform: 'translateX(30%)' }, { opacity: 1, transform: 'none' }], 380, { delay: 7900 + i * 110 });
        ctx.after(8800 + i * 320, () => { st.textContent = 'READY'; st.classList.add('ok'); });
      });

      // A6 radio call from command (11.0 - 14.4 s)
      const rd = page('mb-radio', 11000, 14400);
      const rh = ctx.add('mb-rh', null, rd); const tx = ctx.add('mb-tx', 'TX', rh); ctx.add('mb-cs', 'OVERLORD', rh); ctx.add('mb-ch', 'CH ' + ri(1, 9) + ' · SECURE', rh);
      const wave = ctx.add('mb-wave', null, rd); const bars = []; for (let i = 0; i < 20; i++) bars.push(ctx.add('b', null, wave));
      const msg = ctx.add('mb-msg', '', rd);
      const line = pick([
        'All units, Overlord. Zone is hot. Take it, hold it. Out.',
        LAB.PLAYER + ', Overlord. You have the lead. Weapons free on my mark.',
        'Alpha, Overlord. Hostiles dug in. Move fast, stay together. Out.',
      ]);
      const talk = { on: false };
      ctx.after(11200, () => { talk.on = true; ctx.type(msg, line, 34); });
      ctx.loop(() => { if (talk.on) for (const b of bars) b.style.transform = 'scaleY(' + (0.15 + Math.random() * 0.85).toFixed(2) + ')'; return true; });
      ctx.after(11200 + line.length * 30 + 200, () => { talk.on = false; bars.forEach((b) => (b.style.transform = 'scaleY(.12)')); tx.textContent = 'RX'; tx.classList.add('off'); });

      // A4 infil: red light, green light, boots on the ground (14.6 - 17.4 s)
      const inf = page('mb-infil', 14600, 0);
      const lamp = ctx.add('mb-lamp', null, inf); ctx.add('lt', 'RED LIGHT', lamp);
      ctx.add('mb-ik', br ? 'HALO INSERTION' : 'TACTICAL INFIL · ROTARY', inf);
      const alt = ctx.add('mb-alt', null, inf); ctx.add('k', 'ALT FT', alt); const altV = ctx.add('v', '', alt);
      const done = ctx.add('mb-done', br ? 'CANOPY OPEN' : 'BOOTS ON THE GROUND', inf); done.style.visibility = 'hidden';
      ctx.after(14600, () => { const from = br ? 25000 : 1200; const s0 = performance.now(); ctx.loop(() => { const k = Math.min(1, (performance.now() - s0) / 1800); altV.textContent = Math.round(from * (1 - (1 - Math.pow(1 - k, 2)))).toLocaleString('en-US'); return k < 1; }); });
      ctx.after(15200, () => { lamp.classList.add('go'); lamp.firstChild.textContent = 'GREEN LIGHT'; });
      ctx.after(16500, () => { done.style.visibility = ''; ctx.anim(done, [{ opacity: 0, letterSpacing: '.6em' }, { opacity: 1, letterSpacing: '.16em' }], 480); });

      // A3 approved stamp, then out
      const stamp = ctx.add('mb-stamp stamp', 'APPROVED', card); stamp.style.visibility = 'hidden';
      ctx.after(17200, () => { stamp.style.visibility = ''; ctx.anim(stamp, [{ opacity: 0, transform: 'rotate(-12deg) scale(2.2)' }, { opacity: 1, transform: 'rotate(-12deg) scale(.95)', offset: 0.75 }, { opacity: 1, transform: 'rotate(-12deg) scale(1)' }], 340, { easing: 'cubic-bezier(.5,0,.75,0)' }); pc.textContent = 'GOOD HUNTING, ' + LAB.PLAYER; pc.classList.add('ok'); });
      ctx.after(18600, () => ctx.out(card, 360, [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateX(-6%)' }]));
    },
  });
})();
