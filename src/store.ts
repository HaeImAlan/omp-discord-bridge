import { mkdir, rename } from "node:fs/promises";
import { dirname } from "node:path";
import { isRecord, str } from "./guards";

export interface ChannelRecord {
	cwd: string;
	/** Set for channels attached to an existing omp session file; otherwise the bridge's own session dir is used. */
	attached?: { path: string; id: string };
	/** Session number: the channel-name prefix and the address other sessions use with the `irc` tool. */
	number?: number;
}

/** channelId → per-channel settings, persisted so sessions resume after a daemon restart. */
export class ChannelStore {
	private saving: Promise<void> = Promise.resolve();
	/** Highest number handed out; allocation is synchronous so concurrent new channels never share one. */
	private lastNumber: number;

	private constructor(
		private readonly file: string,
		private readonly records: Map<string, ChannelRecord>,
	) {
		this.lastNumber = Math.max(0, ...[...records.values()].map(r => r.number ?? 0));
	}

	static async load(file: string): Promise<ChannelStore> {
		const f = Bun.file(file);
		const raw: unknown = (await f.exists()) ? await f.json() : {};
		const records = new Map<string, ChannelRecord>();
		if (isRecord(raw)) {
			for (const [id, rec] of Object.entries(raw)) {
				const cwd = isRecord(rec) ? str(rec.cwd) : undefined;
				if (!isRecord(rec) || !cwd) continue;
				const att = rec.attached;
				const path = isRecord(att) ? str(att.path) : undefined;
				const sessionId = isRecord(att) ? str(att.id) : undefined;
				const number = typeof rec.number === "number" && Number.isSafeInteger(rec.number) && rec.number > 0 ? rec.number : undefined;
				records.set(id, { cwd, ...(path && sessionId ? { attached: { path, id: sessionId } } : {}), ...(number ? { number } : {}) });
			}
		}
		return new ChannelStore(file, records);
	}

	get(channelId: string): ChannelRecord | undefined {
		return this.records.get(channelId);
	}

	/** A new session number, never reused while the bridge's state file lives. */
	allocateNumber(): number {
		return ++this.lastNumber;
	}

	entries(): [string, ChannelRecord][] {
		return [...this.records];
	}

	/** Channel id of a record attached to this session file, if any. */
	channelFor(sessionPath: string): string | undefined {
		for (const [channelId, rec] of this.records) {
			if (rec.attached?.path === sessionPath) return channelId;
		}
	}

	async set(channelId: string, record: ChannelRecord): Promise<void> {
		this.records.set(channelId, record);
		await this.save();
	}

	async delete(channelId: string): Promise<void> {
		if (this.records.delete(channelId)) await this.save();
	}

	/** Writes are chained so concurrent saves never race on the temp file. */
	private save(): Promise<void> {
		this.saving = this.saving
			.catch(() => {})
			.then(async () => {
				await mkdir(dirname(this.file), { recursive: true });
				const tmp = `${this.file}.tmp`;
				await Bun.write(tmp, JSON.stringify(Object.fromEntries(this.records), null, "\t"));
				await rename(tmp, this.file);
			});
		return this.saving;
	}
}
