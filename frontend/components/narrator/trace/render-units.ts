/**
 * render-units.ts — Group render segments into render-units for the L1/L2
 * unified activity fold. Pure logic (no React / no heavy imports) so it stays
 * unit-testable outside the Vite/bundler environment.
 *
 * At L1/L2, reasoning blocks and adjacent tool-run segments merge into activity
 * render-units (rendered as shared CollapsibleTrace blocks), while visible answer
 * content remains in chronological position. At L3+ the mapping is the identity —
 * rendering is byte-for-byte unchanged.
 *
 * ── Why LIVE content folds here too ─────────────────────────────────────────
 *
 * Streaming reasoning and in-flight tools used to be excluded from the fold
 * ("streaming stays live, never folded"), so at L1/L2 they rendered as FULL cards
 * and then, the instant they persisted, were replaced by trace rows. That swap is
 * not a style change, it is a change of element identity: a card is a bordered
 * Paper whose icon is a 16px chip at x=10 (card padding), a row is a borderless
 * 18.8px line whose icon is a 14px chip at x=18 (chevron slot + gap). Nothing is
 * shared, so React necessarily unmounts one and mounts the other and the reader
 * sees the icon jump 8px sideways and shrink, with the frame vanishing under it.
 *
 * Folding live content the same way removes the swap instead of trying to animate
 * it: a tool's row key is `tool-<toolUseId>`, which is IDENTICAL on both sides of
 * the hand-off (the same id `dropPersistedStreamingTools` matches on), so the
 * persisted row reuses the live row's DOM node and the transition is a no-op —
 * only the shimmer stops and the status glyph settles. Reasoning rows are keyed by
 * their ordinal inside the unit for the same reason (see `stableKeyBase`).
 *
 * A tool AWAITING A PERMISSION DECISION folds too. It used to be the one exception
 * (its approve/deny form needs a full card), which made a single call change
 * component TWICE: row → standalone card when the request landed, card → row when
 * the decision did — each swap a different element at a different height, with the
 * card also growing once the real form painted. It now stays the SAME trace row and
 * the adapter drills it open onto its card while the request is live, so the form
 * rides the drill-down's own transition (see `adaptActivityItems`' pinned-open rows).
 */

import { isCommunicationTool, shouldShowCommunicationBubble } from "@shared/communication-tool";
import { messageBody } from "@shared/narrator-blocks/message-blocks";
import { TOOL_NOTICE_BLOCK_TYPES } from "@shared/narrator-rounds";
import { isPreferOpenTool } from "@shared/prefer-open-tool";
import { auxiliaryContentViews } from "@shared/pretext-layout/auxiliary-content";
import type { RenderSegment, ToolRunItem } from "../message/message-segments";
import type { ContentBlock, NarratorMsg } from "../narrator-panel-types";
import { isReasoningBlock } from "./reasoning-segments";

/** Id of the synthetic live row (mirrors buildStreamingMsg / STREAMING_MESSAGE_ID). */
const STREAMING_MESSAGE_ID = "__streaming__";

/** One reasoning block folded into the trace. */
export interface ActivityReasoningInput {
	kind: "reasoning";
	msg: NarratorMsg;
	blockIndex: number;
	block: ContentBlock;
	/**
	 * Hand-off-stable key base for this reasoning RUN, assigned by
	 * `groupRenderUnits` as an ordinal within the activity unit.
	 *
	 * Row keys must not derive from `msg.id`: a live run owns the synthetic
	 * `__streaming__` id and inherits a real one when the turn persists, so an
	 * id-derived key changes at the hand-off and React rebuilds a row whose content
	 * only settled — the icon/frame jump this whole fold exists to remove. The
	 * ordinal is identical on both sides, so the row keeps its DOM node.
	 */
	stableKeyBase?: string;
	/** This block's offset inside its run (rows of one run share `stableKeyBase`). */
	stableKeyOffset?: number;
}

/** One tool call folded into the trace. */
export interface ActivityToolInput {
	kind: "tool";
	msg: NarratorMsg;
	blockIndex: number;
	tc: ToolRunItem["tc"];
	/**
	 * True when this call is an Agent/Task/Send-style subagent invocation.
	 *
	 * The vlist adapter reads it to render the row's drill-down as a SUBAGENT card
	 * rather than the generic tool card.
	 */
	isSubagent?: boolean;
	/** A call a script made (see `ToolRunItem.inScript`). */
	inScript?: boolean;
	/**
	 * Disambiguator for a REPEATED tool-use id within one unit.
	 *
	 * A provider retry can put the same id in two persisted messages, which are two
	 * real calls the reader must both see. Their row keys would otherwise be identical
	 * (`tool-<id>`) and, since trace rows are absolutely positioned, they would paint
	 * on top of each other. Absent for the overwhelmingly common single-occurrence
	 * case, so normal rows keep their hand-off-stable key unchanged.
	 */
	dedupeSuffix?: number;
}

