import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { Config } from "./config";
import { isRecord, str, textBlocks } from "./guards";

/** A saved omp session found under ~/.omp/agent/sessions. */
export interface SessionEntry {
	id: string;
	path: string;
	cwd: string;
	title: string;
	modifiedMs: number;
}

export type LeaseState = "held" | "free" | "unknown";

const SESSIONS_ROOT = join(homedir(), ".omp", "agent", "sessions");
/** Title, header and first prompt sit in the first few lines of a session file. */
const HEAD_BYTES = 16 * 1024;
const CACHE_MS = 15_000;

let cache: { at: number; entries: SessionEntry[] } | null = null;

async function readHead(path: string): Promise<string> {
	const file = await open(path, "r");
	try {
		const buf = Buffer.alloc(HEAD_BYTES);
		const { bytesRead } = await file.read(buf, 0, HEAD_BYTES, 0);
		return buf.subarray(0, bytesRead).toString("utf8");
	} finally {
		await file.close();
	}
}

/** Parses the session header, title slot and first user prompt from the start of a session file. */
export function parseSessionHead(head: string): { id: string; cwd: string; title?: string } | null {
	let id: string | undefined;
	let cwd: string | undefined;
	let title: string | undefined;
	let firstPrompt: string | undefined;
	// The last line may be cut off by the byte limit; JSON.parse rejects it and it is skipped.
	for (const line of head.split("\n")) {
		let entry: unknown;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		if (!isRecord(entry)) continue;
		if (entry.type === "title") title ||= str(entry.title)?.trim();
		else if (entry.type === "session") {
			id = str(entry.id);
			cwd = str(entry.cwd);
			title ||= str(entry.title)?.trim();
		} else if (!firstPrompt && entry.type === "message" && isRecord(entry.message) && entry.message.role === "user") {
			firstPrompt = textBlocks(entry.message.content)[0]?.trim().split("\n")[0];
		}
	}
	if (!id || !cwd) return null;
	return { id, cwd, title: title || firstPrompt || undefined };
}

/** Saved sessions across all projects, newest first. Cached briefly for autocomplete. */
export async function listSessions(fresh = false): Promise<SessionEntry[]> {
	if (!fresh && cache && Date.now() - cache.at < CACHE_MS) return cache.entries;
	const entries: SessionEntry[] = [];
	const buckets = await readdir(SESSIONS_ROOT, { withFileTypes: true }).catch(() => []);
	for (const bucket of buckets) {
		if (!bucket.isDirectory()) continue;
		const dir = join(SESSIONS_ROOT, bucket.name);
		const files = await readdir(dir, { withFileTypes: true }).catch(() => []);
		for (const file of files) {
			if (!file.isFile() || !file.name.endsWith(".jsonl")) continue;
			const path = join(dir, file.name);
			try {
				const [info, head] = await Promise.all([stat(path), readHead(path)]);
				const parsed = parseSessionHead(head);
				if (!parsed) continue;
				entries.push({
					id: parsed.id,
					path,
					cwd: parsed.cwd,
					title: parsed.title ?? `Untitled ${parsed.id.slice(0, 8)}`,
					modifiedMs: info.mtimeMs,
				});
			} catch {
				// unreadable or vanished mid-scan
			}
		}
	}
	entries.sort((a, b) => b.modifiedMs - a.modifiedMs);
	cache = { at: Date.now(), entries };
	return entries;
}

function ago(ms: number): string {
	const minutes = Math.round((Date.now() - ms) / 60_000);
	if (minutes < 60) return `${Math.max(minutes, 0)}m ago`;
	const hours = Math.round(minutes / 60);
	return hours < 48 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
}

/** Autocomplete rows "title · folder · 2h ago"; every typed word must match the title or path. */
export function sessionChoices(entries: SessionEntry[], typed: string): { name: string; value: string }[] {
	const words = typed.toLowerCase().split(/\s+/).filter(Boolean);
	return entries
		.filter(e => words.every(w => `${e.title} ${e.cwd} ${e.id}`.toLowerCase().includes(w)))
		.slice(0, 25)
		.map(e => {
			const suffix = ` · ${basename(e.cwd) || e.cwd} · ${ago(e.modifiedMs)}`;
			const room = 100 - suffix.length;
			const title = e.title.length > room ? `${e.title.slice(0, room - 1)}…` : e.title;
			return { name: title + suffix, value: e.id };
		});
}

/** Whether a running omp process owns the session, via `omp session lease`. */
export async function sessionLease(cfg: Config, sessionId: string): Promise<LeaseState> {
	const proc = Bun.spawn([cfg.ompBin, "session", "lease", "--json", "--", sessionId], { env: cfg.ompEnv, stdout: "pipe", stderr: "pipe" });
	const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
	if (code !== 0) return "unknown";
	try {
		const data: unknown = JSON.parse(out);
		if (!isRecord(data) || !Array.isArray(data.held) || !Array.isArray(data.unknown)) return "unknown";
		if (data.held.includes(sessionId)) return "held";
		return data.unknown.includes(sessionId) ? "unknown" : "free";
	} catch {
		return "unknown";
	}
}
