/**
 * message-segments.ts — Pre-processing layer that converts a flat message list
 * into a sequence of RenderSegments.  The renderer simply iterates segments
 * without any grouping / splitting logic of its own.
 */

import { mergeSendDeliveryTargetCount, mergeSendDeliveryTargets } from "@shared/communication-tool";
import type { FileReferenceContext } from "@shared/file-reference";
import { normalizeFileReferenceContext } from "@shared/file-reference-context";
import { messageBody, rowWithElements } from "@shared/narrator-blocks/message-blocks";
import { isEmptyReasoningBlock } from "@shared/reasoning-content";
import { appendStreamingTextPreview } from "../narrator-message-helpers";
import type { ContentBlock, NarratorMsg, ToolCallRow } from "../narrator-panel-types";
import type { ToolCallData } from "../tool-call/tool-call-data";
import { toolExecutionFallback } from "../tool-call/tool-file-target";
import { firstPopulatedInput } from "../tool-call/tool-input";
import { isNestedRow, nestedRowsByParent } from "./nested-rows";
import { scriptCallBlocks } from "./script-call-blocks";

// ---------------------------------------------------------------------------
// Legacy tool name mapping
// ---------------------------------------------------------------------------

const LEGACY_TOOL_NAMES: Record<string, string> = {
	Task: "Agent",
	CheckBackgroundTask: "TaskOutput",
	CancelBackgroundTask: "Agent",
	TaskStop: "Agent",
};

