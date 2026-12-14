// SPDX-License-Identifier: GPL-3.0-or-later
// Ujwalam chat layer (D535, user request 2026-12-14): the live chat list on stream, in one of 8 animated styles (the
// registry presets chat-list-*, function chat-list-rail). Newest message at the bottom of the layer's box; the oldest
// leaves when there are more than `lines`, when the box is full, or after holdSec seconds (0 = until pushed out).
// Chat comes from the overlay server's display feed (services/overlay-server/bridge.mjs, /display: full text and roles):
// the page subscribes to Twitch ChatMessage, YouTube Message and Kick ChatMessage. The event model carries no deleted
// messages and no first-time-chatter mark, so the page has neither (D535).
// Chat text is untrusted: textContent only, never markup; name 24 and message 180 characters at most; control and
// direction-override characters removed; no links (text only) and no images. Options: Settings > Chat layer through
// /_ujwalam/looks.json?page=chat (read every LOOK_EVERY ms, so a change shows at once, also while live); a value in the
// page address wins (previews); every value is clamped here as well. The feature switch "chat-layer" (flags.json) hides
// the list when it is off. Timing: entrances under 600 ms, exits under 400 ms; the neon flicker (2 dips) may start at
// most once a second, so at most 2 flashes a second. Tests load this file in a vm context (UjwChatList).
(function (root) {
  'use strict';

  var STYLES = ['classic-rail', 'neon-flicker', 'glass-drift', 'terminal-type', 'comic-pop', 'tactical-hud', 'card-stack', 'holo-scan'];
  // in / out ms per style (the CSS reads them as --in / --out; tactical-hud's wipe ends at 180 + 320 = 500 ms)
  var TIMING = {
    'classic-rail': { enter: 220, exit: 300 },
    'neon-flicker': { enter: 480, exit: 320 },
    'glass-drift': { enter: 520, exit: 360 },
    'terminal-type': { enter: 560, exit: 260 },
    'comic-pop': { enter: 420, exit: 240 },
    'tactical-hud': { enter: 500, exit: 320 },
    'card-stack': { enter: 460, exit: 300 },
    'holo-scan': { enter: 560, exit: 340 },
  };
  var ENTER_MAX = 599, EXIT_MAX = 399;
  var FLICKER_GAP_MS = 1000, FLASHES_PER_FLICKER = 2;
  var NAME_MAX = 24, TEXT_MAX = 180, BOTS_MAX = 50;
  var DEFAULTS = { style: 'classic-rail', lines: 6, holdSec: 0, sizePx: 22, widthPct: 100, align: 'left', showPlatform: true,
    highlightRoles: true, hideCommands: true, hideBots: 'nightbot, streamelements, streamlabs, moobot, fossabot' };
  var LIMITS = { lines: [1, 12], holdSec: [0, 300], sizePx: [14, 40], widthPct: [40, 100] };
  var BOOLS = ['showPlatform', 'highlightRoles', 'hideCommands'];
  var ALIGNS = ['left', 'right'];
  var BOTS_RE = /^[A-Za-z0-9_., -]{0,300}$/;
  var SOURCES = { Twitch: { platform: 'twitch', type: 'ChatMessage' }, YouTube: { platform: 'youtube', type: 'Message' }, Kick: { platform: 'kick', type: 'ChatMessage' } };
  var PLATFORM_TEXT = { youtube: 'YT', twitch: 'TW', kick: 'KICK' };
  // the strongest role first: its tag and its highlight class
  var ROLES = [['broadcaster', 'HOST', 'is-mod'], ['moderator', 'MOD', 'is-mod'], ['vip', 'VIP', 'is-vip'], ['member', 'MEMBER', 'is-member'], ['subscriber', 'SUB', 'is-member']];
  var LOOK_EVERY = 4000, FLAG_EVERY = 5000;
  // removed from names and messages: C0/C1 controls, zero-width and direction marks/overrides/isolates
  var STRIP_RE = /[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁠-⁩﻿]/g;

  function clamp(n, lim, d) { var x = Number(n); if (!isFinite(x)) return d; return Math.min(lim[1], Math.max(lim[0], Math.round(x))); }
  function boolOf(v, d) {
    if (v === true || v === false) return v;
    var s = String(v == null ? '' : v).toLowerCase();
    if (s === 'true' || s === '1' || s === 'on') return true;
    if (s === 'false' || s === '0' || s === 'off') return false;
    return d;
  }
  /** Plain display text: controls and direction marks removed, white space collapsed, at most `limit` characters (code
   *  points; an ellipsis marks a cut). */
  function clean(text, limit) {
    var s = Array.from(String(text == null ? '' : text).replace(STRIP_RE, '').replace(/\s+/g, ' ').trim());
    return s.length > limit ? s.slice(0, limit - 1).join('') + '…' : s.join('');
  }
  /** The bot names to hide: lower case, trimmed, at most BOTS_MAX. */
  function botList(s) {
    if (typeof s !== 'string' || !BOTS_RE.test(s)) return [];
    return s.split(',').map(function (x) { return x.trim().toLowerCase(); }).filter(Boolean).slice(0, BOTS_MAX);
  }

  /** The options from the page address (params: URLSearchParams) with the looks answer under it (look: { page, options }):
   *  an address value wins (previews), then the saved value, then the shipped default; each clamped. */
  function resolveOptions(params, look) {
    var lo = look && look.options && typeof look.options === 'object' && !Array.isArray(look.options) ? look.options : {};
    function get(k) {
      var q = params && params.get ? params.get(k) : null;
      if (q !== null && q !== undefined && q !== '') return String(q).slice(0, 300);
      if (Object.prototype.hasOwnProperty.call(lo, k) && (typeof lo[k] === 'string' || typeof lo[k] === 'number' || typeof lo[k] === 'boolean')) return String(lo[k]).slice(0, 300);
      return null;
    }
    var o = {};
    var st = get('style');
    o.style = STYLES.indexOf(st) !== -1 ? st : DEFAULTS.style;
    Object.keys(LIMITS).forEach(function (k) { var v = get(k); o[k] = v === null ? DEFAULTS[k] : clamp(v, LIMITS[k], DEFAULTS[k]); });
    var al = get('align');
    o.align = ALIGNS.indexOf(al) !== -1 ? al : DEFAULTS.align;
    BOOLS.forEach(function (k) { o[k] = boolOf(get(k), DEFAULTS[k]); });
    var b = get('hideBots');
    o.hideBots = b !== null && BOTS_RE.test(b) ? b : DEFAULTS.hideBots;
    o.bots = botList(o.hideBots);
    o.timing = TIMING[o.style];
    return o;
  }

  /** A feed envelope -> { platform, name, text, roles } or null (unknown source or type, no text). */
  function parseEnvelope(f) {
    if (!f || typeof f !== 'object' || !f.event || typeof f.event !== 'object' || !f.data || typeof f.data !== 'object') return null;
    var src = Object.prototype.hasOwnProperty.call(SOURCES, f.event.source) ? SOURCES[f.event.source] : null;
    if (!src || f.event.type !== src.type) return null;
    var d = f.data;
    var raw = typeof d.message === 'string' ? d.message : (typeof d.text === 'string' ? d.text : null);
    if (raw === null) return null;
    var user = d.user && typeof d.user === 'object' ? d.user : {};
    var roles = [];
    if (Array.isArray(user.badges)) {
      user.badges.slice(0, 12).forEach(function (b) {
        var n = b && typeof b === 'object' ? String(b.name || '').toLowerCase() : '';
        if (n && roles.indexOf(n) === -1) roles.push(n);
      });
    }
    return { platform: src.platform, name: String(user.name == null ? '' : user.name), text: raw, roles: roles };
  }

  /** Why a message is not shown ('command', 'bot', 'empty') or '' when it is. */
  function hiddenWhy(msg, o) {
    var text = clean(msg.text, TEXT_MAX);
    if (!text) return 'empty';
    if (o.hideCommands && text.charAt(0) === '!') return 'command';
    var name = clean(msg.name, 200).toLowerCase();
    if (name && o.bots.indexOf(name) !== -1) return 'bot';
    return '';
  }
  /** The strongest role of a message: { tag, cls } or null. */
  function roleOf(roles) {
    for (var i = 0; i < ROLES.length; i++) if (roles && roles.indexOf(ROLES[i][0]) !== -1) return { tag: ROLES[i][1], cls: ROLES[i][2] };
    return null;
  }

  /** One line: li.msg > span.msg__plat, span.msg__body > (span.msg__role) span.msg__name span.msg__text. Text only. */
  function buildLine(doc, msg) {
    var el = function (tag, cls, text) { var n = doc.createElement(tag); n.className = cls; if (text !== undefined) n.textContent = text; return n; };
    var li = el('li', 'msg msg--' + msg.platform);
    var role = roleOf(msg.roles);
    if (role) li.classList.add(role.cls);
    li.appendChild(el('span', 'msg__plat', PLATFORM_TEXT[msg.platform] || ''));
    var body = el('span', 'msg__body');
    if (role) body.appendChild(el('span', 'msg__role', role.tag));
    body.appendChild(el('span', 'msg__name', clean(msg.name, NAME_MAX) || 'Someone'));
    body.appendChild(el('span', 'msg__text', clean(msg.text, TEXT_MAX)));
    li.appendChild(body);
    return li;
  }

  /** The list on one element. deps: { doc, now(), setTimeout, clearTimeout }. */
  function createChatList(list, deps) {
    var o = resolveOptions(null, null);
    var lastFlicker = -Infinity;
    var flickers = []; // start times, for tests and the probe
    var on = true;
    function active() { return Array.prototype.filter.call(list.children, function (n) { return !n.classList.contains('is-leaving'); }); }
    function leave(n) {
      if (!n || n.classList.contains('is-leaving')) return;
      if (n._hold) { deps.clearTimeout(n._hold); n._hold = null; }
      n.classList.add('is-leaving');
      // removed by a timer, not animationend: a hidden page (or no animation) still clears
      deps.setTimeout(function () { if (n.parentNode) n.parentNode.removeChild(n); }, o.timing.exit + 40);
    }
    function trim() {
      var a = active();
      while (a.length > o.lines) leave(a.shift());
      // a full box: a line pushed past the top goes at once (the box is the layer: a smaller layer shows fewer lines).
      // The list is bottom-aligned, so an overflow shows as the first line starting above the box (offsetTop < 0).
      var guard = 0;
      while (guard++ < 30) {
        var first = list.children[0];
        if (!first || typeof first.offsetTop !== 'number' || first.offsetTop >= 0) break;
        if (!first.classList.contains('is-leaving') && active().length <= 1) break;
        if (first._hold) { deps.clearTimeout(first._hold); first._hold = null; }
        list.removeChild(first);
      }
    }
    function apply(next) {
      o = next;
      list.className = 'chat s-' + o.style + (o.align === 'right' ? ' align-right' : '') + (o.showPlatform ? '' : ' no-plat') + (o.highlightRoles ? ' hl' : '') + (on ? '' : ' is-off');
      if (list.style && list.style.setProperty) {
        list.style.setProperty('--sz', o.sizePx + 'px');
        list.style.setProperty('--w', o.widthPct + '%');
        list.style.setProperty('--in', o.timing.enter + 'ms');
        list.style.setProperty('--out', o.timing.exit + 'ms');
      }
      trim();
    }
    function add(msg) {
      if (!on || !msg) return '';
      var why = hiddenWhy(msg, o);
      if (why) return why;
      var li = buildLine(deps.doc, msg);
      if (o.style === 'neon-flicker') {
        var t = deps.now();
        if (t - lastFlicker >= FLICKER_GAP_MS) { lastFlicker = t; flickers.push(t); if (flickers.length > 50) flickers.shift(); li.classList.add('fx-flicker'); }
        else li.classList.add('fx-soft');
      }
      list.appendChild(li);
      if (o.holdSec > 0) li._hold = deps.setTimeout(function () { li._hold = null; leave(li); }, o.holdSec * 1000);
      trim();
      return 'shown';
    }
    function setOn(v) {
      on = v !== false;
      if (!on) active().forEach(leave);
      apply(o);
    }
    apply(o);
    return { add: add, apply: apply, setOn: setOn, options: function () { return o; }, flickers: function () { return flickers.slice(); }, count: function () { return active().length; } };
  }

  // placeholder chat for previews (demo=1): no real viewer names
  var DEMO = [
    { platform: 'youtube', name: 'ViewerOne', text: 'that push was clean 🔥', roles: [] },
    { platform: 'twitch', name: 'ModeratorOne', text: 'GG everyone, keep chat friendly', roles: ['moderator'] },
    { platform: 'kick', name: 'ViewerTwo', text: 'what sensitivity are you on?', roles: [] },
    { platform: 'youtube', name: 'MemberOne', text: 'first time catching it live, hello from the night shift 👋', roles: ['member'] },
    { platform: 'twitch', name: 'ViewerThree', text: '!uptime', roles: [] },
    { platform: 'kick', name: 'VipOne', text: 'clutch!! 1v3 with the last mag', roles: ['vip'] },
    { platform: 'twitch', name: 'ViewerFourWithAVeryLongNameIndeed', text: 'a long message to show the cut: ' + new Array(40).join('so close '), roles: ['subscriber'] },
  ];

  var api = { STYLES: STYLES, TIMING: TIMING, ENTER_MAX: ENTER_MAX, EXIT_MAX: EXIT_MAX, FLICKER_GAP_MS: FLICKER_GAP_MS,
    FLASHES_PER_FLICKER: FLASHES_PER_FLICKER, NAME_MAX: NAME_MAX, TEXT_MAX: TEXT_MAX, DEFAULTS: DEFAULTS, LIMITS: LIMITS, DEMO: DEMO,
    clean: clean, botList: botList, resolveOptions: resolveOptions, parseEnvelope: parseEnvelope, hiddenWhy: hiddenWhy, roleOf: roleOf,
    buildLine: buildLine, createChatList: createChatList };
  root.UjwChatList = api;

  // ---------- the page ----------
  var doc = root.document;
  var listEl = doc && doc.getElementById ? doc.getElementById('chat') : null;
  if (!listEl || typeof root.URLSearchParams !== 'function' || !root.location) return;
  var q = new root.URLSearchParams(root.location.search);
  var now = function () { return root.performance && root.performance.now ? root.performance.now() : Date.now(); };
  var chat = createChatList(listEl, { doc: doc, now: now, setTimeout: root.setTimeout.bind(root), clearTimeout: root.clearTimeout.bind(root) });
  var look = null;
  chat.apply(resolveOptions(q, look));
  if (doc.documentElement && q.get('canvas') === 'v') doc.documentElement.classList.add('rp-vertical');

  function getJson(url, done) {
    if (typeof root.fetch !== 'function') return;
    root.fetch(url, { cache: 'no-store' }).then(function (r) { return r.ok ? r.json() : null; }).then(done, function () { done(null); });
  }
  // looks: a saved change shows at once (the page address still wins)
  var refreshLook = function () {
    getJson('/_ujwalam/looks.json?page=chat', function (j) {
      if (!j || j.page !== 'chat' || !j.options || typeof j.options !== 'object') return;
      var next = resolveOptions(q, j);
      if (JSON.stringify(next) !== JSON.stringify(chat.options())) chat.apply(next);
      look = j;
    });
  };
  refreshLook();
  root.setInterval(refreshLook, LOOK_EVERY);
  // the feature switch: only an exact false hides the list (no flags source = shown, e.g. a browser preview)
  var refreshFlag = function () { getJson('/_ujwalam/flags.json', function (j) { chat.setOn(!(j && j['chat-layer'] === false)); }); };
  refreshFlag();
  root.setInterval(refreshFlag, FLAG_EVERY);

  if (q.get('demo') === '1') {
    var i = 0;
    var next = function () { chat.add(DEMO[i % DEMO.length]); i++; };
    for (var k = 0; k < 4; k++) root.setTimeout(next, 60 + k * 160);
    root.setInterval(next, 1800);
    return;
  }

  // ---------- the display feed (loopback only, read only) ----------
  var host = q.get('sbHost') || '127.0.0.1';
  var port = Number(q.get('sbPort'));
  var rawPath = q.get('sbPath') || '/display';
  var feedPath = /^\/[A-Za-z0-9/_-]{0,64}$/.test(rawPath) ? rawPath : '/display';
  if ((host !== '127.0.0.1' && host !== 'localhost') || !(port > 0 && port < 65536 && Math.floor(port) === port) || typeof root.WebSocket !== 'function') return;
  var url = 'ws://' + host + ':' + port + feedPath;
  var wait = 1000;
  var connect = function () {
    var ws;
    try { ws = new root.WebSocket(url); } catch (_e) { root.setTimeout(connect, wait); return; }
    ws.onopen = function () {
      wait = 1000;
      ws.send(JSON.stringify({ request: 'Subscribe', id: 'ujwalam-chat-list', events: { Twitch: ['ChatMessage'], YouTube: ['Message'], Kick: ['ChatMessage'] } }));
    };
    ws.onmessage = function (m) {
      if (typeof m.data !== 'string' || m.data.length > 20000) return;
      var f;
      try { f = JSON.parse(m.data); } catch (_e) { return; }
      var msg = parseEnvelope(f);
      if (msg) chat.add(msg);
    };
    ws.onclose = function () { root.setTimeout(connect, wait); wait = Math.min(10000, wait * 2); };
  };
  connect();
})(this);
