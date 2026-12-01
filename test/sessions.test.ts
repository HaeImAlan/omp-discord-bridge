import { expect, test } from "bun:test";
import { parseSessionHead, type SessionEntry, sessionChoices } from "../src/sessions";

const line = (o: unknown) => JSON.stringify(o);

test("parseSessionHead reads the title slot and session header", () => {
	const head = [
		line({ type: "title", v: 1, title: "Fix login bug", source: "auto", pad: "   " }),
		line({ type: "session", version: 3, id: "abc-123", cwd: "C:\\repo" }),
		line({ type: "message", message: { role: "user", content: [{ type: "text", text: "first prompt" }] } }),
	].join("\n");
	expect(parseSessionHead(head)).toEqual({ id: "abc-123", cwd: "C:\\repo", title: "Fix login bug" });
});

test("parseSessionHead falls back to the first prompt and ignores a cut-off last line", () => {
	const head = [
		line({ type: "session", version: 3, id: "x1", cwd: "/repo" }),
		line({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "hi" }] } }),
		line({ type: "message", message: { role: "user", content: [{ type: "text", text: "check the logs\nmore detail" }] } }),
		'{"type":"message","message":{"role":"user","content":[{"type":"te',
	].join("\n");
	expect(parseSessionHead(head)).toEqual({ id: "x1", cwd: "/repo", title: "check the logs" });
	expect(parseSessionHead(line({ type: "title", title: "no header" }))).toBeNull();
});

test("sessionChoices matches every typed word against title or folder", () => {
	const now = Date.now();
	const entries: SessionEntry[] = [
		{ id: "a", path: "/s/a.jsonl", cwd: "C:\\Users\\me\\webshop", title: "Fix login bug", modifiedMs: now - 2 * 3_600_000 },
		{ id: "b", path: "/s/b.jsonl", cwd: "C:\\Users\\me\\backend", title: "Fix flaky tests", modifiedMs: now - 5 * 60_000 },
	];
	expect(sessionChoices(entries, "fix webshop")).toEqual([{ name: "Fix login bug · webshop · 2h ago", value: "a" }]);
	expect(sessionChoices(entries, "").map(c => c.value)).toEqual(["a", "b"]);
	const long = sessionChoices([{ ...entries[0]!, title: "x".repeat(200) }], "")[0]!;
	expect(long.name.length).toBeLessThanOrEqual(100);
	expect(long.name.endsWith(" · webshop · 2h ago")).toBe(true);
});
