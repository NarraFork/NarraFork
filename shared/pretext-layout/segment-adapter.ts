/**
 * segment-adapter.ts — Maps the app's message data model to vlist element specs.
 *
 * Bridges `message-segments.ts` RenderSegments + content blocks onto the
 * registry's element kinds + their measure input `data`. PretextMessageList
 * iterates segments → adapter → `measureElement(kind, data, …)` → heights.
 *
 * This mirrors the proven dispatch in MessageRenderer.tsx / message-segments.ts
 * (which lane a block belongs to, how a tool-run groups) but emits plain data
 * specs instead of React elements — keeping the mapping pure, testable, and DOM-
 * free. It intentionally does NOT import MessageRenderer/MessageBubble (that
 * would violate the isolation guard); it re-derives the classification locally.
 *
 * Scope note: this is the classification + light field-extraction layer. A few
 * kinds (tool-call detail payloads, permission option trees) carry rich data
 * that the caller enriches; the adapter marks those with the element kind + the
 * raw block/tool so the render layer can pull details lazily.
 */

import { resolveAssistantTextDisplay, type TextCitation } from "../citations";
import {
	communicationInputField,
	compactsCommunication,
	isCommunicationTool,
	limitCommunicationPreview,
	shouldShowCommunicationBubble,
} from "../communication-tool";
import {
	type FileReference,
	type FileReferenceContext,
	fileReferenceDisplay,
} from "../file-reference";
import { normalizeFileReferenceContext } from "../file-reference-context";
import { isCanvasToolName } from "../gen-ui-tool-policy";
import { ACTIVITY_VISIBLE_SUFFIX } from "../history-display";
import { knowledgeExcerpt } from "../knowledge-excerpt";
import { isSubagentModelInheritance } from "../model-inheritance";
import { blockAtIndex, messageBody, type MessageWithBody } from "../narrator-blocks/message-blocks";
import {
	contextBlockViews,
	injectionBlockViews,
	isNativeModelContextBlock,
} from "../native-injection";
import type { PlanTreeView } from "../outline-plan-tree";
import { readSubagentDelegation } from "../outline-report-note";
import { hasUsablePlanBody } from "../plan-reference";
import { isPreferOpenTool } from "../prefer-open-tool";
import { type ProgressPhase, shouldShowThinkingChars } from "../progress-phase";
import type {
	ReasoningTranslationFields,
	ReasoningTranslationVisibilityTarget,
} from "../reasoning-translation";
import {
	escapeMarkdown,
	rawSideCarToMarkdown,
	readSideCarBody,
	type SideCarBody,
	sideCarBodyToMarkdown,
	sideCarBodyToPlainText,
	type SideCarInboundMessage,
	verbatimOutputToMarkdown,
} from "../sidecar-body";
import { isClearedToolOutput } from "../storage-retention";
import { normalizeSubagentNestedSummary, type SubagentNestedAgent } from "../subagent-nested";
import {
	agentCardSessionId,
	readAgentLaunchReceipt,
	subagentResultText,
} from "../subagent-result-text";
import { type FileChangeTiming, resolveToolDisplayDurationMs } from "../tool-display-duration";
import { toolDisplayName } from "../tool-display-name";
import { formatProgressDuration } from "../tool-progress";
import { resolveToolRowStatusMark, TERMINAL_TOOL_ROW_STATUSES } from "../tool-row-status";

type ToolTimingRecord = Partial<
	Record<
		| "startedAt"
		| "streamStartedAt"
		| "streamCompletedAt"
		| "permissionStartedAt"
		| "executionStartedAt"
		| "completedAt"
		| "createdAt"
		| "durationMs"
		| "execDurationMs",
		number
	>
> & { fileChangeTiming?: FileChangeTiming };

import { dangerCopyEnglishFallbacks } from "../danger-copy";
import { isToolQueuedBehindUpstream, type ToolUpstreamPeer } from "../tool-shimmer";
import { watchNoticeFromTask } from "../watch-command";
import {
	auxiliaryContentKey,
	type AuxiliaryContentProjection,
	auxiliaryContentViews,
	buildAuxiliaryContentData,
	watchNoticeOutcomeLabel,
} from "./auxiliary-content";
import {
	communicationSelectors,
	type CommunicationState,
	communicationTargetLabel,
	deriveCommunicationState,
	resolveCommunicationTargets,
} from "./communication-state";
import type { VListElementKind } from "./element-kinds";
import type { InjectionTarget } from "./injection-target";
import { outlineEditHeaderStats } from "./outline-tool-card";
import type { RenderLod } from "./prepared-block";
import { type ReasoningLiveTail, resolveReasoningLiveTail } from "./reasoning-live-tail";
import {
	type ContentBlockLike,
	groupReasoningRuns,
	hasStructuredReasoning,
	parseReasoningSegments,
	type ReasoningSegment,
	usesStructuredReasoning,
} from "./reasoning-segments";
import {
	parseStreamingReasoningSegments,
	parseStreamingReasoningTitles,
} from "./reasoning-segments-cache";
import {
	appendReasoningTranslationParagraph,
	mergedReasoningTranslationEvidence,
	reasoningBlockDisplayText,
	type ReasoningTranslationEvidence,
	reasoningTranslationSources,
} from "./reasoning-translation-sources";
import {
	buildReflectionNoticeData,
	getPermissionReflectionSuggestion,
	normalizeReflectionAfterToolStatus,
	type ReflectionNoticeData,
	reflectionTitleKeyPrefix,
	reflectionTitleKeySuffix,
} from "./reflection";
import { classifyReflectionReasonSummary } from "./reflection-reason";
import { groupScriptCalls } from "./script-calls";
import { reconcileSourceText } from "./source-text";
import {
	isLiveStreamingBlock,
	isLiveStreamingRun,
	STREAMING_MESSAGE_ID,
} from "./streaming-live-blocks";
import { contextUpdateKeys, taskNoticeFromBody, taskNoticeFromContextUpdate } from "./task-notice";
import { teamStatusNoticeFromInjection } from "./team-status-notice";
import { TEXT_PREVIEW_MAX_CHARS } from "./text-preview";
import {
	classifyToolDetail,
	type ClassifyToolDetailInput,
	describeToolBody,
	isTruncated,
	resolveFileDiffStats,
	type ToolCappedDetail,
	type ToolDetailData,
	toolInputFieldRange,
	toolInputFieldView,
} from "./tool-detail";
import { collectTruncatedLeaves, hasTruncatedLeaf, readLeafText } from "./tool-io-projection";
import { resolveTurnUsageLines, type TurnUsageJson, type UsageNumberFormatter } from "./turn-usage";

// ─────────────────────────────────────────────────────────────────────────────
// Minimal structural mirrors of the app types (avoid importing app modules here
// so the adapter stays inside the vlist isolation boundary and unit-testable).
// The caller passes real NarratorMsg/RenderSegment values that structurally
// satisfy these.
// ─────────────────────────────────────────────────────────────────────────────

export interface AdapterContentBlock extends ReasoningTranslationFields {
	type: string;
	text?: string | null;
	/** Native system injection's exact model-facing projection. */
	modelText?: string | null;
	/** Immutable UI-only publication receipt, shared by SQLite and PostgreSQL. */
	publicationResult?: {
		logicalRunId: string;
		truncated: boolean;
		originalBytes: number;
		sourceResultRef: string;
	};
	thinking?: string | null;
	translatedText?: string | null;
	query?: string | null;
	queries?: string[] | null;
	status?: string | null;
	errorCode?: string | null;
	revisedPrompt?: string | null;
	result?: string | null;
	width?: number | null;
	height?: number | null;
	filename?: string | null;
	mediaType?: string | null;
	imageId?: string | null;
	mediaId?: string | null;
	previewUrl?: string | null;
	/**
	 * image_generation: the server-side file the generated image was saved to.
	 *
	 * This — NOT `result` — is the normal image source: the event handler writes the
	 * base64 payload to disk and persists only the path (`result` survives only when
	 * that write failed). Dropping it from the media payload is what left the vlist
	 * with a correctly reserved but permanently empty image box.
	 */
	savedPath?: string | null;
	/** image_generation: partial-preview file path while the image streams in. */
	partialSavedPath?: string | null;
	subtype?: string | null;
	summary?: string | null;
	/** error block: the error message (chunk reads errorBlock.message). */
	message?: string | null;
	/** spec_goal_added / spec_continuation: the task text (chunk reads block.task). */
	task?: string | null;
	/** spec_goal_added: whether the goal is newly added vs already existed. */
	added?: boolean | null;
	/** spec_*: whether the task is a protected commitment. */
	protected?: boolean | null;
	/** spec_goal_added: `outline` for a goal added to the outline (outline P2 PR 5). */
	taskBackend?: string | null;
	/** spec_goal_added (outline): whether the goal is locked. */
	locked?: boolean | null;
	/** command block (bash_command): the shell command body. */
	command?: string | null;
	/** spec_fork_carryover / spec_context_cleared summary counts. */
	total?: number | null;
	open?: number | null;
	protectedOpen?: number | null;
	/** segment_compact_failed: the failure detail (chunk reads block.error). */
	error?: string | null;
	/** compact / segment_compact: live char count streamed while compacting. */
	outputChars?: number | null;
	/** compact / segment_compact: which live count the label features. */
	progressPhase?: ProgressPhase | null;
	/** compact / segment_compact: live thinking-channel char count. */
	thinkingChars?: number | null;
	/**
	 * compact / segment_compact: 1-based ordinal of the summary retry now in
	 * flight. Transient render-state: the vlist paints live ticks from
	 * `compact-progress-store` (not this field); the server does not re-persist
	 * it. Absent = not retrying. Still read here when composing the initial
	 * `data.text` fallback for a marker loaded mid-run.
	 */
	retryCount?: number | null;
	/** segment_compact: number of messages folded into the segment summary. */
	messageCount?: number | null;
	/** assistant text: source citations indexed against `text`. */
	citations?: TextCitation[] | null;
	/** system_injection: which producer injected this (`living_work_spec`, `bg_agent`, …). */
	source?: string | null;
	[key: string]: unknown;
}

/**
 * A message as the adapter reads it. Its body is its blocks (`messageBody` /
 * `messageBlocks`); its elements are keyed by block id (`elementKey`), so a row keeps its
 * key when blocks before it are deleted or inserted.
 */
export interface AdapterMessage extends MessageWithBody<AdapterContentBlock> {
	/** Actual per-message identity; absent legacy identity must not enable GPT parsing. */
	model?: string | null;
	provider?: string | null;
	id?: string;
	role: string;
	createdAt?: string;
	/** Bounded composer detail is fetched only for mounted, explicitly flagged user rows. */
	hasComposerDocument?: boolean;
	stateRevision?: number;
	/**
	 * Slash command the user typed, when this user message was produced by one.
	 *
	 * The server EXPANDS a command into its full prompt template before storing
	 * it, so the body's text element holds the whole (often multi-thousand
	 * character) expansion while this field keeps the short `/name args` the user
	 * actually wrote. Rendering the expansion as the bubble body is what turned a
	 * one-line command into a screen-filling wall of text in the virtual list;
	 * the bubble shows this line and folds the expansion away instead.
	 */
	commandText?: string | null;
	/** Owning narrator — the upload scope fallback for a user message's images. */
	narratorId?: string | null;
	/**
	 * Synthetic live row only: index of the text/reasoning block still being written,
	 * or -1 when the model has moved on to tool calls.
	 *
	 * Stamped by the streaming accumulators, the only layer that sees the real arrival
	 * order — the row builder appends tool cards after the text lanes, so array
	 * position cannot express it. Read through `./streaming-live-blocks`, which falls
	 * back to a positional rule when this is absent.
	 */
	liveBlockIndex?: number;
	/** Frontend projection only; never written back into stored messages. */
	liveContentProjection?: boolean;
	creator?: {
		id?: string;
		username: string;
		avatarColor?: string | null;
		avatarImageId?: string | null;
		/** Share-guest author (chat rooms): initial-avatar + badge instead of a profile. */
		isGuest?: boolean;
	} | null;
	/**
	 * Who authored the content, independent of `role`. System- and AI-injected
	 * turns are stored as `role: "user"` because providers treat the trailing user
	 * message as the current turn and the continuation scheduler only resumes from
	 * user/assistant — so this is what distinguishes them. Null on rows written
	 * before the column existed, which means "user". See `@shared/message-origin`.
	 */
	origin?: string | null;
	/** Display-only source label (`sourceKey` or `sourceKey:detail`). */
	originLabel?: string | null;
	/**
	 * Per-turn usage accounting, surfaced as measured text rows around an assistant
	 * message when the reader enabled `showTokenUsage`. See `./turn-usage.ts`.
	 */
	turnUsageJson?: TurnUsageJson | null;
	tokensIn?: number | null;
	costUsd?: number | null;
	meterUsage?: number | null;
	/** Eager mailbox/outbox delivery lifecycle projected onto the canonical message. */
	deliveryId?: string | null;
	deliveryKind?: "user_input" | "agent_message" | "task_notice" | null;
	deliveryState?: "queued" | "claimed" | "materialized" | "failed" | "cancelled" | null;
	/**
	 * Reply quote strip (chat-style surfaces). Projected verbatim into the user
	 * bubble's data: the strip is one clamped line, so it never changes what the
	 * bubble's own text would have measured. See measure-message-bubble's
	 * MeasureQuoteLine (frontend side; this shape is its structural twin).
	 */
	replyQuote?: {
		authorName: string | null;
		text: string;
		state: "quoted" | "deleted" | "unavailable";
		targetId?: string | null;
		targetSeq?: number | null;
	} | null;
	/**
	 * Tombstone form: the user bubble's body collapses to this localized label
	 * (chat soft-delete). Height-affecting — it replaces the body's measured wrap.
	 */
	deletedLabel?: string;
	/** Grouped follow-up (same author, close in time): omit the bubble header row. */
	omitHeader?: boolean;
	bodyFormat?: "plain" | "markdown";
}

function deliveryProjection(message?: AdapterMessage): Record<string, unknown> {
	if (!message?.deliveryId) return {};
	return {
		deliveryId: message.deliveryId,
		deliveryKind: message.deliveryKind ?? null,
		deliveryState: message.deliveryState ?? null,
	};
}

/** A tool-run item (structural subset of message-segments ToolRunItem).
 * NOTE: the real `tc` is ToolCallData — it has toolName/status/inputJson but NO
 * `summary` field (a display summary is derived downstream from inputJson). */
export interface AdapterToolItem {
	/** Published task boards remain standalone even after a newer board arrives. */
	pinnedSpecTasks?: boolean;
	/** Already assigned by the producer to distinguish repeated tool-use occurrences. */
	dedupeSuffix?: number;
	blockIndex: number;
	isSubagent: boolean;
	/** A call a script made; it follows the script's own item. */
	inScript?: boolean;
	/** Owning assistant message (present on real ToolRunItem). */
	msg?: AdapterMessage;
	tc: {
		/** Actual row PK, already mapped from tool_use.tcId by message-segments. */
		id?: string;
		messageId?: string;
		executionAttempt?: number;
		toolName: string;
		status?: string | null;
		inputJson?: unknown;
		outputJson?: unknown;
		payloadCleared?: boolean;
		toolUseId?: string;
		/** Subagent activity summary (drives recent-calls rows on subagent cards). */
		/** Of a script: how many of its first calls the page left out. */
		_scriptCallsOmitted?: number;
		_subagentActivity?: {
			latestToolCalls?: unknown[];
			model?: string | null;
			/** Effective thinking tier, already resolved through the global default. */
			reasoningEffort?: string | null;
			/** Real child id for navigation and matching the panel lifecycle. */
			subagentNarratorId?: string | null;
			/** Bounded file summary. Only the reader can open the list. */
			fileChanges?: unknown;
			/** Follow/fallback decision for `__parent__` children. */
			modelInheritance?: unknown;
			/** Bounded list of helpers for the session picker. */
			nested?: unknown;
		} | null;
		[key: string]: unknown;
	};
}

/** Height-neutral identity for on-demand payloads, independent of display/LOD keys. */
export interface AdapterToolDetailRef {
	toolCallId?: string;
	messageId?: string;
	executionAttempt?: number;
}

export function resolveToolDetailRef(item: AdapterToolItem): AdapterToolDetailRef {
	const messageId = item.msg?.id ?? item.tc.messageId;
	const block = messageBody(item.msg)[item.blockIndex];
	const attempt =
		item.tc.executionAttempt ??
		(block?.type === "tool_use" && block.id === item.tc.toolUseId
			? block.executionAttempt
			: undefined);
	return {
		...(item.tc.id ? { toolCallId: item.tc.id } : {}),
		...(messageId && messageId !== "__streaming__" ? { messageId } : {}),
		...(typeof attempt === "number" ? { executionAttempt: attempt } : {}),
	};
}

/**
 * Effective `_metadata` for a tool call, including the LIVE streaming output.
 *
 * `classifyToolDetail` reads a running command's partial stdout from
 * `metadata._streamingOutput` (that is where the persisted server payload carries
 * it), but the live WS path writes it onto the tool call itself as
 * `tc._streamingOutput` — the same shape the chunked `ToolCallCard` reads directly.
 *
 * Without this bridge the exact path could never show a running command's output:
 * the field was present on the item and simply never looked at, so a long build
 * rendered an empty card until it finished. Lifting it into the metadata object is
 * what makes the streaming body measurable (and therefore renderable) here.
 *
 * A persisted `metadata._streamingOutput` still wins: once the real payload exists
 * it is the authoritative one.
 */
function resolveToolMetadata(tc: AdapterToolItem["tc"]): unknown {
	const persisted =
		(tc.outputJson as { _metadata?: unknown } | null | undefined)?._metadata ??
		(tc as { _metadata?: unknown })._metadata;
	const liveOutput = (tc as { _streamingOutput?: unknown })._streamingOutput;
	// Same bridge as the streaming output, for the same reason: the live WS path
	// writes the determinate progress measurement onto the tool call itself, while
	// the classifier reads its live inputs off the metadata object. Without this the
	// field is present on the item and never looked at, so a running transfer
	// renders with no bar.
	const liveProgress = (tc as { _structuredProgress?: unknown })._structuredProgress;
	// The running Await's resolved target id + session title also live on the call
	// record (the message loader's `_awaitAgentNarratorId` patch and the
	// `await_agent_resolved` frame). Lifting them here lets classifyAwait draw the
	// identity row and headline the title while the wait is still in flight. The
	// row's arrival mid-wait is an intentional grow (it replaced the old badge
	// row), keyed by the meta-rows component in `leafTextRevision`.
	const awaitAgentId = (tc as { _awaitAgentNarratorId?: unknown })._awaitAgentNarratorId;
	const awaitAgentTitle = (tc as { _awaitAgentTitle?: unknown })._awaitAgentTitle;
	if (
		liveOutput === undefined &&
		liveProgress === undefined &&
		awaitAgentId === undefined &&
		awaitAgentTitle === undefined
	)
		return persisted;
	const base = persisted && typeof persisted === "object" ? (persisted as object) : {};
	const out: Record<string, unknown> = { ...base };
	if (
		liveOutput !== undefined &&
		(base as { _streamingOutput?: unknown })._streamingOutput === undefined
	) {
		out._streamingOutput = liveOutput;
	}
	if (
		liveProgress !== undefined &&
		(base as { _structuredProgress?: unknown })._structuredProgress === undefined
	) {
		out._structuredProgress = liveProgress;
	}
	if (
		typeof awaitAgentId === "string" &&
		(base as { _awaitAgentNarratorId?: unknown })._awaitAgentNarratorId === undefined
	) {
		out._awaitAgentNarratorId = awaitAgentId;
	}
	if (
		typeof awaitAgentTitle === "string" &&
		(base as { _awaitAgentTitle?: unknown })._awaitAgentTitle === undefined
	) {
		out._awaitAgentTitle = awaitAgentTitle;
	}
	return out;
}

/** Terminal tool statuses (subagent card gates its result preview on this). */
const TERMINAL_TOOL_STATUSES = new Set(["success", "fail", "cancelled", "error", "completed"]);

function isTerminalStatus(status?: string | null): boolean {
	return status != null && TERMINAL_TOOL_STATUSES.has(status);
}

/**
 * Header display summary for a tool call.
 *
 * Prefers the AUTHORITATIVE resolver injected by the shell (tool-display's
 * `getSummary`, the same function the chunked ToolCallCard header uses), so both
 * render paths show identical text. The local fallback is only a deterministic
 * stand-in for unit tests and callers that inject nothing.
 *
 * The fallback deliberately reads raw fields off `inputJson`, which means it
 * yields "" for a `{_truncated:true, preview, _hints}` wrapper — exactly the case
 * that made Edit/Write headers render with no target path. `getSummary` resolves
 * those through `_hints` / a preview scan, hence the injection.
 */
function compactSummaryPrefix(value: unknown, max = 160): string {
	return (readLeafText(value) ?? "").slice(0, max).replace(/\s+/g, " ").trim();
}

function toolSummary(tc: AdapterToolItem["tc"], ctx: AdapterContext): string {
	if (toolPayloadCleared(tc)) return sysLabel(ctx, "toolDetailsCleared");
	if (isCanvasToolName(tc.toolName)) {
		// Headers and quotes are outside the authorized preview. Never derive them
		// from the request title, markup, workspace path or model-facing receipt.
		if (resolveToolRowStatusMark(tc.status) === "failed") return sysLabel(ctx, "genUiFailed");
		switch (toolInputFieldView(tc.inputJson).action) {
			case "request":
				return sysLabel(ctx, "genUiRequest");
			case "inspect":
				return sysLabel(ctx, "genUiInspect");
			case "create":
				return sysLabel(ctx, "genUiCreate");
			case "kit_build":
			case "kit_status":
				return sysLabel(ctx, "genUiKit");
			case "data_reference":
				return sysLabel(ctx, "genUiReference");
			default:
				return sysLabel(ctx, "genUiPreview");
		}
	}
	if (ctx.compactAuxiliaryContent) {
		if (isCommunicationTool(tc) && !shouldShowCommunicationBubble(tc, true)) {
			const metadata = asObject(resolveToolMetadata(tc));
			const targets = resolveCommunicationTargets(metadata, tc._sendDeliveryTargets);
			const recipients =
				targets.length > 0
					? targets.slice(0, 3).map(communicationTargetLabel)
					: communicationSelectors(tc.inputJson).slice(0, 3);
			const recipient = recipients
				.map((label) => compactSummaryPrefix(label, 48))
				.filter(Boolean)
				.join(", ");
			const message = compactSummaryPrefix(communicationInputField(tc.inputJson, "message"));
			if (recipient || message)
				return recipient && message ? `${recipient}：${message}` : recipient || message;
		}
		if (tc.toolName === "AskUserQuestion") {
			const answers = asObject(asObject(tc.inputJson).answers);
			const selected = Object.values(answers)
				.slice(0, 3)
				.map((value) =>
					Array.isArray(value)
						? value
								.slice(0, 3)
								.map((answer) => compactSummaryPrefix(answer, 48))
								.join(", ")
						: compactSummaryPrefix(value, 120),
				)
				.filter(Boolean);
			if (selected.length > 0)
				return `${ctx.labels?.askAnswerPrefix ?? "Answer:"} ${selected.join(" · ")}`;
		}
		if (
			tc.toolName === "ExitPlanMode" &&
			tc.status &&
			["success", "completed", "fail", "error", "denied", "cancelled", "interrupted"].includes(
				tc.status,
			)
		) {
			const status =
				ctx.labels?.[`status_${tc.status}`] ??
				(
					{
						success: "Completed",
						completed: "Completed",
						fail: "Failed",
						error: "Failed",
						denied: "Denied",
						cancelled: "Cancelled",
						interrupted: "Interrupted",
					} as Record<string, string>
				)[tc.status];
			const decision = compactSummaryPrefix(tc.permissionDenyMessage);
			return decision ? `${status} · ${decision}` : status;
		}
	}
	const resolved = ctx.resolveToolSummary?.(tc);
	if (typeof resolved === "string")
		return [resolved, omittedScriptCalls(tc, ctx)].filter(Boolean).join(" · ");
	const input = (tc.inputJson ?? {}) as Record<string, unknown>;
	for (const key of ["file_path", "path", "command", "pattern", "query", "url", "description"]) {
		const v = input[key];
		if (typeof v === "string" && v.length > 0) return v;
	}
	return "";
}

