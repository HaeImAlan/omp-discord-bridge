import { type ContainerBuilder, type Message, type TextChannel, ThreadAutoArchiveDuration } from "discord.js";
import { modelAvatar } from "./avatar";
import { card, type Tone } from "./cards";
import { isRecord, type Rec, str } from "./guards";
import { assistantText, chunkMessage, clip, discordTables, toolErrorLine, toolStartLine } from "./render";

/** Where and as whom a subagent post appears. */
export interface PostAs {
	threadId?: string;
	username?: string;
	avatarURL?: string;
}

/** What the subagent view needs from its session: the ordered send queue and webhook-aware send/edit. */
export interface SubagentHost {
	readonly channel: TextChannel;
	enqueue(task: () => Promise<unknown>): void;
	sendText(content: string, as: PostAs): Promise<unknown>;
	sendCard(container: ContainerBuilder, as?: PostAs): Promise<Message | undefined>;
	editCard(message: Message, container: ContainerBuilder): Promise<unknown>;
}

interface Agent {
	id: string;
	agent: string;
	status: string;
	threadId?: string;
	progress?: Rec;
	toolLines: string[];
	toolTimer?: Timer;
	assigned: boolean;
}

interface Batch {
	agents: Agent[];
	message?: Message;
	editTimer?: Timer;
}

const TOOL_FLUSH_MS = 1500;
const CARD_EDIT_MS = 3000;
const DONE: Record<string, string> = { completed: "✅", failed: "❌", aborted: "⏹️", cancelled: "⏹️" };

