/**
 * `bun run dev`: runs the bot and starts it again whenever it exits to reload. The bot watches
 * `src/` and `.env` itself and exits only once no omp session is mid-turn. A crash waits for the
 * next change instead of restarting in a loop. Run with `--no-env-file` so each start reads `.env` afresh.
 */
import { join } from "node:path";
import { RELOAD_ENV, RELOAD_EXIT_CODE, watchSources } from "./reload";

let stopping = false;
let child: Bun.Subprocess | null = null;
/** Ends the wait for a change after a crash. */
let wake = () => {};
const stop = () => {
	stopping = true;
	wake();
};
// Ctrl+C reaches the bot too, and it shuts its sessions down itself; just don't start it again.
process.on("SIGINT", stop);
process.on("SIGTERM", () => {
	stop();
	child?.kill("SIGTERM");
});

while (!stopping) {
	child = Bun.spawn([process.execPath, join(import.meta.dir, "bot.ts")], {
		cwd: join(import.meta.dir, ".."),
		env: { ...process.env, [RELOAD_ENV]: "1" },
		stdio: ["inherit", "inherit", "inherit"],
	});
	const code = await child.exited;
	if (stopping || code === 0) break;
	if (code === RELOAD_EXIT_CODE) {
		console.log("[dev] restarting the bot");
		continue;
	}
	console.error(`[dev] the bot exited with code ${code}; it starts again on the next change to src/ or .env`);
	const changed = Promise.withResolvers<void>();
	wake = changed.resolve;
	const unwatch = watchSources(() => changed.resolve());
	await changed.promise;
	unwatch();
}
