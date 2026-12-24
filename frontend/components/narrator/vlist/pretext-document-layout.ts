import {
	mapRowElements,
	messageBody,
	type MessageBodySource,
} from "@shared/narrator-blocks/message-blocks";
import type { PlanTreeView } from "@shared/outline-plan-tree";
import type { PretextLayoutIndex, PretextLayoutManifest } from "@shared/pretext-layout";
import {
	auxiliaryContentKey,
	auxiliaryContentViews,
} from "@shared/pretext-layout/auxiliary-content";
import type { MeasureElement } from "@shared/pretext-layout/layout-pipeline";
import {
	type ContentBlockLike,
	groupReasoningRuns,
} from "@shared/pretext-layout/reasoning-segments";
import { isHistoryClearedElement } from "@shared/storage-retention";
import { type MessageSegmentationCache, segmentMessages } from "../message/message-segments";
import type { NarratorMsg } from "../narrator-panel-types";
import { groupRenderUnits, type RenderUnit } from "../trace/render-units";
import type { HistoryFallbackData } from "./measure/measure-system-simple";
import type { RenderLod } from "./prepared-block";
import { buildPretextLayoutManifest } from "./pretext-layout-manifest";
import { prepareWindowChoices } from "./pretext-window-choices";
import { measureElementCached } from "./registry";
import {
	type AdapterActivityInput,
	type AdapterMessage,
	type AdapterRenderUnit,
	type AdapterSegment,
	type AdapterToolItem,
	type ElementSpec,
	restoredActivityFold,
	restoredReasoningSteps,
	toolItemKey,
} from "./segment-adapter";
import {
	applyTeamConversationMode,
	measureRevisionOf,
	TEAM_REVISION_MARK,
	type TeamConversationLayoutOptions,
} from "./team-conversation-transform";
import type { VListItem } from "./vlist-pipeline";
import { settledQuestionRows } from "./vlist-question-receipts";
import { findLatestSpecTasksToolUseIdInMessages } from "./vlist-spec-tasks-pin";

