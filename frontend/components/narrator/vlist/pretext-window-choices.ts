import { messageBody } from "@shared/narrator-blocks/message-blocks";
import { usesStructuredReasoning } from "@shared/pretext-layout/reasoning-segments";
import { STREAMING_MESSAGE_ID } from "@shared/pretext-layout/streaming-live-blocks";
import type { MessageSegmentationCache, RenderSegment } from "../message/message-segments";
import { isNestedRow } from "../message/nested-rows";
import type { ContentBlock, NarratorMsg } from "../narrator-panel-types";
import {
	type ActivityInput,
	type ActivityReasoningInput,
	isRoundHeadMessage,
} from "../trace/render-units";
import type { BuildPretextDocumentLayoutOptions } from "./pretext-document-layout";
import type { BuiltPretextLayoutManifest } from "./pretext-layout-manifest";
import {
	type AdapterContentBlock,
	isConnectableCardSpec,
	type PublishedCardFrame,
	restoredReasoningSteps,
} from "./segment-adapter";
import { chipKeyOf, TEAM_TOOL_NAME } from "./team-conversation-transform";
import { settledQuestionRows } from "./vlist-question-receipts";
import { isSpecTasksToolCall } from "./vlist-spec-tasks-pin";

/** A batch is a group of blocks FIRST displayed together, not a transport page.
 * It can keep the usual folds inside it, but a later batch cannot extend its
 * traces, retire its visible plan call, or change its action cards' chrome. */
interface BlockChoice {
	type: string;
	id?: string;
	ledgerId?: string;
	batch: number;
	occurrence: number;
	pinned?: boolean;
	keepTeamCard?: boolean;
	/** Visible rows kept in a warm trace's leading 'earlier' control. */
	visibleSuffix?: number;
	/** Original body preference and step range, not a copy of the run text. */
	restoredSteps?: { count: number; offset: number; runId?: string };
}

interface WindowChoices {
	narratorId: string | undefined;
	lod: BuildPretextDocumentLayoutOptions["lod"];
	batch: number;
	blocks: Map<string, BlockChoice[]>;
	nextOccurrence: Map<string, number>;
	recent: Set<string>;
	finished: Set<string>;
	frames: Map<string, PublishedCardFrame>;
	/** First published outcome, not the latest inbox state. Missing means open. */
	settledRows: Map<string, string>;
}

// A coordinator's material cache is invalidated on every non-streaming build.
// Choices are independent of that cache's hits: keep only current-window ids and
// scalars, never a body, tool payload, measured result or previous window chain.
const committed = new WeakMap<MessageSegmentationCache, WindowChoices>();

/** Retire a document, not mere preparation or measurement caches. */
export function resetWindowChoices(owner: MessageSegmentationCache): void {
	committed.delete(owner);
}

function matches(choice: BlockChoice, block: ContentBlock): boolean {
	return (
		choice.type === block.type &&
		choice.id === block.id &&
		(!choice.ledgerId || !block.tcId || choice.ledgerId === block.tcId)
	);
}

function sameWindow(messages: readonly NarratorMsg[], previous: WindowChoices): boolean {
	let count = 0;
	for (const msg of messages) {
		if (msg.id === STREAMING_MESSAGE_ID || isNestedRow(msg)) continue;
		const blocks = messageBody(msg);
		const old = previous.blocks.get(msg.id);
		if (!old || old.length !== blocks.length) return false;
		// A live projection can replace a persisted row object for each token.
		// Compare lightweight identity fields only; no payload hashing or cloning.
		for (let i = 0; i < blocks.length; i++) if (!matches(old[i], blocks[i])) return false;
		count++;
	}
	return count === previous.blocks.size;
}

