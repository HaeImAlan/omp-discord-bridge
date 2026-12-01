import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
	type CategoryChannel,
	type Channel,
	ChannelType,
	type ChatInputCommandInteraction,
	Client,
	Events,
	GatewayIntentBits,
	type Guild,
	type Message,
	MessageFlags,
	type ModalSubmitInteraction,
	type TextChannel,
} from "discord.js";
import { ATTACH_MODAL_ID, attachModal, findAttachSession, readAttachPick } from "./attach-picker";
import {
	ARGS_OPTION,
	ATTACH_COMMAND,
	BRIDGE_COMMANDS,
	buildCommandDefs,
	fetchOmpCommands,
	type OmpCommand,
	SESSION_OPTION,
	STATS_COMMAND,
	BTW_COMMAND,
	BUDGET_OPTION,
	GOAL_COMMAND,
	OBJECTIVE_OPTION,
	QUESTION_OPTION,
	subcommandChoices,
} from "./commands";
import { card, cardMessage, type Tone } from "./cards";
import { channelName } from "./channel-name";
import { expandHome, loadConfig } from "./config";
import { ChannelSession, type ExitHandler, type UserInput } from "./session";
import { listSessions, sessionChoices, sessionLease } from "./sessions";
import type { IrcRouter } from "./irc";
import { RELOAD_ENV, RELOAD_EXIT_CODE, watchSources } from "./reload";
import { statsCard } from "./stats";
import { type ChannelRecord, ChannelStore } from "./store";

const cfg = loadConfig();
const store = await ChannelStore.load(join(cfg.stateDir, "channels.json"));
const sessions = new Map<string, ChannelSession>();
const opening = new Map<string, Promise<ChannelSession>>();
/** Set once the bot is ready and the category is verified. */
let category: CategoryChannel | null = null;
let lobby: TextChannel | null = null;
let shuttingDown = false;
/** omp's slash commands as last registered, for argument autocomplete. */
let ompCommands = new Map<string, OmpCommand>();

/** Messages here start new sessions; every other text channel in the category is a session. */
const LOBBY_NAME = "new-session";
/** Optional first line of a lobby message selecting the working directory. */
const CWD_LINE = /^cwd:\s*(.+?)\s*$/i;
const NO_MENTIONS = { parse: [] } as const;

const client = new Client({
	intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
});

function sessionChannel(channel: Channel): TextChannel | null {
	return channel.type === ChannelType.GuildText && channel.parentId === cfg.categoryId && channel.id !== lobby?.id
		? channel
		: null;
}

async function assertDirectory(path: string): Promise<void> {
	const isDir = await stat(path).then(
		s => s.isDirectory(),
		() => false,
	);
	if (!isDir) throw new Error(`Not a directory: ${path}`);
}

async function ensureLobby(cat: CategoryChannel): Promise<TextChannel> {
	const existing = cat.children.cache.find(
		(c): c is TextChannel => c.type === ChannelType.GuildText && c.name === LOBBY_NAME,
	);
	if (existing) return existing;
	return cat.children.create({
		name: LOBBY_NAME,
		type: ChannelType.GuildText,
		topic: "Post a task here to start an omp session. Optional first line: cwd: <path>",
		reason: "omp bridge lobby",
	});
}

/** Creates a session channel under the category; refuses one whose permissions didn't sync. */
async function createSessionChannel(cat: CategoryChannel, title: string, topic: string, number: number): Promise<TextChannel> {
	const channel = await cat.children.create({
		name: channelName(title, number),
		type: ChannelType.GuildText,
		topic: topic.slice(0, 1024),
		reason: "new omp session",
	});
	if (!channel.permissionsLocked) {
		await channel.delete("permissions did not sync with the category").catch(() => {});
		throw new Error("The new channel didn't inherit the category's permissions, so it was removed.");
	}
	return channel;
}

const onExit: ExitHandler = async (session, reason, code) => {
	const id = session.channel.id;
	if (sessions.get(id) === session) sessions.delete(id);
	console.log(`[${id}] omp exited (code ${code}, ${reason ?? "crash"})`);
	if (reason === "close") {
		await store.delete(id);
		await session.channel.delete("omp session closed").catch(err => console.error(`[${id}] channel delete failed:`, err));
	} else if (reason === "deleted") {
		await store.delete(id);
	}
};