export interface ActivityAuxiliaryInput {
	kind: "auxiliary";
	msg: NarratorMsg;
	blockIndex: number;
	sourceIndices: number[];
	block: ContentBlock;
	source: string;
}

/**
 * One assistant TEXT block folded into a finished round at L1 (see
 * `groupRenderUnits`' `foldFinishedRounds`). Only plain text blocks fold this way;
 * any other visible content (images, files, search results) keeps its place.
 *
 * One row per SOURCE block, never a join of several: each block carries its own
 * citations (offsets relative to that block) and its own captured file-reference
 * context, and the adapter renders the row from the block itself.
 */
export interface ActivityTextInput {
	kind: "text";
	msg: NarratorMsg;
	blockIndex: number;
	/** The block's raw text (the adapter projects citations from the block). */
	text: string;
}

export type ActivityInput =
	ActivityReasoningInput | ActivityToolInput | ActivityAuxiliaryInput | ActivityTextInput;

/**
 * Marks an activity unit as the L1 fold of one FINISHED round: everything between
 * the round's opening message and its final reply. Absent on every other unit.
 */
export interface RoundFoldInfo {
	/** From the round's opening message to its last message, when both are stamped. */
	durationMs?: number;
}

export type RenderUnit =
	| { kind: "segment"; seg: RenderSegment }
	| {
			kind: "activity";
			items: ActivityInput[];
			sourceMessages: NarratorMsg[];
			sourceSegments: RenderSegment[];
			roundFold?: RoundFoldInfo;
	  };

export type ToolRunLodGroup =
	| { kind: "active"; item: ToolRunItem; index: number }
	| { kind: "folded"; items: ToolRunItem[]; startIndex: number };

/** True when a single tool item is mid-flight (running / pending / initializing). */
export function isActiveToolItem(item: ToolRunItem): boolean {
	const s = item.tc.status;
	return s === "running" || s === "pending" || s === "initializing";
}

/**
 * True when a tool item IS the most recent spec://tasks.json call, identified by
 * the shared `latestSpecTasksToolUseId` rule (the same id the task-board spinner
 * keys on). Such a card is kept fully expanded at every LOD — see
 * `groupToolRunItemsForLod`'s second parameter.
 */
export function isLatestSpecTasksToolItem(
	item: ToolRunItem,
	latestSpecTasksToolUseId: string | null | undefined,
): boolean {
	return latestSpecTasksToolUseId != null && item.tc.toolUseId === latestSpecTasksToolUseId;
}

/**
 * Split a mixed tool run into chronological low-LOD groups. Completed tools are
 * folded in contiguous batches, while active tools remain standalone at their
 * original positions. This prevents the live card from jumping above earlier
 * completed calls when the run is partially folded.
 *
 * `latestSpecTasksToolUseId` (optional) keeps the latest tasks.json call's card
 * out of the fold exactly like an active tool: it stays a standalone full card at
 * its original position. Omitted by the chunked path, which folds every completed
 * call as before.
 *
 * Prefer-open tools (AskUserQuestion) stay standalone at every LOD: their
 * options/form is operational content the reader must see or answer, not activity
 * noise to re-open via a drill-down.
 */
export function groupToolRunItemsForLod(
	items: ToolRunItem[],
	latestSpecTasksToolUseId?: string | null,
	opts?: {
		compactAuxiliaryContent?: boolean;
		resolveQuestionStatus?: (toolUseId: string | undefined) => string | undefined;
	},
): ToolRunLodGroup[] {
	const groups: ToolRunLodGroup[] = [];
	let pendingFolded: ToolRunItem[] = [];
	let pendingStartIndex = 0;

	const flushFolded = () => {
		if (pendingFolded.length === 0) return;
		groups.push({ kind: "folded", items: pendingFolded, startIndex: pendingStartIndex });
		pendingFolded = [];
	};

	for (let index = 0; index < items.length; index++) {
		const item = items[index];
		if (
			shouldShowCommunicationBubble(item.tc, opts?.compactAuxiliaryContent === true) ||
			(item.isSubagent && (!opts?.compactAuxiliaryContent || !isCommunicationTool(item.tc))) ||
			isActiveToolItem(item) ||
			isPreferOpenTool(item.tc, {
				...opts,
				questionStatus: opts?.resolveQuestionStatus?.(item.tc.toolUseId),
			}) ||
			isLatestSpecTasksToolItem(item, latestSpecTasksToolUseId)
		) {
			flushFolded();
			groups.push({ kind: "active", item, index });
			continue;
		}
		if (pendingFolded.length === 0) pendingStartIndex = index;
		pendingFolded.push(item);
	}
	flushFolded();
	return groups;
}

