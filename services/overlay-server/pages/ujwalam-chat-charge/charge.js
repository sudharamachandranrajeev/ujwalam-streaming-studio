// SPDX-License-Identifier: GPL-3.0-or-later
// Chat Charge (D517 L3b): the repo port of the legacy chat charge page, same behaviour. Every viewer chat message throws
// one short electric discharge round the edge of the canvas, red or blue, then the page goes idle. No chat text is ever
// drawn. Self-contained: it makes its canvas at once, draws with its own code and opens its own socket (the overlay
// server's effects feed, sbPath=/effects/charge, so every chat-fired play passes the effect guards).
// Looks (Settings > Chat effect looks): read from /_ujwalam/looks.json?page=charge at most once per play (an answer is
// kept for 2 s) and used from the next play; the page address and the shipped values stay the default when the server
// cannot be reached. Every value is clamped here as well: strength and thickness only go calmer than shipped, the rest
// never shortens below the shipped rest, and the play length is fixed (the effect guard books that length).
// Plain script, no CDN, no innerHTML, colours from the theme tokens. Tests load it in a vm context (UjwCharge).
(function (root) {
  'use strict';

  var SHIPPED = { cooldown: 900, duration: 620, opacity: 0.7, color: 'auto', variants: 'edge,corner,crackle,surge', band: 0, width: 2.5, skipCommands: false, ignoreUsers: '' };
  // [min, max]: the top of strength and thickness is the shipped value (calmer only); the rest only gets longer
  var LIMITS = { opacity: [0, 0.7], width: [0.5, 2.5], cooldown: [900, 60000], duration: [50, 620], band: [0, 600] };
  var VARIANTS = ['edge', 'corner', 'crackle', 'surge'];
  var COLORS = ['auto', 'red', 'blue'];
  var LOOK_MAX_AGE = 2000;

  function clampNum(v, lim, d) { var n = parseFloat(v); if (!isFinite(n)) return d; return Math.min(lim[1], Math.max(lim[0], n)); }
  function boolOf(v, d) { if (v === null || v === undefined) return d; v = String(v); return v !== '0' && v !== 'false'; }

  /** The options of one play from a getter (k -> text or null): the page address, with the looks answer on top. */
  function optionsFrom(get) {
    var o = {};
    o.cooldown = clampNum(get('cooldown'), LIMITS.cooldown, SHIPPED.cooldown);
    // a saved ?duration= is honoured up to the shipped length (shorter is fine); longer is clamped, because the effect
    // guard books the screen region for the shipped length (data/effects/guards.json durationMs)
    o.duration = clampNum(get('duration'), LIMITS.duration, SHIPPED.duration);
    o.opacity = clampNum(get('opacity'), LIMITS.opacity, SHIPPED.opacity);
    o.width = clampNum(get('width'), LIMITS.width, SHIPPED.width);
    o.band = clampNum(get('band'), LIMITS.band, SHIPPED.band);
    var c = get('color');
    o.color = COLORS.indexOf(c) !== -1 ? c : SHIPPED.color;
    var pool = String(get('variants') === null || get('variants') === undefined ? SHIPPED.variants : get('variants')).split(',')
      .map(function (s) { return s.trim(); }).filter(Boolean)
      // as the legacy page: a name it does not know draws as crackle (its last branch); an empty list is crackle only
      .map(function (s) { return VARIANTS.indexOf(s) !== -1 ? s : 'crackle'; });
    o.variants = pool.length ? pool : ['crackle'];
    o.skipCommands = boolOf(get('skipCommands'), SHIPPED.skipCommands);
    var ig = get('ignoreUsers');
    o.ignoreUsers = String(ig === null || ig === undefined ? '' : ig).toLowerCase().split(',').map(function (s) { return s.trim(); }).filter(Boolean).slice(0, 50);
    return o;
  }
  /** The address keys whose number was outside its limit (clamped). The page logs them once per load. */
  function clampedKeys(params) {
    var out = [];
    Object.keys(LIMITS).forEach(function (k) {
      var raw = params.get(k);
      if (raw === null || raw === undefined) return;
      var parts = k === 'bolts' || k === 'drips' ? String(raw).split('-') : [raw]; // count ranges: lo-hi
      parts.forEach(function (s) {
        var n = parseFloat(s);
        if (isFinite(n) && (n < LIMITS[k][0] || n > LIMITS[k][1]) && out.indexOf(k) === -1) out.push(k);
      });
    });
    return out;
  }
  /** The strip the arcs stay in, px: 220 H, 260 V as shipped. A wider band is held to the effect guard's edge region,
   *  which the server sends from data/effects/guards.json (regions.edge.bandPx) in the looks answer (limits.band). */
  function bandFor(o, look, vertical) {
    var b = look && look.limits && look.limits.band, v = b && b[vertical ? 'v' : 'h'];
    var max = typeof v === 'number' && isFinite(v) && v > 0 && v <= 600 ? v : (vertical ? 260 : 220);
    return o.band > 0 ? Math.min(o.band, max) : (vertical ? 260 : 220);
  }
  /** address (URLSearchParams) + look ({ options } | null) -> options. A look value replaces the address value. */
  function resolveOptions(params, look) {
    var lo = look && look.options && typeof look.options === 'object' ? look.options : {};
    return optionsFrom(function (k) {
      if (Object.prototype.hasOwnProperty.call(lo, k) && typeof lo[k] === 'string' && lo[k].length <= 200) return lo[k];
      return params.get(k);
    });
  }

  /** The looks answer for one page: refresh() at most once per play, an answer kept for LOOK_MAX_AGE ms. */
  function createLookClient(page, fetchFn, now) {
    var look = null, at = -Infinity, busy = false;
    function take(j) {
      if (j && typeof j === 'object' && j.page === page && j.options && typeof j.options === 'object' && !Array.isArray(j.options)) look = j;
    }
    return {
      current: function () { return look; },
      refresh: function () {
        var t = now();
        if (busy || t - at < LOOK_MAX_AGE || typeof fetchFn !== 'function') return null;
        busy = true; at = t;
        var p;
        try { p = Promise.resolve(fetchFn('/_ujwalam/looks.json?page=' + page, { cache: 'no-store' })); } catch (e) { busy = false; return null; }
        return p.then(function (r) { return r && r.ok ? r.json() : null; }).then(take, function () { /* unreachable: keep what we had */ })
          .then(function () { busy = false; }, function () { busy = false; });
      }
    };
  }

  function start(win) {
    var doc = win.document;
    var Q = new win.URLSearchParams(win.location.search);
    function num(k, d) { var v = parseFloat(Q.get(k)); return isFinite(v) ? v : d; }
    function str(k, d) { var v = Q.get(k); return v === null ? d : v; }
    function bool(k, d) { return boolOf(Q.get(k), d); }
    var perf = win.performance;
    function now() { return perf && perf.now ? perf.now() : Date.now(); }
    var looks = createLookClient('charge', win.fetch ? win.fetch.bind(win) : null, now);
    var O = resolveOptions(Q, null);
    var clamped = clampedKeys(Q);
    if (clamped.length && win.console && win.console.info) win.console.info('chat-charge: address values held to their limits: ' + clamped.join(', '));
    var DEBUG = bool('debug', false);

    var cv = doc.getElementById('cv');
    var dbgEl = doc.getElementById('dbg');
    var ctx = cv.getContext('2d');
    var S = { sock: 'off', msgs: 0, fired: 0, dropped: 0, last: '', tokens: 'tokens', look: 'default', w: 0, h: 0 };

    function paintDebug() {
      if (!DEBUG) return;
      dbgEl.style.display = 'block';
      dbgEl.textContent = 'chat-charge\n' +
        'canvas   ' + S.w + 'x' + S.h + '  ' + (S.h > S.w ? 'vertical' : 'horizontal') + '\n' +
        'colours  ' + S.tokens + '\n' + 'look     ' + S.look + '\n' + 'socket   ' + S.sock + '\n' +
        'messages ' + S.msgs + '\n' + 'fired    ' + S.fired + '   dropped ' + S.dropped + '\n' + 'last     ' + S.last;
    }

    // colours: the theme tokens; the fallbacks only when tokens.css did not load (debug says so)
    var PAL = { red: '#e8382c', blue: '#3fd8e8', core: '#f2ece2' };
    function readTokens() {
      try {
        var cs = win.getComputedStyle(doc.documentElement);
        var r = cs.getPropertyValue('--threat').trim(), b = cs.getPropertyValue('--hud-cyan').trim(), c = cs.getPropertyValue('--ink').trim();
        if (r && b && c) { PAL = { red: r, blue: b, core: c }; S.tokens = 'tokens'; return; }
      } catch (e) { /* fall through */ }
      S.tokens = 'fallback';
    }
    function pickColour() {
      var name = O.color === 'red' || O.color === 'blue' ? O.color : (Math.random() < 0.5 ? 'red' : 'blue');
      return { name: name, arc: PAL[name] };
    }

    // sizing: from the window, or fixed to the real canvas with ?canvas= and stretched by CSS
    var DPR = 1;
    var CANVAS = str('canvas', '');
    function resize() {
      var w = win.innerWidth || doc.documentElement.clientWidth || 1920;
      var h = win.innerHeight || doc.documentElement.clientHeight || 1080;
      DPR = win.devicePixelRatio || 1;
      if (CANVAS === 'vertical' || CANVAS === 'horizontal' || CANVAS === 'v' || CANVAS === 'h') {
        var vert = CANVAS === 'vertical' || CANVAS === 'v';
        w = vert ? 1080 : 1920; h = vert ? 1920 : 1080; DPR = 1;
      }
      cv.width = Math.round(w * DPR); cv.height = Math.round(h * DPR);
      ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
      S.w = w; S.h = h;
      try { doc.documentElement.classList.toggle('rp-vertical', h > w); } catch (e) { /* no class support */ }
      paintDebug();
    }
    win.addEventListener('resize', resize);
    function W() { return S.w; }
    function H() { return S.h; }
    function vertical() { return S.h > S.w; }
    function scale() { return Math.max(S.w, S.h) / 1920 || 1; }
    // the strip the arcs stay in: 220 px H, 260 px V as shipped; a wider ?band= is held to the effect guard's edge region,
    // which the server sends from data/effects/guards.json (regions.edge.bandPx) in the looks answer (limits.band)
    function band() { return bandFor(O, looks.current(), vertical()); }

    function rand(a, b) { return a + Math.random() * (b - a); }
    function choice(list) { return list[Math.floor(Math.random() * list.length)]; }
    // midpoint displacement: a straight run broken into a jagged one, each pass half as wide
    function path(x1, y1, x2, y2, jag, steps) {
      var dx = x2 - x1, dy = y2 - y1, len = Math.sqrt(dx * dx + dy * dy) || 1;
      var nx = -dy / len, ny = dx / len, amp = len * jag, pts = [[x1, y1], [x2, y2]];
      for (var s = 0; s < steps; s++) {
        var next = [];
        for (var i = 0; i < pts.length - 1; i++) {
          var a = pts[i], b = pts[i + 1], d = (Math.random() - 0.5) * amp;
          next.push(a, [(a[0] + b[0]) / 2 + nx * d, (a[1] + b[1]) / 2 + ny * d]);
        }
        next.push(pts[pts.length - 1]);
        pts = next; amp *= 0.55;
      }
      return pts;
    }
    function forks(pts, count, length) {
      var out = [];
      for (var k = 0; k < count; k++) {
        var i = 1 + Math.floor(Math.random() * (pts.length - 2));
        var a = pts[i], b = pts[i + 1] || pts[i - 1];
        var ang = Math.atan2(b[1] - a[1], b[0] - a[0]) + (Math.random() < 0.5 ? 1 : -1) * (0.4 + Math.random() * 0.7);
        var len = length * (0.5 + Math.random() * 0.7);
        out.push(path(a[0], a[1], a[0] + Math.cos(ang) * len, a[1] + Math.sin(ang) * len, 0.22, 3));
      }
      return out;
    }
    // each variant -> { runs, reveal, alpha }, sized relative to the canvas
    function shape(variant) {
      var w = W(), h = H(), k = scale(), edge = band() * k, inset = rand(28 * k, edge);
      if (variant === 'edge') {
        var x = Math.random() < 0.5 ? inset : w - inset;
        var run = path(x + rand(-12, 12) * k, -30, x + rand(-12, 12) * k, h + 30, 0.05, 6);
        return { runs: [run].concat(forks(run, 3, 90 * k)), reveal: 'grow', alpha: 1 };
      }
      if (variant === 'corner') {
        var cx = Math.random() < 0.5 ? inset : w - inset, cy = Math.random() < 0.5 ? inset : h - inset;
        var toward = Math.atan2(h / 2 - cy, w / 2 - cx), runs = [];
        for (var i = 0; i < 3; i++) {
          var a = toward + rand(-0.6, 0.6), len = rand(180, 380) * k;
          runs.push(path(cx, cy, cx + Math.cos(a) * len, cy + Math.sin(a) * len, 0.14, 5));
        }
        return { runs: runs, reveal: 'grow', alpha: 1 };
      }
      if (variant === 'surge') {
        var y = Math.random() < 0.5 ? inset : h - inset;
        return { runs: [path(-30, y + rand(-10, 10) * k, w + 30, y + rand(-10, 10) * k, 0.03, 6)], reveal: 'sweep', alpha: 0.75 };
      }
      // crackle: two or three small arcs clustered in the edge strip
      var side = choice(['top', 'bottom', 'left', 'right']);
      var ax = side === 'left' ? inset : side === 'right' ? w - inset : rand(edge, w - edge);
      var ay = side === 'top' ? inset : side === 'bottom' ? h - inset : rand(edge, h - edge);
      var small = [], count = 2 + Math.round(Math.random());
      for (var n = 0; n < count; n++) {
        var ang = rand(0, Math.PI * 2), l = rand(90, 200) * k;
        small.push(path(ax + rand(-30, 30) * k, ay + rand(-30, 30) * k, ax + Math.cos(ang) * l, ay + Math.sin(ang) * l, 0.2, 4));
      }
      return { runs: small, reveal: 'all', alpha: 0.9 };
    }
    function stroke(pts, colour, alpha, width) {
      if (alpha <= 0 || !pts || pts.length < 2) return;
      ctx.save();
      ctx.lineCap = 'round'; ctx.lineJoin = 'round';
      ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]);
      for (var i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
      ctx.shadowColor = colour; ctx.shadowBlur = width * 7; ctx.strokeStyle = colour;
      ctx.globalAlpha = alpha * 0.8; ctx.lineWidth = width * 2.8; ctx.stroke();
      ctx.globalAlpha = alpha; ctx.lineWidth = width; ctx.shadowBlur = width * 3.5; ctx.strokeStyle = PAL.core; ctx.stroke();
      ctx.restore();
    }
    // fast rise then decay: a discharge, not a fade in and out
    function envelope(t) { return t < 0.12 ? t / 0.12 : Math.pow(1 - (t - 0.12) / 0.88, 1.6); }
    function flicker() { return 0.72 + Math.random() * 0.28; }
    function slice(pts, from, to) {
      var a = Math.max(0, Math.floor(pts.length * from)), b = Math.min(pts.length, Math.ceil(pts.length * to));
      return b - a < 2 ? null : pts.slice(a, b);
    }

    var busy = false, lastEnd = -Infinity;
    function fire() {
      var t0 = now();
      if (busy || t0 - lastEnd < O.cooldown) { S.dropped++; paintDebug(); return; }
      // this play uses the look already here; a fresh one (at most one read per play) applies from the next play
      O = resolveOptions(Q, looks.current());
      S.look = looks.current() ? 'looks' : 'default';
      looks.refresh();
      busy = true; S.fired++;
      resize(); // re-read the size every time: the host can change it
      var variant = choice(O.variants), hue = pickColour(), k = scale(), s = shape(variant);
      var dur = O.duration, peak = O.opacity, width = O.width, nextJag = 0;
      S.last = variant + ' ' + hue.name;
      paintDebug();
      // requestAnimationFrame stops while the layer is not drawn: the timer puts the page back to idle either way
      var done = false;
      function finish() {
        if (done) return;
        done = true; clearTimeout(guard);
        ctx.clearRect(0, 0, W(), H());
        lastEnd = now(); busy = false;
      }
      var guard = setTimeout(finish, dur + 500);
      (function frame(ts) {
        if (done) return;
        var t = (ts - t0) / dur;
        ctx.clearRect(0, 0, W(), H());
        if (t >= 1) { finish(); return; }
        if (ts >= nextJag) { s = shape(variant); nextJag = ts + 70; }
        var alpha = peak * s.alpha * envelope(t) * flicker();
        for (var i = 0; i < s.runs.length; i++) {
          var pts = s.runs[i];
          if (s.reveal === 'grow') pts = slice(pts, 0, Math.min(1, t / 0.45));
          else if (s.reveal === 'sweep') { var head = Math.min(1, t / 0.55); pts = slice(pts, Math.max(0, head - 0.35), head); }
          stroke(pts, hue.arc, i === 0 ? alpha : alpha * 0.7, width * k);
        }
        win.requestAnimationFrame(frame);
      })(t0);
    }

    function onChat(user, message) {
      S.msgs++;
      var msg = message == null ? '' : String(message).trim();
      paintDebug();
      if (!msg) return;
      if (O.skipCommands && msg.charAt(0) === '!') return;
      if (O.ignoreUsers.indexOf(String(user || '').toLowerCase()) !== -1) return;
      fire();
    }
    // Streamer.bot shaped events (the overlay server's feed): newest payload shape first, older ones still read
    function textOf(d) {
      if (typeof d.message === 'string') return d.message;
      if (d.message && typeof d.message === 'object') {
        if (d.message.message != null) return d.message.message;
        if (d.message.text != null) return d.message.text;
      }
      return d.text != null ? d.text : '';
    }
    function userOf(d) {
      var u = d.user || {}, m = d.message && typeof d.message === 'object' ? d.message : {};
      return u.name || u.displayName || u.login || m.displayName || m.username || '';
    }
    function connect() {
      if (!bool('sb', true)) { S.sock = 'off'; paintDebug(); return; }
      var url = 'ws://' + str('sbHost', '127.0.0.1') + ':' + num('sbPort', 8093) + str('sbPath', '/');
      var retry = 2000, ws;
      function later() { setTimeout(open, retry); retry = Math.min(retry * 1.6, 15000); }
      function open() {
        S.sock = 'connecting'; paintDebug();
        try { ws = new win.WebSocket(url); } catch (e) { S.sock = 'error'; paintDebug(); return later(); }
        ws.onopen = function () {
          retry = 2000; S.sock = 'open'; paintDebug();
          ws.send(JSON.stringify({ request: 'Subscribe', id: 'rp-charge', events: { Twitch: ['ChatMessage'], YouTube: ['Message'], Kick: ['ChatMessage'] } }));
        };
        ws.onmessage = function (e) {
          var m;
          try { m = JSON.parse(e.data); } catch (err) { return; }
          if (!m || typeof m !== 'object') return;
          if (m.id === 'rp-charge') { S.sock = m.status === 'ok' ? 'subscribed' : 'refused'; paintDebug(); return; }
          if (m.request === 'Hello' && m.authentication) { S.sock = 'needs auth'; paintDebug(); try { ws.close(); } catch (err) { /* closing */ } return; }
          if (!m.event) return;
          var src = m.event.source, type = m.event.type, d = m.data || {};
          if ((src === 'Twitch' && type === 'ChatMessage') || (src === 'YouTube' && type === 'Message') || (src === 'Kick' && type === 'ChatMessage')) onChat(userOf(d), textOf(d));
        };
        ws.onerror = function () { /* onclose retries */ };
        ws.onclose = function () { S.sock = 'closed'; paintDebug(); later(); };
      }
      open();
    }

    readTokens();
    resize();
    looks.refresh(); // the first look before the first play
    connect();
    // the kit's event bus (test bench, control page), when the kit is there
    try {
      if (win.RP && typeof win.RP.on === 'function') {
        win.RP.on('chat', function (d) { onChat(d && d.user, d && d.message); });
        win.RP.on('effect', function (d) { if (String((d && d.name) || '').toLowerCase() === 'charge') fire(); });
      }
    } catch (e) { /* the socket above is the real path */ }
    if (bool('hello', false)) setTimeout(fire, 250);
    if (bool('test', false)) setInterval(fire, Math.max(1200, O.cooldown + O.duration + 200));
    win.RPCharge = { fire: fire, state: S };
  }

  root.UjwCharge = { clampedKeys: clampedKeys, bandFor: bandFor, SHIPPED: SHIPPED, LIMITS: LIMITS, VARIANTS: VARIANTS, LOOK_MAX_AGE: LOOK_MAX_AGE, optionsFrom: optionsFrom, resolveOptions: resolveOptions, createLookClient: createLookClient, start: start };
  if (root.document && root.document.getElementById && root.document.getElementById('cv')) start(root);
})(this);
