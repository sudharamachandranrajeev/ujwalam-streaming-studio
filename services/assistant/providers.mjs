// SPDX-License-Identifier: GPL-3.0-or-later
// D518 AI assistant: the providers are the user's own signed-in command-line tools. Ujwalam stores no API key.
//
// Each provider is started with an argument array (never a shell string), no console window (D191), the prompt on
// stdin, a time limit (the whole process tree is killed after it), an output size cap, below-normal priority, an empty
// working folder of its own in the user's data folder, and an environment with every key, token, secret and stream
// value removed. The flags below turn the tools' own tools off, so the model can only answer in text:
//
//   claude  -p --output-format text --tools "" --permission-prompts none --strict-mcp-config --no-session-persistence
//           --tools "" = no built-in tool (no file read or edit, no shell, no web fetch); --permission-prompts none =
//           anything that would ask is refused; --strict-mcp-config with no --mcp-config = no MCP server. Restricted.
//   codex   exec --sandbox read-only --skip-git-repo-check --ephemeral --color never -C <empty folder> [--image <png>] -
//           read-only sandbox: no file writes and no network for the commands the model runs. The model may still run
//           read-only commands that read files on this PC, so it is not restricted: never the default, and no chat or
//           log text goes to it (security review 2026-12-11).
//   agy     --print --mode plan --sandbox --disable-slash-commands --output-format text <prompt>
//           plan mode + sandbox; whether plan mode blocks every file read is not documented: UNVERIFIED, never the
//           default, the user has to pick it.
//   gemini  --approval-mode default (prompt on stdin). Not installed here, so its --help could not be checked for a mode
//           that blocks every tool: not restricted, UNVERIFIED, never the default.
// Only a restricted provider (and the local model, which has no tools) gets chat text or log lines: viewer chat is
// written by strangers and could talk a tool-using AI into reading files (security review 2026-12-11).
//
// Only a real .exe is started: a .cmd or .bat shim would need a shell, so it is listed as found but not usable.
import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { systemTool } from '../event-core/config.mjs';

/** The provider table. restricted: true = every tool of the CLI is off (no file read, shell, write or web fetch; from its --help); false = not proven. */
export const PROVIDERS = Object.freeze([
  Object.freeze({ id: 'claude', name: 'Claude (Claude Code)', exe: 'claude', restricted: true, images: false, promptVia: 'stdin',
    sees: 'Your question and the parts you tick, as text. No picture: Claude Code gets no file access here.' }),
  Object.freeze({ id: 'codex', name: 'OpenAI (Codex)', exe: 'codex', restricted: false, images: true, promptVia: 'stdin',
    sees: 'Your question and settings and state as numbers only. Runs read-only, but it can still read files on this PC, so it never gets text, chat, logs or the picture.' }),
  Object.freeze({ id: 'agy', name: 'Google (agy)', exe: 'agy', restricted: false, images: false, promptVia: 'arg',
    sees: 'Your question and the parts you tick, as text. Not fully tested: its tools may not all be off, so it gets settings and state as numbers only, never text, chat or logs.' }),
  Object.freeze({ id: 'gemini', name: 'Google (Gemini CLI)', exe: 'gemini', restricted: false, images: false, promptVia: 'stdin',
    sees: 'Your question and the parts you tick, as text. Not fully tested: its tools may not all be off, so it gets settings and state as numbers only, never text, chat or logs.' }),
]);

/** True when this provider may see untrusted text (chat, logs): its tools are proven off, or it is the local model. */
export function maySeeUntrusted(id) { return id === 'local' || PROVIDERS.find((p) => p.id === id)?.restricted === true; }

export const MAX_ARG_PROMPT = 24000; // a Windows command line holds 32767 characters
export const DEFAULT_TIMEOUT_MS = 120000;
export const DEFAULT_MAX_BYTES = 256 * 1024;

