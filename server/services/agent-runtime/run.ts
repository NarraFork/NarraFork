/** One independent execution per narrator. A tool origin is history, not a result destination. */
import { readQuery, readQueryFirst } from "@server/db/worker-read";
import type { MediaRef } from "@shared/media-attachments";
import { and, asc, eq, gt, inArray } from "drizzle-orm";
import { db } from "../../db";
import { narrators } from "../../db/schema";
import { diagnosticsFromError } from "../../lib/agent/error-diagnostics";
import { AppError } from "../../lib/errors";
import { eventBus } from "../../lib/event-bus";
import { logger } from "../../lib/logger";
import { getSubagentType, parseSubstatus } from "../../lib/narrator-utils";
import type { Locale } from "../../lib/prompt-i18n";
import {
	controllerOf,
	executionPrincipalOf,
	RUNTIME_SOURCE_COLUMNS,
} from "../../lib/runtime-source";
import { withSqlTraceSpan } from "../../lib/sql-trace";
import type { ImageRef } from "../../lib/uploads";
import {
	type RunBindingInput,
	readRuntimeRegistrationColumn,
} from "../../lib/validators/runtime-registration";
import { ensureReplyContext, syncActiveReplyContext } from "../narrator-reply-context";
import {
	type ActiveNarrator,
	activeNarrators,
	hasNarratorRuntimeClaim,
	withNarratorStartAdmission,
	withNarratorWorkAdmission,
} from "../narrator-session-state";
import {
	bindCheckpointGateActor,
	registerNarratorLoop,
	waitForRestartBeforeFailure,
} from "../update-coordinator";
import { freezeCheckpointStopAdmission, matchesCheckpointRun } from "./checkpoint-stop";
import { cancelDeferredSendWake, notifyAgentInboxChanged } from "./inbox";
import {
	type ExecutionOwner,
	getRunControl,
	type RunControl,
	type RunResult,
	setRunControl,
	tryClaimExecution,
} from "./ownership";
import { getRuntimePublicationService } from "./publication";

export type { RunResult } from "./ownership";

export interface StartNarratorRunRequest {
	narratorId: string;
	locale: Locale;
	text: string;
	images?: ImageRef[];
	media?: MediaRef[];
	replyInUserLanguage?: boolean;
	/** An already prepared session (an input path persisted the user turn into it). */
	active?: ActiveNarrator;
	/**
	 * Execution principal. Omitted: the run's registered principal (recovery, Send wake)
	 * or the prepared session's. Explicit null is anonymous. Never borrowed from a
	 * related session.
	 */
	principal?: string | null;
	/** Host-only origin supplied by the scheduled task dispatch. */
	scheduledTaskId?: string;
	/** Restored from the exact mixed-answer turn on host-controlled replay. */
	crossRecallRestricted?: boolean;
	/** Host-driven wake of the same session, not a new human turn. */
	preserveScheduledOrigin?: boolean;
	/** Host-owned classification of genuinely new human input, never a replay. */
	freshHumanInput?: boolean;
	binding?: RunBindingInput;
	/** Recovery/initial launch uses the existing logical run and its absolute deadline. */
	resumeRunId?: string;
	recovered?: boolean;
	recoveryObservation?: import("../recovery-observation").RestartNarrator;
	onRegistered?: () => void;
	/** Administrative cancellation of recovery, not a calling Agent tool's signal. */
	cancelSignal?: AbortSignal;
	/** An accepted `/bash` pre-command the run executes before its first model pass. */
	prePromptBashCommand?: string;
	/**
	 * Hooks of a token-scoped recovery start: `check` runs inside the start admission
	 * and throws when the recovery owner was cancelled or replaced; `onAdmitted` runs
	 * synchronously with the execution-owner claim.
	 */
	admission?: { check(): void; onAdmitted(): void };
	/** Delegation creation already selected this run's model. */
	skipModelReselect?: boolean;
	/** Verified in the creating tool attempt, before it returned its receipt. */
	initialExecutionSegmentId?: string;
}
export interface RunHandle {
	started: boolean;
	notStartedReason?: "owned" | "admission_closed" | "cancelled";
	logicalRunId?: string;
	/** The true terminal of the run. */
	terminal: Promise<RunResult>;
	/** The terminal, rejecting when the run threw (session-level error reporting). */
	completion: Promise<RunResult>;
}

