import { ActionRowBuilder, ButtonBuilder, ButtonStyle, LabelBuilder, ModalBuilder, type ModalSubmitFields, TextInputStyle } from "discord.js";
import { isRecord, str } from "./guards";

/** One row of omp's model picker (`get_model_picker`), as the TUI's alt+p lists it. */
export interface PickerRow {
	provider: string;
	id: string;
	name: string;
	/** Roles the model holds (default, smol, …); automatic ones left out. */
	roles: string[];
	/** Set on quick-role rows (queries starting with `@`); `set_model` takes it back. */
	role?: string;
	current: boolean;
	/** Thinking levels the model offers, `auto` included. */
	thinking: string[];
	thinkingLevel?: string;
}

/** What the model modal submitted. */
export interface ModelPick {
	row?: PickerRow;
	search: string;
	thinking?: string;
}

const MODEL_FIELD = "model";
const SEARCH_FIELD = "search";
const THINKING_FIELD = "thinking";
const SELECT_MAX = 25;

function truncate(s: string, max: number): string {
	return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export function pickerRows(data: unknown): PickerRow[] {
	const rows = isRecord(data) && Array.isArray(data.rows) ? data.rows : [];
	return rows.flatMap(r => {
		const provider = isRecord(r) ? str(r.provider) : undefined;
		const id = isRecord(r) ? str(r.id) : undefined;
		if (!isRecord(r) || !provider || !id) return [];
		const roles = Array.isArray(r.roles)
			? r.roles.flatMap(x => (isRecord(x) && x.auto !== true && str(x.label) ? [str(x.label)!] : []))
			: [];
		return [
			{
				provider,
				id,
				name: str(r.name) ?? id,
				roles,
				role: str(r.role),
				current: r.current === true,
				thinking: Array.isArray(r.thinking) ? r.thinking.filter((s): s is string => typeof s === "string") : [],
				thinkingLevel: str(r.thinkingLevel),
			},
		];
	});
}

/** Rows offered in the modal's model select: models only, picker order, current and recent first. */
function selectable(rows: PickerRow[]): PickerRow[] {
	return rows.filter(r => !r.role).slice(0, SELECT_MAX);
}

/** The model modal: a select of omp's ranked models, a search box for the rest, and the thinking level. */
export function modelModal(rows: PickerRow[], customId: string): ModalBuilder {
	const current = rows.find(r => r.current);
	const models = selectable(rows);
	const modal = new ModalBuilder().setCustomId(customId).setTitle("Switch model");
	if (models.length) {
		modal.addLabelComponents(
			new LabelBuilder()
				.setLabel("Model")
				.setDescription(truncate(current ? `Now: ${current.name}` : "Pick one, or search below", 100))
				.setStringSelectMenuComponent(s =>
					s
						.setCustomId(MODEL_FIELD)
						.setRequired(false)
						.setMinValues(0)
						.setMaxValues(1)
						.setOptions(
							models.map((r, i) => ({
								label: truncate(r.name, 100),
								value: String(i),
								description: truncate(`${r.provider}/${r.id}${r.roles.length ? ` · ${r.roles.join(", ")}` : ""}`, 100),
								default: r.current,
							})),
						),
				),
		);
	}
	modal.addLabelComponents(
		new LabelBuilder()
			.setLabel("Or search all models")
			.setDescription("Overrides the pick above. `provider/` narrows to one provider; `@role` picks a quick role.")
			.setTextInputComponent(t =>
				t.setCustomId(SEARCH_FIELD).setStyle(TextInputStyle.Short).setRequired(false).setPlaceholder("e.g. sonnet, gpt-6, openai-codex/"),
			),
	);
	if (current?.thinking.length) {
		modal.addLabelComponents(
			new LabelBuilder()
				.setLabel("Thinking")
				.setDescription("Kept when the new model supports it; otherwise omp uses the model's default.")
				.setStringSelectMenuComponent(s =>
					s
						.setCustomId(THINKING_FIELD)
						.setRequired(false)
						.setMinValues(0)
						.setMaxValues(1)
						.setOptions(current.thinking.map(level => ({ label: level, value: level, default: level === current.thinkingLevel }))),
				),
		);
	}
	return modal;
}

/** Reads a submitted model modal built from the same `rows`. */
export function readPick(fields: ModalSubmitFields, rows: PickerRow[]): ModelPick {
	const models = selectable(rows);
	const picked = models.length ? fields.getStringSelectValues(MODEL_FIELD)[0] : undefined;
	const thinking = rows.find(r => r.current)?.thinking.length ? fields.getStringSelectValues(THINKING_FIELD)[0] : undefined;
	return {
		row: picked === undefined ? undefined : models[Number(picked)],
		search: fields.getTextInputValue(SEARCH_FIELD).trim(),
		thinking,
	};
}

/** A button that opens the model modal, for when it can't open straight from the command. */
export function modelButton(customId: string): ActionRowBuilder<ButtonBuilder> {
	return new ActionRowBuilder<ButtonBuilder>().addComponents(
		new ButtonBuilder().setCustomId(customId).setLabel("Choose model").setStyle(ButtonStyle.Primary),
	);
}