type MessageActivityPart =
	| { kind: "reasoning"; items: ActivityInput[] }
	| { kind: "content"; segment: Extract<RenderSegment, { kind: "message" }> };

/**
 * 这条消息是不是「一轮的开始」（与后端 `server/services/narrator-rounds.ts` 的判据对应）。
 *
 * 这里只有 msg 可看（spec 还没产出），所以按 role + origin + 首块类型判断：
 *   - 真人写的：`origin` 为 null / undefined / "user"；
 *   - 子代理派发的任务：`role="user"` + `origin="assistant"`。
 * `origin="system"` 的系统注入（silent_progress / review 启动）不是轮首 ——
 * 它们仍是同一轮里的动作，继续并入 activity。
 * 可选工具的加载 / 卸载通知不带 origin，按块类型排除：它照常显示，但不开始新的一轮。
 */
export function isRoundHeadMessage(msg: NarratorMsg): boolean {
	if (msg.role !== "user") return false;
	const type = messageBody(msg)[0]?.type;
	if (TOOL_NOTICE_BLOCK_TYPES.some((notice) => notice === type)) return false;
	const origin = (msg as { origin?: unknown }).origin;
	if (origin === null || origin === undefined || origin === "user") return true;
	return origin === "assistant";
}

/**
 * Split a completed assistant message segment into chronological reasoning and
 * visible-content runs. `message-segments` intentionally groups adjacent content
 * blocks, so a segment may contain both reasoning and answer text. Low LOD must
 * absorb the reasoning blocks without moving or hiding the surrounding text.
 */
function splitMessageSegmentForActivity(
	seg: Extract<RenderSegment, { kind: "message" }>,
	compactAuxiliaryContent = false,
): MessageActivityPart[] | null {
	// ⚠️ 「轮首」消息**不能**被吸进 activity 单元：一旦被折进折叠组，顶层 spec 序列
	// 里就没有轮首了，导航轨跳不到它（实测 LOD ≤2 的子代理会话里派发任务那条
	// 消息整条消失）。
	//
	// 判据与后端轮次索引一致，但这里只能看 msg（还没有 spec）：
	//   - 真人写的（origin 为 null/undefined/"user"）；
	//   - 子代理派发的任务（role=user + origin="assistant"）。
	// `origin="system"` 的系统注入（silent_progress 等）不是轮首，仍照旧并入 activity。
	if (isRoundHeadMessage(seg.msg)) return null;
	const blocks = messageBody(seg.msg);
	const sourceIndices = seg.visibleBlockIndices ?? blocks.map((_, i) => i);
	const indices = compactAuxiliaryContent
		? [...sourceIndices].sort((a, b) => a - b)
		: sourceIndices;
	const auxiliary = compactAuxiliaryContent ? auxiliaryContentViews(seg.msg, indices) : [];
	const views = new Map(auxiliary.map((view) => [view.blockIndex, view]));
	const owned = new Set(auxiliary.flatMap((view) => view.sourceIndices));
	const hasReasoning =
		seg.msg.role === "assistant" &&
		indices.some((bi) => blocks[bi] && isReasoningBlock(blocks[bi]));
	if (!hasReasoning && auxiliary.length === 0) return null;

	const parts: MessageActivityPart[] = [];
	let pendingActivity: ActivityInput[] = [];
	let pendingContentIndices: number[] = [];
	const flushActivity = () => {
		if (pendingActivity.length === 0) return;
		parts.push({ kind: "reasoning", items: pendingActivity });
		pendingActivity = [];
	};
	const flushContent = () => {
		if (pendingContentIndices.length === 0) return;
		parts.push({
			kind: "content",
			segment: { ...seg, visibleBlockIndices: pendingContentIndices },
		});
		pendingContentIndices = [];
	};
	for (const blockIndex of indices) {
		const block = blocks[blockIndex];
		const view = views.get(blockIndex);
		if (view) {
			flushContent();
			flushActivity();
			pendingActivity.push({
				kind: "auxiliary",
				msg: seg.msg,
				...view,
				block: view.block as ContentBlock,
			});
			flushActivity();
		} else if (owned.has(blockIndex)) {
		} else if (seg.msg.role === "assistant" && block && isReasoningBlock(block)) {
			flushContent();
			pendingActivity.push({ kind: "reasoning", msg: seg.msg, blockIndex, block });
		} else {
			flushActivity();
			pendingContentIndices.push(blockIndex);
		}
	}
	flushActivity();
	flushContent();
	return parts;
}

