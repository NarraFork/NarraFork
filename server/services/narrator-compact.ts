import {
	type CompactAttempt,
	type CompactMessageTrigger,
	parseCompactMessageBlock,
} from "@shared/compact-message";
import { FOLLOW_PARENT_MODEL } from "@shared/model-inheritance";
import { createThrottledProgressReporter, type ProgressSnapshot } from "@shared/progress-phase";
import { and, eq } from "drizzle-orm";
import { db } from "../db";
import { narratorMessages } from "../db/schema";
import { readQuery } from "../db/worker-read";
import { reportSummaryModelFailure } from "../lib/agent";
import {
	type CachedPrefixForkAnchor,
	getCachedPrefixAnchor,
	getUsableCachedPrefixAnchor,
} from "../lib/agent/cached-prefix-fork";
import { AppError } from "../lib/errors";
import { logger } from "../lib/logger";
import { parseSubstatus } from "../lib/narrator-utils";
import type { Locale } from "../lib/prompt-i18n";
import {
	FOLLOW_SUMMARY_MODEL,
	getAutoCompactKeepPairs,
	getCompactMaxRetries,
	getSummaryModelContextWindowDetail,
	type ModelContextWindowSource,
	parseModelId,
	resolveCompactUsePrimaryModel,
	resolveDefaultReasoningEffort,
	resolveEffectiveModel,
	resolveProvider,
	settings,
} from "../lib/settings";
import { broadcastToNarrator } from "../websocket/narrator-ws";
import { getExecutionOwner } from "./agent-runtime/ownership";
import {
	appendLiveCompactDelta,
	EMPTY_LIVE_COMPACT_POSITION,
	finishLiveCompactProgress,
	liveCompactProgress,
	type LiveCompactStreamPosition,
	resetLiveCompactProgress,
	startLiveCompactProgress,
} from "./compact-live-state";
import { drainQueuedMessagesAfterCompact } from "./compact-queue-drain";
import { type CompactSummaryRetryPolicy, narratorContext } from "./narrator-context";
import { captureCompactBasis } from "./narrator-context-composition";
import { compactEpochRecord } from "./narrator-epochs";
import {
	type CompactEstimateOptions,
	estimateNarratorBuildHistoryTokens,
	readCompactBasis,
} from "./narrator-history-token-estimate";
import { narratorService } from "./narrator-service";
import type { CompactLock, CompactLockResult, CompactMode } from "./narrator-session-state";
import {
	activeNarrators,
	compactLocks,
	markActiveHistoryCompactPending,
	resetActiveUpstreamSession,
	withNarratorMutationAdmission,
	withNarratorWorkAdmission,
} from "./narrator-session-state";
import { narratorStore } from "./narrator-store";
import type { SourceModelRef } from "./subagent-model";

/**
 * How long a compact may make NO observable progress before it is aborted.
 *
 * This is a stall timer, not a total-duration budget. A large context is
 * summarized by cascading over several chunks, so a healthy compact can legitimately
 * run far longer than any single request; capping total duration killed those.
 */
const COMPACT_STALL_TIMEOUT_MS = 5 * 60 * 1000;
/**
 * Absolute ceiling as a backstop against a compact that trickles forever (each
 * chunk resets the stall timer, so progress alone cannot bound total runtime).
 */
const COMPACT_MAX_TOTAL_MS = 30 * 60 * 1000;
/**
 * How long we wait, after the watchdog aborted a run, for that run to actually
 * settle before flagging it as stuck.
 *
 * Aborting instead of racing means the lock is held until `doRunCustomCompact`
 * returns. That is the point — it prevents a second `[Compacting]` marker — but
 * it also means a provider that ignores its AbortSignal keeps the lock forever
 * and silently disables every later compact for that narrator. This timer cannot
 * fix that, so it makes it loud instead of invisible.
 */
const COMPACT_ABORT_GRACE_MS = 60 * 1000;
const COMPACT_PROGRESS_THROTTLE_MS = 120;

/**
 * Watchdog timing overrides for tests.
 *
 * The production windows are minutes long, so the only way to exercise what a
 * timeout DOES — keep the marker, record the reason, error a blocking run — is to
 * shorten them. Kept here rather than threaded through every call site, since the
 * timings are an internal policy of `runCustomCompact` / `runSegmentCompact`.
 */
let compactWatchdogTimingOverrides: { stallMs?: number; maxTotalMs?: number } | null = null;

export function __setCompactWatchdogTimingsForTests(
	overrides: { stallMs?: number; maxTotalMs?: number } | null,
): void {
	compactWatchdogTimingOverrides = overrides;
}
const COMPACT_FAILURE_TEXT = "[Compact Failed]";
const COMPACTING_SUBSTATUS = "compacting";
const BACKGROUND_COMPACTING_SUBSTATUS = "background_compacting";

interface CompactProgressReporter {
	onTextDelta: (delta: string) => void;
	onReasoningDelta: (delta: string) => void;
	/**
	 * Report that a failed summary attempt is being retried. Broadcasts
	 * immediately (retry events are rare and must not wait out the throttle
	 * window) with the CURRENT char counts plus the retry ordinal, so the UI can
	 * say "retrying (N)" instead of an unexplained 0-char spinner.
	 */
	reportRetry: (retryCount: number, error: string) => void;
	beginRequest: () => void;
	completeRequest: () => void;
	setModel: (model: string, contextWindowSource: ModelContextWindowSource) => void;
	resetDraft: (wholeRun?: boolean) => void;
	getPendingModel: () => string | null;
	consumePendingModel: () => string | null;
	setStallHandler: (handler?: (reason: string) => boolean) => void;
	/** Stop progress ticks while final persistence completes. */
	finish: () => void;
	/** Close the on-demand text stream after the final marker state is persisted. */
	close: (status: "compacted" | "failed") => void;
	/** True once any thinking/output delta arrived — used to enrich stall failures. */
	hasStreamedContent: () => boolean;
}

/**
 * Human-readable duration for a timeout reason.
 *
 * The reason string is persisted on the failed marker and shown to the user, so
 * rounding minutes would print "0 minute ceiling" for any sub-minute window
 * (which the tests use).
 */
function formatDuration(ms: number): string {
	if (ms < 1_000) return `${ms}ms`;
	if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
	const minutes = ms / 60_000;
	const rendered = Number.isInteger(minutes) ? String(minutes) : minutes.toFixed(1);
	return `${rendered} minutes`;
}

const CONTEXT_WINDOW_HINT =
	" Check that the summary model's context window is set to its real value in Settings → Models.";

/**
 * When a compact dies having never streamed a single char, the cause is usually
 * a mis-packed request (wrong/missing summary-model context window), not a slow
 * model. Append an actionable hint so the user is not left staring at
 * "no progress for 5 minutes" with no next step.
 */
function enrichCompactFailureMessage(
	message: string,
	info: {
		hasStreamedContent: boolean;
		timedOut: boolean;
		contextWindowSource?: ModelContextWindowSource;
	},
): string {
	if (info.hasStreamedContent) return message;
	if (!info.timedOut && info.contextWindowSource !== "fallback") return message;
	if (message.includes("context window")) return message;
	const separator =
		message.endsWith(".") || message.endsWith("!") || message.endsWith("?") ? "" : ".";
	return `${message}${separator}${CONTEXT_WINDOW_HINT}`;
}

export interface CompactWatchdog {
	/** Record observable progress and restart the stall window. */
	beat: () => void;
	/** Stop every timer, including the post-abort grace timer. Idempotent. */
	stop: () => void;
	/** The reason this compact was aborted by the watchdog, or null if it wasn't. */
	firedReason: () => string | null;
}

/**
 * Hooks a compact run exposes to its watchdog.
 *
 * Bundled rather than passed as two more parameters, so a run's liveness and its
 * timeout classification always travel together.
 */
export interface CompactRunHooks {
	/** Liveness signal — resets the stall window. */
	beat?: () => void;
	/**
	 * Non-null once the watchdog aborted this run, and only then.
	 *
	 * The run reads this to tell a watchdog timeout apart from a user cancellation:
	 * both arrive as an `AbortError`, but a timeout must surface as a FAILED
	 * compact (marker kept, reason recorded, blocking runs marked errored) rather
	 * than the silent rollback a deliberate cancel gets. A caller-initiated cancel
	 * takes precedence, so this returns null whenever the caller's own signal
	 * aborted.
	 */
	timeoutReason?: () => string | null;
}

/**
 * Bound a compact by INACTIVITY rather than total duration, and make the bound
 * effective by aborting the underlying summary request.
 *
 * Two failure modes motivated this. A `Promise.race` against a total-duration
 * timer released the per-narrator lock while `doRunCustomCompact` kept running:
 * the still-live compact held its `[Compacting]` marker and `compacting`
 * substatus, and the freed lock let the next trigger insert a SECOND marker, so
 * two "compacting" rows sat side by side and neither shrank the context. And
 * because the budget covered the whole cascade, a healthy multi-chunk compact of
 * a large context was killed for taking longer than one request should.
 *
 * So: every chunk/delta resets the stall window, the abort actually cancels the
 * upstream request, and the caller keeps awaiting the aborted run so the lock is
 * released only after the compact has really settled. `COMPACT_MAX_TOTAL_MS`
 * remains as a backstop, since progress alone cannot bound total runtime.
 *
 * Holding the lock until the aborted run settles is the trade this design makes,
 * and it has a failure mode of its own: a provider that ignores its AbortSignal
 * would hold the lock forever and quietly disable compaction for that narrator.
 * `stop()` is expected within `COMPACT_ABORT_GRACE_MS` of firing; missing that
 * deadline is logged at error level so the stall is observable rather than a
 * narrator that mysteriously stops compacting.
 */
