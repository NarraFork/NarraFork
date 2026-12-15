import {
	type ComposerInlineNode,
	MAX_COMPOSER_DOCUMENT_BYTES,
	MAX_COMPOSER_DOCUMENT_NODES,
	MAX_COMPOSER_DOCUMENT_TEXT,
} from "@shared/composer-document";
import { MAX_EDIT_IMAGES_PER_MESSAGE } from "@shared/text-file-types";
import { clipboardPngFile, MAX_INLINE_IMAGE_SOURCE_CHARS } from "./image-clipboard";

/** Only recognize our flat, self-contained snapshot. A marker is not authority for any resource or reference. */
export function readComposerImagePaste(html: string) {
	if (
		html.length > MAX_INLINE_IMAGE_SOURCE_CHARS + MAX_COMPOSER_DOCUMENT_BYTES ||
		!html.includes("data-composer-image=")
	)
		return null;
	try {
		// Template contents are inert: never attach them, access resolved URLs or fetch anything.
		const template = document.createElement("template");
		template.innerHTML = html;
		const span = template.content.querySelector("span[data-composer-image]");
		if (
			!span ||
			span.parentNode !== template.content ||
			!span.getAttribute("data-composer-image") ||
			span.childNodes.length > MAX_COMPOSER_DOCUMENT_NODES
		)
			return null;
		for (const sibling of template.content.childNodes) {
			if (
				sibling !== span &&
				sibling.nodeName !== "META" &&
				sibling.nodeType !== Node.COMMENT_NODE &&
				(sibling.nodeType !== Node.TEXT_NODE || sibling.textContent?.trim())
			)
				return null;
		}
		const files: File[] = [];
		const text = [""];
		let remaining = MAX_INLINE_IMAGE_SOURCE_CHARS;
		let chars = 0;
		for (const child of span.childNodes) {
			if (child.nodeType === Node.TEXT_NODE || child.nodeName === "BR") {
				const part = child.nodeName === "BR" ? "\n" : (child.textContent ?? "");
				chars += part.length;
				if (chars > MAX_COMPOSER_DOCUMENT_TEXT) return null;
				text[text.length - 1] += part;
			} else if (child instanceof HTMLImageElement && files.length < MAX_EDIT_IMAGES_PER_MESSAGE) {
				const src = child.getAttribute("src");
				if (!src || src.length > remaining || child.hasAttribute("srcset")) return null;
				remaining -= src.length;
				files.push(clipboardPngFile(src));
				text.push("");
			} else return null;
		}
		let nodes = 1 + files.length;
		for (const segment of text) {
			for (const _match of segment.matchAll(/[^\n]+|\n/g)) {
				if (++nodes > MAX_COMPOSER_DOCUMENT_NODES) return null;
			}
		}
		return files.length ? { files, text } : null;
	} catch {
		return null;
	}
}

/** Interleave only after the whole ordered batch has passed the owner's normal file validation. */
export function withImagePasteText(
	nodes: ComposerInlineNode[],
	text?: readonly string[],
): ComposerInlineNode[] {
	if (!text) return nodes;
	const result: ComposerInlineNode[] = [];
	for (const [index, part] of text.entries()) {
		if (index) result.push(nodes[index - 1]);
		for (const [line, value] of part.split("\n").entries()) {
			if (line) result.push({ type: "break" });
			if (value) result.push({ type: "text", text: value });
		}
	}
	return result;
}