const notStarted: RunResult = {
	started: false,
	output: "",
	finalText: "",
	hasError: false,
	interrupted: false,
	timedOut: false,
};

let acceptingRuns = true;
const pendingRunCompletions = new Set<Promise<RunResult>>();
let shutdownRunFailures = 0;
export function stopNarratorRunAdmission(): void {
	acceptingRuns = false;
	freezeCheckpointStopAdmission();
}

export function getNarratorRunShutdownSnapshot() {
	return {
		stopped: !acceptingRuns,
		pending: pendingRunCompletions.size,
		failed: shutdownRunFailures,
	};
}

export async function drainNarratorRunCompletions(options: { deadlineAt: number }): Promise<void> {
	while (pendingRunCompletions.size) {
		const remaining = options.deadlineAt - Date.now();
		if (remaining <= 0) throw new Error("Narrator run cleanup drain deadline expired");
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				Promise.allSettled([...pendingRunCompletions]),
				new Promise<never>((_, reject) => {
					timer = setTimeout(
						() => reject(new Error("Narrator run cleanup drain deadline expired")),
						remaining,
					);
				}),
			]);
		} finally {
			clearTimeout(timer);
		}
	}
	if (shutdownRunFailures) throw new Error("Narrator run cleanup failed during shutdown");
}

type Session = typeof import("../narrator-session");
const session = (): Promise<Session> => import("../narrator-session");

/** The session row a run start reads once: its registration and its runtime source. */
async function readRunSource(narratorId: string, signal?: AbortSignal) {
	const row = await readQueryFirst(
		db.query.narrators.findMany({
			limit: 1,
			where: eq(narrators.id, narratorId),
			columns: {
				...RUNTIME_SOURCE_COLUMNS,
				title: true,
				model: true,
				reasoningEffort: true,
				variant: true,
				subagentType: true,
				substatus: true,
				backgroundStatus: true,
				errorMessage: true,
				ownerUserId: true,
				type: true,
			},
		}),
		{ executionPolicy: "worker-required", maxRows: 1, signal },
	);
	if (!row) throw new AppError("Narrator not found", 404, "NOT_FOUND");
	return row;
}

/**
 * Start a run of `narratorId`. Returns `started: false` when another execution owns
 * the narrator; the caller's input stays queued for that owner.
 */
