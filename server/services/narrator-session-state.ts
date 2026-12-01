import { AsyncLocalStorage } from "node:async_hooks";
import type { EventEmitter } from "node:events";
import type { FileReferenceSnapshot } from "@shared/file-reference";
import type { DangerInfo, PermissionResult, ReasoningEffort } from "../lib/agent";
import type { PendingPlanReflectionRunner } from "../lib/agent/pending-plan-reflection";
import { AsyncMutex } from "../lib/async-mutex";
import { AppError, NotFoundError } from "../lib/errors";
import { eventBus } from "../lib/event-bus";
import { hotSafe } from "../lib/hot-safe";
import { isSubagentVariant } from "../lib/narrator-utils";
import { normalizePathForComparison } from "../lib/platform-path";
import type { Locale } from "../lib/prompt-i18n";
import { isUnattendedShutdownFenced } from "../lib/shutdown-activity";
import type { ImageRef } from "../lib/uploads";
import { createRuntimeMapView, executionAdmissions } from "./agent-runtime/ownership";
import type { FrozenExecutionTarget } from "./execution-policy/types";
import { getBufferedMessages } from "./narrator-buffer";
import type { TokenUsageSnapshot } from "./narrator-event-handler";

// === ActiveNarrator interface ===

/** Ephemeral plan-mode preparation keyed by the persisted tool-call row. */
export interface PreparedPlanMode {
	toolCallId: string;
	toolUseId: string;
	planFileId: string;
	planFilePath: string;
	previousPermissionMode?: string;
}

