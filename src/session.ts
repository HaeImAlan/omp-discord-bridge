import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
	ActionRowBuilder,
	ButtonBuilder,
	ButtonStyle,
	type ContainerBuilder,
	DiscordAPIError,
	RESTJSONErrorCodes,
	type ButtonInteraction,
	type ChatInputCommandInteraction,
	type Attachment,
	type Message,
	MessageFlags,
	type ModalSubmitInteraction,
	type MessageActionRowComponentBuilder,
	StringSelectMenuBuilder,
	type StringSelectMenuInteraction,
	type TextChannel,
	type Webhook,
} from "discord.js";
import type { Config } from "./config";
import type { ChannelRecord } from "./store";
import { isRecord, type Rec, str } from "./guards";
import { goalCard, parseGoal } from "./goal";
import { ompOverlay } from "./omp-overlay";
import { IRC_TOOL_NAME, type IrcPeer, type IrcRouter, ircPrompt, ircTarget, ircTool } from "./irc";
import { OmpRpc, type Frame, type RpcResponse } from "./omp-rpc";
import { modelAvatar } from "./avatar";
import { card, cardMessage, type CardMessage } from "./cards";
import { channelName } from "./channel-name";
import { commandResultCards } from "./command-result";
import { textDialogModal, type TextDialog } from "./dialog";
import { formData, parseForm } from "./form";
import { applyModal, type FormState, formCard, formModal, newFormState } from "./form-ui";
import { modelButton, modelModal, type PickerRow, pickerRows, readPick } from "./model-picker";
import { outputParts, type ImageUpload } from "./output-media";
import { type FileLink, fileLinks, workspaceFile } from "./workspace-images";
import { chunkMessage, codeBlock, discordTables, recentHistory, toolErrorLine, toolStartLine, waitResultLine } from "./render";
import { type PostAs, SubagentThreads } from "./subagents";
import { parseUsage, usageCards } from "./usage";

/** Why a session's omp process stopped. `null` while running means a crash. */
export type ExitReason = "close" | "deleted" | "idle" | "shutdown" | "startup";

export type ExitHandler = (session: ChannelSession, reason: ExitReason | null, code: number) => void | Promise<void>;

/** Name of the webhook each session channel owns; it lives and dies with the channel. */
const WEBHOOK_NAME = "omp";
/** Request id of the model picker's button and modal; omp's own UI request ids are hex. */
const MODEL_PICKER = "model";
/** Request ids of bridge-owned buttons and modals. */
const BTW = "btw";
const GOAL = "goal";
const RESUME = "resume";
/** A retry wait this long is a usage-limit reset wait, not ordinary backoff. */
const RESET_WAIT_MS = 60_000;
const BTW_DONE: Record<string, true> = { complete: true, cancelled: true, error: true, interrupted: true };

/** Only session events are filtered. Built-in command_output and extension UI requests bypass this list. */
const EVENTS = [
	"agent_start",
	"message_end",
	"tool_execution_start",
	"tool_execution_end",
	"auto_compaction_start",
	"auto_retry_start",
	"auto_retry_end",
	"notice",
	"model_changed",
	"goal_updated",
];

/** Visible turns (your prompts + omp replies) shown when attaching to an existing session. */
const HISTORY_ITEMS = 6;
const TOOL_FLUSH_MS = 1500;
const TOOL_LINES_PER_POST = 15;
const TYPING_MS = 8000;
const KILL_AFTER_MS = 10_000;
const MAX_BUTTONS = 20;
const MAX_MENU_OPTIONS = 25;

interface ImageContent {
	type: "image";
	data: string;
	mimeType: string;
}

type Dialog = TextDialog | { method: "confirm"; title: string } | { method: "select"; title: string; options: string[] };
type PendingDialog = Dialog & { prompt?: Message; form?: never };
type PendingUi = PendingDialog | { method: "form"; form: FormState; prompt?: Message };

/** Something the user sent: a channel message or a Discord slash command. */
export interface UserInput {
	text: string;
	/** Discord ID of the sender. */
	userId: string;
	attachments: Attachment[];
	/** Plain messages can answer a pending omp text prompt; slash commands never do. */
	answersPrompt: boolean;
	/** Acknowledges with an emoji (a reaction on messages). */
	ack(emoji: string): Promise<unknown>;
}

const NO_MENTIONS = { parse: [] } as const;

