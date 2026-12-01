/** Square brand avatars from LobeHub's icon set, pinned so a release can't rename them under us. */
const AVATAR_BASE = "https://cdn.jsdelivr.net/npm/@lobehub/icons-static-avatar@2.11.0/avatars";

/** First match wins; `gemma` sits before `gemini|google` so Google's open models keep their own icon. */
const AVATARS: readonly (readonly [RegExp, string])[] = [
	[/claude|anthropic/, "claude"],
	[/gpt|codex|openai|(^|\/)o\d/, "openai"],
	[/gemma/, "gemma"],
	[/gemini|google|vertex/, "gemini"],
	[/grok|xai/, "grok"],
	[/(?<!o)llama|meta/, "meta"],
	[/mistral|mixtral|codestral|devstral|magistral|pixtral/, "mistral"],
	[/deepseek/, "deepseek"],
	[/qwen|qwq/, "qwen"],
	[/kimi|moonshot/, "kimi"],
	[/glm|zhipu|z-ai/, "zhipu"],
	[/minimax/, "minimax"],
	[/cohere|command-[ar]/, "cohere"],
	[/nemotron|nvidia/, "nvidia"],
	[/(^|\/)phi-|microsoft/, "microsoft"],
];

function match(name: string | undefined): string | undefined {
	if (!name) return undefined;
	const lower = name.toLowerCase();
	return AVATARS.find(([pattern]) => pattern.test(lower))?.[1];
}

/**
 * Avatar URL for the model's maker. The model id decides first, so Claude served through
 * Copilot or OpenRouter still shows the Claude icon; the provider only breaks ties for
 * ids that name no family. Undefined when neither is recognized.
 */
export function modelAvatar(modelId: string | undefined, provider: string | undefined): string | undefined {
	const icon = match(modelId) ?? match(provider);
	return icon && `${AVATAR_BASE}/${icon}.webp`;
}
