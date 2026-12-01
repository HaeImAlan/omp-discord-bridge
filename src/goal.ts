import { ActionRowBuilder, ButtonBuilder, ButtonStyle, type ContainerBuilder } from "discord.js";
import { card, type Tone } from "./cards";
import { isRecord, str } from "./guards";
import { clip } from "./render";

/** omp's goal-mode goal (`goal` command / `goal_updated` event). */
export interface Goal {
	objective: string;
	status: string;
	tokenBudget?: number;
	tokensUsed?: number;
	timeUsedSeconds?: number;
}

export function parseGoal(value: unknown): Goal | null {
	if (!isRecord(value)) return null;
	const objective = str(value.objective);
	const status = str(value.status);
	if (!objective || !status) return null;
	const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
	return {
		objective,
		status,
		tokenBudget: num(value.tokenBudget),
		tokensUsed: num(value.tokensUsed),
		timeUsedSeconds: num(value.timeUsedSeconds),
	};
}

const STATUS: Record<string, [Tone, string]> = {
	active: ["info", "🎯 Working on it"],
	paused: ["warn", "⏸️ Paused"],
	complete: ["ok", "✅ Complete"],
};

/** The goal as a card; while it's active or paused, with the buttons that change it. */
export function goalCard(goal: Goal | null, customId: (action: string) => string): ContainerBuilder {
	if (!goal) {
		return card("info", "No goal set. Start one with `/goal objective:<what to achieve>`.", { title: "Goal" });
	}
	const [tone, label] = STATUS[goal.status] ?? ["warn", goal.status.replace(/_/g, " ")];
	const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
	const tokens =
		goal.tokensUsed === undefined
			? undefined
			: `${compact.format(goal.tokensUsed)}${goal.tokenBudget ? ` / ${compact.format(goal.tokenBudget)}` : ""} tokens`;
	const minutes = goal.timeUsedSeconds === undefined ? undefined : `${Math.round(goal.timeUsedSeconds / 60)} min`;
	const container = card(tone, `${clip(goal.objective, 3000)}\n\n**${label}**`, {
		title: "Goal",
		footer: [tokens, minutes].filter(Boolean).join(" · ") || undefined,
	});
	const buttons: ButtonBuilder[] = [];
	if (goal.status === "active") buttons.push(new ButtonBuilder().setCustomId(customId("pause")).setLabel("Pause").setStyle(ButtonStyle.Secondary));
	if (goal.status === "paused") buttons.push(new ButtonBuilder().setCustomId(customId("resume")).setLabel("Resume").setStyle(ButtonStyle.Primary));
	if (goal.status === "active" || goal.status === "paused") {
		buttons.push(new ButtonBuilder().setCustomId(customId("drop")).setLabel("Drop").setStyle(ButtonStyle.Danger));
	}
	if (buttons.length) container.addActionRowComponents(new ActionRowBuilder<ButtonBuilder>().addComponents(buttons));
	return container;
}
