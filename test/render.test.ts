import { describe, expect, test } from "bun:test";
import { assistantText, chunkMessage, recentHistory, toolErrorLine, toolStartLine } from "../src/render";

const fenceCount = (s: string) => s.split("\n").filter(l => l.trimStart().startsWith("```")).length;

describe("assistantText", () => {
	test("keeps text blocks and drops thinking and tool calls", () => {
		const message = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "secret reasoning" },
				{ type: "text", text: "Answer part 1" },
				{ type: "toolCall", id: "t1", name: "bash", arguments: { command: "ls" } },
				{ type: "redactedThinking", data: "xyz" },
				{ type: "text", text: "part 2" },
			],
		};
		const text = assistantText(message);
		expect(text).toBe("Answer part 1\n\npart 2");
		expect(text).not.toContain("secret");
	});

	test("ignores non-assistant messages", () => {
		expect(assistantText({ role: "user", content: [{ type: "text", text: "hi" }] })).toBe("");
		expect(assistantText({ role: "toolResult", content: [{ type: "text", text: "out" }] })).toBe("");
	});
});

describe("chunkMessage", () => {
	test("short text is one chunk", () => {
		expect(chunkMessage("hello")).toEqual(["hello"]);
	});

	test("splits on line breaks within the limit without losing content", () => {
		const lines = Array.from({ length: 300 }, (_, i) => `line ${i} ${"x".repeat(20)}`);
		const chunks = chunkMessage(lines.join("\n"));
		expect(chunks.length).toBeGreaterThan(1);
		for (const c of chunks) expect(c.length).toBeLessThanOrEqual(2000);
		expect(chunks.join("\n")).toBe(lines.join("\n"));
	});

	test("closes and reopens a code fence across a split", () => {
		const code = Array.from({ length: 200 }, (_, i) => `const v${i} = ${i}; // ${"y".repeat(10)}`).join("\n");
		const chunks = chunkMessage(`Intro\n\`\`\`ts\n${code}\n\`\`\`\nOutro`);
		expect(chunks.length).toBeGreaterThan(1);
		for (const c of chunks) {
			expect(c.length).toBeLessThanOrEqual(2000);
			expect(fenceCount(c) % 2).toBe(0);
		}
		expect(chunks[1]!.startsWith("```ts\n")).toBe(true);
		expect(chunks.at(-1)!.endsWith("Outro")).toBe(true);
	});

	test("hard-splits a single overlong line", () => {
		const chunks = chunkMessage("z".repeat(5000));
		for (const c of chunks) expect(c.length).toBeLessThanOrEqual(2000);
		expect(chunks.join("")).toBe("z".repeat(5000));
	});
});

describe("tool lines", () => {
	test("summarize the primary argument on one line", () => {
		expect(toolStartLine("bash", { command: "npm test\n  --watch" })).toBe("🔧 **bash** `npm test ⏎ --watch`");
		expect(toolStartLine("todo", { op: "view" })).toBe("🔧 **todo**");
	});

	test("error line shows the first line of the result", () => {
		expect(toolErrorLine("bash", { content: [{ type: "text", text: "boom\nstack" }] })).toBe("✗ **bash** failed: `boom`");
	});
});

describe("recentHistory", () => {
	const user = (text: string, attribution = "user") => ({ role: "user", attribution, content: [{ type: "text", text }] });
	const reply = (text: string) => ({ role: "assistant", content: [{ type: "thinking", thinking: "hidden" }, { type: "text", text }] });

	test("keeps the last turns of prompts and reply text only", () => {
		const messages = [
			user("old prompt"),
			reply("old reply"),
			user("fix it\nplease"),
			{ role: "assistant", content: [{ type: "toolCall", id: "t", name: "bash", arguments: {} }] },
			{ role: "toolResult", content: [{ type: "text", text: "tool output" }] },
			user("internal handoff", "agent"),
			reply("Done."),
		];
		const out = recentHistory(messages, 2);
		expect(out).toBe("**You:**\n> fix it\n> please\n\n**omp:**\nDone.");
		expect(out).not.toContain("hidden");
		expect(out).not.toContain("tool output");
	});

	test("clips long replies and closes a code fence the cut left open", () => {
		const out = recentHistory([reply(`\`\`\`ts\n${"x\n".repeat(500)}\`\`\``)], 1, 100);
		expect(out.length).toBeLessThan(130);
		expect(out.endsWith("…\n```")).toBe(true);
	});
});
