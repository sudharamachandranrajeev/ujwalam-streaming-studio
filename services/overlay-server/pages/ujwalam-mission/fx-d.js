// SPDX-License-Identifier: GPL-3.0-or-later
// Mission scenes (D495, lab section D): full-canvas pages for the Mission scene options. D1 command centre (Starting
// soon), D2 uplink lost (Be right back), D3 drone feed debrief (Ending, tonight's real totals), D4 ops board (Lobby),
// D5 night ops (intermission), D6 radar room (Just chatting; contacts are the enlisted callsigns). D3 and D5 sit over
// the game layer of their scene and tint it (a browser layer cannot recolour the layer below; the lab used a filter).
// Each scene plays its beat on its own every 20-40 s (a new intel line, a pinned card, a new contact).
'use strict';
(function () {
  const { rnd, ri, pick } = LAB.u;
  const { corners, kv, hazard, terrain } = LAB.ui;
  const G = LAB.gen;
  const D = () => LAB.data || {};

  function topBar(ctx, parent, left) {
    const b = ctx.el('div', 'd-top', null, parent);
    ctx.el('span', 'd-cls', 'UNCLASSIFIED // FOR STREAM', b);
    const l = ctx.el('span', 'd-l', left, b);
    const clk = ctx.el('span', 'd-clk', '', b);
    const upd = () => { clk.textContent = G.dtg() + '  ·  ' + new Date().toISOString().slice(11, 19) + 'Z'; };
    upd(); ctx.every(1000, upd);
    return l;
  }
  const session = () => D().session || { ops: 0, won: 0, kills: 0, bestStreak: 0 };

  // D1 command centre (Starting soon)
  LAB.fx({
    id: 'D1', dur: 5000, beat: [20000, 35000],
    init(ctx) {
      const w = ctx.el('div', 'd1 dscene', null, ctx.keep);
      ctx.state.title = topBar(ctx, w, 'THEATRE COMMAND · ' + G.op());
      const main = ctx.el('div', 'd1-main', null, w);
      const map = ctx.el('div', 'd1-map panel', null, main); corners(map);
      terrain(map, { seed: 4242, hills: 11, color: 'rgba(255,190,90,', river: 'rgba(120,200,255,.28)', road: 'rgba(255,200,120,.22)', block: 'rgba(255,220,170,.12)' });
      ctx.el('div', 'd1-sweep', null, map);
      const ov = ctx.svg('svg', { viewBox: '0 0 1000 1000', preserveAspectRatio: 'xMidYMid slice', class: 'd1-ov' }, map);
      const pts = [[220, 300], [700, 240], [520, 620], [820, 760], [300, 780], [610, 420]];
      const tags = ['OBJ A', 'LZ B', 'HQ', 'OP D', 'OBJ E', 'LZ F'];
      pts.forEach((p, i) => {
        ctx.svg('circle', { cx: p[0], cy: p[1], r: 9, class: i === 2 ? 'ct hq' : 'ct' }, ov);
        ctx.svg('circle', { cx: p[0], cy: p[1], r: 22, class: 'ctp', style: 'animation-delay:' + (i * 0.37).toFixed(2) + 's' }, ov);
        ctx.svg('text', { x: p[0] + 18, y: p[1] - 14, class: 'ctl' }, ov).textContent = tags[i];
      });
      ctx.state.arcs = ctx.svg('g', {}, ov); ctx.state.pts = pts;
      ctx.el('div', 'd1-maplbl', 'AO OVERVIEW · ' + G.grid(), map);
      const side = ctx.el('div', 'd1-side', null, main);
      const cam = ctx.el('div', 'd1-cam panel', null, side); corners(cam); ctx.el('span', 'd-camlbl', 'COMMANDER FEED · CAM 01', cam); ctx.el('i', 'rec', null, cam);
      const chk = ctx.el('div', 'd1-chk panel', null, side); corners(chk);
      ctx.el('div', 'd-h', 'READINESS', chk);
      ctx.state.chk = ['COMMS', 'UPLINK', 'ENCODER', 'SQUAD', 'LOADOUT'].map((n) => { const r = ctx.el('div', 'd1-ci', null, chk); ctx.el('i', null, null, r); ctx.el('span', null, n, r); const s = ctx.el('b', null, 'PENDING', r); return [r, s]; });
      const intel = ctx.el('div', 'd1-intel panel', null, side); corners(intel);
      ctx.el('div', 'd-h', 'INTEL FEED', intel);
      ctx.state.feed = ctx.el('div', 'd1-feed', null, intel);
      const bot = ctx.el('div', 'd1-bot', null, w);
      hazard(bot, 'thick');
      const cd = ctx.el('div', 'd1-cd', null, bot); ctx.el('span', 'k', 'OPERATION BEGINS IN', cd); const cv = ctx.el('span', 'v', '05:00', cd);
      const tk = ctx.el('div', 'd1-tick', null, bot); const tki = ctx.el('div', 'in', null, tk);
      for (const s of ['STREAM STARTING SOON', 'GRAB A DRINK, SOLDIER', 'TYPE !ENLIST TO JOIN THE SQUAD', 'VOTE THE NEXT OPERATION WITH !OP', 'COMMS CHECK IN CHAT']) ctx.el('span', null, s, tki);
      const end = Date.now() + 300000;
      ctx.every(500, () => { cv.textContent = G.clock((end - Date.now()) / 1000); });
      ctx.state.ci = 0;
      ctx.state.chk.forEach(([r, s], i) => ctx.after(1200 + i * 900, () => { r.classList.add('ok'); s.textContent = 'GREEN'; }));
    },
    update(ctx) { ctx.state.title.textContent = 'THEATRE COMMAND · ' + G.op(); },
    fire(ctx) {
      const lines = ['SAT PASS CONFIRMED OVER AO', 'HOSTILE ACTIVITY NEAR OBJ B', 'SQUAD ' + G.callsign() + ' CHECKED IN', 'WEATHER: CLEAR, WIND 5 KT', 'UAV ON STATION · 40 MIN', 'SUPPLY DROP ROUTED TO LZ C', 'NEXT: OPERATION ' + G.opShort()];
      const f = ctx.state.feed;
      const l = ctx.el('div', 'd1-fl', null, f);
      ctx.el('b', null, new Date().toISOString().slice(11, 16) + 'Z', l);
      const t = ctx.el('span', null, '', l);
      ctx.type(t, lines[ctx.state.ci++ % lines.length], 50);
      ctx.anim(l, [{ opacity: 0, transform: 'translateX(-6%)' }, { opacity: 1, transform: 'none' }], 300, { fill: 'none' });
      while (f.children.length > 5) f.firstChild.remove();
      const p = ctx.state.pts, a = p[ri(0, p.length - 1)], b = p[2];
      const mx = (a[0] + b[0]) / 2, my = Math.min(a[1], b[1]) - 160;
      const arc = ctx.svg('path', { d: 'M' + a[0] + ' ' + a[1] + ' Q' + mx + ' ' + my + ' ' + b[0] + ' ' + b[1], class: 'arc' }, ctx.state.arcs);
      arc.style.strokeDasharray = 900; arc.animate([{ strokeDashoffset: 900 }, { strokeDashoffset: 0 }], { duration: 1400, easing: 'ease-out', fill: 'forwards' });
      while (ctx.state.arcs.children.length > 3) ctx.state.arcs.firstChild.remove();
    },
  });

  // D2 uplink lost (Be right back)
  LAB.fx({
    id: 'D2', dur: 5000, beat: [30000, 45000],
    init(ctx) {
      const w = ctx.el('div', 'd2 dscene', null, ctx.keep);
      const img = ctx.el('div', 'd2-img', null, w); terrain(img, { seed: 777, hills: 12, color: 'rgba(190,220,210,', fill: true, river: 'rgba(170,200,220,.3)' });
      ctx.el('div', 'd2-grade', null, w); ctx.el('div', 'scan heavy', null, w);
      const sl = ctx.el('div', 'd2-slice', null, w);
      topBar(ctx, w, 'SAT LINK · ' + LAB.PLAYER + ' ACTUAL');
      const c = ctx.el('div', 'd2-c', null, w);
      ctx.state.big = ctx.el('div', 'd2-big', 'SIGNAL LOST', c);
      ctx.state.sub = ctx.el('div', 'd2-sub', 'RE-ESTABLISHING UPLINK', c);
      const pb = ctx.el('div', 'd2-pb', null, c); ctx.state.pf = ctx.el('div', 'f', null, pb);
      const row = ctx.el('div', 'd2-row', null, c);
      const bars = ctx.el('div', 'd2-bars', null, row); ctx.state.bars = [1, 2, 3, 4, 5].map(() => ctx.el('i', null, null, bars));
      ctx.state.freq = ctx.el('span', 'd2-freq', '', row);
      ctx.el('div', 'd2-brb', 'OPERATOR IS AWAY · STAND BY', w);
      const st = ctx.state; st.p = 0.05; st.last = 0;
      ctx.loopKeep((dt, now) => {
        if (now - st.last > 280) {
          st.last = now;
          if (!st.restored) {
            st.freq.textContent = 'FREQ ' + rnd(225, 400).toFixed(3) + ' MHZ · HOP ' + ri(10, 99);
            const lvl = ri(0, 3); st.bars.forEach((b, i) => b.classList.toggle('on', i < lvl));
            st.p = Math.min(0.94, st.p + rnd(0, 0.025)); st.pf.style.transform = 'scaleX(' + st.p.toFixed(3) + ')';
            if (Math.random() < 0.18) { const y = rnd(10, 80); sl.style.top = y + '%'; sl.style.height = rnd(2, 8) + '%'; sl.style.transform = 'translateX(' + rnd(-3, 3).toFixed(1) + '%)'; sl.style.opacity = 1; } else sl.style.opacity = 0;
          }
        }
        return true;
      });
    },
    // the beat: a short lock attempt (the scene stays a be-right-back page)
    fire(ctx) {
      const st = ctx.state; st.restored = true;
      st.bars.forEach((b) => b.classList.add('on'));
      st.freq.textContent = 'LINK LOCKED · ENCRYPTED';
      st.sub.textContent = 'HANDSHAKE · STAND BY';
      ctx.after(3000, () => { st.restored = false; st.sub.textContent = 'RE-ESTABLISHING UPLINK'; });
    },
  });

  // D3 drone feed debrief (Ending): tonight's totals from the mission state
  LAB.fx({
    id: 'D3', dur: 6000, beat: [25000, 40000], overGame: 'thermal',
    init(ctx) {
      const w = ctx.el('div', 'd3 dscene', null, ctx.keep);
      ctx.el('div', 'd3-wash thermal', null, w);
      ctx.el('div', 'd3-vig', null, w);
      const hud = ctx.el('div', 'd3-hud', null, w);
      ctx.el('div', 'd3-cross', null, hud);
      const box = ctx.el('div', 'd3-box', null, hud); corners(box); ctx.el('span', null, 'TRK 01', box);
      const tl = ctx.el('div', 'd3-tl', null, hud);
      ctx.el('div', null, 'MQ-9 · WHT HOT · NFOV', tl);
      const alt = ctx.el('div', null, '', tl), az = ctx.el('div', null, '', tl);
      const br = ctx.el('div', 'd3-br', '', hud);
      const col = ctx.el('div', 'd3-col panel', null, w); corners(col);
      ctx.el('div', 'd-h', 'DEBRIEF · TONIGHT', col);
      ctx.state.v = { air: kv(col, 'TIME ON AIR', '00:00:00'), ops: kv(col, 'OPERATIONS', '0'), won: kv(col, 'WON', '0'), kills: kv(col, 'CONFIRMED KILLS', '0'), best: kv(col, 'BEST STREAK', '0') };
      ctx.state.rtb = ctx.el('div', 'd3-rtb', 'OPERATION COMPLETE · RTB', w);
      ctx.el('div', 'd3-thx', 'THANKS FOR DEPLOYING WITH US', w);
      const st = { t: 0 };
      ctx.loopKeep((dt) => {
        st.t += dt;
        box.style.transform = 'translate(' + (Math.sin(st.t * 0.9) * 8).toFixed(1) + '%,' + (Math.cos(st.t * 0.7) * 6).toFixed(1) + '%)';
        if (((st.t * 4) | 0) !== st.k) { st.k = (st.t * 4) | 0; alt.textContent = 'ALT ' + (18200 + Math.round(Math.sin(st.t) * 40)) + ' FT'; az.textContent = 'AZ ' + (212 + Math.sin(st.t * 0.12) * 2.2).toFixed(1) + '°  EL -' + (38 + Math.cos(st.t * 0.2)).toFixed(1) + '°'; br.textContent = G.latlon(); }
        return true;
      });
      ctx.every(1000, () => { const s = Number(D().startedAtMs); ctx.state.v.air.textContent = G.clock(s ? (Date.now() - s) / 1000 : 0, true); });
    },
    update(ctx) {
      const s = session(), v = ctx.state.v;
      v.ops.textContent = String(s.ops || 0); v.won.textContent = String(s.won || 0); v.kills.textContent = String(s.kills || 0); v.best.textContent = String(s.bestStreak || 0);
    },
    fire(ctx) { ctx.anim(ctx.state.rtb, [{ opacity: 0, letterSpacing: '.8em' }, { opacity: 1, letterSpacing: '.28em' }], 560, { fill: 'none' }); },
  });

  // D4 ops board (Lobby): tonight's record and the last intel tip from chat
  LAB.fx({
    id: 'D4', dur: 4000, beat: [20000, 35000],
    init(ctx) {
      const w = ctx.el('div', 'd4 dscene', null, ctx.keep);
      const board = ctx.el('div', 'd4-board', null, w);
      ctx.state.board = board;
      const card = (cls, x, y, r) => { const c = ctx.el('div', 'd4-card ' + cls, null, board); c.style.left = x + '%'; c.style.top = y + '%'; c.style.setProperty('--r', r + 'deg'); ctx.el('i', 'pin', null, c); return c; };
      const m1 = card('map', 6, 10, -3); terrain(m1, { seed: 99, hills: 6, color: 'rgba(40,40,30,', fill: true, river: 'rgba(40,90,140,.5)', road: 'rgba(120,60,20,.5)', block: 'rgba(30,30,20,.35)' }); ctx.el('span', 'cap', 'AO NORTH', m1);
      const cam = card('cam', 36, 8, 2); ctx.state.cap = ctx.el('span', 'cap', 'FIELD PHOTO · ' + LAB.PLAYER, cam);
      const tg = card('tgt', 70, 12, 4); LAB.icon.skull(ctx.el('div', 'sil', null, tg), '#2a2622'); ctx.el('span', 'cap', 'HVT · UNKNOWN', tg); ctx.el('span', 'xx', 'WANTED', tg);
      const n1 = card('note', 8, 58, 3); ctx.el('b', null, 'TONIGHT', n1); ctx.state.n1a = ctx.el('span', null, 'OPS 0 · WON 0', n1); ctx.state.n1b = ctx.el('span', null, 'BEST STREAK 0', n1);
      const n2 = card('note y', 30, 62, -4); ctx.el('b', null, 'ORDERS', n2); ctx.el('span', null, 'Type !enlist', n2); ctx.el('span', null, 'Vote the next op', n2);
      const doc = card('doc', 56, 56, -2); ctx.state.doc = ctx.el('b', null, G.op(), doc); for (let i = 0; i < 5; i++) { const l = ctx.el('div', 'ln', null, doc); l.style.width = (50 + ((i * 37) % 45)) + '%'; if (i === 2) l.classList.add('red'); }
      const s = ctx.svg('svg', { viewBox: '0 0 100 100', preserveAspectRatio: 'none', class: 'd4-str' }, board);
      ctx.state.str = s;
      const pinsAt = [[15, 11], [45, 9], [79, 13], [17, 59], [39, 63], [65, 57]];
      ctx.state.pinsAt = pinsAt;
      [[0, 1], [1, 2], [0, 3], [1, 5], [2, 5], [4, 5]].forEach(([a, b], i) => { const p = ctx.svg('line', { x1: pinsAt[a][0], y1: pinsAt[a][1], x2: pinsAt[b][0], y2: pinsAt[b][1], class: 'st' }, s); p.style.animationDelay = (i * 0.25) + 's'; });
      ctx.el('div', 'd4-light', null, w);
      ctx.el('div', 'd4-title', 'OPERATIONS BOARD', w);
      const st = { t: 0 };
      ctx.loopKeep((dt) => { st.t += dt; board.style.transform = 'scale(1.04) translate(' + (Math.sin(st.t * 0.15) * 1.1).toFixed(2) + '%,' + (Math.cos(st.t * 0.11) * 0.8).toFixed(2) + '%)'; return true; });
    },
    update(ctx) {
      const s = session();
      ctx.state.n1a.textContent = 'OPS ' + (s.ops || 0) + ' · WON ' + (s.won || 0);
      ctx.state.n1b.textContent = 'BEST STREAK ' + (s.bestStreak || 0);
      ctx.state.doc.textContent = G.op();
      ctx.state.cap.textContent = 'FIELD PHOTO · ' + LAB.PLAYER;
    },
    fire(ctx) {
      const it = D().intel;
      const b = ctx.state.board;
      const x = rnd(74, 84), y = rnd(52, 62);
      const c = ctx.el('div', 'd4-card intel', null, b); c.style.left = x + '%'; c.style.top = y + '%'; c.style.setProperty('--r', rnd(-6, 6).toFixed(1) + 'deg');
      ctx.el('i', 'pin', null, c); ctx.el('b', null, 'NEW INTEL', c); ctx.el('span', null, it ? String(it.tip).slice(0, 80) : pick(['Enemy rotates late', 'Sniper on the ridge', 'Squad wiped at LZ']), c);
      ctx.anim(c, [{ opacity: 0, transform: 'rotate(var(--r)) translateY(-30%) scale(1.3)' }, { opacity: 1, transform: 'rotate(var(--r)) translateY(0) scale(1)' }], 420, { fill: 'none' });
      const p0 = ctx.state.pinsAt[ri(0, 5)];
      const l = ctx.svg('line', { x1: p0[0], y1: p0[1], x2: x + 4, y2: y + 1, class: 'st new' }, ctx.state.str);
      ctx.after(3600, () => { ctx.out(c, 300); l.remove(); });
    },
  });

  // D5 night ops intermission: a phosphor wash over the scene's game layer
  LAB.fx({
    id: 'D5', dur: 5000, beat: [25000, 40000], overGame: 'nvg',
    init(ctx) {
      const w = ctx.el('div', 'd5 dscene', null, ctx.keep);
      ctx.state.wash = ctx.el('div', 'd5-wash', null, w);
      ctx.el('div', 'd5-noise', null, w); ctx.el('div', 'scan', null, w); ctx.el('div', 'd5-tubes', null, w);
      const r = ctx.el('div', 'd5-read', null, w);
      ctx.el('div', 'd5-big', 'STAND BY', r);
      ctx.el('div', 'd5-sub', 'NIGHT OPS · BACK SHORTLY', r);
      const g = ctx.el('div', 'd5-gain', null, w); ctx.el('span', null, 'GAIN', g); ctx.el('b', null, 'AUTO', g);
    },
    fire(ctx) {
      ctx.stage.classList.add('white');
      ctx.after(3600, () => ctx.stage.classList.remove('white'));
    },
  });

  // D6 radar room: every enlisted callsign is a contact; a new enlist paints a fresh blip
  LAB.fx({
    id: 'D6', dur: 2600, beat: [8000, 16000],
    init(ctx) {
      const w = ctx.el('div', 'd6 dscene', null, ctx.keep);
      topBar(ctx, w, 'AIR PICTURE · CHAT SECTOR');
      const cv = ctx.el('canvas', 'd6-cv', null, w);
      const side = ctx.el('div', 'd6-side panel', null, w); corners(side);
      ctx.el('div', 'd-h', 'CONTACTS', side);
      ctx.state.cnt = ctx.el('div', 'd6-n', '0', side);
      ctx.state.log = ctx.el('div', 'd6-log', null, side);
      const g = cv.getContext('2d');
      const st = ctx.state; st.blips = []; st.a = 0; st.seen = new Set();
      ctx.loopKeep((dt) => {
        const W = (cv.width = cv.clientWidth), H = (cv.height = cv.clientHeight);
        const cx = W / 2, cy = H / 2 + H * 0.03, R = Math.min(W, H) * 0.42;
        st.a = (st.a + dt * 1.2) % (Math.PI * 2);
        g.clearRect(0, 0, W, H);
        g.strokeStyle = 'rgba(140,255,170,.16)'; g.lineWidth = 1;
        for (let k = 1; k <= 4; k++) { g.beginPath(); g.arc(cx, cy, (R * k) / 4, 0, Math.PI * 2); g.stroke(); }
        for (let k = 0; k < 12; k++) { const a = (k / 12) * Math.PI * 2; g.beginPath(); g.moveTo(cx, cy); g.lineTo(cx + Math.cos(a) * R, cy + Math.sin(a) * R); g.stroke(); }
        g.fillStyle = 'rgba(140,255,170,.5)'; g.font = Math.round(R * 0.05) + 'px "Chakra Petch", monospace'; g.textAlign = 'center';
        ['000', '090', '180', '270'].forEach((t, i) => { const a = (i / 4) * Math.PI * 2 - Math.PI / 2; g.fillText(t, cx + Math.cos(a) * (R + R * 0.07), cy + Math.sin(a) * (R + R * 0.07) + R * 0.02); });
        const grd = g.createConicGradient ? g.createConicGradient(st.a - 0.9, cx, cy) : null;
        if (grd) { grd.addColorStop(0, 'rgba(120,255,160,0)'); grd.addColorStop(0.14, 'rgba(120,255,160,.22)'); grd.addColorStop(0.145, 'rgba(120,255,160,0)'); g.fillStyle = grd; g.beginPath(); g.arc(cx, cy, R, 0, Math.PI * 2); g.fill(); }
        g.strokeStyle = 'rgba(170,255,190,.8)'; g.lineWidth = 2; g.beginPath(); g.moveTo(cx, cy); g.lineTo(cx + Math.cos(st.a) * R, cy + Math.sin(st.a) * R); g.stroke();
        for (const b of st.blips) {
          const da = (st.a - b.th + Math.PI * 4) % (Math.PI * 2);
          if (da < 0.06) b.lit = 1;
          b.lit = Math.max(0, b.lit - dt / 3);
          if (b.lit <= 0) continue;
          const x = cx + Math.cos(b.th) * b.r * R, y = cy + Math.sin(b.th) * b.r * R;
          g.fillStyle = 'rgba(' + (b.fresh ? '255,200,90,' : '160,255,180,') + b.lit.toFixed(2) + ')';
          g.beginPath(); g.arc(x, y, R * 0.014, 0, Math.PI * 2); g.fill();
          g.font = Math.round(R * 0.038) + 'px "Chakra Petch", monospace'; g.textAlign = 'left';
          g.fillText(b.id, x + R * 0.025, y - R * 0.02);
        }
        st.cnt.textContent = String(st.blips.length);
        return true;
      });
    },
    // contacts come from the roster: a callsign not seen before paints a fresh blip and a log line
    update(ctx, d) {
      const st = ctx.state;
      for (const x of Array.isArray(d.roster) ? d.roster : []) {
        if (st.seen.has(x.callsign)) continue;
        st.seen.add(x.callsign);
        const b = { r: rnd(0.2, 0.9), th: st.a + 0.4, lit: 0, id: String(x.callsign).slice(0, 20), fresh: true };
        st.blips.push(b); if (st.blips.length > 40) st.blips.shift();
        const l = ctx.el('div', 'd6-li', null, st.log);
        ctx.el('b', null, 'NEW', l); ctx.el('span', null, b.id + ' · IFF FRIENDLY', l);
        ctx.anim(l, [{ opacity: 0, transform: 'translateX(-8%)' }, { opacity: 1, transform: 'none' }], 300, { fill: 'none' });
        while (st.log.children.length > 6) st.log.firstChild.remove();
        setTimeout(() => { b.fresh = false; }, 2400);
      }
    },
    // the beat: an unknown contact crosses the edge when the roster is quiet
    fire(ctx) {
      const st = ctx.state;
      if (st.blips.length >= 12) return;
      st.blips.push({ r: rnd(0.6, 0.95), th: st.a + 0.4, lit: 0, id: 'UNKNOWN-' + ri(10, 99), fresh: false });
    },
  });
})();
