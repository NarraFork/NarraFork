import { resolve } from "node:path";
import { readQueryFirst } from "@server/db/worker-read";
import { providerWaitKind, quotaExhaustedCode } from "@shared/agent-protocol/quota-exhausted";
import { bufferedRowMode, resolveBufferQueueMode } from "@shared/buffer-queue-mode";
import { serializeCatalogErrorMessage } from "@shared/error-catalog";
import { fileReferenceMessageForDisplay, type FileReferenceSnapshot } from "@shared/file-reference";
import { resolveMcpLoadingMode } from "@shared/mcp-loading-mode";
import {
	type MediaContentBlock,
	type MediaRef,
	mediaRefToContentBlock,
	type NativeMediaFallbackWarning,
} from "@shared/media-attachments";
import { formatOriginLabel } from "@shared/message-origin";
import { FOLLOW_PARENT_MODEL } from "@shared/model-inheritance";
import { SCRIPT_TOOL_NAME } from "@shared/nested-tool-call";
import { serializeWorkspaceContext } from "@shared/workspace-context";
import { eq } from "drizzle-orm";
import { db } from "../../db";
import { narrators } from "../../db/schema";
import { resolveProviderAndModel } from "../../lib/agent";
import { analyzeShellCommand } from "../../lib/agent/bash-analyze";
import { type DeviceSummary, LOCAL_DEVICE_ID } from "../../lib/agent/execution/backend";
import { projectFileReferenceText } from "../../lib/agent/file-reference-projection";
import {
	acknowledgePipelineExitConfirmation,
	clearPipelineStateIfActive,
} from "../../lib/agent/pipeline-state";
import { usageInCurrentWindow } from "../../lib/agent/request-context-window";
import { detectShell } from "../../lib/agent/shell";
import { toolRegistry } from "../../lib/agent/tool-registry";
import {
	getMissingWorkingDirectoryRecovery,
	REVIEW_READ_ONLY_BASH_DESCRIPTION,
	SHELL_TOOL_NAME,
} from "../../lib/agent/tools/bash";
import { clearBehaviorFenceEditGrant } from "../../lib/agent/tools/behavior-fence-grant";
import { PLAN_DECISION_TOOLS } from "../../lib/agent/tools/exit-plan-reflection";
import { KNOWLEDGE_KIND_DENY_CORE, OPTIONAL_TOOLS } from "../../lib/agent/tools/index";
import { OUTLINE_ASK_TOOL, OUTLINE_EDIT_TOOL } from "../../lib/agent/tools/outline-names";
import { buildSkillsContext } from "../../lib/agent/tools/skill";
import { STEPS_TOOL } from "../../lib/agent/tools/steps-name";
import { buildSubagentModelContext } from "../../lib/agent/tools/task";
import { TEAM_TOOL_NAME } from "../../lib/agent/tools/team";
import type { ToolDefinition } from "../../lib/agent/types";
import { buildAttachedFilesHint } from "../../lib/attached-files";
import { normalizeBooleanOverride, resolveBooleanOverride } from "../../lib/boolean-override";
import { queueContextCharacterRefresh } from "../../lib/context-characters";
import { dbBusyErrorFrom } from "../../lib/db-busy";
import { withDbRetry, withRunDbRetry } from "../../lib/db-resilience";
import { resolveInjectedDevices } from "../../lib/device-injection-trait";
import { stallTimeBetween } from "../../lib/event-loop-monitor";
import { logger } from "../../lib/logger";
import { isMcpToolReconnecting } from "../../lib/mcp/tool-bridge";
import { fastModeTierForRequest } from "../../lib/model-fast-mode";
import {
	historyPreparationFailure,
	ModelHistoryPreparation,
} from "../../lib/model-history-preparation";
import {
	formatSubagentModelRestrictionDescription,
	getBlockedSkills,
	getDisabledToolSet,
} from "../../lib/narrator-custom-traits";
import {
	isBotNarrator,
	isPlanModeTrait,
	isTeamNarrator,
	narratorCodexLineage,
	narratorPromptCacheKey,
	narratorStickySessionSeed,
	redactDraftTraits,
	userSendChannel,
} from "../../lib/narrator-utils";
import { nugAvailabilityPoller } from "../../lib/nug-availability-poller";
import { resolveKnownUnavailableNugModel } from "../../lib/nug-model-availability";
import { markNugCachedModelUnavailable } from "../../lib/nug-model-cache";
import { resolveEffectiveRelaxedPlan } from "../../lib/permission-modes";
import {
	getBotModePrompt,
	getCoordinatorBriefSection,
	getSubagentCommunicationHint,
	getTeamBriefSection,
	getTeamLeadPrompt,
	getToolMessage,
	getToolMessageWithParams,
	type Locale,
} from "../../lib/prompt-i18n";
import { MAX_QUOTA_WAITS_PER_RUN, waitForQuotaReset } from "../../lib/provider-quota-wait";
import { policySourceIdOf, type RuntimeSourceRow } from "../../lib/runtime-source";
import {
	getSearchExecutionScope,
	SearchExecutionBudgetExceededError,
} from "../../lib/search/execution-scope";
import { shouldUseNativeSearch } from "../../lib/search/native";
import { hasUsableFunctionSearchChannelFor } from "../../lib/search/router";
import {
	contextThresholdsForWindow,
	FOLLOW_DEFAULT_MODEL,
	getAutoCompactKeepPairs,
	getContextThresholds,
	getSettingsRevision,
	isAnthropicProvider,
	isAutoSourceAvailable,
	resolveCodeMode,
	resolveDefaultReasoningEffort,
	resolveEffectiveModel,
	resolveProvider,
	settings,
	subscribeSettingsChanges,
	usesStatefulModel,
} from "../../lib/settings";
import { sideCarBodyWithText } from "../../lib/sidecar-templates";
import type { ResolvedTraitsResult } from "../../lib/trait-resolution";
import type { ImageRef, PersistedUserImageBlock, TextFileRef } from "../../lib/uploads";
import {
	getImagePath,
	imageRefToContentBlock,
	imageToBase64,
	saveTextFileToWorktree,
} from "../../lib/uploads";
import { broadcastToNarrator, getNarratorConnections } from "../../websocket/narrator-ws";
import { consumeAgentMessageHistory, isLastModelInputMailbox } from "../agent-message-delivery";
import {
	claimInboxHead,
	hasInboxKind,
	persistClaimedUserInput,
	releaseInboxClaim,
} from "../agent-runtime/inbox";
import type { ExecutionOwner, RunControl } from "../agent-runtime/ownership";
import { getRuntimeQueuePort } from "../agent-runtime/runtime-queue-port";
import { isDeviceReconnecting } from "../device-connection-service";
import { getAgentFileReferenceContext } from "../file-reference-context";
import { getStatusSummaryCached, markStatusDirty, peekStatusSummary } from "../git-status-cache";
import { classifyGitToolRefresh, GitToolRefreshQueue } from "../git-tool-refresh-policy";
import { injectionKey, knowledgeInjection } from "../knowledge-injection";
import { knowledgeInjectionReads, knowledgeService } from "../knowledge-service";
import {
	cleanupBufferedTextFilesAsync,
	getBufferedMessagesAsync,
	mailboxInputRequiresFreshTurn,
	mailboxPersonalInputUserId,
	mailboxStartsHumanTurn,
	projectMailboxUserMessage,
	restoreBufferedMessage,
	takeBufferedMessageForIndependentCommand,
	toBufferSummary,
} from "../narrator-buffer";
import { runCustomCompact, runPlanCompact } from "../narrator-compact";
import { writeNarratorContextBlobsSync } from "../narrator-context-blobs";
import {
	flushNarratorContextUsage,
	freezeNarratorContextComposition,
} from "../narrator-context-composition";
import {
	adoptPersistedConversationIdentity,
	ensureConversationIdentityPersisted,
	isConversationIdentityChanged,
} from "../narrator-conversation-identity";
import { currentCompactMessageId } from "../narrator-epochs";
import {
	clearStreamingSnapshot,
	CriticalEventPersistenceError,
	type EventHandlerContext,
	type EventHooks,
	persistDetachedToolResult,
	processEvent,
} from "../narrator-event-handler";
import { executeAgentLoop, type ExecuteLoopResult } from "../narrator-executor";
import { resolveNarratorFastMode } from "../narrator-fast-mode";
import { deliverInjection } from "../narrator-injection";
import { isFirstUserTurn } from "../narrator-message-count";
import { handlePermission } from "../narrator-permission";
import { narratorPersistence } from "../narrator-persistence";
import {
	commitPreparedEnterPlanModeResult,
	exitNarratorPlanMode,
	prepareNarratorPlanMode,
} from "../narrator-plan-mode";
import { taskSectionFor } from "../narrator-prompt";
import {
	getContextOverflowFailureError,
	getFirstTokenTimeoutMs,
	getMaxTransientRetries,
	getPipelineUnusedToolCallThreshold,
	getRetryBackoffCeilMs,
	getSilentToolCallThreshold,
	handleContextOverflow,
	handleTransientError,
	MAX_CONTEXT_OVERFLOW_RETRIES,
	resetContextOverflowRetriesAfterProgress,
} from "../narrator-recovery";
import { handleBashCommand, narratorService } from "../narrator-service";
import {
	abortPendingBufferedGuidance,
	accountRequestTokenUsage,
	accountTokenUsageForTurn,
	applyRuntimeModel,
	applySessionDefaultDevice,
	buildContextManagementHooks,
	buildSystemPrompt,
	cleanupPartialMessage,
	completeOrphanedToolCalls,
	consumeBufferedSoftStopRequest,
	consumeQuestionAnswerModelReceipts,
	decideOutlineTurnEndNote,
	deliverOutlineTurnEndNote,
	drainAndPersistPendingInjections,
	drainInjectionsIntoHistory,
	ensureSkillCacheFreshForActiveNarrator,
	executeQueuedGoalCommand,
	filterOAuthSessionDevices,
	finalizeInterruptedRun,
	finalizeOrCleanupPartialMessage,
	inheritedModelRuntime,
	maybeStartContinuation,
	parseQueuedGoalCommand,
	parseQueuedNewCommand,
	prepareOutlineRun,
	questionAnswersMatchRecallScope,
	rearmCutInSoftStopBeforeContinuing,
	resolveSessionDevices,
	setNarratorDefaultDevice,
	settleNarratorRuntimeModel,
	startIndependentQueuedNewCommand,
	updateNarratorModel,
	urgentActivitySignal,
} from "../narrator-session";
import type { ActiveNarrator, BufferedMessage } from "../narrator-session-state";
import {
	activeNarrators,
	clearActiveHistoryCompactPending,
	clearPlanModePromptRebuild,
	compactLocks,
	discardUnsavedStop,
	hasNarratorRuntimeClaim,
	hasPendingHistoryCompact,
	isNarratorRevertAdmissionBlocked,
	knowledgeInjectionCycleStates,
	pendingFeedback,
	pendingPermissions,
	pendingPlanApprover,
	pendingPlanApproverSource,
	pendingPlanCompact,
	pendingPlanDiff,
	planModeAskedOnce,
	prepareRuntimeModelObservation,
	withNarratorMutationAdmission,
} from "../narrator-session-state";
import { clearAliasRegistry, clearTeamFileChanges } from "../narrator-subagent";
import { generateAndSetTitle } from "../narrator-title";
import { abandonSessionTreeSnapshots } from "../narrator-tree-snapshot-hooks";
import {
	endTurnForRuntime,
	restrictCrossRecallForTurn,
	startTurnForRuntime,
} from "../narrator-turns";
import { nestedCallHooks } from "../nested-tool-calls";
import { assertOAuthNarratorRuntimeActive } from "../oauth-narrator-runtime-policy";
import {
	keepOutlineTaskLeases,
	type OutlineLeaseKeeper,
	outlinePersonHourRunning,
} from "../outline/lease-keeper";
import { resolvePlanApprovalAttribution } from "../plan-approval-attribution";
import {
	omitMediaFromOversizedRequest,
	REQUEST_BODY_TOO_LARGE,
} from "../request-too-large-recovery";
import { isMcpToolAllowedForNarrator, runtimeToolFilter } from "../subagent-tools";
import { resolveTaskBackend, type TaskBackend, taskSourceForNarrator } from "../task-source";
import { writeTeamStatusAtPass } from "../teams/team-status";
import { buildFinalToolStartAuthorization } from "../tool-final-start-authorization";
import { mcpToolMarker, parseMcpServerMarker, parseMcpToolMarker } from "../tool-load-markers";
import { resolveNarratorCapabilities } from "../trait-layer-service";
import { buildTreeSnapshotExecutionHooks } from "../tree-snapshot-loop-hooks";
import {
	computeContinuationStallState,
	createSpecContinuationState,
	interruptionContinuationLabel,
	MAX_TURN_INTERRUPTION_RETRIES,
	shouldResumeAfterCompact,
} from "../turn-continuation-decisions";
import {
	bindCheckpointGateActor,
	checkpointStopForRun,
	registerNarratorLoop,
	waitForRestartBeforeFailure,
} from "../update-coordinator";
import { trackCommunicationWork } from "./async-work";
import { autoForcedSwitchTarget, MAX_AUTO_SWITCHES_PER_RUN } from "./auto-forced-switch";
import { type CheckpointStop, isCheckpointStop } from "./checkpoint-stop";
import { createRuntimeEventContext, createRuntimeMessageWriters } from "./context";
import { remindOfScheduledRuns } from "./dispatch-receipts";
import { createRuntimeFinalizationReads } from "./finalization-reads";
import { buildRuntimeHistory, questionModelReceipts } from "./history";
import { createRuntimeRunState, type RuntimeRunOutcome } from "./input";
import { waitForModelAvailabilityOrChange } from "./model-availability-wait";
import { hasPendingSessionWake } from "./pending-wake";
import {
	applyPlanApproval,
	dropDeferredPlanApproval,
	runDeferredPlanApproval,
} from "./plan-approval-restart";
import {
	isRuntimeToolAllowed,
	runtimeInteractionHint,
	type RuntimePolicy,
	runtimeWatchTargets,
} from "./policy";
import { preparePrefixRequest, type RequestModelIdentity } from "./prepare-prefix-request";
import { startSubagentModelUnavailableNotification } from "./subagent-model-unavailable-notify";
import type { RuntimeRecoveryState, RuntimeRecoveryTransition } from "./transition";
import { selectRuntimeInterruption, selectRuntimeRecovery } from "./transition";

/**
 * Where a narrator's file-mutating tool calls should be git-tracked, or null.
 *
 * Narrators track their cwd, but only a local Git repo — gitService spawns local
 * git, so a remote device would report the host's state. Evaluated per tool call rather than
 * per session so a mid-session cwd switch re-evaluates `_isInGitRepo`.
 *
 * Known gap: `_isInGitRepo` is probed at session creation and cwd switches
 * only, so a `git init` inside the current directory activates the push path
 * no sooner than the next session/cwd change; the client-side `not_git`
 * workspace re-probe interval covers the bar in the meantime.
 */
export function gitTrackPathForSession(
	session: Pick<ActiveNarrator, "_isInGitRepo" | "_defaultDeviceId" | "cwd">,
): string | null {
	if (
		session._isInGitRepo === true &&
		(session._defaultDeviceId ?? LOCAL_DEVICE_ID) === LOCAL_DEVICE_ID
	)
		return session.cwd;
	return null;
}

/** Return whether a completed Bash input contains a parsed Git command. */
export async function isGitCommandToolResult(
	toolName: string,
	input: Record<string, unknown> | undefined,
	cwd: string,
): Promise<boolean> {
	if (toolName !== SHELL_TOOL_NAME || !input) return false;
	const command = typeof input.command === "string" ? input.command : "";
	if (!command || !/\bgit\b/.test(command)) return false;
	const analysis = await analyzeShellCommand(command, cwd, detectShell().type);
	return analysis.commands.some((item) => item.tokens[0] === "git");
}

export interface RetryEffectContext {
	narratorId: string;
	locale: Locale;
	signal: AbortSignal;
	/** Finalizes only this pass's partial message, returning whether tool history was retained. */
	finalizePartial(): Promise<boolean>;
}

export type RetryEffectOutcome =
	| { kind: "aborted" }
	| { kind: "failed"; error: string }
	| { kind: "replay"; keptPartial: boolean; resetUpstreamSession: true };

/**
 * Shared retry effect. No identity branch and no host retry/next-pass callback:
 * the bounded wait, cancellation precedence and replay outcome are decided here.
 * The caller applies the returned input/history invalidation to its pass context.
 */
export async function executeRuntimeRetry(
	state: RuntimeRecoveryState,
	transition: Extract<RuntimeRecoveryTransition, { kind: "backoff" | "retry-exhausted" }>,
	context: RetryEffectContext,
): Promise<RetryEffectOutcome> {
	if (context.signal.aborted) return { kind: "aborted" };
	if (transition.kind === "retry-exhausted") {
		await context.finalizePartial();
		return context.signal.aborted
			? { kind: "aborted" }
			: { kind: "failed", error: transition.error };
	}
	state.transientRetries = transition.retryCount;
	const { shouldRetry } = await handleTransientError({
		narratorId: context.narratorId,
		error: transition.error,
		retryCount: transition.retryCount,
		maxRetries: transition.maxRetries,
		signal: context.signal,
	});
	if (context.signal.aborted) return { kind: "aborted" };
	const keptPartial = await context.finalizePartial();
	if (context.signal.aborted) return { kind: "aborted" };
	return shouldRetry
		? { kind: "replay", keptPartial, resetUpstreamSession: true }
		: { kind: "failed", error: transition.error };
}

/**
 * What a pass reads of its narrator at its start: identity, model choice and the per-session
 * overrides it resolves once per pass. Not the prompt or compaction summary (the prefix builder
 * reads those per request) nor the usage snapshot, workspace context or other wide columns.
 * Re-read every pass, so a settings change applies from the next one.
 */
export const PASS_NARRATOR_COLUMNS = {
	type: true,
	traits: true,
	title: true,
	parentNarratorId: true,
	isAskInPassing: true,
	askInPassingGroupId: true,
	model: true,
	reasoningEffort: true,
	policySourceNarratorId: true,
	runtimeRegistrationJson: true,
	permissionMode: true,
	previousPermissionMode: true,
	relaxedPlan: true,
	planReflectionAutoApproveOverride: true,
	codeModeOverride: true,
	behaviorFenceIntervalOverride: true,
	behaviorFenceAttachOverride: true,
	tasksReminderIntervalOverride: true,
} as const;

/**
 * What the prefix builder reads of its narrator before every provider request: the stored
 * prompt and compaction summary, and what {@link runtimeBasePrompt}, `userSendChannel` and
 * `teamBriefForSession` decide from. Fresh per request, so an edited prompt or a plan-mode
 * change reaches the very next request.
 */
export const PREFIX_NARRATOR_COLUMNS = {
	type: true,
	traits: true,
	aclRootNarratorId: true,
	systemPrompt: true,
	contextSummary: true,
	permissionMode: true,
	relaxedPlan: true,
} as const;

/**
 * The session’s stored base prompt plus communication and capability rules for its role.
 * A bot's channel is a relation too: its audience reads only what it sends them, so
 * the protocol follows the persona rather than replacing it.
 */
export function runtimeBasePrompt(
	row: RuntimeSourceRow & { type?: string; systemPrompt: string | null; traits?: unknown },
	locale: Locale,
	policy: RuntimePolicy,
	/**
	 * The team brief of a team subagent or of a team coordinator (`teamBriefForSession`), read for
	 * this request.
	 */
	teamBrief?: string | null,
): string | null {
	const base = row.systemPrompt ?? settings.agent.defaultSystemPrompt ?? null;
	const sections: string[] = [];
	if (isBotNarrator(row.traits)) sections.push(getBotModePrompt(locale));
	// A team coordinator's duties are a protocol like the bot's: after its own prompt.
	const coordinator = isTeamNarrator(row.traits) && row.type !== "subagent";
	if (isTeamNarrator(row.traits)) sections.push(getTeamLeadPrompt(locale));
	// The team's shared rules follow every team subagent's own prompt (both levels), and the
	// brief alone follows the coordinator's duties (P4: no longer repeated in its team status).
	const brief = coordinator
		? getCoordinatorBriefSection(locale, teamBrief ?? null)
		: getTeamBriefSection(locale, teamBrief ?? null);
	if (brief) sections.push(brief);
	if (row.type === "subagent") sections.push(getSubagentCommunicationHint(locale));
	const interaction = runtimeInteractionHint(policy, locale);
	if (interaction) sections.push(interaction);
	if (sections.length === 0) return base;
	return [base, sections.join("\n")].filter(Boolean).join("\n\n");
}

