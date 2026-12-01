import type { ContainerBuilder } from "discord.js";
import { CARD_TEXT_LIMIT, card } from "./cards";

const TITLE = "Command result";
const DISPLAY_LIMIT = CARD_TEXT_LIMIT - `### ${TITLE}`.length;
const COMPONENT_LIMIT = 40; // includes the container and every child
const FIELD = /^([\p{L}][\p{L}\p{N} _()/.-]{0,59}):[ \t]+(\S.*)$/u;
const LABEL = /^([\p{L}][\p{L}\p{N} _()/.-]{0,59}):$/u;
const HEADING = /^#{1,3}\s+\S/;
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/** Prefer line boundaries; a single long line can span cards without losing a character. */
function* split(text: string, limit: number): Generator<string> {
	let start = 0;
	while (text.length - start > limit) {
		const slice = text.slice(start, start + limit);
		const newline = text[start + limit] === "\n" ? limit : slice.lastIndexOf("\n");
		let length = newline > 0 ? newline : limit;
		if (length > 1 && /[\uD800-\uDBFF]/.test(slice[length - 1]!)) length--;
		yield slice.slice(0, length);
		start += length + (newline === length ? 1 : 0);
	}
	if (start < text.length) yield text.slice(start);
}

function* preformatted(open: string, body: string, close: string): Generator<string> {
	const limit = DISPLAY_LIMIT - open.length - close.length - 2;
	// Even an anomalously long fence/info string is content; don't drop it to make it fit.
	if (limit < 2) yield* split(`${open}\n${body}\n${close}`, DISPLAY_LIMIT);
	else if (!body) yield `${open}\n${close}`;
	else for (const part of split(body, limit)) yield `${open}\n${part}\n${close}`;
}

function aligned(line: string): boolean {
	// Columns separated by padding/tabs, pipe tables, and terminal box drawings.
	return /\S(?: {2,}|\t+)\S|^\s*\|.*\|\s*$|\S\s+\|\s+\S|^\s*[┌├└│╭╰]/.test(line);
}

/** Work from the content: RPC's command_output has text, but no command name or request ID. */
function* displays(output: string): Generator<string> {
	const lines = output.replace(/\r\n/g, "\n").split("\n");
	const prose: string[] = [];
	function* flush(): Generator<string> {
		while (prose.length && !prose[prose.length - 1]!.trim()) prose.pop();
		if (prose.length) yield* split(prose.join("\n"), DISPLAY_LIMIT);
		prose.length = 0;
	}
	for (let i = 0; i < lines.length;) {
		const line = lines[i++]!;
		const fence = FENCE.exec(line);
		if (fence) {
			yield* flush();
			const delimiter = fence[1]!;
			const endFence = new RegExp(`^ {0,3}${delimiter[0]}{${delimiter.length},}\\s*$`);
			const start = i;
			while (i < lines.length && !endFence.test(lines[i]!)) i++;
			const body = lines.slice(start, i).join("\n");
			yield* preformatted(line, body, lines[i++] ?? delimiter);
			continue;
		}
		// Two consecutive aligned rows constitute a table; indentation alone doesn't.
		const isTable = aligned(line) && i < lines.length && aligned(lines[i]!);
		if (isTable || /^(?: {4,}|\t\s*)\S/.test(line)) {
			yield* flush();
			const start = i - 1;
			while (i < lines.length && (isTable ? aligned(lines[i]!) : /^\s+\S/.test(lines[i]!))) i++;
			yield* preformatted("```", lines.slice(start, i).join("\n"), "```");
			continue;
		}
		// Some inventories use *, -, and ~ as distinct status markers, not interchangeable bullets.
		if (/^[*~-] \S+$/.test(line)) {
			const start = i - 1;
			while (i < lines.length && /^[*~-] \S+$/.test(lines[i]!)) i++;
			const rows = lines.slice(start, i);
			const mixed = rows.some(row => row[0] !== line[0]);
			for (const row of rows) prose.push(mixed ? `- \`${row[0]}\` ${row.slice(2)}` : row);
			continue;
		}
		const label = LABEL.exec(line);
		if (HEADING.test(line) || (label && lines[i]?.trim())) {
			yield* flush();
			prose.push(label ? `### ${label[1]}` : line);
			if (label && /^ {2}\S/.test(lines[i]!) && !aligned(lines[i]!)) {
				// A flat, indented list under a report label (e.g. workspace directories).
				yield* flush();
				while (i < lines.length && /^ {2}\S/.test(lines[i]!) && !aligned(lines[i]!)) {
					const item = lines[i++]!.slice(2);
					prose.push(/^(?:[-*+]|\d+[.)]) /.test(item) ? item : `- ${item}`);
				}
			}
		} else if (line.trim() || prose.length) {
			prose.push(line.replace(FIELD, "**$1:** $2"));
		}
	}
	yield* flush();
}

/** Each returned V2 container is a separate Discord message. */
export function commandResultCards(output: string): ContainerBuilder[] {
	const pages: ContainerBuilder[] = [];
	let current: ContainerBuilder | undefined;
	let chars = 0;
	let components = 0;
	for (const display of displays(output)) {
		const heading = HEADING.test(display);
		const count = heading ? 2 : 1;
		if (!current || chars + display.length > CARD_TEXT_LIMIT || components + count > COMPONENT_LIMIT) {
			const title = heading ? undefined : TITLE;
			current = card("info", display, { title });
			pages.push(current);
			chars = display.length + (title ? `### ${title}`.length : 0);
			components = title ? 3 : 2;
		} else {
			if (heading) current.addSeparatorComponents(sep => sep);
			current.addTextDisplayComponents(text => text.setContent(display));
			chars += display.length;
			components += count;
		}
	}
	return pages;
}