export async function startNarratorRun(req: StartNarratorRunRequest): Promise<RunHandle> {
	const id = req.narratorId;
	let notStartedReason: RunHandle["notStartedReason"] = "owned";
	const launch = await withNarratorStartAdmission(id, async () => {
		if (!acceptingRuns) {
			notStartedReason = "admission_closed";
			return null;
		}
		req.admission?.check();
		if (req.cancelSignal?.aborted) {
			notStartedReason = "cancelled";
			return null;
		}
		const owner = tryClaimExecution(id, "run");
		if (!owner) return null;
		try {
			req.admission?.onAdmitted();
		} catch (error) {
			owner.release();
			throw error;
		}
		const {
			promise: terminal,
			resolve: resolveTerminal,
			reject: rejectTerminal,
		} = Promise.withResolvers<RunResult>();
		void terminal.catch(() => {});
		const run: RunControl = {
			startedAt: Date.now(),
			cancel: new AbortController(),
			timedOut: false,
			terminal,
		};
		// The initial run is already durable. Until its loop is mounted, checkpoint its
		// own execution epoch, not the creator's ordinary tool lease. A verified handoff
		// must still match after the registered loop replaces this preparing record.
		if (req.initialExecutionSegmentId && req.resumeRunId) {
			const identity = {
				narratorId: id,
				logicalRunId: req.resumeRunId,
				executionEpoch: owner.epoch,
			};
			run.releasePreparingTarget = registerNarratorLoop(id, req.locale, {
				...identity,
				userId: req.principal,
				canPauseForCheckpoint: () => owner.isCurrent() && !hasNarratorRuntimeClaim(id),
			});
			bindCheckpointGateActor(run.cancel.signal, identity);
		}
		setRunControl(owner, run);
		const completion = withSqlTraceSpan("agent", "agent run", { narratorId: id }, () =>
			withNarratorWorkAdmission(id, () => executeRun(req, owner, run)),
		).then(
			(result) => {
				run.releasePreparingTarget?.();
				resolveTerminal(result);
				return result;
			},
			(error) => {
				// Admission may fail before executeRun takes ownership of cleanup.
				run.releasePreparingTarget?.();
				owner.release();
				if (run.checkpointStop) {
					if (error !== run.checkpointStop) run.checkpointStop.cleanupFailure ??= error;
					if (error !== run.checkpointStop || run.checkpointStop.cleanupFailure !== undefined) {
						shutdownRunFailures++;
						logger.warn("Checkpoint run local cleanup failed", {
							narratorId: id,
							error: String(run.checkpointStop.cleanupFailure ?? error),
						});
					}
					rejectTerminal(run.checkpointStop);
					throw run.checkpointStop;
				}
				const failed: RunResult = {
					...notStarted,
					started: true,
					output: String(error),
					finalText: String(error),
					hasError: true,
				};
				resolveTerminal(failed);
				throw error;
			},
		);
		pendingRunCompletions.add(completion);
		void completion.then(
			() => pendingRunCompletions.delete(completion),
			(error) => {
				pendingRunCompletions.delete(completion);
				if (!acceptingRuns && run.checkpointStop !== error) shutdownRunFailures++;
			},
		);
		return { run, completion };
	});
	if (!launch) {
		const idle = Promise.resolve(notStarted);
		return { started: false, notStartedReason, terminal: idle, completion: idle };
	}
	return {
		started: true,
		logicalRunId: launch.run.logicalRunId,
		terminal: launch.run.terminal,
		completion: launch.completion,
	};
}