export function createCompactWatchdog(options: {
	narratorId: string;
	onTimeout: (reason: string) => void;
	onStall?: (reason: string) => boolean;
	stallMs?: number;
	maxTotalMs?: number;
	/** How long the aborted run may take to settle before it is logged as stuck. */
	abortGraceMs?: number;
	/** Test seam for the stuck-after-abort report (defaults to an error log). */
	onAbortNotSettled?: (info: { narratorId: string; reason: string; graceMs: number }) => void;
}): CompactWatchdog {
	const stallMs = options.stallMs ?? COMPACT_STALL_TIMEOUT_MS;
	const maxTotalMs = options.maxTotalMs ?? COMPACT_MAX_TOTAL_MS;
	const abortGraceMs = options.abortGraceMs ?? COMPACT_ABORT_GRACE_MS;
	let stallTimer: ReturnType<typeof setTimeout> | undefined;
	let totalTimer: ReturnType<typeof setTimeout> | undefined;
	let graceTimer: ReturnType<typeof setTimeout> | undefined;
	let firedReason: string | null = null;
	let stopped = false;

	const clearTimers = () => {
		if (stallTimer !== undefined) clearTimeout(stallTimer);
		if (totalTimer !== undefined) clearTimeout(totalTimer);
		stallTimer = undefined;
		totalTimer = undefined;
	};

	const fire = (reason: string) => {
		if (stopped || firedReason) return;
		firedReason = reason;
		clearTimers();
		logger.warn("Compact watchdog aborting stalled compact", {
			narratorId: options.narratorId,
			reason,
		});
		// The lock stays held until the aborted run settles. If it never does, the
		// narrator silently loses compaction, so make that state visible.
		graceTimer = setTimeout(() => {
			graceTimer = undefined;
			if (stopped) return;
			if (options.onAbortNotSettled) {
				options.onAbortNotSettled({
					narratorId: options.narratorId,
					reason,
					graceMs: abortGraceMs,
				});
				return;
			}
			logger.error("Compact did not settle after watchdog abort; compact lock is still held", {
				narratorId: options.narratorId,
				reason,
				graceMs: abortGraceMs,
			});
		}, abortGraceMs);
		options.onTimeout(reason);
	};

	const armStall = () => {
		if (stopped || firedReason) return;
		if (stallTimer !== undefined) clearTimeout(stallTimer);
		stallTimer = setTimeout(() => {
			const reason = `Compact made no progress for ${formatDuration(stallMs)}`;
			if (options.onStall?.(reason)) armStall();
			else fire(reason);
		}, stallMs);
	};

	armStall();
	totalTimer = setTimeout(
		() => fire(`Compact exceeded the ${formatDuration(maxTotalMs)} ceiling`),
		maxTotalMs,
	);

	return {
		beat: armStall,
		stop: () => {
			stopped = true;
			clearTimers();
			if (graceTimer !== undefined) clearTimeout(graceTimer);
			graceTimer = undefined;
		},
		firedReason: () => firedReason,
	};
}

/**
 * Two-phase progress reporter for a compaction run.
 *
 * The summary model may spend a while in its thinking channel before producing
 * any visible summary text, during which an output-only counter sits at 0 and
 * looks stalled. The shared reporter tracks both counts, latches the phase
 * forward, flushes immediately on a phase switch, and de-duplicates on the WHOLE
 * snapshot — keying on `outputChars` alone would drop every thinking-phase
 * update, since that count stays 0 for the entire thinking window.
 *
 * Exported for unit tests: the delta→phase wiring (text ⇒ output, reasoning ⇒
 * thinking) is the part a refactor can silently swap.
 */
export function createCompactProgressReporter(options: {
	narratorId: string;
	messageId: string;
	attempt?: number;
	mode: CompactMode;
	model?: string;
	reasoningEffort?: string;
	startedAt?: string;
	isSegment?: boolean;
	contextWindowSource?: ModelContextWindowSource;
	/**
	 * Called on every non-empty delta, BEFORE throttling. The stall watchdog uses
	 * this as its liveness signal, so it must not be tied to the throttled
	 * broadcast: a compact that streams slower than the throttle window is still
	 * making progress.
	 */
	onActivity?: () => void;
}): CompactProgressReporter {
	// The retry broadcast carries the CURRENT counts, so the reporter mirrors the
	// last published snapshot (the throttled accumulator does not expose one).
	let lastSnapshot: ProgressSnapshot = { phase: "thinking", thinkingChars: 0, outputChars: 0 };
	let contextWindowSource = options.contextWindowSource;
	let retryState: { retryCount: number; retryError: string } | undefined;
	let requestStart: LiveCompactStreamPosition = EMPTY_LIVE_COMPACT_POSITION;
	startLiveCompactProgress(options.messageId, {
		narratorId: options.narratorId,
		attempt: options.attempt,
		pendingModel: null,
		canChangeModel: true,
		onModelQueued: () => publish(),
		model: options.model ?? "",
		...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
		startedAt: options.startedAt ?? new Date().toISOString(),
	});
	const live = liveCompactProgress.get(options.messageId);
	const publish = (snapshot = lastSnapshot) => {
		broadcastToNarrator(options.narratorId, {
			type: "compact_progress",
			narratorId: options.narratorId,
			messageId: options.messageId,
			attempt: live?.attempt,
			phase: snapshot.phase,
			thinkingChars: live?.thinkingChars ?? snapshot.thinkingChars,
			outputChars: live?.outputChars ?? snapshot.outputChars,
			mode: options.mode,
			...(live?.model ? { model: live.model } : {}),
			...(live?.reasoningEffort ? { reasoningEffort: live.reasoningEffort } : {}),
			...(options.startedAt ? { startedAt: options.startedAt } : {}),
			...(options.isSegment ? { isSegment: true } : {}),
			...(contextWindowSource ? { contextWindowSource } : {}),
			...(live ? { pendingModel: live.pendingModel, canChangeModel: live.canChangeModel } : {}),
			...retryState,
		});
	};
	const reporter = createThrottledProgressReporter((snapshot) => {
		lastSnapshot = snapshot;
		publish(snapshot);
	}, COMPACT_PROGRESS_THROTTLE_MS);
	const reportRetry = (retryCount: number, error: string) => {
		retryState = { retryCount, retryError: error };
		publish();
	};
	const onActivity = options.onActivity;
	let outputChars = 0;
	let thinkingChars = 0;
	const addOutput = (delta: string) => {
		if (delta) {
			const firstDelta = Boolean(live?.canChangeModel);
			if (live) live.canChangeModel = false;
			retryState = undefined;
			outputChars += delta.length;
			appendLiveCompactDelta(options.messageId, "output", delta, {
				outputChars,
				thinkingChars,
			});
			onActivity?.();
			reporter.addOutput(delta);
			if (firstDelta) reporter.flush();
		}
	};
	const addThinking = (delta: string) => {
		if (delta) {
			const firstDelta = Boolean(live?.canChangeModel);
			if (live) live.canChangeModel = false;
			retryState = undefined;
			thinkingChars += delta.length;
			appendLiveCompactDelta(options.messageId, "thinking", delta, {
				outputChars,
				thinkingChars,
			});
			onActivity?.();
			reporter.addThinking(delta);
			if (firstDelta) reporter.flush();
		}
	};
	let closed = false;
	return {
		onTextDelta: addOutput,
		onReasoningDelta: addThinking,
		reportRetry,
		beginRequest: () => {
			if (!live) return;
			requestStart = {
				outputLength: live.output.length,
				thinkingLength: live.thinking.length,
				outputChars,
				thinkingChars,
			};
			if (!live.canChangeModel) {
				live.canChangeModel = true;
				publish();
			}
		},
		completeRequest: () => {
			if (!live || (!live.canChangeModel && !live.pendingModel)) return;
			live.canChangeModel = false;
			live.pendingModel = null;
			publish();
		},
		setModel: (model, source) => {
			if (!live) return;
			live.model = model;
			live.reasoningEffort = resolveDefaultReasoningEffort(undefined, model);
			contextWindowSource = source;
			publish();
		},
		resetDraft: (wholeRun) => {
			const position = wholeRun ? EMPTY_LIVE_COMPACT_POSITION : requestStart;
			if (outputChars === position.outputChars && thinkingChars === position.thinkingChars) return;
			outputChars = position.outputChars;
			thinkingChars = position.thinkingChars;
			lastSnapshot = { outputChars, thinkingChars, phase: outputChars ? "output" : "thinking" };
			reporter.restore(lastSnapshot);
			resetLiveCompactProgress(options.messageId, position);
		},
		getPendingModel: () => live?.pendingModel ?? null,
		consumePendingModel: () => {
			if (!live?.pendingModel) return null;
			const model = live.pendingModel;
			live.pendingModel = null;
			return model;
		},
		setStallHandler: (handler) => {
			if (live) live.abortStalledRequest = handler;
		},
		finish: () => {
			if (live) live.canChangeModel = false;
			reporter.finish();
		},
		hasStreamedContent: () => thinkingChars > 0 || outputChars > 0,
		close: (status: "compacted" | "failed") => {
			if (closed) return;
			closed = true;
			finishLiveCompactProgress(options.messageId, status);
		},
	};
}

export function queueLiveCompactModel(
	narratorId: string,
	messageId: string,
	model: string,
	expectedAttempt?: number,
): { pendingModel: string | null } | null {
	const live = liveCompactProgress.get(messageId);
	if (
		live?.narratorId !== narratorId ||
		!live.canChangeModel ||
		compactLocks.get(narratorId)?.messageId !== messageId ||
		(expectedAttempt !== undefined && live.attempt !== expectedAttempt)
	) {
		return null;
	}
	const current = live.model || FOLLOW_SUMMARY_MODEL;
	let sameModel = current === model;
	if (!sameModel) {
		try {
			const resolved = resolveEffectiveModel(current);
			sameModel =
				resolveProvider(resolved) === resolveProvider(model) &&
				parseModelId(resolved).model === parseModelId(model).model;
		} catch {
			// An unavailable current alias must not block selecting a replacement.
		}
	}
	const pendingModel = sameModel ? null : model;
	live.pendingModel = pendingModel;
	live.onModelQueued?.();
	return { pendingModel };
}

