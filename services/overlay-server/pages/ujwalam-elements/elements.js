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
    separator: ['none', 'dot', 'bar'], enter: ['none', 'fade', 'slide', 'pop', 'wipe'], exit: ['none', 'fade', 'slide'], loop: ['none', 'pulse', 'float', 'wiggle']
  };
  var KINDS = ['counter-row', 'social-bar', 'text-label', 'cta-pill', 'sticker', 'image-badge',
    'goal-bar', 'timer', 'ticker', 'now-playing', 'lower-third', 'event-list', 'webcam-frame'];
  // Bundled icons (24x24 paths, filled with currentColor): no emoji font, no image files, nothing loaded from outside.
  var SVG_NS = 'http://www.w3.org/2000/svg';
  var ICONS = {
    like: 'M2 21h4V9H2v12zM23 10c0-1.1-.9-2-2-2h-6.3l1-4.6v-.3c0-.4-.2-.8-.4-1.1L14.2 1 7.6 7.6C7.2 8 7 8.5 7 9v10c0 1.1.9 2 2 2h9c.8 0 1.5-.5 1.8-1.2l3-7.1c.1-.2.2-.5.2-.7v-2z',
    bell: 'M12 22c1.1 0 2-.9 2-2h-4c0 1.1.9 2 2 2zm6-6v-5c0-3.1-1.6-5.6-4.5-6.3V4c0-.8-.7-1.5-1.5-1.5S10.5 3.2 10.5 4v.7C7.6 5.4 6 7.9 6 11v5l-2 2v1h16v-1l-2-2z',
    straight: 'M4 11h12.2l-5.6-5.6L12 4l8 8-8 8-1.4-1.4 5.6-5.6H4z',
    curved: 'M5 20c0-7.2 4.4-11.5 11.2-11.9L13.6 5.4 15 4l5 5-5 5-1.4-1.4 2.6-2.6C10.7 10.4 7 13.9 7 20z',
    hand: 'M3 13c3-1 5-4 8-4 2.5 0 3.5 2 5.5 2l-1.8-2.6 1.6-1.1L20 12l-4.2 3.3-1.2-1.5 2.1-1.7c-2.4-.1-3.6-2-5.7-2-2.4 0-4.4 2.7-7.4 3.8z',
    sparkle: 'M12 2l2.2 7.8L22 12l-7.8 2.2L12 22l-2.2-7.8L2 12l7.8-2.2z',
    disc: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm0 7a3 3 0 1 1 0 6 3 3 0 0 1 0-6z',
    note: 'M12 3v10.6A4 4 0 1 0 14 17V7h4V3z'
  };
  var GLYPH = ICONS;
  function icon(doc, cls, name) {
    var s = doc.createElement('span');
    s.className = 'glyph ' + cls;
    var svg = doc.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    var p = doc.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', ICONS[name]);
    p.setAttribute('fill', 'currentColor');
    svg.appendChild(p);
    s.appendChild(svg);
    return s;
  }
  var IMG_SRC = /^\/_ujwalam\/element-images\/[a-z0-9][a-z0-9._-]{0,80}\.(png|jpg|jpeg|gif|webp)$/;
  // E3: the overlay server decides shows and rotation (one clock for H and V). visible: true | false | null (always on).
  function sched(e, out) {
    out.visible = e.visible === true ? true : (e.visible === false ? false : null);
    out.rotateIndex = typeof e.rotateIndex === 'number' && isFinite(e.rotateIndex) && e.rotateIndex >= 0 ? Math.floor(e.rotateIndex) : 0;
  }
  var ANCHOR = { tl: [0, 0], tc: [-50, 0], tr: [-100, 0], cl: [0, -50], c: [-50, -50], cr: [-100, -50], bl: [0, -100], bc: [-50, -100], br: [-100, -100] };
  var PLATFORMS = ['twitch', 'youtube', 'kick', 'discord', 'instagram', 'tiktok', 'x', 'facebook'];
  var ICON = { twitch: 'T', youtube: 'Y', kick: 'K', discord: 'D', instagram: 'I', tiktok: 'TT', x: 'X', facebook: 'F' };
  var PLATFORM_LABEL = { twitch: 'Twitch', youtube: 'YouTube', kick: 'Kick', discord: 'Discord', instagram: 'Instagram', tiktok: 'TikTok', x: 'X', facebook: 'Facebook' };
  var PLATFORM_SVG = {
    youtube: 'M21.6 7.2a2.7 2.7 0 0 0-1.9-1.9C18 4.8 12 4.8 12 4.8s-6 0-7.7.5A2.7 2.7 0 0 0 2.4 7.2 28.5 28.5 0 0 0 2 12a28.5 28.5 0 0 0 .4 4.8 2.7 2.7 0 0 0 1.9 1.9c1.7.5 7.7.5 7.7.5s6 0 7.7-.5a2.7 2.7 0 0 0 1.9-1.9c.3-1.6.4-3.2.4-4.8s-.1-3.2-.4-4.8zM10 15.2V8.8L15.6 12 10 15.2z',
    twitch: 'M4.3 2L3 5.4V19h4.5v3h2.4l3-3h3.6l4.5-4.5V2H4.3zm15 11.7l-2.6 2.6h-4.5l-2.6 2.6v-2.6H6V3.7h13.3v10zM15.4 7h1.7v4.7h-1.7V7zm-4.5 0h1.7v4.7h-1.7V7z',
    kick: 'M4 3h5.2v6.1L14.5 3H20l-6.4 7.3L20.4 21h-5.8l-5.4-7.1V21H4V3z',
    discord: 'M19.3 5.3A15.8 15.8 0 0 0 15.4 4l-.5 1a14.4 14.4 0 0 0-5.8 0L8.6 4a15.9 15.9 0 0 0-3.9 1.3C2.3 9 1.7 12.6 2 16.1a16 16 0 0 0 4.8 2.4l1-1.6c-.6-.2-1.1-.5-1.6-.8l.4-.3c3.1 1.4 6.5 1.4 9.6 0l.4.3c-.5.3-1 .6-1.6.8l1 1.6a16 16 0 0 0 4.8-2.4c.4-4.1-.7-7.7-2.5-10.8zM8.7 14c-.9 0-1.7-.9-1.7-2s.8-2 1.7-2 1.7.9 1.7 2-.8 2-1.7 2zm6.6 0c-.9 0-1.7-.9-1.7-2s.8-2 1.7-2 1.7.9 1.7 2-.8 2-1.7 2z',
    x: 'M18.2 3h3l-6.6 7.5L22.3 21h-6.1l-4.8-6.2L6 21H3l7-8L2.6 3h6.2l4.3 5.7L18.2 3zm-1.1 16.2h1.7L7.8 4.7H6l11.1 14.5z',
    // plain glyphs drawn here (rounded square + lens + dot; a round badge with an f), not copied brand files
    instagram: 'M7.5 2h9A5.5 5.5 0 0 1 22 7.5v9a5.5 5.5 0 0 1-5.5 5.5h-9A5.5 5.5 0 0 1 2 16.5v-9A5.5 5.5 0 0 1 7.5 2zm0 2A3.5 3.5 0 0 0 4 7.5v9A3.5 3.5 0 0 0 7.5 20h9a3.5 3.5 0 0 0 3.5-3.5v-9A3.5 3.5 0 0 0 16.5 4h-9zM12 7a5 5 0 1 1 0 10 5 5 0 0 1 0-10zm0 2a3 3 0 1 0 0 6 3 3 0 0 0 0-6zm5.3-3.3a1.2 1.2 0 1 1 0 2.4 1.2 1.2 0 0 1 0-2.4z',
    facebook: 'M12 2a10 10 0 0 0-1.6 19.9V14.9H7.9V12h2.5V9.8c0-2.5 1.5-3.9 3.8-3.9 1.1 0 2.2.2 2.2.2v2.5h-1.3c-1.2 0-1.6.8-1.6 1.6V12h2.8l-.4 2.9h-2.4v7A10 10 0 0 0 12 2z'
  };
  function platformIcon(doc, platform) {
    var ic = doc.createElement('span');
    ic.className = 'icon';
    var d = PLATFORM_SVG[platform];
    if (d && doc.createElementNS) {
      var svg = doc.createElementNS(SVG_NS, 'svg');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('aria-hidden', 'true');
      var p = doc.createElementNS(SVG_NS, 'path');
      p.setAttribute('d', d);
      p.setAttribute('fill', 'currentColor');
      svg.appendChild(p);
      ic.appendChild(svg);
    } else {
      ic.textContent = ICON[platform] || '';
    }
    return ic;
  }
  var TEXT_MAX = 160; // label text (120) plus a latest-viewer name (32)
  var POLL_MS = 500;

  function num(v, r) {
    var n = typeof v === 'number' && isFinite(v) ? Math.round(v) : r[2];
    return Math.min(r[1], Math.max(r[0], n));
  }
  // text from the server, checked again: control, zero-width and direction-override characters dropped, then capped
  var HIDDEN = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
  function str(v, max) { return typeof v === 'string' ? v.replace(HIDDEN, '').slice(0, max) : ''; }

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
    sched(e, out);
    // D517 L3: an imported graphic chosen for the element type (Settings > Overlay and alert looks); the element's live
    // words are drawn under or beside it as text. Element pictures folder only.
    if (e.kind !== 'image-badge' && typeof e.graphic === 'string' && IMG_SRC.test(e.graphic)) { out.graphic = e.graphic; out.graphicPlace = e.graphicPlace === 'beside' ? 'beside' : 'under'; }
    if (e.kind === 'text-label') {
      out.text = str(e.text, TEXT_MAX);
      if (!out.text) return null;
      out.platform = platformOf(e.platform);
      return out;
    }
    if (e.kind === 'cta-pill') {
      out.text = str(e.text, 60);
      if (!out.text) return null;
      out.subtext = str(e.subtext, 60);
      out.bellText = str(e.bellText, 24);
      out.icons = (Array.isArray(e.icons) ? e.icons : []).filter(function (i, k, a) { return (i === 'like' || i === 'bell') && a.indexOf(i) === k; });
      out.platform = ['youtube', 'twitch', 'kick'].indexOf(e.platform) >= 0 ? e.platform : 'youtube';
      return out;
    }
    if (e.kind === 'sticker') {
      out.text = str(e.text, 80);
      if (!out.text) return null;
      out.arrow = ['straight', 'curved', 'hand'].indexOf(e.arrow) >= 0 ? e.arrow : 'none';
      out.sparkles = e.sparkles === true;
      return out;
    }
    // E5 kinds
    var count = function (v) { return typeof v === 'number' && isFinite(v) && v >= 0 && Math.floor(v) === v ? v : null; };
    if (e.kind === 'goal-bar') {
      out.label = str(e.label, 40);
      out.goal = count(e.goal);
      if (!out.goal) return null;
      out.value = count(e.value);
      out.bar = ['thin', 'chunky', 'segmented'].indexOf(e.bar) >= 0 ? e.bar : 'thin';
      out.segments = typeof e.segments === 'number' ? Math.min(20, Math.max(3, Math.round(e.segments))) : 10;
      out.platform = platformOf(e.platform) || 'twitch';
      return out;
    }
    if (e.kind === 'timer') {
      out.label = str(e.label, 40);
      out.time = str(e.time, 40);
      return out.time ? out : null;
    }
    if (e.kind === 'now-playing') {
      out.label = str(e.label, 24);
      out.title = str(e.title, 80);
      out.artist = str(e.artist, 80);
      out.disc = e.disc === true;
      return out.title ? out : null;
    }
    if (e.kind === 'lower-third') {
      out.title = str(e.title, 60);
      out.subtitle = str(e.subtitle, 80);
      out.mode = e.mode === 'card' ? 'card' : 'strip';
      return out.title ? out : null;
    }
    if (e.kind === 'webcam-frame') {
      var px = function (v, lo, hi, d) { return typeof v === 'number' && isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : d; };
      out.frame = ['brackets', 'ring', 'clean'].indexOf(e.frame) >= 0 ? e.frame : 'brackets';
      out.widthPx = px(e.widthPx, 80, 1920, 480);
      out.heightPx = px(e.heightPx, 80, 1920, 270);
      out.thicknessPx = px(e.thicknessPx, 1, 24, 6);
      return out;
    }
    if (e.kind === 'ticker') {
      out.mode = e.mode === 'rotate' ? 'rotate' : 'scroll';
      out.speed = typeof e.speed === 'number' ? Math.min(240, Math.max(40, Math.round(e.speed))) : 90;
      (Array.isArray(e.items) ? e.items.slice(0, 10) : []).forEach(function (it) {
        var t = it && str(it.text, 80);
        if (t) out.items.push({ text: t, platform: platformOf(it.platform) });
      });
      return out.items.length ? out : null;
    }
    if (e.kind === 'event-list') {
      // viewer names are untrusted: plain strings, capped again here, drawn with textContent only
      (Array.isArray(e.items) ? e.items.slice(0, 5) : []).forEach(function (it) {
        var u = it && str(it.user, 32);
        if (u) out.items.push({ platform: platformOf(it.platform), user: u, verb: str(it.verb, 24), detail: str(it.detail, 24) });
      });
      return out.items.length ? out : null;
    }
    if (e.kind === 'image-badge') {
      if (typeof e.src !== 'string' || !IMG_SRC.test(e.src)) return null;
      out.src = e.src;
      out.heightPx = typeof e.heightPx === 'number' && isFinite(e.heightPx) ? Math.min(1080, Math.max(24, Math.round(e.heightPx))) : 160;
      return out;
    }
    var items = Array.isArray(e.items) ? e.items.slice(0, 7) : [];
    if (e.kind === 'counter-row') {
      out.missing = e.missing === 'dash' ? 'dash' : (e.missing === 'note' ? 'note' : 'hide');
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

  // The words one counter item shows: "Twitch 339 Followers". A missing count on air: hidden (null) or "Twitch —";
  // the plain note ("Twitch count not available") only in the studio preview (page query preview=1).
  var PREVIEW = false;
  var LIVE = true;
  function counterText(el, it, preview) {
    if (it.value === null) {
      if (preview === true || (preview === undefined && PREVIEW)) return [it.label, el.noteText].filter(function (s) { return s !== ''; }).join(' ');
      if (el.missing === 'dash') return [it.label, '\u2014'].filter(function (s) { return s !== ''; }).join(' ');
      return null;
    }
    return [it.label, String(it.value), it.noun].filter(function (s) { return s !== ''; }).join(' ');
  }

  // Everything that changes the element's shape (not its counts): a change rebuilds it.
  function shapeKey(el) {
    return JSON.stringify([el.kind, el.anchor, el.x, el.y, el.scale, el.style, el.text, el.missing, el.noteText, el.subtext, el.bellText, el.icons, el.platform,
      el.arrow, el.sparkles, el.src, el.heightPx, el.goal, el.bar, el.segments, el.mode, el.speed, el.title, el.artist, el.subtitle, el.disc, el.frame, el.widthPx, el.heightPx, el.thicknessPx, el.graphic, el.graphicPlace,
      el.kind === 'timer' ? null : el.label,
      el.items.map(function (it) { return [it.platform, it.label, it.noun, it.handle, it.text, it.user, it.verb, it.detail]; })]);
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
    // E6: scale about the anchor point, so a scaled element stays at its spot (bottom-left stays bottom-left)
    node.style.transformOrigin = (-a[0]) + '% ' + (-a[1]) + '%';
    node.style.setProperty('--el-size', s.sizePx + 'px');
    node.style.setProperty('--el-weight', String(s.weight));
    node.style.setProperty('--el-outline', s.outlinePx + 'px');
    node.style.setProperty('--el-glow', s.glowPx + 'px');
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
        n.appendChild(platformIcon(doc, it.platform));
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
    // A hidden item takes its separator with it (the one before it, or after it for the first item).
    var sep = n.previousSibling && n.previousSibling.classList && n.previousSibling.classList.contains('sep') ? n.previousSibling : (n.nextSibling && n.nextSibling.classList && n.nextSibling.classList.contains('sep') ? n.nextSibling : null);
    if (txt === null) { n.classList.add('is-hidden'); if (sep) sep.classList.add('is-hidden'); return false; }
    n.classList.remove('is-hidden');
    if (sep) sep.classList.remove('is-hidden');
    n.classList.toggle('is-missing', el.kind === 'counter-row' && it.value === null);
    if (t.textContent !== txt) {
      var had = t.textContent !== '';
      t.textContent = txt;
      if (had && el.kind === 'counter-row') { n.classList.remove('is-bump'); void n.offsetWidth; n.classList.add('is-bump'); }
    }
    return true;
  }

  function span(doc, cls, text) { var s = doc.createElement('span'); s.className = cls; s.textContent = text; return s; }

  // D523 TP3 clips: the live theme pack's clip for an element kind, checked ({ url, role, box, trim } or null). The url
  // must be one of the overlay server's own pack clip paths; numbers are clamped. Pure.
  var PACK_PATH = '/_ujwalam/theme-pack.json';
  var PACK_POLL_MS = 2000;
  function cleanPackClip(c) {
    if (!c || typeof c !== 'object' || typeof c.url !== 'string' || !/^\/_ujwalam\/theme-pack-clip\/[a-z0-9-]{1,40}\/[a-z0-9][a-z0-9._-]{0,90}\.webm$/.test(c.url)) return null;
    if (c.role !== 'backplate' && c.role !== 'accent') return null;
    var n = function (v, lo, hi, d) { return typeof v === 'number' && isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d; };
    var b = Array.isArray(c.box) && c.box.length === 4 ? c.box.map(function (v) { return n(v, 0, 1, 0); }) : [0, 0, 1, 1];
    if (!(b[2] > 0.01 && b[3] > 0.01)) b = [0, 0, 1, 1];
    var start = n(c.startMs, 0, 60000, 0), hold = n(c.holdMs, start, 60000, start), from = n(c.exitFromMs, hold, 60000, hold), end = n(c.endMs, from, 60000, from);
    return { url: c.url, role: c.role, box: b, opacity: n(c.opacity, 0.05, 1, 1), startMs: start, holdMs: hold, exitFromMs: from, endMs: end,
      enterRate: n(c.enterRate, 1, 16, 1), exitRate: n(c.exitRate, 1, 16, 1) };
  }
  function packClipsOf(json) {
    var out = {};
    if (!json || json.on !== true || !json.elements || typeof json.elements !== 'object') return out;
    KINDS.forEach(function (k) { var c = cleanPackClip(json.elements[k]); if (c) out[k] = c; });
    return out;
  }

  // Plays a bound clip's entrance part sped up, holds its full frame while the element is up, plays the exit part on
  // the way out (the server's trims keep both inside the entrance and exit limits). video: a muted <video>.
  function packPlayer(video, c, win) {
    var stopAt = null, raf = null;
    function watch() {
      raf = null;
      if (stopAt === null) return;
      if (video.currentTime * 1000 >= stopAt) { video.pause(); try { video.currentTime = stopAt / 1000; } catch (e) { /* not seekable yet */ } stopAt = null; return; }
      raf = win.requestAnimationFrame(watch);
    }
    function playPart(fromMs, toMs, rate) {
      stopAt = toMs;
      try { video.currentTime = fromMs / 1000; } catch (e) { /* not loaded yet: plays from where it is */ }
      video.playbackRate = rate;
      var p = video.play();
      if (p && typeof p.catch === 'function') p.catch(function () { /* autoplay refused: the still frame stays */ });
      if (raf === null) raf = win.requestAnimationFrame(watch);
    }
    return {
      enter: function () { playPart(c.startMs, c.holdMs, c.enterRate); },
      leave: function () { playPart(c.exitFromMs, c.endMs, c.exitRate); },
      stopAt: function () { return stopAt; }
    };
  }

  // The clip box: the clip's drawn area (box fractions) stretched to the element box (backplate), or its own shape
  // beside the words (accent, 2.4 em high).
  function packClipNode(doc, c) {
    var wrap = doc.createElement('span');
    wrap.className = 'pack-clip role-' + c.role;
    wrap.style.opacity = String(c.opacity);
    if (c.role === 'accent') wrap.style.width = (2.4 * (c.box[2] * 16) / (c.box[3] * 9)).toFixed(3) + 'em';
    var v = doc.createElement('video');
    v.muted = true;
    v.setAttribute('muted', '');
    v.setAttribute('playsinline', '');
    v.setAttribute('preload', 'auto');
    v.setAttribute('src', c.url);
    v.style.width = (100 / c.box[2]).toFixed(3) + '%';
    v.style.height = (100 / c.box[3]).toFixed(3) + '%';
    v.style.left = (-100 * c.box[0] / c.box[2]).toFixed(3) + '%';
    v.style.top = (-100 * c.box[1] / c.box[3]).toFixed(3) + '%';
    wrap.appendChild(v);
    return wrap;
  }

  // The element keeps its own plate until the clip has a frame to show: the pack classes (which take the plate away for
  // a backplate) are added on loadeddata only, and a clip that fails to load is removed with them (the shared plate
  // stays). Never blank.
  function bindPackLoad(node, video, role) {
    var classes = ['has-pack-clip', 'pack-' + role];
    var failed = false;
    function shown() { if (!failed) classes.forEach(function (c) { node.classList.add(c); }); }
    function failedLoad() {
      failed = true;
      classes.forEach(function (c) { node.classList.remove(c); });
      var wrap = video.parentNode;
      if (wrap && wrap.parentNode) wrap.parentNode.removeChild(wrap);
    }
    if (typeof video.addEventListener !== 'function') return;
    video.addEventListener('error', failedLoad, { once: true });
    if (video.readyState >= 2) shown(); else video.addEventListener('loadeddata', shown, { once: true });
  }

  // Builds the DOM for one element (not yet shown). clip: the pack clip for its kind (or none).
  function build(doc, el, clip, win) {
    var node = doc.createElement('div');
    node.setAttribute('data-id', el.id);
    applyStyle(node, el);
    var gimg = null;
    if (el.graphic) {
      node.classList.add('has-graphic', 'graphic-' + el.graphicPlace);
      gimg = doc.createElement('img');
      gimg.className = 'graphic';
      gimg.setAttribute('alt', '');
      gimg.setAttribute('src', el.graphic);
    }
    var box = doc.createElement('div');
    box.className = 'box';
    node.appendChild(box);
    // the graphic sits inside the box: the same entrance and exit motion as the words, no shift when it appears
    if (gimg) box.appendChild(gimg);
    if (clip) {
      var pc = packClipNode(doc, clip);
      box.appendChild(pc);
      bindPackLoad(node, pc.firstChild, clip.role);
      if (win && typeof win.requestAnimationFrame === 'function') node.ujwPack = packPlayer(pc.firstChild, clip, win);
    }
    if (el.kind === 'text-label') {
      if (el.platform) node.classList.add('pf-' + el.platform);
      var t = doc.createElement('span');
      t.className = 'text';
      t.textContent = el.text;
      box.appendChild(t);
    } else if (el.kind === 'cta-pill') {
      node.classList.add('pf-' + el.platform);
      if (el.icons.indexOf('like') >= 0) box.appendChild(icon(doc, 'like', 'like'));
      var lines = doc.createElement('span');
      lines.className = 'lines';
      lines.appendChild(span(doc, 'text', el.text));
      if (el.subtext) lines.appendChild(span(doc, 'text sub', el.subtext));
      box.appendChild(lines);
      if (el.icons.indexOf('bell') >= 0 || el.bellText) {
        var btn = doc.createElement('span');
        btn.className = 'bell';
        if (el.icons.indexOf('bell') >= 0) btn.appendChild(icon(doc, 'ring', 'bell'));
        if (el.bellText) btn.appendChild(span(doc, 'text', el.bellText));
        box.appendChild(btn);
      }
    } else if (el.kind === 'sticker') {
      if (el.sparkles) box.appendChild(icon(doc, 'spark s1', 'sparkle'));
      box.appendChild(span(doc, 'text', el.text));
      if (el.arrow !== 'none') box.appendChild(icon(doc, 'arrow arrow-' + el.arrow, el.arrow));
      if (el.sparkles) box.appendChild(icon(doc, 'spark s2', 'sparkle'));
    } else if (el.kind === 'goal-bar') {
      node.classList.add('pf-' + el.platform, 'bar-' + el.bar);
      var head = doc.createElement('span');
      head.className = 'head';
      if (el.label) head.appendChild(span(doc, 'text', el.label));
      head.appendChild(span(doc, 'text count', ''));
      box.appendChild(head);
      var track = doc.createElement('span');
      track.className = 'track';
      if (el.bar === 'segmented') { for (var g = 0; g < el.segments; g++) track.appendChild(span(doc, 'seg', '')); } else track.appendChild(span(doc, 'fill', ''));
      box.appendChild(track);
      update(node, el);
    } else if (el.kind === 'timer') {
      if (el.label) box.appendChild(span(doc, 'text label', el.label));
      box.appendChild(span(doc, 'text time', el.time));
    } else if (el.kind === 'now-playing') {
      box.appendChild(icon(doc, el.disc ? 'disc' : 'note', el.disc ? 'disc' : 'note'));
      var np = doc.createElement('span');
      np.className = 'lines';
      if (el.label) np.appendChild(span(doc, 'text sub', el.label));
      np.appendChild(span(doc, 'text', el.title));
      if (el.artist) np.appendChild(span(doc, 'text sub', el.artist));
      box.appendChild(np);
    } else if (el.kind === 'lower-third') {
      node.classList.add('mode-' + el.mode);
      var lt = doc.createElement('span');
      lt.className = 'lines';
      lt.appendChild(span(doc, 'text title', el.title));
      if (el.subtitle) lt.appendChild(span(doc, 'text sub', el.subtitle));
      box.appendChild(lt);
    } else if (el.kind === 'webcam-frame') {
      node.classList.add('frame-' + el.frame);
      box.style.width = el.widthPx + 'px';
      box.style.height = el.heightPx + 'px';
      box.style.setProperty('--el-thick', el.thicknessPx + 'px');
      if (el.frame === 'brackets') ['tl', 'tr', 'bl', 'br'].forEach(function (c) { box.appendChild(span(doc, 'corner c-' + c, '')); });
    } else if (el.kind === 'ticker') {
      node.classList.add('mode-' + el.mode);
      if (el.mode === 'rotate') {
        el.items.forEach(function (it) {
          var n = doc.createElement('span');
          n.className = 'item' + (it.platform ? ' pf-' + it.platform : '');
          if (it.platform && el.style.iconStyle !== 'none') {
            var ic = doc.createElement('span'); ic.className = 'icon'; ic.textContent = ICON[it.platform] || ''; n.appendChild(ic);
          }
          n.appendChild(span(doc, 'text', it.text));
          box.appendChild(n);
        });
      } else {
        // the messages twice in a row, moved left by half: a seamless loop with no measuring (speed from the text length)
        var run = doc.createElement('span');
        run.className = 'run';
        var chars = 0;
        for (var rep = 0; rep < 2; rep++) {
          el.items.forEach(function (it) {
            if (it.platform) {
              var n = doc.createElement('span');
              n.className = 'item pf-' + it.platform;
              if (el.style.iconStyle !== 'none') {
                var ic = doc.createElement('span'); ic.className = 'icon'; ic.textContent = ICON[it.platform] || ''; n.appendChild(ic);
              }
              n.appendChild(span(doc, 'text', it.text));
              run.appendChild(n);
            } else {
              run.appendChild(span(doc, 'text', it.text));
            }
            if (el.style.separator !== 'none') run.appendChild(span(doc, 'sep', ''));
            if (rep === 0) chars += it.text.length + 4;
          });
        }
        var ms = Math.round(Math.max(4000, Math.min(120000, (chars * el.style.sizePx * 0.55 + el.style.gapPx * el.items.length) / el.speed * 1000)));
        run.style.setProperty('--el-scroll', ms + 'ms');
        box.appendChild(run);
      }
    } else if (el.kind === 'event-list') {
      el.items.forEach(function (it) {
        var n = doc.createElement('span');
        n.className = 'item' + (it.platform ? ' pf-' + it.platform : '');
        if (it.platform) { var ic = doc.createElement('span'); ic.className = 'icon'; ic.textContent = ICON[it.platform] || ''; n.appendChild(ic); }
        n.appendChild(span(doc, 'text who', it.user));
        n.appendChild(span(doc, 'text what', [it.verb, it.detail].filter(function (s) { return s !== ''; }).join(' ')));
        box.appendChild(n);
      });
    } else if (el.kind === 'image-badge') {
      var img = doc.createElement('img');
      img.setAttribute('alt', '');
      img.setAttribute('src', el.src);
      img.style.height = el.heightPx + 'px';
      box.appendChild(img);
    } else {
      el.items.forEach(function (it, i) {
        if (i > 0 && el.style.separator !== 'none' && el.style.layout === 'row') {
          var sep = doc.createElement('span');
          sep.className = 'sep';
          box.appendChild(sep);
        }
        box.appendChild(itemNode(doc, el, it));
      });
      // filled once all items and separators are in place (a hidden item hides its separator)
      update(node, el);
    }
    return node;
  }

  // Updates counts in place (same shape): only text changes, each change pulses once.
  function update(node, el) {
    if (el.kind === 'timer') { var tm = node.querySelector('.time'); if (tm && tm.textContent !== el.time) tm.textContent = el.time; return; }
    if (el.kind === 'goal-bar') { fillGoal(node, el); return; }
    if (el.kind !== 'counter-row' && el.kind !== 'social-bar') return;
    var items = node.querySelectorAll('.item');
    var shown = 0;
    for (var i = 0; i < items.length && i < el.items.length; i++) {
      if (fillItem(items[i], el, el.items[i])) shown++;
    }
    var placeholder = el.kind === 'counter-row' && shown === 0 && !PREVIEW && LIVE === false;
    node.classList.toggle('is-preview-placeholder', placeholder);
    if (placeholder && items.length && el.items.length) {
      var first = items[0];
      var it0 = el.items[0];
      first.classList.remove('is-hidden');
      first.classList.add('is-missing');
      first.lastChild.textContent = [it0.label || PLATFORM_LABEL[it0.platform] || 'Counter', '\u2014'].filter(function (s) { return s !== ''; }).join(' ');
    }
  }

  // Goal bar: count text and fill. A count that is not known: hidden on air, subtle dashed chip off air, plain note in preview=1.
  function fillGoal(node, el) {
    var c = node.querySelector('.count');
    var known = el.value !== null;
    var placeholder = !known && !PREVIEW && LIVE === false;
    node.classList.toggle('is-unknown', !known && !PREVIEW && LIVE !== false);
    node.classList.toggle('is-preview-placeholder', placeholder);
    var txt = known ? el.value + ' / ' + el.goal : (PREVIEW ? 'count not available' : (placeholder ? '\u2014 / ' + el.goal : ''));
    if (c && c.textContent !== txt) c.textContent = txt;
    var frac = known ? Math.min(1, el.value / el.goal) : 0;
    var fill = node.querySelector('.fill');
    if (fill) fill.style.width = (frac * 100).toFixed(1) + '%';
    var segs = node.querySelectorAll('.seg');
    for (var i = 0; i < segs.length; i++) { if (i < Math.round(frac * segs.length)) segs[i].classList.add('is-on'); else segs[i].classList.remove('is-on'); }
  }

  // Layout rotate: the item the server names is the one shown (same index on H and V).
  function showRotate(node, el) {
    if (el.style.layout !== 'rotate') return;
    var items = node.querySelectorAll('.item');
    for (var i = 0; i < items.length; i++) {
      if (i === el.rotateIndex % items.length) items[i].classList.add('is-active');
      else items[i].classList.remove('is-active');
    }
  }

  // Shown or hidden as the server says (timed elements, rotation groups); null = always on.
  function showVisible(node, el) {
    var on = el.visible !== false;
    if (on === node.classList.contains('is-in')) return;
    if (on) { node.classList.remove('is-leaving'); node.classList.add('is-in'); } else { node.classList.remove('is-in'); node.classList.add('is-leaving'); }
    if (node.ujwPack) { if (on) node.ujwPack.enter(); else node.ujwPack.leave(); }
  }

  // The renderer: keeps the drawn elements in step with the documents it is given.
  function createRenderer(stage, doc, win) {
    var live = {}; // id -> { node, key, exitMs }
    var clips = {}; // kind -> pack clip (D523 TP3 clips)
    var lastDoc = null;
    function remove(id) {
      var r = live[id];
      delete live[id];
      r.node.classList.remove('is-in');
      r.node.classList.add('is-leaving');
      if (r.node.ujwPack) r.node.ujwPack.leave();
      win.setTimeout(function () { if (r.node.parentNode) r.node.parentNode.removeChild(r.node); }, r.exitMs + 50);
    }
    function apply(json) {
      if (json && typeof json.live === 'boolean') LIVE = json.live;
      var list = [];
      if (json && json.on === true && Array.isArray(json.elements)) {
        json.elements.slice(0, 64).forEach(function (e) { var c = cleanElement(e); if (c) list.push(c); });
      }
      var seen = {};
      list.forEach(function (el) {
        seen[el.id] = true;
        var clip = clips[el.kind] || null;
        var key = shapeKey(el) + '|' + (clip ? JSON.stringify(clip) : '');
        var r = live[el.id];
        if (r && r.key === key) { update(r.node, el); showRotate(r.node, el); showVisible(r.node, el); return; }
        if (r) remove(el.id);
        var node = build(doc, el, clip, win);
        stage.appendChild(node);
        live[el.id] = { node: node, key: key, exitMs: el.style.exitMs };
        showRotate(node, el);
        void node.offsetWidth;
        showVisible(node, el);
      });
      Object.keys(live).forEach(function (id) { if (!seen[id]) remove(id); });
      lastDoc = json;
      return list.length;
    }
    // A new pack (theme change, switch flipped): the elements it touches are built again with the next document.
    function setPack(json) {
      var next = packClipsOf(json);
      if (JSON.stringify(next) === JSON.stringify(clips)) return false;
      clips = next;
      if (lastDoc) apply(lastDoc);
      return true;
    }
    return { apply: apply, setPack: setPack, count: function () { return Object.keys(live).length; } };
  }

  // canvas from the page query: h or v, else null (nothing is drawn).
  // preview=1 in the page query: the studio preview (plain notes for missing counts).
  function parsePreview(search) { return new URLSearchParams(search || '').get('preview') === '1'; }
  function setPreview(on) { PREVIEW = on === true; }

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
    function packTick() {
      win.fetch(PACK_PATH, { cache: 'no-store' })
        .then(function (res) { return res.ok ? res.json() : null; })
        .then(function (j) { if (j) r.setPack(j); })
        .catch(function () { /* keep the pack that is shown */ });
    }
    tick(); // the elements first; a pack that arrives later rebuilds only the elements it touches
    packTick();
    return { renderer: r, timer: win.setInterval(tick, intervalMs || POLL_MS), packTimer: win.setInterval(packTick, PACK_POLL_MS) };
  }

  root.UjwElements = {
    RANGES: RANGES, ENUMS: ENUMS, KINDS: KINDS, POLL_MS: POLL_MS, cleanStyle: cleanStyle, cleanElement: cleanElement,
    counterText: counterText, textShadow: textShadow, GLYPH: GLYPH, build: build, cleanPackClip: cleanPackClip, packClipsOf: packClipsOf, packPlayer: packPlayer, bindPackLoad: bindPackLoad, createRenderer: createRenderer, parseCanvas: parseCanvas, parsePreview: parsePreview, setPreview: setPreview, run: run
  };
})(typeof window !== 'undefined' ? window : globalThis);
