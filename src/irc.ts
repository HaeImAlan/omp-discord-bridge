/**
 * Messages between the bridge's sessions. omp's own `agent://` peer messaging doesn't reach RPC-mode
 * processes, so each session gets an `irc` host tool and the bridge carries the message across.
 */

/** A session as seen by the others: its number, Discord name and model. */
export interface IrcPeer {
	number: number;
	name: string;
	avatarURL?: string;
}

export interface IrcRouter {
	/** The sessions `from` can message, one per line. */
	roster(from: number): string;
	/** Delivers to one session or all others, starting them if needed; returns a line per target. */
	send(from: IrcPeer, to: number | "all", message: string): Promise<string>;
}

export const IRC_TOOL_NAME = "irc";

/** The `irc` tool as one session sees it; the description names the session's own number, which the agent can't otherwise know. */
export const ircTool = (self: number) => ({
	name: IRC_TOOL_NAME,
	label: "IRC",
	description:
		`Message another omp session running in this Discord bridge. Each Discord channel is one session, numbered (#1, #2, …). You are session #${self}; ` +
		"recipients already see which session a message came from, so don't introduce yourself with a number. " +
		"Omit `to` to list the sessions. A message reaches the other session's agent as new input and is shown in its Discord channel. " +
		"Replies arrive in this session the same way.",
	loadMode: "essential",
	parameters: {
		type: "object",
		properties: {
			to: {
				type: ["integer", "string"],
				description: 'Session number to message, or "all" for every other session. Omit to list sessions.',
			},
			message: { type: "string", description: "The message. Required with `to`." },
		},
		additionalProperties: false,
	},
});

/** How a delivered message reads to the receiving agent. */
export function ircPrompt(from: IrcPeer, message: string): string {
	return `[IRC from session #${from.number} (${from.name}). Use the irc tool with to: ${from.number} if you need to reply.]\n\n${message}`;
}

/** `to` as the agent sent it: a positive session number or "all". */
export function ircTarget(value: unknown): number | "all" | undefined {
	if (value === "all") return "all";
	const n = typeof value === "string" ? Number(value.replace(/^#/, "")) : value;
	return typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : undefined;
}