/** Pure: the arguments for one provider. */
export function providerArgs(id, { workDir, image = null, prompt = '' } = {}) {
  switch (id) {
    case 'claude': return ['-p', '--output-format', 'text', '--tools', '', '--permission-prompts', 'none', '--strict-mcp-config', '--no-session-persistence'];
    case 'codex': return ['exec', '--sandbox', 'read-only', '--skip-git-repo-check', '--ephemeral', '--color', 'never', '-C', workDir, ...(image ? ['--image', image] : []), '-'];
    case 'agy': return ['--print', '--mode', 'plan', '--sandbox', '--disable-slash-commands', '--output-format', 'text', '--', prompt];
    case 'gemini': return ['--approval-mode', 'default'];
    default: throw new Error(`unknown provider ${id}`);
  }
}

/** Env names that are never passed to a provider: keys, tokens, secrets, passwords, stream settings and Ujwalam's own. */
export const SECRET_ENV = /(KEY|TOKEN|SECRET|PASS(WORD)?|CREDENTIAL|AUTH|COOKIE|SESSION|STREAM|RTMP|BEARER|PRIVATE|^UJWALAM_|^NODE_OPTIONS$)/i;

/** Pure: a copy of env without any secret-looking variable. */
export function childEnv(env = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) if (typeof v === 'string' && !SECRET_ENV.test(k)) out[k] = v;
  return out;
}

/** Where an exe of this name is on PATH (a real .exe only), plus a shim that cannot be started without a shell. */
export function findOnPath(name, { pathVar = process.env.PATH ?? process.env.Path ?? '', exists = existsSync } = {}) {
  let shim = null;
  for (const dir of pathVar.split(path.delimiter).filter(Boolean)) {
    const exe = path.join(dir, process.platform === 'win32' ? `${name}.exe` : name);
    try { if (exists(exe) && (exists === existsSync ? statSync(exe).isFile() : true)) return { exe, shim: null }; } catch { /* next */ }
    if (process.platform === 'win32' && !shim) for (const ext of ['.cmd', '.bat']) if (exists(path.join(dir, name + ext))) { shim = path.join(dir, name + ext); break; }
  }
  return { exe: null, shim };
}

/** Which providers are installed: [{ id, name, installed, exe, note, restricted, images, sees, offered }]. No process is started. */
export function detectProviders(opts = {}) {
  return PROVIDERS.map((p) => {
    const f = findOnPath(p.exe, opts);
    const note = f.exe ? (p.restricted === true ? null : 'Not fully tested: pick it yourself if you want it.')
      : f.shim ? 'Found, but it only starts through a command shell, which Ujwalam does not use.' : 'Not installed.';
    return { id: p.id, name: p.name, installed: Boolean(f.exe), exe: f.exe, note, restricted: p.restricted, images: p.images, sees: p.sees };
  });
}

/** The default pick: the first installed provider whose tools are all off (Claude first). */
export function defaultProvider(list) { return list.find((p) => p.installed && p.restricted === true)?.id ?? null; }

/** Kill the tool and every process it started. Windows: taskkill /T first (while the parent still exists, so the tree
 *  is found), then child.kill() when taskkill ends or fails. Never blocks the server (async spawn). */
