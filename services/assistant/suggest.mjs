// SPDX-License-Identifier: GPL-3.0-or-later
// D518 AI assistant: a suggested change. The model may end its answer with one fenced block
//
//   ```ujwalam-suggestion
//   {"title": "Calmer kill effect", "route": "/ui/api/look-settings/effects/item",
//    "body": {"op": "save", "page": "game-effects", "id": "kill-burst", "params": {"intensity": 0.6}}}
//   ```
//
// It is checked here against an allowlist: only the Looks save / reset / choice routes (D517), only their known body
// keys, plain ids and plain values. The route itself checks the values against the look's schema again when the user
// clicks Apply (unknown keys, wrong types, out of range and past the flash guard are refused there). Anything else, or
// more than one block, is shown as text only. The assistant never calls a route itself: Apply is the user's click.
export const SUGGESTION_FENCE = 'ujwalam-suggestion';

const ID = /^[a-z0-9][a-z0-9_.-]{0,79}$/;
const PARAM_KEY = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isId = (v) => typeof v === 'string' && ID.test(v);

const itemShape = (where) => ({ need: ['op', where, 'id'], opt: ['params'], ops: ['save', 'reset'] });
const choiceShape = (where) => ({ need: [where, 'mode'], opt: ['group', 'ticked'], modes: ['fixed', 'random', 'switches'] });

/** The routes Apply may call, with their body shape. `where` names the page key of each family. */
export const APPLY_ROUTES = Object.freeze({
  '/ui/api/look-settings/item': itemShape('category'),
  '/ui/api/look-settings/choice': { need: ['category', 'mode'], opt: ['ticked'], modes: ['fixed', 'random'] },
  '/ui/api/look-settings/transitions/item': itemShape('canvas'),
  '/ui/api/look-settings/effects/item': itemShape('page'),
  '/ui/api/look-settings/effects/choice': choiceShape('page'),
  '/ui/api/look-settings/chat/item': itemShape('page'),
  '/ui/api/look-settings/chat/choice': choiceShape('page'),
  '/ui/api/look-settings/mission-scenes/item': itemShape('page'),
  '/ui/api/look-settings/mission-scenes/choice': choiceShape('page'),
});

function value(v) {
  if (typeof v === 'boolean') return true;
  if (typeof v === 'number') return Number.isFinite(v);
  if (typeof v === 'string') return v.length <= 200;
  return false;
}

/** Pure: problems of one suggestion ([] = fine). */
export function suggestionProblems(s) {
  if (!isPlain(s)) return ['not an object'];
  const p = [];
  for (const k of Object.keys(s)) if (!['title', 'why', 'route', 'body'].includes(k)) p.push(`unknown key ${k}`);
  if (typeof s.title !== 'string' || !s.title.trim() || s.title.length > 120) p.push('title');
  if (s.why !== undefined && (typeof s.why !== 'string' || s.why.length > 600)) p.push('why');
  const shape = typeof s.route === 'string' && Object.hasOwn(APPLY_ROUTES, s.route) ? APPLY_ROUTES[s.route] : null;
  if (!shape) return [...p, 'route not allowed'];
  const b = s.body;
  if (!isPlain(b)) return [...p, 'body'];
  for (const k of Object.keys(b)) if (!shape.need.includes(k) && !shape.opt.includes(k)) p.push(`body key ${k}`);
  for (const k of shape.need) if (!(k in b)) p.push(`body needs ${k}`);
  for (const k of ['category', 'canvas', 'page', 'id', 'group']) if (k in b && !isId(b[k])) p.push(`body ${k}`);
  if ('op' in b && !shape.ops?.includes(b.op)) p.push('body op');
  if ('mode' in b && !shape.modes?.includes(b.mode)) p.push('body mode');
  if ('ticked' in b && !(Array.isArray(b.ticked) && b.ticked.length <= 50 && b.ticked.every(isId))) p.push('body ticked');
  if (b.mode === 'fixed' || b.mode === 'random') { if (!Array.isArray(b.ticked) || b.ticked.length === 0) p.push('body ticked'); }
  if ('params' in b) {
    if (b.op !== 'save' || !isPlain(b.params)) p.push('body params');
    else {
      const ks = Object.keys(b.params);
      if (ks.length === 0 || ks.length > 40) p.push('body params');
      for (const k of ks) if (!PARAM_KEY.test(k) || !value(b.params[k])) p.push(`param ${k.slice(0, 40)}`);
    }
  } else if (b.op === 'save') p.push('body params');
  return p;
}

const show = (v) => (typeof v === 'string' ? `"${v}"` : String(v));

/** Pure: the change in plain words. */
export function describeSuggestion(s) {
  const b = s.body;
  const page = b.category ?? b.page ?? b.canvas;
  if (b.op === 'reset') return `Put the look "${b.id}" (${page}) back to how it ships.`;
  if (b.op === 'save') return `Change the look "${b.id}" (${page}): ${Object.entries(b.params).map(([k, v]) => `${k} to ${show(v)}`).join(', ')}.`;
  if (b.mode === 'switches') return `Let the switches decide which look plays (${page}${b.group ? `, ${b.group}` : ''}).`;
  return `${b.mode === 'fixed' ? 'Always play' : 'Play at random from'} ${b.ticked.map((x) => `"${x}"`).join(', ')} (${page}${b.group ? `, ${b.group}` : ''}).`;
}

/**
 * Pure: split a model answer into the text and at most one checked suggestion.
 * -> { text, suggestion: { title, why, route, body, words } | null, refused: string|null }
 */
export function parseAnswer(answer) {
  const raw = String(answer ?? '');
  const re = new RegExp('```' + SUGGESTION_FENCE + '\\s*\\n([\\s\\S]*?)```', 'g');
  const blocks = [...raw.matchAll(re)];
  const text = raw.replace(re, '').trim();
  if (blocks.length === 0) return { text, suggestion: null, refused: null };
  if (blocks.length > 1) return { text: raw.trim(), suggestion: null, refused: 'The answer held more than one change, so none can be applied.' };
  let s;
  try { s = JSON.parse(blocks[0][1]); } catch { return { text: raw.trim(), suggestion: null, refused: 'The suggested change could not be read, so it cannot be applied.' }; }
  const problems = suggestionProblems(s);
  if (problems.length) return { text: raw.trim(), suggestion: null, refused: 'The suggested change is not one Ujwalam can apply, so it is shown as text only.' };
  return { text, suggestion: { title: s.title.trim(), why: s.why ?? '', route: s.route, body: s.body, words: describeSuggestion(s) }, refused: null };
}

/** The part of the prompt that tells the model how to suggest a change. */
export function suggestionHelp() {
  return [
    'If a change to a look would help, you may end your answer with exactly one block like this (JSON, nothing else in it):',
    '```' + SUGGESTION_FENCE,
    '{"title": "short name", "why": "one sentence", "route": "/ui/api/look-settings/effects/item", "body": {"op": "save", "page": "<page>", "id": "<look id>", "params": {"<setting>": <value>}}}',
    '```',
    `Allowed routes: ${Object.keys(APPLY_ROUTES).join(', ')}. Use only page, look ids and setting names you saw in the settings above; if unsure, give no block.`,
  ].join('\n');
}
