// SPDX-License-Identifier: GPL-3.0-or-later
// Chat readers in plain words (R1 phase 5, 2026-11-29). YouTube, Twitch and Kick chat all reach the event core through
// one read-only Streamer.bot connection (D2, streamerbot/connector.mjs), so the three readers connect and disconnect
// together. On the 2026-11-28 stream that connection never came up and nothing said so: the connector retried a refused
// address in silence. These lines make each reader's state visible in the launcher log. Codes and addresses only,
// never chat text.

export const SB_PLATFORMS = Object.freeze(['youtube', 'twitch', 'kick']);
export const PLATFORM_LABELS = Object.freeze({ youtube: 'YouTube', twitch: 'Twitch', kick: 'Kick', facebook: 'Facebook' });

/** "a, b and c" */
export function joinWords(words) {
  if (words.length <= 1) return words.join('');
  return `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`;
}

const hostPort = (url) => { try { const u = new URL(url); return `${u.hostname}:${u.port || (u.protocol === 'wss:' ? 443 : 80)}`; } catch { return 'its address'; } };

/**
 * The launcher log lines for one Streamer.bot connector note. Returns an array (one line per chat reader on connect
 * and disconnect), or null for notes that keep their technical form ("[serve] warn: <code>").
 */
export function readerNoteLines(code, url) {
  const where = hostPort(url);
  if (code === 'connected') return SB_PLATFORMS.map((p) => `[chat] ${PLATFORM_LABELS[p]} chat reader: connected (through Streamer.bot at ${where})`);
  if (code === 'disconnected') return SB_PLATFORMS.map((p) => `[chat] ${PLATFORM_LABELS[p]} chat reader: disconnected (Streamer.bot closed the connection; trying again)`);
  if (code === 'unreachable') {
    return [`[chat] Streamer.bot not reachable at ${where}: YouTube, Twitch and Kick chat is not read. Start Streamer.bot and turn on its WebSocket server; Ujwalam keeps trying.`];
  }
  return null;
}

/** The connector's onNote for the services: plain lines where there are some, the code otherwise. */
export function readerNoteLogger(out, url) {
  return (level, code) => {
    const lines = readerNoteLines(code, url);
    if (lines) for (const l of lines) out(l);
    else out(`[serve] ${level}: ${code}`);
  };
}