export interface ActiveNarrator {
	abortController: AbortController;
	narratorId: string;
	conversationId: string;
	cwd: string;
	/** Authoritative execution context installed from the committed narrator row. */
	_workspaceContext?: import("@shared/workspace-context").WorkspaceContext;
	/** End this old pass after a switch; unstarted tools must not mix identities. */
	_workspacePassInvalidated?: boolean;
	/** Installation failure blocks further tools until activation reloads persisted state. */
	_workspaceInstallFailed?: boolean;
	/** Runtime reference (e.g. __default__ or __agg__:id), never the __parent__ sentinel. */
	_modelRef?: string;
	/** Persisted selection, kept separate from the pool-authorized runtime reference. */
	_modelSelectionRef?: string;
	/** Cached model-source edge; only active sessions participate in live propagation. */
	_modelSourceNarratorId?: string | null;
	/** Invalidates asynchronous inheritance resolutions after a manual/parent model change. */
	_modelRefreshVersion?: number;
	_modelRefreshPending?: Promise<void>;
	_modelRefreshError?: unknown;
	/** Fixed effort mandated by the inherited model's selected pool entry. */
	_inheritedReasoningEffort?: ReasoningEffort;
	/** The followed source's own override; ranks below this session's override. */
	_sourceReasoningEffort?: ReasoningEffort;
	model: string;
	provider: string;
	/** Settings revision used to derive `_modelRef` / `_reasoningEffortRef` into runtime values. */
	_settingsRevision?: number;
	/** Cancels a model-unavailable wait without aborting the narrator turn. */
	_modelUnavailableWaitCancel?: () => void;
	/** Raw narrator reasoning effort override from DB. Null/undefined means follow provider/global default. */
	_reasoningEffortRef?: ReasoningEffort | null;
	/** Runtime reasoning effort to apply before the next model request. Null/undefined means use provider default. */
	reasoningEffort?: ReasoningEffort | null;
	systemPrompt: string | null;
	events: EventEmitter;
	alive: boolean;
	locale: Locale;
	/** ISO timestamp of current turn start, copied from updateStatus(thinking, setTurnStart=true). */
	_turnStartedAt?: string;
	/** Time to first text/reasoning token in current turn. */
	_ttftMs?: number;
	_usedCompactSummary?: boolean;
	/** Current context usage percentage — used for message metadata */
	_contextUsagePct?: number;
	/** Last reported metering from the provider */
	_lastMeterUsage?: number;
	_lastMeterUnit?: string;
	/** Last reported token usage snapshot from context_usage events */
	_lastTokenUsage?: TokenUsageSnapshot;
	/** Exact question events already adopted by a model request in the current pass. */
	_questionAnswerAdoptedMessageIds?: Set<string>;
	/** Complete receipt bodies already staged in Await tool results for the next request. */
	_questionAnswerFallbackMessageIds?: Set<string>;
	/** Exact authenticated user projections available to this pass; not adoption evidence. */
	_questionAnswerModelReceipts?: Map<
		string,
		import("../lib/agent/question-model-input").QuestionModelReceipt
	>;
	/** Whether to append language instruction to system prompt */
	_replyInUserLanguage?: boolean;
	/** Set when ExitPlanMode completes — the loop should restart with a user message.
	 *  "continue" = no compact; "compact" = compact was performed, needs fresh context. */
	_planApprovedContinue?: "continue" | "compact";
	/**
	 * The outline plan the approved ExitPlanMode submitted (outline P2 PR 8), settled as approved
	 * by `onExitPlanMode`: the restart starts its first step and names it.
	 */
	_outlinePlanApproved?: import("./outline-plan-mode").ApprovedOutlinePlan;
	/**
	 * Plan approval that landed while the approving response was still streaming. The
	 * restart (plan compact + pass abort) runs once that assistant message is finalized,
	 * so the response is recorded and persisted whole before the pass ends.
	 */
	_planApprovalFinish?: () => Promise<void>;
	/** Cached project ID (set when the narrator has a project context) */
	_projectId?: string;
	/** Narrator kind for specialized standalone types (e.g. "knowledge" steward). */
	_narratorKind?: "knowledge";
	/** Plan file ID — set when entering plan mode, used to lock Write/Edit to .narrafork/plans/plan-{id}.md */
	_planFileId?: string;
	/** Plan file path — set when entering plan mode, passed to EnterPlanMode tool for the prompt */
	_planFilePath?: string;
	/**
	 * Live plan-mode value for the RUNNING pass, set by a manual toggle mid-pass.
	 *
	 * `undefined` means "follow the DB snapshot taken at pass start". A manual toggle
	 * writes the DB, but the pass already captured `planMode` into its AgentConfig, so
	 * without this the running turn keeps the stale value while the permission gate
	 * (which re-reads the DB per tool call) has already switched.
	 *
	 * ⚠️ Cleared at the start of every pass. The DB is the truth; this only covers the
	 * window between "DB changed" and "the next pass re-reads it". Leaving it set would
	 * make one manual toggle permanently shadow every other path that changes plan mode
	 * (the model's own EnterPlanMode/ExitPlanMode, fork, recovery).
	 */
	_planModeLive?: boolean;
	/** Live relaxed-plan value for the running pass. Same one-pass lifetime as `_planModeLive`. */
	_relaxedPlanLive?: boolean;
	/** Prepared EnterPlanMode calls that have not committed plan mode yet. */
	_preparedPlanModes?: Map<string, PreparedPlanMode>;
	/** Legacy permission mode snapshot from before entering plan mode; retained for migration/UI context. */
	_previousPermissionMode?: string;
	/** Trailing-edge throttle timer for git status tracking */
	_gitTrackTimer?: ReturnType<typeof setTimeout>;
	/** ID of the partial assistant message being incrementally built via block_complete events */
	_partialMessageId?: string;
	/** Per-tool-call before git status cache: toolUseId → Promise<Set<filePath>> (Bash snapshot) */
	_bashBeforeStatus?: Map<string, Promise<Set<string>>>;
	/**
	 * Workspace tree hash captured before each in-flight file-mutating tool.
	 *
	 * Staged in memory rather than written immediately because the tool's
	 * `narrator_tool_calls` row is not guaranteed to exist when the pre-execution
	 * hook runs; both hashes are persisted together once the tool completes.
	 */
	_treeHashBefore?: Map<string, string>;
	/**
	 * Most recent workspace tree hash captured for this session.
	 *
	 * Reused as the next tool's "before" hash so a run of file-mutating tools costs
	 * one `write-tree` each instead of two. The reuse window is the gap between one
	 * tool finishing and the next starting, so an external edit landing inside that
	 * gap would be attributed to the next tool.
	 */
	_lastTreeHash?: string;
	/** Whether the narrator's cwd is inside a git repo (enables Bash file tracking) */
	_isInGitRepo?: boolean;
	/** Cached project git path (for skill loading) */
	_projectGitPath?: string | null;
	/** Resolved skill scan root (legacy projectGitPath or git root from cwd) */
	_skillRoot?: string | null;
	/** Resolved skill summary cache scope key for current project/cwd context. */
	_skillScopeKey?: string | null;
	/** Optional tools enabled for this session (tool names, e.g. "Terminal") */
	_enabledOptionalTools: Set<string>;
	/** Tools disabled by narrator custom traits. */
	_disabledTools: Set<string>;
	/** Skills blocked by narrator custom traits (`all` hides the Skill tool). */
	_blockedSkills: { all: boolean; names: Set<string> };
	/** Soft-stop flag: set when user approves a permission with feedbackText.
	 *  The agent loop checks this via shouldStop() after tools complete. */
	_feedbackSoftStop?: boolean;
	/** Soft-stop flag: set when a priority buffered message should run after current tools finish. */
	_bufferSoftStop?: boolean;
	/** Authoritative pending-guidance snapshot for synchronous PostgreSQL stop checks. */
	_bufferGuidancePending?: boolean;
	/** Per-pass request-only cancellation; never cancels already-running tools. */
	_guidanceAbortController?: AbortController;
	/** Urgent guidance cancels tools without ending the child runner/takeover. */
	_urgentGuidanceAbortController?: AbortController;
	/**
	 * Set when the current agent-loop pass actually ended early because of a buffered
	 * soft stop. If the queued input is gone by the time the pass returns (the user
	 * cancelled it in the meantime), the outer loop resumes the turn instead of
	 * settling idle mid-work.
	 */
	_bufferSoftStopTaken?: boolean;
	/** Set once interrupted cleanup has run for the current agent-loop iteration. */
	_interruptCleanupDone?: boolean;
	/** Whether the agent loop is currently running for this narrator. */
	_loopRunning?: boolean;
	/** Queued input is only restarted after the complete loop finalizer released admission. */
	_resumeBufferedAfterLoop?: boolean;
	/**
	 * The user who triggered the current loop turn (set on each runAgentLoop / message feed).
	 * Flows into ToolContext.userId for per-turn knowledge-base ACL. null when triggered by
	 * a background/system continuation (→ anonymous, public-only knowledge access).
	 */
	_currentUserId?: string | null;
	/** Immediate title derived from the first user message while model title generation runs. */
	_provisionalTitle?: string;
	/** Session default execution device id (null → local). Set via SwitchDevice. */
	_defaultDeviceId?: string | null;
	/** Active substatus tags for this narrator session (in-memory, synced to DB on change). */
	_substatus: Set<string>;
	/** One-shot reset for reusable upstream provider sessions before the next request. */
	_resetUpstreamSessionOnNextRequest?: boolean;
	/**
	 * One-shot: a compact opened a new epoch, so the next `auto:` resolution picks a source
	 * afresh instead of staying on the current one (§4.3 "epoch boundary").
	 */
	_autoReselectOnNextTurn?: boolean;
	/**
	 * The persisted `apiConversationId` this session started from, used as the
	 * compare-and-set baseline when teardown writes the id back.
	 *
	 * Teardown must not resurrect an id that a compact deliberately cleared: a
	 * background compact nulls the column to force a fresh upstream session, and it
	 * can settle after the turn that started it. Writing unconditionally at that
	 * point would make the next activation resume a session whose upstream state
	 * still holds the pre-compact history.
	 */
	_persistedConversationId?: string | null;
	/**
	 * Latest history compact seq that has completed while this narrator is alive,
	 * but has not yet been consumed by a rebuilt in-memory agent history.
	 */
	_pendingHistoryCompactSeq?: number;
	/** Cumulative ordinary input + output from completed requests owned by this active narrator. */
	_requestTokenTotal?: number;
	/** Cumulative request-token baseline at the start of the current pass. */
	_tokenUsageBaseline?: number;
	/** Guard against infinite auto-continuation when continuation turns make no effective progress. */
	/**
	 * Who started the run about to begin, set by its entry point and taken by the run when it
	 * starts (outline: a person's run keeps the session's unfinished team tasks for an hour, a
	 * system run that ends by itself gives them back). Unset counts as a person: only the entries
	 * that are the system's say so (wakes, notices, a session opened for a task).
	 */
	_runInitiatedBy?: "person" | "system";
	/** The outline task the run about to begin was started for (a session opened for it). */
	_runForTaskId?: string;
	/**
	 * A person acted inside the current run (outline P2 PR 10c-2): resolved its permission, plan
	 * approval or question, or answered its asynchronous question. Cleared when a run starts and
	 * read when it ends: the run then counts as a person's.
	 */
	_runPersonActed?: boolean;
	_continuationSuppressed?: boolean;
	/** Whether the current pass is a normal task continuation or a blocked-task recovery turn. */
	_continuationTurn?: "task" | "blocked";
	_continuationStallCount?: number;
	/** Identity of the repeated no-progress condition (no tools or the same reflection denial). */
	_continuationStallKey?: string;
	/** Completed tool count used to keep the spec (tasks.json) reminder cadence across loop runs. */
	_todoReminderCompletedToolCount?: number;
	/**
	 * An outline session's state when its current run started, for the turn-end note
	 * (`maybeDeliverOutlineTurnEndNote`): the completed tool count and the revision of its open
	 * tasks. Unset outside outline sessions, and once the note was left in this run.
	 */
	_outlineTurnStart?: { toolCount: number; revision: string | null };
	/** Completed tool count when the tasks.json reminder was last injected. */
	_lastTasksReminderCompletedToolCount?: number;
	/** Completed tool count when the behavior fence was last injected. */
	_lastFenceCompletedToolCount?: number;
	/** Resolved tasks.json reminder injection interval for this turn. null/undefined = follow default;
	 *  -1 = disabled; >0 = inject every N completed tool calls. */
	_tasksReminderInterval?: number;
	/** Resolved behavior-fence injection interval for this turn. null/undefined = follow default;
	 *  -1 = disabled; >0 = inject every N completed tool calls. */
	_fenceInterval?: number;
	/** Resolved whether the behavior fence rides along with the tasks.json reminder for this turn. */
	_fenceAttach?: boolean;
}

