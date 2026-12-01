import { expect, test } from "bun:test";
import { ComponentType } from "discord.js";
import { CARD_TEXT_LIMIT, cardMessage } from "../src/cards";
import { commandResultCards } from "../src/command-result";

function pages(text: string): string[][] {
	return commandResultCards(text).map(card => {
		const { components } = card.toJSON();
		expect(components.length + 1).toBeLessThanOrEqual(40);
		const content = components.flatMap(c => c.type === ComponentType.TextDisplay ? [c.content] : []);
		expect(content.join("").length).toBeLessThanOrEqual(CARD_TEXT_LIMIT);
		expect(cardMessage(card).allowedMentions).toEqual({ parse: [] });
		return content;
	});
}

test("session fields and directory sections are readable without a terminal", () => {
	expect(pages("Session: abc\nCWD: C:\\tmp\nComputer use: disabled")).toEqual([
		["### Command result", "**Session:** abc\n**CWD:** C:\\tmp\n**Computer use:** disabled"],
	]);
	expect(pages("Workspace directories:\n  C:\\tmp (working directory)\n  D:\\src")).toEqual([
		["### Workspace directories", "- C:\\tmp (working directory)\n- D:\\src"],
	]);
});

test("distinguishes status markers from Markdown bullets", () => {
	expect(pages("* read\n- debug\n~ lsp")[0]?.at(-1)).toBe("- `*` read\n- `-` debug\n- `~` lsp");
	expect(pages("- red\n- blue")[0]?.at(-1)).toBe("- red\n- blue");
});

test("keeps existing Markdown and uses native separators between titled sections", () => {
	const text = "## Changes\n\n### Added\n\n- **read** the [notes](https://example.org)\n\n### Fixed\n\n- `bug`";
	expect(pages(text)).toEqual([["## Changes", "### Added\n\n- **read** the [notes](https://example.org)", "### Fixed\n\n- `bug`"]]);
	expect(commandResultCards(text)[0]!.toJSON().components.filter(c => c.type === ComponentType.Separator)).toHaveLength(2);
});

test("keeps aligned context rows, Markdown tables and intentional code monospaced", () => {
	const rows = "  System tools  [░░░] 1%  8360 tokens\n  Free          [██░] 68%  676813 tokens";
	expect(pages(`Context window: 1000000 tokens (1% used)\n${rows}`)[0]).toContain(`\`\`\`\n${rows}\n\`\`\``);
	const table = "| Tool | Count |\n|:-----|------:|\n| edit |     1 |";
	expect(pages(table)[0]?.at(-1)).toBe(`\`\`\`\n${table}\n\`\`\``);
	const fenced = "```yaml\nJobs: 3\n# not a heading\n  value: true\n```";
	expect(pages(fenced)[0]?.at(-1)).toBe(fenced);
});

test("keeps unknown prose and mentions intact; empty results emit no card", () => {
	const line = "No jobs for <@123> or @everyone.\nFollow the instructions exactly.";
	expect(pages(line)).toEqual([["### Command result", line]]);
	expect(pages("\n  \r\n")).toEqual([]);
});

test("paginates long lines, code and many sections within Discord's two limits", () => {
	const text = "🍋".repeat(4827);
	const plain = pages(text).flat().filter(s => s !== "### Command result");
	expect(plain.join("")).toBe(text);
	for (const part of plain) expect(part.isWellFormed()).toBe(true);
	const fenced = pages(`\`\`\`ts\n${text}\n\`\`\``).flat().filter(s => s !== "### Command result");
	expect(fenced.map(s => /^```ts\n(.*)\n```$/s.exec(s)?.[1]).join("")).toBe(text);
	const sections = Array.from({ length: 100 }, (_, i) => `### Item ${i}\nValue ${i}`);
	const many = pages(sections.join("\n"));
	expect(many.length).toBeGreaterThan(1);
	expect(many.flat()).toEqual(sections);
});
