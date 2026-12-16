// SPDX-License-Identifier: GPL-3.0-or-later
// Cam-Pop Frame logic (D487): port of legacy/overlays/cam-pop-frame. Plain script, no CDN, safe DOM (elements are
// made with createElement and classes; no markup strings). Loaded by index.html as a global (CamPopFrame); tests run
// it in a vm context.
//
// Legacy watched the camera layer in Meld. Here the overlay server tells the page what the host is doing:
//   GET /_ujwalam/campop.json?canvas=h|v -> { on, rect: [x, y, w, h] | null, canvas: [w, h] | null,
//                                           motion: { fromScale, steps, inMs, outMs } | null,
//                                           pop: { seq, elapsedMs, remainingMs } | null }
// rect is the camera layer at full size; the page grows and shrinks the frame with the same steps the host uses
// (app/host/src/campop.h), about the same centre, so the frame stays on the camera's edge.
(function (root) {
  'use strict';

  // While no pop is up the page asks less often (routine check 2026-12-13): at most 100 ms late (3 frames at 30 fps),
  // so a fresh pop still plays its entrance with the camera's grow; 500 ms would miss most of the 560 ms entrance.
  var IDLE_MS = 100;
  var POLL_MS = { min: 16, max: 1000, def: 33 }; // D487 review: about one 30 fps frame, so the start lands on the host's
  var ENTER_MS = 560; // legacy entrance (claws, rip, fangs); limit 600
  var EXIT_MS = 300;  // the camera's own shrink (guards rules.campop.motion.outMs, legacy 360); limit 400
  var CANVASES = { h: [1920, 1080], v: [1080, 1920] };

  function parseParams(search) {
    var q = new URLSearchParams(search || '');
    var c = String(q.get('canvas') || 'h').toLowerCase();
    var canvas = c === 'v' || c === 'vertical' ? 'v' : 'h';
    var n = Number(q.get('poll'));
    var poll = isFinite(n) && q.get('poll') !== null && q.get('poll') !== '' ? Math.min(POLL_MS.max, Math.max(POLL_MS.min, n)) : POLL_MS.def;
    return { canvas: canvas, poll: poll, debug: q.get('debug') === '1', still: q.get('still') === '1' };
  }

  function num(x) { return typeof x === 'number' && isFinite(x); }
  function validRect(r) { return Array.isArray(r) && r.length === 4 && r.every(num) && r[2] > 0 && r[3] > 0; }
  function validMotion(m) {
    return !!m && num(m.fromScale) && m.fromScale > 0 && m.fromScale <= 1 && num(m.steps) && m.steps >= 1 &&
      num(m.inMs) && m.inMs >= 0 && num(m.outMs) && m.outMs >= 0;
  }

  // The camera's scale at a time in the pop: the same steps as the host timeline (campop.h Timeline::at).
  function scaleAt(m, elapsed, remaining) {
    if (!validMotion(m)) return 1;
    var steps = Math.floor(m.steps);
    if (m.outMs > 0 && remaining <= m.outMs) {
      var j = Math.min(steps, Math.floor((m.outMs - remaining) * steps / m.outMs) + 1);
      var p = j / steps;
      return 1 - (1 - m.fromScale) * p * p;
    }
    if (m.inMs > 0 && elapsed < m.inMs) {
      var k = Math.min(steps, Math.floor(Math.max(0, elapsed) * steps / m.inMs) + 1);
      var q = k / steps;
      return m.fromScale + (1 - m.fromScale) * (1 - Math.pow(1 - q, 3));
    }
    return 1;
  }

  // The camera box at scale s about the centre of rect.
  function scaled(rect, s) {
    var w = rect[2] * s, h = rect[3] * s;
    return [rect[0] + (rect[2] - w) / 2, rect[1] + (rect[3] - h) / 2, w, h];
  }

  // What the frame shows: 'off' | 'in' | 'live' | 'out'. outMs: when the exit starts (with the camera's shrink).
  function stateAt(st, outMs) {
    if (!st || st.remaining <= 0) return 'off';
    if (st.remaining <= outMs) return 'out';
    if (st.fresh && st.elapsed < ENTER_MS) return 'in';
    return 'live';
  }

  function el(doc, tag, cls) { var e = doc.createElement(tag); if (cls) e.className = cls; return e; }

  function build(doc) {
    var box = el(doc, 'div', 'cp');
    box.appendChild(el(doc, 'div', 'cp-fog'));
    box.appendChild(el(doc, 'div', 'cp-cold'));
    var NS = 'http://www.w3.org/2000/svg';
    var svg = doc.createElementNS(NS, 'svg');
    svg.setAttribute('class', 'cp-arc');
    var r = doc.createElementNS(NS, 'rect');
    r.setAttribute('x', '0'); r.setAttribute('y', '0'); r.setAttribute('width', '100%'); r.setAttribute('height', '100%');
    r.setAttribute('pathLength', '100');
    svg.appendChild(r);
    box.appendChild(svg);
    box.appendChild(el(doc, 'div', 'cp-frame'));
    for (var i = 0; i < 3; i++) box.appendChild(el(doc, 'div', 'cp-claw'));
    ['tl', 'tr', 'bl', 'br'].forEach(function (c) { box.appendChild(el(doc, 'div', 'cp-fang ' + c)); });
    // Drips: fixed places and lengths (legacy), so every pop looks deliberate.
    [[16, 9, '2.6s', '.1s'], [38, 15, '2.2s', '.4s'], [61, 7, '2.8s', '.2s'], [83, 12, '2.4s', '.6s']].forEach(function (d) {
      var e = el(doc, 'div', 'cp-drip');
      e.style.left = d[0] + '%';
      e.style.setProperty('--len', String(d[1]));
      e.style.setProperty('--d', d[2]);
      e.style.setProperty('--dl', d[3]);
      box.appendChild(e);
    });
    return box;
  }

  function run(p, doc, win) {
    var body = doc.body;
    if (!body) return null;
    var stage = el(doc, 'div', 'cp-stage');
    var box = build(doc);
    stage.appendChild(box);
    var dbg = p.debug ? el(doc, 'div', 'cp-debug') : null;
    if (dbg) stage.appendChild(dbg);
    body.appendChild(stage);

    var canvas = CANVASES[p.canvas];
    var info = { rect: null, motion: null };
    var st = null;      // { seq, elapsed, remaining, at, fresh }
    var shown = 'off';
    var raf = 0;

    function fit() {
      stage.style.width = canvas[0] + 'px';
      stage.style.height = canvas[1] + 'px';
      stage.style.transform = 'scale(' + (win.innerWidth || canvas[0]) / canvas[0] + ',' + (win.innerHeight || canvas[1]) / canvas[1] + ')';
    }
    function place(r) {
      box.style.setProperty('--x', r[0] + 'px');
      box.style.setProperty('--y', r[1] + 'px');
      box.style.setProperty('--w', r[2] + 'px');
      box.style.setProperty('--h', r[3] + 'px');
      if (dbg) dbg.textContent = 'canvas ' + canvas.join('x') + '\nrect ' + r.map(Math.round).join(',');
    }
    function show(state) {
      if (state === shown) return;
      // An extend during the exit: the camera grows back, the frame goes straight to its held look.
      box.className = state === 'off' ? 'cp' : 'cp on ' + (state === 'in' && shown === 'out' ? 'live' : state);
      shown = state === 'in' && shown === 'out' ? 'live' : state;
    }
    function now() { return win.performance && win.performance.now ? win.performance.now() : Date.now(); }
    function frame() {
      raf = 0;
      var t = now();
      var cur = st ? { elapsed: st.elapsed + (t - st.at), remaining: st.remaining - (t - st.at), fresh: st.fresh } : null;
      var outMs = info.motion && validMotion(info.motion) ? Math.min(info.motion.outMs, EXIT_MS) : EXIT_MS;
      var state = info.rect ? stateAt(cur, outMs) : 'off';
      if (state !== 'off') place(scaled(info.rect, scaleAt(info.motion, cur.elapsed, cur.remaining)));
      show(state);
      if (state !== 'off') raf = win.requestAnimationFrame(frame);
    }
    function kick() { if (!raf) raf = win.requestAnimationFrame(frame); }

    function apply(j) {
      if (!j || typeof j !== 'object' || j.on !== true) { st = null; show('off'); return; }
      info.rect = validRect(j.rect) ? j.rect : null;
      info.motion = validMotion(j.motion) ? j.motion : null;
      if (Array.isArray(j.canvas) && j.canvas.length === 2 && j.canvas.every(num) && j.canvas[0] > 0 && j.canvas[1] > 0 &&
        (j.canvas[0] !== canvas[0] || j.canvas[1] !== canvas[1])) { canvas = [j.canvas[0], j.canvas[1]]; fit(); }
      var pop = j.pop;
      if (!pop || !num(pop.seq) || !num(pop.elapsedMs) || !num(pop.remainingMs) || pop.remainingMs <= 0) { st = null; kick(); return; }
      // fresh: a pop this page saw start (not one already running when the page loaded), so it plays the entrance.
      var fresh = st ? (st.seq === pop.seq ? st.fresh : true) : pop.elapsedMs < ENTER_MS;
      st = { seq: pop.seq, elapsed: pop.elapsedMs, remaining: pop.remainingMs, at: now(), fresh: fresh };
      kick();
    }

    var busy = false; // one request at a time: a slow answer skips polls instead of stacking them
    var timer = 0;
    var stopped = false;
    var idle = Math.max(p.poll, IDLE_MS);
    // the next ask: p.poll (33 ms) while a pop is up, idle (100 ms) while none is
    function next() {
      if (stopped) return;
      if (timer) win.clearTimeout(timer);
      timer = win.setTimeout(poll, st ? p.poll : idle);
    }
    function poll() {
      timer = 0;
      if (busy || stopped) return;
      busy = true;
      win.fetch('/_ujwalam/campop.json?canvas=' + p.canvas, { cache: 'no-store' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(apply, function () { apply(null); })
        .then(function () { busy = false; next(); }, function () { busy = false; next(); });
    }

    fit();
    win.addEventListener('resize', fit);
    if (p.still) { // the held look, frozen, for a screenshot (legacy ?still=1)
      place(scaled([20, 609, 394, 374], 1));
      box.className = 'cp on live still';
      return { apply: apply, stop: function () {} };
    }
    poll();
    return { apply: apply, frame: frame, state: function () { return shown; }, pollMs: function () { return st ? p.poll : idle; },
      stop: function () { stopped = true; if (timer) win.clearTimeout(timer); timer = 0; } };
  }

  root.CamPopFrame = { POLL_MS: POLL_MS, IDLE_MS: IDLE_MS, ENTER_MS: ENTER_MS, EXIT_MS: EXIT_MS, parseParams: parseParams, scaleAt: scaleAt, scaled: scaled, stateAt: stateAt, validRect: validRect, validMotion: validMotion, run: run };
})(typeof window !== 'undefined' ? window : globalThis);