// === PendingPermission interface ===

/** Complete frozen routed target retained while permission is pending/reprocessed. */
export type PendingExecutionTarget = FrozenExecutionTarget;

/** Normalized ExitPlanMode source retained while a permission is pending/reprocessed. */
export type PendingPlanSource =
	| { kind: "inline" }
	| {
			kind: "file";
			/** Normalized path selected for the plan submission (custom or designated). */
			path: string;
			/** Canonical identity authorized during the most recent read. */
			resolvedPath: string;
			custom: boolean;
	  };

export interface PendingPermission {
	resolve: (result: PermissionResult) => void;
	cleanup: () => void;
	input: Record<string, unknown>;
	narratorId: string;
	toolName: string;
	toolUseId: string;
	broadcastTargetId: string;
	/** Parent Agent/Task/Send tool_use that owns this subagent request. */
	parentToolUseId?: string;
	cwd: string;
	locale: Locale;
	signal: AbortSignal;
	/**
	 * Complete plain-data snapshot of the routed execution identity. The backend itself is
	 * deliberately not retained; reprocessing resolves it again by device id and requires the
	 * same path flavor/runtime generation before re-authorizing any path or command.
	 */
	executionTarget?: PendingExecutionTarget;
	/** Frozen normalized source so reprocessing repeats the same inline/file flow. */
	planSource?: Readonly<PendingPlanSource>;
	planModeSoftDeny?: boolean;
	planSubmittedFromFile?: boolean;
	/**
	 * Runs this call's plan reflection on demand while its ExitPlanMode approval waits.
	 *
	 * The loop publishes it for the length of the wait (`agent/pending-plan-reflection.ts`),
	 * because only that stack frame still holds the AgentConfig and history a reflection
	 * projects from. Absent for a request raised without a live gate behind it.
	 */
	planReflection?: PendingPlanReflectionRunner;
	/** A reflection started from this wait is in flight; a second trigger is a no-op. */
	planReflectionRunning?: boolean;
	/** Aborted when the request is decided first, so a running review stops immediately. */
	planReflectionAbort?: AbortController;
	questionReflectionTimer?: ReturnType<typeof setTimeout>;
	/**
	 * Absolute epoch-ms timestamp at which automatic AskUserQuestion reflection
	 * fires. Sent to the frontend so it can render a live countdown. Undefined
	 * when reflection is not scheduled or has been disarmed/taken over.
	 */
	questionReflectionDeadline?: number;
	/**
	 * AbortController for an in-flight AskUserQuestion reflection answer
	 * generation, so a user takeover can cancel the upstream request.
	 */
	questionReflectionAbort?: AbortController;
	/**
	 * Set when the user takes over an AskUserQuestion reflection (either while it
	 * is generating or after disarming the timer). Prevents the reflection path
	 * from confirming/answering behind the user's back.
	 */
	questionReflectionStoppedByUser?: boolean;
	/**
	 * Whether a user-facing `narrator:attention` (reason=waiting_permission) was
	 * emitted for this request. Mirrors the emit in handlePermission so that
	 * resolvePermission can emit the symmetric `narrator:attention_resolved` only
	 * when an attention was actually raised (never for suppressed/takeover paths).
	 */
	attentionEmitted?: boolean;
}

// === BufferCreator interface ===

export interface BufferCreator {
	id: string;
	username: string;
	avatarColor?: string | null;
	avatarImageId?: string | null;
}

// === SavedBufferedFile interface ===

/** Shape stored in DB for text files that were saved to a temp directory. */
export interface SavedBufferedFile {
	originalName?: string;
	sourceMimeType?: string;
	filename: string;
	path: string;
	size: number;
}

// === BufferedMessage interface ===

export interface BufferedExecutionIntent {
	modelOverride?: { model: string; mode: "temporary" | "permanent" };
	/** Built-in control command; execute only after the previous owner has finalized. */
	controlCommand?: boolean;
	/** Host-only scheduler identity, retained until a queued input starts its own run. */
	scheduledTaskId?: string;
	/** Text a person said (a bot's chat): never parsed as a queued `/new` or `/goal`. */
	literal?: boolean;
}

export interface BufferedMessage {
	hasComposerDocument?: boolean;
	composerDocument?: import("@shared/composer-document").ComposerDocument;
	queueMode?: import("@shared/buffer-queue-mode").BufferQueueMode;
	executionIntent?: BufferedExecutionIntent;
	id: string;
	text: string;
	/** Server-accepted immutable bytes; summaries expose only reference metadata. */
	fileReferences?: FileReferenceSnapshot[];
	images?: ImageRef[];
	media?: import("@shared/media-attachments").MediaRef[];
	textFiles?: File[];
	bufferedAt: string;
	commandText?: string | null;
	/** runBashFirst command to execute before the prompt when this message is consumed. */
	bashCommand?: string | null;
	createdBy?: string | null;
	creator?: BufferCreator | null;
	/** True when this queued message was inserted with priority/cut-in-line semantics. */
	priority?: boolean;
	/** Paths of text files persisted to disk (for DB recovery). */
	_savedFiles?: SavedBufferedFile[];
	/** Mailbox-owned staging directory identity (not the mailbox row id). */
	_stagingId?: string;
	/** Durable independent /new recipient, reused across explicit retries. */
	_independentNewNarratorId?: string;
	/** Durable completion receipt: no source payload needs replaying. */
	_independentNewCompleted?: boolean;
	_recipientMessageId?: string;
	state?: "queued" | "failed";
	error?: string | null;
	_mailboxClaim?: import("./agent-runtime/mailbox-types").MailboxClaim;
}

// === NarratorEvent type ===

export type NarratorEvent =
	| { type: "user_message"; data: unknown }
	| { type: "assistant_message"; data: unknown }
	| { type: "stream_event"; data: unknown }
	| { type: "tool_progress"; data: unknown }
	| { type: "result"; data: unknown }
	| { type: "error"; data: { message: string } }
	| { type: "interrupted"; data: { message: string } }
	| {
			type: "context_usage";
			data: {
				percentage: number;
				promptTokens?: number;
				contextWindow?: number;
				isEstimated?: boolean;
			};
	  }
	| { type: "done"; data: null };

