import { describe, expect, test } from "bun:test";
import { buildCommandDefs, type OmpCommand, subcommandChoices } from "../src/commands";
import { codeBlock } from "../src/render";

const cmd = (name: string, extra: Partial<OmpCommand> = {}): OmpCommand => ({
	name,
	description: `${name} command`,
	subcommands: [],
	...extra,
});

describe("buildCommandDefs", () => {
	test("bridge commands win over same-named omp commands; invalid names are skipped", () => {
		const { defs, skipped } = buildCommandDefs([cmd("status"), cmd("stats", { hint: "[--host <host>]" }), cmd("goal"), cmd("effort"), cmd("skill:foo"), cmd("Upper")]);
		expect(defs.map(d => d.name)).toEqual(["stop", "close", "status", "attach", "stats", "btw", "goal", "effort"]);
		expect(skipped).toEqual(["status", "stats", "goal", "skill:foo", "Upper"]);
		expect(defs.find(d => d.name === "btw")?.options).toEqual([expect.objectContaining({ name: "question", required: true })]);
		expect(defs.find(d => d.name === "stats")?.options ?? []).toEqual([]);
		expect(defs.find(d => d.name === "status")?.description).toContain("cwd");
	});

	test("attach accepts an optional autocompleted session", () => {
		const { defs } = buildCommandDefs([]);
		expect(defs.find(d => d.name === "attach")?.options).toEqual([
			expect.objectContaining({ name: "session", required: false, autocomplete: true }),
		]);
	});

	test("omp commands get an optional args option, autocompleted when they have subcommands", () => {
		const { defs } = buildCommandDefs([
			cmd("effort", { hint: "<off|low|high>" }),
			cmd("security", { subcommands: [{ name: "scan", description: "Start a scan" }] }),
		]);
		const effort = defs.find(d => d.name === "effort")!;
		expect(effort.options).toEqual([
			expect.objectContaining({ name: "args", required: false, autocomplete: false, description: "Arguments: <off|low|high>" }),
		]);
		expect(defs.find(d => d.name === "security")!.options).toEqual([expect.objectContaining({ autocomplete: true })]);
	});

	test("never exceeds Discord's 100 guild commands", () => {
		const many = Array.from({ length: 150 }, (_, i) => cmd(`c${i}`));
		const { defs, skipped } = buildCommandDefs(many);
		expect(defs.length).toBe(100);
		expect(skipped.length).toBe(57);
	});
});

test("subcommandChoices filters by typed prefix", () => {
	const security = cmd("security", {
		subcommands: [
			{ name: "scan", description: "Start a scan" },
			{ name: "scans", description: "List scans" },
			{ name: "show", description: "" },
		],
	});
	expect(subcommandChoices(security, "sc")).toEqual([
		{ name: "scan — Start a scan", value: "scan" },
		{ name: "scans — List scans", value: "scans" },
	]);
	expect(subcommandChoices(undefined, "x")).toEqual([]);
});

test("codeBlock leaves output that already has fences untouched", () => {
	const usage = "```\nUsage (1s ago)\n\nAnthropic\n```";
	expect(codeBlock(usage)).toBe(usage);
	expect(codeBlock("plain")).toBe("```\nplain\n```");
});