function hasPostgresRuntime(): boolean {
	// The selector is fail-closed: explicit PostgreSQL without a bound queue throws
	// instead of allowing any SQLite proxy query below to run.
	return getRuntimeQueuePort() !== undefined;
}

export async function runAgentLoopUnlocked(
	active: ActiveNarrator,
	owner: ExecutionOwner,
	text: string,
	images?: ImageRef[],
	/** Live relationship state of this run; absent for a bare session run in tests. */
	run?: RunControl,
	/** An accepted `/bash` pre-command the runtime runs (and owns) before the first pass. */
	prePromptBashCommand?: string,
	media?: MediaRef[],
): Promise<RuntimeRunOutcome> {
	const { narratorId, locale } = active;
	const getReplyContext = () => ({
		locale: active.locale,
		replyInUserLanguage: active._replyInUserLanguage ?? false,
	});
	const runState = createRuntimeRunState(
		{ kind: "current", text, images, media },
		prePromptBashCommand,
	);
	const mediaFallbackWarningKeys = new Set<string>();
	const subagentModelUnavailableNotifiedKeys = new Set<string>();
	const newMediaFallbackWarnings = (warnings: NativeMediaFallbackWarning[]) =>
		warnings.filter((warning) => {
			const key = JSON.stringify([warning.model, warning.uploadNarratorId, warning.mediaId]);
			if (mediaFallbackWarningKeys.has(key)) return false;
			mediaFallbackWarningKeys.add(key);
			return true;
		});
	const continuationState = createSpecContinuationState();
	let abortedBeforeCleanup: boolean | undefined;
	let isSubagent = false;
	let separateHumanInput = false;
	// A person's message started this run or joined it (outline: such a run keeps the session's
	// unfinished team tasks for a while; one the system started gives them back when it ends).
	// Said by the run's entry point, never read off the input (a Retry or a Continue carries no
	// text): unset is a person. A person's queued message taken up later makes it theirs too, and
	// so does a person acting inside it (`_runPersonActed`: a permission, a plan, a question
	// resolved, an asynchronous answer taken up).
	let personSpoke = active._runInitiatedBy !== "system";
	const runForTaskId = active._runForTaskId ?? null;
	active._runInitiatedBy = undefined;
	active._runForTaskId = undefined;
	active._runPersonActed = false;
	const personRun = () => personSpoke || active._runPersonActed === true;
	/** What the finalizer restarts the session for, and what will wake it when it finishes. */
	const workPendingAtEnd = (): Promise<boolean> => hasPendingSessionWake(narratorId);
	let checkpointPause: CheckpointStop | undefined;
	const checkpointIdentity = run?.logicalRunId
		? { narratorId, logicalRunId: run.logicalRunId, executionEpoch: owner.epoch }
		: undefined;
	const rethrowCheckpointPause = (error: unknown): void => {
		if (isCheckpointStop(error) && checkpointIdentity && !run?.cancel.signal.aborted) {
			const own = checkpointStopForRun(checkpointIdentity);
			if (own?.updateEpoch === error.updateEpoch) {
				own.cleanupFailure = error.cleanupFailure;
				checkpointPause = own;
				if (run) run.checkpointStop = own;
				throw own;
			}
		}
	};
	let terminalStatus: RuntimeRunOutcome["terminalStatus"];
	// The run becomes idle only after its terminal transaction.
	const restingStatus = () => (run ? ("working" as const) : ("idle" as const));

	// Keep the machine-readable failure with the outcome; finalization happens only
	// after the terminal transaction and must not reconstruct it from display text.
	const updateTerminalStatus = (status: NonNullable<RuntimeRunOutcome["terminalStatus"]>) => {
		terminalStatus = status;
		return narratorService.updateStatus(narratorId, restingStatus(), status);
	};

	// Final guard against concurrent loops on the same ActiveNarrator. ensureNarrator
	// reuses the same `active` object while it is alive, so a second runAgentLoop call
	// here would otherwise drive a second `while (active.alive)` loop over shared state
	// (abortController, history, _substatus) and corrupt the session.
	if (active._loopRunning) {
		logger.warn("runAgentLoop blocked: loop already running", { narratorId });
		return { started: false };
	}
	active._loopRunning = true;
	active._personalInputUserId = run?.personalInputUserId;
	let unregisterUpdateLoop: () => void = () => {};
	let shouldUpdateTitle = false;

	let pendingBufferedDelivery: BufferedMessage | undefined;
	// Knowledge entries already injected in the CURRENT COMPACT CYCLE (de-dup across runAgentLoop
	// calls, loop passes, and tool outputs). This is narratorId-scoped hotSafe state rather than
	// ActiveNarrator state because ActiveNarrator is recreated between idle user turns.
	let knowledgeCycleState = knowledgeInjectionCycleStates.get(narratorId);
	if (!knowledgeCycleState) {
		knowledgeCycleState = { seq: Number.NaN, ids: new Set<string>() };
		knowledgeInjectionCycleStates.set(narratorId, knowledgeCycleState);
	}
	const knowledgeInjectedIds = knowledgeCycleState.ids;

	let pendingWorkingDirectoryRecovery:
		{ output: string; missingCwd: string; suggestedCwd: string } | undefined;
	/** Wall-clock start of this response turn, for the Stop hook `duration_ms` field. */
	const loopStartedAt = Date.now();
	/**
	 * Tokens consumed across every pass of this response turn (non-cached input +
	 * output), for the Stop hook `total_tokens` field. Accumulated per pass using
	 * the same delta the goal-usage accounting charges.
	 */

	/** Whether the loop was interrupted by the user (abort signal). */

	/** Final assistant text (or error message) from the most recent agent-loop pass, for Stop hooks. */

	/** Whether the most recent agent-loop pass ended by exceeding the max-turns limit (for Stop hooks). */

	/** Consecutive overflow recoveries since the last completed assistant turn. */

	/** How many consecutive transient-error retries in this runAgentLoop call. */

	/** How many consecutive completion-limit auto-continues in this runAgentLoop call. */

	// Same bound the subagent loop uses; both now read one shared constant rather than
	// declaring the value twice.
	const MAX_INTERRUPTION_RETRIES = MAX_TURN_INTERRUPTION_RETRIES;

	const messageWriters = createRuntimeMessageWriters();
	let turnId: string | null;
	const restrictRecall = async () => {
		const logicalRunId = run?.binding?.logicalRunId;
		if (!run || !logicalRunId || !owner.isCurrent())
			throw new Error("Recall scope lost its current logical run");
		if (!run.binding?.crossRecallRestricted) {
			const { restrictCrossRecallForLogicalRun } = await import("../narrator-runtime-registration");
			await restrictCrossRecallForLogicalRun(narratorId, logicalRunId);
			if (!owner.isCurrent() || run.binding?.logicalRunId !== logicalRunId)
				throw new Error("Recall scope changed before model input");
			run.binding = { ...run.binding, crossRecallRestricted: true };
		}
		await restrictCrossRecallForTurn(narratorId, turnId);
	};
	try {
		unregisterUpdateLoop = registerNarratorLoop(narratorId, locale, {
			// A recovery consumer can claim this session after registration. A different
			// session's claim does not make this independent run unsafe to checkpoint.
			canPauseForCheckpoint: () => !hasNarratorRuntimeClaim(narratorId),
			userId: active._currentUserId,
			replyInUserLanguage: active._replyInUserLanguage,
			logicalRunId: run?.logicalRunId,
			executionEpoch: owner.epoch,
		});
		// Replace the admission-only manifest entry atomically with the real loop's
		// actor and dynamic claim guard. On earlier failure the run finalizer removes it.
		run?.releasePreparingTarget?.();
		if (run) delete run.releasePreparingTarget;
		// A legitimately admitted run is an explicit recovery from a previous stop.
		if (!active.abortController.signal.aborted)
			await withRunDbRetry("runAgentLoop.lastStopReason", () => {
				// A Stop that landed while a retry waited has recorded its own reason, which a
				// later agent message reads to decide whether to wake the session: keep it.
				if (active.abortController.signal.aborted) return;
				discardUnsavedStop(narratorId);
				db.update(narrators)
					.set({ lastStopReason: "normal" })
					.where(eq(narrators.id, narratorId))
					.run();
			});
		// Envelopes link to their exact host-recorded turn, including scheduler scope on replay.
		const scheduledTaskId = run?.binding?.scheduledTaskId;
		if (scheduledTaskId && !run?.logicalRunId) throw new Error("Scheduled turn has no logical run");
		turnId = await startTurnForRuntime(
			narratorId,
			scheduledTaskId && run?.logicalRunId
				? { taskId: scheduledTaskId, logicalRunId: run.logicalRunId, userId: run.principal ?? null }
				: undefined,
		);
		if (scheduledTaskId && !turnId) throw new Error("Scheduled turn origin could not be persisted");
		if (run?.binding?.crossRecallRestricted) await restrictRecall();
	} catch (error) {
		if (owner.isCurrent()) {
			active._loopRunning = false;
			active.alive = false;
		}
		unregisterUpdateLoop();
		throw error;
	}

	const continueForSpec = async (cause: "spec" | "maxTurns", suppressed: boolean) => {
		if (runState.lastPass?.reasoningOnlyIdle) return null;
		return maybeStartContinuation(active, suppressed, { cause, state: continuationState });
	};

	const adoptHumanPrincipal = async (userId: string | null | undefined) => {
		if (!userId) return;
		if (run?.logicalRunId) {
			const { registerRunPrincipal } = await import("../narrator-runtime-registration");
			await registerRunPrincipal(narratorId, run.logicalRunId, userId);
		}
		active._currentUserId = userId;
		if (run) {
			run.principal = userId;
			if (run.binding) run.binding.principal = { userId };
		}
	};
	/**
	 * The single input consumer. Queued input is adopted by message intent, never by
	 * who the recipient is: a user's input (and only a user's) may establish a new
	 * execution principal; an agent message never rewrites it. Input that cannot join
	 * the running pass (attachments, a pre-command, a new principal, a control
	 * command) stays queued when it needs a fresh session run.
	 */
	const consumeNextInput = async (): Promise<"continue" | "break" | "none"> => {
		if (isNarratorRevertAdmissionBlocked(narratorId)) return "none";
		// Serialize this claim with HTTP acceptance + interrupt. Otherwise a live
		// loop can consume the replacement while its enqueue is returning, then
		// the interrupt intended for the old input would abort the new one.
		let requiresFreshTurn = false;
		const bufferedRow = await withNarratorMutationAdmission(narratorId, async () => {
			if (active.abortController.signal.aborted) return undefined;
			return claimInboxHead(narratorId, (candidate) => {
				if (
					active.abortController.signal.aborted ||
					candidate.kind !== "user_input" ||
					(active._bufferSoftStopTaken && bufferedRowMode(candidate) === "turn")
				)
					return false;
				if (run?.binding?.scheduledTaskId && mailboxStartsHumanTurn(candidate)) {
					separateHumanInput = true;
					return false;
				}
				// A blocked ordinary next step must not end unfinished recovery
				// merely because its later execution needs a fresh owner/model.
				requiresFreshTurn = mailboxInputRequiresFreshTurn(candidate);
				return !requiresFreshTurn;
			});
		});
		// A new human turn cannot run inside the scheduler's registered identity.
		if (separateHumanInput) return "break";
		// Let the finalizer restore the previous model and release its epoch first.
		if (requiresFreshTurn) return "break";
		let buffered: BufferedMessage | undefined;
		try {
			buffered = bufferedRow ? projectMailboxUserMessage(bufferedRow) : undefined;
		} catch (error) {
			if (bufferedRow) await releaseInboxClaim(bufferedRow, error);
			throw error;
		}
		if (buffered) {
			const bufferedClaim = buffered._mailboxClaim;
			if (!bufferedClaim) throw new Error("Claimed buffered input missing mailbox claim");
			const newCommand = parseQueuedNewCommand(
				buffered.text,
				buffered.commandText,
				buffered.composerDocument,
				buffered.executionIntent,
			);
			if (newCommand) {
				// Transfer to a durable failed/independent row, never to source history.
				let independent: BufferedMessage | undefined;
				try {
					independent = await takeBufferedMessageForIndependentCommand(
						narratorId,
						buffered.id,
						() => true,
						{
							claimed: bufferedClaim,
						},
					);
					if (!independent) throw new Error("Buffered /new claim is no longer current");
					startIndependentQueuedNewCommand(active, independent, newCommand.initialMessage);
				} catch (error) {
					logger.error("Independent queued /new failed", { narratorId, error: String(error) });
					if (!independent && bufferedRow) {
						await releaseInboxClaim(bufferedRow, error).catch((releaseError) => {
							logger.warn("Independent /new claim release failed", {
								narratorId,
								error: String(releaseError),
							});
						});
					}
				}
				// Failure stays explicitly retryable, not queued for this run to adopt.
				return independent ? consumeNextInput() : "none";
			}
			personSpoke = true;
			active._personalInputUserId = bufferedRow && mailboxPersonalInputUserId(bufferedRow);
			active._bufferSoftStopTaken = false;
			// Keep accepted snapshots and uploaded files recoverable until the
			// ordinary user message commits, just like the interrupt drain path.
			pendingBufferedDelivery = buffered;
			// Broadcast which message was consumed + remaining queue snapshot
			const remaining = toBufferSummary(await getBufferedMessagesAsync(narratorId));
			active._bufferGuidancePending = remaining.some(
				(message) =>
					message.state !== "failed" &&
					resolveBufferQueueMode(message.queueMode, message.priority) !== "turn",
			);
			// Materialize accumulated guidance before starting another model
			// request, so one request sees the whole FIFO batch. An urgent (interrupt)
			// input owns the next request: older tool guidance must not spend its soft
			// stop against that fresh pass; it is adopted at the pass's own boundary.
			active._bufferSoftStop =
				resolveBufferQueueMode(buffered.queueMode, buffered.priority) === "interrupt"
					? false
					: active._bufferGuidancePending;
			broadcastToNarrator(narratorId, {
				type: "buffer_consumed",
				narratorId,
				messageId: buffered.id,
				remaining,
			});
			// [continuation-source: queued-command]
			// A queued /goal appends its protected task, then continues this same
			// loop with an explicit Spec instruction. Later queued messages retain
			// their order and are consumed after this goal turn.
			const goalCommand = parseQueuedGoalCommand(
				buffered.text,
				buffered.commandText,
				buffered.composerDocument,
				buffered.executionIntent,
			);
			if (goalCommand) {
				const { refused } = await executeQueuedGoalCommand(
					narratorId,
					buffered,
					goalCommand.objective,
				);
				if (refused) {
					// A queued /goal an outline subagent cannot take was dropped unsaved; drain on.
					pendingBufferedDelivery = undefined;
					if ((await getBufferedMessagesAsync(narratorId)).length > 0) {
						runState.wasInterrupted = true;
					} else {
						await narratorService.compareAndSetStatus(
							narratorId,
							["working", "waiting"],
							restingStatus(),
							{ substatus: ["unread"] },
						);
					}
					return "break";
				}
				active._continuationSuppressed = false;
				active._continuationStallCount = 0;
				active._continuationStallKey = undefined;
				await adoptHumanPrincipal(buffered.createdBy);
				const continuationPrompt = await maybeStartContinuation(active, false, {
					explicitStart: true,
				});
				if (continuationPrompt) {
					await narratorService.updateStatus(narratorId, "working");
					runState.input.media = undefined;
					runState.input.text = "";
					runState.input.images = undefined;
					return "continue";
				}
				if ((await getBufferedMessagesAsync(narratorId)).length > 0) {
					runState.wasInterrupted = true;
				} else {
					await narratorService.compareAndSetStatus(
						narratorId,
						["working", "waiting"],
						restingStatus(),
						{
							substatus: ["unread"],
						},
					);
				}
				return "break";
			}
			// Save buffered text files to worktree
			const savedBufferedTextFiles: TextFileRef[] = [];
			if (buffered.textFiles?.length) {
				for (const file of buffered.textFiles) {
					savedBufferedTextFiles.push(await saveTextFileToWorktree(active.cwd, file));
				}
			}
			const persistBlocks: Array<
				| { type: "text"; text: string }
				| PersistedUserImageBlock
				| MediaContentBlock
				| FileReferenceSnapshot
				| {
						type: "text_file";
						filename: string;
						size: number;
						filePath: string;
				  }
			> = [];
			if (buffered.images?.length) {
				for (const img of buffered.images) {
					persistBlocks.push(imageRefToContentBlock(img));
				}
			}
			for (const ref of buffered.media ?? [])
				persistBlocks.push(mediaRefToContentBlock(ref, narratorId));
			if (savedBufferedTextFiles.length > 0) {
				for (const tf of savedBufferedTextFiles) {
					persistBlocks.push({
						type: "text_file",
						filename: tf.filename,
						size: tf.size,
						filePath: tf.filePath,
					});
				}
			}
			const effectiveBufferedText = buffered.text + buildAttachedFilesHint(savedBufferedTextFiles);
			// Resolve spill-backed getters while the claim still leases staging files.
			// Both values are needed after persistence permits staging cleanup.
			const fileReferences = buffered.fileReferences;
			const bashCommand = buffered.bashCommand;
			// contentJson blocks store raw user text; contentText stores effectiveBufferedText (see feedMessage)
			persistBlocks.push(...(fileReferences ?? []), {
				type: "text",
				text: buffered.text,
			});
			const userMsg = await persistClaimedUserInput({
				claim: bufferedClaim,
				reservedMessageId: bufferedRow?.recipientMessageId,
				narratorId,
				text: effectiveBufferedText,
				contentBlocks: persistBlocks,
				composerDocument: buffered.composerDocument,
				commandText: buffered.commandText,
				createdBy: buffered.createdBy,
			});
			pendingBufferedDelivery = undefined;
			// A human's own input establishes the execution principal of what follows.
			await adoptHumanPrincipal(buffered.createdBy);
			await cleanupBufferedTextFilesAsync(buffered._stagingId ?? buffered.id);
			broadcastToNarrator(narratorId, {
				type: "user_message",
				narratorId,
				message: fileReferenceMessageForDisplay({ ...userMsg, parentToolUseId: null }),
			});
			active.events.emit("event", {
				type: "user_message",
				data: fileReferenceMessageForDisplay(userMsg),
			});
			await narratorService.updateStatus(narratorId, "working");
			// runBashFirst flow: run the Bash command as an assistant tool card after the
			// user message, then replay it as the current turn (empty text) so the model
			// sees: user prompt → Bash tool call/result → reply.
			if (bashCommand) {
				// The pre-command is current activity: urgent input cancels it like tool IO
				// (a fresh channel: the input being adopted may itself have been urgent).
				await handleBashCommand(
					narratorId,
					bashCommand,
					`/bash ${bashCommand}`,
					buffered.createdBy ?? undefined,
					{
						skipUserMessage: true,
						signal: urgentActivitySignal(active, active.abortController.signal),
					},
				);
				runState.input.media = undefined;
				runState.input.text = "";
				runState.input.images = undefined;
				return "continue";
			}
			runState.input.text = projectFileReferenceText(effectiveBufferedText, fileReferences);
			runState.input.images = buffered.images;
			runState.input.media = buffered.media;
			return "continue";
		}
		return "none";
	};

	let historyPreparation: ModelHistoryPreparation | undefined;
	let historyPreparationStarted = false;
	// Check the first actual inbox consumption once, not each pre-model history rebuild.
	let requireInboxInput = run?.inboxWake === true;
	// Outline tasks this session set in progress stay its own while it runs (renewed at run start,
	// at each pass and tool boundary, and on a timer through long tool calls).
	let outlineLeases: OutlineLeaseKeeper | undefined;
	const gitRefresh = new GitToolRefreshQueue({
		state: active,
		markDirty: markStatusDirty,
		peek: peekStatusSummary,
		read: getStatusSummaryCached,
		hasReaders: () =>
			[...getNarratorConnections()].some((connection) =>
				connection.data.subscribedNarrators.has(narratorId),
			),
		isCurrent: (path) => gitTrackPathForSession(active) === path,
		publish: (gitStatus, toolUseId) => {
			const { files: _files, ...statusWithoutFiles } = gitStatus;
			broadcastToNarrator(narratorId, {
				type: "git_status",
				narratorId,
				toolUseId,
				status: statusWithoutFiles as typeof gitStatus,
				linesAdded: gitStatus.linesAdded,
				linesRemoved: gitStatus.linesRemoved,
			});
		},
		onError: (error) => {
			logger.debug("Git status tracking failed", { narratorId, error: String(error) });
		},
	});
	// gitTrackPathForSession decides per tool call, not per session: a
	// mid-session cwd switch re-evaluates _isInGitRepo. Without this hook a
	// standalone narrator's git bar never moved until a foreground refetch.
	const trackGitTool = async (
		toolName: string,
		toolUseId: string,
		input?: Record<string, unknown>,
	) => {
		const worktreePath = gitTrackPathForSession(active);
		if (!worktreePath) return;
		const shellCwd =
			typeof input?.workdir === "string" ? resolve(active.cwd, input.workdir) : active.cwd;
		const intent = await classifyGitToolRefresh(toolName, input, (command) =>
			analyzeShellCommand(command, shellCwd, detectShell().type),
		);
		gitRefresh.track(intent, worktreePath, toolUseId);
	};
	try {
		outlineLeases = keepOutlineTaskLeases(narratorId);
		// An outline session moves its old fence text to its behavior page once, before its first
		// prompt is built, and the turn-end note measures the run from here (outline plan PR 4).
		await prepareOutlineRun(active);
		// A team coordinator's status (Project Teams P2) is written on the first pass of the run.
		let teamRunStart = true;
		while (active.alive && owner.isCurrent()) {
			void outlineLeases.touch();
			// The run's own cancellation reaches whichever turn controller is current.
			if (run?.cancel.signal.aborted && !active.abortController.signal.aborted)
				active.abortController.abort(run.cancel.signal.reason);
			// Request-only control has one pass lifetime; a new pass must never inherit
			// an already-consumed guidance abort from the preceding request.
			active._guidanceAbortController = new AbortController();
			const passUrgentGuidance = new AbortController();
			active._urgentGuidanceAbortController = passUrgentGuidance;
			await abortPendingBufferedGuidance(active);
			if (runState.pendingPrePromptBashCommand && !active.abortController.signal.aborted) {
				const command = runState.pendingPrePromptBashCommand;
				runState.pendingPrePromptBashCommand = undefined;
				await handleBashCommand(
					narratorId,
					command,
					`/bash ${command}`,
					active._currentUserId ?? undefined,
					{
						skipUserMessage: true,
						signal: AbortSignal.any([active.abortController.signal, passUrgentGuidance.signal]),
					},
				);
				runState.input.media = undefined;
				runState.input.text = "";
				runState.firstPass = false;
				// A stop during the pre-command ends the turn before any model request.
				if (active.abortController.signal.aborted) {
					await finalizeInterruptedRun(active, narratorId);
					runState.wasInterrupted = true;
					break;
				}
			}
			const baselineCompactSeq = await narratorService.getLatestCompactSeq(narratorId);
			// Knowledge-injection de-dup is scoped to a compact cycle: when the latest compact
			// seq changes (a compact happened), the prior injections were summarized/dropped from
			// context, so clear the set to allow re-injecting relevant entries into the new cycle.
			const cycleSeq = baselineCompactSeq ?? -1;
			if (cycleSeq !== knowledgeCycleState.seq) {
				// Read first: a rejected PG read must leave the old cycle intact so the
				// same compact boundary is retried on the next pass.
				const persistedIds = await knowledgeInjectionReads.listInjectedEntryIds(
					narratorId,
					cycleSeq,
				);
				knowledgeInjectedIds.clear();
				for (const id of persistedIds) {
					knowledgeInjectedIds.add(id);
				}
				knowledgeCycleState.seq = cycleSeq;
			}
			// Always use getModelHistorySinceLastCompact: if no compact marker exists it
			// returns all messages; after a compact it only returns post-compact messages
			// (old context is already in the summary injected via system prompt).
			// Materialize queued receipts before building history. They then enter this
			// request exactly once through normal history adoption (including subagents).
			if (!active.abortController.signal.aborted) {
				const inboxInput = await drainAndPersistPendingInjections(active);
				if (requireInboxInput) {
					requireInboxInput = false;
					// The last queued receipt may have been discarded after the wake probe, or a wake
					// found nothing unread (an injected row another turn already answered).
					if (!inboxInput) {
						logger.info("Run stopped before its model request: no unread input", {
							narratorId,
							logicalRunId: run?.logicalRunId,
						});
						break;
					}
				}
			}

			historyPreparation?.finish();
			historyPreparation = new ModelHistoryPreparation({
				narratorId,
				logicalRunId: run?.logicalRunId,
				kind: historyPreparationStarted ? "rebuild" : "initial",
				signal: active.abortController.signal,
				timeoutMs: null,
				warn: (message, fields) => logger.warn(message, fields),
				stallTimeBetween,
			});
			historyPreparationStarted = true;
			historyPreparation.recordPhase("tools");

			// Rebuild system prompt each iteration so AGENTS.md/CLAUDE.md changes are picked up.
			const modelVersionBeforeLoad = active._modelRefreshVersion;
			const freshNarrator = await narratorService.getColumns(narratorId, PASS_NARRATOR_COLUMNS);
			isSubagent = freshNarrator.type === "subagent";
			// A team coordinator (Project Teams P2): the team status is a history row written
			// before this pass reads its history, at run start and after a compaction. Never in
			// the system prompt.
			const teamCoordinator =
				freshNarrator.type === "primary" && isTeamNarrator(freshNarrator.traits);
			const codeMode = resolveCodeMode(freshNarrator.codeModeOverride);
			if (teamCoordinator && !active.abortController.signal.aborted)
				await writeTeamStatusAtPass({
					narratorId,
					locale,
					compactSeq: baselineCompactSeq,
					runStart: teamRunStart,
				});
			teamRunStart = false;
			// Where the session's tasks live, once per pass (one indexed read). An outline root
			// session has OutlineEdit as a core tool (plan §5): never managed by loading, so it
			// cannot be unloaded and needs no routine. Subagents get no outline tools by default
			// (R16): their ceiling decides, as for every built-in.
			const taskBackend: TaskBackend = await resolveTaskBackend(narratorId).catch(
				(error: unknown) => {
					logger.warn("Failed to resolve task backend for pass; using spec", {
						narratorId,
						error: String(error),
					});
					return "spec" as const;
				},
			);
			const outlineEditCore = taskBackend === "outline" && freshNarrator.type !== "subagent";
			// A root session the Dynamic Spec import moved: its `spec://` calls are told where the
			// old files went (outline P2 PR 12b2). One cached primary-key read per session.
			const specImported =
				outlineEditCore &&
				(await import("../outline/spec-import/state").then(({ isSpecImportedSession }) =>
					isSpecImportedSession(narratorId),
				));
			{
				if (active._workspaceInstallFailed)
					throw new Error("Workspace context installation requires session recovery");
				const { workspaceContextService } = await import("../workspace-context-service");
				active._workspaceContext = await workspaceContextService.get(narratorId);
				active._workspacePassInvalidated = false;
			}
			const oauthRuntime = await assertOAuthNarratorRuntimeActive(
				narratorId,
				active._currentUserId,
			);
			if (oauthRuntime) {
				active._projectId = oauthRuntime.projectId ?? undefined;
				active._defaultDeviceId = oauthRuntime.defaultDeviceId;
			}
			// The run entry froze execution authority. Neither a later parent-user change
			// nor the author of an async answer may replace it; null stays anonymous.
			const actingUserId = active._currentUserId ?? null;
			// preparePrefixRequest resolves the ceiling under the tool-change queue, before
			// building the prompt and publishing candidates, including on retries and rebuilds.
			let runtimePolicy!: RuntimePolicy;
			let turnTraits: ResolvedTraitsResult;
			let profileToolFilter: ReturnType<typeof runtimeToolFilter>;
			let turnAuthorizedDevices: DeviceSummary[] = [];
			let turnSessionDevices: DeviceSummary[] = [];
			const managedOptionalTools = new Set<string>();
			let toolCandidates: readonly ToolDefinition[] = [];
			let toolRegistryRevision = toolRegistry.revision;
			const refreshToolLoading = async () => {
				const current = await resolveNarratorCapabilities(narratorId, actingUserId);
				runtimePolicy = current.policy;
				turnTraits = current.traits;
				profileToolFilter = runtimeToolFilter(runtimePolicy);
				active._disabledTools = getDisabledToolSet(turnTraits.traits);
				const blocked = getBlockedSkills(turnTraits.traits);
				active._blockedSkills = { all: blocked.all, names: blocked.names };
				// Explicit ceilings do not use managed loading or need an MCP grant DB read.
				const candidates = toolRegistry.all();
				toolRegistryRevision = toolRegistry.revision;
				toolCandidates = candidates;
				managedOptionalTools.clear();
				if (runtimePolicy.tools.builtin !== "all") return;
				for (const tool of candidates) {
					if (outlineEditCore && tool.name === OUTLINE_EDIT_TOOL) continue;
					if (
						OPTIONAL_TOOLS.has(tool.name) &&
						(!tool.isAvailable || tool.isAvailable(narratorId)) &&
						profileToolFilter(tool) &&
						(!oauthRuntime || oauthRuntime.allowedTools.has(tool.name)) &&
						!active._disabledTools.has(tool.name) &&
						!(active._narratorKind === "knowledge" && KNOWLEDGE_KIND_DENY_CORE.has(tool.name))
					)
						managedOptionalTools.add(tool.name);
				}
				const latestNarrator = await readQueryFirst(
					db
						.select({ enabledTools: narrators.enabledTools })
						.from(narrators)
						.where(eq(narrators.id, narratorId))
						.limit(1),
					{
						executionPolicy: "worker-required",
						maxRows: 1,
						signal: active.abortController.signal,
					},
				);
				const explicitTools = new Set(latestNarrator?.enabledTools ?? []);
				const loadedMcpServers = new Set(
					(latestNarrator?.enabledTools ?? []).flatMap((value) => {
						const id = parseMcpServerMarker(value);
						return id ? [id] : [];
					}),
				);
				// Rebuild on every model request: neither resident membership nor old
				// registry names are an explicit server-loading grant.
				for (const name of managedOptionalTools) {
					if (name.startsWith("mcp__")) managedOptionalTools.delete(name);
				}
				for (const name of active._enabledOptionalTools) {
					if (name.startsWith("mcp__") || parseMcpServerMarker(name) || parseMcpToolMarker(name))
						active._enabledOptionalTools.delete(name);
				}
				for (const value of latestNarrator?.enabledTools ?? []) {
					if (parseMcpServerMarker(value) || parseMcpToolMarker(value))
						active._enabledOptionalTools.add(value);
				}
				const servers = new Map((settings.mcpServers ?? []).map((server) => [server.id, server]));
				for (const tool of candidates) {
					if (!tool.metadata?.mcpServerId) continue;
					const server = servers.get(tool.metadata.mcpServerId);
					if (
						!server ||
						resolveMcpLoadingMode(server) === "disabled" ||
						!profileToolFilter(tool) ||
						(oauthRuntime && !oauthRuntime.allowedTools.has(tool.name)) ||
						active._disabledTools.has(tool.name) ||
						!isMcpToolAllowedForNarrator(tool)
					)
						continue;
					managedOptionalTools.add(tool.name);
					if (
						resolveMcpLoadingMode(server) === "resident" ||
						loadedMcpServers.has(server.id) ||
						explicitTools.has(mcpToolMarker(server.id, tool.name))
					)
						active._enabledOptionalTools.add(tool.name);
					else active._enabledOptionalTools.delete(tool.name);
				}
			};
			const requestToolAllowed = (tool: ToolDefinition, identity: RequestModelIdentity) => {
				// Reflection decisions must exist in the parent's immutable declaration set.
				// A session that cannot submit a plan never reviews one.
				if (tool.reflectionOnly)
					return runtimePolicy.capabilities.planApproval || !PLAN_DECISION_TOOLS.has(tool.name);
				if (tool.isAvailable && !tool.isAvailable(narratorId)) return false;
				// The Team tool is a coordinator's own: offered to team-trait primaries only.
				if (tool.name === TEAM_TOOL_NAME && !teamCoordinator) return false;
				if (tool.name === STEPS_TOOL && taskBackend !== "steps") return false;
				if (tool.name === SCRIPT_TOOL_NAME && !codeMode) return false;
				if (!profileToolFilter(tool)) return false;
				if (oauthRuntime && !oauthRuntime.allowedTools.has(tool.name)) return false;
				if (active._disabledTools.has(tool.name)) return false;
				if (tool.name === "Skill" && active._blockedSkills.all) return false;
				if (tool.name === "WebSearch" && shouldUseNativeSearch(identity.provider, identity.model))
					return false;
				if (tool.name === "SwitchDevice")
					return turnSessionDevices.some((device) => device.online) || !!active._defaultDeviceId;
				if (tool.name === "TransferFile") return turnSessionDevices.some((device) => device.online);
				// Questions live under outline tasks: offered where OutlineEdit is a core tool.
				if (tool.name === OUTLINE_ASK_TOOL) return outlineEditCore;
				if (tool.name.startsWith("mcp__")) {
					const server = settings.mcpServers?.find(
						(item) => item.id === tool.metadata?.mcpServerId,
					);
					return (
						!!server &&
						resolveMcpLoadingMode(server) !== "disabled" &&
						(runtimePolicy.tools.builtin !== "all" || managedOptionalTools.has(tool.name)) &&
						isMcpToolAllowedForNarrator(tool)
					);
				}
				if (runtimePolicy.tools.builtin !== "all") return true;
				if (active._narratorKind === "knowledge" && KNOWLEDGE_KIND_DENY_CORE.has(tool.name))
					return false;
				if (outlineEditCore && tool.name === OUTLINE_EDIT_TOOL) return true;
				if (OPTIONAL_TOOLS.has(tool.name)) return managedOptionalTools.has(tool.name);
				return true;
			};
			const toolLoadingInput = (identity: RequestModelIdentity) => ({
				// Freeze one request's derivation; live active membership is only for execution.
				managed: new Set(managedOptionalTools),
				current: new Set(active._enabledOptionalTools),
				grantedBuiltins:
					runtimePolicy?.delegationDepth > 0 && runtimePolicy.tools.builtin !== "all"
						? runtimePolicy.tools.builtin
						: undefined,
				candidates: toolCandidates.filter((tool) => requestToolAllowed(tool, identity)),
				registryRevision: toolRegistryRevision,
				// A restart drops MCP servers and devices for a moment. Their tools are not reported
				// unloaded while they dial back; a real outage still produces the notice later.
				reconnecting: (name: string) =>
					name === "SwitchDevice" || name === "TransferFile"
						? // The injected list is online-only; a dropped device is judged by the same
							// visibility rules as if it were still connected.
							resolveInjectedDevices(
								turnAuthorizedDevices.map((device) => ({ ...device, online: true })),
								turnTraits.deviceInjection,
							).some((device) => isDeviceReconnecting(device.id))
						: isMcpToolReconnecting(name),
			});

			// Historical transcript mounts are projected only for reading; keep the signed rows intact.

			// The row is authoritative, including a pin made after the executor built
			// its one-time snapshot. initialModel only identifies the initial history.
			const modelSelectionRef = freshNarrator.model?.trim() || FOLLOW_DEFAULT_MODEL;
			if (
				active._modelRefreshVersion !== modelVersionBeforeLoad &&
				active._modelSelectionRef !== undefined
			) {
				// A live update landed while the DB/OAuth/device snapshot was awaited.
				// That newer selection must not be replaced by the pass's older row.
				await settleNarratorRuntimeModel(active);
			} else {
				inheritedModelRuntime.select(active, modelSelectionRef, policySourceIdOf(freshNarrator));
				active._reasoningEffortRef = freshNarrator.reasoningEffort ?? null;
				if (modelSelectionRef === FOLLOW_PARENT_MODEL) {
					inheritedModelRuntime.refresh(active);
					await settleNarratorRuntimeModel(active);
				} else {
					applyRuntimeModel(active, modelSelectionRef);
				}
			}
			runState.initialSettingsApplied = true;
			const turnModelRef = active._modelRef;
			const turnModelRefreshVersion = active._modelRefreshVersion;
			const resolved = resolveProviderAndModel(active.model, active.provider);
			active.provider = resolved.provider;
			let observeRequest = prepareRuntimeModelObservation(active);

			// Resolve behavior-fence injection settings for this turn (narrator override → global default).
			const fenceIntervalOverride = freshNarrator.behaviorFenceIntervalOverride;
			active._fenceInterval =
				fenceIntervalOverride == null
					? settings.agent.behaviorFenceInterval
					: fenceIntervalOverride;
			active._fenceAttach = resolveBooleanOverride(
				freshNarrator.behaviorFenceAttachOverride,
				settings.agent.behaviorFenceAttachTasks,
			);

			// Resolve tasks.json reminder injection settings for this turn (narrator override → global default).
			const tasksReminderIntervalOverride = freshNarrator.tasksReminderIntervalOverride;
			active._tasksReminderInterval =
				tasksReminderIntervalOverride == null
					? settings.agent.tasksReminderInterval
					: tasksReminderIntervalOverride;
			active._remindEmptyTasks = settings.agent.remindEmptyTasks;

			// A manual plan-mode toggle only needs to override the CURRENT pass, whose
			// AgentConfig captured `freshNarrator` above. This pass just re-read the DB, so
			// any live override is now redundant — and keeping it would make one manual
			// toggle permanently shadow every other path that changes plan mode.
			active._planModeLive = undefined;
			active._relaxedPlanLive = undefined;
			// The prompt this pass is about to build already reflects the toggled state, so a
			// rebuild request raised before it is satisfied by construction.
			clearPlanModePromptRebuild(narratorId);

			// Main and delegated narrators share this builder, both initially and before
			// every provider request. Values are collected before epoch publication.
			const buildPrefixPrompt = async (
				model: RequestModelIdentity,
				{ locale, replyInUserLanguage }: import("@shared/reply-context").ReplyContext,
				preparation?: ModelHistoryPreparation,
			) => {
				preparation?.recordPhase("systemPrompt");
				active.abortController.signal.throwIfAborted();
				// A compact racing this read is retried by the shared request preparer.
				const compactMessageId = await currentCompactMessageId(narratorId);
				const current = await narratorService.getColumns(narratorId, PREFIX_NARRATOR_COLUMNS);
				const currentOAuth = await assertOAuthNarratorRuntimeActive(
					narratorId,
					active._currentUserId,
				);
				const devices =
					(await resolveSessionDevices(active._projectId ?? null, actingUserId)) ?? [];
				turnAuthorizedDevices = currentOAuth
					? filterOAuthSessionDevices(devices, currentOAuth)
					: devices;
				turnSessionDevices = resolveInjectedDevices(
					turnAuthorizedDevices,
					turnTraits.deviceInjection,
				);
				await ensureSkillCacheFreshForActiveNarrator(active);
				const { workspaceContextService } = await import("../workspace-context-service");
				const workspace = await workspaceContextService.get(narratorId);
				const { buildPendingQuestionHint } = await import("../narrator-question-service");
				const pendingQuestionHint = await buildPendingQuestionHint(narratorId);
				const planMode = currentOAuth
					? false
					: (active._planModeLive ?? isPlanModeTrait(current.traits));
				const relaxedPlan = currentOAuth
					? false
					: (active._relaxedPlanLive ??
						resolveEffectiveRelaxedPlan(current.permissionMode, current.relaxedPlan));
				// An outline session's built-in views (current tasks, behavior boundary) are parts of
				// the prefix, compared on every request; a spec session adds none (plan PR 4).
				const contextParts =
					taskBackend === "outline"
						? await (await taskSourceForNarrator(narratorId)).contextParts(locale)
						: undefined;
				// An outline root session plans in the outline (outline P2 PR 8): plan mode names its
				// plan root (its address only, review round 1 S4) instead of a plan file. A plan-file
				// cycle begun before PR 8 keeps the file (S7).
				const outlinePlanView =
					planMode && outlineEditCore
						? await (await import("../outline-plan-mode")).outlinePlanPromptRoot(narratorId)
						: null;
				const outlinePlan = outlinePlanView
					? { root: outlinePlanView.root, relaxed: relaxedPlan }
					: undefined;
				const sendChannel = isRuntimeToolAllowed(runtimePolicy, "Send")
					? userSendChannel(current)
					: null;
				const userTargetHint =
					sendChannel === "notification"
						? "available (one-way notification to a user who can read this session)"
						: sendChannel === "chat"
							? "available (bot chat)"
							: "unavailable";
				let scheduledRecallHint: string | undefined;
				if (run?.binding?.scheduledTaskId) {
					// The prefix builder runs after the current request's tool refresh. Use
					// the same visibility filter and live loading, not stale epoch declarations.
					const canDeclare = (name: string) =>
						toolCandidates.some((tool) => tool.name === name && requestToolAllowed(tool, model));
					try {
						const { getScheduledRecallHint } = await import("../tool-loading-service");
						scheduledRecallHint = await getScheduledRecallHint({
							projectId: active._projectId ?? null,
							locale,
							canDeclare,
							canCall: (name) =>
								canDeclare(name) &&
								(!managedOptionalTools.has(name) || active._enabledOptionalTools.has(name)),
							signal: active.abortController.signal,
						});
					} catch (error) {
						active.abortController.signal.throwIfAborted();
						logger.warn("Failed to prepare scheduled Recall guidance", {
							narratorId,
							error: String(error),
						});
					}
				}
				const toolSearchAvailable =
					(runtimePolicy.tools.builtin === "all" ||
						runtimePolicy.tools.builtin.includes("ToolSearch")) &&
					!active._disabledTools.has("ToolSearch") &&
					(!currentOAuth || currentOAuth.allowedTools.has("ToolSearch"));
				const toolCatalogHint = toolSearchAvailable
					? await (
							await import("../tool-loading-service")
						)
							.buildToolCatalogHint({
								narratorId,
								userId: actingUserId,
								locale,
							})
							.catch((error: unknown) => {
								logger.warn("Tool catalogue hint unavailable", {
									narratorId,
									error: error instanceof Error ? error.message : String(error),
								});
								return "";
							})
					: "";
				const built = await buildSystemPrompt(
					{
						systemPrompt: currentOAuth
							? current.type === "subagent"
								? [currentOAuth.systemPrompt, getSubagentCommunicationHint(locale)]
										.filter(Boolean)
										.join("\n\n")
								: (currentOAuth.systemPrompt ?? null)
							: runtimeBasePrompt(
									current,
									locale,
									runtimePolicy,
									(await import("../teams/team-membership")).teamBriefForSession(current),
								),
						contextSummary: current.contextSummary,
					},
					active.cwd,
					locale,
					replyInUserLanguage,
					planMode,
					active._planFileId,
					settings.agent.defaultSystemPrompt,
					{
						devices: turnSessionDevices,
						defaultDeviceId: currentOAuth?.defaultDeviceId ?? active._defaultDeviceId ?? null,
						allowLocalExecution: currentOAuth?.allowLocalExecution ?? true,
					},
					// Legacy resumed plan paths cannot be reconstructed from the identity.
					active._planFilePath,
					{
						communicationSourceNarratorId: narratorId,
						communicationSignal: active.abortController.signal,
						taskSection: taskSectionFor(taskBackend, current.type),
						...(contextParts ? { contextParts } : {}),
						...(outlinePlan ? { outlinePlan } : {}),
						workspaceContext: serializeWorkspaceContext(workspace),
						skillsContext: buildSkillsContext({
							cwd: active.cwd,
							skillRoot: active._skillRoot ?? undefined,
							projectGitPath: active._projectGitPath ?? undefined,
							skillScopeKey: active._skillScopeKey ?? undefined,
							blockedSkills: {
								all: active._blockedSkills.all,
								names: [...active._blockedSkills.names].sort(),
							},
						}),
						modelsContext: buildSubagentModelContext({
							subagentModelRestrictionDescription: formatSubagentModelRestrictionDescription(
								current.traits,
							),
						}),
						modeContext: [
							JSON.stringify({
								planMode,
								relaxedPlan,
								...(outlinePlan
									? { planRoot: outlinePlan.root?.address ?? null }
									: {
											planAllowInlinePlan: settings.agent.planModeAllowInlinePlan,
											planFilePath: active._planFilePath,
										}),
								permissionMode: currentOAuth?.permissionMode ?? current.permissionMode,
								readOnly: runtimePolicy.tools.readOnly,
							}),
							runtimePolicy.readOnlyGitShell ? REVIEW_READ_ONLY_BASH_DESCRIPTION : "",
						]
							.filter(Boolean)
							.join("\n\n"),
						runtimeHints: [
							"Tool declarations are retained for history compatibility; only currently available tools may execute.",
							`Runtime capabilities: ${JSON.stringify(runtimePolicy.capabilities)}`,
							`Watch targets: ${runtimeWatchTargets(runtimePolicy).join(", ")}. Watch registers immediately; end the turn to receive its notification. Await is retired and cannot execute. Reflection-only tools may only execute in their matching active reflection gate.`,
							`Send user targets: ${userTargetHint}; Send resume model and Stop agent: ${runtimePolicy.capabilities.spawnAgent ? "available" : "unavailable"}.`,
							shouldUseNativeSearch(model.provider, model.model)
								? "Use the provider-native web_search capability for web searches."
								: `Function WebSearch channel available: ${hasUsableFunctionSearchChannelFor(model.provider)}.`,
							scheduledRecallHint,
							pendingQuestionHint,
							toolCatalogHint,
						]
							.filter(Boolean)
							.join("\n\n"),
					},
				);
				return {
					...built,
					compactMessageId,
					summaryChars: built.usedCompactSummary ? (current.contextSummary?.length ?? 0) : 0,
					// The summary this prompt was rendered with, recorded on cached-prefix anchors.
					contextSummary: built.usedCompactSummary ? (current.contextSummary ?? null) : null,
				};
			};
			historyPreparation.recordPhase("epoch");
			const preparedPrefix = await preparePrefixRequest({
				preparation: historyPreparation,
				narratorId,
				locale,
				getReplyContext,
				ensureRequestIdentity: async () => {
					await ensureConversationIdentityPersisted(narratorId, active);
				},
				adoptRequestIdentity: () => adoptPersistedConversationIdentity(narratorId, active),
				getModel: () => resolved.model,
				getProvider: () => resolved.provider,
				signal: active.abortController.signal,
				getToolLoading: toolLoadingInput,
				refreshToolLoading,
				buildPrefixPrompt,
			});
			const { prompt: prefixPrompt, reconciled, sourceMessages: rawMessages } = preparedPrefix;
			if (!prefixPrompt || !reconciled) throw new Error("Runtime prefix was not prepared");
			if (reconciled.opened) active._resetUpstreamSessionOnNextRequest = true;
			historyPreparation.recordPhase("systemPrompt");
			clearActiveHistoryCompactPending(narratorId);
			const historyOptions = {
				preparation: historyPreparation,
				narratorId,
				model: preparedPrefix.model,
				provider: preparedPrefix.provider,
				currentInput: runState.input.text,
				currentMedia: runState.input.media,
				attachmentCwd: active.cwd,
				attachmentSignal: active.abortController.signal,
				toolLoading: preparedPrefix.toolLoading,
			};
			let preparedHistory = await buildRuntimeHistory({
				...historyOptions,
				sourceMessages: rawMessages,
			});

			// Passive knowledge injection (point A): when this turn carries real user text,
			// surface relevant knowledge-base entries the triggering user may read.
			// ACL is resolved by the loop-triggering user (active._currentUserId), not the narrator.
			// The hit is persisted as a sys row and the history rebuilt to carry it, so this
			// request and every later rebuild send the same bytes.
			const knowledgeQuery = preparedHistory.currentInputText;
			let knowledgePersisted = false;
			if (knowledgeQuery.trim()) {
				try {
					const hits = await knowledgeInjection.resolveInjections(actingUserId, knowledgeQuery, {
						already: knowledgeInjectedIds,
						projectId: active._projectId ?? undefined,
						signal: active.abortController.signal,
					});
					if (hits.length > 0) {
						const block = knowledgeInjection.formatInjections(
							hits,
							"Relevant knowledge-base entries were found for this request:",
						);
						if (block) {
							const knowledgeMessage = await messageWriters.persistSystemMessage(
								narratorId,
								block,
								[
									{
										...knowledgeInjection.createKnowledgeHintBlock(hits, "user_message", cycleSeq),
										modelText: block,
									},
								],
							);
							broadcastToNarrator(narratorId, {
								type: "message",
								narratorId,
								message: {
									id: knowledgeMessage.id,
									narratorId,
									role: knowledgeMessage.role,
									contentJson: knowledgeMessage.contentJson,
									contentText: knowledgeMessage.contentText,
									createdAt: knowledgeMessage.createdAt,
									seq: knowledgeMessage.seq,
									children: [],
								},
							});
							knowledgeService.recordInjectionEvents({
								narratorId,
								compactSeq: cycleSeq,
								source: "user_message",
								hits,
							});
							for (const h of hits) knowledgeInjectedIds.add(injectionKey(h));
							knowledgePersisted = true;
						}
					}
				} catch (err) {
					logger.warn("Knowledge injection (user message) failed", {
						narratorId,
						error: String(err),
					});
				}
			}
			if (knowledgePersisted) {
				preparedHistory = await buildRuntimeHistory({
					...historyOptions,
					sourceMessages: await narratorService.getModelHistorySinceLastCompact(
						narratorId,
						undefined,
						{ signal: active.abortController.signal, preparation: historyPreparation },
					),
				});
			}

			// Knowledge injection can reload history after reconciliation. If a compact
			// won during that work, restart preparation rather than pair it with an old summary.
			if (prefixPrompt.compactMessageId !== (await currentCompactMessageId(narratorId))) continue;

			historyPreparation.finish();
			const receipts = questionModelReceipts(preparedHistory.modelMessages);
			active._questionAnswerModelReceipts = new Map(
				receipts.map((receipt) => [receipt.id, receipt]),
			);
			runState.firstPass = false;

			const storeRuntimeCharacters = async (values: {
				systemChars?: number;
				toolsChars?: number;
			}) => {
				try {
					const { storeContextRuntimeCharacters } = await import("../narrator-context-composition");
					await storeContextRuntimeCharacters(narratorId, values);
				} catch (error) {
					logger.warn("Failed to store context runtime characters", {
						narratorId,
						error: String(error),
					});
				}
			};
			const { usedCompactSummary } = prefixPrompt;
			active.systemPrompt = reconciled.systemPrompt ?? prefixPrompt.prompt;
			// Legacy prompt offsets do not address the epoch's rendered baseline.
			let runtimeSummaryChars = prefixPrompt.summaryChars;
			const initialSystemChars = (active.systemPrompt?.length ?? 0) - runtimeSummaryChars;
			await storeRuntimeCharacters({ systemChars: initialSystemChars });
			active._usedCompactSummary = usedCompactSummary;

			const eventContext: EventHandlerContext = createRuntimeEventContext({
				getFileReferenceContext: () => getAgentFileReferenceContext(config),
				narratorId,
				broadcastTargetId: narratorId,
				userId: active._currentUserId ?? null,
				sseEmitter: active.events,
				conversationId: active.conversationId,
				locale: active.locale,
				providerPrefix: resolved.provider,
				provider: resolved.provider,
				model: resolved.model,
				getContextUsagePct: () => active._contextUsagePct,
				getMeterUsage: () => active._lastMeterUsage,
				getMeterUnit: () => active._lastMeterUnit,
				getPartialMessageId: () => active._partialMessageId,
				getTokenUsage: () => active._lastTokenUsage,
				getTurnStartedAt: () => active._turnStartedAt,
				getTtftMs: () => active._ttftMs,
				setPartialMessageId: (id) => {
					active._partialMessageId = id;
				},
				setContextUsagePct: (pct) => {
					active._contextUsagePct = pct;
				},
				setMeterData: (usage, unit) => {
					active._lastMeterUsage = usage;
					active._lastMeterUnit = unit;
				},
				setTokenUsage: (usage) => {
					active._lastTokenUsage = usage;
				},
				accountRequestTokenUsage: (usage) => {
					if (activeNarrators.get(narratorId) === active) {
						accountRequestTokenUsage(active, usage);
					}
				},
				setTtftMs: (ttftMs) => {
					active._ttftMs = ttftMs;
				},
				getSubstatus: () => active._substatus,
				addSubstatus: async (tag) => {
					if (active._substatus.has(tag)) return;
					active._substatus.add(tag);
					await narratorService.updateSubstatus(narratorId, [...active._substatus]);
				},
				removeSubstatus: async (tag) => {
					if (!active._substatus.has(tag)) return;
					active._substatus.delete(tag);
					await narratorService.updateSubstatus(narratorId, [...active._substatus]);
				},
				toolCallIdsMap: new Map(),
			});

			// Build shared context management hooks (compact)
			let compactDoneFlag = false;
			const ctxMgmt = buildContextManagementHooks({
				narratorId,
				locale,
				questionReceipts: active._questionAnswerModelReceipts,
				getReplyContext,
				ensureRequestIdentity: async () => {
					await ensureConversationIdentityPersisted(narratorId, active);
				},
				adoptRequestIdentity: () => adoptPersistedConversationIdentity(narratorId, active),
				// UI changes update active first; only the loop's model-switch boundary
				// updates config and the adapter that will send this prepared request.
				getModel: () => config.model,
				getProvider: () => config.provider ?? resolved.provider,
				getAttachmentCwd: () => active.cwd,
				getToolLoading: toolLoadingInput,
				refreshToolLoading,
				attachmentSignal: active.abortController.signal,
				onCompactDone: () => {
					compactDoneFlag = true;
				},
				isCompactDone: () => compactDoneFlag,
				clearCompactDone: () => {
					compactDoneFlag = false;
				},
				buildPrefixPrompt: async (identity, replyContext, preparation) => {
					const result = await buildPrefixPrompt(identity, replyContext, preparation);
					runtimeSummaryChars = result.summaryChars;
					return result;
				},
			});

			let missingWorkingDirectoryRecovery:
				{ output: string; missingCwd: string; suggestedCwd: string } | undefined;

			const hooks: EventHooks = {
				onTitleCheck: async (_savedId) => {
					if (hasPostgresRuntime()) {
						// There is no backend-neutral title read port yet. Do not let a normal
						// PostgreSQL turn fall through to the SQLite Drizzle proxy.
						logger.warn("Skipping title check: PostgreSQL title read port is unavailable", {
							narratorId,
						});
						return { titleUpdate: false };
					}
					const n = await readQueryFirst(
						db.query.narrators.findMany({
							limit: 1,
							where: eq(narrators.id, narratorId),
							columns: { title: true },
						}),
						{ executionPolicy: "worker-required", maxRows: 1 },
					);
					// `messageCount` is the real message count, not a turn count, so it is
					// already > 1 mid-first-turn. Ask the actual question instead.
					const titleUpdate = !!(
						n &&
						(!n.title || (active._provisionalTitle && n.title === active._provisionalTitle)) &&
						(await isFirstUserTurn(narratorId))
					);
					return { titleUpdate };
				},
				onPrepareEnterPlanMode: async (toolCallId, toolUseId, input) => {
					const existingPrepared = active._preparedPlanModes?.get(toolCallId);
					if (existingPrepared?.toolUseId === toolUseId) return;
					active._preparedPlanModes ??= new Map();
					const pendingIdentity = active._planFileId
						? undefined
						: active._preparedPlanModes.values().next().value;
					const customPlanName =
						typeof input?.plan_name === "string" && input.plan_name.trim()
							? input.plan_name.trim()
							: undefined;
					const prepared = pendingIdentity
						? { ...pendingIdentity, toolCallId, toolUseId }
						: await prepareNarratorPlanMode(narratorId, toolCallId, toolUseId, customPlanName);
					active._preparedPlanModes.set(toolCallId, prepared);
					// All EnterPlanMode calls in one response share one ephemeral identity.
					if (!active._planFileId) active._planFilePath = prepared.planFilePath;
				},
				onEnterPlanMode: async (toolCallId, toolUseId, result) => {
					const prepared = active._preparedPlanModes?.get(toolCallId);
					if (!prepared || prepared.toolUseId !== toolUseId) {
						throw new Error(`Prepared EnterPlanMode state not found for ${toolCallId}`);
					}
					const planState = await commitPreparedEnterPlanModeResult(narratorId, prepared, result);
					active._planFileId = planState.planFileId;
					active._planFilePath = planState.planFilePath;
					active._previousPermissionMode = planState.previousPermissionMode;
					// A manual toggle earlier in THIS pass may have left a live override behind.
					// The DB now says plan mode is on, so the override has nothing left to
					// correct — and a stale `false` here would keep the tool-description
					// override released for a pass the model just put into plan mode.
					active._planModeLive = undefined;
					active._relaxedPlanLive = undefined;
					if (!planState.wasPlanMode) {
						broadcastToNarrator(narratorId, {
							type: "plan_mode_changed",
							narratorId,
							planMode: true,
							traits: redactDraftTraits(planState.traits),
						});
					}
					if (planState.relaxedPlanChanged) {
						broadcastToNarrator(narratorId, {
							type: "relaxed_plan_changed",
							narratorId,
							relaxedPlan: true,
						});
					}
					if (planState.planReflectionDisabled) {
						broadcastToNarrator(narratorId, {
							type: "reflection_overrides_changed",
							narratorId,
							planReflectionAutoApproveOverride: "off",
						});
					}
					active._preparedPlanModes?.delete(toolCallId);
				},
				onEnterPlanModeFailed: async (toolCallId, toolUseId) => {
					const prepared = active._preparedPlanModes?.get(toolCallId);
					if (!prepared || prepared.toolUseId !== toolUseId) return;
					active._preparedPlanModes?.delete(toolCallId);
					if (!active._planFileId && (active._preparedPlanModes?.size ?? 0) === 0) {
						active._planFilePath = undefined;
					}
				},
				onExitPlanMode: async (toolUseId) => {
					active._preparedPlanModes?.clear();
					active._planFileId = undefined;
					active._planFilePath = undefined;
					active._previousPermissionMode = undefined;
					// Drop any live override from a manual toggle earlier in this pass. The DB is
					// authoritative again from here, and this must not wait for the pass-start
					// clear: the non-compact branch below aborts the loop, but the compact branch
					// only aborts when there is plan text, so a stale `true` could otherwise keep
					// plan mode applied to a pass the model just exited.
					active._planModeLive = undefined;
					active._relaxedPlanLive = undefined;
					planModeAskedOnce.delete(narratorId);
					// Plan mode is a trait overlay. Exiting it must not silently change the
					// user's current permission policy. Still continue approval handling even
					// if another path already cleared the trait, so successful ExitPlanMode is idempotent.
					const planState = await exitNarratorPlanMode(narratorId);
					if (planState.wasPlanMode) {
						broadcastToNarrator(narratorId, {
							type: "plan_mode_changed",
							narratorId,
							planMode: false,
							traits: redactDraftTraits(planState.traits),
						});
					}
					// An outline session's plan (outline P2 PR 8): made sure to be approved, whichever
					// way the approval came, before the restart starts its first step.
					{
						const { settleApprovedOutlinePlan } = await import("../outline-plan-mode");
						const byReview = pendingPlanApproverSource.get(narratorId) === "reflection";
						active._outlinePlanApproved =
							(await settleApprovedOutlinePlan({
								narratorId,
								toolUseId,
								locale: active.locale,
								// A review's approval is never a person's, whatever approver is left
								// over (D48 ⑦, review round 2 N4).
								approverUserId: byReview ? null : (pendingPlanApprover.get(narratorId) ?? null),
								turnUserId: active._currentUserId ?? null,
								byReview,
							})) ?? undefined;
					}
					// Plan compact logic — retrieve plan text from the tool call's inputJson
					let approval: "compact" | "continue" | undefined;
					let planText: string | null | undefined;
					if (pendingPlanCompact.has(narratorId)) {
						pendingPlanCompact.delete(narratorId);
						planText = await narratorService.getToolCallPlanText(toolUseId);
						if (planText) approval = "compact";
					} else {
						// Non-compact: abort the current agent loop and persist a user
						// message so the next iteration starts with an explicit
						// "plan approved, begin execution" prompt — this prevents the
						// model from ignoring the tool result and asking the user again.
						approval = "continue";
					}
					if (!approval) return;
					// ExitPlanMode runs as soon as its input is complete, so the approval can
					// land while the same response is still streaming; the restart then waits
					// for that response to be finalized (see plan-approval-restart.ts).
					await applyPlanApproval(active, approval, {
						compact:
							approval === "compact" && planText
								? async () => {
										await runPlanCompact(narratorId, planText);
										broadcastToNarrator(narratorId, { type: "compact_done", narratorId });
									}
								: undefined,
						abort: () => active.abortController.abort(),
					});
				},
				onAssistantMessageFinalized: () => runDeferredPlanApproval(active),
				onClearCompactSummary: async () => {
					if (!active._usedCompactSummary) return;
					await withRunDbRetry("clearCompactSummary", () =>
						db.transaction((tx) => {
							writeNarratorContextBlobsSync(tx, narratorId, { contextSummary: null });
							tx.update(narrators)
								.set({ contextSummaryChars: 0, updatedAt: new Date().toISOString() })
								.where(eq(narrators.id, narratorId))
								.run();
						}),
					);
					queueContextCharacterRefresh(narratorId);
					active._usedCompactSummary = false;
				},
				onToolResult: (event) => {
					void outlineLeases?.touch();
					if (!event.isError || event.toolName !== SHELL_TOOL_NAME) return;
					const recovery = getMissingWorkingDirectoryRecovery(event.metadata);
					if (!recovery) return;
					missingWorkingDirectoryRecovery = {
						output: event.output,
						missingCwd: recovery.missingCwd,
						suggestedCwd: recovery.suggestedCwd,
					};
				},
				onGitTrack: trackGitTool,

				onContextUsage: ctxMgmt.onContextUsage,
				onErrorCleanup: async (message, diagnostics) => {
					// Providers may surface teardown errors as events rather than throws.
					await waitForRestartBeforeFailure(active.abortController.signal);
					// A plan approval still waiting for its response to finish never restarted
					// the pass: this ending is an ordinary interruption or failure, and the
					// partial response must be kept, not cleaned up as an approval abort.
					dropDeferredPlanApproval(active);
					// Execution-owned finally callbacks normally close write claims, including
					// aborts. Keep the turn-level fallback for interrupted legacy sessions and
					// errors outside execution; unclosed claims would overlap later writers.
					// Sealed first: it must not be skipped by an early return below.
					if (active._isInGitRepo) abandonSessionTreeSnapshots(active, narratorId);
					// Prepared EnterPlanMode state is ephemeral and must never survive an error/abort.
					active._preparedPlanModes?.clear();
					if (!active._planFileId) active._planFilePath = undefined;
					// Clean up partial message
					const partialId = active._partialMessageId;
					active._partialMessageId = undefined;
					if (message === "Aborted" || active.abortController.signal.aborted) {
						if (
							active._planApprovedContinue === "compact" ||
							active._planApprovedContinue === "continue"
						) {
							logger.info("Agent loop aborted for plan approval", {
								narratorId,
								mode: active._planApprovedContinue,
							});
							// Mark any orphaned tool calls (e.g. ExitPlanMode) as success
							// since the abort was intentional after approval.
							completeOrphanedToolCalls(narratorId).catch((err) => {
								logger.warn("Failed to complete orphaned tool calls after plan approval", {
									narratorId,
									error: String(err),
								});
							});
							if (partialId) {
								cleanupPartialMessage(partialId, narratorId);
							}
							return;
						}
						await finalizeInterruptedRun(active, narratorId, partialId);
						return;
					}
					if (partialId) {
						await finalizeOrCleanupPartialMessage(partialId, narratorId);
					}
					logger.error("Agent loop error", { narratorId, error: message });
					await updateTerminalStatus({
						substatus: ["error"],
						errorMessage: message,
						diagnostics,
					});

					const recovery = missingWorkingDirectoryRecovery;
					missingWorkingDirectoryRecovery = undefined;
					if (recovery?.output === message) {
						pendingWorkingDirectoryRecovery = recovery;
					}

					runState.hadError = true;
					active.events.emit("event", { type: "error", data: { message, diagnostics } });
				},
			};

			const resolvedReasoningEffort = active.reasoningEffort ?? undefined;
			const codexLineage = narratorCodexLineage(freshNarrator);

			// Restrictions come from the same strict per-pass resolution as the ceiling.
			runState.stopHooks = runtimePolicy.capabilities.stopHooks;

			const resetUpstreamSessionForThisLoop = active._resetUpstreamSessionOnNextRequest === true;
			active._resetUpstreamSessionOnNextRequest = false;
			await ensureSkillCacheFreshForActiveNarrator(active);
			const availableDevices = turnSessionDevices;

			let toolCallLimitExceeded = false;
			const passWorkspaceContext = active._workspaceContext;
			let lastModelInputWasMailbox = false;
			let adoptedInput: { history: unknown[]; content: string } | undefined;
			let afterToolsInput: { history: unknown[]; content: string; mailbox: boolean } | undefined;
			const config: import("../../lib/agent").AgentConfig = {
				beforeProviderRequest: async () => {
					try {
						await ensureConversationIdentityPersisted(narratorId, active);
					} catch (error) {
						// The prepared request predates a history/identity write. Ask the loop to
						// rebuild it from current history (which adopts and claims again).
						if (isConversationIdentityChanged(error)) return { reprepare: error };
						throw error;
					}
				},
				// Freeze this logical run's segment across every retry/compact pass.
				executionSegmentId: run?.executionSegmentId,
				get runtimePolicy() {
					return runtimePolicy;
				},
				taskBackend,
				specImported,
				bot: isBotNarrator(freshNarrator.traits),
				narratorId,
				conversationId: active.conversationId,
				// An ask-in-passing aside replays its host's prefix: route to the host's cache.
				promptCacheKey: narratorPromptCacheKey(freshNarrator),
				codexLineage,
				rootTurnId: codexLineage?.rootTurnId,
				stickySessionSeed: narratorStickySessionSeed(freshNarrator),
				model: resolved.model,
				provider: resolved.provider,
				cwd: active.cwd,
				workspaceContext: passWorkspaceContext,
				assertWorkspaceCurrent: passWorkspaceContext
					? () => {
							if (
								active._workspaceInstallFailed ||
								active._workspacePassInvalidated ||
								active._workspaceContext?.revision !== passWorkspaceContext.revision ||
								active._workspaceContext?.contextKey !== passWorkspaceContext.contextKey
							)
								throw new Error("Workspace changed; this old pass cannot start more tools");
						}
					: undefined,
				switchWorkingDirectory:
					runtimePolicy.capabilities.switchWorkingDirectory && !oauthRuntime
						? async (request) => {
								const { workspaceContextService } = await import("../workspace-context-service");
								return workspaceContextService.switch(narratorId, request, {
									origin: "agent",
									active,
									userId: active._currentUserId,
								});
							}
						: undefined,
				systemPrompt: active.systemPrompt ?? undefined,
				contextSummary: prefixPrompt.contextSummary,
				onToolsCharacters: (toolsChars) => storeRuntimeCharacters({ toolsChars }),
				freezeContextComposition: (counts, requestId, startedAt, signal) =>
					freezeNarratorContextComposition(
						narratorId,
						counts,
						requestId,
						startedAt,
						runtimeSummaryChars,
						signal,
					),
				locale,
				signal: active.abortController.signal,
				guidanceSignal: active._guidanceAbortController.signal,
				urgentGuidanceSignal: active._urgentGuidanceAbortController.signal,
				get reviewReadOnlyBash() {
					return runtimePolicy.readOnlyGitShell;
				},
				// Plan mode can be toggled MANUALLY while this pass is running, so both flags
				// are read live rather than frozen here. `_planModeLive`/`_relaxedPlanLive` are
				// undefined until a toggle happens, in which case the pass-start DB snapshot
				// applies; they are cleared at the top of every pass so the DB stays the truth.
				get planMode() {
					if (oauthRuntime) return false;
					return active._planModeLive ?? isPlanModeTrait(freshNarrator.traits);
				},
				permissionMode: oauthRuntime?.permissionMode ?? freshNarrator.permissionMode ?? "default",
				previousPermissionMode: oauthRuntime
					? undefined
					: (active._previousPermissionMode ?? freshNarrator.previousPermissionMode ?? undefined),
				get relaxedPlan() {
					if (oauthRuntime) return false;
					return (
						active._relaxedPlanLive ??
						resolveEffectiveRelaxedPlan(freshNarrator.permissionMode, freshNarrator.relaxedPlan)
					);
				},
				planAllowInlinePlan: settings.agent.planModeAllowInlinePlan,
				planReflectionAutoApproveOverride: normalizeBooleanOverride(
					freshNarrator.planReflectionAutoApproveOverride,
				),
				// EnterPlanMode updates the active narrator while the current loop is paused
				// on the assistant_message event. Use getters so the subsequent tool
				// execution sees the freshly allocated plan file instead of the config
				// snapshot created before the hook ran.
				get planFileId() {
					return active._planFileId;
				},
				get planFilePath() {
					return active._planFilePath;
				},
				getPlanFilePathForTool: (toolUseId) =>
					[...(active._preparedPlanModes?.values() ?? [])].find(
						(prepared) => prepared.toolUseId === toolUseId,
					)?.planFilePath,
				skillRoot: active._skillRoot ?? undefined,
				projectGitPath: active._projectGitPath ?? undefined,
				skillScopeKey: active._skillScopeKey ?? undefined,
				userId: active._currentUserId ?? null,
				scheduledTaskId: run?.binding?.scheduledTaskId,
				getPersonalInputUserId: () => active._personalInputUserId,
				isCrossRecallRestricted: () => run?.binding?.crossRecallRestricted === true,
				projectId: oauthRuntime?.projectId ?? active._projectId ?? null,
				// A pass owns its device identity; selection changes only affect the next pass.
				defaultDeviceId: active._defaultDeviceId ?? null,
				availableDevices,
				// Execution authorization uses the full authorized set: a project-scoped
				// device can be this session's default without being injected.
				authorizedDevices: turnAuthorizedDevices,
				setDefaultDevice: oauthRuntime
					? async (deviceId) => {
							await setNarratorDefaultDevice(narratorId, deviceId);
							return true;
						}
					: (deviceId) => applySessionDefaultDevice(narratorId, active, deviceId),
				// Both primary and subagent captures follow execution, never event delivery.
				...buildTreeSnapshotExecutionHooks({
					session: active,
					narratorId,
					isInGitRepo: active._isInGitRepo === true,
				}),
				requireToolCallBinding: true,
				...nestedCallHooks(narratorId, (toolName, toolUseId, input) => {
					void trackGitTool(toolName, toolUseId, input);
				}),
				onToolExecutionStarting: (toolUseId, binding, startedAt) =>
					narratorPersistence.claimToolCallExecution(narratorId, toolUseId, binding, startedAt),
				onExecutionTargetResolved: (toolUseId, target, binding) =>
					narratorService.updateToolCallExecutionTarget(narratorId, toolUseId, target, binding),
				onExecutionPlanResolved: (toolUseId, plan, binding) =>
					narratorService.updateToolCallExecutionPlan(narratorId, toolUseId, plan, binding),
				// Share the compact-cycle de-dup set so the loop's tool-output scan (point B)
				// de-dups against the user-message injections (point A) and vice versa.
				knowledgeInjectedEntryIds: knowledgeInjectedIds,
				knowledgeInjectionCompactSeq: cycleSeq,
				reasoningEffort: resolvedReasoningEffort,
				resolveServiceTier: async ({ provider, model, signal }) => {
					const { effectiveFastModeTier } = await resolveNarratorFastMode(narratorId, { signal });
					return fastModeTierForRequest(provider, model, effectiveFastModeTier);
				},
				maxTransientRetries: getMaxTransientRetries(),
				silentToolCallThreshold: getSilentToolCallThreshold(),
				maxToolCallsPerResponse: settings.agent.maxToolCallsPerResponse,
				onToolCallLimitExceeded: () => {
					toolCallLimitExceeded = true;
					active.abortController.abort();
				},
				pipelineUnusedToolCallThreshold: getPipelineUnusedToolCallThreshold(),
				retryBackoffCeilMs: getRetryBackoffCeilMs(),
				firstTokenTimeoutMs: getFirstTokenTimeoutMs(),
				metadata: isAnthropicProvider(resolved.provider)
					? { user_id: `user_${narratorId}_account__session_${active.conversationId}` }
					: undefined,
				resetUpstreamSessionOnFirstRequest: resetUpstreamSessionForThisLoop,
				get disabledTools() {
					return active._disabledTools;
				},
				allowedTools: oauthRuntime ? new Set(oauthRuntime.allowedTools) : undefined,
				allowLocalExecution: oauthRuntime?.allowLocalExecution ?? true,
				onToolExecutionFinalAuthorization: buildFinalToolStartAuthorization({
					narratorId,
					cwd: active.cwd,
					signal: active.abortController.signal,
					userId: active._currentUserId,
				}),
				runtimeAuthorizationGuard: oauthRuntime
					? async () => {
							await assertOAuthNarratorRuntimeActive(narratorId, active._currentUserId);
						}
					: undefined,
				get blockedSkills() {
					return { all: active._blockedSkills.all, names: [...active._blockedSkills.names] };
				},
				subagentModelRestrictionDescription: formatSubagentModelRestrictionDescription(
					freshNarrator.traits,
				),
				toolLoading: preparedHistory.toolLoading,
				toolCandidates: preparedHistory.toolCandidates,
				isToolLoaded: (name) => active._enabledOptionalTools.has(name),
				toolFilter: (tool) =>
					requestToolAllowed(tool, {
						model: config.model,
						provider: config.provider ?? resolved.provider,
					}),
				permissionHandler: (toolName, input, toolUseId, options) =>
					handlePermission(
						narratorId,
						// A pending approval is current activity: urgent input cancels it too.
						options?.signal ??
							AbortSignal.any([active.abortController.signal, passUrgentGuidance.signal]),
						toolName,
						input,
						toolUseId,
						active.cwd,
						locale,
						undefined,
						options,
						undefined,
						oauthRuntime
							? {
									permissionMode: oauthRuntime.permissionMode,
									allowKnowledgeWrite: oauthRuntime.allowKnowledgeWrite,
									dangerReflectionPrompt: oauthRuntime.dangerReflectionPrompt,
									useRobotDiagnosticPreset: oauthRuntime.useRobotDiagnosticPreset,
									deviceAccess: oauthRuntime.policy.deviceAccess,
									oauthClientId: oauthRuntime.clientId,
									grantId: oauthRuntime.grantId,
								}
							: undefined,
						config.reviewReadOnlyBash,
					),
				onBeforeTurn: ctxMgmt.onBeforeTurn,
				rebuildRequestHistory: ctxMgmt.rebuildRequestHistory,
				historyEndsWithToolResults: preparedHistory.endsWithToolResults,
				getContextUsagePercentage: () => active._contextUsagePct,
				onReasoningOnlyHighContext: ctxMgmt.onReasoningOnlyHighContext,
				hasPendingWake: async () => lastModelInputWasMailbox || (await workPendingAtEnd()),
				initialCompletedToolCount: active._todoReminderCompletedToolCount ?? 0,
				onCompletedToolCount: (count: number) => {
					active._todoReminderCompletedToolCount = count;
					// The behavior-fence edit window only covers the first tool call of a user
					// turn. Once any tool completes (counter advances past its initial value),
					// close the window so later tool calls in the same turn cannot write the fence.
					clearBehaviorFenceEditGrant(narratorId);
				},
				getQuestionModelReceipts: () =>
					Array.from(active._questionAnswerModelReceipts?.values() ?? []),
				beforeQuestionModelInput: async (answerEventIds) => {
					if (run?.binding?.crossRecallRestricted) return;
					const matches = await questionAnswersMatchRecallScope(
						narratorId,
						answerEventIds,
						active._currentUserId ?? null,
						run?.binding?.scheduledTaskId,
					).catch(() => false);
					if (!matches) await restrictRecall();
				},
				onModelInputConsumed: async (history, content, answerEventIds) => {
					adoptedInput = { history, content };
					lastModelInputWasMailbox =
						afterToolsInput?.history === history && afterToolsInput.content === content
							? afterToolsInput.mailbox
							: isLastModelInputMailbox(history, content);
					void trackCommunicationWork(consumeAgentMessageHistory(history));
					// DB presence and Await completion are only candidates. The loop
					// confirms the IDs actually supplied after projection/compaction.
					active._questionAnswerAdoptedMessageIds = new Set(answerEventIds);
					await consumeQuestionAnswerModelReceipts(
						narratorId,
						active._questionAnswerAdoptedMessageIds,
					);
					for (const id of answerEventIds ?? [])
						active._questionAnswerFallbackMessageIds?.delete(id);
				},
				getAfterToolsInjections: async () => {
					const input = await drainInjectionsIntoHistory(active, locale, isSubagent);
					return {
						...input,
						onConsumed: async () => {
							await input.onConsumed();
							if (input.parts.length > 0) {
								lastModelInputWasMailbox = input.lastInputWasMailbox;
								// onConsumed runs only once, whereas the exact same request can
								// be adopted again after a transient retry. Retain its provenance.
								afterToolsInput = adoptedInput
									? { ...adoptedInput, mailbox: input.lastInputWasMailbox }
									: undefined;
							}
						},
					};
				},
				deliverInjectionRow: async (injection) => {
					const { messageId, turnText } = await deliverInjection(narratorId, {
						content: injection.content,
						body: injection.body,
						source: injection.source,
						schedule: "onNextTurn",
						locale,
					});
					// Knowledge injections are recorded only AFTER the row is durable. The
					// de-dup key is `(narratorId, compactSeq, entryId)` and the in-memory set is
					// reloaded from that table after a compact, so recording a hit whose content
					// never landed would permanently suppress re-injecting that entry.
					if (messageId && injection.knowledgeInjection) {
						const record = injection.knowledgeInjection;
						try {
							knowledgeService.recordInjectionEvents({
								narratorId: record.narratorId,
								compactSeq: record.compactSeq,
								source: "tool_output",
								triggerToolCallId: record.triggerToolCallId,
								hits: record.hits,
							});
						} catch (err) {
							logger.warn("Failed to record knowledge injection events", {
								narratorId,
								error: String(err),
							});
						}
					}
					// Same "only once it is durable" rule: clearing the pending flag for a
					// warning the model never received would lose the warning entirely.
					if (messageId && injection.pipelineExitConfirmationStateId) {
						try {
							await acknowledgePipelineExitConfirmation(
								narratorId,
								injection.pipelineExitConfirmationStateId,
							);
						} catch (err) {
							logger.error("Failed to acknowledge Pipeline exit confirmation", {
								narratorId,
								pipelineStateId: injection.pipelineExitConfirmationStateId,
								error: String(err),
							});
						}
					}
					return { text: turnText ?? "", messageId: messageId ?? undefined };
				},
				onProviderRequestStart: (request) =>
					owner.isCurrent() ? observeRequest(request) : undefined,
				getRuntimeSettingsOverride: async () => {
					await settleNarratorRuntimeModel(active);
					const modelRef = active._modelRef ?? FOLLOW_DEFAULT_MODEL;
					// A follower's settings revision has already gone back through pool policy.
					if (
						active._modelSelectionRef !== FOLLOW_PARENT_MODEL &&
						active._settingsRevision !== getSettingsRevision()
					) {
						applyRuntimeModel(active, modelRef);
					} else if (active._autoRoute && active._autoReselectOnNextTurn) {
						// Recheck availability/preferences once per auto: attempt (including retries),
						// not per probe. Leaving a source because it cannot serve is a forced switch
						// like switchAutoSource below, so both draw on one limit; past it the request
						// goes out and is waited on or reported.
						const binding = active._lastRequestBinding;
						const blocked = binding === active.model && !isAutoSourceAvailable(binding);
						if (blocked && runState.recovery.autoSwitches >= MAX_AUTO_SWITCHES_PER_RUN) {
							active._autoReselectOnNextTurn = undefined;
						} else {
							applyRuntimeModel(active, modelRef);
							if (blocked && active.model !== binding) runState.recovery.autoSwitches += 1;
						}
					}
					observeRequest = prepareRuntimeModelObservation(active);

					const next: import("../../lib/agent").RuntimeSettingsOverride = {};
					if (active.model !== config.model) {
						next.model = active.model;
					}

					const runtimeReasoningEffort =
						active.reasoningEffort ??
						resolveDefaultReasoningEffort(active.provider, active.model) ??
						null;
					const currentReasoningEffort = config.reasoningEffort ?? null;
					if (runtimeReasoningEffort !== currentReasoningEffort) {
						next.reasoningEffort = runtimeReasoningEffort;
					}

					return Object.keys(next).length > 0 ? next : null;
				},
				getModelOverride: () => {
					if (active.model !== config.model) {
						return active.model;
					}
					return null;
				},
				hookHandler: async (event, payload) => {
					if (!runtimePolicy.capabilities.stopHooks) return { outcome: "success" };
					const { hookService } = await import("../hook-service");
					return hookService.runHooks(
						event as import("../hook-service").HookEvent,
						{
							hook_event_name: event as import("../hook-service").HookEvent,
							narrator_id: narratorId,
							project_id: active._projectId,
							cwd: active.cwd,
							...payload,
						},
						active._projectId,
						typeof payload.tool_name === "string" ? payload.tool_name : undefined,
					);
				},
				// Host stops skip every call that has not started yet.
				shouldStop: () => {
					if (active._workspacePassInvalidated || active._workspaceInstallFailed) return true;
					// An approved plan ends this pass; nothing after ExitPlanMode may start.
					return !!active._planApprovedContinue;
				},
				// Queued user input never skips a call: the step's tools all run first.
				shouldYieldToInput: async () => {
					// Cancellation is irreversible even when the queued guidance has since
					// been removed/downgraded. Record the actual pass interruption using
					// its captured signals, independently of whether input remains. This
					// keeps ordinary next steps behind recovery of the unfinished work.
					if (config.guidanceSignal?.aborted || config.urgentGuidanceSignal?.aborted) {
						active._bufferSoftStopTaken = true;
					}
					return consumeBufferedSoftStopRequest(active);
				},
				// Both primary and child loops can outlive the abort drain. Never reuse
				// eventContext/hooks here: a new turn may already own their mutable state.
				onDetachedToolResult: (event) => persistDetachedToolResult(narratorId, event),
				// onEvent receives only side-channel events (tool_output, tool_progress)
				// from executeTool — NOT yielded events like tool_result or assistant_message.
				onEvent: (event) => {
					if (event.type === "media_fallback") {
						const warnings = newMediaFallbackWarnings(event.warnings);
						if (!warnings.length) return;
						event = { ...event, warnings };
					}
					trackCommunicationWork(processEvent(event, eventContext, hooks)).catch((err) => {
						logger.error("Side-channel event processing error", {
							narratorId,
							eventType: event.type,
							error: String(err),
						});
					});
				},
			};

			// Convert images to base64 for the agent loop (first iteration only). A persisted
			// input already carries its images in the projected history.
			let loopImages: Array<{ format: string; base64: string; position?: number }> | undefined;
			if (preparedHistory.currentInputPersisted) runState.input.images = undefined;
			if (runState.input.images?.length) {
				const resolved: Array<{ format: string; base64: string; position: number }> = [];
				for (const [position, img] of runState.input.images.entries()) {
					const uploadNarratorId = img.uploadNarratorId ?? narratorId;
					const filePath = getImagePath(uploadNarratorId, img.imageId);
					if (filePath) {
						try {
							const result = await imageToBase64(filePath);
							const mimeToFormat: Record<string, string> = {
								"image/png": "png",
								"image/jpeg": "jpeg",
								"image/gif": "gif",
								"image/webp": "webp",
							};
							// Prefer detected real format over stored mediaType
							const effectiveMime = result.detectedMediaType ?? img.mediaType;
							// A skipped image must not shift later ones onto the wrong `[image #N]`.
							resolved.push({
								format: mimeToFormat[effectiveMime] ?? "png",
								base64: result.base64,
								position,
							});
						} catch {
							// Image file may have been deleted — skip silently
						}
					}
				}
				if (resolved.length > 0) loopImages = resolved;
				runState.input.images = undefined; // only attach images on the first iteration
			}

			/**
			 * `auto:` forced switch (agent-runtime/auto-forced-switch.ts): when the source this
			 * turn used cannot serve for longer than a cache lifetime, move the session to
			 * another source of the same model instead of waiting or failing. Returns true when
			 * it moved; the caller then `continue`s and the loop top stays on the new source,
			 * since it becomes the binding `auto:` resolution keeps.
			 */
			const switchAutoSource = async (resumeAt?: number): Promise<boolean> => {
				if (!active.alive || runState.recovery.autoSwitches >= MAX_AUTO_SWITCHES_PER_RUN) {
					return false;
				}
				// The loop may have changed source since this pass began; config follows it.
				const failed = config.model;
				const target = autoForcedSwitchTarget({ modelRef: turnModelRef, failed, resumeAt });
				if (!target) return false;
				const partialId = active._partialMessageId;
				active._partialMessageId = undefined;
				const keptPartial = partialId
					? await finalizeOrCleanupPartialMessage(partialId, narratorId)
					: false;
				if (keptPartial) {
					runState.input.media = undefined;
					runState.input.text = "";
					runState.input.images = undefined;
				}
				runState.recovery.autoSwitches += 1;
				runState.recovery.transientRetries = 0;
				logger.info("auto: moved to another source", {
					narratorId,
					modelRef: turnModelRef,
					from: failed,
					to: target,
					resumeAt,
				});
				active.model = target;
				active.provider = resolveProvider(target);
				active._lastRequestBinding = target;
				active._autoRoute = { value: target, reason: "availability" };
				active._autoReselectOnNextTurn = undefined;
				return true;
			};

			/**
			 * Suspend this turn until the blocking condition clears, then report
			 * whether the loop may continue.
			 *
			 * Shared by the entry points that need identical behaviour: the pre-flight
			 * check below (the NUG catalog already recorded an outage) and the
			 * post-request `modelUnavailable` branch (the provider just refused). Both
			 * park on a condition they cannot influence, and both must NOT replay the
			 * request while waiting — a replay re-uploads the whole history, which is
			 * exactly why the wait exists.
			 *
			 * The two wait kinds differ only in how recovery is observed:
			 *  - `credentials` (NUG): the credential pool comes back at an unknown time,
			 *    so the shared availability poller checks the lightweight `/v1/models`
			 *    list until the model reports available.
			 *  - `quota`, `capacity`, `rate_limit`: upstream publishes `resumeAt`, so
			 *    this sleeps to it. No polling and no request during the timed wait.
			 *
			 * @returns true when recovery happened and the caller should `continue`
			 * to rebuild history from the DB; false when the caller must `break`
			 * (interrupted, or the narrator went away while waiting).
			 */
			const suspendUntilModelRecovered = async (
				mu: Omit<NonNullable<ExecuteLoopResult["modelUnavailable"]>, "provider">,
			): Promise<boolean> => {
				// Finalize or clean up the partial message from the failed turn.
				// If tools already ran (side effects), keep it so the rebuilt history
				// includes them; otherwise it is deleted so the resume starts fresh.
				const partialId = active._partialMessageId;
				active._partialMessageId = undefined;
				let keptPartial = false;
				if (partialId) {
					keptPartial = await finalizeOrCleanupPartialMessage(partialId, narratorId);
				}

				// The reset clock is what this wait is about, so the status carries the
				// instant the user is waiting for as well as the tag that says why.
				const quotaResumeAt =
					providerWaitKind(mu) !== "credentials" && typeof mu.resumeAt === "number"
						? mu.resumeAt
						: undefined;
				const waitingSubstatus =
					providerWaitKind(mu) === "quota" ? "quota_exhausted" : "model_unavailable";
				await narratorService.updateStatus(narratorId, "waiting", {
					substatus: [waitingSubstatus],
					errorMessage: JSON.stringify({
						type: waitingSubstatus,
						...mu,
					}),
				});
				broadcastToNarrator(narratorId, {
					type: "model_unavailable_waiting",
					narratorId,
					message: mu.message,
					model: mu.model,
					providerId: mu.providerId,
					providerPrefix: mu.providerPrefix,
					nugModelId: mu.nugModelId,
					diagnostics: mu.diagnostics,
					waitKind: mu.waitKind,
					quotaProvider: mu.quotaProvider,
					quotaBucket: mu.quotaBucket,
					resumeAt: quotaResumeAt,
				});

				const parentNotifyHandle =
					isSubagent && freshNarrator.parentNarratorId
						? startSubagentModelUnavailableNotification(
								{
									parentNarratorId: freshNarrator.parentNarratorId,
									subagentNarratorId: narratorId,
									subagentTitle: freshNarrator.title,
									model: mu.model,
									message: mu.message,
									nugModelId: mu.nugModelId,
									waitKind: mu.waitKind,
									quotaProvider: mu.quotaProvider,
									quotaBucket: mu.quotaBucket,
									resumeAt: quotaResumeAt,
									diagnostics: mu.diagnostics,
									isInitialAttempt: !runState.lastPass,
									userId: active._currentUserId ?? null,
									locale,
								},
								{
									isStillWaiting: () =>
										active.alive && owner.isCurrent() && !active.abortController.signal.aborted,
									notifiedKeys: subagentModelUnavailableNotifiedKeys,
								},
							)
						: null;

				let outcome: "available" | "changed" | "aborted";
				try {
					outcome = await waitForModelAvailabilityOrChange({
						target: active,
						isCurrent: () => active.alive && owner.isCurrent(),
						hasModelChanged: () =>
							active._modelRefreshVersion !== turnModelRefreshVersion ||
							active._modelRef !== turnModelRef ||
							active.model !== config.model ||
							((active._modelSelectionRef === FOLLOW_PARENT_MODEL || !!active._autoRoute) &&
								active._settingsRevision !== getSettingsRevision()) ||
							(turnModelRef === FOLLOW_DEFAULT_MODEL &&
								resolveEffectiveModel(turnModelRef, config.model) !== config.model),
						subscribe: subscribeSettingsChanges,
						wait: (signal) =>
							quotaResumeAt
								? waitForQuotaReset(quotaResumeAt, signal)
								: mu.providerId && mu.nugModelId
									? nugAvailabilityPoller.waitForModelAvailable({
											providerId: mu.providerId,
											nugModelId: mu.nugModelId,
											signal,
										})
									: Promise.resolve("aborted"),
					});
				} finally {
					parentNotifyHandle?.onEnded();
				}

				if (!active.alive || !owner.isCurrent()) return false;
				if (active.abortController.signal.aborted || outcome === "aborted") {
					await finalizeInterruptedRun(active, narratorId, undefined);
					runState.wasInterrupted = true;
					return false;
				}
				if (!active.alive) return false;

				// Recovery reached — resume by replaying the same turn. Rebuilt history
				// from the DB happens at the top of the loop (as with transient retry),
				// so this is the only point where a full request is issued again.
				broadcastToNarrator(narratorId, {
					type: "model_unavailable_recovered",
					narratorId,
					model: mu.model,
					nugModelId: mu.nugModelId,
					waitKind: mu.waitKind,
					quotaProvider: mu.quotaProvider,
				});
				parentNotifyHandle?.onRecovered();
				await narratorService.updateStatus(narratorId, "working");
				if (keptPartial) {
					runState.input.media = undefined;
					runState.input.text = "";
					runState.input.images = undefined;
				}
				// Stateful providers (codex) reuse an upstream session keyed by
				// narratorId. Keep `conversationId` stable so prompt_cache_key /
				// session-id retain cache affinity; only reset the upstream session
				// chain so rebuilt history is not chained to a stale
				// previous_response_id.
				if (usesStatefulModel(resolved.provider, resolved.model)) {
					active._resetUpstreamSessionOnNextRequest = true;
				}
				return true;
			};

			// --- Pre-flight: the model is already known to be unavailable ---
			// The catalog records an outage as soon as one request is refused, so a
			// later turn on the same model can know upfront. Waiting here instead of
			// sending the request saves a full history upload, and it does not depend
			// on the gateway's error text being recognized. A model whose state is
			// unknown is treated as usable, so this never blocks a working model.
			{
				const known = resolveKnownUnavailableNugModel(resolved.model, resolved.provider);
				// A NUG outage has no known end, so an auto: session moves rather than waits.
				if (known && (await switchAutoSource())) continue;
				if (known && active.alive) {
					const resumed = await suspendUntilModelRecovered({
						message: `Model ${known.model} is recorded as temporarily unavailable; waiting for it to recover before sending the request.`,
						model: known.model,
						providerId: known.providerId,
						providerPrefix: known.providerPrefix,
						nugModelId: known.nugModelId,
					});
					if (!resumed) break;
					// Re-resolve from the loop top: the user may have switched models
					// while this turn was suspended.
					runState.recovery.transientRetries = 0;
					continue;
				}
			}

			active._tokenUsageBaseline = active._requestTokenTotal ?? 0;
			active._interruptCleanupDone = false;
			const fallbackWarnings = newMediaFallbackWarnings(
				preparedHistory.mediaFallbackWarnings ?? [],
			);
			if (fallbackWarnings.length)
				await processEvent(
					{ type: "media_fallback", warnings: fallbackWarnings },
					eventContext,
					hooks,
				);
			// Only an already-admitted continuation can reach another model pass. Its
			// outcome supersedes the failed pass, including cleanup's eager error latch
			// and diagnostics. Otherwise a later success would still stop inbox wakes
			// at finalization. Keep genuine terminal failures latched when no pass follows.
			if (
				(runState.hadError || terminalStatus) &&
				active.alive &&
				owner.isCurrent() &&
				!config.signal.aborted
			) {
				const resumed = await narratorService.updateStatus(narratorId, "working", {
					unlessArchived: true,
				});
				if (resumed === false) {
					runState.wasInterrupted = true;
					break;
				}
				// Cancellation may have landed while the status write was pending. Leave
				// its abort handling to the executor as before.
				if (active.alive && owner.isCurrent() && !config.signal.aborted) {
					runState.hadError = false;
					terminalStatus = undefined;
					runState.finalText = "";
				}
			}
			if (checkpointIdentity) bindCheckpointGateActor(config.signal, checkpointIdentity);
			const result = await executeAgentLoop({
				config,
				// Only input no persisted row carries; the projected history holds the rest.
				userText: preparedHistory.currentText,
				history: { rows: preparedHistory.modelMessages, built: preparedHistory.history },
				startedWithToolResults: preparedHistory.endsWithToolResults,
				images: loopImages,
				media: preparedHistory.currentMedia,
				eventContext,
				hooks,
			}).finally(() => {
				// Account before workspace restarts, limits, or thrown-error exits.
				runState.totalTokens += accountTokenUsageForTurn(active);
			});
			runState.lastPass = result;
			if (
				active._workspacePassInvalidated &&
				!active._workspaceInstallFailed &&
				!active.abortController.signal.aborted
			) {
				// Rebuild config, permissions, skills, prompt and file-reference lanes together.
				// The notice is a row, so the next pass and every rebuild send the same words.
				active._workspacePassInvalidated = false;
				await deliverInjection(narratorId, {
					source: "workspace_changed",
					...sideCarBodyWithText("workspace_changed", { kind: "notice" }, locale),
					locale,
				});
				runState.input.media = undefined;
				runState.input.text = "";
				runState.input.images = undefined;
				continue;
			}
			if (toolCallLimitExceeded) {
				// Stop before any retry, review/task continuation or buffered-message replay.
				// A new explicit user turn can still start normally; no persistent latch.
				runState.hadError = true;
				runState.wasInterrupted = true;
				const partialId = active._partialMessageId;
				active._partialMessageId = undefined;
				await finalizeInterruptedRun(active, narratorId, partialId);
				break;
			}
			runState.recovery.overflowRetries = resetContextOverflowRetriesAfterProgress(
				runState.recovery.overflowRetries,
				result.completedAssistantTurn,
			);

			// Track the latest pass's final text for the Stop hook (set on every pass,
			// so the most recent assistant text / error message wins regardless of how
			// the loop ultimately terminates).
			if (result.finalText || result.reasoningOnlyIdle) {
				runState.finalText = result.finalText;
			}

			// Track whether the latest pass ended by hitting the max-turns limit.
			// Refreshed every pass (unconditionally) so that if the loop continues
			// afterwards — e.g. goal continuation or a buffered message — and ends
			// normally, this is cleared back to false before the Stop hook fires.
			runState.hitMaxTurns = result.maxTurnsExceeded === true;

			const searchScope = getSearchExecutionScope();
			if (searchScope && (searchScope.remainingTurns <= 0 || result.maxTurnsExceeded)) {
				// No retry/spec/goal continuation can acquire a fresh budget implicitly.
				const completedNaturally =
					result.completedNaturally === true &&
					!result.hasError &&
					!result.maxTurnsExceeded &&
					!result.aborted &&
					!result.interrupted &&
					!result.contextLengthExceeded &&
					!result.requestTooLarge &&
					!result.silentDisconnect &&
					!result.paymentRequired &&
					!result.modelUnavailable &&
					!result.retryableError;
				if (!completedNaturally) {
					// Recovery signals often leave hasError=false and finalText contains
					// partial assistant output, not the upstream failure. Keep their specific
					// error instead of masking it with the exhausted-budget fallback.
					const message =
						result.paymentRequired?.message ||
						result.modelUnavailable?.message ||
						result.requestTooLarge?.message ||
						result.retryableError ||
						(result.hasError && !result.maxTurnsExceeded ? result.finalText : "") ||
						(result.silentDisconnect ? "Codex WebSocket silent disconnect" : "") ||
						(result.contextLengthExceeded ? "Error: context length exceeded" : "") ||
						(result.aborted ? "Aborted" : "") ||
						new SearchExecutionBudgetExceededError().message;
					const errorCode = result.paymentRequired
						? "payment_required"
						: (result.retryableErrorCode ?? result.errorCode);
					const diagnostics =
						result.modelUnavailable?.diagnostics ??
						result.requestTooLarge?.diagnostics ??
						result.retryableDiagnostics ??
						result.errorDiagnostics;
					runState.hadError = true;
					runState.finalText = message;
					await updateTerminalStatus({
						substatus: ["error"],
						errorMessage: message,
						errorCode,
						diagnostics,
					});
					active.events.emit("event", {
						type: "error",
						data: { message, errorCode, diagnostics },
					});
				}
				break;
			}

			// Suppress runaway auto-continuation when a continuation pass makes no effective
			// progress: either it called no tools, or it repeatedly hit the same protected-task
			// reflection denial. A different denial starts a fresh count; real tool progress resets it.
			const continuationKind = active._continuationTurn;
			if (continuationKind) {
				const stall = computeContinuationStallState(continuationKind, result, {
					count: active._continuationStallCount ?? 0,
					key: active._continuationStallKey,
				});
				active._continuationStallCount = stall.count;
				active._continuationStallKey = stall.key;
				active._continuationSuppressed = stall.suppressed;
				if (stall.suppressed && stall.key?.startsWith("task-reflection:")) {
					logger.warn("Suppressing repeated protected-task reflection continuation", {
						narratorId,
						continuationKind,
						stallCount: stall.count,
					});
				}
				active._continuationTurn = undefined;
			} else {
				active._continuationStallCount = 0;
				active._continuationStallKey = undefined;
				active._continuationSuppressed = false;
			}

			const recoveryState = runState.recovery;
			const recovery = selectRuntimeRecovery(recoveryState, {
				result,
				aborted: active.abortController.signal.aborted,
				planApproved: !!active._planApprovedContinue,
				stateful: usesStatefulModel(resolved.provider, resolved.model),
				maxTransientRetries: getMaxTransientRetries(),
			});
			// [continuation-source: abort-before-recovery]
			if (recovery.kind === "aborted") {
				const partialId = active._partialMessageId;
				active._partialMessageId = undefined;
				await finalizeInterruptedRun(active, narratorId, partialId);
				runState.wasInterrupted = true;
				break;
			}

			// [continuation-source: payment-required]
			if (recovery.kind === "payment" && result.paymentRequired && active.alive) {
				const partialId = active._partialMessageId;
				active._partialMessageId = undefined;
				if (partialId) {
					await finalizeOrCleanupPartialMessage(partialId, narratorId);
				}
				terminalStatus = {
					substatus: ["payment_required"],
					errorCode: "payment_required",
					errorMessage: JSON.stringify({ type: "payment_required", ...result.paymentRequired }),
				};
				await narratorService.updateStatus(narratorId, restingStatus(), terminalStatus);
				active.events.emit("event", {
					type: "payment_required",
					data: result.paymentRequired,
				});
				runState.hadError = true;
				break;
			}

			// --- Blocked, but recoverable: suspend and wait for recovery ---
			// Either a NUG model whose credential pool is disabled, or an exhausted
			// Kimi/OpenCode allowance or a timed upstream capacity/rate limit. Instead of replaying the full request
			// (re-uploading the entire history) over and over, suspend the narrator and
			// wait on whatever tells us recovery happened — the availability poller for
			// credentials, the published reset instant for quota. Then resume by
			// rebuilding history from the DB and issuing one fresh request.
			// [continuation-source: model-unavailable]
			if (recovery.kind === "model-unavailable" && result.modelUnavailable && active.alive) {
				const mu = result.modelUnavailable;
				const waitKind = providerWaitKind(mu);
				const isTimedWait = waitKind !== "credentials";
				const quotaResetAt =
					isTimedWait && typeof mu.quotaResetAt === "number" ? mu.quotaResetAt : undefined;
				const quotaResumeAt =
					isTimedWait && typeof mu.resumeAt === "number" ? mu.resumeAt : undefined;
				/**
				 * Why this quota wall is being reported instead of parked on.
				 *
				 * Three causes, one exit. `reset-beyond-budget` and `reset-unknown` are the
				 * loop's verdict (the reset is further out than the wait budget allows, or
				 * nothing upstream said when it is). `wait-budget-spent` is this run's (every
				 * suspension costs a full history re-upload, so a reset that keeps resolving
				 * to "soon" must not become a replay loop).
				 *
				 * All produce the same user-facing outcome, so they share a branch and differ
				 * only by the reason code — a divergence here would mean one of them silently
				 * loses the reset instant that makes the error actionable.
				 */
				const quotaRefusalReason = !isTimedWait
					? undefined
					: quotaResumeAt === undefined
						? quotaResetAt === undefined
							? "reset-unknown"
							: "reset-beyond-budget"
						: runState.recovery.quotaWaits >= MAX_QUOTA_WAITS_PER_RUN
							? "wait-budget-spent"
							: undefined;
				// An auto: session moves to another source instead of reporting the wall or
				// waiting past a cache lifetime. A wait it would refuse counts as unbounded.
				if (await switchAutoSource(quotaRefusalReason ? undefined : quotaResumeAt)) {
					continue;
				}
				if (quotaRefusalReason) {
					// Serialized as a payload rather than left as the raw upstream text, on
					// the `payment_required` pattern: `errorMessage` is the only failure
					// carrier that survives to the next page load, so the reset instant has
					// to ride in it for the panel to explain the wall in the user's language
					// after a refresh. `reason` lets the non-waiting causes stay
					// distinguishable in logs without changing what the user is told.
					// `type` names the plan (KIMI_QUOTA_EXHAUSTED / OPENCODE_QUOTA_EXHAUSTED)
					// so the message says whose allowance is spent.
					const quotaCode =
						waitKind === "quota" ? quotaExhaustedCode(mu.quotaProvider) : "provider_wait_exhausted";
					terminalStatus = {
						substatus: ["error"],
						errorCode: quotaCode,
						errorMessage: JSON.stringify({
							type: quotaCode,
							waitKind,
							quotaProvider: mu.quotaProvider,
							reason: quotaRefusalReason,
							model: mu.model,
							provider: mu.provider,
							providerPrefix: mu.providerPrefix,
							quotaBucket: mu.quotaBucket,
							quotaResetAt,
						}),
					};
					await updateTerminalStatus({
						...terminalStatus,
						diagnostics: mu.diagnostics,
					});
					active.events.emit("event", {
						type: "error",
						data: { message: mu.message, diagnostics: mu.diagnostics },
					});
					// Deliberately NOT broadcasting `model_unavailable_recovered`: it tells
					// the client the block cleared and it is resuming, which is false here and
					// would flash a green "quota restored" notice over the error. The client
					// drops its waiting notice from the status change this write produces.
					logger.warn("Timed provider refusal reported instead of waited on", {
						waitKind,
						narratorId,
						quotaProvider: mu.quotaProvider ?? "kimi",
						providerId: mu.providerId,
						model: mu.model,
						reason: quotaRefusalReason,
						quotaBucket: mu.quotaBucket,
						quotaResetAt,
						quotaWaits: runState.recovery.quotaWaits,
					});
					runState.finalText = mu.message;
					runState.hadError = true;
					break;
				}
				// The gateway just refused this model, which is first-hand proof it
				// cannot serve right now. Record that in the model cache before
				// waiting: the poller decides recovery from the cache, and a
				// snapshot taken before the outage would otherwise report the model
				// as available and resume immediately, only to fail again.
				if (mu.providerId && mu.nugModelId) {
					markNugCachedModelUnavailable(mu.providerId, mu.nugModelId);
				}
				if (quotaResumeAt) runState.recovery.quotaWaits += 1;
				const resumed = await suspendUntilModelRecovered(mu);
				if (!resumed) break;
				runState.recovery.transientRetries = 0;
				continue;
			}

			// --- Context length exceeded: emergency compact/retry ---
			// [continuation-source: context-overflow]
			if (recovery.kind === "overflow" && active.alive) {
				// Finalize or clean up the partial message from the failed turn.
				// If tools were already executed, the message is kept so the
				// retry's rebuilt history includes them.
				const partialId = active._partialMessageId;
				active._partialMessageId = undefined;
				if (partialId) {
					await finalizeOrCleanupPartialMessage(partialId, narratorId);
				}

				const overflow = await handleContextOverflow({
					narratorId,
					locale,
					provider: active.provider,
					model: active.model,
					contextPercentBefore: active._contextUsagePct,
					overflowRetries: runState.recovery.overflowRetries,
					maxRetries: MAX_CONTEXT_OVERFLOW_RETRIES,
					baselineCompactSeq,
					signal: active.abortController.signal,
					onBroadcast: (event) =>
						broadcastToNarrator(narratorId, event as Parameters<typeof broadcastToNarrator>[1]),
				});

				runState.recovery.overflowRetries = overflow.overflowRetries;
				// A compact can settle concurrently with an interruption. Do not
				// turn cancellation into a recovery failure or authorize another request.
				if (active.abortController.signal.aborted) {
					await finalizeInterruptedRun(active, narratorId, undefined);
					runState.wasInterrupted = true;
					break;
				}

				if (overflow.action === "retry_compacted") {
					// Keep conversationId stable for prompt-cache affinity. Compact may
					// already have reset the upstream session via resetActiveUpstreamSession;
					// still set the flag so a non-compact ride-on cannot chain a stale
					// previous_response_id. Do not null _persistedConversationId here —
					// the id did not change on this path.
					active._resetUpstreamSessionOnNextRequest = true;
					runState.recovery.transientRetries = 0;
					continue;
				}

				// All attempts failed
				const failure = getContextOverflowFailureError(overflow.reason);
				logger.error("Context length exceeded after recovery failed", {
					narratorId,
					reason: overflow.reason,
				});
				await updateTerminalStatus({
					substatus: ["error"],
					errorMessage: failure.message,
					errorCode: failure.errorCode,
				});
				active.events.emit("event", {
					type: "error",
					data: { message: failure.message, errorCode: failure.errorCode },
				});
				runState.finalText = failure.message;
				runState.hadError = true;
				break;
			}

			// --- Request body too large: leave the oldest media out, then send again ---
			// [continuation-source: request-too-large]
			if (recovery.kind === "request-too-large" && active.alive) {
				const partialId = active._partialMessageId;
				active._partialMessageId = undefined;
				const keptPartial = partialId
					? await finalizeOrCleanupPartialMessage(partialId, narratorId)
					: false;
				const outcome = await omitMediaFromOversizedRequest({
					narratorId,
					resolved,
					locale,
					undeliveredOmissions: runState.recovery.undeliveredMediaOmissions,
				});
				if (active.abortController.signal.aborted) {
					await finalizeInterruptedRun(active, narratorId, undefined);
					runState.wasInterrupted = true;
					break;
				}
				if (outcome.action === "retry") {
					if (outcome.undelivered) runState.recovery.undeliveredMediaOmissions += 1;
					// After a completed or retained step, resume from history. The original
					// input is no longer the tail and would be sent again as a new prompt.
					if (result.completedAssistantTurn || keptPartial) {
						runState.input = { kind: "current", text: "" };
					}
					// The sent prefix changed, so a stateful upstream cannot continue from it.
					active._resetUpstreamSessionOnNextRequest = true;
					runState.recovery.transientRetries = 0;
					continue;
				}
				const { message, diagnostics } = recovery.refusal;
				await updateTerminalStatus({
					substatus: ["error"],
					errorCode: REQUEST_BODY_TOO_LARGE,
					// The payload survives a page reload, which the error code does not.
					errorMessage: JSON.stringify({ type: REQUEST_BODY_TOO_LARGE, message }),
					diagnostics,
				});
				active.events.emit("event", {
					type: "error",
					data: { message, errorCode: REQUEST_BODY_TOO_LARGE, diagnostics },
				});
				runState.finalText = message;
				runState.hadError = true;
				break;
			}

			// [continuation-source: transient-error]
			// [continuation-source: silent-disconnect]
			if (active.alive && (recovery.kind === "backoff" || recovery.kind === "retry-exhausted")) {
				const outcome = await executeRuntimeRetry(recoveryState, recovery, {
					narratorId,
					locale,
					signal: active.abortController.signal,
					finalizePartial: async () => {
						const partialId = active._partialMessageId;
						active._partialMessageId = undefined;
						return partialId ? finalizeOrCleanupPartialMessage(partialId, narratorId) : false;
					},
				});
				runState.recovery.transientRetries = recoveryState.transientRetries;
				if (outcome.kind === "aborted") {
					const partialId = active._partialMessageId;
					active._partialMessageId = undefined;
					await finalizeInterruptedRun(active, narratorId, partialId);
					runState.wasInterrupted = true;
					break;
				}
				if (outcome.kind === "replay") {
					if (outcome.keptPartial) {
						runState.input.media = undefined;
						runState.input.text = "";
						runState.input.images = undefined;
					}
					// Keep conversationId stable across transient replay so the next
					// request reuses the same prompt_cache_key / session-id.
					active._resetUpstreamSessionOnNextRequest = outcome.resetUpstreamSession;
					continue;
				}
				await updateTerminalStatus({
					substatus: ["error"],
					errorMessage: outcome.error,
					diagnostics: result.retryableDiagnostics,
				});
				active.events.emit("event", {
					type: "error",
					data: { message: outcome.error, diagnostics: result.retryableDiagnostics },
				});
				runState.finalText = outcome.error;
				runState.hadError = true;
				break;
			}

			// [continuation-source: max-turns-spec-continuation]
			if (result.maxTurnsExceeded && active.alive && !runState.hadError) {
				const continuationPrompt = await continueForSpec("maxTurns", false);
				if (continuationPrompt) {
					await narratorService.updateStatus(narratorId, "working");
					runState.input.media = undefined;
					runState.input.text = "";
					runState.input.images = undefined;
					continue;
				}
			}

			// A failed turn whose source can no longer serve (every Codex account used up, every
			// key of a relay out of allowance): an auto: session moves on. Routing keeps the same
			// source while it still counts as able, so an ordinary error does not switch.
			if (
				result.hasError &&
				!result.maxTurnsExceeded &&
				!runState.hadError &&
				(await switchAutoSource())
			) {
				continue;
			}
			if (result.hasError && active.alive && !runState.hadError) {
				const partialId = active._partialMessageId;
				active._partialMessageId = undefined;
				if (partialId) {
					await finalizeOrCleanupPartialMessage(partialId, narratorId);
				}
				await updateTerminalStatus({
					substatus: ["error"],
					errorMessage: result.finalText,
					errorCode: result.errorCode,
					diagnostics: result.errorDiagnostics,
				});
				active.events.emit("event", {
					type: "error",
					data: { message: result.finalText, diagnostics: result.errorDiagnostics },
				});
				runState.finalText = result.finalText || "Agent run failed";
				runState.hadError = true;
				break;
			}

			// Reset transient retry counter on success or after a non-retried silent disconnect.
			runState.recovery.transientRetries = 0;
			// The quota budget bounds CONSECUTIVE suspensions: a pass that got through
			// proves the last wait actually recovered, so a long autonomous run may wait
			// out a later window too instead of failing on its fourth wall in a day.
			// Walls that keep refusing without any progress still hit the cap.
			runState.recovery.quotaWaits = 0;

			// "completion_limit" (provider hit its max output tokens) and "resumable_error"
			// (a transient failure occurred after partial output was already produced, e.g. a
			// NUG-reported stream disconnect) both resume from partial output the same way —
			// only the continuation prompt shown to the model differs.
			//
			// The decision itself lives in `planTurnInterruption`, shared with the subagent
			// loop: this branch and its subagent counterpart were two hand-written copies of
			// one rule, which is exactly how they drift. `suppressed: !active.alive` reproduces
			// the old `&& active.alive` guard — an interrupted pass on a dead session resets the
			// counter and falls through to the normal termination path.
			// [continuation-source: interruption-continuation]
			const interruptionPlan = selectRuntimeInterruption(runState.recovery, result, {
				suppressed: !active.alive,
				maxRetries: MAX_INTERRUPTION_RETRIES,
			});
			if (interruptionPlan.action !== "none") {
				const continuationLogLabel = interruptionContinuationLabel(
					interruptionPlan.reason,
					"primary",
				);
				if (interruptionPlan.action === "stop") {
					// Completion-limit exhaustion still falls through with its real partial
					// output. A resumable upstream failure must instead retain the last failed
					// attempt's diagnostics in a durable error card when continuation is spent.
					logger.warn(`${continuationLogLabel}: max retries reached, stopping`, {
						narratorId,
						retries: interruptionPlan.retries,
					});
					if (interruptionPlan.reason === "resumable_error" && result.interruptionError) {
						await updateTerminalStatus({
							substatus: ["error"],
							errorMessage: result.interruptionError,
							diagnostics: result.interruptionDiagnostics,
						});
						active.events.emit("event", {
							type: "error",
							data: {
								message: result.interruptionError,
								diagnostics: result.interruptionDiagnostics,
							},
						});
						runState.finalText = result.interruptionError;
						runState.hadError = true;
						break;
					}
				} else if (interruptionPlan.action === "replay") {
					logger.info(`${continuationLogLabel}: replaying interrupted tool-result turn`, {
						narratorId,
						retries: interruptionPlan.retries,
					});
					runState.input.media = undefined;
					runState.input.text = "";
					runState.input.images = undefined;
					continue;
				} else {
					const continueText = getToolMessage(interruptionPlan.promptKey, locale);
					// Resume prompt synthesized by the loop, not typed by anyone.
					const userMsg = await messageWriters.persistUserMessage(
						narratorId,
						continueText,
						[{ type: "text", text: continueText }],
						undefined,
						undefined,
						{
							origin: "system",
							originLabel: formatOriginLabel("autoContinuation"),
						},
					);
					broadcastToNarrator(narratorId, {
						type: "user_message",
						narratorId,
						message: fileReferenceMessageForDisplay(userMsg),
					});
					active.events.emit("event", {
						type: "user_message",
						data: fileReferenceMessageForDisplay(userMsg),
					});
					await narratorService.updateStatus(narratorId, "working");
					runState.input.media = undefined;
					runState.input.text = continueText;
					runState.input.images = undefined;
					continue;
				}
			}

			if (result.shouldUpdateTitle) {
				shouldUpdateTitle = true;
			}

			// Plan approved — abort was triggered by onExitPlanMode so we persist
			// a user message and restart the loop to drive plan execution.
			// [continuation-source: plan-approved]
			if (
				active._planApprovedContinue === "compact" ||
				active._planApprovedContinue === "continue"
			) {
				const isCompact = active._planApprovedContinue === "compact";
				active._planApprovedContinue = undefined;
				active.abortController = new AbortController();

				if (isCompact) {
					await narratorService.updateStats(narratorId, 0);
				}

				// An outline plan starts from its first step that can start, named in the prompt
				// (outline P2 PR 8); a plan-file plan gets the prompt it always did.
				const outlinePlan = active._outlinePlanApproved;
				active._outlinePlanApproved = undefined;
				const continuePrompt = outlinePlan
					? await (
							await import("../outline-plan-mode")
						).startApprovedOutlinePlan({
							narratorId,
							approved: outlinePlan,
							locale,
							compact: isCompact,
						})
					: getToolMessage(isCompact ? "planCompactContinue" : "exitPlanModeApproved", locale);

				// If the user edited the plan, append the diff to the prompt
				// (only for non-compact — compact already has the edited plan in system prompt)
				const planDiff = pendingPlanDiff.get(narratorId);
				if (planDiff) pendingPlanDiff.delete(narratorId);
				const basePrompt =
					!isCompact && planDiff && !outlinePlan
						? getToolMessageWithParams("exitPlanModeApprovedWithDiff", locale, {
								diff: planDiff,
							})
						: continuePrompt;

				// Check for chained feedback — merge with diff if both exist
				const fb = pendingFeedback.get(narratorId);
				if (fb) pendingFeedback.delete(narratorId);
				// An outline plan's message names the step started for the session: it is kept, the
				// approver's words follow it.
				const promptText = fb
					? basePrompt !== continuePrompt || outlinePlan
						? `${basePrompt}\n\n${fb.feedbackText}`
						: fb.feedbackText
					: basePrompt;

				// Retrieve the approver identity (userId + whether a human or the plan
				// reflection approved) so the injected turn is attributed correctly.
				const approverId = pendingPlanApprover.get(narratorId);
				if (approverId) pendingPlanApprover.delete(narratorId);
				const approverSource = pendingPlanApproverSource.get(narratorId);
				if (approverSource) pendingPlanApproverSource.delete(narratorId);

				// Attribution lives in its own pure module (precedence documented there):
				// chained feedback → the typist, else a recorded human approver, else the
				// plan reflection's "计划反思" identity, else the auto-continuation card.
				const { originOptions, createdBy } = resolvePlanApprovalAttribution({
					hasFeedback: !!fb,
					feedbackUserId: fb?.userId ?? null,
					approverId,
					approverSource,
				});
				const userMsg = await messageWriters.persistUserMessage(
					narratorId,
					promptText,
					[{ type: "text", text: promptText }],
					undefined,
					createdBy,
					originOptions,
				);
				broadcastToNarrator(narratorId, {
					type: "user_message",
					narratorId,
					message: fileReferenceMessageForDisplay(userMsg),
				});
				active.events.emit("event", {
					type: "user_message",
					data: fileReferenceMessageForDisplay(userMsg),
				});
				await narratorService.updateStatus(narratorId, "working");
				runState.input.media = undefined;
				runState.input.text = promptText;
				runState.input.images = undefined;
				continue;
			}

			// User interrupt: stop the outer loop here. Without this guard, a post-abort
			// tool_result can make executeAgentLoop return before narrator-session notices
			// the interrupted state, causing pending-permission aborts to incorrectly
			// continue into buffered-message / done handling.
			if (result.aborted || active.abortController.signal.aborted) {
				// The stop may have landed during the awaits since the pass returned.
				const partialId = active._partialMessageId;
				active._partialMessageId = undefined;
				await finalizeInterruptedRun(active, narratorId, partialId);
				runState.wasInterrupted = true;
				break;
			}

			// Check for chained feedback BEFORE marking idle/unread — when the user
			// approves a permission with attached text, the loop is aborted right
			// after the tool completes so the feedback is injected immediately
			// instead of waiting for the entire turn to finish.
			// [continuation-source: permission-feedback]
			const fb = pendingFeedback.get(narratorId);
			if (fb) {
				pendingFeedback.delete(narratorId);
				// The approver's attached text is human input, like an adopted queue item.
				await adoptHumanPrincipal(fb.userId);
				const userMsg = await messageWriters.persistUserMessage(
					narratorId,
					fb.feedbackText,
					[{ type: "text", text: fb.feedbackText }],
					undefined,
					fb.userId ?? undefined,
					{ origin: "user" },
				);
				broadcastToNarrator(narratorId, {
					type: "user_message",
					narratorId,
					message: fileReferenceMessageForDisplay(userMsg),
				});
				active.events.emit("event", {
					type: "user_message",
					data: fileReferenceMessageForDisplay(userMsg),
				});
				await narratorService.updateStatus(narratorId, "working");
				runState.input.media = undefined;
				runState.input.text = fb.feedbackText;
				// Approving a permission with attached text starts a new pass here, so a
				// cut-in message queued during the same tool call needs its boundary back.
				await rearmCutInSoftStopBeforeContinuing(active);
				continue;
			}

			// Agent loop done — update stats (always, even if we continue with buffered messages)
			await narratorService.updateStats(narratorId, 0);

			// Compact after a complete turn when context usage reaches compactStart.
			// This is a fallback — the mid-turn context_usage handler may have already started
			// a background compact.
			// [continuation-source: post-turn-compact]
			if (
				active._contextUsagePct != null &&
				(compactDoneFlag || hasPendingHistoryCompact(narratorId))
			) {
				logger.debug("Dropping stale post-turn context usage: prior compact not yet applied", {
					narratorId,
					contextPct: active._contextUsagePct,
				});
				active._contextUsagePct = undefined;
			}
			if (active._contextUsagePct != null && !compactLocks.has(narratorId)) {
				// Settings may have changed since request end. Recompute both sides from one window.
				const { model, provider } = resolveProviderAndModel(active.model, active.provider);
				const snapshot = usageInCurrentWindow(
					active._lastTokenUsage?.contextSnapshot,
					model,
					provider,
				);
				const postTurnContextPct = snapshot ? snapshot.percentage : active._contextUsagePct;
				const { compactStart } =
					snapshot?.contextWindow != null
						? contextThresholdsForWindow(snapshot.contextWindow)
						: getContextThresholds(model, provider);
				active._contextUsagePct = undefined;

				if (postTurnContextPct != null && postTurnContextPct >= compactStart) {
					const boundaryMessageId = await narratorService.getCompactBoundaryMessage(
						narratorId,
						getAutoCompactKeepPairs(),
					);

					if (boundaryMessageId) {
						logger.info("Triggering background compact (post-turn)", {
							narratorId,
							boundaryMessageId,
							contextPct: postTurnContextPct,
							threshold: compactStart,
						});

						// Fire-and-forget: compact runs in the background.
						// On completion it resets the narrator's conversationId so the next
						// agent loop iteration starts a fresh API conversation.
						runCustomCompact(narratorId, locale, boundaryMessageId, { mode: "background" }).catch(
							(compactErr) => {
								logger.error("Auto-compact failed", {
									narratorId,
									error: String(compactErr),
								});
							},
						);
					} else {
						logger.info("Compact requested but not enough messages to compact", {
							narratorId,
							contextPct: postTurnContextPct,
						});
					}
				}
			}

			// Queued completions and inbound messages keep a successful turn running.
			// They are not recovery authorization: preserve them if this pass failed,
			// just as the buffered-input path below does, rather than retrying a terminal
			// error merely to acknowledge a notice that arrived before the failure.
			// [continuation-source: injection-drain]
			if (!runState.hadError) {
				const bgCompletionPrompt = await drainAndPersistPendingInjections(active);
				if (bgCompletionPrompt) {
					await narratorService.updateStatus(narratorId, "working");
					runState.input.media = undefined;
					runState.input.text = "";
					runState.input.images = undefined;
					// This drain starts a fresh pass before the buffer consumer below is
					// reached, which would strand a cut-in message for the rest of the loop.
					await rearmCutInSoftStopBeforeContinuing(active);
					continue;
				}
			}

			// Queued input BEFORE transitioning to idle/unread — this prevents spurious
			// notifications when there are queued messages. When the loop had an error,
			// skip consumption so queued messages are preserved for retry or dismissal.
			// [continuation-source: buffered-message]
			if (!runState.hadError) {
				const next = await consumeNextInput();
				if (next === "continue") continue;
				if (next === "break") break;
			}

			// The pass above ended early only to let a queued message cut in, but the
			// queue is now empty — the user cancelled it while the current tool call was
			// still running. The model's work is unfinished, so resume the turn instead
			// of settling idle (which would look like the narrator stopping on its own
			// right after that tool call).
			// [continuation-source: soft-stop-recovery]
			if (active._bufferSoftStopTaken) {
				active._bufferSoftStopTaken = false;
				if (!runState.hadError && active.alive) {
					logger.info("Resuming turn after a cancelled cut-in queued message", { narratorId });
					await narratorService.updateStatus(narratorId, "working");
					runState.input.media = undefined;
					runState.input.text = "";
					runState.input.images = undefined;
					continue;
				}
			}

			// [continuation-source: spec-continuation]
			const continuationPrompt = await continueForSpec("spec", runState.hadError);
			if (continuationPrompt) {
				await narratorService.updateStatus(narratorId, "working");
				// The continuation prompt was persisted as a system message; the next
				// provider call only needs an empty turn to advance the conversation.
				runState.input.media = undefined;
				runState.input.text = "";
				runState.input.images = undefined;
				continue;
			}

			// [continuation-source: compact-restart]
			// A late compact only resumes an unfinished pass. A naturally completed
			// response must never issue an empty extra request merely to consume a compact.
			if (
				shouldResumeAfterCompact(
					{ ...result, hasError: runState.hadError },
					compactDoneFlag || hasPendingHistoryCompact(narratorId),
					active.abortController.signal.aborted,
				)
			) {
				runState.input.media = undefined;
				runState.input.text = "";
				runState.input.images = undefined;
				continue;
			}

			// No buffered messages — now transition to idle/unread (triggers notifications)
			if (!runState.hadError) {
				// A scheduled task's run this session never answered: one reminder, taken up by the
				// drain below like any other notice.
				if (!runState.wasInterrupted && !active.abortController.signal.aborted)
					await remindOfScheduledRuns(
						narratorId,
						locale,
						async () => (await narratorService.getColumns(narratorId, { traits: true })).traits,
					);

				// A long outline turn that left a task in progress without touching any task ends
				// with one line for the next turn. A queued injection continuing this run drops it.
				const turnEndNote = await decideOutlineTurnEndNote(active, {
					givingBackTeamTasks:
						!personRun() &&
						!runState.wasInterrupted &&
						!active.abortController.signal.aborted &&
						!outlinePersonHourRunning(narratorId) &&
						!(await workPendingAtEnd().catch(() => true)),
				});

				// Drain any queued injection FIRST, before flipping the DB status to idle.
				// This closes the window where status is already idle (visible to clients /
				// route admission) while this loop is still running and about to pick up more
				// work. If anything is queued, keep the status working and continue this loop
				// instead of going idle at all.
				// [continuation-source: pre-idle-injection-drain]
				const bgCompletionAfterIdle = await drainAndPersistPendingInjections(active);
				if (bgCompletionAfterIdle) {
					await narratorService.updateStatus(narratorId, "working");
					runState.input.media = undefined;
					runState.input.text = "";
					runState.input.images = undefined;
					continue;
				}

				if (!run) {
					await narratorService.compareAndSetStatus(
						narratorId,
						["working", "waiting"],
						restingStatus(),
						{ substatus: ["unread"] },
					);
				}
				if (turnEndNote) await deliverOutlineTurnEndNote(active, turnEndNote);
				// The run finalizer commits its terminal before the public idle write.
			}

			active.events.emit("event", { type: "done", data: null });
			break;
		}
	} catch (err) {
		historyPreparation?.finish(err);
		rethrowCheckpointPause(err);
		// Checkpoint-backed shutdown parks teardown errors at the existing pause gate.
		// Keep the run active for the next process instead of publishing a false failure.
		await waitForRestartBeforeFailure(active.abortController.signal).catch((error) => {
			rethrowCheckpointPause(error);
			throw error;
		});
		if (pendingBufferedDelivery) {
			try {
				await restoreBufferedMessage(narratorId, pendingBufferedDelivery);
			} catch (restoreError) {
				logger.error("Failed to restore undelivered buffered message", {
					narratorId,
					error: String(restoreError),
				});
			}
			pendingBufferedDelivery = undefined;
		}
		if (active.abortController.signal.aborted) {
			runState.wasInterrupted = true;
		} else {
			// Lock contention ends the run with the localized DB_BUSY catalog error rather than the
			// driver text; a persistence-barrier error already carries that code itself.
			const errorMsg = serializeCatalogErrorMessage(
				err instanceof CriticalEventPersistenceError
					? err
					: (dbBusyErrorFrom(err, "agent_loop") ?? err),
			);
			logger.error("Narrator loop error", {
				...historyPreparationFailure(err),
				narratorId,
				error: err instanceof Error ? err.message : String(err),
			});
			try {
				await withDbRetry(
					() =>
						updateTerminalStatus({
							substatus: ["error"],
							errorMessage: errorMsg,
						}),
					{ label: "runAgentLoop.updateErrorStatus" },
				);
			} catch (statusErr) {
				logger.error("Failed to persist narrator error status", {
					narratorId,
					error: String(statusErr),
				});
			}
			runState.finalText = errorMsg;
			runState.hadError = true;
			active.events.emit("event", { type: "error", data: { message: errorMsg } });
		}
	} finally {
		historyPreparation?.finish();
		// A request that ended without reporting its end (abort, a throw out of the stream)
		// left its usage snapshot held in memory; the run's end writes it.
		await flushNarratorContextUsage(narratorId).catch((error: unknown) =>
			logger.warn("Failed to write the held context usage snapshot", {
				narratorId,
				error: String(error),
			}),
		);
		// The run ended: the session's claims go on the idle lease while it waits for its next
		// turn, a subagent's pass to its root, and the unfinished team tasks of a run the system
		// started that ended by itself are given back with a handoff. Detached work joins the
		// database shutdown drain; a checkpoint pause is not a natural run end.
		if (outlineLeases)
			void trackCommunicationWork(
				outlineLeases.stop({
					natural:
						!checkpointPause &&
						!runState.hadError &&
						!runState.wasInterrupted &&
						!active.abortController.signal.aborted,
					// A subagent's run is never a person's hour of its own: its claims pass to its root.
					person: personRun() && !isSubagent,
					reply: runState.finalText,
					forTaskId: runForTaskId,
					pending: workPendingAtEnd,
				}),
			);
		unregisterUpdateLoop();
		// Pausing ends only this process's execution. Retain pending tools, model override,
		// turn/status and publication reservations for the replacement owner.
		if (checkpointPause && owner.isCurrent()) {
			active._loopRunning = false;
			active.alive = false;
			active._resumeBufferedAfterLoop = false;
			if (active._gitTrackTimer) clearTimeout(active._gitTrackTimer);
			if (activeNarrators.get(narratorId) === active) activeNarrators.delete(narratorId);
			clearStreamingSnapshot(narratorId);
			active.events.removeAllListeners();
			active._bashBeforeStatus?.clear();
		}
		// Clean up only the session owned by this execution epoch.
		if (!checkpointPause && owner.isCurrent()) {
			active._loopRunning = false;
			active.alive = false;

			// Backstop for the write-claim registry: `onErrorCleanup` covers the loop's own
			// abort/error events, but a throw out of executeAgentLoop itself never reaches
			// it. Any claim still in flight once the loop is over belongs to a tool that
			// will never report a result, and leaving it open makes its declared paths
			// shadow every later window in this worktree. Idempotent — sealing an already
			// closed claim does nothing.
			if (active._isInGitRepo) abandonSessionTreeSnapshots(active, narratorId);

			try {
				const cleared = await clearPipelineStateIfActive(narratorId);
				if (cleared) {
					logger.info("Cleared stale pipeline state after narrator loop", { narratorId });
				}
			} catch (err) {
				logger.warn("Failed to clear stale pipeline state after narrator loop", {
					narratorId,
					error: err instanceof Error ? err.message : String(err),
				});
			}

			// --- Stop hooks ---
			// Fire once per completed response turn when the capability ceiling allows
			// hooks. Covers every termination path: normal done, error, and user
			// interrupt. Hook failures never affect narrator state, but their actual
			// execution must settle before file-revert admission can be granted.
			if (runState.stopHooks && !checkpointPause) {
				await (async () => {
					try {
						const stopReason = runState.hadError
							? "error"
							: runState.wasInterrupted
								? "aborted"
								: runState.hitMaxTurns
									? "max_turns"
									: "done";
						const { hookService } = await import("../hook-service");
						await hookService.runHooks(
							"Stop",
							{
								hook_event_name: "Stop",
								narrator_id: narratorId,
								project_id: active._projectId,
								cwd: active.cwd,
								stop_reason: stopReason,
								stop_error: runState.hadError,
								last_assistant_text: runState.finalText.slice(0, 2000),
								duration_ms: Date.now() - loopStartedAt,
								total_tokens: runState.totalTokens,
							},
							active._projectId,
						);
					} catch (err) {
						logger.warn("Stop hook execution failed", {
							narratorId,
							error: err instanceof Error ? err.message : String(err),
						});
					}
				})();
			}

			// Restore model after temporary override (slash command with modelOverride.mode="temporary")
			// Read from DB so this survives server restarts. There is no backend-neutral
			// pending-restore port yet; PG must skip this SQLite-only fallback explicitly.
			if (hasPostgresRuntime()) {
				logger.warn("Skipping pending model restore: PostgreSQL narrator port is unavailable", {
					narratorId,
				});
			} else {
				try {
					const restoreModel = await createRuntimeFinalizationReads(db).restoreModel(narratorId);
					if (restoreModel) {
						updateNarratorModel(narratorId, restoreModel);
						// The primary active is already marked dead above, so the live
						// updater only propagates to followers; still publish this DB restore.
						broadcastToNarrator(narratorId, {
							type: "model_changed",
							narratorId,
							model: restoreModel,
						});
					}
				} catch (err) {
					logger.error("Failed to restore model after temporary override", {
						narratorId,
						error: String(err),
					});
				}
			}

			if (active._gitTrackTimer) clearTimeout(active._gitTrackTimer);
			active._preparedPlanModes?.clear();
			if (activeNarrators.get(narratorId) === active) activeNarrators.delete(narratorId);
			planModeAskedOnce.delete(narratorId);
			clearStreamingSnapshot(narratorId);
			// Finalization cancels leftover resources, not the completed user turn.
			// Preserve real cancellation before the internal cleanup abort changes the signal.
			abortedBeforeCleanup = active.abortController.signal.aborted;
			active.abortController.abort();
			active.events.emit("event", { type: "done", data: null });
			active.events.removeAllListeners();

			// --- Clean up per-narrator entries in global containers to prevent memory leaks ---
			// These containers are module-level (hotSafe) and persist across narrator sessions.
			// Without cleanup, entries accumulate on every interrupt/retry/error cycle.

			// 1. pendingPermissions: key = toolCallId, value.narratorId identifies the owner
			for (const [key, perm] of pendingPermissions) {
				if (perm.narratorId === narratorId) {
					try {
						perm.cleanup();
					} catch (e) {
						logger.debug("Failed to cleanup pending permission", {
							toolCallId: key,
							error: String(e),
						});
					}
					pendingPermissions.delete(key);
				}
			}

			// 2-5. Containers keyed directly by narratorId
			pendingFeedback.delete(narratorId);
			pendingPlanCompact.delete(narratorId);
			pendingPlanApprover.delete(narratorId);
			pendingPlanApproverSource.delete(narratorId);
			pendingPlanDiff.delete(narratorId);
			// Soft-stop bookkeeping never survives the loop that owns it.
			active._bufferSoftStop = false;
			active._bufferSoftStopTaken = false;
			// 6. Subagent team tracking — alias registry and file change records
			clearAliasRegistry(narratorId);
			clearTeamFileChanges(narratorId);
			// When the loop ended with an error or was interrupted while buffered
			// messages exist, preserve those messages so the user can retry / the
			// next activation consumes them automatically.  Notify the frontend so
			// it keeps showing the queued messages.
			// DB rows are kept in sync:
			// - error/interrupted-with-queue: rows stay (recovered on next startup or consumed on retry)
			// - normal: rows are deleted (queue fully consumed)
			const hasBuffered = (await getBufferedMessagesAsync(narratorId)).length > 0;
			if (runState.hadError || (runState.wasInterrupted && hasBuffered)) {
				// Only broadcast buffer_preserved on error — when interrupted the
				// auto-resume below will immediately consume the first message, so
				// showing a "preserved" notification would be misleading.
				if (runState.hadError) {
					const preserved = await getBufferedMessagesAsync(narratorId);
					if (preserved?.length) {
						broadcastToNarrator(narratorId, {
							type: "buffer_preserved",
							narratorId,
							messages: toBufferSummary(preserved),
						});
					}
				}
			}
			// No terminal queue clear: messages accepted after the last read belong to the next run.
			if (
				!runState.hadError &&
				(await hasInboxKind(narratorId, ["user_input", "agent_message", "task_notice"]))
			)
				active._resumeBufferedAfterLoop = true;

			// 6. Per-narrator git status Promise cache (Bash before-status snapshots)
			active._bashBeforeStatus?.clear();

			// Safety net: transient "reflecting"/"reasoning" tags are added mid-turn
			// (danger/task reflection gates, streaming reasoning) and cleared by
			// event-driven or status-transition code. Some escape paths — a
			// compareAndSetStatus no-op after status drift, a silent disconnect break,
			// or a DB lock swallowing the clear — can leave one stuck, which pins the
			// sidebar tab icon purple until the next server restart. The loop has now
			// fully ended, so neither tag should survive; strip any leftover here.
			for (const staleTag of ["reflecting", "reasoning"] as const) {
				if (active._substatus.has(staleTag)) active._substatus.delete(staleTag);
			}
			if (hasPostgresRuntime()) {
				logger.warn(
					"Skipping persisted transient substatus cleanup: PostgreSQL narrator port is unavailable",
					{
						narratorId,
					},
				);
			} else {
				try {
					const statusPatch =
						await createRuntimeFinalizationReads(db).clearTransientStatusPatch(narratorId);
					if (statusPatch) {
						(
							await import("../background-occupancy-store")
						).backgroundOccupancyStore.refreshNarrator(narratorId);
						broadcastToNarrator(narratorId, {
							type: "substatus_change",
							narratorId,
							...statusPatch,
						});
					}
				} catch (err) {
					logger.warn("Failed to clear stale transient substatus after narrator loop", {
						narratorId,
						error: err instanceof Error ? err.message : String(err),
					});
				}
			}

			if (shouldUpdateTitle) {
				generateAndSetTitle(narratorId, locale).catch(() => {});
			}
			active._provisionalTitle = undefined;

			// Auto-resume: when the loop was interrupted and buffered messages remain,
			// consume them. This makes priority messages run at the next safe boundary
			// without waiting for manual input. `/new` drains immediately; `/goal`
			// starts a Spec continuation and leaves later queued messages in order.
			// Messages can also arrive during a normal finalizer now that busy covers
			// its full lifetime. Let the post-release check drain those rather than
			// leaving them stranded (or clearing them as the old early-idle path did).
			active._resumeBufferedAfterLoop = !runState.hadError;

			// Wait until every old-session cleanup step is complete before broadcasting
			// the recovery card. Otherwise a fast click could start a new session while
			// this finally block still owns and clears narrator-scoped state.
			if (pendingWorkingDirectoryRecovery) {
				try {
					await narratorService.persistDisplayMessage(narratorId, "", [
						{
							type: "cwd_recovery",
							missingCwd: pendingWorkingDirectoryRecovery.missingCwd,
							suggestedCwd: pendingWorkingDirectoryRecovery.suggestedCwd,
						},
					]);
				} catch (err) {
					logger.error("Failed to persist missing workdir recovery notice", {
						narratorId,
						error: String(err),
					});
				}
			}
		}
	}

	const aborted =
		runState.wasInterrupted || (abortedBeforeCleanup ?? active.abortController.signal.aborted);
	await endTurnForRuntime(narratorId, turnId, {
		status: aborted ? "interrupted" : runState.hadError ? "failed" : "completed",
		stopReason: aborted
			? "user_interrupt"
			: runState.hadError
				? "error"
				: runState.hitMaxTurns
					? "max_turns"
					: "end_turn",
	});
	let finalText = runState.finalText;
	if (runState.lastPass?.paymentRequired)
		finalText = `Payment required: ${runState.lastPass.paymentRequired.message}`;
	if (runState.hadError && !aborted)
		await withRunDbRetry("runAgentLoop.lastStopReason", () =>
			db
				.update(narrators)
				.set({ lastStopReason: "error" })
				.where(eq(narrators.id, narratorId))
				.run(),
		);
	return {
		started: true,
		allowInboxWake: !runState.hadError && !aborted,
		separateHumanInput,
		terminalStatus,
		finalText,
		hasError: runState.hadError,
		aborted,
		contextLengthExceeded: runState.hadError && runState.lastPass?.contextLengthExceeded === true,
		lastPass: runState.lastPass,
	};
}
