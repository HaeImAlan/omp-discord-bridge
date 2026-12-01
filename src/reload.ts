import { watch } from "node:fs";
import { join } from "node:path";

/** Exit code with which the bot asks `bun run dev` to start it again. */
export const RELOAD_EXIT_CODE = 75;

/** Set by `bun run dev` for the bot it runs. Without that supervisor a reload exit would just stop the bot. */
export const RELOAD_ENV = "OMP_BRIDGE_DEV";

const ROOT = join(import.meta.dir, "..");

/** Calls `onChange` when a source file or `.env` changes; returns a function that stops watching. */
export function watchSources(onChange: (file: string) => void): () => void {
	const watchers = [
		watch(join(ROOT, "src"), { recursive: true }, (_event, file) => {
			if (file?.endsWith(".ts")) onChange(join("src", file));
		}),
		watch(ROOT, (_event, file) => {
			if (file === ".env") onChange(file);
		}),
	];
	return () => {
		for (const w of watchers) w.close();
	};
}