/**
 * True when ONE tool item must keep its full card instead of folding into the
 * activity trace.
 *
 * Running / streaming tools DO fold (that is what makes the hand-off invisible —
 * see the module header), and so does a tool blocked on a permission decision: the
 * adapter drills its row open onto the card that hosts the form, so it no longer
 * needs to leave the trace. These kinds keep their cards:
 *  - subagent calls, whose task details stay visible at every LOD;
 *  - prefer-open tools (AskUserQuestion), whose options/form must stay on screen
 *    at low LOD and default-expand without a drill-down;
 *  - the most recent spec://tasks.json call, when the caller passes its tool-use
 *    id via `keepToolUseIds` (the vlist pins that card expanded at every LOD —
 *    the task board is the narrator's live working state).
 */
function isKeptToolItem(
	item: ToolRunItem,
	keepToolUseIds?: ReadonlySet<string>,
	compactAuxiliaryContent = false,
	resolveQuestionStatus?: (toolUseId: string | undefined) => string | undefined,
): boolean {
	// A launch receipt must not replace a live delegation card with a trace row.
	const subagentKept =
		item.isSubagent && (!compactAuxiliaryContent || !isCommunicationTool(item.tc));
	if (
		subagentKept ||
		shouldShowCommunicationBubble(item.tc, compactAuxiliaryContent) ||
		isPreferOpenTool(item.tc, {
			compactAuxiliaryContent,
			questionStatus: resolveQuestionStatus?.(item.tc.toolUseId),
		})
	)
		return true;
	const toolUseId = item.tc.toolUseId;
	return (
		item.pinnedSpecTasks === true ||
		(!!toolUseId && keepToolUseIds != null && keepToolUseIds.has(toolUseId))
	);
}

type ToolRunActivityPart = {
	/** `keep` renders as its own tool-run segment; `fold` joins the activity trace. */
	kind: "fold" | "keep";
	items: ToolRunItem[];
};

/**
 * Split a tool-run into chronological foldable / kept stretches.
 *
 * ⚠️ Per ITEM, not per segment. Excluding the whole run because ONE of its calls
 * must keep its card is what made a low LOD look like it had swallowed a tool: the
 * excluded run then reached the adapter as a plain tool-run, where L1/L2 collapse
 * its remaining completed calls into a `tool-run-count` — a bare "tool calls ×2"
 * line that names nothing. The same calls fold into the activity trace as NAMED
 * rows when no sibling is pinned, so the pin was silently downgrading its
 * neighbours from readable rows to an anonymous number.
 *
 * Source order survives the split: the caller emits the parts in sequence and
 * flushes the pending trace before a kept part, so a kept card stays exactly
 * between the calls that preceded and followed it.
 */
function splitToolRunForActivity(
	items: ToolRunItem[],
	keepToolUseIds?: ReadonlySet<string>,
	compactAuxiliaryContent = false,
	resolveQuestionStatus?: (toolUseId: string | undefined) => string | undefined,
): ToolRunActivityPart[] {
	const parts: ToolRunActivityPart[] = [];
	for (const item of items) {
		const kind: ToolRunActivityPart["kind"] = isKeptToolItem(
			item,
			keepToolUseIds,
			compactAuxiliaryContent,
			resolveQuestionStatus,
		)
			? "keep"
			: "fold";
		const last = parts[parts.length - 1];
		// Contiguous items of the same fate share one part, so a kept batch renders as
		// one run (keeping its in-run frame) and a foldable batch is absorbed at once.
		if (last && last.kind === kind) last.items.push(item);
		else parts.push({ kind, items: [item] });
	}
	return parts;
}

/**
 * The segment's own `sourceMessages`, narrowed to the messages a PART's items
 * belong to, in the segment's original order.
 *
 * Order matters: the activity unit's key and the L5 recency window are both read
 * off this list, and the renderer addresses a unit by its first message id.
 */
