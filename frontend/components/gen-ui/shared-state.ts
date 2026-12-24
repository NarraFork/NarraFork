import { type AuthSnapshot, getAuthSnapshot, onTokenChange } from "@frontend/lib/api/client";
import type { GenUiRequestDetail } from "@shared/gen-ui-request";
import type { RequestIdentity } from "./request-client";

/**
 * What the reader has typed or picked in an inline UI, per tool call, for this page.
 *
 * A card's frame is replaced when the card is drawn again (the list recycles rows that
 * scroll away) and a second frame opens for the expanded view. Both start from the values
 * kept here, and a change in either reaches the other, so the reader's input is not lost
 * to either.
 */
type Values = Record<string, unknown>;

const MAX_CARDS = 100;
const states = new Map<string, Values>();
const listeners = new Map<string, Set<(values: Values, from: unknown) => void>>();
onTokenChange(() => states.clear());

/** One protected read/submit lock per request. Only the resulting detail identifies a draft. */
export function requestScope(owner: AuthSnapshot, item: RequestIdentity): string {
	const { generation, userId } = owner;
	const { narratorId, requestId, toolCallId } = item;
	return `${JSON.stringify(["request", generation, userId, narratorId, requestId, toolCallId])}:`;
}

export function requestDraftKey(scope: string, detail: GenUiRequestDetail): string {
	return `${scope}${JSON.stringify(detail.toolUseId)}:${detail.assignmentVersion}:${detail.revision}`;
}

export interface RequestTarget extends RequestIdentity {
	toolUseId?: string;
	/** A task projection can pin the assignment. A tool row follows authorized rewinds. */
	assignmentVersion?: number;
}

/** Initial queue ordering only. Summaries must never supply values or authorize their display. */
export function hasRequestDraft(item: RequestTarget): boolean {
	const owner = getAuthSnapshot();
	if (!owner.userId || !item.toolUseId) return false;
	const version = item.assignmentVersion === undefined ? "" : `${item.assignmentVersion}:`;
	const prefix = `${requestScope(owner, item)}${JSON.stringify(item.toolUseId)}:${version}`;
	for (const key of states.keys()) if (key.startsWith(prefix)) return true;
	return false;
}

export function forgetRequestDrafts(scope: string, keep?: string): void {
	for (const key of states.keys()) if (key !== keep && key.startsWith(scope)) states.delete(key);
}

export function readUiState(key: string): Values | undefined {
	return states.get(key);
}

/** Record a frame's values and pass them to the card's other frames. */
export function writeUiState(key: string, values: Values, from: unknown): void {
	const next = { ...states.get(key), ...values };
	states.delete(key);
	states.set(key, next);
	if (states.size > MAX_CARDS) states.delete(states.keys().next().value as string);
	for (const listener of listeners.get(key) ?? []) listener(next, from);
}

export function subscribeUiState(
	key: string,
	listener: (values: Values, from: unknown) => void,
): () => void {
	let set = listeners.get(key);
	if (!set) {
		set = new Set();
		listeners.set(key, set);
	}
	set.add(listener);
	return () => {
		set.delete(listener);
		if (set.size === 0) listeners.delete(key);
	};
}

/** Test seam. */
export function resetUiStateForTest(): void {
	states.clear();
	listeners.clear();
}
