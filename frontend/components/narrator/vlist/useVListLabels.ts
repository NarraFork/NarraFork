/**
 * useVListLabels.ts — Single source of truth for every localized string the
 * pretext vlist paints.
 *
 * The vlist render/measure/adapter layers must stay free of i18n imports
 * (CONTRACT.md §0 rule 1: no app coupling inside the pure path), so each
 * RenderXxx declares a `labels` prop with English fallbacks and the ADAPTER
 * reads chrome strings through `ctx.labels`. That leaves exactly one place that
 * is allowed to know about i18next — the integration shell — and this module is
 * it.
 *
 * Two products come out of the same translation pass:
 *
 *   adapterLabels  → forwarded into the layout pipeline (`ctx.labels`) for the
 *                    system cards + trace headers whose TEXT is composed during
 *                    adaptation (and therefore participates in measurement).
 *                    Interpolated entries keep a literal `{count}` placeholder
 *                    that the adapter substitutes with the live number.
 *   renderLabels   → per-kind `labels` objects handed to renderElement via the
 *                    render extra, for chrome the render layer draws directly
 *                    (buttons, badges, placeholders, section titles).
 *
 * Height note: every render-layer label sits in a fixed-height row (button bar,
 * badge, clamped single line, section title), so translating them cannot change
 * a measured height. Strings that DO drive height (card body text, trace row
 * titles) flow through the adapter instead, where they are measured.
 */

import { dangerCopyLabels } from "@shared/danger-copy";
import { TEAM_TOOL_ACTION_KEYS, teamToolLabelKey } from "@shared/team-tool-actions";
import type { ToolRowStatusMark } from "@shared/tool-row-status";
import type { ToolShimmerKind } from "@shared/tool-shimmer";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { diffStatsLabels } from "./render/diff-stats-text";
import type { PlanTreeLabels } from "./render/PlanTreeBody";

/**
 * Literal placeholder passed as i18next's `count` so plural selection resolves
 * at injection time while the number itself stays dynamic. The adapter / render
 * layer replaces `{count}` with the live value.
 */
const COUNT_PLACEHOLDER = "{count}" as unknown as number;

/**
 * Literal placeholders for the timing bundle's interpolated entries. Unlike
 * `count` these need no plural handling, but the same trick applies: translate
 * once per language change, substitute the live value at paint time.
 */
const DURATION_PLACEHOLDER = "{duration}";
const TIME_PLACEHOLDER = "{time}";

/**
 * The section-label ids a tool detail can carry. A local mirror of
 * `ToolSectionLabel` (measure-tool-call / tool-detail): declaring it here keeps
 * this module free of a measure-layer import while `Record<…, string>` still
 * forces the bundle below to cover EVERY id — a new label without a translation
 * is a compile error, not a silently English card.
 */
export type ToolSectionLabelId =
	| "input"
	| "output"
	| "command"
	| "message"
	| "delivery"
	| "reply"
	| "result"
	| "rule"
	| "captured"
	| "files"
	| "plan"
	| "error";

/**
 * Strings for the header timing breakdown popover and the timeout editor.
 *
 * A local mirror of the render layer's `ToolTimingLabels` (same reason as
 * `ToolSectionLabelId` above): declaring it here keeps this module free of a
 * render-layer import while the bundle below still has to cover every field.
 * The three `{duration}` entries and `startedAt`'s `{time}` keep a LITERAL
 * placeholder — the render layer substitutes the live value, exactly like
 * `planSource`.
 */
export interface VListTimingLabels {
	title: string;
	started: string;
	streamStarted: string;
	streamCompleted: string;
	permissionStarted: string;
	executionStarted: string;
	completed: string;
	total: string;
	permissionWait: string;
	streaming?: string;
	wait?: string;
	executionSpan?: string;
	execution: string;
	startedAt: string;
	timeoutSeconds: string;
	timeoutUpdate: string;
}

/** Per-kind render label bundles, keyed by the vlist element kind. */
export interface VListRenderLabels {
	textPreview?: { expand: string; collapse: string; loading?: string; loadFailed?: string };
	reasoning: {
		reasoning: string;
		thinking: string;
		/** Builder: the step count is per element. */
		countLabel: (stepCount: number) => string;
		/** Builder: receives the already-locale-formatted char count. */
		charsLabel: (formatted: string) => string;
		/** Shown while the translation is displayed (click → original). */
		translationLabel: string;
		/** Shown while the original is displayed (click → translation). */
		originalLabel: string;
	};
	toolCall: {
		input: string;
		output: string;
		remote: string;
		/** Header button opening the session an Await-agent call waits on. */
		openSession: string;
		/** `_planFile` provenance template carrying a literal `{file}` placeholder. */
		planSource: string;
		/**
		 * Localized text per section label id. The measure layer only carries the
		 * semantic id (`shared/` has no i18n); this is where the wording lands.
		 */
		sections: Record<ToolSectionLabelId, string>;
		/** Share-card action buttons. */
		download: string;
		copy: string;
		copied: string;
		/** Terminate a running bash / MCP tool. */
		terminate: string;
		/** Placeholder for a valid but EMPTY spec task document (`{ tasks: [] }`). */
		tasksEmpty: string;
		/** Header timing breakdown popover + timeout editor. */
		timing: VListTimingLabels;
		permission: VListRenderLabels["permission"];
		/**
		 * Reflection-notice chrome: the takeover button plus the live progress
		 * fragments. All render-side — the progress text is painted inside the
		 * already-measured takeover row, so it never reaches the height model.
		 */
		reflection: {
			takeOver: string;
			thinking: string;
			thinkingChars: (chars: number) => string;
			outputChars: (chars: number) => string;
		};
		/**
		 * An outline plan's tree (ExitPlanMode of an outline session): its toolbar line, folds,
		 * quick controls and clamped texts. Render-only: each sits in a fixed line or a tooltip
		 * (the preview's measured labels are the adapter's `planTreeDetails*`).
		 */
		planTree: PlanTreeLabels;
	};
	toolCallGroup: { label: string; statusLabel: string };
	trace: {
		hideEarlier: string;
		showEarlier: (hiddenCount: number) => string;
		/** Size prefix of a live reasoning row's scrolling tail ("1234 字符"). */
		liveTailChars: (formatted: string) => string;
		/** Placeholder for a live reasoning row with no text yet ("思考中…"). */
		reasoningPending: string;
		showTranslated?: string;
		/** Per-row timing popover (a folded row shows its own duration). */
		timing: VListTimingLabels;
		/**
		 * One name per shimmer state, for a reader who does not receive the colour.
		 *
		 * The five shimmer states are carried by COLOUR ALONE, which reaches neither a
		 * screen reader nor a colour-blind reader — and success/failure is exactly the
		 * pair where that matters. Rendered as `title` + `aria-label` attributes, so
		 * this stays height-neutral.
		 */
		shimmerState: Record<ToolShimmerKind, string>;
		/**
		 * One name per status MARK (the 12px glyph at the row's end).
		 *
		 * Separate from `shimmerState` because the two do not cover the same states:
		 * shimmer is deliberately SILENT for a call awaiting a person, while the mark
		 * reports it — so that row would otherwise have no accessible name at all.
		 * Attributes only → height-neutral.
		 */
		statusMark: Record<ToolRowStatusMark, string>;
	};
	subagent: {
		recentCalls: string;
		noCalls: string;
		openSession: string;
		prompt: string;
		pendingTitle: string;
		waitingBadge: string;
		starting: string;
		result: string;
		emptyDetail: string;
		statuses: Record<string, string>;
		launchStarted: string;
		launchFailed: string;
		/** The row naming the outline task the agent was sent with (P2 PR 9b): `{title}`. */
		delegatedTask: string;
		/** A late result's badge, and its tooltip by reason. */
		lateBadge: string;
		lateReasons: Record<
			"taken_over" | "redelegated" | "reclaimed" | "ended" | "reopened" | "gone" | "late",
			string
		>;
		followParent: string;
		followTooltip: string;
		/** `{parentModel}` / `{pool}` are substituted by the card. */
		fallbackReason: string;
		/** File-changes section title. */
		fileChanges: string;
		/** Suffix for a file whose line counts are unknown. */
		linesNotMeasured: string;
		/** Overflow row: `{count}` more files. */
		moreFiles: string;
		/** Overflow row: `{count}` files touched by shell commands. */
		shellTouched: string;
		/** Marker for a file a revert here will not restore (changed in another worktree). */
		outsideWorkspace: string;
		fileChangeLegacy: string;
		fileChangeLegacyBadge: string;
		fileChangeWindow: string;
		unknownDevice: string;
		unknownWorkspace: string;
		unknownCoverage: string;
		unmeasuredChanges: string;
		countsTruncated: string;
		fileEdits: string;
		collapseFiles: string;
		/** Same bundle as the tool card: the header + recent-call rows reuse it. */
		timing: VListTimingLabels;
		/**
		 * Same bundle the folded trace row uses: a recent-call row draws the SAME
		 * status glyph, so it must name those states the same way.
		 */
		statusMark: Record<ToolRowStatusMark, string>;
	};
	permission: {
		executionTarget: string;
		executionTargetLocal: string;
		planEdited: string;
		feedbackPlaceholder: string;
		unavailable: string;
		allow: string;
		deny: string;
	};
	askUserQuestion: {
		submit: string;
		skip: string;
		answered: string;
		countdown: string;
		customPlaceholder: string;
	};
	askInPassing: {
		hint: string;
		placeholder: string;
		confirm: string;
		cancel: string;
		resolvedLabel: string;
	};
	planCard: string;
}

