import { expect, test } from "bun:test";
import { modelModal, pickerRows } from "../src/model-picker";

const DATA = {
	rows: [
		{
			provider: "anthropic",
			id: "claude-opus-5-5",
			name: "Claude Opus 5.5",
			roles: [{ role: "default", label: "default" }, { role: "smol", label: "smol", auto: true }],
			thinking: ["auto", "off", "high"],
			thinkingLevel: "high",
			current: true,
		},
		{ provider: "anthropic", id: "claude-opus-5-5", name: "Claude Opus 5.5", role: "default" },
		{ provider: "openai-codex", id: "gpt-6-sol", name: "GPT-6 Sol", thinking: ["off", "low"] },
		{ provider: "broken" },
	],
};

test("picker rows keep explicit roles only and skip malformed rows", () => {
	const rows = pickerRows(DATA);
	expect(rows.map(r => [r.id, r.roles, r.role, r.current])).toEqual([
		["claude-opus-5-5", ["default"], undefined, true],
		["claude-opus-5-5", [], "default", false],
		["gpt-6-sol", [], undefined, false],
	]);
});

test("the modal lists models (not quick-role rows), marks the current one, and offers its thinking levels", () => {
	const modal = modelModal(pickerRows(DATA), "ui:c:model:pick").toJSON() as unknown as {
		components: { component: { custom_id: string; options?: { label: string; value: string; default?: boolean }[] } }[];
	};
	const [model, search, thinking] = modal.components.map(c => c.component);
	expect(model!.options!.map(o => [o.label, o.value, !!o.default])).toEqual([
		["Claude Opus 5.5", "0", true],
		["GPT-6 Sol", "1", false],
	]);
	expect(search!.custom_id).toBe("search");
	expect(thinking!.options!.find(o => o.default)?.value).toBe("high");
});