/** Narrow an unknown JSON value to a plain record (empty object otherwise). */
function asObject(value: unknown): Record<string, unknown> {
	return value != null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

/** Read a non-empty string field from a record; undefined otherwise. */
function readNonEmptyString(record: Record<string, unknown>, key: string): string | undefined {
	const v = record[key];
	return typeof v === "string" && v.length > 0 ? v : undefined;
}

/** Read a string-array field from a record; drops entries that are not strings. */
function readStringArray(record: Record<string, unknown>, key: string): string[] {
	const v = record[key];
	return Array.isArray(v) ? v.filter((entry): entry is string => typeof entry === "string") : [];
}

/** Trim a possibly-null string; undefined when absent or blank. */
function nonEmptyTrimmed(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	return value.trim() || undefined;
}

export type AdapterSegment = { layoutBatch?: number } & (
	| { kind: "message"; msg: AdapterMessage; visibleBlockIndices?: number[] }
	| { kind: "tool-run"; items: AdapterToolItem[]; sourceMessages: AdapterMessage[] }
);

export type AdapterActivityInput =
	| {
			/**
			 * Assistant text written before a finished round's final reply, folded into
			 * that round at L1 (see render-units' `foldFinishedRounds`).
			 */
			kind: "text";
			msg: AdapterMessage;
			blockIndex: number;
			/** Raw block text; the row renders the block itself (citations projected). */
			text: string;
	  }
	| {
			kind: "auxiliary";
			msg: AdapterMessage;
			blockIndex: number;
			sourceIndices: number[];
			block: AdapterContentBlock;
			source: string;
	  }
	| {
			kind: "reasoning";
			msg?: AdapterMessage;
			blockIndex?: number;
			block?: AdapterContentBlock;
			/**
			 * Hand-off-stable key base for this reasoning RUN (an ordinal within the
			 * activity unit, assigned by the caller's `groupRenderUnits`).
			 *
			 * Row keys must not derive from `msg.id`: a LIVE run carries the synthetic
			 * `__streaming__` id and gains a real one the moment the turn persists, so an
			 * id-derived key changes at the hand-off and the row is rebuilt from scratch
			 * although only its content settled. Since low LOD now folds live content too
			 * (see render-units.ts), that rebuild would be visible as the very icon/frame
			 * jump the fold exists to remove.
			 */
			stableKeyBase?: string;
			/** This block's offset inside its run (rows of one run share the base). */
			stableKeyOffset?: number;
			/** A warm frame may own only some of a joined run's steps. */
			restoredSteps?: {
				rows: ReasoningSegment[];
				offset: number;
				lastBlockIndex: number;
				stepCount: number;
				startsWithProse: boolean;
				translatedRunText: string | null;
			};
	  }
	| {
			kind: "tool";
			msg?: AdapterMessage;
			blockIndex?: number;
			tc?: AdapterToolItem["tc"];
			/**
			 * True for an Agent/Task/Send-style subagent call (the caller computes it
			 * from the tool name / activity summary / children). Drives the drilled-in
			 * card's KIND — see `toolTraceItem`'s `cardKind`.
			 */
			isSubagent?: boolean;
			/**
			 * Disambiguator for a REPEATED tool-use id within one activity unit.
			 *
			 * A provider retry can put the same id in two persisted messages — two real
			 * calls the reader must both see. Without a suffix their row keys collide on
			 * `tool-<id>`, and because trace rows are absolutely positioned at their
			 * measured offsets, the two rows paint on top of each other. Absent for the
			 * normal single-occurrence case, so ordinary rows keep the hand-off-stable key.
			 */
			dedupeSuffix?: number;
			/** A call a script made; it follows the script's own item. */
			inScript?: boolean;
	  };

/**
 * The selection / menu coordinates of one folded trace row. Carried so the
 * renderer can wrap the row in an interaction surface; **height-neutral** —
 * exactly like `toolName` / `category` / `iconColor`, the measure layer only
 * passes it through and never reads it for layout.
 */
export interface AdapterTraceRowIdentity {
	/** Real source content, not a fabricated tool identity. */
	auxiliary?: true;
	source?: string;
	modelFacing?: string;
	inspectContent?: string;
	target?: InjectionTarget | null;
	/** Owning message id. */
	messageId: string;
	/**
	 * Primary block index. For a REASONING row this is its reasoning RUN's START
	 * index, not the row's own block index — the activity fold walks reasoning
	 * blocks one by one while the selection index only registers a run's start, so
	 * a row must identify itself by the start to match an existing entry.
	 */
	blockIndex: number;
	/** Every source block index this row represents (a reasoning run spans many). */
	blockIndices?: readonly number[];
	/**
	 * Tool rows: the tool-call id. The integration layer turns this into the
	 * authoritative `tc-`/`sa-` blockId by looking the entry up in the selection
	 * index (which registers both aliases), so the adapter never has to guess the
	 * prefix — it has no access to the child messages that decide it.
	 */
	toolUseId?: string;
	/** Tool rows: the raw tool name. */
	toolName?: string;
	/** Exact persisted ref for the inspector, independent of selection aliases. */
	toolDetailRef?: AdapterToolDetailRef;
}

/**
 * Where a folded assistant-text row's body came from (L1 round fold only).
 *
 * Render-only and height-neutral. The body is the same Markdown a standalone text
 * row renders, so it needs the same two scopes: the owning message id, which a
 * quote taken from the body anchors to, and the file-reference context captured
 * with the block, which its relative file links resolve against. Missing
 * provenance is an explicit null, never the live narrator's current workspace.
 */
export interface AdapterTraceTextSource {
	messageId?: string;
	fileReferenceContext: FileReferenceContext | null;
}

interface AdapterTraceItem {
	fixedReasoningFrame?: boolean;
	/** Whole run, only on its final row; no alignment to individual steps is assumed. */
	translatedRunText?: string;
	/** Folded assistant text only — see `AdapterTraceTextSource`. */
	textSource?: AdapterTraceTextSource;
	contentRole?: "auxiliary";
	sourceStatus?: string | null;
	title: string;
	hasIcon?: boolean;
	iconColor?: string;
	/** Tool name for the real category glyph (renderer only, height-neutral). */
	toolName?: string;
	/** Resolved tool category for the glyph (renderer only, height-neutral). */
	category?: string;
	bodyText?: string | null;
	shimmer?: boolean;
	key?: string;
	/** Resolved header summary (kept for parity/debugging; height-neutral). */
	summary?: string;
	/**
	 * Added / removed line counts for a Write or Edit row (`+12 -3`).
	 *
	 * Height-neutral — one nowrap span sharing the row's fixed line, like the status
	 * glyph and the duration beside it. But it IS painted from the cached payload,
	 * so `traceRevision` keys it: the counts can change while `key`, `status` and
	 * every height-bearing field stay put (a payload fetch resolving a truncated
	 * Edit, a live patch landing the tool's metadata), and a stale entry would keep
	 * drawing the previous numbers.
	 */
	diffStats?: { added: number; removed: number; done?: number; commit?: number };
	/**
	 * Raw tool status. Height-neutral (a fixed 12px glyph slot inside the row's
	 * existing content lane), and part of the measure cache's `traceRevision` so a
	 * status transition on a folded row re-keys the trace.
	 */
	status?: string | null;
	/**
	 * Height-neutral: an earlier same-turn tool still owns the execution slot.
	 * Painted as the parked slate shimmer. See `@shared/tool-shimmer`.
	 */
	queuedBehindUpstream?: boolean;
	/**
	 * A live reflection gate's status on this call, when it has one.
	 *
	 * Render-only and height-neutral: it selects the row's shimmer colour (purple while
	 * a gate deliberates) and nothing else. Present so a folded row cannot read its
	 * tool's `pending` as some other phase — the same disambiguation the card gets from
	 * its measured reflection notice. See `@shared/tool-shimmer`.
	 */
	reflectionStatus?: string;
	/**
	 * Lifecycle stamps for the row's timing slot (elapsed while running, final
	 * duration once finished, plus the portaled breakdown popover).
	 *
	 * Height-neutral for the same reason the tool card's header timing is: the text
	 * is a single truncation-free span in the row's fixed-height flex line and the
	 * popover is portaled.
	 */
	timing?: ToolTimingRecord;
	/**
	 * The duration the row PAINTS, when it differs from `timing.durationMs`.
	 *
	 * `timing.durationMs` is the full span attributed to the call, including time
	 * spent waiting on a gate or queued behind a sibling — correct for the popover's
	 * "Total", misleading as the one figure beside a shell command. Resolved by
	 * `@shared/tool-display-duration`, the same rule the card header uses.
	 *
	 * Absent when no duration is known. Height-neutral (one nowrap span in the row's
	 * fixed line), but KEYED in `traceRevision`: it is painted from the cached
	 * payload and can land alone when a late metadata patch arrives on an
	 * already-terminal status.
	 */
	displayDurationMs?: number;
	/** Selection / menu coordinates (renderer only, height-neutral). */
	identity?: AdapterTraceRowIdentity;
	/**
	 * LIVE tail of a streaming reasoning row ("1234 字符…<尾部>"), so the newest
	 * characters stay on screen instead of freezing behind a settled step title.
	 * See `./reasoning-live-tail.ts` for the rationale and the cost bound.
	 *
	 * ⚠️ Consumed at DRAW time and deliberately absent from `traceRevision`, so it
	 * cannot re-key the measurement cache on every delta. Height-neutral: the row is
	 * one fixed truncating line whatever text it carries. Because the cache is keyed
	 * without it, the renderer must read it from the freshly adapted spec rather
	 * than from a measured payload (which may be a cache hit).
	 */
	liveTail?: ReasoningLiveTail;
	/**
	 * LOD-INDEPENDENT identity of the content this row shows (renderer only,
	 * height-neutral).
	 *
	 * The same tool call is a full `tool-call` card at L3+ and a folded trace row at
	 * L1/L2, and nothing else tied those two renderings together. `unitId` is
	 * that link: both carry `tool-<toolUseId>` (reasoning uses
	 * `reason-<stableKeyBase>-<step>`), so a future animated LOD transition can pair
	 * a card with the row it becomes instead of cross-fading unrelated boxes. Emitted
	 * as a `data-nf-unit` attribute; no layer reads it for layout.
	 */
	unitId?: string;
	/**
	 * Whether this row can be drilled into (a real tool call with an id).
	 *
	 * Height-affecting indirectly: it turns the row's leading "•" into a clickable
	 * chevron, which the measure layer reads as `expandable`. The row itself stays
	 * the same fixed height while collapsed.
	 */
	canDrillDown?: boolean;
	/**
	 * The full card payload rendered INSIDE this row when the reader drilled into
	 * it. `undefined` while collapsed, deliberately: a folded trace can hold
	 * hundreds of rows, and classifying every one of their payloads up front would
	 * undo the whole point of the fold. Only an expanded row pays.
	 *
	 * Shape depends on `cardKind`: a `ToolCallData` for an ordinary tool, a
	 * `SubagentCardData` for an Agent/Task/Send row — the drill-down must paint the
	 * same card the call gets at L3+, and a subagent's card is not the generic one.
	 */
	card?: unknown;
	/**
	 * Which card `card` holds — absent means "tool-call" (the overwhelmingly common
	 * case, and what every pre-existing producer emits). Read by the measure layer
	 * to pick `measureSubagentCard` vs `measureToolCall`, and by the render shell to
	 * dispatch `renderElement` the same way.
	 */
	cardKind?: "tool-call" | "subagent-card" | "auxiliary-content";
	/**
	 * The row is drilled open by the SYSTEM, not the reader: its call is blocked on a
	 * live permission request, and the card it opens onto is the only place the
	 * approve/deny form can live. See `isAwaitingPermissionForm`.
	 *
	 * Behaves like the L3+ card's `lodExempt`: the reader cannot fold it shut (the
	 * renderer binds no toggle), because a click would store an explicit expansion in
	 * `expandedTraceRows` that outlives the request — the row would stay open after the
	 * decision, exactly the residue the auto-drill must not leave behind. Height-neutral
	 * on its own (the height comes from the card); keyed by `traceRevision` because it
	 * changes what the renderer binds.
	 */
	pinnedOpen?: boolean;
	/** Steps to the right: 1 for a call a script made, 2 inside a group. Height-neutral. */
	indent?: number;
	/** A line for several calls: whether the rows after it are shown. Height-neutral. */
	groupOpen?: boolean;
}

export interface AdapterRoundFold {
	/** From the round's opening message to its last one, when both are stamped. */
	durationMs?: number;
}

export type PublishedCardFrame = "standalone" | "joined" | "last";

export type AdapterRenderUnit =
	| {
			kind: "segment";
			seg: AdapterSegment;
			publishedFrames?: ReadonlyMap<string, PublishedCardFrame>;
	  }
	| {
			kind: "activity";
			key: string;
			items: AdapterActivityInput[];
			sourceMessages: AdapterMessage[];
			/** The L1 fold of one finished round; absent on every other unit. */
			roundFold?: AdapterRoundFold;
			/** A restored earlier-toggle owns only its prefix, not the following independent rows. */
			visibleSuffix?: number;
	  }
	/**
	 * A ready-made element supplied by an opt-in host transform (the team page's chips and
	 * dividers). Passed through as its own top-level unit; the default build never emits one.
	 */
	| { kind: "element"; spec: ElementSpec };

/** One element to measure/render: which registry kind + its measure input. */
export interface ElementSpec {
	/** Paint only: adjacency can change without changing measured inRun/isLast. */
	cardRun?: "joined" | "last";
	kind: VListElementKind;
	/** Stable key for React / virtualization. */
	key: string;
	/** Measure input `data` for `measureElement(kind, data, …)`. */
	data: unknown;
	/** Persisted source coordinates for the transcript's visibility observer. */
	reasoningTranslationSources?: ReasoningTranslationVisibilityTarget[];
	reasoningTranslationEvidence?: ReasoningTranslationEvidence[];
	/** Per-kind measure extras (expand state / labels / viewportHeight). */
	opts?: Record<string, unknown>;
	/**
	 * True for the FIRST spec produced by a render-unit (a message segment, a
	 * whole tool-run, an activity trace, or a divider). Marks a top-level boundary
	 * so the layout can open a larger gap BEFORE this item (i.e. after the
	 * previous unit) while keeping intra-message content blocks and in-run tool
	 * cards tight. Height-neutral; consumed only by the gap resolver.
	 */
	unitStart?: boolean;
	/**
	 * LOD-INDEPENDENT identity of the content this element shows.
	 *
	 * `key` cannot serve this purpose: a folded batch mints keys like
	 * `toolrun-count-tool-<id>` from its first member, so the same tool has a
	 * different key at every level. `unitId` is the same string wherever the content
	 * appears — a `tool-call` card at L3+ and the trace row it folds into at L1/L2
	 * both carry `tool-<toolUseId>` — which is what a future animated LOD transition
	 * needs to pair the two renderings. Height-neutral; surfaced as `data-nf-unit`.
	 */
	unitId?: string;
	/**
	 * LOD-INDEPENDENT identity of the ACTIVITY GROUP this element belongs to.
	 *
	 * The morph admission window judges a group's members on the GROUP's box, because
	 * the two forms differ enormously: folded, a 12-tool group is one ~228px trace;
	 * expanded, it is 12 cards spanning ~4800px. Judged on their own boxes, the later
	 * cards fall outside the window that the folded rows all sit inside, so they pair
	 * with nothing and teleport while their neighbours ease.
	 *
	 * That box used to be derived from `unitStart`, which fails at exactly the level it
	 * is needed: at L3+ grouping is off, so every spec starts its own render unit, the
	 * flag is true for all of them, and the "group" box collapses to each element's own
	 * box. This id is instead assigned from the activity grouping that would apply at a
	 * LOW lod, computed at every level, so one group's members share it on both sides.
	 *
	 * Absent for anything outside an activity group — a markdown body, a bubble, a
	 * divider, a lone call — whose two forms are the same element and which is
	 * correctly judged on its own box. Height-neutral; assigned after the manifest,
	 * read only by the morph layer.
	 */
	morphGroupId?: string;
	/**
	 * HAND-OFF-STABLE identity of the content this element shows, for the lifecycle
	 * transition (a live element settling into its persisted form).
	 *
	 * `key` cannot serve across the hand-off for content blocks: a live block keys as
	 * `__streaming__-b<i>` and its persisted copy as `<msgId>-b<j>`, and the streaming
	 * index is not even stable — once an earlier block persists, the projection filters
	 * it out and every later live block's index shifts down, so `__streaming__-b0` can
	 * name the reasoning in one frame and the answer text in the next. A modern block's
	 * global id (`blk:<id>`) is the same on both sides, so it pairs the right two boxes.
	 *
	 * Absent where no such id exists (legacy blocks, synthetic lanes), in which case a
	 * consumer falls back to `key` AND requires the kind to match. Never painted, never
	 * part of `data`/`opts`: height- and cache-neutral.
	 */
	lifecycleId?: string;
	/** Body-only aliases shared by folded and standalone steps, not visual identities. */
	textBodyPreferences?: Readonly<Record<string, TextBodyPreference>>;
}

export interface TextBodyPreference {
	specKey: string;
	bodyKey?: string;
}

/**
 * The `lifecycleId` of a content block, or undefined when it has no durable id.
 *
 * Only a real block id qualifies: the accumulator's synthetic lane ids
 * (`streaming:text:0`, `streaming:reasoning:1`) have no persisted counterpart and
 * would pair with nothing.
 */
function contentBlockLifecycleId(block: AdapterContentBlock | undefined): string | undefined {
	const id = (block as { id?: unknown } | undefined)?.id;
	if (typeof id !== "string" || id.length === 0 || id.startsWith("streaming:")) return undefined;
	return `blk:${id}`;
}

/** Stable body preference identity across a live block's persisted message hand-off. */
export function textExpansionStateKey(specKey: string, lifecycleId?: string): string {
	return lifecycleId ? `text-lifecycle:${lifecycleId}` : specKey;
}

/** Resolve only the body preference; a folded row keeps its existing trace/row keys. */
export function resolveTextExpansionPreference(
	spec: Pick<ElementSpec, "key" | "lifecycleId" | "textBodyPreferences">,
	bodyKey?: string,
): TextBodyPreference {
	return (
		(bodyKey !== undefined ? spec.textBodyPreferences?.[bodyKey] : undefined) ?? {
			specKey: textExpansionStateKey(spec.key, spec.lifecycleId),
			bodyKey,
		}
	);
}

function adapterTextExpanded(
	ctx: AdapterContext,
	specKey: string,
	bodyKey?: string,
	lifecycleId?: string,
): boolean {
	return ctx.isTextExpanded?.(textExpansionStateKey(specKey, lifecycleId), bodyKey) ?? false;
}

/** The durable full-body address survives a repaired gap and a new LOD.
 * A new leading paragraph belongs to the repaired run, not the old one. */
function reasoningBodyAlias(
	ctx: AdapterContext,
	messageId: string | undefined,
	first: number,
	last: number,
	stepCount: number,
	startsWithProse: boolean,
	lifecycleId?: string,
) {
	if (!messageId || !lifecycleId || !ctx.reasoningStepRange) return;
	const start = ctx.reasoningStepRange(messageId, first);
	if (!start?.runId || `blk:${start.runId}` === lifecycleId) return;
	const end = ctx.reasoningStepRange(messageId, last);
	if (end?.runId !== start.runId) return;
	const extra = stepCount - (end.offset + end.count - start.offset);
	if (extra !== 0 && !(extra === 1 && startsWithProse)) return;
	const specKey = textExpansionStateKey("", `blk:${start.runId}`);
	return (step: number): TextBodyPreference | undefined =>
		step < extra ? undefined : { specKey, bodyKey: `seg${start.offset + step - extra}` };
}
export interface AdapterContext {
	lod: RenderLod;
	/** Explicit opt-in; absent/false preserves the historical projection. */
	compactAuxiliaryContent?: boolean;
	/** An external document has no live permission bridge. Never reserve an absent form. */
	questionReplayOnly?: boolean;
	/** Confirmed decisions by this reader, not passive inbox or tool status. */
	resolveQuestionStatus?: (
		toolUseId: string | undefined,
		toolCallId?: string,
	) => string | undefined;
	closedGenUiRequests?: ReadonlySet<string>;
	/** Explicit interaction override; undefined preserves the measure's default. */
	isExpanded?: (key: string) => boolean | undefined;
	/** Full body expansion; separate from the surrounding card's fold. */
	isTextExpanded?: (specKey: string, bodyKey?: string) => boolean;
	reasoningStepRange?: (
		messageId: string,
		blockIndex: number,
	) => { count: number; offset: number; runId?: string } | undefined;
	/** L3 / L4 explicit click override, separate from normal opened state. */
	isLodUserOverride?: (key: string) => boolean;
	showEarlier?: (key: string) => boolean;
	expandedRows?: (key: string) => readonly number[];
	/**
	 * Row-KEY addressed expansion, resolved as `(traceKey, rowKey) => boolean`.
	 *
	 * ⚠️ The channel `activity-trace` must use — and the ONLY kind that must, because
	 * only it can gain a row ABOVE an existing one while a turn streams. The activity
	 * fold expands one live reasoning block into one row PER STEP, so the moment the
	 * model emits another `**title**` every row after it shifts down by one. An index
	 * recorded at click time then addresses a different row: the tool the reader
	 * opened silently folds shut, and the row that inherited the index opens instead
	 * — the same click producing a different card mid-stream, plus a height change
	 * with no user action behind it (the very thing CONTRACT §0 forbids).
	 *
	 * Row keys are hand-off stable by construction: a tool row is `tool-<toolUseId>`
	 * live and persisted alike, and a reasoning row keys on its run ordinal within
	 * the unit (`stableKeyBase`). So a key survives exactly the frames an index does
	 * not. Both kinds of row read this channel — a tool row to drill into its card, a
	 * reasoning-step row to expand its markdown body.
	 *
	 * `expandedRows` stays for the append-only lists, whose ordinals are already
	 * stable: a `reasoning-steps` element (step N stays row N however many steps
	 * follow). The shell routes by kind
	 * (`traceRowFoldChannel`); an element read
	 * here must be written there, or the reader's fold lands in a channel nothing
	 * reads and the row stops opening.
	 */
	isRowExpanded?: (traceKey: string, rowKey: string) => boolean;
	/**
	 * Reader asked for the ORIGINAL text of a translated body (reasoning runs).
	 *
	 * Height-affecting, so it must be resolved during adaptation like every other
	 * interaction state: the two languages wrap differently, and the exact path
	 * paints at the predicted geometry.
	 */
	showOriginal?: (key: string) => boolean;
	/**
	 * Reader opened a subagent card's PROMPT body.
	 *
	 * A separate channel from `isExpanded`, which folds the card as a whole: the
	 * chunked SubagentCard keeps its own `showPrompt` state, and reusing one key
	 * would make opening a card also unfold its prompt. Height-affecting, so it is
	 * resolved here like every other interaction state.
	 */
	isPromptOpen?: (key: string) => boolean;
	/**
	 * Reader expanded a subagent card's FILE-CHANGE list.
	 *
	 * Independent of `isPromptOpen` for the same reason that one is independent of
	 * `isExpanded`: a reader who wants the prompt does not necessarily want 220 file
	 * rows, and sharing a key would tie the two. Height-affecting — the expanded list
	 * draws every row instead of the capped head.
	 */
	isFileChangesOpen?: (key: string) => boolean;
	/**
	 * The reader's view of an outline plan card's tree (ExitPlanMode of an outline session):
	 * which nodes and texts they opened. Undefined: the overview (root and two levels).
	 * Height-affecting, so it is resolved here like every other fold.
	 */
	planTreeView?: (key: string) => PlanTreeView | undefined;
	/** L4 recency window. Undefined preserves the old "all recent" fallback. */
	recentMessageIds?: ReadonlySet<string>;
	/** Viewport height for isPlan tool-call cap (0.85×). */
	viewportHeight?: number;
	/** i18n labels for system cards / traces, passed through to measures. */
	labels?: Record<string, string>;
	/**
	 * Whether an error card may offer the "turn off image generation and retry"
	 * provider fix, given that card's error text.
	 *
	 * Injected by the shell because eligibility depends on the current user's role
	 * and the narrator's resolved provider — neither of which the pure adapter may
	 * read. Availability changes the contents of the fixed action bar, not its height.
	 */
	canOfferProviderFix?: (errorText: string) => boolean;
	/**
	 * Whether this error card may offer "test the current model", given its text.
	 *
	 * Same contract as `canOfferProviderFix`: admin-only and network-error-only, so
	 * eligibility depends on the current user and the narrator's model — facts the
	 * pure adapter may not read. Both controls share the same fixed bar.
	 */
	canOfferModelTest?: (errorText: string) => boolean;
	/** Pure resolvers injected by the shell; deterministic fallbacks keep tests simple. */
	resolveReasoningSegments?: (text: string) => ReasoningSegment[];
	resolveToolCategory?: (toolName: string, input?: unknown) => string;
	resolveToolColor?: (toolName: string, input?: unknown) => string;
	resolveToolTitle?: (tc: AdapterToolItem["tc"]) => string;
	/**
	 * Authoritative header summary (tool-display's `getSummary`), injected by the
	 * shell so the vlist header text matches the chunked ToolCallCard exactly.
	 *
	 * Without it the adapter can only read plain fields off `inputJson`, so any
	 * tool whose input was truncated server-side (`{_truncated:true, preview,
	 * _hints}`) renders a header with no target — the path/command lives in
	 * `_hints` or inside the preview JSON, which only `getSummary` decodes.
	 * Height-neutral: the header is one truncated single-line slot.
	 */
	resolveToolSummary?: (tc: AdapterToolItem["tc"]) => string;
	/**
	 * Label detail for ONE subagent recent-call row, from the tool name plus the
	 * whitelisted short input keys the server projected (`inputSummary`).
	 *
	 * A separate resolver from `resolveToolSummary` because these rows never carry a
	 * tool call: the activity query deliberately does not select `input_json` (it can
	 * hold a whole file), so all the row has is the projection. The shell injects the
	 * same formatter the chunked row uses, so the two cannot word one call
	 * differently. Height-neutral: the row title is a single truncating line.
	 */
	resolveSubagentRecentSummary?: (toolName: string, inputSummary: unknown) => string | null;
	/**
	 * True when a tool/subagent item currently has a pending permission request
	 * (injected by the shell from the live WS permission list). Forces the card
	 * expanded (lodExempt) so its permission form area is visible. The form itself
	 * is mounted by the integration layer (vlist-permission-bridge) and measured
	 * after paint; this flag only governs the expand decision + a revision string
	 * so the card re-measures when the permission appears/disappears.
	 */
	resolveHasPendingPermission?: (toolUseId: string | undefined, toolCallId?: string) => boolean;
	/**
	 * ARITHMETIC height of the live permission form a card will host, for the first
	 * frame: the shell predicts it from the pending request (`measureInlinePermission`
	 * over the regions that request will paint) so the card reserves the form's box on
	 * the commit the request lands, instead of growing once the form has painted.
	 *
	 * Returns undefined for a tool with no InlinePermission form (no live request, or
	 * one hosted some other way — AskUserQuestion's banner, a subagent card), in which
	 * case the card keeps its previous behaviour.
	 */
	resolvePermissionFormPrediction?: (toolUseId: string | undefined, toolCallId?: string) => unknown;
	/**
	 * The painted height of that form once it has mounted (reported by the render
	 * layer's observer, outer margin included). Wins over the prediction: the form can
	 * grow from the reader's own input (a multi-line feedback, the plan editor) and
	 * from async content (a StructSed diff preview loading), and only a real reading
	 * knows. The card stays a FIXED, clipped row either way — the value just arrives
	 * through the layout instead of an unclipped post-paint box.
	 */
	resolvePermissionFormHeight?: (toolUseId: string | undefined) => number | undefined;
	/**
	 * The tool-use id of the MOST RECENT spec://tasks.json operation in the loaded
	 * window (the same identity the chunked path's task-board spinner keys on).
	 * That one card keeps its full expanded task board at every LOD — it never
	 * folds into a count batch and never collapses to a bare header at L3 / L4.
	 *
	 * A resolver (not a snapshot) so the identity the shell tracks can move with
	 * each rebuild without the adapter caching a stale value; the shell's closure
	 * reads the current id at adapt time. Height-affecting (the card's expanded
	 * geometry replaces a folded row's), resolved during adaptation like every
	 * other interaction state.
	 */
	resolveLatestSpecTasksToolUseId?: () => string | null;
	/**
	 * Full (un-truncated) tool input / output for a tool use, once the shell has
	 * fetched it.
	 *
	 * Large payloads arrive as `{_truncated:true, preview}` wrappers, so an expanded
	 * card could only ever show the preview — the chunked path swaps in the full
	 * body via `useToolCallDetail`. These resolvers are that swap: the shell fetches
	 * on demand and hands the result back here, and the new Map identity rebuilds
	 * the document (the measure cache keys on the body length, so the taller card is
	 * re-measured rather than served stale).
	 */
	resolveFullToolInput?: (
		toolUseId: string | undefined,
		ref?: AdapterToolDetailRef,
		writeInput?: unknown,
	) => unknown;
	resolveFullToolOutput?: (toolUseId: string | undefined, ref?: AdapterToolDetailRef) => unknown;
	/**
	 * A LIVE pending permission's `suggestions`, which win over the tool call's
	 * persisted `permissionSuggestions` when resolving a reflection gate (same
	 * precedence as the chunked `getToolCallReflection`). Reflection state is
	 * otherwise already present in the loaded message tree, so this resolver only
	 * covers the in-flight window.
	 */
	resolvePendingPermissionSuggestions?: (
		toolUseId: string | undefined,
		toolCallId?: string,
	) => unknown[] | undefined;
	/**
	 * Plan body carried by a pending permission request, when the tool call itself
	 * has none yet.
	 *
	 * File-based ExitPlanMode plans are resolved server-side into the permission
	 * payload but never enter the streamed `tool_use` input, so `tc.inputJson.plan`
	 * stays empty until a reload rehydrates it from the DB. Without this fallback
	 * a freshly submitted file-based plan renders an empty body (the chunked card
	 * solves it the same way — see ToolCallCard's pendingPlanFallback).
	 *
	 * The shell must derive this resolver from the live pending-permission list so
	 * its identity changes when the plan text arrives; the document rebuild is what
	 * makes the new text observable.
	 */
	resolvePendingPlan?: (toolUseId: string | undefined, toolCallId?: string) => string | undefined;
	/**
	 * Reader enabled "show token usage per turn". When false (the default) NO
	 * turn-usage spec is emitted at all, so the item list — and therefore every
	 * measurement cache key — is byte-identical to a build without the feature.
	 * That is why this is a plain boolean rather than a revision folded into the
	 * cache key: toggling it changes the item COUNT, which already invalidates the
	 * layout.
	 */
	showTokenUsage?: boolean;
	/**
	 * Viewport is phone-sized, which SPLITS the trailing usage summary across two
	 * lines (the chunked path does this with CSS breakpoints, which a zero-DOM
	 * height model cannot observe — so the decision is an explicit measure input).
	 */
	compactUsageLines?: boolean;
	/** Locale-aware number grouping for the usage lines; defaults to `String`. */
	formatUsageNumber?: UsageNumberFormatter;
}

// ─────────────────────────────────────────────────────────────────────────────
// Block classification (mirrors message-segments.classifyBlock content lane).
// ─────────────────────────────────────────────────────────────────────────────

/** System/message subtype → system-simple vs system-text vs plan/card kinds. */
const SYSTEM_SIMPLE_SUBTYPES = new Set([
	"compact",
	"segment_compact",
	"merge_summary",
	// spec_continuation / spec_blocked_continuation are NOT here: FRAMED_SPEC_TASK_CARDS
	// intercepts them first and the bubble draws the task row itself. Listing them here
	// would route them to the clamped single-line card the redesign removed.
	// review_feedback is NOT here either, nor in SYSTEM_TEXT_SUBTYPES: a conclusion is a
	// markdown DOCUMENT with an action, so it gets its own `review-card` element (a header
	// over a capped scroll box). A clamped line could not show the findings and a
	// plain-text card could not render them.
]);
const SYSTEM_TEXT_SUBTYPES = new Set([
	"info",
	"error",
	"bash_command",
	"tool_loaded",
	"tool_unloaded",
	"spec_goal_added",
	"spec_fork_carryover",
	"spec_context_cleared",
	// Server-authored injected content on its OWN message row (see
	// server/services/narrator-injection.ts). It replaces the side-car channel, whose
	// rows had no message of their own and had to be hosted by a neighbour.
	"system_injection",
]);
/** Extra recognized system block types beyond the simple/text sets. */
/** One ellipsized line is all the resolved card shows; more is wasted payload. */
const ASK_IN_PASSING_QUOTE_CHARS = 200;
const SYSTEM_OTHER_TYPES = new Set([
	"knowledge_hint",
	"ask_in_passing",
	"subagent_recovery",
	"modeltrace_result",
]);
/**
 * Block types that make a role=user message render as a SYSTEM card rather than a
 * chat bubble.
 *
 * `role` is a PROTOCOL field, not an authorship one: several server-authored cards
 * are persisted as role=user precisely so the provider includes them in history.
 * MessageBubble matches all of these BEFORE it ever reaches its `isUser` branch,
 * so the role they were stored under never reaches its rendering decision. The
 * vlist adapter dispatches on role first, so it needs this explicit allow-list to
 * reach the same cards.
 *
 * Each entry carries no text block of its own, so the bubble branch paints an
 * empty indigo box with just a header:
 *   - `bash_command`, `tool_loaded`, `tool_unloaded` — `/bash` + tool load notices.
 *   - `segment_compact` — `persistSegmentCompactMarker` inserts role=user, and the
 *     block holds only `{status, messageCount, summary}`. Missing it also stripped
 *     the row of its summary-modal affordance, since the compact interaction is
 *     resolved from a `system-simple` payload (see vlist-compact-target).
 *
 * Deliberately NOT listed, even though MessageBubble also matches them ahead of
 * its `isUser` branch:
 *   - `merge_summary` / `review_feedback` — persisted via persistSystemMessage
 *     (role=sys), so they never arrive here as role=user. Listing them anyway
 *     would hijack role=user INJECTION rows that carry one as an extra block,
 *     whose leading `system_injection` block owns the row.
 *   - `ask_in_passing` — inserted as role=system.
 *   - `compact` — MessageBubble matches it INSIDE its role system/sys/disp branch,
 *     so a role=user `compact` block is not a marker.
 */
const USER_SYSTEM_CARD_TYPES = new Set([
	"bash_command",
	"tool_loaded",
	"tool_unloaded",
	"segment_compact",
]);

/** The named context parts of an outline session's built-in views (outline plan PR 4). */
const OUTLINE_VIEW_LABEL_KEYS: Readonly<Record<string, string>> = {
	"outline.tasks": "contextViewOutlineTasks",
	"outline.behavior": "contextViewOutlineBehavior",
};

/**
 * The line a host `context_update` row reads as when it updates an outline session's views:
 * "Context updated: Current tasks / Behavior boundary" in the reader's language, other keys as
 * they are. Null for any other row, which keeps the stored notice text. The stored row is not
 * changed: its English text names the keys, and the change itself is in its snapshot.
 */
function outlineViewUpdateLine(
	blocks: readonly AdapterContentBlock[],
	ctx: AdapterContext,
): string | null {
	const keys = contextUpdateKeys(blocks);
	if (!keys?.some((key) => OUTLINE_VIEW_LABEL_KEYS[key])) return null;
	const names = keys.map((key) => {
		const label = OUTLINE_VIEW_LABEL_KEYS[key];
		return label ? sysLabel(ctx, label) : key;
	});
	return formatSysLabel(ctx, "contextViewsUpdated", { parts: names.join(" / ") });
}

/** True when a block type is a recognized system-card block (used to locate the
 * meaningful block within a system message, which may not be blocks[0]). */
function isRecognizedSystemBlockType(type: string): boolean {
	return (
		SYSTEM_SIMPLE_SUBTYPES.has(type) ||
		SYSTEM_TEXT_SUBTYPES.has(type) ||
		SYSTEM_OTHER_TYPES.has(type) ||
		// Framed cards (spec_continuation, merge_summary, review_feedback) are recognized
		// here too: spec_continuation left SYSTEM_SIMPLE_SUBTYPES when the bubble began
		// drawing its row itself, but the system-block scan must still find it.
		FRAMED_SYSTEM_CARDS.has(type)
	);
}

/** Map a single content block to an element kind (content lane only). */
export function classifyContentBlock(block: AdapterContentBlock): VListElementKind | null {
	switch (block.type) {
		case "text":
			return block.text?.trim() ? "markdown" : null;
		case "image":
		case "audio":
		case "video":
		case "text_file":
		case "image_generation":
			return "media";
		case "reasoning":
		case "thinking":
			return "reasoning";
		case "web_search":
			return "web-search";
		default:
			return null;
	}
}

// ─────────────────────────────────────────────────────────────────────────────
// Data extraction per kind.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Assistant markdown, with source citations projected into the text.
 *
 * Only reached for assistant messages (the user and system branches return
 * earlier), which is what makes the legacy-marker pass safe here: a user quoting
 * `citeturn…` keeps their text verbatim, while a historical assistant row gets
 * the marker replaced by a numbered reference without a DB migration.
 *
 * The projection emits plain Markdown links, so VList and Pixi reuse the existing
 * href measurement and click handling instead of each growing a citation renderer.
 */
function markdownData(block: AdapterContentBlock): string {
	const text = block.text ?? "";
	if (!text) return text;
	return resolveAssistantTextDisplay(text, block.citations ?? undefined).display;
}

/**
 * The CANONICAL text of one reasoning run — the single string both levels parse.
 *
 * The two levels used to disagree structurally: `adaptContentBlocks` (L3+) joins a
 * run's blocks and parses the concatenation, while the activity fold pushed blocks
 * one by one and parsed each alone. For a run whose `**title**` is split across a
 * block boundary the two see different step counts (measured: 1 step joined vs 2
 * parsed separately), so step `sN` on one side can be a different step than `sN` on
 * the other. That is why the cross-level identity was gated to single-block runs.
 *
 * Routing both sides through this function removes the disagreement at its source
 * instead of declining to animate: parse the same string, get the same steps, and
 * the gate becomes unnecessary. The separator must stay `\n\n` — a run's blocks are
 * consecutive paragraphs of one thought, and joining them with a single newline
 * would let a title absorb the following paragraph.
 */
export function canonicalReasoningRunText(blocks: readonly AdapterContentBlock[]): string {
	return joinRunText(blocks.map((block) => block.thinking ?? block.text ?? ""));
}

/** Join one run's per-block strings. Blank blocks drop out; see the separator note. */
function joinRunText(parts: readonly string[]): string {
	return parts.filter((value) => value.length > 0).join("\n\n");
}

/** Keep untranslated source visible until its own translation is ready. */
function canonicalReasoningRunTranslation(blocks: readonly AdapterContentBlock[]): string | null {
	let translated = false;
	const parts = blocks.map((block) => {
		const source = block.thinking ?? block.text ?? "";
		if (!source.length) return source;
		const replacement = reasoningBlockDisplayText(block);
		if (!replacement) return source;
		translated = true;
		return replacement;
	});
	return translated ? joinRunText(parts) : null;
}

/** Display only. Step identities, grouping and geometry always come from the source. */
export function reasoningRunDisplayText(blocks: readonly AdapterContentBlock[]): string {
	return canonicalReasoningRunTranslation(blocks) ?? canonicalReasoningRunText(blocks);
}

function reasoningData(blocks: AdapterContentBlock[], isStreaming: boolean) {
	const text = canonicalReasoningRunText(blocks);
	const translatedText = canonicalReasoningRunTranslation(blocks);
	const displayText = translatedText ?? text;
	return {
		text,
		translatedText,
		isStreaming,
		stepCount: blocks.length,
		charCount: displayText.length,
	};
}

/** Longest title a trace row shows before `truncateTitle` clips it. */
const TITLE_MAX_CHARS = 80;

function truncateTitle(raw: string): string {
	return raw.length > TITLE_MAX_CHARS ? `${raw.slice(0, 77)}…` : raw;
}

function reasoningStepTitle(segment: ReasoningSegment): string {
	if (segment.title) return truncateTitle(segment.title);
	const firstLine = segment.body.split("\n").find((line) => line.trim().length > 0) ?? "";
	return truncateTitle(firstLine.trim());
}

/**
 * A reasoning step's revealable markdown body, or null when there is nothing to
 * reveal (an empty step, or one that is nothing but its own title).
 *
 * Null matters rather than an empty string: `isExpandable` in the measure layer
 * treats a blank body as non-expandable, so a title-only step keeps the "•" dot
 * and cannot be clicked into an empty box.
 */
function reasoningStepBody(segment: ReasoningSegment): string | null {
	if (segment.isEmpty) return null;
	const trimmed = segment.body.trim();
	if (trimmed.length === 0) return null;
	// An untitled step's title IS its first body line, so a body that is that ONE
	// line has nothing more to show — unless the title had to be truncated, in
	// which case expanding reveals the rest of it.
	if (!segment.title && !trimmed.includes("\n") && trimmed.length <= TITLE_MAX_CHARS) return null;
	return segment.body;
}

/**
 * `unitId` provenance for the steps of ONE reasoning run at L3+.
 *
 * Absent → the steps get no cross-level identity, which is the correct outcome whenever
 * the L1/L2 side could not agree on one either: a streaming message (its id changes at
 * the hand-off) or a multi-block run (the two levels parse different text — see
 * `reasoningStepUnitId`).
 */
interface ReasoningStepUnitSource {
	messageId: string;
	runStartBlockIndex: number;
}

function reasoningStepsData(
	segments: ReasoningSegment[],
	isStreaming: boolean,
	ctx: AdapterContext,
	unitSource?: ReasoningStepUnitSource,
	translationSteps?: ReadonlySet<number>,
	translatedRunText?: string | null,
) {
	return {
		steps: segments.map((segment, index) => ({
			title: reasoningStepTitle(segment),
			// A translation need not have a one-to-one step mapping. Offer the
			// entire run once, on the last row (also visible in the bounded tail).
			...(translatedRunText && index === segments.length - 1 ? { translatedRunText } : {}),
			body: segment.isEmpty ? null : segment.body,
			shimmer: isStreaming && index === segments.length - 1,
			key: `seg${index}`,
			...(translationSteps?.has(index) ? { sourceRanges: true } : {}),
			// Same string the folded row of this step carries at L1/L2, so the two
			// renderings pair across the level switch. Height-neutral passthrough.
			...(unitSource
				? {
						unitId: reasoningStepUnitId(unitSource.messageId, unitSource.runStartBlockIndex, index),
					}
				: {}),
		})),
		headerLabel: sysLabel(ctx, "reasoning"),
		headerCount: countLabel(ctx, "reasoningSteps", segments.length),
	};
}

function webSearchData(block: AdapterContentBlock, ctx: AdapterContext) {
	const isSearching = block.status && block.status !== "completed";
	const labelKey = isSearching
		? block.status === "searching"
			? "webSearching"
			: "webSearchPreparing"
		: "webSearched";
	return {
		query: block.query ?? null,
		queries: block.queries ?? null,
		status: block.status ?? null,
		label: sysLabel(ctx, labelKey),
	};
}

/**
 * Attachment payload for a user bubble's image / audio / video / text_file block. `type` plus
 * the image's intrinsic `width`/`height` are height-relevant (known dimensions
 * reserve an aspect-ratio-fitted box; absent ones fall back to the fixed
 * placeholder height); the rest are render-only fields the integration layer
 * needs to resolve a blob src.
 *
 * `uploadNarratorId` falls back to the message's own narrator, matching
 * MessageBubble's `block.uploadNarratorId ?? message.narratorId ?? narratorId`.
 */
function userAttachmentData(block: AdapterContentBlock, msg: AdapterMessage) {
	if (block.type === "file_reference") {
		return fileReferenceDisplay({
			type: "file_reference",
			reference: block.reference as FileReference,
		});
	}
	const uploadNarratorId = readNonEmptyString(block, "uploadNarratorId") ?? msg.narratorId;
	if (block.type === "audio" || block.type === "video") {
		return {
			type: block.type,
			mediaId: block.mediaId ?? null,
			previewUrl: block.previewUrl ?? null,
			filename: block.filename ?? null,
			mediaType: block.mediaType ?? null,
			size: typeof block.size === "number" ? block.size : null,
			uploadNarratorId: uploadNarratorId ?? null,
		};
	}
	return {
		type: block.type,
		imageId: block.imageId ?? null,
		previewUrl: block.previewUrl ?? null,
		filename: block.filename ?? null,
		mediaType: block.mediaType ?? null,
		size: typeof block.size === "number" ? block.size : null,
		// Intrinsic pixel size, persisted at upload time (imageRefToContentBlock).
		// HEIGHT-RELEVANT: the measure layer fits the box by aspect ratio.
		width: typeof block.width === "number" ? block.width : null,
		height: typeof block.height === "number" ? block.height : null,
		uploadNarratorId: uploadNarratorId ?? null,
		// HEIGHT-NEUTRAL: a text-file attachment's on-disk path, forwarded so the
		// render layer can open it in a file panel. It never affects the reserved
		// row height (measure keeps TEXT_FILE_HEIGHT), so adding it cannot shift
		// any predicted geometry.
		filePath: readNonEmptyString(block, "filePath") ?? null,
		// HEIGHT-NEUTRAL: an authenticated endpoint serving the bytes (chat
		// attachments) — resolved by VListImage's fetchUrl lane, never measured.
		fetchUrl: readNonEmptyString(block, "fetchUrl") ?? null,
	};
}

/** The header is measured, including real upstream diagnostics; never infer an error. */
function imageGenerationStatusText(ctx: AdapterContext, block: AdapterContentBlock): string {
	let key = "imageGenerationNoImage";
	if (block.status === "generating") key = "imageGenerating";
	else if (block.status === "in_progress") key = "imageGenerationPreparing";
	else if (block.status === "failed") key = "imageGenerationFailed";
	else if (block.status === "cancelled") key = "imageGenerationCancelled";
	else if (block.status === "incomplete") key = "imageGenerationIncomplete";
	else if (
		(!block.status || block.status === "completed") &&
		((typeof block.result === "string" && block.result.trim()) ||
			(typeof block.savedPath === "string" && block.savedPath.trim()))
	)
		key = "imageGenerated";
	const label = sysLabel(ctx, key);
	const diagnostic = [block.errorCode, block.error]
		.filter((value) => typeof value === "string" && value.trim())
		.join(": ");
	return diagnostic ? `${label}: ${diagnostic}` : label;
}

function mediaData(block: AdapterContentBlock, ctx: AdapterContext) {
	// measureMedia dispatches on `type`.
	if (block.type === "audio" || block.type === "video") {
		return {
			type: block.type,
			mediaId: block.mediaId ?? null,
			previewUrl: block.previewUrl ?? null,
			filename: block.filename ?? null,
			mediaType: block.mediaType ?? null,
			size: typeof block.size === "number" ? block.size : null,
			uploadNarratorId: readNonEmptyString(block, "uploadNarratorId") ?? null,
		};
	}
	return {
		type: block.type,
		imageId: block.imageId ?? null,
		previewUrl: block.previewUrl ?? null,
		filename: block.filename ?? null,
		mediaType: block.mediaType ?? null,
		status: block.status ?? null,
		error: block.error ?? null,
		errorCode: block.errorCode ?? null,
		revisedPrompt: block.revisedPrompt ?? null,
		// The image SOURCE fields. `savedPath` is the normal one (the base64 payload
		// is written to disk and only the path persisted); `result` survives only when
		// that write failed, and `partialSavedPath` is the streaming preview.
		result: block.result ?? null,
		savedPath: block.savedPath ?? null,
		partialSavedPath: block.partialSavedPath ?? null,
		width: block.width ?? null,
		height: block.height ?? null,
		...(block.type === "image_generation"
			? { statusText: imageGenerationStatusText(ctx, block) }
			: {}),
	};
}

// ─────────────────────────────────────────────────────────────────────────────
// Public: segment → ElementSpec[]
// ─────────────────────────────────────────────────────────────────────────────

function adaptAuxiliaryContent(
	msg: AdapterMessage,
	projection: AuxiliaryContentProjection,
	ctx: AdapterContext,
): ElementSpec {
	const key = auxiliaryContentKey(msg, projection.blockIndex);
	const opened = ctx.isExpanded?.(key);
	const lodUserOverride = ctx.isLodUserOverride?.(key) ?? false;
	const recent = !ctx.recentMessageIds || (!!msg.id && ctx.recentMessageIds.has(msg.id));
	const defaultOpened = ctx.lod === 5 || (ctx.lod === 4 && recent);
	const includeDetail =
		opened === true || lodUserOverride || (ctx.lod >= 4 && defaultOpened && opened !== false);
	return {
		kind: "auxiliary-content",
		key,
		unitId: key,
		lifecycleId: contentBlockLifecycleId(projection.block as AdapterContentBlock),
		data: buildAuxiliaryContentData(projection, {
			labels: ctx.labels,
			includeDetail,
			preview: ctx.lod === 4 && opened !== true && !lodUserOverride,
			id: key,
		}),
		opts: {
			isRecent: recent,
			defaultOpened,
			lodUserOverride,
			...(opened === undefined ? {} : { opened }),
			preferOpen: false,
			viewportHeight: ctx.viewportHeight,
			collapsesByLod: ctx.lod <= 3 || (ctx.lod === 4 && !recent),
		},
	};
}

/** New-mode path: visible physical order is authoritative, including mixed messages. */
function adaptOrderedContextBlocks(
	msg: AdapterMessage,
	visibleBlockIndices: number[] | undefined,
	ctx: AdapterContext,
): ElementSpec[] | null {
	if (msg.origin === "user") return null;
	const blocks = messageBody(msg);
	// From L3 up agent messages stay out of the row projection and keep their bubbles.
	const auxiliary = auxiliaryContentViews(msg, visibleBlockIndices, {
		communication: compactsCommunication(ctx.compactAuxiliaryContent, ctx.lod),
	});
	const allViews = [...contextBlockViews(blocks), ...injectionBlockViews(blocks)];
	// Whole messages without auxiliary content keep their specialized receipt/control path.
	// Only a filtered remainder needs the ordered dispatcher after grouping split a message.
	if (auxiliary.length === 0 && (!visibleBlockIndices || allViews.length === 0)) return null;
	const visible = visibleBlockIndices ? new Set(visibleBlockIndices) : undefined;
	const visibleViews = allViews.filter((view) => !visible || visible.has(view.blockIndex));
	const views = new Map(visibleViews.map((view) => [view.blockIndex, view]));
	const auxiliaryByIndex = new Map(auxiliary.map((view) => [view.blockIndex, view]));
	const owned = new Set(visibleViews.flatMap((view) => view.sourceIndices));
	const auxiliaryOwned = new Set(auxiliary.flatMap((view) => view.sourceIndices));
	const indices = [...(visibleBlockIndices ?? blocks.map((_, index) => index))].sort(
		(a, b) => a - b,
	);
	const specs: ElementSpec[] = [];
	const idBase = msg.id ?? "msg";
	for (const index of indices) {
		const projection = auxiliaryByIndex.get(index);
		if (projection) {
			specs.push(adaptAuxiliaryContent(msg, projection, ctx));
			continue;
		}
		const view = views.get(index);
		if (view) {
			const block = { ...blocks[index], ...view.block } as AdapterContentBlock;
			const spoken = adaptSpokenInjection(block, idBase, index, block.modelText ?? "", msg, ctx);
			const framed =
				!spoken && adaptFramedSystemCard(block, idBase, index, msg, block.modelText ?? "", ctx);
			if (spoken) specs.push(...spoken);
			else if (framed) specs.push(framed);
			else specs.push(adaptSystemBlock(block.type, block, idBase, msg, ctx, index));
			continue;
		}
		if (owned.has(index) || auxiliaryOwned.has(index)) continue;
		const block = blocks[index];
		if (!block) continue;
		if (msg.role === "assistant") {
			specs.push(...adaptMessage(msg, [index], { ...ctx, compactAuxiliaryContent: false }));
		} else if (block.type === "text" && block.text?.trim()) {
			specs.push({ kind: "markdown", key: elementKey(idBase, msg, index), data: block.text });
		} else if (isRecognizedSystemBlockType(block.type)) {
			specs.push(adaptSystemBlock(block.type, block, idBase, msg, ctx, index));
		}
	}
	return specs;
}

/** Render native/legacy context blocks independently while preserving physical order. */
function adaptContextBlocks(
	blocks: readonly AdapterContentBlock[],
	idBase: string,
	msg: AdapterMessage,
	ctx: AdapterContext,
): ElementSpec[] {
	const specs: ElementSpec[] = [];
	const views = Array.from(
		new Map(
			[...contextBlockViews(blocks), ...injectionBlockViews(blocks)].map((view) => [
				view.blockIndex,
				view,
			]),
		).values(),
	).sort((a, b) => a.blockIndex - b.blockIndex);
	const owned = new Set(views.flatMap((view) => view.sourceIndices));
	for (const view of views) {
		const index = view.blockIndex;
		const modelText = view.block.modelText ?? "";
		const spoken = adaptSpokenInjection(
			view.block as AdapterContentBlock,
			idBase,
			index,
			modelText,
			msg,
			ctx,
		);
		if (spoken) {
			specs.push(...spoken);
			continue;
		}
		const framed = adaptFramedSystemCard(
			view.block as AdapterContentBlock,
			idBase,
			index,
			msg,
			modelText,
			ctx,
		);
		if (framed) {
			specs.push(framed);
			continue;
		}
		specs.push(
			adaptSystemBlock(view.block.type, view.block as AdapterContentBlock, idBase, msg, ctx, index),
		);
	}
	for (let index = 0; index < blocks.length; index++) {
		const block = blocks[index];
		if (!block || owned.has(index) || block.type !== "text" || !block.text?.trim()) continue;
		specs.push({ kind: "markdown", key: `${elementKey(idBase, msg, index)}`, data: block.text });
	}
	return specs;
}

/** Adapt one RenderSegment to a list of element specs (measure-ready). */
export function adaptSegment(seg: AdapterSegment, ctx: AdapterContext): ElementSpec[] {
	switch (seg.kind) {
		case "message":
			return adaptMessage(seg.msg, seg.visibleBlockIndices, ctx).map((spec) => {
				if (spec.kind === "injection-bubble") {
					spec.opts = {
						...spec.opts,
						textExpanded: adapterTextExpanded(ctx, spec.key, undefined, spec.lifecycleId),
					};
				}
				return spec;
			});
		case "tool-run":
			return adaptToolRun(seg.items, ctx);
	}
}

/**
 * A long unstructured run does not need step parsing at all. Probe only appended
 * bytes after the first frame; importantly, the preview budget is applied BEFORE
 * the paragraph parser could allocate a full-size growing body. The original text
 * stays in reasoningData for the measure's bounded preview / explicit expansion.
 * A bold marker anywhere falls back to the exact parser, preserving step identity.
 */
// Probe entries retain source strings too. Count AND per-entry byte-like character
// budgets keep these classification caches from bypassing the measurement budget.
const REASONING_PROBE_MAX_SOURCE_CHARS = 1_000_000;
const plainReasoningProbes = new Map<string, { text: string; hasBold: boolean }>();

function isLongPlainReasoning(key: string, text: string): boolean {
	if (text.length <= TEXT_PREVIEW_MAX_CHARS) return false;
	const previous = plainReasoningProbes.get(key);
	const appendOnly = previous && text.startsWith(previous.text);
	const hasBold = appendOnly
		? previous.hasBold || text.indexOf("**", Math.max(0, previous.text.length - 1)) >= 0
		: text.includes("**");
	if (plainReasoningProbes.size >= 4 && !plainReasoningProbes.has(key)) {
		const oldest = plainReasoningProbes.keys().next().value;
		if (oldest !== undefined) plainReasoningProbes.delete(oldest);
	}
	if (text.length <= REASONING_PROBE_MAX_SOURCE_CHARS) {
		plainReasoningProbes.set(key, { text, hasBold });
	} else plainReasoningProbes.delete(key);
	return !hasBold;
}

/** One titled, still-growing paragraph: retain a lazy source range instead of
 * splitting/rejoining its whole body on every delta. A later blank paragraph
 * returns to the exact parser, so additional steps keep their existing identity.
 */
interface SingleStepProbe {
	text: string;
	title: string;
	bodyStart: number;
	pendingBlankLine: boolean;
	multipleParagraphs: boolean;
}
const singleStepProbes = new Map<string, SingleStepProbe>();

function longSingleReasoningStep(key: string, text: string): ReasoningSegment[] | null {
	if (text.length <= TEXT_PREVIEW_MAX_CHARS) return null;
	let probe = singleStepProbes.get(key);
	let scanStart: number;
	if (probe && text.startsWith(probe.text)) {
		scanStart = probe.text.length;
	} else {
		// Classify only the bounded prefix, before full paragraph parsing/preparation.
		const heading = /^\s*\*\*([^\r\n]*?)\*\*\r?\n[ \t\r\n]*/.exec(
			text.slice(0, TEXT_PREVIEW_MAX_CHARS),
		);
		if (!heading?.[1]?.trim() || heading[1].includes("**")) return null;
		probe = {
			text: "",
			title: heading[1].trim(),
			bodyStart: heading[0].length,
			pendingBlankLine: false,
			multipleParagraphs: false,
		};
		scanStart = probe.bodyStart;
	}
	// Incremental structural scan. Whitespace after a newline is carried across
	// chunks, including a split CRLF. Conservative matches merely fall back.
	if (!probe.multipleParagraphs) {
		for (let i = scanStart; i < text.length; i++) {
			const char = text.charCodeAt(i);
			if (char === 10) {
				if (probe.pendingBlankLine) {
					probe.multipleParagraphs = true;
					break;
				}
				probe.pendingBlankLine = true;
			} else if (char !== 32 && char !== 9 && char !== 13) probe.pendingBlankLine = false;
		}
	}
	probe.text = text;
	if (singleStepProbes.size >= 4 && !singleStepProbes.has(key)) {
		const oldest = singleStepProbes.keys().next().value;
		if (oldest !== undefined) singleStepProbes.delete(oldest);
	}
	if (text.length <= REASONING_PROBE_MAX_SOURCE_CHARS) {
		singleStepProbes.set(key, probe);
	} else singleStepProbes.delete(key);
	if (probe.multipleParagraphs) return null;
	const body = text.slice(probe.bodyStart).trim();
	return [{ title: probe.title, body, isEmpty: body.length === 0 || body === "<!-- -->" }];
}

/**
 * The key base of a message's element `index`: its block — `${idBase}-blk[<blockId>]`,
 * plus `+<offset>` for a later element of a multi-element block — so the key stays put
 * when blocks before it come or go (docs/BLOCK_STORAGE-DESIGN.md §8.3). The blocks are the
 * ones the message names, or, for a row built on the client, the ones the server would
 * split it into (`messageBlocks`). Block ids hold no `[` or `]`, so the id is recoverable
 * from the key (`blockIdFromElementKey`). An index past the body keeps a positional key.
 */
export function elementKey(idBase: string, msg: AdapterMessage, index: number): string {
	const block = blockAtIndex(msg, index);
	if (!block) return `${idBase}-b${index}`;
	const offset = index - block.from;
	return `${idBase}-blk[${block.id}]${offset ? `+${offset}` : ""}`;
}

const ELEMENT_BLOCK_TOKEN = /-blk\[([^\]]+)\](?:\+(\d+))?/;

