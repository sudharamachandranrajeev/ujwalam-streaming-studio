// SPDX-License-Identifier: GPL-3.0-or-later
// Source checks on the native code read what the Windows build compiles (Linux port, D529): this drops the Linux-only
// branches of a C++ file, that is the body of `#ifndef _WIN32` up to its `#else` / `#endif`, and the `#else` part of
// `#ifdef _WIN32`. Other conditionals are kept as they are. Pure; no preprocessor beyond these two forms.

/** text with the Linux-only branches removed (their directive lines too). */
export function windowsSource(text) {
  const out = [];
  const stack = []; // per open #if: { ours: true when it tests _WIN32, skip: true while in its Linux branch }
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (/^#\s*ifdef\s+_WIN32\b/.test(t)) { stack.push({ ours: true, skip: false }); continue; }
    if (/^#\s*ifndef\s+_WIN32\b/.test(t)) { stack.push({ ours: true, skip: true }); continue; }
    if (/^#\s*if/.test(t)) { stack.push({ ours: false, skip: false }); if (!stack.some((s) => s.skip)) out.push(line); continue; }
    const top = stack.at(-1);
    if (/^#\s*else\b/.test(t) && top?.ours) { top.skip = !top.skip; continue; }
    if (/^#\s*endif\b/.test(t) && top) { stack.pop(); if (top.ours) continue; if (!stack.some((s) => s.skip)) out.push(line); continue; }
    if (!stack.some((s) => s.skip)) out.push(line);
  }
  return out.join('\n');
}