export function killTree(child, { spawnImpl = spawn } = {}) {
  if (!child || child.exitCode !== null) return;
  const plain = () => { try { if (child.exitCode === null) child.kill(); } catch { /* gone */ } };
  if (process.platform !== 'win32' || !child.pid) { plain(); return; }
  let tk;
  try { tk = spawnImpl('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch { plain(); return; }
  tk.on('error', plain);
  tk.on('exit', plain);
}

// Windows: every running process as "pid ppid creation-time". -ErrorAction Stop: a failed or cancelled CIM query exits
// non-zero and reads as "list unknown" (null), never as "nothing running".
const PS_LIST = "$ErrorActionPreference = 'Stop'; Get-CimInstance Win32_Process -ErrorAction Stop | ForEach-Object { if ($_.CreationDate) { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, $_.CreationDate.ToUniversalTime().ToString('o') } }";

/** Windows: [{ pid, ppid, created (ms) }] of every running process, or null when the list could not be read. Async. */
export function listWinProcesses({ spawnImpl = spawn, timeoutMs = 30000 } = {}) {
  return new Promise((resolve) => {
    let ps;
    try {
      ps = spawnImpl(systemTool('WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', PS_LIST], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch { resolve(null); return; }
    let out = ''; let settled = false;
    const done = (v) => { if (!settled) { settled = true; clearTimeout(t); resolve(v); } };
    const t = setTimeout(() => { try { ps.kill(); } catch { /* gone */ } done(null); }, timeoutMs);
    ps.stdout?.on('data', (d) => { out += d; });
    ps.on('error', () => done(null));
    ps.on('close', (code) => {
      if (code !== 0) { done(null); return; }
      const list = [];
      for (const line of out.split(/\r?\n/)) {
        const m = /^(\d+) (\d+) (\S+)$/.exec(line.trim());
        if (m) list.push({ pid: Number(m[1]), ppid: Number(m[2]), created: Date.parse(m[3]) });
      }
      done(list.length ? list : null);
    });
  });
}

/** Async taskkill /T /F of one pid; resolves when taskkill has ended (any result: the next list shows what is left). */
function taskkillAsync(pid, { spawnImpl = spawn } = {}) {
  return new Promise((resolve) => {
    let tk;
    try { tk = spawnImpl(systemTool('taskkill.exe'), ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch { resolve(); return; }
    tk.on('error', () => resolve());
    tk.on('close', () => resolve());
  });
}

/**
 * After the tool was stopped and has exited: end every process it started that taskkill /T did not reach. taskkill /T
 * walks the tree once and then kills; a tool that starts a child between that walk and its own end leaves the late child
 * running with no parent (D539 review 2026-12-15). Windows keeps the dead parent's pid as the orphan's ParentProcessId,
 * so the list is read again and every process whose parent is the tool (or one ended here) is killed with its tree,
 * until a list shows none left.
 * Windows reuses pids quickly, so a pid alone never identifies one of ours (pre-push review 2026-12-15: a program that
 * took the tool's pid or an ended pid between rounds, or its children, must never be killed). Each process of ours is
 * kept as pid -> { created, goneBy }: its creation time and a time by which it had ended. The tool: created = its entry
 * in the first list (a process with its pid created between sinceMs and exitedMs; only the tool held that pid then),
 * else unknown (sinceMs is the bound); goneBy = exitedMs. A process ended here: created = its listed creation time;
 * goneBy = the clock after its kill returned. A listed process is ours when:
 *   - it was ended here and is listed again with the identical creation time (still dying or missed): killed again;
 *     the tool itself is never killed by pid (it has exited before the sweep runs);
 *   - its parent pid is one of ours and it was created while that parent lived (created .. goneBy): a child created
 *     before its recorded parent, or after the parent was gone, belongs to another holder of that pid;
 *   - and, for a parent-pid match, no listed live process holds that pid with another creation time and is older than
 *     the child (such a process reused the pid; the child may be its own).
 * Only processes created after the tool was started count (sinceMs). Returns true when a list shows none left, false
 * when the list could not be read or processes were still there after `rounds` lists.
 * opts: { list: () => Promise<[{ pid, ppid, created }]|null>, kill: (pid) => Promise, rounds,
 *         exitedMs (when the tool had exited; default: now() when the sweep starts), now (clock, ms) }
 */
export async function sweepLateChildren(rootPid, sinceMs, { list = listWinProcesses, kill = taskkillAsync, rounds = 5, exitedMs = null, now = Date.now } = {}) {
  const rootGoneBy = exitedMs ?? now();
  const ours = new Map(); // pid -> { created (null: unknown, sinceMs bounds it), goneBy }
  for (let i = 0; i < rounds; i++) {
    const procs = await list();
    if (!procs) return false;
    if (i === 0) {
      const root = procs.find((p) => p.pid === rootPid && p.created >= sinceMs && p.created <= rootGoneBy);
      ours.set(rootPid, { created: root ? root.created : null, goneBy: rootGoneBy });
    }
    const byPid = new Map(procs.map((p) => [p.pid, p]));
    const isOurs = (pid, created) => { const o = ours.get(pid); return !!o && o.created !== null && o.created === created; };
    const childOf = (p) => {
      const parent = ours.get(p.ppid);
      if (!parent) return false;
      if (p.created < (parent.created ?? sinceMs) || p.created > parent.goneBy) return false; // not created while it lived
      const holder = byPid.get(p.ppid); // a live process with the parent's pid now
      if (holder && !isOurs(holder.pid, holder.created) && holder.created <= p.created) return false; // reused pid
      return true;
    };
    const left = procs.filter((p) => p.pid !== rootPid && p.created >= sinceMs && (isOurs(p.pid, p.created) || childOf(p)));
    if (!left.length) return true;
    for (const p of left) { await kill(p.pid); ours.set(p.pid, { created: p.created, goneBy: now() }); }
  }
  return false;
}

/**
 * Run one CLI. -> { ok, code, out, err, reason: null|'timeout'|'cancelled'|'too-big'|'spawn'|'exit' }.
 * opts: { exe, args, stdin, cwd, env, timeoutMs, maxBytes, signal, spawnImpl, lowPriority, killImpl, sweepImpl }
 * When runCli stopped the tool (timeout, cancel, too-big) on Windows, it resolves only after sweepLateChildren has ended
 * any child the tool started too late for the tree kill to see.
 */
export function runCli({ exe, args, stdin = null, cwd, env = childEnv(), timeoutMs = DEFAULT_TIMEOUT_MS, maxBytes = DEFAULT_MAX_BYTES, signal = null, spawnImpl = spawn, lowPriority = true, killImpl = killTree, sweepImpl = sweepLateChildren }) {
  return new Promise((resolve) => {
    let child;
    const startedAt = Date.now(); // before the spawn: every process the tool starts is created after this
    try {
      child = spawnImpl(exe, args, { cwd, env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) { resolve({ ok: false, code: null, out: '', err: String(e.message), reason: 'spawn' }); return; }
    if (lowPriority && child.pid) { try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* best effort */ } }
    let out = Buffer.alloc(0); let err = ''; let reason = null; let done = false;
    const finish = (code) => {
      if (done) return; done = true;
      clearTimeout(timer); signal?.removeEventListener?.('abort', onAbort);
      const text = out.toString('utf8');
      resolve({ ok: reason === null && code === 0, code, out: text, err: err.slice(-4000), reason: reason ?? (code === 0 ? null : 'exit') });
    };
    let stopped = false;
    const stop = (why) => { if (stopped) return; if (reason === null) reason = why; stopped = true; killImpl(child); };
    const onAbort = () => stop('cancelled');
    const timer = setTimeout(() => stop('timeout'), timeoutMs);
    timer.unref?.();
    if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }); }
    child.stdout?.on('data', (d) => {
      if (stopped) return;
      if (out.length + d.length > maxBytes) { out = Buffer.concat([out, d.subarray(0, Math.max(0, maxBytes - out.length))]); stop('too-big'); return; }
      out = Buffer.concat([out, d]);
    });
    child.stderr?.on('data', (d) => { err = (err + d.toString('utf8')).slice(-8000); });
    child.on('error', (e) => { if (reason === null) reason = 'spawn'; err += String(e.message); finish(null); });
    child.on('close', (code) => {
      // Stopped by us: the tree kill may have missed a child started during it; end those before reporting.
      if (stopped && process.platform === 'win32' && child.pid) {
        clearTimeout(timer);
        const exitedMs = Date.now(); // the tool has exited: nothing created later is its child
        Promise.resolve().then(() => sweepImpl(child.pid, startedAt, { exitedMs })).catch(() => false).then(() => finish(code));
        return;
      }
      finish(code);
    });
    if (child.stdin) {
      child.stdin.on('error', () => { /* the tool closed its input early */ });
      child.stdin.end(stdin ?? '');
    }
  });
}
