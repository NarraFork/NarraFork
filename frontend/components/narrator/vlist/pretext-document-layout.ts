import {
	type MessageBodySource,
	mapRowElements,
	messageBody,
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
import type { RenderLod } from "./prepared-block";
import { buildPretextLayoutManifest } from "./pretext-layout-manifest";
import { measureElementCached } from "./registry";
import type {
	AdapterActivityInput,
	AdapterMessage,
	AdapterRenderUnit,
	AdapterSegment,
	ElementSpec,
} from "./segment-adapter";
import {
	applyTeamConversationMode,
	measureRevisionOf,
	TEAM_REVISION_MARK,
	type TeamConversationLayoutOptions,
} from "./team-conversation-transform";
import type { VListItem } from "./vlist-pipeline";
import { findLatestSpecTasksToolUseIdInMessages } from "./vlist-spec-tasks-pin";

export interface BuildPretextDocumentLayoutOptions {
	compactAuxiliaryContent?: boolean;
	/**
	 * 本会话是子代理。
	 *
	 * 只为一件事：让 adapter 给「父代理派发任务」那条 user 消息打上 `roundStart`
	 * 标记 —— 它的呈现形态不固定（用户气泡 / 注入气泡 / 来源卡），下游无法靠
	 * `kind` 反推它是不是一轮的开始。见 `vlist/round-group.ts`。
	 */
	isSubagent?: boolean;
	/** Transient document-owned caches/providers, not part of the persisted snapshot. */
	segmentationCache?: MessageSegmentationCache;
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
	/**
	 * 整轮折叠：读者已展开的轮（按轮首 spec 的 key 记）、折叠开关与标题拼装。
	 *
	 * 缺省 = 不折叠。装配层据此组装 `roundFold` 选项传给 manifest builder；
	 * LOD 6 与「设置里关掉」都会让折叠整体退化为零成本的空操作。
	 */
	roundFold?: {
		/** 读者的「折叠已完成轮次」偏好。 */
		enabled: boolean;
		/** 本会话是否子代理（切轮判据不同，见 isRoundStartSpec）。 */
		isSubagent?: boolean;
		/** 已被读者「提升为完整行」的轮（轮首 spec 的 key）——整轮内联。 */
		expandedRoundKeys?: ReadonlySet<string>;
		/** 已由读者点开做盒内预览的轮（轮首 spec 的 key）。 */
		previewRoundKeys?: ReadonlySet<string>;
		/** 判定元素是否还在跑（有则不折该轮）。 */
		isLiveSpec?: (spec: ElementSpec) => boolean;
		/** 读元素时间（算一轮跑了多久）。 */
		readTime?: (spec: ElementSpec) => number | undefined;
		/** 轮首 spec → 该轮时长（ms）。首选来源（后端轮次索引）。 */
		readDuration?: (headSpec: ElementSpec) => number | undefined;
		/** 轮首 spec → 该轮 token 用量。同一来源；查不到则该轮不出 token 段。 */
		readTokens?: (headSpec: ElementSpec) => number | undefined;
		/** 拼折叠条标题（宿主负责本地化）。 */
		buildTitle: (input: { durationMs: number | undefined; tokens: number | undefined }) => string;
	};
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
	resolveQuestionStatus?: (toolUseId: string | undefined) => string | undefined;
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
 * Exported so `buildSourceResolver` registers the SAME string — two derivations of one
 * key are how the resolver and the manifest would silently drift apart.
 */
export function activityUnitKey(
	unit: Pick<Extract<RenderUnit, { kind: "activity" }>, "items" | "sourceMessages">,
	unitIndex: number,
): string {
	const first = unit.items[0];
	if (first?.kind === "auxiliary" && first.msg) {
		return `activity-a:${auxiliaryContentKey(first.msg, first.blockIndex ?? 0)}`;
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
			return `activity-r:${blockId}`;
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
	const all = renderUnits.flatMap((unit, unitIndex) => {
		const sources = sourceMessagesForUnit(unit);
		if (unit.kind === "activity") {
			exact.set(activityUnitKey(unit, unitIndex), sources);
		}
		if (unit.kind === "segment" && unit.seg.kind === "message" && unit.seg.msg.id)
			exact.set(unit.seg.msg.id, sources);
		if (unit.kind === "segment" && unit.seg.kind === "tool-run") {
			for (const item of unit.seg.items) {
				if (!item.tc.toolUseId) continue;
				const toolKey = `tool-${item.tc.toolUseId}`;
				exact.set(toolKey, sources);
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

export function buildPretextDocumentLayout(
	messages: readonly NarratorMsg[],
	options: BuildPretextDocumentLayoutOptions,
): BuiltPretextDocumentLayout {
	const historyLabel = options.labels?.historyCleared;
	const displayMessages = historyLabel
		? messages.map((message) => historyDisplayRow(message, historyLabel))
		: messages;
	const sourceMessages = displayMessages as readonly SourceMessage[];
	const segments = segmentMessages(displayMessages as NarratorMsg[], {
		cache: options.segmentationCache,
		compactAuxiliaryContent: options.compactAuxiliaryContent,
	});
	// The pinned tasks card: one id, derived HERE — once per build, over the SAME
	// message list being laid out (persisted window + live streaming row). It drives
	// both fold gates below and the adapter's per-card forceExpanded flag, so the
	// three decisions can never pin two different cards.
	//
	// Deliberately not a caller-supplied option. The shell tracks its own copy for
	// the task-board spinner, but that one is scanned over a different list, so the
	// two can disagree; deriving locally means the pin is always consistent with the
	// document it belongs to and can never go stale.
	const latestSpecTasksToolUseId =
		options.pinLatestSpecTasks === false
			? null
			: findLatestSpecTasksToolUseIdInMessages(messages as NarratorMsg[]);
	// The pinned card must not fold into an activity unit at L1/L2 (its task board
	// would vanish into a trace row). The keep set is expressed in TOOL-USE ids, so
	// only THAT call leaves the fold: keeping the whole segment out — as this once
	// did, via message ids — pushed its sibling calls into a `tool-run-count`, i.e.
	// a bare "tool calls ×N" line that names none of them. Their named rows are
	// exactly what a reader at a low LOD still has (see splitToolRunForActivity).
	const groupingOptions = {
		compactAuxiliaryContent: options.compactAuxiliaryContent,
		resolveQuestionStatus: options.resolveQuestionStatus,
		keepToolUseIds:
			latestSpecTasksToolUseId != null ? new Set([latestSpecTasksToolUseId]) : undefined,
	};
	/**
	 * 整轮折叠开着时，**关掉 activity 分组**。
	 *
	 * 两层折叠叠在一起会互相吃掉内容：activity 分组先把连续的工具调用打成一个
	 * trace 单元，整轮折叠再把「轮首之后 → 最终回复之前」的元素收进 pill ——
	 * 那个 trace 单元本身不在折叠区间里（它有自己的边界），于是读者点开 pill
	 * 只看到文字，这一轮的工具过程整个消失，也点不开。
	 *
	 * 实测就是这样：某轮 pill 的 `folded` 里 5 个元素全是 markdown，零个工具卡，
	 * 而同一份数据里这一轮有 33 个 tool 块。
	 *
	 * 关掉分组后，每张工具卡保持独立元素，于是它既在折叠区间内、也保留自己的
	 * 展开身份 —— 「点开 pill 能看到这一轮干了什么，并能逐张展开」才成立。
	 * 代价只在**点开的那一刻**：折叠着的时候成本与以前完全一样（都是一行常量高度）。
	 */
	// Team mode already compacts a coordinator's transcript into chips and dividers;
	// folding whole rounds on top would hide them, so it stays off there.
	const roundFoldingActive = options.roundFold?.enabled === true && !options.teamConversation;
	const activityGroupingEnabled = options.lod <= 2 && !roundFoldingActive;
	const renderUnits = groupRenderUnits(segments, activityGroupingEnabled, groupingOptions);
	const groupedUnits: AdapterRenderUnit[] = renderUnits.map((unit, index) =>
		unit.kind === "activity"
			? {
					kind: "activity",
					key: activityUnitKey(unit, index),
					items: unit.items as unknown as AdapterActivityInput[],
					sourceMessages: unit.sourceMessages as unknown as AdapterMessage[],
				}
			: { kind: "segment", seg: unit.seg as unknown as AdapterSegment },
	);
	// Team page only (opt-in): chips and dividers. The default build skips this entirely.
	const team = options.teamConversation
		? applyTeamConversationMode(groupedUnits, options.teamConversation, {
				lod: options.lod,
				isExpanded: options.isExpanded,
				hasPendingPermission: options.resolveHasPendingPermission,
			})
		: null;
	const adapterUnits = team ? team.units : groupedUnits;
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
	 * At L1/L2 `renderUnits` already is that exact folded result. Reuse it for this
	 * read-only membership scan instead of allocating a second identical group tree.
	 */
	const morphGroupIdByUnitId = new Map<string, string>();
	{
		const foldedUnits =
			options.lod <= 2 ? renderUnits : groupRenderUnits(segments, true, groupingOptions);
		for (const [index, unit] of foldedUnits.entries()) {
			if (unit.kind !== "activity") continue;
			// A group of one has nothing to co-admit, and labelling it would only make the
			// element judged on a box identical to its own.
			if (unit.items.length < 2) continue;
			const groupId = `mg-${unit.sourceMessages[0]?.id ?? "unknown"}-${index}`;
			for (const item of unit.items) {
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
		sourceMessages,
		options.compactAuxiliaryContent,
		team?.sources as ReadonlyMap<string, readonly SourceMessage[]> | undefined,
	);
	const recentMessageIds =
		options.recentMessageIds ??
		options.resolveRecentMessageIds?.(messages as readonly NarratorMsg[]);
	// The label revision joins the document revision so the measurement cache (and
	// the manifest identity) treat a language switch as new content: the adapter
	// bakes localized strings into measured card/trace text, which the spec.key and
	// message version alone cannot distinguish.
	const labelRevision = options.labelsRevision
		? `${options.documentRevision}~l:${options.labelsRevision}`
		: options.documentRevision;
	// `isSubagent` 也进修订号：adapter 按它决定要不要给 user 消息打 `roundStart`，
	// 而 spec.key 与消息版本都区分不出这两种产出。`compactAuxiliaryContent` 就吃过
	// 同样的亏（见下一行的 `~aux:1`）：不打进修订号，测量缓存会把两种形态当成同一份。
	const subagentRevision = options.isSubagent ? `${labelRevision}~sub:1` : labelRevision;
	const auxRevision = options.compactAuxiliaryContent
		? `${subagentRevision}~aux:1`
		: subagentRevision;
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
		// 折叠开启时，低 LOD 的工具调用必须逐张出卡片，不能压成「工具调用 ×N」
		// 计数行 —— 否则整轮折叠收走的是汇总行，点开 pill 看不到这一轮的工具过程。
		keepToolCards: roundFoldingActive,
		// `options.roundFold` 是「读者偏好」形态，manifest 要的是合成选项。
		// 显式覆盖，避免 ...options 把这个不兼容的形状带进去。
		roundFold: options.roundFold
			? {
					enabled: roundFoldingActive,
					isSubagent: options.roundFold.isSubagent,
					expandedRoundKeys: options.roundFold.expandedRoundKeys,
					previewRoundKeys: options.roundFold.previewRoundKeys,
					isLiveSpec: options.roundFold.isLiveSpec,
					readTime: options.roundFold.readTime,
					readDuration: options.roundFold.readDuration,
					readTokens: options.roundFold.readTokens,
					buildTitle: ({ durationMs, tokens }) =>
						options.roundFold?.buildTitle({ durationMs, tokens }) ?? "",
				}
			: undefined,
		measure,
		documentRevision,
		recentMessageIds,
		// Frozen per build: the fold gates above already consumed this same id,
		// so the adapter's per-card flag always agrees with the grouping.
		resolveLatestSpecTasksToolUseId: () => latestSpecTasksToolUseId,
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
	return { ...built, renderUnits: adapterUnits };
}