async function executeRun(
	req: StartNarratorRunRequest,
	owner: ExecutionOwner,
	run: RunControl,
): Promise<RunResult> {
	const id = req.narratorId;
	let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
	let removeCallerListener: (() => void) | undefined;
	let removeCancelListener: (() => void) | undefined;
	let allowInboxWake = false;
	let active: ActiveNarrator | undefined;
	let registered = false;
	try {
		// Notification locale is display-only. A trusted recovery snapshot may seed a legacy row.
		const sessionModule = await import("../narrator-session");
		const replyContext = await ensureReplyContext(
			id,
			req.recovered
				? {
						locale: req.locale,
						replyInUserLanguage: req.replyInUserLanguage ?? false,
					}
				: undefined,
		);
		// The one session construction, outside every admission transaction.
		active =
			req.active ??
			(await sessionModule.ensureNarrator(id, req.locale, req.replyInUserLanguage ?? false));
		syncActiveReplyContext(id, replyContext);
		const session = active;
		let source = await readRunSource(id, req.cancelSignal);
		// Only human input or this session's own registration establishes identity.
		// An explicitly anonymous binding must not fall through to an old session user.
		const principal =
			req.principal !== undefined
				? req.principal
				: req.binding?.principal
					? req.binding.principal.userId
					: (session._currentUserId ?? executionPrincipalOf(source)?.userId);
		if (principal === undefined) {
			logger.warn("Run not started: execution principal is unknown", {
				narratorId: id,
				entrySource: req.recovered
					? "recovery"
					: req.binding
						? "binding_start"
						: req.active
							? "prepared_session"
							: "run_start",
			});
			return notStarted;
		}
		if (getSubagentType(source.variant)) {
			const { isNewSubagentModelSelectionRun, reselectSubagentModelForNewRun } = await import(
				"../subagent-model-switch"
			);
			if (
				isNewSubagentModelSelectionRun(req) &&
				(await reselectSubagentModelForNewRun(id, principal))
			)
				source = await readRunSource(id, req.cancelSignal);
		}
		const registration = readRuntimeRegistrationColumn(source.runtimeRegistrationJson);
		const prior = registration?.run;
		// System wakes and recovery keep the scheduler's provenance. A genuine human
		// input starts a new scope, even in a session originally created by a task.
		const preserveScheduledOrigin =
			!req.freshHumanInput &&
			(req.recovered || req.preserveScheduledOrigin || source.type === "subagent");
		const scheduledTaskId =
			req.scheduledTaskId ??
			req.binding?.scheduledTaskId ??
			(preserveScheduledOrigin ? prior?.scheduledTaskId : undefined);
		const crossRecallRestricted =
			req.crossRecallRestricted ||
			req.binding?.crossRecallRestricted ||
			(!req.freshHumanInput && source.type === "subagent" && prior?.crossRecallRestricted);
		const toolUseId = registration?.historyPlacement?.toolUseId ?? prior?.deliverTo?.toolUseId;
		if (source.type === "subagent" && toolUseId && registration?.controller)
			run.historyPlacement = { parentNarratorId: registration.controller.narratorId, toolUseId };
		const pub = getRuntimePublicationService();
		// A crash between detecting an old terminal and settling local status must not
		// erase its only evidence. Inspect it BEFORE replacing the legacy registration.
		if (
			req.recovered &&
			req.resumeRunId &&
			req.resumeRunId === prior?.logicalRunId &&
			prior.deliverTo
		) {
			const state = await pub.readRunPublicationState({
				producerKind: "agent",
				taskId: id,
				recipientId: prior.deliverTo.narratorId,
				logicalRunId: prior.logicalRunId,
			});
			if (
				state.state === "settled" ||
				parseSubstatus(source.substatus).includes(`terminal_run:${prior.logicalRunId}`)
			) {
				run.finalizing = true;
				run.logicalRunId = prior.logicalRunId;
				const tags = parseSubstatus(source.substatus);
				const event = state.eventKind ?? source.backgroundStatus;
				const timedOut = event === "timed_out" || tags.includes("timeout");
				const result: RunResult = {
					...notStarted,
					started: true,
					logicalRunId: prior.logicalRunId,
					finalText: source.errorMessage ?? "",
					hasError: timedOut || event === "failed" || tags.includes("error"),
					interrupted: event === "cancelled" || tags.includes("interrupted"),
					timedOut,
				};
				// Reconcile local status only; replaying a past timeout must not stop current helpers.
				await settleStatus(id, result, {
					historyPlacement: run.historyPlacement,
					expectedLogicalRunId: prior.logicalRunId,
					recoveryObservation: req.recoveryObservation,
				});
				req.onRegistered?.();
				allowInboxWake = !result.hasError && !result.interrupted;
				return result;
			}
		}
		// Old registrations are input to history/recovery only. Explicit undefineds clear
		// the old fields even when registerRun is merging the very same logical run.
		const { binding } = await pub.startRun({
			narratorId: id,
			resumeRunId: req.resumeRunId,
			binding: {
				principal: { userId: principal },
				...(scheduledTaskId ? { scheduledTaskId } : {}),
				...(crossRecallRestricted ? { crossRecallRestricted: true } : {}),
				deadlineAt: req.binding?.deadlineAt,
				deliverTo: undefined,
				cancelWith: undefined,
			},
			expectedSource: source,
			recoveryObservation: req.recoveryObservation,
		});
		registered = true;
		req.onRegistered?.();
		run.binding = binding;
		run.logicalRunId = binding.logicalRunId;
		run.principal = principal;
		session._currentUserId = principal;
		run.deadlineAt = binding.deadlineAt;
		if (req.cancelSignal) {
			const signal = req.cancelSignal;
			const onCancel = () => run.cancel.abort(signal.reason ?? "Caller interrupted");
			if (signal.aborted) onCancel();
			else signal.addEventListener("abort", onCancel, { once: true });
			removeCallerListener = () => signal.removeEventListener("abort", onCancel);
		}
		const onRunCancel = () => {
			activeNarrators.get(id)?.abortController.abort(run.cancel.signal.reason);
		};
		run.cancel.signal.addEventListener("abort", onRunCancel, { once: true });
		removeCancelListener = () => run.cancel.signal.removeEventListener("abort", onRunCancel);
		// Absolute deadline: recovery does not restart it.
		if (run.deadlineAt) {
			const onDeadline = () => {
				run.timedOut = true;
				run.cancel.abort("Run deadline reached");
			};
			const remaining = Date.parse(run.deadlineAt) - Date.now();
			if (remaining <= 0) onDeadline();
			else deadlineTimer = setTimeout(onDeadline, remaining);
		}
		if (req.initialExecutionSegmentId) run.executionSegmentId = req.initialExecutionSegmentId;
		else if (run.historyPlacement) {
			const { establishSubagentExecutionSegment } = await import("../subagent-execution-boundary");
			run.executionSegmentId = (
				await establishSubagentExecutionSegment({
					childNarratorId: id,
					...run.historyPlacement,
					logicalRunId: binding.logicalRunId,
				})
			).executionSegmentId;
		}
		const { runAgentLoopUnlocked } = await import("./orchestrator");
		const outcome: RunOutcome = run.cancel.signal.aborted
			? { aborted: true }
			: await runAgentLoopUnlocked(
					active,
					owner,
					req.text,
					req.images,
					run,
					req.prePromptBashCommand,
					req.media,
				);
		if (outcome.separateHumanInput) active._resumeBufferedAfterLoop = true;
		allowInboxWake = outcome.allowInboxWake === true;
		return await finishRun(id, run, outcome);
	} catch (error) {
		allowInboxWake = false;
		if (active) active._resumeBufferedAfterLoop = false;
		const preparingRunId = run.logicalRunId ?? req.resumeRunId;
		const preserveCheckpoint = (cause: unknown) => {
			if (
				preparingRunId &&
				!run.cancel.signal.aborted &&
				matchesCheckpointRun(cause, {
					narratorId: id,
					logicalRunId: preparingRunId,
					executionEpoch: owner.epoch,
				})
			)
				run.checkpointStop ??= cause;
			if (run.checkpointStop) throw cause;
		};
		preserveCheckpoint(error);
		// A worker error during preparation may park here before or after shutdown has
		// verified this exact owner. Either gate can unwind without writing a failure.
		const pausedForRestart = await waitForRestartBeforeFailure(run.cancel.signal).catch((cause) => {
			preserveCheckpoint(cause);
			throw cause;
		});
		const failureText = error instanceof Error ? error.message : String(error);
		if (pausedForRestart && registered && run.cancel.signal.aborted)
			return await finishRun(id, run, { aborted: true, finalText: failureText });
		if (registered || (req.skipModelReselect && !pausedForRestart)) {
			await settleStatus(
				id,
				{
					hasError: true,
					interrupted: !run.timedOut && run.cancel.signal.aborted,
					timedOut: run.timedOut,
					finalText: failureText,
				},
				{
					skipErrorMessage: false,
					diagnostics: diagnosticsFromError(error),
					historyPlacement: run.historyPlacement,
					expectedLogicalRunId: run.logicalRunId ?? req.resumeRunId,
				},
			).catch((statusError) =>
				logger.warn("Run status settle after failure failed", { id, error: String(statusError) }),
			);
		}
		throw error;
	} finally {
		if (deadlineTimer) clearTimeout(deadlineTimer);
		removeCallerListener?.();
		removeCancelListener?.();
		if (owner.release() && !run.checkpointStop) {
			notifyAgentInboxChanged(id);
			afterRunRelease(id, active, allowInboxWake);
		}
	}
}

