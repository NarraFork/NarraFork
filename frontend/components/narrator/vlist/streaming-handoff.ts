import type { BaseContentBlock, TreeMessage } from "@frontend/lib/api/types";
import {
	blockAtIndex,
	filterRowElements,
	type MessageBodySource,
	mapRowElements,
	messageBody,
} from "@shared/narrator-blocks/message-blocks";
import { isReasoningBlock } from "@shared/pretext-layout/reasoning-segments";
import { resolveLiveBlockIndex } from "@shared/pretext-layout/streaming-live-blocks";
import { isReasoningTranslationBoundary } from "@shared/reasoning-translation";
import type { StreamingBlock } from "../message/message-segments";
import { isForeignSubagentRow, isNestedRow } from "../message/nested-rows";
import { blockSupersedes, contentBlockIdentity } from "../streaming/streaming-block-supersede";
import { type ToolBinding, toolOccurrences } from "./vlist-tool-occurrence";

export { STREAMING_MESSAGE_ID } from "@shared/pretext-layout/streaming-live-blocks";

export interface HandoffMessage extends MessageBodySource {
	id?: unknown;
	role?: unknown;
	parentToolUseId?: unknown;
	parentMessageId?: unknown;
	toolCalls?: unknown;
}

/**
 * A row that is not part of this page's conversation: a nested row, or a row a
 * subagent of this page's narrator wrote (`isForeignSubagentRow`).
 */
function offPage(message: HandoffMessage): boolean {
	return isForeignSubagentRow(message) || isNestedRow(message);
}

function currentTurn(messages: readonly HandoffMessage[]): HandoffMessage[] {
	const turn: HandoffMessage[] = [];
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (!message || message.id === "__streaming__" || offPage(message)) continue;
		if (message.role === "user") break;
		if (message.role === "assistant") turn.push(message);
	}
	return turn;
}

/** Both the display projection and accumulator must retire exactly the same occurrence. */
export function persistedToolOwners(messages: readonly HandoffMessage[]) {
	const owners = new Map<string, (ToolBinding & { current: boolean })[]>();
	let current = true;
	for (let i = messages.length - 1; i >= 0; i--) {
		const row = messages[i];
		if (!row || offPage(row) || row.id === "__streaming__") continue;
		if (row.role === "user") current = false;
		if (row.role && row.role !== "assistant") continue;
		for (const [id, group] of toolOccurrences(row)) {
			const entries = owners.get(id) ?? [];
			for (const { blockId, toolCallId, executionAttempt, messageId } of group)
				entries.push({ current, blockId, toolCallId, executionAttempt, messageId });
			owners.set(id, entries);
		}
	}
	return owners;
}

export function isStreamingToolPersisted(
	owners: ReturnType<typeof persistedToolOwners>,
	live: ToolBinding & { toolUseId: string },
) {
	const entries = owners.get(live.toolUseId);
	if (!entries) return false;
	let found = false;
	for (const entry of entries) {
		if (live.blockId && entry.blockId !== live.blockId) continue;
		if (
			live.toolCallId &&
			entry.toolCallId !== live.toolCallId &&
			(!live.blockId || entry.toolCallId)
		)
			continue;
		if (live.messageId && entry.messageId !== live.messageId) continue;
		if (
			live.executionAttempt != null &&
			entry.executionAttempt != null &&
			live.executionAttempt !== entry.executionAttempt
		)
			continue;
		if (!live.blockId && !live.toolCallId && !live.messageId && !entry.current) continue;
		if (found) return false;
		found = true;
	}
	return found;
}

/** Read-only publication: a checkpoint retires a DISPLAY copy, not its raw accumulator. */
export function projectStreamingMessage(
	streaming: TreeMessage | null,
	committed: readonly HandoffMessage[],
): TreeMessage | null {
	if (!streaming) return null;
	const persisted = currentTurn(committed).flatMap(
		(message) => messageBody(message) as readonly BaseContentBlock[],
	);
	// Modern ids are global, not turn coordinates. A user can interject while an
	// earlier assistant block is still active, so index the whole loaded document.
	const versions = new Map<string, BaseContentBlock>();
	for (const message of committed) {
		if (message.id === "__streaming__" || message.role !== "assistant" || offPage(message))
			continue;
		for (const block of messageBody(message) as readonly BaseContentBlock[]) {
			const identity = contentBlockIdentity(block);
			if (identity && identity.revision >= (versions.get(identity.id)?.revision ?? -1))
				versions.set(identity.id, block);
		}
	}
	const liveTools = toolOccurrences(streaming);
	const owners = liveTools.size ? persistedToolOwners(committed) : new Map();
	const retiredElements = new Set<number>();
	const retiredCalls = new Set<number>();
	for (const group of liveTools.values()) {
		for (const item of group) {
			const liveBlock = item.element?._liveToolBlockId;
			if (
				!isStreamingToolPersisted(owners, {
					toolUseId: item.toolUseId,
					toolCallId: item.toolCallId,
					executionAttempt: item.executionAttempt,
					blockId: typeof liveBlock === "string" ? liveBlock : item.blockId,
				})
			)
				continue;
			if (item.elementIndex != null) retiredElements.add(item.elementIndex);
			if (item.callIndex != null) retiredCalls.add(item.callIndex);
		}
	}
	const liveIndex = resolveLiveBlockIndex(true, streaming);
	let nextLiveIndex = -1;
	const filtered = filterRowElements(streaming, (block, index) => {
		if (block.type === "tool_use") return !retiredElements.has(index);
		if (
			block.type !== "text" &&
			block.type !== "reasoning" &&
			block.type !== "web_search" &&
			block.type !== "image_generation"
		)
			return true;
		// A text/reasoning lane is covered by its own persisted version; a provider tool
		// block by the current turn's persisted block of the same id.
		const identity = contentBlockIdentity(block);
		const exact = identity ? versions.get(identity.id) : undefined;
		const covered = identity
			? !!exact && blockSupersedes(exact, block as StreamingBlock)
			: persisted.some((candidate) => blockSupersedes(candidate, block as StreamingBlock));
		if (!covered && index === liveIndex) nextLiveIndex = index;
		return !covered;
	});
	const body = messageBody(filtered);
	if (body.length === 0) return null;
	// Filtering may have shifted the lane. Compare immutable published block objects, not indices.
	if (nextLiveIndex >= 0) nextLiveIndex = body.indexOf(messageBody(streaming)[liveIndex]);
	const toolCalls = (streaming.toolCalls ?? []).filter((_, index) => !retiredCalls.has(index));
	if (filtered === streaming && toolCalls.length === (streaming.toolCalls ?? []).length)
		return streaming;
	return { ...filtered, toolCalls, liveBlockIndex: nextLiveIndex };
}