/** The block id and element offset an `elementKey` names; null for a positional key. */
export function blockIdFromElementKey(key: string): { blockId: string; offset: number } | null {
	const match = ELEMENT_BLOCK_TOKEN.exec(key);
	return match ? { blockId: match[1], offset: match[2] ? Number(match[2]) : 0 } : null;
}

function adaptMessage(
	msg: AdapterMessage,
	visibleBlockIndices: number[] | undefined,
	ctx: AdapterContext,
): ElementSpec[] {
	const specs: ElementSpec[] = [];
	const blocks = messageBody(msg);
	const indices = visibleBlockIndices ?? blocks.map((_, i) => i);
	const idBase = msg.id ?? "msg";
	if (ctx.compactAuxiliaryContent) {
		const ordered = adaptOrderedContextBlocks(msg, visibleBlockIndices, ctx);
		if (ordered) return ordered;
	}

	// user messages: a single bubble with plain pre-wrap text (not markdown) plus
	// its attachments (images / text files), which live INSIDE the same bubble —
	// mirroring MessageBubble, which maps every block of a user message rather
	// than only the text ones. Dropping them here is what made an image the user
	// sent silently disappear in the virtual list.
	if (msg.role === "user") {
		// New structured answer receipts are human events, not full model prompts.
		// A legacy body without an ID keeps the historical verbatim fallback.
		const answerBody = blocks
			.map((block) => readSideCarBody(block))
			.find((body) => body?.kind === "asyncQuestionAnswers" && body.questionId);
		if (answerBody?.kind === "asyncQuestionAnswers" && answerBody.questionId) {
			const label = answerBody.supplement
				? "asyncQuestionSupplementEvent"
				: "asyncQuestionAnswerEvent";
			return [
				{
					kind: "system-text",
					key: `${idBase}-question-event`,
					data: {
						kind: "origin_notice",
						origin: "user",
						originLabel: "async_question_answer",
						title: `${msg.creator?.username ?? ctx.labels?.asyncQuestionUser ?? "User"} · ${(
							ctx.labels?.[label] ??
							(answerBody.supplement ? "Supplemented question {id}" : "Answered question {id}")
						).replace("{id}", answerBody.questionId)}`,
						text: answerBody.items.map((item) => item.header).join(" · ") || answerBody.questionId,
						timeLabel: formatOriginNoticeTime(msg.createdAt),
						questionReference: {
							questionId: answerBody.questionId,
							narratorId: msg.narratorId ?? null,
						},
						// Frozen message data, never the current mutable question record. A
						// fork's subject cannot read the original owner's future answers.
						questionSnapshot: answerBody,
					},
				},
			];
		}
		// Self-contained native context blocks are protocol cards, not human chat bubbles.
		// Keep their physical indexes and render each block independently.
		if (blocks.some((block) => isNativeModelContextBlock(block))) {
			return adaptContextBlocks(blocks, idBase, msg, ctx);
		}
		// Some user-role messages are not chat bubbles at all: `/bash`, tool load /
		// unload notices and the segment-compact marker are persisted with role=user
		// but carry ONLY a system block and no text, so the bubble branch would paint
		// an empty indigo box. Route them to the same system card the classic
		// renderer uses (which matches these before it looks at the role at all).
		const systemCardBlock = blocks.find((b) => USER_SYSTEM_CARD_TYPES.has(b.type));
		if (systemCardBlock) {
			return [
				adaptSystemBlock(
					systemCardBlock.type,
					systemCardBlock,
					idBase,
					msg,
					ctx,
					blocks.indexOf(systemCardBlock),
				),
			];
		}
		// A concluded review. The row is `role: "user"` because the findings ARE a request
		// the model must answer, and it carries both projections of one conclusion: a `text`
		// block for the model and a `review_feedback` block for the reader.
		//
		// Matched BEFORE the origin check below, which would otherwise win (the row is
		// `origin: "system"`) and flatten the verdict, the findings and the action button
		// into a plain notice. Gated on the absence of `system_injection` so it cannot hijack
		// an injection row that merely carries a review card as an extra block; that row is
		// owned by its leading injection block.
		const reviewBlockIndex = blocks.findIndex((b) => b.type === "review_feedback");
		if (reviewBlockIndex >= 0 && !blocks.some((b) => b.type === "system_injection")) {
			const reviewBlock = blocks[reviewBlockIndex];
			if (reviewBlock) return [adaptReviewCard(reviewBlock, idBase, reviewBlockIndex, msg, ctx)];
		}
		// Send deliveries keep role=user for the model, but their structured block owns
		// the reader-facing identity. Match it BEFORE origin erases that structure.
		// Only communication is rerouted here; reminder/permission cards keep their
		// existing paths, and an explicit human origin keeps its right-hand bubble.
		const injectionIndex = blocks.findIndex((b) => b.type === "system_injection");
		const injection = blocks[injectionIndex];
		if (msg.origin !== "user" && injection && readCommunicationInjection(injection)) {
			const modelFacingText =
				blocks
					.filter((b) => b.type === "text")
					.map((b) => b.text ?? "")
					.join("\n") ||
				(blocks[injectionIndex]?.type === "system_injection"
					? (blocks[injectionIndex]?.modelText ?? "")
					: "");
			const spoken = adaptSpokenInjection(
				injection,
				idBase,
				injectionIndex,
				modelFacingText,
				msg,
				ctx,
			);
			if (spoken) return spoken;
		}
		// Older Send rows have attribution but no structured body. Keep their COMPLETE
		// text and readable label; never recover a sender id or strip prompt prefixes
		// by guessing at the prose. Index zero is the historical user row's address.
		if (
			!injection &&
			msg.origin === "assistant" &&
			(msg.originLabel === "agentMessage" || msg.originLabel?.startsWith("agentMessage:"))
		) {
			const text = blocks
				.filter((b) => b.type === "text")
				.map((b) => b.text ?? "")
				.join("\n");
			return [
				{
					kind: "injection-bubble",
					key: `${elementKey(idBase, msg, 0)}-m-legacy`,
					// Same identity as the row `auxiliaryContentViews` projects for the first text block.
					unitId: auxiliaryContentKey(
						msg,
						Math.max(
							0,
							blocks.findIndex((b) => b.type === "text"),
						),
					),
					data: {
						markdown: rawSideCarToMarkdown(text),
						speaker: originHeadingLabel(ctx, msg.origin, msg.originLabel),
						speakerId: null,
						speakerKind: null,
						target: null,
						isBroadcast: false,
						source: "subagent_message",
						hasHeader: true,
						modelFacing: text,
					},
				},
			];
		}
		// Turns stored as role=user for protocol/scheduling reasons that no human
		// wrote (auto-continuation, review kickoff, AI-initiated sends). Painting
		// them as user bubbles is what made authorship ambiguous, so they get the
		// low-contrast origin card instead — matching MessageBubble.
		if (msg.origin === "system" || msg.origin === "assistant") {
			const bodyText = blocks
				.filter((b) => b.type === "text")
				.map((b) => b.text ?? "")
				.join("\n");
			return [
				{
					kind: "system-text",
					key: `${idBase}-origin`,
					data: {
						kind: "origin_notice",
						text: bodyText,
						title: originHeadingLabel(ctx, msg.origin, msg.originLabel),
						timeLabel: formatOriginNoticeTime(msg.createdAt),
						origin: msg.origin,
						originLabel: msg.originLabel ?? null,
					},
				},
			];
		}
		const visible = indices.map((i) => blocks[i]).filter((b): b is AdapterContentBlock => !!b);
		const text = visible
			.filter((b) => b.type === "text")
			.map((b) => b.text ?? "")
			.join("\n");
		const attachments = visible
			.filter(
				(b) =>
					b.type === "image" ||
					b.type === "audio" ||
					b.type === "video" ||
					b.type === "text_file" ||
					(b.type === "file_reference" && b.reference),
			)
			.map((b) => userAttachmentData(b, msg));
		const key = `${idBase}-bubble`;
		const commandText =
			typeof msg.commandText === "string" && msg.commandText.length > 0 ? msg.commandText : null;
		return [
			{
				kind: "message-bubble",
				key,
				// measure reads role/text/hasHeader + the attachment list (each
				// attachment reserves a fixed box); creator/createdAt are
				// height-neutral fields the render layer uses to paint the header.
				data: {
					role: "user",
					text,
					...(msg.hasComposerDocument && msg.id
						? { composerDocumentSource: { messageId: msg.id, revision: msg.stateRevision ?? 0 } }
						: {}),
					// Chat-style surfaces fold a follow-up's header (grouping) and may
					// carry a reply quote strip or a tombstone; the narrator defaults
					// remain byte-identical when none of these are set.
					hasHeader: msg.omitHeader !== true,
					...(msg.bodyFormat ? { bodyFormat: msg.bodyFormat } : {}),
					creator: msg.creator ?? null,
					createdAt: msg.createdAt ?? null,
					...(msg.replyQuote ? { quote: msg.replyQuote } : {}),
					...(msg.deletedLabel ? { deleted: true, deletedLabel: msg.deletedLabel } : {}),
					// Height-neutral attribution: the bubble header already reserves its
					// row, so origin/originLabel only change what the header paints
					// (name / avatar / badge), never the measured height or cache key.
					// Forwarding these is what lets a plan-reflection-approved turn show
					// the "计划反思" identity instead of falling back to "you" on the right.
					origin: msg.origin ?? null,
					originLabel: msg.originLabel ?? null,
					...(msg.deliveryId ? { deliveryId: msg.deliveryId } : {}),
					...(msg.deliveryKind ? { deliveryKind: msg.deliveryKind } : {}),
					...(msg.deliveryState ? { deliveryState: msg.deliveryState } : {}),
					...(commandText ? { commandText } : {}),
					...(attachments.length > 0 ? { attachments } : {}),
				},
				// A command bubble folds its expansion away by default, so the expand
				// state must reach the measure layer (it decides whether the body's
				// wrapped height counts). Only emitted for command bubbles so plain
				// bubbles keep an empty `opts` and their existing cache keys.
				...(commandText
					? {
							opts: {
								expanded: ctx.isExpanded?.(key) ?? false,

								...(ctx.labels?.showExpandedPrompt
									? { showLabel: ctx.labels.showExpandedPrompt }
									: {}),
								...(ctx.labels?.hideExpandedPrompt
									? { hideLabel: ctx.labels.hideExpandedPrompt }
									: {}),
							},
						}
					: {}),
			},
		];
	}

	// Publication receipts are immutable display snapshots, not system prose.
	if (msg.role === "disp") {
		const snapshotIndex = blocks.findIndex((block) => {
			const meta = block.publicationResult;
			return (
				block.type === "text" &&
				typeof block.text === "string" &&
				meta != null &&
				typeof meta.logicalRunId === "string" &&
				meta.logicalRunId.length > 0 &&
				typeof meta.sourceResultRef === "string" &&
				meta.sourceResultRef.length > 0 &&
				typeof meta.truncated === "boolean" &&
				Number.isFinite(meta.originalBytes) &&
				meta.originalBytes >= 0
			);
		});
		if (snapshotIndex >= 0) {
			const snapshot = blocks[snapshotIndex];
			return [
				{
					kind: "system-simple",
					key: `${elementKey(idBase, msg, snapshotIndex)}`,
					data: {
						kind: "publication_result",
						text: "",
						snapshotText: snapshot.text,
						publicationResult: snapshot.publicationResult,
						messageId: msg.id,
					},
				},
			];
		}
	}

	// system messages: SCAN for the recognized system block (mirrors
	// MessageBubble's blocks.find(b => b.type === ...)). The meaningful block is
	// NOT necessarily blocks[0] — a leading text block can precede it (e.g.
	// [{text}, {knowledge_hint}]). Falls back to blocks[0] when none recognized.
	if (msg.role === "system" || msg.role === "sys" || msg.role === "disp") {
		if (blocks.some((block) => isNativeModelContextBlock(block))) {
			return adaptContextBlocks(blocks, idBase, msg, ctx);
		}
		// Track the index too: an injection is ONE block per row now, and that index is
		// the row's address for the selection system (msg-{id}-{blockIndex}).
		const sysBlockIndex = blocks.findIndex((b) => isRecognizedSystemBlockType(b.type));
		const sysBlock = (sysBlockIndex >= 0 ? blocks[sysBlockIndex] : blocks[0]) ?? { type: "info" };
		const blockIndex = sysBlockIndex >= 0 ? sysBlockIndex : 0;
		// The model-facing copy: the message's leading non-empty text block, same fallback
		// the chunk renderer uses. The context-menu inspector shows this so the reader can
		// see exactly what the agent received, which the projected bubble body strips down.
		const modelFacingText =
			blocks.find((b) => b.type === "text" && (b.text ?? "").trim().length > 0)?.text ??
			blocks.find((b) => b.type === "system_injection" && typeof b.modelText === "string")
				?.modelText ??
			"";
		const spoken = adaptSpokenInjection(sysBlock, idBase, blockIndex, modelFacingText, msg, ctx);
		if (spoken) return [...specs, ...spoken];
		// Server-authored FACTS that still have an author (a person merged a branch, the
		// platform brought a container up). Those are statements in the conversation, so
		// they get the same left bubble — but their existing card becomes the bubble's BODY
		// rather than being flattened to prose, because it carries structure and
		// affordances the reader can use (branch names, a commit sha, badges).
		const framed = adaptFramedSystemCard(sysBlock, idBase, blockIndex, msg, modelFacingText, ctx);
		if (framed) return [...specs, framed];
		// An update of an outline session's views reads in the reader's words, not as the stored
		// English notice naming internal keys (the row itself is unchanged).
		const viewUpdate = outlineViewUpdateLine(blocks, ctx);
		// One that changed the current-tasks view and carries its summary names the tasks: one
		// line, the tasks as rows when unfolded. Older rows keep the line above.
		const tasksUpdate = taskNoticeFromContextUpdate(blocks, viewUpdate, ctx.labels);
		if (tasksUpdate) {
			specs.push(
				taskNoticeSpec(
					`${elementKey(idBase, msg, blockIndex)}-sys`,
					{
						...tasksUpdate,
						timeLabel: formatOriginNoticeTime(msg.createdAt),
						origin: "system",
						originLabel: "context_update",
					},
					ctx,
				),
			);
			return specs;
		}
		specs.push(
			adaptSystemBlock(
				sysBlock.type,
				viewUpdate === null ? sysBlock : { ...sysBlock, text: viewUpdate },
				idBase,
				msg,
				ctx,
				blockIndex,
			),
		);
		return specs;
	}

	// assistant messages: dispatch each visible block, merging adjacent reasoning
	// blocks into the same run as MessageBubble/ReasoningStepsTrace does.
	//
	// `streamingMessage` says the row is the synthetic un-persisted one; it does NOT
	// say any given block is still being written. Only the message's LAST content
	// block can be (see streaming-live-blocks.ts), so per-block liveness is resolved
	// against the full `blocks` array below — `indices` may be a filtered view, and a
	// reasoning run must still count the text/tool blocks that follow it as proof
	// that it closed.
	const streamingMessage = msg.id === STREAMING_MESSAGE_ID;
	// Per-turn usage rows bracket the body (see appendTurnUsageSpecs). Resolved up
	// front so the leading row can be pushed before the first block.
	const usageLines = resolveAdapterTurnUsage(msg, ctx);
	if (usageLines?.leading) {
		specs.push({
			kind: "turn-usage",
			key: `${idBase}-usage-leading`,
			data: { placement: "leading", text: usageLines.leading },
		});
	}
	const parseReasoning = ctx.resolveReasoningSegments ?? parseReasoningSegments;
	for (let position = 0; position < indices.length; position++) {
		const bi = indices[position];
		if (bi == null) continue;
		const block = blocks[bi];
		if (!block) continue;
		const kind = classifyContentBlock(block);
		if (kind === null) continue;
		const key = `${elementKey(idBase, msg, bi)}`;
		if (kind === "reasoning") {
			const reasoningBlocks = [block];
			let nextPosition = position + 1;
			while (nextPosition < indices.length) {
				const nextIndex = indices[nextPosition];
				if (nextIndex == null) break;
				const next = blocks[nextIndex];
				if (!next || classifyContentBlock(next) !== "reasoning") break;
				reasoningBlocks.push(next);
				nextPosition++;
			}
			// Live only while this run holds the message's last content block. Once
			// answer text or a tool call follows it, the run is finished and must render
			// like history — collapsible, LOD-foldable, no shimmer — even though the
			// turn has not persisted yet.
			const runIndices: number[] = [bi];
			for (let p = position + 1; p < nextPosition; p++) {
				const runIndex = indices[p];
				if (runIndex != null) runIndices.push(runIndex);
			}
			const streaming = isLiveStreamingRun(streamingMessage, msg, runIndices);
			const entries = runIndices.map((index, position) => ({
				block: reasoningBlocks[position],
				index,
			}));
			const translationSources =
				!streamingMessage && entries.length === 1 ? reasoningTranslationSources(msg, entries) : [];
			const translationEvidence =
				!streamingMessage && entries.length > 1
					? mergedReasoningTranslationEvidence(msg, entries, true)
					: undefined;
			const data = reasoningData(reasoningBlocks, streaming);
			const hasBothTexts = !!data.translatedText && data.text.length > 0;
			const showOriginal = hasBothTexts && (ctx.showOriginal?.(key) ?? false);
			// Translation patches can introduce or remove **titles** mid-run.
			// Parse only the source, including the offsets used to prove visibility.
			const displayText = data.text;
			const lifecycleId = contentBlockLifecycleId(block);
			const textExpanded = adapterTextExpanded(ctx, key, undefined, lifecycleId);
			const stepEvidence: ReasoningTranslationEvidence[] = [];
			const parseStepsWithProvenance = (text: string, evidence: ReasoningTranslationEvidence[]) => {
				const single = longSingleReasoningStep(key, text);
				if (single) {
					const body = single[0].body;
					appendReasoningTranslationParagraph(
						evidence,
						stepEvidence,
						0,
						0,
						text.trimEnd().length - body.length,
						body.length,
					);
					return single;
				}
				return parseReasoningSegments(text, (step, bodyStart, runStart, length) => {
					appendReasoningTranslationParagraph(
						evidence,
						stepEvidence,
						step,
						bodyStart,
						runStart,
						length,
					);
				});
			};
			const parsed =
				!usesStructuredReasoning(msg.model) ||
				(!textExpanded && isLongPlainReasoning(key, displayText))
					? []
					: translationEvidence && !ctx.resolveReasoningSegments
						? parseStepsWithProvenance(displayText, translationEvidence)
						: (longSingleReasoningStep(key, displayText) ??
							(streaming && !ctx.resolveReasoningSegments
								? parseStreamingReasoningSegments(`high-lod:${key}`, displayText)
								: parseReasoning(displayText)));
			const directTranslation = translationSources.length
				? { reasoningTranslationSources: translationSources }
				: {};
			// A run is identified by its FIRST block, the same block the fold's
			// `activityUnitKey` and `reasoningRowIdentity` anchor on.
			if (hasStructuredReasoning(parsed)) {
				const alias = reasoningBodyAlias(
					ctx,
					msg.id,
					bi,
					runIndices[runIndices.length - 1],
					parsed.length,
					parsed[0]?.title == null,
					lifecycleId,
				);
				const preferences: Record<string, TextBodyPreference> = {};
				const textExpandedKeys = parsed.flatMap((_, index) => {
					const bodyKey = `seg${index}`;
					const owner = alias?.(index);
					if (owner) preferences[bodyKey] = owner;
					const expanded = owner
						? ctx.isTextExpanded?.(owner.specKey, owner.bodyKey)
						: adapterTextExpanded(ctx, key, bodyKey, lifecycleId);
					return expanded ? [bodyKey] : [];
				});
				specs.push({
					kind: "reasoning-steps",
					key,
					...directTranslation,
					...(stepEvidence.length ? { reasoningTranslationEvidence: stepEvidence } : {}),
					...(lifecycleId ? { lifecycleId } : {}),
					...(alias ? { textBodyPreferences: preferences } : {}),
					data: reasoningStepsData(
						parsed,
						streaming,
						ctx,
						// Cross-level step identity, on the SAME condition the L1/L2 side applies:
						// a persisted message, since a streaming id changes at the hand-off and
						// would leave the identity addressing a different row.
						//
						// The single-block restriction is gone from both sides: the fold now
						// parses `canonicalReasoningRunText` for the whole run, which is the
						// string `reasoningData` built here, so the step boundaries agree for a
						// multi-block run too. `bi` is the run's first block index — the loop
						// advances `position` past the rest.
						msg.id && msg.id !== STREAMING_MESSAGE_ID
							? { messageId: msg.id, runStartBlockIndex: bi }
							: undefined,
						stepEvidence.length
							? new Set(stepEvidence.map(({ step }) => step as number))
							: undefined,
						data.translatedText,
					),
					// No LOD input: a step trace has ONE shape at every level — titles
					// visible, each step's body openable. A level that showed titles whose
					// bodies could not be opened gave the reader a list of promises.
					opts: {
						showEarlier: ctx.showEarlier?.(key) ?? false,
						expandedIndices: ctx.expandedRows?.(key) ?? [],
						textExpandedKeys,
					},
				});
			} else {
				const bodyEvidence =
					hasBothTexts && !showOriginal && entries.length > 1 && !streamingMessage
						? mergedReasoningTranslationEvidence(msg, entries)
						: translationEvidence;
				specs.push({
					kind,
					key,
					...directTranslation,
					...(bodyEvidence ? { reasoningTranslationEvidence: bodyEvidence } : {}),
					...(lifecycleId ? { lifecycleId } : {}),
					data,
					opts: {
						expanded: ctx.isExpanded?.(key),
						textExpanded,
						showOriginal,
						...(bodyEvidence ? { sourceRanges: true } : {}),
						// A live reasoning body (synthetic streaming row or checkpoint
						// projection) must go through the incremental prepared-block path
						// in the measure registry — the same flag markdown already carries.
						// Without it every delta re-runs the full reasoning measure.
						...(streaming ? { streamingContent: true } : {}),
					},
				});
			}
			position = nextPosition - 1;
			continue;
		}
		switch (kind) {
			case "markdown": {
				const fileReferenceContext = normalizeFileReferenceContext(block.fileReferenceContext);
				// Client-only provenance survives filtering and checkpoint projection.
				// Only these existing bodies seal on late mount; a new post-catch-up
				// text lane still gets its ordinary live first-chunk animation.
				const snapshotBody = streamingMessage && typeof block._streamAnimSnapshotEpoch === "number";
				const lifecycleId = contentBlockLifecycleId(block);
				specs.push({
					kind,
					key,
					...(lifecycleId ? { lifecycleId } : {}),
					data: markdownData(block),

					// Missing provenance retains the legacy shape. The render boundary maps
					// it to explicit null, never inheriting the live narrator's current cwd.
					...(fileReferenceContext || typeof block.revision === "number" || snapshotBody
						? {
								opts: {
									...(snapshotBody ? { sealOnMount: true } : {}),
									...(fileReferenceContext ? { fileReferenceContext } : {}),
									...(typeof block.revision === "number"
										? { contentRevision: block.revision }
										: {}),
									...(isLiveStreamingBlock(streamingMessage, msg, bi)
										? { streamingContent: true }
										: {}),
								},
							}
						: {}),
				});
				break;
			}
			case "web-search":
				specs.push({ kind, key, data: webSearchData(block, ctx) });
				break;
			case "media":
				specs.push({ kind, key, data: mediaData(block, ctx) });
				break;
			default:
				break;
		}
	}
	if (usageLines?.trailing) {
		specs.push({
			kind: "turn-usage",
			key: `${idBase}-usage-trailing`,
			data: {
				placement: "trailing",
				text: usageLines.trailing,
				...(usageLines.trailingSecondary ? { secondaryText: usageLines.trailingSecondary } : {}),
				responsiveLines: usageLines.responsiveLines,
			},
		});
	}
	return specs;
}

function resolveAdapterTurnUsage(msg: AdapterMessage, ctx: AdapterContext) {
	if (!ctx.showTokenUsage || msg.id === "__streaming__") return null;
	const desktop = resolveTurnUsageLines(msg, { formatNumber: ctx.formatUsageNumber });
	if (!desktop) return null;
	const mobile = resolveTurnUsageLines(msg, {
		mobile: true,
		formatNumber: ctx.formatUsageNumber,
	});
	// Both presentations are short, preformatted strings. The resize preview can
	// select them without re-adapting this message or touching the historical body.
	const responsiveLines = {
		desktop: { text: desktop.trailing ?? "" },
		mobile: {
			text: mobile?.trailing ?? "",
			...(mobile?.trailingSecondary ? { secondaryText: mobile.trailingSecondary } : {}),
		},
	};
	return { ...(ctx.compactUsageLines ? mobile : desktop), responsiveLines };
}

/**
 * English fallbacks for the height-neutral chrome labels the system cards paint
 * (badges / buttons / composed body prefixes). The shell injects the localized
 * strings via `ctx.labels`; these keep the pure adapter self-contained + unit-
 * testable. Keys mirror MessageBubble's i18n keys (narrator namespace).
 */
