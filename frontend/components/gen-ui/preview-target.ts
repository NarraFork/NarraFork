import { getAuthSnapshot } from "@frontend/lib/api/client";
import type { CanvasLocator, CanvasRef, CanvasViewOptions } from "@shared/canvas";
import type { GenUiFileReference } from "@shared/gen-ui-files";
import { createContext, useContext } from "react";

/** A live row can have an empty toolCallId until it settles. */
export type PreviewIdentity = CanvasRef;

/** View-specific routing, never part of resource identity or the answer destination. */
export interface CanvasView extends CanvasViewOptions {
	conversationId?: string;
}
export const CanvasViewContext = createContext<CanvasView>({});
export function useCanvasView(): CanvasView {
	return useContext(CanvasViewContext);
}

/** In-memory view only. A window receives just the IDs, never the content. */
export type PreviewTarget = PreviewIdentity &
	CanvasView & {
		title: string;
		formToolUseId?: string;
	} & (
		| { kind: "inline"; source: string; live: boolean; runtime?: "builtin" | "project" }
		| { kind: "file"; file: GenUiFileReference }
		| { kind: "request"; requestId: string }
	);

/** Hide the create tool's generated ID, without changing the file reference or custom titles. */
export function previewFileTitle(file: GenUiFileReference): string {
	if (file.directory.split(/[\\/]/).at(-1) !== file.title) return file.title;
	return file.title.replace(/^([\p{L}\p{N}][\p{L}\p{N}_-]{0,47})-[\w-]{21}$/u, "$1");
}

/** Use a resource identity for reusing views, never as a substitute for row authorization. */
export function previewIdentity(target: CanvasLocator): string {
	if (target.canvasId !== undefined || !("narratorId" in target))
		return JSON.stringify([target.canvasId]);
	return JSON.stringify([target.narratorId, target.toolUseId, target.toolCallId]);
}

// An unconfirmed login may share state within this page, never with a previous page's user.
const page = Math.random().toString(36).slice(2);
export function previewDraftKey(target: PreviewIdentity & CanvasView): string | undefined {
	if (!target.toolUseId) return undefined;
	const { generation, userId } = getAuthSnapshot();
	const scope = target.canvasId
		? [target.conversationId ?? target.narratorId, target.requestId, target.assignmentVersion]
		: [];
	return JSON.stringify([
		userId,
		userId ? null : page,
		generation,
		previewIdentity(target),
		...scope,
	]);
}
