// SPDX-License-Identifier: GPL-3.0-or-later
// App version strings (1.0 plan, Phase 7, 2026-12-02): "X.Y.Z" (a release, from 1.0.0 on) or "X.Y.Z-alpha.N" (the alpha
// builds before it). Ordered by X.Y.Z, then a release after every alpha of the same X.Y.Z (semver's pre-release rule), so
// 1.0.0 > 0.1.0-alpha.56 and 1.0.0 > 1.0.0-alpha.3. Each number has 1-6 digits. The same grammar is in
// app/setup/src/setup.cpp (parseVer) and tools/package/Install-Ujwalam.ps1; tests/version.test.mjs keeps them in step.
//   VERSION_SRC                 the pattern source (no anchors), for building file-name patterns
//   parseVersion(s) -> { major, minor, patch, alpha: N | null, text } | null
//   cmpVersion(a, b) -> -1 | 0 | 1  (an unparseable version sorts before every valid one)

export const VERSION_SRC = String.raw`\d{1,6}\.\d{1,6}\.\d{1,6}(?:-alpha\.\d{1,6})?`;
const FULL = new RegExp(String.raw`^(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?:-alpha\.(\d{1,6}))?$`);

export function parseVersion(s) {
  const m = typeof s === 'string' ? FULL.exec(s) : null;
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), alpha: m[4] === undefined ? null : Number(m[4]), text: s };
}

export function cmpVersion(a, b) {
  const x = parseVersion(a); const y = parseVersion(b);
  if (!x || !y) return x === y ? 0 : x ? 1 : -1;
  // a release ranks after every alpha of the same X.Y.Z
  const key = (v) => [v.major, v.minor, v.patch, v.alpha === null ? Infinity : v.alpha];
  const kx = key(x); const ky = key(y);
  for (let i = 0; i < 4; i++) if (kx[i] !== ky[i]) return kx[i] < ky[i] ? -1 : 1;
  return 0;
}
