import { expect, test } from "bun:test";
import { loadConfig } from "../src/config";

const base = { DISCORD_TOKEN: "t", DISCORD_CATEGORY_ID: "c", DISCORD_ALLOWED_USERS: "1" };

test("OMP_ENV layers KEY=VALUE pairs over the inherited environment; values keep their `=`", () => {
	const cfg = loadConfig({ ...base, ANTHROPIC_API_KEY: "old", KEEP: "yes", OMP_ENV: " ANTHROPIC_API_KEY=sk-ant-a==\n\tEMPTY= " });
	expect(cfg.ompEnv.ANTHROPIC_API_KEY).toBe("sk-ant-a==");
	expect(cfg.ompEnv.EMPTY).toBe("");
	expect(cfg.ompEnv.KEEP).toBe("yes");
});

test("a malformed OMP_ENV entry fails without echoing it", () => {
	for (const entry of ["sk-ant-secret", "=sk-ant-secret"]) {
		expect(() => loadConfig({ ...base, OMP_ENV: `A=1 ${entry}` })).toThrow("OMP_ENV entries must be KEY=VALUE");
		try {
			loadConfig({ ...base, OMP_ENV: entry });
		} catch (err) {
			expect(String(err)).not.toContain("secret");
		}
	}
});
