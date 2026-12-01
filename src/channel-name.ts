/** `3-fix-the-login-bug` from the session number and the task or session title; long task text keeps its first `maxWords` words. */
export function channelName(text: string, number: number, maxWords = 6): string {
	const slug = text
		.toLowerCase()
		.replace(/[^\p{L}\p{N}\s-]/gu, " ")
		.split(/\s+/)
		.filter(Boolean)
		.slice(0, maxWords)
		.join("-")
		.slice(0, 90);
	return `${number}-${slug || "session"}`;
}
