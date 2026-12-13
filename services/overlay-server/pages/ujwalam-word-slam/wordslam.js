// SPDX-License-Identifier: GPL-3.0-or-later
// Ujwalam Chat Word Slam overlay page (D522, docs/plan/2026-12-13-chat-word-slam.md).
// Plain script IIFE, zero CDN, zero innerHTML (createElement + textContent only), CSS tokens only.
// Reads 'wordslam' frames from the overlay bridge feed (loopback only, read-only): op pop | off | clear, plus 'brake'.
// Entrances < 600 ms, exits < 400 ms, no flashes; the soft WebAudio sound plays on the H canvas only.
'use strict';
(function () {
  const root = document.getElementById('ws-root');
  const q = new URLSearchParams(location.search);
  const V = q.get('canvas') === 'v';
  const MANUAL = q.get('clock') === 'manual';
  const ENTER_MAX = 580;
  const EXIT_MAX = 380;
  const STYLES = ['vanguard-plate', 'obsidian-glass', 'prism-ribbon', 'carbon-bracket', 'geiger-lcd',
    'steel-stamp', 'hazard-tape', 'neon-tube', 'holo-glitch', 'comic-halftone'];
  const ENTRANCES = ['slam', 'drop', 'stamp-spin', 'glitch-in', 'unfold'];
  const PARTICLES = ['sparks', 'embers', 'shards', 'dust', 'none'];
  const SOUNDS = ['tick', 'click', 'whoosh'];
  const SLOT_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
  const TOKEN_RE = /^--[a-z0-9-]{1,40}$/;
  // V safe area of 1080x1920 (plan): top 220 px, bottom 420 px, right 140 px stay free.
  const V_SAFE = { top: 220 / 1920, bottom: 1 - 420 / 1920, right: 1 - 140 / 1080 };
  const qVol = Number(q.get('volume'));
  const PAGE_VOLUME = q.has('volume') && Number.isFinite(qVol) ? Math.max(0, Math.min(0.3, qVol)) : null;

  let brake = 0;
  const pops = new Map(); // slot -> { node, seq, timers: [] }

  function el(tag, cls, text, parent) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = String(text);
    if (parent) parent.appendChild(node);
    return node;
  }
  const num = (v, lo, hi, d) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d);

  // ---------- clock (manual for tests, performance.now live) ----------
  let clockMs = 0;
  const now = () => (MANUAL ? clockMs : performance.now());
  const timers = [];
  const anims = new Set();
  function after(ms, fn) { const t = { at: now() + ms, fn, cancelled: false }; timers.push(t); return t; }
  function runTimers() {
    for (let guard = 0; guard < 200; guard++) {
      let idx = -1;
      for (let i = 0; i < timers.length; i++) {
        if (timers[i].cancelled) { timers.splice(i, 1); i--; continue; }
        if (timers[i].at <= now() && (idx < 0 || timers[i].at < timers[idx].at)) idx = i;
      }
      if (idx < 0) return;
      const t = timers.splice(idx, 1)[0];
      try { t.fn(); } catch (e) { console.error('[word-slam]', e); }
    }
  }
  function anim(node, kf, ms, opt) {
    const a = node.animate(kf, Object.assign({ duration: ms, easing: 'cubic-bezier(.16,.9,.24,1)', fill: 'both' }, opt || {}));
    if (MANUAL) { a.pause(); a.currentTime = 0; anims.add({ a, start: now() }); }
    return a;
  }
  function seekAll() {
    for (const r of anims) {
      const target = r.a.effect && r.a.effect.target;
      if (!target || !target.isConnected) { anims.delete(r); continue; }
      try { r.a.currentTime = now() - r.start; } catch (_e) { anims.delete(r); }
    }
  }

  // ---------- sound: soft WebAudio tick / click / airy whoosh, H only, short and quiet ----------
  let ac = null;
  function playSound(s) {
    if (V || MANUAL || brake >= 2 || !s || typeof s !== 'object' || !SOUNDS.includes(s.kind)) return;
    const vol = PAGE_VOLUME !== null ? PAGE_VOLUME : num(s.volume, 0, 0.3, 0.12);
    if (vol <= 0) return;
    try {
      if (!ac) { const C = window.AudioContext || window.webkitAudioContext; if (!C) return; ac = new C(); }
      if (ac.state === 'suspended') ac.resume().catch(() => {});
      const t = ac.currentTime;
      const g = ac.createGain();
      g.connect(ac.destination);
      if (s.kind === 'whoosh') {
        const len = Math.floor(ac.sampleRate * 0.24);
        const buf = ac.createBuffer(1, len, ac.sampleRate);
        const ch = buf.getChannelData(0);
        for (let i = 0; i < len; i++) ch[i] = Math.random() * 2 - 1;
        const src = ac.createBufferSource(); src.buffer = buf;
        const bp = ac.createBiquadFilter(); bp.type = 'bandpass'; bp.Q.value = 0.9;
        bp.frequency.setValueAtTime(500, t); bp.frequency.exponentialRampToValueAtTime(2600, t + 0.22);
        g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(vol * 0.7, t + 0.07); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.24);
        src.connect(bp); bp.connect(g); src.start(t); src.stop(t + 0.25);
      } else {
        const o = ac.createOscillator();
        o.type = s.kind === 'tick' ? 'sine' : 'triangle';
        const f0 = s.kind === 'tick' ? 1900 : 950;
        o.frequency.setValueAtTime(f0, t); o.frequency.exponentialRampToValueAtTime(f0 * 0.55, t + 0.05);
        const len = s.kind === 'tick' ? 0.035 : 0.055;
        g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(vol, t + 0.004); g.gain.exponentialRampToValueAtTime(0.0001, t + len);
        o.connect(g); o.start(t); o.stop(t + len + 0.01);
      }
    } catch (_e) { /* audio never breaks visuals */ }
  }

  // ---------- geometry ----------
  function slotRect(r) {
    if (!Array.isArray(r) || r.length !== 4 || !r.every((x) => typeof x === 'number' && Number.isFinite(x))) return null;
    let [x, y, w, h] = r.map((n) => Math.max(0, Math.min(1, n)));
    if (V) { // never into the V safe margins, whatever the server sends
      if (y < V_SAFE.top) { h -= V_SAFE.top - y; y = V_SAFE.top; }
      if (y + h > V_SAFE.bottom) h = V_SAFE.bottom - y;
      if (x + w > V_SAFE.right) w = V_SAFE.right - x;
    }
    if (w <= 0.01 || h <= 0.01) return null;
    return { x, y, w, h };
  }

  const ENTER_KF = {
    'slam': (t) => [{ transform: `scale(1.6) rotate(${t}deg)`, opacity: 0 }, { transform: `scale(0.96) rotate(${t}deg)`, opacity: 1, offset: 0.6 }, { transform: `scale(1) rotate(${t}deg)`, opacity: 1 }],
    'drop': (t) => [{ transform: `translateY(-40%) rotate(${t}deg)`, opacity: 0 }, { transform: `translateY(4%) rotate(${t}deg)`, opacity: 1, offset: 0.7 }, { transform: `translateY(0) rotate(${t}deg)`, opacity: 1 }],
    'stamp-spin': (t) => [{ transform: `scale(1.4) rotate(${t - 14}deg)`, opacity: 0 }, { transform: `scale(1) rotate(${t}deg)`, opacity: 1 }],
    'glitch-in': (t) => [{ transform: `translateX(-3%) skewX(-8deg) rotate(${t}deg)`, opacity: 0 }, { transform: `translateX(2%) skewX(4deg) rotate(${t}deg)`, opacity: 0.8, offset: 0.5 }, { transform: `translateX(0) skewX(0) rotate(${t}deg)`, opacity: 1 }],
    'unfold': (t) => [{ transform: `scaleX(0.05) rotate(${t}deg)`, opacity: 0.4 }, { transform: `scaleX(1) rotate(${t}deg)`, opacity: 1 }],
  };
  const PARTICLE_STYLE = {
    sparks: { n: 8, tok: '--flare', dist: 0.9, size: 0.1 },
    embers: { n: 6, tok: '--ember', dist: 0.7, size: 0.12 },
    shards: { n: 6, tok: '--steel', dist: 0.8, size: 0.14 },
    dust: { n: 5, tok: '--dust', dist: 0.5, size: 0.16 },
  };

  function removePop(slot, fast) {
    const p = pops.get(slot);
    if (!p) return false;
    pops.delete(slot);
    for (const t of p.timers) t.cancelled = true;
    if (fast) { p.node.remove(); return true; }
    anim(p.box, [{ opacity: 1 }, { opacity: 0 }], 160, { easing: 'ease-in' });
    after(170, () => p.node.remove());
    return true;
  }
  function clearAll() { for (const s of [...pops.keys()]) removePop(s, true); }

  function showPop(d) {
    if (!d || typeof d !== 'object' || brake >= 2) return false;
    const slot = typeof d.slot === 'string' && SLOT_RE.test(d.slot) ? d.slot : null;
    const word = typeof d.word === 'string' ? Array.from(d.word).slice(0, 16).join('') : '';
    const rect = slotRect(d.rects && (V ? d.rects.v : d.rects.h));
    if (!slot || !word.trim() || !rect) return false;
    removePop(slot, true);
    const style = STYLES.includes(d.style) ? d.style : STYLES[0];
    const entrance = ENTRANCES.includes(d.entrance) ? d.entrance : 'slam';
    const particles = PARTICLES.includes(d.particles) ? d.particles : 'none';
    const accent = typeof d.accent === 'string' && TOKEN_RE.test(d.accent) ? d.accent : '--ember';
    const tilt = num(d.tiltDeg, -3, 3, 0);
    const jx = num(d.jitter && d.jitter.x, -0.07, 0.07, 0);
    const jy = num(d.jitter && d.jitter.y, -0.07, 0.07, 0);
    const holdMs = num(d.holdMs, 1500, 5000, 3000);
    const enterMs = num(d.enterMs, 0, ENTER_MAX, 180);
    const exitMs = num(d.exitMs, 0, EXIT_MAX, 240);

    const node = el('div', `ws-slot ws-${style}`, null, root);
    node.style.left = `${rect.x * 100}%`; node.style.top = `${rect.y * 100}%`;
    node.style.width = `${rect.w * 100}%`; node.style.height = `${rect.h * 100}%`;
    node.style.setProperty('--ws-accent', `var(${accent})`);
    const W = root.clientWidth || window.innerWidth || (V ? 1080 : 1920);
    const H = root.clientHeight || window.innerHeight || (V ? 1920 : 1080);
    const len = Math.max(2, Array.from(word).length);
    const font = Math.max(12, Math.min(rect.h * H * 0.55, (rect.w * W * 0.72) / (len * 0.66)));
    node.style.fontSize = `${Math.round(font)}px`;
    const holder = el('div', null, null, node);
    holder.style.transform = `translate(${jx * rect.w * W}px, ${jy * rect.h * H}px)`;
    holder.style.display = 'flex'; holder.style.alignItems = 'center'; holder.style.justifyContent = 'center';
    holder.style.width = '100%'; holder.style.height = '100%';
    const box = el('div', 'ws-box', null, holder);
    el('span', 'ws-word', word, box);
    box.style.transform = `rotate(${tilt}deg)`;

    anim(box, ENTER_KF[entrance](tilt), enterMs);
    const ps = PARTICLE_STYLE[particles];
    if (ps) {
      for (let i = 0; i < ps.n; i++) {
        const sp = el('span', 'ws-spark', null, box);
        sp.style.background = `var(${ps.tok})`;
        sp.style.width = sp.style.height = `${ps.size}em`;
        const a = (i / ps.n) * Math.PI * 2 + 0.3;
        const dx = Math.cos(a) * ps.dist * 2.2, dy = Math.sin(a) * ps.dist;
        anim(sp, [{ transform: 'translate(-50%,-50%)', opacity: 0.7 }, { transform: `translate(calc(-50% + ${dx}em), calc(-50% + ${dy}em))`, opacity: 0 }], 520, { easing: 'cubic-bezier(.2,.7,.3,1)' });
      }
    }
    const p = { node, box, seq: d.seq, timers: [] };
    p.timers.push(after(Math.max(enterMs, holdMs - exitMs), () => {
      anim(box, [{ opacity: 1, transform: `rotate(${tilt}deg)` }, { opacity: 0, transform: `scale(0.92) rotate(${tilt}deg)` }], exitMs, { easing: 'ease-in' });
    }));
    p.timers.push(after(holdMs, () => { if (pops.get(slot) === p) pops.delete(slot); node.remove(); }));
    pops.set(slot, p);
    playSound(d.sound);
    return true;
  }

  function onFrame(d) {
    if (!d || typeof d !== 'object') return;
    if (d.op === 'pop') showPop(d);
    else if (d.op === 'off' && typeof d.slot === 'string') { const p = pops.get(d.slot); if (p && (d.seq === undefined || d.seq === p.seq)) removePop(d.slot, false); }
    else if (d.op === 'clear') clearAll();
  }
  function setBrake(level) { brake = num(level, 0, 2, 0); if (brake >= 2) clearAll(); return brake; }

  function stepFrame() { runTimers(); seekAll(); }
  if (MANUAL) {
    window.__wordSlamTest = {
      step(ms) { let left = Math.max(0, Number(ms) || 0); while (left > 0) { const d = Math.min(50, left); clockMs += d; left -= d; stepFrame(); } },
      frame(d) { onFrame(d); return pops.size; },
      cue(d) { return showPop(d || { op: 'pop', seq: 1, slot: 'word-slam-a', word: 'TEST', style: STYLES[Math.floor(clockMs / 3000) % STYLES.length], entrance: 'slam', particles: 'sparks', accent: '--ember', tiltDeg: 0, jitter: { x: 0, y: 0 }, rects: { h: [0.36, 0.29, 0.38, 0.19], v: [0.06, 0.14, 0.8, 0.11] }, holdMs: 3000, enterMs: 180, exitMs: 240, sound: null }); },
      brake(level) { return setBrake(level); },
      off() { clearAll(); return true; },
      busy() { return pops.size > 0 || timers.length > 0; },
    };
  } else {
    const loop = () => { stepFrame(); requestAnimationFrame(loop); };
    requestAnimationFrame(loop);
  }

  // ---------- bridge WebSocket (loopback only, read-only, sbPath or '/') ----------
  if (!MANUAL) {
    const host = q.get('sbHost') || '127.0.0.1';
    const port = Number(q.get('sbPort'));
    const rawPath = q.get('sbPath') || '/';
    const feedPath = /^\/[A-Za-z0-9/_-]{0,64}$/.test(rawPath) ? rawPath : '/';
    const okHost = host === '127.0.0.1' || host === 'localhost';
    if (okHost && Number.isInteger(port) && port > 0 && port < 65536) {
      const url = 'ws://' + host + ':' + port + feedPath;
      let wait = 1000;
      const connect = () => {
        let ws;
        try { ws = new WebSocket(url); } catch (_e) { setTimeout(connect, wait); return; }
        ws.onopen = () => { wait = 1000; };
        ws.onmessage = (m) => {
          let f;
          try { f = JSON.parse(m.data); } catch (_e) { return; }
          if (f && f.rp === 'event' && f.type === 'wordslam' && f.data) onFrame(f.data);
          else if (f && f.rp === 'event' && f.type === 'brake' && f.data) setBrake(f.data.level);
        };
        ws.onclose = () => { clearAll(); setTimeout(connect, wait); wait = Math.min(10000, wait * 2); };
      };
      connect();
    }
  }
})();