const SYSTEM_LABEL_FALLBACKS: Record<string, string> = {
	status_fail: "Failed",
	watchNoticeLabel: "Watch",
	// Body of a background-task bubble whose task produced no output. Needs a fallback
	// like every other composed string: without one, `sysLabel` returns the raw key and
	// the reader would see the literal "empty" in the bubble.
	empty: "(empty)",
	toolDetailsCleared: "Tool-call details cleared",
	toolSummaryUnavailable: "no call details",
	genUiRequest: "Interactive form",
	genUiPreview: "UI preview",
	genUiFailed: "Failed · expand for details",
	genUiInspect: "Inspect preview",
	genUiCreate: "Create preview",
	genUiKit: "Component kit",
	genUiReference: "Read live data reference",
	specProtectedBadge: "Protected",
	specGoalAddedBadge: "Goal added",
	specGoalExistsBadge: "Already tracked",
	specGoalViewTasks: "View tasks",
	outlineGoalBadge: "Set by a person",
	outlineGoalLockedBadge: "Locked goal",
	outlineGoalAddedBadge: "Added to the outline",
	outlineGoalExistsBadge: "Already on the board",
	outlineGoalViewBoard: "View task board",
	specContinuation: "Task",
	specBlockedContinuation: "Blocked",
	segmentCompactFailed: "Compaction failed",
	segmentCompactFailedDesc: "Segment compaction failed.",
	dismiss: "Dismiss",
	unknownError: "Unknown error",
	specForkCarryover: "Fork carryover",
	specContextCleared: "Context cleared",
	// The error card's conditional provider fix. A LABELLED button, not a bare
	// icon: an icon-only control hides its meaning behind a hover tooltip, which
	// touch users never see at all.
	disableImageGen: "Turn off image generation and retry",
	viewErrorRequest: "View request details",
	downloadErrorDump: "Download Dump",
	// The error card's conditional model probe (admin-only, network errors only).
	// Carried over from the deleted chunked card's icon-only action; a label for the
	// same reason as above.
	testCurrentModel: "Test current model",
	specViewTasks: "View tasks",
	specClearTasks: "Clear",
	specResetTasks: "Reset",
	mergeSummaryLabel: "Merge",
	reviewFeedbackLabel: "Review",
	// The review card's verdict badge, revision marker and action row. All MEASURED:
	// the badges reserve horizontal room the body wraps around, and the button occupies
	// its own row.
	reviewVerdict_approve: "Approved",
	reviewVerdict_request_changes: "Changes Requested",
	reviewVerdict_comment_only: "Comments Only",
	reviewFeedbackRevisedBadge: "Revised",
	// Message-origin attribution (see @shared/message-origin). The heading row of
	// an origin_notice card, and the name shown on a user bubble whose author is
	// not a NarraFork account.
	originKindSystem: "System",
	originKindAssistant: "AI",
	originSourceAutoContinuation: "Auto-continuation",
	originSourceReview: "Review",
	originSourceRebase: "Rebase",
	originSourceBatchMerge: "Batch merge",
	originSourceScheduledTask: "Scheduled task",
	originSourceForkNarrator: "Forked by AI",
	originSourceChatGroup: "Group chat",
	originSourceGateway: "IM gateway",
	originSourceOauth: "External app",
	originSourceRecovery: "Session recovery",
	originSourceAgentMessage: "Agent message",
	// Slash-command bubble fold control (a measured text row inside the bubble).
	showExpandedPrompt: "Show expanded prompt",
	hideExpandedPrompt: "Hide expanded prompt",
	// Read-only AskUserQuestion replay: these prefixes WRAP together with the
	// answer text, so they are measured (adapter labels) rather than painted by the
	// render layer.
	askAnswerPrefix: "Answer:",
	askCustomAnswerPrefix: "Custom answer:",
	// image_generation header status line (wraps with the revised prompt, so it is
	// measured and therefore an adapter label).
	imageGenerated: "Generated image",
	imageGenerating: "Generating image…",
	imageGenerationPreparing: "Preparing image generation…",
	imageGenerationFailed: "Image generation failed",
	imageGenerationCancelled: "Image generation cancelled",
	imageGenerationIncomplete: "Image generation incomplete",
	imageGenerationNoImage: "No image received",
	// Trace / count-line chrome (CollapsibleTrace headers + ToolRun/Reasoning
	// count lines). Interpolated entries keep literal {count}/{reasoning}/{tools}
	// placeholders that the composers substitute with live values.
	reasoning: "Reasoning",
	reasoningSteps: "{count} steps",
	toolCalls: "Tool calls",
	toolCallsCount: "{count}",
	scriptGroupFiles: "{count} files",
	scriptCallsOmitted: "first {count} calls not shown",
	activityTraceLabel: "Activity",
	activityTraceCount: "{reasoning} reasoning · {tools} tools",
	roundFoldLabel: "Process",
	roundFoldReasoning: "{count} reasoning",
	roundFoldTools: "{count} tools",
	roundFoldText: "{count} messages",
	roundFoldFailures: "{count} failed",
	reasoningCount: "{count} reasoning steps",
	toolGeneric: "Tool",
	compacting: "Compacting context…",
	compacted: "Context compacted",
	compactFailed: "Compact failed",
	compactOutputChars: "{count} chars",
	compactThinking: "thinking",
	compactThinkingChars: "{count} chars",
	compactRetrying: "retry #{count}",
	segmentCompacting: "Segment compacting…",
	segmentCompacted: "Segment compacted ({count} messages)",
	subagentRecoveryTitle: "Subagents stopped with an error",
	subagentRecoveryHistoryResumed: "Restarted {count} subagent(s).",
	// Reflection notice titles: `${kind}Reflection${Status}` (see
	// reflectionTitleKeyPrefix / reflectionTitleKeySuffix). The title participates
	// in the measured height, so it must flow through the adapter, not the render
	// layer.
	dangerReflectionRunning: "Checking a risky operation…",
	dangerReflectionAwaitingUser: "Risky operation needs your decision",
	dangerReflectionConfirmed: "Risky operation approved",
	dangerReflectionCancelled: "Risky operation cancelled",
	dangerReflectionAborted: "Risk check interrupted",
	dangerReflectionResolved: "Risk check finished",
	planReflectionRunning: "Reviewing the plan…",
	planReflectionAwaitingUser: "Plan needs your decision",
	planReflectionConfirmed: "Plan approved",
	planReflectionCancelled: "Plan rejected",
	planReflectionAborted: "Plan review interrupted",
	planReflectionResolved: "Plan review finished",
	questionReflectionRunning: "Reviewing the question…",
	questionReflectionAwaitingUser: "Question needs your answer",
	questionReflectionConfirmed: "Question answered",
	questionReflectionCancelled: "Question dismissed",
	questionReflectionAborted: "Question review interrupted",
	questionReflectionResolved: "Question review finished",
	taskReflectionRunning: "Reviewing the task list…",
	taskReflectionAwaitingUser: "Task list needs your decision",
	taskReflectionConfirmed: "Task list approved",
	taskReflectionCancelled: "Task list rejected",
	taskReflectionAborted: "Task review interrupted",
	taskReflectionResolved: "Task review finished",
	reflectionNextSteps: "Next: {nextSteps}",
	// Distinct system facts that are NOT status restatements (see
	// reflection-reason.ts). Measured like every other summary line.
	reflectionReasonNarratorAborted: "Narrator aborted",
	reflectionReasonDangerCancelledByUser: "Danger reflection pause cancelled by user",
	reflectionReasonDangerCancelledByLoop: "Danger reflection pause cancelled by reflection loop",
	reflectionReasonDangerInterrupted:
		"Danger reflection was interrupted before manual takeover; no live reflection loop remains",
	reflectionReasonDangerAlreadyResolved:
		"The danger reflection pause was already resolved by another decision path.",
	reflectionReasonTaskApprovedByUser: "User approved the protected task change via takeover.",
	reflectionReasonTaskRejectedByUser: "User rejected the protected task change.",
	reflectionReasonTaskDeclinedNextSteps:
		"The user declined this protected task change. Do not retry it without new instructions.",
	// Danger assessment copy (summaries / consequences / detail chrome). English
	// fallbacks come from the shared catalog so measure stays self-contained.
	...dangerCopyEnglishFallbacks(),
	// ── sidecar cards (one collapsible card per system injection) ─────────────
	// The source badge text is measured into the card's single-line header, so it
	// flows through the adapter like every other composed chrome string. Keys map
	// 1:1 onto the existing `sidecar.sources.*` narrator strings (shell injects).
	sidecarSourceSilentProgress: "Progress reminder",
	sidecarSourceTodoReminder: "TODO reminder",
	sidecarSourceRelaxedPlan: "Plan mode reminder",
	sidecarSourceKnowledgeBaseHint: "Knowledge base hint",
	sidecarSourceBgAgent: "Background agent",
	sidecarSourceBgBash: "Background command",
	sidecarSourceTeamMessage: "Team message",
	sidecarSourceBufferedUser: "Buffered user message",
	sidecarSourceSubagentMessage: "Subagent message",
	sidecarSourceSpecUpdate: "Outline update",
	sidecarSourceInterruptTaskGuard: "Interrupted-task reminder",
	sidecarSourceOutlineTurnEnd: "Task reminder at turn end",
	sidecarSourceOutlineTaskEdit: "Task changes by people",
	sidecarSourceOutlineTaskFinished: "Tasks this session created were finished elsewhere",
	sidecarSourceOutlineTeamActivity: "Team activity",
	sidecarSourceOutlineTeam: "Task events for this session",
	sidecarSourceOutlineTaskBrief: "Opening brief",
	sidecarSourceSpecImport: "Dynamic Spec moved to the outline",
	sidecarSourceOutlineAnswer: "Answers to your questions",
	sidecarSourceTeamStatus: "Team status",
	sidecarSourceTeamUpgrade: "Became a team coordinator",
	sidecarSourceTeamDisband: "Team disbanded",
	sidecarSourceTeamReturn: "Work item returned",
	sidecarSourceTeamUnblocked: "Dependencies merged",
	sidecarSourceTeamMerge: "Work item merge",
	sidecarSourceTeamOverlap: "Overlapping work",
	sidecarSourceTeamLock: "Path lock",
	sidecarSourceTeamCheckin: "Team check-in",
	// An update of an outline session's views (`context_update` row of `outline.*` parts).
	contextViewsUpdated: "Context updated: {parts}",
	contextViewOutlineTasks: "Current tasks",
	contextViewOutlineBehavior: "Behavior boundary",
	sidecarSourceTutorialLesson: "Tutorial lesson",
	sidecarSourceTurnNudge: "Turn budget",
	sidecarSourceBrokenCall: "Invalid tool call",
	sidecarSourceContinuePrompt: "Continue",
	sidecarSourceWorkspaceChanged: "Workspace changed",
	sidecarSourceContextUpdate: "Context updated",
	// Periodic task-digest subtitle: carries the cadence ("every N tool calls") so a
	// routine digest reads differently from a turn-end continuation in the header.
	cadenceEveryNTools: "every {n} tool calls",
	// ── communication bubble footer warning ───────────────────────────────────
	// The tools report these sentences as codes (`metadata.warningCodes`) instead of
	// prose because only the shell can translate them: `communicationWarning_<code>` is
	// the key the adapter looks up, and `{status}` is the resolved target's `status_*`
	// word — the same words the narrator status chip shows.
	communicationWarning_broadcastWorkingOnly:
		"Only working/waiting members receive broadcasts. Idle and archived members are excluded and never woken.",
	communicationWarning_broadcastCancelled: "Broadcast cancelled; no further recipients admitted.",
	communicationWarning_sendTargetNotWorking: "Target is {status} — the message may not be received",
	status_idle: "Idle",
	status_waiting: "Waiting",
	status_archived: "Archived",
};

/** Resolve a system-card chrome label (injected i18n → English fallback). */
function sysLabel(ctx: AdapterContext, key: string): string {
	return ctx.labels?.[key] ?? SYSTEM_LABEL_FALLBACKS[key] ?? key;
}

/** Resolve a chrome label and interpolate `{param}` placeholders. */
function formatSysLabel(ctx: AdapterContext, key: string, params?: Record<string, string>): string {
	const template = sysLabel(ctx, key);
	if (!params) return template;
	let out = template;
	for (const [name, value] of Object.entries(params)) {
		out = out.replaceAll(`{${name}}`, value);
	}
	return out;
}

/** Stable compact labels carried to the renderer for fixed-height live repainting. */
function compactProgressLabels(ctx: AdapterContext): Record<string, string> {
	return {
		compacting: sysLabel(ctx, "compacting"),
		segmentCompacting: sysLabel(ctx, "segmentCompacting"),
		outputChars: sysLabel(ctx, "compactOutputChars"),
		thinking: sysLabel(ctx, "compactThinking"),
		thinkingChars: sysLabel(ctx, "compactThinkingChars"),
		retrying: sysLabel(ctx, "compactRetrying"),
	};
}

/**
 * Format an origin_notice timestamp: today → `HH:mm`, otherwise `MM/DD HH:mm`.
 *
 * Plain arithmetic rather than `Intl`, because this runs inside the pure adapter
 * (no locale imports) and the result is height-neutral chrome — it sits in a
 * fixed single-line heading row, so its width can never change a measured height.
 */
function formatOriginNoticeTime(createdAt: string | null | undefined): string {
	if (!createdAt) return "";
	const d = new Date(createdAt);
	if (Number.isNaN(d.getTime())) return "";
	const now = new Date();
	const pad = (n: number) => String(n).padStart(2, "0");
	const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
	const isToday =
		d.getFullYear() === now.getFullYear() &&
		d.getMonth() === now.getMonth() &&
		d.getDate() === now.getDate();
	return isToday ? time : `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${time}`;
}

/** Recognized origin sources, mirroring `@shared/message-origin`. */
const ORIGIN_SOURCE_LABEL_KEYS: Record<string, string> = {
	autoContinuation: "originSourceAutoContinuation",
	review: "originSourceReview",
	rebase: "originSourceRebase",
	batchMerge: "originSourceBatchMerge",
	scheduledTask: "originSourceScheduledTask",
	forkNarrator: "originSourceForkNarrator",
	chatGroup: "originSourceChatGroup",
	gateway: "originSourceGateway",
	oauth: "originSourceOauth",
	recovery: "originSourceRecovery",
	// A parent narrator or sibling subagent addressed this session through `Send`.
	// The label's DETAIL carries the sender's name, which `originHeadingLabel`
	// appends, so the heading reads "Agent message · explore-1" rather than naming
	// the human whose session triggered the send.
	agentMessage: "originSourceAgentMessage",
};

/**
 * Producer tag → the label key describing it to a reader.
 *
 * Reuses the `sidecarSource*` keys the side-car cards already resolve, so the two
 * cannot disagree on what to call a producer while both exist, and migrating a
 * producer needs no new copy.
 */
const INJECTION_SOURCE_LABEL_KEYS: Record<string, string> = {
	silent_progress: "sidecarSourceSilentProgress",
	living_work_spec: "sidecarSourceTodoReminder",
	relaxed_plan: "sidecarSourceRelaxedPlan",
	knowledge_base_hint: "sidecarSourceKnowledgeBaseHint",
	bg_agent: "sidecarSourceBgAgent",
	bg_bash: "sidecarSourceBgBash",
	dispatch_reminder: "sidecarSourceDispatchReminder",
	dispatch_stopped: "sidecarSourceDispatchStopped",
	dispatch_undelivered: "sidecarSourceDispatchUndelivered",
	team_message: "sidecarSourceTeamMessage",
	buffered_user: "sidecarSourceBufferedUser",
	subagent_message: "sidecarSourceSubagentMessage",
	spec_update: "sidecarSourceSpecUpdate",
	behavior_fence: "sidecarSourceBehaviorFence",
	pipeline_exit_confirmation: "sidecarSourcePipelineExit",
	interrupt_task_guard: "sidecarSourceInterruptTaskGuard",
	// An outline session's long turn that left a task in progress it never touched (plan PR 4).
	outline_task_turn_end: "sidecarSourceOutlineTurnEnd",
	// People's changes to the session's outline tasks, told to it as a system notice (PR 5).
	outline_task_edit: "sidecarSourceOutlineTaskEdit",
	// Tasks the session created were finished by another session or a person (P2 PR 9b).
	outline_task_finished: "sidecarSourceOutlineTaskFinished",
	// What others did around the session's tasks since its last turn (P2 PR 10b).
	outline_team_activity: "sidecarSourceOutlineTeamActivity",
	// One commit of someone else that concerns the session's tasks (P2 PR 10a).
	outline_team: "sidecarSourceOutlineTeam",
	// The opening brief of a session opened to do a project task (P2 PR 10c-1).
	outline_task_brief: "sidecarSourceOutlineTaskBrief",
	// The session's Dynamic Spec was moved into the outline: where it went (P2 PR 12b2).
	spec_import: "sidecarSourceSpecImport",
	outline_answer: "sidecarSourceOutlineAnswer",
	// A team coordinator's team status (Project Teams P2).
	team_status: "sidecarSourceTeamStatus",
	// A session turned into a team coordinator, or its team disbanded and the session kept.
	team_upgrade: "sidecarSourceTeamUpgrade",
	team_disband: "sidecarSourceTeamDisband",
	// A person returned a work item from the team page, with the reason to relay (R). Nothing
	// writes it since P6a (a person asks for changes in a message); old rows keep their label.
	team_return: "sidecarSourceTeamReturn",
	// A merge left work items with no dependency to wait for: one reminder per merge (D, Q2).
	team_unblocked: "sidecarSourceTeamUnblocked",
	// A member's merge of a work item landed, or conflicted with the base (M).
	team_merge: "sidecarSourceTeamMerge",
	// Two work items touching the same files, within a team or across teams (P6b).
	team_overlap: "sidecarSourceTeamOverlap",
	// A path lock a member asked for was held, waited for, or released.
	team_lock: "sidecarSourceTeamLock",
	// A check-in the coordinator scheduled for itself came due.
	team_checkin: "sidecarSourceTeamCheckin",
	// Loop-control notices: written as rows so a rebuilt request says what the live one did.
	turn_nudge: "sidecarSourceTurnNudge",
	broken_call: "sidecarSourceBrokenCall",
	continue_prompt: "sidecarSourceContinuePrompt",
	workspace_changed: "sidecarSourceWorkspaceChanged",
	media_omitted: "sidecarSourceMediaOmitted",
	// The interactive tutorial's lesson boundary. Named because a reused tutorial
	// narrator shows one of these per lesson, and the generic "System" heading would
	// make the row that separates lessons the least legible thing in the transcript.
	tutorial_lesson: "sidecarSourceTutorialLesson",
};

/**
 * Heading for an injection card.
 *
 * An unmapped source falls back to the generic system label rather than showing its
 * raw tag: a producer added after this table is a naming gap, not something to leak
 * an internal identifier over.
 */
function injectionHeadingLabel(ctx: AdapterContext, source: string): string {
	const key = INJECTION_SOURCE_LABEL_KEYS[source];
	return key ? sysLabel(ctx, key) : sysLabel(ctx, "originKindSystem");
}

/**
 * Heading for an origin_notice card / the display name of a non-account author.
 *
 * Kept local rather than importing `@shared/message-origin`'s React-free helpers
 * so the label lookup stays inside the adapter's own i18n mechanism, which is
 * what makes the heading measurable.
 */
export function originHeadingLabel(
	ctx: AdapterContext,
	origin: string | null | undefined,
	originLabel: string | null | undefined,
): string {
	const raw = originLabel ?? "";
	const sep = raw.indexOf(":");
	const head = sep === -1 ? raw : raw.slice(0, sep);
	const detail = sep === -1 ? "" : raw.slice(sep + 1).trim();
	const labelKey = ORIGIN_SOURCE_LABEL_KEYS[head];
	if (labelKey) {
		const name = sysLabel(ctx, labelKey);
		return detail ? `${name} · ${detail}` : name;
	}
	if (raw) return raw;
	return sysLabel(ctx, origin === "assistant" ? "originKindAssistant" : "originKindSystem");
}

/**
 * Resolve a label carrying a single `{count}` placeholder and substitute the live
 * value. The shell injects the localized template with the placeholder kept
 * literal (see PretextExactMessageList's countPlaceholder), so pluralization is
 * resolved by i18next at injection time for the generic case while the number
 * itself stays dynamic.
 */
function countLabel(ctx: AdapterContext, key: string, count: number): string {
	return sysLabel(ctx, key).replace(/\{count\}/g, String(count));
}

/**
 * Compose the fork-carryover / context-cleared description text. Mirrors
 * MessageBubble's `t("specForkCarryoverDesc", { count, open, protectedOpen })`
 * shape without importing i18n — a plain summary line whose wrapped height the
 * measure layer then predicts. Uses the injected localized template when the
 * shell provides one (with {count}/{open}/{protectedOpen} placeholders).
 */
function carryoverDescription(ctx: AdapterContext, block: AdapterContentBlock): string {
	const total = typeof block.total === "number" ? block.total : 0;
	const open = typeof block.open === "number" ? block.open : 0;
	const protectedOpen = typeof block.protectedOpen === "number" ? block.protectedOpen : 0;
	const template = ctx.labels?.specForkCarryoverDesc;
	if (template) {
		return template
			.replace(/\{count\}/g, String(total))
			.replace(/\{open\}/g, String(open))
			.replace(/\{protectedOpen\}/g, String(protectedOpen));
	}
	// Fallback English summary line.
	return `Carried over ${total} spec task${total === 1 ? "" : "s"} (${open} open, ${protectedOpen} protected).`;
}

/**
 * A concluded review, as its own card.
 *
 * Deliberately NOT a framed bubble and NOT a `system-text` notice. The content is a
 * markdown document — verdict, then findings with file paths, inline code and fenced
 * snippets, sometimes several screens of it — so it needs a real markdown body inside a
 * scroll box, which is what `review-card` measures (see measure-review-card.ts for what
 * the earlier two shapes each failed to express).
 *
 * Everything here is height-relevant only through `text`: the badges and the action label
 * sit in a header row whose height is a constant.
 */
function adaptReviewCard(
	block: AdapterContentBlock,
	idBase: string,
	blockIndex: number,
	msg: AdapterMessage,
	ctx: AdapterContext,
): ElementSpec {
	const verdict = reviewVerdict(block);
	return {
		kind: "review-card",
		// `-b{blockIndex}` ties the row to its content block, so the selection system can
		// address it for the context menu (delete / rollback / fork).
		key: `${elementKey(idBase, msg, blockIndex)}-review`,
		data: {
			text: composeReviewFeedbackText(block, ctx),
			verdictLabel: sysLabel(ctx, `reviewVerdict_${verdict}`),
			color: REVIEW_VERDICT_COLORS[verdict] ?? "gray",
			...(block.revised === true
				? { revisedLabel: sysLabel(ctx, "reviewFeedbackRevisedBadge") }
				: {}),
		},
	};
}

/** Verdict → Mantine colour for the review card's badge and tint. */
const REVIEW_VERDICT_COLORS: Record<string, string> = {
	approve: "green",
	request_changes: "orange",
	comment_only: "blue",
};

/** The block's verdict, defaulting to the least presumptuous of the three. */
function reviewVerdict(block: AdapterContentBlock): string {
	const verdict = typeof block.verdict === "string" ? block.verdict : "";
	return verdict in REVIEW_VERDICT_COLORS ? verdict : "comment_only";
}

/**
 * The review card's body.
 *
 * `text` is what the producer writes today, and it wins — it is the same copy the model
 * received, so the card and the conversation agree.
 *
 * The synthesis path exists for rows written BEFORE that field did. Those blocks hold
 * only `verdict` and `findings`, and the card used to fall back to the bare label
 * ("Code Review") — which is why a concluded review appeared to have said nothing at
 * all. Composing from the structured fields recovers those rows without a migration.
 *
 * The two wordings are deliberately NOT held identical: the producer's copy is
 * model-facing (emoji, `**bold**`), while this one is built from the reader's injected
 * i18n labels and therefore follows their language. Sharing one wording would mean
 * copying the reader-facing strings into the server and freezing them at write time —
 * the exact coupling `docs/INJECTION.md` §3.1 exists to avoid.
 *
 * ## The composed form is MARKDOWN
 *
 * It has to be, because the card renders its body through the markdown pipeline. An
 * earlier version joined bare lines with `\n`, which markdown folds into ONE paragraph —
 * so a historical conclusion with four findings came out as a single run-on blob with the
 * severities buried mid-sentence. The verdict becomes a heading and each finding a list
 * item, which is the same structure the server's own copy uses.
 */
function composeReviewFeedbackText(block: AdapterContentBlock, ctx: AdapterContext): string {
	const provided = typeof block.text === "string" ? block.text.trim() : "";
	if (provided) return provided;

	const verdictLabel = sysLabel(ctx, `reviewVerdict_${reviewVerdict(block)}`);
	const items: string[] = [];
	const findings = Array.isArray(block.findings) ? block.findings : [];
	for (const finding of findings) {
		if (!finding || typeof finding !== "object") continue;
		const entry = finding as Record<string, unknown>;
		const message = typeof entry.message === "string" ? entry.message.trim() : "";
		if (!message) continue;
		const severity = typeof entry.severity === "string" ? entry.severity : "";
		const file = typeof entry.file === "string" ? entry.file : "";
		const line = typeof entry.line === "number" ? `:${entry.line}` : "";
		// The location is code, so it is fenced inline rather than left as bare prose —
		// a path with dots and slashes is far easier to pick out that way.
		const location = file ? `\`${file}${line}\` — ` : "";
		items.push(`- ${severity ? `**[${severity}]** ` : ""}${location}${message}`);
	}
	// A verdict with no findings is a complete statement ("approved"), so it stands alone
	// as a plain line rather than an empty-looking heading.
	if (items.length === 0) return verdictLabel;
	// A blank line after the heading: without it the first list item is absorbed into the
	// heading's paragraph.
	return [`## ${verdictLabel}`, "", ...items].join("\n");
}

/**
 * Compose the compact / segment_compact indicator line by status, mirroring
 * MessageBubble's CompactIndicator / SegmentCompactIndicator — which ALWAYS
 * synthesize the label from status (never from block.text/summary). The compact
 * block carries no display `text`; while `compacting` it only has a live
 * `outputChars`, and once `compacted` it holds the full `summary` (which must
 * NOT be shown on the one-line indicator). Reproducing that here keeps the vlist
 * card in parity: a running compact shows "…compacting · N chars" and a finished
 * one shows the terse "compacted" / "segment compacted (N messages)" label.
 */
function composeCompactText(
	ctx: AdapterContext,
	opts: {
		isSegment: boolean;
		status: "compacting" | "compacted" | "failed";
		phase?: ProgressPhase | null;
		thinkingChars?: number | null;
		outputChars?: number | null;
		messageCount?: number | null;
		retryCount?: number | null;
	},
): string {
	if (opts.status === "compacting") {
		// A scheduled retry is the ONE thing a 0-char run must say: without it the
		// marker sits on "0 chars" for minutes while the summary model fails and
		// backs off, and the reader cannot tell a stall from a recovery.
		if (typeof opts.retryCount === "number" && opts.retryCount > 0) {
			const label = sysLabel(ctx, opts.isSegment ? "segmentCompacting" : "compacting");
			const retryLabel = sysLabel(ctx, "compactRetrying").replace(
				/\{count\}/g,
				String(opts.retryCount),
			);
			return `${label} · ${retryLabel}`;
		}
		// Thinking phase: the summary model has not produced visible output yet, so
		// feature the thinking count instead of a stuck "0 chars". A count below the
		// display threshold shows the bare label (see `@shared/progress-phase`).
		if (opts.phase === "thinking") {
			const label = sysLabel(ctx, opts.isSegment ? "segmentCompacting" : "compacting");
			const chars = typeof opts.thinkingChars === "number" ? opts.thinkingChars : 0;
			const thinkingLabel = sysLabel(ctx, "compactThinking");
			if (!shouldShowThinkingChars(chars)) return `${label} · ${thinkingLabel}`;
			const charsLabel = sysLabel(ctx, "compactThinkingChars").replace(/\{count\}/g, String(chars));
			return `${label} · ${thinkingLabel} · ${charsLabel}`;
		}
		const label = sysLabel(ctx, opts.isSegment ? "segmentCompacting" : "compacting");
		const chars = typeof opts.outputChars === "number" ? opts.outputChars : 0;
		const charsLabel = sysLabel(ctx, "compactOutputChars").replace(/\{count\}/g, String(chars));
		return `${label} · ${charsLabel}`;
	}
	if (opts.status === "failed") {
		// Only context compact reaches this composer when failed (segment failed
		// routes to the system-text card upstream).
		return sysLabel(ctx, "compactFailed");
	}
	if (opts.isSegment) {
		const count = typeof opts.messageCount === "number" ? opts.messageCount : 0;
		return sysLabel(ctx, "segmentCompacted").replace(/\{count\}/g, String(count));
	}
	return sysLabel(ctx, "compacted");
}

/**
 * A server-authored system card, wrapped in a speaker bubble.
 *
 * ## Why frame the card instead of projecting it
 *
 * These producers own structured, interactive UI: `merge_summary` names both branches
 * and carries a commit sha, `spec_continuation` shows a badge and a protected marker.
 * Flattening that into markdown would turn usable structure into prose. So the card
 * stays exactly as it is and becomes the bubble's body — the bubble only adds the frame
 * and the speaker row.
 *
 * ## Why these rows deserve a speaker at all
 *
 * The earlier cut of this design asked "does it have a subject?" and answered no for
 * platform events. That was wrong: `container_ready`'s own text says "**You can** use
 * the Browser tool to test these services" — it addresses the model, and the model
 * answers it. The real distinction is not subject-vs-no-subject but **an utterance in
 * the conversation vs a note about the conversation**. Compact markers are the
 * latter; everything here is the former.
 *
 * Interactive controls are deliberately excluded (see `FRAMED_SYSTEM_CARDS`): a
 * permission prompt or an ask-user form is something to OPERATE, not something somebody
 * finished saying, and giving both one visual language would blur reading and acting.
 */
function adaptFramedSystemCard(
	block: AdapterContentBlock,
	idBase: string,
	blockIndex: number,
	msg: AdapterMessage,
	modelFacingText: string,
	ctx: AdapterContext,
): ElementSpec | null {
	const kind = block.type;
	if (!FRAMED_SYSTEM_CARDS.has(kind)) return null;
	// The Dynamic Spec continuation is a TASK, not a card: the bubble draws its row
	// itself (status glyph + lock + wrapping text) instead of nesting the clamped
	// single-line card. See FRAMED_SPEC_TASK_CARDS for why the card is bypassed.
	if (FRAMED_SPEC_TASK_CARDS.has(kind)) {
		const blocked = kind === "spec_blocked_continuation";
		return {
			kind: "injection-bubble",
			// `-b{blockIndex}` ties the row to its single content block, so the selection
			// system can address it for the context menu (delete / rollback / fork).
			key: `${elementKey(idBase, msg, blockIndex)}-f-${kind}`,
			data: {
				payload: {
					kind: "spec-task",
					data: {
						// chunk reads the task off `block.task`, falling back to the row text.
						text: block.task ?? block.text ?? "",
						protected: block.protected === true,
						blocked,
					},
				},
				source: kind,
				creator: msg.creator ?? null,
				hasHeader: true,
				// The verbatim model-facing copy for the context-menu inspector.
				modelFacing: modelFacingText,
			},
		};
	}
	// Reuse the card's own data projection verbatim: the bubble must not fork it, or the
	// framed and standalone forms would drift.
	const inner = adaptSystemBlock(kind, block, idBase, msg, ctx, blockIndex);
	return {
		kind: "injection-bubble",
		key: `${elementKey(idBase, msg, blockIndex)}-f-${kind}`,
		data: {
			payload: { kind: innerPayloadKind(inner), data: inner.data },
			source: kind,
			// `creator` is already loaded for system rows — so the header can name a real
			// person with a real avatar instead of a placeholder.
			creator: msg.creator ?? null,
			hasHeader: true,
			// The verbatim model-facing copy for the context-menu inspector.
			modelFacing: modelFacingText,
		},
	};
}

/**
 * The measured element kind the inner card's spec resolved to.
 *
 * Taken from the spec `adaptSystemBlock` returned rather than re-deciding here: that
 * function already owns the simple-vs-text routing, and a second copy would drift.
 */
function innerPayloadKind(inner: ElementSpec): string {
	const data = inner.data as { kind?: unknown } | null;
	return typeof data?.kind === "string" ? data.kind : inner.kind;
}

/**
 * System cards that become speaker bubbles.
 *
 * Deliberately an allow-list. Excluded on purpose:
 *   - `compact` / `segment_compact` — notes ABOUT the conversation (history was
 *     truncated here), not utterances within it.
 *   - `ask_in_passing`, permission / question forms — controls to operate.
 *   - `subagent_recovery` — a dedicated read-only legacy record.
 *   - `bash_command`, `tool_loaded`, `tool_unloaded` — receipts for the reader's OWN
 *     action, so attributing them to another speaker would be backwards.
 */
const FRAMED_SYSTEM_CARDS = new Set([
	"merge_summary",
	// `review_feedback` was here and is not any more: framing it produced a card inside a
	// bubble — two frames around one body — while the body itself still could not render
	// markdown or scroll. It is its own `review-card` element now.
	"spec_continuation",
	"spec_blocked_continuation",
]);

/**
 * Block kinds whose framed body is a TASK ROW, not a nested card.
 *
 * The Dynamic Spec scheduler speaks these — a third party telling the model to keep
 * working. Framing them used to nest the standalone `system-simple` card inside the
 * bubble, which is the card-in-a-card the redesign removes: the simple card draws a
 * full-width tinted band, clamps the task to one line, and paints the protected lock
 * twice. `adaptFramedSystemCard` maps these to a `spec-task` payload instead, and the
 * bubble measures + draws the task row itself (status glyph + lock + wrapping text) —
 * no inner card, no band.
 */
const FRAMED_SPEC_TASK_CARDS = new Set(["spec_continuation", "spec_blocked_continuation"]);

/**
 * ⚠️ `spec_goal_added` / `spec_fork_carryover` / `spec_context_cleared` are NOT here.
 *
 * Those cards own real BUTTONS whose mutations live outside `vlist/`, so the shell wires
 * them by matching `kind === "system-text"` (`extra.specCarryoverActions`). Rerouting
 * them to `injection-bubble` silently unwires every button — they still paint, and
 * clicking does nothing. Same for the `error` card's retry / dismiss controls.
 *
 * Framing them therefore needs the action-injection seam to reach a nested payload
 * first. Until then they stay standalone cards: a dead button is a worse outcome than a
 * missing speaker row.
 */

/**
 * ⚠️ `container_ready` and `browser_session_lost` are NOT here, and it is not an
 * oversight: neither block type is recognized by `isRecognizedSystemBlockType`, so a row
 * carrying one never reaches this routing at all — it falls back to `blocks[0]`, its own
 * text block, and renders as a plain `info` card. That predates this work (the chunked
 * renderer never special-cased them either).
 *
 * Listing them here would claim support that does not exist. Framing them needs the
 * block types registered as recognized system cards FIRST, with their own data
 * projection; that is a separate change from wrapping cards that already render.
 */

/**
 * Injected content that speaks for somebody → one FRAMED bubble per speaker.
 *
 * ## Why this is not one card
 *
 * A single `subagent_message` / `team_message` delivery can carry messages from
 * SEVERAL senders (the queue caps at 20). The generic injection card flattens them
 * into one Markdown blob whose sender names survive only as sub-headings — i.e. it
 * demotes identity to typography. These messages ARE somebody talking, and the data
 * already carries who (`fromTitle` / `fromId` / `fromType` / `isBroadcast`), so each
 * one gets its own bubble with its own speaker row.
 *
 * Returns null for every other producer, which then takes the ordinary card path:
 * a routine reminder has no speaker, and giving it a bubble would let system nudges
 * carry the same visual weight as a teammate's message.
 *
 * The body is projected per message rather than for the whole delivery, so a bubble
 * measures only its own text.
 */
