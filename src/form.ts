/**
 * The HTML `<form>` omp's `ask` tool sends over RPC (`extension_ui_request` method `form`):
 * parsed into fields, answered, validated, and turned into the `data` reply omp expects.
 * omp fails the whole `ask` call on an invalid reply, so validation happens here first.
 */

export interface ChoiceOption {
	label: string;
	value: string;
	/** Preselected (`checked` / `selected`). */
	selected: boolean;
}

export type FieldKind = "radio" | "checkboxes" | "checkbox" | "select" | "text";

export interface FormField {
	kind: FieldKind;
	name: string;
	question: string;
	/** Form text since the previous field (paragraphs, legends, lists), Markdown. */
	context: string;
	/** Choices; for a lone checkbox its single option. Empty for text fields. */
	options: ChoiceOption[];
	/** `<select multiple>`. */
	multiple: boolean;
	/** A radio or checkbox group of 2+ options without an "Other" option also takes free text. */
	other: boolean;
	required: boolean;
	/** Text fields: the `<input type>` (`textarea` for a textarea) and its constraints. */
	inputType: string;
	value: string;
	placeholder?: string;
	minLength?: number;
	maxLength?: number;
	min?: string;
	max?: string;
	pattern?: string;
}

export interface ParsedForm {
	fields: FormField[];
	/** Form text after the last field. */
	outro: string;
}

/** One field's current answer: chosen option values, the "Other" text, or the text value. */
export interface Answer {
	selected: string[];
	other: string;
	text: string;
}

export type FormData = Record<string, string | number | string[]>;

const TEXT_TYPES = new Set(["text", "search", "email", "url", "tel", "password", "number", "range", "date", "time", "datetime-local", "month", "week", "color"]);
const ORDERED_TYPES = new Set(["number", "range", "date", "time", "datetime-local", "month", "week"]);
const NUMERIC_TYPES = new Set(["number", "range"]);
const BLOCK_TAGS = new Set([
	"p", "div", "section", "article", "header", "footer", "main", "aside", "nav", "form", "fieldset", "legend",
	"h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "dl", "dt", "dd", "pre", "blockquote", "table", "tr", "hr",
]);
/** Elements whose content is never form text. */
const DROPPED_TAGS = new Set(["script", "style", "button", "template", "noscript"]);
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", hellip: "…", mdash: "—", ndash: "–" };
// HTML email validity (WHATWG), without the `multiple` list form.
const EMAIL = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;

