import { expect, test } from "bun:test";
import { outputParts } from "../src/output-media";

const png = { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jT90AAAAASUVORK5CYII=" };
const upload = { name: "image-1.png", attachment: Buffer.from(png.data, "base64") };
const blocks = [
	{ type: "thinking", thinking: "private" }, { type: "text", text: " Before " }, png, { type: "text", text: "After" },
];

test("mixed assistant output preserves image bytes and visible block order", () => {
	expect([...outputParts(blocks, true)]).toEqual(["Before", upload, "After"]);
});

test("tool results upload only images, including image-only results", () => {
	expect([...outputParts(blocks, false)]).toEqual([upload]);
	expect([...outputParts([png], true)]).toEqual([upload]);
});

test("a broken image is reported without interpreting paths or losing the next image", () => {
	const parts = [...outputParts([{ ...png, data: "./secret/file.png" }, png], false)];
	expect(parts[0]).toContain("couldn't be attached");
	expect(parts[1]).toEqual({ ...upload, name: "image-2.png" });
});

import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileLinks as imageLinks, workspaceFile } from "../src/workspace-images";

test("markdown image links in replies upload workspace files, not code examples or escapes", async () => {
	const dir = await mkdtemp(join(tmpdir(), "bridge-img-"));
	await mkdir(join(dir, "shots"));
	const bytes = Buffer.from(png.data, "base64");
	await writeFile(join(dir, "shots", "a b.png"), bytes);
	const parts = [...imageLinks("Look:\n![Desktop](<shots/a b.png>)\n`![x](shots/a b.png)` ![up](../x.png)")];
	expect(parts[0]).toBe("Look:\n");
	expect(parts[1]).toEqual({ path: "shots/a b.png", label: "Desktop", image: true });
	expect(parts.slice(2).join("")).toContain("../x.png");
	const file = await workspaceFile(dir, { path: "shots/a b.png", label: "Desktop", image: true });
	expect(file.attachment.equals(bytes)).toBe(true);
	await writeFile(join(dir, "fake.png"), "not png");
	expect(workspaceFile(dir, { path: "fake.png", label: "", image: true })).rejects.toThrow();
});

test("plain links to workspace files become attachments; URLs, hidden files and anchors don't", async () => {
	const text = "See [the report](out/report.pdf), [docs](https://x.dev/a.pdf), [env](.env), [readme](README.md#setup).";
	const parts = [...imageLinks(text)];
	expect(parts).toEqual(["See ", "**the report**", { path: "out/report.pdf", label: "the report", image: false }, ", [docs](https://x.dev/a.pdf), [env](.env), [readme](README.md#setup)."]);
	const dir = await mkdtemp(join(tmpdir(), "bridge-file-"));
	await mkdir(join(dir, "out"));
	await writeFile(join(dir, "out", "report.pdf"), "%PDF-1.7");
	expect((await workspaceFile(dir, { path: "out/report.pdf", label: "the report", image: false })).name).toBe("report.pdf");
	expect(workspaceFile(dir, { path: "../escape.txt", label: "", image: false })).rejects.toThrow();
});