export interface VListLabels {
	/** Chrome strings the pure adapter composes into measured card text. */
	adapterLabels: Record<string, string>;
	/** Per-kind label bundles for the render layer. */
	renderLabels: VListRenderLabels;
}

/** Reflection kinds, in the i18n key spelling the adapter builds. */
const REFLECTION_LABEL_KINDS = ["danger", "plan", "question", "task"] as const;
/** Reflection statuses, in the i18n key spelling the adapter builds. */
const REFLECTION_LABEL_STATES = [
	"Running",
	"AwaitingUser",
	"Confirmed",
	"Cancelled",
	"Aborted",
	"Failed",
	"Resolved",
] as const;

/**
 * Build every `${kind}Reflection${State}` title the adapter can ask for.
 *
 * These are ADAPTER labels because the title is measured: it wraps on narrow
 * cards, so its wording changes the reflection notice's height. Enumerating the
 * full matrix here keeps the adapter free of i18n while guaranteeing
 * a title is never missing at layout time — a missing key would fall back to the
 * English default and silently measure a different string than it paints.
 */
export function reflectionTitleLabels(t: (key: string) => string): Record<string, string> {
	const labels: Record<string, string> = {};
	for (const kind of REFLECTION_LABEL_KINDS) {
		for (const state of REFLECTION_LABEL_STATES) {
			const key = `${kind}Reflection${state}`;
			labels[key] = t(key);
		}
	}
	return labels;
}

/**
 * Resolve every vlist-facing string once per language change. Both products are
 * referentially stable across renders so the document layout memo and the
 * per-row `ExactRow` memo keep skipping unchanged work.
 */