function abortStalledCompactRequest(narratorId: string, reason: string): boolean {
	const lock = compactLocks.get(narratorId);
	if (!lock?.messageId) return false;
	return liveCompactProgress.get(lock.messageId)?.abortStalledRequest?.(reason) ?? false;
}

async function generateLiveCompactSummary(options: {
	narratorId: string;
	locale: Locale;
	messages: Parameters<typeof narratorContext.generateCompactSummary>[2];
	signal?: AbortSignal;
	model: string;
	/** Usable cached primary-model prefix to try first; `null` uses the summary model only. */
	primaryAnchor?: CachedPrefixForkAnchor | null;
	beforeMessageId?: string;
	progress: CompactProgressReporter;
	onProgress?: () => void;
	userId?: string | null;
	onModelChange: (model: string, contextWindowSource?: ModelContextWindowSource) => void;
}): Promise<{ summary: string; summaryTokens?: number }> {
	const { progress, signal } = options;
	const retryPolicy: CompactSummaryRetryPolicy = {
		limit: getCompactMaxRetries(),
		used: 0,
		shouldChangeModel: () => progress.getPendingModel() !== null,
		onRequestFailure: () => progress.resetDraft(),
		onRequestSuccess: progress.completeRequest,
	};
	let retryCount = 0;
	let model = options.model;
	let primaryAnchor = options.primaryAnchor ?? null;
	while (true) {
		let resolvedModel: string | undefined;
		const attempt = new AbortController();
		const attemptSignal = signal ? AbortSignal.any([signal, attempt.signal]) : attempt.signal;
		const requestNotStarted = (reason: string) => {
			if (attemptSignal.aborted || !progress.getPendingModel()) return false;
			attempt.abort(new CompactTimeoutError(reason));
			return true;
		};
		progress.setStallHandler(requestNotStarted);
		const bindRequestHooks = (
			policy: Pick<CompactSummaryRetryPolicy, "onRequestStart" | "onRequestFinish">,
			canAbortStalledRequest: () => boolean,
		) => {
			policy.onRequestStart = () => {
				progress.beginRequest();
				const request = new AbortController();
				const requestSignal = AbortSignal.any([attemptSignal, request.signal]);
				progress.setStallHandler((reason) => {
					if (requestSignal.aborted || !canAbortStalledRequest()) return false;
					request.abort(new CompactTimeoutError(reason));
					return true;
				});
				return requestSignal;
			};
			policy.onRequestFinish = () => progress.setStallHandler(requestNotStarted);
		};
		bindRequestHooks(
			retryPolicy,
			() =>
				!!progress.getPendingModel() ||
				retryPolicy.limit === -1 ||
				retryPolicy.used < retryPolicy.limit,
		);
		try {
			if (primaryAnchor) {
				const anchor = primaryAnchor;
				// One chance per compact run; a model change or failure moves on for good.
				primaryAnchor = null;
				resolvedModel = anchor.params.model;
				const contextWindowSource = getSummaryModelContextWindowDetail(resolvedModel).source;
				options.onModelChange(resolvedModel, contextWindowSource);
				progress.setModel(resolvedModel, contextWindowSource);
				// The primary path has its own small budget and never charges the summary
				// model's: a stalled request is aborted so the fallback can run instead.
				const primaryHooks: Omit<CompactSummaryRetryPolicy, "limit" | "used"> = {
					shouldChangeModel: retryPolicy.shouldChangeModel,
					onRequestFailure: retryPolicy.onRequestFailure,
					onRequestSuccess: retryPolicy.onRequestSuccess,
				};
				bindRequestHooks(primaryHooks, () => true);
				const primaryResult = await narratorContext.generatePrimaryModelCompactSummary(
					options.narratorId,
					options.locale,
					{
						anchor,
						beforeMessageId: options.beforeMessageId,
						signal: attemptSignal,
						onTextDelta: progress.onTextDelta,
						onReasoningDelta: progress.onReasoningDelta,
						onProgress: options.onProgress,
						onRetryScheduled: ({ error }) => {
							progress.beginRequest();
							progress.reportRetry(++retryCount, error);
						},
						userId: options.userId,
						requestHooks: primaryHooks,
					},
				);
				if (primaryResult) {
					attemptSignal.throwIfAborted();
					return primaryResult;
				}
				// Reset the draft and fall back cleanly to the configured summary model.
				progress.resetDraft(true);
			}
			resolvedModel = model ? resolveEffectiveModel(model) : configuredSummaryModel();
			const contextWindowSource = getSummaryModelContextWindowDetail(resolvedModel).source;
			options.onModelChange(resolvedModel, contextWindowSource);
			progress.setModel(resolvedModel, contextWindowSource);
			const result = await narratorContext.generateCompactSummary(
				options.narratorId,
				options.locale,
				options.messages,
				attemptSignal,
				resolvedModel,
				progress.onTextDelta,
				progress.onReasoningDelta,
				options.onProgress,
				({ error }) => {
					progress.beginRequest();
					progress.reportRetry(++retryCount, error);
				},
				options.userId,
				retryPolicy,
			);
			attemptSignal.throwIfAborted();
			return result;
		} catch (error) {
			if (signal?.aborted) throw error;
			const pending = progress.consumePendingModel();
			if (!pending) {
				if (attempt.signal.aborted) throw new CompactTimeoutError(attempt.signal.reason.message);
				reportSummaryModelFailure(resolvedModel ?? model ?? "", error);
				throw error;
			}
			primaryAnchor = null;
			model = pending;
			options.onModelChange(model);
			progress.resetDraft(true);
			progress.beginRequest();
			const reason = attempt.signal.aborted ? attempt.signal.reason : error;
			progress.reportRetry(++retryCount, reason instanceof Error ? reason.message : String(reason));
		} finally {
			progress.setStallHandler();
		}
	}
}

/**
 * The narrator's cached primary-model prefix when it can summarize the current history:
 * built on the current compaction summary, by the narrator's current model and provider,
 * with an unchanged credential. `null` sends the compact to the summary model.
 */
async function currentPrimaryCompactAnchor(
	narratorId: string,
	narrator: SourceModelRef & {
		ownerUserId?: string | null;
		contextSummary?: string | null;
	},
	signal?: AbortSignal,
): Promise<CachedPrefixForkAnchor | null> {
	const active = activeNarrators.get(narratorId);
	let identity: { model: string; provider?: string };
	if (active?.alive && active.model) {
		identity = { model: active.model, provider: active.provider };
	} else {
		// Checking an idle session must not pick the next balanced member instead
		// of the provider that actually owns its cached prefix.
		const anchor = getCachedPrefixAnchor(narratorId);
		if (!anchor) return null;
		try {
			let effectiveModel: string;
			if (narrator.model === FOLLOW_PARENT_MODEL) {
				const { resolveSubagentModelForRun } = await import("./subagent-model");
				effectiveModel = (
					await resolveSubagentModelForRun(narrator, narrator.ownerUserId, anchor.provider, {
						signal,
					})
				).model;
			} else {
				effectiveModel = resolveEffectiveModel(narrator.model, anchor.provider);
			}
			identity = { model: effectiveModel };
		} catch {
			return null;
		}
	}
	return getUsableCachedPrefixAnchor(narratorId, {
		...identity,
		contextSummary: narrator.contextSummary ?? null,
	});
}

/** The model an unset summary model generates with, or "" when none is usable yet. */
function configuredSummaryModel(): string {
	try {
		return resolveEffectiveModel(FOLLOW_SUMMARY_MODEL);
	} catch {
		return "";
	}
}

export interface CustomCompactOptions {
	userId?: string | null;
	mode?: CompactMode;
	appendHint?: string;
	signal?: AbortSignal;
	trigger?: CompactMessageTrigger;
	model?: string;
	contextPercentBefore?: number;
	reuseFailedMessageId?: string;
	preparedRetryMessage?: MessageWithSeq & {
		model?: string;
		compactBoundaryMessageId: string | null;
		oldMessageId?: string;
		replacedMessageId?: string;
	};
}

function compactTriggerFor(
	options: CustomCompactOptions | undefined,
	mode: CompactMode,
): CompactMessageTrigger {
	return options?.trigger ?? (mode === "background" ? "background" : "manual");
}

function latestCompactAttempt(message: unknown): CompactAttempt | undefined {
	if (!message || typeof message !== "object" || !("contentJson" in message)) return undefined;
	const { contentJson } = message;
	const blocks = Array.isArray(contentJson) ? contentJson : [];
	const attempts = blocks.map(parseCompactMessageBlock).find(Boolean)?.attempts;
	return Array.isArray(attempts) ? attempts.at(-1) : undefined;
}

/** The `before` occupancy a marker already carries, if any. */
function recordedCompactContextBefore(message: unknown): number | undefined {
	if (!message || typeof message !== "object" || !("contentJson" in message)) return undefined;
	const contentJson = (message as { contentJson?: unknown }).contentJson;
	const blocks = Array.isArray(contentJson) ? contentJson : [];
	const block = blocks.map(parseCompactMessageBlock).find(Boolean);
	return typeof block?.contextPercentBefore === "number" ? block.contextPercentBefore : undefined;
}

function compactReplacementFields(options: CustomCompactOptions | undefined): {
	oldMessageId?: string;
	replacedMessageId?: string;
	messageId?: string;
	newMessageId?: string;
	replacementMessageId?: string;
} {
	const prepared = options?.preparedRetryMessage;
	const oldMessageId = prepared?.replacedMessageId ?? prepared?.oldMessageId;
	const newMessageId = prepared?.id;
	if (!oldMessageId || !newMessageId || oldMessageId === newMessageId) return {};
	return {
		oldMessageId,
		replacedMessageId: oldMessageId,
		// `messageId` is the established HTTP response field. Keep explicit aliases
		// too so a WS-only retry can be resolved without interpreting deletion IDs.
		messageId: newMessageId,
		newMessageId,
		replacementMessageId: newMessageId,
	};
}

