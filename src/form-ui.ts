import {
	ActionRowBuilder,
	ButtonBuilder,
	ButtonStyle,
	type ContainerBuilder,
	LabelBuilder,
	ModalBuilder,
	type ModalSubmitFields,
	TextInputStyle,
} from "discord.js";
import { CARD_TEXT_LIMIT, card, type Tone } from "./cards";
import { type Answer, answerText, defaultAnswers, type FormField, fieldError, type ParsedForm } from "./form";
import { clip } from "./render";

/** Discord allows five labelled inputs per modal; longer forms take several. */
const MODAL_INPUTS = 5;
const RADIO_MAX = 10;
const CHECKBOX_MAX = 10;
const SELECT_MAX = 25;
const TEXT_INPUT_MAX = 4000;

/** A `form` request being answered in Discord, one modal page at a time. */
export interface FormState {
	form: ParsedForm;
	answers: Answer[];
	/** Field indices per modal. */
	pages: number[][];
	/** The page the next modal opens; `pages.length` once all are answered. */
	page: number;
	/** Validation problems from the last submitted page. */
	errors: string[];
	/** Mentions of who should answer, shown while the form is open. */
	ping: string;
}

/** Where a card stands: being answered, or closed for one of three reasons. */
export type FormStatus = "open" | "submitted" | "cancelled" | "dismissed";

type Control = "radio" | "checkboxes" | "checkbox" | "select" | "text";

