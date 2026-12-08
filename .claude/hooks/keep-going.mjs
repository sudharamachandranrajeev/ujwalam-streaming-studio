// SPDX-License-Identifier: GPL-3.0-or-later
// Claude Code Stop hook (user request 2026-11-13): the agent may not end its turn while plan work remains.
// It may stop only when its last message ends with a line "BLOCKED-ON-USER: <ask-list item>" (installs, devices or
// live streams, real posts, spending, privacy, files outside the project) or "WIND-UP COMPLETE".
// 2026-11-30 (user yes): the reason quotes the newest handover's "Next" items word for word, so a blocked line is
// taken from the plan's own text and never from the agent's memory of it.
// 2026-12-04 (user yes): the reason points to the handover file instead of pasting a cut-off copy of it; a line
// "WAITING-ON: <what>" is a valid stop while a long check runs (its completion notice wakes the agent); and a stall
// (already blocked, no tool call since) is let through, so the hook cannot loop on "still running" turns.
// Escape hatch for the user: create .claude/allow-stop (gitignored) or remove the hook in /hooks.
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

let input = {};
try {
	input = JSON.parse(readFileSync(0, 'utf8') || '{}');
} catch {}

const root = input.cwd || process.cwd();
if (existsSync(join(root, '.claude', 'allow-stop'))) process.exit(0);

const STATE = join(root, '.claude', 'keep-going.state.json');
const transcript = () => readFileSync(input.transcript_path, 'utf8').trim().split('\n');

function lastAssistantText() {
	if (typeof input.last_assistant_message === 'string') return input.last_assistant_message;
	try {
		const lines = transcript();
		for (let i = lines.length - 1; i >= 0; i--) {
			const e = JSON.parse(lines[i]);
			if (e.type !== 'assistant') continue;
			const c = e.message?.content;
			const text = Array.isArray(c) ? c.filter((b) => b.type === 'text').map((b) => b.text).join('\n') : String(c ?? '');
			if (text.trim()) return text;
		}
	} catch {}
	return '';
}

/** Newest docs/plan/*-handover.md file name, or null. */
function newestHandover(dir = join(root, 'docs', 'plan')) {
	try {
		const files = readdirSync(dir).filter((f) => /-handover\.md$/.test(f)).sort();
		return files.at(-1) ?? null;
	} catch {
		return null;
	}
}

/** True when this session was already blocked and no tool has been called since: a stall, not progress. */
function stalled() {
	if (!input.stop_hook_active) return false;
	try {
		const s = JSON.parse(readFileSync(STATE, 'utf8'));
		if (s.session !== input.session_id) return false;
		return !transcript()
			.slice(s.lines)
			.some((l) => {
				try {
					const c = JSON.parse(l).message?.content;
					return Array.isArray(c) && c.some((b) => b.type === 'tool_use');
				} catch {
					return false;
				}
			});
	} catch {
		return false;
	}
}

const last = lastAssistantText();
if (/^\s*(BLOCKED-ON-USER|WAITING-ON):\s*\S/m.test(last) || /WIND-UP COMPLETE/.test(last)) process.exit(0);
if (stalled()) process.exit(0);

try {
	writeFileSync(STATE, JSON.stringify({ session: input.session_id, lines: transcript().length }));
} catch {}

const file = newestHandover();
process.stdout.write(
	JSON.stringify({
		decision: 'block',
		reason:
			'Plan work remains. Read the "- Next:" bullet in ' +
			(file ? `docs/plan/${file}` : 'the newest docs/plan/*-handover.md') +
			' (read the file; do not rely on memory). Start the next step now. ' +
			'If a long check or build is running and no safe step is left, end with "WAITING-ON: <what>"; its completion notice will wake you. ' +
			'Stop for the user only when every remaining step is on the ask-list (installs, devices/live streams, real posts, spending, ' +
			'privacy, files outside the project): end with "BLOCKED-ON-USER: <item>" quoted from that bullet. ' +
			'If an item is already done or worded wrongly, update the handover first.',
	}),
);
