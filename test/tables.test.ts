import { expect, test } from "bun:test";
import { discordTables } from "../src/render";

test("a narrow Markdown table becomes an aligned monospace block without Markdown markers", () => {
	const md = ["Results:", "", "| Model | Score |", "|:------|------:|", "| **opus** | 92 |", "| `haiku` | 7 |", "", "Done."].join("\n");
	expect(discordTables(md)).toBe(
		["Results:", "", "```", "Model  Score", "─────  ─────", "opus   92", "haiku  7", "```", "", "Done."].join("\n"),
	);
});

test("wide East Asian text counts two columns so columns still line up", () => {
	expect(discordTables("| 名稱 | x |\n|---|---|\n| 海洋 | 1 |\n| ab | 2 |")).toBe(
		["```", "名稱  x", "────  ─", "海洋  1", "ab    2", "```"].join("\n"),
	);
});

test("a table too wide for a phone becomes one line per row", () => {
	const long = "a very long description that would wrap inside a code block on mobile";
	expect(discordTables(`| File | What changed |\n|---|---|\n| src/a.ts | ${long} |`)).toBe(`• **src/a.ts** — What changed: ${long}`);
});

test("pipes in code fences and ordinary text are left alone", () => {
	const text = "```\n| a | b |\n|---|---|\n```\nuse a | b for pipes";
	expect(discordTables(text)).toBe(text);
});
