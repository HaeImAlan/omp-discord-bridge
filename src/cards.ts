import { ContainerBuilder, MessageFlags, TextDisplayBuilder } from "discord.js";

/** Container accent per kind of reply: Discord's blurple, green, yellow, red. */
const ACCENTS = { info: 0x5865f2, ok: 0x57f287, warn: 0xfee75c, error: 0xed4245 } as const;
export type Tone = keyof typeof ACCENTS;

/** Discord caps the text of all display components in one message at 4000 characters. */
export const CARD_TEXT_LIMIT = 4000;

export interface CardOptions {
	/** Rendered as a `###` heading above the body. */
	title?: string;
	/** Image URL shown beside the heading and body. */
	thumbnail?: string;
	/** Small print below a divider. */
	footer?: string;
}

/** A Components V2 container. `body` must be non-empty: Discord rejects empty text displays. */
export function card(tone: Tone, body: string, { title, thumbnail, footer }: CardOptions = {}): ContainerBuilder {
	const container = new ContainerBuilder().setAccentColor(ACCENTS[tone]);
	const texts = [title ? `### ${title}` : "", body].filter(Boolean).map(t => new TextDisplayBuilder().setContent(t));
	if (thumbnail) {
		container.addSectionComponents(section =>
			section.addTextDisplayComponents(texts).setThumbnailAccessory(thumb => thumb.setURL(thumbnail)),
		);
	} else {
		container.addTextDisplayComponents(texts);
	}
	if (footer) {
		container.addSeparatorComponents(sep => sep).addTextDisplayComponents(text => text.setContent(`-# ${footer}`));
	}
	return container;
}

/** Cards as one Components V2 message, mentions disabled. Spreads into send, reply, and edit options. */
export interface CardMessage {
	components: ContainerBuilder[];
	flags: MessageFlags.IsComponentsV2;
	allowedMentions: { parse: [] };
}

export function cardMessage(...containers: ContainerBuilder[]): CardMessage {
	return { components: containers, flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } };
}
