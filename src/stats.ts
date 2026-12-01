import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ContainerBuilder } from "discord.js";
import { card } from "./cards";
import type { Config } from "./config";
import { isRecord } from "./guards";

const run = promisify(execFile);
const title = "Usage statistics";
const numbers = new Intl.NumberFormat("en-US");
const dollars = new Intl.NumberFormat("en-US", {
	style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 4,
});

function isCount(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function count(value: unknown): string {
	if (!isCount(value)) throw new Error("Invalid stats count");
	return numbers.format(value);
}

interface ModelUsage { provider: string; model: string; totalRequests: number }

function isModel(row: unknown): row is ModelUsage {
	return isRecord(row) && typeof row.provider === "string" && typeof row.model === "string" && isCount(row.totalRequests);
}

// These identifiers come from local providers. Keep them short and inert inside inline code.
function label(name: string): string {
	return (name.length > 56 ? `${name.slice(0, 55)}…` : name).replace(/[^\p{L}\p{N}._+:/…-]/gu, "_") || "unknown";
}

function report(data: unknown): ContainerBuilder {
	if (!isRecord(data) || !isRecord(data.overall) || !Array.isArray(data.byModel) || !data.byModel.every(isModel)) {
		throw new Error("Invalid stats report");
	}
	const s = data.overall;
	if (s.totalRequests === 0) return card("info", "No requests recorded yet.", { title });
	if (typeof s.totalCost !== "number" || !Number.isFinite(s.totalCost) || s.totalCost < 0) throw new Error("Invalid cost");
	const unpriced = count(s.unpricedRequests);
	const body = [
		`**${count(s.totalRequests)} requests** · ${count(s.successfulRequests)} successful · ${count(s.failedRequests)} failed`,
		`**Tokens**\n${count(s.totalInputTokens)} input · ${count(s.totalOutputTokens)} output\n${count(s.totalCacheReadTokens)} cache read · ${count(s.totalCacheWriteTokens)} cache write`,
		`**Estimated cost** · ${dollars.format(s.totalCost)}${s.unpricedRequests ? ` (${unpriced} unpriced)` : ""}`,
	];
	if (data.byModel.length) {
		// Owned, freshly parsed JSON: rank in place without copying the full model list.
		const models = data.byModel.sort((a, b) => b.totalRequests - a.totalRequests).slice(0, 3);
		body.push("**Top models by requests**\n" + models.map(m => `\`${label(m.provider)}/${label(m.model)}\` · ${count(m.totalRequests)}`).join("\n"));
	}
	return card("info", body.join("\n\n"), { title, footer: "All recorded omp requests on this host" });
}

/** Read the local aggregate snapshot, not the HTTP dashboard. Never relay raw JSON, paths or CLI errors. */
export async function statsCard(cfg: Config): Promise<ContainerBuilder> {
	let stdout: string;
	try {
		({ stdout } = await run(cfg.ompBin, ["stats", "--json"], {
			cwd: cfg.defaultCwd, env: cfg.ompEnv, encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024, windowsHide: true,
		}));
	} catch {
		return card("error", "Could not collect statistics. Check that `omp stats --json` runs in the configured working directory.", { title });
	}
	try {
		return report(JSON.parse(stdout));
	} catch {
		return card("error", "omp returned an unreadable statistics report.", { title });
	}
}
