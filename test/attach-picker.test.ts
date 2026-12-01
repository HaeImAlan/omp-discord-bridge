import { expect, test } from "bun:test";
import { ComponentType } from "discord.js";
import { ATTACH_MODAL_ID, attachModal, findAttachSession } from "../src/attach-picker";

const entries = Array.from({ length: 30 }, (_, i) => ({
	id: `id-${i}`, title: `Saved ${i}`, cwd: "/repo", path: `/sessions/${i}`, modifiedMs: Date.now() - i,
}));

test("the modal offers the first 25 recent sessions by stable ID plus a search field", () => {
	const modal = attachModal(entries).toJSON();
	expect(modal.custom_id).toBe(ATTACH_MODAL_ID);
	const [recent, search] = modal.components;
	if (recent?.type !== ComponentType.Label || recent.component.type !== ComponentType.StringSelect) throw Error("missing session select");
	expect(recent.component.options.map(o => o.value)).toEqual(entries.slice(0, 25).map(e => e.id));
	expect(recent.component.required).toBe(false);
	if (search?.type !== ComponentType.Label || search.component.type !== ComponentType.TextInput) throw Error("missing search field");
	expect(search.component.required).toBe(false);
});

test("without recent choices the search field is required", () => {
	const [search] = attachModal([]).toJSON().components;
	if (search?.type !== ComponentType.Label || search.component.type !== ComponentType.TextInput) throw Error("missing search field");
	expect(search.component.required).toBe(true);
});

test("only typed queries can fall back to an ID prefix or title; empty input never attaches", () => {
	expect(findAttachSession(entries, { query: "id-2", exact: true })).toBe(entries[2]);
	expect(findAttachSession(entries, { query: "ID-", exact: false })).toBe(entries[0]);
	expect(findAttachSession(entries, { query: "saved 29", exact: false })).toBe(entries[29]);
	expect(findAttachSession(entries.slice(3), { query: "id-2", exact: true })).toBeUndefined();
	expect(findAttachSession(entries, { query: "", exact: false })).toBeUndefined();
});
