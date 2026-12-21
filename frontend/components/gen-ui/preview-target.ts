import { getAuthSnapshot } from "@frontend/lib/api/client";
import type { GenUiFileReference } from "@shared/gen-ui-files";

export interface PreviewIdentity {
	narratorId: string;
	toolUseId: string;
	/** Empty until the visible row has a stable database identity. */
	toolCallId: string;
}

/** In-memory view only. A window receives just the three IDs, never the content. */
export type PreviewTarget = PreviewIdentity & {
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

export function previewIdentity({ narratorId, toolUseId, toolCallId }: PreviewIdentity): string {
	return JSON.stringify([narratorId, toolUseId, toolCallId]);
}

// An unconfirmed login may share state within this page, never with a previous page's user.
const page = Math.random().toString(36).slice(2);
export function previewDraftKey(target: PreviewIdentity): string | undefined {
	if (!target.toolUseId) return undefined;
	const { generation, userId } = getAuthSnapshot();
	return JSON.stringify([userId, userId ? null : page, generation, previewIdentity(target)]);
}
