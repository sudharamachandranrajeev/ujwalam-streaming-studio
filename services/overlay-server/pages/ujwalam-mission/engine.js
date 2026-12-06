// SPDX-License-Identifier: GPL-3.0-or-later
// Ujwalam Mission engine (D495): the product port of the military lab engine (samples A1-F5, approved 2026-12-06).
// Plain script, no CDN, safe DOM only (createElement, textContent; never innerHTML). Loaded as a global (LAB).
//
// The lab drew each sample in its own card over a practice clip, with made-up numbers. Here every sample draws in a
// "stage": a box placed on the canvas from data/overlays/mission-theme.json (the game, the mission corner, the compass
// gap, the camera), and every number comes from the overlay server's mission state (/_ujwalam/mission.json): kills,
// deaths, results, the operation name, the roster. Decoration (terrain, grid references, a drifting compass) stays
// generated and says so in the flag text.
//
// Timing rules kept from the lab: an entrance never runs longer than 580 ms, an exit never longer than 380 ms, and a
// flash goes through a 3-per-second guard (the page draws no flash today).
'use strict';
(function () {
  const LAB = (window.LAB = { defs: {}, ctxs: [], data: null });
  const FLASH_MAX_PER_SEC = 3;

  // ---------- DOM helpers ----------
  function $(tag, cls, text, parent) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    if (parent) parent.appendChild(e);
    return e;
  }
  const NS = 'http://www.w3.org/2000/svg';
  function svg(tag, attrs, parent) {
    const e = document.createElementNS(NS, tag);
    for (const k in attrs || {}) e.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(e);
    return e;
  }
  const rnd = (a, b) => a + Math.random() * (b - a);
  const ri = (a, b) => Math.floor(rnd(a, b + 1));
  const pick = (arr) => arr[(Math.random() * arr.length) | 0];
  const pad = (n, w) => String(Math.floor(Math.abs(n))).padStart(w || 2, '0');
  LAB.u = { $, svg, rnd, ri, pick, pad };

  // ---------- words: from the mission state when there is one ----------
  const D = () => LAB.data || {};
  const MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
  const SPARE = ['VIPER', 'RAVEN', 'NOMAD', 'WRAITH', 'SABRE', 'ATLAS', 'HAVOC', 'ECHO', 'KESTREL', 'BISHOP', 'ROOK', 'TITAN', 'JACKAL', 'ORBIT'];
  LAB.gen = {
    op() { return 'OPERATION ' + LAB.gen.opShort(); },
    opShort() { return String(D().op || 'IRON VEIL'); },
    // a roster callsign when chat has enlisted, else a generic squad callsign (never a real name)
    callsign(n) { const r = D().roster || []; return r.length ? r[(Math.random() * r.length) | 0].callsign : pick(SPARE) + '-' + (n || ri(1, 4)); },
    dtg(d) { d = d || new Date(); return pad(d.getUTCDate()) + pad(d.getUTCHours()) + pad(d.getUTCMinutes()) + 'Z ' + MON[d.getUTCMonth()] + ' ' + pad(d.getUTCFullYear() % 100); },
    grid() { return pick(['38S', '42R', '35T', '17Q', '31U']) + ' ' + pick(['MB', 'LC', 'NK', 'PV', 'QE']) + ' ' + pad(ri(0, 9999), 4) + ' ' + pad(ri(0, 9999), 4); },
    latlon() { const la = rnd(-50, 60), lo = rnd(-120, 140); return Math.abs(la).toFixed(4) + '°' + (la < 0 ? 'S' : 'N') + '  ' + Math.abs(lo).toFixed(4) + '°' + (lo < 0 ? 'W' : 'E'); },
    clock(s, h) { s = Math.max(0, s); const hh = Math.floor(s / 3600), mm = Math.floor(s / 60) % 60, ss = Math.floor(s) % 60; return (h || hh ? pad(hh) + ':' : '') + pad(mm) + ':' + pad(ss); },
  };
  const MODES = { mp: 'MULTIPLAYER', br: 'BATTLE ROYALE' };
  Object.defineProperty(LAB, 'PLAYER', { get: () => String(D().player || 'OPERATOR') });
  Object.defineProperty(LAB, 'MODE', { get: () => MODES[(D().match || {}).mode] || MODES[(D().aar || {}).mode] || 'COMBAT OPS' });
  LAB.modeName = (m) => MODES[m] || 'COMBAT OPS';

  // ---------- SVG icon set (safe DOM; from the lab) ----------
  LAB.icon = {
    star(p, c) { const s = svg('svg', { viewBox: '0 0 48 48' }, p); svg('path', { d: 'M24 3l6.2 13.6 14.8 1.6-11 10 3.1 14.6L24 35.4 10.9 42.8 14 28.2 3 18.2l14.8-1.6z', fill: c || 'var(--amber)' }, s); return s; },
    chevron(p, c, n) { const s = svg('svg', { viewBox: '0 0 40 ' + (12 * (n || 3) + 8) }, p); for (let i = 0; i < (n || 3); i++) svg('path', { d: 'M4 ' + (6 + i * 12) + 'l16 8 16-8v5l-16 8-16-8z', fill: c || 'var(--amber)' }, s); return s; },
    heli(p, c) { const s = svg('svg', { viewBox: '0 0 96 40' }, p); svg('path', { d: 'M6 8h84v2H6zM46 10h4v6h-4zM28 18c4-3 14-4 26-3l10 3h20l6-4h3l-3 9-26 4-10 8H36l-6-6c-4-1-5-6-2-11zm8 2v6h10v-6z', fill: c || '#cfe8a8' }, s); return s; },
    skull(p, c) { const s = svg('svg', { viewBox: '0 0 48 48' }, p); svg('path', { d: 'M24 4C13 4 6 11 6 21c0 6 3 10 7 12v7h5v-4h3v4h6v-4h3v4h5v-7c4-2 7-6 7-12C42 11 35 4 24 4z', fill: c || '#e8e4dc' }, s); svg('circle', { cx: 17, cy: 21, r: 5, fill: '#0b0c10' }, s); svg('circle', { cx: 31, cy: 21, r: 5, fill: '#0b0c10' }, s); return s; },
    reticle(p, c) { const s = svg('svg', { viewBox: '0 0 48 48' }, p); svg('circle', { cx: 24, cy: 24, r: 15, fill: 'none', stroke: c, 'stroke-width': 2 }, s); for (const d of ['M24 2v12', 'M24 34v12', 'M2 24h12', 'M34 24h12']) svg('path', { d, stroke: c, 'stroke-width': 2 }, s); svg('circle', { cx: 24, cy: 24, r: 2, fill: c }, s); return s; },
    medal(p) {
      const s = svg('svg', { viewBox: '0 0 80 120' }, p);
      const id = 'm' + Math.random().toString(36).slice(2);
      const g = svg('linearGradient', { id, x1: 0, y1: 0, x2: 1, y2: 1 }, s);
      svg('stop', { offset: 0, 'stop-color': '#fff3c4' }, g); svg('stop', { offset: 0.45, 'stop-color': '#d9a441' }, g); svg('stop', { offset: 1, 'stop-color': '#7a5212' }, g);
      svg('path', { d: 'M18 0h44L52 46H28z', fill: '#1f3a5f' }, s);
      svg('path', { d: 'M30 0h6l4 46h-6zM44 0h6l-4 46h-6z', fill: '#b8202c' }, s);
      svg('path', { d: 'M24 0h3l6 46h-3zM53 0h3l-6 46h-3z', fill: '#e9e3cc' }, s);
      svg('circle', { cx: 40, cy: 80, r: 30, fill: 'url(#' + id + ')', stroke: '#5a3c0c', 'stroke-width': 2 }, s);
      svg('circle', { cx: 40, cy: 80, r: 23, fill: 'none', stroke: 'rgba(90,60,12,.6)', 'stroke-width': 1.5 }, s);
      svg('path', { d: 'M40 62l5 11 12 1-9 8 3 12-11-6-11 6 3-12-9-8 12-1z', fill: '#6b4510' }, s);
      return s;
    },
  };

  // ---------- shared UI pieces (from the lab) ----------
  LAB.ui = {
    corners(el) { for (const k of ['tl', 'tr', 'bl', 'br']) $('i', 'ck ' + k, null, el); return el; },
    kv(parent, label, value, cls) { const r = $('div', 'kv ' + (cls || ''), null, parent); $('span', 'k', label, r); const v = $('span', 'v', value, r); return v; },
    hazard(parent, cls) { return $('div', 'hazard ' + (cls || ''), null, parent); },
    // procedural terrain: contour rings + river + roads (generated decoration, seeded)
    terrain(parent, opt) {
      opt = opt || {};
      const W = 1000, H = 1000;
      const s = svg('svg', { viewBox: '0 0 ' + W + ' ' + H, preserveAspectRatio: 'xMidYMid slice', class: 'terrain' }, parent);
      const col = opt.color || 'rgba(160,220,200,';
      let r = opt.seed || 7; const R = () => { r = (r * 9301 + 49297) % 233280; return r / 233280; };
      for (let gx = 0; gx <= W; gx += 50) svg('path', { d: 'M' + gx + ' 0V' + H, stroke: col + '0.07)', 'stroke-width': gx % 250 ? 1 : 2 }, s);
      for (let gy = 0; gy <= H; gy += 50) svg('path', { d: 'M0 ' + gy + 'H' + W, stroke: col + '0.07)', 'stroke-width': gy % 250 ? 1 : 2 }, s);
      for (let h = 0; h < (opt.hills || 7); h++) {
        const cx = 80 + R() * 840, cy = 80 + R() * 840, base = 40 + R() * 110, rings = 4 + Math.floor(R() * 5);
        const ph = [R() * 6, R() * 6, R() * 6];
        for (let k = 0; k < rings; k++) {
          const rad = base * (1 - k / (rings + 0.6));
          let d = '';
          for (let i = 0; i <= 48; i++) {
            const a = (i / 48) * Math.PI * 2;
            const w = 1 + 0.18 * Math.sin(a * 2 + ph[0]) + 0.1 * Math.sin(a * 3 + ph[1] + k * 0.3) + 0.06 * Math.sin(a * 5 + ph[2]);
            d += (i ? 'L' : 'M') + (cx + Math.cos(a) * rad * w * 1.25).toFixed(1) + ' ' + (cy + Math.sin(a) * rad * w).toFixed(1);
          }
          svg('path', { d: d + 'Z', fill: opt.fill ? col + (0.03 + k * 0.025) + ')' : 'none', stroke: col + (0.18 + k * 0.06) + ')', 'stroke-width': k === 0 ? 1.6 : 1 }, s);
        }
      }
      const base = 300 + R() * 400, p1 = R() * 6, p2 = R() * 6, tilt = (R() - 0.5) * 0.4;
      let d = '';
      for (let x = -20; x <= W + 20; x += 20) { const y = base + tilt * x + 110 * Math.sin(x * 0.0045 + p1) + 35 * Math.sin(x * 0.013 + p2); d += (d ? 'L' : 'M') + x + ' ' + y.toFixed(1); }
      svg('path', { d, fill: 'none', stroke: opt.river || 'rgba(90,170,255,.35)', 'stroke-width': 9, 'stroke-linecap': 'round' }, s);
      for (let i = 0; i < 3; i++) svg('path', { d: 'M' + R() * W + ' -10 L' + R() * W + ' ' + R() * H + ' L' + R() * W + ' ' + (H + 10), fill: 'none', stroke: opt.road || 'rgba(255,210,140,.28)', 'stroke-width': 3, 'stroke-dasharray': '14 8' }, s);
      for (let i = 0; i < (opt.blocks || 26); i++) { const bx = R() * W, by = R() * H; svg('rect', { x: bx, y: by, width: 8 + R() * 22, height: 8 + R() * 18, fill: opt.block || 'rgba(230,240,220,.16)', transform: 'rotate(' + (R() * 40 - 20) + ' ' + bx + ' ' + by + ')' }, s); }
      return s;
    },
  };

  // ---------- registry ----------
  LAB.fx = (def) => { LAB.defs[def.id] = def; };

  // ---------- stages: a box on the canvas (fractions of the canvas) ----------
  // zone: 'game' | 'corner' | 'compass' | 'camera' | 'scene'. The stage is a size container: lab sizes (--u) scale to it.
  // Every sample on a stage gets its own two layers (LAB.ctx), so one sample's reset never clears another's.
  LAB.stage = function (zone, rect, parent) {
    const stage = $('div', 'stage zone-' + zone + (zone === 'scene' ? ' is-scene' : ''), null, parent || document.body);
    const game = $('div', 'game', null, stage);
    const st = { zone, stage, game };
    LAB.place(st, rect);
    return st;
  };
  LAB.place = function (st, rect) {
    if (!Array.isArray(rect) || rect.length !== 4) return;
    st.rect = rect;
    const s = st.stage.style;
    s.left = (rect[0] * 100).toFixed(3) + '%'; s.top = (rect[1] * 100).toFixed(3) + '%';
    s.width = (rect[2] * 100).toFixed(3) + '%'; s.height = (rect[3] * 100).toFixed(3) + '%';
  };

  // ---------- per-sample context (the lab API) ----------
  LAB.ctx = function (def, st) {
    const timers = new Set();
    const loops = new Set();
    const keepLoops = new Set();
    const flashTimes = [];
    let fade = null; // the running cut() fade
    const { stage, game } = st;
    const keep = $('div', 'fx keep fx-' + def.id.toLowerCase(), null, stage);
    const root = $('div', 'fx fx-' + def.id.toLowerCase(), null, stage);
    const ctx = {
      def, st, stage, game, root, keep, card: stage, video: null, state: {}, busyUntil: 0,
      el: (tag, cls, text, parent) => $(tag, cls, text, parent || root),
      add: (cls, text, parent) => $('div', cls, text, parent || root),
      svg,
      after(ms, fn) { const t = setTimeout(() => { timers.delete(t); fn(); }, ms); timers.add(t); return t; },
      // a repeating timer of the always-on part (init): it survives reset(), like loopKeep
      every(ms, fn) { return setInterval(fn, ms); },
      anim(el, kf, ms, opt) { return el.animate(kf, Object.assign({ duration: ms, easing: 'cubic-bezier(.16,.9,.24,1)', fill: 'both' }, opt || {})); },
      // entrance: never above 580 ms (rule: under 600). A delay runs on a timer so a late start never shows early.
      enter(el, kf, ms, opt) {
        const d = opt && opt.delay;
        if (!d) return ctx.anim(el, kf, Math.min(ms || 420, 580), opt);
        el.style.visibility = 'hidden';
        const o = Object.assign({}, opt); delete o.delay;
        ctx.after(d, () => { el.style.visibility = ''; ctx.anim(el, kf, Math.min(ms || 420, 580), o); });
        return null;
      },
      // exit: never above 380 ms (rule: under 400), then remove
      out(el, ms, kf) {
        if (!el || !el.isConnected) return null;
        const a = el.animate(kf || [{ opacity: 1 }, { opacity: 0 }], { duration: Math.min(ms || 300, 380), easing: 'cubic-bezier(.6,0,.9,.4)', fill: 'forwards' });
        a.onfinish = () => el.remove();
        return a;
      },
      type(el, text, cps, done) {
        let i = 0; el.textContent = ''; el.classList.add('typing');
        const step = () => { i++; el.textContent = text.slice(0, i); if (i < text.length) ctx.after(1000 / (cps || 40), step); else { el.classList.remove('typing'); if (done) done(); } };
        ctx.after(1000 / (cps || 40), step);
      },
      decode(el, text, ms, done) {
        const G = 'ABCDEFGHJKLMNPQRSTUVWXYZ0123456789#/-';
        const t0 = performance.now(); ms = ms || 700;
        ctx.loop(() => {
          const k = Math.min(1, (performance.now() - t0) / ms);
          const n = Math.floor(k * text.length);
          let s = text.slice(0, n);
          for (let i = n; i < text.length; i++) s += text[i] === ' ' ? ' ' : G[(Math.random() * G.length) | 0];
          el.textContent = s;
          if (k >= 1) { el.textContent = text; if (done) done(); return false; }
          return true;
        });
      },
      count(el, from, to, ms, fmt) {
        const t0 = performance.now();
        ctx.loop(() => { const k = Math.min(1, (performance.now() - t0) / ms); const e = 1 - Math.pow(1 - k, 3); el.textContent = (fmt || ((v) => String(Math.round(v))))(from + (to - from) * e); return k < 1; });
      },
      // flash guard: at most 3 flashes in any 1 s window (no sample uses it today)
      flash(rgb, peak, ms) {
        const now = performance.now();
        while (flashTimes.length && now - flashTimes[0] > 1000) flashTimes.shift();
        if (flashTimes.length >= FLASH_MAX_PER_SEC) return false;
        flashTimes.push(now);
        const f = $('div', 'flash', null, stage);
        f.style.background = 'rgb(' + (rgb || '255,255,255') + ')';
        const a = f.animate([{ opacity: 0 }, { opacity: peak || 0.2, offset: 0.25 }, { opacity: 0 }], { duration: ms || 260, easing: 'ease-out' });
        a.onfinish = () => f.remove();
        return true;
      },
      loop(fn) { loops.add(fn); return fn; },
      loopKeep(fn) { keepLoops.add(fn); return fn; },
      unloop(fn) { loops.delete(fn); },
      // cut short (the guards gave the region to a higher effect): stop its timers and loops, fade what shows out in
      // at most 380 ms (the exit rule), then clear it. A fire() during the fade cancels the fade.
      cut(ms) {
        for (const t of timers) { clearTimeout(t); clearInterval(t); }
        timers.clear(); loops.clear();
        ctx.busyUntil = 0;
        if (fade) { fade.cancel(); fade = null; }
        if (!root.firstChild) { ctx.reset(); return; }
        const a = root.animate([{ opacity: 1 }, { opacity: 0 }], { duration: Math.min(ms || 300, 380), easing: 'cubic-bezier(.6,0,.9,.4)', fill: 'forwards' });
        fade = a;
        a.onfinish = () => { if (fade !== a) return; fade = null; ctx.reset(); a.cancel(); }; // cancel: the root shows again
      },
      reset() {
        if (fade) { fade.cancel(); fade = null; }
        for (const t of timers) { clearTimeout(t); clearInterval(t); }
        timers.clear(); loops.clear();
        while (root.firstChild) root.firstChild.remove();
        game.style.transform = '';
        if (def.onReset) def.onReset(ctx);
      },
      busy() { return performance.now() < ctx.busyUntil; },
      tick(dt, now, calm) {
        if (!calm) for (const fn of Array.from(keepLoops)) { if (fn(dt, now) === false) keepLoops.delete(fn); }
        for (const fn of Array.from(loops)) { if (fn(dt, now) === false) loops.delete(fn); }
      },
      fire(kind) {
        ctx.reset();
        ctx.busyUntil = performance.now() + (def.dur || 6000);
        try { def.fire(ctx, kind || def.kind || 'run'); } catch (e) { console.error(def.id, e); }
      },
      // the always-on part: redraw from fresh data (defs with update())
      update() { if (def.update) { try { def.update(ctx, D()); } catch (e) { console.error(def.id, e); } } },
    };
    if (def.init) { try { def.init(ctx); } catch (e) { console.error(def.id, e); } }
    LAB.ctxs.push(ctx);
    return ctx;
  };

  // ---------- frame loop: the stream brake (level 2) pauses decorative always-on loops ----------
  let last = 0;
  function frame(now) {
    const dt = Math.min(0.05, (now - (last || now)) / 1000);
    last = now;
    const calm = (D().brake || 0) >= 2 || LAB.brake >= 2;
    for (const ctx of LAB.ctxs) ctx.tick(dt, now, calm);
    requestAnimationFrame(frame);
  }
  LAB.start = () => requestAnimationFrame(frame);

  // grain textures made once on the CPU (no files, no network)
  LAB.noise = function () {
    const c = document.createElement('canvas'); c.width = c.height = 160;
    const g = c.getContext('2d'); const im = g.createImageData(160, 160);
    for (let i = 0; i < im.data.length; i += 4) { const v = (Math.random() * 255) | 0; im.data[i] = im.data[i + 1] = im.data[i + 2] = v; im.data[i + 3] = 255; }
    g.putImageData(im, 0, 0);
    document.documentElement.style.setProperty('--noise', 'url(' + c.toDataURL() + ')');
    const m = document.createElement('canvas'); m.width = m.height = 200;
    const h = m.getContext('2d'); const mi = h.createImageData(200, 200);
    for (let i = 0; i < mi.data.length; i += 4) { const r = Math.random(); mi.data[i + 3] = r < 0.1 ? 40 : r < 0.18 ? 150 : 255; }
    h.putImageData(mi, 0, 0);
    document.documentElement.style.setProperty('--noise-mask', 'url(' + m.toDataURL() + ')');
  };

  // ---------- data and the overlay feed ----------
  LAB.params = function (search) {
    const q = new URLSearchParams(search || '');
    const c = String(q.get('canvas') || 'h').toLowerCase();
    const port = Number(q.get('sbPort'));
    return {
      canvas: c === 'v' || c === 'vertical' ? 'v' : 'h',
      id: String(q.get('id') || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 4),
      feed: q.get('streamerbot') === '1' && Number.isInteger(port) && port > 0 && port < 65536
        ? { host: '127.0.0.1', port, path: String(q.get('sbPath') || '/').replace(/[^A-Za-z0-9/_-]/g, '').slice(0, 40) || '/' } : null,
      fire: String(q.get('fire') || '').replace(/[^a-z0-9-]/g, '').slice(0, 32), // headless test hook: play one effect
      still: q.get('still') === '1',
    };
  };
  // GET /_ujwalam/mission.json; the page keeps the last good copy when a read fails.
  // fx: the effects page (index.html) says so, and the server fires mission effects only while one reads (D495 review)
  LAB.load = function (canvas, fx) {
    return fetch('/_ujwalam/mission.json?canvas=' + canvas + (fx ? '&fx=1' : ''), { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => { if (j && typeof j === 'object') LAB.data = j; return LAB.data; })
      .catch(() => LAB.data);
  };
  LAB.flags = function () {
    return fetch('/_ujwalam/flags.json', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  };
  // The bridge feed (effects scope): bus frames { rp: 'event', type, data }. Reconnects with a growing wait.
  LAB.connect = function (feed, onFrame) {
    if (!feed) return;
    let wait = 1000;
    const open = () => {
      let ws;
      try { ws = new WebSocket('ws://' + feed.host + ':' + feed.port + feed.path); } catch (e) { return setTimeout(open, wait); }
      ws.onopen = () => { wait = 1000; };
      ws.onmessage = (e) => {
        let m; try { m = JSON.parse(e.data); } catch (err) { return; }
        if (m && m.rp === 'event' && typeof m.type === 'string' && m.data && typeof m.data === 'object') onFrame(m.type, m.data);
      };
      ws.onclose = () => { wait = Math.min(15000, wait * 2); setTimeout(open, wait); };
    };
    open();
  };
})();