/**
 * The owner just released: deliver what queued up behind the run. Failed or
 * runtime-paused runs keep their input for an explicit retry.
 */
function afterRunRelease(id: string, active: ActiveNarrator | undefined, allowInboxWake: boolean) {
	if (!acceptingRuns) {
		if (active) active._resumeBufferedAfterLoop = false;
		return;
	}
	const resumeBuffered = active?._resumeBufferedAfterLoop === true;
	if (active) active._resumeBufferedAfterLoop = false;
	if (!allowInboxWake && !resumeBuffered) return;
	void (async () => {
		const [{ retryDeferredQuestionAnswerDeliveries }, { hasInboxKind, wakeInboxIfEligible }] =
			await Promise.all([session(), import("./inbox")]);
		if (allowInboxWake) await retryDeferredQuestionAnswerDeliveries(id, active?.locale ?? "en");
		if (resumeBuffered || (await hasInboxKind(id, ["user_input", "agent_message", "task_notice"])))
			await wakeInboxIfEligible(id, active?.locale ?? "en");
	})().catch((error) =>
		logger.warn("Inbox wake deferred after run release", { id, error: String(error) }),
	);
}

interface RunOutcome {
	terminalStatus?: import("./input").RuntimeTerminalStatus;
	finalText?: string;
	hasError?: boolean;
	aborted?: boolean;
	contextLengthExceeded?: boolean;
	allowInboxWake?: boolean;
	timedOut?: boolean;
	separateHumanInput?: boolean;
}