function sourceMessagesForPart(
	part: ToolRunActivityPart,
	sourceMessages: NarratorMsg[],
): NarratorMsg[] {
	const owners = new Set(part.items.map((item) => item.msg));
	const narrowed = sourceMessages.filter((msg) => owners.has(msg));
	// A part whose messages are not listed on the segment (defensive: the segmenter
	// always lists them) still reports its own owners rather than an empty list.
	if (narrowed.length > 0) return narrowed;
	const fallback: NarratorMsg[] = [];
	for (const msg of owners) {
		if (msg) fallback.push(msg);
	}
	return fallback;
}

/**
 * Tool-use ids owned by a PERSISTED (non-synthetic) message in these segments.
 *
 * Mirrors what `dropPersistedStreamingTools` does for the accumulator, but for the
 * fold: it is the set whose synthetic duplicates are redundant. Cheap — one pass over
 * the tool-run segments, which the caller is about to walk anyway.
 */
function collectPersistedFoldToolUseIds(segments: RenderSegment[]): ReadonlySet<string> {
	const ids = new Set<string>();
	for (const seg of segments) {
		if (seg.kind !== "tool-run") continue;
		for (const item of seg.items) {
			const toolUseId = item.tc.toolUseId;
			if (toolUseId && item.msg?.id !== STREAMING_MESSAGE_ID) ids.add(toolUseId);
		}
	}
	return ids;
}

/** Fold a tool-run segment into tool activity items. */
function toolItemsFromToolRunSegment(
	seg: Extract<RenderSegment, { kind: "tool-run" }>,
): ActivityInput[] {
	return seg.items.map((it) => ({
		kind: "tool" as const,
		msg: it.msg,
		blockIndex: it.blockIndex,
		tc: it.tc,
		...(it.dedupeSuffix ? { dedupeSuffix: it.dedupeSuffix } : {}),
		// Drill-down shape depends on it: the vlist adapter renders a subagent row's
		// card with the subagent-card measure/render pair, and it can only know the
		// row is one if the flag survives the fold.
		isSubagent: it.isSubagent,
		...(it.inScript ? { inScript: true } : {}),
	}));
}

/**
 * Text-only content parts fold into a finished round, one row per text block;
 * anything else stays visible (null).
 */
function textItemsFromContentPart(
	segment: Extract<RenderSegment, { kind: "message" }>,
): ActivityTextInput[] | null {
	if (segment.msg.role !== "assistant") return null;
	const blocks = messageBody(segment.msg);
	const indices = segment.visibleBlockIndices ?? blocks.map((_, i) => i);
	const items: ActivityTextInput[] = [];
	for (const blockIndex of indices) {
		const block = blocks[blockIndex];
		if (!block || block.type !== "text") return null;
		const text = typeof block.text === "string" ? block.text : "";
		if (text.trim().length === 0) continue;
		items.push({ kind: "text", msg: segment.msg, blockIndex, text });
	}
	return items.length > 0 ? items : null;
}

/**
 * The visible parts of a message segment, in order, for the round-fold pre-pass and
 * walk: the same split `groupRenderUnits` applies, with a plain message (no reasoning,
 * no auxiliary content) counted as one content part. Round heads have none.
 */
function messagePartsForRoundFold(
	seg: Extract<RenderSegment, { kind: "message" }>,
	compactAuxiliaryContent: boolean | undefined,
): MessageActivityPart[] | null {
	// An envelope is neither foldable process text nor evidence of a final reply.
	if (seg.msg.historyFallback || isRoundHeadMessage(seg.msg)) return null;
	const parts = splitMessageSegmentForActivity(seg, compactAuxiliaryContent);
	if (parts) return parts;
	if (seg.msg.role !== "assistant") return null;
	return [{ kind: "content", segment: seg }];
}

function createdAtMs(msg: NarratorMsg | undefined): number | undefined {
	const raw = (msg as { createdAt?: unknown } | undefined)?.createdAt;
	if (typeof raw !== "string" && typeof raw !== "number") return undefined;
	const ms = typeof raw === "number" ? raw : Date.parse(raw);
	return Number.isFinite(ms) ? ms : undefined;
}

interface RoundFoldPlan {
	/** Round number of each segment (0 = before the first round head). */
	roundOf: number[];
	/** Rounds that are over: a later round has started. */
	isFinished: (round: number) => boolean;
	/** Segment index holding each finished round's final reply. */
	finalSegment: Map<number, number>;
	info: Map<number, RoundFoldInfo>;
}