function captureWindow(
	messages: readonly NarratorMsg[],
	options: BuildPretextDocumentLayoutOptions,
	previous: WindowChoices | undefined,
): WindowChoices {
	// Backend and team mode can arrive after first paint. Only an explicit
	// LOD change reselects defaults. The first row can belong to a fork's
	// ancestor, so scope by the coordinator, never the storage owner.
	const { layoutNarratorId: narratorId, lod } = options;
	if (previous?.narratorId !== narratorId) previous = undefined;
	const defaults = previous?.lod === lod ? previous : undefined;
	// Delta-only builds reuse the entire snapshot. In particular, don't re-run
	// recency classification, allocate block maps or serialize bodies per token.
	if (defaults && sameWindow(messages, defaults)) return defaults;
	const recent = options.recentMessageIds ?? options.resolveRecentMessageIds?.(messages);
	// Only inspect persisted receipts when the window changes, never per token.
	const settled = settledQuestionRows(messages, narratorId);
	const next: WindowChoices = {
		narratorId,
		lod,
		batch: (previous?.batch ?? 0) + 1,
		blocks: new Map(),
		nextOccurrence: new Map(),
		recent: new Set([STREAMING_MESSAGE_ID]),
		finished: new Set(),
		frames: defaults?.frames ?? new Map(),
		settledRows: new Map(),
	};
	let lastRoundHead = -1;
	// A warm snapshot may have a missing block *within* an envelope too.
	// Negative batches are private to this first paint (-1 is the live tail).
	let restoredBatch = -2;
	for (const [index, msg] of messages.entries()) {
		if (msg.id === STREAMING_MESSAGE_ID || isNestedRow(msg)) continue;
		if (isRoundHeadMessage(msg)) lastRoundHead = index;
		if (defaults?.blocks.has(msg.id) ? defaults.recent.has(msg.id) : !recent || recent.has(msg.id))
			next.recent.add(msg.id);
		const old = previous?.blocks.get(msg.id);
		// An answer appended after the question was displayed must not shrink it.
		// A fresh row can use an answer already present in the same history batch.
		for (const call of msg.toolCalls ?? []) {
			if (call.toolName !== "AskUserQuestion" || !call.id) continue;
			const status = defaults?.blocks.has(msg.id)
				? defaults.settledRows.get(call.id)
				: settled.get(call.id);
			if (status) next.settledRows.set(call.id, status);
		}
		const choices: BlockChoice[] = [];
		next.blocks.set(msg.id, choices);
		let moved: Map<string, BlockChoice[]> | undefined;
		for (const [i, block] of messageBody(msg).entries()) {
			const { type, id } = block;
			let prior = old?.[i];
			if (!moved && prior && old && !matches(prior, block)) {
				// A checkpoint may insert blocks before a previous one in the same
				// message. Index only the unmatched suffix, once, in source order.
				moved = new Map();
				for (let j = old.length - 1; j >= i; j--) {
					const entry = old[j];
					const key = entry.ledgerId ?? entry.id;
					if (!key) continue;
					const owners = moved.get(key) ?? [];
					owners.push(entry);
					moved.set(key, owners);
				}
			}
			if (moved) {
				const key = block.tcId ?? id;
				prior = key ? moved.get(key)?.pop() : undefined;
				if (prior && !matches(prior, block)) prior = undefined;
			}
			// Allocate before grouping and measurement. A prepended retry gets a new
			// ordinal even if it now appears before the original. Discard counters
			// when their last occurrence leaves this window. Keep ids across LODs.
			let occurrence = 0;
			if (
				id &&
				(block.type === "tool_use" || block.type === "reasoning" || block.type === "thinking")
			) {
				const identity = type === "tool_use" ? `tool_use:${id}` : `reasoning:${id}`;
				const cursor =
					next.nextOccurrence.get(identity) ?? previous?.nextOccurrence.get(identity) ?? 0;
				occurrence = prior?.occurrence ?? cursor;
				next.nextOccurrence.set(identity, prior ? cursor : cursor + 1);
			}
			const choice = (defaults && prior) || {
				type,
				id,
				ledgerId: block.tcId,
				occurrence,
				// Full-text choices are reader-owned and survive LOD changes. Only
				// the visual cut and publication batches are reselected.
				restoredSteps: prior?.restoredSteps,
				batch: options.isolateRestoredRows ? restoredBatch-- : next.batch,
			};
			choices.push(choice);
		}
	}
	if (options.lod === 1) {
		for (const [index, msg] of messages.entries()) {
			if (!next.blocks.has(msg.id)) continue;
			if (defaults?.blocks.has(msg.id) ? defaults.finished.has(msg.id) : index < lastRoundHead)
				next.finished.add(msg.id);
		}
	}
	return next;
}