export function useVListLabels(): VListLabels {
	const { t } = useTranslation("narrator");
	const { t: tCommon } = useTranslation("common");
	// The tool cards' figures name "tasks ticked done" by the task status's own name (translated
	// once per language, like every label here).
	useMemo(() => {
		diffStatsLabels.done = t("sidecar.taskNotice.statusDone");
	}, [t]);

	const adapterLabels = useMemo<Record<string, string>>(
		() => ({
			historyCleared: t("historyCleared"),
			toolDetailsCleared: t("toolDetailsCleared"),
			toolSummaryUnavailable: t("toolSummaryUnavailable"),
			genUiRequest: t("genUi.summary.request"),
			genUiPreview: t("genUi.summary.preview"),
			genUiFailed: t("genUi.summary.failed"),
			genUiInspect: t("genUi.summary.inspect"),
			genUiCreate: t("genUi.summary.create"),
			genUiKit: t("genUi.kit.title"),
			genUiReference: t("genUi.summary.reference"),
			status_fail: t("traceRowMark.failed"),
			// ── compact / segment-compact indicator lines ───────────────────────────
			compacting: t("compacting"),
			compacted: t("compacted"),
			compactFailed: t("compactFailed"),
			compactOutputChars: t("compactOutputChars", { count: COUNT_PLACEHOLDER }),
			compactThinking: t("compactThinking"),
			compactThinkingChars: t("compactThinkingChars", { count: COUNT_PLACEHOLDER }),
			compactRetrying: t("compactRetrying", { count: COUNT_PLACEHOLDER }),
			segmentCompacting: t("segmentCompacting"),
			segmentCompacted: t("segmentCompacted", { count: COUNT_PLACEHOLDER }),
			segmentCompactFailed: t("segmentCompactFailed"),
			segmentCompactFailedDesc: t("segmentCompactFailedDesc"),
			dismiss: t("dismiss"),
			unknownError: tCommon("unknownError"),
			// ── single-line system cards ────────────────────────────────────────────
			mergeSummaryLabel: t("mergeSummaryLabel"),
			reviewFeedbackLabel: t("reviewFeedbackLabel"),
			// ── review feedback card (verdict badge / revision marker / action) ──────
			// All MEASURED: the badges reserve the lane the body wraps around, and the
			// button occupies its own reserved row.
			reviewVerdict_approve: t("reviewVerdict_approve"),
			reviewVerdict_request_changes: t("reviewVerdict_request_changes"),
			reviewVerdict_comment_only: t("reviewVerdict_comment_only"),
			reviewFeedbackRevisedBadge: t("reviewFeedbackRevisedBadge"),
			// ── message-origin attribution ──────────────────────────────────────────
			// The origin_notice heading is composed during adaptation (it is a
			// measured row), so these belong to the adapter labels.
			asyncQuestionUser: t("you"),
			asyncQuestionAnswerEvent: t("asyncQuestionAnswerEvent", { id: "{id}" }),
			asyncQuestionSupplementEvent: t("asyncQuestionSupplementEvent", { id: "{id}" }),
			originKindSystem: t("origin.kind.system"),
			originKindAssistant: t("origin.kind.assistant"),
			originSourceAutoContinuation: t("origin.source.autoContinuation"),
			originSourceReview: t("origin.source.review"),
			originSourceRebase: t("origin.source.rebase"),
			originSourceBatchMerge: t("origin.source.batchMerge"),
			originSourceScheduledTask: t("origin.source.scheduledTask"),
			originSourceForkNarrator: t("origin.source.forkNarrator"),
			originSourceChatGroup: t("origin.source.chatGroup"),
			originSourceGateway: t("origin.source.gateway"),
			originSourceOauth: t("origin.source.oauth"),
			originSourceRecovery: t("origin.source.recovery"),
			originSourcePlanReflection: t("origin.source.planReflection"),
			originSourceAgentMessage: t("origin.source.agentMessage"),
			// Periodic task-digest header subtitle ("every N tool calls"). The label
			// keeps a literal `{n}` placeholder (same convention as tasksCurrent /
			// tasksTooMany) that the adapter substitutes with the cadence interval.
			cadenceEveryNTools: t("sidecar.cadence.everyNTools", { n: "{n}" }),
			// ── image_generation header status ───────────────────────────────────────
			// The status line wraps together with the revised prompt, so it is MEASURED
			// and belongs to the adapter labels (the render layer only paints it).
			imageGenerated: t("imageGenerated"),
			imageGenerating: t("imageGenerating"),
			imageGenerationPreparing: t("imageGenerationPreparing"),
			imageGenerationFailed: t("imageGenerationFailed"),
			imageGenerationCancelled: t("imageGenerationCancelled"),
			imageGenerationIncomplete: t("imageGenerationIncomplete"),
			imageGenerationNoImage: t("imageGenerationNoImage"),
			// ── web_search header status ─────────────────────────────────────────────
			webSearched: t("webSearched"),
			webSearching: t("webSearching"),
			webSearchPreparing: t("webSearchPreparing"),
			// ── slash-command bubble fold control ───────────────────────────────────
			// The control is a measured text row inside the bubble, so its wording
			// belongs to the adapter labels (the render layer only paints it).
			showExpandedPrompt: t("showExpandedPrompt"),
			hideExpandedPrompt: t("hideExpandedPrompt"),
			// ── read-only AskUserQuestion replay ────────────────────────────────────
			// These prefixes wrap together with the answer text, so they are MEASURED
			// (adapter labels) rather than substituted by the render layer.
			workspaceCreate: t("workspaceCreate"),
			workspaceAttach: t("workspaceAttach"),
			workspaceRemovePreview: t("workspaceRemovePreview"),
			workspaceRemove: t("workspaceRemove"),
			workspaceOperation: t("workspaceOperation"),
			workspaceList: t("workspaceList"),
			workspaceSwitch: t("workspaceSwitch"),
			workspaceDevice: t("workspaceDevice"),
			workspaceCreated: t("workspaceCreated"),
			workspaceFailed: t("workspaceFailed"),
			workspaceUnknown: t("workspaceUnknown"),
			workspaceChanged: t("workspaceChanged"),
			workspaceUnchanged: t("workspaceUnchanged"),
			workspaceEmpty: t("workspaceEmpty"),
			workspaceTruncated: t("workspaceTruncated"),
			workspaceDetached: t("workspaceDetached"),
			backgroundTaskStarted: t("backgroundTaskStarted"),
			sendAwaitReply: t("sendAwaitReply"),
			watchRegistered: t("watchRegistered"),
			watchResult: t("watchResult"),
			communicationBroadcast: t("communicationBroadcast"),
			communicationRecipientUnknown: t("communicationRecipientUnknown"),
			communicationRunning: t("communicationRunning"),
			communicationNoRecipients: t("communicationNoRecipients"),
			communicationSuccess: t("communicationSuccess"),
			communicationReceived: t("communicationReceived"),
			communicationReplyReceived: t("communicationReplyReceived"),
			communicationTimeout: t("communicationTimeout"),
			communicationError: t("communicationError"),
			communicationCancelled: t("communicationCancelled"),
			communicationWaiting: t("communicationWaiting"),
			communicationViewFull: t("communicationViewFull"),
			communicationReceiptLegacy: t("communicationReceiptLegacy"),
			communicationReceiptUnavailable: t("communicationReceiptUnavailable"),
			communicationReceiptError: t("communicationReceiptError"),
			// Fixed sentences a communication result reports by code (`warningCodes`), plus
			// the narrator status words the send warning interpolates: these are the
			// `status_*` entries this namespace already carries (the mention popover reads
			// the same ones, so a status word is never translated twice).
			communicationWarning_broadcastWorkingOnly: t("communicationWarning_broadcastWorkingOnly"),
			communicationWarning_broadcastCancelled: t("communicationWarning_broadcastCancelled"),
			// The status word is resolved at paint time (same literal-placeholder trick as
			// COUNT_PLACEHOLDER), so the adapter substitutes `{status}` with the target's
			// own `status_*` translation instead of a second copy of the wording.
			communicationWarning_sendTargetNotWorking: t("communicationWarning_sendTargetNotWorking", {
				status: "{status}",
			}),
			status_idle: t("status_idle"),
			status_waiting: t("status_waiting"),
			status_archived: t("status_archived"),
			contextAskOutputChars: t("contextAskOutputChars", { count: COUNT_PLACEHOLDER }),
			contextAskQuestions: t("contextAskQuestions", { count: COUNT_PLACEHOLDER }),
			contextAskStatusSummary: t("contextAskStatusSummary"),
			// The coordinator's Team calls: the same action wording as the team page's chips and
			// activity feed (`@shared/team-tool-actions`), read by `getSummary`.
			...teamToolSummaryLabels(t),
			// Generic live output counter ("123 chars") for any running tool whose
			// streamed output is a bare cumulative count (Agent / Await today).
			liveOutputChars: t("liveOutputChars", { count: COUNT_PLACEHOLDER }),
			askAnswerPrefix: t("askAnswerPrefix"),
			askCustomAnswerPrefix: t("askCustomAnswerPrefix"),
			// An outline plan's preview line (「还有 N 条 ▸」): measured, it shares the line.
			planTreeDetailsMore: t("outlinePlan.tree.detailsMore", { n: "{n}" }),
			planTreeDetailsOne: t("outlinePlan.tree.detailsOne"),
			specProtectedBadge: t("specProtectedBadge"),
			specGoalAddedBadge: t("specGoalAddedBadge"),
			specGoalExistsBadge: t("specGoalExistsBadge"),
			specGoalViewTasks: t("specGoalViewTasks"),
			stepsGoalBadge: t("stepsGoalBadge"),
			stepsGoalAddedBadge: t("stepsGoalAddedBadge"),
			stepsGoalExistsBadge: t("stepsGoalExistsBadge"),
			outlineGoalBadge: t("outlineGoalBadge"),
			outlineGoalLockedBadge: t("outlineGoalLockedBadge"),
			outlineGoalAddedBadge: t("outlineGoalAddedBadge"),
			outlineGoalExistsBadge: t("outlineGoalExistsBadge"),
			outlineGoalViewBoard: t("outlineGoalViewBoard"),
			specContinuation: t("specContinuation"),
			specBlockedContinuation: t("specBlockedContinuation"),
			// ── spec fork-carryover / context-cleared card ──────────────────────────
			specForkCarryover: t("specForkCarryoverTitle"),
			specContextCleared: t("specClearedCarryoverTitle"),
			// ── error card's conditional provider fix ────────────────────────────────
			// An ADAPTER label: the fix is a labelled button on its own row, so its
			// presence changes the card's measured height (unlike the always-reserved
			// button rows of the spec cards, whose wording is height-neutral).
			disableImageGen: t("disableImageGen"),
			// Also an adapter label, and for the same reason: it shares the fix's
			// conditional button row, so the card's height depends on it existing.
			testCurrentModel: t("testCurrentModel"),
			viewErrorRequest: t("errorRequest.view"),
			downloadErrorDump: t("errorRequest.download"),
			specViewTasks: t("specGoalViewTasks"),
			specClearTasks: t("specForkClearTasks"),
			specResetTasks: t("specForkResetSpec"),
			specForkCarryoverDesc: t("specForkCarryoverDesc", {
				count: COUNT_PLACEHOLDER,
				open: "{open}",
				protectedOpen: "{protectedOpen}",
			}),
			// ── trace headers + count lines (CollapsibleTrace parity) ───────────────
			reasoning: t("reasoning"),
			reasoningSteps: t("reasoningSteps", { count: COUNT_PLACEHOLDER }),
			reasoningCount: t("reasoningCount", { count: COUNT_PLACEHOLDER }),
			toolCalls: t("toolCalls"),
			toolCallsCount: t("toolCallsCount", { count: COUNT_PLACEHOLDER }),
			scriptGroupFiles: t("scriptGroupFiles", { count: COUNT_PLACEHOLDER }),
			scriptCallsOmitted: t("scriptCallsOmitted", { count: COUNT_PLACEHOLDER }),
			activityTraceLabel: t("activityTraceLabel"),
			activityTraceCount: t("activityTraceCount", {
				reasoning: "{reasoning}",
				tools: "{tools}",
			}),
			roundFoldLabel: t("roundFoldLabel"),
			roundFoldReasoning: t("roundFoldReasoning", { count: COUNT_PLACEHOLDER }),
			roundFoldTools: t("roundFoldTools", { count: COUNT_PLACEHOLDER }),
			roundFoldText: t("roundFoldText", { count: COUNT_PLACEHOLDER }),
			roundFoldFailures: t("roundFoldFailures", { count: COUNT_PLACEHOLDER }),
			toolGeneric: t("toolGeneric"),
			// ── post-error subagent recovery card ───────────────────────────────────
			subagentRecoveryTitle: t("subagentRecoveryTitle"),
			subagentRecoveryHistoryResumed: t("subagentRecoveryHistoryResumed", {
				count: COUNT_PLACEHOLDER,
			}),
			// ── reflection notice titles (MEASURED, so they belong here) ─────────────
			// Keys are `${kind}Reflection${Status}`, built by the adapter from
			// reflectionTitleKeyPrefix/Suffix. The title wraps at narrow widths and
			// therefore participates in the card's height, which is why it flows
			// through the adapter rather than the render layer.
			...reflectionTitleLabels(t),
			reflectionNextSteps: t("reflectionNextSteps", { nextSteps: "{nextSteps}" }),
			// System reflection reasons that are not status restatements (see
			// shared/pretext-layout/reflection-reason.ts). The summary wraps, so these
			// are measured adapter labels rather than render-layer strings.
			reflectionReasonNarratorAborted: t("reflectionReasonNarratorAborted"),
			reflectionReasonDangerCancelledByUser: t("reflectionReasonDangerCancelledByUser"),
			reflectionReasonDangerCancelledByLoop: t("reflectionReasonDangerCancelledByLoop"),
			reflectionReasonDangerInterrupted: t("reflectionReasonDangerInterrupted"),
			reflectionReasonDangerAlreadyResolved: t("reflectionReasonDangerAlreadyResolved"),
			reflectionReasonTaskApprovedByUser: t("reflectionReasonTaskApprovedByUser"),
			reflectionReasonTaskRejectedByUser: t("reflectionReasonTaskRejectedByUser"),
			reflectionReasonTaskDeclinedNextSteps: t("reflectionReasonTaskDeclinedNextSteps"),
			// Danger assessment copy. Generated matrix, same contract as the
			// reflection titles above — a dropped key still fails the coverage guard.
			...dangerCopyLabels(t),
			// ── side-car footnotes (one per system injection) ──────────────────────
			// All of these are MEASURED text — the source name sits in the header row and
			// the body lines are wrapped by the measure pass — so they flow through the
			// adapter labels rather than the render bundle.
			//
			// The `presentation*` keys are the reader-facing wording of a structured
			// body. They are deliberately NOT the model-facing copy (which lives in
			// server/lib/i18n.ts): the model gets "keep tasks.json to only
			// text/status/protected…", the reader gets "3 open tasks".
			noticeSilentProgress: t("sidecar.body.noticeSilentProgress", { count: "{count}" }),
			noticeRelaxedPlan: t("sidecar.body.noticeRelaxedPlan", { planFile: "{planFile}" }),
			noticePipelineExit: t("sidecar.body.noticePipelineExit"),
			noticeTurnNudge: t("sidecar.body.noticeTurnNudge", {
				turnIndex: "{turnIndex}",
				maxTurns: "{maxTurns}",
			}),
			noticeBrokenCall: t("sidecar.body.noticeBrokenCall", { toolNames: "{toolNames}" }),
			noticeContinue: t("sidecar.body.noticeContinue"),
			noticeWorkspaceChanged: t("sidecar.body.noticeWorkspaceChanged"),
			noticeOutputRuleRetry: t("sidecar.body.noticeOutputRuleRetry", {
				keyword: "{keyword}",
			}),
			tasksCurrent: t("sidecar.body.tasksCurrent", { n: "{n}" }),
			tasksEmptyNever: t("sidecar.body.tasksEmptyNever"),
			tasksEmptyDone: t("sidecar.body.tasksEmptyDone"),
			tasksTooMany: t("sidecar.body.tasksTooMany", { n: "{n}" }),
			outlineTasksCurrent: t("sidecar.body.outlineTasksCurrent", { n: "{n}" }),
			outlineTasksEmptyNever: t("sidecar.body.outlineTasksEmptyNever"),
			outlineTasksEmptyDone: t("sidecar.body.outlineTasksEmptyDone"),
			stepsCurrent: t("sidecar.body.stepsCurrent", { n: "{n}" }),
			stepsEmptyNever: t("sidecar.body.stepsEmptyNever"),
			stepsEmptyDone: t("sidecar.body.stepsEmptyDone"),
			outlineTaskHumanCreated: t("sidecar.body.outlineTaskHumanCreated"),
			taskRoleDoing: t("sidecar.body.taskRoleDoing"),
			taskRoleNext: t("sidecar.body.taskRoleNext"),
			taskRoleTodo: t("sidecar.body.taskRoleTodo"),
			taskRoleBlocked: t("sidecar.body.taskRoleBlocked"),
			taskProtected: t("sidecar.body.taskProtected"),
			knowledgeHeading: t("sidecar.body.knowledgeHeading", { n: "{n}" }),
			tasksDoneAgentHeading: t("sidecar.body.tasksDoneAgentHeading", { n: "{n}" }),
			tasksDoneBashHeading: t("sidecar.body.tasksDoneBashHeading", { n: "{n}" }),
			tasksDoneTruncated: t("sidecar.body.tasksDoneTruncated"),
			messagesHeading: t("sidecar.body.messagesHeading", { n: "{n}" }),
			messageFromUnknown: t("sidecar.body.messageFromUnknown"),
			messageBroadcast: t("sidecar.body.messageBroadcast"),
			specUpdatesHeading: t("sidecar.body.specUpdatesHeading", { n: "{n}" }),
			mediaOmittedHeading: t("sidecar.body.mediaOmittedHeading", { n: "{n}" }),
			asyncQuestionAnsweredHeading: t("sidecar.body.asyncQuestionAnsweredHeading", { n: "{n}" }),
			asyncQuestionDismissedHeading: t("sidecar.body.asyncQuestionDismissedHeading"),
			proseFenceHeading: t("sidecar.body.proseFenceHeading"),
			empty: t("sidecar.body.empty"),
			sidecarSourceBehaviorFence: t("sidecar.sources.behavior_fence"),
			sidecarSourcePipelineExit: t("sidecar.sources.pipeline_exit_confirmation"),
			sidecarSourceSilentProgress: t("sidecar.sources.silent_progress"),
			sidecarSourceTodoReminder: t("sidecar.sources.todo_reminder"),
			sidecarSourceRelaxedPlan: t("sidecar.sources.relaxed_plan"),
			sidecarSourceKnowledgeBaseHint: t("sidecar.sources.knowledge_base_hint"),
			sidecarSourceBgAgent: t("sidecar.sources.bg_agent"),
			sidecarSourceBgBash: t("sidecar.sources.bg_bash"),
			sidecarSourceDispatchReminder: t("sidecar.sources.dispatch_reminder"),
			sidecarSourceDispatchStopped: t("sidecar.sources.dispatch_stopped"),
			sidecarSourceDispatchUndelivered: t("sidecar.sources.dispatch_undelivered"),
			watchNoticeLabel: t("sidecar.watchNotice.label"),
			watchNoticeDeadline: t("sidecar.watchNotice.deadline"),
			watchNoticeMatched: t("sidecar.watchNotice.matched"),
			watchNoticeEnded: t("sidecar.watchNotice.ended"),
			watchNoticeReplaced: t("sidecar.watchNotice.replaced"),
			watchNoticeStopped: t("sidecar.watchNotice.stopped"),
			watchNoticeFailed: t("sidecar.watchNotice.failed"),
			sidecarSourceTeamMessage: t("sidecar.sources.team_message"),
			sidecarSourceBufferedUser: t("sidecar.sources.buffered_user"),
			sidecarSourceSubagentMessage: t("sidecar.sources.subagent_message"),
			sidecarSourceSpecUpdate: t("sidecar.sources.spec_update"),
			sidecarSourceInterruptTaskGuard: t("sidecar.sources.interrupt_task_guard"),
			sidecarSourceOutlineTurnEnd: t("sidecar.sources.outline_task_turn_end"),
			sidecarSourceOutlineTaskEdit: t("sidecar.sources.outline_task_edit"),
			sidecarSourceOutlineTaskFinished: t("sidecar.sources.outline_task_finished"),
			sidecarSourceOutlineTeamActivity: t("sidecar.sources.outline_team_activity"),
			sidecarSourceTeamStatus: t("sidecar.sources.team_status"),
			teamStatusHeading: t("sidecar.sources.team_status"),
			// ── the folded line of a team status row (`team-status-notice.ts`) ──
			teamStatusNoticeBase: t("sidecar.teamStatusNotice.base", { base: "{base}" }),
			teamStatusNoticeState_queued: t("sidecar.teamStatusNotice.state_queued", { n: "{n}" }),
			teamStatusNoticeState_in_progress: t("sidecar.teamStatusNotice.state_in_progress", {
				n: "{n}",
			}),
			teamStatusNoticeState_in_review: t("sidecar.teamStatusNotice.state_in_review", { n: "{n}" }),
			teamStatusNoticeState_ready: t("sidecar.teamStatusNotice.state_ready", { n: "{n}" }),
			teamStatusNoticeFinished: t("sidecar.teamStatusNotice.finished", { n: "{n}" }),
			teamStatusNoticeNoItems: t("sidecar.teamStatusNotice.noItems"),
			teamStatusNoticeApprovals: t("sidecar.teamStatusNotice.approvals", { n: "{n}" }),
			teamStatusNoticeOverlaps: t("sidecar.teamStatusNotice.overlaps", { n: "{n}" }),
			teamStatusNoticePeople: t("sidecar.teamStatusNotice.people", { n: "{n}" }),
			teamStatusNoticeExpand: t("sidecar.teamStatusNotice.expand"),
			teamStatusNoticeCollapse: t("sidecar.teamStatusNotice.collapse"),
			sidecarSourceTeamUpgrade: t("sidecar.sources.team_upgrade"),
			sidecarSourceTeamDisband: t("sidecar.sources.team_disband"),
			sidecarSourceTeamReturn: t("sidecar.sources.team_return"),
			sidecarSourceTeamUnblocked: t("sidecar.sources.team_unblocked"),
			sidecarSourceTeamMerge: t("sidecar.sources.team_merge"),
			sidecarSourceTeamOverlap: t("sidecar.sources.team_overlap"),
			sidecarSourceTeamLock: t("sidecar.sources.team_lock"),
			sidecarSourceTeamCheckin: t("sidecar.sources.team_checkin"),
			sidecarSourceOutlineTeam: t("sidecar.sources.outline_team"),
			sidecarSourceOutlineTaskBrief: t("sidecar.sources.outline_task_brief"),
			sidecarSourceSpecImport: t("sidecar.sources.spec_import"),
			contextViewsUpdated: t("sidecar.contextViews.updated", { parts: "{parts}" }),
			// ── task notices (`shared/pretext-layout/task-notice.ts`) ────────────────
			taskNoticeStatusTodo: t("sidecar.taskNotice.statusTodo"),
			taskNoticeStatusDoing: t("sidecar.taskNotice.statusDoing"),
			taskNoticeStatusDone: t("sidecar.taskNotice.statusDone"),
			taskNoticeStatusCancelled: t("sidecar.taskNotice.statusCancelled"),
			taskNoticeStatusWaiting: t("sidecar.taskNotice.statusWaiting"),
			taskNoticeStatusDelegated: t("sidecar.taskNotice.statusDelegated"),
			taskNoticeMarkHumanCreated: t("sidecar.taskNotice.markHumanCreated"),
			taskNoticeMarkLocked: t("sidecar.taskNotice.markLocked"),
			taskNoticeMarkProtected: t("sidecar.taskNotice.markProtected"),
			taskNoticeChangeAdded: t("sidecar.taskNotice.changeAdded"),
			taskNoticeChangeDeleted: t("sidecar.taskNotice.changeDeleted"),
			taskNoticeChangeUnchecked: t("sidecar.taskNotice.changeUnchecked"),
			taskNoticeChangeMoved: t("sidecar.taskNotice.changeMoved"),
			taskNoticeChangeLocked: t("sidecar.taskNotice.changeLocked"),
			taskNoticeChangeUnlocked: t("sidecar.taskNotice.changeUnlocked"),
			taskNoticeChangeFields: t("sidecar.taskNotice.changeFields"),
			taskNoticeChangeAssigned: t("sidecar.taskNotice.changeAssigned", { to: "{to}" }),
			taskNoticeChangeUnassigned: t("sidecar.taskNotice.changeUnassigned"),
			taskNoticeChangeRejected: t("sidecar.taskNotice.changeRejected", { status: "{status}" }),
			taskNoticeChangeRejectedReason: t("sidecar.taskNotice.changeRejectedReason", {
				status: "{status}",
				reason: "{reason}",
			}),
			taskNoticeChangeNotes: t("sidecar.taskNotice.changeNotes", { n: "{n}" }),
			taskNoticeChangeReports: t("sidecar.taskNotice.changeReports", { n: "{n}" }),
			taskNoticeChangeAnswers: t("sidecar.taskNotice.changeAnswers", { n: "{n}" }),
			taskNoticeChangeClaimable: t("sidecar.taskNotice.changeClaimable"),
			taskNoticeChangeOverlap: t("sidecar.taskNotice.changeOverlap", { path: "{path}" }),
			taskNoticeChangeOverlapHidden: t("sidecar.taskNotice.changeOverlapHidden"),
			taskNoticeChangeAssignedHere: t("sidecar.taskNotice.changeAssignedHere"),
			taskNoticeChangeUnblockedDone: t("sidecar.taskNotice.changeUnblockedDone"),
			taskNoticeChangeUnblockedCancelled: t("sidecar.taskNotice.changeUnblockedCancelled"),
			taskNoticeChangeStillWaiting: t("sidecar.taskNotice.changeStillWaiting"),
			taskNoticeChangeCreated: t("sidecar.taskNotice.changeCreated"),
			taskNoticeActivityTitle: t("sidecar.taskNotice.activityTitle", { n: "{n}" }),
			taskNoticeTeamTitle: t("sidecar.taskNotice.teamTitle", { who: "{who}", n: "{n}" }),
			taskNoticeJoin: t("sidecar.taskNotice.join"),
			taskNoticeWhoJoin: t("sidecar.taskNotice.whoJoin"),
			taskNoticeEditedTitle: t("sidecar.taskNotice.editedTitle", { who: "{who}", n: "{n}" }),
			taskNoticeFinishedTitle: t("sidecar.taskNotice.finishedTitle", { who: "{who}", n: "{n}" }),
			taskNoticeTurnEndTail: t("sidecar.taskNotice.turnEndTail"),
			taskNoticeOpenLead: t("sidecar.taskNotice.openLead", { n: "{n}" }),
			taskNoticeOpenLeadAtLeast: t("sidecar.taskNotice.openLeadAtLeast", { n: "{n}" }),
			taskNoticeMoreTail: t("sidecar.taskNotice.moreTail", { n: "{n}" }),
			taskNoticeMoreRow: t("sidecar.taskNotice.moreRow", { n: "{n}" }),
			taskNoticeMoreRowAtLeast: t("sidecar.taskNotice.moreRowAtLeast", { n: "{n}" }),
			taskNoticeViewTitle: t("sidecar.taskNotice.viewTitle"),
			taskNoticeViewEmpty: t("sidecar.taskNotice.viewEmpty"),
			taskNoticeViewCurrent: t("sidecar.taskNotice.viewCurrent"),
			taskNoticeViewRefreshed: t("sidecar.taskNotice.viewRefreshed"),
			taskNoticeViewChangedOne: t("sidecar.taskNotice.viewChangedOne"),
			taskNoticeViewChanged: t("sidecar.taskNotice.viewChanged", { n: "{n}" }),
			taskNoticeViewDid_done: t("sidecar.taskNotice.viewDid_done", { title: "{title}" }),
			taskNoticeViewDid_started: t("sidecar.taskNotice.viewDid_started", { title: "{title}" }),
			taskNoticeViewDid_cancelled: t("sidecar.taskNotice.viewDid_cancelled", { title: "{title}" }),
			taskNoticeViewDid_returned: t("sidecar.taskNotice.viewDid_returned", { title: "{title}" }),
			taskNoticeViewDid_delegated: t("sidecar.taskNotice.viewDid_delegated", { title: "{title}" }),
			taskNoticeViewDid_waiting: t("sidecar.taskNotice.viewDid_waiting", { title: "{title}" }),
			taskNoticeViewDid_unblocked: t("sidecar.taskNotice.viewDid_unblocked", { title: "{title}" }),
			taskNoticeViewDid_added: t("sidecar.taskNotice.viewDid_added", { title: "{title}" }),
			taskNoticeViewDid_requeued: t("sidecar.taskNotice.viewDid_requeued", { title: "{title}" }),
			taskNoticeViewDid_removed: t("sidecar.taskNotice.viewDid_removed", { title: "{title}" }),
			taskNoticeViewDid_unlisted: t("sidecar.taskNotice.viewDid_unlisted", { title: "{title}" }),
			taskNoticeViewDid_renamed: t("sidecar.taskNotice.viewDid_renamed", { title: "{title}" }),
			taskNoticeViewDidJoin: t("sidecar.taskNotice.viewDidJoin"),
			taskNoticeViewDidMore: t("sidecar.taskNotice.viewDidMore", { list: "{list}", n: "{n}" }),
			taskNoticeViewNoteReturned: t("sidecar.taskNotice.viewNoteReturned"),
			taskNoticeViewNoteRemoved: t("sidecar.taskNotice.viewNoteRemoved"),
			taskNoticeViewNoteUnlisted: t("sidecar.taskNotice.viewNoteUnlisted"),
			taskNoticeViewNoteRenamed: t("sidecar.taskNotice.viewNoteRenamed"),
			taskNoticeCountDoing: t("sidecar.taskNotice.countDoing", { n: "{n}" }),
			taskNoticeCountWaiting: t("sidecar.taskNotice.countWaiting", { n: "{n}" }),
			taskNoticeCountDelegated: t("sidecar.taskNotice.countDelegated", { n: "{n}" }),
			taskNoticeCountTodo: t("sidecar.taskNotice.countTodo", { n: "{n}" }),
			taskNoticeCountSep: t("sidecar.taskNotice.countSep"),
			// The plain projection of an `outlineTasks` body (copy / legacy cards).
			outlineTaskTurnEndHeading: t("sidecar.taskNotice.turnEndHeading"),
			outlineTaskEditedHeading: t("sidecar.taskNotice.editedHeading", { n: "{n}" }),
			outlineTaskFinishedHeading: t("sidecar.taskNotice.finishedHeading", { n: "{n}" }),
			outlineTaskActivityHeading: t("sidecar.taskNotice.activityTitle", { n: "{n}" }),
			outlineTaskTeamHeading: t("sidecar.taskNotice.teamHeading", { n: "{n}" }),
			outlineTaskMore: t("sidecar.taskNotice.moreRow", { n: "{n}" }),
			// ── outline tool cards (`shared/pretext-layout/outline-tool-card.ts`) ─────────
			outlineSpaceOwnSession: t("outlineCard.spaceOwnSession"),
			outlineSpaceSession: t("outlineCard.spaceSession"),
			outlineSpaceProject: t("outlineCard.spaceProject"),
			outlineSpaceOwnPersonal: t("outlineCard.spaceOwnPersonal"),
			outlineSpacePersonal: t("outlineCard.spacePersonal"),
			outlineCommitLink: t("outlineCard.commitLink", { seq: "{seq}" }),
			outlineCommitShort: t("outlineCard.commitShort", { seq: "{seq}" }),
			outlineRawFold: t("outlineCard.rawFold"),
			outlineNoCheckbox: t("outlineCard.noCheckbox"),
			outlineAddedUnder: t("outlineCard.addedUnder", { n: "{n}" }),
			outlineAddedPages: t("outlineCard.addedPages", { n: "{n}" }),
			outlineAddedMore: t("outlineCard.addedMore", { n: "{n}" }),
			outlineMoved: t("outlineCard.moved"),
			outlineMovedToPage: t("outlineCard.movedToPage"),
			outlineReplaced: t("outlineCard.replaced"),
			outlineMerged: t("outlineCard.merged"),
			outlineDeleted: t("outlineCard.deleted"),
			outlineDeletedUnder: t("outlineCard.deletedUnder", { n: "{n}" }),
			outlineAssigned: t("outlineCard.assigned"),
			outlineUnassigned: t("outlineCard.unassigned"),
			outlineAliased: t("outlineCard.aliased"),
			outlineUnaliased: t("outlineCard.unaliased"),
			outlineHeld: t("outlineCard.held"),
			outlinePending: t("outlineCard.pending", { who: "{who}" }),
			outlinePendingNoWho: t("outlineCard.pendingNoWho"),
			outlineConfirmed: t("outlineCard.confirmed"),
			outlineConfirmedNoCommit: t("outlineCard.confirmedNoCommit"),
			outlineRejected: t("outlineCard.rejected"),
			outlineWithdrew: t("outlineCard.withdrew"),
			outlineMoreChanges: t("outlineCard.moreChanges", { n: "{n}" }),
			outlineAskRecommend: t("outlineCard.askRecommend", { option: "{option}" }),
			outlineAskWentAhead: t("outlineCard.askWentAhead"),
			outlineAskWithdrew: t("outlineCard.askWithdrew"),
			outlineAskRelayed: t("outlineCard.askRelayed"),
			outlineSumDone: t("outlineCard.sumDone", { title: "{title}" }),
			outlineSumDoing: t("outlineCard.sumDoing", { title: "{title}" }),
			outlineSumTodo: t("outlineCard.sumTodo", { title: "{title}" }),
			outlineSumCancelled: t("outlineCard.sumCancelled", { title: "{title}" }),
			outlineSumUnchecked: t("outlineCard.sumUnchecked", { title: "{title}" }),
			outlineSumAdded: t("outlineCard.sumAdded", { n: "{n}" }),
			outlineSumPages: t("outlineCard.sumPages", { n: "{n}" }),
			outlineSumReplaced: t("outlineCard.sumReplaced", { title: "{title}" }),
			outlineSumMoved: t("outlineCard.sumMoved", { title: "{title}" }),
			outlineSumDeleted: t("outlineCard.sumDeleted", { title: "{title}" }),
			outlineSumAssigned: t("outlineCard.sumAssigned", { title: "{title}" }),
			outlineSumAliased: t("outlineCard.sumAliased", { title: "{title}" }),
			outlineSumMore: t("outlineCard.sumMore", { n: "{n}" }),
			outlineSumConfirmed: t("outlineCard.sumConfirmed", { label: "{label}" }),
			outlineSumRejected: t("outlineCard.sumRejected", { label: "{label}" }),
			outlineSumWithdrewChange: t("outlineCard.sumWithdrewChange", { label: "{label}" }),
			outlineSumBlocks: t("outlineCard.sumBlocks", { n: "{n}" }),
			outlineSumAsOf: t("outlineCard.sumAsOf", { n: "{n}" }),
			outlineSumSpaces: t("outlineCard.sumSpaces"),
			outlineSumAllSpaces: t("outlineCard.sumAllSpaces"),
			outlineSumResults: t("outlineCard.sumResults", { n: "{n}" }),
			outlineSearchProcess: t("outlineCard.searchProcess"),
			outlineSumSearch: t("outlineCard.sumSearch"),
			outlineSumWithdraw: t("outlineCard.sumWithdraw", { n: "{n}" }),
			outlineSumRelayed: t("outlineCard.sumRelayed", { n: "{n}" }),
			outlineSumMoreTruncated: t("outlineCard.sumMoreTruncated"),
			outlineSumAsk: t("outlineCard.sumAsk"),
			outlineSumEdit: t("outlineCard.sumEdit"),
			outlineSumNoChange: t("outlineCard.sumNoChange", { what: "{what}" }),
			outlineSumRunning: t("outlineCard.sumRunning", { what: "{what}" }),
			outlineSumFailed: t("outlineCard.sumFailed", { what: "{what}" }),
			outlineSumHeld: t("outlineCard.sumHeld", { what: "{what}" }),
			outlineSumDecisionsFailed: t("outlineCard.sumDecisionsFailed", { n: "{n}" }),
			outlineSumAsOfTime: t("outlineCard.sumAsOfTime", { time: "{time}" }),
			outlineMoreQuestions: t("outlineCard.moreQuestions", { n: "{n}" }),
			outlineConfirmFailed: t("outlineCard.confirmFailed"),
			outlineRejectFailed: t("outlineCard.rejectFailed"),
			outlineUntitled: t("outlineCard.untitled"),
			outlineConfirming: t("outlineCard.confirming"),
			outlineRejecting: t("outlineCard.rejecting"),
			outlineMoreDecisions: t("outlineCard.moreDecisions", { n: "{n}" }),
			// ── answers to the session's questions (`task-notice.ts`, `outlineAnswers`) ──
			taskNoticeAnswersTitle: t("sidecar.taskNotice.answersTitle", { who: "{who}", n: "{n}" }),
			taskNoticeAnswersSomeone: t("sidecar.taskNotice.answersSomeone"),
			taskNoticeAnswerOption: t("sidecar.taskNotice.answerOption", {
				n: "{n}",
				option: "{option}",
			}),
			taskNoticeAnswerOptionBare: t("sidecar.taskNotice.answerOptionBare", { n: "{n}" }),
			taskNoticeAnswerText: t("sidecar.taskNotice.answerText", { text: "{text}" }),
			taskNoticeAnswerAdopted: t("sidecar.taskNotice.answerAdopted"),
			taskNoticeAnswerDiffers: t("sidecar.taskNotice.answerDiffers"),
			outlineAnswersHeading: t("sidecar.taskNotice.answersHeading", { who: "{who}", n: "{n}" }),
			outlineAnswersSomeone: t("sidecar.taskNotice.answersSomeone"),
			sidecarSourceOutlineAnswer: t("sidecar.sources.outline_answer"),
			contextViewOutlineTasks: t("sidecar.contextViews.outlineTasks"),
			contextViewOutlineBehavior: t("sidecar.contextViews.outlineBehavior"),
			sidecarSourceTutorialLesson: t("sidecar.sources.tutorial_lesson"),
			sidecarSourceTurnNudge: t("sidecar.sources.turn_nudge"),
			sidecarSourceBrokenCall: t("sidecar.sources.broken_call"),
			sidecarSourceContinuePrompt: t("sidecar.sources.continue_prompt"),
			sidecarSourceWorkspaceChanged: t("sidecar.sources.workspace_changed"),
			sidecarSourceMediaOmitted: t("sidecar.sources.media_omitted"),
			sidecarSourceContextUpdate: t("sidecar.sources.context_update"),
		}),
		[t, tCommon],
	);

	const renderLabels = useMemo<VListRenderLabels>(() => {
		const permission = {
			executionTarget: t("executionTarget"),
			executionTargetLocal: t("executionTargetLocal"),
			planEdited: t("planEdited"),
			feedbackPlaceholder: t("feedbackPlaceholder"),
			unavailable: t("permissionActionsUnavailable"),
			allow: tCommon("allow"),
			deny: tCommon("deny"),
		};
		// Shared by the tool card header, the grouped header's tooltip, and both
		// subagent timing slots — the same keys the chunked ToolTimingArea reads, so
		// the two paths cannot word the breakdown differently.
		const timing: VListTimingLabels = {
			title: t("toolCallInspector.timing.title"),
			started: t("toolCallInspector.timing.started"),
			streamStarted: t("toolCallInspector.timing.streamStarted"),
			streamCompleted: t("toolCallInspector.timing.streamCompleted"),
			permissionStarted: t("toolCallInspector.timing.permissionStarted"),
			executionStarted: t("toolCallInspector.timing.executionStarted"),
			completed: t("toolCallInspector.timing.completed"),
			total: t("toolCallInspector.timing.total", { duration: DURATION_PLACEHOLDER }),
			permissionWait: t("toolCallInspector.timing.permissionWait", {
				duration: DURATION_PLACEHOLDER,
			}),
			streaming: t("toolCallInspector.timing.streaming", { duration: DURATION_PLACEHOLDER }),
			wait: t("toolCallInspector.timing.wait", { duration: DURATION_PLACEHOLDER }),
			executionSpan: t("toolCallInspector.timing.executionSpan", {
				duration: DURATION_PLACEHOLDER,
			}),
			execution: t("toolCallInspector.timing.execution", { duration: DURATION_PLACEHOLDER }),
			startedAt: t("toolStartedAt", { time: TIME_PLACEHOLDER }),
			timeoutSeconds: t("timeoutSeconds"),
			timeoutUpdate: t("timeoutUpdate"),
		};
		// Shared by the folded trace row and the subagent card's recent-call rows: they
		// draw the SAME glyph from the SAME shared rule, so one bundle. `awaiting` has
		// no shimmer counterpart, which makes this the only accessible name a row
		// waiting on a person gets.
		const statusMark: Record<ToolRowStatusMark, string> = {
			running: t("traceRowMark.running"),
			queued: t("traceRowMark.queued"),
			reflecting: t("status_reflecting"),
			awaiting: t("traceRowMark.awaiting"),
			failed: t("traceRowMark.failed"),
			cancelled: t("traceRowMark.cancelled"),
		};
		return {
			textPreview: {
				expand: t("textPreview.expand"),
				collapse: t("textPreview.collapse"),
				loading: t("textPreview.loading"),
				loadFailed: t("textPreview.loadFailed"),
			},
			reasoning: {
				reasoning: t("reasoning"),
				thinking: t("thinking"),
				countLabel: (stepCount: number) => t("reasoningSteps", { count: stepCount }),
				charsLabel: (formatted: string) => t("reasoningChars", { formatted }),
				translationLabel: t("showOriginal"),
				originalLabel: t("showTranslated"),
			},
			toolCall: {
				input: tCommon("input"),
				output: tCommon("output"),
				remote: t("toolCallRemoteBadge"),
				// The SAME wording the subagent card's own button uses — opening the
				// awaited child is the same action from a different card.
				openSession: t("openFullSubagentSession"),
				// The raw `_planFile` path lives in the measured detail (shared/ has no
				// i18n), so inject the template with a literal placeholder and let the
				// render layer substitute the path — same trick as COUNT_PLACEHOLDER.
				planSource: t("planSourceFile", { file: "{file}" }),
				// Multi-part details label each section by a semantic id; this is the
				// one place those ids become words.
				sections: {
					input: tCommon("input"),
					output: tCommon("output"),
					command: t("toolSectionCommand"),
					message: t("toolSectionMessage"),
					delivery: t("toolSectionDelivery"),
					reply: t("toolSectionReply"),
					result: t("toolSectionResult"),
					rule: t("pipelineRule"),
					captured: t("pipelineCapturedAliases"),
					files: t("toolSkillFiles"),
					plan: t("plan"),
					error: t("toolSectionError"),
				},
				download: tCommon("download"),
				// The share card's OWN words, not the generic "copy"/"copied": the button
				// hands over a link, and the chunked card has always said so. This is the
				// exact key pair it used, so the wording survives the renderer swap.
				copy: t("shareFile.copyLink"),
				copied: t("shareFile.linkCopied"),
				terminate: t("terminateProcess"),
				// `{count}` stays literal: the render layer substitutes the per-body
				// hidden row count — same trick as COUNT_PLACEHOLDER above.
				tasksEmpty: t("spec.tasksEmpty"),
				timing,
				permission,
				// The takeover BUTTON and the live progress text are render-side chrome;
				// the notice's text ROWS are measured and come through adapterLabels.
				reflection: {
					takeOver: t("manualTakeoverReflection"),
					thinking: t("reflectionThinking"),
					thinkingChars: (chars: number) => t("reflectionThinkingChars", { count: chars }),
					outputChars: (chars: number) => t("reflectionOutputChars", { count: chars }),
				},
				planTree: {
					overview: (count: number) => t("outlinePlan.tree.overview", { count }),
					overviewAll: (count: number) => t("outlinePlan.tree.overviewAll", { count }),
					expandAll: t("outlinePlan.tree.expandAll"),
					collapseAll: t("outlinePlan.tree.collapseAll"),
					expand: t("outlinePlan.tree.expand"),
					collapse: t("outlinePlan.tree.collapse"),
					altHint: t("outlinePlan.tree.altHint"),
					subtree: (title: string) => t("outlinePlan.tree.subtree", { title }),
					subtreeExpand: t("outlinePlan.tree.subtreeExpand"),
					subtreeCollapse: t("outlinePlan.tree.subtreeCollapse"),
					showInside: t("outlinePlan.tree.showInside"),
					showWhole: t("outlinePlan.tree.showWhole"),
					showLess: t("outlinePlan.tree.showLess"),
					more: (count: number) => t("outlinePlan.tree.more", { count }),
					status: {
						todo: t("sidecar.taskNotice.statusTodo"),
						doing: t("sidecar.taskNotice.statusDoing"),
						done: t("sidecar.taskNotice.statusDone"),
						cancelled: t("sidecar.taskNotice.statusCancelled"),
					},
				},
			},
			toolCallGroup: {
				label: t("toolCalls"),
				statusLabel: t("toolCallGroupStatusPending"),
			},
			trace: {
				hideEarlier: t("reasoningHideEarlier"),
				showEarlier: (hiddenCount: number) => t("reasoningShowEarlier", { count: hiddenCount }),
				// Size prefix of a live reasoning row's scrolling tail. Reuses the same
				// `reasoningChars` string the L3+ collapsed reasoning header shows, so one
				// concept is worded identically at every level.
				liveTailChars: (formatted: string) => t("reasoningChars", { formatted }),
				// A live reasoning row that has opened but carries no text yet.
				reasoningPending: t("reasoningPending"),
				reasoningEmpty: t("reasoningEmpty"),
				showTranslated: t("showTranslated"),
				// Same bundle the tool card and the subagent card use: a folded row now
				// carries its own duration + lifecycle popover.
				timing,
				// Names for the five shimmer states, so the row's state is not colour-only.
				shimmerState: {
					streaming: t("traceRowState.streaming"),
					reflecting: t("traceRowState.reflecting"),
					running: t("traceRowState.running"),
					queued: t("traceRowState.queued"),
					queued_out: t("traceRowState.queued_out"),
					success: t("traceRowState.success"),
					failed: t("traceRowState.failed"),
				},
				statusMark,
			},
			subagent: {
				recentCalls: t("subagentRecentCalls"),
				noCalls: t("subagentNoCalls"),
				openSession: t("openFullSubagentSession"),
				prompt: t("subagentPrompt"),
				pendingTitle: t("subagentWaitingPermissionTitle"),
				waitingBadge: t("subagentNestedAwaiting"),
				starting: t("subagentStarting"),
				result: t("subagentResult"),
				emptyDetail: t("subagentEmptyDetail"),
				statuses: {
					running: t("backgroundTasks.statusRunning"),
					continued: t("backgroundTasks.statusContinued"),
					child_running: t("subagentHelpersRunning"),
					taken_over: t("subagentTakenOver"),
					paused: t("backgroundTasks.statusPaused"),
					completed: t("backgroundTasks.statusCompleted"),
					failed: t("backgroundTasks.statusFailed"),
					cancelled: t("backgroundTasks.statusCancelled"),
					timeout: t("backgroundTasks.statusTimeout"),
				},
				launchStarted: t("subagentLaunchStarted"),
				launchFailed: t("subagentLaunchFailed"),
				delegatedTask: t("subagentDelegatedTask", { title: "{title}" }),
				lateBadge: t("subagentLateBadge"),
				lateReasons: {
					taken_over: t("subagentLateReason.taken_over"),
					redelegated: t("subagentLateReason.redelegated"),
					reclaimed: t("subagentLateReason.reclaimed"),
					ended: t("subagentLateReason.ended"),
					reopened: t("subagentLateReason.reopened"),
					gone: t("subagentLateReason.gone"),
					late: t("subagentLateReason.late"),
				},
				followParent: t("followParent"),
				followTooltip: t("inheritance.followTooltip"),
				// Placeholders stay literal so the card can substitute per-badge values.
				fallbackReason: t("inheritance.fallbackReason", {
					parentModel: "{parentModel}",
					pool: "{pool}",
				}),
				fileChanges: t("subagentChangedFiles"),
				linesNotMeasured: t("subagentLinesNotMeasured"),
				moreFiles: t("subagentMoreFiles"),
				shellTouched: t("subagentShellTouched"),
				outsideWorkspace: t("subagentOutsideWorkspace"),
				fileChangeLegacy: t("subagentFileChangesLegacy"),
				fileChangeLegacyBadge: t("subagentFileChangesLegacyBadge"),
				fileChangeWindow: t("subagentFileChangesWindow"),
				unknownDevice: t("subagentFileChangesUnknownDevice"),
				unknownWorkspace: t("subagentFileChangesUnknownWorkspace"),
				unknownCoverage: t("subagentFileChangesUnknownCoverage"),
				unmeasuredChanges: t("subagentFileChangesUnmeasured"),
				countsTruncated: t("subagentFileChangesTruncated"),
				fileEdits: t("subagentFileChangesEdits"),
				collapseFiles: t("subagentFileChangesCollapse"),
				nestedTitle: t("subagentNestedTitle"),
				nestedMore: t("subagentNestedMore"),
				nestedAwaiting: t("subagentNestedAwaiting"),
				timing,
				statusMark,
			},
			permission,
			askUserQuestion: {
				submit: t("submitAnswer"),
				skip: t("skipQuestion"),
				answered: t("answered"),
				countdown: t("questionAutoAnswerSoon"),
				customPlaceholder: t("typeCustomAnswer"),
			},
			askInPassing: {
				hint: t("askInPassing_hint"),
				placeholder: t("askInPassing_placeholder"),
				confirm: t("askInPassing_confirm"),
				cancel: t("askInPassing_cancel"),
				resolvedLabel: t("askInPassing_resolvedLabel"),
			},
			planCard: t("perm_plan"),
		};
	}, [t, tCommon]);

	return useMemo(() => ({ adapterLabels, renderLabels }), [adapterLabels, renderLabels]);
}

