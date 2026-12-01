import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CARD_TEXT_LIMIT } from "../src/cards";
import type { Config } from "../src/config";
import { statsCard } from "../src/stats";

// Using Bun as the configured executable makes `stats` a script in the configured cwd.
// Assert the JSON-only invocation: a bare `omp stats` starts an HTTP dashboard.
async function render(script: string) {
	const cwd = await mkdtemp(join(tmpdir(), "omp stats test-"));
	try {
		await writeFile(join(cwd, "stats"), `#!/usr/bin/env bun\nif (JSON.stringify(process.argv.slice(2)) !== '["--json"]') process.exit(2);\n${script}`);
		const cfg: Config = {
			ompBin: process.execPath, defaultCwd: cwd, ompArgs: ["--session-only-arg"], ompEnv: process.env,
			token: "", categoryId: "", allowedUsers: new Set(), stateDir: cwd, idleMs: 0,
		};
		return JSON.stringify((await statsCard(cfg)).toJSON());
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
}

function output(data: unknown): string {
	return `console.log(${JSON.stringify(JSON.stringify(data))});`;
}

const overall = {
	totalRequests: 1_020, successfulRequests: 1_016, failedRequests: 4,
	totalInputTokens: 56_789, totalOutputTokens: 2_300, totalCacheReadTokens: 18_000, totalCacheWriteTokens: 900,
	totalCost: 3.4567, unpricedRequests: 5,
};

test("reports local totals, partial costs and the three busiest models, without exposing folder or series data", async () => {
	const json = await render(output({
		overall,
		byModel: [
			{ provider: "test", model: "minor", totalRequests: 12 },
			{ provider: "test", model: "second", totalRequests: 30 },
			{ provider: "test", model: "major", totalRequests: 960 },
			{ provider: "test", model: "@everyone`\n" + "x".repeat(5000), totalRequests: 18 },
		],
		byFolder: [{ folder: "/private/customer" }], modelSeries: [{ model: "private-series" }],
	}));
	for (const value of ["1,020 requests", "1,016 successful", "4 failed", "56,789 input", "2,300 output", "18,000 cache read", "900 cache write", "$3.4567", "5 unpriced"]) {
		expect(json).toContain(value);
	}
	expect(json).toContain("`test/major` · 960");
	expect(json.indexOf("test/major")).toBeLessThan(json.indexOf("test/second"));
	for (const hidden of ["minor", "@everyone", "private/customer", "private-series"]) expect(json).not.toContain(hidden);
	expect(json.length).toBeLessThan(CARD_TEXT_LIMIT);
});

test("empty history has an explicit no-data card", async () => {
	const empty = Object.fromEntries(Object.keys(overall).map(key => [key, 0]));
	expect(await render(output({ overall: empty, byModel: [] }))).toContain("No requests recorded yet");
});

test("rejects malformed JSON and invalid aggregate fields without echoing the output", async () => {
	for (const script of ["console.log('private garbage')", output({ overall: { ...overall, totalInputTokens: "private garbage" }, byModel: [] })]) {
		const json = await render(script);
		expect(json).toContain("unreadable statistics report");
		expect(json).not.toContain("private garbage");
	}
});

test("a failed collector never reveals its stderr or partial stdout", async () => {
	const json = await render("console.error('private diagnostic'); console.log('private path'); process.exit(1)");
	expect(json).toContain("Could not collect statistics");
	expect(json).not.toContain("private");
});
