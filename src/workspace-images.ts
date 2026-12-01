import { readFile, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import type { ImageUpload } from "./output-media";

/** A Markdown link in an assistant reply to a file in the workspace. */
export interface FileLink {
	path: string;
	/** Alt text (images) or link text (files). */
	label: string;
	/** `![…](…)`: the reply meant to show it, so a missing file is reported. Plain links upload only when the file exists. */
	image: boolean;
}

const IMAGE = /\.(png|jpe?g|webp|gif)$/i;

/**
 * Splits a reply around explicit relative Markdown links to files: `![alt](shots/a.png)` and `[report](out/report.pdf)`.
 * URLs, absolute paths, hidden files and folders (`.env`, `.git/`), and links inside code are never uploaded.
 */
export function* fileLinks(text: string): Generator<string | FileLink> {
	let start = 0;
	// Skip code spans and fenced examples. Angle brackets allow filenames containing spaces.
	for (const m of text.matchAll(/(`+)[\s\S]*?\1|(~{3,})[^\n]*\n[\s\S]*?\2|(!?)\[([^\]\n]*)\]\((?:<([^<>\n]+)>|([^()\s]+))\)/g)) {
		if (m[4] === undefined) continue;
		let path: string;
		try {
			path = decodeURIComponent(m[5] ?? m[6]!);
		} catch {
			continue;
		}
		const image = m[3] === "!";
		// Needs a file extension; `:` rules out URLs and drive paths, `#`/`?` anchors and queries.
		if (!/\.\w{1,10}$/.test(path) || (image && !IMAGE.test(path)) || /^[\\/]/.test(path) || /[:\\#?\x00-\x1f]/.test(path)) continue;
		if (path.split("/").some(s => s.startsWith(".") && s !== ".")) continue;
		if (m.index > start) yield text.slice(start, m.index);
		// A plain link keeps its text in the message; the file follows as an attachment.
		if (!image) yield m[4] ? `**${m[4]}**` : "";
		yield { path, label: m[4], image };
		start = m.index + m[0].length;
	}
	if (start < text.length) yield text.slice(start);
}

/** Reads a linked file, refusing anything outside the session's working folder (symlinks resolved) or hidden. */
export async function workspaceFile(cwd: string, link: FileLink): Promise<ImageUpload> {
	const root = await realpath(cwd);
	const path = await realpath(resolve(root, link.path));
	const rel = relative(root, path);
	if (!rel || isAbsolute(rel) || rel.split(sep).some(s => s.startsWith("."))) throw new Error("File is outside the visible workspace");
	const info = await stat(path);
	if (!info.isFile() || info.size > 100 * 1024 * 1024) throw new Error("Not an uploadable file");
	const data = await readFile(path);
	if (link.image) {
		const matches = /\.png$/i.test(path)
			? data.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))
			: /\.jpe?g$/i.test(path)
				? data[0] === 255 && data[1] === 216 && data[2] === 255
				: /\.gif$/i.test(path)
					? /^GIF8[79]a$/.test(data.toString("latin1", 0, 6))
					: data.toString("latin1", 0, 4) === "RIFF" && data.toString("latin1", 8, 12) === "WEBP";
		if (!matches) throw new Error("Image format does not match filename");
	}
	return { attachment: data, name: basename(path), description: link.label.slice(0, 1024) || undefined };
}