async function broadcastCompactDone(
	narratorId: string,
	payload: {
		contextPercentAfter?: number;
		isSegment?: boolean;
		mode?: CompactMode;
		oldMessageId?: string;
		replacedMessageId?: string;
		messageId?: string;
		newMessageId?: string;
		replacementMessageId?: string;
	},
): Promise<void> {
	const messageVersion = await narratorService.getMessageVersion(narratorId).catch((err) => {
		logger.warn("Failed to read authoritative message version for compact completion", {
			narratorId,
			error: String(err),
		});
		return undefined;
	});
	broadcastToNarrator(narratorId, {
		type: "compact_done",
		narratorId,
		...(messageVersion != null ? { messageVersion } : {}),
		...payload,
	});
}

function compactSubstatusForMode(mode: CompactMode): string {
	return mode === "background" ? BACKGROUND_COMPACTING_SUBSTATUS : COMPACTING_SUBSTATUS;
}

function syncActiveSubstatus(narratorId: string, substatus: string[]) {
	const active = activeNarrators.get(narratorId);
	if (active?.alive) {
		active._substatus = new Set(substatus);
	}
}

async function setCompactingSubstatus(narratorId: string, mode: CompactMode, enabled: boolean) {
	const target = compactSubstatusForMode(mode);
	const other = mode === "background" ? COMPACTING_SUBSTATUS : BACKGROUND_COMPACTING_SUBSTATUS;
	let updated: string[];
	if (enabled) {
		updated = await narratorService.removeSubstatus(narratorId, other);
		updated = await narratorService.addSubstatus(narratorId, target);
	} else {
		// Remove both tags so a background compact that later becomes blocking
		// cannot leave either transient state behind after completion/failure.
		updated = await narratorService.removeSubstatus(narratorId, target);
		updated = await narratorService.removeSubstatus(narratorId, other);
	}
	syncActiveSubstatus(narratorId, updated);
}

async function clearCompactFailureStatus(narratorId: string) {
	const narrator = await narratorService.getById(narratorId);
	const errorMessage = narrator.errorMessage ?? "";
	const isCompactFailure =
		errorMessage.startsWith("Compact failed:") ||
		errorMessage === "Context too long, compact failed";
	if (!isCompactFailure) return;
	const substatus = parseSubstatus(narrator.substatus).filter((status) => status !== "error");
	await narratorService.updateStatus(narratorId, narrator.status, { substatus });
}

function currentHistoryCompactMode(narratorId: string, fallback: CompactMode): CompactMode {
	const existing = compactLocks.get(narratorId);
	return existing && existing.kind !== "segment" && existing.mode ? existing.mode : fallback;
}

export async function markCompactAsBlocking(narratorId: string) {
	await setCompactingSubstatus(narratorId, "blocking", true);
	try {
		// patchState reads each marker's body itself.
		const markers = await readQuery(
			db.query.narratorMessages.findMany({
				where: and(
					eq(narratorMessages.narratorId, narratorId),
					eq(narratorMessages.role, "system"),
					eq(narratorMessages.contentText, "[Compacting]"),
				),
				columns: { id: true },
			}),
			{ executionPolicy: "worker-required", timeoutMs: 30_000 },
		);
		for (const marker of markers) {
			// The mode is compact state: it changes nothing the model reads (§5.4).
			narratorStore.patchState(marker.id, (blocks) => {
				const index = blocks.findIndex((block) => parseCompactMessageBlock(block));
				if (index < 0) return null;
				blocks[index] = { ...(blocks[index] as Record<string, unknown>), mode: "blocking" };
				return blocks;
			});
		}
	} catch (err) {
		logger.warn("Failed to update compact marker mode", { narratorId, error: String(err) });
	}
}

/** Check whether a compact operation is already running for the given narrator. */
export function isCompactInProgress(narratorId: string): boolean {
	return compactLocks.has(narratorId);
}

function compactAbortError(): DOMException {
	return new DOMException("Aborted", "AbortError");
}

/**
 * A compact the watchdog aborted for inactivity (or for exceeding the ceiling).
 *
 * Distinct from an `AbortError` on purpose: callers treat `AbortError` as "the
 * user cancelled" and stay quiet, whereas a timeout is a real failure they should
 * log and, for blocking runs, surface.
 */
export class CompactTimeoutError extends Error {
	constructor(reason: string) {
		super(reason);
		this.name = "CompactTimeoutError";
	}
}

function waitForCompactPromise<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) return Promise.reject(compactAbortError());
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(compactAbortError());
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
	});
}

/**
 * Await any in-progress compact for this narrator to settle. A compact can hand
 * off to a follow-up lock (e.g. history_probe → history), so re-check after each
 * settles; the small iteration cap guards against unexpected relock churn.
 *
 * Each underlying compact is bounded by its watchdog: `COMPACT_STALL_TIMEOUT_MS`
 * without observable progress, or `COMPACT_MAX_TOTAL_MS` overall. A healthy
 * multi-chunk compact keeps beating, so this wait can legitimately last up to the
 * ceiling — pass a `signal` if the caller cannot afford to wait that long.
 * Rejections (cancel/failure) are swallowed unless the caller aborts its wait.
 */
export async function awaitCompactCompletion(
	narratorId: string,
	signal?: AbortSignal,
): Promise<void> {
	for (let i = 0; i < 5; i++) {
		if (signal?.aborted) throw compactAbortError();
		const lock = compactLocks.get(narratorId);
		if (!lock) return;
		try {
			await waitForCompactPromise(lock.promise, signal);
		} catch (err) {
			if (isCompactAbortError(err)) throw err;
		}
	}
}

/** Check whether an error is an abort/cancellation error from a cancelled compact. */
function isCompactAbortError(err: unknown): boolean {
	if (err instanceof DOMException && err.name === "AbortError") return true;
	if (err instanceof Error && err.name === "AbortError") return true;
	return false;
}

/**
 * Cancel an in-progress history compact for the given narrator.
 *
 * Aborts the underlying summary-model request via the lock's AbortController.
 * The rollback (removing the placeholder marker, resetting context state,
 * clearing the transient substatus) is performed by `doRunCustomCompact`'s
 * abort branch once the aborted request rejects.
 *
 * Segment compacts are deliberately excluded even though they now carry an
 * AbortController (their watchdog needs one). This endpoint is the context
 * marker's cancel affordance, and the UI offers no cancel on segment markers —
 * their rollback path is a `[Segment Compact Failed]` row, not a silent removal.
 *
 * Returns true if a cancellable compact was found and aborted, false otherwise.
 */
export function cancelCompact(narratorId: string): boolean {
	const lock = compactLocks.get(narratorId);
	if (!lock?.abortController) return false;
	if (lock.kind === "segment") return false;
	if (lock.abortController.signal.aborted) return true;
	logger.info("Cancelling in-progress compact", { narratorId, kind: lock.kind });
	lock.abortController.abort();
	return true;
}

// Re-export locks so narrator-session can access them
export { compactLocks };

type MessageWithSeq = { id: string; seq?: number };

async function attachBuildHistoryTokenEstimate<T extends MessageWithSeq>(
	narratorId: string,
	locale: Locale,
	message: T,
	options: CompactEstimateOptions & { recordCompactAfter?: boolean },
): Promise<{ message: T; contextPercent?: number }> {
	try {
		const estimate = await estimateNarratorBuildHistoryTokens(narratorId, locale, options);
		if (!estimate) return { message };
		const updated = await narratorService.updateMessageHistoryTokenEstimate(
			message.id,
			narratorId,
			estimate,
		);
		let resolved = updated ? { ...message, ...updated, seq: updated.seq ?? message.seq } : message;
		if (options.recordCompactAfter && estimate.contextPercent != null) {
			// The marker must show what the compact left in the narrator's own window.
			// This estimate is the only place that number exists, so it is written here
			// instead of leaving the marker without an `after`.
			const marked = await narratorService
				.setCompactContextPercent(narratorId, message.id, { after: estimate.contextPercent })
				.catch((err) => {
					logger.warn("Failed to record context occupancy after compact", {
						narratorId,
						messageId: message.id,
						error: String(err),
					});
					return null;
				});
			if (marked) resolved = { ...resolved, ...marked, seq: resolved.seq };
		}
		return { message: resolved, contextPercent: estimate.contextPercent };
	} catch (err) {
		logger.warn("Failed to estimate build history tokens after compact", {
			narratorId,
			messageId: message.id,
			error: String(err),
		});
		return { message };
	}
}

/**
 * The narrator's own context occupancy right now, as a percentage of its model's window.
 *
 * Compact `before` uses it, and `after` is the same estimate taken once the summary is
 * committed — one measure for both ends, so the pair the UI shows is directly comparable.
 * The summary model's own request occupancy is a different number on a different window
 * and must never be used for either end.
 *
 * Unknown is `undefined`: a compact never fails because a display label could not be
 * estimated.
 */
async function estimateContextOccupancyPercent(
	narratorId: string,
	locale: Locale,
	options: CompactEstimateOptions,
): Promise<number | undefined> {
	try {
		const estimate = await estimateNarratorBuildHistoryTokens(narratorId, locale, options);
		return estimate?.contextPercent;
	} catch (err) {
		logger.warn("Failed to estimate context occupancy for compact", {
			narratorId,
			error: String(err),
		});
		return undefined;
	}
}

/**
 * Re-measure a committed compact's `after` occupancy.
 *
 * Editing a summary changes how much history the next request carries, so the percentage
 * shown for that compact has to move with it. Callers await this: the editor refetches the
 * detail as soon as the save resolves. A failed re-measure keeps the previous value — the
 * edit itself already landed.
 */
