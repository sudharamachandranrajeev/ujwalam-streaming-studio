// SPDX-License-Identifier: GPL-3.0-or-later
// Viewer alerts (D517 L3b): the repo port of the legacy alert box page, same behaviour. Glass cards stacked in the left
// column (centred on a vertical canvas), one sentence per event: follow, sub, gift, raid, member, donation. Events come
// from the kit's event bus (kit/rp-kit.js: the overlay server's display feed, the test bench, ?demo=1).
// Looks (Settings > Overlay and alert looks): read from /_ujwalam/looks.json?page=alerts at most once per alert (an answer
// is kept for 2 s) and used from the next alert: hold time, cards at once, which kinds show, and an imported graphic per
// kind (follow, sub, raid) with the viewer name as live text under or beside it. The page address and the shipped values
// stay the default when the server cannot be reached. Every value is clamped here as well.
// Safe DOM only (createElement + textContent; a graphic only from the element pictures route), colours from the theme
// tokens, entrance 520 ms, exit 360 ms, no flashing. Tests load it in a vm context (UjwAlerts).
(function (root) {
  'use strict';

  var TYPES = ['follow', 'sub', 'gift', 'raid', 'member', 'donation'];
  var GRAPHIC_TYPES = ['follow', 'sub', 'raid'];
  var SHIPPED = { hold: 7000, max: 3 };
  // no limits on hold and max: the legacy page has none and no guard or rule needs one (any finite number, as legacy)
  var LIMITS = {};
  var NAME_MAX = 22;
  var TAIL_MAX = 24; // the longest closing phrase kept on one line: about 230 px at the card's 22 px body text
  var IMAGE_URL_RE = /^\/_ujwalam\/element-images\/[a-z0-9][a-z0-9._-]{0,80}\.(png|jpg|jpeg|gif|webp)$/;
  var PLACES = ['under', 'beside'];
  var LOOK_MAX_AGE = 2000;

  function finiteOr(v, d) { var n = parseFloat(v); return isFinite(n) ? n : d; }

  /** The options of one alert from a getter (k -> text or null): the page address, with the looks answer on top. */
  function optionsFrom(get) {
    var t = get('types');
    var only = String(t === null || t === undefined ? '' : t).split(',').map(function (s) { return s.trim(); }).filter(Boolean);
    return { hold: finiteOr(get('hold'), SHIPPED.hold), max: finiteOr(get('max'), SHIPPED.max), only: only.slice(0, 20) };
  }
  function resolveOptions(params, look) {
    var lo = look && look.options && typeof look.options === 'object' ? look.options : {};
    return optionsFrom(function (k) {
      if (Object.prototype.hasOwnProperty.call(lo, k) && typeof lo[k] === 'string' && lo[k].length <= 200) return lo[k];
      return params.get(k);
    });
  }
  function shows(o, type) { return TYPES.indexOf(type) !== -1 && (!o.only.length || o.only.indexOf(type) !== -1); }
  /** The graphic for an alert kind from the looks answer: { url, place } or null (only element pictures, only known places). */
  function graphicFor(look, type) {
    if (GRAPHIC_TYPES.indexOf(type) === -1 || !look || !look.graphics || typeof look.graphics !== 'object') return null;
    var g = look.graphics[type];
    if (!g || typeof g !== 'object' || typeof g.url !== 'string' || !IMAGE_URL_RE.test(g.url)) return null;
    return { url: g.url, place: PLACES.indexOf(g.place) !== -1 ? g.place : 'under' };
  }
  /** A viewer name as shown beside a graphic: plain text, at most NAME_MAX characters (an ellipsis marks a cut). */
  function capName(name) {
    var s = Array.from(String(name == null || name === '' ? 'Someone' : name).replace(/[\u0000-\u001f\u007f]/g, ''));
    return s.length > NAME_MAX ? s.slice(0, NAME_MAX - 1).join('') + '…' : s.join('');
  }
  /** One sentence per event, sentence case, ending with "!": a list of { chip }, { name } and plain strings. */
  function sentence(type, d, cap) {
    d = d && typeof d === 'object' ? d : {};
    var nm = function (n) { return cap ? capName(n) : String(n || 'Someone'); };
    var who = function (platform, name) { return [{ chip: String(platform || '') }, ' ', { name: nm(name) }]; };
    var tier = function () { return String(Number(d.tier) || 1); };
    switch (type) {
      case 'follow': return who(d.platform, d.user).concat(' just followed!');
      case 'sub': return d.months > 1 ? who(d.platform, d.user).concat(' resubscribed for ' + Number(d.months) + ' months!')
        : who(d.platform, d.user).concat(' just subscribed at Tier ' + tier() + '!');
      case 'gift': return d.recipient ? who(d.platform, d.user).concat(' just gifted ', who(d.platform, d.recipient), ' a Tier ' + tier() + ' subscription!')
        : who(d.platform, d.user).concat(' just gifted ' + (Number(d.count) || 1) + ' Tier ' + tier() + ' subs!');
      case 'raid': return who(d.platform, d.user).concat(' is raiding with ' + (Number(d.viewers) || 0) + ' viewers!');
      case 'member': return who(d.platform, d.user).concat(' became a member!');
      case 'donation': return who(d.platform, d.user).concat(' sent ' + String(d.amount == null ? '' : d.amount) + '!');
      default: return [];
    }
  }

  /** True when a plate colour token (#rgb or #rrggbb) is dark: the sentence then takes the light ink token (a theme pack
   * with a dark plate, D523), else the plate keeps its dark ink as before. Anything unreadable counts as light. */
  function plateIsDark(value) {
    var m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(value || '').trim());
    if (!m) return false;
    var h = m[1].length === 3 ? m[1].replace(/(.)/g, '$1$1') : m[1];
    var lin = function (i) { var c = parseInt(h.slice(i, i + 2), 16) / 255; return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
    return 0.2126 * lin(0) + 0.7152 * lin(2) + 0.0722 * lin(4) < 0.18;
  }

  /** The looks answer for one page: refresh() at most once per alert, an answer kept for LOOK_MAX_AGE ms. */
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
    var doc = win.document, RP = win.RP;
    var Q = new win.URLSearchParams(win.location.search);
    var column = doc.getElementById('column');
    var perf = win.performance;
    function now() { return perf && perf.now ? perf.now() : Date.now(); }
    var looks = createLookClient('alerts', win.fetch ? win.fetch.bind(win) : null, now);
    function posNum(k, d) { var v = parseFloat(Q.get(k)); return isFinite(v) ? Math.min(4000, Math.max(-4000, v)) : d; }
    if (Q.has('x')) column.style.setProperty('--x', posNum('x', 24) + 'px');
    if (Q.has('y')) column.style.setProperty('--y', posNum('y', 210) + 'px');

    function el(tag, cls) { var e = doc.createElement(tag); if (cls) e.className = cls; return e; }
    function chip(platform) {
      if (RP && typeof RP.chip === 'function') { try { return RP.chip(platform, typeof RP.iconFor === 'function' ? RP.iconFor(platform) : null); } catch (e) { /* plain chip below */ } }
      var p = String(platform || '').toLowerCase().replace(/[^a-z0-9-]/g, '');
      var c = el('span', 'rp-chip rp-chip--' + p), s = el('span');
      s.textContent = p.slice(0, 2).toUpperCase();
      c.appendChild(s);
      return c;
    }
    function lineOf(parts) {
      var line = el('p', 'rp-alert__line');
      var who = null; // a platform chip and the name after it never break apart
      parts.forEach(function (n, i) {
        if (typeof n === 'string' && i === parts.length - 1 && n.length <= TAIL_MAX) {
          // a short closing phrase ("a Tier 1 subscription!") stays on one line instead of leaving one word behind
          // the space before it stays outside, so the line may still break between the name and the phrase
          var lead = n.length - n.replace(/^\s+/, '').length;
          if (lead) line.appendChild(doc.createTextNode(n.slice(0, lead)));
          var tail = el('span', 'ujw-tail'); tail.textContent = n.slice(lead); line.appendChild(tail);
        } else if (typeof n === 'string') (who && n === ' ' ? who : line).appendChild(doc.createTextNode(n));
        else if (n && typeof n.chip === 'string') { who = el('span', 'ujw-who'); who.appendChild(chip(n.chip)); line.appendChild(who); }
        else if (n && typeof n.name === 'string') { var s = el('strong'); s.textContent = n.name; (who || line).appendChild(s); who = null; }
      });
      return line;
    }
    function plateDark() {
      try { return plateIsDark(win.getComputedStyle(doc.documentElement).getPropertyValue('--plate-bone')); } catch (e) { return false; }
    }
    function leave(card) {
      if (card.classList.contains('is-leaving')) return;
      card.classList.add('is-leaving');
      card.addEventListener('animationend', function () { card.remove(); }, { once: true });
      setTimeout(function () { if (card.parentNode) card.remove(); }, 600); // a layer that is not drawn sends no animationend
    }
    function show(type, d) {
      var look = looks.current();
      var o = resolveOptions(Q, look);
      looks.refresh(); // at most one read per alert; a change shows from the next alert
      if (!shows(o, type)) return;
      var g = graphicFor(look, type);
      var card = el('div', 'rp-alert' + (g ? ' ujw-alert--graphic ujw-place-' + g.place : ''));
      card.setAttribute('data-type', type);
      if (plateDark()) card.classList.add('ujw-plate-dark'); // read per alert: the theme may change while live
      if (g) {
        var box = el('div', 'ujw-alert__graphic');
        var img = el('img');
        img.alt = '';
        img.decoding = 'async';
        img.addEventListener('error', function () { box.remove(); card.classList.remove('ujw-alert--graphic'); });
        img.src = g.url;
        box.appendChild(img);
        card.appendChild(box);
      }
      var words = g ? el('div', 'ujw-alert__words') : card;
      words.appendChild(lineOf(sentence(type, d, !!g)));
      if (type === 'donation' && d && d.message) { var note = el('p', 'rp-alert__note'); note.textContent = String(d.message); words.appendChild(note); }
      if (g) card.appendChild(words);
      column.appendChild(card);
      var live = column.querySelectorAll('.rp-alert:not(.is-leaving)');
      for (var i = 0; i < live.length - o.max; i++) leave(live[i]);
      setTimeout(function () { leave(card); }, o.hold);
    }

    looks.refresh(); // the first look before the first alert
    if (RP && typeof RP.on === 'function') {
      TYPES.forEach(function (type) { RP.on(type, function (d) { show(type, d); }); });
      if (typeof RP.demo === 'function') {
        // sample viewers only (placeholders, never real names)
        RP.demo([
          { type: 'gift', data: { platform: 'twitch', user: 'ViewerOne', recipient: 'ViewerTwo', tier: 1 } },
          { type: 'follow', data: { platform: 'twitch', user: 'ViewerTwo' } },
          { type: 'member', data: { platform: 'youtube', user: 'ViewerThree' } },
          { type: 'raid', data: { platform: 'twitch', user: 'ViewerOne', viewers: 42 } },
          { type: 'donation', data: { platform: 'youtube', user: 'ViewerThree', amount: '$5.00', message: 'Clutch!' } }
        ]);
      }
    }
    win.UjwAlertBox = { show: show };
  }

  root.UjwAlerts = { TYPES: TYPES, GRAPHIC_TYPES: GRAPHIC_TYPES, SHIPPED: SHIPPED, LIMITS: LIMITS, NAME_MAX: NAME_MAX, LOOK_MAX_AGE: LOOK_MAX_AGE,
    optionsFrom: optionsFrom, resolveOptions: resolveOptions, shows: shows, graphicFor: graphicFor, capName: capName, plateIsDark: plateIsDark, sentence: sentence,
    createLookClient: createLookClient, start: start };
  if (root.document && root.document.getElementById && root.document.getElementById('column')) start(root);
})(this);
