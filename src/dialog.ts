import { LabelBuilder, ModalBuilder, TextInputStyle } from "discord.js";

/** An extension's text dialog. Closing the Discord modal doesn't answer the outstanding RPC request. */
export interface TextDialog {
	method: "input" | "editor";
	title: string;
	placeholder?: string;
	prefill?: string;
}

export function textDialogModal(dialog: TextDialog, customId: string): ModalBuilder {
	return new ModalBuilder()
		.setCustomId(customId)
		.setTitle(dialog.title.slice(0, 45))
		.addLabelComponents(new LabelBuilder().setLabel("Answer").setTextInputComponent(input => {
			input.setCustomId("answer").setStyle(dialog.method === "editor" ? TextInputStyle.Paragraph : TextInputStyle.Short).setRequired(false);
			if (dialog.prefill) input.setValue(dialog.prefill);
			if (dialog.placeholder) input.setPlaceholder(dialog.placeholder.slice(0, 100));
			return input;
		}));
}
