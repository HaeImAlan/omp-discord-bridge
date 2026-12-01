import { LabelBuilder, ModalBuilder, type ModalSubmitFields, TextInputStyle } from "discord.js";
import { type SessionEntry, sessionChoices } from "./sessions";

export const ATTACH_MODAL_ID = "attach:pick";
const SESSION_FIELD = "session";
const SEARCH_FIELD = "search";

export function attachModal(entries: SessionEntry[]): ModalBuilder {
	const modal = new ModalBuilder().setCustomId(ATTACH_MODAL_ID).setTitle("Attach a saved session");
	// Reuse autocomplete's title, folder and age; store IDs rather than indexes into a changing list.
	const options = sessionChoices(entries.slice(0, 25), "")
		.filter(c => c.value.length <= 100)
		.map(c => ({ label: c.name.slice(0, 100), value: c.value }));
	if (options.length) {
		modal.addLabelComponents(new LabelBuilder().setLabel("Recent sessions").setStringSelectMenuComponent(s =>
			s.setCustomId(SESSION_FIELD).setRequired(false).setMinValues(0).setMaxValues(1).setOptions(options),
		));
	}
	return modal.addLabelComponents(new LabelBuilder()
		.setLabel(options.length ? "Or search all saved sessions" : "Search saved sessions")
		.setDescription("Enter a session ID, ID prefix or title. The newest match is used instead of the selection.")
		.setTextInputComponent(t => t.setCustomId(SEARCH_FIELD).setStyle(TextInputStyle.Short).setRequired(!options.length)));
}

interface AttachPick {
	query: string;
	exact: boolean;
}

export function readAttachPick(fields: ModalSubmitFields): AttachPick {
	const query = fields.getTextInputValue(SEARCH_FIELD).trim();
	if (query) return { query, exact: false };
	const id = fields.fields.has(SESSION_FIELD) ? fields.getStringSelectValues(SESSION_FIELD)[0] : undefined;
	return { query: id ?? "", exact: true };
}

/** A chosen ID must still exist. Only a typed query may match an ID prefix or title. */
export function findAttachSession(entries: SessionEntry[], { query, exact }: AttachPick): SessionEntry | undefined {
	if (!query) return undefined;
	const selected = entries.find(e => e.id === query);
	if (selected || exact) return selected;
	const lower = query.toLowerCase();
	return entries.find(e => e.id.toLowerCase().startsWith(lower)) ?? entries.find(e => e.title.toLowerCase().includes(lower));
}