export async function refreshCompactContextPercentAfter(
	narratorId: string,
	messageId: string,
	locale: Locale,
): Promise<number | undefined> {
	try {
		// The current history only describes this compact while it is still the latest
		// boundary and nothing was added after it; otherwise keep the recorded value rather
		// than overwrite it with an occupancy that includes later turns.
		if (!(await narratorService.isCompactAfterRemeasurable(narratorId, messageId))) {
			return undefined;
		}
		// The editor waits on this response, so keep the re-measure short: past a few seconds
		// the stale-looking percentage is worth less than the save returning promptly.
		const deadline = Date.now() + 5_000;
		const [marker] = await readQuery(
			db.query.narratorMessages.findMany({
				columns: { turnUsageJson: true },
				where: and(eq(narratorMessages.id, messageId), eq(narratorMessages.narratorId, narratorId)),
				limit: 1,
			}),
			{ executionPolicy: "worker-required", deadlineAt: deadline, maxRows: 1 },
		);
		const estimate = await estimateNarratorBuildHistoryTokens(narratorId, locale, {
			deadline,
			basis: readCompactBasis(marker?.turnUsageJson),
		});
		if (estimate?.contextPercent == null) {
			logger.warn("Compact context occupancy unavailable after summary edit", {
				narratorId,
				messageId,
				reason: estimate ? "no context window" : "estimate unavailable",
			});
			return undefined;
		}
		const updated = await narratorService.updateMessageHistoryTokenEstimate(
			messageId,
			narratorId,
			estimate,
		);
		const marked = await narratorService.setCompactContextPercent(narratorId, messageId, {
			after: estimate.contextPercent,
		});
		const message = marked ?? (updated?.seq != null ? updated : null);
		if (message) {
			broadcastToNarrator(narratorId, { type: "message_updated", narratorId, message });
		}
		return estimate.contextPercent;
	} catch (err) {
		logger.warn("Failed to refresh compact context occupancy after summary edit", {
			narratorId,
			messageId,
			error: String(err),
		});
		return undefined;
	}
}

/**
 * Trigger a mid-turn compact: eagerly reserve the lock, find the boundary, and run compact.
 */
export function triggerMidTurnCompact(
	narratorId: string,
	locale: Locale,
	onCompactDone?: () => void,
	mode: CompactMode = "background",
	contextPercentBefore?: number,
	userId?: string | null,
): void {
	if (compactLocks.has(narratorId)) {
		logger.debug("Compact already in progress, skipping mid-turn trigger", { narratorId });
		return;
	}

	logger.info("Context usage high, triggering compact (mid-turn)", { narratorId, mode });
	let compactLock!: CompactLock;
	const compactPromise: Promise<CompactLockResult> = (async () => {
		const boundaryMessageId = await narratorService.getCompactBoundaryMessage(
			narratorId,
			getAutoCompactKeepPairs(),
		);
		if (!boundaryMessageId) {
			logger.debug("No compact boundary found, aborting mid-turn compact", { narratorId });
			return { kind: "history_probe", compacted: false, mode };
		}

		// Release this wrapper lock before delegating to runCustomCompact(), which
		// installs the real history-compact lock. Existing waiters still await this
		// wrapper, and new waiters will see runCustomCompact()'s lock.
		if (compactLocks.get(narratorId) === compactLock) {
			compactLocks.delete(narratorId);
		}
		const effectiveMode = compactLock.mode ?? mode;
		logger.info("Starting runCustomCompact", {
			narratorId,
			boundaryMessageId,
			hasLock: compactLocks.has(narratorId),
			mode: effectiveMode,
		});
		const compacted = await runCustomCompact(narratorId, locale, boundaryMessageId, {
			mode: effectiveMode,
			userId,
			trigger: "background",
			...(contextPercentBefore != null ? { contextPercentBefore } : {}),
		});
		if (compacted) {
			onCompactDone?.();
		}
		return { kind: "history_probe", compacted, mode: effectiveMode };
	})();
	compactLock = { kind: "history_probe", promise: compactPromise, mode };
	compactLocks.set(narratorId, compactLock);
	compactPromise
		.catch((err) => {
			logger.error("Auto-compact failed (mid-turn)", {
				narratorId,
				error: String(err),
			});
		})
		.finally(() => {
			if (compactLocks.get(narratorId) === compactLock) {
				compactLocks.delete(narratorId);
				// This probe lock normally steps aside for runCustomCompact's own lock,
				// which then owns the drain. Only a probe that found no boundary reaches
				// here still holding the lock — and a message queued behind it would
				// otherwise have no consumer at all.
				void drainQueuedMessagesAfterCompact(narratorId);
			}
		});
}

/**
 * Run custom compact with concurrency protection.
 */
export async function runCustomCompact(
	...args: Parameters<typeof runCustomCompactUnlocked>
): ReturnType<typeof runCustomCompactUnlocked> {
	return withNarratorWorkAdmission(args[0], () => runCustomCompactUnlocked(...args));
}

async function runCustomCompactUnlocked(
	narratorId: string,
	locale: Locale,
	beforeMessageId?: string,
	options?: CustomCompactOptions,
): Promise<boolean> {
	const mode = options?.mode ?? "blocking";
	const appendHint = options?.appendHint;
	const callerSignal = options?.signal;
	while (true) {
		const existing = compactLocks.get(narratorId);
		if (!existing) break;

		logger.info("Compact already in progress, waiting for it to finish", {
			narratorId,
			kind: existing.kind,
			mode: existing.mode,
			requestedMode: mode,
		});
		if (mode === "blocking" && existing.mode === "background" && existing.kind !== "segment") {
			await markCompactAsBlocking(narratorId).catch((err) => {
				logger.warn("Failed to mark background compact as blocking", {
					narratorId,
					error: String(err),
				});
			});
			existing.mode = "blocking";
		}
		let result: CompactLockResult;
		try {
			result = await waitForCompactPromise(existing.promise, callerSignal);
		} catch (err) {
			if (isCompactAbortError(err)) throw err;
			if (existing.kind !== "segment") {
				throw err;
			}
			logger.warn("Existing segment compact lock failed, continuing history compact", {
				narratorId,
				kind: existing.kind,
				error: String(err),
			});
			continue;
		}

		if (existing.kind !== "segment" && result.compacted) {
			await broadcastCompactDone(narratorId, {
				mode: existing.mode ?? result.mode ?? mode,
			});
			return true;
		}

		logger.info("Existing compact lock did not satisfy history compact request, continuing", {
			narratorId,
			kind: existing.kind,
			compacted: result.compacted,
		});
	}

	if (callerSignal?.aborted) throw compactAbortError();
	const abortController = new AbortController();
	const abortFromCaller = () => abortController.abort();
	callerSignal?.addEventListener("abort", abortFromCaller, { once: true });
	// The watchdog aborts the run instead of racing it. Racing a timer released
	// this lock while the compact kept running, so its `[Compacting]` marker and
	// `compacting` substatus stayed live and the freed lock let the next trigger
	// insert a second marker over the same stale context.
	const watchdog = createCompactWatchdog({
		narratorId,
		onTimeout: () => abortController.abort(),
		onStall: (reason) => abortStalledCompactRequest(narratorId, reason),
		...(compactWatchdogTimingOverrides ?? {}),
	});
	// A caller-initiated cancel wins: the user asked for the silent rollback, so it
	// keeps that path even if the watchdog happens to fire in the same tick.
	const timeoutReason = () => (callerSignal?.aborted ? null : watchdog.firedReason());
	const compactPromise: Promise<CompactLockResult> = doRunCustomCompact({
		narratorId,
		locale,
		beforeMessageId,
		mode,
		signal: abortController.signal,
		...(appendHint !== undefined ? { appendHint } : {}),
		...(options !== undefined ? { options } : {}),
		hooks: { beat: watchdog.beat, timeoutReason },
	}).then(
		(compacted) => {
			watchdog.stop();
			return {
				kind: "history" as const,
				compacted,
				mode: currentHistoryCompactMode(narratorId, mode),
			};
		},
		(err) => {
			watchdog.stop();
			// A watchdog abort surfaces as an AbortError, which every caller reads as
			// "the user cancelled". Re-label it so timeouts stay distinguishable from
			// cancellation for waiters and logs; the run itself already recorded the
			// timeout as a compact FAILURE via `timeoutReason`.
			const reason = timeoutReason();
			if (reason && isCompactAbortError(err)) throw new CompactTimeoutError(reason);
			throw err;
		},
	);
	const compactLock: CompactLock = {
		kind: "history",
		promise: compactPromise,
		mode,
		abortController,
	};
	compactLocks.set(narratorId, compactLock);
	try {
		const result = await compactPromise;
		return result.compacted;
	} catch (err) {
		logger.error("Compact operation failed or timed out", {
			narratorId,
			error: String(err),
		});
		throw err;
	} finally {
		callerSignal?.removeEventListener("abort", abortFromCaller);
		watchdog.stop();
		if (compactLocks.get(narratorId) === compactLock) {
			compactLocks.delete(narratorId);
			// Deliver anything the user queued while this compact ran. Deliberately in
			// `finally`: a failed, cancelled or timed-out compact leaves the same queue
			// as a successful one, and only the lock-release path sees every exit.
			// `resumeBufferedMessagesIfIdle` declines when another owner exists, so a
			// blocking compact whose turn is still running is unaffected.
			void drainQueuedMessagesAfterCompact(narratorId);
		}
	}
}

export async function retryFailedCompact(
	...args: Parameters<typeof retryFailedCompactUnlocked>
): ReturnType<typeof retryFailedCompactUnlocked> {
	return withNarratorWorkAdmission(
		args[0],
		() => retryFailedCompactUnlocked(...args),
		(result) => result.promise,
	);
}