function stats(progress: Rec | undefined): string {
	if (!progress) return "";
	const parts: string[] = [];
	if (typeof progress.durationMs === "number") {
		const s = Math.round(progress.durationMs / 1000);
		parts.push(s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${s % 60 ? `${s % 60}s` : ""}`);
	}
	if (typeof progress.requests === "number" && progress.requests > 0) parts.push(`${progress.requests} req`);
	if (typeof progress.cost === "number" && progress.cost > 0) parts.push(`$${progress.cost.toFixed(2)}`);
	return parts.join(" · ");
}

/**
 * Each subagent gets a Discord thread under the session channel carrying its assignment, tool calls and
 * replies, posted as the subagent. Each `task` call gets one status card in the channel, edited as its
 * subagents run. Fed by `set_subagent_subscription: "events"` frames.
 */
export class SubagentThreads {
	private readonly agents = new Map<string, Agent>();
	private readonly batches = new Map<string, Batch>();

	constructor(private readonly host: SubagentHost) {}

	/** Ids of subagents still running, for the `wait` line. */
	running(): string[] {
		return [...this.agents.values()].filter(a => !DONE[a.status]).map(a => a.id);
	}

	handle(f: Rec): void {
		const payload = isRecord(f.payload) ? f.payload : undefined;
		const id = str(payload?.id) ?? (isRecord(payload?.progress) ? str(payload.progress.id) : undefined);
		if (!payload || !id) return;
		if (f.type === "subagent_lifecycle") this.lifecycle(id, payload);
		else if (f.type === "subagent_progress") this.onProgress(id, payload);
		else if (f.type === "subagent_event" && isRecord(payload.event)) this.onEvent(id, payload.event);
	}

	private lifecycle(id: string, p: Rec): void {
		const status = str(p.status) ?? "running";
		let agent = this.agents.get(id);
		if (!agent) {
			agent = { id, agent: str(p.agent) ?? "task", status, toolLines: [], assigned: false };
			this.agents.set(id, agent);
			const key = str(p.parentToolCallId) ?? id;
			let batch = this.batches.get(key);
			if (!batch) {
				const created: Batch = { agents: [] };
				batch = created;
				this.batches.set(key, created);
				this.host.enqueue(async () => {
					created.message = await this.host.sendCard(this.batchCard(created));
				});
			}
			batch.agents.push(agent);
			const a = agent;
			this.host.enqueue(async () => {
				try {
					const thread = await this.host.channel.threads.create({
						name: clip(a.agent === "task" ? a.id : `${a.id} · ${a.agent}`, 95),
						autoArchiveDuration: ThreadAutoArchiveDuration.OneDay,
						reason: "omp subagent",
					});
					a.threadId = thread.id;
				} catch (err) {
					// Missing Create Public Threads: its posts fall back to the channel, named.
					console.warn(`[${this.host.channel.id}] subagent thread for ${a.id} failed:`, err);
				}
			});
			this.scheduleEdit(batch);
			return;
		}
		agent.status = status;
		if (DONE[status]) {
			this.flushTools(agent);
			const summary = stats(agent.progress);
			this.post(agent, `${DONE[status]} **${status}**${summary ? ` · ${summary}` : ""}`);
		}
		const batch = [...this.batches.values()].find(b => b.agents.includes(agent));
		if (batch) this.scheduleEdit(batch);
	}

	private onProgress(id: string, p: Rec): void {
		const agent = this.agents.get(id);
		if (!agent || !isRecord(p.progress)) return;
		agent.progress = p.progress;
		if (!agent.assigned) {
			const assignment = str(p.assignment) ?? str(p.progress.assignment);
			if (assignment) this.assign(agent, assignment);
		}
		const batch = [...this.batches.values()].find(b => b.agents.includes(agent));
		if (batch) this.scheduleEdit(batch);
	}

	private onEvent(id: string, e: Rec): void {
		const agent = this.agents.get(id);
		if (!agent) return;
		switch (e.type) {
			case "message_end": {
				const message = isRecord(e.message) ? e.message : undefined;
				if (message?.role === "assistant") {
					const text = assistantText(message);
					if (text) {
						this.flushTools(agent);
						this.post(agent, discordTables(text));
					}
				}
				break;
			}
			case "tool_execution_start":
				this.queueTool(agent, toolStartLine(str(e.toolName) ?? "tool", e.args));
				break;
			case "tool_execution_end":
				if (e.isError === true || (isRecord(e.result) && e.result.isError === true)) {
					this.queueTool(agent, toolErrorLine(str(e.toolName) ?? "tool", e.result));
				}
				break;
		}
	}

	private assign(agent: Agent, assignment: string): void {
		agent.assigned = true;
		this.host.enqueue(() => this.host.sendCard(card("info", clip(assignment, 3500), { title: "📋 Assignment" }), this.as(agent)));
	}

	private queueTool(agent: Agent, line: string): void {
		agent.toolLines.push(line);
		clearTimeout(agent.toolTimer);
		agent.toolTimer = setTimeout(() => this.flushTools(agent), TOOL_FLUSH_MS);
	}

	private flushTools(agent: Agent): void {
		clearTimeout(agent.toolTimer);
		const lines = agent.toolLines;
		agent.toolLines = [];
		for (let i = 0; i < lines.length; i += 15) this.post(agent, lines.slice(i, i + 15).join("\n"));
	}

	private post(agent: Agent, text: string): void {
		for (const part of chunkMessage(text)) this.host.enqueue(() => this.host.sendText(part, this.as(agent)));
	}

	/** Posts as the subagent, with its model's icon, into its thread (the channel when it has none). */
	private as(agent: Agent): PostAs {
		const model = str(agent.progress?.resolvedModelIdentity);
		const [provider, modelId] = model?.includes("/") ? model.split("/", 2) : [undefined, model];
		return {
			threadId: agent.threadId,
			username: clip(modelId ? `${agent.id} · ${modelId}` : agent.id, 80),
			avatarURL: modelAvatar(modelId, provider),
		};
	}

	private scheduleEdit(batch: Batch): void {
		if (batch.editTimer) return;
		batch.editTimer = setTimeout(() => {
			batch.editTimer = undefined;
			this.host.enqueue(async () => {
				if (batch.message) await this.host.editCard(batch.message, this.batchCard(batch));
			});
		}, CARD_EDIT_MS);
	}

	private batchCard(batch: Batch): ContainerBuilder {
		const lines = batch.agents.map(a => {
			const icon = DONE[a.status] ?? "🔄";
			const summary = stats(a.progress);
			const last = !DONE[a.status] && Array.isArray(a.progress?.recentTools) ? a.progress.recentTools.at(-1) : undefined;
			// recentTools entries: { tool: "bash", args: "echo hello", … }
			const lastTool = isRecord(last) ? [str(last.tool), str(last.args)].filter(Boolean).join(" ") : undefined;
			return [
				`${icon} **${a.id}**${a.agent === "task" ? "" : ` (${a.agent})`} · ${DONE[a.status] ? a.status : "running"}${summary ? ` · ${summary}` : ""}${a.threadId ? ` → <#${a.threadId}>` : ""}`,
				lastTool ? `-# last: ${clip(lastTool, 80)}` : "",
			]
				.filter(Boolean)
				.join("\n");
		});
		const tone: Tone = batch.agents.some(a => a.status === "failed")
			? "error"
			: batch.agents.every(a => DONE[a.status])
				? "ok"
				: "info";
		return card(tone, lines.join("\n") || "Starting…", { title: `🧵 Subagents (${batch.agents.length})` });
	}
}
