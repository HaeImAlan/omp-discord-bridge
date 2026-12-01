import { expect, test } from "bun:test";
import { ComponentType, TextInputStyle } from "discord.js";
import { textDialogModal } from "../src/dialog";

test("an editor opens with its multiline draft intact, even when the prompt labels exceed Discord's limits", () => {
	const draft = "first line\n  indented second line\n";
	const modal = textDialogModal({ method: "editor", title: "x".repeat(70), placeholder: "y".repeat(140), prefill: draft }, "ui:channel:id:text").toJSON();
	const label = modal.components[0];
	if (label?.type !== ComponentType.Label || label.component.type !== ComponentType.TextInput) throw new Error("Missing editor");
	expect(modal.title).toHaveLength(45);
	expect(label.component.placeholder).toHaveLength(100);
	expect(label.component.style).toBe(TextInputStyle.Paragraph);
	expect(label.component.value).toBe(draft);
});