/** Session channels with their numbers, in number order. */
function numberedChannels(): { channel: TextChannel; number: number }[] {
	return store
		.entries()
		.flatMap(([id, record]) => {
			const channel = category?.children.cache.get(id);
			return channel?.type === ChannelType.GuildText && record.number ? [{ channel, number: record.number }] : [];
		})
		.sort((a, b) => a.number - b.number);
}

/** Carries `irc` tool messages between sessions; a stopped target session is started to receive one. */
const irc: IrcRouter = {
	roster(from) {
		const lines = numberedChannels().map(({ channel, number }) => {
			const state = sessions.get(channel.id)?.running ? "running" : "stopped (starts when messaged)";
			return `#${number} ${channel.name.replace(/^\d+-/, "")}${number === from ? " (this session)" : ""} · ${state} · cwd ${store.get(channel.id)?.cwd}`;
		});
		return lines.length ? lines.join("\n") : "No sessions.";
	},
	async send(from, to, message) {
		const targets = numberedChannels().filter(t => t.number !== from.number && (to === "all" || t.number === to));
		if (!targets.length) throw new Error(to === "all" ? "There are no other sessions." : `No session #${to}. Call irc without \`to\` to list sessions.`);
		const results = await Promise.all(
			targets.map(async ({ channel, number }) => {
				try {
					await (await openSession(channel)).receiveIrc(from, message);
					return `Delivered to #${number} (${channel.name.replace(/^\d+-/, "")}).`;
				} catch (err) {
					return `#${number}: not delivered (${err instanceof Error ? err.message : String(err)})`;
				}
			}),
		);
		return results.join("\n");
	},
};

/** The channel's live session, starting (or resuming) one if needed. One spawn per channel at a time. */
async function sessionFor(channel: TextChannel, record: ChannelRecord): Promise<ChannelSession> {
	const live = sessions.get(channel.id);
	if (live?.running) return live;
	if (live) await live.close("idle"); // still exiting: let it release the session file first
	let pending = opening.get(channel.id);
	if (!pending) {
		pending = (async () => {
			// An attached session file may have been reopened in a terminal since this channel last ran it.
			if (record.attached && (await sessionLease(cfg, record.attached.id)) !== "free") {
				throw new Error("This session is open in another omp (probably a terminal). Exit it there, then send a message again.");
			}
			// Channels from before session numbers get one the first time they start.
			const numbered = record.number ? record : { ...record, number: store.allocateNumber() };
			const session = await ChannelSession.open(channel, numbered, cfg, onExit, irc);
			sessions.set(channel.id, session);
			await store.set(channel.id, numbered);
			return session;
		})().finally(() => opening.delete(channel.id));
		opening.set(channel.id, pending);
	}
	return pending;
}

function messageInput(msg: Message, text: string): UserInput {
	return {
		text,
		userId: msg.author.id,
		attachments: [...msg.attachments.values()],
		answersPrompt: true,
		ack: emoji => msg.react(emoji),
	};
}

async function replyError(msg: Message, err: unknown): Promise<void> {
	const message = err instanceof Error ? err.message : String(err);
	console.error(`[${msg.channelId}]`, err);
	await msg.reply({ content: `❌ ${message.slice(0, 1900)}`, allowedMentions: NO_MENTIONS }).catch(() => {});
}

async function startFromLobby(cat: CategoryChannel, msg: Message): Promise<void> {
	let text = msg.content.trim();
	let cwd = cfg.defaultCwd;
	const [first = "", ...rest] = text.split("\n");
	const match = CWD_LINE.exec(first);
	if (match?.[1]) {
		cwd = resolve(expandHome(match[1]));
		text = rest.join("\n").trim();
	}
	await assertDirectory(cwd);
	if (!text && msg.attachments.size === 0) throw new Error("Write what omp should do (optional first line: `cwd: <path>`).");
	const number = store.allocateNumber();
	const channel = await createSessionChannel(cat, text, `omp session · cwd: ${cwd}`, number);
	await msg.reply({ content: `→ ${channel}`, allowedMentions: NO_MENTIONS });
	const session = await sessionFor(channel, { cwd, number });
	await session.handleInput(messageInput(msg, text));
}