export interface BuildPretextDocumentLayoutOptions {
	compactAuxiliaryContent?: boolean;
	/** Transient document-owned caches/providers, not part of the persisted snapshot. */
	segmentationCache?: MessageSegmentationCache;
	/** Do not coalesce unverified cached neighbours into a permanent trace. */
	isolateRestoredRows?: boolean;
	/** Actual coordinator scope, not the storage owner of a shared fork prefix. */
	layoutNarratorId?: string;
	measure?: MeasureElement;
	layoutRevision: string;
	documentRevision: string | number;
	lod: RenderLod;
	widthBucket: string | number;
	contentWidth: number;
	viewportHeight?: number;
	gap?: number;
	/** Wider gap between top-level render units (see manifest builder segmentGap). */
	segmentGap?: number;
	topPadding?: number;
	bottomPadding?: number;
	isExpanded?: (key: string) => boolean | undefined;
	isTextExpanded?: (specKey: string, bodyKey?: string) => boolean;
	isLodUserOverride?: (key: string) => boolean;
	showEarlier?: (key: string) => boolean;
	expandedRows?: (key: string) => readonly number[];
	/**
	 * Row-KEY addressed expansion for `activity-trace`. See
	 * `AdapterContext.isRowExpanded`: those rows' ordinals are not stable while a
	 * turn streams, so the reader's intent is stored against the row's key.
	 */
	isRowExpanded?: (traceKey: string, rowKey: string) => boolean;
	/** Resolve whether a translated reasoning body shows its ORIGINAL text. */
	showOriginal?: (key: string) => boolean;
	/** Resolve whether a subagent card's prompt body is open. */
	isPromptOpen?: (key: string) => boolean;
	/** Reader expanded a subagent card's file-change list (its own fold). */
	isFileChangesOpen?: (key: string) => boolean;
	/** The reader's view of an outline plan card's tree (undefined: the overview). */
	planTreeView?: (key: string) => PlanTreeView | undefined;
	recentMessageIds?: ReadonlySet<string>;
	resolveRecentMessageIds?: (messages: readonly NarratorMsg[]) => ReadonlySet<string>;
	labels?: Record<string, string>;
	/**
	 * Revision of the injected `labels` (the active UI language). The adapter
	 * composes localized text INTO the measured card/trace content, so a language
	 * switch changes both the text and potentially its wrapped height while every
	 * spec.key and the document version stay identical. Folding it into the
	 * measurement cache key makes a language switch invalidate cached heights and
	 * text instead of repainting the previous language from cache.
	 */
	labelsRevision?: string;
	resolveToolCategory?: (toolName: string, input?: unknown) => string;
	resolveToolColor?: (toolName: string, input?: unknown) => string;
	/** Authoritative header summary (tool-display.getSummary). Without it a tool
	 * whose input was truncated server-side renders a header with no target. */
	resolveToolSummary?: (tc: unknown) => string;
	/** Label detail for a subagent recent-call row (tool name + projected input keys). */
	resolveSubagentRecentSummary?: (toolName: string, inputSummary: unknown) => string | null;
	/** Whether an error card may offer the provider fix (a measured button row). */
	canOfferProviderFix?: (errorText: string) => boolean;
	/** Whether an error card may offer the model probe (shares that measured row). */
	canOfferModelTest?: (errorText: string) => boolean;
	resolveHasPendingPermission?: (toolUseId: string | undefined) => boolean;
	questionReplayOnly?: boolean;
	resolveQuestionStatus?: (
		toolUseId: string | undefined,
		toolCallId?: string,
	) => string | undefined;
	closedGenUiRequests?: ReadonlySet<string>;
	/** First-frame layout of a live InlinePermission form (see AdapterContext). */
	resolvePermissionFormPrediction?: (toolUseId: string | undefined) => unknown;
	/** Painted height of that form once it has mounted (see AdapterContext). */
	resolvePermissionFormHeight?: (toolUseId: string | undefined) => number | undefined;
	/**
	 * Pinned-card resolver forwarded to the adapter. Built locally by
	 * `buildPretextDocumentLayout` over the id it derives from the messages being
	 * laid out; callers do not pass one (and there is no option to override it —
	 * a caller-supplied id could not correct itself once stale).
	 */
	resolveLatestSpecTasksToolUseId?: () => string | null;
	/**
	 * Whether the latest tasks.json call may be pinned at all (default yes). An outline session's
	 * tasks are not in tasks.json (outline P2 PR 12a): its old tasks.json calls are history, so
	 * none is kept out of the low-LOD fold. Whether, never which: the id is still derived here.
	 */
	pinLatestSpecTasks?: boolean;
	resolvePendingPlan?: (toolUseId: string | undefined) => string | undefined;
	/** Full (un-truncated) tool payloads once the shell has fetched them. */
	resolveFullToolInput?: (toolUseId: string | undefined) => unknown;
	resolveFullToolOutput?: (toolUseId: string | undefined) => unknown;
	/** A live pending permission's suggestions (reflection-gate precedence). */
	resolvePendingPermissionSuggestions?: (toolUseId: string | undefined) => unknown[] | undefined;
	/** Reader enabled per-turn token usage rows (absent → no usage specs at all). */
	showTokenUsage?: boolean;
	/** Phone-sized viewport → the trailing usage summary splits across two lines. */
	compactUsageLines?: boolean;
	/** Locale-aware number grouping for the usage rows. */
	formatUsageNumber?: (value: number) => string;
	/**
	 * Team page only: fold the coordinator's `Team` calls into chips and show team events as
	 * dividers (`team-conversation-transform.ts`). Absent everywhere else, and then the
	 * transform is never called.
	 */
	teamConversation?: TeamConversationLayoutOptions;
}

export interface BuiltPretextDocumentLayout {
	manifest: PretextLayoutManifest;
	index: PretextLayoutIndex;
	/** Prepared render items paired with the manifest/index geometry. */
	items: readonly VListItem[];
	renderUnits: readonly AdapterRenderUnit[];
}

type SourceMessage = AdapterMessage & { seq?: number };

const historyDisplayRows = new WeakMap<
	NarratorMsg,
	{ label: string; blocks: NarratorMsg["blocks"]; row: NarratorMsg }
>();

/** Localize only the display projection, before segmentation and measurement. */
function historyDisplayRow(message: NarratorMsg, label: string): NarratorMsg {
	// A cleared body is a single native text or compact marker. Ordinary text,
	// including a user who typed the marker's wording, must remain untouched.
	const first = messageBody(message)[0];
	if (!isHistoryClearedElement(first)) return message;
	const compact = first.type === "compact" || first.type === "segment_compact";
	const cached = historyDisplayRows.get(message);
	if (cached?.label === label && cached.blocks === message.blocks) return cached.row;
	const mapped = mapRowElements(message, (element) =>
		isHistoryClearedElement(element)
			? {
					...element,
					type: "text",
					text: label,
					...(typeof element.summary === "string" ? { summary: label } : {}),
				}
			: element,
	);
	// A cleared compaction no longer has a summary to expand. Paint a system note,
	// not the normal "segment compacted (0 messages)" chrome that ignores its body.
	// Only this display copy changes; native compact boundaries keep their protocol type.
	const row = { ...mapped, ...(compact ? { role: "system" } : {}), contentText: label };
	historyDisplayRows.set(message, { label, blocks: message.blocks, row });
	return row;
}

