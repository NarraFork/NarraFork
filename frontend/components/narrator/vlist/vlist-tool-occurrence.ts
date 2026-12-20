import type { BaseContentBlock, ToolCallRecord, TreeMessage } from "@frontend/lib/api/types";
import {
	messageBlocks,
	messageBody,
	type MessageBodySource,
} from "@shared/narrator-blocks/message-blocks";
import { isLiveToolStatusRegression } from "@shared/tool-row-status";

export interface ToolBinding {
	blockId?: string | null;
	toolCallId?: string | null;
	executionAttempt?: number;
	messageId?: string;
}

/** One provider id may identify several calls, even inside a single assistant message. */
export interface ToolOccurrence extends ToolBinding {
	toolUseId: string;
	element?: BaseContentBlock;
	elementIndex?: number;
	call?: ToolCallRecord;
	callIndex?: number;
}

type ToolMessage = MessageBodySource & { id?: unknown; toolCalls?: unknown };

function uniqueOccurrences(items: ToolOccurrence[], field: "blockId" | "toolCallId") {
	const index = new Map<string, ToolOccurrence | null>();
	for (const item of items) {
		const id = item[field];
		if (id) index.set(id, index.has(id) ? null : item);
	}
	return index;
}

/** Join the two carriers by ledger PK, or by provider id only for a one-to-one legacy pair. */
export function toolOccurrences(message: ToolMessage): Map<string, ToolOccurrence[]> {
	const groups = new Map<string, ToolOccurrence[]>();
	const messageId = typeof message.id === "string" ? message.id : undefined;
	function group(id: string, index = groups) {
		const entries = index.get(id) ?? [];
		index.set(id, entries);
		return entries;
	}
	for (const block of messageBlocks(message)) {
		for (const [offset, element] of (block.elements as readonly BaseContentBlock[]).entries()) {
			if (element?.type !== "tool_use" || !element.id) continue;
			group(element.id).push({
				messageId,
				toolUseId: element.id,
				blockId: block.named ? block.id : undefined,
				toolCallId: element.tcId,
				executionAttempt:
					typeof element.executionAttempt === "number" ? element.executionAttempt : undefined,
				element,
				elementIndex: block.from + offset,
			});
		}
	}
	if (!Array.isArray(message.toolCalls) || !message.toolCalls.length) return groups;
	const calls = new Map<string, ToolOccurrence[]>();
	for (const [callIndex, call] of (message.toolCalls as ToolCallRecord[]).entries()) {
		if (!call?.toolUseId) continue;
		group(call.toolUseId, calls).push({
			messageId,
			toolUseId: call.toolUseId,
			toolCallId: call.id,
			executionAttempt: call.executionAttempt,
			call,
			callIndex,
		});
	}
	for (const [id, rows] of calls) {
		const elements = group(id);
		const oneToOne = elements.length === 1 && rows.length === 1;
		const byPk = uniqueOccurrences(elements, "toolCallId");
		for (const row of rows) {
			const element = oneToOne ? elements[0] : row.toolCallId && byPk.get(row.toolCallId);
			if (!element || element.call || conflicts(element, row)) {
				elements.push(row);
				continue;
			}
			element.call = row.call;
			element.callIndex = row.callIndex;
			element.toolCallId ??= row.toolCallId;
			element.executionAttempt ??= row.executionAttempt;
		}
	}
	return groups;
}

function conflicts(a: ToolBinding, b: ToolBinding): boolean {
	return !!(
		(a.blockId && b.blockId && a.blockId !== b.blockId) ||
		(a.toolCallId && b.toolCallId && a.toolCallId !== b.toolCallId) ||
		(a.executionAttempt != null &&
			b.executionAttempt != null &&
			a.executionAttempt !== b.executionAttempt)
	);
}

/** A new block/ledger/attempt cannot inherit a prior call's terminal output or activity. */
export function matchToolSnapshot(previous: ToolMessage, incoming: ToolMessage) {
	const before = toolOccurrences(previous);
	const elements = new Map<number, BaseContentBlock>();
	const calls = new Map<number, ToolCallRecord>();
	const retainedCalls = new Set<number>();
	const after = toolOccurrences(incoming);
	// Sparse text projections omit tool aggregates and do not reassign any ids.
	for (const [id, entries] of before) {
		if (!after.has(id))
			for (const item of entries) if (item.callIndex != null) retainedCalls.add(item.callIndex);
	}
	for (const [id, next] of after) {
		const prior = before.get(id);
		if (!prior) continue;
		const simple = prior.length === 1 && next.length === 1;
		const blocks = simple ? undefined : uniqueOccurrences(prior, "blockId");
		const ledger = simple ? undefined : uniqueOccurrences(prior, "toolCallId");
		for (const item of next) {
			const old = simple
				? prior[0]
				: (ledger?.get(item.toolCallId ?? "") ?? blocks?.get(item.blockId ?? ""));
			if (!old || conflicts(old, item)) continue;
			if (old.element && item.elementIndex != null) elements.set(item.elementIndex, old.element);
			if (old.call && item.callIndex != null) calls.set(item.callIndex, old.call);
			if (old.callIndex != null) retainedCalls.add(old.callIndex);
		}
	}
	return { elements, calls, retainedCalls };
}

export function occurrenceStatus(item: ToolOccurrence): string | undefined {
	const fromBlock = item.element?.status;
	const fromCall = item.call?.status;
	return isLiveToolStatusRegression(fromCall, fromBlock) ? fromCall : (fromBlock ?? fromCall);
}

/** A supplied block is authoritative; it must contain this very tool, not just share its row. */
export function matchingToolOccurrences(
	messages: readonly TreeMessage[],
	toolUseId: string,
	binding: ToolBinding = {},
) {
	const found: (ToolOccurrence & { messageIndex: number })[] = [];
	for (const [messageIndex, message] of messages.entries()) {
		if (!message || (binding.messageId && message.id !== binding.messageId)) continue;
		if (
			!messageBody(message).some((block) => block?.type === "tool_use" && block.id === toolUseId) &&
			!message.toolCalls?.some((call) => call.toolUseId === toolUseId)
		)
			continue;
		for (const item of toolOccurrences(message).get(toolUseId) ?? []) {
			if (conflicts(item, binding)) continue;
			if (binding.blockId && item.blockId !== binding.blockId) continue;
			if (binding.toolCallId && !binding.blockId && item.toolCallId !== binding.toolCallId)
				continue;
			found.push({ ...item, messageIndex });
		}
	}
	return found;
}