// === Module-level state (hotSafe) ===

/** Session settings/cache view, not an independent execution authority. */
export const activeNarrators = createRuntimeMapView("session");

export interface NarratorRuntimeModel {
	requestedModel: string;
	provider: string;
	model: string;
	/** Actual execution value; model above remains the upstream bare identifier. */
	concreteValue?: string;
	settingsRevision?: number;
	resolvedAt: number;
}

const RECENT_RUNTIME_MODELS_MAX = 256;
const RECENT_RUNTIME_MODEL_TTL_MS = 30 * 60 * 1_000;
const recentRuntimeModels = hotSafe<Map<string, NarratorRuntimeModel>>(
	"narrafork.recentRuntimeModels",
	() => new Map(),
);

export function recordNarratorRuntimeModel(
	narratorId: string,
	requestedModel: string,
	provider: string,
	model: string,
	concreteValue?: string,
	settingsRevision?: number,
): void {
	const previous = recentRuntimeModels.get(narratorId);
	const sourceChanged =
		!previous ||
		previous.requestedModel !== requestedModel ||
		previous.provider !== provider ||
		previous.model !== model ||
		previous.concreteValue !== concreteValue;
	recentRuntimeModels.delete(narratorId);
	recentRuntimeModels.set(narratorId, {
		requestedModel,
		provider,
		model,
		concreteValue,
		settingsRevision,
		resolvedAt: Date.now(),
	});
	while (recentRuntimeModels.size > RECENT_RUNTIME_MODELS_MAX) {
		const oldest = recentRuntimeModels.keys().next().value;
		if (oldest === undefined) break;
		recentRuntimeModels.delete(oldest);
	}
	if (sourceChanged)
		eventBus.emit({
			type: "narrator:ws_broadcast",
			narratorId,
			message: { type: "runtime_model_changed", narratorId },
		});
}

export function clearNarratorRuntimeModel(narratorId: string): void {
	recentRuntimeModels.delete(narratorId);
}

export function getNarratorRuntimeModel(
	narratorId: string,
	currentModel: string,
): NarratorRuntimeModel | null {
	const entry = recentRuntimeModels.get(narratorId);
	if (!entry) return null;
	if (Date.now() - entry.resolvedAt > RECENT_RUNTIME_MODEL_TTL_MS) {
		recentRuntimeModels.delete(narratorId);
		return null;
	}
	// A delayed read may still carry the previous selection. It must not erase a
	// newer execution observation belonging to the narrator's current selection.
	return entry.requestedModel === currentModel ? entry : null;
}

export interface KnowledgeInjectionCycleState {
	seq: number;
	ids: Set<string>;
}

export const knowledgeInjectionCycleStates = hotSafe<Map<string, KnowledgeInjectionCycleState>>(
	"narrafork.knowledgeInjectionCycleStates",
	() => new Map(),
);

/**
 * Reset reusable upstream provider/session state for the active narrator before
 * its next model request. Returns false when the narrator is not currently active.
 *
 * Breaking transport continuation is not a new cache identity. Compact and
 * replay can require a full request while retaining the same conversation key.
 * Callers that explicitly cleared persisted identity must opt into moving the
 * teardown CAS baseline. Existing compact writers clear the stored id, so their
 * callers pass persistedIdentityCleared while preserving the live conversation key.
 */
export function resetActiveUpstreamSession(
	narratorId: string,
	options: { persistedIdentityCleared?: boolean } = {},
): boolean {
	const active = activeNarrators.get(narratorId);
	if (!active?.alive) return false;
	active._resetUpstreamSessionOnNextRequest = true;
	if (options.persistedIdentityCleared) active._persistedConversationId = null;
	return true;
}

/**
 * Drop the cached workspace tree hash for every session sharing a worktree.
 *
 * `_lastTreeHash` is reused as the next tool's `before` boundary, so anything
 * that changes the worktree behind the session's back must invalidate it. A
 * rollback does exactly that: it rewrites files without going through a tool.
 *
 * Leaving the cache in place is not merely a stale-attribution problem. Segment
 * planning decides "nothing else wrote in between" by testing
 * `previous.after === next.before`, so a `before` describing a state that no
 * longer exists can make two segments merge that should have stayed split — and
 * a merged span reverses whatever another actor wrote inside it.
 *
 * Every active session on the same worktree is cleared, not just the narrator
 * that triggered the rollback: a shared worktree means the write landed in their
 * workspace too. Matching is by normalized path so `/a/b` and `/a/b/` agree.
 */
export function invalidateWorkspaceTreeCache(worktreePath: string): void {
	const target = normalizePathForComparison(worktreePath);
	for (const active of activeNarrators.values()) {
		if (normalizePathForComparison(active.cwd) !== target) continue;
		active._lastTreeHash = undefined;
	}
}

/**
 * Whether any live agent loop is currently running against this worktree.
 *
 * Scoped to the workspace rather than one narrator on purpose. A rollback competes
 * with whoever is writing the *directory*, and that is not only the narrator being
 * rolled back: subagents share their parent's cwd, and a background subagent keeps
 * writing after the parent loop returned — so the parent reads as idle while its
 * child is still mutating files. Other narrators working in the same directory are
 * the same situation.
 *
 * Reads `_loopRunning` rather than the DB status because that flag is the
 * authoritative in-memory signal; a status row can lag behind a turn that is still
 * draining.
 */
export function isWorkspaceBeingWritten(worktreePath: string): boolean {
	const target = normalizePathForComparison(worktreePath);
	for (const active of activeNarrators.values()) {
		if (
			!narratorLoopAdmissions.has(active.narratorId) &&
			(!active.alive || active._loopRunning !== true)
		)
			continue;
		if (normalizePathForComparison(active.cwd) === target) return true;
	}
	return false;
}

/**
 * Mark that a completed history compact still needs to be picked up by the
 * active agent loop's in-memory history/system prompt before more auto-compact
 * triggers are allowed.
 */
export function markActiveHistoryCompactPending(narratorId: string, seq?: number | null): boolean {
	const active = activeNarrators.get(narratorId);
	if (!active?.alive) return false;
	const nextSeq = typeof seq === "number" ? seq : 0;
	active._pendingHistoryCompactSeq = Math.max(active._pendingHistoryCompactSeq ?? 0, nextSeq);
	// The compact opened a new epoch: the cache the sticky source held is gone.
	active._autoReselectOnNextTurn = true;
	return true;
}

/**
 * Whether a completed history compact is still waiting to be reflected in the
 * active agent loop's in-memory history. While true, additional auto-compact
 * triggers must be suppressed to avoid compacting the same stale context twice.
 */
export function hasPendingHistoryCompact(narratorId: string): boolean {
	const active = activeNarrators.get(narratorId);
	return active?._pendingHistoryCompactSeq != null;
}