function adaptSpokenInjection(
	block: AdapterContentBlock,
	idBase: string,
	blockIndex: number,
	modelFacingText: string,
	msg: AdapterMessage,
	ctx: AdapterContext,
): ElementSpec[] | null {
	if (block.type !== "system_injection") return null;
	const source = typeof block.source === "string" ? block.source : "";
	// Both families qualify for a bubble; they differ only in how the delivery splits
	// (per sender vs one statement), which the branches below decide.
	if (!SPOKEN_INJECTION_SOURCES.has(source) && !PLATFORM_INJECTION_SOURCES.has(source)) {
		return null;
	}
	const body = readSideCarBody(block);
	// No structured body → the historical verbatim path, which stays a card: without a
	// body there is nothing to split and nothing to project.
	if (!body) return null;

	// Inbound messages: one bubble. Persistence now delivers ONE message per row (the
	// fan-out loop that used to split a multi-item delivery is gone — see
	// deliverPendingInjectionsInOrder), so `items` holds a single message and the key
	// needs no positional suffix.
	if (body.kind === "messages") {
		const message = Array.isArray(body.items) ? body.items[0] : undefined;
		if (!message) return null;
		const text = (message.text ?? "").trim();
		if (!text) return null;
		return [
			{
				kind: "injection-bubble",
				// Keyed by block index + SENDER: the block index ties the row to its single
				// content block so the selection system can address it; the sender keeps the
				// key stable across a same-block re-projection.
				key: `${elementKey(idBase, msg, blockIndex)}-m-${message.fromId ?? "anon"}`,
				// The identity its compact L1/L2 row carries, so a level switch pairs the two.
				unitId: auxiliaryContentKey(msg, blockIndex),
				data: {
					...deliveryProjection(msg),
					markdown: rawSideCarToMarkdown(text),
					speaker: spokenSpeakerLabel(message),
					// The sender's own id seeds the deterministic identicon in the header.
					// Titles cluster ("explore-1", "explore-2") so initials collide; the id
					// does not.
					speakerId: message.fromId ?? null,
					speakerKind: message.fromType ?? null,
					// The sender IS a narrator, so its session can be opened from this row.
					// Deliberately NOT derived from `speakerId`: that field seeds the identicon
					// and is set for every speaker kind (a bash task, a knowledge entry), so
					// navigating by it would make a `bg_bash` row offer to open a narrator that
					// does not exist. See `injection-target.ts`.
					target: message.fromId
						? ({
								kind: "narrator",
								narratorId: message.fromId,
								messageId: message.fromToolUseId ?? message.fromMessageId ?? null,
							} satisfies InjectionTarget)
						: null,
					isBroadcast: message.isBroadcast === true,
					source,
					hasHeader: true,
					// The verbatim model-facing copy for the context-menu inspector.
					modelFacing: modelFacingText,
				},
			},
		];
	}

	// Finished background work: one bubble per task.
	//
	// A background task is an addressable, NAMED thing — `Bash` takes an `alias`
	// precisely so a later `Await({ id })` can refer to it — so "run-tests finished,
	// here is its output" has a subject in the same way a teammate's message does.
	// An agent completion identifies a subagent, so show its current narrator title;
	// a Bash completion is instead addressed by its launch alias.
	if (body.kind === "tasksDone") {
		// One finished task per row (persistence delivers them singly now), so the key is
		// the task id alone — no positional suffix.
		const task = Array.isArray(body.items) ? body.items[0] : undefined;
		if (!task) return null;
		// A Watch observation's result arrives as a bash completion; it is labelled as the
		// watch it is, addressed by its target, with the result header moved to the badge.
		const watch = body.flavor === "bash" ? watchNoticeFromTask(task) : null;
		const preview = (watch?.body ?? task.preview ?? "").trim();
		// A bash task's preview is VERBATIM stdout/stderr, so it is fenced unconditionally
		// (`verbatimOutputToMarkdown`) rather than handed to the Markdown parser. Linter
		// and compiler output is preformatted text whose indentation and column rules ARE
		// the content: `bunx biome check` emits `! message` lines followed by
		// two-space-indented source excerpts, which Markdown reads as a heading-ish
		// paragraph followed by an INDENTED CODE block — so one diagnostic rendered as
		// prose and its own excerpt as a separate card, alignment lost. `|`-tables and
		// `#`/`>` lines in test output fail the same way.
		//
		// An agent task's preview is the subagent's own written report, which is authored
		// AS Markdown, so that flavor keeps the prose path. The distinction is the
		// producer's intent, not a guess about the bytes.
		const isVerbatim = body.flavor === "bash";
		// An empty preview still gets a bubble: "it finished, with no output" is itself
		// the result, and the status lives in the header. Dropping the row would make a
		// silent success indistinguishable from one that never ran. The empty LABEL is
		// prose either way — fencing "(empty)" would dress a localized sentence up as
		// machine output.
		const markdown = preview
			? isVerbatim
				? verbatimOutputToMarkdown(preview)
				: rawSideCarToMarkdown(preview)
			: rawSideCarToMarkdown(sysLabel(ctx, "empty"));
		return [
			{
				kind: "injection-bubble",
				key: `${elementKey(idBase, msg, blockIndex)}-t-${task.id}`,
				data: {
					...deliveryProjection(msg),
					markdown,
					speaker:
						body.flavor === "agent"
							? task.title?.trim() || task.alias?.trim() || task.id
							: watch?.targetName || task.alias?.trim() || task.title?.trim() || task.id,
					// A background task is addressable by id, which is what seeds its glyph.
					speakerId: task.id ?? null,
					speakerKind: watch
						? `${sysLabel(ctx, "watchNoticeLabel")} · ${watchNoticeOutcomeLabel(watch.outcome, ctx.labels)}`
						: (task.status ?? null),
					...(watch ? { watch: true } : {}),
					// Only the AGENT flavour has a session: a background agent's task id IS
					// its narrator id, whereas a bash task id addresses a shell invocation
					// with no session to open. Gating on `flavor` rather than on the presence
					// of an id is what keeps a bash row from offering a dead link.
					target:
						body.flavor === "agent" && task.id
							? ({
									kind: "narrator",
									narratorId: task.id,
									messageId: task.resultMessageId ?? null,
								} satisfies InjectionTarget)
							: null,
					isBroadcast: false,
					source,
					hasHeader: true,
					// The producer already clipped the output; the reader is told so on a
					// fixed line the measure pass reserves.
					hasNote: task.truncated === true,
					// The verbatim model-facing copy for the context-menu inspector.
					modelFacing: modelFacingText,
				},
			},
		];
	}

	// Knowledge-base hits: a bubble ONLY when the entries have something to say.
	//
	// A hit is addressable and titled, so "this entry is relevant" does have a subject.
	// But `summary` is frequently empty, and the projection then emits a bullet holding
	// nothing but the title — so a bubble per hit would be a stack of empty shells whose
	// body repeats its own header, taking several times the height of the compact list
	// for strictly less information. The shape therefore follows the DATA, not the tag.
	if (body.kind === "knowledge") {
		const hits = Array.isArray(body.hits) ? body.hits : [];
		/*
		 * ⚠️ The excerpt is re-derived HERE, not read as stored.
		 *
		 * `summary` is a FLATTENED slice of the entry's Markdown body, and rows written
		 * before the server started stripping it still hold raw Markdown. Painting that as
		 * Markdown is what produced the wall of display-size heading in the report: an entry
		 * body opens with `# Title`, so the whole flattened excerpt sat behind that `#`.
		 *
		 * `knowledgeExcerpt` is idempotent, so running it over an already-clean excerpt is a
		 * no-op and the two paths agree. The `title` argument drops a leading line that
		 * merely repeats the entry title — which is exactly what this bubble's own header
		 * shows, so keeping it cost the excerpt its most useful line.
		 */
		const excerpted = hits.map((hit) => ({
			hit,
			excerpt: knowledgeExcerpt(hit?.summary ?? "", { title: hit?.title ?? undefined }),
		}));
		const substantive = excerpted.filter((e) => e.excerpt.length > 0);
		// All-or-nothing: a mixed batch stays a list rather than splitting one delivery
		// across two visual languages.
		if (substantive.length === 0 || substantive.length !== hits.length) return null;
		// ⚠️ Keyed by the entry's own identity, NOT by array position. `spec.key` is the
		// measure-cache key, the fold/selection key and the height-override key all at
		// once (CONTRACT §4.5.1), so a key that shifts when the batch composition changes
		// makes one entry inherit another's cached height and expand state. Position was
		// safe here only as long as the all-or-nothing gate above guaranteed
		// `substantive === hits`; that is an invisible coupling between a VISUAL policy
		// and key correctness, and relaxing the policy later would silently break it.
		return substantive.map(({ hit, excerpt }) => ({
			kind: "injection-bubble" as const,
			key: `${elementKey(idBase, msg, blockIndex)}-k-${hit.scope === "personal" ? "personal-" : ""}${hit.entryId}`,
			data: {
				...deliveryProjection(msg),
				// PLAIN text, escaped rather than parsed: the excerpt is prose by
				// construction now, and any `#`/`>`/`-` still in it is debris from the
				// flattening, not authored structure.
				markdown: escapeMarkdown(excerpt),
				speaker: hit.title?.trim() || hit.entryId,
				// The entry's own id seeds its glyph, so two similarly-titled entries stay
				// visually distinct.
				speakerId: hit.entryId ?? null,
				speakerKind: null,
				// The excerpt is a FLATTENED slice of the entry, so "read the rest" is the
				// natural next action — this is the one bubble kind whose body is knowingly
				// incomplete. Preserve personal identity; legacy rows without a scope
				// came from global collections.
				target: hit.entryId
					? ({
							kind: "knowledge",
							entryId: hit.entryId,
							scope: hit.scope ?? "global",
						} satisfies InjectionTarget)
					: null,
				// Without this the row had no context-menu inspector at all.
				modelFacing: modelFacingText,
				isBroadcast: false,
				source,
				hasHeader: true,
			},
		}));
	}

	// Routine reminders the PLATFORM raises: the task digest, the behaviour fence, a
	// progress nudge, a spec save. One bubble for the whole delivery — unlike inbound
	// messages there is no per-sender split to make, because the speaker is the same
	// platform every time.
	//
	// These used to stay full-width notice cards on the theory that a routine reminder
	// must not carry a teammate's visual weight. Two things were wrong with that. The
	// scheduler pushing "you still have 3 open tasks" IS an utterance with a speaker —
	// the same speaker as `spec_continuation`, which was already a bubble, so the split
	// was internally inconsistent. And full width made the long task lines run far past a
	// comfortable measure; the bubble's width cap fixes exactly that.
	// A task DIGEST renders as task ROWS, not markdown bullets — the same rows the
	// auto-continuation uses. Before this, the periodic reminder and the continuation
	// showed the same data in two visual languages: the digest demoted `role` to a text
	// prefix ("doing: …") and `protected` to the words "· protected", while the
	// continuation had a status glyph and a lock. Same payload, one presentation now.
	if (PLATFORM_INJECTION_SOURCES.has(source) && body.kind === "tasks") {
		const variant = typeof body.variant === "string" ? body.variant : "current";
		const tasks = Array.isArray(body.tasks) ? body.tasks : [];
		// Empty / over-threshold digests have no rows to draw; they carry the same
		// localized sentence the markdown projection used as its headline.
		const prefix =
			body.taskBackend === "outline"
				? "outlineTasks"
				: body.taskBackend === "steps"
					? "steps"
					: "tasks";
		const emptyLabel =
			variant === "current" && tasks.length > 0
				? null
				: variant === "emptyNever"
					? sysLabel(ctx, `${prefix}EmptyNever`)
					: variant === "emptyDone"
						? sysLabel(ctx, `${prefix}EmptyDone`)
						: variant === "tooMany"
							? // `tasksTooMany` carries an `{n}` placeholder; sysLabel has no
								// interpolation, so substitute here (same as the markdown path).
								sysLabel(ctx, "tasksTooMany").replace("{n}", String(body.taskCount ?? 0))
							: null;
		// A periodic digest names its cadence in the header's subtitle slot, so the
		// reader can tell "this is the routine every-N-tool-calls summary" apart from
		// a turn-end continuation listing the same tasks. Height-neutral: the header
		// row is a fixed single line either way.
		const cadenceInterval =
			typeof body.cadenceInterval === "number" && body.cadenceInterval > 0
				? body.cadenceInterval
				: null;
		const speakerKind = cadenceInterval
			? sysLabel(ctx, "cadenceEveryNTools").replace("{n}", String(cadenceInterval))
			: null;
		return [
			{
				kind: "injection-bubble",
				key: `${elementKey(idBase, msg, blockIndex)}-p-${source}`,
				data: {
					...deliveryProjection(msg),
					payload: {
						kind: "spec-task",
						data: {
							...(emptyLabel ? { emptyLabel } : {}),
							tasks: tasks.map((task) => ({
								text: task.text ?? "",
								role: task.role,
								protected: task.protected === true,
							})),
						},
					},
					speaker: null,
					speakerKind,
					isBroadcast: false,
					source,
					hasHeader: true,
					// The verbatim model-facing copy, so the row can be inspected like any
					// other injection (this branch previously offered no inspector).
					modelFacing: modelFacingText,
				},
			},
		];
	}

	if (PLATFORM_INJECTION_SOURCES.has(source)) {
		const markdown = sideCarBodyToMarkdown(source, body, ctx.labels);
		if (!markdown.trim()) return null;
		return [
			{
				kind: "injection-bubble",
				key: `${elementKey(idBase, msg, blockIndex)}-p-${source}`,
				data: {
					markdown,
					// No speaker name: the integration layer resolves the shared platform
					// identity from `source` (see `isPlatformSource`). Coining one name per
					// producer would imply a cast of actors that does not exist.
					speaker: null,
					speakerKind: null,
					isBroadcast: false,
					source,
					hasHeader: true,
					// Same inspector contract as every other injection row.
					modelFacing: modelFacingText,
					// A spec-file save names the file it changed, and that file is openable in
					// the Spec panel. Only a SINGLE-file delivery gets a target: a multi-file
					// save has no one destination, and silently picking the first would take
					// the reader somewhere the row did not promise.
					target: specUpdateTarget(body),
				},
			},
		];
	}

	return null;
}

/**
 * Routine reminders raised by the platform itself.
 *
 * Separate from {@link SPOKEN_INJECTION_SOURCES} because the split differs, not because
 * the entitlement does: a message delivery fans out per sender, whereas a reminder is one
 * statement from one speaker regardless of how many tasks it lists.
 */
export const PLATFORM_INJECTION_SOURCES = new Set([
	"living_work_spec",
	"todo_reminder",
	"behavior_fence",
	"relaxed_plan",
	"silent_progress",
	"pipeline_exit_confirmation",
	"spec_update",
	"turn_nudge",
	"broken_call",
	"continue_prompt",
	"workspace_changed",
	"media_omitted",
]);

/**
 * Producers whose payload is somebody TALKING, as opposed to a system fact.
 *
 * Deliberately a small allow-list rather than "anything with a messages body":
 * adding a producer here is a claim that its content has an author worth naming, and
 * that claim should be made explicitly at the point someone adds the producer.
 */
const COMMUNICATION_INJECTION_SOURCES = new Set([
	"subagent_message",
	"agent_message",
	"team_message",
	"group_message",
]);

/** The same structural predicate drives user-row rendering and selection ownership. */
export function readCommunicationInjection(block: {
	type: string;
	source?: unknown;
	body?: unknown;
	bodyJson?: unknown;
}): SideCarInboundMessage | null {
	if (
		block.type !== "system_injection" ||
		typeof block.source !== "string" ||
		!COMMUNICATION_INJECTION_SOURCES.has(block.source)
	)
		return null;
	const body = readSideCarBody(block);
	if (body?.kind !== "messages") return null;
	const message = body.items[0];
	return message && typeof message.text === "string" && message.text.trim() ? message : null;
}

const SPOKEN_INJECTION_SOURCES = new Set([
	// Somebody sent the reader something.
	...COMMUNICATION_INJECTION_SOURCES,
	// Work the reader started reporting its own result. `bg_bash` qualifies for the
	// same reason as `bg_agent`: an aliased background command is a named entity the
	// system already treats as addressable, not an anonymous event.
	"bg_agent",
	"bg_bash",
	// Reference material with a real excerpt. Gated on the payload as well as the tag —
	// see the `knowledge` branch above.
	"knowledge_base_hint",
]);

/**
 * The Spec file a `spec_update` row points at, when it points at exactly one.
 *
 * Returns null for every other platform producer (a task digest is about the spec but
 * is not a report of one file changing) and for a multi-file save. The multi-file case
 * is a real one — `drainSpecUpdates` batches whatever the user saved — and there is no
 * honest single destination for it, so the row stays inert rather than picking one.
 */
function specUpdateTarget(body: SideCarBody): InjectionTarget | null {
	if (body.kind !== "specUpdates") return null;
	const items = Array.isArray(body.items) ? body.items : [];
	if (items.length !== 1) return null;
	const uri = items[0]?.uri?.trim();
	return uri ? { kind: "spec", uri } : null;
}

/**
 * Display name for one inbound message's sender.
 *
 * Mirrors `senderLabel` in `@shared/sidecar-body` (title, alias, then an 8-char id prefix) so
 * the bubble header and the model-facing text name the same participant. Falls back to
 * empty, which the render layer shows as an unnamed speaker rather than inventing one.
 */
function spokenSpeakerLabel(message: SideCarInboundMessage): string {
	return (
		message.fromTitle?.trim() || message.fromLabel?.trim() || message.fromId?.slice(0, 8) || ""
	);
}

/**
 * The `system-text` spec of a task notice or a team status row. Its fold is the generic per-key
 * expansion (the header toggles it): the measure pass reads `opts.expanded`, so the open and
 * folded heights are separate cache entries. A notice with nothing more to show unfolded carries
 * no opts at all.
 */
function taskNoticeSpec(
	key: string,
	data: Record<string, unknown>,
	ctx: AdapterContext,
): ElementSpec {
	return {
		kind: "system-text",
		key,
		data,
		...(data.expandable === true ? { opts: { expanded: ctx.isExpanded?.(key) === true } } : {}),
	};
}

function adaptSystemBlock(
	blockType: string,
	block: AdapterContentBlock,
	idBase: string,
	msg: AdapterMessage,
	ctx: AdapterContext,
	blockIndex = 0,
): ElementSpec {
	const keyBase = `${elementKey(idBase, msg, blockIndex)}`;
	// The message's leading text block is the chunk renderer's `contentText`
	// fallback (goalBlock.task ?? message.contentText, etc.).
	const contentText =
		messageBody(msg).find((b) => b.type === "text" && (b.text ?? "").trim().length > 0)?.text ?? "";

	if (blockType === "compact" && block.subtype === "plan") {
		return {
			kind: "plan-card",
			key: `${idBase}-plan`,
			data: { summary: block.summary ?? block.text ?? "" },
		};
	}
	if (blockType === "modeltrace_result") {
		return {
			kind: "modeltrace-result",
			key: `${keyBase}-modeltrace`,
			data: block,
		};
	}
	if (blockType === "knowledge_hint") {
		return {
			kind: "knowledge-hint",
			key: `${idBase}-kh`,
			data: { heading: block.summary ?? "", entries: (block.entries as unknown[]) ?? [] },
		};
	}
	if (blockType === "ask_in_passing") {
		// Mirror MessageBubble: pending iff status==="pending", otherwise resolved
		// (any non-pending status — resolved/answered/etc — renders the resolved card).
		const pending = block.status === "pending";
		// The resolved block stores the asked question in `question` (the server's
		// resolve handler writes that field; `text` is never set on it), so reading
		// only `text` measured — and painted — an empty question line.
		const question =
			typeof block.question === "string" && block.question.length > 0
				? block.question
				: (block.text ?? "");
		// A selection-started question records its excerpt; the card shows it on one line.
		const quote = block.quote as { text?: unknown } | undefined;
		const quoteText =
			!pending && typeof quote?.text === "string"
				? quote.text.replace(/\s+/gu, " ").trim().slice(0, ASK_IN_PASSING_QUOTE_CHARS)
				: "";
		return {
			kind: "ask-in-passing",
			key: `${idBase}-aip`,
			data: {
				kind: pending ? "pending" : "resolved",
				question,
				...(quoteText ? { quoteText } : {}),
			},
		};
	}
	if (blockType === "subagent_recovery") {
		// Old recovery offers are historical records, never actionable on reload.
		const resolved = block.status === "resolved";
		const rows = Array.isArray(block.subagents) ? block.subagents : [];
		const count = typeof block.resumedCount === "number" ? block.resumedCount : rows.length;
		return {
			kind: "subagent-recovery",
			key: `${idBase}-sr`,
			data: {
				kind: resolved ? "resolved" : "pending",
				title: sysLabel(ctx, "subagentRecoveryTitle"),
				subagents: rows,
				...(resolved ? { summary: countLabel(ctx, "subagentRecoveryHistoryResumed", count) } : {}),
			},
		};
	}

	// ── segment_compact: compacting/compacted → simple; failed → system-text card.
	if (blockType === "segment_compact") {
		if (block.status === "failed") {
			return {
				kind: "system-text",
				key: `${keyBase}-sys`,
				data: {
					kind: "segment_compact_failed",
					text: block.error ?? block.summary ?? sysLabel(ctx, "segmentCompactFailedDesc"),
					title: sysLabel(ctx, "segmentCompactFailed"),
					buttons: [sysLabel(ctx, "dismiss")],
					color: "red",
				},
			};
		}
		const segStatus = block.status === "compacting" ? "compacting" : "compacted";
		return {
			kind: "system-simple",
			key: `${keyBase}-sys`,
			data: {
				kind: "segment_compact",
				// The label is synthesized from status (parity with
				// SegmentCompactIndicator); block.text/summary are never shown here.
				text: composeCompactText(ctx, {
					isSegment: true,
					status: segStatus,
					phase: block.progressPhase,
					thinkingChars: block.thinkingChars,
					outputChars: block.outputChars,
					messageCount: block.messageCount,
					retryCount: block.retryCount,
				}),
				status: segStatus,
				compactLabels: compactProgressLabels(ctx),
			},
		};
	}

	if (SYSTEM_SIMPLE_SUBTYPES.has(blockType)) {
		return {
			kind: "system-simple",
			key: `${keyBase}-sys`,
			data: adaptSystemSimpleData(blockType, block, ctx),
		};
	}
	if (SYSTEM_TEXT_SUBTYPES.has(blockType)) {
		const data = adaptSystemTextData(blockType, block, contentText, ctx, msg.createdAt);
		return data.kind === "tasks_notice" || data.kind === "team_status"
			? taskNoticeSpec(`${keyBase}-sys`, data, ctx)
			: { kind: "system-text", key: `${keyBase}-sys`, data };
	}
	// fallback: treat as info text. `message` is checked first because that is
	// where display notices keep their body (see the `info` case below).
	return {
		kind: "system-text",
		key: `${keyBase}-sys`,
		data: { kind: "info", text: block.message ?? block.text ?? contentText },
	};
}

/** Compose the single-line system-simple card data (height-neutral chrome +
 * the clamped display line). Mirrors MessageBubble's per-subtype field reads. */
function adaptSystemSimpleData(
	blockType: string,
	block: AdapterContentBlock,
	ctx: AdapterContext,
): Record<string, unknown> {
	switch (blockType) {
		case "compact": {
			const compactStatus =
				block.status === "compacting"
					? "compacting"
					: block.status === "failed"
						? "failed"
						: "compacted";
			return {
				kind: "compact",
				// The label is synthesized from status (parity with CompactIndicator);
				// block.text/summary are never shown on the one-line indicator.
				text: composeCompactText(ctx, {
					isSegment: false,
					status: compactStatus,
					phase: block.progressPhase,
					thinkingChars: block.thinkingChars,
					outputChars: block.outputChars,
					retryCount: block.retryCount,
				}),
				status: compactStatus,
				compactLabels: compactProgressLabels(ctx),
			};
		}
		case "merge_summary":
			return {
				kind: "merge_summary",
				text: block.text ?? block.summary ?? sysLabel(ctx, "mergeSummaryLabel"),
				color: "indigo",
				hasAvatar: true,
			};
		default:
			return { kind: blockType, text: block.text ?? block.summary ?? "" };
	}
}

/** Compose the multi-line system-text card data (wrapping body drives height +
 * height-neutral chrome). Mirrors MessageBubble's per-subtype field reads. */
function adaptSystemTextData(
	blockType: string,
	block: AdapterContentBlock,
	contentText: string,
	ctx: AdapterContext,
	/** Row timestamp, for the kinds whose card carries a heading row. */
	createdAt?: string | null,
): Record<string, unknown> {
	switch (blockType) {
		// `info` carries its body in `message`, NOT `text` — persistDisplayMessage
		// writes `[{ type: "info", message: text }]` (chunk reads infoBlock.message).
		// Reading only `text` here measured and painted an empty grey box, which is
		// what made cwd-change and other display notices invisible in the vlist.
		case "info":
			return { kind: "info", text: block.message ?? block.text ?? contentText };
		case "error": {
			const errorText = block.message ?? block.text ?? sysLabel(ctx, "unknownError");
			// Actions may arrive after the card. Preserve the initial toolbar height.
			//
			// `buttonIds` names each label so the render layer binds handlers by MEANING
			// rather than by position. With two conditional buttons, index-based binding
			// silently attaches the wrong handler as soon as only the second one is
			// eligible.
			const offerFix = ctx.canOfferProviderFix?.(errorText) === true;
			const offerModelTest = ctx.canOfferModelTest?.(errorText) === true;
			const buttons: string[] = [];
			const buttonIds: string[] = [];
			const diagnostics = asObject(block.diagnostics);
			const requestId = readNonEmptyString(diagnostics, "recordingRequestId");
			const hasRequest = requestId != null && /^req_[A-Za-z0-9_-]{1,160}$/.test(requestId);
			if (hasRequest) {
				buttons.push(sysLabel(ctx, "viewErrorRequest"), sysLabel(ctx, "downloadErrorDump"));
				buttonIds.push("viewErrorRequest", "downloadErrorDump");
			}
			if (offerFix) {
				buttons.push(sysLabel(ctx, "disableImageGen"));
				buttonIds.push("disableImageGen");
			}
			if (offerModelTest) {
				buttons.push(sysLabel(ctx, "testCurrentModel"));
				buttonIds.push("testCurrentModel");
			}
			return {
				kind: "error",
				text: errorText,
				color: "red",
				actions: true,
				...(hasRequest ? { diagnostics } : {}),
				...(buttons.length > 0 ? { buttons, buttonIds } : {}),
			};
		}
		case "bash_command":
			return {
				kind: "bash_command",
				text: block.command ?? block.text ?? "",
				command: block.command ?? undefined,
			};
		case "tool_loaded":
		case "tool_unloaded":
			return { kind: blockType, text: block.text ?? block.summary ?? "" };
		case "system_injection": {
			// Reuses the `origin_notice` card: a heading row (what injected this, when)
			// above a wrapping body — exactly the shape an injection needs, and already
			// measured. No new element kind, no new geometry.
			//
			// The body is projected from the STRUCTURED payload, not from the message's
			// text block: the text block is the model-facing copy, complete with the
			// instruction boilerplate ("do not add IDs…") that a reader has no use for.
			// Falls back to that text only when a producer supplied no body.
			const body = readSideCarBody(block);
			const source = typeof block.source === "string" ? block.source : "";
			// Native self-contained injections keep their model-facing projection on
			// `modelText`; legacy rows may still provide a sibling `text` block.
			const modelFacingText = block.modelText ?? block.text ?? contentText;
			// A notice about the session's tasks (turn end, people's changes, the interrupt
			// guard) is one line naming the tasks, with the tasks as rows when unfolded.
			const tasks = body
				? taskNoticeFromBody(source, body, injectionHeadingLabel(ctx, source), ctx.labels)
				: null;
			if (tasks) {
				return {
					...tasks,
					timeLabel: formatOriginNoticeTime(createdAt),
					origin: "system",
					originLabel: source || null,
					modelFacing: modelFacingText,
				};
			}
			// A coordinator's team status (Project Teams P4) is one folded line, like a tool call:
			// the counts its body carries (none on an old row), and its text when unfolded.
			const teamStatus = teamStatusNoticeFromInjection(
				source,
				body,
				modelFacingText,
				injectionHeadingLabel(ctx, source),
				ctx.labels,
			);
			if (teamStatus) {
				return {
					...teamStatus,
					timeLabel: formatOriginNoticeTime(createdAt),
					origin: "system",
					originLabel: source,
					modelFacing: modelFacingText,
				};
			}
			// The card paints its body as PLAIN text, so it gets the plain projection: the
			// Markdown one showed its `######` and escapes, and a prose body twice.
			const plain = body ? sideCarBodyToPlainText(source, body, ctx.labels) : "";
			return {
				kind: "origin_notice",
				text: plain || rawSideCarToMarkdown(modelFacingText),
				title: injectionHeadingLabel(ctx, source),
				timeLabel: formatOriginNoticeTime(createdAt),
				origin: "system",
				originLabel: source || null,
				// The model-facing copy, verbatim: the body above is the READER's projection
				// (instruction boilerplate stripped), while this is what the agent actually
				// received. The context-menu inspector shows this so the reader can see
				// exactly what the model saw.
				modelFacing: modelFacingText,
			};
		}
		case "spec_goal_added": {
			const added = block.added !== false;
			// A goal added to the outline (outline P2 PR 5): a person's task, locked; the same
			// layout (two badges, one button) with its own words, and the button opens the board.
			const outline = block.taskBackend === "outline";
			const steps = block.taskBackend === "steps";
			const words = outline ? "outlineGoal" : steps ? "stepsGoal" : "specGoal";
			return {
				kind: "spec_goal_added",
				// chunk: goalBlock.task ?? message.contentText
				text: block.task ?? block.text ?? contentText,
				added,
				color: "indigo",
				badges: [
					sysLabel(
						ctx,
						outline
							? block.locked === false
								? "outlineGoalBadge"
								: "outlineGoalLockedBadge"
							: steps
								? "stepsGoalBadge"
								: "specProtectedBadge",
					),
					sysLabel(ctx, added ? `${words}AddedBadge` : `${words}ExistsBadge`),
				],
				buttons: [sysLabel(ctx, outline ? "outlineGoalViewBoard" : "specGoalViewTasks")],
			};
		}
		case "spec_fork_carryover":
		case "spec_context_cleared": {
			const isCleared = blockType === "spec_context_cleared";
			return {
				kind: blockType,
				text: carryoverDescription(ctx, block),
				color: "indigo",
				variant: isCleared ? "contextCleared" : "fork",
				badges: [sysLabel(ctx, isCleared ? "specContextCleared" : "specForkCarryover")],
				buttons: [
					sysLabel(ctx, "specViewTasks"),
					sysLabel(ctx, "specClearTasks"),
					sysLabel(ctx, "specResetTasks"),
				],
			};
		}
		default:
			return { kind: "info", text: block.message ?? block.text ?? contentText };
	}
}

// ── Within-tool-run LOD folding (mirrors render-units + MessageRenderer's
// ToolRunLodGate). Vlist-local copies of the pure helpers keep the adapter
// self-contained (no app import). Semantics locked by segment-adapter.test.ts.
// ─────────────────────────────────────────────────────────────────────────────

/** True when a tool item is mid-flight (running / pending / initializing). */
export function isActiveToolItem(item: AdapterToolItem): boolean {
	const s = item.tc.status;
	return s === "running" || s === "pending" || s === "initializing" || isStreamingToolItem(item);
}

/** Synthetic tool inputs stream before their persisted status catches up. */
export function isStreamingToolItem(item: AdapterToolItem): boolean {
	// A completion can arrive before the full arguments replace a chunk. A stale
	// marker must neither pin the receipt nor suppress the live questionnaire frame.
	if (
		(isCanvasToolName(item.tc.toolName) || item.tc.toolName === "AskUserQuestion") &&
		TERMINAL_TOOL_ROW_STATUSES.has(item.tc.status ?? "")
	)
		return false;
	const input = item.tc.inputJson;
	return (
		typeof input === "object" &&
		input !== null &&
		(input as { _streamingChars?: unknown })._streamingChars != null
	);
}

type ToolLodGroup =
	| { kind: "active"; item: AdapterToolItem; index: number }
	| { kind: "folded"; items: AdapterToolItem[]; startIndex: number };

/** True when an item is the pinned latest spec://tasks.json call (see AdapterContext). */
function isLatestSpecTasksToolItem(
	item: AdapterToolItem,
	latestSpecTasksToolUseId: string | null | undefined,
): boolean {
	return (
		item.pinnedSpecTasks === true ||
		(latestSpecTasksToolUseId != null && item.tc.toolUseId === latestSpecTasksToolUseId)
	);
}

/** Split a tool run into chronological groups: active items stay standalone,
 * completed items fold in contiguous batches. Mirrors groupToolRunItemsForLod —
 * including its second argument: the latest tasks.json call keeps its full card
 * out of the fold at every LOD. Prefer-open tools (AskUserQuestion) stay
 * standalone too: their options/form is operational content, not activity noise. */
export function groupToolItemsForLod(
	items: AdapterToolItem[],
	latestSpecTasksToolUseId?: string | null,
	policy?: {
		compactAuxiliaryContent?: boolean;
		resolveQuestionStatus?: (
			toolUseId: string | undefined,
			toolCallId?: string,
		) => string | undefined;
	},
): ToolLodGroup[] {
	const groups: ToolLodGroup[] = [];
	let pending: AdapterToolItem[] = [];
	let pendingStart = 0;
	const flush = () => {
		if (pending.length === 0) return;
		groups.push({ kind: "folded", items: pending, startIndex: pendingStart });
		pending = [];
	};
	for (let i = 0; i < items.length; i++) {
		const item = items[i];
		if (!item) continue;
		if (
			shouldShowCommunicationBubble(item.tc, policy?.compactAuxiliaryContent === true) ||
			(item.isSubagent && (!policy?.compactAuxiliaryContent || !isCommunicationTool(item.tc))) ||
			isActiveToolItem(item) ||
			isPreferOpenTool(item.tc, policy) ||
			isLatestSpecTasksToolItem(item, latestSpecTasksToolUseId)
		) {
			flush();
			groups.push({ kind: "active", item, index: i });
			continue;
		}
		if (pending.length === 0) pendingStart = i;
		pending.push(item);
	}
	flush();
	return groups;
}

/** Resolve retry keys before reading expansion state or measuring a card. The
 * manifest's legacy #dupN spelling and the folded row's #N are both public. */
export function toolItemKey(item: AdapterToolItem, slot: "card" | "row" = "card"): string {
	const fallback = `${item.msg?.id ?? "msg"}-${item.blockIndex}`;
	const key = `tool-${item.tc.toolUseId ?? fallback}`;
	if (!item.dedupeSuffix) return key;
	return `${key}${slot === "row" ? "#" : "#dup"}${item.dedupeSuffix}`;
}

function isRecentToolItem(item: AdapterToolItem, ctx: AdapterContext): boolean {
	if (!ctx.recentMessageIds) return true;
	return item.msg?.id != null && ctx.recentMessageIds.has(item.msg.id);
}

interface ToolRunContext {
	inRun: boolean;
	isLast: boolean;
	/**
	 * Height-neutral shimmer input: an earlier call in the same turn still owns
	 * the execution slot. See `@shared/tool-shimmer` — painted as the parked
	 * slate mark, never as a sweep.
	 */
	queuedBehindUpstream?: boolean;
}

export interface CommunicationBubbleData {
	toolUseId?: string;
	toolName: string;
	recipients: {
		label: string;
		title?: string;
		id?: string;
		deliveryMessageId?: string;
		injectionConsumedAt?: string;
	}[];
	deliveryState?: CommunicationState;
	broadcast: boolean;
	message: string;
	messageTruncated: boolean;
	/** True upstream truncation, distinct from the bounded inline preview. */
	sourceTruncated: boolean;
	/** The page carried only a cut message: its collapsed preview keeps one frame, even after hydration. */
	fixedMessageFrame?: boolean;
	messageBody?: ToolCappedDetail;
	labels?: Record<string, string>;
	awaitReply: boolean;
	status: string;
	error?: string;
	warning?: string;
	timing?: ToolTimingRecord;
	toolDetailRef?: AdapterToolDetailRef;
}

const COMMUNICATION_ERROR_MAX_CHARS = 2_048;

function communicationRecipients(
	input: Record<string, unknown>,
	metadata: Record<string, unknown>,
	tc: AdapterToolItem["tc"],
): CommunicationBubbleData["recipients"] {
	const selectors = communicationSelectors(input);
	// Persisted targets define the complete set; live events may cover only a prefix.
	const liveTargets = asObject(tc)._sendDeliveryTargets;
	if (Array.isArray(metadata.targets) || Array.isArray(liveTargets)) {
		return resolveCommunicationTargets(metadata, liveTargets).map((target) => {
			const { id, deliveryMessageId } = target;
			const title = target.title?.trim();
			return {
				label: communicationTargetLabel(target),
				...(title ? { title } : {}),
				...(id && id !== "parent" && id !== "main" ? { id } : {}),
				...(deliveryMessageId ? { deliveryMessageId } : {}),
				...(target.injectionConsumedAt ? { injectionConsumedAt: target.injectionConsumedAt } : {}),
			};
		});
	}
	const resolved = readNonEmptyString(tc, "_awaitAgentNarratorId");
	// The WS event resolves only a single target, never every member of a fanout.
	if (resolved && resolved !== "parent" && resolved !== "main" && selectors.length === 1) {
		return [{ label: selectors[0] ?? resolved, id: resolved }];
	}
	return selectors.map((label) => ({ label }));
}

/**
 * The footer warning under a communication bubble. `metadata.warningCodes` are the
 * tool's fixed sentences — localized here, because the server cannot know the reader's
 * language — and `metadata.warningDetails` are per-target failure lines that have no
 * translation at all. `interrupted` keeps the interruption fallback the bubble already
 * derived, and results persisted before the code channel carry the whole text in
 * `metadata.warning`, which is still read when no code arrives.
 */