const TOKEN = /<!--[\s\S]*?(?:-->|$)|<(\/?)([a-zA-Z][\w:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>|<[!?][^>]*>|[^<]+|</g;
const ATTR = /([^\s=/>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;

function decode(s: string): string {
	return s.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
		if (e[0] !== "#") return ENTITIES[e.toLowerCase()] ?? m;
		const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
		return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : m;
	});
}

function attrsOf(raw: string): Map<string, string> {
	const attrs = new Map<string, string>();
	for (const m of raw.matchAll(ATTR)) {
		const key = m[1]!.toLowerCase();
		if (!attrs.has(key)) attrs.set(key, decode(m[2] ?? m[3] ?? m[4] ?? ""));
	}
	return attrs;
}

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

function intAttr(attrs: Map<string, string>, key: string): number | undefined {
	const n = Number.parseInt(attrs.get(key) ?? "", 10);
	return Number.isFinite(n) && n >= 0 ? n : undefined;
}

/** An `<option>` as written; `value` is undefined without the attribute (it then submits its text). */
interface RawOption {
	label: string;
	value: string | undefined;
	selected: boolean;
	disabled: boolean;
}

interface Label {
	text: string;
	for?: string;
	hasControl: boolean;
}

/** A control in document order, before radios and checkboxes are grouped by name. */
interface RawControl {
	tag: "input" | "select" | "textarea";
	attrs: Map<string, string>;
	/** The `<label>` wrapping it, if any. */
	wrap?: Label;
	/** Text blocks since the previous control. */
	before: string[];
	legend?: string;
	options: RawOption[];
	text: string;
}

/** A field being assembled; its question is settled once radios and checkboxes are grouped. */
interface Draft {
	field: FormField;
	before: string[];
	/** Text between a group's options. */
	between: string[];
	label: string;
	legend?: string;
}

/** Parses the first `<form>` of `html` (the whole input when it has none). */
export function parseForm(html: string): ParsedForm {
	const controls: RawControl[] = [];
	const forLabels = new Map<string, string>();
	let blocks: string[] = [];
	let line = "";
	let pre: string | null = null;
	let blockPrefix = "";
	const legends: (string | undefined)[] = [];
	let legend: string | null = null;
	let label: Label | null = null;
	let select: RawControl | null = null;
	let option: RawOption | null = null;
	const hasForm = /<form[\s>]/i.test(html);
	let inForm = !hasForm;

	const flush = () => {
		const text = squash(line);
		if (text) blocks.push(blockPrefix + text);
		line = "";
		blockPrefix = "";
	};
	const addText = (raw: string) => {
		if (pre !== null) pre += raw;
		else if (option) option.label += raw;
		else if (legend !== null) legend += raw;
		else if (label) label.text += raw;
		else line += raw;
	};
	const control = (tag: RawControl["tag"], attrs: Map<string, string>): RawControl => {
		if (label) label.hasControl = true;
		else flush();
		const c: RawControl = { tag, attrs, wrap: label ?? undefined, before: blocks, legend: legends.at(-1), options: [], text: "" };
		blocks = [];
		controls.push(c);
		return c;
	};

	TOKEN.lastIndex = 0;
	for (let m = TOKEN.exec(html); m; m = TOKEN.exec(html)) {
		const [token, closing, rawTag, rawAttrs = ""] = m;
		if (!rawTag) {
			if (inForm && token[0] !== "<") addText(decode(token));
			continue;
		}
		const tag = rawTag.toLowerCase();
		if (tag === "form") {
			if (closing && inForm && hasForm) break;
			if (!closing) inForm = true;
			continue;
		}
		if (!inForm) continue;
		if (!closing && (DROPPED_TAGS.has(tag) || tag === "textarea")) {
			// Raw text up to the matching close tag.
			const end = new RegExp(`</${tag}\\s*>`, "ig");
			end.lastIndex = TOKEN.lastIndex;
			const close = end.exec(html);
			const body = html.slice(TOKEN.lastIndex, close ? close.index : html.length);
			TOKEN.lastIndex = close ? end.lastIndex : html.length;
			if (tag === "textarea") control("textarea", attrsOf(rawAttrs)).text = decode(body.replace(/^\r?\n/, ""));
			continue;
		}
		const attrs = closing ? new Map<string, string>() : attrsOf(rawAttrs);
		switch (tag) {
			case "input":
				if (!closing) control("input", attrs);
				continue;
			case "select":
				if (closing) {
					if (option && select) select.options.push(option);
					option = null;
					select = null;
				} else {
					select = control("select", attrs);
				}
				continue;
			case "option":
				if (option && select) select.options.push(option);
				option =
					closing || !select
						? null
						: { label: "", value: attrs.get("value"), selected: attrs.has("selected"), disabled: attrs.has("disabled") };
				continue;
			case "label":
				if (closing && label) {
					const text = squash(label.text);
					if (label.for) forLabels.set(label.for, text);
					else if (!label.hasControl && text) blocks.push(text);
					label = null;
				} else if (!closing) {
					flush();
					label = { text: "", for: attrs.get("for"), hasControl: false };
				}
				continue;
			case "legend":
				if (closing) {
					const text = squash(legend ?? "");
					legends[legends.length - 1] = text || undefined;
					if (text) blocks.push(`**${text}**`);
					legend = null;
				} else {
					flush();
					legend = "";
				}
				continue;
			case "fieldset":
				flush();
				if (closing) legends.pop();
				else legends.push(undefined);
				continue;
			case "pre":
				if (closing) {
					if (pre?.trim()) blocks.push(`\`\`\`\n${pre.replace(/^\n|\n$/g, "")}\n\`\`\``);
					pre = null;
				} else {
					flush();
					pre = "";
				}
				continue;
			case "br":
				addText("\n");
				continue;
			case "img":
				if (attrs.get("alt")) addText(` [image: ${attrs.get("alt")}] `);
				continue;
			case "td":
			case "th":
				addText(" | ");
				continue;
		}
		if (BLOCK_TAGS.has(tag)) {
			flush();
			if (!closing && tag === "li") blockPrefix = "• ";
			else if (!closing && /^h\d$/.test(tag)) blockPrefix = "### ";
		}
	}
	flush();
	const { fields, leftover } = groupFields(controls, forLabels);
	return { fields, outro: [...leftover, ...blocks].join("\n") };
}

function groupFields(controls: RawControl[], forLabels: Map<string, string>): { fields: FormField[]; leftover: string[] } {
	const drafts: Draft[] = [];
	const groups = new Map<string, Draft>();
	let carried: string[] = [];
	for (const c of controls) {
		const before = [...carried, ...c.before];
		carried = [];
		const name = c.attrs.get("name");
		const type = (c.attrs.get("type") ?? "text").toLowerCase();
		const id = c.attrs.get("id");
		const label = squash((id && forLabels.get(id)) || c.wrap?.text || "");
		const isChoice = c.tag === "input" && (type === "radio" || type === "checkbox");
		const isText = c.tag === "textarea" || (c.tag === "input" && TEXT_TYPES.has(type));
		// Unnamed, disabled, hidden and button-like controls never submit; their context moves on.
		if (!name || c.attrs.has("disabled") || !(isChoice || isText || c.tag === "select")) {
			carried = before;
			continue;
		}
		const field: FormField = {
			kind: "text",
			name,
			question: "",
			context: "",
			options: [],
			multiple: false,
			other: false,
			required: c.attrs.has("required"),
			inputType: type,
			value: "",
		};
		if (isChoice) {
			const value = c.attrs.get("value") ?? "on";
			const option = { label: label || value, value, selected: c.attrs.has("checked") };
			const group = groups.get(`${type}:${name}`);
			if (group) {
				group.between.push(...before);
				group.field.required ||= field.required;
				group.field.options.push(option);
				continue;
			}
			field.kind = type === "radio" ? "radio" : "checkbox";
			field.options.push(option);
			const draft: Draft = { field, before, between: [], label, legend: c.legend };
			groups.set(`${type}:${name}`, draft);
			drafts.push(draft);
			continue;
		}
		if (c.tag === "select") {
			field.kind = "select";
			field.multiple = c.attrs.has("multiple");
			field.options = c.options
				.filter(o => !o.disabled)
				.map(o => {
					const text = squash(o.label);
					return { label: text || o.value || "", value: o.value ?? text, selected: o.selected };
				});
		} else {
			field.inputType = c.tag === "textarea" ? "textarea" : type;
			field.value = c.tag === "textarea" ? c.text : (c.attrs.get("value") ?? "");
			field.placeholder = c.attrs.get("placeholder") || undefined;
			field.minLength = intAttr(c.attrs, "minlength");
			field.maxLength = intAttr(c.attrs, "maxlength");
			field.min = c.attrs.get("min") || undefined;
			field.max = c.attrs.get("max") || undefined;
			field.pattern = c.attrs.get("pattern") || undefined;
		}
		drafts.push({ field, before, between: [], label, legend: c.legend });
	}
	const fields = drafts.map(({ field, before, between, label, legend }) => {
		if (field.kind === "checkbox" && field.options.length > 1) field.kind = "checkboxes";
		const grouped = field.kind === "radio" || field.kind === "checkboxes";
		if (grouped && field.options.length > 1) field.other = !field.options.some(o => /^other\b/i.test(o.label));
		// The question: the field's own label, else the text block right before it, else its legend, else its name.
		const context = [...before];
		let question = grouped ? "" : label;
		const last = context.at(-1);
		if (!question && last && !/^(\*\*|```)/.test(last)) question = context.pop()!.replace(/^(### |• )/, "");
		// A legend standing in as the question is not repeated above it.
		if (!question && legend && last === `**${legend}**`) context.pop();
		field.question = question || legend || field.name;
		field.context = [...context, ...between].join("\n");
		return field;
	});
	// A choice field whose options are all disabled cannot be answered; omp then takes it as unanswered.
	return { fields: fields.filter(f => f.kind === "text" || f.options.length > 0), leftover: carried };
}

/** Answers as the form preselects them. */
export function defaultAnswers(form: ParsedForm): Answer[] {
	return form.fields.map(f => ({ selected: f.options.filter(o => o.selected).map(o => o.value), other: "", text: f.value }));
}

function compiledPattern(pattern: string): RegExp | undefined {
	for (const flags of ["v", "u"]) {
		try {
			return new RegExp(`^(?:${pattern})$`, flags);
		} catch {}
	}
	return undefined;
}

/** Why `answer` is not acceptable for `field`, or undefined when it is. */
export function fieldError(field: FormField, answer: Answer): string | undefined {
	const other = field.other ? answer.other.trim() : "";
	if (field.kind !== "text") {
		const count = answer.selected.length + (other ? 1 : 0);
		if (field.required && count === 0) return field.kind === "checkbox" ? "must be checked" : "an answer is required";
		if (field.kind === "radio" && answer.selected.length > 0 && other) return "pick an option or type your own, not both";
		if (other && field.options.some(o => o.value === other)) return `"${other}" is already an option; pick it instead`;
		return undefined;
	}
	const text = answer.text;
	if (!text.trim()) return field.required ? "an answer is required" : undefined;
	if (field.minLength !== undefined && text.length < field.minLength) return `needs at least ${field.minLength} characters`;
	if (field.maxLength !== undefined && text.length > field.maxLength) return `allows at most ${field.maxLength} characters`;
	const type = field.inputType;
	if (NUMERIC_TYPES.has(type) && !Number.isFinite(Number(text.trim()))) return "must be a number";
	if (type === "email" && !EMAIL.test(text.trim())) return "must be an email address";
	if (type === "url" && !URL.canParse(text.trim())) return "must be a URL";
	if (ORDERED_TYPES.has(type)) {
		const value = text.trim();
		const below = (bound: string) => (NUMERIC_TYPES.has(type) ? Number(value) < Number(bound) : value < bound);
		const above = (bound: string) => (NUMERIC_TYPES.has(type) ? Number(value) > Number(bound) : value > bound);
		if (field.min !== undefined && below(field.min)) return `must be at least ${field.min}`;
		if (field.max !== undefined && above(field.max)) return `must be at most ${field.max}`;
	}
	if (field.pattern && compiledPattern(field.pattern)?.test(text) === false) return `must match the pattern \`${field.pattern}\``;
	return undefined;
}

/** The `data` reply: values keyed by control name, shaped as an HTML form submits them. */
export function formData(form: ParsedForm, answers: Answer[]): FormData {
	const data: FormData = {};
	form.fields.forEach((field, i) => {
		const answer = answers[i]!;
		const other = field.other ? answer.other.trim() : "";
		let value: string | number | string[] | undefined;
		switch (field.kind) {
			case "radio":
				value = answer.selected[0] ?? (other || undefined);
				break;
			case "checkboxes":
				value = other ? [...answer.selected, other] : answer.selected;
				break;
			case "checkbox":
				value = answer.selected[0];
				break;
			case "select":
				value = field.multiple && field.options.length > 1 ? answer.selected : answer.selected[0];
				break;
			case "text": {
				const text = answer.text;
				if (!text.trim()) break;
				value = NUMERIC_TYPES.has(field.inputType) ? Number(text.trim()) : text;
				break;
			}
		}
		if (value !== undefined && !(field.name in data)) data[field.name] = value;
	});
	return data;
}

/** The answer as a person reads it: option labels, the typed text, or undefined when unanswered. */
export function answerText(field: FormField, answer: Answer): string | undefined {
	const labels = answer.selected.map(v => field.options.find(o => o.value === v)?.label ?? v);
	if (field.other && answer.other.trim()) labels.push(answer.other.trim());
	if (field.kind === "checkbox") return labels.length ? "✓ yes" : "✗ no";
	if (field.kind !== "text") return labels.length ? labels.join(", ") : undefined;
	return answer.text.trim() ? answer.text : undefined;
}