/** Clear the pending-history-compact marker once the active history has caught up. */
export function clearActiveHistoryCompactPending(narratorId: string): void {
	const active = activeNarrators.get(narratorId);
	if (active) active._pendingHistoryCompactSeq = undefined;
}

export const narratorCreationLocks = hotSafe<Map<string, Promise<ActiveNarrator>>>(
	"narrafork.narratorCreationLocks",
	() => new Map(),
);

export const pendingPermissions = hotSafe<Map<string, PendingPermission>>(
	"narrafork.pendingPermissions",
	() => new Map(),
);

export interface PendingDangerConfirmation {
	narratorId: string;
	fingerprint: string;
	expiresAt: number;
	summary: string;
}

export const pendingDangerConfirmations = hotSafe<Map<string, PendingDangerConfirmation>>(
	"narrafork.pendingDangerConfirmations",
	() => new Map(),
);

export interface PendingDangerReflection {
	narratorId: string;
	requestId: string;
	toolCallId: string;
	toolUseId: string;
	toolName: string;
	broadcastTargetId: string;
	parentToolUseId?: string;
	input: Record<string, unknown>;
	fingerprint: string;
	danger: DangerInfo;
	startedAt: number;
	/** Abort controller for the bounded automatic reflection loop only. */
	reflectionAbortController?: AbortController;
	/** True when the user stopped the automatic reflection loop but left permission pending. */
	reflectionStoppedByUser?: boolean;
	/** True when this danger reflection stands in for plan-mode soft-deny approval. */
	planModeSoftDeny?: boolean;
	resolve: (result: PermissionResult) => void;
	cleanup: () => void;
}

export const pendingDangerReflections = hotSafe<Map<string, PendingDangerReflection>>(
	"narrafork.pendingDangerReflections",
	() => new Map(),
);

export const pendingFeedback = hotSafe<
	Map<
		string,
		{
			toolUseId: string;
			feedbackText: string;
			/** The approver, so the injected feedback turn is attributed to them. */
			userId?: string | null;
		}
	>
>("narrafork.pendingFeedback", () => new Map());

export const pendingPlanCompact = hotSafe<Set<string>>(
	"narrafork.pendingPlanCompact",
	() => new Set(),
);

export const pendingPlanApprover = hotSafe<Map<string, string>>(
	"narrafork.pendingPlanApprover",
	() => new Map(),
);

/**
 * Who approved an ExitPlanMode plan: a real user ("user") or the plan reflection
 * ("reflection"). Set alongside `pendingPlanApprover` (user path) or by the
 * reflection confirmation path, read once by the `_planApprovedContinue`
 * persistence branch, then cleared. Separate from `pendingPlanApprover` so a
 * sentinel user id never leaks into the real user-id space.
 */
export const pendingPlanApproverSource = hotSafe<Map<string, "user" | "reflection">>(
	"narrafork.pendingPlanApproverSource",
	() => new Map(),
);

export const pendingPlanDiff = hotSafe<Map<string, string>>(
	"narrafork.pendingPlanDiff",
	() => new Map(),
);

export const planModeAskedOnce = hotSafe<Set<string>>(
	"narrafork.planModeAskedOnce",
	() => new Set(),
);

/**
 * Narrators whose plan mode was toggled manually mid-pass, so the system prompt must be
 * rebuilt at the next turn boundary.
 *
 * The plan-mode reminder (the read-only constraint, the designated plan file path, the
 * ExitPlanMode submission rules) lives ONLY in the system prompt, and that prompt is
 * fixed when a pass starts. Without a rebuild the model is never told it entered plan
 * mode, yet the permission gate is already denying its writes and demanding a plan file
 * it has never heard of.
 *
 * A one-shot marker rather than a persisted column: it is consumed by the act of
 * rebuilding. Persisting it would make a fork or a history replay re-trigger a rebuild
 * that already happened (the same reason `InjectionSchedule` is a parameter).
 */
const pendingPlanModePromptRebuild = hotSafe<Set<string>>(
	"narrafork.pendingPlanModePromptRebuild",
	() => new Set(),
);

/**
 * Ask the running loop to rebuild its system prompt at the next turn boundary.
 *
 * Returns false when the narrator has no live session: there is no pass holding a stale
 * prompt, and the next activation builds a fresh one from the DB anyway.
 */
export function requestPlanModePromptRebuild(narratorId: string): boolean {
	const active = activeNarrators.get(narratorId);
	if (!active?.alive) return false;
	pendingPlanModePromptRebuild.add(narratorId);
	return true;
}

/** Take the pending rebuild request, if any. One-shot: a second call returns false. */
export function consumePlanModePromptRebuild(narratorId: string): boolean {
	return pendingPlanModePromptRebuild.delete(narratorId);
}

/** Drop a pending rebuild request (session teardown / recreation). */
export function clearPlanModePromptRebuild(narratorId: string): void {
	pendingPlanModePromptRebuild.delete(narratorId);
}

/**
 * Extra owners of a narrator's `working`/`waiting` status that are NOT an agent loop.
 *
 * Some parent-side work runs with no `activeNarrators` entry at all (subagent
 * recovery stages, the recovery Await batch, planned-update recovery). Those
 * legitimately hold the narrator in a running status, so a busy check based only
 * on `_loopRunning` would wrongly declare them idle. They register here for the
 * duration of that work.
 */
const narratorRuntimeClaims = hotSafe<Map<string, Set<string>>>(
	"narrafork.narratorRuntimeClaims",
	() => new Map(),
);

/**
 * Claim a narrator as busy for non-loop parent-side work. Returns a release
 * function; releasing a claim that was already released is a no-op.
 */
export function claimNarratorRuntime(narratorId: string, token: string): () => void {
	assertNarratorNotReverting(narratorId);
	const claims = narratorRuntimeClaims.get(narratorId) ?? new Set<string>();
	claims.add(token);
	narratorRuntimeClaims.set(narratorId, claims);
	return () => {
		const current = narratorRuntimeClaims.get(narratorId);
		if (!current) return;
		current.delete(token);
		if (current.size === 0) narratorRuntimeClaims.delete(narratorId);
	};
}

export function hasNarratorRuntimeClaim(narratorId: string): boolean {
	return (narratorRuntimeClaims.get(narratorId)?.size ?? 0) > 0;
}

/**
 * Whether this narrator legitimately owns a `working`/`waiting` DB status right now.
 *
 * This is the authoritative in-memory answer to "is this narrator actually busy",
 * and it is deliberately broader than `_loopRunning`:
 * - a live agent loop (`activeNarrators` + `_loopRunning`);
 * - a permission or danger reflection awaiting a decision, which suspends the
 *   loop but keeps the turn alive;
 * - a registered runtime claim for loop-less parent-side work.
 *
 * Two consumers depend on it:
 * - status mirroring for a subagent's permission gates, which must never promote
 *   an idle parent into a fake running state;
 * - the reverse reconcile in `reconcileRunningStatus`, which repairs a DB status
 *   that outlived every runtime owner.
 *
 * Only pending entries OWNED by this narrator count. An entry whose
 * `broadcastTargetId` merely points here belongs to a subagent, and a subagent's
 * pause is not the parent's work.
 */
