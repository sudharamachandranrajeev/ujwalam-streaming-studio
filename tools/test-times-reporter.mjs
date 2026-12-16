// SPDX-License-Identifier: GPL-3.0-or-later
// `node --test` reporter used by tools/run-tests.mjs (D539): one JSON line per test file when that file ends,
// { file, ms, ok }. ms is node's own duration for the whole file (its child process, from start to exit), so the
// runner can rank the slow files. The spec reporter still writes the normal output to stdout beside this one.
import path from 'node:path';

/** The line for a file's own test:complete event, else null. A file's own event is the nesting-0 test whose name is
 *  the file path as passed on the command line (relative to cwd); the file's top-level tests have their own names. */
export function fileLine(event, cwd = process.cwd()) {
  const d = event?.data;
  if (event?.type !== 'test:complete' || d?.nesting !== 0 || typeof d.file !== 'string' || typeof d.name !== 'string') return null;
  if (path.resolve(cwd, d.name) !== path.resolve(d.file)) return null;
  const ms = d.details?.duration_ms;
  return `${JSON.stringify({ file: d.file, ms: typeof ms === 'number' ? ms : null, ok: d.details?.passed === true })}\n`;
}

export default async function* timesReporter(source) {
  for await (const event of source) {
    const line = fileLine(event);
    if (line) yield line;
  }
}
