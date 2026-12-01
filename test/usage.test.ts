import { describe, expect, test } from "bun:test";
import { parseUsage, usageCards } from "../src/usage";

const OUTPUT = `\`\`\`
Usage (6s ago)

Anthropic
  Models with usage data
    anthropic/claude-opus-4-5
    anthropic/claude-sonnet-4-5
- lab@example.edu (Lab): 1 saved rate-limit reset — available — /usage reset to spend
  soonest expires in 99d (2027-03-09)
- Claude 5 Hour
  lab@example.edu (Lab): 20.00% used (80.0% left)  ← in use by this session
  [█████░░░░░░░░░░░░░░░░░░░] 20%
  resets in 1h

Openai Codex
  Models with usage data
    openai-codex/gpt-6-sol
- me@example.com · plan: team: 1 saved rate-limit reset — available — /usage reset to spend
- 7 days
  me@example.com · plan: team: 92.00% used (8.0% left)
  [██████████████████████░░] 92%
  resets in 3d
\`\`\``;

describe("/usage", () => {
	test("parses providers, model counts and limit entries", () => {
		const report = parseUsage(OUTPUT)!;
		expect(report.age).toBe("6s ago");
		expect(report.providers.map(p => [p.name, p.models, p.items.map(i => i.title)])).toEqual([
			["Anthropic", 2, ["lab@example.edu (Lab): 1 saved rate-limit reset — available — /usage reset to spend", "Claude 5 Hour"]],
			["Openai Codex", 1, ["me@example.com · plan: team: 1 saved rate-limit reset — available — /usage reset to spend", "7 days"]],
		]);
	});

	test("renders one card per provider, coloured by its fullest limit, with the provider icon", () => {
		const cards = usageCards(parseUsage(OUTPUT)!)!.map(c => c.toJSON());
		expect(cards.map(c => c.accent_color)).toEqual([0x57f287, 0xed4245]);
		const anthropic = JSON.stringify(cards[0]);
		expect(anthropic).toContain("**Claude 5 Hour** · resets in 1h");
		expect(anthropic).toContain("`█████░░░░░░░░░░░░░░░░░░░` **20%** used");
		expect(anthropic).toContain("-# lab@example.edu (Lab) · 80.0% left · in use");
		expect(anthropic).toContain("🔁 1 saved rate-limit reset");
		expect(anthropic).toContain("avatars/claude.webp");
		expect(anthropic).not.toContain("claude-opus-4-5");
		const codex = JSON.stringify(cards[1]);
		expect(codex).toContain("-# me@example.com · plan: team\\n");
		expect(codex).toContain("updated 6s ago");
	});

	test("other command output is not mistaken for a usage report", () => {
		expect(parseUsage("```\nsome other command\n```")).toBeNull();
		expect(parseUsage("Usage (1s ago)\n  stray indented line")).toBeNull();
	});
});