function communicationWarning(
	ctx: AdapterContext,
	metadata: Record<string, unknown>,
	interrupted: string | undefined,
): string | undefined {
	const codes = readStringArray(metadata, "warningCodes");
	const details = readStringArray(metadata, "warningDetails");
	if (codes.length === 0 && details.length === 0) {
		return readNonEmptyString(metadata, "warning") ?? interrupted;
	}
	// Only the send warning names a status, and it always arrives with one; a template
	// without the placeholder ignores the params anyway.
	const status = readNonEmptyString(metadata, "warningStatus");
	const params = status ? { status: sysLabel(ctx, `status_${status}`) } : undefined;
	const sentences = codes.flatMap((code) => {
		const key = `communicationWarning_${code}`;
		// A code this build does not know (a stale frontend bundle reading a newer tool
		// result) has no sentence: skip it rather than paint its key at the reader.
		if (!ctx.labels?.[key] && !SYSTEM_LABEL_FALLBACKS[key]) return [];
		return [formatSysLabel(ctx, key, params)];
	});
	return [...sentences, ...details].join("\n");
}

/** A hard byte limit can omit a named field entirely rather than supplying a
 * text prefix. An absent field in a complete input is not a truncation. */
function projectedFieldMissing(input: Record<string, unknown>, field: string): boolean {
	return !(field in input) && (isTruncated(input) || isTruncated(input._omitted));
}

function buildCommunicationBubbleData(
	item: AdapterToolItem,
	ctx: AdapterContext,
): CommunicationBubbleData {
	const inputJson = withFullInput(item, ctx);
	const input = toolInputFieldView(inputJson);
	const metadata = asObject(resolveToolMetadata(item.tc));
	const text = readLeafText(input.message) ?? "";
	const preview = limitCommunicationPreview(text);
	const message = preview.text;
	const sourceTruncated =
		hasTruncatedLeaf(input.message) || projectedFieldMissing(input, "message");
	const projected = inputJson === item.tc.inputJson ? input : toolInputFieldView(item.tc.inputJson);
	const fixedMessageFrame =
		hasTruncatedLeaf(projected.message) || projectedFieldMissing(projected, "message");
	const messageTruncated = sourceTruncated || preview.truncated;
	const targets = resolveCommunicationTargets(metadata, asObject(item.tc)._sendDeliveryTargets);
	const awaitReply =
		item.tc.toolName === "Send" &&
		(typeof input.await === "boolean" ? input.await : metadata.await === true);
	const deliveryState = deriveCommunicationState({
		targets,
		targetCount: metadata.targetCount ?? asObject(item.tc)._sendDeliveryTargetCount,
		selectorCount: Array.isArray(metadata.targets) ? 0 : communicationSelectors(input).length,
		awaitReply,
		status: item.tc.status,
	});
	const failedTarget = targets.find(
		(target) => target.status === "fail" || target.status === "failed" || target.status === "error",
	);
	const interruptedTarget = targets.find(
		(target) =>
			target.status === "timeout" || target.status === "aborted" || target.status === "cancelled",
	);
	const status = failedTarget
		? "error"
		: interruptedTarget
			? String(interruptedTarget.status)
			: (item.tc.status ?? "initializing");
	const error =
		readNonEmptyString(item.tc, "errorMessage") ??
		failedTarget?.error?.trim() ??
		(status === "fail" || status === "error" || status === "failed"
			? (readLeafText(item.tc.outputJson) ?? readLeafText(asObject(item.tc.outputJson)._text))
			: undefined);
	const warning = communicationWarning(
		ctx,
		metadata,
		interruptedTarget
			? interruptedTarget.error?.trim() || String(interruptedTarget.status)
			: undefined,
	);
	return {
		toolUseId: item.tc.toolUseId,
		toolName: item.tc.toolName,
		recipients: communicationRecipients(input, metadata, item.tc),
		broadcast: item.tc.toolName === "TeamStatus" && input.action === "broadcast",
		message,
		messageTruncated,
		sourceTruncated,
		...(fixedMessageFrame ? { fixedMessageFrame: true } : {}),
		labels: ctx.labels,
		messageBody: describeToolBody(
			{
				kind: "capped",
				id: "input.message",
				source: "input.message",
				// Full available source for both inline text expansion and the viewer.
				// The measure chooses its bounded preview; never reconstruct from `message`.
				text,
				format: "markdown",
				live: false,
				cap: "code",
				followTarget: { kind: "end" },
				textTruncated: sourceTruncated,
			},
			{
				...(item.dedupeSuffix ? { occurrence: item.dedupeSuffix } : {}),
				...(item.tc.toolUseId
					? { toolUseId: item.tc.toolUseId }
					: { previewId: toolItemKey(item) }),
				toolName: item.tc.toolName,
				category: "send",
				status: item.tc.status,
				inputJson,
				metadata,
				isStreaming: isStreamingToolItem(item),
			},
		),
		awaitReply,
		deliveryState,
		status,
		...(error ? { error: error.slice(0, COMMUNICATION_ERROR_MAX_CHARS) } : {}),
		...(warning ? { warning: warning.slice(0, COMMUNICATION_ERROR_MAX_CHARS) } : {}),
		timing: cardTiming(item.tc),
		toolDetailRef: resolveToolDetailRef(item),
	};
}

/** Communication is dispatched before subagent cards and ignores every LOD fold. */
function adaptCommunicationBubble(item: AdapterToolItem, ctx: AdapterContext): ElementSpec {
	const key = toolItemKey(item);
	return {
		kind: "communication-bubble",
		key,
		unitId: toolItemKey(item, "row"),
		data: buildCommunicationBubbleData(item, ctx),
		opts: {
			opened: true,
			forceExpanded: true,
			inRun: false,
			isLast: true,
			textExpanded: ctx.isTextExpanded?.(key) ?? false,
		},
	};
}

/** A historical namesake must not inherit a live permission, plan or gate. */
function hasLivePermission(item: AdapterToolItem, ctx: AdapterContext): boolean {
	return (
		!TERMINAL_TOOL_ROW_STATUSES.has(item.tc.status ?? "") &&
		ctx.resolveHasPendingPermission?.(item.tc.toolUseId, item.tc.id) === true
	);
}

/** Adapt a single tool item to its full card (tool-call or subagent-card). */
function adaptToolItemFull(
	item: AdapterToolItem,
	ctx: AdapterContext,
	runContext: ToolRunContext = { inRun: false, isLast: true },
): ElementSpec {
	item = visibleToolItem(item, ctx);
	const cleared = item.tc.payloadCleared === true;
	if (ctx.compactAuxiliaryContent && isCommunicationTool(item.tc))
		item = { ...item, isSubagent: false };
	const isCommunication =
		!cleared &&
		shouldShowCommunicationBubble(
			item.tc,
			compactsCommunication(ctx.compactAuxiliaryContent, ctx.lod),
		);
	const hasPendingPermission = !cleared && hasLivePermission(item, ctx);
	// Approval controls only mount on a generic tool card. Once the decision lands,
	// the same tool identity becomes its conversation bubble, never a subagent card.
	if (isCommunication && !hasPendingPermission) return adaptCommunicationBubble(item, ctx);
	const key = toolItemKey(item);
	const opened = ctx.isExpanded?.(key);
	const lodUserOverride = ctx.isLodUserOverride?.(key) ?? false;
	// The latest tasks.json call stays expanded at every LOD (the task board is the
	// narrator's live working state). Like the permission flag it folds into the
	// card's opts, so the measure cache keys the two geometries apart.
	const isPinnedSpecTasks = isLatestSpecTasksToolItem(
		item,
		ctx.resolveLatestSpecTasksToolUseId?.(),
	);
	// Prefer-open (AskUserQuestion): default-expand at every LOD, but the reader may
	// still fold. Not `forceExpanded` — that would make the chevron dead, which is
	// exactly the L5 bug `userCollapsed` was introduced to fix. `collapsesByLod`
	// must stay false so the header toggle writes `expanded` rather than
	// `lodUserOverride` (the override channel FORCE-expands and cannot fold).
	const preferOpen =
		!cleared && isPreferOpenTool(item.tc, { compactAuxiliaryContent: ctx.compactAuxiliaryContent });
	// A terminal WS event can precede its final arguments. Still look up this exact
	// ledger row, but do not give a known synchronous replay an editable form.
	const askInput =
		!cleared && item.tc.toolName === "AskUserQuestion" ? asObject(item.tc.inputJson) : undefined;
	const asyncQuestion =
		!ctx.questionReplayOnly &&
		!!item.tc.id &&
		!!item.tc.toolUseId &&
		askInput &&
		!Object.keys(asObject(askInput.answers)).length &&
		((askInput.async === true &&
			Array.isArray(askInput.questions) &&
			askInput.questions.length > 0) ||
			projectedFieldMissing(askInput, "questions") ||
			projectedFieldMissing(askInput, "async") ||
			askInput._streamingChars != null ||
			((item.tc.status === "success" || item.tc.status === "completed") &&
				Object.keys(askInput).length === 0));
	const questionStatus = asyncQuestion
		? ctx.resolveQuestionStatus?.(item.tc.toolUseId, item.tc.id)
		: undefined;
	const opts = {
		...(asyncQuestion ? { asyncQuestion: true } : {}),
		...(questionStatus === "answered" ||
		questionStatus === "dismissed" ||
		questionStatus === "withdrawn"
			? { questionReceipt: questionStatus }
			: {}),
		isRecent: isRecentToolItem(item, ctx),
		...(opened === undefined ? {} : { opened }),
		lodUserOverride,
		viewportHeight: ctx.viewportHeight,
		inRun: runContext.inRun,
		isLast: runContext.isLast,
		// Pending-permission cards stay expanded and re-measure when the request
		// appears/disappears (the boolean folds into the measure cache key).
		...(hasPendingPermission ? { hasPendingPermission: true } : {}),
		// Same contract for the pinned tasks card: it never collapses to a header,
		// even at L3 or as an older card at L4.
		...(isPinnedSpecTasks && opened !== false ? { forceExpanded: true } : {}),
		...(ctx.compactAuxiliaryContent
			? { preferOpen, compactAuxiliaryContent: true }
			: preferOpen
				? { preferOpen: true }
				: {}),
		collapsesByLod:
			!isPinnedSpecTasks &&
			!hasPendingPermission &&
			!preferOpen &&
			!isActiveToolItem(item) &&
			!item.isSubagent &&
			(ctx.lod === 3 || (ctx.lod === 4 && !isRecentToolItem(item, ctx))),
	};
	if (item.isSubagent && !isCommunication) {
		const data = buildSubagentCardData(item, ctx);
		return {
			kind: "subagent-card",
			key,
			// Pairs this card with the folded row it becomes at low LOD (ElementSpec.unitId).
			unitId: toolItemKey(item, "row"),
			data,
			opts: {
				...opts,
				isActive: data.isActive,
				...(data.streamingPrompt ? { streamingContent: true } : {}),
				inRun: runContext.inRun,
				isLast: runContext.isLast,
			},
		};
	}
	return {
		kind: "tool-call",
		key,
		// Same value the folded trace row carries, so this card and the row it becomes
		// at low LOD are pairable across a level change (see ElementSpec.unitId).
		unitId: toolItemKey(item, "row"),
		data: buildToolCardData(item, ctx, runContext, hasPendingPermission),
		opts,
	};
}

/** `nestedAgents` / `nestedTotal` for a card whose child launched helpers, else `{}`. */
function nestedCardFields(value: unknown): {
	nestedAgents?: SubagentNestedAgent[];
	nestedTotal?: number;
} {
	const nested = normalizeSubagentNestedSummary(value);
	if (!nested || nested.total === 0) return {};
	return { nestedAgents: nested.agents, nestedTotal: nested.total };
}

/**
 * The complete `SubagentCardData` payload for ONE subagent tool call.
 *
 * Extracted from `adaptToolItemFull` so a folded trace row can build the very
 * same card when the reader drills into it (see `toolTraceItem`'s `expanded`
 * path). Keeping one constructor is what guarantees the drilled-in card measures
 * and paints identically to the standalone card at high LOD — a second, parallel
 * derivation is how the two would silently diverge.
 */
function buildSubagentCardData(item: AdapterToolItem, ctx: AdapterContext) {
	const key = toolItemKey(item);
	const activity = item.tc._subagentActivity;
	const recentCalls = activity?.latestToolCalls ?? [];
	// Names and timings are derived from the SAME filtered list so index i lines
	// up in both arrays — the renderer pairs them positionally per row.
	const namedRecentCalls = recentCalls
		.filter(
			(call): call is Record<string, unknown> =>
				call != null &&
				typeof call === "object" &&
				typeof (call as { toolName?: unknown }).toolName === "string" &&
				((call as { toolName: string }).toolName?.length ?? 0) > 0,
		)
		.slice(0, 3);
	const recentCallNames = namedRecentCalls.map((call) => call.toolName as string);
	const recentCallTimings = namedRecentCalls.map((call) => ({
		...(typeof call.status === "string" ? { status: call.status } : {}),
		...recentCallTiming(call),
	}));
	// Row label detail + category chip. These rows are TRACE rows now, and a trace
	// row says `Tool · summary` with a tinted category chip — the vlist copy used to
	// show the bare tool name in a grey box, so the same child call read differently
	// here than in the chunked card. Both are render-only (one truncating line, one
	// fixed 14px chip slot).
	//
	// The summary comes from the header's `inputSummary` — the whitelisted short
	// keys the server projects INSIDE SQLite — through a resolver the shell injects
	// (the pure adapter has no access to `getSummary`).
	const recentCallSummaries = namedRecentCalls.map(
		(call) =>
			ctx.resolveSubagentRecentSummary?.(call.toolName as string, call.inputSummary) ?? null,
	);
	const recentCallCategories = namedRecentCalls.map(
		(call) => ctx.resolveToolCategory?.(call.toolName as string) ?? null,
	);
	// The conclusion body, via the SHARED extraction rule. A bare `typeof === "string"`
	// check used to live here, which dropped the result entirely for the ~43% of rows
	// whose output is the runner's `{_text, _metadata}` envelope — a finished subagent
	// card with a blank conclusion. `withFullOutput` so a projected/truncated body is
	// replaced by the real one once the shell fetched it.
	const metadata = resolveToolMetadata(item.tc);
	const outputJson = withFullOutput(item, ctx);
	const launchSessionId = readAgentLaunchReceipt(outputJson);
	const sessionId = agentCardSessionId(activity?.subagentNarratorId, metadata, launchSessionId);
	const resultValue = readLeafText(outputJson) ?? readLeafText(asObject(outputJson)._text);
	const isActive = !TERMINAL_TOOL_ROW_STATUSES.has(item.tc.status ?? "");
	const resultContent =
		launchSessionId || (resultValue === undefined && !Array.isArray(outputJson))
			? undefined
			: subagentResultText(outputJson);
	const resultText = resultContent || undefined;
	// Only a launch receipt describes startup; historical conclusions retain their glyph and text.
	const launchTool = item.tc.toolName === "Agent" || item.tc.toolName === "Task";
	const isLaunch =
		launchTool &&
		(asObject(metadata).subagentLaunch === true ||
			!!launchSessionId ||
			(!!agentCardSessionId(undefined, metadata) && !resultText));
	const launchSucceeded = item.tc.status === "success" || item.tc.status === "completed";
	const launchStatus = isLaunch && !isActive ? (launchSucceeded ? "started" : "failed") : undefined;
	// ── Fields carried by the persisted tool call (mirrors SubagentCard.tsx
	// derivations). prompt/isBackground/agentType live on inputJson.
	// Send is conversation content and never reaches this subagent constructor.
	//
	// `withFullInput` so a prompt the server had to truncate is replaced by the
	// real body once the shell fetched it (the fetch itself is gated on the
	// reader OPENING the prompt — see the shell's promptExpandedToolUseIds).
	const inputJson = withFullInput(item, ctx);
	const input = toolInputFieldView(inputJson);
	// An input chunk is not a started session. Follow the actual field being
	// written, not a child tool's activity or the launch call's running status.
	const isAgentUpdate = !!(input.update || input.archive || input.unarchive);
	const streamingPrompt =
		launchTool &&
		!isAgentUpdate &&
		isActive &&
		!sessionId &&
		item.tc.status !== "pending" &&
		item.tc.executionStartedAt == null &&
		item.tc.streamCompletedAt == null &&
		isStreamingToolItem(item);
	const fieldName = streamingPrompt ? asObject(inputJson)._streamingFieldName : undefined;
	const promptField =
		fieldName === "prompt" || fieldName === "task"
			? fieldName
			: readLeafText(input.prompt) === undefined && readLeafText(input.task) !== undefined
				? "task"
				: "prompt";
	const promptSource = `input.${promptField}` as const;
	const missingPrompt = projectedFieldMissing(input, promptField);
	const prompt = readLeafText(input[promptField]) ?? (missingPrompt ? "" : undefined);
	const promptTruncated = hasTruncatedLeaf(input[promptField]) || missingPrompt;
	const projected = inputJson === item.tc.inputJson ? input : toolInputFieldView(item.tc.inputJson);
	const projectedPrompt = readLeafText(projected.prompt);
	// Only the page projection can require a hydration window. A fully known
	// instruction has its final contents as soon as the input stream closes.
	const reservePromptCap =
		!streamingPrompt &&
		(hasTruncatedLeaf(projected[promptField]) || projectedFieldMissing(projected, promptField));
	const bodyContext: ClassifyToolDetailInput = {
		...(item.dedupeSuffix ? { occurrence: item.dedupeSuffix } : {}),
		...(item.tc.toolUseId ? { toolUseId: item.tc.toolUseId } : { previewId: key }),
		toolName: item.tc.toolName,
		category: "agent",
		status: item.tc.status,
		inputJson,
		outputJson,
		metadata,
		isStreaming: streamingPrompt,
	};
	const makeBody = (
		source: ToolCappedDetail["source"],
		text: string,
		truncated: boolean,
	): ToolCappedDetail =>
		describeToolBody(
			{
				kind: "capped",
				id: source,
				source,
				text,
				format: source === "output.main" ? "markdown" : "text",
				live: false,
				cap: source === "output.main" ? "agent-result" : "code",
				followTarget: { kind: "end" },
				textTruncated: truncated,
			},
			bodyContext,
		);
	const promptBody =
		prompt === undefined ? undefined : makeBody(promptSource, prompt, promptTruncated);
	// A byte-limited envelope may have no _text at all. Keep a real, addressable
	// output slot until the viewer can recover it; never expose a launch receipt.
	const resultTruncated = hasTruncatedLeaf(outputJson);
	const missingResult = !launchSessionId && projectedFieldMissing(asObject(outputJson), "_text");
	const resultBody =
		resultContent === undefined && !missingResult
			? undefined
			: makeBody("output.main", resultContent ?? "", resultTruncated);
	const isBackground = input.background === true || input.run_in_background === true;
	// Outline references may be resolved by a late report in older histories.
	const delegation = readSubagentDelegation(readLeafText(input.task), resultContent, metadata);
	// While writing, show only identity fields already supplied by the model.
	// A tool-name fallback or a copy of the growing prompt is not a title.
	const agentType =
		nonEmptyTrimmed(input.template) ??
		nonEmptyTrimmed(input.subagent_type) ??
		(streamingPrompt ? "" : item.tc.toolName);
	// Thinking-effort badge. Same precedence as SubagentCard.tsx minus the live
	// narrator query (which the adapter has no access to): the activity summary
	// already carries the child narrator's EFFECTIVE tier, so it wins over the
	// requested tool input. `reasoning_effort` is the canonical persisted key;
	// `reasoningEffort` covers legacy/alternate Agent callers.
	const reasoningEffort =
		nonEmptyTrimmed(activity?.reasoningEffort) ??
		readNonEmptyString(input, "reasoning_effort") ??
		readNonEmptyString(input, "reasoningEffort");
	// Keep the original projected title independent of prompt hydration.
	const updateTarget = readNonEmptyString(projected, "update");
	const taskPreview = readLeafText(projected.task)?.slice(0, 80);
	const description =
		nonEmptyTrimmed(projected.title) ??
		// Calls from before `title` was required named the session here.
		nonEmptyTrimmed(projected.description) ??
		(streamingPrompt
			? ""
			: projectedPrompt
				? projectedPrompt.includes("\n")
					? projectedPrompt.slice(0, 80)
					: projectedPrompt
				: updateTarget
					? `update: ${updateTarget.slice(0, 80)}`
					: taskPreview || item.tc.toolName);
	return {
		agentType,
		description,
		...(sessionId ? { sessionId } : {}),
		...(isAgentUpdate ? { isAgentUpdate: true } : {}),
		...(streamingPrompt ? { streamingPrompt: true } : {}),
		...(reservePromptCap ? { reservePromptCap: true } : {}),
		// Identity passthrough (height-neutral) so the shell can bind the
		// on-demand prompt fetch to this exact tool call.
		...(item.tc.toolUseId
			? { toolUseId: item.tc.toolUseId, toolDetailRef: resolveToolDetailRef(item) }
			: {}),
		model: activity?.model ?? undefined,
		...(isSubagentModelInheritance(activity?.modelInheritance)
			? { modelInheritance: activity.modelInheritance }
			: {}),
		...(reasoningEffort === undefined ? {} : { reasoningEffort }),
		...(prompt === undefined ? {} : { prompt, promptBody }),
		// The prompt block's own fold state (independent of the card's), so the
		// measure layer reserves the body only when the reader opened it. The key is
		// the SAME `tool-<toolUseId>` the standalone card uses, so a prompt the reader
		// opened inside a drilled-in row is still open after an LOD change.
		...(ctx.isPromptOpen?.(key) === true ? { promptOpen: true } : {}),
		...(ctx.isTextExpanded?.(key, "output.main") ? { resultOpen: true } : {}),
		// Still a preview → the shell may fetch the real body while it is open.
		...(promptTruncated ? { promptTruncated: true } : {}),
		isBackground,
		// Free-form task text already owns the prompt viewer. Only put a distinct
		// assignment or an outline reference alongside the model badges.
		...(delegation && (promptField !== "task" || delegation.address || delegation.late)
			? { delegation }
			: {}),
		// Files the child wrote. Absent when it changed nothing, so a card with no
		// file list keeps the payload (and the height) it had before.
		...(activity?.fileChanges ? { fileChanges: activity.fileChanges } : {}),
		// The reader's own expand state for that list, keyed by the SAME
		// `tool-<toolUseId>` the prompt fold uses, so it survives an LOD change.
		...(ctx.isFileChangesOpen?.(key) === true ? { fileChangesExpanded: true } : {}),
		// The helpers this child launched (its one nested level): one row each, bounded.
		...nestedCardFields(activity?.nested),
		recentCallCount: recentCallNames.length,
		recentCallNames,
		recentCallSummaries,
		recentCallCategories,
		// Reserve navigation even when only the receipt exists and the child has run no tools.
		hasRecentCallsButton: !!sessionId,
		isTerminal: !isActive,
		isActive,
		...(launchStatus ? { launchStatus } : {}),
		// Raw terminal status → render-only status glyph (success/fail/cancelled).
		// Height-neutral (a single 12px header slot).
		status: item.tc.status ?? undefined,
		// ── Header timing (height-neutral; feeds the portaled popover) ────────
		// The card's own stamps, plus one entry per recent-call ROW positionally
		// aligned with `recentCallNames`. SubagentCard renders a ToolTimingArea in
		// both places (SubagentCard.tsx:623 / :684); without these the vlist copy
		// had no timing at all.
		timing: cardTiming(item.tc),
		recentCallTimings,
		resultText,
		resultBody,
		resultPreview: resultText?.slice(0, 120),
	};
}

/**
 * The complete `ToolCallData` payload for ONE tool call.
 *
 * Extracted from `adaptToolItemFull` so a folded trace row can build the very
 * same card when the reader drills into it (see `toolTraceItem`'s `expanded`
 * path). Keeping one constructor is what guarantees the drilled-in card measures
 * and paints identically to the standalone card at high LOD — a second, parallel
 * derivation is how the two would silently diverge (different summary resolver,
 * a missing timing field, a stale truncation count).
 */
/**
 * `{ permissionForm }` for a card that is about to host a live InlinePermission form,
 * else `{}`.
 *
 * Carries the shell-predicted region layout and, once the form has painted, its real
 * height. The measure layer reserves `height ?? measure(prediction)` below the detail
 * body. Omitted entirely when the shell has no prediction for this call — a form the
 * shell hosts some other way (AskUserQuestion's banner) keeps the old dynamic-row
 * path, so nothing reserves room for a node that will not mount here.
 */
function permissionFormFields(
	item: AdapterToolItem,
	ctx: AdapterContext,
	hostsForm: boolean,
): { permissionForm?: { prediction: unknown; height?: number } } {
	if (!hostsForm) return {};
	const toolUseId = item.tc.toolUseId;
	const prediction = ctx.resolvePermissionFormPrediction?.(toolUseId, item.tc.id);
	if (prediction == null) return {};
	const height = ctx.resolvePermissionFormHeight?.(toolUseId);
	return {
		permissionForm: {
			prediction,
			...(typeof height === "number" && Number.isFinite(height) && height > 0 ? { height } : {}),
		},
	};
}

/**
 * Whether a folded tool row must be drilled open onto its card so the reader can
 * answer a live permission request.
 *
 * ⚠️ Gated on the LIVE REQUEST LIST (`resolveHasPendingPermission`), never on the
 * tool's own `status === "pending"`. The two are written by different events and
 * travel different paths (the list is React state, the status a rAF-batched live
 * patch), so they disagree for a few frames on both ends. The list is the one that
 * matters: it is what the form is built from, and the client removes an entry the
 * instant the reader answers, so the row starts closing ON the click — a status-based
 * gate would hold it open until the round-trip landed and then close it, a two-step
 * open/close with nothing the reader did in between.
 *
 * A reflection gate that is still deliberating owns the permission area (its notice
 * REPLACES the form — `decidePermissionSlot` applies the same precedence), and a
 * deliberating gate is not something the reader must answer, so it does not force the
 * drill. The reader can still open the row to see the notice or take over.
 */
function isAwaitingPermissionForm(item: AdapterToolItem, ctx: AdapterContext): boolean {
	if (!item.tc.toolUseId) return false;
	if (hasLivePermission(item, ctx) !== true) return false;
	const reflectionStatus = resolveToolReflectionStatus(item, ctx);
	return reflectionStatus == null || reflectionStatus === "awaiting_user";
}

type DisplayToolDetail = ToolDetailData & { deferred?: boolean };
export type ProjectedToolDetail = DisplayToolDetail & {
	projection?: DisplayToolDetail;
	/** Geometry only. The current snapshot remains the sole source of content. */
	committedHeight?: number;
};

/** Some specialized cards have no text viewer at all for an omitted input
 * (e.g. Canvas). Keep the real sections and a separate disclosure, never a
 * fabricated JSON body or executable prefix. */
function displayToolDetail(
	input: ClassifyToolDetailInput,
	incomplete: boolean,
): DisplayToolDetail | null {
	const detail = classifyToolDetail(input);
	// A request reads its protected definition separately. Even a truncated
	// source / receipt is not a second body (or a full-payload disclosure).
	const body = detail?.sections[0]?.body;
	if (body?.kind === "gen-ui" && body.requestId) return detail;
	// The plan has its own viewer and truncation flag. A clipped sibling or
	// tool receipt must not add a second disclosure viewport below the plan.
	if (
		input.toolName === "ExitPlanMode" &&
		detail?.sections.some((part) => part.key === "input.plan")
	)
		return detail;
	// The shell paints only `_text` for command output. Hidden diagnostic
	// metadata may be shortened on WS but complete in HTTP; it must not mint a
	// second disclosure viewport. The tool inspector still exposes the metadata.
	if (
		incomplete &&
		input.category === "bash" &&
		!hasTruncatedLeaf(input.inputJson) &&
		typeof asObject(input.outputJson)._text === "string" &&
		detail?.sections.some((part) => part.key === "output.main")
	)
		return detail;
	if (
		!incomplete ||
		!input.toolUseId ||
		detail?.sections.some(
			({ body }) => body.kind === "capped" && body.format !== "media" && body.textTruncated,
		)
	)
		return detail;
	// A diff already shows the whole change: the cut report beside it is not painted, so it
	// must not reserve an empty viewport under the diff.
	if (detail?.sections.some(({ body }) => body.kind === "capped" && body.format === "diff"))
		return detail;
	return { kind: "sections", sections: detail?.sections ?? [], deferred: true };
}

function detailMetadata(item: AdapterToolItem, metadata: unknown): unknown {
	return isCommunicationTool(item.tc)
		? {
				...asObject(metadata),
				_sendDeliveryTargets: asObject(item.tc)._sendDeliveryTargets,
				targetCount: asObject(metadata).targetCount ?? asObject(item.tc)._sendDeliveryTargetCount,
			}
		: metadata;
}

/**
 * The page projection normally owns geometry; an explicitly loaded plan can
 * replace its placeholder with its own bounded layout. Re-derive the projection
 * only on a substitution, not for every card in a history window.
 * Keeping this on the detail also covers a card drilled into from a trace.
 */
function classifyCardDetail(
	item: AdapterToolItem,
	ctx: AdapterContext,
	incomplete: boolean,
	input: ClassifyToolDetailInput,
): ProjectedToolDetail | null {
	const inputReplaced =
		input.inputJson !== item.tc.inputJson && hasTruncatedLeaf(item.tc.inputJson);
	const outputReplaced =
		input.outputJson !== item.tc.outputJson && hasTruncatedLeaf(item.tc.outputJson);
	const detail = displayToolDetail(input, incomplete);
	if (!inputReplaced && !outputReplaced) return detail;
	const projection = displayToolDetail(
		{
			...input,
			inputJson: applyPendingPlanFallback(item.tc.inputJson, item, ctx),
			outputJson: item.tc.outputJson,
			metadata: detailMetadata(item, resolveToolMetadata(item.tc)),
		},
		true,
	);
	if (!projection) return detail;
	// A Write can hydrate to a pageable document. The document id addresses its
	// ranges, but the already-open viewer still follows the original body id.
	const sections = detail?.sections ?? [];
	if (input.toolName === "Write") {
		const prefix = projection.sections.find(({ key }) => key === "input.content")?.body;
		const content = sections.find(({ key }) => key === "input.content");
		if (
			prefix?.kind === "capped" &&
			prefix.textTruncated &&
			content?.body.kind === "capped" &&
			content.body.textDocument
		) {
			content.body = { ...content.body, id: prefix.id };
		}
	}
	return { kind: "sections", ...detail, sections, projection };
}

function buildToolCardData(
	item: AdapterToolItem,
	ctx: AdapterContext,
	runContext: ToolRunContext,
	hasPendingPermission: boolean,
): unknown {
	item = visibleToolItem(item);
	if (item.tc.payloadCleared) return clearedToolCardData(item, ctx, runContext);
	// category drives measure-tool-call's default-open (→ height). Resolved
	// via the injected authoritative resolver; "generic" when absent.
	const category = ctx.resolveToolCategory?.(item.tc.toolName, item.tc.inputJson) ?? "generic";
	const isStreaming = isStreamingToolItem(item);
	// Truncated payloads are replaced by the full ones once the shell has fetched
	// them (same injection pattern as resolvePendingPlan), so the expanded card can
	// show the real body instead of a preview.
	const inputJson = withFullInput(item, ctx);
	const outputJson = withFullOutput(item, ctx);
	// Metadata lives INSIDE the output envelope, so it is projected with it: a long
	// StructSed `diffBefore`/`diffAfter` arrives as a truncated leaf. Reading it off the
	// fetched output (when there is one) is what lets the landed payload replace the
	// preview diff — reading `item.tc` kept the cut copy forever.
	const metadata = resolveToolMetadata(
		outputJson === item.tc.outputJson ? item.tc : { ...item.tc, outputJson },
	);
	const errorMessage = readNonEmptyString(item.tc, "errorMessage");
	const denyMessage = nonEmptyTrimmed(item.tc.permissionDenyMessage);
	const reflection = resolveToolReflection(item, ctx, hasPendingPermission);
	const truncation = truncatedPayloadFields(inputJson, outputJson);
	return {
		toolName: item.tc.toolName,
		summary: toolSummary(item.tc, ctx),
		status: item.tc.status ?? "success",
		isStreaming,
		// The live permission form's box, reserved on the commit the request lands.
		// Only while a request is live AND no reflection notice owns the area (the
		// notice replaces the form — the same precedence `decidePermissionSlot`
		// applies to the slot itself, so the reserve and the mounted node agree).
		...permissionFormFields(item, ctx, hasPendingPermission && reflection == null),
		// Height-neutral shimmer input. Keyed in measure-cache `extractDataRevision`
		// because an earlier sibling finishing is the ONLY thing that clears this
		// while this call's own status stays `initializing`.
		...(runContext.queuedBehindUpstream ? { queuedBehindUpstream: true } : {}),
		// `+N -N` is height-neutral but painted from the cached payload, so it is
		// keyed in `extractDataRevision` — see CONTRACT.md §4.5 constraint 3.
		...toolDiffStatsFields(item.tc.toolName, isStreaming, metadata),
		inRun: runContext.inRun,
		isLast: runContext.isLast,
		category,
		...(isCommunicationTool(item.tc) ? { sendsMessage: true } : {}),
		// ── Header timing / identity passthrough (all height-neutral) ──────────
		...(item.tc.toolUseId
			? { toolUseId: item.tc.toolUseId, toolDetailRef: resolveToolDetailRef(item) }
			: {}),
		...(errorMessage ? { errorMessage } : {}),
		...toolTimingFields(item.tc, category, metadata),
		// Completeness only: the fetch gate clears after substitution even if
		// the original projection still reserves a full-height scroll box.
		...truncation,
		// Reflection notice (danger / plan / task / question gate). Replaces the
		// permission area, and is MEASURED — the row's height is final on first
		// paint instead of being corrected by a ResizeObserver afterwards.
		reflection,
		// Expanded detail region height model (line counts / body lines / px).
		// null when the tool call has no meaningful detail body.
		detail: classifyCardDetail(item, ctx, !!truncation.truncatedLeafCount, {
			toolCallId: resolveToolDetailRef(item).toolCallId,
			closedGenUiRequests: ctx.closedGenUiRequests,
			...(item.dedupeSuffix ? { occurrence: item.dedupeSuffix } : {}),
			...(item.tc.toolUseId ? { toolUseId: item.tc.toolUseId } : { previewId: toolItemKey(item) }),
			toolName: item.tc.toolName,
			category,
			status: item.tc.status,
			inputJson: applyPendingPlanFallback(inputJson, item, ctx),
			outputJson,
			metadata: detailMetadata(item, metadata),
			isStreaming,
			...(errorMessage ? { errorMessage } : {}),
			// The reviewer's note on the permission decision lives in a TOP-LEVEL
			// column, not in `_metadata`, so the classifier cannot reach it on its own.
			// A denied ExitPlanMode shows this text above the plan; without forwarding
			// it the vlist card dropped the user's typed reason entirely.
			//
			// Forwarded UNCONDITIONALLY, including on a successful call: the column also
			// holds approval feedback, and `status` travels alongside it (above), so the
			// classifier is the single place that decides what counts as a denial.
			...(denyMessage ? { denyMessage } : {}),
			hasPendingPermission,
			// An outline card's fold (its raw input and model result under the change list), keyed
			// by the CARD (`promptOpen`, the subagent prompt fold's channel): the same key whether
			// the card stands alone or is drilled into from a folded row, so it survives an LOD
			// change.
			...(category === "outline" && ctx.isPromptOpen?.(toolItemKey(item)) === true
				? { rawOpen: true }
				: {}),
			// An outline plan's tree, as the reader opened it, keyed by the CARD like the fold above.
			...(category === "plan" && ctx.planTreeView
				? { planView: ctx.planTreeView(toolItemKey(item)) }
				: {}),
			// Only MEASURED chrome strings (the ask replay's answer prefixes) —
			// render-layer chrome is injected through renderLabels instead.
			...(ctx.labels ? { labels: ctx.labels } : {}),
		}),
	};
}

/** Full cards and folded rows show only settled, tool-reported figures. */
function toolDiffStatsFields(
	toolName: string,
	isStreaming: boolean,
	metadata: unknown,
): { diffStats?: { added: number; removed: number; done?: number; commit?: number } } {
	if (isStreaming) return {};
	const meta =
		metadata && typeof metadata === "object" ? (metadata as Record<string, unknown>) : null;
	const stats =
		toolName === "OutlineEdit"
			? outlineEditHeaderStats(meta)
			: resolveFileDiffStats(toolName, meta);
	return stats ? { diffStats: stats } : {};
}

