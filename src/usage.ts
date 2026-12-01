import type { ContainerBuilder } from "discord.js";
import { modelAvatar } from "./avatar";
import { CARD_TEXT_LIMIT, card, type Tone } from "./cards";

/**
 * omp's `/usage` report, read from its text output (RPC has no structured form of it):
 *
 *     Usage (6s ago)
 *
 *     Anthropic
 *       Models with usage data
 *         anthropic/claude-opus-4-5
 *     - Claude 5 Hour
 *       me@example.com: 20.00% used (80.0% left)  ← in use by this session
 *       [█████░░░░░░░░░░░░░░░░░░░] 20%
 *       resets in 1h
 */
export interface UsageReport {
	age: string;
	providers: UsageProvider[];
}

export interface UsageProvider {
	name: string;
	models: number;
	items: UsageItem[];
}

/** One `- ` entry: a rate limit, or an account note such as saved resets. */
export interface UsageItem {
	title: string;
	details: string[];
}

const ACCOUNT_USAGE = /^(.*?):\s*([\d.]+)% used \(([\d.]+)% left\)\s*(← in use by this session)?$/;
const BAR = /^\[([^\]]+)\]\s*([\d.]+%)$/;
const RESETS = /^resets in /;
/** `<email>[ (org)][ · plan: <plan>]: <note>`, e.g. saved rate-limit resets. */
const ACCOUNT_NOTE = /^(.*@.*?(?: · plan: [^:]+)?): (.+)$/;

/** The report, or null when the text isn't a `/usage` report this parser knows. */
export function parseUsage(output: string): UsageReport | null {
	const lines = output
		.trim()
		.replace(/^```\w*\n/, "")
		.replace(/\n```$/, "")
		.split("\n");
	const age = /^Usage \((.+)\)$/.exec(lines[0]?.trim() ?? "")?.[1];
	if (!age) return null;
	const providers: UsageProvider[] = [];
	let provider: UsageProvider | undefined;
	let item: UsageItem | undefined;
	let inModels = false;
	for (const line of lines.slice(1)) {
		if (!line.trim()) continue;
		if (!line.startsWith(" ") && !line.startsWith("- ")) {
			provider = { name: line.trim(), models: 0, items: [] };
			providers.push(provider);
			item = undefined;
			inModels = false;
		} else if (!provider) {
			return null;
		} else if (line.startsWith("- ")) {
			item = { title: line.slice(2).trim(), details: [] };
			provider.items.push(item);
			inModels = false;
		} else if (line.trim() === "Models with usage data" && !item) {
			inModels = true;
		} else if (inModels) {
			provider.models++;
		} else if (item) {
			item.details.push(line.trim());
		} else {
			return null;
		}
	}
	return providers.length ? { age, providers } : null;
}

function renderItem(item: UsageItem): { text: string; percent: number } {
	let percent = 0;
	const note = ACCOUNT_NOTE.exec(item.title);
	const resets = item.details.find(d => RESETS.test(d));
	const lines = [note ? `🔁 ${note[2]}` : `**${item.title}**${resets ? ` · ${resets}` : ""}`];
	if (note) lines.push(`-# ${note[1]}`);
	for (const detail of item.details) {
		if (detail === resets) continue;
		const usage = ACCOUNT_USAGE.exec(detail);
		const bar = BAR.exec(detail);
		if (usage) {
			percent = Math.max(percent, Number(usage[2]));
			lines.push(`-# ${usage[1]} · ${usage[3]}% left${usage[4] ? " · in use" : ""}`);
		} else if (bar) {
			lines.push(`\`${bar[1]}\` **${bar[2]}** used`);
		} else {
			lines.push(`-# ${detail}`);
		}
	}
	return { text: lines.join("\n"), percent };
}

/**
 * One card per provider, coloured by its fullest limit, with the provider's icon.
 * Null when the cards would exceed Discord's text limit; callers then post the raw output.
 */
export function usageCards(report: UsageReport): ContainerBuilder[] | null {
	const cards = report.providers.map((p, i) => {
		const items = p.items.map(renderItem);
		const footer = [
			p.models ? `${p.models} models with usage data` : "",
			i === report.providers.length - 1 ? `updated ${report.age}` : "",
		]
			.filter(Boolean)
			.join(" · ");
		const body = items.map(it => it.text).join("\n\n") || "-# No usage limits reported.";
		const percent = Math.max(0, ...items.map(it => it.percent));
		const tone: Tone = percent >= 90 ? "error" : percent >= 70 ? "warn" : "ok";
		return { title: p.name, body, footer, tone };
	});
	const total = cards.reduce((n, c) => n + c.title.length + c.body.length + c.footer.length + 10, 0);
	if (total > CARD_TEXT_LIMIT) return null;
	return cards.map(c =>
		card(c.tone, c.body, { title: c.title, thumbnail: modelAvatar(undefined, c.title), footer: c.footer || undefined }),
	);
}
