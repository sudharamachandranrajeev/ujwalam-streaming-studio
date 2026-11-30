// SPDX-License-Identifier: GPL-3.0-or-later
// Claude Code Stop hook (user request 2026-11-13): the agent may not end its turn while plan work remains.
// It may stop only when its last message ends with a line "BLOCKED-ON-USER: <ask-list item>" (installs, devices or
// live streams, real posts, spending, privacy, files outside the project) or "WIND-UP COMPLETE".
// 2026-11-30 (user yes): the reason quotes the newest handover's "Next" items word for word, so a blocked line is
// taken from the plan's own text and never from the agent's memory of it.
// Escape hatch for the user: create .claude/allow-stop (gitignored) or remove the hook in /hooks.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

let input = {};
try {
	input = JSON.parse(readFileSync(0, 'utf8') || '{}');
} catch {}

const root = input.cwd || process.cwd();
if (existsSync(join(root, '.claude', 'allow-stop'))) process.exit(0);

function lastAssistantText() {
	if (typeof input.last_assistant_message === 'string') return input.last_assistant_message;
	try {
		const lines = readFileSync(input.transcript_path, 'utf8').trim().split('\n');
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

/** The last "- Next:" bullet of the newest docs/plan/*-handover.md, joined across its wrapped lines; null if none. */
export function handoverNext(dir = join(root, 'docs', 'plan')) {
	try {
		const files = readdirSync(dir).filter((f) => /-handover\.md$/.test(f)).sort();
		if (!files.length) return null;
		const lines = readFileSync(join(dir, files[files.length - 1]), 'utf8').split(/\r?\n/);
		let at = -1;
		for (let i = lines.length - 1; i >= 0; i--) if (/^- Next:/.test(lines[i])) { at = i; break; }
		if (at < 0) return null;
		const parts = [lines[at].replace(/^- Next:\s*/, '')];
		for (let i = at + 1; i < lines.length && /^\s{2,}\S/.test(lines[i]); i++) parts.push(lines[i].trim());
		const text = parts.join(' ').trim();
		return text ? `${files[files.length - 1]}: ${text.slice(0, 1200)}` : null;
	} catch {
		return null;
	}
}

const last = lastAssistantText();
if (/^\s*BLOCKED-ON-USER:\s*\S/m.test(last) || /WIND-UP COMPLETE/.test(last)) process.exit(0);

const next = handoverNext();
process.stdout.write(
	JSON.stringify({
		decision: 'block',
		reason:
			'Plan work remains. Handover "Next", word for word: ' + (next ?? '(no "- Next:" line found in the newest docs/plan/*-handover.md)') + ' ' +
			'Do not stop at a clean point: start the next step now. ' +
			'Stop only when every remaining step needs the user (ask-list: installs, devices/live streams, real posts, spending, ' +
			'privacy, files outside the project); then end the message with a line "BLOCKED-ON-USER: <item>", where <item> is ' +
			'quoted from the "Next" text above and checked against what already happened this session. If an item there is ' +
			'already done or worded wrongly, update the handover first.',
	}),
);