/** Why a run with no output of its own was cancelled (caller interrupt, user stop, ...). */
function cancelReason(signal: AbortSignal): string {
	const reason = signal.reason instanceof Error ? signal.reason.message : signal.reason;
	return typeof reason === "string" && reason.trim() ? `Interrupted: ${reason}` : "Interrupted";
}

async function finishRun(id: string, run: RunControl, outcome: RunOutcome): Promise<RunResult> {
	run.finalizing = true;
	const timedOut = outcome.timedOut || run.timedOut;
	const cancelled = !timedOut && run.cancel.signal.aborted;
	const interrupted = !timedOut && (!!outcome.aborted || cancelled);
	const hasError =
		timedOut || (!interrupted && !!(outcome.hasError || outcome.contextLengthExceeded));
	const finalText =
		(timedOut
			? `Run timed out${outcome.finalText?.trim() ? `\n\nLast output:\n${outcome.finalText}` : ""}`
			: outcome.contextLengthExceeded
				? "Error: context length exceeded"
				: cancelled && !outcome.finalText?.trim()
					? cancelReason(run.cancel.signal)
					: outcome.finalText) || "(no output)";
	const result: RunResult = {
		started: true,
		logicalRunId: run.logicalRunId,
		output: finalText,
		finalText,
		hasError,
		interrupted,
		timedOut,
		terminalStatus: outcome.terminalStatus,
	};
	const stopped = runStopsHelpers({ cancelled, timedOut });
	if (stopped)
		await stopSubagentHelpers(
			id,
			timedOut ? "Parent subagent timed out" : "Parent subagent stopped",
		);
	await settleStatus(id, result, {
		historyPlacement: run.historyPlacement,
		expectedLogicalRunId: run.logicalRunId,
	});
	void import("../subagent-resources").then(({ releaseSubagentBrowsersAtRunEnd }) =>
		releaseSubagentBrowsersAtRunEnd(id, { stopped, run }),
	);
	return result;
}

async function settleStatus(
	id: string,
	outcome: Pick<
		RunResult,
		"hasError" | "interrupted" | "timedOut" | "finalText" | "terminalStatus"
	>,
	options?: {
		/** Foreground throws record one error row here. finishRun keeps the default. */
		skipErrorMessage?: boolean;
		historyPlacement?: RunControl["historyPlacement"];
		expectedLogicalRunId?: string;
		recoveryObservation?: StartNarratorRunRequest["recoveryObservation"];
		diagnostics?: ReturnType<typeof diagnosticsFromError>;
	},
): Promise<void> {
	const { narratorService } = await import("../narrator-service");
	const failure =
		outcome.hasError && !outcome.interrupted && !outcome.timedOut
			? outcome.terminalStatus
			: undefined;
	const substatus =
		failure?.substatus ??
		(outcome.interrupted
			? ["interrupted"]
			: outcome.timedOut
				? ["timeout"]
				: outcome.hasError
					? ["error"]
					: ["unread"]);
	const changed = await narratorService.updateStatus(id, "idle", {
		...failure,
		substatus,
		errorMessage:
			failure?.errorMessage ??
			(outcome.hasError && !outcome.interrupted ? outcome.finalText : undefined),
		// `failure` already carries the loop's diagnostics. Only a foreground throw,
		// which has no terminal status, supplies them here — an explicit undefined
		// would wipe the ones just spread.
		...(options?.diagnostics ? { diagnostics: options.diagnostics } : {}),
		skipErrorMessage: options?.skipErrorMessage ?? true,
		unlessArchived: true,
		expectedLogicalRunId: options?.expectedLogicalRunId,
		recoveryObservation: options?.recoveryObservation,
	});
	// Worktree settlement and history caches need lifecycle metadata, not the answer.
	if (changed !== false && options?.historyPlacement)
		eventBus.emit({
			type: "narrator:subagent_completed",
			narratorId: id,
			...options.historyPlacement,
		});
}