async function retryFailedCompactUnlocked(
	narratorId: string,
	locale: Locale,
	messageId: string,
	model?: string,
	userId?: string | null,
	expectedAttempt?: number,
) {
	if (compactLocks.has(narratorId)) {
		throw new AppError("Compact already in progress", 409, "COMPACT_IN_PROGRESS");
	}

	let releaseReservation!: (result: CompactLockResult) => void;
	const reservationPromise = new Promise<CompactLockResult>((resolve) => {
		releaseReservation = resolve;
	});
	const reservationLock: CompactLock = {
		kind: "history",
		promise: reservationPromise,
		mode: "blocking",
	};
	compactLocks.set(narratorId, reservationLock);

	try {
		const prepared = await narratorService.prepareFailedCompactRetry(
			narratorId,
			messageId,
			model,
			expectedAttempt,
		);
		if (compactLocks.get(narratorId) === reservationLock) {
			compactLocks.delete(narratorId);
		}

		// A shared marker's ref has moved atomically from the old row to the private
		// retry row. This broadcast is narrator-scoped; sibling refs still retain the
		// old row. Tell this narrator's clients about the replacement before starting
		// the async summary request, whose first frame carries the new ID.
		const replacedMessageId = prepared.replacedMessageId ?? prepared.oldMessageId;
		if (replacedMessageId && replacedMessageId !== prepared.id) {
			const replacementEvent = {
				type: "messages_deleted" as const,
				narratorId,
				deletedMessageIds: [replacedMessageId],
				...compactReplacementFields({ preparedRetryMessage: prepared }),
			};
			broadcastToNarrator(narratorId, replacementEvent);
		}

		// runCustomCompact installs the real history lock synchronously before this
		// async function yields again, closing the prepare→execute race window.
		const promise = runCustomCompact(narratorId, locale, prepared.id, {
			mode: "blocking",
			trigger: "retry",
			userId,
			model: prepared.model,
			reuseFailedMessageId: prepared.id,
			preparedRetryMessage: prepared,
		});
		releaseReservation({ kind: "history", compacted: false, mode: "blocking" });
		return {
			message: prepared,
			messageId: prepared.id,
			promise,
			...(replacedMessageId ? { oldMessageId: replacedMessageId, replacedMessageId } : {}),
		};
	} catch (error) {
		if (compactLocks.get(narratorId) === reservationLock) {
			compactLocks.delete(narratorId);
		}
		releaseReservation({ kind: "history", compacted: false, mode: "blocking" });
		throw error;
	}
}

/** Everything one history-compact run needs. Named to keep call sites readable. */
interface DoRunCustomCompactArgs {
	narratorId: string;
	locale: Locale;
	beforeMessageId?: string;
	mode: CompactMode;
	signal?: AbortSignal;
	/** Extra text appended to the summary (e.g. context-overflow recovery hint). */
	appendHint?: string;
	options?: CustomCompactOptions;
	hooks?: CompactRunHooks;
}