export const narratorLoopAdmissions = executionAdmissions;

export function isNarratorRuntimeBusy(narratorId: string): boolean {
	if (narratorLoopAdmissions.has(narratorId)) return true;
	const active = activeNarrators.get(narratorId);
	if (active?.alive === true && active._loopRunning === true) return true;
	if (hasNarratorRuntimeClaim(narratorId)) return true;
	for (const pending of pendingPermissions.values()) {
		if (pending.narratorId === narratorId) return true;
	}
	for (const pause of pendingDangerReflections.values()) {
		if (pause.narratorId === narratorId) return true;
	}
	return false;
}

/**
 * Every narrator that currently holds runtime work, from every authority that can hold it.
 *
 * `isNarratorRuntimeBusy` answers the question for ONE id, but callers that must decide "is
 * anything running at all" cannot enumerate `activeNarrators` alone: permissions, danger
 * reflections, loop-less runtime claims and admission leases all keep a narrator busy without
 * a session entry. This is the exhaustive counterpart, and it stays here because this module
 * owns all of those maps.
 */
export function listRuntimeBusyNarratorIds(): string[] {
	const ids = new Set<string>(activeNarrators.keys());
	// Loop-less parent-side work: the claim map has no per-narrator view of its own.
	for (const narratorId of narratorRuntimeClaims.keys()) ids.add(narratorId);
	for (const pending of pendingPermissions.values()) ids.add(pending.narratorId);
	for (const pause of pendingDangerReflections.values()) ids.add(pause.narratorId);
	for (const [rootId, claims] of admissionWork) {
		ids.add(rootId);
		for (const work of claims) ids.add(work.narratorId);
	}
	return [...ids].filter(
		(narratorId) => isNarratorRuntimeBusy(narratorId) || hasNarratorAdmissionWork(narratorId),
	);
}

/** Deprecated read-only view; the mailbox is the sole queue authority. */
export const bufferedMessages = {
	async get(narratorId: string): Promise<BufferedMessage[] | undefined> {
		const messages = await getBufferedMessages(narratorId);
		return messages.length ? messages : undefined;
	},
	async has(narratorId: string): Promise<boolean> {
		return (await getBufferedMessages(narratorId)).length > 0;
	},
};

// === Shared start/history/revert admission ===

interface NarratorWorkAdmission {
	narratorId: string;
	rootId: string;
	live: boolean;
	/**
	 * Background-subagent work. A revert of the admission root does not abort it
	 * and does not wait for it; a revert of the subagent itself still does.
	 */
	survivesRootRevert: boolean;
	settled: Promise<void>;
	release: () => void;
}

interface NarratorAdmissionContext {
	work: Map<string, NarratorWorkAdmission>;
	starts: Map<string, { live: boolean }>;
}

const admissionContext = hotSafe(
	"narrafork.narratorAdmissionContext",
	() => new AsyncLocalStorage<NarratorAdmissionContext>(),
);
const admissionStartLock = hotSafe("narrafork.narratorAdmissionStartLock", () => new AsyncMutex());
const admissionWork = hotSafe<Map<string, Set<NarratorWorkAdmission>>>(
	"narrafork.narratorAdmissionWork",
	() => new Map(),
);
/**
 * Keyed by the reverted narrator. A subagent revert reserves only that subagent
 * (its parent keeps running); `rootId` lets one team's reverts serialize, since a
 * primary revert also selects its delegated children's history.
 */
const revertAdmissions = hotSafe<Map<string, { phase: "waiting" | "held"; rootId?: string }>>(
	"narrafork.narratorRevertAdmissions",
	() => new Map(),
);

/**
 * Work that holds a narrator: everything claimed under it as an admission root
 * (a primary's whole team) plus work claimed by it as a non-root member (a
 * subagent's own runner, delivery or finalization).
 */
function admissionWorkFor(narratorId: string): NarratorWorkAdmission[] {
	const result = new Set(admissionWork.get(narratorId) ?? []);
	for (const [rootId, claims] of admissionWork) {
		if (rootId === narratorId) continue;
		for (const work of claims) if (work.narratorId === narratorId) result.add(work);
	}
	return [...result];
}

/** Resolve ownership from persisted parent links, never a request's broadcast/cwd hint. */
export async function resolveNarratorAdmissionRoot(narratorId: string): Promise<string> {
	const [database, { narrators }, { eq }] = await Promise.all([
		import("../db"),
		import("../db/schema"),
		import("drizzle-orm"),
	]);
	const { db } = database;
	let postgresQuery: import("./context-composition-history").ContextQuery | undefined;
	if (database.activeDatabaseBackend === "postgres") {
		if (!database.postgresRuntime) throw new AppError("PostgreSQL runtime is not connected", 503);
		const { postgresContextQuery } = await import("./context-composition-history");
		postgresQuery = postgresContextQuery(database.postgresRuntime.client.sql);
	}
	const seen = new Set<string>();
	let id = narratorId;
	while (seen.size < 32 && !seen.has(id)) {
		seen.add(id);
		// Admission is a frequent metadata read; never load prompts or compact summaries.
		const narrator = postgresQuery
			? await postgresQuery.get<{ id: string; variant: string; parentNarratorId: string | null }>(
					`SELECT id, variant, parent_narrator_id AS "parentNarratorId"
					 FROM narrators WHERE id = ?`,
					[id],
				)
			: await db.query.narrators.findFirst({
					where: eq(narrators.id, id),
					columns: { id: true, variant: true, parentNarratorId: true },
				});
		if (!narrator) throw new NotFoundError("Narrator", id);
		if (!isSubagentVariant(narrator.variant)) return id;
		if (!narrator.parentNarratorId) break;
		id = narrator.parentNarratorId;
	}
	throw new AppError(
		"Cannot verify narrator admission root",
		409,
		"NARRATOR_ADMISSION_ROOT_INVALID",
	);
}

const BACKGROUND_ID_CHUNK = 100;

/**
 * Which of `ids` are background subagents (`narrators.is_background`).
 * Bounded by the caller's in-memory id list; each query is one chunk.
 */
