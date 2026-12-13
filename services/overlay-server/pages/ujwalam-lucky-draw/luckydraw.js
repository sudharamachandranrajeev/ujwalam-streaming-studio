// SPDX-License-Identifier: GPL-3.0-or-later
// Ujwalam CODM lucky draw overlay page (D526). Free stream points only: no purchase, no prize value.
// Plain script IIFE, zero CDN, zero innerHTML (createElement + textContent only), CSS theme tokens only.
// Reads 'luckydraw' frames from the overlay bridge feed (loopback only, read-only): op crate | panel | toast | off |
// clear, plus 'brake'. One card at a time in the area the server sends (a new card replaces the old one).
// Entrances < 600 ms, exits < 400 ms, no flashes (the light beams fade in over 450 ms and fade out slowly).
'use strict';
(function () {
  const root = document.getElementById('ld-root');
  const q = new URLSearchParams(location.search);
  const V = q.get('canvas') === 'v';
  const MANUAL = q.get('clock') === 'manual';
  const ENTER_MAX = 580;
  const EXIT_MAX = 380;
  const RARITIES = ['common', 'rare', 'epic', 'legendary'];
  const TOKEN_RE = /^--[a-z0-9-]{1,40}$/;
  const STATES = ['open', 'update', 'locked', 'result', 'void'];
  // V safe area of 1080x1920: top 220 px, bottom 420 px, right 140 px stay free.
  const V_SAFE = { top: 220 / 1920, bottom: 1 - 420 / 1920, right: 1 - 140 / 1080 };
  const NOTE = 'Free entry · stream points only · no purchase · no prize value';
  if (V) root.classList.add('v');

  let brake = 0;
  let card = null; // { node, seq, kind, timers: [] }

  function el(tag, cls, text, parent) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = String(text);
    if (parent) parent.appendChild(node);
    return node;
  }
  const num = (v, lo, hi, d) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d);
  const str = (v, max, d) => (typeof v === 'string' && v.trim() ? Array.from(v).slice(0, max).join('') : d);
  const int = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : 0);
  const fmt = (n) => int(n).toLocaleString('en-GB');

  // ---------- clock (manual for tests, performance.now live) ----------
  let clockMs = 0;
  const now = () => (MANUAL ? clockMs : performance.now());
  const timers = [];
  const anims = new Set();
  function after(ms, fn) { const t = { at: now() + ms, fn, cancelled: false }; timers.push(t); return t; }
  function runTimers() {
    for (let n = 0; n < 200; n++) {
      let idx = -1;
      for (let i = 0; i < timers.length; i++) {
        if (timers[i].cancelled) { timers.splice(i, 1); i--; continue; }
        if (timers[i].at <= now() && (idx < 0 || timers[i].at < timers[idx].at)) idx = i;
      }
      if (idx < 0) return;
      const t = timers.splice(idx, 1)[0];
      try { t.fn(); } catch (e) { console.error('[lucky-draw]', e); }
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
  /** An animation that starts after ms (a timer, so the manual clock drives it the same way). */
  function later(c, ms, node, kf, dur, opt) { c.timers.push(after(ms, () => anim(node, kf, dur, opt))); }

  // ---------- geometry ----------
  function areaRect(r) {
    if (!Array.isArray(r) || r.length !== 4 || !r.every((x) => typeof x === 'number' && Number.isFinite(x))) return null;
    let [x, y, w, h] = r.map((n) => Math.max(0, Math.min(1, n)));
    if (V) { // never into the V safe margins, whatever the server sends
      if (y < V_SAFE.top) { h -= V_SAFE.top - y; y = V_SAFE.top; }
      if (y + h > V_SAFE.bottom) h = V_SAFE.bottom - y;
      if (x + w > V_SAFE.right) w = V_SAFE.right - x;
    }
    if (w <= 0.02 || h <= 0.02) return null;
    return { x, y, w, h };
  }

  function removeCard(fast) {
    const c = card;
    if (!c) return false;
    card = null;
    for (const t of c.timers) t.cancelled = true;
    if (fast) { c.node.remove(); return true; }
    anim(c.box, [{ opacity: 1 }, { opacity: 0 }], 180, { easing: 'ease-in' });
    after(190, () => c.node.remove());
    return true;
  }

  /** The shared card frame: area, accent, title row, body, note; entrance and exit inside holdMs. */
  function frameCard(d, kind, accent, defaults) {
    if (!d || typeof d !== 'object' || brake >= 2) return null;
    const rect = areaRect(d.rects && (V ? d.rects.v : d.rects.h));
    if (!rect) return null;
    removeCard(true);
    const holdMs = num(d.holdMs, 1500, 15000, defaults.holdMs);
    const enterMs = num(d.enterMs, 0, ENTER_MAX, defaults.enterMs);
    const exitMs = num(d.exitMs, 0, EXIT_MAX, defaults.exitMs);
    const node = el('div', `ld-area ${kind}`, null, root);
    node.style.left = `${rect.x * 100}%`; node.style.top = `${rect.y * 100}%`;
    node.style.width = `${rect.w * 100}%`; node.style.height = `${rect.h * 100}%`;
    node.style.setProperty('--ld-accent', `var(${accent})`);
    const W = root.clientWidth || window.innerWidth || (V ? 1080 : 1920);
    const H = root.clientHeight || window.innerHeight || (V ? 1920 : 1080);
    const font = Math.max(10, Math.min((rect.h * H) / 11, (rect.w * W) / 17));
    node.style.fontSize = `${Math.round(font)}px`;
    const box = el('div', 'ld-card', null, node);
    const text = d.text && typeof d.text === 'object' ? d.text : {};
    const head = el('div', 'ld-head', null, box);
    el('span', 'ld-title', str(text.title, 28, defaults.title), head);
    const tag = el('span', 'ld-tag', null, head);
    const body = el('div', 'ld-body', null, box);
    el('div', 'ld-note', str(text.note, 80, NOTE), box);
    const c = { node, box, body, tag, seq: d.seq, kind, timers: [], holdMs, enterMs, exitMs, text };
    anim(box, [{ transform: 'translateX(-14%)', opacity: 0 }, { transform: 'translateX(0)', opacity: 1 }], enterMs);
    c.timers.push(after(Math.max(enterMs, holdMs - exitMs), () => {
      anim(box, [{ transform: 'translateX(0)', opacity: 1 }, { transform: 'translateX(-8%)', opacity: 0 }], exitMs, { easing: 'ease-in' });
    }));
    c.timers.push(after(holdMs, () => { if (card === c) card = null; node.remove(); }));
    card = c;
    return c;
  }

  // ---------- supply drop ----------
  function showCrate(d) {
    const rarity = RARITIES.includes(d && d.rarity) ? d.rarity : 'common';
    const accent = d && typeof d.token === 'string' && TOKEN_RE.test(d.token) ? d.token : '--steel';
    const c = frameCard(d, 'crate', accent, { holdMs: 6200, enterMs: 520, exitMs: 360, title: 'SUPPLY DROP' });
    if (!c) return false;
    c.tag.textContent = str(d.rarityLabel, 16, rarity.toUpperCase());
    const stage = el('div', 'ld-stage', null, c.body);
    const beams = ['b2', 'b1', 'b3'].map((b) => el('div', `ld-beam ${b}`, null, stage));
    const crate = el('div', 'ld-crate', null, stage);
    const chute = el('div', 'ld-chute', null, crate);
    el('div', 'ld-crate-box', null, crate);
    el('div', 'ld-crate-band', null, crate);
    const lid = el('div', 'ld-crate-lid', null, crate);
    const item = el('div', 'ld-item', null, c.body);
    el('div', 'ld-rarity', str(d.rarityLabel, 16, rarity.toUpperCase()), item);
    el('div', 'ld-item-name', str(d.item, 28, 'Supply'), item);
    el('div', 'ld-points', `+${fmt(d.points)} points`, item);
    const who = str(d.name, 22, '');
    if (who) el('div', 'ld-who', who, item);
    // the crate lands inside the entrance, wobbles, the lid opens, the beams rise, the item card comes up
    anim(crate, [{ transform: 'translateY(-170%)', opacity: 0 }, { transform: 'translateY(6%)', opacity: 1, offset: 0.75 }, { transform: 'translateY(0)', opacity: 1 }], c.enterMs, { easing: 'cubic-bezier(.3,.8,.4,1)' });
    later(c, 380, chute, [{ opacity: 0.7 }, { opacity: 0 }], 300);
    later(c, 560, crate, [{ transform: 'rotate(0deg)' }, { transform: 'rotate(-4deg)' }, { transform: 'rotate(3deg)' }, { transform: 'rotate(-2deg)' }, { transform: 'rotate(0deg)' }], 520, { easing: 'ease-in-out' });
    later(c, 1100, lid, [{ transform: 'translateY(0) rotate(0deg)' }, { transform: 'translateY(-70%) rotate(-24deg)', opacity: 0.9 }], 320);
    beams.forEach((b, i) => {
      later(c, 1180 + i * 60, b, [{ transform: 'scaleY(0)', opacity: 0 }, { transform: 'scaleY(1)', opacity: 0.75 }], 450, { easing: 'ease-out' });
      later(c, 2400 + i * 60, b, [{ transform: 'scaleY(1)', opacity: 0.75 }, { transform: 'scaleY(1)', opacity: 0.3 }], 1600, { easing: 'ease-in-out' });
    });
    later(c, 1500, item, [{ transform: 'translateY(30%) scale(0.86)', opacity: 0 }, { transform: 'translateY(0) scale(1)', opacity: 1 }], 460);
    if (d.shoutout === true && who) {
      const ribbon = el('div', 'ld-shout', `${str(c.text.shoutout, 16, 'SHOUT-OUT')} · ${who}`, c.body);
      later(c, 2000, ribbon, [{ transform: 'translateX(-100%)', opacity: 0 }, { transform: 'translateX(0)', opacity: 1 }], 320);
    }
    return true;
  }

  // ---------- prediction panel ----------
  function showPanel(d) {
    const state = STATES.includes(d && d.state) ? d.state : 'open';
    const c = frameCard(d, 'panel', '--hud-cyan', { holdMs: 5000, enterMs: 420, exitMs: 320, title: 'PREDICT THE MATCH' });
    if (!c) return false;
    const col = el('div', null, null, c.body);
    col.style.display = 'flex'; col.style.flexDirection = 'column'; col.style.gap = '0.3em'; col.style.flex = '1'; col.style.minWidth = '0';
    const line = typeof d.line === 'number' && Number.isFinite(d.line) ? d.line : null;
    const lineText = line === null ? '' : ` ${line.toFixed(1)}`;
    const counts = d.counts && typeof d.counts === 'object' ? d.counts : {};
    const r = d.result && typeof d.result === 'object' ? d.result : null;
    c.tag.textContent = state === 'locked' ? 'LOCKED' : state === 'result' ? 'RESULT' : state === 'void' ? 'CANCELLED' : 'OPEN';
    if (state === 'result' && r) {
      const outcome = r.outcome === 'win' ? 'WIN' : 'LOSS';
      const ou = r.overUnder === 'over' ? 'OVER' : 'UNDER';
      el('div', 'ld-result', `${outcome} · ${fmt(r.kills)} KILLS · ${ou}${lineText}`, col);
      el('div', 'ld-how', `${fmt(r.winners)} of ${fmt(r.entries)} predicted right · ${fmt(r.paid)} points back`, col);
    } else {
      el('div', 'ld-how', str(c.text.how, 60, ''), col);
    }
    const chips = el('div', 'ld-chips', null, col);
    for (const [k, name] of [['win', 'WIN'], ['loss', 'LOSS'], ['over', `OVER${lineText}`], ['under', `UNDER${lineText}`]]) {
      const hit = r && state === 'result' && (r.outcome === k || r.overUnder === k);
      const chip = el('div', hit ? 'ld-chip hit' : 'ld-chip', null, chips);
      el('span', 'ld-chip-name', name, chip);
      el('span', 'ld-chip-n', fmt(counts[k]), chip);
    }
    return true;
  }

  // ---------- points toast ----------
  function showToast(d) {
    const c = frameCard(d, 'toast', '--brass', { holdMs: 2600, enterMs: 300, exitMs: 260, title: 'POINTS' });
    if (!c) return false;
    c.tag.textContent = '';
    el('div', 'ld-toast-line', `${str(d.name, 22, 'A VIEWER')} · ${fmt(d.points)} points`, c.body);
    return true;
  }

  function onFrame(d) {
    if (!d || typeof d !== 'object') return false;
    if (d.op === 'crate') return showCrate(d);
    if (d.op === 'panel') return showPanel(d);
    if (d.op === 'toast') return showToast(d);
    if (d.op === 'off') { if (card && (d.seq === undefined || d.seq === card.seq)) return removeCard(false); return false; }
    if (d.op === 'clear') return removeCard(true);
    return false;
  }
  function setBrake(level) { brake = num(level, 0, 2, 0); if (brake >= 2) removeCard(true); return brake; }

  // ---------- preview (headless renders): preview=<base64url JSON list of up to 4 frames> ----------
  function decodePreview(raw) {
    if (typeof raw !== 'string' || !raw || raw.length > 8192 || !/^[A-Za-z0-9_-]+$/.test(raw)) return null;
    try {
      const b64 = raw.replace(/-/g, '+').replace(/_/g, '/');
      const bin = atob(b64 + '==='.slice((b64.length + 3) % 4));
      const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
      const list = JSON.parse(new TextDecoder().decode(bytes));
      return Array.isArray(list) ? list.filter((f) => f && typeof f === 'object').slice(0, 4) : null;
    } catch (_e) { return null; }
  }
  const PREVIEW = decodePreview(q.get('preview'));
  if (PREVIEW && PREVIEW.length) {
    const every = num(Number(q.get('previewEvery')) || 7000, 1000, 15000, 7000);
    let k = 0;
    const play = () => { onFrame(Object.assign({ seq: k + 1 }, PREVIEW[k % PREVIEW.length])); k += 1; after(every, play); };
    after(0, play);
  }

  // ---------- test hook (manual clock) ----------
  const SAMPLE = {
    crate: { op: 'crate', seq: 1, rarity: 'legendary', rarityLabel: 'LEGENDARY', token: '--bus-yellow', item: 'Legend crate', points: 600, shoutout: true, name: 'A VIEWER', text: { title: 'SUPPLY DROP', shoutout: 'SHOUT-OUT', note: NOTE }, rects: { h: [0.01, 0.12, 0.245, 0.25], v: [0.02, 0.115, 0.38, 0.123] }, holdMs: 6200, enterMs: 520, exitMs: 360 },
    panel: { op: 'panel', seq: 2, state: 'open', line: 9.5, counts: { win: 12, loss: 7, over: 9, under: 4 }, text: { title: 'PREDICT THE MATCH', how: 'Type !predict win, loss, over or under', note: NOTE }, rects: { h: [0.01, 0.12, 0.245, 0.25], v: [0.02, 0.115, 0.38, 0.123] }, holdMs: 5000, enterMs: 420, exitMs: 320 },
    toast: { op: 'toast', seq: 3, name: 'A VIEWER', points: 1250, text: { title: 'POINTS', note: NOTE }, rects: { h: [0.01, 0.12, 0.245, 0.25], v: [0.02, 0.115, 0.38, 0.123] }, holdMs: 2600, enterMs: 300, exitMs: 260 },
  };
  function stepFrame() { runTimers(); seekAll(); }
  if (MANUAL) {
    window.__luckyDrawTest = {
      step(ms) { let left = Math.max(0, Number(ms) || 0); while (left > 0) { const d = Math.min(50, left); clockMs += d; left -= d; stepFrame(); } },
      frame(d) { return onFrame(d); },
      cue(d) { return onFrame(typeof d === 'string' ? SAMPLE[d] : d || SAMPLE.crate); },
      brake(level) { return setBrake(level); },
      off() { return removeCard(true); },
      busy() { return card !== null || timers.some((t) => !t.cancelled); },
      kind() { return card ? card.kind : null; },
    };
  } else {
    const loop = () => { stepFrame(); requestAnimationFrame(loop); };
    requestAnimationFrame(loop);
  }

  // ---------- bridge WebSocket (loopback only, read-only, sbPath or '/'); never in preview ----------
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
          if (f && f.rp === 'event' && f.type === 'luckydraw' && f.data) onFrame(f.data);
          else if (f && f.rp === 'event' && f.type === 'brake' && f.data) setBrake(f.data.level);
        };
        ws.onclose = () => { removeCard(true); setTimeout(connect, wait); wait = Math.min(10000, wait * 2); };
      };
      connect();
    }
  }
})();