function sourceMessagesForUnit(unit: RenderUnit): SourceMessage[] {
	if (unit.kind === "activity") return unit.sourceMessages as SourceMessage[];
	if (unit.seg.kind === "message") return [unit.seg.msg as SourceMessage];
	if (unit.seg.kind === "tool-run") return unit.seg.sourceMessages as SourceMessage[];
	return [];
}

/**
 * Hand-off-stable key of one L1/L2 activity unit: `activity-<first item identity>`.
 *
 * ⚠️ It must NOT derive from the first SOURCE MESSAGE's id, which is what it used to be
 * (`activity-<firstMsgId>-<unitIndex>`). A live turn's content sits in the synthetic
 * `__streaming__` message and inherits a real id the moment it persists, so the key
 * changed exactly at the hand-off — the instant the row content merely settled —
 * and React remounted the whole trace: shimmer phase reset, and the reader's
 * drill-down / expand state (both keyed by this string) silently dropped. Probed on
 * the real pipeline: `activity-__streaming__-3` → `activity-a1-3` when a tool_use
 * block landed, with an identical single row inside.
 *
 * The first ITEM carries an identity that both sides share:
 *  - a tool: its tool-use id (`t:<id>`, plus the retry disambiguator), the same id
 *    `dropPersistedStreamingTools` hands off on;
 *  - reasoning: its modern block id (`r:<id>`), global and identical in the
 *    accumulator and the stored block. A legacy block with no id falls back to its
 *    message coordinates, which is no worse than the old key.
 *
 * Uniqueness: one tool-use id / block id lands in at most one unit (the grouper
 * retires a synthetic twin whose tool is persisted anywhere in the document, and
 * `projectStreamingDocument` retires reasoning a committed block supersedes), and the
 * manifest de-duplicates any residual collision with `#dupN` like every other key.
 *
 * A restored partial fold can instead anchor on the reasoning run that owns
 * the visible steps. An earlier hidden block may be separated during repair.
 */
export function activityUnitKey(
	unit: Pick<Extract<RenderUnit, { kind: "activity" }>, "items" | "sourceMessages">,
	unitIndex: number,
	occurrence?: (messageId: string, index: number) => number | undefined,
	first = unit.items[0],
): string {
	if (first?.kind === "auxiliary" && first.msg) {
		return `activity-a:${auxiliaryContentKey(first.msg, first.blockIndex ?? 0)}`;
	}
	// A finished round's fold (L1) can open on the text written before its first tool.
	// Finished rounds never hold live content, so the message id is already final.
	if (first?.kind === "text" && first.msg.id) {
		return `activity-x:${first.msg.id}-b${first.blockIndex}`;
	}
	if (first?.kind === "tool") {
		const toolUseId = first.tc?.toolUseId;
		if (toolUseId) {
			return first.dedupeSuffix
				? `activity-t:${toolUseId}#${first.dedupeSuffix}`
				: `activity-t:${toolUseId}`;
		}
	} else if (first?.kind === "reasoning") {
		const blockId = (first.block as { id?: unknown } | undefined)?.id;
		// The accumulator's synthetic lane ids (`streaming:reasoning:0`) have no persisted
		// counterpart, so they would change at the hand-off anyway; falling through keeps
		// such a unit on the `__streaming__`-bearing key, which the measure cache already
		// knows not to cache.
		if (typeof blockId === "string" && blockId.length > 0 && !blockId.startsWith("streaming:")) {
			const suffix = occurrence?.(first.msg.id, first.blockIndex);
			return suffix ? `activity-r:${blockId}#${suffix}` : `activity-r:${blockId}`;
		}
		const messageId = first.msg?.id;
		if (messageId) return `activity-r:${messageId}-b${first.blockIndex}`;
	}
	// No item identity at all (defensive — the grouper never emits an empty unit):
	// the historical shape, still unique within one build.
	return `activity-${unit.sourceMessages[0]?.id ?? "unknown"}-${unitIndex}`;
}

function sourceSeq(message: Pick<SourceMessage, "seq"> | undefined, fallback: number): number {
	return typeof message?.seq === "number" && Number.isInteger(message.seq) ? message.seq : fallback;
}

