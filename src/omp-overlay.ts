import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Config } from "./config";

/**
 * Settings the bridge needs that omp leaves off over RPC, passed as a `--config` overlay
 * (never written to the user's config):
 * - goals keep working turn after turn (`goal.continuationModes` gains `rpc`);
 * - a usage limit with a known reset time is waited out and the turn resumes (`retry.waitForUsageReset`).
 */
let overlay: Promise<string> | undefined;

async function currentContinuationModes(cfg: Config): Promise<string[]> {
	try {
		const proc = Bun.spawn([cfg.ompBin, "config", "get", "goal.continuationModes"], { env: cfg.ompEnv, stdout: "pipe", stderr: "ignore" });
		const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
		const modes: unknown = code === 0 ? JSON.parse(out) : undefined;
		if (Array.isArray(modes) && modes.every(m => typeof m === "string")) return modes;
	} catch {}
	return ["interactive"];
}

/** Path of the overlay file, written once per bridge process. */
export function ompOverlay(cfg: Config): Promise<string> {
	overlay ??= (async () => {
		const modes = await currentContinuationModes(cfg);
		const settings = {
			goal: { continuationModes: [...new Set([...modes, "rpc"])] },
			retry: { waitForUsageReset: true },
		};
		await mkdir(cfg.stateDir, { recursive: true });
		const path = join(cfg.stateDir, "omp-overlay.yml");
		// JSON is valid YAML.
		await Bun.write(path, `${JSON.stringify(settings, null, 2)}\n`);
		return path;
	})();
	return overlay;
}
