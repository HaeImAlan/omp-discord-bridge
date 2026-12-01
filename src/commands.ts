import { type RESTPostAPIChatInputApplicationCommandsJSONBody, SlashCommandBuilder } from "discord.js";
import type { Config } from "./config";
import { isRecord, str } from "./guards";
import { OmpRpc } from "./omp-rpc";

export interface OmpCommand {
	name: string;
	description: string;
	hint?: string;
	subcommands: { name: string; description: string }[];
}

/** Bridge commands, also typeable as `!stop` / `!close` / `!status`. They win over same-named omp commands. */
export const BRIDGE_COMMANDS: Record<string, string> = {
	stop: "Abort the current omp turn",
	close: "End this omp session and delete the channel",
	status: "Show model, context use, cwd and session file",
};

/** `/attach [session:<id>]`: choose or specify a saved session to continue in a new channel. */
export const ATTACH_COMMAND = "attach";
export const SESSION_OPTION = "session";
/** Guild-wide usage report; never starts omp's local dashboard server. */
export const STATS_COMMAND = "stats";
/** `/btw question:<text>`: a side question that never enters the conversation. */
export const BTW_COMMAND = "btw";
export const QUESTION_OPTION = "question";
/** `/goal [objective] [token_budget]`: start goal mode, or show the current goal. */
export const GOAL_COMMAND = "goal";
export const OBJECTIVE_OPTION = "objective";
export const BUDGET_OPTION = "token_budget";

/** Name of the single free-text option every omp command gets. */
export const ARGS_OPTION = "args";

const DISCORD_NAME = /^[-_\p{Ll}\p{N}]{1,32}$/u;
const MAX_GUILD_COMMANDS = 100;
const MAX_CHOICES = 25;

function truncate(s: string, max: number): string {
	return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** Asks a short-lived `omp --mode rpc` in `cwd` for its slash commands. */
export async function fetchOmpCommands(cfg: Config, cwd: string): Promise<OmpCommand[]> {
	const rpc = new OmpRpc({ bin: cfg.ompBin, args: ["--mode", "rpc", "--no-session", ...cfg.ompArgs], cwd, env: cfg.ompEnv });
	try {
		await rpc.start();
		const res = await rpc.request({ type: "get_available_commands" });
		if (!res.success) throw new Error(res.error ?? "get_available_commands failed");
		const raw = isRecord(res.data) && Array.isArray(res.data.commands) ? res.data.commands : [];
		const commands: OmpCommand[] = [];
		for (const c of raw) {
			const name = isRecord(c) ? str(c.name) : undefined;
			if (!isRecord(c) || !name) continue;
			const subcommands = Array.isArray(c.subcommands)
				? c.subcommands.flatMap(s => {
						const subName = isRecord(s) ? str(s.name) : undefined;
						return isRecord(s) && subName ? [{ name: subName, description: str(s.description) ?? "" }] : [];
					})
				: [];
			const hint = isRecord(c.input) ? str(c.input.hint) : undefined;
			commands.push({ name, description: str(c.description) ?? "", hint, subcommands });
		}
		return commands;
	} finally {
		rpc.close();
		const killer = setTimeout(() => rpc.kill(), 5000);
		await rpc.exited;
		clearTimeout(killer);
	}
}

/** Discord definitions: the bridge commands plus every omp command Discord can represent. */
export function buildCommandDefs(omp: OmpCommand[]): {
	defs: RESTPostAPIChatInputApplicationCommandsJSONBody[];
	skipped: string[];
} {
	const defs: RESTPostAPIChatInputApplicationCommandsJSONBody[] = Object.entries(BRIDGE_COMMANDS).map(([name, description]) =>
		new SlashCommandBuilder().setName(name).setDescription(description).toJSON(),
	);
	defs.push(
		new SlashCommandBuilder()
			.setName(ATTACH_COMMAND)
			.setDescription("Continue an existing omp session (not open in a terminal) in a new channel")
			.addStringOption(opt =>
				opt.setName(SESSION_OPTION).setDescription("Search by title or folder, or omit to open the picker").setRequired(false).setAutocomplete(true),
			)
			.toJSON(),
		new SlashCommandBuilder().setName(STATS_COMMAND).setDescription("Show private omp usage statistics across sessions").toJSON(),
		new SlashCommandBuilder()
			.setName(BTW_COMMAND)
			.setDescription("Ask a side question about this session without adding it to the conversation")
			.addStringOption(opt => opt.setName(QUESTION_OPTION).setDescription("Your question").setRequired(true))
			.toJSON(),
		new SlashCommandBuilder()
			.setName(GOAL_COMMAND)
			.setDescription("Give omp a goal to keep working on, or show the current one")
			.addStringOption(opt => opt.setName(OBJECTIVE_OPTION).setDescription("What to achieve; omit to show the current goal").setRequired(false))
			.addIntegerOption(opt => opt.setName(BUDGET_OPTION).setDescription("Token budget for the goal").setRequired(false).setMinValue(1))
			.toJSON(),
	);
	const taken = new Set([...Object.keys(BRIDGE_COMMANDS), ATTACH_COMMAND, STATS_COMMAND, BTW_COMMAND, GOAL_COMMAND]);
	const skipped: string[] = [];
	for (const cmd of omp) {
		if (taken.has(cmd.name) || !DISCORD_NAME.test(cmd.name) || defs.length >= MAX_GUILD_COMMANDS) {
			skipped.push(cmd.name);
			continue;
		}
		taken.add(cmd.name);
		const builder = new SlashCommandBuilder()
			.setName(cmd.name)
			.setDescription(truncate(cmd.description || `omp /${cmd.name}`, 100))
			.addStringOption(opt =>
				opt
					.setName(ARGS_OPTION)
					.setDescription(truncate(cmd.hint ? `Arguments: ${cmd.hint}` : "Arguments", 100))
					.setRequired(false)
					.setAutocomplete(cmd.subcommands.length > 0),
			);
		defs.push(builder.toJSON());
	}
	return { defs, skipped };
}

/** Subcommand suggestions for the `args` option, filtered by what has been typed. */
export function subcommandChoices(cmd: OmpCommand | undefined, typed: string): { name: string; value: string }[] {
	if (!cmd) return [];
	const prefix = typed.trim().toLowerCase();
	return cmd.subcommands
		.filter(s => s.name.toLowerCase().startsWith(prefix))
		.slice(0, MAX_CHOICES)
		.map(s => ({ name: truncate(s.description ? `${s.name} — ${s.description}` : s.name, 100), value: s.name }));
}
