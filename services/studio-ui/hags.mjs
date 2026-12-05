// SPDX-License-Identifier: GPL-3.0-or-later
// Hardware-accelerated GPU scheduling (HAGS) line (D488 f, user-approved 2026-12-05). The host reads the Windows value
// (host.info hags: HKLM\SYSTEM\CurrentControlSet\Control\GraphicsDrivers HwSchMode, read only). Ujwalam never changes
// it: it is the user's system setting and needs a restart. This only says what it is, that turning it off MAY reduce
// stutter with the NVIDIA encoder on laptops (UNVERIFIED on this PC: it needs one stream with it on and one with it off,
// compared with the load log), and where to change it. Shown by the readiness check (gpu item) and the stream preset
// checks (a row under "this computer").

const WHERE = 'To change it: Windows Settings > System > Display > Graphics, then "Advanced graphics settings" or "Change default graphics settings", switch "Hardware-accelerated GPU scheduling", and restart the PC.';

/** { state: 'on' | 'off' | 'unset' | 'unknown', text } from host.info hags (pure). */
export function hagsLine(hags) {
  const state = ['on', 'off', 'unset'].includes(hags?.state) ? hags.state : 'unknown';
  if (state === 'on') return { state, text: `Hardware-accelerated GPU scheduling is on. On some laptops, turning it off reduces stutter with the NVIDIA encoder; this is not yet tested on this PC. ${WHERE}` };
  if (state === 'off') return { state, text: `Hardware-accelerated GPU scheduling is off (some laptops stutter less with the NVIDIA encoder this way; not yet tested on this PC). ${WHERE}` };
  if (state === 'unset') return { state, text: `Hardware-accelerated GPU scheduling has no setting stored, so Windows uses its own default. On some laptops, turning it off reduces stutter with the NVIDIA encoder; this is not yet tested on this PC. ${WHERE}` };
  return { state, text: 'Hardware-accelerated GPU scheduling could not be read (the studio host did not report it).' };
}