/** Routes input to the channel's session. Returns a notice for the user when no session handled it. */
async function handleSessionInput(channel: TextChannel, input: UserInput): Promise<string | null> {
	const live = sessions.get(channel.id);
	if (!live?.running && !opening.has(channel.id)) {
		if (input.text === "!close") {
			await store.delete(channel.id);
			await channel.delete("omp session closed");
			return null;
		}
		if (input.text === "!stop" || input.text === "!status") {
			return "No omp process is running. Send a message to start one.";
		}
	}
	const session = await openSession(channel);
	await session.handleInput(input);
	return null;
}

/** The channel's session, started from its saved record (or the default cwd) when not running. */
async function openSession(channel: TextChannel): Promise<ChannelSession> {
	const record = store.get(channel.id) ?? { cwd: cfg.defaultCwd };
	await assertDirectory(record.cwd);
	return sessionFor(channel, record);
}

/** `/attach`: continue a saved omp session (one no running omp owns) in a new channel. */
async function handleAttach(interaction: ChatInputCommandInteraction | ModalSubmitInteraction): Promise<void> {
	const reply = (tone: Tone, text: string) => {
		const msg = cardMessage(card(tone, text));
		return interaction.deferred
			? interaction.editReply(msg).catch(() => {})
			: interaction.reply({ ...msg, flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2 }).catch(() => {});
	};
	try {
		const cat = category;
		if (!cat) {
			await reply("warn", "The session category isn't ready yet.");
			return;
		}
		const pick = interaction.isModalSubmit()
			? readAttachPick(interaction.fields)
			: { query: interaction.options.getString(SESSION_OPTION)?.trim() ?? "", exact: false };
		if (!pick.query) {
			if (interaction.isModalSubmit()) {
				await reply("warn", "Choose a session or enter a title or session ID.");
				return;
			}
			// Discord requires a modal as the initial response. On a slow disk, still offer the search field in time.
			const entries = await Promise.race([listSessions(), Bun.sleep(1500).then(() => null)]);
			if (entries?.length === 0) await reply("info", "No saved omp sessions found.");
			else await interaction.showModal(attachModal(entries ?? []));
			return;
		}
		await interaction.deferReply();
		const entry = findAttachSession(await listSessions(true), pick);
		if (!entry) {
			await reply("warn", `No saved omp session matches \`${pick.query}\`.`);
			return;
		}
		const existing = store.channelFor(entry.path);
		if (existing && cat.guild.channels.cache.has(existing)) {
			await reply("info", `**${entry.title}** is already attached in <#${existing}>.`);
			return;
		}
		const lease = await sessionLease(cfg, entry.id);
		if (lease !== "free") {
			await reply(
				"warn",
				lease === "held"
					? `🔒 **${entry.title}** is open in a running omp (probably a terminal). Exit it there, then attach again.`
					: `Couldn't check whether **${entry.title}** is in use, so it wasn't attached.`,
			);
			return;
		}
		await assertDirectory(entry.cwd);
		const number = store.allocateNumber();
		const channel = await createSessionChannel(cat, entry.title, `omp session · attached · cwd: ${entry.cwd}`, number);
		const record: ChannelRecord = { cwd: entry.cwd, attached: { path: entry.path, id: entry.id }, number };
		// Saved first, so a failed start can be retried by messaging the channel.
		await store.set(channel.id, record);
		await reply("ok", `→ ${channel} (attached **${entry.title}**)`);
		const session = await sessionFor(channel, record);
		await session.postHistory().catch(err => console.warn(`[${channel.id}] history failed:`, err));
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		console.error("[attach]", err);
		await reply("error", `❌ ${message.slice(0, 1900)}`);
	}
}

