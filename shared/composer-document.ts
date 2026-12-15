import { agentReferenceHref } from "./agent-reference";
import type { FileReference, FileSelection } from "./file-reference";

export const MAX_COMPOSER_DOCUMENT_BYTES = 2 * 1024 * 1024;
export const MAX_COMPOSER_DOCUMENT_NODES = 4096;
export const MAX_COMPOSER_DOCUMENT_TEXT = 200_000;
export const MAX_COMPOSER_QUOTES = 8;
export const MAX_COMPOSER_QUOTE_CHARS = 8000;

export interface ComposerAsset {
	id: string;
	kind: "image" | "textFile" | "audio" | "video";
	name: string;
	size: number;
	mimeType: string;
}
/** The label is an authored snapshot; only narratorId identifies the referenced session. */
export interface ComposerNarratorReference {
	type: "narratorReference";
	id: string;
	narratorId: string;
	label: string;
}
/** Model-visible identity travels with this occurrence, even when a roster is truncated. */
export function composerNarratorReferenceText(
	node: Pick<ComposerNarratorReference, "narratorId" | "label">,
): string {
	const label = node.label.replace(/([\\[\]`*_<>])/gu, "\\$1");
	return `[@${label}](${agentReferenceHref(node.narratorId)})`;
}
export type ComposerInlineNode =
	| { type: "text"; text: string }
	| ComposerNarratorReference
	| { type: "break" }
	| { type: "quote"; id: string; label: string; text: string; anchor?: string }
	| { type: "fileReference"; id: string; reference: FileReference }
	| { type: "attachment"; id: string; assetId: string };
export interface ComposerDocument {
	version: 1;
	paragraphs: { children: ComposerInlineNode[] }[];
	assets: ComposerAsset[];
}

function object(value: unknown, keys: string[]): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error("Invalid composer object");
	const item = value as Record<string, unknown>;
	if (Object.keys(item).some((key) => !keys.includes(key)))
		throw new Error("Unknown composer field");
	return item;
}
function string(value: unknown, max: number, empty = false): string {
	if (typeof value !== "string" || value.length > max || (!empty && !value.length))
		throw new Error("Invalid composer string");
	return value;
}
function hasControl(value: string, spaces = false): boolean {
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code < (spaces ? 33 : 32) || code === 127) return true;
	}
	return false;
}
function identifier(value: unknown): string {
	const id = string(value, 4096);
	if (hasControl(id, true)) throw new Error("Invalid composer identity");
	return id;
}
function reference(value: unknown): FileReference {
	const item = object(value, [
		"id",
		"deviceId",
		"path",
		"label",
		"selection",
		"inputRange",
		"expectedHash",
	]);
	const result: FileReference = {
		id: identifier(item.id),
		deviceId: identifier(item.deviceId),
		path: string(item.path, 4096),
		label: string(item.label, 4096),
	};
	if (hasControl(result.path + result.label)) throw new Error("Invalid file reference");
	if (item.selection !== undefined) {
		const keys = ["startLineNumber", "startColumn", "endLineNumber", "endColumn"];
		const selection = object(item.selection, keys);
		if (
			keys.some(
				(key) =>
					!Number.isSafeInteger(selection[key]) ||
					Number(selection[key]) < 1 ||
					Number(selection[key]) > 1_000_000,
			)
		)
			throw new Error("Invalid selection");
		const s = selection as unknown as FileSelection;
		if (
			s.endLineNumber < s.startLineNumber ||
			(s.endLineNumber === s.startLineNumber && s.endColumn < s.startColumn)
		)
			throw new Error("Invalid selection");
		result.selection = { ...s };
	}
	if (item.expectedHash !== undefined) result.expectedHash = string(item.expectedHash, 128);
	if (item.inputRange !== undefined) {
		const range = item.inputRange;
		if (
			!Array.isArray(range) ||
			range.length !== 2 ||
			range.some((n) => !Number.isSafeInteger(n) || n < 0 || n > MAX_COMPOSER_DOCUMENT_TEXT) ||
			range[1] <= range[0]
		)
			throw new Error("Invalid input range");
		result.inputRange = [range[0], range[1]];
	}
	return result;
}

/** Parse only the semantic allowlist, never editor JSON, HTML or browser resource URLs. */
export function parseComposerDocument(value: unknown): ComposerDocument {
	const root = object(value, ["version", "paragraphs", "assets"]);
	if (
		root.version !== 1 ||
		!Array.isArray(root.paragraphs) ||
		!Array.isArray(root.assets) ||
		root.assets.length > 4096 ||
		root.paragraphs.length > MAX_COMPOSER_DOCUMENT_NODES
	)
		throw new Error("Invalid composer document");
	const assetIds = new Set<string>();
	const assets = root.assets.map((value): ComposerAsset => {
		const item = object(value, ["id", "kind", "name", "size", "mimeType"]);
		const id = identifier(item.id);
		if (
			assetIds.has(id) ||
			(item.kind !== "image" &&
				item.kind !== "textFile" &&
				item.kind !== "audio" &&
				item.kind !== "video") ||
			!Number.isSafeInteger(item.size) ||
			Number(item.size) < 0
		)
			throw new Error("Invalid composer asset");
		assetIds.add(id);
		const name = string(item.name, 4096);
		const mimeType = string(item.mimeType, 255, true);
		if (hasControl(name) || name.includes("/") || name.includes("\\") || hasControl(mimeType, true))
			throw new Error("Invalid asset metadata");
		return { id, kind: item.kind, name, size: Number(item.size), mimeType };
	});
	const ids = new Set<string>();
	const refIds = new Set<string>();
	const usedAssets = new Set<string>();
	let nodes = root.paragraphs.length;
	let textChars = 0;
	let quotes = 0;
	const paragraphs = root.paragraphs.map((value) => {
		const paragraph = object(value, ["children"]);
		if (!Array.isArray(paragraph.children)) throw new Error("Invalid composer paragraph");
		nodes += paragraph.children.length;
		if (nodes > MAX_COMPOSER_DOCUMENT_NODES) throw new Error("Too many composer nodes");
		return {
			children: paragraph.children.map((value): ComposerInlineNode => {
				const node = object(value, [
					"type",
					"text",
					"id",
					"label",
					"anchor",
					"reference",
					"assetId",
					"narratorId",
				]);
				if (node.type === "text") {
					object(value, ["type", "text"]);
					const text = string(node.text, MAX_COMPOSER_DOCUMENT_TEXT, true);
					textChars += text.length;
					return { type: "text", text };
				}
				if (node.type === "break") {
					object(value, ["type"]);
					return { type: "break" };
				}
				const id = identifier(node.id);
				if (ids.has(id)) throw new Error("Duplicate composer node identity");
				ids.add(id);
				if (node.type === "quote") {
					object(value, ["type", "id", "label", "text", "anchor"]);
					if (++quotes > MAX_COMPOSER_QUOTES) throw new Error("Too many composer quotes");
					const text = string(node.text, MAX_COMPOSER_QUOTE_CHARS);
					const label = string(node.label, 80);
					if (/\s/u.test(label[0]) || /[\r\n]/u.test(label)) throw new Error("Invalid quote label");
					textChars += text.length;
					const result: ComposerInlineNode = { type: "quote", id, label, text };
					if (node.anchor !== undefined) {
						const anchor = string(node.anchor, 256);
						if (!/^[mt]:[A-Za-z0-9_-]{4,}$/u.test(anchor)) throw new Error("Invalid quote anchor");
						result.anchor = anchor;
					}
					return result;
				}
				if (node.type === "narratorReference") {
					object(value, ["type", "id", "narratorId", "label"]);
					const narratorId = string(node.narratorId, 128);
					const label = string(node.label, 256);
					if (!/^[A-Za-z0-9_-]+$/u.test(narratorId) || hasControl(label) || label.trim() !== label)
						throw new Error("Invalid narrator reference");
					textChars += label.length;
					return { type: "narratorReference", id, narratorId, label };
				}
				if (node.type === "fileReference") {
					object(value, ["type", "id", "reference"]);
					const ref = reference(node.reference);
					if (refIds.has(ref.id) || refIds.size >= 16)
						throw new Error("Invalid composer references");
					refIds.add(ref.id);
					return { type: "fileReference", id, reference: ref };
				}
				if (node.type === "attachment") {
					object(value, ["type", "id", "assetId"]);
					const assetId = identifier(node.assetId);
					if (!assetIds.has(assetId)) throw new Error("Dangling composer asset");
					usedAssets.add(assetId);
					return { type: "attachment", id, assetId };
				}
				throw new Error("Unknown composer node type");
			}),
		};
	});
	if (
		nodes > MAX_COMPOSER_DOCUMENT_NODES ||
		textChars > MAX_COMPOSER_DOCUMENT_TEXT ||
		usedAssets.size !== assetIds.size
	)
		throw new Error("Invalid composer budget or unused assets");
	const doc: ComposerDocument = { version: 1, paragraphs, assets };
	const encoded = JSON.stringify(doc);
	if (
		encoded.length > MAX_COMPOSER_DOCUMENT_BYTES ||
		new TextEncoder().encode(encoded).byteLength > MAX_COMPOSER_DOCUMENT_BYTES
	)
		throw new Error("Composer document too large");
	// Placeholders lengthen the current projection; a document valid before them stays valid.
	if (legacyComposerDocumentText(doc).text.length > MAX_COMPOSER_DOCUMENT_TEXT)
		throw new Error("Composer projection too long");
	return doc;
}
export function readComposerDocument(value: unknown): ComposerDocument | undefined {
	try {
		return parseComposerDocument(value);
	} catch {
		return undefined;
	}
}
export function composerFileReferenceToken(ref: FileReference): string {
	const s = ref.selection;
	if (!s) return `#file:${ref.label}`;
	const end =
		s.endColumn === 1 && s.endLineNumber > s.startLineNumber
			? s.endLineNumber - 1
			: s.endLineNumber;
	return `#file:${ref.label}:${s.startLineNumber}-${end}`;
}
/** The canonical blockquote a quote node is sent as; sent bubbles turn it back into a chip. */
export function composerQuoteBlock(node: { label: string; text: string; anchor?: string }): string {
	const body = node.text
		.split("\n")
		.map((line) => {
			const escaped = /^\\*\[quote\]/u.test(line) ? `\\${line}` : line;
			return escaped ? `> ${escaped}` : ">";
		})
		.join("\n");
	return `> [quote] ${node.label}${node.anchor ? ` @@${node.anchor}` : ""}\n${body}\n\n`;
}

export type ComposerAttachmentPlaceholderKind = "image" | "file" | "audio" | "video";

export const COMPOSER_ATTACHMENT_PLACEHOLDER =
	/\[(image|file|audio|video) #([1-9]\d{0,3}): ([^[\]\n]*)\]/gu;
export function composerAttachmentPlaceholderName(name: string): string {
	return name.replace(/[[\]\r\n]/gu, "_");
}
export function composerAttachmentPlaceholder(
	kind: ComposerAttachmentPlaceholderKind,
	index: number,
	name: string,
): string {
	return `[${kind} #${index + 1}: ${composerAttachmentPlaceholderName(name)}]`;
}

/**
 * Typed text that reads as an attachment placeholder gets one extra backslash, so only the
 * projection's own placeholders can claim an image. `unescapeComposerText` reverses it for
 * display. Only documents with attachments escape: text-only documents (including every
 * legacy text import) must keep projecting byte for byte.
 */
export function escapeComposerText(value: string): string {
	return value.replace(/\\*\[(?:image|file|audio|video) #/gu, (match) => `\\${match}`);
}
export function unescapeComposerText(value: string): string {
	return value.replace(/\\(\\*\[(?:image|file|audio|video) #)/gu, "$1");
}

/** Where each node landed in the projection, so edits can be mapped back to text nodes. */
export interface ComposerProjectionSpan {
	paragraph: number;
	node: number;
	start: number;
	end: number;
}

function isComposerContentNode(node: ComposerInlineNode): boolean {
	return (
		(node.type === "text" && /\S/u.test(node.text)) ||
		node.type === "fileReference" ||
		node.type === "narratorReference"
	);
}

// Uploads are unique per asset, so the upload list cannot reconstruct copied occurrences.
function hasRepeatedImage(doc: ComposerDocument): boolean {
	const images = new Set(
		doc.assets.filter((asset) => asset.kind === "image").map((asset) => asset.id),
	);
	if (!images.size) return false;
	const seen = new Set<string>();
	for (const paragraph of doc.paragraphs) {
		for (const node of paragraph.children) {
			if (node.type !== "attachment" || !images.has(node.assetId)) continue;
			if (seen.has(node.assetId)) return true;
			seen.add(node.assetId);
		}
	}
	return false;
}

/**
 * Model-visible projection, positions measured on the final UTF-16 string.
 *
 * Quotes and attachments before the first typed content keep the historical layout: quote
 * blocks as a leading prefix, attachments without any text. Once one of them follows typed
 * content its position carries meaning, so quotes are emitted where they stand and every
 * attachment gets a numbered placeholder at its position. Repeated images also need
 * placeholders when they all lead, since they share a single upload.
 */
export function composerDocumentProjection(doc: ComposerDocument) {
	return projectComposerDocument(doc, escapeComposerText, hasRepeatedImage(doc));
}

/** Projection from before audio/video placeholder escaping; for persisted rows only. */
export function preMediaComposerDocumentProjection(doc: ComposerDocument) {
	return projectComposerDocument(doc, (value) =>
		value.replace(/\\*\[(?:image|file) #/gu, (match) => `\\${match}`),
	);
}

function projectComposerDocument(
	doc: ComposerDocument,
	escapeText: (value: string) => string,
	preserveImageCopies = false,
): {
	text: string;
	fileReferences: FileReference[];
	spans: ComposerProjectionSpan[];
} {
	const nodes = doc.paragraphs.flatMap((paragraph, p) =>
		paragraph.children.map((node, n) => ({ node, p, n })),
	);
	const firstContent = nodes.findIndex(({ node }) => isComposerContentNode(node));
	const leading = (index: number) => firstContent < 0 || index < firstContent;
	const placeholders = nodes.some(
		({ node }, index) => node.type === "attachment" && !leading(index),
	);
	const kindIndex = new Map<string, number>();
	for (const kind of ["image", "textFile"] as const) {
		let index = 0;
		for (const asset of doc.assets) if (asset.kind === kind) kindIndex.set(asset.id, index++);
	}
	let mediaIndex = 0;
	for (const asset of doc.assets) {
		if (asset.kind === "audio" || asset.kind === "video") kindIndex.set(asset.id, mediaIndex++);
	}
	const assets = new Map(doc.assets.map((asset) => [asset.id, asset]));
	const spans: ComposerProjectionSpan[] = [];
	let text = "";
	nodes.forEach(({ node, p, n }, index) => {
		if (node.type === "quote" && leading(index)) {
			const start = text.length;
			text += composerQuoteBlock(node);
			spans.push({ paragraph: p, node: n, start, end: text.length });
		}
	});
	const fileReferences: FileReference[] = [];
	let previousParagraph = -1;
	nodes.forEach(({ node, p, n }, index) => {
		for (; previousParagraph < p; previousParagraph++) if (previousParagraph >= 0) text += "\n";
		if (node.type === "quote" && leading(index)) return;
		const start = text.length;
		if (node.type === "text") text += doc.assets.length ? escapeText(node.text) : node.text;
		if (node.type === "break") text += "\n";
		if (node.type === "narratorReference") text += composerNarratorReferenceText(node);
		if (node.type === "fileReference") {
			text += composerFileReferenceToken(node.reference);
			fileReferences.push({ ...node.reference, inputRange: [start, text.length] });
		}
		if (node.type === "quote") {
			// A quote block is only recognizable from the start of a line. The break is always
			// added, so a reader drops exactly one and keeps any line break the user typed.
			if (text) text += "\n";
			const blockStart = text.length;
			text += composerQuoteBlock(node);
			spans.push({ paragraph: p, node: n, start: blockStart, end: text.length });
			return;
		}
		if (node.type === "attachment" && (placeholders || preserveImageCopies)) {
			const asset = assets.get(node.assetId);
			if (asset && (placeholders || asset.kind === "image")) {
				const placeholderKind: ComposerAttachmentPlaceholderKind =
					asset.kind === "image" ? "image" : asset.kind === "textFile" ? "file" : asset.kind;
				text += composerAttachmentPlaceholder(
					placeholderKind,
					kindIndex.get(asset.id) ?? 0,
					asset.name,
				);
			}
		}
		spans.push({ paragraph: p, node: n, start, end: text.length });
	});
	// Empty trailing paragraphs still contribute their separators.
	for (; previousParagraph < doc.paragraphs.length - 1; previousParagraph++)
		if (previousParagraph >= 0) text += "\n";
	return { text, fileReferences, spans };
}

export function composerDocumentText(doc: ComposerDocument): {
	text: string;
	fileReferences: FileReference[];
} {
	const { text, fileReferences } = composerDocumentProjection(doc);
	return { text, fileReferences };
}

/**
 * The projection written before positional quotes and attachment placeholders existed: every
 * quote hoisted into the prefix, attachments invisible. Still accepted from stale clients,
 * queued rows and drafts, and still the editor's body offset space once quotes are removed.
 */
export function legacyComposerDocumentText(doc: ComposerDocument): {
	text: string;
	fileReferences: FileReference[];
	spans: ComposerProjectionSpan[];
} {
	const spans: ComposerProjectionSpan[] = [];
	let text = "";
	doc.paragraphs.forEach((paragraph, p) => {
		paragraph.children.forEach((node, n) => {
			if (node.type !== "quote") return;
			const start = text.length;
			text += composerQuoteBlock(node);
			spans.push({ paragraph: p, node: n, start, end: text.length });
		});
	});
	const fileReferences: FileReference[] = [];
	doc.paragraphs.forEach((paragraph, p) => {
		if (p) text += "\n";
		paragraph.children.forEach((node, n) => {
			if (node.type === "quote") return;
			const start = text.length;
			if (node.type === "text") text += node.text;
			if (node.type === "break") text += "\n";
			if (node.type === "narratorReference") text += composerNarratorReferenceText(node);
			if (node.type === "fileReference") {
				text += composerFileReferenceToken(node.reference);
				fileReferences.push({ ...node.reference, inputRange: [start, text.length] });
			}
			spans.push({ paragraph: p, node: n, start, end: text.length });
		});
	});
	return { text, fileReferences, spans };
}

/** Current first, then compatible version-1 projections with their own exact reference ranges. */
export function composerDocumentTextCandidates(doc: ComposerDocument) {
	const repeated = hasRepeatedImage(doc);
	const current = projectComposerDocument(doc, escapeComposerText, repeated);
	const candidates = [current];
	if (repeated) {
		// Before copy positions were preserved, leading images were omitted but typed
		// look-alikes were escaped and interleaved quotes retained their positions.
		const previous = projectComposerDocument(doc, escapeComposerText);
		if (previous.text !== current.text) candidates.push(previous);
	}
	const legacy = legacyComposerDocumentText(doc);
	if (!candidates.some(({ text }) => text === legacy.text)) candidates.push(legacy);
	return candidates;
}
