import { isRecord, str, textBlocks } from "./guards";

export const DISCORD_LIMIT = 2000;

/** Visible reply text of an assistant message: text blocks only, never thinking. */
export function assistantText(message: unknown): string {
	if (!isRecord(message) || message.role !== "assistant") return "";
	return textBlocks(message.content)
		.map(t => t.trim())
		.filter(Boolean)
		.join("\n\n");
}

/** Widest table drawn as aligned monospace; wider ones wrap on phones and become one line per row. */
const TABLE_MAX_WIDTH = 60;
const TABLE_SEPARATOR = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const WIDE_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Extended_Pictographic}\u3000-\u303f\uff00-\uffef]/u;

function tableCells(line: string): string[] {
	return line
		.trim()
		.replace(/^\|/, "")
		.replace(/(?<!\\)\|$/, "")
		.split(/(?<!\\)\|/)
		.map(cell => cell.trim().replace(/\\\|/g, "|"));
}

/** Monospace width: wide East Asian characters and emoji take two columns. */
function displayWidth(s: string): number {
	let width = 0;
	for (const ch of s) width += WIDE_CHAR.test(ch) ? 2 : 1;
	return width;
}

function renderTable(header: string[], rows: string[][]): string {
	// Inside a code block Markdown isn't rendered, so cells lose emphasis and code markers.
	const grid = [header, ...rows].map(r => Array.from({ length: header.length }, (_, i) => (r[i] ?? "").replace(/\*\*|__|`/g, "")));
	const widths = header.map((_, i) => Math.max(...grid.map(r => displayWidth(r[i]!))));
	if (widths.reduce((a, b) => a + b, 0) + 2 * (header.length - 1) <= TABLE_MAX_WIDTH) {
		const line = (r: string[]) => r.map((c, i) => c + " ".repeat(widths[i]! - displayWidth(c))).join("  ").trimEnd();
		return ["```", line(grid[0]!), widths.map(w => "─".repeat(w)).join("  "), ...grid.slice(1).map(line), "```"].join("\n");
	}
	// Too wide for a phone: each row becomes "• **first cell** — header: value · header: value".
	return rows
		.map(r => {
			const rest = header.slice(1).flatMap((h, i) => (r[i + 1] ? [`${h}: ${r[i + 1]}`] : []));
			return `• **${(r[0] ?? "").replace(/\*\*/g, "")}**${rest.length ? ` — ${rest.join(" · ")}` : ""}`;
		})
		.join("\n");
}

/** Rewrites Markdown tables, which Discord shows as raw pipes, outside code fences. */
export function discordTables(text: string): string {
	const lines = text.split("\n");
	const out: string[] = [];
	let fenced = false;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		if (line.trimStart().startsWith("```")) fenced = !fenced;
		const next = lines[i + 1];
		if (fenced || !line.includes("|") || next === undefined || !TABLE_SEPARATOR.test(next)) {
			out.push(line);
			continue;
		}
		const rows: string[][] = [];
		let j = i + 2;
		while (j < lines.length && lines[j]!.includes("|") && lines[j]!.trim()) rows.push(tableCells(lines[j++]!));
		out.push(renderTable(tableCells(line), rows));
		i = j - 1;
	}
	return out.join("\n");
}

/** Cuts text to `max` chars plus an ellipsis, closing a code fence the cut left open. */
export function clip(text: string, max: number): string {
	if (text.length <= max) return text;
	let cut = `${text.slice(0, max).trimEnd()}…`;
	const fences = cut.split("\n").filter(l => l.trimStart().startsWith("```")).length;
	if (fences % 2 === 1) cut += "\n```";
	return cut;
}

/**
 * The last `count` visible turns of a transcript: your prompts and omp's reply text.
 * Tool calls, tool results, thinking and agent-injected messages are left out.
 */
export function recentHistory(messages: unknown[], count: number, maxChars = 600): string {
	const items: string[] = [];
	for (const m of messages) {
		if (!isRecord(m)) continue;
		if (m.role === "user" && m.attribution !== "agent") {
			const text = (typeof m.content === "string" ? m.content : textBlocks(m.content).join("\n")).trim();
			if (text) items.push(`**You:**\n${clip(text, maxChars).replace(/^/gm, "> ")}`);
		} else {
			const text = assistantText(m);
			if (text) items.push(`**omp:**\n${clip(text, maxChars)}`);
		}
	}
	return items.slice(-count).join("\n\n");
}

const PRIMARY_ARGS = ["command", "path", "pattern", "query", "url", "code", "i"] as const;

function inlineCode(s: string, max = 150): string {
	const flat = s.replace(/\s*\n\s*/g, " ⏎ ").replace(/`/g, "ˋ").trim();
	const cut = flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
	return cut ? `\`${cut}\`` : "";
}

/** One-line summary of a tool call, e.g. "🔧 **bash** `npm test`". */
export function toolStartLine(toolName: string, args: unknown): string {
	if (toolName === "irc" && isRecord(args)) {
		const message = str(args.message)?.trim();
		return args.to === undefined || args.to === null
			? "📨 **irc** listing sessions"
			: `📨 **irc** → ${args.to === "all" ? "all sessions" : `#${String(args.to).replace(/^#/, "")}`}${message ? ` ${inlineCode(message)}` : ""}`;
	}
	if (toolName === "task" && isRecord(args) && Array.isArray(args.tasks)) {
		const names = args.tasks.map((t, i) => (isRecord(t) ? str(t.name) : undefined) ?? `#${i + 1}`);
		return `🧵 **task** spawning ${clip(names.join(", "), 300)} (threads below)`;
	}
	let detail = "";
	if (isRecord(args)) {
		const value = PRIMARY_ARGS.map(k => str(args[k])?.trim()).find(Boolean);
		if (value) detail = inlineCode(value);
	}
	return `🔧 **${toolName}**${detail ? ` ${detail}` : ""}`;
}

export function toolErrorLine(toolName: string, result: unknown): string {
	const text = isRecord(result) ? textBlocks(result.content)[0] : undefined;
	const first = text?.trim().split("\n")[0] ?? "";
	return `✗ **${toolName}** failed${first ? `: ${inlineCode(first, 200)}` : ""}`;
}

const JOB_ICONS: Record<string, string> = { completed: "✅", failed: "❌", aborted: "⏹️", cancelled: "⏹️" };

/**
 * What a `wait` call returned, in one line: which jobs finished (and how) and which are still running,
 * with the progress omp reports for them (time, requests, cost).
 */
export function waitResultLine(result: unknown): string {
	const text = isRecord(result) ? textBlocks(result.content).join("\n") : "";
	if (/^Wait interrupted/m.test(text)) return "⏳ **wait** interrupted by a message";
	if (/Nothing to wait for/.test(text)) return "⏳ **wait**: nothing to wait for";
	const done = [...text.matchAll(/^### (\S+) \[[^\]]+\] — (\S+)/gm)].map(([, id, status]) => `${JOB_ICONS[status!] ?? "•"} ${id}`);
	const runningSection = text.split(/^## Still Running.*$/m)[1]?.split(/^## /m)[0] ?? "";
	const running = [...runningSection.matchAll(/^- `([^`]+)` \[[^\]]+\](.*)$/gm)].map(([, id, rest]) => {
		// "— label — 3m · 20 req · $1.01 · ctx 57K/272K": keep the stats segment, without the context fill.
		const last = rest!.split(" — ").at(-1)?.trim() ?? "";
		const statsPart = /\d+\s*(s|m|h|req)\b/.test(last) ? last.replace(/\s*·\s*ctx \S+/, "") : "";
		return statsPart ? `${id} (${statsPart})` : id!;
	});
	const parts = [done.length ? done.join(", ") : "", running.length ? `still running: ${running.join(", ")}` : ""].filter(Boolean);
	return `⏳ **wait** → ${parts.join(" · ") || "returned"}`;
}

/** Wraps command output in a code block, unless it already brings its own Markdown fences. */
export function codeBlock(text: string): string {
	if (text.includes("```")) return text;
	return `\`\`\`\n${text}\n\`\`\``;
}

/**
 * Splits text into Discord-sized messages, preferring line breaks. A code fence
 * open at a split point is closed in one chunk and reopened (same language) in
 * the next, so every chunk renders on its own.
 */
export function chunkMessage(text: string, limit = DISCORD_LIMIT): string[] {
	const CLOSE = "\n```";
	const pieceMax = limit - 40; // room for a reopened fence line and the closing fence
	const out: string[] = [];
	let fence: string | null = null;
	let cur = "";

	const flush = () => {
		if (cur.trim() && cur !== fence) out.push(fence ? cur + CLOSE : cur);
		cur = fence ?? "";
	};

	for (const line of text.split("\n")) {
		const pieces: string[] = [];
		for (let i = 0; i < line.length; i += pieceMax) pieces.push(line.slice(i, i + pieceMax));
		if (pieces.length === 0) pieces.push("");

		for (const piece of pieces) {
			const next = cur ? `${cur}\n${piece}` : piece;
			if (next.length + (fence ? CLOSE.length : 0) > limit) {
				flush();
				cur = cur ? `${cur}\n${piece}` : piece;
			} else {
				cur = next;
			}
			if (piece.trimStart().startsWith("```")) fence = fence ? null : piece.trim();
		}
	}
	if (cur.trim()) out.push(fence ? cur + CLOSE : cur);
	return out;
}