function normalizeToolName(name: string): string {
	return LEGACY_TOOL_NAMES[name] ?? name;
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** A single item inside a tool-run segment. */
export type ToolRunItem = {
	kind: "tool";
	msg: NarratorMsg;
	blockIndex: number;
	tc: ToolCallData;
	/** Rows nested under this tool call (`nested-rows.ts`). */
	nestedRows: NarratorMsg[];
	isSubagent: boolean;
	/** Window-owned identities, never written back to cached materials. */
	dedupeSuffix?: number;
	pinnedSpecTasks?: boolean;
	keepTeamCard?: boolean;
	/** A call a script made, shown after that script's own item. */
	inScript?: boolean;
};

/** A render segment — the minimal unit the renderer works with. */
export type RenderSegment = { layoutBatch?: number } & (
	| {
			kind: "message";
			msg: NarratorMsg;
			visibleBlockIndices?: number[];
	  }
	| {
			kind: "tool-run";
			items: ToolRunItem[];
			sourceMessages: NarratorMsg[];
	  }
);

// ---------------------------------------------------------------------------
// Block classification helpers (pure, no side effects)
// ---------------------------------------------------------------------------

function isVisibleContentBlock(b: ContentBlock): boolean {
	if (b.type === "text") return !!b.text?.trim();
	if (b.type === "image" || b.type === "audio" || b.type === "video") return true;
	if (b.type === "text_file" || b.type === "file_reference") return true;
	if (b.type === "web_search") return true;
	if (b.type === "image_generation") return true;
	if (b.type === "reasoning" || b.type === "thinking") return !isEmptyReasoningBlock(b);
	return false;
}

export function hasToolUse(msg: NarratorMsg): boolean {
	if (msg.role !== "assistant") return false;
	const blocks = messageBody(msg);
	return blocks.some((b: ContentBlock) => b.type === "tool_use");
}

/** True when every visible block is either tool_use or blank text. */
export function isToolOnlyMessage(msg: NarratorMsg): boolean {
	if (msg.role !== "assistant") return false;
	const blocks = messageBody(msg);
	return (
		blocks.length > 0 &&
		blocks.every(
			(b: ContentBlock) =>
				b.type === "tool_use" ||
				b.type === "reasoning" ||
				b.type === "thinking" ||
				b.type === "redacted_thinking" ||
				(b.type === "text" && !b.text?.trim()),
		)
	);
}

// ---------------------------------------------------------------------------
// Tool call resolution (from tool_use elements → ToolCallData)
// ---------------------------------------------------------------------------

function parseToolTimestamp(value: unknown): number | undefined {
	if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
	if (typeof value !== "string" || !value) return undefined;
	const timestamp = new Date(value).getTime();
	return Number.isFinite(timestamp) ? timestamp : undefined;
}

/**
 * Provider-native `web_search` blocks used to be convertible into synthetic WebSearch
 * tool calls here, behind a `nativeWebSearchAsTool` option. The Pixi renderer was the
 * only caller that ever passed it — it built its own block models instead of consuming
 * the segment adapter — and that renderer has been deleted. The vlist classifies
 * `web_search` as its own `web-search` lane (see `vlist/segment-adapter.ts`), so the
 * synthetic-tool-call path had no remaining consumer and is gone.
 */
export function resolveAllToolCallsFromMsg(msg: NarratorMsg): ToolCallData[] {
	return toolCallsOfBlocks(msg, messageBody(msg));
}

function toolCallsOfBlocks(msg: NarratorMsg, blocks: readonly ContentBlock[]): ToolCallData[] {
	const results: ToolCallData[] = [];
	for (const block of blocks) {
		if (block.type !== "tool_use") continue;
		const isEnriched = block.status !== undefined;
		const matchingTc = msg.toolCalls?.find(
			(t: ToolCallRow) =>
				t.toolUseId === (block.id ?? "") &&
				(block.tcId == null || t.id == null || t.id === block.tcId) &&
				(block.executionAttempt == null ||
					t.executionAttempt == null ||
					t.executionAttempt === block.executionAttempt),
		);
		const tc = isEnriched ? null : matchingTc;
		// Receipt facts can arrive after the enriched lifecycle snapshot. Only join
		// the matching persisted attempt, even when ordinary row fallback is disabled.
		const deliveryTc = matchingTc;
		const executionTc = toolExecutionFallback(block, matchingTc);
		// `tc` stays the ROW's field fallback, which an enriched block no longer needs. Its
		// `inputJson` is a different matter: an enriched block that lost its input (issue
		// #743) has nothing else to read, and `executionTc` already proves the row belongs
		// to this exact attempt — so the row's input stays usable here even though `tc` is
		// null for every other field.
		const inputRowTc = executionTc ? matchingTc : undefined;
		const executionAttempt =
			block.executionAttempt ?? (executionTc ? matchingTc?.executionAttempt : undefined);
		const status = block.status ?? tc?.status ?? "running";
		const createdAt = block.tcCreatedAt ?? matchingTc?.createdAt;
		const persistedStartedAt = (matchingTc as (ToolCallRow & { startedAt?: unknown }) | undefined)
			?.startedAt;
		let startedAt = parseToolTimestamp(block.startedAt) ?? parseToolTimestamp(persistedStartedAt);
		if (
			startedAt === undefined &&
			(status === "running" || status === "pending" || status === "initializing")
		) {
			startedAt =
				parseToolTimestamp(block.streamStartedAt ?? matchingTc?.streamStartedAt) ??
				parseToolTimestamp(createdAt) ??
				parseToolTimestamp(block.permissionStartedAt ?? matchingTc?.permissionStartedAt) ??
				parseToolTimestamp(block.executionStartedAt ?? matchingTc?.executionStartedAt) ??
				parseToolTimestamp(block.permissionDecidedAt ?? matchingTc?.permissionDecidedAt);
		}
		results.push({
			id: block.tcId ?? matchingTc?.id,
			executionAttempt:
				typeof executionAttempt === "number" &&
				Number.isSafeInteger(executionAttempt) &&
				executionAttempt >= 0
					? executionAttempt
					: undefined,
			toolName: normalizeToolName(block.name ?? ""),
			toolUseId: block.id,
			// 逐项取「有内容」的那一份，而不是第一个非 nullish 的：一条已完成、入参却
			// 退化成 `{}` 的调用会把后面带 file_path / pattern 的入参整份跳过，卡片就
			// 只剩工具名了（issue #743）。空对象在流式阶段仍是合法输入。
			inputJson: firstPopulatedInput(block.inputJson, inputRowTc?.inputJson, block.input),
			outputJson: block.outputJson ?? tc?.outputJson,
			status,
			durationMs: block.durationMs ?? tc?.durationMs,
			streamStartedAt: block.streamStartedAt ?? matchingTc?.streamStartedAt,
			streamCompletedAt: block.streamCompletedAt ?? matchingTc?.streamCompletedAt,
			permissionStartedAt: block.permissionStartedAt ?? matchingTc?.permissionStartedAt,
			executionStartedAt: block.executionStartedAt ?? matchingTc?.executionStartedAt,
			completedAt: block.completedAt ?? matchingTc?.completedAt,
			createdAt,
			fileNarratorId: msg.narratorId,
			executionDeviceId: block.executionDeviceId ?? executionTc?.executionDeviceId,
			executionCwd: block.executionCwd ?? executionTc?.executionCwd,
			resolvedFilePath: block.resolvedFilePath ?? executionTc?.resolvedFilePath,
			executionTarget: block.executionTarget ?? executionTc?.executionTarget,
			errorMessage: block.errorMessage ?? tc?.errorMessage,
			permissionDenyMessage: block.permissionDenyMessage ?? tc?.permissionDenyMessage,
			permissionDecisionReason: block.permissionDecisionReason ?? tc?.permissionDecisionReason,
			permissionDecidedBy: block.permissionDecidedBy ?? tc?.permissionDecidedBy,
			permissionSuggestions: block.permissionSuggestions ?? tc?.permissionSuggestions,
			startedAt,
			resultMessageId:
				(block.resultMessageId as string) ?? (tc?.resultMessageId as string) ?? undefined,
			// runtime-only fields
			_metadata: block._metadata ?? (tc as any)?._metadata,
			// runtime-only fields
			_longRunning: block._longRunning ?? (tc as any)?._longRunning,
			// runtime-only fields
			_streamingOutput: block._streamingOutput ?? (tc as any)?._streamingOutput,
			// Explicit field list, so omitting this silently drops the progress bar.
			// runtime-only fields
			_structuredProgress: block._structuredProgress ?? (tc as any)?._structuredProgress,
			// runtime-only fields
			_timeoutMs: block._timeoutMs ?? (tc as any)?._timeoutMs,
			_subagentActivity: block._subagentActivity,
			_scriptCallsOmitted: block._scriptCallsOmitted,
			// Server-derived child narrator id of a RUNNING Await-agent call. This
			// mapping is an explicit field list, so omitting it here would silently
			// drop the only source that exists before the wait returns.
			// Queued Send receipts must survive both enriched-block and row projections.
			_sendDeliveryTargets:
				block._sendDeliveryTargets || deliveryTc?._sendDeliveryTargets
					? mergeSendDeliveryTargets(
							deliveryTc?._sendDeliveryTargets ?? [],
							block._sendDeliveryTargets ?? [],
						)
					: undefined,
			_sendDeliveryTargetCount: mergeSendDeliveryTargetCount(
				deliveryTc?._sendDeliveryTargetCount,
				block._sendDeliveryTargetCount,
			),
			_awaitAgentNarratorId:
				// runtime-only fields
				block._awaitAgentNarratorId ?? (tc as any)?._awaitAgentNarratorId,
			// Companion of the id above: the session's display title, so the running
			// card can headline it before the tool's metadata exists.
			// runtime-only fields
			_awaitAgentTitle: block._awaitAgentTitle ?? (tc as any)?._awaitAgentTitle,
		});
	}
	return results;
}

/** The rows among a row's nested rows that answer the tool call `toolUseId`. */
export function nestedRowsOfTool(
	nestedRows: readonly NarratorMsg[],
	toolUseId: string | undefined,
): NarratorMsg[] {
	if (!toolUseId) return [];
	return nestedRows.filter((row) => row.parentToolUseId === toolUseId);
}

const NO_ROWS: readonly NarratorMsg[] = [];

function sameRows(left: readonly NarratorMsg[], right: readonly NarratorMsg[]): boolean {
	return left.length === right.length && left.every((row, index) => row === right[index]);
}

// ---------------------------------------------------------------------------
// segmentMessages — the core pre-processing function
// ---------------------------------------------------------------------------

export interface SegmentOptions {
	/** New-mode-only source lane preservation; absent keeps the old segmentation. */
	compactAuxiliaryContent?: boolean;
	streamingMsg?: NarratorMsg | null;
	cache?: MessageSegmentationCache;
	/** Consecutive blocks from different publications may not form a single run. */
	layoutBatch?: (messageId: string, blockIndex: number) => number;
}

type MessageAtom =
	| { lane: "content"; msg: NarratorMsg; blockIndex: number }
	| { lane: "content-whole"; msg: NarratorMsg }
	| { lane: "tool"; msg: NarratorMsg; blockIndex: number; item?: ToolRunItem };

type MessageMaterials = {
	atoms: MessageAtom[];
	toolCalls: ToolCallData[];
};

type CachedMessageMaterials = {
	compactAuxiliaryContent: boolean;
	msg: NarratorMsg;
	role: NarratorMsg["role"];
	body: readonly unknown[];
	toolCalls: NarratorMsg["toolCalls"];
	nestedRows: readonly NarratorMsg[];
	materials: MessageMaterials;
};

/**
 * Owned by one message-list coordinator, never shared globally. Direct message/
 * role/body/toolCalls/nested-row replacement invalidates automatically.
 * Nested in-place edits require invalidate(id), or invalidate()/clear() for all.
 * Only per-message materials are retained: runs are assembled afresh each time.
 */
export class MessageSegmentationCache {
	private readonly entries = new Map<string, CachedMessageMaterials>();
	private readonly maxMessages: number;
	private readonly maxAtoms: number;
	private retainedAtoms = 0;

	constructor(options: { maxMessages?: number; maxAtoms?: number } = {}) {
		this.maxMessages = options.maxMessages ?? 1024;
		this.maxAtoms = options.maxAtoms ?? 8192;
		if (
			!Number.isSafeInteger(this.maxMessages) ||
			this.maxMessages < 0 ||
			!Number.isSafeInteger(this.maxAtoms) ||
			this.maxAtoms < 0
		) {
			throw new RangeError("Message segmentation cache limits must be non-negative safe integers");
		}
	}

	get size(): number {
		return this.entries.size;
	}

	get atomCount(): number {
		return this.retainedAtoms;
	}

	clear(): void {
		this.entries.clear();
		this.retainedAtoms = 0;
	}

	invalidate(messageId?: string): void {
		if (messageId === undefined) {
			this.clear();
			return;
		}
		const entry = this.entries.get(messageId);
		if (!entry) return;
		this.retainedAtoms -= entry.materials.atoms.length;
		this.entries.delete(messageId);
	}

	/** Internal to segmentMessages; exposed for coordinator-independent ownership. */
	getMaterials(
		msg: NarratorMsg,
		nestedRows: readonly NarratorMsg[] = NO_ROWS,
		compactAuxiliaryContent = false,
	): MessageMaterials {
		const entry = this.entries.get(msg.id);
		if (
			entry &&
			entry.compactAuxiliaryContent === compactAuxiliaryContent &&
			entry.msg === msg &&
			entry.role === msg.role &&
			entry.body === messageBody(msg) &&
			entry.toolCalls === msg.toolCalls &&
			sameRows(entry.nestedRows, nestedRows)
		) {
			return entry.materials;
		}

		// A same-id replacement must release the previous version even if the new
		// materials exceed the budget and therefore cannot be retained.
		this.invalidate(msg.id);
		const materials = buildMessageMaterials(msg, nestedRows, compactAuxiliaryContent);
		if (
			msg.id !== "__streaming__" &&
			this.entries.size < this.maxMessages &&
			this.retainedAtoms + materials.atoms.length <= this.maxAtoms
		) {
			this.entries.set(msg.id, {
				compactAuxiliaryContent,
				msg,
				role: msg.role,
				body: messageBody(msg),
				toolCalls: msg.toolCalls,
				nestedRows,
				materials,
			});
			this.retainedAtoms += materials.atoms.length;
		}
		return materials;
	}

	prune(messages: NarratorMsg[]): void {
		const activeIds = new Set(messages.map((msg) => msg.id));
		for (const id of this.entries.keys()) {
			if (!activeIds.has(id)) this.invalidate(id);
		}
	}
}

type VisualLane = "content" | "tool";

function classifyBlock(b: ContentBlock, compactAuxiliaryContent: boolean): VisualLane | null {
	if (b.type === "tool_use") return "tool";
	// Keep the physical context lane before the grouper classifies mixed messages.
	if (compactAuxiliaryContent && (b.type === "system_injection" || b.type === "knowledge_hint"))
		return "content";
	if (isVisibleContentBlock(b)) return "content";
	return null;
}

function isEpochMarker(msg: NarratorMsg): boolean {
	const head = messageBody(msg)[0];
	return !!head && typeof head === "object" && (head as { type?: unknown }).type === "epoch";
}

function buildMessageMaterials(
	msg: NarratorMsg,
	nestedRows: readonly NarratorMsg[] = NO_ROWS,
	compactAuxiliaryContent = false,
): MessageMaterials {
	const atoms: MessageAtom[] = [];
	const materials: MessageMaterials = { atoms, toolCalls: [] };
	// A history envelope is an addressable row even for an assistant with no blocks.
	if (msg.historyFallback) {
		atoms.push({ lane: "content-whole", msg });
		return materials;
	}
	if (msg.role !== "assistant") {
		// An epoch marker records what the model's request is rebuilt from; it is not part
		// of the conversation and has nothing to show.
		if (msg.role === "system" && isEpochMarker(msg)) return materials;
		atoms.push({ lane: "content-whole", msg });
		return materials;
	}

	const blocks = messageBody(msg);
	let hasTools = false;
	for (let bi = 0; bi < blocks.length; bi++) {
		const lane = classifyBlock(blocks[bi], compactAuxiliaryContent);
		if (lane === "content") atoms.push({ lane: "content", msg, blockIndex: bi });
		else if (lane === "tool") {
			atoms.push({ lane: "tool", msg, blockIndex: bi });
			hasTools = true;
		}
	}
	if (atoms.length === 0 && blocks.length > 0) {
		atoms.push({ lane: "content-whole", msg });
	}

	if (hasTools) {
		materials.toolCalls = resolveAllToolCallsFromMsg(msg);
		// The resolver emits one record per tool_use in block order. A provider
		// retry may reuse its id, but must not reuse the first block's ledger row.
		let toolIndex = 0;
		const itemOf = (blockIndex: number, tc: ToolCallData): ToolRunItem => {
			const toolRows = nestedRowsOfTool(nestedRows, tc.toolUseId);
			return {
				kind: "tool",
				msg,
				blockIndex,
				tc,
				nestedRows: toolRows,
				isSubagent:
					tc.toolName === "Agent" ||
					tc.toolName === "Task" ||
					tc.toolName === "Send" ||
					!!tc._subagentActivity ||
					toolRows.length > 0,
			};
		};
		materials.atoms = atoms.flatMap((atom) => {
			if (atom.lane !== "tool") return atom;
			const tc = materials.toolCalls[toolIndex++];
			if (!tc) return atom;
			atom.item = itemOf(atom.blockIndex, tc);
			// What a script did is shown as the calls it made, each like any other call.
			const calls = scriptCallBlocks(msg, tc.id);
			if (!calls.length) return atom;
			return [
				atom,
				...toolCallsOfBlocks(msg, calls).map((call): MessageAtom => ({
					...atom,
					item: { ...itemOf(atom.blockIndex, call), inScript: true },
				})),
			];
		});
	}
	return materials;
}

export function segmentMessages(
	messages: NarratorMsg[],
	opts: SegmentOptions = {},
): RenderSegment[] {
	const { streamingMsg, cache } = opts;
	const compactAuxiliaryContent = opts.compactAuxiliaryContent === true;

	const effectiveMessages = streamingMsg != null ? [...messages, streamingMsg] : messages;
	const nestedByParent = nestedRowsByParent(messages);
	const atoms: MessageAtom[] = [];
	for (let index = 0; index < effectiveMessages.length; index++) {
		const msg = effectiveMessages[index];
		// A nested row is read through its parent's tool call, never on its own.
		if (isNestedRow(msg)) continue;
		// The approved plan is shown by the following compact. Decide on the
		// assembled window, not in transport: dropping the preceding canonical
		// message on one page but not another breaks positioning and replay.
		if (msg.role === "assistant" && !msg.historyFallback) {
			let next = index + 1;
			while (next < effectiveMessages.length && isNestedRow(effectiveMessages[next])) next++;
			const following = effectiveMessages[next];
			if (
				following?.role === "system" &&
				// A later page or live compact cannot retire an already displayed call.
				opts.layoutBatch?.(msg.id, 0) === opts.layoutBatch?.(following.id, 0) &&
				messageBody(following).some((block) => block.type === "compact" && block.subtype === "plan")
			) {
				const body = messageBody(msg);
				if (
					body.some((block) => block.type === "tool_use") &&
					body.every(
						(block) =>
							(block.type === "tool_use" && block.name === "ExitPlanMode") ||
							(block.type === "text" && !block.text?.trim()),
					)
				)
					continue;
			}
		}
		const nestedRows = nestedByParent.get(msg.id) ?? NO_ROWS;
		const materials = cache
			? cache.getMaterials(msg, nestedRows, compactAuxiliaryContent)
			: buildMessageMaterials(msg, nestedRows, compactAuxiliaryContent);
		// Do not spread arbitrarily large block lists into a function call.
		for (const atom of materials.atoms) atoms.push(atom);
	}

	const segments: RenderSegment[] = [];

	let ai = 0;
	while (ai < atoms.length) {
		const atom = atoms[ai];
		const layoutBatch = opts.layoutBatch?.(
			atom.msg.id,
			atom.lane === "content-whole" ? 0 : atom.blockIndex,
		);
		const boundary = layoutBatch === undefined ? undefined : { layoutBatch };

		if (atom.lane === "content-whole") {
			segments.push({ kind: "message", msg: atom.msg, ...boundary });
			ai++;
			continue;
		}

		if (atom.lane === "content") {
			const msg = atom.msg;
			const indices: number[] = [atom.blockIndex];
			let aj = ai + 1;
			while (aj < atoms.length) {
				const next = atoms[aj];
				if (
					next.lane === "content" &&
					next.msg === msg &&
					opts.layoutBatch?.(msg.id, next.blockIndex) === layoutBatch
				) {
					indices.push(next.blockIndex);
					aj++;
				} else {
					break;
				}
			}
			segments.push({ kind: "message", msg, visibleBlockIndices: indices, ...boundary });
			ai = aj;
			continue;
		}

		// tool → start a tool-run
		const items: ToolRunItem[] = [];
		const sourceMessagesSet = new Set<NarratorMsg>();

		while (ai < atoms.length) {
			const cur = atoms[ai];
			if (cur.lane === "tool" && opts.layoutBatch?.(cur.msg.id, cur.blockIndex) === layoutBatch) {
				if (cur.item) {
					items.push(cur.item);
					sourceMessagesSet.add(cur.msg);
				}
				ai++;
			} else {
				break;
			}
		}

		if (items.length > 0) {
			segments.push({
				kind: "tool-run",
				items,
				sourceMessages: [...sourceMessagesSet],
				...boundary,
			});
		}
	}

	cache?.prune(effectiveMessages);
	return segments;
}

// ---------------------------------------------------------------------------
// Streaming message builder
// ---------------------------------------------------------------------------

// Module-level cache for tool-use block reference stability.
// During streaming, buildStreamingMsg is called on every frame.
// topLevelStreamingChunks creates new block objects each time (via
// upsertStreamingToolBlock's [...prevBlocks] spread), even when the
// underlying data hasn't changed.  By caching per toolUseId and
// reusing the old reference when data is shallowly equal, we prevent
// unnecessary re-renders of ToolCallCard components that would
// otherwise receive new prop object references every frame.
const MAX_TOOL_BLOCK_CACHE_ENTRIES = 256;
const toolBlockCache = new Map<string, ContentBlock>();

function trimToolBlockCache() {
	while (toolBlockCache.size > MAX_TOOL_BLOCK_CACHE_ENTRIES) {
		const oldestKey = toolBlockCache.keys().next().value;
		if (oldestKey === undefined) return;
		toolBlockCache.delete(oldestKey);
	}
}

/** Reset the tool-use block reference cache (between tests). */
export function clearToolBlockCache(): void {
	toolBlockCache.clear();
}

function stabilizeToolUseBlock(block: ContentBlock): ContentBlock {
	const id = block.id;
	if (!id || block.type !== "tool_use") return block;

	const cached = toolBlockCache.get(id);
	if (cached && shallowBlockEqual(cached, block)) {
		toolBlockCache.delete(id);
		toolBlockCache.set(id, cached);
		return cached;
	}
	toolBlockCache.set(id, block);
	trimToolBlockCache();
	return block;
}

// Shallow comparison of tool_use blocks for reference stability.
// Note: `input` uses reference equality (===). This is safe because
// upsertStreamingToolBlock creates block.input as {} once on creation
// and never mutates it — streaming input updates go to toolCalls[].inputJson
// instead.  If this invariant is ever broken, upgrade to a shallow input
// comparison (e.g. shallowEqual(a.input, b.input)).
function shallowBlockEqual(a: ContentBlock, b: ContentBlock): boolean {
	return a.type === b.type && a.id === b.id && a.name === b.name && a.input === b.input;
}

/** A streaming block tracked in temporal order (by event arrival / provider output order). */
export type StreamingBlock =
	| {
			type: "reasoning";
			/** The element this lane streams, its revision, and the raw characters before `text`. */
			id: string;
			revision: number;
			textOffset: number;
			outputIndex?: number;
			text: string;
	  }
	| {
			type: "web_search";
			id: string;
			status: string;
			query?: string;
			queries?: string[];
			outputIndex?: number;
	  }
	| {
			type: "image_generation";
			id: string;
			status: string;
			error?: string;
			errorCode?: string;
			revisedPrompt?: string;
			result?: string;
			partialImageIndex?: number;
			partialSavedPath?: string;
			savedPath?: string;
			width?: number;
			height?: number;
			outputIndex?: number;
	  }
	| {
			type: "text";
			text: string;
			id: string;
			revision: number;
			textOffset: number;
			outputIndex?: number;
			fileReferenceContext?: FileReferenceContext | null;
	  };

/** Read a streaming block's provider output index, if any. */
export function getStreamingBlockOutputIndex(block: StreamingBlock): number | undefined {
	return "outputIndex" in block && typeof block.outputIndex === "number"
		? block.outputIndex
		: undefined;
}

/**
 * Find the array index at which a new streaming block with the given output
 * index should be inserted so blocks stay ordered by provider output index.
 * Blocks without an output index always append to the end.
 */
export function findStreamingInsertIndex(
	blocks: StreamingBlock[],
	outputIndex: number | undefined,
): number {
	if (outputIndex == null) return blocks.length;
	for (let i = 0; i < blocks.length; i++) {
		const currentOrder = getStreamingBlockOutputIndex(blocks[i]);
		if (currentOrder != null && currentOrder > outputIndex) return i;
	}
	return blocks.length;
}

export type StreamingWebSearchBlock = Extract<StreamingBlock, { type: "web_search" }>;
export type StreamingImageGenerationBlock = Extract<StreamingBlock, { type: "image_generation" }>;

export interface StreamingWebSearchUpdate {
	id: string;
	status: string;
	query?: string;
	queries?: string[];
	outputIndex?: number;
}

export interface StreamingImageGenerationUpdate {
	id: string;
	status: string;
	error?: string;
	errorCode?: string;
	revisedPrompt?: string;
	result?: string;
	partialImageIndex?: number;
	partialSavedPath?: string;
	savedPath?: string;
	width?: number;
	height?: number;
	outputIndex?: number;
}

function replaceOrInsertStreamingBlock(
	blocks: StreamingBlock[],
	idx: number,
	next: StreamingBlock,
) {
	if (idx === -1) {
		blocks.splice(findStreamingInsertIndex(blocks, getStreamingBlockOutputIndex(next)), 0, next);
		return;
	}

	const current = blocks[idx];
	const currentOrder = getStreamingBlockOutputIndex(current);
	const nextOrder = getStreamingBlockOutputIndex(next);
	if (currentOrder === nextOrder) {
		blocks[idx] = next;
		return;
	}

	blocks.splice(idx, 1);
	blocks.splice(findStreamingInsertIndex(blocks, nextOrder), 0, next);
}

export function upsertStreamingWebSearchBlock(
	blocks: StreamingBlock[],
	update: StreamingWebSearchUpdate,
): void {
	if (!update.id) return;
	const idx = blocks.findIndex((block) => block.type === "web_search" && block.id === update.id);
	const existing = idx === -1 ? null : blocks[idx];
	const next: StreamingWebSearchBlock = {
		...(existing?.type === "web_search" ? existing : {}),
		type: "web_search",
		id: update.id,
		status: update.status,
	};
	if (update.query !== undefined) next.query = update.query;
	if (update.queries !== undefined) next.queries = update.queries;
	if (update.outputIndex !== undefined) next.outputIndex = update.outputIndex;
	replaceOrInsertStreamingBlock(blocks, idx, next);
}

export function upsertStreamingImageGenerationBlock(
	blocks: StreamingBlock[],
	update: StreamingImageGenerationUpdate,
): void {
	if (!update.id) return;
	const idx = blocks.findIndex(
		(block) => block.type === "image_generation" && block.id === update.id,
	);
	const existing = idx === -1 ? null : blocks[idx];
	const next: StreamingImageGenerationBlock = {
		...(existing?.type === "image_generation" ? existing : {}),
		type: "image_generation",
		id: update.id,
		status: update.status,
	};
	if (update.error !== undefined) next.error = update.error;
	if (update.errorCode !== undefined) next.errorCode = update.errorCode;
	if (update.revisedPrompt !== undefined) next.revisedPrompt = update.revisedPrompt;
	if (update.result !== undefined) next.result = update.result;
	if (update.partialImageIndex !== undefined) next.partialImageIndex = update.partialImageIndex;
	if (update.partialSavedPath !== undefined) next.partialSavedPath = update.partialSavedPath;
	if (update.savedPath !== undefined) next.savedPath = update.savedPath;
	if (update.width !== undefined) next.width = update.width;
	if (update.height !== undefined) next.height = update.height;
	if (update.outputIndex !== undefined) next.outputIndex = update.outputIndex;
	replaceOrInsertStreamingBlock(blocks, idx, next);
}

/** Locate an existing streaming block matching a snapshot block's identity. */
function findMatchingStreamingBlockIndex(
	blocks: StreamingBlock[],
	incoming: StreamingBlock,
): number {
	return blocks.findIndex((b) => b.type === incoming.type && b.id === incoming.id);
}

/** A snapshot's text/reasoning lane names its element, revision and raw offset. */
function isExactLane(block: StreamingBlock): boolean {
	if (block.type !== "text" && block.type !== "reasoning") return true;
	return (
		typeof block.id === "string" &&
		block.id.length > 0 &&
		Number.isSafeInteger(block.revision) &&
		Number.isSafeInteger(block.textOffset)
	);
}

/**
 * Merge a server streaming snapshot into the live streaming blocks in place.
 *
 * A snapshot can arrive slightly after a realtime delta on the same subscription
 * (e.g. right after reconnect / a second message-layer subscriber mounts). Blindly
 * replacing the live blocks would let the UI regress to a shorter/older value, so
 * this fills gaps and refreshes web_search / image_generation state while keeping
 * whichever text/reasoning is already longer. Returns true when anything changed.
 */
export function mergeStreamingSnapshotBlocks(
	blocks: StreamingBlock[],
	snapshotBlocks: StreamingBlock[],
): boolean {
	let changed = false;
	for (const incoming of snapshotBlocks) {
		if (!isExactLane(incoming)) continue;
		const idx = findMatchingStreamingBlockIndex(blocks, incoming);
		if (idx === -1) {
			const next = { ...incoming };
			if (next.type === "text" || next.type === "reasoning") {
				const rawLength = next.text.length;
				next.text = appendStreamingTextPreview("", next.text);
				next.textOffset += rawLength - next.text.length;
			}
			blocks.splice(
				findStreamingInsertIndex(blocks, getStreamingBlockOutputIndex(incoming)),
				0,
				next,
			);
			changed = true;
			continue;
		}
		const existing = blocks[idx];
		if (
			(existing.type === "text" && incoming.type === "text") ||
			(existing.type === "reasoning" && incoming.type === "reasoning")
		) {
			// A legacy/missed first delta may have no provenance. Only fill an absent
			// field from the server snapshot; explicit null never falls back to live defaults.
			if (
				existing.type === "text" &&
				incoming.type === "text" &&
				existing.fileReferenceContext === undefined &&
				incoming.fileReferenceContext !== undefined
			) {
				existing.fileReferenceContext = normalizeFileReferenceContext(
					incoming.fileReferenceContext,
				);
				changed = true;
			}
			// Snapshots are exact versions, including shorter corrected bodies.
			if (incoming.revision <= existing.revision) {
				// A delta may precede its reconnect snapshot. Revision guards the
				// suffix; raw offsets let an older snapshot restore its missing prefix.
				const start = incoming.textOffset;
				const currentStart = existing.textOffset;
				if (start < currentStart && start + incoming.text.length >= currentStart) {
					const end = currentStart + existing.text.length;
					const prefix = incoming.text.slice(0, currentStart - start);
					const text = appendStreamingTextPreview(prefix, existing.text);
					if (text !== existing.text) {
						existing.text = text;
						existing.textOffset = end - text.length;
						changed = true;
					}
				}
				continue;
			}
			existing.text = appendStreamingTextPreview("", incoming.text);
			existing.textOffset = incoming.textOffset + incoming.text.length - existing.text.length;
			existing.revision = incoming.revision;
			changed = true;
		} else {
			// web_search / image_generation: adopt the fresher snapshot status/fields.
			blocks[idx] = { ...existing, ...incoming };
			changed = true;
		}
	}
	return changed;
}

export function buildStreamingMsg(opts: {
	model?: string;
	provider?: string;
	streamingBlocks?: StreamingBlock[] | null;
	toolChunksMsg?: NarratorMsg | null;
	narratorId: string;
	/**
	 * Which text/reasoning lane last received a delta, as an index into
	 * `streamingBlocks`, or -1 when the model has moved on to tool calls.
	 *
	 * Only the accumulator sees the real ARRIVAL order, and it is the order that
	 * decides liveness: this builder always appends the tool cards after the text
	 * lanes, so a reasoning block's array position cannot tell a finished run from
	 * one the model reopened after a tool call. Absent → the consumer falls back to
	 * the positional rule (see @shared/pretext-layout/streaming-live-blocks).
	 */
	liveBlockIndex?: number;
}): NarratorMsg | null {
	const { streamingBlocks, toolChunksMsg, narratorId, liveBlockIndex } = opts;

	const hasStreamingBlocks = !!streamingBlocks && streamingBlocks.length > 0;
	const hasToolChunks = !!toolChunksMsg;

	if (!hasStreamingBlocks && !hasToolChunks) return null;

	const blocks: ContentBlock[] = [];

	if (hasStreamingBlocks) {
		for (const sb of streamingBlocks) {
			if (sb.type === "reasoning") {
				blocks.push({
					type: "reasoning",
					id: sb.id,
					text: sb.text,
					outputIndex: sb.outputIndex,
					revision: sb.revision,
					textOffset: sb.textOffset,
				} as ContentBlock);
			} else if (sb.type === "web_search") {
				blocks.push({
					type: "web_search",
					id: sb.id,
					status: sb.status,
					query: sb.query,
					queries: sb.queries,
				} as ContentBlock);
			} else if (sb.type === "image_generation") {
				blocks.push({
					type: "image_generation",
					id: sb.id,
					status: sb.status,
					error: sb.error,
					errorCode: sb.errorCode,
					revisedPrompt: sb.revisedPrompt,
					result: sb.result,
					partialImageIndex: sb.partialImageIndex,
					partialSavedPath: sb.partialSavedPath,
					savedPath: sb.savedPath,
					width: sb.width,
					height: sb.height,
				} as ContentBlock);
			} else if (sb.type === "text") {
				blocks.push({
					type: "text",
					id: sb.id,
					text: sb.text,
					revision: sb.revision,
					textOffset: sb.textOffset,
					outputIndex: sb.outputIndex,
					...(sb.fileReferenceContext !== undefined
						? { fileReferenceContext: normalizeFileReferenceContext(sb.fileReferenceContext) }
						: {}),
				} as ContentBlock);
			}
		}
	}

	if (toolChunksMsg) {
		const chunkBlocks = messageBody(toolChunksMsg);
		for (const raw of chunkBlocks) {
			blocks.push(stabilizeToolUseBlock(raw));
		}
	}

	const row = {
		id: "__streaming__",
		narratorId,
		...(opts.model !== undefined ? { model: opts.model } : {}),
		...(opts.provider !== undefined ? { provider: opts.provider } : {}),
		parentToolUseId: null,
		role: "assistant",
		contentText: null,
		toolCalls: toolChunksMsg?.toolCalls ?? [],
		createdAt: toolChunksMsg?.createdAt ?? new Date().toISOString(),
		// Text/reasoning blocks are emitted first and in the same order as
		// `streamingBlocks`, so the accumulator's index carries over unchanged.
		...(liveBlockIndex != null ? { liveBlockIndex } : {}),
	} as Omit<NarratorMsg, "blocks">;
	return rowWithElements(row, blocks);
}