export async function loadBackgroundSubagentIds(ids: readonly string[]): Promise<Set<string>> {
	const unique = [...new Set(ids)];
	const found = new Set<string>();
	if (unique.length === 0) return found;
	const [database, { narrators }, drizzle] = await Promise.all([
		import("../db"),
		import("../db/schema"),
		import("drizzle-orm"),
	]);
	const { and, eq, inArray } = drizzle;
	const { db } = database;
	let postgresQuery: import("./context-composition-history").ContextQuery | undefined;
	if (database.activeDatabaseBackend === "postgres") {
		if (!database.postgresRuntime) throw new AppError("PostgreSQL runtime is not connected", 503);
		const { postgresContextQuery } = await import("./context-composition-history");
		postgresQuery = postgresContextQuery(database.postgresRuntime.client.sql);
	}
	for (let offset = 0; offset < unique.length; offset += BACKGROUND_ID_CHUNK) {
		const chunk = unique.slice(offset, offset + BACKGROUND_ID_CHUNK);
		if (postgresQuery) {
			const rows = await postgresQuery.all<{ id: string }>(
				`SELECT id FROM narrators WHERE is_background AND id IN (${chunk.map(() => "?").join(",")})`,
				chunk,
			);
			for (const row of rows) found.add(row.id);
			continue;
		}
		const rows = await db.query.narrators.findMany({
			where: and(inArray(narrators.id, chunk), eq(narrators.isBackground, true)),
			columns: { id: true },
		});
		for (const row of rows) found.add(row.id);
	}
	return found;
}

async function narratorIsBackground(narratorId: string): Promise<boolean> {
	return (await loadBackgroundSubagentIds([narratorId])).has(narratorId);
}

export function isNarratorRevertAdmissionBlocked(narratorId: string): boolean {
	const inherited = admissionContext.getStore()?.work.get(narratorId);
	if (inherited?.live && revertAdmissions.has(inherited.rootId)) {
		// The child's lease is also stored under its root. Only that child is exempt;
		// checking the root from inside the child still sees the root's revert.
		const spared =
			inherited.survivesRootRevert &&
			inherited.narratorId === narratorId &&
			inherited.rootId !== narratorId;
		if (!spared) return true;
	}
	return revertAdmissions.has(narratorId);
}

export function assertNarratorNotReverting(narratorId: string): void {
	if (isNarratorRevertAdmissionBlocked(narratorId)) {
		throw new AppError(
			"Narrator history is reserved for a file revert",
			409,
			"NARRATOR_REVERT_IN_PROGRESS",
		);
	}
}

function claimAdmissionWork(
	narratorId: string,
	rootId: string,
	survivesRootRevert = false,
): NarratorWorkAdmission {
	let settle!: () => void;
	const settled = new Promise<void>((resolve) => {
		settle = resolve;
	});
	const work: NarratorWorkAdmission = {
		narratorId,
		rootId,
		live: true,
		survivesRootRevert,
		settled,
		release: () => {
			if (!work.live) return;
			work.live = false;
			const current = admissionWork.get(rootId);
			current?.delete(work);
			if (current?.size === 0) admissionWork.delete(rootId);
			settle();
		},
	};
	const claims = admissionWork.get(rootId) ?? new Set<NarratorWorkAdmission>();
	claims.add(work);
	admissionWork.set(rootId, claims);
	return work;
}

/**
 * A shared work lease, NOT a mutex held while a loop runs. Nested work gets its own
 * lease so detached compacts/runners cannot outlive admission. An inherited lease
 * only allows existing work to drain while an interrupting revert waits; it never
 * permits writes after the exclusive lease has been granted. A background subagent's
 * lease is the exception: it keeps running through a revert of its admission root.
 */
export function withNarratorWorkAdmission<T>(
	narratorId: string,
	fn: () => Promise<T>,
	until?: (result: T) => Promise<unknown> | undefined,
): Promise<T> {
	const inherited = admissionContext.getStore()?.work.get(narratorId);
	const enter = (rootId: string, survivesRootRevert: boolean): Promise<T> => {
		// Publishing into the root uses the child's lease object (stored under both
		// ids) but must not inherit the child's exemption.
		const survives = survivesRootRevert && narratorId !== rootId;
		const live = [...(admissionContext.getStore()?.work.values() ?? [])].filter(
			(work) => work.live,
		);
		if (isUnattendedShutdownFenced() && live.length === 0) {
			return Promise.reject(
				new AppError("Server is checking shutdown readiness", 503, "SERVER_SHUTTING_DOWN"),
			);
		}
		// A root gate covers the whole team; a subagent gate covers only that subagent,
		// so its parent and siblings keep running while it is reverted.
		for (const key of new Set([rootId, narratorId])) {
			const gate = revertAdmissions.get(key);
			if (!gate) continue;
			if (survives && key === rootId) continue;
			const draining = live.some((work) =>
				key === rootId ? work.rootId === rootId : work.narratorId === key,
			);
			if (!(gate.phase === "waiting" && draining)) {
				return Promise.reject(
					new AppError(
						"Narrator history is reserved for a file revert",
						409,
						"NARRATOR_REVERT_IN_PROGRESS",
					),
				);
			}
		}
		const lease = claimAdmissionWork(narratorId, rootId, survives);
		const parent = admissionContext.getStore();
		const work = new Map(parent?.work);
		work.set(narratorId, lease);
		// The root is also covered when a child publishes a conclusion to its parent.
		work.set(rootId, lease);
		return admissionContext.run({ work, starts: new Map(parent?.starts) }, async () => {
			try {
				const result = await fn();
				const terminal = until?.(result);
				if (terminal) void terminal.then(lease.release, lease.release);
				else lease.release();
				return result;
			} catch (error) {
				lease.release();
				throw error;
			}
		});
	};
	// Preserve the synchronous handoff from a start transaction into a background loop.
	// The background flag is read only when a root revert is already reserved; the
	// common path stays a single root lookup.
	return inherited?.live
		? enter(inherited.rootId, inherited.survivesRootRevert)
		: resolveNarratorAdmissionRoot(narratorId).then(async (rootId) => {
				const survives =
					narratorId !== rootId &&
					revertAdmissions.has(rootId) &&
					(await narratorIsBackground(narratorId));
				return enter(rootId, survives);
			});
}

/** Short start transaction: a pending revert also prevents NEW automatic turns. */
export function withNarratorStartAdmission<T>(
	narratorId: string,
	fn: () => Promise<T>,
): Promise<T> {
	assertNarratorNotReverting(narratorId);
	return withNarratorMutationAdmission(narratorId, async () => {
		assertNarratorNotReverting(narratorId);
		return fn();
	});
}

/** Fail-fast observation for new requests; a caller already holding this admission is exempt. */
export function isNarratorMutationAdmissionBusy(narratorId: string): boolean {
	if (admissionContext.getStore()?.starts.get(narratorId)?.live) return false;
	return admissionStartLock.isLocked(narratorId);
}

/**
 * The same short mutex for history/resume publication. Already-admitted delivery
 * may drain during `waiting`; new callers are rejected by the work lease. Sharing
 * this mutex removes the old resume→edit versus start→resume lock-order cycle.
 */