/** A Discord slash command: bridge commands become `!name`, omp commands `/name args`. */
async function handleSlashCommand(interaction: ChatInputCommandInteraction): Promise<void> {
	if (interaction.commandName === STATS_COMMAND) {
		// Host-wide data, not a channel session. Keep it private even in the lobby or a public channel.
		await interaction.deferReply({ flags: MessageFlags.Ephemeral });
		await interaction.editReply(cardMessage(await statsCard(cfg)));
		return;
	}
	const channel = interaction.channel ? sessionChannel(interaction.channel) : null;
	if (!channel) {
		await interaction.reply({
			...cardMessage(card("info", `Use omp commands inside a session channel. Start one in ${lobby ?? `#${LOBBY_NAME}`}.`)),
			flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2,
		});
		return;
	}
	const name = interaction.commandName;
	const args = interaction.options.getString(ARGS_OPTION)?.trim() ?? "";
	// `/model` without arguments opens a picker; a modal must open within 3 s, so only a running omp can do it directly.
	const picker = name === "model" && !args;
	const live = sessions.get(channel.id);
	if (picker && live?.running) {
		await live.showModelPicker(interaction).catch(async err => {
			console.error(`[${channel.id}] model picker failed:`, err);
			await interaction
				.reply(cardMessage(card("error", `❌ ${err instanceof Error ? err.message : String(err)}`.slice(0, 1900))))
				.catch(() => {});
		});
		return;
	}
	if (name === BTW_COMMAND || name === GOAL_COMMAND) {
		await interaction.deferReply();
		try {
			const session = await openSession(channel);
			if (name === BTW_COMMAND) await session.askBtw(interaction, interaction.options.getString(QUESTION_OPTION, true));
			else {
				const objective = interaction.options.getString(OBJECTIVE_OPTION)?.trim() || undefined;
				await session.runGoal(interaction, objective, interaction.options.getInteger(BUDGET_OPTION) ?? undefined);
			}
		} catch (err) {
			console.error(`[${channel.id}] /${name} failed:`, err);
			const message = err instanceof Error ? err.message : String(err);
			await interaction.editReply(cardMessage(card("error", `❌ ${message.slice(0, 1900)}`))).catch(() => {});
		}
		return;
	}
	const isBridge = Object.hasOwn(BRIDGE_COMMANDS, name);
	const text = isBridge ? `!${name}` : `/${name}${args ? ` ${args}` : ""}`;
	await interaction.deferReply();
	try {
		if (picker) {
			const session = await openSession(channel);
			await interaction.editReply(cardMessage(session.modelPickerCard()));
			return;
		}
		const notice = await handleSessionInput(channel, {
			text,
			userId: interaction.user.id,
			attachments: [],
			answersPrompt: false,
			ack: async () => {},
		});
		// After /close the channel is gone, so this edit can fail; nothing to show then.
		const ack = notice ? card("warn", notice) : card("info", `▸ \`/${name}${args ? ` ${args}` : ""}\``);
		await interaction.editReply(cardMessage(ack)).catch(() => {});
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		console.error(`[${channel.id}]`, err);
		await interaction.editReply(cardMessage(card("error", `❌ ${message.slice(0, 1900)}`))).catch(() => {});
	}
}

/** Registers the bridge commands plus omp's commands (as seen from OMP_DEFAULT_CWD) in the guild. */
async function registerSlashCommands(guild: Guild): Promise<void> {
	try {
		const list = await fetchOmpCommands(cfg, cfg.defaultCwd);
		const { defs, skipped } = buildCommandDefs(list);
		await guild.commands.set(defs);
		ompCommands = new Map(list.map(c => [c.name, c]));
		console.log(`Registered ${defs.length} slash commands${skipped.length ? ` (skipped: ${skipped.join(", ")})` : ""}`);
	} catch (err) {
		console.error("Slash command registration failed (bot invited without the applications.commands scope?):", err);
	}
}

client.on(Events.MessageCreate, async msg => {
	const cat = category;
	if (shuttingDown || !cat || msg.author.bot || !cfg.allowedUsers.has(msg.author.id)) return;
	try {
		if (msg.channelId === lobby?.id) {
			await startFromLobby(cat, msg);
			return;
		}
		const channel = sessionChannel(msg.channel);
		if (channel) {
			const notice = await handleSessionInput(channel, messageInput(msg, msg.content.trim()));
			if (notice) await msg.reply({ content: notice, allowedMentions: NO_MENTIONS });
		}
	} catch (err) {
		await replyError(msg, err);
	}
});

client.on(Events.ChannelDelete, async channel => {
	if (channel.id === lobby?.id && category && !shuttingDown) {
		lobby = await ensureLobby(category).catch(err => {
			console.error("Couldn't recreate the lobby channel:", err);
			return null;
		});
		return;
	}
	const session = sessions.get(channel.id);
	if (session) await session.close("deleted");
	else await store.delete(channel.id);
});

client.on(Events.InteractionCreate, async interaction => {
	if (interaction.isAutocomplete()) {
		const focused = interaction.options.getFocused();
		let choices: { name: string; value: string }[] = [];
		if (interaction.commandName !== ATTACH_COMMAND) choices = subcommandChoices(ompCommands.get(interaction.commandName), focused);
		// Session titles are private: only allowlisted users get suggestions.
		else if (cfg.allowedUsers.has(interaction.user.id)) choices = sessionChoices(await listSessions(), focused);
		await interaction.respond(choices).catch(() => {});
		return;
	}
	if (interaction.isChatInputCommand() || (interaction.isModalSubmit() && interaction.customId === ATTACH_MODAL_ID)) {
		if (!cfg.allowedUsers.has(interaction.user.id)) {
			await interaction.reply({
				...cardMessage(card("error", "You're not allowed to use this.")),
				flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2,
			});
			return;
		}
		if (interaction.isModalSubmit() || interaction.commandName === ATTACH_COMMAND) await handleAttach(interaction);
		else await handleSlashCommand(interaction);
		return;
	}
	if (!interaction.isButton() && !interaction.isStringSelectMenu() && !interaction.isModalSubmit()) return;
	const [ns, channelId, requestId, choice] = interaction.customId.split(":");
	if (ns !== "ui" || !channelId || !requestId || choice === undefined) return;
	try {
		if (!cfg.allowedUsers.has(interaction.user.id)) {
			await interaction.reply({ content: "You're not allowed to answer this.", flags: MessageFlags.Ephemeral });
			return;
		}
		const session = sessions.get(channelId);
		if (!session?.running) {
			// Components V2 messages (ask forms) can't be emptied; say so instead.
			if (interaction.isModalSubmit() || interaction.message.flags.has(MessageFlags.IsComponentsV2)) {
				await interaction.reply({
					...cardMessage(card("warn", "This omp session has ended; send a message to start it again.")),
					flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2,
				});
			} else {
				await interaction.update({ components: [] });
			}
			return;
		}
		if (interaction.isModalSubmit()) await session.handleModal(interaction, requestId, choice);
		else await session.handleComponent(interaction, requestId, choice);
	} catch (err) {
		console.error(`[${channelId}] interaction failed:`, err);
	}
});

client.once(Events.ClientReady, async c => {
	const channel = await c.channels.fetch(cfg.categoryId).catch(() => null);
	if (channel?.type !== ChannelType.GuildCategory) {
		console.error(`DISCORD_CATEGORY_ID ${cfg.categoryId} is not a category this bot can see.`);
		await shutdown(1);
		return;
	}
	try {
		lobby = await ensureLobby(channel);
	} catch (err) {
		console.error("Couldn't find or create the lobby channel (missing Manage Channels?):", err);
		await shutdown(1);
		return;
	}
	category = channel;
	// Channels from before session numbers: number them now so `irc` can address them before they next run,
	// and give every channel its number prefix, not only the ones whose session runs again.
	for (const [id, record] of store.entries()) {
		const number = record.number ?? store.allocateNumber();
		if (!record.number) await store.set(id, { ...record, number });
		const ch = channel.children.cache.get(id);
		if (ch?.type !== ChannelType.GuildText || ch.name.startsWith(`${number}-`)) continue;
		void ch.setName(`${number}-${ch.name.replace(/^(omp-|\d+-)/, "")}`.slice(0, 100), "omp session number").catch(err => {
			console.warn(`[${id}] numbering rename failed:`, err);
		});
	}
	console.log(`Logged in as ${c.user.tag}; lobby #${lobby.name} in category ${channel.name}`);
	void registerSlashCommands(channel.guild);
});

async function shutdown(code = 0): Promise<void> {
	if (shuttingDown) return;
	shuttingDown = true;
	await Promise.allSettled([...sessions.values()].map(s => s.close("shutdown")));
	await client.destroy();
	process.exit(code);
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

// Under `bun run dev`: a change to src/ or .env restarts the bot, but never mid-turn. Sessions resume on the next message.
if (process.env[RELOAD_ENV]) {
	let reloading = false;
	watchSources(file => {
		if (reloading || shuttingDown) return;
		reloading = true;
		console.log(`${file} changed; reloading once no omp session is working`);
		const timer = setInterval(() => {
			if (opening.size > 0 || [...sessions.values()].some(s => s.running && !s.idle)) return;
			clearInterval(timer);
			void shutdown(RELOAD_EXIT_CODE);
		}, 1000);
	});
}

await client.login(cfg.token);