function sourceForMessages(messages: readonly SourceMessage[], fallbackSeq: number) {
	const valid = messages.filter(
		(message) => typeof message.id === "string" && message.id.length > 0,
	);
	const seqs = valid.map((message, index) => sourceSeq(message, fallbackSeq + index));
	return {
		firstSeq: seqs.length > 0 ? Math.min(...seqs) : fallbackSeq,
		lastSeq: seqs.length > 0 ? Math.max(...seqs) : fallbackSeq,
		sourceMessageIds:
			valid.length > 0 ? valid.map((message) => message.id as string) : [`layout:${fallbackSeq}`],
	};
}

/**
 * Longest-registered-prefix lookup over a set of owner keys.
 *
 * A derived spec key always EXTENDS its owner's key (`<msgId>-b3`,
 * `tool-<id>#dup1`, `toolrun-count-tool-<id>`), so the owner is the longest
 * registered key that prefixes it.
 *
 * The obvious implementation — scan every registered key for each item — was the
 * document rebuild's hidden O(items x keys): at ~1600 items it cost ~38ms of a
 * ~49ms rebuild, which is the entire budget a live streaming rebuild needs.
 * Probing only the DISTINCT REGISTERED LENGTHS (longest first) returns the same
 * answer while doing a bounded number of map lookups per item: the number of
 * distinct key lengths is a property of the key SHAPES, not of the document size
 * (measured: 11 lengths at both 200 and 800 messages).
 *
 * Exported for `pretext-document-layout.test.ts`, which asserts both the
 * equivalence and the bounded probe count — a timing assertion cannot separate
 * the two implementations reliably enough to be a regression guard.
 */
export function createLongestPrefixLookup<T>(registry: ReadonlyMap<string, T>): {
	resolve: (key: string) => T | undefined;
	/** Distinct registered key lengths; the per-item probe bound. */
	probeLengths: readonly number[];
} {
	const probeLengths = [
		...new Set([...registry.keys()].map((key) => key.length).filter((length) => length > 0)),
	].sort((left, right) => right - left);
	return {
		probeLengths,
		resolve: (key: string) => {
			for (const length of probeLengths) {
				if (length > key.length) continue;
				const found = registry.get(key.slice(0, length));
				if (found !== undefined) return found;
			}
			return undefined;
		},
	};
}

function buildSourceResolver(
	renderUnits: readonly RenderUnit[],
	groupedUnits: readonly AdapterRenderUnit[],
	messages: readonly SourceMessage[],
	compactAuxiliaryContent = false,
	extraSources?: ReadonlyMap<string, readonly SourceMessage[]>,
): (spec: ElementSpec, itemIndex: number) => ReturnType<typeof sourceForMessages> {
	const exact = new Map<string, SourceMessage[]>();
	// Team mode's chips and dividers: registered first so the units' own keys win.
	if (extraSources) for (const [key, owners] of extraSources) exact.set(key, [...owners]);
	if (compactAuxiliaryContent) {
		for (const message of messages) {
			for (const view of auxiliaryContentViews(message)) {
				exact.set(auxiliaryContentKey(message, view.blockIndex), [message]);
			}
		}
	}
	for (const unit of groupedUnits) {
		if (unit.kind === "activity") exact.set(unit.key, unit.sourceMessages as SourceMessage[]);
	}
	const all = renderUnits.flatMap((unit) => {
		const sources = sourceMessagesForUnit(unit);
		if (unit.kind === "segment" && unit.seg.kind === "message" && unit.seg.msg.id)
			exact.set(unit.seg.msg.id, sources);
		if (unit.kind === "segment" && unit.seg.kind === "tool-run") {
			for (const item of unit.seg.items) {
				if (!item.tc.toolUseId) continue;
				const toolKey = toolItemKey(item as unknown as AdapterToolItem);
				// One card has one owner, not every message in a visual run.
				exact.set(toolKey, [item.msg as SourceMessage]);
				exact.set(`toolrun-count-${toolKey}`, sources);
			}
		}
		return sources;
	});
	const fallback = all.length > 0 ? all : [...messages];
	let lastResolvedSeq = sourceSeq(fallback[0], 0);
	// Owner attribution for derived spec keys (see createLongestPrefixLookup for
	// why this is not a per-item scan over every registered key).
	const owners = createLongestPrefixLookup(exact);
	return (spec, itemIndex) => {
		let sources = exact.get(spec.key) ?? owners.resolve(spec.key);
		if (!sources || sources.length === 0) {
			const fallbackMessage = fallback[Math.min(itemIndex, Math.max(0, fallback.length - 1))];
			sources = fallbackMessage ? [fallbackMessage] : [];
		}
		const result = sourceForMessages(sources, lastResolvedSeq);
		lastResolvedSeq = result.lastSeq;
		return result;
	};
}