/**
 * Which rounds fold and where each one's final reply sits.
 *
 * A round is FINISHED once a later round head exists, so the latest round — the one
 * the narrator may still be working on — never folds, and a round only folds at the
 * moment the reader sends the next message. The final reply is the round's last
 * visible assistant content part; it stays on screen while everything before it in
 * the round (reasoning, tools, and the text written between them) folds.
 */
function planRoundFold(
	segments: RenderSegment[],
	compactAuxiliaryContent: boolean | undefined,
): RoundFoldPlan {
	const roundOf: number[] = [];
	const heads: NarratorMsg[] = [];
	const lastMessage = new Map<number, NarratorMsg>();
	const finalSegment = new Map<number, number>();
	let round = 0;
	for (const [index, seg] of segments.entries()) {
		if (seg.kind === "message" && isRoundHeadMessage(seg.msg)) {
			round++;
			heads[round] = seg.msg;
		}
		roundOf.push(round);
		if (seg.kind === "message") {
			lastMessage.set(round, seg.msg);
			const parts = messagePartsForRoundFold(seg, compactAuxiliaryContent);
			if (parts?.some((part) => part.kind === "content")) finalSegment.set(round, index);
		} else {
			const last = seg.sourceMessages[seg.sourceMessages.length - 1];
			if (last) lastMessage.set(round, last);
		}
	}
	const lastRound = round;
	const info = new Map<number, RoundFoldInfo>();
	for (let r = 0; r < lastRound; r++) {
		const start = createdAtMs(heads[r]);
		const end = createdAtMs(lastMessage.get(r));
		info.set(r, start != null && end != null && end >= start ? { durationMs: end - start } : {});
	}
	return { roundOf, isFinished: (r) => r < lastRound, finalSegment, info };
}

/**
 * Group segments into render-units. At L1/L2 (`enabled`), reasoning runs and
 * adjacent tool-run segments — INCLUDING live ones — merge into activity units.
 * Visible answer content and user messages remain plain segment units and preserve
 * their chronological positions.
 *
 * A tool that must keep its full card (a subagent / communication / prefer-open call,
 * or one named in `keepToolUseIds`) is split out ON ITS OWN, as a one-item tool-run segment at its
 * original position; its siblings still fold. See `splitToolRunForActivity` for why
 * excluding the whole run instead made a low LOD lose a call entirely.
 *
 * Item order is preserved and item-level keys are stable ACROSS THE HAND-OFF:
 * tools key on `toolUseId` (identical live and persisted), reasoning on its
 * ordinal within the unit (`stableKeyBase`) rather than on the owning message id,
 * which changes from `__streaming__` to a real id when the turn is stored. That
 * stability is what lets React keep one DOM node for a row whose content merely
 * settled — and what a future animated LOD transition needs to pair rows against
 * their full-card counterparts.
 */
