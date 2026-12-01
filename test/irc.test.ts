import { expect, test } from "bun:test";
import { channelName } from "../src/channel-name";
import { ircPrompt, ircTarget } from "../src/irc";
import { toolStartLine } from "../src/render";

test("irc targets accept session numbers as the model writes them, or all", () => {
	expect([2, "2", "#2", "all"].map(ircTarget)).toEqual([2, 2, 2, "all"]);
	expect([0, -1, 1.5, "two", null].map(ircTarget)).toEqual([undefined, undefined, undefined, undefined, undefined]);
});

test("a delivered message tells the receiving agent who sent it and how to reply", () => {
	expect(ircPrompt({ number: 3, name: "fix-login" }, "done?")).toBe(
		"[IRC from session #3 (fix-login). Use the irc tool with to: 3 if you need to reply.]\n\ndone?",
	);
});

test("channel names start with the session number", () => {
	expect(channelName("\u{f0009} AVATAR: Add model profile pictures to webhooks", 7, Infinity)).toBe("7-avatar-add-model-profile-pictures-to-webhooks");
	expect(channelName("!!!", 2)).toBe("2-session");
});

test("irc tool calls render as a message line", () => {
	expect(toolStartLine("irc", { to: 2, message: "ping" })).toBe("📨 **irc** → #2 `ping`");
	expect(toolStartLine("irc", {})).toBe("📨 **irc** listing sessions");
});