/**
 * Resolve the per-kind render `labels` value for an element kind, or undefined
 * when that kind draws no chrome of its own. Pure so the mapping stays testable
 * and the two call sites (stable rows + streaming tail) cannot drift.
 */
export function renderLabelsForKind(kind: string, labels: VListRenderLabels): unknown | undefined {
	switch (kind) {
		case "reasoning":
			return labels.reasoning;
		case "auxiliary-content":
		case "tool-call":
			return labels.toolCall;
		case "activity-trace":
		case "reasoning-steps":
			return labels.trace;
		case "subagent-card":
			return labels.subagent;
		case "inline-permission":
			return labels.permission;
		case "ask-user-question":
			return labels.askUserQuestion;
		case "ask-in-passing":
			return labels.askInPassing;
		default:
			return undefined;
	}
}

/** `teamTool_<labelKey>` entries for `getSummary`'s Team branch (see `@shared/team-tool-actions`). */
function teamToolSummaryLabels(t: (key: string, values?: Record<string, unknown>) => string) {
	const labels: Record<string, string> = {};
	for (const action of TEAM_TOOL_ACTION_KEYS) {
		const key = teamToolLabelKey(action);
		labels[`teamTool_${key}`] = t(`teamTool.${key}`);
	}
	labels.teamTool_other = t("teamTool.other");
	labels.teamTool_reviewClear = t("teamTool.reviewClear");
	labels.teamTool_reviewBlocker = t("teamTool.reviewBlocker");
	labels.teamTool_minutes = t("teamTool.minutes", { count: COUNT_PLACEHOLDER });
	return labels;
}