function truncate(s: string, max: number): string {
	return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** One Discord text channel driving one `omp --mode rpc-ui` process (rpc-ui gives the model the `ask` tool). */
export class ChannelSession {
	private out: Promise<unknown> = Promise.resolve();
	private toolLines: string[] = [];
	private toolTimer?: Timer;
	private typingTimer?: Timer;
	private idleTimer?: Timer;
	private busy = false;
	/** Prompts sent and not yet answered by omp. */
	private prompting = 0;
	private readonly ui = new Map<string, PendingUi>();
	private awaitingText: string | null = null;
	/** Who sent the latest input here: omp's questions ping them. */
	private lastUser: string | null = null;
	/** The rows the open model modal was built from; its select values index them. */
	private pickerRows: PickerRow[] = [];
	private exitReason: ExitReason | null = null;
	private exited = false;
	private readonly ended = Promise.withResolvers<void>();
	/** Posts go through the channel's webhook; null falls back to the bot account. */
	private webhook: Webhook | null = null;
	private model: string | undefined;
	private avatarURL: string | undefined;
	/** Context use as of the last state refresh (each settled turn), e.g. `12k/1M`, shown in the webhook name. */
	private contextLabel: string | undefined;
	private bound = false;
	private pendingName: string | undefined;
	private renaming = false;
	/** RPC mode disables omp's automatic titles, so an unnamed session gets one `/rename` after its first agent turn. */
	private agentRan = false;
	private titleRequested = false;
	/** Hides the "Session renamed to …" output of that bridge-issued `/rename`. */
	private autoNaming = false;
	/** omp is waiting out a usage limit before retrying the turn. */
	private waitingForReset = false;
	/** `/btw` answers being waited for, and ones that finished before their waiter was registered. */
	private readonly btwWaiters = new Map<string, (record: Rec | null) => void>();
	private readonly btwFinished = new Map<string, Rec>();
	/** Last goal status seen, so `goal_updated` posts only real transitions. */
	private goalStatus: string | undefined;
	/** A `/goal` command or goal button is answering itself; its own goal_updated events stay silent. */
	private goalCommandRunning = false;

	private constructor(
		readonly channel: TextChannel,
		readonly cwd: string,
		private readonly rpc: OmpRpc,
		private readonly cfg: Config,
		/** Session number: channel-name prefix and `irc` address. */
		readonly number: number,
		private readonly irc: IrcRouter,
	) {
		this.subagents = new SubagentThreads({
			channel,
			enqueue: task => this.enqueue(task),
			sendText: (content, as) => this.send({ content, allowedMentions: NO_MENTIONS }, as),
			sendCard: (container, as) => this.send(cardMessage(container), as),
			editCard: (message, container) =>
				this.webhook && message.webhookId === this.webhook.id
					? this.webhook.editMessage(message, cardMessage(container))
					: message.edit(cardMessage(container)),
		});
	}

	/** Subagent threads and their status cards (`set_subagent_subscription: "events"`). */
	private readonly subagents: SubagentThreads;

	static async open(
		channel: TextChannel,
		record: ChannelRecord,
		cfg: Config,
		onExit: ExitHandler,
		irc: IrcRouter,
	): Promise<ChannelSession> {
		const { cwd, attached } = record;
		const overlay = await ompOverlay(cfg);
		const rpc = new OmpRpc({ bin: cfg.ompBin, args: ["--mode", "rpc-ui", "--config", overlay, ...cfg.ompArgs], cwd, env: cfg.ompEnv });
		const session = new ChannelSession(channel, cwd, rpc, cfg, record.number ?? 0, irc);
		rpc.onFrame = frame => session.onFrame(frame);
		void rpc.exited.then(code => session.handleExit(code, onExit));
		try {
			await rpc.start();
			await session.expect(rpc.request({ type: "set_event_filter", events: EVENTS }));
			await session.expect(rpc.request({ type: "set_host_tools", tools: [ircTool(session.number)] }));
			await session.expect(rpc.request({ type: "set_subagent_subscription", level: "events" }));
			// Attached channels continue an existing session file; others use the bridge's per-channel dir.
			const opened = await session.expect(
				attached
					? rpc.request({ type: "switch_session", sessionPath: attached.path })
					: rpc.request({ type: "open_session", sessionDir: join(cfg.stateDir, "sessions", channel.id) }),
			);
			if (isRecord(opened.data) && opened.data.cancelled === true) throw new Error("omp refused to open the session.");
			session.bound = true;
			await session.refreshState();
			session.webhook = await session.ensureWebhook();
			const verb = attached ? "🔗 Attached" : isRecord(opened.data) && opened.data.resumed === true ? "🔄 Resumed" : "🟢 Started";
			session.post(`${verb} omp in \`${cwd}\`${session.model ? ` · ${session.model}` : ""}`);
		} catch (err) {
			session.exitReason = "startup";
			rpc.kill();
			throw err;
		}
		session.touch();
		return session;
	}

	get running(): boolean {
		return !this.exited && this.exitReason === null;
	}

	/** No turn running and no question waiting for an answer. */
	get idle(): boolean {
		return !this.busy && this.prompting === 0 && this.ui.size === 0;
	}

	/**
	 * Sends a prompt and counts the session busy from the moment it's sent: `agent_start` comes only after
	 * acceptance, and a hot reload or idle stop in that gap would kill a prompt the user was already shown as taken.
	 */
	private async sendPrompt(command: Rec): Promise<RpcResponse> {
		this.prompting++;
		try {
			const res = await this.rpc.request({ type: "prompt", ...command });
			// Agent work is under way; session_settled clears this. Builtin commands (agentInvoked false) are already done.
			if (res.success && !(isRecord(res.data) && res.data.agentInvoked === false)) this.busy = true;
			return res;
		} finally {
			this.prompting--;
		}
	}

	/** User input: a UI answer, a bridge command, or a prompt (slash commands included). */
	async handleInput(input: UserInput): Promise<void> {
		const { text } = input;
		const ack = (emoji: string) => input.ack(emoji).catch(() => {});
		this.touch();
		this.lastUser = input.userId;
		if (this.awaitingText && input.answersPrompt) {
			const id = this.awaitingText;
			this.awaitingText = null;
			const pending = this.ui.get(id);
			this.ui.delete(id);
			if (pending && pending.method !== "form") {
				this.enqueue(async () => pending.prompt?.edit(cardMessage(card("info", text === "!cancel" ? "Cancelled." : "Answered.", { title: pending.title }))));
			}
			if (text === "!cancel") this.rpc.send({ type: "extension_ui_response", id, cancelled: true });
			else this.rpc.send({ type: "extension_ui_response", id, value: text });
			await ack("✅");
			return;
		}
		switch (text) {
			case "!stop":
				await this.expect(this.rpc.request({ type: "abort" }));
				await ack("⏹️");
				return;
			case "!close":
				await ack("👋");
				await this.close("close");
				return;
			case "!status":
				await this.postStatus();
				return;
		}

		const { message, images } = await this.buildPrompt(input);
		if (!message && images.length === 0) return;
		const res = await this.sendPrompt({
			message,
			...(images.length ? { images } : {}),
			// Mid-turn messages steer, like Enter in the TUI. Ignored when idle.
			streamingBehavior: "steer",
		});
		if (!res.success) throw new Error(res.error ?? "prompt rejected");
		await ack("👀");
	}

	async handleComponent(interaction: ButtonInteraction | StringSelectMenuInteraction, requestId: string, choice: string) {
		if (requestId === MODEL_PICKER) {
			await this.showModelPicker(interaction);
			return;
		}
		if (requestId === BTW) {
			await interaction.showModal(textDialogModal({ method: "input", title: "Follow-up question" }, this.customId(BTW, choice)));
			return;
		}
		if (requestId === GOAL) {
			await this.changeGoal(interaction, choice);
			return;
		}
		if (requestId === RESUME) {
			const res = await this.rpc.request({ type: "resume" });
			await interaction.update(
				cardMessage(card(res.success ? "ok" : "error", res.success ? "▶️ Resumed." : `Couldn't resume: ${res.error ?? "failed"}`, { title: "Usage limit" })),
			);
			return;
		}
		const pending = this.ui.get(requestId);
		if (!pending) {
			// A closed form card already shows why it closed, and a V2 message can't drop all its components.
			if (interaction.message.flags.has(MessageFlags.IsComponentsV2)) {
				await interaction.reply({
					...cardMessage(card("warn", "This question is already closed.")),
					flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2,
				});
			} else {
				await interaction.update({ components: [] });
			}
			return;
		}
		if (pending.form) {
			const state = pending.form;
			if (choice === "answer") {
				await interaction.showModal(formModal(state, this.customId(requestId, `page${state.page}`)));
				return;
			}
			this.ui.delete(requestId);
			this.rpc.send({ type: "extension_ui_response", id: requestId, cancelled: true });
			await interaction.update({ components: [formCard(state, "cancelled", c => this.customId(requestId, c))] });
			return;
		}
		if (pending.method === "input" || pending.method === "editor") {
			if (choice === "answer") {
				await interaction.showModal(textDialogModal(pending, this.customId(requestId, "text")));
				return;
			}
			if (this.awaitingText === requestId) this.awaitingText = null;
			this.ui.delete(requestId);
			this.rpc.send({ type: "extension_ui_response", id: requestId, cancelled: true });
			await interaction.update(cardMessage(card("info", "Cancelled.", { title: pending.title })));
			return;
		}
		this.ui.delete(requestId);
		let label: string;
		if (pending.method === "confirm") {
			const confirmed = choice === "yes";
			this.rpc.send({ type: "extension_ui_response", id: requestId, confirmed });
			label = confirmed ? "Yes" : "No";
		} else {
			const index = Number(interaction.isStringSelectMenu() ? interaction.values[0] : choice);
			const value = pending.method === "select" ? pending.options[index] : undefined;
			if (value === undefined) {
				this.rpc.send({ type: "extension_ui_response", id: requestId, cancelled: true });
				label = "(invalid choice, cancelled)";
			} else {
				this.rpc.send({ type: "extension_ui_response", id: requestId, value });
				label = value;
			}
		}
		await interaction.update(cardMessage(card("info", `Selected: **${truncate(label, 3500)}**`, { title: pending.title })));
	}

	/** A submitted page of an `ask` form; the last valid page sends the answers to omp. */
	async handleModal(interaction: ModalSubmitInteraction, requestId: string, choice: string): Promise<void> {
		if (requestId === MODEL_PICKER) {
			await this.applyModelPick(interaction);
			return;
		}
		if (requestId === BTW) {
			await interaction.deferReply();
			await this.askBtw(interaction, interaction.fields.getTextInputValue("answer"), choice);
			return;
		}
		const pending = this.ui.get(requestId);
		if ((pending?.method === "input" || pending?.method === "editor") && choice === "text" && interaction.isFromMessage()) {
			this.ui.delete(requestId);
			if (this.awaitingText === requestId) this.awaitingText = null;
			this.rpc.send({ type: "extension_ui_response", id: requestId, value: interaction.fields.getTextInputValue("answer") });
			await interaction.update(cardMessage(card("ok", "Answered.", { title: pending.title })));
			return;
		}
		const state = pending?.form;
		// A modal left open across a page change or after the form closed: its page is not the current one.
		if (!state || choice !== `page${state.page}` || !interaction.isFromMessage()) {
			await interaction.reply({
				...cardMessage(card("warn", "That question page is no longer open.")),
				flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2,
			});
			return;
		}
		applyModal(state, interaction.fields);
		const done = state.page >= state.pages.length;
		if (done) {
			this.ui.delete(requestId);
			this.rpc.send({ type: "extension_ui_response", id: requestId, data: formData(state.form, state.answers) });
		}
		await interaction.update({ components: [formCard(state, done ? "submitted" : "open", c => this.customId(requestId, c))] });
	}

	/** Stops the omp process; resolves once it has exited and the exit handler ran. */
	async close(reason: ExitReason): Promise<void> {
		if (this.exitReason === null) {
			this.exitReason = reason;
			if (reason === "deleted") this.toolLines = [];
			this.stopTimers();
			this.rpc.close();
		}
		const killer = setTimeout(() => this.rpc.kill(), KILL_AFTER_MS);
		await this.rpc.exited;
		clearTimeout(killer);
		await this.ended.promise;
	}

	/** Waits until every queued Discord post has been sent. */
	drain(): Promise<unknown> {
		return this.out;
	}

	/** Posts the last few visible turns of the transcript, e.g. right after attaching. */
	async postHistory(): Promise<void> {
		const res = await this.expect(this.rpc.request({ type: "get_messages" }));
		const messages = isRecord(res.data) && Array.isArray(res.data.messages) ? res.data.messages : [];
		const history = recentHistory(messages, HISTORY_ITEMS);
		this.post(history ? `📜 **Earlier in this session**\n\n${history}\n\n── continue below ──` : "📜 No earlier messages in this session.");
	}

	private async refreshState() {
		const res = await this.expect(this.rpc.request({ type: "get_state" }));
		const state = isRecord(res.data) ? res.data : {};
		const name = str(state.sessionName);
		void this.syncChannelName(name);
		if (!name?.trim() && this.agentRan && !this.titleRequested && !this.busy) {
			this.titleRequested = true;
			this.autoNaming = true;
			// `/rename` without a title generates one from the conversation; the session_info_update it emits renames the channel.
			void this.rpc.request({ type: "prompt", message: "/rename" }).then(res => {
				if (!res.success) this.autoNaming = false;
			});
		}
		const model = isRecord(state.model) ? state.model : undefined;
		this.model = str(model?.id);
		this.avatarURL = modelAvatar(this.model, str(model?.provider));
		const usage = isRecord(state.contextUsage) ? state.contextUsage : {};
		const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
		this.contextLabel =
			typeof usage.tokens === "number" && typeof usage.contextWindow === "number" && usage.contextWindow > 0
				? `${compact.format(usage.tokens)}/${compact.format(usage.contextWindow)}`.toLowerCase().replace(/m\b/g, "M")
				: undefined;
		return state;
	}

	/** Channel edits can be rate limited. Coalesce titles without blocking messages or RPC. */
	private async syncChannelName(title: string | undefined): Promise<void> {
		// Session titles are already short; keep every word (Discord's 100-char cap still applies).
		// Untitled channels keep their task-based name but gain the number prefix (replacing the old `omp-` one).
		this.pendingName = title?.trim()
			? channelName(title, this.number, Infinity)
			: `${this.number}-${this.channel.name.replace(/^(omp-|\d+-)/, "")}`;
		if (this.renaming) return;
		this.renaming = true;
		try {
			while (this.running && this.pendingName) {
				const next = this.pendingName;
				this.pendingName = undefined;
				if (this.channel.name === next) continue;
				await this.channel.setName(next, "omp session name").catch(err => {
					console.warn(`[${this.channel.id}] channel rename failed:`, err);
				});
			}
		} finally {
			this.renaming = false;
		}
	}

	private onStateChanged(): void {
		// Startup extensions may emit events before the channel's session has been opened.
		if (!this.bound || !this.running) return;
		void this.refreshState().catch(err => {
			if (this.running) console.warn(`[${this.channel.id}] session state refresh failed:`, err);
		});
	}

	/** Opens the model modal. Discord wants it within 3 s, and omp's picker answers in well under one. */
	async showModelPicker(interaction: ChatInputCommandInteraction | ButtonInteraction | StringSelectMenuInteraction): Promise<void> {
		const res = await this.expect(this.rpc.request({ type: "get_model_picker", limit: 25 }));
		this.pickerRows = pickerRows(res.data);
		await interaction.showModal(modelModal(this.pickerRows, this.customId(MODEL_PICKER, "pick")));
	}

	/** A card whose button opens the model modal, for when the command had to wait for omp to start. */
	modelPickerCard(): ContainerBuilder {
		return card("info", "omp is ready.").addActionRowComponents(modelButton(this.customId(MODEL_PICKER, "open")));
	}

	/**
	 * `/btw` and its follow-ups: a side question answered from the session's context with no tools,
	 * never added to the transcript. Runs beside a working turn. The interaction must be deferred.
	 */
	async askBtw(interaction: ChatInputCommandInteraction | ModalSubmitInteraction, question: string, topic?: string): Promise<void> {
		const res = await this.expect(this.rpc.request({ type: "btw", question, ...(topic ? { recordId: topic } : {}) }));
		const id = isRecord(res.data) && isRecord(res.data.record) ? str(res.data.record.id) : undefined;
		if (!id) throw new Error("omp didn't start the side question.");
		let record: Rec | null | undefined = this.btwFinished.get(id);
		this.btwFinished.delete(id);
		if (!record) {
			const done = Promise.withResolvers<Rec | null>();
			this.btwWaiters.set(id, done.resolve);
			record = await done.promise;
		}
		if (!record) {
			await interaction.editReply(cardMessage(card("warn", "omp stopped before answering.", { title: "💭 Side question" })));
			return;
		}
		const followUps = Array.isArray(record.followUps) ? record.followUps.filter(isRecord) : [];
		const turn = followUps.at(-1) ?? record;
		const status = str(turn.status);
		const error = str(turn.error);
		const answer = str(turn.answer)?.trim() || (status === "complete" ? "(empty answer)" : `(${status}${error ? `: ${error}` : ""})`);
		const [first = "", ...rest] = chunkMessage(answer, 3000);
		const followUp = new ActionRowBuilder<ButtonBuilder>().addComponents(
			new ButtonBuilder().setCustomId(this.customId(BTW, id)).setLabel("Follow up").setStyle(ButtonStyle.Secondary),
		);
		const footer = "Not added to the conversation";
		const head = card(status === "complete" ? "info" : "warn", `${truncate(question, 500).replace(/^/gm, "> ")}\n\n${first}`, {
			title: "💭 Side question",
			footer: rest.length ? undefined : footer,
		});
		await interaction.editReply(cardMessage(rest.length ? head : head.addActionRowComponents(followUp)));
		for (const [i, part] of rest.entries()) {
			const last = i === rest.length - 1;
			const more = card("info", part, last ? { footer } : {});
			await interaction.followUp(cardMessage(last ? more.addActionRowComponents(followUp) : more));
		}
	}

	/** `/goal`: create one from `objective`, or show the current one. The interaction must be deferred. */
	async runGoal(interaction: ChatInputCommandInteraction, objective?: string, tokenBudget?: number): Promise<void> {
		const res = await this.goalRequest(
			objective ? { op: "create", objective, ...(tokenBudget ? { token_budget: tokenBudget } : {}) } : { op: "get" },
		);
		await interaction.editReply(cardMessage(goalCard(parseGoal(isRecord(res.data) ? res.data.goal : null), a => this.customId(GOAL, a))));
	}

	/** The Pause / Resume / Drop buttons on a goal card. */
	private async changeGoal(interaction: ButtonInteraction | StringSelectMenuInteraction, op: string): Promise<void> {
		if (op !== "pause" && op !== "resume" && op !== "drop") return;
		try {
			const res = await this.goalRequest({ op });
			await interaction.update(cardMessage(goalCard(parseGoal(isRecord(res.data) ? res.data.goal : null), a => this.customId(GOAL, a))));
		} catch (err) {
			await interaction.reply({
				...cardMessage(card("error", truncate(err instanceof Error ? err.message : String(err), 1500), { title: "Goal" })),
				flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2,
			});
		}
	}

	private async goalRequest(args: Rec): Promise<RpcResponse> {
		this.goalCommandRunning = true;
		try {
			return await this.expect(this.rpc.request({ type: "goal", ...args }));
		} finally {
			this.goalCommandRunning = false;
		}
	}

	private async applyModelPick(interaction: ModalSubmitInteraction): Promise<void> {
		await interaction.deferReply();
		const reply = (c: ContainerBuilder) => interaction.editReply(cardMessage(c));
		try {
			const pick = readPick(interaction.fields, this.pickerRows);
			const current = this.pickerRows.find(r => r.current);
			let target = pick.row ?? current;
			if (pick.search) {
				const res = await this.expect(this.rpc.request({ type: "get_model_picker", query: pick.search, limit: 1 }));
				target = pickerRows(res.data)[0];
				if (!target) {
					await reply(card("warn", `No model matches \`${pick.search}\`.`));
					return;
				}
			}
			if (!target) {
				await reply(card("warn", "Pick a model or search for one."));
				return;
			}
			const level = pick.thinking && target.thinking.includes(pick.thinking) ? pick.thinking : undefined;
			const sameModel = !target.role && target.provider === current?.provider && target.id === current.id;
			if (!sameModel) {
				await this.expect(
					this.rpc.request({
						type: "set_model",
						provider: target.provider,
						modelId: target.id,
						...(level ? { thinkingLevel: level } : {}),
						...(target.role ? { role: target.role } : {}),
					}),
				);
			} else if (level && level !== current?.thinkingLevel) {
				await this.expect(this.rpc.request({ type: "set_thinking_level", level }));
			} else {
				await reply(card("info", `Still on **${target.name}**; nothing changed.`));
				return;
			}
			const state = await this.refreshState();
			const thinking = str(state.thinkingLevel);
			const lines = [`**${target.name}** \`${target.provider}/${target.id}\``, `Thinking: **${thinking ?? "default"}**`];
			if (pick.thinking && !level) lines.push(`-# ${target.name} has no \`${pick.thinking}\` thinking, so omp used its default.`);
			await reply(card("ok", lines.join("\n"), { title: "Model switched", thumbnail: this.avatarURL }));
		} catch (err) {
			await reply(card("error", `❌ ${err instanceof Error ? err.message : String(err)}`.slice(0, 1900)));
		}
	}

	/** Reuses the channel's `omp` webhook from an earlier run, or creates it. */
	private async ensureWebhook(): Promise<Webhook | null> {
		try {
			const botId = this.channel.client.user.id;
			for (const hook of (await this.channel.fetchWebhooks()).values()) {
				if (hook.owner?.id !== botId || hook.name !== WEBHOOK_NAME) continue;
				if (hook.token) return hook;
				await hook.delete("omp webhook without a usable token");
			}
			return await this.channel.createWebhook({ name: WEBHOOK_NAME, reason: "omp session channel" });
		} catch (err) {
			const why = err instanceof Error ? err.message : String(err);
			console.warn(`[${this.channel.id}] webhook unavailable: ${why}`);
			this.post(`ℹ️ Couldn't set up this channel's webhook (${why}); posting as the bot instead.`);
			return null;
		}
	}

	private async expect(p: Promise<RpcResponse>): Promise<RpcResponse> {
		const res = await p;
		if (!res.success) throw new Error(`${res.command}: ${res.error ?? "failed"}`);
		return res;
	}

	private onFrame(f: Frame): void {
		switch (f.type) {
			case "model_changed":
			case "session_info_update":
				this.onStateChanged();
				break;
			case "agent_start":
				this.busy = true;
				this.startTyping();
				break;
			case "message_end": {
				if (isRecord(f.message) && f.message.role === "assistant") {
					this.postOutput(f.message.content, true);
				} else if (isRecord(f.message) && f.message.role === "toolResult") {
					this.postOutput(f.message.content, false);
				}
				break;
			}
			case "tool_execution_start":
				if (f.toolName === "wait") {
					const running = this.subagents.running();
					this.queueTool(`⏳ **wait** for ${running.length ? running.join(", ") : "background work"}`);
				} else {
					this.queueTool(toolStartLine(str(f.toolName) ?? "tool", f.args));
				}
				break;
			case "tool_execution_end":
				if (f.isError === true || (isRecord(f.result) && f.result.isError === true)) {
					this.queueTool(toolErrorLine(str(f.toolName) ?? "tool", f.result));
				} else if (f.toolName === "wait") {
					this.queueTool(waitResultLine(f.result));
				}
				break;
			case "subagent_lifecycle":
			case "subagent_progress":
			case "subagent_event":
				this.subagents.handle(f);
				break;
			case "auto_compaction_start":
				this.post("🗜️ Compacting context…");
				break;
			case "auto_retry_start": {
				const delay = typeof f.delayMs === "number" ? f.delayMs : 0;
				if (delay < RESET_WAIT_MS) {
					this.post("↻ Provider error, retrying…");
					break;
				}
				// retry.waitForUsageReset (bridge overlay): omp sleeps until the limit resets, then retries the turn itself.
				this.waitingForReset = true;
				this.stopTyping();
				this.flushTools();
				const at = Math.round((Date.now() + delay) / 1000);
				const reason = str(f.errorMessage);
				this.postCard(
					card("warn", `omp continues automatically <t:${at}:R> (<t:${at}:t>). Send a message to steer it, or \`/stop\` to give up.`, {
						title: "⏸️ Usage limit reached",
						footer: reason ? truncate(reason, 300) : undefined,
					}),
				);
				break;
			}
			case "auto_retry_end":
				if (this.waitingForReset) {
					this.waitingForReset = false;
					if (f.success === true) this.postCard(card("ok", "Usage limit reset; continuing where it left off.", { title: "▶️ Resumed" }));
					if (this.busy) this.startTyping();
				}
				break;
			case "goal_updated": {
				const goal = parseGoal(f.goal);
				const changed = goal?.status !== this.goalStatus;
				this.goalStatus = goal?.status;
				// The agent's goal tool and continuation turns change goals too; show those transitions.
				if (changed && goal && !this.goalCommandRunning) this.postCard(goalCard(goal, a => this.customId(GOAL, a)));
				break;
			}
			case "btw_record": {
				const record = isRecord(f.record) ? f.record : undefined;
				const id = str(record?.id);
				const latest = record && (Array.isArray(record.followUps) && isRecord(record.followUps.at(-1)) ? (record.followUps.at(-1) as Rec) : record);
				if (!record || !id || !BTW_DONE[str(latest?.status) ?? ""]) break;
				const waiter = this.btwWaiters.get(id);
				this.btwWaiters.delete(id);
				if (waiter) waiter(record);
				else this.btwFinished.set(id, record);
				break;
			}
			case "notice":
				if (f.level === "error" || f.level === "warning") this.post(`⚠️ ${str(f.message) ?? "notice"}`);
				break;
			case "command_output": {
				const text = str(f.text);
				if (text && this.autoNaming && text.startsWith("Session renamed to")) {
					this.autoNaming = false;
					break;
				}
				if (text) {
					this.flushTools();
					const usage = parseUsage(text);
					const cards = usage && usageCards(usage);
					if (cards) this.postCard(...cards);
					else for (const page of commandResultCards(text)) this.postCard(page);
				}
				break;
			}
			case "prompt_result":
				if (f.status === "error") {
					const error = isRecord(f.error) ? f.error : {};
					const message = str(error.message) ?? "The turn failed.";
					if (error.httpStatus === 429 || /usage limit|quota|rate.?limit|too many requests/i.test(message)) {
						// Reached only when omp had no authoritative reset time to wait for.
						const resume = new ActionRowBuilder<ButtonBuilder>().addComponents(
							new ButtonBuilder().setCustomId(this.customId(RESUME, "now")).setLabel("Resume").setStyle(ButtonStyle.Primary),
						);
						this.postCard(
							card("warn", `${truncate(message, 1500)}\n\nomp couldn't tell when the limit resets, so it can't continue on its own. Press **Resume** once it has.`, {
								title: "Usage limit reached",
							}).addActionRowComponents(resume),
						);
					} else {
						this.post(`⚠️ ${message}`);
					}
				}
				// Extension commands can rename without invoking the agent or emitting session_info_update.
				if (f.agentInvoked === false) this.onStateChanged();
				if (f.agentInvoked === true) this.agentRan = true;
				break;
			case "session_settled":
				this.busy = false;
				this.stopTyping();
				this.flushTools();
				this.touch();
				this.onStateChanged();
				break;
			case "extension_ui_request":
				this.handleUiRequest(f);
				break;
			case "host_tool_call":
				if (f.toolName === IRC_TOOL_NAME) void this.handleIrcCall(f);
				break;
		}
	}

	private handleUiRequest(f: Frame): void {
		const id = str(f.id);
		if (!id) return;
		const title = truncate(str(f.title)?.trim() || "omp question", 256);
		const body = str(f.message);
		switch (f.method) {
			case "confirm": {
				const row = new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
					new ButtonBuilder().setCustomId(this.customId(id, "yes")).setLabel("Yes").setStyle(ButtonStyle.Success),
					new ButtonBuilder().setCustomId(this.customId(id, "no")).setLabel("No").setStyle(ButtonStyle.Danger),
				);
				this.prompt(id, { method: "confirm", title }, body || "Please confirm.", [row]);
				break;
			}
			case "select": {
				const options = Array.isArray(f.options) ? f.options.filter((o): o is string => typeof o === "string") : [];
				this.prompt(id, { method: "select", title, options }, "Choose an option.", this.selectRows(id, options));
				break;
			}
			case "input":
			case "editor": {
				if (f.secret === true) {
					this.rpc.send({ type: "extension_ui_response", id, cancelled: true });
					this.postCard(card("warn", "Secret input isn't collected through Discord. Complete this step locally."));
					break;
				}
				const dialog: TextDialog = { method: f.method, title, placeholder: str(f.placeholder), prefill: str(f.prefill) };
				const row = new ActionRowBuilder<MessageActionRowComponentBuilder>();
				// A truncated editor default would submit a different value without the user knowing.
				const fits = (dialog.prefill?.length ?? 0) <= 4000;
				if (fits) row.addComponents(new ButtonBuilder().setCustomId(this.customId(id, "answer")).setLabel("Answer").setStyle(ButtonStyle.Primary));
				row.addComponents(new ButtonBuilder().setCustomId(this.customId(id, "cancel")).setLabel("Cancel").setStyle(ButtonStyle.Secondary));
				this.awaitingText = id;
				const instructions = fits ? "Click **Answer** or reply in this channel." : "The initial text exceeds Discord's modal limit. Reply in this channel.";
				this.prompt(id, dialog, [dialog.placeholder, instructions].filter(Boolean).join("\n"), [row]);
				break;
			}
			case "form": {
				const form = parseForm(str(f.html) ?? "");
				if (form.fields.length === 0) {
					this.rpc.send({ type: "extension_ui_response", id, cancelled: true });
					this.post("ℹ️ omp sent a form with no questions Discord can show, so it was cancelled.");
					break;
				}
				const ping = this.ping();
				const state = newFormState(form, ping.text);
				const pending: PendingUi = { method: "form", form: state };
				this.flushTools();
				this.ui.set(id, pending);
				this.enqueue(async () => {
					pending.prompt = await this.channel.send({
						...cardMessage(formCard(state, "open", c => this.customId(id, c))),
						allowedMentions: { users: ping.users },
					});
				});
				break;
			}
			case "ask":
				// Only sent after `set_ask_dialog`, which the bridge never enables; extensions then use select/editor.
				this.rpc.send({ type: "extension_ui_response", id, cancelled: true });
				break;
			case "notify": {
				if (!body?.trim()) break;
				const tone = f.notifyType === "error" ? "error" : f.notifyType === "warning" ? "warn" : "info";
				for (const part of chunkMessage(body)) this.postCard(card(tone, part));
				break;
			}
			case "cancel":
				this.dismiss(str(f.targetId));
				break;
			// setStatus, setWidget, setTitle, set_editor_text: terminal-only presentation.
		}
	}

	private selectRows(id: string, options: string[]): ActionRowBuilder<MessageActionRowComponentBuilder>[] {
		if (options.length <= MAX_BUTTONS) {
			const rows: ActionRowBuilder<MessageActionRowComponentBuilder>[] = [];
			options.forEach((label, i) => {
				if (i % 5 === 0) rows.push(new ActionRowBuilder<MessageActionRowComponentBuilder>());
				rows[rows.length - 1]!.addComponents(
					new ButtonBuilder()
						.setCustomId(this.customId(id, String(i)))
						.setLabel(truncate(label, 80))
						.setStyle(i === 0 ? ButtonStyle.Primary : ButtonStyle.Secondary),
				);
			});
			return rows;
		}
		const menu = new StringSelectMenuBuilder()
			.setCustomId(this.customId(id, "menu"))
			.setPlaceholder("Choose…")
			.addOptions(options.slice(0, MAX_MENU_OPTIONS).map((label, i) => ({ label: truncate(label, 100), value: String(i) })));
		return [new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(menu)];
	}

	/** This session as other sessions see it. */
	get peer(): IrcPeer {
		return { number: this.number, name: this.channel.name.replace(/^\d+-/, ""), avatarURL: this.avatarURL };
	}

	/** A message from another session: shown in this channel under the sender's name, then handed to the agent. */
	async receiveIrc(from: IrcPeer, message: string): Promise<void> {
		for (const content of chunkMessage(message)) {
			this.enqueue(() =>
				this.send({ content, allowedMentions: NO_MENTIONS }, { username: truncate(`from #${from.number} · ${from.name}`, 80), avatarURL: from.avatarURL }),
			);
		}
		// Steered into a running turn (read at its next step), like omp's own agent messages; a follow-up would wait for the whole turn to end.
		const res = await this.sendPrompt({ message: ircPrompt(from, message), streamingBehavior: "steer" });
		if (!res.success) throw new Error(res.error ?? "the session rejected the message");
	}

	private async handleIrcCall(f: Frame): Promise<void> {
		const id = str(f.id);
		if (!id) return;
		const args = isRecord(f.arguments) ? f.arguments : {};
		const reply = (text: string, isError = false) =>
			this.rpc.send({ type: "host_tool_result", id, result: { content: [{ type: "text", text }] }, ...(isError ? { isError: true } : {}) });
		try {
			if (args.to === undefined || args.to === null) {
				reply(this.irc.roster(this.number));
				return;
			}
			const to = ircTarget(args.to);
			const message = str(args.message)?.trim();
			if (to === undefined) return reply('`to` must be a session number or "all".', true);
			if (to === this.number) return reply("That's this session.", true);
			if (!message) return reply("`message` is required.", true);
			reply(await this.irc.send(this.peer, to, message));
		} catch (err) {
			reply(err instanceof Error ? err.message : String(err), true);
		}
	}

	private customId(requestId: string, choice: string): string {
		return `ui:${this.channel.id}:${requestId}:${choice}`;
	}

	/** Whom omp's questions ping: the latest sender in this channel, or every allowed user before anyone has sent. */
	private ping(): { users: string[]; text: string } {
		const users = this.lastUser ? [this.lastUser] : [...this.cfg.allowedUsers];
		return { users, text: users.map(u => `<@${u}>`).join(" ") };
	}

	/** Posts a question for the user, pinging them so they notice omp is waiting. */
	private prompt(
		id: string,
		pending: PendingDialog,
		content: string,
		components: ActionRowBuilder<MessageActionRowComponentBuilder>[],
	): void {
		const ping = this.ping();
		this.flushTools();
		this.ui.set(id, pending);
		this.enqueue(async () => {
			const prompt = card("info", truncate(`${ping.text}\n${content}`, 3600), { title: pending.title });
			if (components.length) prompt.addActionRowComponents(components);
			pending.prompt = await this.channel.send({
				...cardMessage(prompt),
				allowedMentions: { parse: [], users: ping.users },
			});
		});
	}

	private dismiss(targetId: string | undefined): void {
		if (!targetId) return;
		const pending = this.ui.get(targetId);
		this.ui.delete(targetId);
		if (this.awaitingText === targetId) this.awaitingText = null;
		if (!pending) return;
		this.enqueue(async () => {
			if (pending.form) {
				await pending.prompt?.edit({ components: [formCard(pending.form, "dismissed", c => this.customId(targetId, c))] });
			} else {
				await pending.prompt?.edit(cardMessage(card("info", "Dismissed.", { title: pending.title })));
			}
		});
	}

	private async postStatus(): Promise<void> {
		const s = await this.refreshState();
		const model = isRecord(s.model) ? `${str(s.model.provider)}/${str(s.model.id)}` : "unknown";
		const usage = isRecord(s.contextUsage) && typeof s.contextUsage.percent === "number" ? s.contextUsage.percent : undefined;
		this.postCard(
			card(
				s.isStreaming ? "warn" : "ok",
				[
					`**Model** \`${model}\` · ${str(s.thinkingLevel) ?? "default"}`,
					`**Context** ${usage === undefined ? "?" : `${usage.toFixed(1)}%`}`,
					`**State** ${s.isStreaming ? "working" : "idle"}`,
					`**cwd** \`${this.cwd}\``,
				].join("\n"),
				{
					title: "omp status",
					thumbnail: this.avatarURL ?? this.channel.client.user.displayAvatarURL(),
					footer: `session \`${str(s.sessionFile) ?? "?"}\``,
				},
			),
		);
	}

	private async buildPrompt({ text, attachments }: UserInput): Promise<{ message: string; images: ImageContent[] }> {
		const images: ImageContent[] = [];
		const files: string[] = [];
		for (const att of attachments) {
			const res = await fetch(att.url);
			if (!res.ok) throw new Error(`Failed to download ${att.name} (${res.status})`);
			const bytes = Buffer.from(await res.arrayBuffer());
			const mimeType = att.contentType?.split(";")[0]?.trim();
			if (mimeType?.startsWith("image/")) {
				images.push({ type: "image", data: bytes.toString("base64"), mimeType });
			} else {
				const dir = join(this.cfg.stateDir, "uploads", this.channel.id);
				await mkdir(dir, { recursive: true });
				const path = join(dir, `${att.id}-${att.name.replace(/[^\w.-]/g, "_")}`);
				await Bun.write(path, bytes);
				files.push(path);
			}
		}
		const parts = [text, ...files.map(p => `Attached file: ${p}`)].filter(Boolean);
		return { message: parts.join("\n\n"), images };
	}

	private queueTool(line: string): void {
		this.toolLines.push(line);
		clearTimeout(this.toolTimer);
		this.toolTimer = setTimeout(() => this.flushTools(), TOOL_FLUSH_MS);
	}

	private flushTools(): void {
		clearTimeout(this.toolTimer);
		const lines = this.toolLines;
		this.toolLines = [];
		for (let i = 0; i < lines.length; i += TOOL_LINES_PER_POST) {
			this.post(lines.slice(i, i + TOOL_LINES_PER_POST).join("\n"));
		}
	}

	private postOutput(content: unknown, includeText: boolean): void {
		for (const part of outputParts(content, includeText)) {
			this.flushTools();
			if (typeof part === "string") {
				if (!includeText) {
					this.post(part);
					continue;
				}
				// Text between links is posted as one message; an image goes out where it sits, other files after the text around them.
				let text = "";
				let files: FileLink[] = [];
				const flush = () => {
					if (text.trim()) this.post(text);
					for (const link of files) this.queueFile(link);
					text = "";
					files = [];
				};
				for (const piece of fileLinks(discordTables(part))) {
					if (typeof piece === "string") text += piece;
					else if (piece.image) {
						flush();
						this.queueFile(piece);
					} else files.push(piece);
				}
				flush();
				continue;
			}
			// Queue each image independently: attachment-only replies work and one failed upload
			// doesn't discard surrounding text or the remaining images.
			this.enqueue(() => this.sendImage(part));
		}
	}

	/** Uploads a linked workspace file. A missing image is reported; a plain link to a missing file is just text. */
	private queueFile(link: FileLink): void {
		this.enqueue(async () => {
			let file: ImageUpload;
			try {
				file = await workspaceFile(this.cwd, link);
			} catch {
				if (link.image) await this.send({ content: `Couldn't attach workspace image: ${truncate(link.path, 300)}`, allowedMentions: NO_MENTIONS });
				return;
			}
			await this.sendImage(file);
		});
	}

	private async sendImage(file: ImageUpload): Promise<void> {
		try {
			await this.send({ files: [file], allowedMentions: NO_MENTIONS });
		} catch (err) {
			const large = isRecord(err) && (err.status === 413 || err.code === 40005);
			await this.send({
				content: large ? `${file.name} exceeds Discord's upload limit.` : `Couldn't upload ${file.name}. Check the bot's Attach Files permission.`,
				allowedMentions: NO_MENTIONS,
			});
		}
	}

	/** Sends text in order, split to Discord's limit, with mentions disabled. */
	private post(text: string): void {
		for (const content of chunkMessage(text)) {
			this.enqueue(() => this.send({ content, allowedMentions: NO_MENTIONS }));
		}
	}

	/** Sends Components V2 cards as one message, in order with the text posts. */
	private postCard(...containers: ContainerBuilder[]): void {
		this.enqueue(() => this.send(cardMessage(...containers)));
	}

	/**
	 * Sends through the channel webhook as the model name with the maker's icon (or as `as`, optionally into
	 * a thread); the bot account if there is none.
	 */
	private async send(
		message: { content: string; allowedMentions: typeof NO_MENTIONS } | { files: ImageUpload[]; allowedMentions: typeof NO_MENTIONS } | CardMessage,
		as?: PostAs,
	): Promise<Message | undefined> {
		if (this.webhook) {
			try {
				return await this.webhook.send({
					...message,
					username: as?.username ?? truncate(`${this.model ?? "omp"}${this.contextLabel ? ` · ${this.contextLabel}` : ""}`, 80),
					avatarURL: as?.avatarURL ?? this.avatarURL ?? this.channel.client.user.displayAvatarURL(),
					threadId: as?.threadId,
					withComponents: true,
				});
			} catch (err) {
				if (!(err instanceof DiscordAPIError && err.code === RESTJSONErrorCodes.UnknownWebhook)) throw err;
				console.warn(`[${this.channel.id}] channel webhook was deleted; posting as the bot`);
				this.webhook = null;
			}
		}
		const target = (as?.threadId && this.channel.threads.cache.get(as.threadId)) || this.channel;
		// No webhook: the bot can't change its name, so a channel message posted for someone else names them inline.
		if (as?.username && !as.threadId && "content" in message) {
			return target.send({ ...message, content: truncate(`**${as.username}:** ${message.content}`, 2000) });
		}
		return target.send(message);
	}

	private enqueue(task: () => Promise<unknown>): void {
		this.out = this.out.then(task).catch(err => console.error(`[${this.channel.id}] discord send failed:`, err));
	}

	private startTyping(): void {
		if (this.typingTimer) return;
		const tick = () => void this.channel.sendTyping().catch(() => {});
		tick();
		this.typingTimer = setInterval(tick, TYPING_MS);
	}

	private stopTyping(): void {
		clearInterval(this.typingTimer);
		this.typingTimer = undefined;
	}

	private touch(): void {
		clearTimeout(this.idleTimer);
		if (this.cfg.idleMs <= 0 || !this.running) return;
		this.idleTimer = setTimeout(() => {
			if (!this.idle) this.touch();
			else void this.close("idle");
		}, this.cfg.idleMs);
	}

	private stopTimers(): void {
		this.stopTyping();
		clearTimeout(this.idleTimer);
		this.flushTools();
	}

	private async handleExit(code: number, onExit: ExitHandler): Promise<void> {
		this.exited = true;
		this.stopTimers();
		for (const waiter of this.btwWaiters.values()) waiter(null);
		this.btwWaiters.clear();
		const reason = this.exitReason;
		if (reason === null) {
			const tail = this.rpc.stderrTail.trim();
			this.post(`💥 omp exited unexpectedly (code ${code}). Send a message to resume.${tail ? `\n${codeBlock(tail.slice(-1500))}` : ""}`);
		} else if (reason === "idle") {
			this.post("💤 Stopped after inactivity. Send a message to resume.");
		}
		try {
			await this.drain();
			if (reason !== "startup") await onExit(this, reason, code);
		} finally {
			this.ended.resolve();
		}
	}
}