/** Chunk parity: Bash falls back to a 120s deadline (ToolCallCard.tsx:1327). */
const DEFAULT_BASH_TIMEOUT_MS = 120_000;
/** Chunk parity: Await falls back to a 600s deadline (ToolCallCard.tsx:1328). */
const DEFAULT_AWAIT_TIMEOUT_MS = 600_000;

/**
 * Effective header timeout, mirroring ToolCallCard's `effectiveTimeoutMs` (:1831).
 *
 * Only bash / await tools show a `/ timeout` suffix at all. An explicit value
 * always wins (`_timeoutMs` written by the `timeout_updated` WS event, else the
 * tool input). A BACKGROUND bash has no wall-clock deadline, so it deliberately
 * resolves to undefined rather than the default — showing "/ 2m" on a task that
 * will never be killed is the divergence this reproduces correctly.
 */
function effectiveTimeoutMs(tc: AdapterToolItem["tc"], category: string): number | undefined {
	// Watch's timeout belongs to the observation, not an active tool execution.
	if (category === "watch") return undefined;
	if (category !== "bash" && category !== "await") return readFiniteNumber(tc._timeoutMs);
	const explicit =
		readFiniteNumber(tc._timeoutMs) ?? readFiniteNumber(asObject(tc.inputJson).timeout);
	if (explicit != null) return explicit;
	if (category === "bash" && asObject(tc.inputJson).run_in_background === true) return undefined;
	return category === "await" ? DEFAULT_AWAIT_TIMEOUT_MS : DEFAULT_BASH_TIMEOUT_MS;
}

/**
 * The five lifecycle stamps behind the header's timing popover, as epoch ms.
 *
 * Height-neutral by construction: they are only ever read by the popover BODY,
 * which lives in a portal. Extracted separately from `toolTimingFields` so the
 * subagent branch (whose recent-call rows carry the same shape, nested under
 * `timing`) can reuse the exact same normalization.
 */
function toolTimingStamps(source: Record<string, unknown>): Record<string, number> {
	const out: Record<string, number> = {};
	const startedAt = parseEpochMs(source.startedAt);
	const streamStartedAt = parseEpochMs(source.streamStartedAt);
	const streamCompletedAt = parseEpochMs(source.streamCompletedAt);
	const permissionStartedAt = parseEpochMs(source.permissionStartedAt);
	const executionStartedAt = parseEpochMs(source.executionStartedAt);
	const completedAt = parseEpochMs(source.completedAt);
	const createdAt = parseEpochMs(source.createdAt);
	if (startedAt != null) out.startedAt = startedAt;
	if (streamStartedAt != null) out.streamStartedAt = streamStartedAt;
	if (streamCompletedAt != null) out.streamCompletedAt = streamCompletedAt;
	if (permissionStartedAt != null) out.permissionStartedAt = permissionStartedAt;
	if (executionStartedAt != null) out.executionStartedAt = executionStartedAt;
	if (completedAt != null) out.completedAt = completedAt;
	if (createdAt != null) out.createdAt = createdAt;
	return out;
}

/**
 * A subagent card's own timing record: lifecycle stamps plus the resolved final
 * duration (explicit, else derived from the start/complete pair — same fallback
 * the tool header uses).
 */
function toolTimingMetadata(
	metadata: unknown,
): Pick<ToolTimingRecord, "execDurationMs" | "fileChangeTiming"> {
	const meta = asObject(metadata);
	const execDurationMs = readFiniteNumber(meta.execDurationMs);
	const file = asObject(meta.fileChangeTiming);
	const waitMs = readFiniteNumber(file.waitMs);
	const executionMs = readFiniteNumber(file.executionMs);
	const totalMs = readFiniteNumber(file.totalMs);
	return {
		...(execDurationMs != null && execDurationMs >= 0 ? { execDurationMs } : {}),
		...(waitMs != null &&
		waitMs >= 0 &&
		executionMs != null &&
		executionMs >= 0 &&
		totalMs != null &&
		totalMs >= 0
			? { fileChangeTiming: { waitMs, executionMs, totalMs } }
			: {}),
	};
}

function cardTiming(tc: AdapterToolItem["tc"]): ToolTimingRecord {
	const stamps = toolTimingStamps(tc);
	const durationMs = readFiniteNumber(tc.durationMs) ?? deriveDuration(tc);
	return {
		...stamps,
		...(durationMs != null ? { durationMs } : {}),
		...toolTimingMetadata(resolveToolMetadata(tc)),
	};
}

/**
 * Normalize ONE recent-call header from a subagent activity summary.
 *
 * The wire shape (`SubagentToolCallHeader`) nests the stamps under `timing` but
 * keeps `createdAt` at the top level, so flatten both into the same stamp record
 * the card header uses. `durationMs` also lives on `timing`, which is why it is
 * lifted here rather than read off the row object.
 */
function recentCallTiming(call: Record<string, unknown>): Record<string, number> {
	const timing = asObject(call.timing);
	const stamps = toolTimingStamps({ ...timing, createdAt: call.createdAt ?? timing.createdAt });
	const durationMs = readFiniteNumber(timing.durationMs) ?? readFiniteNumber(call.durationMs);
	return durationMs != null ? { ...stamps, durationMs } : stamps;
}

/**
 * Header timing fields (duration / start / timeout / lifecycle stamps). All
 * HEIGHT-NEUTRAL: the duration and timeout are painted inside the card's single
 * fixed header row, and the lifecycle stamps only feed the portaled timing
 * popover. Mirrors the chunked header's resolveToolFinalDurationMs /
 * getBashExecDurationMs / effectiveTimeoutMs.
 */
function toolTimingFields(
	tc: AdapterToolItem["tc"],
	category: string,
	metadata: unknown,
): ToolTimingRecord & { timeoutMs?: number } {
	const durationMs = readFiniteNumber(tc.durationMs) ?? deriveDuration(tc);
	const stamps = toolTimingStamps(tc);
	// `startedAt` keeps its historical precedence (explicit → execution → created)
	// so the live elapsed counter is unaffected by the new stamp passthrough.
	const startedAt = stamps.startedAt ?? stamps.executionStartedAt ?? stamps.createdAt;
	const timeoutMs = effectiveTimeoutMs(tc, category);
	const out: ToolTimingRecord & { timeoutMs?: number } = {
		...stamps,
		...toolTimingMetadata(metadata),
	};
	if (durationMs != null) out.durationMs = durationMs;
	if (startedAt != null) out.startedAt = startedAt;
	if (timeoutMs != null) out.timeoutMs = timeoutMs;
	return out;
}

/** Duration from the start/complete stamps when no explicit `durationMs` exists. */
function deriveDuration(tc: AdapterToolItem["tc"]): number | undefined {
	const start = parseEpochMs(tc.startedAt) ?? parseEpochMs(tc.executionStartedAt);
	const end = parseEpochMs(tc.completedAt);
	return start != null && end != null ? Math.max(0, end - start) : undefined;
}

/** A finite number, else undefined. */
function readFiniteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Epoch ms from a number or an ISO string, else undefined. */
function parseEpochMs(value: unknown): number | undefined {
	if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
	if (typeof value !== "string" || value.length === 0) return undefined;
	const parsed = Date.parse(value);
	return Number.isNaN(parsed) ? undefined : parsed;
}

/** Compact peer facts for the queued detector. */
function toolUpstreamPeer(item: AdapterToolItem, ctx: AdapterContext): ToolUpstreamPeer {
	return {
		status: item.tc.status ?? null,
		isStreaming: isStreamingToolItem(item),
		hasPendingPermission: hasLivePermission(item, ctx),
		reflectionStatus: resolveToolReflectionStatus(item, ctx) ?? null,
		// Name + input let the detector ask whether this peer runs in the SAME parallel
		// group as the call being judged. Without them a concurrent sibling is
		// indistinguishable from an upstream blocker.
		toolName: item.tc.toolName ?? null,
		input: asObject(item.tc.inputJson),
	};
}

/**
 * A peer reconstructed from an enriched `tool_use` block.
 *
 * `enrichToolUseBlocks` copies `status` / `permissionSuggestions` / `inputJson`
 * onto every tool_use block, so a block is enough to answer "does this earlier
 * call still own the slot?" — which is exactly what the activity fold needs for
 * a sibling that was SPLIT OUT as a standalone permission card and is therefore
 * not in the fold's own `earlier` list.
 */
function blockAsToolUpstreamPeer(
	block: AdapterContentBlock,
	ctx: AdapterContext,
): ToolUpstreamPeer {
	const toolUseId = typeof block.id === "string" ? block.id : undefined;
	const input = asObject(block.inputJson ?? block.input);
	const status = typeof block.status === "string" ? block.status : null;
	const suggestions = Array.isArray(block.permissionSuggestions)
		? (block.permissionSuggestions as unknown[])
		: null;
	const reflection = getPermissionReflectionSuggestion({
		suggestions,
		permissionSuggestions: suggestions,
	});
	return {
		status,
		isStreaming:
			input._streamingChars != null ||
			// A live streaming tool_use may not yet carry the `_streamingChars` wrapper.
			status === "streaming",
		// A live request can exist before the row's status re-read; the explicit
		// resolver is authoritative when it knows this id.
		hasPendingPermission:
			(!!toolUseId &&
				!TERMINAL_TOOL_ROW_STATUSES.has(status ?? "") &&
				ctx.resolveHasPendingPermission?.(
					toolUseId,
					typeof block.tcId === "string" ? block.tcId : undefined,
				) === true) ||
			status === "pending",
		reflectionStatus: reflection?.status ?? null,
		toolName:
			(typeof block.name === "string" && block.name) ||
			(typeof block.toolName === "string" && block.toolName) ||
			null,
		input,
	};
}

/**
 * Provider-order upstream peers for `item`.
 *
 * ⚠️ Must not trust the fold's `earlier` list alone. `groupRenderUnits` splits a
 * permission-blocked tool OUT of the activity fold as a standalone full card
 * (`splitToolRunForActivity`), so the next folded row starts with an empty
 * `earlier` array even though that call still owns the execution slot. The
 * second folded row then only sees the first — which is why it looked like only
 * the third call was queued while the second stayed neutral.
 *
 * The message's enriched `tool_use` blocks are the complete order, including
 * those split-out cards. Unit-local `earlier` still covers tools from OTHER
 * messages in the same activity unit.
 */
function collectUpstreamPeers(
	item: AdapterToolItem,
	earlier: readonly AdapterToolItem[],
	ctx: AdapterContext,
): ToolUpstreamPeer[] {
	const peers: ToolUpstreamPeer[] = [];
	const blocks = messageBody(item.msg);
	const covered = new Set<string>();
	for (let i = 0; i < item.blockIndex; i++) {
		const block = blocks[i];
		if (!block || block.type !== "tool_use") continue;
		if (typeof block.id === "string" && block.id) covered.add(block.id);
		peers.push(blockAsToolUpstreamPeer(block, ctx));
	}
	for (const peer of earlier) {
		// Same-message peers are already in `peers` via blockIndex order.
		if (peer.msg && item.msg && peer.msg === item.msg && peer.blockIndex < item.blockIndex) {
			continue;
		}
		const id = peer.tc.toolUseId;
		if (id && covered.has(id)) continue;
		peers.push(toolUpstreamPeer(peer, ctx));
	}
	return peers;
}

/**
 * Whether THIS tool call is queued behind an earlier same-turn call.
 *
 * `earlier` is the provider-order prefix of tool items that sit before this one
 * in the run/activity sequence. Reasoning steps are not peers — they do not
 * occupy the tool execution slot. Message-local earlier `tool_use` blocks are
 * merged in as well (see `collectUpstreamPeers`).
 */
function isQueuedBehindUpstreamTools(
	item: AdapterToolItem,
	earlier: readonly AdapterToolItem[],
	ctx: AdapterContext,
): boolean {
	return isToolQueuedBehindUpstream({
		status: item.tc.status ?? null,
		isStreaming: isStreamingToolItem(item),
		hasPendingPermission: hasLivePermission(item, ctx),
		reflectionStatus: resolveToolReflectionStatus(item, ctx) ?? null,
		// This call's own name/input: the detector needs both sides to decide whether
		// they land in one parallel group.
		toolName: item.tc.toolName ?? null,
		input: asObject(item.tc.inputJson),
		earlierTools: collectUpstreamPeers(item, earlier, ctx),
	});
}

function resolveToolReflectionStatus(
	item: AdapterToolItem,
	ctx: AdapterContext,
): string | undefined {
	const suggestions = item.tc.permissionSuggestions;
	const live = TERMINAL_TOOL_ROW_STATUSES.has(item.tc.status ?? "")
		? undefined
		: ctx.resolvePendingPermissionSuggestions?.(item.tc.toolUseId, item.tc.id);
	if (!Array.isArray(live) && !Array.isArray(suggestions)) return undefined;
	const parsed = getPermissionReflectionSuggestion({
		suggestions: Array.isArray(live) ? live : null,
		permissionSuggestions: Array.isArray(suggestions) ? suggestions : null,
	});
	return parsed?.status;
}

/**
 * Resolve the reflection notice a tool card should show, mirroring the chunked
 * precedence (ToolCallCard.tsx:5419):
 *
 *   1. a reflection that is NOT awaiting_user → the notice
 *   2. otherwise (awaiting_user / none)       → the permission form path
 *
 * The gate's state ships with the message tree (`enrichToolUseBlocks` copies
 * `permissionSuggestions` onto every tool_use block), so this is a pure read —
 * the notice's height is therefore known at LAYOUT time and never corrected
 * after paint.
 */
function resolveToolReflection(
	item: AdapterToolItem,
	ctx: AdapterContext,
	hasPendingPermission: boolean,
): ReflectionNoticeData | null {
	const suggestions = item.tc.permissionSuggestions;
	const live = TERMINAL_TOOL_ROW_STATUSES.has(item.tc.status ?? "")
		? undefined
		: ctx.resolvePendingPermissionSuggestions?.(item.tc.toolUseId, item.tc.id);
	const parsed = getPermissionReflectionSuggestion({
		suggestions: Array.isArray(live) ? live : null,
		permissionSuggestions: Array.isArray(suggestions) ? suggestions : null,
	});
	const reflection = normalizeReflectionAfterToolStatus(
		parsed,
		item.tc.status ?? undefined,
		hasPendingPermission,
	);
	// `awaiting_user` deliberately falls through: the gate handed the decision back
	// to the user, so the approve/deny form is the correct UI.
	if (!reflection || reflection.status === "awaiting_user") return null;
	const titleKey = `${reflectionTitleKeyPrefix(reflection.kind)}Reflection${reflectionTitleKeySuffix(
		reflection.status,
	)}`;
	const data = buildReflectionNoticeData(
		reflection,
		sysLabel(ctx, titleKey),
		readNonEmptyString(item.tc, "permissionDecisionReason") ??
			readNonEmptyString(item.tc, "errorMessage"),
		// Takeover target: the gate's own requestId wins; otherwise the tool-call row
		// id, exactly like the chunked notice's fallback chain.
		readNonEmptyString(item.tc, "tcId") ?? readNonEmptyString(item.tc, "id"),
	);
	// System defaults written by the gate are English chrome that would otherwise
	// sit under the localized title. Classify them: omit status restatements,
	// re-label distinct system facts, pass custom content through.
	if (data.summary) {
		const classified = classifyReflectionReasonSummary(data.summary);
		if (classified?.kind === "omit") {
			delete data.summary;
		} else if (classified?.kind === "label") {
			data.summary = formatSysLabel(ctx, classified.key, classified.params);
			if (classified.nextSteps && !data.nextSteps) {
				data.nextSteps = classified.nextSteps;
			}
		} else if (classified?.kind === "content") {
			if (classified.text) data.summary = classified.text;
			else delete data.summary;
			if (classified.nextSteps && !data.nextSteps) {
				data.nextSteps = classified.nextSteps;
			}
		}
	}
	// The advisory line is a template with a {nextSteps} placeholder.
	if (data.nextSteps) {
		data.nextSteps = sysLabel(ctx, "reflectionNextSteps").replace("{nextSteps}", data.nextSteps);
	}
	return data;
}

/**
 * `truncatedLeafCount` / `truncatedTotalBytes` for a tool call's payloads, or `{}`
 * when nothing is truncated (so the fields stay absent for the common case).
 */
function truncatedPayloadFields(
	inputJson: unknown,
	outputJson: unknown,
): { truncatedLeafCount?: number; truncatedTotalBytes?: number } {
	const leaves = [...collectTruncatedLeaves(inputJson), ...collectTruncatedLeaves(outputJson)];
	if (leaves.length === 0) return {};
	let totalBytes = 0;
	for (const leaf of leaves) totalBytes += leaf.fullLength;
	return { truncatedLeafCount: leaves.length, truncatedTotalBytes: totalBytes };
}

/**
 * Full (un-truncated) tool input once the shell has fetched it.
 *
 * The gate is `hasTruncatedLeaf`, NOT a root-level `isTruncated`: truncation is
 * field-level, so an object payload's root is a plain object and a root probe
 * would report "complete". That silently disabled the whole feature — the shell
 * fetched the full payload and it was never substituted, so "load full content"
 * appeared to do nothing.
 *
 * Values come from the authoritative whole payload. Edit additionally verifies
 * source-coordinate continuity while both the old preview and full field are
 * available, so a paused reader can keep the same source line after the fetch.
 */
const completedEditInputs = new WeakMap<
	object,
	WeakMap<object, { context: string; value: unknown }>
>();

function toolPayloadCleared(source: Record<string, unknown>): boolean {
	return (
		source.payloadCleared === true ||
		isClearedToolOutput(source.outputJson) ||
		isClearedToolOutput(source.output)
	);
}

/** A current block's tombstone wins over an already-hydrated, pre-cleanup relation. */
function isClearedToolItem(item: AdapterToolItem): boolean {
	if (toolPayloadCleared(item.tc)) return true;
	const block = messageBody(item.msg)[item.blockIndex];
	return block?.type === "tool_use" && block.id === item.tc.toolUseId && toolPayloadCleared(block);
}

/** One display boundary for every tool kind; never carry ledger-only data into a spec. */
function visibleToolItem(item: AdapterToolItem, ctx?: AdapterContext): AdapterToolItem {
	const cleared = isClearedToolItem(item);
	// A fetched tombstone is authoritative too. Inspect output before any input
	// hydration or specialized renderer; known row tombstones call neither resolver.
	const cachedCleared =
		!cleared &&
		hasTruncatedLeaf(item.tc.outputJson) &&
		isClearedToolOutput(
			ctx?.resolveFullToolOutput?.(item.tc.toolUseId, resolveToolDetailRef(item)),
		);
	if (!cleared && !cachedCleared) return item;
	return {
		...item,
		isSubagent: false,
		tc: {
			id: item.tc.id,
			messageId: item.tc.messageId,
			executionAttempt: item.tc.executionAttempt,
			toolUseId: item.tc.toolUseId,
			toolName: item.tc.toolName,
			status: item.tc.status,
			...toolTimingStamps(item.tc),
			...(typeof item.tc.durationMs === "number" ? { durationMs: item.tc.durationMs } : {}),
			payloadCleared: true,
			inputJson: null,
			outputJson: null,
		},
	};
}

function clearedToolCardData(
	item: AdapterToolItem,
	ctx: AdapterContext,
	runContext: ToolRunContext,
) {
	return {
		toolName: item.tc.toolName,
		summary: sysLabel(ctx, "toolDetailsCleared"),
		status: item.tc.status ?? "success",
		isStreaming: false,
		inRun: runContext.inRun,
		isLast: runContext.isLast,
		category: "generic",
		payloadCleared: true,
		toolUseId: item.tc.toolUseId,
		toolDetailRef: resolveToolDetailRef(item),
		...cardTiming(item.tc),
		detail: null,
	};
}

function withFullInput(item: AdapterToolItem, ctx: AdapterContext): unknown {
	if (isClearedToolItem(item)) return null;
	if (
		!ctx.resolveFullToolInput ||
		(item.tc.toolName !== "Write" && !hasTruncatedLeaf(item.tc.inputJson))
	)
		return item.tc.inputJson;
	const full = ctx.resolveFullToolInput(
		item.tc.toolUseId,
		resolveToolDetailRef(item),
		item.tc.toolName === "Write" ? item.tc.inputJson : undefined,
	);
	if (full == null) return item.tc.inputJson;
	const original = item.tc.inputJson;
	if (
		item.tc.toolName !== "Edit" ||
		typeof full !== "object" ||
		Array.isArray(full) ||
		isTruncated(full) ||
		!original ||
		typeof original !== "object" ||
		Array.isArray(original) ||
		isTruncated(original)
	)
		return full;
	// Only memoization depends on immutable payload references. Source identities
	// are derived from call/field data below, so reconstructed objects map equally.
	const cacheContext = JSON.stringify([
		item.tc.toolUseId ?? null,
		item.tc.toolUseId ? null : toolItemKey(item),
		item.dedupeSuffix ?? null,
		isStreamingToolItem(item) && !isTerminalStatus(item.tc.status),
	]);
	let cachedInputs = completedEditInputs.get(original);
	const cached = cachedInputs?.get(full);
	if (cached?.context === cacheContext) return cached.value;
	const previous = toolInputFieldView(original);
	const complete = toolInputFieldView(full);
	const context: ClassifyToolDetailInput = {
		...(item.tc.toolUseId ? { toolUseId: item.tc.toolUseId } : { previewId: toolItemKey(item) }),
		...(item.dedupeSuffix ? { occurrence: item.dedupeSuffix } : {}),
		toolName: "Edit",
		category: "file",
		inputJson: item.tc.inputJson,
		status: item.tc.status,
		isStreaming: isStreamingToolItem(item),
	};
	const ranges = { ...asObject(asObject(full)._streamingFieldRanges) };
	for (const field of ["old_string", "new_string"] as const) {
		const before = readLeafText(previous[field]);
		const after = readLeafText(complete[field]);
		if (before === undefined || after === undefined || isTruncated(complete[field])) continue;
		const range = toolInputFieldRange(context, field);
		if (!range) continue;
		// Known heads/offsets must match exactly; unknown windows may only remap
		// when their complete observed tail matches. Neither path searches for a
		// repeated line or changes epoch just because the payload object changed.
		ranges[field] = reconcileSourceText({ text: before, range }, after, {
			epoch: range.epoch,
		}).range;
	}
	const value = { ...asObject(full), _streamingFieldRanges: ranges };
	if (!cachedInputs) {
		cachedInputs = new WeakMap();
		completedEditInputs.set(original, cachedInputs);
	}
	cachedInputs.set(full, { context: cacheContext, value });
	return value;
}

/** Full (un-truncated) tool output once the shell has fetched it. */
function withFullOutput(item: AdapterToolItem, ctx: AdapterContext): unknown {
	if (isClearedToolItem(item)) return null;
	if (!ctx.resolveFullToolOutput || !hasTruncatedLeaf(item.tc.outputJson))
		return item.tc.outputJson;
	return (
		ctx.resolveFullToolOutput(item.tc.toolUseId, resolveToolDetailRef(item)) ?? item.tc.outputJson
	);
}

/**
 * Tool input for detail classification, with a pending permission's plan body
 * substituted when the streamed input has none (see ctx.resolvePendingPlan).
 * Returns the original reference whenever no substitution applies, so the common
 * path allocates nothing.
 */
function applyPendingPlanFallback(
	input: unknown,
	item: AdapterToolItem,
	ctx: AdapterContext,
): unknown {
	if (!ctx.resolvePendingPlan) return input;
	// A payload that IS a truncated leaf (a bare-string input) has no fields to
	// merge into — spreading a wrapper would produce `{_truncated, preview, plan}`.
	// An OBJECT payload with truncated leaves is still a normal object here.
	if (isTruncated(input)) return input;
	// `readLeafText` so a truncated `plan` still counts as present: the streamed
	// prefix is the plan, and overwriting it with the pending copy would swap real
	// content for a fallback.
	//
	// A `plan` holding our model-facing reference is the one exception, which is why
	// this asks `hasUsablePlanBody` rather than merely "is it non-blank": the
	// reference IS present but is NOT a plan body (a model echoed back the sentence
	// it saw in its stripped history), so the pending permission's server-resolved
	// body must win over it rather than yield to it.
	const existing = readLeafText(asObject(input).plan);
	if (existing !== undefined && hasUsablePlanBody(existing)) return input;
	if (TERMINAL_TOOL_ROW_STATUSES.has(item.tc.status ?? "")) return input;
	const pendingPlan = ctx.resolvePendingPlan(item.tc.toolUseId, item.tc.id);
	if (!pendingPlan?.trim()) return input;
	return { ...asObject(input), plan: pendingPlan };
}

/**
 * Selection / menu identity for a folded TOOL row. Streaming output has no
 * committed message, so it stays non-selectable (undefined).
 */
function toolRowIdentity(item: AdapterToolItem): AdapterTraceRowIdentity | undefined {
	const messageId = item.msg?.id;
	if (!messageId || messageId === "__streaming__") return undefined;
	if (!item.tc.toolUseId) return undefined;
	return {
		messageId,
		blockIndex: item.blockIndex,
		blockIndices: [item.blockIndex],
		toolUseId: item.tc.toolUseId,
		toolName: item.tc.toolName,
		toolDetailRef: resolveToolDetailRef(item),
	};
}

/**
 * One folded tool row.
 *
 * `expanded` is the drill-down switch: the reader clicked this row's chevron, so
 * it carries the FULL tool-card payload and the measure layer nests a real card
 * under the title line. A collapsed row builds nothing beyond its title, which is
 * what keeps a several-hundred-row fold cheap.
 *
 * The card is measured standalone (`inRun: false`, like a grouped card's child),
 * so it draws its own border inside the row's indented body box.
 */
function toolTraceItem(
	item: AdapterToolItem,
	ctx: AdapterContext,
	expanded = false,
	queuedBehindUpstream = false,
): AdapterTraceItem {
	item = visibleToolItem(item, ctx);
	const cleared = item.tc.payloadCleared === true;
	const summary = toolSummary(item.tc, ctx);
	const name = toolDisplayName(item.tc.toolName);
	// 一条已经结束、却拿不到入参的调用，不该只留一个工具名——那让「成功」和
	// 「读到了什么」彻底脱钩（issue #743 里的 `Read` / `Grep · Grep`）。只在终态
	// 说这句，流式阶段仍显示工具名，免得每一帧都闪一次提示。
	const unlabelledTerminal =
		(!summary || summary === item.tc.toolName) && isTerminalStatus(item.tc.status);
	const titleDetail = unlabelledTerminal ? sysLabel(ctx, "toolSummaryUnavailable") : summary;
	const compactTitle =
		ctx.compactAuxiliaryContent &&
		(isCommunicationTool(item.tc) || name === "AskUserQuestion" || name === "ExitPlanMode");
	const fallbackTitle = titleDetail ? `${name} · ${titleDetail}` : name;
	const rawTitle =
		cleared || compactTitle || isCanvasToolName(item.tc.toolName)
			? fallbackTitle
			: [ctx.resolveToolTitle?.(item.tc), omittedScriptCalls(item.tc, ctx)]
					.filter(Boolean)
					.join(" · ") || fallbackTitle;
	// Only a real, identifiable tool call can be drilled into: the card's detail
	// classification and its on-demand payload fetch are both keyed by tool use id.
	const canDrillDown = !!item.tc.toolUseId;
	// The gate's own status, read with the same live-wins precedence the card uses.
	const reflectionStatus = cleared ? undefined : resolveToolReflectionStatus(item, ctx);
	const category = cleared
		? "generic"
		: ctx.resolveToolCategory?.(item.tc.toolName, item.tc.inputJson);
	// The figure the row PAINTS, which is not always `timing.durationMs`: for bash
	// that field absorbs permission / reflection / queue waiting, and a 1.2s command
	// that waited 19s on a gate read as a 20s command. Same shared rule the card
	// header uses — the two must not disagree about one call. Height-neutral.
	const timing = cardTiming(item.tc);
	const displayDurationMs = resolveToolDisplayDurationMs({ category, ...timing });
	return {
		title: truncateTitle(rawTitle),
		hasIcon: true,
		iconColor: cleared ? "gray" : ctx.resolveToolColor?.(item.tc.toolName, item.tc.inputJson),
		toolName: item.tc.toolName,
		category,
		key: toolItemKey(item, "row"),
		summary,
		status: item.tc.status ?? null,
		// Height-neutral shimmer input — same contract as `reflectionStatus`.
		...(queuedBehindUpstream ? { queuedBehindUpstream: true } : {}),
		// The fixed-height row paints counts from the cache keyed by `traceRevision`.
		...toolDiffStatsFields(
			item.tc.toolName,
			isStreamingToolItem(item),
			resolveToolMetadata(item.tc),
		),
		// A live reflection gate's status, so a folded row can show the PURPLE
		// "deliberating" shimmer instead of reading its tool's `pending` as something
		// else. Render-only and height-neutral — same lane as `status`.
		//
		// A gate normally keeps its tool out of a fold (`pending` items render as their
		// own card), so this is usually absent; it exists so the row is correct wherever
		// a gated call does end up folded, rather than silently mis-coloured.
		...(reflectionStatus ? { reflectionStatus } : {}),
		// Same stamp record a subagent card's header uses, so the row's timing popover
		// reports the same phase breakdown the full card would. Height-neutral.
		timing,
		...(displayDurationMs != null ? { displayDurationMs } : {}),
		identity: toolRowIdentity(item),
		// Same value the standalone card carries, so the two renderings of this tool
		// are pairable across an LOD change (see AdapterTraceItem.unitId).
		unitId: toolItemKey(item, "row"),
		...(canDrillDown ? { canDrillDown: true } : {}),
		// The drilled-in card is the SAME card the call gets at L3+, including its
		// permission area: a call blocked on a live request folds into the trace like
		// any other and its row is drilled open onto this card (see
		// `isAwaitingPermissionForm`), so the flag below is what makes the card reserve
		// the form and the shell mount it.
		...(expanded && canDrillDown
			? item.isSubagent
				? {
						// A subagent row drills into its SUBAGENT card (badge row +
						// recent calls + prompt fold + result), not the generic tool
						// card — the same payload the L3+ card carries, from the same
						// constructor.
						card: { ...buildSubagentCardData(item, ctx), preferenceKey: toolItemKey(item) },
						cardKind: "subagent-card" as const,
					}
				: {
						card: buildToolCardData(
							item,
							ctx,
							{
								inRun: false,
								isLast: true,
								...(queuedBehindUpstream ? { queuedBehindUpstream: true } : {}),
							},
							hasLivePermission(item, ctx),
						),
					}
			: {}),
	};
}

/** A page brings only the newest calls of a script that made many. */
function omittedScriptCalls(tc: AdapterToolItem["tc"], ctx: AdapterContext): string | undefined {
	return tc._scriptCallsOmitted
		? countLabel(ctx, "scriptCallsOmitted", tc._scriptCallsOmitted)
		: undefined;
}

/** What the line of a group of script calls says and shows. */
function scriptGroupFacts(group: readonly AdapterToolItem[], ctx: AdapterContext) {
	const { toolName } = group[0].tc;
	const failed = group.filter((item) => item.tc.status === "fail").length;
	const active = group.filter(isActiveToolItem).length;
	const onFiles = SCRIPT_FILE_TOOLS.has(toolName);
	const count = countLabel(ctx, onFiles ? "scriptGroupFiles" : "toolCallsCount", group.length);
	const diffStats = group.map(
		(item) => toolDiffStatsFields(toolName, false, resolveToolMetadata(item.tc)).diffStats,
	);
	const starts = group.flatMap((item) => cardTiming(item.tc).executionStartedAt ?? []);
	const ends = group.flatMap((item) => cardTiming(item.tc).completedAt ?? []);
	return {
		toolName,
		summary: failed ? `${count} · ${countLabel(ctx, "roundFoldFailures", failed)}` : count,
		category: ctx.resolveToolCategory?.(toolName, group[0].tc.inputJson) ?? "generic",
		status: active ? "running" : failed ? "fail" : "success",
		...(diffStats.some(Boolean)
			? {
					diffStats: {
						added: diffStats.reduce((sum, stats) => sum + (stats?.added ?? 0), 0),
						removed: diffStats.reduce((sum, stats) => sum + (stats?.removed ?? 0), 0),
					},
				}
			: {}),
		// From the first start to the last end: calls of one group often run side by side.
		...(starts.length ? { startedAt: Math.min(...starts) } : {}),
		...(starts.length && ends.length && !active
			? { durationMs: Math.max(0, Math.max(...ends) - Math.min(...starts)) }
			: {}),
	};
}

const SCRIPT_FILE_TOOLS = new Set(["Read", "Edit", "Write", "StructView", "StructSed"]);

/** A closed group stands where its first call would, so the two pair across levels. */
function scriptGroupUnitId(group: readonly AdapterToolItem[], key: string, open: boolean): string {
	return open ? key : toolItemKey(group[0], "row");
}

/** A run with a script in it at L3+: the script, then the calls it made. */
function adaptScriptRun(items: AdapterToolItem[], ctx: AdapterContext): ElementSpec[] {
	const entries = groupScriptCalls(items, {
		lod: ctx.lod,
		isOpen: (key) => ctx.isExpanded?.(key) === true,
		isPinned: (item) => hasLivePermission(item, ctx),
	});
	return entries.map((entry, index) => {
		const run = { inRun: entries.length > 1, isLast: index === entries.length - 1 };
		if ("group" in entry) {
			const { group, key, open } = entry;
			return {
				kind: "tool-call",
				key,
				unitId: scriptGroupUnitId(group, key, open),
				data: {
					...scriptGroupFacts(group, ctx),
					...run,
					indent: 1,
					stoodFor: group.length,
					detail: null,
				},
				opts: { ...run, isRecent: true, opened: open, forceExpanded: open, collapsesByLod: false },
			};
		}
		const { item, depth } = entry;
		const spec = adaptToolItemFull(item, ctx, {
			...run,
			// A row of a script's call exists only once the call starts.
			queuedBehindUpstream:
				!item.inScript &&
				isQueuedBehindUpstreamTools(
					item,
					items.slice(0, items.indexOf(item)).filter((other) => !other.inScript),
					ctx,
				),
		});
		if (depth && spec.kind === "tool-call") (spec.data as { indent?: number }).indent = depth;
		return spec;
	});
}

/**
 * Adapt a tool-run to element specs, LOD-aware (mirrors ToolRunLodGate):
 *   - L≥3: every item renders as a full card (per-card LOD handled by measure).
 *   - L≤2: completed batches fold into `tool-run-count`; active stay standalone.
 * (The cross-segment reasoning+tool→activity fold is applied earlier by the
 * caller's groupRenderUnits, producing an "activity" unit — see adaptActivityUnit.)
 *
 * ⚠️ The `tool-run-count` line is only ever reached by a run that did NOT go
 * through `groupRenderUnits` (which folds L1/L2 activity into NAMED trace rows).
 * A count line has no rows, so it must never become the ONLY place a call is
 * addressable — see CONTRACT.md's "every call addressable at every LOD".
 *
 * The pinned latest tasks.json call counts as "active" for the grouping: it keeps
 * its full expanded card at its original position at every LOD.
 */
function adaptToolRun(items: AdapterToolItem[], ctx: AdapterContext): ElementSpec[] {
	if (ctx.lod >= 3) {
		const compact = ctx.compactAuxiliaryContent;
		if (items.some((item) => item.inScript)) return adaptScriptRun(items, ctx);
		return items.map((item, index) => {
			// A bubble breaks the surrounding tool frame as well as the low-LOD fold.
			const previous = items[index - 1];
			const next = items[index + 1];
			const previousIsTool =
				!!previous &&
				!shouldShowCommunicationBubble(previous.tc, compactsCommunication(compact, ctx.lod));
			const nextIsTool =
				!!next && !shouldShowCommunicationBubble(next.tc, compactsCommunication(compact, ctx.lod));
			return adaptToolItemFull(item, ctx, {
				inRun: previousIsTool || nextIsTool,
				isLast: !nextIsTool,
				queuedBehindUpstream: isQueuedBehindUpstreamTools(item, items.slice(0, index), ctx),
			});
		});
	}
	// Resolved once per run: the resolver is a shell closure over the latest id,
	// and the grouping below only ever compares against it.
	const groups = groupToolItemsForLod(items, ctx.resolveLatestSpecTasksToolUseId?.(), ctx);
	const specs: ElementSpec[] = [];
	for (const group of groups) {
		if (group.kind === "active") {
			specs.push(
				adaptToolItemFull(group.item, ctx, {
					inRun: false,
					isLast: true,
					queuedBehindUpstream: isQueuedBehindUpstreamTools(
						group.item,
						items.slice(0, group.index),
						ctx,
					),
				}),
			);
			continue;
		}
		const first = group.items[0];
		if (!first) continue;
		const traceKey = toolItemKey(first);
		specs.push({
			kind: "tool-run-count",
			key: `toolrun-count-${traceKey}`,
			data: {
				count: group.items.length,
				headerLabel: sysLabel(ctx, "toolCalls"),
				headerCount: countLabel(ctx, "toolCallsCount", group.items.length),
			},
		});
	}
	return specs;
}

