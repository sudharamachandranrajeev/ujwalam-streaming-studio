// SPDX-License-Identifier: GPL-3.0-or-later
// Shared element page logic (element library, D463). One page per canvas draws every element the user added for that
// canvas, from /_ujwalam/elements.json?canvas=h|v. Plain script, no CDN, safe DOM (createElement + textContent only),
// colours from theme tokens only (CSS variables), timings clamped (entrance <= 550 ms, exit <= 350 ms), no flashes
// (loops are slow scale or drift). Loaded by index.html as a global (UjwElements); tests run it in a vm context.
(function (root) {
  'use strict';

  var RANGES = {
    sizePx: [12, 160, 36], weight: [400, 900, 800], outlinePx: [0, 8, 0], glowPx: [0, 24, 0], shadowX: [-12, 12, 0], shadowY: [-12, 12, 2],
    shadowBlurPx: [0, 24, 6], radiusPx: [0, 64, 12], padX: [0, 64, 12], padY: [0, 48, 6], gapPx: [0, 96, 24], rotateSec: [3, 30, 6],
    enterMs: [100, 550, 400], exitMs: [100, 350, 300], loopMs: [1500, 6000, 3000]
  };
  var ENUMS = {
    colourMode: ['theme', 'platform', 'mono'], font: ['display', 'body'], shape: ['none', 'pill', 'box', 'banner', 'chip', 'tag'],
    background: ['none', 'glass', 'solid'], iconStyle: ['brand', 'mono', 'outline', 'badge', 'none'], layout: ['row', 'column', 'rotate'],
    separator: ['none', 'dot', 'bar'], enter: ['none', 'fade', 'slide', 'pop', 'wipe'], exit: ['none', 'fade', 'slide'], loop: ['none', 'pulse', 'float']
  };
  var KINDS = ['counter-row', 'social-bar', 'text-label'];
  var ANCHOR = { tl: [0, 0], tc: [-50, 0], tr: [-100, 0], cl: [0, -50], c: [-50, -50], cr: [-100, -50], bl: [0, -100], bc: [-50, -100], br: [-100, -100] };
  var PLATFORMS = ['twitch', 'youtube', 'kick', 'discord', 'instagram', 'tiktok', 'x'];
  var ICON = { twitch: 'T', youtube: 'Y', kick: 'K', discord: 'D', instagram: 'I', tiktok: 'TT', x: 'X' };
  var TEXT_MAX = 120;
  var POLL_MS = 500;

  function num(v, r) {
    var n = typeof v === 'number' && isFinite(v) ? Math.round(v) : r[2];
    return Math.min(r[1], Math.max(r[0], n));
  }
  function str(v, max) { return typeof v === 'string' ? v.slice(0, max) : ''; }

  // A style block from the server, checked again here: unknown values take the default, numbers are clamped.
  function cleanStyle(s) {
    s = s && typeof s === 'object' ? s : {};
    var out = {};
    Object.keys(RANGES).forEach(function (k) { out[k] = num(s[k], RANGES[k]); });
    Object.keys(ENUMS).forEach(function (k) { out[k] = ENUMS[k].indexOf(s[k]) >= 0 ? s[k] : ENUMS[k][0]; });
    if (ENUMS.enter.indexOf(s.enter) < 0) out.enter = 'fade';
    if (ENUMS.exit.indexOf(s.exit) < 0) out.exit = 'fade';
    out.weight = Math.round(out.weight / 100) * 100;
    out.italic = s.italic === true;
    out.upper = s.upper === true;
    return out;
  }

  function platformOf(p) { return PLATFORMS.indexOf(p) >= 0 ? p : null; }

  // One element from the server document, checked; null when it cannot be drawn.
  function cleanElement(e) {
    if (!e || typeof e !== 'object' || KINDS.indexOf(e.kind) < 0 || typeof e.id !== 'string' || !/^el-[a-z0-9]{4,16}$/.test(e.id)) return null;
    var x = typeof e.x === 'number' && e.x >= 0 && e.x <= 1 ? e.x : 0;
    var y = typeof e.y === 'number' && e.y >= 0 && e.y <= 1 ? e.y : 0;
    var scale = typeof e.scale === 'number' && e.scale >= 0.25 && e.scale <= 4 ? e.scale : 1;
    var out = { id: e.id, kind: e.kind, anchor: ANCHOR[e.anchor] ? e.anchor : 'tl', x: x, y: y, scale: scale, style: cleanStyle(e.style), items: [], text: '' };
    if (e.kind === 'text-label') {
      out.text = str(e.text, TEXT_MAX);
      if (!out.text) return null;
      return out;
    }
    var items = Array.isArray(e.items) ? e.items.slice(0, 7) : [];
    if (e.kind === 'counter-row') {
      out.missing = e.missing === 'hide' ? 'hide' : 'note';
      out.noteText = str(e.noteText, 40) || 'count not available';
      items.forEach(function (it) {
        var p = it && platformOf(it.platform);
        if (!p) return;
        var v = typeof it.value === 'number' && isFinite(it.value) && it.value >= 0 && Math.floor(it.value) === it.value ? it.value : null;
        out.items.push({ platform: p, label: str(it.label, 40), noun: str(it.noun, 40), value: v });
      });
    } else {
      items.forEach(function (it) {
        var p = it && platformOf(it.platform);
        var h = it && str(it.handle, 62);
        if (p && h) out.items.push({ platform: p, handle: h });
      });
    }
    return out.items.length ? out : null;
  }

  // The words one counter item shows: "Twitch 339 Followers", or "Twitch count not available"; null = hidden.
  function counterText(el, it) {
    if (it.value === null) {
      if (el.missing === 'hide') return null;
      return [it.label, el.noteText].filter(function (s) { return s !== ''; }).join(' ');
    }
    return [it.label, String(it.value), it.noun].filter(function (s) { return s !== ''; }).join(' ');
  }

  // Everything that changes the element's shape (not its counts): a change rebuilds it.
  function shapeKey(el) {
    return JSON.stringify([el.kind, el.anchor, el.x, el.y, el.scale, el.style, el.text, el.missing, el.noteText,
      el.items.map(function (it) { return [it.platform, it.label, it.noun, it.handle]; })]);
  }

  function textShadow(s) {
    var parts = [];
    if (s.glowPx > 0) parts.push('0 0 ' + s.glowPx + 'px var(--el-accent)');
    if (s.shadowBlurPx > 0 || s.shadowX !== 0 || s.shadowY !== 0) parts.push(s.shadowX + 'px ' + s.shadowY + 'px ' + s.shadowBlurPx + 'px var(--ink-shadow)');
    return parts.length ? parts.join(', ') : 'none';
  }

  function applyStyle(node, el) {
    var s = el.style;
    var a = ANCHOR[el.anchor];
    node.style.left = (el.x * 100) + '%';
    node.style.top = (el.y * 100) + '%';
    node.style.setProperty('--el-tx', a[0] + '%');
    node.style.setProperty('--el-ty', a[1] + '%');
    node.style.setProperty('--el-scale', String(el.scale));
    node.style.setProperty('--el-size', s.sizePx + 'px');
    node.style.setProperty('--el-weight', String(s.weight));
    node.style.setProperty('--el-outline', s.outlinePx + 'px');
    node.style.setProperty('--el-shadow', textShadow(s));
    node.style.setProperty('--el-radius', s.radiusPx + 'px');
    node.style.setProperty('--el-pad', s.padY + 'px ' + s.padX + 'px');
    node.style.setProperty('--el-gap', s.gapPx + 'px');
    node.style.setProperty('--el-enter', s.enterMs + 'ms');
    node.style.setProperty('--el-exit', s.exitMs + 'ms');
    node.style.setProperty('--el-loop', s.loopMs + 'ms');
    var cls = ['el', 'kind-' + el.kind, 'colour-' + s.colourMode, 'font-' + s.font, 'shape-' + s.shape, 'bg-' + s.background,
      'icon-' + s.iconStyle, 'layout-' + s.layout, 'sep-' + s.separator, 'enter-' + s.enter, 'exit-' + s.exit, 'loop-' + s.loop];
    if (s.italic) cls.push('is-italic');
    if (s.upper) cls.push('is-upper');
    node.className = cls.join(' ');
  }

  function itemNode(doc, el, it) {
    var n = doc.createElement('span');
    n.className = 'item pf-' + it.platform;
    if (el.kind === 'counter-row' || el.kind === 'social-bar') {
      if (el.style.iconStyle !== 'none') {
        var ic = doc.createElement('span');
        ic.className = 'icon';
        ic.textContent = ICON[it.platform] || '';
        n.appendChild(ic);
      }
    }
    var t = doc.createElement('span');
    t.className = 'text';
    n.appendChild(t);
    return n;
  }

  function fillItem(n, el, it) {
    var t = n.lastChild;
    var txt = el.kind === 'counter-row' ? counterText(el, it) : it.handle;
    if (txt === null) { n.classList.add('is-hidden'); return false; }
    n.classList.remove('is-hidden');
    n.classList.toggle('is-missing', el.kind === 'counter-row' && it.value === null);
    if (t.textContent !== txt) {
      var had = t.textContent !== '';
      t.textContent = txt;
      if (had && el.kind === 'counter-row') { n.classList.remove('is-bump'); void n.offsetWidth; n.classList.add('is-bump'); }
    }
    return true;
  }

  // Builds the DOM for one element (not yet shown).
  function build(doc, el) {
    var node = doc.createElement('div');
    node.setAttribute('data-id', el.id);
    applyStyle(node, el);
    var box = doc.createElement('div');
    box.className = 'box';
    node.appendChild(box);
    if (el.kind === 'text-label') {
      var t = doc.createElement('span');
      t.className = 'text';
      t.textContent = el.text;
      box.appendChild(t);
    } else {
      el.items.forEach(function (it, i) {
        if (i > 0 && el.style.separator !== 'none' && el.style.layout === 'row') {
          var sep = doc.createElement('span');
          sep.className = 'sep';
          box.appendChild(sep);
        }
        var n = itemNode(doc, el, it);
        fillItem(n, el, it);
        box.appendChild(n);
      });
    }
    return node;
  }

  // Updates counts in place (same shape): only text changes, each change pulses once.
  function update(node, el) {
    if (el.kind === 'text-label') return;
    var items = node.querySelectorAll('.item');
    for (var i = 0; i < items.length && i < el.items.length; i++) fillItem(items[i], el, el.items[i]);
  }

  // Shows one item at a time for layout rotate. Returns the timer handle.
  function startRotate(node, el, win) {
    if (el.style.layout !== 'rotate') return null;
    var items = node.querySelectorAll('.item');
    if (!items.length) return null;
    var i = 0;
    items[0].classList.add('is-active');
    if (items.length < 2) return null;
    return win.setInterval(function () {
      items[i].classList.remove('is-active');
      i = (i + 1) % items.length;
      items[i].classList.add('is-active');
    }, el.style.rotateSec * 1000);
  }

  // The renderer: keeps the drawn elements in step with the documents it is given.
  function createRenderer(stage, doc, win) {
    var live = {}; // id -> { node, key, timer }
    function remove(id) {
      var r = live[id];
      delete live[id];
      if (r.timer) win.clearInterval(r.timer);
      r.node.classList.remove('is-in');
      r.node.classList.add('is-leaving');
      win.setTimeout(function () { if (r.node.parentNode) r.node.parentNode.removeChild(r.node); }, r.exitMs + 50);
    }
    function apply(json) {
      var list = [];
      if (json && json.on === true && Array.isArray(json.elements)) {
        json.elements.slice(0, 64).forEach(function (e) { var c = cleanElement(e); if (c) list.push(c); });
      }
      var seen = {};
      list.forEach(function (el) {
        seen[el.id] = true;
        var key = shapeKey(el);
        var r = live[el.id];
        if (r && r.key === key) { update(r.node, el); return; }
        if (r) remove(el.id);
        var node = build(doc, el);
        stage.appendChild(node);
        live[el.id] = { node: node, key: key, timer: startRotate(node, el, win), exitMs: el.style.exitMs };
        void node.offsetWidth;
        node.classList.add('is-in');
      });
      Object.keys(live).forEach(function (id) { if (!seen[id]) remove(id); });
      return list.length;
    }
    return { apply: apply, count: function () { return Object.keys(live).length; } };
  }

  // canvas from the page query: h or v, else null (nothing is drawn).
  function parseCanvas(search) {
    var c = String(new URLSearchParams(search || '').get('canvas') || '').toLowerCase();
    return c === 'h' || c === 'v' ? c : null;
  }

  // Polls the overlay server; a failed read keeps what is shown.
  function run(canvas, stage, doc, win, intervalMs) {
    var r = createRenderer(stage, doc, win);
    function tick() {
      win.fetch('/_ujwalam/elements.json?canvas=' + canvas, { cache: 'no-store' })
        .then(function (res) { return res.ok ? res.json() : null; })
        .then(function (j) { if (j) r.apply(j); })
        .catch(function () { /* keep what is shown */ });
    }
    tick();
    return { renderer: r, timer: win.setInterval(tick, intervalMs || POLL_MS) };
  }

  root.UjwElements = {
    RANGES: RANGES, ENUMS: ENUMS, KINDS: KINDS, POLL_MS: POLL_MS, cleanStyle: cleanStyle, cleanElement: cleanElement,
    counterText: counterText, textShadow: textShadow, build: build, createRenderer: createRenderer, parseCanvas: parseCanvas, run: run
  };
})(typeof window !== 'undefined' ? window : globalThis);
