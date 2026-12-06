// SPDX-License-Identifier: GPL-3.0-or-later
// D498: one reader for the posting queue files' items, for every reader outside the queue modules (the storage tidy,
// the recovery op). Node stdlib only, pure.
//   queueEntries(json) -> [item] | null
// The queues keep `items` as an object keyed by the post id (auto-chain.mjs upload-queue.json, instagram-queue.mjs
// instagram-queue.json); a list is accepted too. An item without an id takes its key. Anything else (no items, items of
// another type, not an object) -> null: the caller treats the queue as unreadable and keeps what it guards (fail closed).
// Why (docs/evidence/2026-12-06-instagram-packages-missing.md): a reader that took only a list read every real queue as
// empty, so post copies that Instagram jobs still waited for were removed.
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function queueEntries(json) {
  const items = isPlain(json) ? json.items : undefined;
  if (Array.isArray(items)) return items.filter(isPlain);
  if (isPlain(items)) return Object.entries(items).filter(([, v]) => isPlain(v)).map(([k, v]) => (typeof v.id === 'string' ? v : { ...v, id: k }));
  return null;
}
