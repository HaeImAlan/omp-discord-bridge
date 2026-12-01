import { describe, expect, test } from "bun:test";
import { type Answer, defaultAnswers, fieldError, formData, parseForm } from "../src/form";
import { formCard, formModal, newFormState } from "../src/form-ui";

const FORM = `
<p>ignored before the form</p>
<form>
  <h2>Project setup</h2>
  <fieldset>
    <legend>Storage</legend>
    <p>Which database?</p>
    <label><input type="radio" name="db" value="pg" checked> Postgres</label>
    <label><input type="radio" name="db" value="sqlite"> SQLite</label>
  </fieldset>
  <p>Which features?</p>
  <input type="checkbox" id="a" name="features" value="auth"><label for="a">Auth</label>
  <input type="checkbox" id="b" name="features" value="billing" checked><label for="b">Billing &amp; invoices</label>
  <p>Optional extras</p>
  <label><input type="checkbox" name="telemetry" value="yes"> Send telemetry</label>
  <label for="region">Region</label>
  <select id="region" name="region"><option value="eu">Europe<option value="us" selected>US<option disabled>Mars</select>
  <label>Port <input type="number" name="port" min="1" max="65535" required></label>
  <label>Notes <textarea name="notes" maxlength="10">hi</textarea></label>
  <input type="hidden" name="v" value="1">
  <button>Go</button>
</form>
<p>ignored after</p>`;

const byName = (html: string) => Object.fromEntries(parseForm(html).fields.map(f => [f.name, f]));

describe("parseForm", () => {
	test("groups radios and checkboxes by name and finds each field's question", () => {
		const fields = byName(FORM);
		expect(Object.keys(fields)).toEqual(["db", "features", "telemetry", "region", "port", "notes"]);
		expect(fields.db).toMatchObject({ kind: "radio", question: "Which database?", other: true });
		expect(fields.db!.context).toBe("### Project setup\n**Storage**");
		expect(fields.db!.options).toEqual([
			{ label: "Postgres", value: "pg", selected: true },
			{ label: "SQLite", value: "sqlite", selected: false },
		]);
		expect(fields.features).toMatchObject({ kind: "checkboxes", question: "Which features?", other: true });
		expect(fields.features!.options.map(o => o.label)).toEqual(["Auth", "Billing & invoices"]);
		// A lone checkbox is asked by its own label; the paragraph before it stays as context.
		expect(fields.telemetry).toMatchObject({ kind: "checkbox", question: "Send telemetry", context: "Optional extras", other: false });
		expect(fields.region).toMatchObject({ kind: "select", question: "Region" });
		expect(fields.region!.options.map(o => [o.value, o.selected])).toEqual([["eu", false], ["us", true]]);
		expect(fields.port).toMatchObject({ kind: "text", inputType: "number", question: "Port", required: true, min: "1", max: "65535" });
		expect(fields.notes).toMatchObject({ inputType: "textarea", value: "hi", maxLength: 10 });
	});

	test("a group that already offers Other gets no free-text box; options without value submit their text", () => {
		const fields = byName(`<form><p>Pick</p>
			<label><input type="radio" name="x" value="a">A</label><label><input type="radio" name="x" value="o">Other</label>
			<select name="s"><option>One</option><option>Two</option></select></form>`);
		expect(fields.x!.other).toBe(false);
		expect(fields.s!.options.map(o => o.value)).toEqual(["One", "Two"]);
	});

	test("a legend asks the question when no text precedes the group, and is not repeated as context", () => {
		const fields = byName(`<form><fieldset><legend>Database</legend>
			<label><input type="radio" name="db" value="pg">Postgres</label><label><input type="radio" name="db" value="my">MySQL</label>
			</fieldset></form>`);
		expect(fields.db).toMatchObject({ question: "Database", context: "" });
	});
});

describe("answers", () => {
	const form = parseForm(FORM);
	const answers = () => defaultAnswers(form);
	const field = (name: string) => form.fields.findIndex(f => f.name === name);

	test("defaults follow checked/selected/value, and data takes the HTML submission shape", () => {
		const a = answers();
		a[field("port")]!.text = "8080";
		a[field("features")]!.other = " search ";
		expect(formData(form, a)).toEqual({ db: "pg", features: ["billing", "search"], region: "us", port: 8080, notes: "hi" });
	});

	test("an Other answer replaces the radio choice; unanswered fields are omitted", () => {
		const a = answers();
		a[field("db")] = { selected: [], other: "DuckDB", text: "" };
		a[field("features")]!.selected = [];
		a[field("region")]!.selected = [];
		a[field("notes")]!.text = "  ";
		a[field("telemetry")]!.selected = ["yes"];
		expect(formData(form, a)).toEqual({ db: "DuckDB", features: [], telemetry: "yes" });
	});

	test("validation mirrors the form's constraints", () => {
		const check = (name: string, patch: Partial<Answer>) => fieldError(form.fields[field(name)]!, { ...answers()[field(name)]!, ...patch });
		expect(check("port", { text: "" })).toBe("an answer is required");
		expect(check("port", { text: "abc" })).toBe("must be a number");
		expect(check("port", { text: "70000" })).toBe("must be at most 65535");
		expect(check("port", { text: "443" })).toBeUndefined();
		expect(check("notes", { text: "far too long" })).toBe("allows at most 10 characters");
		expect(check("db", { selected: ["pg"], other: "x" })).toBe("pick an option or type your own, not both");
		expect(check("features", { selected: [], other: "auth" })).toBe('"auth" is already an option; pick it instead');

		const typed = parseForm(`<form>
			<input name="mail" type="email"><input name="site" type="url"><input name="code" pattern="[A-Z]{3}">
			<input name="day" type="date" min="2026-01-01"></form>`);
		const err = (i: number, text: string) => fieldError(typed.fields[i]!, { selected: [], other: "", text });
		expect(err(0, "me@example.com")).toBeUndefined();
		expect(err(0, "nope")).toBe("must be an email address");
		expect(err(1, "https://x.dev")).toBeUndefined();
		expect(err(1, "x.dev")).toBe("must be a URL");
		expect(err(2, "ABC")).toBeUndefined();
		expect(err(2, "ABCD")).toBe("must match the pattern `[A-Z]{3}`");
		expect(err(3, "2025-12-31")).toBe("must be at least 2026-01-01");
	});
});

describe("form UI", () => {
	test("pages hold at most five modal inputs, counting each Other box", () => {
		const state = newFormState(parseForm(FORM), "<@42>");
		// db+Other, features+Other, telemetry | region, port, notes
		expect(state.pages).toEqual([[0, 1, 2], [3, 4, 5]]);
		const modal = formModal(state, "ui:c:r:page0").toJSON();
		expect(modal.components).toHaveLength(5);
		const card = JSON.stringify(formCard(state, "open", c => `ui:c:r:${c}`).toJSON());
		expect(card).toContain("Answer (1/2)");
		expect(card).toContain("Which database?");
		// The ping stays only while omp is waiting, so closed cards don't keep naming you.
		expect(card).toContain("<@42>");
		expect(JSON.stringify(formCard(state, "submitted", c => c).toJSON())).not.toContain("<@42>");
	});

	test("choice lists past Discord's radio limit fall back to a select", () => {
		const options = Array.from({ length: 12 }, (_, i) => `<label><input type="radio" name="n" value="${i}">${i}</label>`).join("");
		const state = newFormState(parseForm(`<form><p>Pick a number</p>${options}</form>`), "");
		const [label] = formModal(state, "ui:c:r:page0").toJSON().components as { component: { type: number } }[];
		expect(label!.component.type).toBe(3); // StringSelect
	});
});