/**
 * First block index of the reasoning RUN containing this folded item.
 *
 * `reasoningStepUnitId` keys a step on its run's FIRST block, so a run's later blocks
 * must resolve to that same index or their steps would be labelled under a group id
 * nothing else uses. Mirrors `reasoningRowIdentity` in the adapter.
 */
function reasoningRunStartBlockIndex(item: {
	msg?: MessageBodySource | null;
	blockIndex?: number;
}): number | null {
	const blockIndex = item.blockIndex ?? 0;
	const blocks = messageBody(item.msg);
	if (blocks.length === 0) return blockIndex;
	const { runs } = groupReasoningRuns(blocks as ContentBlockLike[]);
	for (const run of runs) {
		if (run.indices.includes(blockIndex)) return run.startIndex;
	}
	return blockIndex;
}

/**
 * The activity group a spec's `unitId` belongs to, or undefined for none.
 *
 * Tool identities are registered whole; reasoning identities are registered per RUN
 * (`reason-<msg>-b<run>`) because the step ordinal is not known when the map is built,
 * so a step id has its `-s<n>` suffix stripped before the lookup. Anything not in the
 * map — a body, a bubble, a lone call — correctly keeps its own box.
 */
function resolveMorphGroupId(
	unitId: string | undefined,
	groups: ReadonlyMap<string, string>,
): string | undefined {
	if (!unitId) return undefined;
	const direct = groups.get(unitId);
	if (direct) return direct;
	const stepSuffix = unitId.lastIndexOf("-s");
	if (stepSuffix > 0) return groups.get(unitId.slice(0, stepSuffix));
	return undefined;
}

/**
 * The group of a spec whose identities live on its nested STEP rows.
 *
 * Takes the first step that resolves: all steps of one run belong to the same run, so
 * they share a group by construction, and reading one is enough.
 */
function resolveMorphGroupIdFromSteps(
	data: unknown,
	groups: ReadonlyMap<string, string>,
): string | undefined {
	const steps = (data as { steps?: { unitId?: string }[] } | undefined)?.steps;
	if (!Array.isArray(steps)) return undefined;
	for (const step of steps) {
		const groupId = resolveMorphGroupId(step?.unitId, groups);
		if (groupId) return groupId;
	}
	return undefined;
}

/** A cached interval may be missing a row anywhere. Its visible blocks
 * must remain independently addressable, but a collapsed prefix occupies
 * one control, not one control per cached block. Decide once on restore;
 * later appends and checkpoints must not slide the cut over published rows. */
function planRestoredFolds(
	units: readonly RenderUnit[],
	choices: NonNullable<ReturnType<typeof prepareWindowChoices>>,
	options: BuildPretextDocumentLayoutOptions,
) {
	const context = {
		...options,
		recentMessageIds: choices.recent,
		reasoningStepRange: choices.restoredSteps,
	};
	for (const unit of units) {
		if (unit.kind !== "activity" || unit.items.length < 2) continue;
		choices.captureReasoningRuns(unit.items);
		if (options.lod > 2) continue;
		const fold = restoredActivityFold(
			unit.items as unknown as AdapterActivityInput[],
			context,
			unit.roundFold,
		);
		if (fold) choices.shareFold(unit.items.slice(0, fold.end), fold.visibleSuffix);
	}
}

/** A recovered card can separate two visible steps. Give their source blocks
 * distinct frames before the first paint, without parsing continuation prose
 * as another step or changing the canonical cross-LOD step indices. */
