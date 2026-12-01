import { expect, test } from "bun:test";
import { goalCard, parseGoal } from "../src/goal";

const buttons = (status: string) => {
	const json = JSON.stringify(goalCard(parseGoal({ objective: "Ship it", status, tokenBudget: 20000, tokensUsed: 1524 }), a => `ui:c:goal:${a}`).toJSON());
	return ["pause", "resume", "drop"].filter(a => json.includes(`ui:c:goal:${a}`));
};

test("goal cards offer only the actions that apply to the goal's status", () => {
	expect(buttons("active")).toEqual(["pause", "drop"]);
	expect(buttons("paused")).toEqual(["resume", "drop"]);
	expect(buttons("complete")).toEqual([]);
});

test("a goal card shows progress against the budget; no goal explains how to start one", () => {
	const json = JSON.stringify(goalCard(parseGoal({ objective: "Ship it", status: "active", tokenBudget: 20000, tokensUsed: 1524 }), a => a).toJSON());
	expect(json).toContain("1.5K / 20K tokens");
	expect(JSON.stringify(goalCard(parseGoal(null), a => a).toJSON())).toContain("/goal objective:");
});
