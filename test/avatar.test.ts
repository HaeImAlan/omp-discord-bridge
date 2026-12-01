import { describe, expect, test } from "bun:test";
import { modelAvatar } from "../src/avatar";

const icon = (id: string | undefined, provider?: string) => modelAvatar(id, provider)?.match(/\/(\w+)\.webp$/)?.[1];

describe("modelAvatar", () => {
	test("picks the model family from the id, regardless of who serves it", () => {
		expect(icon("claude-opus-4-5", "github-copilot")).toBe("claude");
		expect(icon("anthropic/claude-sonnet-4", "openrouter")).toBe("claude");
		expect(icon("gpt-5.1-codex", "openai")).toBe("openai");
		expect(icon("o3", "openai")).toBe("openai");
		expect(icon("openai/o4-mini", "openrouter")).toBe("openai");
		expect(icon("gemini-2.5-pro", "google")).toBe("gemini");
		expect(icon("gemma-3-27b-it", "google")).toBe("gemma");
		expect(icon("grok-4", "xai")).toBe("grok");
		expect(icon("Qwen3-Coder-480B", "cerebras")).toBe("qwen");
		expect(icon("glm-4.6", "zai")).toBe("zhipu");
	});

	test("falls back to the provider, then to nothing", () => {
		expect(icon("some-custom-finetune", "anthropic")).toBe("claude");
		expect(icon(undefined, "openai")).toBe("openai");
		expect(modelAvatar("local-model", "ollama")).toBeUndefined();
		expect(modelAvatar(undefined, undefined)).toBeUndefined();
	});
});