async function doRunCustomCompact({
	narratorId,
	locale,
	beforeMessageId,
	mode,
	signal,
	appendHint,
	options,
	hooks,
}: DoRunCustomCompactArgs): Promise<boolean> {
	const explicitModel = options?.model?.trim() || "";
	const narratorRow = explicitModel
		? undefined
		: await narratorService.getById(narratorId).catch(() => undefined);
	const usePrimaryModel =
		!!narratorRow && resolveCompactUsePrimaryModel(narratorRow.compactUsePrimaryModelOverride);
	const primaryAnchor =
		usePrimaryModel && narratorRow
			? await currentPrimaryCompactAnchor(narratorId, narratorRow, signal)
			: null;
	if (usePrimaryModel && !primaryAnchor) {
		logger.info(
			"Primary-model cached compact unavailable (no usable anchor), using summary model",
			{
				narratorId,
			},
		);
	}
	const fallbackSummaryModel = explicitModel || settings.agent.summaryModel;
	let selectedModel = explicitModel || primaryAnchor?.params.model || settings.agent.summaryModel;
	const replacementFields = compactReplacementFields(options);
	const isRetry = options?.preparedRetryMessage != null;
	logger.info("Starting custom compact", {
		narratorId,
		beforeMessageId,
		mode,
		model: selectedModel,
		retryingMessageId: options?.reuseFailedMessageId,
	});

	const messages = beforeMessageId
		? await narratorService.getMessagesBefore(narratorId, beforeMessageId)
		: undefined;
	let expectedAttempt = options?.preparedRetryMessage
		? latestCompactAttempt(options.preparedRetryMessage)?.attempt
		: undefined;
	let expectedSeq = options?.preparedRetryMessage?.seq;

	if (beforeMessageId && (!messages || messages.length === 0)) {
		logger.info("No messages to compact before target", { narratorId, beforeMessageId });
		if (options?.preparedRetryMessage) {
			const error = "No messages are available before this compact marker";
			const failedMsg = await narratorService.finalizeCompactingMessage(
				options.preparedRetryMessage.id,
				narratorId,
				"",
				undefined,
				{ status: "failed", error, mode, expectedAttempt },
			);
			if (failedMsg) {
				const failedMessageEvent = {
					type: "message_updated" as const,
					narratorId,
					message: failedMsg,
					...replacementFields,
				};
				broadcastToNarrator(narratorId, failedMessageEvent);
			}
			const compactFailedEvent = {
				type: "compact_failed" as const,
				narratorId,
				messageId: failedMsg?.id ?? options.preparedRetryMessage.id,
				mode,
				error,
				...replacementFields,
			};
			broadcastToNarrator(narratorId, compactFailedEvent);
		}
		return false;
	}

	const compactingMsg =
		options?.preparedRetryMessage ??
		(await narratorService.persistCompactingMessage(narratorId, beforeMessageId, mode, {
			trigger: compactTriggerFor(options, mode),
			model: selectedModel,
			contextPercentBefore: options?.contextPercentBefore,
		}));
	const attempt = latestCompactAttempt(compactingMsg);
	expectedAttempt = attempt?.attempt;
	expectedSeq = compactingMsg.seq;
	const lock = compactLocks.get(narratorId);
	if (lock) lock.messageId = compactingMsg.id;
	const compactProgress = createCompactProgressReporter({
		narratorId,
		messageId: compactingMsg.id,
		attempt: expectedAttempt,
		mode,
		model: selectedModel,
		// A manual retry reuses the marker, but its elapsed time starts with this attempt.
		startedAt: attempt?.startedAt,
		onActivity: hooks?.beat,
	});
	let contextWindowSource: ModelContextWindowSource | undefined;

	try {
		const compactStartEvent = {
			type: options?.preparedRetryMessage ? ("message_updated" as const) : ("message" as const),
			narratorId,
			message: compactingMsg,
			...replacementFields,
		};
		broadcastToNarrator(narratorId, compactStartEvent);
		await setCompactingSubstatus(narratorId, mode, true);
		broadcastToNarrator(narratorId, { type: "compacting", narratorId, mode });

		// The next request may start while the summary is generated. Capture the
		// triggering request's calibration now, but measure the retained tail at finalize.
		const basis = await captureCompactBasis(narratorId);
		// Record what this compact is about to change. The marker is already live, so the
		// estimate never delays the "compacting" UI, but it lands before the summary request
		// so a finalize can never race it. Callers that already know the occupancy (an
		// auto-compact reporting the turn's real usage) and retries reusing a marker that
		// carries its own `before` skip the estimate entirely.
		if (
			options?.contextPercentBefore == null &&
			recordedCompactContextBefore(compactingMsg) == null
		) {
			const beforePercent = await estimateContextOccupancyPercent(narratorId, locale, {
				signal,
				basis,
			});
			if (beforePercent != null) {
				await narratorService
					.setCompactContextPercent(narratorId, compactingMsg.id, { before: beforePercent })
					.catch((err) => {
						logger.warn("Failed to record context occupancy before compact", {
							narratorId,
							messageId: compactingMsg.id,
							error: String(err),
						});
						return null;
					});
			}
		}

		// Validate model metadata in the same failure cleanup as the request.
		const { summary, summaryTokens } = await generateLiveCompactSummary({
			narratorId,
			locale,
			messages,
			signal,
			model: fallbackSummaryModel,
			primaryAnchor,
			beforeMessageId,
			progress: compactProgress,
			onProgress: hooks?.beat,
			userId: options?.userId,
			onModelChange: (model, source) => {
				selectedModel = model;
				contextWindowSource = source;
			},
		});
		compactProgress.finish();
		// Providers should honor the signal, but enforce cancellation at the
		// persistence boundary as well so a late summary can never win the CAS.
		if (signal?.aborted) throw compactAbortError();

		// Append an optional emergency hint (e.g. context-overflow recovery) to the
		// end of the summary so the next turn's system prompt carries it forward.
		const finalSummary = appendHint ? `${summary}\n\n${appendHint}` : summary;

		const finalizeMode = currentHistoryCompactMode(narratorId, mode);
		// Only publication is admitted, never the remote summary request. Share the
		// claim mutex so durable clearing and the live persistence baseline move
		// together even when a PostgreSQL conversation-id claim is still awaiting IO.
		const compactedMsg = await withNarratorMutationAdmission(narratorId, async () => {
			if (signal?.aborted) throw compactAbortError();
			const committed = await narratorService.finalizeCompactingMessage(
				compactingMsg.id,
				narratorId,
				finalSummary,
				undefined,
				{
					mode: finalizeMode,
					model: selectedModel,
					expectedAttempt,
					expectedSeq,
					epoch: compactEpochRecord(activeNarrators.get(narratorId)),
					...(options?.preparedRetryMessage
						? {
								expectedCompactBoundaryMessageId:
									options.preparedRetryMessage.compactBoundaryMessageId,
							}
						: {}),
				},
			);
			if (!committed) {
				throw new AppError(
					"Compact marker disappeared or its attempt changed before finalize",
					409,
					"COMPACT_FINALIZE_CONFLICT",
				);
			}
			resetActiveUpstreamSession(narratorId, { persistedIdentityCleared: true });
			// Do not let another background compact consume the old in-memory history.
			markActiveHistoryCompactPending(narratorId, committed.seq ?? null);
			return committed;
		});

		// Only the narrator's own post-compact occupancy is a valid `after`. The summary
		// request's occupancy is measured against the SUMMARY model's window, so keeping it
		// as a fallback would publish a percentage of the wrong window; unknown stays unknown.
		let contextPercentAfter: number | undefined;
		if (compactedMsg) {
			const estimated = await attachBuildHistoryTokenEstimate(narratorId, locale, compactedMsg, {
				basis,
				primarySummary:
					summaryTokens == null ? undefined : { chars: summary.length, tokens: summaryTokens },
				recordCompactAfter: true,
			});
			contextPercentAfter = estimated.contextPercent;
			const compactUpdatedEvent = {
				type: "message_updated" as const,
				narratorId,
				message: estimated.message,
				...replacementFields,
			};
			broadcastToNarrator(narratorId, compactUpdatedEvent);
		}

		// Clear the compacting tag before compact_done so clients never process
		// completion while the transient substatus still says compacting. This is
		// UI-state cleanup only, so failure must not turn a completed compact into
		// a failed compact.

		await setCompactingSubstatus(narratorId, finalizeMode, false).catch((err) => {
			logger.warn("Failed to clear compacting substatus before compact_done", {
				narratorId,
				error: String(err),
			});
		});
		if (options?.reuseFailedMessageId) {
			await clearCompactFailureStatus(narratorId).catch((err) => {
				logger.warn("Failed to clear compact failure status after retry", {
					narratorId,
					error: String(err),
				});
			});
		}
		logger.info("Custom compact completed", {
			narratorId,
			model: selectedModel,
			summaryLength: summary.length,
		});
		await broadcastCompactDone(narratorId, {
			contextPercentAfter,
			mode: finalizeMode,
			...(isRetry ? { messageId: compactedMsg.id } : {}),
			...replacementFields,
		});
		compactProgress.close("compacted");
		return true;
	} catch (err) {
		compactProgress?.finish();
		// A watchdog abort arrives as an AbortError but is NOT a cancellation: nobody
		// asked for it, the context was not compacted, and a blocking run must not
		// continue its turn believing the context shrank. Report the timeout reason
		// instead of "Aborted" and fall through to the failure path below.
		const watchdogTimeout = isCompactAbortError(err) ? (hooks?.timeoutReason?.() ?? null) : null;
		const rawErrorMsg = watchdogTimeout ?? (err instanceof Error ? err.message : String(err));
		const errorMsg = enrichCompactFailureMessage(rawErrorMsg, {
			hasStreamedContent: compactProgress?.hasStreamedContent() ?? false,
			timedOut: !!watchdogTimeout,
			contextWindowSource,
		});

		// Cancelled by the user — silently roll back the in-progress compact:
		// remove the placeholder marker, reset context state, and clear the
		// transient substatus WITHOUT marking the narrator as errored.
		if (isCompactAbortError(err) && !watchdogTimeout) {
			logger.info("Custom compact cancelled by user", {
				narratorId,
				messageId: compactingMsg.id,
			});
			let cancellationSettled = true;
			if (options?.reuseFailedMessageId) {
				const cancelledMsg = await narratorService.finalizeCompactingMessage(
					compactingMsg.id,
					narratorId,
					"",
					undefined,
					{
						status: "failed",
						error: "Compact retry cancelled",
						model: selectedModel,
						mode,
						expectedAttempt,
					},
				);
				if (cancelledMsg) {
					const cancelledMessageEvent = {
						type: "message_updated" as const,
						narratorId,
						message: cancelledMsg,
						...replacementFields,
					};
					broadcastToNarrator(narratorId, cancelledMessageEvent);
				} else {
					cancellationSettled = false;
				}
			} else {
				// A running marker is not directly deletable. Close the running attempt
				// first, then remove the now-failed marker through the normal delete path.
				const cancelledMsg = await narratorService
					.finalizeCompactingMessage(compactingMsg.id, narratorId, "", undefined, {
						status: "failed",
						error: "Compact cancelled",
						model: selectedModel,
						mode,
						expectedAttempt,
					})
					.catch((e) => {
						logger.warn("Failed to close compacting marker after cancel", {
							narratorId,
							messageId: compactingMsg.id,
							error: String(e),
						});
						return null;
					});
				if (cancelledMsg) {
					const deleted = await narratorService
						.deleteCompactMessage(narratorId, cancelledMsg.id)
						.then(
							() => true,
							(e) => {
								logger.warn("Failed to remove cancelled compact marker", {
									narratorId,
									messageId: cancelledMsg.id,
									error: String(e),
								});
								return false;
							},
						);
					if (deleted) {
						broadcastToNarrator(narratorId, {
							type: "messages_deleted",
							narratorId,
							deletedMessageIds: [cancelledMsg.id],
						});
					} else {
						cancellationSettled = false;
					}
				} else {
					cancellationSettled = false;
				}
			}
			const cancelledMode = currentHistoryCompactMode(narratorId, mode);
			await setCompactingSubstatus(narratorId, cancelledMode, false).catch(() => {});
			if (cancellationSettled) {
				await broadcastCompactDone(narratorId, {
					mode: cancelledMode,
					...(isRetry ? { messageId: compactingMsg.id } : {}),
					...replacementFields,
				});
			}
			compactProgress?.close("failed");
			throw err;
		}

		logger.error("Custom compact failed after retries", {
			narratorId,
			messageId: compactingMsg.id,
			error: errorMsg,
			...(watchdogTimeout ? { timedOut: true } : {}),
		});

		const failureMode = currentHistoryCompactMode(narratorId, mode);
		const failedMsg = await narratorService
			.finalizeCompactingMessage(compactingMsg.id, narratorId, "", undefined, {
				status: "failed",
				error: errorMsg,
				mode: failureMode,
				model: selectedModel,
				expectedAttempt,
			})
			.catch((e) => {
				logger.error("Failed to finalize failed compact marker", {
					narratorId,
					messageId: compactingMsg.id,
					error: String(e),
				});
				return null;
			});

		if (failedMsg) {
			const compactFailedMessageEvent = {
				type: "message_updated" as const,
				narratorId,
				message: failedMsg,
				...replacementFields,
			};
			broadcastToNarrator(narratorId, compactFailedMessageEvent);
		}

		// A session with a live execution has exactly one terminal: its run's. The
		// failure reaches that run through the thrown error and the run's own recovery
		// decides the outcome; the run's finalizer then settles status and delivers once.
		// Writing a status or aborting the turn here would race that terminal (and an
		// abort turned the failure into a cancellation). Only an idle session has no
		// other reporter, so it records the failure on its row.
		if (failureMode === "blocking" && !getExecutionOwner(narratorId)) {
			await narratorService.updateStatus(narratorId, "idle", {
				substatus: ["error"],
				errorMessage: `Compact failed: ${errorMsg}`,
			});
		}
		await setCompactingSubstatus(narratorId, failureMode, false).catch((err) => {
			logger.warn("Failed to clear compacting substatus after failed custom compact", {
				narratorId,
				error: String(err),
			});
		});
		const compactFailedEvent = {
			type: "compact_failed" as const,
			narratorId,
			messageId: compactingMsg.id,
			mode: failureMode,
			error: errorMsg,
			contextWindowSource,
			...replacementFields,
		};
		broadcastToNarrator(narratorId, compactFailedEvent);
		compactProgress?.close("failed");
		throw err;
	} finally {
		await setCompactingSubstatus(
			narratorId,
			currentHistoryCompactMode(narratorId, mode),
			false,
		).catch((err) => {
			logger.warn("Failed to clear compacting substatus after custom compact", {
				narratorId,
				error: String(err),
			});
		});
	}
}

// === Segment compact ===

export async function runSegmentCompact(
	...args: Parameters<typeof runSegmentCompactUnlocked>
): ReturnType<typeof runSegmentCompactUnlocked> {
	return withNarratorWorkAdmission(args[0], () => runSegmentCompactUnlocked(...args));
}

async function runSegmentCompactUnlocked(
	narratorId: string,
	locale: Locale,
	messageIds: string[],
	userId?: string | null,
): Promise<void> {
	const existing = compactLocks.get(narratorId);
	if (existing) {
		await existing.promise.catch(() => {});
		await broadcastCompactDone(narratorId, {
			isSegment: true,
			mode: "blocking",
		});

		return;
	}

	// Same stall-not-duration contract as the history path, for the same reason: a
	// raced timer would free the lock while the run kept its marker "compacting".
	const abortController = new AbortController();
	const watchdog = createCompactWatchdog({
		narratorId,
		onTimeout: () => abortController.abort(),
		onStall: (reason) => abortStalledCompactRequest(narratorId, reason),
		...(compactWatchdogTimingOverrides ?? {}),
	});
	const promise: Promise<CompactLockResult> = doRunSegmentCompact({
		narratorId,
		locale,
		messageIds,
		userId,
		signal: abortController.signal,
		hooks: { beat: watchdog.beat, timeoutReason: watchdog.firedReason },
	}).then(
		(compacted) => {
			watchdog.stop();
			return { kind: "segment" as const, compacted, mode: "blocking" as const };
		},
		(err) => {
			watchdog.stop();
			const reason = watchdog.firedReason();
			if (reason && isCompactAbortError(err)) throw new CompactTimeoutError(reason);
			throw err;
		},
	);
	const lock: CompactLock = { kind: "segment", promise, mode: "blocking", abortController };
	compactLocks.set(narratorId, lock);
	try {
		await promise;
	} catch (err) {
		logger.error("Segment compact failed or timed out", {
			narratorId,
			error: String(err),
		});
		throw err;
	} finally {
		watchdog.stop();
		if (compactLocks.get(narratorId) === lock) {
			compactLocks.delete(narratorId);
			// A segment compact holds the same lock the queue admission checks, so a
			// message queued behind one needs the same consumer.
			void drainQueuedMessagesAfterCompact(narratorId);
		}
	}
}