function appendRestoredStepFrames(
	out: AdapterRenderUnit[],
	unit: Extract<RenderUnit, { kind: "activity" }>,
	index: number,
	choices: NonNullable<ReturnType<typeof prepareWindowChoices>>,
	start: number,
	slots: number[],
) {
	const inputs = unit.items as unknown as AdapterActivityInput[];
	const run = inputs
		.slice(start)
		.filter(
			(item): item is Extract<AdapterActivityInput, { kind: "reasoning" }> =>
				item.kind === "reasoning",
		);
	const { steps, owners, translatedRunText } = restoredReasoningSteps(
		run.flatMap((item) => (item.block ? [item.block] : [])),
	);
	if (!steps.length) return false;
	const first = run[0];
	const source = unit.items[start];
	const original = choices.restoredSteps(source.msg.id, source.blockIndex);
	if (!original) return false;
	const emit = (
		key: string,
		offset: number,
		end: number,
		visibleSuffix: number,
		prefix: boolean,
	) => {
		const head = {
			...first,
			restoredSteps: {
				rows: steps.slice(offset, end),
				offset,
				lastBlockIndex: unit.items[unit.items.length - 1].blockIndex,
				stepCount: steps.length,
				startsWithProse: steps[0].title == null,
				translatedRunText: end === steps.length ? translatedRunText : null,
			},
		};
		out.push({
			kind: "activity",
			key,
			items: prefix ? [...inputs.slice(0, start), head] : [head],
			sourceMessages: (prefix ? unit.sourceMessages : [source.msg]) as unknown as AdapterMessage[],
			visibleSuffix,
		});
	};
	let offset = 0;
	for (let i = 0; i < slots.length; i++) {
		if (i && !slots[i]) continue;
		let next = i + 1;
		while (next < slots.length && !slots[next]) next++;
		let end = offset;
		while (end < steps.length && owners[end] < next) end++;
		if (end === offset) continue;
		const owner = unit.items[start + i];
		const anchor = i === 0 && !slots[i] ? unit.items[0] : owner;
		const key = activityUnitKey(unit, index, choices.occurrence, anchor);
		// A leading continuation, previously part of the left step's body,
		// becomes a new standalone row. It must not take the old frame's
		// expansion key or add a toggle/height to that frame.
		if (!i && !start && slots[i] && owners[original.count] === 0 && steps[0].title == null) {
			emit(`activity-continuation:${key}`, 0, 1, 1, false);
			offset = 1;
		}
		if (end > offset) emit(key, offset, end, slots[i], offset === 0);
		offset = end;
	}
	return true;
}
export function buildPretextDocumentLayout(
	messages: readonly NarratorMsg[],
	options: BuildPretextDocumentLayoutOptions,
): BuiltPretextDocumentLayout {
	const historyLabel = options.labels?.historyCleared;
	const displayMessages = historyLabel
		? messages.map((message) => historyDisplayRow(message, historyLabel))
		: messages;
	const sourceMessages = displayMessages as readonly SourceMessage[];
	const choices = prepareWindowChoices(displayMessages, options);
	const prepareSegments = (segmentOptions: Parameters<typeof segmentMessages>[1]) => {
		const segments = segmentMessages(displayMessages as NarratorMsg[], segmentOptions);
		choices?.applyToolChoices(segments);
		return segments;
	};
	const segmentOptions = {
		cache: options.segmentationCache,
		compactAuxiliaryContent: options.compactAuxiliaryContent,
		layoutBatch: choices?.layoutBatch,
	};
	// A standalone build has no per-occurrence snapshot; preserve its current-id resolver.
	const pinById =
		choices || options.pinLatestSpecTasks === false
			? null
			: findLatestSpecTasksToolUseIdInMessages(messages as NarratorMsg[]);
	const settledRows =
		choices?.settledRows ?? settledQuestionRows(messages, options.layoutNarratorId);
	// The pinned card must not fold into an activity unit at L1/L2 (its task board
	// would vanish into a trace row). The keep set is expressed in TOOL-USE ids, so
	// only THAT call leaves the fold: keeping the whole segment out — as this once
	// did, via message ids — pushed its sibling calls into a `tool-run-count`, i.e.
	// a bare "tool calls ×N" line that names none of them. Their named rows are
	// exactly what a reader at a low LOD still has (see splitToolRunForActivity).
	const groupingOptions = {
		compactAuxiliaryContent: options.compactAuxiliaryContent,
		resolveQuestionStatus: options.resolveQuestionStatus,
		keepToolUseIds: pinById != null ? new Set([pinById]) : undefined,
		finishedMessageIds: choices?.finished,
		toolsProjected: choices !== undefined,
	};
	// L1 additionally folds each finished round's process into one unit, leaving the
	// round's opening message and final reply on screen (see `planRoundFold`).
	const foldOptions = { ...groupingOptions, foldFinishedRounds: options.lod === 1 };
	if (choices?.restoring) {
		// Capture the same visible runs as a cold open for step identity
		// at every LOD, and for the low-LOD fold controls.
		const logical = prepareSegments({ ...segmentOptions, layoutBatch: () => 0 });
		planRestoredFolds(groupRenderUnits(logical, true, foldOptions), choices, options);
	}
	const segments = prepareSegments(segmentOptions);
	const renderUnits = groupRenderUnits(segments, options.lod <= 2, foldOptions);
	const groupedUnits: AdapterRenderUnit[] = [];
	for (const [index, unit] of renderUnits.entries()) {
		if (unit.kind === "segment") {
			groupedUnits.push({ kind: "segment", seg: unit.seg as unknown as AdapterSegment });
			continue;
		}
		const last = unit.items[unit.items.length - 1];
		const visibleSuffix = choices?.visibleSuffix(last.msg.id, last.blockIndex);
		if (
			choices &&
			visibleSuffix != null &&
			last.kind === "reasoning" &&
			choices.restoredSteps(last.msg.id, last.blockIndex) != null
		) {
			const start = unit.items.length - 1 - (last.stableKeyOffset ?? 0);
			const slots = unit.items
				.slice(start)
				.map((item) => choices.visibleSuffix(item.msg.id, item.blockIndex) ?? 0);
			if (
				slots.some(Boolean) &&
				appendRestoredStepFrames(groupedUnits, unit, index, choices, start, slots)
			)
				continue;
		}
		groupedUnits.push({
			kind: "activity",
			key: activityUnitKey(unit, index, choices?.occurrence, visibleSuffix ? last : unit.items[0]),
			items: unit.items as unknown as AdapterActivityInput[],
			sourceMessages: unit.sourceMessages as unknown as AdapterMessage[],
			...(unit.roundFold ? { roundFold: unit.roundFold } : {}),
			visibleSuffix,
		});
	}
	// Team page only (opt-in): chips and dividers. The default build skips this entirely.
	const team = options.teamConversation
		? applyTeamConversationMode(groupedUnits, options.teamConversation, {
				lod: options.lod,
				isExpanded: options.isExpanded,
				hasPendingPermission: options.resolveHasPendingPermission,
			})
		: null;
	const adapterUnits = team ? team.units : groupedUnits;
	// Keep the real role and timestamp through round grouping and team-event placement.
	// Only then turn an empty envelope into a fixed, top-level element. The message-id
	// prefix keeps the exact source/seq; no block token means no copy/edit menu.
	for (let index = 0; index < adapterUnits.length; index++) {
		const unit = adapterUnits[index];
		if (unit.kind !== "segment") continue;
		// The batch fence protects fold membership. Individual bordered cards
		// already freeze their chrome in publishedFrames, so let the first
		// paint join adjacent cards just as it would on a cold open.
		if (choices?.restoring && unit.seg.layoutBatch !== -1)
			unit.seg = { ...unit.seg, layoutBatch: 0 };
		if (choices?.frames && unit.seg.layoutBatch !== -1) unit.publishedFrames = choices.frames;
		if (unit.seg.kind !== "message") continue;
		const msg = unit.seg.msg as NarratorMsg;
		if (!msg.historyFallback) continue;
		const data: HistoryFallbackData = {
			...msg.historyFallback,
			kind: "history_fallback",
			messageId: msg.id,
			role: msg.role,
		};
		adapterUnits[index] = {
			kind: "element",
			spec: {
				kind: "system-simple",
				key: `${msg.id}-history-fallback`,
				data,
				// The measured fixed block carries the detail address. A new revision
				// must refresh it without changing the anchor or the row's geometry.
				opts: {
					historyRevision: `${data.bodyRevision}:${data.stateRevision}:${data.reason}:${data.role}`,
				},
			},
		};
	}
	/**
	 * Which activity group each morphable identity belongs to — computed at EVERY level.
	 *
	 * The morph window judges a group's members on the group's box, and that only works
	 * if both levels agree on the membership. `renderUnits` above cannot answer it: at
	 * L3+ it is deliberately ungrouped (`options.lod <= 2`), so nothing there records
	 * that a stretch of cards is one group. Running the grouper a second time with
	 * folding forced ON yields the same membership at every level — it is pure logic
	 * over the same segments, and its output is used ONLY to label specs, never to
	 * render.
	 *
	 * At L2 `renderUnits` already is that exact folded result. Reuse it for this
	 * read-only membership scan instead of allocating a second identical group tree.
	 * L1 cannot reuse it: its finished rounds fold into one unit each, which no other
	 * level shares, so the scan regroups without the round fold.
	 */
	const morphGroupIdByUnitId = new Map<string, string>();
	{
		const foldedUnits =
			options.lod === 2 ? renderUnits : groupRenderUnits(segments, true, groupingOptions);
		for (const [index, unit] of foldedUnits.entries()) {
			if (unit.kind !== "activity") continue;
			// A group of one has nothing to co-admit, and labelling it would only make the
			// element judged on a box identical to its own.
			if (unit.items.length < 2) continue;
			const groupId = `mg-${activityUnitKey(unit, index, choices?.occurrence)}`;
			for (const item of unit.items) {
				// Only the L1 round fold carries text rows, and it is never scanned here.
				if (item.kind === "text") continue;
				if (item.kind === "auxiliary" && item.msg) {
					morphGroupIdByUnitId.set(auxiliaryContentKey(item.msg, item.blockIndex ?? 0), groupId);
					continue;
				}
				if (item.kind === "tool") {
					const toolUseId = item.tc?.toolUseId;
					// Mirrors `toolItemKey`, including the retry disambiguator, so the label
					// lands on the same identity the adapter emits as `unitId`.
					if (toolUseId) {
						morphGroupIdByUnitId.set(
							item.dedupeSuffix ? `tool-${toolUseId}#${item.dedupeSuffix}` : `tool-${toolUseId}`,
							groupId,
						);
					}
					continue;
				}
				// Reasoning is addressed per STEP (`reason-<msg>-b<run>-s<step>`) and the step
				// count is only known after parsing, so the RUN is registered instead and the
				// step suffix is stripped when looking up. Runs are keyed by their first block
				// index — the same value `reasoningStepUnitId` uses — so two runs in one
				// message stay distinct.
				const messageId = item.msg?.id;
				if (!messageId) continue;
				const runStart = reasoningRunStartBlockIndex(item);
				if (runStart != null) {
					morphGroupIdByUnitId.set(`reason-${messageId}-b${runStart}`, groupId);
				}
			}
		}
	}
	const resolveSource = buildSourceResolver(
		renderUnits,
		groupedUnits,
		sourceMessages,
		options.compactAuxiliaryContent,
		team?.sources as ReadonlyMap<string, readonly SourceMessage[]> | undefined,
	);
	const recentMessageIds =
		choices?.recent ??
		options.recentMessageIds ??
		options.resolveRecentMessageIds?.(messages as readonly NarratorMsg[]);
	// The label revision joins the document revision so the measurement cache (and
	// the manifest identity) treat a language switch as new content: the adapter
	// bakes localized strings into measured card/trace text, which the spec.key and
	// message version alone cannot distinguish.
	const labelRevision = options.labelsRevision
		? `${options.documentRevision}~l:${options.labelsRevision}`
		: options.documentRevision;
	const auxRevision = options.compactAuxiliaryContent ? `${labelRevision}~aux:1` : labelRevision;
	// Team mode: a new divider is a structural change, so the MANIFEST identity moves with the
	// events (the fold capture must not survive it). The measure cache keeps the plain revision:
	// the chips and dividers key their own text, and an event must not re-measure every row.
	const documentRevision = options.teamConversation
		? `${auxRevision}${TEAM_REVISION_MARK}${options.teamConversation.revision}`
		: auxRevision;
	const baseMeasure = options.measure ?? measureElementCached;
	const measure: MeasureElement | undefined = options.teamConversation
		? (kind, data, width, lod, opts, key) =>
				baseMeasure(kind, data, width, lod, opts, key, measureRevisionOf(documentRevision))
		: options.measure;
	const built = buildPretextLayoutManifest({
		...options,
		measure,
		documentRevision,
		recentMessageIds,
		resolveLatestSpecTasksToolUseId: () => pinById,
		// Only the local reader's confirmed decision may override the first published outcome.
		resolveQuestionStatus: (toolUseId, toolCallId) =>
			options.resolveQuestionStatus?.(toolUseId, toolCallId) ??
			(toolCallId ? settledRows.get(toolCallId) : undefined),
		reasoningStepRange: choices?.restoredSteps,
		renderUnits: adapterUnits,
		resolveSource,
	});
	// Label specs with their activity group AFTER the manifest, so the retry
	// disambiguator it applies to `unitId` is already in place and the lookup keys
	// match. Height-neutral: only the morph admission window reads this.
	if (morphGroupIdByUnitId.size > 0) {
		for (const item of built.items) {
			const groupId =
				resolveMorphGroupId(item.spec.unitId, morphGroupIdByUnitId) ??
				// A `reasoning-steps` trace carries no `unitId` of its own — the identities
				// live on its STEP rows — so the container has to be labelled from them or an
				// interleaved run stays ungrouped while the tools around it are grouped, which
				// is the split the group box exists to prevent.
				resolveMorphGroupIdFromSteps(item.spec.data, morphGroupIdByUnitId);
			if (groupId) item.spec.morphGroupId = groupId;
		}
	}
	choices?.commit(built);
	return { ...built, renderUnits: adapterUnits };
}