export function prepareWindowChoices(
	messages: readonly NarratorMsg[],
	options: BuildPretextDocumentLayoutOptions,
) {
	const owner = options.segmentationCache;
	if (!owner) return undefined;
	const previous = committed.get(owner);
	const next = captureWindow(messages, options, previous);
	const restoring =
		!!options.isolateRestoredRows && (!previous || previous.narratorId !== next.narratorId);
	return {
		frames: next.frames.size ? next.frames : undefined,
		settledRows: next.settledRows,
		recent: next.recent,
		finished: next.finished,
		restoring,
		// The logical grouper already removed invisible text and separated
		// auxiliary rows, cards and answers. Never infer runs from raw adjacency.
		captureReasoningRuns(items: readonly ActivityInput[]) {
			if (!restoring) return;
			for (let end = items.length; end > 0;) {
				const last = items[end - 1];
				if (last.kind !== "reasoning" || !last.stableKeyOffset) {
					end--;
					continue;
				}
				const first = end - 1 - last.stableKeyOffset;
				const choices = next.blocks.get(last.msg.id);
				// stableKeyOffset is the offset within this grouper-owned run.
				const run = items.slice(first, end) as ActivityReasoningInput[];
				end = first;
				if (!choices) continue;
				const head = choices[run[0].blockIndex];
				if (!head) continue;
				const owners = usesStructuredReasoning(last.msg.model)
					? restoredReasoningSteps(run.map((item) => item.block as unknown as AdapterContentBlock))
							.owners
					: undefined;
				let offset = 0;
				for (const [i, item] of run.entries()) {
					const choice = choices[item.blockIndex];
					choice.batch = head.batch;
					if (!owners) continue;
					const start = offset;
					while (owners[offset] === i) offset++;
					choice.restoredSteps = { count: offset - start, offset: start, runId: head.id };
				}
			}
		},
		// Only the hidden prefix shares a fold control. The visible blocks retain
		// their own batches, so inserting B between A and C cannot resize either.
		shareFold(items: readonly { msg: NarratorMsg; blockIndex: number }[], visibleSuffix?: number) {
			if (!restoring) return;
			const first = items[0];
			const prefix = next.blocks.get(first.msg.id)?.[first.blockIndex];
			if (!prefix) return;
			let remaining = visibleSuffix;
			for (let i = items.length - 1; i >= 0; i--) {
				const item = items[i];
				const choice = next.blocks.get(item.msg.id)?.[item.blockIndex];
				if (!choice) continue;
				choice.batch = prefix.batch;
				if (remaining == null) continue;
				choice.visibleSuffix = Math.min(remaining, choice.restoredSteps?.count ?? remaining);
				remaining -= choice.visibleSuffix;
			}
		},
		visibleSuffix: (messageId: string, index: number) =>
			next.blocks.get(messageId)?.[index]?.visibleSuffix,
		restoredSteps: (messageId: string, index: number) =>
			next.blocks.get(messageId)?.[index]?.restoredSteps,
		layoutBatch: (messageId: string, index: number) =>
			next.blocks.get(messageId)?.[index]?.batch ?? (messageId === STREAMING_MESSAGE_ID ? -1 : 0),
		occurrence: (messageId: string, index: number) =>
			next.blocks.get(messageId)?.[index]?.occurrence,
		applyToolChoices(segments: RenderSegment[]) {
			// Pin by the actual occurrence, not just the provider id. A retry may
			// target an unrelated file; an older page must not unpin prior cards.
			let seekLatest = options.pinLatestSpecTasks !== false;
			for (let s = segments.length - 1; s >= 0; s--) {
				const seg = segments[s];
				if (seg.kind !== "tool-run") continue;
				for (let i = seg.items.length - 1; i >= 0; i--) {
					const item = seg.items[i];
					const choice = next.blocks.get(item.msg.id)?.[item.blockIndex];
					const fresh =
						choice &&
						next !== previous &&
						(choice.batch === next.batch || options.isolateRestoredRows);
					let pinnedSpecTasks = choice?.pinned;
					if (
						seekLatest &&
						(next !== previous || !choice) &&
						item.tc.toolUseId &&
						isSpecTasksToolCall(item.tc.toolName, item.tc.inputJson)
					) {
						seekLatest = false;
						if (fresh) choice.pinned = true;
						if (fresh || !choice) pinnedSpecTasks = true;
					}
					if (fresh && item.tc.toolName === TEAM_TOOL_NAME) {
						// Don't let deferred team labels or an adjacent call settling
						// replace an already displayed card with a different chip.
						choice.keepTeamCard =
							!options.teamConversation ||
							chipKeyOf(item, { hasPendingPermission: options.resolveHasPendingPermission }) ===
								null;
					}
					// The coordinator already retired exact hand-off twins. A live
					// namesake that survived owns the next ordinal, without consuming
					// it on every token. Its persisted version will claim that ordinal.
					const dedupeSuffix = choice
						? choice.occurrence
						: next.nextOccurrence.get(`tool_use:${item.tc.toolUseId}`);
					if (!pinnedSpecTasks && !dedupeSuffix && !choice?.keepTeamCard) continue;
					seg.items[i] = {
						...item,
						keepTeamCard: choice?.keepTeamCard,
						pinnedSpecTasks,
						dedupeSuffix: dedupeSuffix || undefined,
					};
				}
			}
		},
		// Publish only once the matching manifest and measurements succeeded.
		commit({ items, manifest }: BuiltPretextLayoutManifest) {
			if (previous === next && !options.teamConversation) return;
			const frames = new Map<string, PublishedCardFrame>();
			for (const [index, { spec }] of items.entries()) {
				if (!isConnectableCardSpec(spec)) continue;
				if (manifest.items[index]?.sourceMessageIds[0] === STREAMING_MESSAGE_ID) continue;
				frames.set(
					spec.key,
					!spec.opts?.inRun ? "standalone" : spec.opts.isLast ? "last" : "joined",
				);
			}
			committed.set(owner, { ...next, frames });
		},
	};
}
