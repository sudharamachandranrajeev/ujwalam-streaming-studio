// SPDX-License-Identifier: GPL-3.0-or-later
// Ujwalam Live FX page (D493). Plain script, no network but the local bridge feed, safe DOM (textContent only).
// Port of the approved live FX lab engine (particles: spark, ring, glyph, streak, dot; WAAPI for the DOM parts) with one
// clock, so tests can step it (clock=manual) and every removal runs on that clock, not on animation events.
// Each cue carries maxMs, its guard's duration (data/effects/guards.json): every effect fits its whole timeline (entrance,
// hold, exit, its particles) into it, so the guards never admit a second effect over one still on screen. Stream brake
// (D494, frame type 'brake'): at level 2 no new heavy effect starts, fewer particles are made and the meter's shimmer
// loop pauses.
'use strict';
(function () {
  const root = document.getElementById('lfx');
  const q = new URLSearchParams(location.search);
  const V = q.get('canvas') === 'v';
  if (V) root.classList.add('v');
  const MANUAL = q.get('clock') === 'manual';
  const FLASH_MAX_PER_SEC = 3;
  const ENTER_MAX = 600; // ms: every entrance ends by then
  const EXIT_MAX = 380;  // ms: every exit takes less than 400
  const TOKEN = /^--[a-z0-9-]{1,40}$/;
  const ROLES = ['a', 'b', 'c', 'deep', 'hot', 'arc', 'text'];
  const EFFECTS = [
    'takeover', 'replay', 'voice', 'hype-level', 'hype-state', 'fountain', 'arcs',
    'kill-slam', 'spark-hit', 'medal-mirror',
    'flame-meter', 'streak-ring', 'heat-glow', 'stats-chip',
    'death-scrim', 'revenge-plate', 'death-counter', 'death-f',
    'match-wipe', 'match-summary', 'mvp-crown', 'win-ribbon',
    'reactive-border', 'ember-atmo', 'lock-victory',
    'kill-stinger', 'chat-predict', 'bounty', 'clutch',
  ];
  const HEAVY = [
    'takeover', 'replay', 'hype-level', 'fountain', 'arcs',
    'spark-hit', 'heat-glow', 'death-scrim', 'match-wipe',
    'reactive-border', 'ember-atmo', 'lock-victory',
    'kill-stinger', 'clutch',
  ]; // heavy: true in guards.json
  // the guards' durations (data/effects/guards.json), used when a cue has no maxMs (tests/live-fx.test.mjs checks them)
  const MAX_MS = {
    takeover: 2300, replay: 6300, voice: 2100, 'hype-level': 1900, fountain: 3050, arcs: 800,
    'kill-slam': 1700, 'spark-hit': 900, 'medal-mirror': 2100,
    'flame-meter': 1600, 'streak-ring': 2200, 'heat-glow': 1800, 'stats-chip': 1400,
    'death-scrim': 2400, 'revenge-plate': 2100, 'death-counter': 2600,
    'match-wipe': 2600, 'match-summary': 4800, 'mvp-crown': 3200, 'win-ribbon': 3600,
    'reactive-border': 1500, 'ember-atmo': 2400, 'lock-victory': 2200,
    'kill-stinger': 1200, 'chat-predict': 3600, bounty: 3200, clutch: 6000,
  };
  const SEEK_WAIT = 1500; // ms: a replay that has no picture by then is skipped
  let brake = 0;

  // ---------- helpers ----------
  function el(tag, cls, text, parent) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    (parent || root).appendChild(e);
    return e;
  }
  const rnd = (a, b) => a + Math.random() * (b - a);
  const pick = (arr) => arr[(Math.random() * arr.length) | 0];
  const num = (v, lo, hi, d) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d);
  const str = (v, max, d) => (typeof v === 'string' ? v.slice(0, max) : d);

  // ---------- one clock ----------
  let clockMs = 0;
  const realNow = () => performance.now();
  const now = () => (MANUAL ? clockMs : realNow());
  const timers = [];
  function after(ms, fn) { const t = { at: now() + ms, fn }; timers.push(t); return t; }
  function runTimers() {
    for (let guard = 0; guard < 1000; guard++) {
      let i = -1;
      for (let k = 0; k < timers.length; k++) if (timers[k].at <= now() && (i < 0 || timers[k].at < timers[i].at)) i = k;
      if (i < 0) return;
      const t = timers.splice(i, 1)[0];
      try { t.fn(); } catch (e) { console.error('[live-fx]', e); }
    }
  }
  const anims = new Set(); // manual clock only: { a, start } paused animations it seeks each step
  function track(a) {
    if (!MANUAL) return a;
    a.pause(); a.currentTime = 0;
    anims.add({ a, start: now() });
    return a;
  }
  function seekAll() {
    for (const r of anims) {
      const target = r.a.effect && r.a.effect.target;
      if (!target || !target.isConnected) { anims.delete(r); continue; }
      try { r.a.currentTime = now() - r.start; } catch (e) { anims.delete(r); }
    }
  }
  function anim(e, kf, ms, opt) { return track(e.animate(kf, Object.assign({ duration: ms, easing: 'cubic-bezier(.16,.9,.24,1)', fill: 'both' }, opt || {}))); }
  function remove(e) { if (e && e.parentNode) e.parentNode.removeChild(e); }
  // exit: always under 400 ms, then remove (on the clock)
  function out(e, ms, kf) {
    ms = Math.min(ms || 300, EXIT_MAX);
    track(e.animate(kf || [{ opacity: 1 }, { opacity: 0 }], { duration: ms, easing: 'cubic-bezier(.6,0,.9,.4)', fill: 'forwards' }));
    after(ms + 10, () => remove(e));
  }

  // ---------- look: token roles ----------
  const probe = el('div', 'probe');
  const rgb = {};
  function setLook(look) {
    const pal = look && look.palette;
    if (!pal || typeof pal !== 'object') return;
    for (const r of ROLES) if (TOKEN.test(pal[r] || '')) document.documentElement.style.setProperty('--lfx-' + r, 'var(' + pal[r] + ')');
    resolveColours();
  }
  function resolveColours() {
    for (const r of ROLES.concat(['shadow'])) {
      probe.style.color = r === 'shadow' ? 'var(--ink-shadow)' : 'var(--lfx-' + r + ')';
      const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(getComputedStyle(probe).color || '');
      rgb[r] = m ? m[1] + ',' + m[2] + ',' + m[3] : '255,255,255';
    }
  }
  resolveColours();

  // ---------- particles (lab engine) ----------
  const cv = el('canvas');
  const g = cv.getContext('2d');
  const parts = [];
  let draw = null;
  function resize() {
    const dpr = Math.min(1.5, window.devicePixelRatio || 1);
    cv.width = Math.max(2, Math.round(root.clientWidth * dpr));
    cv.height = Math.max(2, Math.round(root.clientHeight * dpr));
  }
  resize();
  window.addEventListener('resize', resize);
  const MAX_PARTS = 120;
  let made = 0;
  function p(o) {
    if (brake >= 2 && (made++ % 3) !== 0) return; // D494 brake: one particle in three
    if (parts.length >= MAX_PARTS) parts.shift();
    parts.push(Object.assign({ life: 0, max: 0.6, vx: 0, vy: 0, g: 0, drag: 1, a: 1, w: 2, c: rgb.text, t: 'dot', size: 4, rot: 0, vrot: 0 }, o)); }
  let hole = null; // [x, y, w, h] 0..1: the camera box the takeover keeps clear, also of particles
  function tick(dt) {
    g.clearRect(0, 0, cv.width, cv.height);
    g.save();
    if (hole) { g.beginPath(); g.rect(0, 0, cv.width, cv.height); g.rect(hole[0] * cv.width, hole[1] * cv.height, hole[2] * cv.width, hole[3] * cv.height); g.clip('evenodd'); }
    if (draw) draw(g, dt);
    g.globalCompositeOperation = 'lighter';
    for (let i = parts.length - 1; i >= 0; i--) {
      const q2 = parts[i];
      q2.life += dt;
      if (q2.life >= q2.max) { parts.splice(i, 1); continue; }
      const k = 1 - q2.life / q2.max;
      const dragF = Math.pow(q2.drag, dt * 60);
      q2.vx *= dragF; q2.vy *= dragF; q2.vy += q2.g * dt;
      q2.x += q2.vx * dt; q2.y += q2.vy * dt; q2.rot += q2.vrot * dt;
      const al = q2.a * k;
      if (q2.t === 'spark') {
        g.strokeStyle = 'rgba(' + q2.c + ',' + al + ')'; g.lineWidth = q2.w; g.lineCap = 'round';
        g.beginPath(); g.moveTo(q2.x, q2.y); g.lineTo(q2.x - q2.vx * (q2.len || 0.03), q2.y - q2.vy * (q2.len || 0.03)); g.stroke();
      } else if (q2.t === 'ring') {
        const r = q2.r0 + (q2.r1 - q2.r0) * (1 - Math.pow(k, 2));
        g.strokeStyle = 'rgba(' + q2.c + ',' + al + ')'; g.lineWidth = q2.w * k + 0.5;
        g.beginPath(); g.arc(q2.x, q2.y, r, 0, Math.PI * 2); g.stroke();
      } else if (q2.t === 'glyph') {
        g.save(); g.globalCompositeOperation = 'source-over'; g.globalAlpha = Math.min(1, al * 1.4);
        g.translate(q2.x, q2.y); g.rotate(q2.rot);
        if (q2.img) { g.drawImage(q2.img, -q2.size / 2, -q2.size / 2, q2.size, q2.size); } else {
          g.font = q2.font; g.textAlign = 'center'; g.textBaseline = 'middle';
          g.lineWidth = q2.size * 0.12; g.strokeStyle = 'rgba(' + rgb.shadow + ',.7)'; g.strokeText(q2.text, 0, 0);
          g.fillStyle = 'rgb(' + q2.fill + ')'; g.fillText(q2.text, 0, 0);
        }
        g.restore();
      } else if (q2.t === 'streak') {
        const grd = g.createLinearGradient(q2.x, q2.y, q2.x - q2.vx * q2.len, q2.y - q2.vy * q2.len);
        grd.addColorStop(0, 'rgba(' + q2.c + ',' + al + ')'); grd.addColorStop(1, 'rgba(' + q2.c + ',0)');
        g.strokeStyle = grd; g.lineWidth = q2.w;
        g.beginPath(); g.moveTo(q2.x, q2.y); g.lineTo(q2.x - q2.vx * q2.len, q2.y - q2.vy * q2.len); g.stroke();
      } else {
        const grd = g.createRadialGradient(q2.x, q2.y, 0, q2.x, q2.y, q2.size);
        grd.addColorStop(0, 'rgba(' + q2.c + ',' + al + ')'); grd.addColorStop(1, 'rgba(' + q2.c + ',0)');
        g.fillStyle = grd; g.beginPath(); g.arc(q2.x, q2.y, q2.size, 0, Math.PI * 2); g.fill();
      }
    }
    g.globalCompositeOperation = 'source-over';
    g.restore();
  }
  function sparkBurst(x, y, n, scale) {
    const h = cv.height;
    const palette = [rgb.a, rgb.text, rgb.hot];
    for (let i = 0; i < n; i++) {
      const a = rnd(0, Math.PI * 2), sp = rnd(0.35, 1.5) * h * scale;
      p({ t: 'spark', x, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, max: rnd(0.35, 0.75), w: rnd(1.2, 2.6) * (h / 540), c: pick(palette), drag: 0.9, g: h * 0.5, len: 0.035 });
    }
    for (let i = 0; i < 8; i++) {
      const a = rnd(0, Math.PI * 2), sp = rnd(0.05, 0.3) * h * scale;
      p({ t: 'dot', x, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, max: rnd(0.4, 0.9), size: rnd(4, 10) * (h / 540), c: rgb.hot, drag: 0.94, g: -h * 0.05 });
    }
    p({ t: 'ring', x, y, r0: h * 0.01, r1: h * 0.2 * scale, max: 0.45, w: 5 * (h / 540), c: rgb.a, a: 0.9 });
  }

  // ---------- flash: at most 3 in any 1 s (the guards measure and cap it too) ----------
  const flashTimes = [];
  function flash(c, peak, ms) {
    const t = now();
    while (flashTimes.length && t - flashTimes[0] > 1000) flashTimes.shift();
    if (flashTimes.length >= FLASH_MAX_PER_SEC) return false;
    flashTimes.push(t);
    const f = el('div', 'flash');
    f.style.background = 'rgb(' + c + ')';
    track(f.animate([{ opacity: 0 }, { opacity: Math.min(0.3, peak), offset: 0.25 }, { opacity: 0 }], { duration: ms, easing: 'ease-out', fill: 'both' }));
    after(ms + 10, () => remove(f));
    return true;
  }

  // ---------- effects ----------
  const state = {
    takeover: null, replay: null, voice: null, hype: null, arcs: false,
    killSlam: null, sparkHit: null, medalMirror: null,
    flameMeter: null, streakRing: null, heatGlow: null, statsChip: null,
    deathScrim: null, revengePlate: null, deathCounter: null,
    matchWipe: null, matchSummary: null, mvpCrown: null, winRibbon: null,
    reactiveBorder: null, lockVictory: null,
    stinger: null, lastStingerAt: -Infinity, soundManifest: null, soundManifestLoading: false,
    chatPredict: null, bounty: null, clutch: null,
  };

  function takeover(d) {
    const pr = d.params || {};
    const maxMs = budget(d);
    if (state.takeover) out(state.takeover, 300);
    const w = el('div', 'a6'); state.takeover = w;
    // the camera box stays clear: no dim, bar or word over it (a hole in the takeover, even-odd)
    const cam = d.camera && Array.isArray(d.camera[V ? 'v' : 'h']) ? d.camera[V ? 'v' : 'h'][0] : null;
    if (Array.isArray(cam) && cam.length === 4 && cam.every((x) => typeof x === 'number' && x >= 0 && x <= 1)) {
      const pc = (x) => (x * 100).toFixed(2) + '%';
      const x0 = pc(cam[0]), y0 = pc(cam[1]), x1 = pc(Math.min(1, cam[0] + cam[2])), y1 = pc(Math.min(1, cam[1] + cam[3]));
      w.style.clipPath = 'polygon(evenodd, 0 0, 100% 0, 100% 100%, 0 100%, 0 0, ' + x0 + ' ' + y0 + ', ' + x0 + ' ' + y1 + ', ' + x1 + ' ' + y1 + ', ' + x1 + ' ' + y0 + ', ' + x0 + ' ' + y0 + ')';
      hole = cam.slice();
    } else hole = null;
    const dim = el('div', 'dim', null, w);
    const lt = el('div', 'lb t', null, w), lb = el('div', 'lb b', null, w);
    const word = str(d.word, 24, 'KILL CHAIN');
    const o = el('div', 'w out', word, w);
    const f = el('div', 'w fill gold-text', word, w);
    const cap = el('div', 'cap', str(d.caption, 32, str(pr.caption, 32, '')), w);
    // a long medal name shrinks to fit 92 % of the canvas width
    const max = root.clientWidth * 0.92;
    if (o.offsetWidth > max) { const fs = parseFloat(getComputedStyle(o).fontSize) * max / o.offsetWidth; o.style.fontSize = f.style.fontSize = fs + 'px'; }
    const bar = num(pr.barPct, 0, 20, 11) + '%';
    lt.style.height = lb.style.height = bar;
    anim(dim, [{ opacity: 0 }, { opacity: 0.55 }], 250);
    anim(lt, [{ transform: 'translateY(-100%)' }, { transform: 'none' }], 300);
    anim(lb, [{ transform: 'translateY(100%)' }, { transform: 'none' }], 300);
    anim(o, [{ opacity: 0, transform: 'translate(-50%,-50%) scale(1.25)' }, { opacity: 1, transform: 'translate(-50%,-50%) scale(1)' }], 420);
    // lab: fill 460 ms after 260 ms, caption 350 ms after 520 ms; both end by 600 ms here (entrance rule)
    anim(f, [{ clipPath: 'inset(0 100% 0 0)' }, { clipPath: 'inset(0 0% 0 0)' }], 440, { delay: 140 });
    anim(cap, [{ opacity: 0 }, { opacity: 1 }], 340, { delay: 240 });
    const peak = num(pr.flashPeak, 0, 0.3, 0.22);
    if (peak > 0) after(300, () => flash(rgb.a, peak, 260));
    const h = cv.height, wd = cv.width, n = num(pr.streaks, 0, 80, 40) | 0;
    const showMs = Math.min(num(pr.showMs, 1200, 3000, 1950), maxMs - 360);
    // the streaks (0.7 s each) start inside the hold and are gone before the exit ends
    const gap = n > 1 ? Math.min(35, Math.max(0, maxMs - 360 - 700) / (n - 1)) : 0;
    for (let i = 0; i < n; i++) after(i * gap, () => p({ t: 'streak', x: wd + rnd(0, wd * 0.2), y: rnd(h * 0.12, h * 0.88), vx: -rnd(1.8, 3.2) * wd, vy: 0, len: 0.06, w: rnd(1, 2.4) * (h / 540), c: pick([rgb.text, rgb.a]), max: 0.7, a: 0.5 }));
    after(showMs, () => { if (state.takeover !== w) return; state.takeover = null; out(w, 350); after(360, () => { if (!state.takeover) hole = null; }); });
  }

  const REPLAY_SRC = /^\/_ujwalam\/livefx-replay\/[a-f0-9]{16}$/;
  function replay(d) {
    const pr = d.params || {};
    if (!REPLAY_SRC.test(d.src || '')) return;
    const maxMs = budget(d), t0 = now();
    if (state.replay) { const old = state.replay; const ov = old.querySelector('video'); if (ov) ov.pause(); out(old, 300); }
    const box = el('div', 'pip'); state.replay = box;
    const v = el('video', null, null, box);
    v.muted = true; v.playsInline = true; v.preload = 'auto';
    const rate = num(pr.rate, 0.25, 1, 0.5), showMs = num(pr.showMs, 1000, 8000, 4000), lead = num(pr.leadSec, 0, 10, 1.5);
    const rec = el('div', 'rec', str(pr.tag, 16, 'REPLAY'), box);
    el('div', 'spd', rate + 'x', box);
    const prog = el('div', 'prog', null, box);
    let shown = false;
    const show = () => {
      if (shown || state.replay !== box) return;
      // the hold fits what is left of the guard's time: entrance and hold, then 400 ms, then a 320 ms exit
      const hold = Math.min(showMs, maxMs - (now() - t0) - 400 - 330);
      if (hold < 1000) { state.replay = null; remove(box); return; }
      shown = true;
      v.playbackRate = rate; v.play().catch(() => {});
      anim(box, [{ opacity: 0, transform: 'translateX(20%) scale(.92)' }, { opacity: 1, transform: 'none' }], 380);
      anim(rec, [{ transform: 'translateX(-100%)' }, { transform: 'none' }], 300, { delay: 200 });
      track(prog.animate([{ width: '0%' }, { width: '100%' }], { duration: hold, fill: 'forwards', easing: 'linear' }));
      after(hold + 400, () => { if (state.replay !== box) return; state.replay = null; v.pause(); out(box, 320, [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateX(12%)' }]); });
    };
    box.style.opacity = '0';
    // a file the page cannot play (or no picture within SEEK_WAIT) is skipped: nothing shows
    const give = after(SEEK_WAIT, () => { if (!shown && state.replay === box) { state.replay = null; remove(box); } });
    v.addEventListener('error', () => { if (!shown && state.replay === box) { state.replay = null; remove(box); } }, { once: true });
    v.addEventListener('loadedmetadata', () => {
      const back = num(d.backSec, 0, 600, 0);
      const dur = Number.isFinite(v.duration) ? v.duration : 0;
      v.currentTime = Math.max(0, dur - back - lead);
    }, { once: true });
    v.addEventListener('seeked', () => { give.at = Infinity; show(); }, { once: true });
    if (MANUAL && d.test === true) show(); // flash test: the box without a file
    else v.src = d.src;
  }

  function voice(d) {
    const pr = d.params || {};
    const word = str(d.word, 32, '');
    if (!word) return;
    const maxMs = budget(d);
    if (state.voice) { const old = state.voice; state.voice = null; out(old.w, 250); out(old.cap, 250); }
    const w = el('div', 'f4');
    const chars = [...word];
    // lab stagger 35 ms per letter; a long word staggers less so the last letter lands by 600 ms
    const stagger = Math.min(num(pr.staggerMs, 0, 80, 35), chars.length > 1 ? (ENTER_MAX - 380) / (chars.length - 1) : 0);
    chars.forEach((ch, i) => {
      const sp = el('span', i % 2 ? 'gold-text' : 'hot-text', ch === ' ' ? ' ' : ch, w);
      anim(sp, [{ opacity: 0, transform: 'translateY(60%) rotate(' + rnd(-25, 25) + 'deg) scale(1.4)' }, { opacity: 1, transform: 'none' }], 360, { delay: i * stagger, easing: 'cubic-bezier(.3,1.4,.5,1)' });
    });
    const cap = el('div', 'f4cap', str(pr.caption, 32, ''));
    anim(cap, [{ opacity: 0 }, { opacity: 0.85 }], 300, { delay: 250 });
    const me = { w, cap }; state.voice = me;
    after(Math.min(num(pr.showMs, 800, 3000, 1800), maxMs - 310), () => {
      if (state.voice !== me) return; state.voice = null;
      out(w, 300, [{ opacity: 1, transform: 'translate(-50%,-50%)' }, { opacity: 0, transform: 'translate(-50%,-70%)' }]);
      out(cap, 250);
    });
  }

  function hypeBox(pr) {
    if (state.hype) return state.hype;
    const box = el('div', 'g2');
    const hd = el('div', 'hd', null, box);
    const hl = el('span', null, '', hd); el('span', null, str(pr.sub, 24, ''), hd);
    const tr = el('div', 'tr', null, box);
    const fill = el('i', null, null, tr);
    const sh = el('div', 'sh', null, tr);
    const shimmer = track(sh.animate([{ left: '-15%' }, { left: '110%' }], { duration: 2200, iterations: Infinity, easing: 'ease-in-out' }));
    if (brake >= 2 && !MANUAL) shimmer.pause();
    anim(box, [{ opacity: 0 }, { opacity: 1 }], 300);
    state.hype = { box, hl, fill, shimmer, v: 0, title: str(pr.title, 24, 'HYPE LEVEL') };
    return state.hype;
  }
  function hypeState(d) {
    if (d.off === true || !(num(d.value, 0, 100, 0) > 0)) {
      if (state.hype) { const b = state.hype.box; state.hype = null; out(b, 300); }
      return;
    }
    const pr = d.params || {};
    const s = hypeBox(pr);
    const v = num(d.value, 0, 100, 0);
    s.hl.textContent = s.title + ' ' + (num(d.level, 1, 999, 1) | 0);
    if (v !== s.v) { anim(s.fill, [{ width: s.v + '%' }, { width: v + '%' }], 400, { fill: 'forwards' }); s.v = v; }
    if (d.kill === true) anim(s.fill, [{ filter: 'brightness(2)' }, { filter: 'brightness(1)' }], 500, { fill: 'none' });
  }
  function hypeLevel(d) {
    const pr = d.params || {};
    const s = hypeBox(pr);
    const lvl = num(d.level, 1, 999, 2) | 0;
    s.hl.textContent = s.title + ' ' + lvl;
    const L = el('div', 'lvl hot-text', s.title + ' ' + lvl, s.box);
    anim(L, [{ opacity: 0, transform: 'translateX(-50%) scale(1.6)' }, { opacity: 1, transform: 'translateX(-50%) scale(1)' }], 380);
    after(Math.min(1600, budget(d) - 310), () => out(L, 300));
    const peak = num(pr.flashPeak, 0, 0.3, 0.2);
    if (peak > 0) flash(rgb.hot, peak, 300);
    sparkBurst(cv.width / 2, cv.height * 0.9, num(pr.sparks, 0, 80, 50) | 0, 1);
  }

  const IMAGE = /^[a-z0-9][a-z0-9._-]{0,79}\.(png|jpe?g|gif|webp)$/;
  const imgCache = new Map();
  function image(name) {
    if (!IMAGE.test(name)) return null;
    if (!imgCache.has(name)) { const im = new Image(); im.src = '/_ujwalam/element-images/' + name; imgCache.set(name, im); }
    const im = imgCache.get(name);
    return im.complete && im.naturalWidth ? im : null;
  }
  function fountain(d) {
    const pr = d.params || {};
    const glyphs = (Array.isArray(pr.glyphs) ? pr.glyphs : []).filter((x) => typeof x === 'string' && x && x.length <= 8).slice(0, 16);
    const images = (Array.isArray(pr.images) ? pr.images : []).filter((x) => typeof x === 'string').slice(0, 8);
    for (const n of images) image(n); // start loading
    if (!glyphs.length && !images.length) return;
    // the last glyph (up to 1.9 s in the air) lands inside the guard's time
    const n = num(pr.count, 8, 80, 52) | 0, every = Math.min(num(pr.everyMs, 10, 60, 22), Math.max(0, budget(d) - 1910) / n);
    // lab x .18 / .82; H uses .26 / .74 so the H camera (bottom left) stays clear
    const xl = V ? 0.18 : 0.26;
    for (let i = 0; i < n; i++) after(i * every, () => {
      const H = cv.height, W = cv.width;
      const left = i % 2 === 0, x = W * (left ? xl : 1 - xl), sz = rnd(26, 46) * (H / 540);
      const im = images.length && (!glyphs.length || Math.random() < 0.5) ? image(pick(images)) : null;
      const txt = pick(glyphs.length ? glyphs : ['GG']);
      const ascii = txt.length > 1 && txt.charCodeAt(0) < 128;
      p({ t: 'glyph', x: x + rnd(-W * 0.03, W * 0.03), y: H * 1.02, vx: (left ? 1 : -1) * rnd(0.05, 0.28) * H, vy: -rnd(1.0, 1.55) * H, g: H * 1.5, max: rnd(1.4, 1.9),
        img: im, text: txt, size: im ? sz * 1.3 : sz, font: '900 ' + Math.round(sz) + 'px Bahnschrift, "Segoe UI Emoji", sans-serif',
        fill: ascii ? pick([rgb.a, rgb.text, rgb.c]) : rgb.text, rot: rnd(-0.3, 0.3), vrot: rnd(-1.5, 1.5), drag: 0.995, a: 1 });
    });
  }

  function arcs(d) {
    const pr = d.params || {};
    if (state.arcs) return;
    state.arcs = true;
    const nArcs = num(pr.arcs, 2, 12, 6) | 0, nPts = num(pr.points, 6, 24, 14) | 0;
    const jitter = num(pr.jitterMs, 30, 120, 50) / 1000;
    let up = num(pr.upMs, 50, 400, 120) / 1000, down = num(pr.downMs, 200, 1000, 600) / 1000;
    const fit = Math.min(1, (budget(d) - 40) / 1000 / (up + down)); // up and down shrink to fit the guard's time
    up *= fit; down *= fit;
    let t = 0, jt = 0, list = [];
    const mk = () => {
      const W = cv.width, H = cv.height, res = [];
      for (let i = 0; i < nArcs; i++) {
        const side = i % 4, len = rnd(0.15, 0.35), st = rnd(0, 1 - len), pts = [], m = H * 0.012;
        for (let j = 0; j <= nPts; j++) {
          const u = st + len * j / nPts, o = rnd(0, m * 2.4);
          if (side === 0) pts.push([u * W, o]); else if (side === 1) pts.push([W - o, u * H]); else if (side === 2) pts.push([u * W, H - o]); else pts.push([o, u * H]);
        }
        res.push(pts);
      }
      return res;
    };
    draw = (gg, dt) => {
      t += dt; jt += dt; if (jt > jitter || !list.length) { jt = 0; list = mk(); }
      const env = t < up ? t / up : Math.max(0, 1 - (t - up) / down);
      gg.lineJoin = 'round';
      for (const pass of [[8, 'rgba(' + rgb.arc + ',' + 0.35 * env + ')'], [2.2, 'rgba(' + rgb.text + ',' + 0.95 * env + ')']]) {
        gg.lineWidth = pass[0] * (cv.height / 540); gg.strokeStyle = pass[1];
        for (const a of list) { gg.beginPath(); a.forEach((pt, i) => (i ? gg.lineTo(pt[0], pt[1]) : gg.moveTo(pt[0], pt[1]))); gg.stroke(); }
      }
      if (t > up + down + 0.03) { draw = null; state.arcs = false; }
    };
  }

  // ---------- Wave 3a effects (D504) ----------
  function killSlam(d) {
    const pr = d.params || {};
    const maxMs = budget(d);
    if (state.killSlam) out(state.killSlam, 260);
    const box = el('div', 'a1'); state.killSlam = box;
    el('span', 'kword gold-text', str(d.word, 24, 'ELIMINATION'), box);
    const pts = num(d.points, 0, 9999, 100) | 0;
    if (pts > 0) el('span', 'kpts', '+' + pts, box);
    anim(box, [{ opacity: 0, transform: 'translateX(-50%) translateY(-40%) skewX(-10deg) scale(1.18)' }, { opacity: 1, transform: 'translateX(-50%) skewX(-10deg) scale(1)' }], 340);
    const hold = Math.min(num(pr.showMs, 700, 2500, 1300), maxMs - 340);
    after(hold, () => { if (state.killSlam !== box) return; state.killSlam = null; out(box, 300); });
  }

  function sparkHit(d) {
    const pr = d.params || {};
    const maxMs = budget(d);
    if (state.sparkHit) out(state.sparkHit, 220);
    const box = el('div', 'a4'); state.sparkHit = box;
    for (const cls of ['t1', 't2', 't3', 't4']) el('div', 'hm ' + cls, null, box);
    const pts = num(d.points, 0, 9999, 100) | 0;
    if (pts > 0) el('div', 'pts', '+' + pts, box);
    anim(box, [{ opacity: 0, transform: 'translate(-50%,-50%) scale(1.5)' }, { opacity: 1, transform: 'translate(-50%,-50%) scale(1)' }], 200);
    const n = num(pr.sparks, 4, 48, 24) | 0;
    const h = cv.height, cx = cv.width / 2, cy = cv.height / 2;
    const pal = [rgb.a, rgb.text, rgb.hot];
    for (let i = 0; i < n; i++) {
      const a = rnd(0, Math.PI * 2), sp = rnd(0.25, 0.95) * h;
      p({ t: 'spark', x: cx, y: cy, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, max: rnd(0.25, 0.55), w: rnd(1.2, 2.2) * (h / 540), c: pick(pal), drag: 0.88, g: h * 0.25, len: 0.03 });
    }
    const hold = Math.min(num(pr.showMs, 400, 1200, 550), maxMs - 300);
    after(hold, () => { if (state.sparkHit !== box) return; state.sparkHit = null; out(box, 260); });
  }

  function medalMirror(d) {
    const pr = d.params || {};
    const maxMs = budget(d);
    if (state.medalMirror) out(state.medalMirror, 280);
    const box = el('div', 'a5'); state.medalMirror = box;
    el('div', 'mcap', str(pr.caption, 32, 'MEDAL'), box);
    el('div', 'mword gold-text', str(d.medal, 28, 'MEDAL'), box);
    anim(box, [{ opacity: 0, transform: 'translate(-50%,-50%) scale(1.3)' }, { opacity: 1, transform: 'translate(-50%,-50%) scale(1)' }], 380);
    const hold = Math.min(num(pr.showMs, 900, 2800, 1700), maxMs - 340);
    after(hold, () => { if (state.medalMirror !== box) return; state.medalMirror = null; out(box, 300); });
  }

  function flameMeter(d) {
    if (d.off === true) {
      if (state.flameMeter) { const old = state.flameMeter; state.flameMeter = null; out(old, 240); }
      return;
    }
    const pr = d.params || {};
    const maxMs = budget(d);
    if (state.flameMeter) out(state.flameMeter, 240);
    const box = el('div', 'b1'); state.flameMeter = box;
    const streak = num(d.streak, 0, 999, 1) | 0;
    const maxS = num(pr.maxStreak, 3, 30, 10);
    const shatter = d.shatter === true;
    const hd = el('div', 'bhd', null, box);
    el('span', null, shatter ? 'STREAK BROKEN' : 'STREAK FLAME', hd);
    el('span', null, shatter ? '0' : String(streak) + 'X', hd);
    const tr = el('div', 'btr', null, box);
    const fill = el('div', 'bfill', null, tr);
    const pct = shatter ? 0 : Math.min(100, Math.round((streak / maxS) * 100));
    anim(box, [{ opacity: 0, transform: V ? 'translateX(-50%) translateY(20%)' : 'translateY(20%)' }, { opacity: 1, transform: V ? 'translateX(-50%)' : 'none' }], 300);
    anim(fill, [{ width: shatter ? '100%' : '0%' }, { width: pct + '%' }], 420, { fill: 'forwards' });
    if (shatter && brake < 2) {
      const rx = V ? cv.width * 0.5 : cv.width * 0.82, ry = V ? cv.height * 0.82 : cv.height * 0.88;
      for (let i = 0; i < 14; i++) {
        const a = rnd(0, Math.PI * 2), sp = rnd(0.15, 0.55) * cv.height;
        p({ t: 'spark', x: rx, y: ry, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, max: rnd(0.3, 0.65), w: 2, c: pick([rgb.hot, rgb.a]), drag: 0.9, g: cv.height * 0.5, len: 0.03 });
      }
    }
    const hold = Math.min(num(pr.showMs, 800, 4000, 1200), maxMs - 340);
    after(hold, () => { if (state.flameMeter !== box) return; state.flameMeter = null; out(box, 300); });
  }

  function streakRing(d) {
    const pr = d.params || {};
    const maxMs = budget(d);
    if (state.streakRing) out(state.streakRing, 260);
    const box = el('div', 'b3'); state.streakRing = box;
    el('div', 'snum hot-text', String(num(d.streak, 1, 999, 3) | 0), box);
    el('div', 'scap', str(pr.caption, 24, 'STREAK'), box);
    anim(box, [{ opacity: 0, transform: 'scale(.45) rotate(-18deg)' }, { opacity: 1, transform: 'scale(1) rotate(0deg)' }], 420);
    const hold = Math.min(num(pr.showMs, 1000, 3500, 1800), maxMs - 340);
    after(hold, () => { if (state.streakRing !== box) return; state.streakRing = null; out(box, 300); });
  }

  function heatGlow(d) {
    if (d.off === true) {
      if (state.heatGlow) { const old = state.heatGlow; state.heatGlow = null; out(old, 300); }
      return;
    }
    const pr = d.params || {};
    const maxMs = budget(d);
    if (state.heatGlow) out(state.heatGlow, 260);
    const box = el('div', 'b4'); state.heatGlow = box;
    const peak = Math.min(0.65, 0.25 + num(d.level, 0, 1, 0.4) * 0.4);
    anim(box, [{ opacity: 0 }, { opacity: peak }], 480);
    const hold = Math.min(num(pr.showMs, 800, 3000, 1400), maxMs - 360);
    after(hold, () => { if (state.heatGlow !== box) return; state.heatGlow = null; out(box, 340); });
  }

  function statsChip(d) {
    if (d.off === true) {
      if (state.statsChip) { const old = state.statsChip; state.statsChip = null; out(old, 280); }
      return;
    }
    const pr = d.params || {};
    const maxMs = budget(d);
    if (state.statsChip) out(state.statsChip, 220);
    const box = el('div', 'b5'); state.statsChip = box;
    const k = num(d.kills, 0, 9999, 0) | 0, de = num(d.deaths, 0, 9999, 0) | 0;
    const kd = (de > 0 ? k / de : k).toFixed(2);
    const best = num(d.bestStreak, 0, 999, 0) | 0;
    const lbl = str(pr.label, 24, '');
    if (lbl) el('span', 'st-lbl', lbl, box);
    el('span', null, 'K ', box); el('span', 'st-val', String(k), box);
    el('span', null, 'D ', box); el('span', 'st-val', String(de), box);
    el('span', null, 'K/D ', box); el('span', 'st-val', kd, box);
    el('span', null, 'BEST ', box); el('span', 'st-val', String(best), box);
    anim(box, [{ opacity: 0, transform: 'translateY(-30%)' }, { opacity: 1, transform: 'none' }], 280);
    const hold = Math.min(num(pr.showMs, 700, 3000, 1000), maxMs - 340);
    after(hold, () => { if (state.statsChip !== box) return; state.statsChip = null; out(box, 300); });
  }

  function deathScrim(d) {
    const pr = d.params || {};
    const maxMs = budget(d);
    if (state.deathScrim) out(state.deathScrim, 260);
    const box = el('div', 'c1'); state.deathScrim = box;
    const scrim = el('div', 'scrim', null, box);
    const stamp = el('div', 'stamp', str(d.word, 24, str(pr.word, 24, 'ELIMINATED')), box);
    anim(scrim, [{ opacity: 0 }, { opacity: 0.42 }], 360);
    anim(stamp, [{ opacity: 0, transform: 'translate(-50%,-50%) rotate(-8deg) scale(1.45)' }, { opacity: 1, transform: 'translate(-50%,-50%) rotate(-4deg) scale(1)' }], 320, { delay: 80 });
    const hold = Math.min(num(pr.showMs, 1000, 3500, 2000), maxMs - 360);
    after(hold, () => { if (state.deathScrim !== box) return; state.deathScrim = null; out(box, 340); });
  }

  function revengePlate(d) {
    const pr = d.params || {};
    const maxMs = budget(d);
    if (state.revengePlate) out(state.revengePlate, 260);
    const box = el('div', 'c3'); state.revengePlate = box;
    el('div', 'rcap', str(pr.caption, 32, 'PAYBACK'), box);
    el('div', 'rword hot-text', str(d.label, 24, 'REVENGE'), box);
    anim(box, [{ opacity: 0, transform: 'translate(-50%,-50%) skewX(-8deg) scale(1.28)' }, { opacity: 1, transform: 'translate(-50%,-50%) skewX(-8deg) scale(1)' }], 340);
    const hold = Math.min(num(pr.showMs, 900, 3000, 1700), maxMs - 340);
    after(hold, () => { if (state.revengePlate !== box) return; state.revengePlate = null; out(box, 300); });
  }

  function deathCounter(d) {
    const pr = d.params || {};
    const maxMs = budget(d);
    if (state.deathCounter) out(state.deathCounter, 240);
    const box = el('div', 'c5'); state.deathCounter = box;
    el('span', null, str(pr.label, 24, 'DEATHS'), box);
    el('span', 'dnum', String(num(d.deaths, 0, 9999, 1) | 0), box);
    const fc = num(d.fCount, 0, 9999, 0) | 0;
    const fEl = el('span', 'fnum', fc > 0 ? 'F x' + fc : '', box);
    box._fEl = fEl;
    anim(box, [{ opacity: 0, transform: 'translateX(20%)' }, { opacity: 1, transform: 'none' }], 300);
    const hold = Math.min(num(pr.showMs, 1000, 4000, 2200), maxMs - 340);
    after(hold, () => { if (state.deathCounter !== box) return; state.deathCounter = null; out(box, 300); });
  }

  function deathF(d) {
    if (brake >= 2) return;
    const fc = num(d.fCount, 1, 9999, 1) | 0;
    if (state.deathCounter && state.deathCounter._fEl) state.deathCounter._fEl.textContent = 'F x' + fc;
    const H = cv.height, W = cv.width, sz = rnd(24, 38) * (H / 540);
    const bx = V ? W * 0.25 : W * 0.85, by = V ? H * 0.7 : H * 0.76;
    p({ t: 'glyph', x: bx + rnd(-W * 0.04, W * 0.04), y: by, vx: rnd(-0.08, 0.08) * H, vy: -rnd(0.35, 0.65) * H, g: H * 0.2, max: rnd(0.8, 1.3),
      text: 'F', size: sz, font: '900 ' + Math.round(sz) + 'px Bahnschrift, sans-serif', fill: rgb.c, rot: rnd(-0.2, 0.2), vrot: rnd(-0.8, 0.8), drag: 0.98, a: 1 });
  }

  function matchWipe(d) {
    const pr = d.params || {};
    const maxMs = budget(d);
    if (state.matchWipe) out(state.matchWipe, 280);
    const loss = d.outcome === 'loss';
    const box = el('div', 'd2' + (loss ? ' loss' : '')); state.matchWipe = box;
    el('div', 'mword ' + (loss ? 'hot-text' : 'gold-text'), str(d.word, 24, loss ? 'DEFEAT' : 'VICTORY'), box);
    anim(box, [{ clipPath: 'inset(0 100% 0 0)', opacity: 0.2 }, { clipPath: 'inset(0 0% 0 0)', opacity: 1 }], 440);
    const hold = Math.min(num(pr.showMs, 1200, 3500, 2200), maxMs - 360);
    after(hold, () => { if (state.matchWipe !== box) return; state.matchWipe = null; out(box, 340); });
  }

  function matchSummary(d) {
    const pr = d.params || {};
    const maxMs = budget(d);
    if (state.matchSummary) out(state.matchSummary, 280);
    const box = el('div', 'd3'); state.matchSummary = box;
    el('div', 'stitle', str(pr.title, 32, 'MATCH SUMMARY'), box);
    const grid = el('div', 'sgrid', null, box);
    const k = num(d.kills, 0, 9999, 0) | 0, de = num(d.deaths, 0, 9999, 0) | 0;
    const bs = num(d.bestStreak, 0, 999, 0) | 0;
    const w = num(d.wins, 0, 999, 0) | 0, l = num(d.losses, 0, 999, 0) | 0;
    const cells = [['KILLS', String(k)], ['DEATHS', String(de)], ['BEST', String(bs)], ['W-L', w + '-' + l]];
    for (const [label, val] of cells) {
      const c = el('div', 'scell', null, grid);
      el('div', 'sv gold-text', val, c);
      el('div', 'sk', label, c);
    }
    anim(box, [{ opacity: 0, transform: 'translate(-50%,-42%)' }, { opacity: 1, transform: 'translate(-50%,-50%)' }], 400);
    const hold = Math.min(num(pr.showMs, 2000, 7000, 4400), maxMs - 360);
    after(hold, () => { if (state.matchSummary !== box) return; state.matchSummary = null; out(box, 340); });
  }

  function mvpCrown(d) {
    const pr = d.params || {};
    const maxMs = budget(d);
    if (state.mvpCrown) out(state.mvpCrown, 280);
    const box = el('div', 'd4'); state.mvpCrown = box;
    const cam = d.camera && Array.isArray(d.camera[V ? 'v' : 'h']) ? d.camera[V ? 'v' : 'h'][0] : null;
    if (Array.isArray(cam) && cam.length === 4 && cam.every((x) => typeof x === 'number' && x >= 0 && x <= 1)) {
      const cxRaw = cam[0] + cam[2] / 2;
      const cx = V ? Math.max(0.56, Math.min(0.88, cxRaw)) : Math.max(0.08, Math.min(0.92, cxRaw));
      const cy = cam[1] >= 0.14 ? Math.max(0.06, cam[1] - 0.06) : Math.min(0.9, cam[1] + cam[3] + 0.03);
      box.style.left = (cx * 100).toFixed(2) + '%';
      box.style.top = (cy * 100).toFixed(2) + '%';
    }
    el('div', 'crown', '\u265B', box);
    el('div', 'mlbl gold-text', str(pr.label, 16, 'MVP'), box);
    anim(box, [{ opacity: 0, transform: 'translate(-50%,-80%) scale(.7)' }, { opacity: 1, transform: 'translate(-50%,-50%) scale(1)' }], 420);
    const hold = Math.min(num(pr.showMs, 1500, 5000, 2800), maxMs - 360);
    after(hold, () => { if (state.mvpCrown !== box) return; state.mvpCrown = null; out(box, 340); });
  }

  function winRibbon(d) {
    const pr = d.params || {};
    const maxMs = budget(d);
    if (state.winRibbon) out(state.winRibbon, 260);
    const box = el('div', 'd5'); state.winRibbon = box;
    const w = num(d.wins, 0, 999, 0) | 0, l = num(d.losses, 0, 999, 0) | 0;
    el('span', null, str(pr.label, 24, 'RECORD') + ' ' + w + 'W - ' + l + 'L', box);
    const dots = el('div', 'rdots', null, box);
    const res = Array.isArray(d.results) ? d.results.slice(-10) : [];
    for (const r of res) el('span', 'rdot' + (r === 'L' ? ' l' : ''), null, dots);
    anim(box, [{ opacity: 0, transform: 'translateX(-50%) translateY(-40%)' }, { opacity: 1, transform: 'translateX(-50%)' }], 320);
    const hold = Math.min(num(pr.showMs, 1500, 6000, 3200), maxMs - 340);
    after(hold, () => { if (state.winRibbon !== box) return; state.winRibbon = null; out(box, 300); });
  }

  function reactiveBorder(d) {
    const pr = d.params || {};
    const maxMs = budget(d);
    if (state.reactiveBorder) out(state.reactiveBorder, 240);
    const st = d.state === 'death' ? 'death' : d.state === 'win' ? 'win' : 'kill';
    const box = el('div', 'h1 ' + st); state.reactiveBorder = box;
    box.style.borderWidth = num(pr.widthPx, 2, 10, 4) + 'px';
    anim(box, [{ opacity: 0 }, { opacity: 0.85 }], 260);
    const hold = Math.min(num(pr.showMs, 600, 2500, 1100), maxMs - 360);
    after(hold, () => { if (state.reactiveBorder !== box) return; state.reactiveBorder = null; out(box, 340); });
  }

  function emberAtmo(d) {
    const pr = d.params || {};
    const maxMs = budget(d);
    const n = num(pr.count, 6, 40, 18) | 0;
    const every = Math.min(45, Math.max(0, maxMs - 1400) / Math.max(1, n));
    for (let i = 0; i < n; i++) after(i * every, () => {
      const H = cv.height, W = cv.width;
      const side = i % 2 === 0;
      const x = side ? rnd(W * 0.01, W * 0.1) : rnd(W * 0.9, W * 0.99);
      p({ t: 'dot', x, y: H * rnd(0.75, 1.02), vx: (side ? 1 : -1) * rnd(0.01, 0.04) * W, vy: -rnd(0.25, 0.55) * H,
        g: -H * 0.04, max: rnd(0.7, 1.3), size: rnd(3, 8) * (H / 540), c: pick([rgb.hot, rgb.a]), drag: 0.99, a: 0.85 });
    });
  }

  function lockVictory(d) {
    const pr = d.params || {};
    const maxMs = budget(d);
    if (state.lockVictory) out(state.lockVictory, 260);
    const vic = d.mode === 'victory';
    const box = el('div', 'h4' + (vic ? ' vic' : '')); state.lockVictory = box;
    if (vic) {
      const sw = el('div', 'sweep', null, box);
      anim(box, [{ opacity: 0 }, { opacity: 1 }], 340);
      anim(sw, [{ left: '-25%' }, { left: '115%' }], 580);
    } else {
      for (const cls of ['tl', 'tr', 'bl', 'br']) el('div', 'brk ' + cls, null, box);
      anim(box, [{ opacity: 0, transform: 'scale(1.06)' }, { opacity: 1, transform: 'scale(1)' }], 240);
    }
    const baseHold = vic ? num(pr.victoryMs, 1000, 2800, 1800) : num(pr.lockMs, 500, 1800, 900);
    const hold = Math.min(baseHold, maxMs - 360);
    after(hold, () => { if (state.lockVictory !== box) return; state.lockVictory = null; out(box, 340); });
  }

  // ---------- Wave 3b, 4, 5 effects (D506) ----------
  const SOUND_PREFIX = /^\/_ujwalam\/kill-sounds\/[A-Za-z0-9][A-Za-z0-9._-]{0,115}\.(ogg|wav|mp3)$/i;
  const STINGER_VOL_MAX = 0.55;
  function ensureStingerAudio() {
    if (!state.stinger && typeof Audio === 'function') {
      const a = new Audio();
      a.preload = 'auto';
      state.stinger = a;
    }
    return state.stinger;
  }
  function stopStinger() {
    if (!state.stinger) return;
    try {
      state.stinger.pause();
      state.stinger.currentTime = 0;
      state.stinger.removeAttribute('src');
      state.stinger.load();
    } catch (e) { /* ignore */ }
  }
  function loadSoundManifest() {
    if (MANUAL || V || state.soundManifest || state.soundManifestLoading || typeof fetch !== 'function') return;
    state.soundManifestLoading = true;
    fetch('/_ujwalam/kill-sounds/manifest.json').then((r) => (r.ok ? r.json() : null)).then((m) => {
      if (m && m.groups && typeof m.groups === 'object') state.soundManifest = m.groups;
    }).catch(() => {}).finally(() => { state.soundManifestLoading = false; });
  }
  function killStinger(d) {
    // Play audio on H canvas only so an H+V stream never plays two overlapping copies
    if (V || brake >= 2) return;
    const pr = d.params || {};
    const cd = num(pr.cooldownMs, 200, 3000, 450);
    const t = now();
    if (t - state.lastStingerAt < cd) return;
    let url = typeof d.url === 'string' ? d.url : '';
    if (!url && typeof d.group === 'string') {
      loadSoundManifest();
      const list = state.soundManifest && Array.isArray(state.soundManifest[d.group]) ? state.soundManifest[d.group] : [];
      if (list.length) url = String(pick(list).url || '');
    }
    if (!SOUND_PREFIX.test(url)) return;
    state.lastStingerAt = t;
    if (MANUAL) return; // headless flash test: audio-only stinger draws nothing
    const a = ensureStingerAudio();
    if (!a) return;
    try {
      a.pause();
      a.currentTime = 0;
      a.volume = Math.min(STINGER_VOL_MAX, num(d.volume, 0, STINGER_VOL_MAX, num(pr.volume, 0, STINGER_VOL_MAX, 0.3)));
      a.src = url;
      const pPlay = a.play();
      if (pPlay && typeof pPlay.catch === 'function') pPlay.catch(() => {});
    } catch (e) { /* autoplay or audio unavailable */ }
  }

  function chatPredict(d) {
    const pr = d.params || {};
    const maxMs = budget(d);
    const resolved = d.state === 'resolved';
    const total = num(d.total, 0, 99999, 0) | 0;
    const winPct = num(d.winPct, 0, 100, 50) | 0;
    const lossPct = num(d.lossPct, 0, 100, 100 - winPct) | 0;
    const lblText = str(pr.label, 24, 'CHAT PREDICT');
    const rightText = resolved ? (d.outcome === 'loss' ? 'LOSS' : 'WIN') : (total + ' VOTES');
    let cur = state.chatPredict;
    if (!cur) {
      const box = el('div', 'g1');
      const hd = el('div', 'phd', null, box);
      const lblEl = el('span', null, lblText, hd);
      const resEl = el('span', null, rightText, hd);
      const bar = el('div', 'pbar', null, box);
      const wf = el('div', 'pwin', null, bar);
      const ft = el('div', 'pft', null, box);
      const wEl = el('span', null, '', ft);
      const lEl = el('span', 'ploss', '', ft);
      anim(box, [{ opacity: 0, transform: 'translateX(-16%)' }, { opacity: 1, transform: 'none' }], 320);
      cur = { box, lblEl, resEl, wf, wEl, lEl, timer: null };
      state.chatPredict = cur;
    }
    cur.box.className = 'g1' + (resolved ? ' resolved' : '');
    cur.lblEl.textContent = lblText;
    cur.resEl.className = resolved ? 'pres' : '';
    cur.resEl.textContent = rightText;
    cur.wf.style.width = winPct + '%';
    cur.wEl.textContent = winPct + '% WIN';
    cur.lEl.textContent = lossPct + '% LOSS';
    if (cur.timer) cur.timer.at = Infinity;
    const hold = Math.min(num(pr.showMs, 1200, 6000, 3200), maxMs - 340);
    cur.timer = after(hold, () => { if (state.chatPredict !== cur) return; state.chatPredict = null; out(cur.box, 300); });
  }

  function bountyFx(d) {
    const pr = d.params || {};
    const maxMs = budget(d);
    const done = d.state === 'complete';
    const kills = num(d.kills, 0, 999, 0) | 0;
    const target = num(d.target, 1, 999, num(pr.targetKills, 2, 30, 5)) | 0;
    const boosts = num(d.boosts, 0, 9999, 0) | 0;
    const pct = Math.min(100, Math.round((kills / target) * 100));
    const lblText = done ? 'BOUNTY COMPLETE' : str(pr.label, 24, 'BOUNTY');
    let cur = state.bounty;
    if (!cur) {
      const box = el('div', 'g4');
      const hd = el('div', 'bnhd', null, box);
      const lblEl = el('span', null, lblText, hd);
      const cntEl = el('span', null, '', hd);
      const tr = el('div', 'bntr', null, box);
      const fill = el('div', 'bnfill', null, tr);
      const ft = el('div', 'bnft', null, box);
      const stEl = el('span', null, '', ft);
      const boostEl = el('span', 'bnboost', '', ft);
      anim(box, [{ opacity: 0, transform: 'translateX(-16%)' }, { opacity: 1, transform: 'none' }], 340);
      cur = { box, lblEl, cntEl, fill, stEl, boostEl, timer: null };
      state.bounty = cur;
    }
    cur.box.className = 'g4' + (done ? ' done' : '');
    cur.lblEl.textContent = lblText;
    cur.cntEl.textContent = kills + '/' + target;
    cur.fill.style.width = pct + '%';
    cur.stEl.textContent = done ? 'TARGET HIT' : 'KILL GOAL';
    cur.boostEl.textContent = boosts > 0 ? '+' + boosts + ' HYPE' : '';
    if (cur.timer) cur.timer.at = Infinity;
    const hold = Math.min(num(pr.showMs, 1200, 5000, 2800), maxMs - 340);
    cur.timer = after(hold, () => { if (state.bounty !== cur) return; state.bounty = null; out(cur.box, 300); });
  }

  function clutchFx(d) {
    const pr = d.params || {};
    const maxMs = budget(d);
    const enemies = num(d.enemies, 1, 10, 1) | 0;
    const lblText = str(pr.label, 20, 'CLUTCH');
    let cur = state.clutch;
    if (!cur) {
      const box = el('div', 'c4');
      const numEl = el('span', 'cnum hot-text', '1v' + enemies, box);
      const lblEl = el('span', 'clbl', lblText, box);
      anim(box, [{ opacity: 0, transform: 'translateY(-20%)' }, { opacity: 1, transform: 'none' }], 360);
      cur = { box, numEl, lblEl, timer: null };
      state.clutch = cur;
    }
    cur.numEl.textContent = '1v' + enemies;
    cur.lblEl.textContent = lblText;
    if (cur.timer) cur.timer.at = Infinity;
    const hold = Math.min(num(pr.showMs, 1500, 10000, 5600), maxMs - 340);
    cur.timer = after(hold, () => { if (state.clutch !== cur) return; state.clutch = null; out(cur.box, 300); });
  }

  // ---------- one cue ----------
  function budget(d) { return num(d.maxMs, 500, 20000, MAX_MS[d.effect] || 2000); }
  function setBrake(level) {
    brake = num(level, 0, 2, 0) | 0;
    const sh = state.hype && state.hype.shimmer;
    if (sh && !MANUAL) { if (brake >= 2) sh.pause(); else sh.play(); }
    if (brake >= 2) stopStinger();
    return true;
  }
  function stopEffect(effect) {
    if (effect === 'takeover' && state.takeover) { const o = state.takeover; state.takeover = null; out(o, 220); hole = null; }
    else if (effect === 'replay' && state.replay) { const o = state.replay; state.replay = null; const v = o.querySelector('video'); if (v) v.pause(); out(o, 220); }
    else if (effect === 'voice' && state.voice) { const o = state.voice; state.voice = null; out(o.w, 220); out(o.cap, 220); }
    else if ((effect === 'hype-state' || effect === 'hype-level') && state.hype) { const o = state.hype.box; state.hype = null; out(o, 220); }
    else if (effect === 'arcs') { draw = null; state.arcs = false; }
    else if (effect === 'kill-stinger') { stopStinger(); }
    else if (effect === 'chat-predict' && state.chatPredict) { const o = state.chatPredict; state.chatPredict = null; if (o.timer) o.timer.at = Infinity; out(o.box, 220); }
    else if (effect === 'bounty' && state.bounty) { const o = state.bounty; state.bounty = null; if (o.timer) o.timer.at = Infinity; out(o.box, 220); }
    else if (effect === 'clutch' && state.clutch) { const o = state.clutch; state.clutch = null; if (o.timer) o.timer.at = Infinity; out(o.box, 220); }
    else {
      const map = {
        'kill-slam': 'killSlam', 'spark-hit': 'sparkHit', 'medal-mirror': 'medalMirror',
        'flame-meter': 'flameMeter', 'streak-ring': 'streakRing', 'heat-glow': 'heatGlow', 'stats-chip': 'statsChip',
        'death-scrim': 'deathScrim', 'revenge-plate': 'revengePlate', 'death-counter': 'deathCounter',
        'match-wipe': 'matchWipe', 'match-summary': 'matchSummary', 'mvp-crown': 'mvpCrown', 'win-ribbon': 'winRibbon',
        'reactive-border': 'reactiveBorder', 'lock-victory': 'lockVictory',
      };
      const k = map[effect];
      if (k && state[k]) { const o = state[k]; state[k] = null; out(o, 220); }
    }
  }
  function cue(d) {
    if (!d || typeof d !== 'object' || EFFECTS.indexOf(d.effect) < 0) return false;
    // Always honour off: true cleanup/preemption frames even under brake level 2
    if (d.off === true) { stopEffect(d.effect); return true; }
    if (brake >= 2 && HEAVY.indexOf(d.effect) >= 0) return false; // D494 brake: no new heavy effect
    if (d.look) setLook(d.look);
    try {
      if (d.effect === 'takeover') takeover(d);
      else if (d.effect === 'replay') replay(d);
      else if (d.effect === 'voice') voice(d);
      else if (d.effect === 'hype-state') hypeState(d);
      else if (d.effect === 'hype-level') hypeLevel(d);
      else if (d.effect === 'fountain') fountain(d);
      else if (d.effect === 'arcs') arcs(d);
      else if (d.effect === 'kill-slam') killSlam(d);
      else if (d.effect === 'spark-hit') sparkHit(d);
      else if (d.effect === 'medal-mirror') medalMirror(d);
      else if (d.effect === 'flame-meter') flameMeter(d);
      else if (d.effect === 'streak-ring') streakRing(d);
      else if (d.effect === 'heat-glow') heatGlow(d);
      else if (d.effect === 'stats-chip') statsChip(d);
      else if (d.effect === 'death-scrim') deathScrim(d);
      else if (d.effect === 'revenge-plate') revengePlate(d);
      else if (d.effect === 'death-counter') deathCounter(d);
      else if (d.effect === 'death-f') deathF(d);
      else if (d.effect === 'match-wipe') matchWipe(d);
      else if (d.effect === 'match-summary') matchSummary(d);
      else if (d.effect === 'mvp-crown') mvpCrown(d);
      else if (d.effect === 'win-ribbon') winRibbon(d);
      else if (d.effect === 'reactive-border') reactiveBorder(d);
      else if (d.effect === 'ember-atmo') emberAtmo(d);
      else if (d.effect === 'lock-victory') lockVictory(d);
      else if (d.effect === 'kill-stinger') killStinger(d);
      else if (d.effect === 'chat-predict') chatPredict(d);
      else if (d.effect === 'bounty') bountyFx(d);
      else if (d.effect === 'clutch') clutchFx(d);
    } catch (e) { console.error('[live-fx]', e); }
    return true;
  }

  // ---------- frame loop ----------
  function step(dt) { runTimers(); seekAll(); tick(dt); }
  if (MANUAL) {
    window.__lfxTest = {
      step(ms) { let left = Math.max(0, Number(ms) || 0); while (left > 0) { const d = Math.min(50, left); clockMs += d; left -= d; step(d / 1000); } },
      cue(d) { return cue(d); },
      brake(level) { return setBrake(level); },
      busy() { return parts.length > 0 || timers.length > 0 || !!draw || root.querySelectorAll('.a6,.pip,.f4,.lvl,.flash,.a1,.a4,.a5,.b1,.b3,.b4,.b5,.c1,.c3,.c5,.d2,.d3,.d4,.d5,.h1,.h4,.g1,.g4,.c4').length > 0; },
    };
  } else {
    let last = 0;
    const frame = (t) => { const dt = Math.min(0.05, last ? (t - last) / 1000 : 0); last = t; step(dt); requestAnimationFrame(frame); };
    requestAnimationFrame(frame);
  }

  // ---------- Looks preview (D517 L2) ----------
  // preview=<base64url of a JSON list of cues> plays those cues again and again (each one through cue(), so every rule
  // above holds), every previewEvery ms. Used only by the headless preview host (services/looks/host-render.mjs); the
  // page then never opens the bridge feed.
  const PREVIEW = q.get('preview');
  if (PREVIEW && !MANUAL) {
    let cues = [];
    try {
      if (PREVIEW.length <= 8192 && /^[A-Za-z0-9_-]+$/.test(PREVIEW)) {
        const j = JSON.parse(atob(PREVIEW.replace(/-/g, '+').replace(/_/g, '/')));
        if (Array.isArray(j)) cues = j.filter((c) => c && typeof c === 'object' && EFFECTS.indexOf(c.effect) >= 0).slice(0, 4);
      }
      // a flash never goes past the shipped, measured strength here either (the server already holds it there)
      const FLASH_MAX = { takeover: 0.22, 'hype-level': 0.2 };
      cues.forEach((c) => {
        if (c.params && typeof c.params === 'object' && c.params.flashPeak !== undefined) c.params.flashPeak = num(c.params.flashPeak, 0, FLASH_MAX[c.effect] ?? 0, 0);
      });
    } catch (e) { cues = []; }
    const every = Math.max(1000, Math.min(10000, Number(q.get('previewEvery')) || 3000));
    const play = () => { cues.forEach((c, i) => setTimeout(() => cue(c), i * 150)); };
    if (cues.length) { setTimeout(play, 300); setInterval(play, every); }
  }

  // ---------- the bridge feed (loopback only, read only) ----------
  if (!MANUAL && !PREVIEW) {
    const host = q.get('sbHost') || '127.0.0.1';
    const port = Number(q.get('sbPort'));
    const okHost = host === '127.0.0.1' || host === 'localhost';
    if (okHost && Number.isInteger(port) && port > 0 && port < 65536) {
      const url = 'ws://' + host + ':' + port + '/';
      let wait = 1000;
      const open = () => {
        let ws;
        try { ws = new WebSocket(url); } catch (e) { setTimeout(open, wait); return; }
        ws.onopen = () => { wait = 1000; };
        ws.onmessage = (m) => {
          let f; try { f = JSON.parse(m.data); } catch (e) { return; }
          if (f && f.rp === 'event' && f.type === 'livefx') cue(f.data);
          else if (f && f.rp === 'event' && f.type === 'brake' && f.data) setBrake(f.data.level);
        };
        ws.onclose = () => { setTimeout(open, wait); wait = Math.min(10000, wait * 2); };
      };
      open();
    }
  }
})();
