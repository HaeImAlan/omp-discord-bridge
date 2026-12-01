import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface Config {
	token: string;
	categoryId: string;
	allowedUsers: ReadonlySet<string>;
	defaultCwd: string;
	ompBin: string;
	ompArgs: string[];
	/** Environment for every omp process: the bridge's own plus `OMP_ENV`. */
	ompEnv: NodeJS.ProcessEnv;
	stateDir: string;
	/** 0 disables idle shutdown. */
	idleMs: number;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
	const value = env[name]?.trim();
	if (!value) throw new Error(`${name} is required (see .env.example)`);
	return value;
}

export function expandHome(path: string): string {
	return path === "~" || path.startsWith("~/") || path.startsWith("~\\") ? join(homedir(), path.slice(1)) : path;
}

/** `KEY=VALUE` pairs (whitespace-separated, no quoting) layered over `base`. Never echoes values: they may be secrets. */
function ompEnv(base: NodeJS.ProcessEnv, raw: string): NodeJS.ProcessEnv {
	const entries = raw.split(/\s+/).filter(Boolean);
	if (entries.length === 0) return base;
	const env = { ...base };
	for (const entry of entries) {
		const eq = entry.indexOf("=");
		if (eq <= 0) throw new Error("OMP_ENV entries must be KEY=VALUE");
		env[entry.slice(0, eq)] = entry.slice(eq + 1);
	}
	return env;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
	const allowed = (env.DISCORD_ALLOWED_USERS ?? "")
		.split(",")
		.map(s => s.trim())
		.filter(Boolean);
	if (allowed.length === 0) throw new Error("DISCORD_ALLOWED_USERS must list at least one Discord user ID");

	const idleMinutes = Number(env.OMP_IDLE_MINUTES?.trim() || "30");
	if (!Number.isFinite(idleMinutes) || idleMinutes < 0) throw new Error("OMP_IDLE_MINUTES must be a number >= 0");

	return {
		token: required(env, "DISCORD_TOKEN"),
		categoryId: required(env, "DISCORD_CATEGORY_ID"),
		allowedUsers: new Set(allowed),
		defaultCwd: resolve(expandHome(env.OMP_DEFAULT_CWD?.trim() || homedir())),
		ompBin: env.OMP_BIN?.trim() || "omp",
		ompArgs: (env.OMP_ARGS ?? "").split(/\s+/).filter(Boolean),
		ompEnv: ompEnv(env, env.OMP_ENV ?? ""),
		stateDir: resolve(expandHome(env.STATE_DIR?.trim() || join(homedir(), ".omp-discord-bridge"))),
		idleMs: idleMinutes * 60_000,
	};
}