/**
 * ⚠️ Selection / menu identity for a folded REASONING row, mapped to its
 * reasoning RUN's start index.
 *
 * The activity fold pushes reasoning blocks ONE BY ONE, but the selection index
 * merges adjacent reasoning blocks with `groupReasoningRuns` and registers an
 * entry only for the run's START index (absorbed indices are skipped entirely).
 * Identifying a row by its own blockIndex would therefore mint a blockId that
 * matches no entry, and every selection action on that row would silently do
 * nothing. So resolve the owning run and use its start.
 *
 * Streaming output has no committed message → non-selectable (undefined).
 */
function reasoningRowIdentity(
	item: Extract<AdapterActivityInput, { kind: "reasoning" }>,
): AdapterTraceRowIdentity | undefined {
	const messageId = item.msg?.id;
	if (!messageId || messageId === "__streaming__") return undefined;
	const blockIndex = item.blockIndex ?? 0;
	const blocks = messageBody(item.msg);
	if (blocks.length > 0) {
		// AdapterContentBlock allows null on text/thinking, so it is not structurally
		// assignable to ContentBlockLike; grouping only reads `type`, which matches.
		const { runs } = groupReasoningRuns(blocks as unknown as readonly ContentBlockLike[]);
		for (const run of runs) {
			if (run.indices.includes(blockIndex)) {
				return {
					messageId,
					blockIndex: run.startIndex,
					blockIndices: run.indices,
				};
			}
		}
	}
	return { messageId, blockIndex, blockIndices: [blockIndex] };
}

/**
 * Hand-off-stable key base for one folded reasoning block.
 *
 * Prefers the run ordinal the grouper assigned (`stableKeyBase`), which is the
 * same live and persisted. Falls back to the message-derived form for inputs built
 * outside the grouper (the chunked path's cross-chunk continuation overrides).
 */
function reasoningRowKeyBase(item: Extract<AdapterActivityInput, { kind: "reasoning" }>): string {
	if (item.stableKeyBase) return `r-${item.stableKeyBase}-${item.stableKeyOffset ?? 0}`;
	return `r-${item.msg?.id ?? "msg"}-${item.blockIndex ?? 0}`;
}

/**
 * The LOD-INDEPENDENT identity of one reasoning STEP, shared by the two renderings
 * that step has: a row of the `activity-trace` at L1/L2 and a row of the
 * `reasoning-steps` trace at L3+.
 *
 * ## Why it cannot reuse the row key
 *
 * A folded row keys on `stableKeyBase` — the run's ordinal WITHIN ITS ACTIVITY UNIT
 * (`run0`), which is what keeps a row stable across the streaming hand-off. L3+ has no
 * activity unit at all, so that ordinal is not merely different there, it is
 * uncomputable. The only facts both sides hold independently are the owning message,
 * the run's FIRST block index, and the step's ordinal inside the run — so the identity
 * is built from exactly those.
 *
 * ## Why callers must gate on a single-block run
 *
 * The two levels group reasoning differently: the activity fold pushes blocks ONE BY
 * ONE and parses each on its own, while `adaptContentBlocks` joins a run's adjacent
 * blocks and parses the concatenation. For a multi-block run the step boundaries
 * therefore need not line up, and `s2` on one side can be a different step than `s2` on
 * the other. Pairing those would morph one step into an unrelated one — worse than not
 * morphing, because it looks deliberate. Both call sites emit this only for a run of
 * exactly one block, where the two parses see the same text and agree by construction.
 */
export function reasoningStepUnitId(
	messageId: string,
	runStartBlockIndex: number,
	stepIndex: number,
): string {
	return `reason-${messageId}-b${runStartBlockIndex}-s${stepIndex}`;
}

/**
 * True for a reasoning row belonging to a live-streaming message — either the
 * synthetic `__streaming__` row or a checkpointed real message currently
 * projecting a newer live revision (`liveContentProjection`).
 *
 * This is the PARSER question, not the "is it still being written" question. The
 * whole live message is re-adapted on every delta, so any reasoning inside it must go
 * through the incremental parser — including a run that has already finished, since
 * re-parsing its accumulated body every frame is the O(len²)-per-turn shape
 * `reasoning-segments-cache.ts` exists to remove. The same applies to a checkpoint
 * projection: the real message ID is re-adapted every frame while the projection
 * is active. For the visual live state see `isLiveReasoningItem`.
 */
function isStreamingReasoningItem(
	item: Extract<AdapterActivityInput, { kind: "reasoning" }>,
): boolean {
	return item.msg?.id === STREAMING_MESSAGE_ID || item.msg?.liveContentProjection === true;
}

/**
 * True when this reasoning row is the one STILL BEING WRITTEN.
 *
 * Only the live message's last content block can be (see streaming-live-blocks.ts).
 * A reasoning block followed by answer text or a tool call is finished, so it must
 * stop shimmering and stop carrying a scrolling live tail the moment that next block
 * appears — not when the turn eventually persists, which for a tool-calling turn is
 * many seconds and several executions later.
 */
function isLiveReasoningItem(item: Extract<AdapterActivityInput, { kind: "reasoning" }>): boolean {
	return isLiveStreamingBlock(isStreamingReasoningItem(item), item.msg, item.blockIndex ?? 0);
}

type ActivityToolItem = Extract<AdapterActivityInput, { kind: "tool" }> &
	Pick<AdapterToolItem, "tc">;

interface AdapterScriptGroup {
	kind: "script-group";
	group: readonly AdapterToolItem[];
	key: string;
	open: boolean;
}

function asToolItem(item: ActivityToolItem): AdapterToolItem {
	return { ...item, blockIndex: item.blockIndex ?? 0, isSubagent: item.isSubagent === true };
}

function activityScriptItem(source: AdapterActivityInput) {
	if (source.kind !== "tool" || !source.tc) return { source, tc: { toolName: "" } };
	return {
		source,
		inScript: source.inScript,
		isSubagent: source.isSubagent,
		tc: source.tc as AdapterToolItem["tc"],
	};
}

function adaptActivityItems(
	items: AdapterActivityInput[],
	ctx: AdapterContext,
	traceKey: string,
): {
	traceItems: AdapterTraceItem[];
	textBodyPreferences: Record<string, TextBodyPreference>;
	reasoningCount: number;
	toolCount: number;
	/** Folded assistant-text rows (L1 round fold only). */
	textCount: number;
	/** Indices (into `traceItems`) of the rows drilled open for a live permission form. */
	pinnedRowIndices: number[];
	/**
	 * Indices (into `traceItems`) of the rows that ended up expanded — DERIVED from
	 * the per-key decisions taken while emitting, never resolved separately.
	 */
	expandedIndices: number[];
} {
	let reasoningCount = 0;
	let toolCount = 0;
	let textCount = 0;
	const traceItems: AdapterTraceItem[] = [];
	const textBodyPreferences: Record<string, TextBodyPreference> = {};
	// ⚠️ Expansion is decided per ROW KEY, and the index is recorded as the row is
	// emitted. Both halves of that matter:
	//
	//  - The index numbering must be over the EMITTED ROW list, not the input
	//    `items`: one reasoning block expands into several rows, so the two drift
	//    apart as soon as a multi-step run precedes a tool. The measure layer
	//    resolves a visible row to `startIndex + vi` over this same array, so
	//    `traceItems.length` (read BEFORE the push) is the only numbering both
	//    sides agree on.
	//  - The reader's INTENT must not be stored as that index. A live reasoning run
	//    emits one row per step, so the next `**title**` shifts every following row
	//    down by one and a stored index starts addressing a different tool. See
	//    `AdapterContext.isRowExpanded`.
	const expandedIndices: number[] = [];
	// Tool items seen so far in THIS activity sequence, for the queued detector.
	// Reasoning steps are skipped — they do not occupy the tool execution slot.
	const earlierToolItems: AdapterToolItem[] = [];
	// Blocks of ONE reasoning run that were already consumed by the run that started
	// at an earlier item. The fold receives a run block-by-block (the grouper pushes
	// them individually, sharing `stableKeyBase`), but the steps must come from the
	// run's WHOLE text so they match the L3+ parse of the same run — see
	// `canonicalReasoningRunText`. The first block of a run therefore emits every row
	// for it, and its followers are skipped rather than re-parsed.
	const consumedReasoningBlocks = new Set<number>();
	const pinnedRowIndices: number[] = [];
	const inputs: { item: AdapterActivityInput | AdapterScriptGroup; indent: number }[] = [];
	for (const entry of groupScriptCalls(items.map(activityScriptItem), {
		lod: ctx.lod,
		isOpen: (key) => ctx.isRowExpanded?.(traceKey, key) === true,
		isPinned: ({ source }) =>
			source.kind !== "tool" ||
			!source.tc ||
			hasLivePermission(asToolItem(source as ActivityToolItem), ctx),
	}))
		inputs.push(
			"group" in entry
				? {
						item: {
							kind: "script-group",
							group: entry.group.map(({ source }) => asToolItem(source as ActivityToolItem)),
							key: entry.key,
							open: entry.open,
						},
						indent: 1,
					}
				: { item: entry.item.source, indent: entry.depth },
		);
	for (const [itemIndex, { item, indent }] of inputs.entries()) {
		if (item.kind === "script-group") {
			const { group, key, open } = item;
			toolCount += open ? 0 : group.length;
			const { toolName, durationMs, startedAt, ...facts } = scriptGroupFacts(group, ctx);
			traceItems.push({
				...facts,
				toolName,
				title: `${toolDisplayName(toolName)} · ${facts.summary}`,
				hasIcon: true,
				iconColor: ctx.resolveToolColor?.(toolName, group[0].tc.inputJson),
				key,
				unitId: scriptGroupUnitId(group, key, open),
				indent,
				canDrillDown: true,
				groupOpen: open,
				timing: {
					...(startedAt != null ? { startedAt } : {}),
					...(durationMs != null ? { durationMs } : {}),
				},
			});
			continue;
		}
		if (item.kind === "text") {
			// Text the narrator wrote between tool calls of a finished round. It reads like
			// a reasoning step: its first line as the title, the whole text as a markdown
			// body the reader can open. Finished rounds hold no live content, so the
			// message id is final and safe to key on.
			textCount++;
			const rowKey = `text-${item.msg.id ?? "msg"}-b${item.blockIndex}`;
			const block = messageBody(item.msg)[item.blockIndex] as AdapterContentBlock | undefined;
			const bodyLifecycleId = contentBlockLifecycleId(block);
			// The standalone row's body, not the raw string: citations projected into
			// Markdown links exactly as `markdownData` does for the L2+ text row.
			const bodyText = block ? markdownData(block) || item.text : item.text;
			if (bodyLifecycleId) {
				textBodyPreferences[rowKey] = {
					specKey: textExpansionStateKey(traceKey, bodyLifecycleId),
				};
			}
			const expanded = ctx.isRowExpanded?.(traceKey, rowKey) ?? false;
			if (expanded) expandedIndices.push(traceItems.length);
			traceItems.push({
				title: assistantTextRowTitle(item.text),
				hasIcon: true,
				iconColor: "blue",
				key: rowKey,
				unitId: rowKey,
				bodyText,
				textSource: {
					...(item.msg.id ? { messageId: item.msg.id } : {}),
					fileReferenceContext: normalizeFileReferenceContext(block?.fileReferenceContext),
				},
			});
			continue;
		}
		if (item.kind === "auxiliary") {
			const rowKey = auxiliaryContentKey(item.msg, item.blockIndex);
			const data = buildAuxiliaryContentData(item, { labels: ctx.labels });
			const expanded =
				(ctx.isRowExpanded?.(traceKey, rowKey) ?? false) ||
				ctx.isExpanded?.(rowKey) === true ||
				(ctx.isLodUserOverride?.(rowKey) ?? false);
			if (expanded) expandedIndices.push(traceItems.length);
			traceItems.push({
				title: truncateTitle(data.summary ? `${data.toolName} · ${data.summary}` : data.toolName),
				contentRole: "auxiliary",
				sourceStatus: data.sourceStatus,
				hasIcon: true,
				iconColor: data.category === "bash" ? "teal" : "gray",
				toolName: data.toolName,
				category: data.category,
				summary: data.summary,
				key: rowKey,
				unitId: rowKey,
				status: data.sourceStatus ? data.status : null,
				canDrillDown: true,
				cardKind: "auxiliary-content",
				identity: item.msg.id
					? {
							messageId: item.msg.id,
							blockIndex: item.blockIndex,
							blockIndices: item.sourceIndices,
							auxiliary: true,
							source: data.source,
							modelFacing: data.modelFacing,
							inspectContent: data.inspectContent,
							target: data.target,
						}
					: undefined,
				...(expanded
					? {
							card: buildAuxiliaryContentData(item, {
								labels: ctx.labels,
								includeDetail: true,
								id: rowKey,
							}),
						}
					: {}),
			});
			continue;
		}
		if (item.kind === "reasoning") {
			if (consumedReasoningBlocks.has(itemIndex)) continue;
			// Collect this run's remaining blocks: the grouper gives every block of one
			// run the same `stableKeyBase` with sequential offsets, so a run is a maximal
			// stretch of adjacent reasoning items sharing that base. Absent bases (older
			// callers) degrade to a single-block run, which is the previous behaviour.
			const runItems: Extract<AdapterActivityInput, { kind: "reasoning" }>[] = [item];
			if (item.stableKeyBase) {
				for (let next = itemIndex + 1; next < inputs.length; next++) {
					const candidate = inputs[next].item;
					if (candidate?.kind !== "reasoning") break;
					if (candidate.stableKeyBase !== item.stableKeyBase) break;
					consumedReasoningBlocks.add(next);
					runItems.push(candidate);
				}
			}
			// Folded and standalone rows parse the same original even when the
			// translated run has a completely different number of headings.
			const runBlocks = runItems
				.map((entry) => entry.block)
				.filter((b): b is AdapterContentBlock => !!b);
			const text = canonicalReasoningRunText(runBlocks);
			// A restored slice already contains the joined parse. Refeeding its
			// continuation blocks here would parse them again under a different run key.
			const translatedRunText = item.restoredSteps
				? item.restoredSteps.translatedRunText
				: canonicalReasoningRunTranslation(runBlocks);
			// The LIVE row is re-adapted on every stream delta (that is the cost of
			// folding live content into the trace — see render-units.ts), and the plain
			// parser is O(len), so a long reasoning stream would be O(len²) over the
			// turn. Measured: 0.365ms/frame at 2k chars rising to 3.573ms at 200k, with
			// the parse alone ~50% of the frame. The incremental parser returns the
			// identical result while paying only for newly settled paragraphs.
			//
			// Committed rows keep the plain parser: they are parsed once and then served
			// from the measurement cache, so memoising them would only add bookkeeping —
			// and they are the rows that carry an EXPANDABLE body (below), which needs
			// the real text.
			//
			// The live row keeps `…Titles` (bodies truncated to their first line) and
			// therefore stays non-expandable: emitting whole bodies per delta would
			// rebuild a string the size of the entire reply every frame, which profiling
			// put at 97.8% of the frame on a single-title body. It costs the reader
			// nothing, because a live run already shows its newest characters through
			// `liveTail`, and the row keeps its key across the hand-off — so the instant
			// the turn persists the SAME row gains its chevron.
			const isLiveParse = isStreamingReasoningItem(item);
			const parsed: ReasoningSegment[] =
				item.restoredSteps?.rows ??
				(!usesStructuredReasoning(item.msg?.model)
					? [
							{
								title: null,
								body: isLiveParse ? text.slice(0, TITLE_MAX_CHARS) : text,
								isEmpty: text.length === 0,
							},
						]
					: isLiveParse
						? parseStreamingReasoningTitles(`${traceKey}|${reasoningRowKeyBase(item)}`, text)
						: (ctx.resolveReasoningSegments ?? parseReasoningSegments)(text));
			const rows =
				parsed.length > 0
					? parsed
					: [{ title: null, body: text, isEmpty: text.trim().length === 0 }];
			reasoningCount += rows.length;
			const identity = reasoningRowIdentity(item);
			const keyBase = item.restoredSteps ? "r-restored" : reasoningRowKeyBase(item);
			const restored = item.restoredSteps;
			const bodyLifecycleId = contentBlockLifecycleId(item.block);
			const structuredBody = restored != null || hasStructuredReasoning(parsed);
			const alias = structuredBody
				? reasoningBodyAlias(
						ctx,
						item.msg?.id,
						item.blockIndex ?? 0,
						restored?.lastBlockIndex ?? runItems[runItems.length - 1].blockIndex ?? 0,
						restored?.stepCount ?? rows.length,
						restored?.startsWithProse ?? rows[0]?.title == null,
						bodyLifecycleId,
					)
				: undefined;
			// Visual live state is per BLOCK, not per message: a reasoning run that the
			// answer text or a tool call already followed is finished, and must settle
			// immediately rather than shimmer until the turn persists.
			const streaming = isLiveReasoningItem(item);
			// The LAST row of the live run is the one still being written, so it shows a
			// scrolling tail instead of its settled title (which a never-closing step
			// would freeze on).
			//
			// Derived from the RAW accumulated `text`, never from `rows[last].body`: the
			// rows come from `parseStreamingReasoningTitles`, which truncates every body
			// to its first line, so a row body is itself a settled prefix — the exact
			// thing the tail exists to look past. The end of `text` is the end of the
			// last step, i.e. the newest characters.
			const liveTail = streaming ? resolveReasoningLiveTail(text) : null;
			for (const [localIndex, row] of rows.entries()) {
				const index = localIndex + (item.restoredSteps?.offset ?? 0);
				const isLast = localIndex === rows.length - 1;
				// Expansion belongs to the frame, not the joined run. After a
				// repair the right fragment is itself a new run starting at 0.
				// Only cross-LOD identities below use the canonical step index.
				const rowKey = `${keyBase}-step-${localIndex}`;
				if (bodyLifecycleId) {
					textBodyPreferences[rowKey] = alias?.(index) ?? {
						specKey: textExpansionStateKey(traceKey, bodyLifecycleId),
						bodyKey: structuredBody ? `seg${index}` : undefined,
					};
				}
				// A step with real content gets an expandable markdown body, so the reader
				// can open ONE step of a folded run instead of choosing between a bare
				// title list and the whole reply. Live rows carry no body (see above), and
				// an empty/placeholder step has nothing to reveal.
				const bodyText = isLiveParse ? null : reasoningStepBody(row);
				const expanded = bodyText != null && (ctx.isRowExpanded?.(traceKey, rowKey) ?? false);
				// Recorded against the EMITTED row list, read before the push — the same
				// numbering the measure layer resolves a visible row back to. See the note
				// above the loop on why the reader's intent is keyed, not indexed.
				if (expanded) expandedIndices.push(traceItems.length);
				traceItems.push({
					title: reasoningStepTitle(row),
					fixedReasoningFrame: true,
					hasIcon: true,
					iconColor: "grape",
					key: rowKey,
					shimmer: streaming && isLast,
					identity,
					// Cross-level identity, so this folded step can morph into the
					// `reasoning-steps` row it becomes at L3+. See reasoningStepUnitId.
					//
					// No longer gated to a single-block run: the rows above are parsed from
					// `canonicalReasoningRunText(runItems)`, the same string L3+ parses for
					// this run, so `index` counts the same steps on both sides by construction.
					// Before that, a multi-block run's steps could not be paired at all —
					// which is why an interleaved run showed no animation.
					//
					// Still absent for a STREAMING message: its id changes at the hand-off, so
					// an id-derived identity would address a different row afterwards. Falls
					// back to the run-ordinal form, unique per row (painted as `data-nf-unit`)
					// but with no counterpart to pair.
					unitId: identity
						? reasoningStepUnitId(identity.messageId, identity.blockIndex, index)
						: `reason-${keyBase}-${index}`,
					...(bodyText != null ? { bodyText } : {}),
					...(isLast && translatedRunText ? { translatedRunText } : {}),
					...(liveTail && isLast ? { liveTail } : {}),
				});
			}
			continue;
		}
		toolCount++;
		if (!item.tc || typeof item.tc !== "object") {
			traceItems.push({
				title: sysLabel(ctx, "toolGeneric"),
				hasIcon: true,
				iconColor: "gray",
				key: `tool-${toolCount}`,
			});
			continue;
		}
		const toolItem = {
			...item,
			msg: item.msg,
			blockIndex: item.blockIndex ?? 0,
			// Carried in from the render-unit fold: a subagent row must drill into a
			// subagent CARD, and hard-coding `false` here is what made every folded
			// Agent call expand into the generic tool card at L1/L2.
			isSubagent:
				item.isSubagent === true && (!ctx.compactAuxiliaryContent || !isCommunicationTool(item.tc)),
			tc: item.tc,
		};
		// The row's FINAL key, resolved BEFORE the expansion lookup.
		//
		// A retry's repeated tool-use id gets a suffix so its row cannot overlap the
		// earlier one (see AdapterActivityInput.dedupeSuffix) — and that suffixed key is
		// what the renderer paints and what the shell therefore records on a click. So
		// the lookup has to use the same string; asking with the un-suffixed key would
		// never match the reader's own second attempt.
		const rowKey = toolItemKey(toolItem, "row");
		// A call blocked on a live permission request is drilled open by the system:
		// its card is the only host the approve/deny form has, and keeping the call a
		// row of THIS trace (rather than splitting it out as a standalone card, which
		// is what it used to be) is what removes the row → card → row component swaps.
		// Subagent rows are excluded: a subagent call never folds (isKeptToolItem).
		const pinnedOpen = !toolItem.isSubagent && isAwaitingPermissionForm(toolItem, ctx);
		const expanded = pinnedOpen || (ctx.isRowExpanded?.(traceKey, rowKey) ?? false);
		if (expanded) expandedIndices.push(traceItems.length);
		// A row of a script's call exists only once the call starts.
		const queuedBehindUpstream =
			!item.inScript && isQueuedBehindUpstreamTools(toolItem, earlierToolItems, ctx);
		if (!item.inScript) earlierToolItems.push(toolItem);
		const toolRow = toolTraceItem(toolItem, ctx, expanded, queuedBehindUpstream);
		if (indent) toolRow.indent = indent;
		if (pinnedOpen) {
			toolRow.pinnedOpen = true;
			// Recorded by ITEM position, so the caller can tell whether it falls inside
			// the trace's visible window (see `adaptActivityUnit`).
			pinnedRowIndices.push(traceItems.length);
		}
		traceItems.push(toolRow);
	}
	return {
		traceItems,
		textBodyPreferences,
		reasoningCount,
		toolCount,
		textCount,
		expandedIndices,
		pinnedRowIndices,
	};
}

/** First readable line of a folded text row, without its markdown markers. */
function assistantTextRowTitle(text: string): string {
	const firstLine = text.split("\n").find((line) => line.trim().length > 0) ?? "";
	const plain = firstLine
		.trim()
		.replace(/^(#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/, "")
		.replace(/(\*\*|__|`)/g, "")
		.trim();
	return truncateTitle(plain);
}

/**
 * Header count of a finished round's fold: only the kinds the round actually has,
 * then how long the round took. Failures are returned apart, so the renderer can
 * paint them red.
 */
function roundFoldHeader(
	ctx: AdapterContext,
	counts: { reasoning: number; tools: number; text: number; failures: number },
	roundFold: AdapterRoundFold,
): { count: string; failure?: string } {
	const parts: string[] = [];
	const part = (key: string, n: number) => {
		if (n > 0) parts.push(formatSysLabel(ctx, key, { count: String(n) }));
	};
	part("roundFoldReasoning", counts.reasoning);
	part("roundFoldTools", counts.tools);
	part("roundFoldText", counts.text);
	if (roundFold.durationMs != null) parts.push(formatProgressDuration(roundFold.durationMs / 1000));
	return {
		count: parts.join(" · "),
		...(counts.failures > 0
			? { failure: formatSysLabel(ctx, "roundFoldFailures", { count: String(counts.failures) }) }
			: {}),
	};
}

/**
 * Whether an activity unit belongs to the CURRENT stretch of work, and so keeps
 * its rows visible even at L1.
 *
 * Two ways to qualify. A unit holding live output is current by definition. Any
 * other unit is judged by the L4 recency window (`recentMessageIds`, the last two
 * assistant run segments), which only moves when the user sends a new message — so
 * a run that finishes does NOT re-fold under the reader, and the "completed →
 * collapsed" self-inflicted jump never happens.
 *
 * Absent `recentMessageIds` (a caller that injected no resolver) counts as recent:
 * the conservative direction is showing rows, never hiding them mid-stream.
 */
function isRecentActivityUnit(items: AdapterActivityInput[], ctx: AdapterContext): boolean {
	if (!ctx.recentMessageIds) return true;
	for (const item of items) {
		const id = item.msg?.id;
		if (!id) continue;
		if (id === "__streaming__") return true;
		if (ctx.recentMessageIds.has(id)) return true;
	}
	return false;
}

export const ADAPTER_ACTIVITY_MAX_VISIBLE = ACTIVITY_VISIBLE_SUFFIX;

function foldsActivityByDefault(
	items: AdapterActivityInput[],
	ctx: AdapterContext,
	roundFold?: AdapterRoundFold,
): boolean {
	return ctx.lod === 1 && (roundFold !== undefined || !isRecentActivityUnit(items, ctx));
}

export function restoredReasoningSteps(blocks: readonly AdapterContentBlock[]) {
	// Use the joined parser, including placeholders and title-only steps.
	// A block starting with continuation prose may own no step at all.
	const ends: number[] = [];
	let offset = 0;
	for (const block of blocks) {
		const length = (block.thinking ?? block.text ?? "").length;
		if (length) offset += (offset ? 2 : 0) + length;
		ends.push(offset);
	}
	const owners: number[] = [];
	let owner = 0;
	const steps = parseReasoningSegments(canonicalReasoningRunText(blocks), undefined, (start) => {
		while (owner < ends.length - 1 && start >= ends[owner]) owner++;
		owners.push(owner);
	});
	return {
		steps,
		owners,
		get translatedRunText() {
			return canonicalReasoningRunTranslation(blocks);
		},
	};
}

/** Select the cold-open fold before isolating restored neighbours. Look at
 * at most the visible suffix, without adapting hidden tools, their payloads
 * or permission forms twice. Transient overrides apply only at render time. */
export function restoredActivityFold(
	items: AdapterActivityInput[],
	ctx: AdapterContext,
	roundFold?: AdapterRoundFold,
): { end: number; visibleSuffix?: number } | undefined {
	if (foldsActivityByDefault(items, ctx, roundFold)) return { end: items.length };
	let remaining = ADAPTER_ACTIVITY_MAX_VISIBLE;
	let end = items.length;
	while (end > 0) {
		if (!remaining) return { end, visibleSuffix: 0 };
		const item = items[end - 1];
		if (item.kind !== "reasoning") {
			remaining--;
			end--;
			continue;
		}
		// A run's first block emits all its steps. Keep a crossing run in
		// the control, with exactly the remaining visible slots.
		const start = end - 1 - (item.stableKeyOffset ?? 0);
		let rows = 1;
		if (usesStructuredReasoning(item.msg?.model)) {
			const first = items[start];
			const range = ctx.reasoningStepRange;
			const left = first.msg?.id && range?.(first.msg.id, first.blockIndex ?? 0);
			const right = item.msg?.id && range?.(item.msg.id, item.blockIndex ?? 0);
			if (left && right && left.runId === right.runId) {
				rows = right.offset + right.count - left.offset || 1;
			} else {
				const blocks: AdapterContentBlock[] = [];
				for (let i = start; i < end; i++) {
					const part = items[i];
					if (part.kind === "reasoning" && part.block) blocks.push(part.block);
				}
				rows =
					(ctx.resolveReasoningSegments ?? parseReasoningSegments)(
						canonicalReasoningRunText(blocks),
					).length || 1;
			}
		}
		if (rows > remaining) return { end, visibleSuffix: remaining };
		remaining -= rows;
		end = start;
	}
}
/** Adapt a cross-segment activity unit. The input is typed so source order and
 * message ownership survive the fold, including L4 recency and stable toggles. */
export function adaptActivityUnit(
	items: AdapterActivityInput[],
	key: string,
	ctx: AdapterContext,
	roundFold?: AdapterRoundFold,
	visibleSuffix?: number,
): ElementSpec {
	const activity = adaptActivityItems(items, ctx, key);
	const firstVisibleIndex = Math.max(
		0,
		activity.traceItems.length - (visibleSuffix ?? ADAPTER_ACTIVITY_MAX_VISIBLE),
	);
	const hasOpenedRow = ctx.compactAuxiliaryContent === true && activity.expandedIndices.length > 0;
	// Neither a pending permission nor a reader-opened auxiliary row may
	// disappear behind the default fold or its earlier-toggle.
	const collapsed =
		!activity.pinnedRowIndices.length &&
		!hasOpenedRow &&
		foldsActivityByDefault(items, ctx, roundFold);
	const showEarlier =
		activity.pinnedRowIndices.some((index) => index < firstVisibleIndex) ||
		(hasOpenedRow && activity.expandedIndices.some((index) => index < firstVisibleIndex)) ||
		(ctx.showEarlier?.(key) ?? false);
	const auxiliaryCount = items.filter((item) => item.kind === "auxiliary").length;
	const failureCount = activity.traceItems.filter(
		(row) => row.status != null && ["fail", "error", "failed"].includes(row.status),
	).length;
	const countLabel =
		auxiliaryCount > 0
			? String(activity.traceItems.length)
			: sysLabel(ctx, "activityTraceCount")
					.replace(/\{reasoning\}/g, String(activity.reasoningCount))
					.replace(/\{tools\}/g, String(activity.toolCount));
	// A finished round's fold (L1) names what the whole round did instead of the
	// generic activity counts, and folds whatever its recency, because a round only
	// finishes when the reader sends the next message.
	const roundHeader = roundFold
		? roundFoldHeader(
				ctx,
				{
					reasoning: activity.reasoningCount,
					tools: activity.toolCount,
					text: activity.textCount,
					failures: failureCount,
				},
				roundFold,
			)
		: null;
	return {
		kind: "activity-trace",
		key,
		...(Object.keys(activity.textBodyPreferences).length > 0
			? { textBodyPreferences: activity.textBodyPreferences }
			: {}),
		data: {
			items: activity.traceItems,
			headerLabel: sysLabel(ctx, roundHeader ? "roundFoldLabel" : "activityTraceLabel"),
			headerCount: roundHeader
				? roundHeader.count
				: ctx.compactAuxiliaryContent && failureCount > 0
					? `${countLabel} · ${failureCount} ${sysLabel(ctx, "status_fail")}`
					: countLabel,
			...(roundHeader?.failure ? { headerFailure: roundHeader.failure } : {}),
			...(ctx.compactAuxiliaryContent ? { auxiliaryCount, failureCount } : {}),
		},
		opts: {
			// L1 folds history behind the header but keeps the current run's rows on
			// screen, so live activity stays readable at the simplest level.
			collapsed,
			...(visibleSuffix != null ? { visibleSuffix } : {}),
			itemsOpened: ctx.isExpanded?.(key) ?? false,
			showEarlier,
			// Derived while the rows were emitted, never resolved a second time — see
			// adaptActivityItems on why a stored index cannot survive a live run.
			expandedIndices: activity.expandedIndices,
			textExpandedKeys: activity.traceItems.flatMap((row, index) => {
				const bodyKey = row.key ?? String(index);
				const preference = resolveTextExpansionPreference(
					{ key, textBodyPreferences: activity.textBodyPreferences },
					bodyKey,
				);
				return ctx.isTextExpanded?.(preference.specKey, preference.bodyKey) ? [bodyKey] : [];
			}),
			// A drilled-in row nests a real tool card, whose `plan` detail caps at
			// 0.85 × viewport — so the trace needs the viewport height a standalone
			// card already gets through its own opts.
			viewportHeight: ctx.viewportHeight,
		},
	};
}

/** Flag the first spec of a unit as a top-level boundary (mutates in place). */
function markUnitStart(specs: ElementSpec[], unitFirstIndex: number): void {
	const first = specs[unitFirstIndex];
	if (first) first.unitStart = true;
}

/** Only assistant action cards share a continuous surface; attachments never do. */
export function isConnectableCardSpec(spec: ElementSpec): boolean {
	return (
		spec.kind === "tool-call" ||
		spec.kind === "subagent-card" ||
		spec.kind === "web-search" ||
		(spec.kind === "media" && (spec.data as { type?: unknown } | null)?.type === "image_generation")
	);
}

/** Update only the two geometry flags, never a group array or group-wide cache key. */
function setCardRunContext(spec: ElementSpec, inRun: boolean, isLast: boolean): void {
	spec.opts ??= {};
	const opts = spec.opts;
	if (opts.inRun !== inRun) opts.inRun = inRun;
	if (opts.isLast !== isLast) opts.isLast = isLast;
	// Tool measures consume run chrome from data; subagents/native cards use opts.
	if (spec.kind === "tool-call") {
		const data = spec.data as { inRun?: boolean; isLast?: boolean };
		if (data.inRun !== inRun) data.inRun = inRun;
		if (data.isLast !== isLast) data.isLast = isLast;
	}
}

/** Visual adjacency crosses publication batches. Only a fresh card may
 * change its measured border width or reserve another pixel for a divider. */
interface CardRunCursor {
	tail?: ElementSpec;
	locked: boolean;
}

function appendCardSpecs(
	out: ElementSpec[],
	specs: ElementSpec[],
	run: CardRunCursor,
	publishedFrames?: ReadonlyMap<string, PublishedCardFrame>,
) {
	for (const spec of specs) {
		if (isConnectableCardSpec(spec)) {
			const frame = publishedFrames?.get(spec.key);
			if (frame) {
				setCardRunContext(spec, frame !== "standalone", frame !== "joined");
				// A previously frameless card still needs an external outline
				// when a window trim or team event leaves it on its own.
				if (frame !== "standalone") spec.cardRun = "last";
			} else {
				setCardRunContext(spec, !!run.tail, true);
			}
			if (run.tail) {
				if (!run.locked) setCardRunContext(run.tail, true, false);
				run.tail.cardRun = "joined";
				spec.cardRun = "last";
			}
			run.tail = spec;
			run.locked = !!frame;
		} else {
			run.tail = undefined;
		}
		out.push(spec);
	}
}

function isAssistantCardSegment(seg: AdapterSegment): boolean {
	return seg.kind === "tool-run" || seg.msg.role === "assistant";
}
export function adaptRenderUnits(
	units: readonly AdapterRenderUnit[],
	ctx: AdapterContext,
): ElementSpec[] {
	const out: ElementSpec[] = [];
	const run: CardRunCursor = { locked: false };
	let previousBatch: number | undefined;
	for (const unit of units) {
		// Preserve geometry at the batch fence, not a visual gap.
		const batch = unit.kind === "segment" ? unit.seg.layoutBatch : undefined;
		if (batch !== previousBatch) run.locked = true;
		previousBatch = batch;
		const unitFirstIndex = out.length;
		if (unit.kind === "activity") {
			out.push(adaptActivityUnit(unit.items, unit.key, ctx, unit.roundFold, unit.visibleSuffix));
			run.tail = undefined;
		} else if (unit.kind === "element") {
			out.push(unit.spec);
			run.tail = undefined;
		} else if (isAssistantCardSegment(unit.seg)) {
			appendCardSpecs(out, adaptSegment(unit.seg, ctx), run, unit.publishedFrames);
		} else {
			out.push(...adaptSegment(unit.seg, ctx));
			run.tail = undefined;
		}
		markUnitStart(out, unitFirstIndex);
	}
	return out;
}

export function adaptSegments(
	segments: readonly AdapterSegment[],
	ctx: AdapterContext,
): ElementSpec[] {
	const out: ElementSpec[] = [];
	const run: CardRunCursor = { locked: false };
	for (const seg of segments) {
		const unitFirstIndex = out.length;
		if (isAssistantCardSegment(seg)) {
			appendCardSpecs(out, adaptSegment(seg, ctx), run);
		} else {
			out.push(...adaptSegment(seg, ctx));
			run.tail = undefined;
		}
		markUnitStart(out, unitFirstIndex);
	}
	return out;
}