async function doRunSegmentCompact({
	narratorId,
	locale,
	messageIds,
	userId,
	signal,
	hooks,
}: {
	narratorId: string;
	locale: Locale;
	messageIds: string[];
	userId?: string | null;
	signal?: AbortSignal;
	hooks?: CompactRunHooks;
}): Promise<boolean> {
	logger.info("Starting segment compact", { narratorId, messageCount: messageIds.length });

	const { message: markerMsg, hiddenMessageIds } =
		await narratorService.persistSegmentCompactMarker(narratorId, messageIds);
	const lock = compactLocks.get(narratorId);
	if (lock) lock.messageId = markerMsg.id;
	let selectedModel = settings.agent.summaryModel;
	let contextWindowSource: ModelContextWindowSource | undefined;
	const compactProgress = createCompactProgressReporter({
		narratorId,
		messageId: markerMsg.id,
		mode: "blocking",
		model: selectedModel,
		startedAt: markerMsg.createdAt,
		isSegment: true,
		onActivity: hooks?.beat,
	});

	try {
		broadcastToNarrator(narratorId, { type: "message", narratorId, message: markerMsg });
		await setCompactingSubstatus(narratorId, "blocking", true);
		broadcastToNarrator(narratorId, {
			type: "segment_compact_hide",
			narratorId,
			hiddenMessageIds,
		});
		broadcastToNarrator(narratorId, { type: "compacting", narratorId, mode: "blocking" });
		const messages = await narratorService.getMessagesForSegmentCompact(narratorId, messageIds);

		if (messages.length === 0) {
			compactProgress.finish();
			await narratorService.deleteSegmentCompact(narratorId, markerMsg.id);
			await setCompactingSubstatus(narratorId, "blocking", false);
			await broadcastCompactDone(narratorId, {
				isSegment: true,
				mode: "blocking",
			});
			compactProgress.close("compacted");

			return false;
		}

		const basis = await captureCompactBasis(narratorId);
		const { summary } = await generateLiveCompactSummary({
			narratorId,
			locale,
			messages,
			signal,
			model: selectedModel,
			progress: compactProgress,
			onProgress: hooks?.beat,
			userId,
			onModelChange: (model, source) => {
				selectedModel = model;
				contextWindowSource = source;
			},
		});
		compactProgress.finish();
		// Enforce cancellation at the persistence boundary too, so a summary that
		// arrives after the watchdog fired cannot finalize a marker whose lock is gone.
		if (signal?.aborted) throw compactAbortError();

		const finalizedMsg = await narratorService.finalizeSegmentCompact(
			markerMsg.id,
			narratorId,
			summary,
			undefined,
			{ model: selectedModel },
		);

		let contextPercentAfter: number | undefined;
		if (finalizedMsg) {
			const estimated = await attachBuildHistoryTokenEstimate(narratorId, locale, finalizedMsg, {
				basis,
			});
			contextPercentAfter = estimated.contextPercent;
			broadcastToNarrator(narratorId, {
				type: "message_updated",
				narratorId,
				message: estimated.message,
			});
		}

		logger.info("Segment compact completed", {
			narratorId,
			messageCount: messageIds.length,
			summaryLength: summary.length,
		});
		await setCompactingSubstatus(narratorId, "blocking", false).catch((err) => {
			logger.warn("Failed to clear compacting substatus before segment compact_done", {
				narratorId,
				error: String(err),
			});
		});
		await broadcastCompactDone(narratorId, {
			contextPercentAfter,
			isSegment: true,
			mode: "blocking",
		});
		compactProgress.close("compacted");
		return true;
	} catch (err) {
		compactProgress?.finish();
		// A watchdog abort is a bare "Aborted" AbortError, which tells the user
		// nothing about why their segment summary failed. Record the timeout reason.
		const watchdogTimeout = isCompactAbortError(err) ? (hooks?.timeoutReason?.() ?? null) : null;
		const rawErrorMsg = watchdogTimeout ?? (err instanceof Error ? err.message : String(err));
		const errorMsg = enrichCompactFailureMessage(rawErrorMsg, {
			hasStreamedContent: compactProgress?.hasStreamedContent() ?? false,
			timedOut: !!watchdogTimeout,
			contextWindowSource,
		});
		logger.error("Segment compact failed", {
			narratorId,
			messageId: markerMsg.id,
			error: errorMsg,
			...(watchdogTimeout ? { timedOut: true } : {}),
		});

		const failedSummary = `${COMPACT_FAILURE_TEXT}\n${errorMsg}`;
		const failedMsg = await narratorService
			.finalizeSegmentCompact(markerMsg.id, narratorId, failedSummary, undefined, {
				status: "failed",
				model: selectedModel,
				error: errorMsg,
			})
			.catch((e) => {
				logger.error("Failed to finalize failed segment compact marker", {
					narratorId,
					messageId: markerMsg.id,
					error: String(e),
				});
				return null;
			});

		if (failedMsg) {
			broadcastToNarrator(narratorId, {
				type: "message_updated",
				narratorId,
				message: failedMsg,
			});
		}

		await setCompactingSubstatus(narratorId, "blocking", false).catch(() => {});
		broadcastToNarrator(narratorId, {
			type: "compact_failed",
			narratorId,
			messageId: markerMsg.id,
			mode: "blocking",
			error: errorMsg,
			contextWindowSource,
		});
		compactProgress?.close("failed");
		throw err;
	}
}

// === shouldFinalizeAbortBeforeRecovery ===

export function shouldFinalizeAbortBeforeRecovery(
	aborted: boolean | undefined,
	signalAborted: boolean,
	planApprovedContinue?: "continue" | "compact",
): boolean {
	return (aborted || signalAborted) && planApprovedContinue == null;
}

// === computeLineDiff ===

/**
 * Compute a simple line-level unified diff between two strings.
 * Returns a compact diff string showing only changed lines with context,
 * or null if the texts are identical.
 */
export function computeLineDiff(oldText: string, newText: string): string | null {
	const oldLines = oldText.split("\n");
	const newLines = newText.split("\n");
	const CONTEXT = 2;

	const m = oldLines.length;
	const n = newLines.length;
	const dp: number[][] = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
	for (let i = m - 1; i >= 0; i--) {
		for (let j = n - 1; j >= 0; j--) {
			if (oldLines[i] === newLines[j]) {
				dp[i][j] = dp[i + 1][j + 1] + 1;
			} else {
				dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
			}
		}
	}

	const diffLines: Array<{ type: "keep" | "del" | "add"; text: string }> = [];
	let i = 0;
	let j = 0;
	while (i < m || j < n) {
		if (i < m && j < n && oldLines[i] === newLines[j]) {
			diffLines.push({ type: "keep", text: oldLines[i] });
			i++;
			j++;
		} else if (j < n && (i >= m || dp[i][j + 1] >= dp[i + 1][j])) {
			diffLines.push({ type: "add", text: newLines[j] });
			j++;
		} else {
			diffLines.push({ type: "del", text: oldLines[i] });
			i++;
		}
	}

	if (!diffLines.some((l) => l.type !== "keep")) return null;

	const changeIndices: number[] = [];
	for (let k = 0; k < diffLines.length; k++) {
		if (diffLines[k].type !== "keep") changeIndices.push(k);
	}

	const hunks: string[] = [];
	let hunkStart = Math.max(0, changeIndices[0] - CONTEXT);
	let hunkEnd = Math.min(diffLines.length - 1, changeIndices[0] + CONTEXT);

	for (let ci = 1; ci < changeIndices.length; ci++) {
		const nextStart = Math.max(0, changeIndices[ci] - CONTEXT);
		const nextEnd = Math.min(diffLines.length - 1, changeIndices[ci] + CONTEXT);
		if (nextStart <= hunkEnd + 1) {
			hunkEnd = nextEnd;
		} else {
			const lines: string[] = [];
			for (let h = hunkStart; h <= hunkEnd; h++) {
				const d = diffLines[h];
				if (d.type === "keep") lines.push(`  ${d.text}`);
				else if (d.type === "del") lines.push(`- ${d.text}`);
				else lines.push(`+ ${d.text}`);
			}
			hunks.push(lines.join("\n"));
			hunkStart = nextStart;
			hunkEnd = nextEnd;
		}
	}
	const lines: string[] = [];
	for (let h = hunkStart; h <= hunkEnd; h++) {
		const d = diffLines[h];
		if (d.type === "keep") lines.push(`  ${d.text}`);
		else if (d.type === "del") lines.push(`- ${d.text}`);
		else lines.push(`+ ${d.text}`);
	}
	hunks.push(lines.join("\n"));

	return hunks.join("\n...\n");
}

/**
 * Run a plan compact: persist the plan text as a compact message.
 */
export async function runPlanCompact(narratorId: string, planText: string): Promise<void> {
	return withNarratorWorkAdmission(narratorId, () => runPlanCompactUnlocked(narratorId, planText));
}

async function runPlanCompactUnlocked(narratorId: string, planText: string): Promise<void> {
	logger.info("Starting plan compact", { narratorId, planLength: planText.length });

	// persistPlanMessage atomically inserts the message, sets isCompact=1,
	// and updates narrator's contextSummary + clears apiConversationId.
	const compactMsg = await withNarratorMutationAdmission(narratorId, async () => {
		const committed = await narratorService.persistPlanMessage(narratorId, planText);
		// Every caller (normal loop, denied retry and persisted recovery) observes the
		// durable clear and live CAS baseline together; no lock-free caller reset.
		if (committed) resetActiveUpstreamSession(narratorId, { persistedIdentityCleared: true });
		return committed;
	});
	if (compactMsg) {
		broadcastToNarrator(narratorId, { type: "message", narratorId, message: compactMsg });
	}

	logger.info("Plan compact completed", { narratorId, summaryLength: planText.length });
}