/**
 * A live revision of an already-committed id belongs to that SAME document block.
 * The persisted input remains untouched (pagination/cache/catch-up use it as evidence).
 * Reconcile on EVERY layout build, including the commit before React's next rAF/effect.
 */
export function projectStreamingDocument(
	committed: readonly TreeMessage[],
	streaming: TreeMessage | null,
): readonly TreeMessage[] {
	if (!streaming) return committed;
	const projected = projectStreamingMessage(streaming, committed);
	if (!projected) return committed;
	const liveBlocks = messageBody(projected);
	const byId = new Map(
		liveBlocks.flatMap((block) => {
			const identity = contentBlockIdentity(block);
			return identity ? [[identity.id, block] as const] : [];
		}),
	);
	const mergedIds = new Set<string>();
	const liveIndex = resolveLiveBlockIndex(true, projected);
	const messages = committed.map((message) => {
		if (message.role !== "assistant") return message;
		let liveBlockIndex = -1;
		const merged = mapRowElements(message, (block, index) => {
			const identity = contentBlockIdentity(block);
			const live = identity ? byId.get(identity.id) : undefined;
			if (
				!identity ||
				!live ||
				live.type !== block.type ||
				(live.revision as number) <= identity.revision
			)
				return block;
			mergedIds.add(identity.id);
			if (liveBlocks[liveIndex] === live) liveBlockIndex = index;
			// Citations/translations reference the committed text, not the raw newer revision.
			const { citations: _citations, translatedText: _translated, ...base } = block;
			// Keep a long committed prefix even when the bounded raw accumulator only
			// retains its tail. The raw coordinate is never a cleaned-text length.
			if (
				typeof block.rawTextLength === "number" &&
				typeof live.textOffset === "number" &&
				live.textOffset > 0 &&
				block.rawTextLength >= live.textOffset &&
				block.rawTextLength <= live.textOffset + (live.text?.length ?? 0)
			) {
				return {
					...base,
					...live,
					text: (block.text ?? "") + (live.text ?? "").slice(block.rawTextLength - live.textOffset),
				};
			}
			return { ...base, ...live };
		});
		return merged !== message
			? {
					...merged,
					// The matched newer block belongs to this actual upstream request.
					// Older checkpoints can still carry no identity (or a configured alias).
					model: projected.model ?? message.model,
					provider: projected.provider ?? message.provider,
					liveBlockIndex,
					liveContentProjection: true,
				}
			: message;
	});
	const remaining = filterRowElements(projected, (block) => !block.id || !mergedIds.has(block.id));
	if (remaining === projected) messages.push(projected);
	else if (messageBody(remaining).length > 0)
		messages.push({
			...remaining,
			liveBlockIndex: messageBody(remaining).indexOf(liveBlocks[liveIndex]),
		});
	return messages;
}

/**
 * Keep the active lane expanded when its last delta has just become a checkpoint.
 * Empty hidden reasoning also stays live between events, even if already complete.
 */
export function projectPendingReasoning(
	messages: readonly TreeMessage[],
	active: boolean,
): readonly TreeMessage[] {
	if (!active) return messages;
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (!message || offPage(message)) continue;
		if (message.role !== "assistant") return messages;
		const blocks = messageBody(message);
		if (message.toolCalls?.length) return messages;
		if (blocks.length === 0) continue;
		const blockIndex = blocks.length - 1;
		const block = blocks[blockIndex];
		if (!block || !isReasoningBlock(block)) return messages;
		const source = block.thinking ?? block.text ?? "";
		const end = block.sealedReasoningLength;
		const openCheckpoint =
			!!end &&
			isReasoningTranslationBoundary(source, end) &&
			blockAtIndex(message, blockIndex)?.phase === "open";
		if (!openCheckpoint && (source.length || block.translatedText)) return messages;
		// A synthetic row's arrival-order stamp is authoritative: a tool event
		// can close its text lane before the tool card is published/persisted.
		if (message.id === "__streaming__" || message.liveContentProjection) return messages;
		const projected = messages.slice();
		projected[index] = {
			...message,
			liveBlockIndex: blockIndex,
			liveContentProjection: true,
		} as TreeMessage;
		return projected;
	}
	return messages;
}