export function withNarratorMutationAdmission<T>(
	narratorId: string,
	fn: () => Promise<T>,
	options: { failIfBusy?: boolean } = {},
): Promise<T> {
	if (admissionContext.getStore()?.starts.get(narratorId)?.live) {
		return withNarratorWorkAdmission(narratorId, fn);
	}
	return withNarratorWorkAdmission(narratorId, async () => {
		const run = async () => {
			const parent = admissionContext.getStore();
			const token = { live: true };
			const starts = new Map(parent?.starts);
			starts.set(narratorId, token);
			try {
				return await admissionContext.run({ work: new Map(parent?.work), starts }, fn);
			} finally {
				token.live = false;
			}
		};
		if (options.failIfBusy) {
			const result = await admissionStartLock.tryAcquire(narratorId, run, 0);
			if (!result.acquired)
				throw new AppError(
					"Another workspace mutation is in progress",
					409,
					"WORKSPACE_CONTEXT_BUSY",
				);
			return result.value;
		}
		return admissionStartLock.acquire(narratorId, run);
	});
}

/**
 * Non-interrupting exclusive lifecycle reservation for automatic deletion. A pending
 * start/resume/fork already owns work, so it wins and cleanup declines immediately.
 * Held gates reject new work (including starts resolving their root across an await).
 */
export async function withIdleNarratorCleanupAdmission<T>(
	narratorIds: string[],
	fn: () => Promise<T>,
): Promise<T | null> {
	const ids = [...new Set(narratorIds)];
	if (ids.some((id) => hasNarratorAdmissionWork(id) || revertAdmissions.has(id))) return null;
	const gates = ids.map((id) => {
		const gate = { phase: "held" as const };
		revertAdmissions.set(id, gate);
		return { id, gate };
	});
	try {
		return await fn();
	} finally {
		for (const { id, gate } of gates) {
			if (revertAdmissions.get(id) === gate) revertAdmissions.delete(id);
		}
	}
}

/**
 * Includes startup and COMPLETE finalization, but does not make a background child's
 * parent busy. For a primary this is its whole team; for a subagent, only its own work.
 */
export function hasNarratorAdmissionWork(narratorId: string): boolean {
	return admissionWorkFor(narratorId).length > 0;
}

/**
 * Work a revert must drain before it can hold the narrator. Background-subagent
 * leases are marked and stay out of this set so the root revert does not wait
 * for them or cancel them.
 */
export function hasRevertBlockingAdmissionWork(narratorId: string): boolean {
	return admissionWorkFor(narratorId).some((work) => !work.survivesRootRevert);
}

/** Mark live background-subagent leases so a revert of `revertedNarratorId` leaves them running. */
export function retainBackgroundSubagentWork(
	revertedNarratorId: string,
	backgroundNarratorIds: ReadonlySet<string>,
): void {
	if (backgroundNarratorIds.size === 0) return;
	for (const work of admissionWorkFor(revertedNarratorId)) {
		if (work.narratorId !== revertedNarratorId && backgroundNarratorIds.has(work.narratorId))
			work.survivesRootRevert = true;
	}
}

/** Diagnostics only: a preview must not report its own request as unfinished work. */
export function hasOtherNarratorAdmissionWork(narratorId: string): boolean {
	const current = admissionContext.getStore()?.work.get(narratorId);
	return admissionWorkFor(narratorId).some(
		(work) => work !== current || current?.narratorId !== narratorId,
	);
}

export function listNarratorAdmissionOwners(narratorId: string): string[] {
	return [...new Set(admissionWorkFor(narratorId).map((work) => work.narratorId))];
}

export async function waitForNarratorAdmissionWork(
	narratorId: string,
	signal: AbortSignal,
): Promise<void> {
	while (hasNarratorAdmissionWork(narratorId)) {
		signal.throwIfAborted();
		await new Promise<void>((resolve, reject) => {
			const onAbort = () => {
				signal.removeEventListener("abort", onAbort);
				reject(signal.reason);
			};
			signal.addEventListener("abort", onAbort, { once: true });
			void Promise.all(admissionWorkFor(narratorId).map((work) => work.settled))
				.then(() => resolve())
				.finally(() => signal.removeEventListener("abort", onAbort));
		});
	}
	signal.throwIfAborted();
}

/**
 * Reserve starts while interrupt drains OUTSIDE the start mutex; promotion is atomic.
 *
 * `rootId` is the reverted narrator's admission root. A primary is its own root and
 * reserves its whole team. A subagent reserves only itself, but a root revert and a
 * member revert of the same team still exclude each other: the root's selection
 * reaches into delegated children's history.
 */
export function reserveNarratorRevertAdmission(
	narratorId: string,
	rootId: string = narratorId,
): {
	acquire: (
		signal: AbortSignal,
		busy: () => boolean,
		options?: { retainBackgroundSubagents?: boolean },
	) => Promise<() => void>;
	release: () => void;
} {
	assertNarratorNotReverting(narratorId);
	const teamBusy =
		rootId === narratorId
			? [...revertAdmissions.values()].some((gate) => gate.rootId === rootId)
			: revertAdmissions.has(rootId);
	if (teamBusy) {
		throw new AppError(
			"Narrator history is reserved for a file revert",
			409,
			"NARRATOR_REVERT_IN_PROGRESS",
		);
	}
	const gate = {
		phase: "waiting" as "waiting" | "held",
		...(rootId === narratorId ? {} : { rootId }),
	};
	revertAdmissions.set(narratorId, gate);
	const release = () => {
		if (revertAdmissions.get(narratorId) === gate) revertAdmissions.delete(narratorId);
	};
	return {
		release,
		acquire: (signal, busy, options) =>
			admissionStartLock.acquire(narratorId, async () => {
				signal.throwIfAborted();
				const pending = options?.retainBackgroundSubagents
					? hasRevertBlockingAdmissionWork(narratorId)
					: hasNarratorAdmissionWork(narratorId);
				if (pending || busy()) {
					throw new AppError("Narrator execution has not settled", 409, "NARRATOR_REVERT_BUSY");
				}
				gate.phase = "held";
				return release;
			}),
	};
}

// === Compact locks ===

export type CompactLockKind = "history" | "history_probe" | "segment";
export type CompactMode = "blocking" | "background";

export interface CompactLockResult {
	kind: CompactLockKind;
	/** True only when this lock actually produced or waited for a history compact. */
	compacted: boolean;
	/** Whether this compact blocked the active turn or ran in the background. */
	mode?: CompactMode;
}

export interface CompactLock {
	/** Durable marker owned by this run, once persisted. */
	messageId?: string;
	kind: CompactLockKind;
	promise: Promise<CompactLockResult>;
	/** Whether this compact blocks the active turn or runs alongside it. */
	mode?: CompactMode;
	/**
	 * Controller to cancel the in-progress summary generation. Present on the
	 * real history-compact lock (not the wrapper history_probe lock). Aborting
	 * it cancels the upstream summary model request so the user can cancel a
	 * long-running compact.
	 */
	abortController?: AbortController;
}

/** Per-narrator lock to prevent concurrent compact operations. */
export const compactLocks = hotSafe<Map<string, CompactLock>>(
	"narrafork.compactLocks.v2",
	() => new Map(),
);
