import { isRecord } from "./guards";

export interface ImageUpload {
	attachment: Buffer;
	name: string;
	description?: string;
}

/** Render only final, visible content. Paths and URLs in tool output are never fetched as attachments. */
export function* outputParts(content: unknown, includeText: boolean): Generator<string | ImageUpload> {
	if (!Array.isArray(content)) return;
	let text = "";
	let index = 0;
	for (const block of content) {
		if (!isRecord(block)) continue;
		if (includeText && block.type === "text" && typeof block.text === "string") {
			const part = block.text.trim();
			if (part) text = text ? `${text}\n\n${part}` : part;
		}
		if (block.type !== "image") continue;
		if (text) {
			yield text;
			text = "";
		}
		index++;
		const mime = typeof block.mimeType === "string" && /^image\/([a-z0-9][a-z0-9.+-]{0,63})$/i.exec(block.mimeType);
		const data = block.data;
		// Buffer.from silently ignores invalid characters; don't upload a partially decoded image.
		if (!mime || typeof data !== "string" || !data.length || data.length % 4 === 1 ||
			!/^[A-Za-z0-9+/]+={0,2}$/.test(data) || (data.endsWith("=") && data.length % 4 !== 0)) {
			yield `Image ${index} couldn't be attached: omp didn't return valid inline image data.`;
			continue;
		}
		const subtype = mime[1]!.toLowerCase();
		const extension = subtype === "jpeg" ? "jpg" : /^(png|gif|webp|avif|bmp|tiff|heic|heif)$/.test(subtype) ? subtype : "img";
		yield { attachment: Buffer.from(data, "base64"), name: `image-${index}.${extension}` };
	}
	if (text) yield text;
}
