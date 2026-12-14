// SPDX-License-Identifier: GPL-3.0-or-later
// Where a worker Python (clip maker, OCR, face worker) may sit under a root, per platform (D529). One list for every
// caller (studio-ui/record-clips.mjs pythonIn, posting/ai-text.mjs ocrPython).

/**
 * [path parts, gpu] in the order they are tried. Windows: .venv-gpu (onnxruntime-directml), .venv, the bundled
 * runtime\python. Linux: only a CPU .venv (bin/python); GPU AI stays off there and no Python is bundled.
 */
export function pythonCandidates(platform = process.platform) {
  if (platform !== 'win32') return [[['.venv', 'bin', 'python'], false]];
  return [[['.venv-gpu', 'Scripts', 'python.exe'], true], [['.venv', 'Scripts', 'python.exe'], false], [['runtime', 'python', 'python.exe'], true]];
}