export type RunControlAction = { kind: "stop" | "interrupt" } | { kind: "cancel"; reason?: string };

export async function controlRun(narratorId: string, action: RunControlAction): Promise<boolean> {
	// Stale clients may still submit release/hold/detach. Never interpret these as a stop.
	if (action.kind !== "stop" && action.kind !== "cancel" && action.kind !== "interrupt")
		return false;
	// A message interruption continues queued work; an explicit Stop revokes that intent.
	if (action.kind !== "interrupt") cancelDeferredSendWake(narratorId);
	const run = getRunControl(narratorId);
	const active = activeNarrators.get(narratorId);
	if (run?.finalizing || (!run && (action.kind === "cancel" || !active?.alive))) return false;
	const reason =
		action.kind === "cancel"
			? (action.reason ?? "Cancelled")
			: action.kind === "interrupt"
				? "Interrupted by message"
				: "Stopped by user";
	run?.cancel.abort(reason);
	active?.abortController.abort(reason);
	return true;
}

/**
 * Whether a finished run takes the subagent's helpers with it: only when the run itself
 * was explicitly cancelled (for example a controller's Stop) or ran out of time.
 *
 * Deliberately NOT on the loop's own "interrupted" outcome: the loop also reports that
 * when it merely breaks to handle queued input (a queued /new or /goal with more input
 * behind it) or when a planned update pauses it for resumption — cancelling helpers
 * there would kill work nobody stopped, including runs update recovery resumes. A
 * person's stop goes through `interruptNarrator`, which stops the helpers itself.
 *
 * Nor on an error: an errored subagent is resumable, and its helpers remain independent.
 */
export function runStopsHelpers(run: { cancelled: boolean; timedOut: boolean }): boolean {
	return run.cancelled || run.timedOut;
}

/** Helpers one stop reaches; a subagent rarely runs more than a few at once. */
const HELPER_STOP_LIMIT = 100;

/** Only a stopped subagent takes its own explicitly controlled helpers with it. */
export async function stopSubagentHelpers(
	narratorId: string,
	reason: string,
	options: { assertAuthorized?: () => void } = {},
): Promise<number> {
	try {
		const owner = await readQueryFirst(
			db
				.select({ type: narrators.type })
				.from(narrators)
				.where(eq(narrators.id, narratorId))
				.limit(1),
			{ executionPolicy: "worker-required", maxRows: 1 },
		);
		if (owner?.type !== "subagent") return 0;
		let stopped = 0;
		let after = "";
		for (;;) {
			const helpers = await readQuery(
				db
					.select({ id: narrators.id, runtimeRegistrationJson: narrators.runtimeRegistrationJson })
					.from(narrators)
					.where(
						and(
							eq(narrators.parentNarratorId, narratorId),
							inArray(narrators.status, ["working", "waiting"]),
							gt(narrators.id, after),
						),
					)
					.orderBy(asc(narrators.id))
					.limit(HELPER_STOP_LIMIT),
				{ executionPolicy: "worker-required", maxRows: HELPER_STOP_LIMIT },
			);
			for (const helper of helpers) {
				const grant = controllerOf(helper);
				if (grant?.narratorId !== narratorId || !grant.actions.includes("stop")) continue;
				options.assertAuthorized?.();
				if (await controlRun(helper.id, { kind: "cancel", reason })) stopped++;
			}
			if (helpers.length < HELPER_STOP_LIMIT) return stopped;
			after = helpers[helpers.length - 1].id;
		}
	} catch (error) {
		if (options.assertAuthorized) throw error;
		logger.warn("Failed to stop a stopped subagent's helpers", {
			narratorId,
			error: String(error),
		});
		return 0;
	}
}
