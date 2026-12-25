import { isCanvasId } from "./canvas";
import type { GenUiKitBundle } from "./gen-ui-kit";

/** Ordinary workspace files, not a second document/revision store. */
export const GEN_UI_DIRECTORY = ".narrafork/gen_ui";
export const GEN_UI_ENTRY = "App.tsx";
/** Repository knowledge: `.md` text that links to pages (a canvas directory or an HTML file). */
export const KNOWLEDGE_DIRECTORY = "knowledge";

/** The part of a path below a `knowledge/` directory, or undefined when it is not in one. */
export function insideKnowledge(path: string): string | undefined {
	return new RegExp(`(?:^|/)${KNOWLEDGE_DIRECTORY}/(.+)$`).exec(path.replaceAll("\\", "/"))?.[1];
}

/** Which files under `knowledge/` open as a page instead of source. A canvas needs a directory
 * of its own, because everything beside its App.tsx belongs to the build. */
export function knowledgePageKind(path: string): "canvas" | "html" | null {
	const inside = insideKnowledge(path);
	if (!inside) return null;
	if (inside.endsWith(`/${GEN_UI_ENTRY}`)) return "canvas";
	return /\.html?$/i.test(inside) ? "html" : null;
}

/** Compact receipts need only a header and, when applicable, a file history warning. */
export const GEN_UI_CARD_HEADER = 28;
export const GEN_UI_NOTICE_ROW = 26;
/** A separate build confirmation has room for wrapped text and a row of actions. */
export const GEN_UI_KIT_CARD_HEIGHT = 128;

/** Only host metadata can choose the presentation. Old show receipts always ran inline. */
export function readGenUiShow(value: unknown) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const { version, shownAt, size, display } = value as Record<string, unknown>;
	if (version !== 1 || typeof shownAt !== "string" || Number.isNaN(Date.parse(shownAt)))
		return null;
	const mode = display === undefined ? "inline" : display;
	if (mode !== "panel" && mode !== "link" && mode !== "inline") return null;
	return { shownAt, size, display: mode } as const;
}

/** Written by the tool host; API callers cannot use a path as an authorization grant. */
export interface GenUiFileReference {
	version: 1;
	/** Private non-published display. Never resolve it as a legacy publication. */
	previewOnly?: true;
	/** A canvas under `knowledge/`, opened by path. Built by the viewer, never read from a result. */
	knowledge?: true;
	/** Permanent artifact identity; absent on create, waiting renders, and legacy receipts. */
	canvasId?: string;
	toolUseId: string;
	toolCallId: string;
	deviceId: string;
	workspaceKey: string;
	cwd: string;
	directory: string;
	entry: string;
	title: string;
}

/** A transient build of the files now on disk. Never persisted as a UI revision. */
export interface GenUiPreview {
	/** Private preview only. Allows an old display without an ID to target the current resource. */
	canvasId?: string;
	js: string;
	css: string;
	directory: string;
	entry: string;
	files: string[];
	/** The live build is usable, but its saved snapshot has not advanced. */
	publicationPending?: boolean;
	/** Content identity of the exact source snapshot consumed by the compiler. */
	sourceHash?: string;
	/** Historical previews carry their signed runtime when the active workspace cannot serve it. */
	kit?: { hash: string; bundle?: GenUiKitBundle };
}

export const GEN_UI_FILE_LIMITS = Object.freeze({
	fileBytes: 512 * 1024,
	sourceBytes: 2 * 1024 * 1024,
	files: 128,
	concurrentPreviews: 2,
	outputBytes: 4 * 1024 * 1024,
	timeoutMs: 15_000,
});

export function readGenUiFileReference(value: unknown): GenUiFileReference | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const ref = value as Record<string, unknown>;
	if (ref.version !== 1 || (ref.canvasId !== undefined && !isCanvasId(ref.canvasId))) return null;
	for (const key of [
		"toolUseId",
		"toolCallId",
		"deviceId",
		"workspaceKey",
		"cwd",
		"directory",
		"entry",
		"title",
	] as const) {
		if (typeof ref[key] !== "string" || ref[key].length === 0 || ref[key].length > 4096)
			return null;
	}
	return {
		version: 1,
		...(ref.canvasId === undefined ? {} : { canvasId: ref.canvasId }),
		...(ref.previewOnly === true ? { previewOnly: true } : {}),
		toolUseId: ref.toolUseId as string,
		toolCallId: ref.toolCallId as string,
		deviceId: ref.deviceId as string,
		workspaceKey: ref.workspaceKey as string,
		cwd: ref.cwd as string,
		directory: ref.directory as string,
		entry: ref.entry as string,
		title: ref.title as string,
	};
}
