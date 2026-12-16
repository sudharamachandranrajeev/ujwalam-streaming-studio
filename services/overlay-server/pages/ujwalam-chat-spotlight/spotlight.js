// SPDX-License-Identifier: GPL-3.0-or-later
// Ujwalam Chat Spotlight overlay page (D507, docs/plan/2026-12-07-chat-spotlight-plan.md).
// Plain script IIFE, zero CDN, zero innerHTML (createElement + textContent only), CSS tokens only.
// Connects to the overlay bridge feed (loopback only, read-only), renders all 6 presets,
// honours entrances < 600 ms, exits < 400 ms, <= 3 flashes/s, stream brake >= 2, and H-only audio ping.
'use strict';
(function () {
  const root = document.getElementById('cs-root');
  const stage = document.getElementById('cs-stage');
  const q = new URLSearchParams(location.search);
  const V = q.get('canvas') === 'v';
  if (V) root.classList.add('v');
  const MANUAL = q.get('clock') === 'manual';

  const ENTER_MAX = 580;
  const EXIT_MAX = 360;
  const FLASH_MAX_PER_SEC = 3;
  const SAFE_SOUND_URL = /^\/_ujwalam\/kill-sounds\/[A-Za-z0-9][A-Za-z0-9._-]{0,115}\.(ogg|wav|mp3)$/i;
  const STYLES = [
    'cs-neural-shard',
    'cs-tactical-comms',
    'cs-esports-vector',
    'cs-kinetic-comic',
    'cs-rarity-ping',
    'cs-spark-legacy',
  ];
  const RARITIES = ['common', 'rare', 'epic', 'legendary'];

  let brake = 0;
  let active = null; // { card, holdTimer, waveAnims, scanAnim }
  let pingAudio = null;
  const flashStamps = [];

  // ---------- safe DOM helper (zero innerHTML) ----------
  function el(tag, cls, text, parent) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = String(text);
    if (parent) parent.appendChild(node);
    return node;
  }

  function num(v, lo, hi, d) {
    return typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d;
  }

  function str(v, max, d) {
    return typeof v === 'string' ? v.slice(0, max) : d;
  }

  // ---------- unified clock (manual for flash tests, performance.now live) ----------
  let clockMs = 0;
  const now = () => (MANUAL ? clockMs : performance.now());
  const timers = [];
  const anims = new Set();
  // The frame loop runs only while a card has work left (a timer or a tracked animation), as Chat Charge and Chat
  // Storm do: started by the first timer of a cue, stopped when nothing is left (routine check 2026-12-13).
  let raf = 0;

  function after(ms, fn) {
    const t = { at: now() + ms, fn, cancelled: false };
    timers.push(t);
    kickLoop();
    return t;
  }

  function cancelTimer(t) {
    if (t) t.cancelled = true;
  }

  function runTimers() {
    for (let guard = 0; guard < 200; guard++) {
      let idx = -1;
      for (let i = 0; i < timers.length; i++) {
        if (timers[i].cancelled) { timers.splice(i, 1); i--; continue; }
        if (timers[i].at <= now() && (idx < 0 || timers[i].at < timers[idx].at)) idx = i;
      }
      if (idx < 0) return;
      const t = timers.splice(idx, 1)[0];
      if (t.cancelled) continue;
      try { t.fn(); } catch (e) { console.error('[chat-spotlight]', e); }
    }
  }

  function track(a) {
    if (!MANUAL || !a) return a;
    a.pause();
    a.currentTime = 0;
    anims.add({ a, start: now() });
    return a;
  }

  function seekAll() {
    for (const r of anims) {
      const target = r.a.effect && r.a.effect.target;
      if (!target || !target.isConnected) { anims.delete(r); continue; }
      try { r.a.currentTime = now() - r.start; } catch (_e) { anims.delete(r); }
    }
  }

  function anim(node, kf, ms, opt) {
    return track(node.animate(kf, Object.assign({ duration: ms, easing: 'cubic-bezier(.16,.9,.24,1)', fill: 'both' }, opt || {})));
  }

  function allowFlash() {
    const t = now();
    while (flashStamps.length && t - flashStamps[0] >= 1000) flashStamps.shift();
    if (flashStamps.length >= FLASH_MAX_PER_SEC) return false;
    flashStamps.push(t);
    return true;
  }

  // ---------- optional subtle audio ping (H canvas only, <= 0.35, silenced at brake >= 2) ----------
  function stopAudio() {
    if (!pingAudio) return;
    try { pingAudio.pause(); pingAudio.currentTime = 0; } catch (_e) { /* ignore */ }
  }

  function playPing(sound) {
    if (V || MANUAL || brake >= 2 || !sound || typeof sound !== 'object') return;
    if (typeof sound.url !== 'string' || !SAFE_SOUND_URL.test(sound.url)) return;
    const vol = num(sound.volume, 0, 0.35, 0.32);
    if (vol <= 0) return;
    try {
      if (!pingAudio) pingAudio = new Audio();
      pingAudio.pause();
      pingAudio.src = sound.url;
      pingAudio.volume = vol;
      pingAudio.currentTime = 0;
      const p = pingAudio.play();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (_e) { /* autoplay / audio errors never break visuals */ }
  }

  // ---------- exit / clear ----------
  function dismissActive(fast) {
    if (!active) return;
    const prev = active;
    active = null;
    cancelTimer(prev.holdTimer);
    if (prev.waveAnims) for (const a of prev.waveAnims) { try { a.cancel(); } catch (_e) { /* ignore */ } }
    if (prev.scanAnim) { try { prev.scanAnim.cancel(); } catch (_e) { /* ignore */ } }
    const exitMs = Math.min(fast ? 240 : prev.exitMs, EXIT_MAX);
    const card = prev.card;
    anim(card, [
      { opacity: 1, transform: prev.baseTransform || 'translateY(0) scale(1)' },
      { opacity: 0, transform: prev.exitTransform || 'translateY(1.6vh) scale(0.97)' },
    ], exitMs, { easing: 'cubic-bezier(.6,0,.9,.4)', fill: 'forwards' });
    after(exitMs + 15, () => {
      if (card && card.parentNode) card.parentNode.removeChild(card);
    });
  }

  // ---------- build preset cards (safe DOM only) ----------
  function buildSparkLegacy(d) {
    const card = el('div', 'cs-card style-cs-spark-legacy');
    const plate = el('div', 'cs-spark-plate', null, card);
    el('span', 'cs-spark-trim', null, plate);
    el('div', 'cs-spark-cap l', null, plate);
    el('div', 'cs-spark-cap r', null, plate);

    const kwText = str(d.keyword, 18, '') || str(d.user, 18, 'CHAT');
    el('div', 'cs-spark-word', kwText, plate);
    el('div', 'cs-spark-msg', str(d.text, 140, ''), plate);

    const slot = el('div', 'cs-spark-slot', null, plate);
    const crawl = el('span', 'cs-spark-crawl', null, slot);

    const tag = el('div', 'cs-spark-tag', null, card);
    const user = str(d.user, 22, 'Viewer');
    const firstChar = Array.from(user.trim())[0] || '?';
    el('span', 'cs-spark-disc', firstChar.toUpperCase(), tag);
    el('span', 'cs-spark-from', 'FROM', tag);
    el('span', 'cs-spark-name', user, tag);
    if (d.pinned) el('span', 'cs-pin', 'PINNED', tag);

    return { card, crawl, plate, tag };
  }

  function buildStandardCard(d, style) {
    const rarity = RARITIES.includes(d.rarity) ? d.rarity : 'common';
    const cls = style === 'cs-rarity-ping'
      ? `cs-card style-${style} rarity-${rarity}`
      : `cs-card style-${style}`;
    const card = el('div', cls);

    let scanEl = null;
    let waveBars = null;

    if (style === 'cs-neural-shard') {
      scanEl = el('div', 'cs-scanline', null, card);
    } else if (style === 'cs-tactical-comms') {
      el('span', 'cs-corner tl', null, card);
      el('span', 'cs-corner tr', null, card);
      el('span', 'cs-corner bl', null, card);
      el('span', 'cs-corner br', null, card);
    }

    const head = el('div', 'cs-head', null, card);
    const meta = el('div', 'cs-meta', null, head);

    if (style === 'cs-rarity-ping') {
      el('span', 'cs-ping-diamond', null, meta);
    }

    const platLabel = str(d.platform, 12, 'chat').toUpperCase();
    el('span', 'cs-plat', style === 'cs-tactical-comms' ? `COMMS // ${platLabel}` : platLabel, meta);

    const role = str(d.role, 16, 'viewer');
    if (role && role !== 'viewer') {
      el('span', 'cs-role', role.toUpperCase(), meta);
    } else if (style === 'cs-rarity-ping') {
      el('span', 'cs-role', rarity.toUpperCase(), meta);
    }

    el('span', 'cs-user', str(d.user, 22, 'Viewer'), meta);

    if (d.pinned) {
      el('span', 'cs-pin', 'PINNED', head);
    }

    if (style === 'cs-tactical-comms') {
      const wave = el('span', 'cs-wave', null, head);
      waveBars = [];
      for (let i = 0; i < 5; i++) waveBars.push(el('i', null, null, wave));
    } else if (d.keyword && (style === 'cs-esports-vector' || style === 'cs-kinetic-comic' || style === 'cs-neural-shard' || style === 'cs-rarity-ping')) {
      el('span', 'cs-kw', str(d.keyword, 18, ''), head);
    }

    el('div', 'cs-body', str(d.text, 140, ''), card);

    const bar = el('div', 'cs-bar', null, card);
    const barFill = el('div', 'cs-bar-fill', null, bar);

    return { card, barFill, scanEl, waveBars };
  }

  // ---------- render cue ----------
  function showCue(d) {
    if (!d || typeof d !== 'object') return false;
    if (d.off === true) {
      dismissActive(true);
      stopAudio();
      return true;
    }

    const style = STYLES.includes(d.style) ? d.style : STYLES[0];
    const holdMs = num(d.holdMs, 1200, 12000, 6000);
    const maxMs = num(d.maxMs, holdMs + 300, 14000, holdMs + 500);
    const enterMap = {
      'cs-neural-shard': 420,
      'cs-tactical-comms': 360,
      'cs-esports-vector': 320,
      'cs-kinetic-comic': 380,
      'cs-rarity-ping': 360,
      'cs-spark-legacy': 450,
    };
    const exitMap = {
      'cs-neural-shard': 300,
      'cs-tactical-comms': 280,
      'cs-esports-vector': 260,
      'cs-kinetic-comic': 280,
      'cs-rarity-ping': 280,
      'cs-spark-legacy': 340,
    };
    // D517 L3: a style's timing from Settings > Chat effect looks rides on the cue; held to the overlay limits here too
    const enterMs = num(d.enterMs, 150, ENTER_MAX, Math.min(enterMap[style] || 380, ENTER_MAX));
    const exitMs = num(d.exitMs, 150, EXIT_MAX, Math.min(exitMap[style] || 300, EXIT_MAX));
    const stayMs = Math.max(400, Math.min(holdMs, maxMs - exitMs - 40));

    if (active) dismissActive(true);
    if (!allowFlash()) return false;

    let built;
    let baseTransform = 'translateY(0) scale(1)';
    let exitTransform = 'translateY(1.6vh) scale(0.97)';
    let waveAnims = null;
    let scanAnim = null;

    if (style === 'cs-spark-legacy') {
      built = buildSparkLegacy(d);
      stage.appendChild(built.card);
      anim(built.plate, [
        { opacity: 0.4, transform: 'scaleX(0.08)' },
        { opacity: 1, transform: 'scaleX(1)' },
      ], enterMs);
      anim(built.tag, [
        { opacity: 0, transform: 'translateY(1vh) scale(0.92)' },
        { opacity: 1, transform: 'translateY(0) scale(1)' },
      ], Math.min(320, enterMs), { delay: 140 });
      if (brake < 2) {
        anim(built.crawl, [
          { opacity: 0.9, transform: 'translateX(-120%)' },
          { opacity: 0.9, transform: 'translateX(460%)' },
        ], 560, { delay: 160, easing: 'ease-in-out' });
      }
      exitTransform = 'scaleX(0.08)';
    } else {
      built = buildStandardCard(d, style);
      stage.appendChild(built.card);

      if (style === 'cs-neural-shard') {
        anim(built.card, [
          { opacity: 0, transform: 'translateX(-2.4vh) skewX(-6deg)' },
          { opacity: 1, transform: 'translateX(0.4vh) skewX(2deg)', offset: 0.65 },
          { opacity: 1, transform: 'translateX(0) skewX(0deg)' },
        ], enterMs);
        if (built.scanEl && brake < 2) {
          scanAnim = anim(built.scanEl, [
            { transform: 'translateY(0)', opacity: 0.55 },
            { transform: 'translateY(12vh)', opacity: 0.15 },
          ], 1400, { iterations: Infinity, easing: 'linear' });
        }
      } else if (style === 'cs-tactical-comms') {
        anim(built.card, [
          { opacity: 0, transform: 'translateY(2vh)' },
          { opacity: 1, transform: 'translateY(0)' },
        ], enterMs);
        if (built.waveBars && brake < 2) {
          waveAnims = built.waveBars.map((bar, idx) => anim(bar, [
            { transform: 'scaleY(0.25)' },
            { transform: 'scaleY(0.95)' },
            { transform: 'scaleY(0.35)' },
          ], 620 + idx * 110, { iterations: Infinity, easing: 'ease-in-out' }));
        }
      } else if (style === 'cs-esports-vector') {
        anim(built.card, [
          { opacity: 0, clipPath: 'polygon(0 0, 0 0, 0 100%, 0 100%)' },
          { opacity: 1, clipPath: 'polygon(0 0, calc(100% - 2.4vh) 0, 100% 2.4vh, 100% 100%, 2.4vh 100%, 0 calc(100% - 2.4vh))' },
        ], enterMs);
      } else if (style === 'cs-kinetic-comic') {
        baseTransform = 'skewX(-4deg) translate(0, 0)';
        exitTransform = 'skewX(-4deg) translate(3vh, 1.5vh)';
        anim(built.card, [
          { opacity: 0, transform: 'skewX(-4deg) translate(-4vh, 2.2vh) scale(0.92)' },
          { opacity: 1, transform: 'skewX(-4deg) translate(0.5vh, -0.3vh) scale(1.02)', offset: 0.72 },
          { opacity: 1, transform: 'skewX(-4deg) translate(0, 0) scale(1)' },
        ], enterMs);
      } else {
        // cs-rarity-ping
        anim(built.card, [
          { opacity: 0, transform: 'translateY(1.8vh) scale(0.96)' },
          { opacity: 1, transform: 'translateY(0) scale(1)' },
        ], enterMs);
      }

      if (built.barFill && d.showHoldBar === false) built.barFill.parentNode.style.display = 'none';
      else if (built.barFill) {
        anim(built.barFill, [
          { transform: 'scaleX(1)' },
          { transform: 'scaleX(0)' },
        ], stayMs, { easing: 'linear' });
      }
    }

    if (d.sound) playPing(d.sound);

    const rec = {
      card: built.card,
      exitMs,
      baseTransform,
      exitTransform,
      waveAnims,
      scanAnim,
      holdTimer: null,
    };
    rec.holdTimer = after(stayMs, () => {
      if (active === rec) dismissActive(false);
    });
    active = rec;
    return true;
  }

  function setBrake(level) {
    brake = num(level, 0, 2, 0) | 0;
    if (brake >= 2) {
      stopAudio();
      if (active) {
        if (active.waveAnims) for (const a of active.waveAnims) { try { a.pause(); } catch (_e) { /* ignore */ } }
        if (active.scanAnim) { try { active.scanAnim.pause(); } catch (_e) { /* ignore */ } }
      }
    }
    return true;
  }

  // ---------- frame loop & manual test hook ----------
  function stepFrame() {
    runTimers();
    seekAll();
  }
  function frameLoop() {
    raf = 0;
    stepFrame();
    if (timers.length || anims.size) raf = requestAnimationFrame(frameLoop);
  }
  function kickLoop() {
    if (!MANUAL && !raf) raf = requestAnimationFrame(frameLoop);
  }

  if (MANUAL) {
    window.__csTest = {
      step(ms) {
        let left = Math.max(0, Number(ms) || 0);
        while (left > 0) {
          const d = Math.min(50, left);
          clockMs += d;
          left -= d;
          stepFrame();
        }
      },
      cue(d) { return showCue(d); },
      brake(level) { return setBrake(level); },
      off() { dismissActive(true); stopAudio(); return true; },
      busy() { return !!active || timers.length > 0 || stage.childElementCount > 0; },
    };
  } else {
    kickLoop(); // one frame at start; then only while a cue has timers left
  }

  // ---------- D517 L3: Looks preview (query preview=<base64url JSON cue>&previewEvery=ms): the one test card in a loop ----------
  const PREVIEW = q.get('preview');
  if (!MANUAL && PREVIEW && /^[A-Za-z0-9_-]{1,4096}$/.test(PREVIEW)) {
    let cue = null;
    try { cue = JSON.parse(atob(PREVIEW.replace(/-/g, '+').replace(/_/g, '/'))); } catch (_e) { cue = null; }
    const every = num(Number(q.get('previewEvery')), 2000, 15000, 7000);
    if (cue && typeof cue === 'object' && !Array.isArray(cue)) {
      const play = () => showCue(Object.assign({}, cue, { seq: Date.now() }));
      setTimeout(play, 300);
      setInterval(play, every);
    }
  }

  // ---------- bridge WebSocket (loopback only, read-only, respects sbPath or '/') ----------
  if (!MANUAL && !PREVIEW) {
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
          if (f && f.rp === 'event' && f.type === 'spotlight' && f.data) showCue(f.data);
          else if (f && f.rp === 'event' && f.type === 'brake' && f.data) setBrake(f.data.level);
        };
        ws.onclose = () => { setTimeout(connect, wait); wait = Math.min(10000, wait * 2); };
      };
      connect();
    }
  }
})();