export function groupRenderUnits(
	segments: RenderSegment[],
	enabled: boolean,
	opts?: {
		keepToolUseIds?: ReadonlySet<string>;
		compactAuxiliaryContent?: boolean;
		resolveQuestionStatus?: (toolUseId: string | undefined) => string | undefined;
		/**
		 * L1 only: fold each FINISHED round's process — reasoning, tools and the text
		 * written between them — into one activity unit, leaving the round's opening
		 * message and its final reply on screen. See `planRoundFold`.
		 */
		foldFinishedRounds?: boolean;
		/** When present, only messages from rounds finished at first publication fold. */
		finishedMessageIds?: ReadonlySet<string>;
		/** Coordinator already reconciled live tools by ledger/block occurrence. */
		toolsProjected?: boolean;
	},
): RenderUnit[] {
	// Communication bubbles keep their shape across streaming hand-off at EVERY LOD.
	// Retire only synthetic twins; persisted retries remain distinct occurrences.
	// A projected live retry can share its provider id with an unrelated
	// historical call. Never second-guess exact ownership with a bare id.
	if (!opts?.toolsProjected) {
		const persistedCommunicationIds = new Set<string>();
		for (const seg of segments) {
			if (seg.kind !== "tool-run") continue;
			for (const item of seg.items) {
				if (
					item.msg?.id !== STREAMING_MESSAGE_ID &&
					item.tc.toolUseId &&
					isCommunicationTool(item.tc)
				) {
					persistedCommunicationIds.add(item.tc.toolUseId);
				}
			}
		}
		if (persistedCommunicationIds.size > 0) {
			segments = segments.flatMap<RenderSegment>((seg) => {
				if (seg.kind !== "tool-run") return [seg];
				const items = seg.items.filter(
					(item) =>
						item.msg?.id !== STREAMING_MESSAGE_ID ||
						!item.tc.toolUseId ||
						!persistedCommunicationIds.has(item.tc.toolUseId),
				);
				if (items.length === seg.items.length) return [seg];
				return items.length === 0
					? []
					: [
							{
								...seg,
								items,
								sourceMessages: sourceMessagesForPart({ kind: "keep", items }, seg.sourceMessages),
							},
						];
			});
		}
	}
	if (!enabled) return segments.map((seg) => ({ kind: "segment", seg }));

	// Tool-use ids that a PERSISTED message already owns, collected over the whole
	// document before folding begins.
	//
	// Resolving the hand-off per unit is not sufficient: visible answer text flushes
	// the unit, so the persisted copy and the still-live synthetic one can land in two
	// DIFFERENT traces. Rows in separate traces are not React siblings, so that case
	// does not overlap — it lists the same call twice, which is quieter and worse.
	// A document-wide set settles it wherever the boundary happens to fall.
	const persistedToolUseIds = opts?.toolsProjected
		? undefined
		: collectPersistedFoldToolUseIds(segments);
	const roundPlan = opts?.foldFinishedRounds
		? planRoundFold(segments, opts.compactAuxiliaryContent)
		: null;
	/** Set while the pending unit collects a finished round's process. */
	let pendingRoundFold: RoundFoldInfo | undefined;

	const units: RenderUnit[] = [];
	let pending: ActivityInput[] = [];
	let pendingMessages: NarratorMsg[] = [];
	let pendingSegments: RenderSegment[] = [];
	/** Reasoning runs absorbed into the CURRENT unit, for `stableKeyBase`. */
	let pendingReasoningRuns = 0;
	const pendingToolCounts = new Map<string, number>();
	const pendingOwners = new Set<NarratorMsg>();

	const flush = () => {
		if (pending.length === 0) {
			pendingRoundFold = undefined;
			return;
		}
		units.push({
			kind: "activity",
			items: pending,
			sourceMessages: pendingMessages,
			sourceSegments: pendingSegments,
			...(pendingRoundFold ? { roundFold: pendingRoundFold } : {}),
		});
		pending = [];
		pendingMessages = [];
		pendingSegments = [];
		pendingReasoningRuns = 0;
		pendingToolCounts.clear();
		pendingOwners.clear();
		pendingRoundFold = undefined;
	};
	/**
	 * Absorb items into the current unit, collapsing the HAND-OFF pair of a tool.
	 *
	 * The hand-off has a window in which both copies of a tool exist: the persisted
	 * message has landed but `dropPersistedStreamingTools` has not yet retired the
	 * synthetic row for the same id. Before live content folded, the two lived in
	 * separate specs and `buildPretextLayoutManifest` disambiguated them (`#dup1`).
	 * Inside one trace there is no such guard, so both rows were emitted with the
	 * identical key `tool-<id>` — and because trace rows are absolutely positioned at
	 * their measured offsets, they painted ON TOP OF EACH OTHER.
	 *
	 * The PERSISTED copy wins: it carries the settled status, the real message id (so
	 * selection and the row menus work) and the final output. Keeping the synthetic one
	 * instead would make a finished call look like it were still running.
	 *
	 * ⚠️ Scoped to a synthetic/persisted PAIR on purpose. A provider RETRY can legally
	 * put the same tool-use id in two different persisted messages, and those are two
	 * real calls the reader must both see — collapsing them would hide history. They
	 * keep distinct row keys via `dedupeSuffix` instead.
	 */
	const absorb = (items: ActivityInput[], msgs: NarratorMsg[], seg: RenderSegment) => {
		for (const item of items) {
			if (item.kind === "tool" && item.tc.toolUseId) {
				const toolUseId = item.tc.toolUseId;
				const incomingIsSynthetic = item.msg?.id === STREAMING_MESSAGE_ID;
				// A synthetic copy whose tool is ALREADY persisted anywhere in the document
				// is redundant, wherever the two landed relative to a unit boundary.
				if (incomingIsSynthetic && persistedToolUseIds?.has(toolUseId)) continue;
				// The document-wide persisted set above already handles synthetic
				// twins in either order. Never recount the whole pending trace per
				// item, or renumber the window's previously assigned occurrences.
				if (seg.layoutBatch !== undefined) {
					pending.push(item);
					continue;
				}
				const count = pendingToolCounts.get(toolUseId) ?? 0;
				pendingToolCounts.set(toolUseId, count + 1);
				pending.push(count > 0 ? { ...item, dedupeSuffix: count } : item);
				continue;
			}
			pending.push(item);
		}
		pendingSegments.push(seg);
		for (const m of msgs) {
			if (!pendingOwners.has(m)) {
				pendingOwners.add(m);
				pendingMessages.push(m);
			}
		}
	};

	for (const [segIndex, seg] of segments.entries()) {
		if (seg.layoutBatch !== segments[segIndex - 1]?.layoutBatch) flush();
		const round = roundPlan?.roundOf[segIndex] ?? 0;
		const owner = seg.kind === "message" ? seg.msg : seg.sourceMessages[0];
		const foldingRound =
			roundPlan !== null &&
			(opts?.finishedMessageIds && owner
				? opts.finishedMessageIds.has(owner.id)
				: roundPlan.isFinished(round));
		if (foldingRound) {
			// Units never span two rounds: a round head is a boundary anyway, but a
			// window that starts mid-round must not merge into the next round either.
			if (pending.length > 0 && pendingRoundFold === undefined) flush();
			pendingRoundFold ??= roundPlan?.info.get(round) ?? {};
		} else if (pendingRoundFold !== undefined) {
			flush();
		}
		if (seg.kind === "message") {
			const parts = foldingRound
				? messagePartsForRoundFold(seg, opts?.compactAuxiliaryContent)
				: splitMessageSegmentForActivity(seg, opts?.compactAuxiliaryContent);
			if (parts) {
				const lastContentPart = parts.findLastIndex((part) => part.kind === "content");
				for (const [partIndex, part] of parts.entries()) {
					if (part.kind === "reasoning") {
						// One `stableKeyBase` per reasoning RUN, counted within the unit. The
						// blocks of a run share it and are distinguished by their offset, so a
						// run that persists under a different message id keeps its row keys.
						const base = part.items.some((item) => item.kind === "reasoning")
							? `run${pendingReasoningRuns++}`
							: undefined;
						absorb(
							part.items.map((item, offset) =>
								item.kind === "reasoning"
									? {
											...item,
											stableKeyBase: base,
											stableKeyOffset: offset,
										}
									: item,
							),
							[seg.msg],
							seg,
						);
					} else {
						// Inside a finished round, text before the final reply folds with
						// the process. The final reply, and any non-text content, stays.
						const isFinalReply =
							roundPlan?.finalSegment.get(round) === segIndex && partIndex === lastContentPart;
						const textItems =
							foldingRound && !isFinalReply ? textItemsFromContentPart(part.segment) : null;
						if (textItems) {
							absorb(textItems, [seg.msg], part.segment);
							continue;
						}
						flush();
						if (foldingRound) pendingRoundFold = roundPlan?.info.get(round) ?? {};
						units.push({ kind: "segment", seg: part.segment });
					}
				}
				continue;
			}
		}
		if (seg.kind === "tool-run") {
			// Split PER ITEM: a call that must keep its card takes only itself out of
			// the fold, and its foldable neighbours still become named trace rows
			// instead of collapsing to an anonymous count line (see
			// splitToolRunForActivity).
			for (const part of splitToolRunForActivity(
				seg.items,
				opts?.keepToolUseIds,
				opts?.compactAuxiliaryContent,
				opts?.resolveQuestionStatus,
			)) {
				const partMessages = sourceMessagesForPart(part, seg.sourceMessages);
				if (part.kind === "fold") {
					absorb(toolItemsFromToolRunSegment({ ...seg, items: part.items }), partMessages, {
						...seg,
						items: part.items,
						sourceMessages: partMessages,
					});
					continue;
				}
				// A kept batch renders as its own tool-run segment, at its original
				// position between the folded stretches around it.
				flush();
				if (foldingRound) pendingRoundFold = roundPlan?.info.get(round) ?? {};
				units.push({
					kind: "segment",
					seg: { ...seg, items: part.items, sourceMessages: partMessages },
				});
			}
			continue;
		}
		// Boundary: flush the pending activity group, then render this segment.
		flush();
		if (foldingRound) pendingRoundFold = roundPlan?.info.get(round) ?? {};
		units.push({ kind: "segment", seg });
	}
	flush();
	return units;
}