function truncate(s: string, max: number): string {
	return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** The Discord input a field gets; choice lists too long for radio/checkbox groups become a select. */
function controlOf(field: FormField): Control {
	if (field.kind === "radio") return field.options.length >= 2 && field.options.length <= RADIO_MAX ? "radio" : "select";
	if (field.kind === "checkboxes") return field.options.length <= CHECKBOX_MAX ? "checkboxes" : "select";
	return field.kind;
}

export function newFormState(form: ParsedForm, ping: string): FormState {
	const pages: number[][] = [];
	let used = MODAL_INPUTS;
	form.fields.forEach((field, i) => {
		const cost = field.other ? 2 : 1;
		if (used + cost > MODAL_INPUTS) {
			pages.push([]);
			used = 0;
		}
		pages.at(-1)!.push(i);
		used += cost;
	});
	return { form, answers: defaultAnswers(form), pages, page: 0, errors: [], ping };
}

/** The modal for the current page, prefilled with the answers so far. */
export function formModal(state: FormState, customId: string): ModalBuilder {
	const { form, answers, pages, page } = state;
	const modal = new ModalBuilder()
		.setCustomId(customId)
		.setTitle(pages.length > 1 ? `omp asks (${page + 1}/${pages.length})` : "omp asks");
	for (const i of pages[page] ?? []) {
		const field = form.fields[i]!;
		const answer = answers[i]!;
		const id = `f${i}`;
		const label = new LabelBuilder().setLabel(truncate(field.question, 45));
		if (field.question.length > 45) label.setDescription(truncate(field.question, 100));
		const required = field.required && !field.other;
		const options = field.options.map((o, k) => ({
			label: truncate(o.label || o.value || "(empty)", 100),
			value: String(k),
			default: answer.selected.includes(o.value),
		}));
		switch (controlOf(field)) {
			case "radio":
				label.setRadioGroupComponent(g => g.setCustomId(id).setRequired(required).setOptions(options));
				break;
			case "checkboxes":
				label.setCheckboxGroupComponent(g =>
					g
						.setCustomId(id)
						.setRequired(required)
						.setOptions(options)
						.setMinValues(required ? 1 : 0)
						.setMaxValues(options.length),
				);
				break;
			case "checkbox":
				label.setCheckboxComponent(c => c.setCustomId(id).setDefault(answer.selected.length > 0));
				break;
			case "select": {
				const shown = options.slice(0, SELECT_MAX);
				const multi = field.kind === "checkboxes" || field.multiple;
				label.setStringSelectMenuComponent(s =>
					s
						.setCustomId(id)
						.setRequired(required)
						.setMinValues(required ? 1 : 0)
						.setMaxValues(multi ? shown.length : 1)
						.setOptions(shown),
				);
				break;
			}
			case "text":
				label.setTextInputComponent(t => {
					t.setCustomId(id)
						.setStyle(field.inputType === "textarea" ? TextInputStyle.Paragraph : TextInputStyle.Short)
						.setRequired(field.required);
					if (answer.text) t.setValue(truncate(answer.text, TEXT_INPUT_MAX));
					if (field.placeholder) t.setPlaceholder(truncate(field.placeholder, 100));
					if (field.minLength !== undefined) t.setMinLength(Math.min(field.minLength, TEXT_INPUT_MAX));
					if (field.maxLength) t.setMaxLength(Math.min(field.maxLength, TEXT_INPUT_MAX));
					return t;
				});
				break;
		}
		modal.addLabelComponents(label);
		if (field.other) {
			modal.addLabelComponents(
				new LabelBuilder()
					.setLabel("Other (type your own)")
					.setDescription(truncate(`Instead of a choice above: ${field.question}`, 100))
					.setTextInputComponent(t => {
						t.setCustomId(`o${i}`).setStyle(TextInputStyle.Short).setRequired(false);
						if (answer.other) t.setValue(truncate(answer.other, TEXT_INPUT_MAX));
						return t;
					}),
			);
		}
	}
	return modal;
}

/** Takes the current page's answers from a submitted modal; advances when they validate. */
export function applyModal(state: FormState, fields: ModalSubmitFields): void {
	const indices = state.pages[state.page] ?? [];
	for (const i of indices) {
		const field = state.form.fields[i]!;
		const answer = state.answers[i]!;
		const id = `f${i}`;
		const valuesOf = (picked: readonly string[]) =>
			picked.map(k => field.options[Number(k)]?.value).filter((v): v is string => v !== undefined);
		switch (controlOf(field)) {
			case "radio": {
				const picked = fields.getRadioGroup(id);
				answer.selected = valuesOf(picked === null ? [] : [picked]);
				break;
			}
			case "checkboxes":
				answer.selected = valuesOf(fields.getCheckboxGroup(id));
				break;
			case "checkbox":
				answer.selected = fields.getCheckbox(id) ? [field.options[0]!.value] : [];
				break;
			case "select":
				answer.selected = valuesOf(fields.getStringSelectValues(id));
				break;
			case "text":
				answer.text = fields.getTextInputValue(id);
				break;
		}
		if (field.other) answer.other = fields.getTextInputValue(`o${i}`);
	}
	state.errors = indices.flatMap(i => {
		const error = fieldError(state.form.fields[i]!, state.answers[i]!);
		return error ? [`**${i + 1}. ${state.form.fields[i]!.question}** ${error}`] : [];
	});
	if (state.errors.length === 0) state.page++;
}

const STATUS_TONE: Record<FormStatus, Tone> = { open: "info", submitted: "ok", cancelled: "error", dismissed: "warn" };
const STATUS_LINE: Record<FormStatus, string> = {
	open: "",
	submitted: "✅ Sent to omp.",
	cancelled: "✖️ Cancelled.",
	dismissed: "⌛ omp stopped waiting (timed out or interrupted); it used the form's defaults or moved on.",
};

/** The form as a card: questions, answers so far, and Answer/Cancel buttons while open. */
export function formCard(state: FormState, status: FormStatus, customId: (choice: string) => string): ContainerBuilder {
	const { form, answers, pages, page } = state;
	const answered = new Set(pages.slice(0, page).flat());
	const count = form.fields.length;
	const heading = `### ❓ omp has ${count === 1 ? "a question" : `${count} questions`}`;
	const parts = [status === "open" && state.ping ? `${heading}\n${state.ping}` : heading];
	form.fields.forEach((field, i) => {
		if (field.context) parts.push(field.context);
		const shown = answered.has(i) ? answerText(field, answers[i]!) : undefined;
		parts.push(`**${i + 1}. ${field.question}**${field.required ? " *" : ""}${shown ? `\n→ ${clip(shown, 300)}` : ""}`);
	});
	if (form.outro) parts.push(form.outro);
	if (status === "open" && state.errors.length) parts.push(`⚠️ Please fix:\n${state.errors.join("\n")}`);
	if (STATUS_LINE[status]) parts.push(STATUS_LINE[status]);
	const container = card(STATUS_TONE[status], clip(parts.join("\n\n"), CARD_TEXT_LIMIT - 100));
	if (status !== "open") return container;
	const step = pages.length > 1 ? ` (${page + 1}/${pages.length})` : "";
	const verb = state.errors.length ? "Fix answers" : page === 0 ? "Answer" : "Continue";
	return container.addActionRowComponents(
		new ActionRowBuilder<ButtonBuilder>().addComponents(
			new ButtonBuilder().setCustomId(customId("answer")).setLabel(`${verb}${step}`).setStyle(ButtonStyle.Primary),
			new ButtonBuilder().setCustomId(customId("cancel")).setLabel("Cancel").setStyle(ButtonStyle.Secondary),
		),
	);
}
