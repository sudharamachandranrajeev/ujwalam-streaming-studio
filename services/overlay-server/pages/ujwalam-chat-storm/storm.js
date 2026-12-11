// SPDX-License-Identifier: GPL-3.0-or-later
// Chat Storm (D517 L3b): the repo port of the legacy chat storm page, same behaviour. Every viewer chat message plays one
// of eight effects across the whole canvas: red lightning, blue lightning, vampire bloodlust, werewolf claw, ghost
// possession, kaiju roar (a generic monster: no film character, logo or likeness), zombie horde or sparkling party, then
// the page goes idle. No chat text is ever drawn. Self-contained: its own canvas, drawing and socket (the overlay server's
// effects feed, sbPath=/effects/storm, so every chat-fired play passes the effect guards).
// Looks (Settings > Chat effect looks): read from /_ujwalam/looks.json?page=storm at most once per play (an answer is kept
// for 2 s) and used from the next play; the page address and the shipped values stay the default when the server cannot
// be reached. Every value is clamped here as well: flash, strength, dark edge and bolt thickness only go calmer than
// shipped, the rest never shortens below the shipped rest, the strike length is fixed (the effect guard books it) and the
// longer effects only play slower, never faster. Plain script, no CDN, no innerHTML, colours from the theme tokens.
// Tests load it in a vm context (UjwStorm).
(function (root) {
  'use strict';

  var ALL_KINDS = ['red', 'blue', 'bloodlust', 'claw', 'ghost', 'roar', 'horde', 'party'];
  var SHIPPED = { cooldown: 250, duration: 750, opacity: 0.95, flash: 0.22, rim: 0.35, width: 6, bolts: [1, 3], color: 'auto',
    blood: 1.6, drips: [8, 14], claw: 1.3, claws: 4, ghost: 1.8, face: true, roar: 2, shake: true, horde: 2, zombies: 0, party: 2, confetti: 200,
    skipCommands: false };
  // [min, max]: the top of every brightness, strength or count is the shipped value (calmer only)
  var LIMITS = { opacity: [0, 0.95], flash: [0, 0.22], rim: [0, 0.35], width: [1, 6], cooldown: [250, 60000], duration: [50, 750],
    blood: [1.6, 3], claw: [1.3, 3], ghost: [1.8, 3], roar: [2, 3], horde: [2, 3], party: [2, 3],
    bolts: [1, 3], drips: [1, 14], claws: [1, 5], zombies: [0, 45], confetti: [0, 200], freeze: [-1, 1] };
  var LOOK_MAX_AGE = 2000;

  function clampNum(v, lim, d) { var n = parseFloat(v); if (!isFinite(n)) return d; return Math.min(lim[1], Math.max(lim[0], n)); }
  function clampInt(v, lim, d) { var n = clampNum(v, lim, d); return Math.round(n); }
  function boolOf(v, d) { if (v === null || v === undefined) return d; v = String(v); return v !== '0' && v !== 'false'; }
  function rangeOf(v, lim, d) {
    if (v === null || v === undefined) return d.slice();
    var r = String(v).split('-').map(Number).filter(isFinite);
    if (!r.length) return d.slice();
    if (r.length === 1) r.push(r[0]);
    var a = Math.round(Math.min(lim[1], Math.max(lim[0], r[0]))), b = Math.round(Math.min(lim[1], Math.max(lim[0], r[1])));
    return [Math.min(a, b), Math.max(a, b)];
  }

  /** The options of one play from a getter (k -> text or null): the page address, with the looks answer on top. */
  function optionsFrom(get) {
    var o = {};
    o.cooldown = clampNum(get('cooldown'), LIMITS.cooldown, SHIPPED.cooldown);
    // a saved ?duration= is honoured up to the shipped length (shorter is fine); longer is clamped, because the effect
    // guard books the screen region for the shipped length (data/effects/guards.json durationMs)
    o.duration = clampNum(get('duration'), LIMITS.duration, SHIPPED.duration);
    ['opacity', 'flash', 'rim', 'width', 'blood', 'claw', 'ghost', 'roar', 'horde', 'party'].forEach(function (k) { o[k] = clampNum(get(k), LIMITS[k], SHIPPED[k]); });
    o.freeze = clampNum(get('freeze'), LIMITS.freeze, -1);
    o.bolts = rangeOf(get('bolts'), LIMITS.bolts, SHIPPED.bolts);
    o.drips = rangeOf(get('drips'), LIMITS.drips, SHIPPED.drips);
    o.claws = Math.max(1, clampInt(get('claws'), LIMITS.claws, SHIPPED.claws));
    o.zombies = Math.max(0, clampInt(get('zombies'), LIMITS.zombies, SHIPPED.zombies));
    o.confetti = Math.max(0, clampInt(get('confetti'), LIMITS.confetti, SHIPPED.confetti));
    o.face = boolOf(get('face'), SHIPPED.face);
    o.shake = boolOf(get('shake'), SHIPPED.shake);
    o.skipCommands = boolOf(get('skipCommands'), SHIPPED.skipCommands);
    var c = get('color');
    c = c === null || c === undefined ? SHIPPED.color : String(c);
    var kinds = (c === 'auto' ? ALL_KINDS.join(',') : c).split(',').map(function (x) { return x.trim(); })
      .filter(function (x) { return ALL_KINDS.indexOf(x) !== -1; });
    o.kinds = kinds.length ? kinds : ALL_KINDS.slice();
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
    var looks = createLookClient('storm', win.fetch ? win.fetch.bind(win) : null, now);
    var O = resolveOptions(Q, null);
    var clamped = clampedKeys(Q);
    if (clamped.length && win.console && win.console.info) win.console.info('chat-storm: address values held to their limits: ' + clamped.join(', '));
    var DEBUG = bool('debug', false);
    var CANVAS = str('canvas', '');

    var cv = doc.getElementById('cv');
    var dbgEl = doc.getElementById('dbg');
    var ctx = cv.getContext('2d');
    var S = { sock: 'off', msgs: 0, fired: 0, dropped: 0, last: '', tokens: 'tokens', look: 'default', w: 0, h: 0 };

    function paintDebug() {
      if (!DEBUG) return;
      dbgEl.style.display = 'block';
      dbgEl.textContent = 'chat-storm\n' +
        'canvas   ' + S.w + 'x' + S.h + '  ' + (S.h > S.w ? 'vertical' : 'horizontal') + '\n' +
        'colours  ' + S.tokens + '\n' + 'look     ' + S.look + '\n' + 'socket   ' + S.sock + '\n' +
        'messages ' + S.msgs + '\n' + 'fired    ' + S.fired + '   dropped ' + S.dropped + '\n' + 'last     ' + S.last;
    }

    // ---------- colours: the theme tokens; the fallbacks only when tokens.css did not load (debug says so) ----------
    // The fallback hex values are the same values as the tokens in brand/tokens.css (checked 2026-12-11, L3b review):
    // --ember #d54c30, --flare #f6937d, --ink #e9dada, --threat #a74837, --stage #130406, --hud-cyan #83a1dc, --steel #414f5f,
    // --ember-deep #923e2e, --soot #220f11, --dust-deep #7b6a6b, --plate-bone-deep #867676, --bus-yellow #e87400, --goal-fill #f2664a.
    var PALS = {
      red: { bolt: '#d54c30', glow: '#f6937d', core: '#e9dada', flash: '#a74837', rim: '#130406' },
      blue: { bolt: '#83a1dc', glow: '#83a1dc', core: '#e9dada', flash: '#414f5f', rim: '#130406' },
      bloodlust: { blood: '#923e2e', wet: '#a74837', shine: '#f6937d', rim: '#130406' },
      claw: { gash: '#130406', edge: '#d54c30', hot: '#f6937d', flash: '#a74837' },
      ghost: { cold: '#83a1dc', mist: '#e9dada', dark: '#130406', eye: '#a74837' },
      roar: { bolt: '#83a1dc', glow: '#83a1dc', core: '#e9dada', flash: '#414f5f', rim: '#130406', plate: '#130406' },
      horde: { body: '#220f11', edge: '#7b6a6b', skin: '#867676', eye: '#a74837', fog: '#130406' },
      party: { colors: ['#f6937d', '#83a1dc', '#e87400', '#d54c30', '#f2664a', '#e9dada'] }
    };
    var PAL = PALS.red;
    function readTokens() {
      try {
        var cs = win.getComputedStyle(doc.documentElement);
        var t = function (n) { return cs.getPropertyValue(n).trim(); };
        var red = { bolt: t('--ember'), glow: t('--flare'), core: t('--ink'), flash: t('--threat'), rim: t('--stage') };
        var blue = { bolt: t('--hud-cyan'), glow: t('--hud-cyan'), core: t('--ink'), flash: t('--steel'), rim: t('--stage') };
        var blood = { blood: t('--ember-deep'), wet: t('--threat'), shine: t('--flare'), rim: t('--stage') };
        var ok = function (p) { return p.bolt && p.glow && p.core && p.flash && p.rim; };
        var claw = { gash: t('--stage'), edge: t('--ember'), hot: t('--flare'), flash: t('--threat') };
        var roar = { bolt: t('--hud-cyan'), glow: t('--hud-cyan'), core: t('--ink'), flash: t('--steel'), rim: t('--stage'), plate: t('--stage') };
        var horde = { body: t('--soot'), edge: t('--dust-deep'), skin: t('--plate-bone-deep'), eye: t('--threat'), fog: t('--stage') };
        var party = { colors: [t('--flare'), t('--hud-cyan'), t('--bus-yellow'), t('--ember'), t('--goal-fill'), t('--ink')] };
        var ghost = { cold: t('--hud-cyan'), mist: t('--ink'), dark: t('--stage'), eye: t('--threat') };
        if (ok(red) && ok(blue) && blood.blood && blood.wet && blood.shine && blood.rim && claw.gash && claw.edge && claw.hot && claw.flash &&
            ghost.cold && ghost.mist && ghost.dark && ghost.eye && ok(roar) && roar.plate && horde.body && horde.edge && horde.skin && horde.eye && horde.fog &&
            party.colors.every(Boolean)) {
          PALS = { red: red, blue: blue, bloodlust: blood, claw: claw, ghost: ghost, roar: roar, horde: horde, party: party };
          S.tokens = 'tokens'; return;
        }
      } catch (e) { /* fall through */ }
      S.tokens = 'fallback';
    }
    function pickKind() { var name = O.kinds[Math.floor(Math.random() * O.kinds.length)]; PAL = PALS[name]; return name; }

    // ---------- sizing: from the window, or fixed to the real canvas with ?canvas= and stretched by CSS ----------
    var DPR = 1;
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
    function scale() { return Math.max(S.w, S.h) / 1920 || 1; }

    // ---------- bolt geometry ----------
    function rand(a, b) { return a + Math.random() * (b - a); }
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
    // forks branch off downward, so the strike reads as falling, not spreading
    function forks(pts, count, length) {
      var out = [];
      for (var k = 0; k < count; k++) {
        var i = 2 + Math.floor(Math.random() * (pts.length - 4));
        var a = pts[i];
        var ang = Math.PI / 2 + (Math.random() < 0.5 ? 1 : -1) * rand(0.35, 1.0);
        var len = length * rand(0.4, 1);
        var f = path(a[0], a[1], a[0] + Math.cos(ang) * len, a[1] + Math.sin(ang) * len, 0.25, 4);
        f.at = i / pts.length; // where on the trunk it starts, for the reveal
        out.push(f);
      }
      return out;
    }
    // one strike: bolts from above the top edge down most of the canvas, one per lane across its width
    function strike() {
      var w = S.w, h = S.h, k = scale();
      var n = Math.max(1, Math.round(rand(O.bolts[0], O.bolts[1] + 0.49)));
      var bolts = [];
      for (var b = 0; b < n; b++) {
        var lane = (b + rand(0.15, 0.85)) / n;
        var x1 = w * lane;
        var x2 = Math.min(w * 0.94, Math.max(w * 0.06, x1 + rand(-0.22, 0.22) * w));
        var y2 = h * rand(0.55, 0.98);
        var trunk = path(x1, -40, x2, y2, 0.16, 7);
        bolts.push({ trunk: trunk, forks: forks(trunk, 2 + Math.floor(Math.random() * 3), rand(160, 360) * k), delay: b === 0 ? 0 : rand(0.04, 0.22) });
      }
      return bolts;
    }
    function stroke(pts, alpha, width) {
      if (alpha <= 0 || !pts || pts.length < 2) return;
      ctx.save();
      ctx.lineCap = 'round'; ctx.lineJoin = 'round';
      ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]);
      for (var i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
      ctx.shadowColor = PAL.bolt; ctx.shadowBlur = width * 16; ctx.strokeStyle = PAL.bolt; ctx.globalAlpha = alpha * 0.35; ctx.lineWidth = width * 7; ctx.stroke();
      ctx.shadowColor = PAL.bolt; ctx.shadowBlur = width * 9; ctx.strokeStyle = PAL.bolt; ctx.globalAlpha = alpha * 0.85; ctx.lineWidth = width * 3.2; ctx.stroke();
      ctx.shadowBlur = width * 4; ctx.strokeStyle = PAL.glow; ctx.globalAlpha = alpha * 0.9; ctx.lineWidth = width * 1.6; ctx.stroke();
      ctx.shadowBlur = width * 2; ctx.strokeStyle = PAL.core; ctx.globalAlpha = alpha; ctx.lineWidth = width * 0.7; ctx.stroke();
      ctx.restore();
    }
    function head(pts, upto) { var n = Math.min(pts.length, Math.ceil(pts.length * upto)); return n < 2 ? null : pts.slice(0, n); }
    // strike, then two after-flickers, then decay
    function envelope(t) {
      if (t < 0.08) return t / 0.08;
      if (t < 0.16) return 1 - (t - 0.08) / 0.08 * 0.65;
      if (t < 0.22) return 0.35 + (t - 0.16) / 0.06 * 0.65;
      if (t < 0.3) return 1 - (t - 0.22) / 0.08 * 0.5;
      if (t < 0.36) return 0.5 + (t - 0.3) / 0.06 * 0.3;
      return 0.8 * Math.pow(1 - (t - 0.36) / 0.64, 1.8);
    }
    function flicker() { return 0.8 + Math.random() * 0.2; }
    function paintFlash(a) {
      if (O.flash > 0 && a > 0) {
        ctx.save(); ctx.globalAlpha = O.flash * a; ctx.fillStyle = PAL.flash; ctx.fillRect(0, 0, S.w, S.h); ctx.restore();
      }
      if (O.rim > 0 && a > 0) {
        var r = Math.max(S.w, S.h);
        var g = ctx.createRadialGradient(S.w / 2, S.h / 2, r * 0.32, S.w / 2, S.h / 2, r * 0.75);
        g.addColorStop(0, 'rgba(0,0,0,0)'); g.addColorStop(1, PAL.rim);
        ctx.save(); ctx.globalAlpha = O.rim * a; ctx.fillStyle = g; ctx.fillRect(0, 0, S.w, S.h); ctx.restore();
      }
    }

    // ---------- bloodlust: two heartbeats, thump-thump, then a slow fade ----------
    function heartbeat(t) {
      function beat(c, w) { var d = Math.abs(t - c) / w; return d >= 1 ? 0 : Math.pow(1 - d, 2); }
      var b = Math.max(beat(0.1, 0.1), beat(0.3, 0.12) * 0.85);
      return t < 0.3 ? b : Math.max(b, 0.55 * Math.pow(1 - (t - 0.3) / 0.7, 1.4));
    }
    function bloodScene() {
      var w = S.w, h = S.h, k = scale();
      var n = Math.max(1, Math.round(rand(O.drips[0], O.drips[1] + 0.49)));
      var drips = [];
      for (var i = 0; i < n; i++) {
        drips.push({ x: w * (i + rand(0.15, 0.85)) / n, r: rand(10, 22) * k, wob: rand(-0.35, 0.35),
          len: h * (Math.random() < 0.25 ? rand(0.35, 0.6) : rand(0.08, 0.28)), delay: rand(0, 0.25), speed: rand(0.8, 1.25) });
      }
      // veins creep in from the four edges toward the middle
      var veins = [], m = Math.min(w, h);
      for (var v = 0; v < 10; v++) {
        var side = v % 4;
        var sx = side === 0 ? rand(0, w) : side === 1 ? w : side === 2 ? rand(0, w) : 0;
        var sy = side === 0 ? 0 : side === 1 ? rand(0, h) : side === 2 ? h : rand(0, h);
        var ang = Math.atan2(h / 2 - sy, w / 2 - sx) + rand(-0.5, 0.5);
        var len = m * rand(0.14, 0.3);
        var trunk = path(sx, sy, sx + Math.cos(ang) * len, sy + Math.sin(ang) * len, 0.3, 5);
        veins.push({ trunk: trunk, forks: forks(trunk, 2, len * 0.45) });
      }
      return { drips: drips, veins: veins };
    }
    function drawBlood(sc, t) {
      var w = S.w, h = S.h, k = scale(), PEAK = O.opacity;
      var beat = heartbeat(t), fade = t < 0.75 ? 1 : 1 - (t - 0.75) / 0.25;
      var r = Math.max(w, h);
      var g = ctx.createRadialGradient(w / 2, h / 2, r * 0.28, w / 2, h / 2, r * 0.72);
      g.addColorStop(0, 'rgba(0,0,0,0)'); g.addColorStop(0.6, PAL.wet); g.addColorStop(1, PAL.rim);
      ctx.save(); ctx.globalAlpha = Math.min(1, (O.rim + 0.3) * beat); ctx.fillStyle = g; ctx.fillRect(0, 0, w, h); ctx.restore();
      if (O.flash > 0) { ctx.save(); ctx.globalAlpha = O.flash * 0.6 * beat; ctx.fillStyle = PAL.blood; ctx.fillRect(0, 0, w, h); ctx.restore(); }
      // veins grow in over the first third and swell with each beat
      var grow = Math.min(1, t / 0.35);
      ctx.save();
      ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.shadowColor = PAL.wet;
      for (var v = 0; v < sc.veins.length; v++) {
        var vein = sc.veins[v];
        var lines = [head(vein.trunk, grow)].concat(vein.forks.filter(function (f) { return grow >= f.at; }));
        for (var l = 0; l < lines.length; l++) {
          var pts = lines[l];
          if (!pts || pts.length < 2) continue;
          ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]);
          for (var i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
          ctx.globalAlpha = PEAK * fade * (0.55 + 0.45 * beat);
          ctx.shadowBlur = 10 * k * (0.5 + beat);
          ctx.strokeStyle = PAL.blood;
          ctx.lineWidth = (l === 0 ? 4 : 2) * k * (1 + 0.4 * beat);
          ctx.stroke();
        }
      }
      ctx.restore();
      // drips run down fast, then slow; a round bead at the end, a thin highlight down one side
      ctx.save();
      for (var d = 0; d < sc.drips.length; d++) {
        var dr = sc.drips[d];
        var p = Math.max(0, Math.min(1, (t - dr.delay) / 0.55 * dr.speed));
        if (p <= 0) continue;
        var y = dr.len * (1 - Math.pow(1 - p, 3)), x = dr.x, rw = dr.r;
        var bead = rw * (0.75 + 0.4 * p), neck = rw * 0.5, lean = dr.wob * rw;
        ctx.globalAlpha = PEAK * fade; ctx.shadowColor = PAL.rim; ctx.shadowBlur = 6 * k; ctx.fillStyle = PAL.blood;
        ctx.beginPath();
        ctx.moveTo(x - rw * 1.6, -4); ctx.lineTo(x + rw * 1.6, -4);
        ctx.bezierCurveTo(x + rw * 0.7, y * 0.15, x + neck + lean, y * 0.55, x + lean + bead * 0.8, y - bead * 0.6);
        ctx.arc(x + lean, y, bead, -Math.PI * 0.2, Math.PI * 1.2);
        ctx.bezierCurveTo(x - neck + lean, y * 0.55, x - rw * 0.7, y * 0.15, x - rw * 1.6, -4);
        ctx.fill();
        ctx.shadowBlur = 0; ctx.fillStyle = PAL.wet; ctx.globalAlpha = PEAK * fade * 0.7;
        ctx.beginPath(); ctx.arc(x + lean, y, bead * 0.6, 0, Math.PI * 2); ctx.fill();
        ctx.strokeStyle = PAL.shine; ctx.globalAlpha = PEAK * fade * 0.45; ctx.lineWidth = Math.max(1, rw * 0.18);
        ctx.beginPath(); ctx.moveTo(x - rw * 0.4, 0);
        ctx.quadraticCurveTo(x - neck * 0.4 + lean, y * 0.6, x + lean - bead * 0.45, y - bead * 0.2);
        ctx.stroke();
      }
      ctx.restore();
      // blood pooled along the top edge, so the drips have somewhere to come from
      ctx.save();
      ctx.globalAlpha = PEAK * fade * Math.min(1, t / 0.1);
      var band = ctx.createLinearGradient(0, 0, 0, 34 * k);
      band.addColorStop(0, PAL.blood); band.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = band; ctx.fillRect(0, 0, w, 34 * k);
      ctx.restore();
    }

    // ---------- claw slash: parallel curved tears on a random diagonal, raked one after another ----------
    function qpt(cl, u) { var a = cl.a, b = cl.b, c = cl.c, v = 1 - u; return [v * v * a[0] + 2 * v * u * c[0] + u * u * b[0], v * v * a[1] + 2 * v * u * c[1] + u * u * b[1]]; }
    function clawScene() {
      var w = S.w, h = S.h, k = scale(), m = Math.min(w, h), CLAWS = O.claws;
      var down = Math.random() < 0.5;
      var ang = (down ? 1 : -1) * rand(0.45, 0.8) + (Math.random() < 0.5 ? 0 : Math.PI);
      var len = Math.sqrt(w * w + h * h) * rand(0.55, 0.75);
      var cx = w * rand(0.38, 0.62), cy = h * rand(0.38, 0.62);
      var dx = Math.cos(ang), dy = Math.sin(ang), nx = -dy, ny = dx;
      var gap = m * rand(0.06, 0.085);
      var bend = len * rand(0.06, 0.12) * (Math.random() < 0.5 ? 1 : -1);
      var claws = [];
      for (var i = 0; i < CLAWS; i++) {
        var off = (i - (CLAWS - 1) / 2) * gap;
        var outer = Math.abs(i - (CLAWS - 1) / 2) / Math.max(1, (CLAWS - 1) / 2);
        var l = len * (1 - 0.18 * outer) * rand(0.92, 1.05);
        var sx = cx + nx * off - dx * l / 2 + dx * rand(-0.05, 0.05) * len;
        var sy = cy + ny * off - dy * l / 2 + dy * rand(-0.05, 0.05) * len;
        claws.push({ a: [sx, sy], b: [sx + dx * l, sy + dy * l], c: [sx + dx * l / 2 + nx * bend, sy + dy * l / 2 + ny * bend],
          width: rand(24, 36) * k * (1 - 0.3 * outer), delay: i * 0.035 + rand(0, 0.015) });
      }
      var flecks = [];
      for (var f = 0; f < 26; f++) {
        var cl = claws[Math.floor(Math.random() * claws.length)];
        var at = rand(0.15, 0.95), pt = qpt(cl, at), dir = Math.random() < 0.5 ? 1 : -1;
        flecks.push({ x: pt[0], y: pt[1], vx: (nx * dir * rand(0.3, 1) + dx * rand(0.2, 0.8)) * m * 0.25,
          vy: (ny * dir * rand(0.3, 1) + dy * rand(0.2, 0.8)) * m * 0.25 + m * 0.05, r: rand(2, 5) * k, at: cl.delay + at * 0.12 });
      }
      return { claws: claws, flecks: flecks };
    }
    // the crescent from 0 to upto along the claw, at width scale ws
    function crescent(cl, upto, ws) {
      var n = 28, left = [], right = [];
      for (var i = 0; i <= n; i++) {
        var u = upto * i / n, p = qpt(cl, u), q = qpt(cl, Math.min(1, u + 0.01));
        var tx = q[0] - p[0], ty = q[1] - p[1], tl = Math.sqrt(tx * tx + ty * ty) || 1;
        var half = cl.width * ws * Math.pow(Math.sin(Math.PI * u), 0.8) / 2;
        left.push([p[0] - ty / tl * half, p[1] + tx / tl * half]);
        right.push([p[0] + ty / tl * half, p[1] - tx / tl * half]);
      }
      ctx.beginPath(); ctx.moveTo(left[0][0], left[0][1]);
      for (var j = 1; j < left.length; j++) ctx.lineTo(left[j][0], left[j][1]);
      for (var r = right.length - 1; r >= 0; r--) ctx.lineTo(right[r][0], right[r][1]);
      ctx.closePath();
    }
    function drawClaw(sc, t) {
      var k = scale(), PEAK = O.opacity;
      var fade = t < 0.5 ? 1 : Math.pow(1 - (t - 0.5) / 0.5, 1.5);
      var hit = Math.max(0, 1 - Math.abs(t - 0.12) / 0.12);
      if (O.flash > 0 && hit > 0) { ctx.save(); ctx.globalAlpha = O.flash * 0.8 * hit; ctx.fillStyle = PAL.flash; ctx.fillRect(0, 0, S.w, S.h); ctx.restore(); }
      for (var i = 0; i < sc.claws.length; i++) {
        var cl = sc.claws[i];
        var upto = Math.max(0, Math.min(1, (t - cl.delay) / 0.11));
        if (upto <= 0) continue;
        var heat = Math.max(0, 1 - (t - cl.delay - 0.11) / 0.3);
        ctx.save();
        ctx.globalAlpha = PEAK * fade; ctx.shadowColor = PAL.edge; ctx.shadowBlur = 22 * k * (0.5 + heat); ctx.fillStyle = PAL.edge;
        crescent(cl, upto, 1.25); ctx.fill();
        ctx.shadowBlur = 0; ctx.fillStyle = PAL.hot; ctx.globalAlpha = PEAK * fade * (0.35 + 0.65 * heat);
        crescent(cl, upto, 1.05); ctx.fill();
        ctx.fillStyle = PAL.gash; ctx.globalAlpha = PEAK * fade;
        crescent(cl, upto, 0.75); ctx.fill();
        ctx.restore();
      }
      ctx.save();
      ctx.fillStyle = PAL.hot; ctx.shadowColor = PAL.edge; ctx.shadowBlur = 8 * k;
      for (var f = 0; f < sc.flecks.length; f++) {
        var fl = sc.flecks[f];
        var age = (t - fl.at) * O.duration * O.claw / 1000;
        if (age <= 0 || age > 0.6) continue;
        ctx.globalAlpha = PEAK * (1 - age / 0.6);
        ctx.beginPath();
        ctx.arc(fl.x + fl.vx * age, fl.y + fl.vy * age + 900 * k * age * age, fl.r * (1 - age), 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    // ---------- ghost possession ----------
    function ghostScene() {
      var w = S.w, h = S.h, k = scale(), m = Math.min(w, h), wisps = [];
      for (var i = 0; i < 6; i++) {
        wisps.push({ dir: Math.random() < 0.5 ? 1 : -1, y: h * rand(0.12, 0.88), amp: h * rand(0.04, 0.12), freq: rand(1.5, 3.5),
          phase: rand(0, Math.PI * 2), speed: rand(0.9, 1.5), delay: rand(0, 0.3), width: rand(26, 60) * k });
      }
      return { wisps: wisps, face: { x: w * rand(0.42, 0.58), y: h * rand(0.38, 0.5), size: m * rand(0.3, 0.38) } };
    }
    function softEnv(t) { if (t < 0.18) return t / 0.18; if (t < 0.7) return 1; return Math.max(0, 1 - (t - 0.7) / 0.3); }
    function drawGhost(sc, t) {
      var w = S.w, h = S.h, k = scale(), PEAK = O.opacity;
      var env = softEnv(t), flick = Math.random() < 0.12 ? 0.35 : 1;
      var r = Math.max(w, h);
      var g = ctx.createRadialGradient(w / 2, h / 2, r * 0.22, w / 2, h / 2, r * 0.7);
      g.addColorStop(0, 'rgba(0,0,0,0)'); g.addColorStop(1, PAL.dark);
      ctx.save();
      ctx.globalAlpha = Math.min(1, (O.rim + 0.4) * env); ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);
      if (O.flash > 0) { ctx.globalAlpha = O.flash * 0.55 * env * flick; ctx.fillStyle = PAL.cold; ctx.fillRect(0, 0, w, h); }
      ctx.restore();
      // wisps: pale smoky trails streaming across, head bright, tail thinning out
      ctx.save();
      ctx.lineCap = 'round'; ctx.shadowColor = PAL.cold; ctx.shadowBlur = 30 * k;
      for (var i = 0; i < sc.wisps.length; i++) {
        var wp = sc.wisps[i], u = (t - wp.delay) * wp.speed;
        if (u <= 0) continue;
        var headX = wp.dir > 0 ? -0.2 * w + u * w * 1.4 : 1.2 * w - u * w * 1.4;
        ctx.strokeStyle = PAL.mist;
        for (var pass = 0; pass < 3; pass++) {
          var reach = 0.45 * (1 - pass * 0.3);
          ctx.globalAlpha = PEAK * 0.14 * env * flick;
          ctx.lineWidth = wp.width * (1 - pass * 0.35);
          ctx.beginPath();
          for (var j = 0; j <= 24; j++) {
            var xa = headX - wp.dir * (j / 24) * w * reach;
            var ya = wp.y + Math.sin(wp.phase + xa / w * Math.PI * wp.freq + t * 6) * wp.amp;
            if (j === 0) ctx.moveTo(xa, ya); else ctx.lineTo(xa, ya);
          }
          ctx.stroke();
        }
      }
      ctx.restore();
      // the face looms in the middle of the play, never quite still
      if (O.face) {
        var fe = Math.max(0, 1 - Math.abs(t - 0.5) / 0.32);
        fe = Math.pow(fe, 0.7) * flick;
        if (fe > 0) {
          var f = sc.face, sz = f.size, fx = f.x + rand(-4, 4) * k, fy = f.y + rand(-4, 4) * k;
          ctx.save();
          var hd = ctx.createRadialGradient(fx, fy, sz * 0.1, fx, fy + sz * 0.1, sz * 0.75);
          hd.addColorStop(0, PAL.mist); hd.addColorStop(1, 'rgba(0,0,0,0)');
          ctx.globalAlpha = PEAK * 0.35 * fe; ctx.fillStyle = hd;
          ctx.beginPath(); ctx.ellipse(fx, fy + sz * 0.1, sz * 0.55, sz * 0.75, 0, 0, Math.PI * 2); ctx.fill();
          ctx.globalAlpha = PEAK * 0.75 * fe; ctx.fillStyle = PAL.dark; ctx.shadowColor = PAL.dark; ctx.shadowBlur = 24 * k;
          ctx.beginPath();
          ctx.ellipse(fx - sz * 0.19, fy - sz * 0.05, sz * 0.11, sz * 0.15, -0.25, 0, Math.PI * 2);
          ctx.ellipse(fx + sz * 0.19, fy - sz * 0.05, sz * 0.11, sz * 0.15, 0.25, 0, Math.PI * 2);
          ctx.fill();
          ctx.beginPath(); ctx.ellipse(fx, fy + sz * 0.36, sz * 0.09, sz * 0.2 * (0.8 + 0.2 * Math.sin(t * 40)), 0, 0, Math.PI * 2); ctx.fill();
          ctx.fillStyle = PAL.eye; ctx.shadowColor = PAL.eye; ctx.shadowBlur = 28 * k; ctx.globalAlpha = PEAK * fe;
          ctx.beginPath();
          ctx.arc(fx - sz * 0.19, fy - sz * 0.03, sz * 0.035, 0, Math.PI * 2);
          ctx.arc(fx + sz * 0.19, fy - sz * 0.03, sz * 0.035, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        }
      }
      // signal tears: thin bright bands that jump every frame
      ctx.save();
      ctx.fillStyle = PAL.cold;
      var bands = 3 + Math.floor(Math.random() * 4);
      for (var b2 = 0; b2 < bands; b2++) {
        ctx.globalAlpha = PEAK * 0.35 * env * Math.random();
        ctx.fillRect(rand(-0.1, 0.3) * w, Math.random() * h, w * rand(0.4, 1), rand(2, 7) * k);
      }
      ctx.restore();
    }

    // ---------- kaiju roar: plates rise and charge tail to head (0-0.35), the breath fires (0.35-0.8), all fades ----------
    function roarScene() {
      var w = S.w, h = S.h, k = scale(), m = Math.min(w, h);
      var left = Math.random() < 0.5;
      var ox = w * (left ? rand(0.6, 0.75) : rand(0.25, 0.4));
      var plates = [], n = 7, span = m * 0.55;
      for (var i = 0; i < n; i++) {
        var u = i / (n - 1), big = Math.sin(Math.PI * (0.15 + 0.7 * u));
        plates.push({ x: ox + (left ? 1 : -1) * (1 - u) * span, hgt: m * (0.1 + 0.16 * big) * rand(0.9, 1.1), wid: m * (0.05 + 0.04 * big), lean: rand(-0.15, 0.15), at: u * 0.22 });
      }
      var mouth = [ox + (left ? -1 : 1) * m * 0.06, h * 0.82];
      var ang = left ? Math.PI + rand(0.25, 0.5) : -rand(0.25, 0.5);
      var debris = [];
      for (var d = 0; d < 40; d++) debris.push({ x: rand(0, w), y: h * rand(0.75, 1.02), vx: rand(-1, 1) * m * 0.3, vy: -rand(0.4, 1.2) * m * 0.6, r: rand(3, 9) * k, at: 0.35 + rand(0, 0.1) });
      return { plates: plates, mouth: mouth, dx: Math.cos(ang), dy: Math.sin(ang), far: Math.sqrt(w * w + h * h) * 1.2, debris: debris };
    }
    function drawRoar(sc, t) {
      var w = S.w, h = S.h, k = scale(), m = Math.min(w, h), PEAK = O.opacity;
      var fade = t < 0.8 ? 1 : Math.max(0, 1 - (t - 0.8) / 0.2);
      var fire = t >= 0.35 && t < 0.85;
      ctx.save();
      if (O.shake && fire) ctx.translate(rand(-10, 10) * k, rand(-10, 10) * k);
      if (fire) {
        var bt = (t - 0.35) / 0.45, reach = Math.min(1, bt / 0.15), pts = [], steps = 16;
        for (var i = 0; i <= steps; i++) {
          var u = i / steps * reach * sc.far, jit = i === 0 ? 0 : rand(-6, 6) * k;
          pts.push([sc.mouth[0] + sc.dx * u - sc.dy * jit, sc.mouth[1] + sc.dy * u + sc.dx * jit]);
        }
        paintFlash(Math.max(0, 1 - bt * 2) * fade);
        stroke(pts, PEAK * fade * flicker(), O.width * 4.5 * k);
        ctx.save();
        ctx.strokeStyle = PAL.glow; ctx.shadowColor = PAL.glow; ctx.shadowBlur = 20 * k;
        for (var r = 0; r < 3; r++) {
          var rt = bt * 1.6 - r * 0.25;
          if (rt <= 0 || rt >= 1) continue;
          ctx.globalAlpha = PEAK * 0.6 * (1 - rt) * fade;
          ctx.lineWidth = 10 * k * (1 - rt) + 2 * k;
          ctx.beginPath(); ctx.arc(sc.mouth[0], sc.mouth[1], m * 0.08 + rt * Math.max(w, h) * 0.7, 0, Math.PI * 2); ctx.stroke();
        }
        ctx.restore();
      }
      for (var p = 0; p < sc.plates.length; p++) {
        var pl = sc.plates[p];
        var rise = Math.min(1, Math.max(0, (t - pl.at * 0.5) / 0.14));
        if (rise <= 0) continue;
        var charge = t < 0.35 ? Math.max(0, Math.min(1, (t - 0.1 - pl.at) / 0.08)) : 1;
        var pulse = fire ? 0.75 + 0.25 * Math.random() : charge;
        var base = h + 4 * k, top = h - pl.hgt * rise, tx = pl.x + pl.lean * pl.hgt;
        ctx.beginPath();
        ctx.moveTo(pl.x - pl.wid / 2, base);
        ctx.lineTo(pl.x - pl.wid * 0.38, top + pl.hgt * 0.45 * rise);
        ctx.lineTo(tx - pl.wid * 0.15, top + pl.hgt * 0.18 * rise);
        ctx.lineTo(tx, top);
        ctx.lineTo(tx + pl.wid * 0.18, top + pl.hgt * 0.22 * rise);
        ctx.lineTo(pl.x + pl.wid * 0.4, top + pl.hgt * 0.5 * rise);
        ctx.lineTo(pl.x + pl.wid / 2, base);
        ctx.closePath();
        ctx.save();
        ctx.globalAlpha = PEAK * fade; ctx.shadowColor = PAL.glow; ctx.shadowBlur = 40 * k * pulse; ctx.fillStyle = PAL.plate; ctx.fill();
        ctx.shadowBlur = 18 * k * pulse; ctx.strokeStyle = PAL.glow; ctx.lineWidth = 5 * k; ctx.globalAlpha = PEAK * fade * (0.25 + 0.75 * pulse); ctx.stroke();
        ctx.restore();
      }
      ctx.save();
      ctx.fillStyle = PAL.flash; ctx.strokeStyle = PAL.glow; ctx.lineWidth = 1.5 * k;
      for (var d = 0; d < sc.debris.length; d++) {
        var db = sc.debris[d];
        var age = (t - db.at) * O.duration * O.roar / 1000;
        if (age <= 0 || age > 1.1) continue;
        var x = db.x + db.vx * age, y = db.y + db.vy * age + 1400 * k * age * age;
        ctx.globalAlpha = PEAK * fade * (1 - age / 1.1);
        ctx.fillRect(x - db.r / 2, y - db.r / 2, db.r, db.r);
        ctx.strokeRect(x - db.r / 2, y - db.r / 2, db.r, db.r);
      }
      ctx.restore();
      ctx.restore();
    }

    // ---------- zombie horde: hands burst up (0-0.3), the horde rises (0-0.25), shambles (to 0.8), sinks (0.8-1) ----------
    function hordeScene() {
      var w = S.w, h = S.h, m = Math.min(w, h);
      var dir = Math.random() < 0.5 ? 1 : -1;
      var n = O.zombies || Math.max(4, Math.round(w / m * 5));
      var zs = [];
      for (var i = 0; i < n; i++) {
        var back = i % 2 === 0;
        zs.push({ x: w * (i + rand(0.1, 0.9)) / n, hgt: m * (back ? rand(0.22, 0.28) : rand(0.3, 0.38)), back: back, tilt: rand(-0.25, 0.25),
          phase: rand(0, Math.PI * 2), reach: rand(0.8, 1.15), at: rand(0, 0.12) });
      }
      zs.sort(function (a, b) { return (b.back ? 1 : 0) - (a.back ? 1 : 0); });
      var hands = [], nh = Math.max(4, Math.round(w / m * 4));
      for (var j = 0; j < nh; j++) hands.push({ x: w * (j + rand(0.15, 0.85)) / nh, len: m * rand(0.12, 0.2), lean: rand(-0.35, 0.35), at: rand(0, 0.2), curl: rand(0, Math.PI * 2) });
      return { dir: dir, zs: zs, hands: hands };
    }
    function drawZombie(z, x, base, k, dir, alpha, t) {
      var Hh = z.hgt, sw = Hh * 0.13, sh = base - Hh * 0.7, hy = base - Hh * 0.8;
      var bob = Math.sin(t * 9 + z.phase) * Hh * 0.02;
      sh += bob; hy += bob;
      var hx = x + z.tilt * Hh * 0.1 + dir * Hh * 0.07;
      ctx.save();
      ctx.globalAlpha = alpha * (z.back ? 0.75 : 1);
      ctx.fillStyle = PAL.body; ctx.strokeStyle = PAL.edge; ctx.lineWidth = 2.5 * k; ctx.lineJoin = 'round'; ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(x - sw * 0.9, base + 10 * k);
      ctx.lineTo(x - sw, sh + Hh * 0.08);
      ctx.quadraticCurveTo(x - sw * 0.95, sh - Hh * 0.02, x - dir * sw * 0.2, sh - Hh * 0.04);
      ctx.quadraticCurveTo(x + sw * 0.95, sh - Hh * 0.01, x + sw, sh + Hh * 0.08);
      ctx.lineTo(x + sw * 0.9, base + 10 * k);
      ctx.closePath(); ctx.fill(); ctx.stroke();
      for (var a = 0; a < 2; a++) {
        var sx = x + dir * sw * (a ? 0.5 : 0.85), sy = sh + Hh * 0.05;
        var ex = sx + dir * Hh * 0.16 * z.reach, ey = sy + Hh * (a ? 0.0 : 0.05) + bob;
        var wx = ex + dir * Hh * 0.15 * z.reach, wy = ey + Hh * (0.05 + 0.03 * Math.sin(t * 7 + z.phase + a));
        ctx.lineWidth = Hh * 0.05; ctx.strokeStyle = PAL.body;
        ctx.beginPath(); ctx.moveTo(sx, sy); ctx.lineTo(ex, ey); ctx.lineTo(wx, wy); ctx.stroke();
        ctx.lineWidth = Hh * 0.018;
        for (var f = -1; f <= 1; f++) { ctx.beginPath(); ctx.moveTo(wx, wy); ctx.lineTo(wx + dir * Hh * 0.04, wy + Hh * (0.035 + f * 0.015)); ctx.stroke(); }
      }
      ctx.fillStyle = PAL.body; ctx.strokeStyle = PAL.edge; ctx.lineWidth = 2.5 * k;
      ctx.beginPath(); ctx.ellipse(hx, hy, Hh * 0.07, Hh * 0.085, z.tilt, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      ctx.fillStyle = PAL.eye; ctx.shadowColor = PAL.eye; ctx.shadowBlur = 14 * k;
      ctx.beginPath();
      ctx.arc(hx + dir * Hh * 0.03 - Hh * 0.022, hy - Hh * 0.01, Hh * 0.012, 0, Math.PI * 2);
      ctx.arc(hx + dir * Hh * 0.03 + Hh * 0.022, hy - Hh * 0.01, Hh * 0.012, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
    function drawHand(hd, base, k, alpha, grab) {
      var L = hd.len, wx = hd.x + hd.lean * L, wy = base - L;
      ctx.save();
      ctx.globalAlpha = alpha; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
      for (var pass = 0; pass < 2; pass++) {
        var o = pass ? 0 : 5 * k;
        ctx.strokeStyle = pass ? PAL.skin : PAL.body;
        ctx.lineWidth = L * 0.2 + o;
        ctx.beginPath(); ctx.moveTo(hd.x, base + 10 * k); ctx.lineTo(wx, wy); ctx.stroke();
        ctx.lineWidth = L * 0.06 + o;
        for (var f = 0; f < 5; f++) {
          var ang = -Math.PI / 2 + hd.lean * 0.6 + (f - 2) * 0.32 + (f === 0 ? -0.35 : 0);
          var fl = L * (f === 0 ? 0.3 : f === 2 ? 0.5 : 0.42);
          var kx = wx + Math.cos(ang) * fl * 0.55, ky = wy + Math.sin(ang) * fl * 0.55;
          var ca = ang + grab * (f === 0 ? -0.9 : 0.9);
          ctx.beginPath(); ctx.moveTo(wx, wy); ctx.lineTo(kx, ky); ctx.lineTo(kx + Math.cos(ca) * fl * 0.5, ky + Math.sin(ca) * fl * 0.5); ctx.stroke();
        }
      }
      ctx.restore();
    }
    function drawHorde(sc, t) {
      var w = S.w, h = S.h, k = scale(), m = Math.min(w, h), PEAK = O.opacity;
      var fade = t < 0.8 ? 1 : Math.max(0, 1 - (t - 0.8) / 0.2);
      var sink = t < 0.8 ? 0 : (t - 0.8) / 0.2;
      var fogH = m * 0.42;
      var g = ctx.createLinearGradient(0, h, 0, h - fogH);
      g.addColorStop(0, PAL.fog); g.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.save(); ctx.globalAlpha = Math.min(1, t / 0.15) * fade * (O.rim + 0.45); ctx.fillStyle = g; ctx.fillRect(0, h - fogH, w, fogH); ctx.restore();
      for (var i = 0; i < sc.zs.length; i++) {
        var z = sc.zs[i], rise = Math.max(0, Math.min(1, (t - z.at) / 0.2));
        if (rise <= 0) continue;
        rise = 1 - Math.pow(1 - rise, 2);
        var drop = z.hgt * (1 - rise + sink * 0.9);
        var x = z.x + sc.dir * w * 0.06 * t + Math.sin(t * 5 + z.phase) * z.hgt * 0.03;
        drawZombie(z, x, h + drop, k, sc.dir, PEAK * fade, t);
      }
      for (var j = 0; j < sc.hands.length; j++) {
        var hd = sc.hands[j], up = Math.max(0, Math.min(1, (t - hd.at) / 0.12));
        if (up <= 0) continue;
        up = 1 - Math.pow(1 - up, 3);
        drawHand(hd, h + hd.len * (1 - up + sink), k, PEAK * fade, 0.5 + 0.5 * Math.sin(t * 12 + hd.curl));
      }
    }

    // ---------- sparkling party: positions from launch values and age, so a frozen frame is exact ----------
    function partyScene() {
      var w = S.w, h = S.h, k = scale(), m = Math.min(w, h), cols = PAL.colors;
      var pick = function () { return cols[Math.floor(Math.random() * cols.length)]; };
      var bits = [];
      for (var i = 0; i < O.confetti; i++) {
        var side = i % 2 ? 1 : -1, ang = -Math.PI / 2 + side * rand(0.15, 0.6), sp = h * rand(1.3, 2.2);
        bits.push({ x: side < 0 ? w * 0.02 : w * 0.98, y: h * 1.02, vx: -Math.cos(ang) * sp * Math.max(1, w / h), vy: Math.sin(ang) * sp,
          w: rand(16, 28) * k, h: rand(8, 14) * k, spin: rand(4, 12), flip: rand(5, 14), sway: rand(0.5, 1.5), col: pick(), at: rand(0, 0.12) });
      }
      var bursts = [];
      for (var b = 0; b < 4; b++) {
        var sparks = [], col = pick();
        for (var j = 0; j < 36; j++) { var a = j / 36 * Math.PI * 2 + rand(-0.08, 0.08); sparks.push({ dx: Math.cos(a), dy: Math.sin(a), sp: m * rand(0.4, 0.55) }); }
        bursts.push({ x: w * rand(0.18, 0.82), y: h * rand(0.12, 0.38), col: col, sparks: sparks, at: 0.06 + b * rand(0.1, 0.16) });
      }
      var stars = [];
      for (var st = 0; st < 32; st++) stars.push({ x: rand(0.03, 0.97) * w, y: rand(0.05, 0.9) * h, r: rand(16, 36) * k, at: rand(0.05, 0.75), col: pick() });
      return { bits: bits, bursts: bursts, stars: stars };
    }
    function sparkle(x, y, r, col, a) {
      ctx.save();
      ctx.globalAlpha = a; ctx.fillStyle = col; ctx.shadowColor = col; ctx.shadowBlur = r * 1.2;
      ctx.beginPath();
      ctx.moveTo(x, y - r);
      ctx.quadraticCurveTo(x, y, x + r, y); ctx.quadraticCurveTo(x, y, x, y + r);
      ctx.quadraticCurveTo(x, y, x - r, y); ctx.quadraticCurveTo(x, y, x, y - r);
      ctx.fill();
      ctx.restore();
    }
    function drawParty(sc, t) {
      var k = scale(), PEAK = O.opacity, secs = O.duration * O.party / 1000;
      var fade = t < 0.8 ? 1 : Math.max(0, 1 - (t - 0.8) / 0.2);
      for (var b = 0; b < sc.bursts.length; b++) {
        var bu = sc.bursts[b], age = (t - bu.at) * secs;
        if (age <= 0 || age > 1.1) continue;
        var life = 1 - age / 1.1;
        if (age < 0.12) sparkle(bu.x, bu.y, 60 * k * (1 - age / 0.12), PAL.colors[5], PEAK * fade);
        ctx.save();
        ctx.fillStyle = bu.col; ctx.shadowColor = bu.col; ctx.shadowBlur = 12 * k;
        for (var j = 0; j < bu.sparks.length; j++) {
          var sp = bu.sparks[j], dist = sp.sp * (1 - Math.exp(-age * 4));
          var x = bu.x + sp.dx * dist, y = bu.y + sp.dy * dist + 160 * k * age * age;
          ctx.globalAlpha = PEAK * fade * life * (Math.random() < 0.15 ? 0.4 : 1);
          ctx.beginPath(); ctx.arc(x, y, 6 * k * (0.5 + life), 0, Math.PI * 2); ctx.fill();
        }
        ctx.restore();
      }
      ctx.save();
      for (var i = 0; i < sc.bits.length; i++) {
        var c = sc.bits[i], a = (t - c.at) * secs;
        if (a <= 0) continue;
        var drag = 1 - Math.exp(-a * 2.2);
        var cx = c.x + c.vx / 2.2 * drag + Math.sin(a * 6 * c.sway) * 14 * k;
        var cy = c.y + c.vy / 2.2 * drag + 260 * k * a * a;
        ctx.globalAlpha = PEAK * fade; ctx.fillStyle = c.col;
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.translate(cx * DPR, cy * DPR);
        ctx.rotate(a * c.spin);
        ctx.scale(DPR, DPR * Math.cos(a * c.flip));
        ctx.fillRect(-c.w / 2, -c.h / 2, c.w, c.h);
      }
      ctx.restore();
      for (var s2 = 0; s2 < sc.stars.length; s2++) {
        var st = sc.stars[s2], u = (t - st.at) / 0.18;
        if (u <= 0 || u >= 1) continue;
        sparkle(st.x, st.y, st.r * Math.sin(Math.PI * u), st.col, PEAK * fade);
      }
    }

    // ---------- one strike ----------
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
      var k = scale(), hue = pickKind();
      var lens = { bloodlust: O.blood, claw: O.claw, ghost: O.ghost, roar: O.roar, horde: O.horde, party: O.party };
      var lightning = hue === 'red' || hue === 'blue';
      var dur = O.duration * (lightning ? 1 : lens[hue]);
      var bolts = lightning ? strike() : [];
      var scene = hue === 'bloodlust' ? bloodScene() : hue === 'claw' ? clawScene() : hue === 'ghost' ? ghostScene() : hue === 'roar' ? roarScene()
        : hue === 'horde' ? hordeScene() : hue === 'party' ? partyScene() : null;
      var nextJag = 0;
      S.last = hue === 'bloodlust' ? 'bloodlust, ' + scene.drips.length + ' drips' : hue === 'claw' ? 'claw, ' + scene.claws.length + ' claws'
        : hue === 'ghost' ? 'ghost possession' : hue === 'roar' ? 'kaiju roar' : hue === 'horde' ? 'zombie horde, ' + scene.zs.length + ' zombies'
          : hue === 'party' ? 'sparkling party' : bolts.length + ' ' + hue + ' bolt' + (bolts.length > 1 ? 's' : '');
      paintDebug();
      function draw(t) {
        if (hue === 'bloodlust') return drawBlood(scene, t);
        if (hue === 'claw') return drawClaw(scene, t);
        if (hue === 'ghost') return drawGhost(scene, t);
        if (hue === 'roar') return drawRoar(scene, t);
        if (hue === 'horde') return drawHorde(scene, t);
        if (hue === 'party') return drawParty(scene, t);
        var env = envelope(t);
        paintFlash(env);
        var alpha = O.opacity * env * flicker();
        for (var i = 0; i < bolts.length; i++) {
          var b = bolts[i], local = Math.max(0, t - b.delay);
          if (local <= 0) continue;
          var reach = Math.min(1, local / 0.07); // the leader drops in about 50 ms
          stroke(head(b.trunk, reach), alpha, O.width * k);
          for (var f = 0; f < b.forks.length; f++) { if (reach < b.forks[f].at) continue; stroke(b.forks[f], alpha * 0.6, O.width * k * 0.5); }
        }
      }
      // requestAnimationFrame stops while the layer is not drawn: the timer puts the page back to idle either way
      var done = false;
      function finish() {
        if (done) return;
        done = true; clearTimeout(guard);
        ctx.clearRect(0, 0, S.w, S.h);
        lastEnd = now(); busy = false;
      }
      var guard = setTimeout(finish, dur + 500);
      if (O.freeze >= 0) { clearTimeout(guard); draw(Math.min(0.999, O.freeze)); return; }
      (function frame(ts) {
        if (done) return;
        var t = (ts - t0) / dur;
        ctx.clearRect(0, 0, S.w, S.h);
        if (t >= 1) { finish(); return; }
        // re-jag the trunks a few times so the bolt crawls; the lanes and ends stay put
        if (lightning && ts >= nextJag && t > 0.2) {
          bolts.forEach(function (b) {
            var a = b.trunk[0], z = b.trunk[b.trunk.length - 1];
            b.trunk = path(a[0], a[1], z[0], z[1], 0.16, 7);
            b.forks = forks(b.trunk, b.forks.length, rand(160, 360) * k);
          });
          nextJag = ts + 90;
        }
        draw(t);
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
          ws.send(JSON.stringify({ request: 'Subscribe', id: 'rp-storm', events: { Twitch: ['ChatMessage'], YouTube: ['Message'], Kick: ['ChatMessage'] } }));
        };
        ws.onmessage = function (e) {
          var m;
          try { m = JSON.parse(e.data); } catch (err) { return; }
          if (!m || typeof m !== 'object') return;
          if (m.id === 'rp-storm') { S.sock = m.status === 'ok' ? 'subscribed' : 'refused'; paintDebug(); return; }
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
    try {
      if (win.RP && typeof win.RP.on === 'function') {
        win.RP.on('chat', function (d) { onChat(d && d.user, d && d.message); });
        win.RP.on('effect', function (d) { if (String((d && d.name) || '').toLowerCase() === 'storm') fire(); });
      }
    } catch (e) { /* the socket above is the real path */ }
    if (bool('hello', false)) setTimeout(fire, 250);
    if (bool('test', false)) setInterval(fire, Math.max(1500, O.cooldown + O.duration * Math.max(1, O.blood, O.claw, O.ghost, O.roar, O.horde, O.party) + 600));
    win.RPStorm = { fire: fire, state: S };
  }

  root.UjwStorm = { clampedKeys: clampedKeys, ALL_KINDS: ALL_KINDS, SHIPPED: SHIPPED, LIMITS: LIMITS, LOOK_MAX_AGE: LOOK_MAX_AGE, optionsFrom: optionsFrom, resolveOptions: resolveOptions, createLookClient: createLookClient, start: start };
  if (root.document && root.document.getElementById && root.document.getElementById('cv')) start(root);
})(this);
