// SPDX-License-Identifier: GPL-3.0-or-later
// Which transition a canvas plays on its next switch (transitionSync in server.mjs). Pure, Node stdlib only.
//
// Lowest to highest: the canvas's own transition (or the mirrored main one), Move layers between scenes (MV1, D515),
// the live theme pack's stinger (D523 TP3 clips), the random pick from the ticked looks (D517 L1), the scene's own
// transition. A part that is absent (null or undefined) is skipped; the caller leaves out a part the host refused.

/** { own, move, pack, random, scene } -> the transition that plays (or the own one, which may be undefined). */
export function pickTransition({ own, move = null, pack = null, random = null, scene } = {}) {
  let t = own;
  if (move) t = move;
  if (pack) t = pack;
  if (random) t = random;
  if (scene !== undefined) t = scene;
  return t;
}
