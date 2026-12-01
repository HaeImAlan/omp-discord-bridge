import { expect, test } from "bun:test";
import { waitResultLine } from "../src/render";

const result = (text: string) => ({ content: [{ type: "text", text }] });

test("wait lists finished jobs with their outcome and running ones with their progress", () => {
	const text = [
		"## Completed (2)",
		"",
		"### AttachModal [task] — completed",
		"Label: AttachModal",
		"```",
		"<task-result>…</task-result>",
		"```",
		"",
		"### Broken [task] — failed",
		"",
		"## Still Running (1)",
		"",
		"- `CommandResults` [task] — CommandResults — 3m37s · 15 req · $0.83 · ctx 52K/272K",
	].join("\n");
	expect(waitResultLine(result(text))).toBe("⏳ **wait** → ✅ AttachModal, ❌ Broken · still running: CommandResults (3m37s · 15 req · $0.83)");
});

test("wait interruptions and empty waits read as such", () => {
	expect(waitResultLine(result("Wait interrupted by message."))).toBe("⏳ **wait** interrupted by a message");
	expect(waitResultLine(result("Nothing to wait for."))).toBe("⏳ **wait**: nothing to wait for");
});
