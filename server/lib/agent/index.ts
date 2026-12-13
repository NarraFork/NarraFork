import { type TrackApiRequestOptions, trackApiRequest } from "../api-request-tracker";
import { logger } from "../logger";
import { isProviderUnavailableError } from "../provider-availability-error";
import { type ModelProtocol, parseModelId, settings } from "../settings";
import { auxiliaryRetryDelayMs, getAuxiliaryMaxRetries } from "./error-handling";
import { buildAdapterHistory } from "./history-build";
import { isRetryableError } from "./loop";
import {
	type BuiltHistory,
	type GenerateOptions,
	type ProviderResolution,
	resolveProviderAndModel,
} from "./provider";
import { withReasoningMandatoryFallback } from "./reasoning-mandatory-fallback";
import { switchableModelProtocols } from "./switchable-protocols";
import {
	protocolsWithToolAppending,
	resolveAdapterToolLoadingStrategy,
	resolveTargetToolLoadingStrategy,
	type ToolLoadingState,
	type ToolLoadingStrategy,
} from "./tool-loading";
import "./tools";
import { initTruncateCleanup } from "./truncate";

// Start periodic cleanup of truncated output files
initTruncateCleanup();

export type { ReflectionLoopRunOptions } from "./loop";
export { agentLoop, runReflectionLoop, TODO_REMINDER_TOOL_INTERVAL } from "./loop";
export type {
	DbMessage,
	DbToolCall,
	GenerateOptions,
	ParsedStreamEvent,
	ProviderAdapter,
} from "./provider";
export { getProvider, resolveProviderAndModel } from "./provider";
export { toolRegistry } from "./tool-registry";
export type {
	AgentAfterToolsInput,
	AgentConfig,
	AgentEvent,
	AgentHistoryReplacement,
	AgentInputPart,
	AgentLoopHistory,
	AgentToolUse,
	DangerInfo,
	DangerSeverity,
	PermissionHandlerOptions,
	PermissionResult,
	ReasoningEffort,
	ReflectionLoopConfig,
	ReflectionLoopContext,
	RuntimeSettingsOverride,
	ToolContext,
	ToolDefinition,
	ToolResult,
} from "./types";
export { PLAN_MODE_ALLOWED_TOOLS } from "./types";

/** The `prefix:id` a history build for `model` on `provider` resolves. */
function prefixedHistoryModel(model: string, provider: string): string {
	const requestedModel = model || settings.agent.defaultModel;
	const parsed = parseModelId(requestedModel);
	return parsed.provider ? requestedModel : `${provider}:${parsed.model || "default"}`;
}

/** Tool loading strategy a history build for `model` on `provider` will target. */
export function resolveHistoryToolLoadingStrategy(
	model: string,
	provider: string,
): ToolLoadingStrategy {
	const resolved = resolveProviderAndModel(prefixedHistoryModel(model, provider));
	return resolveAdapterToolLoadingStrategy(resolved.adapter, resolved.model);
}

/**
 * What an epoch is frozen for. Cache age is not model identity and never opens an epoch.
 * The same model on another protocol or loading strategy sends a different array and
 * history shape, so an epoch records both and a change to either opens a new one.
 */
export interface EpochTarget {
	fingerprint: string;
	cacheTtlMs: number | null;
	strategy: ToolLoadingStrategy;
	protocol?: ModelProtocol;
}

export function resolveEpochTarget(model: string, provider: string): EpochTarget {
	const resolved = resolveProviderAndModel(prefixedHistoryModel(model, provider));
	const target = resolved.adapter.toolLoadingTarget?.(resolved.model);
	return {
		fingerprint: `${resolved.provider}:${resolved.model}`,
		cacheTtlMs: null,
		strategy: resolveTargetToolLoadingStrategy(resolved.model, target),
		...(target ? { protocol: target.protocol } : {}),
	};
}

/**
 * Other protocols this connection can select for `model` on which tools load without
 * rewriting the declared array. Empty when the current protocol already can, or when
 * the connection offers no per-model protocol choice.
 */
export function suggestToolAppendingProtocols(model: string, provider: string): ModelProtocol[] {
	const resolved = resolveProviderAndModel(prefixedHistoryModel(model, provider));
	const target = resolved.adapter.toolLoadingTarget?.(resolved.model);
	if (resolveTargetToolLoadingStrategy(resolved.model, target) !== "replace_tools") return [];
	const choices = switchableModelProtocols(resolved.provider, resolved.model).filter(
		(protocol) => protocol !== target?.protocol,
	);
	return protocolsWithToolAppending(resolved.model, choices);
}

/**
 * Convert DB narrator messages into provider history format.
 * Routes to the correct provider based on the provider name.
 */
export async function buildHistory(
	dbMessages: import("./provider").DbMessage[],
	model: string,
	// Required on purpose. There is no default provider: an unprefixed model
	// used to silently acquire one, which meant naming a provider the
	// caller never chose and reporting the eventual failure against it. Both
	// callers resolve the provider before calling, so there is nothing to guess.
	provider: string,
	narratorId?: string,
	options?: {
		/** Only supplied when media is also sent in a separate current-input lane. */
		currentMedia?: readonly import("@shared/media-attachments").MediaRef[];
		/**
		 * Loading state the request's `tools` array is built from, and the strategy
		 * resolved for this model. Tool loads inside the history are rendered for it.
		 */
		toolLoading?: { state: ToolLoadingState; strategy: ToolLoadingStrategy };
	},
): Promise<BuiltHistory> {
	const resolved = resolveProviderAndModel(prefixedHistoryModel(model, provider));
	return buildAdapterHistory(resolved.adapter, dbMessages, resolved, {
		narratorId,
		...(options?.currentMedia ? { currentMedia: options.currentMedia } : {}),
		...(options?.toolLoading ? { toolLoading: options.toolLoading } : {}),
	});
}

/**
 * Simple text generation — no tools, no loop.
 * Routes to the correct provider based on the model.
 */
export async function agentGenerate(text: string, model?: string): Promise<string> {
	const requestedModel = model ?? settings.agent.defaultModel;
	const resolved = resolveProviderAndModel(requestedModel);
	return resolved.adapter.generate(text, resolved.model);
}

export async function agentGenerateWithMetaResolved(
	text: string,
	resolved: ProviderResolution,
	systemInstruction?: string,
	options?: GenerateOptions,
	tracking?: Omit<TrackApiRequestOptions, "provider" | "model">,
	retryOnReasoningRejection = true,
): Promise<import("./provider").GenerateMetaResult> {
	const generate = () =>
		withReasoningMandatoryFallback(
			`${resolved.provider}:${resolved.model}`,
			options,
			(effectiveOptions) =>
				resolved.adapter.generateWithMeta(
					text,
					resolved.model,
					systemInstruction,
					effectiveOptions,
				),
			retryOnReasoningRejection,
		);
	if (!tracking) return generate();
	return trackApiRequest(
		{
			...tracking,
			provider: resolved.provider,
			model: resolved.model,
		},
		generate,
	);
}

export async function agentGenerateWithMeta(
	text: string,
	model?: string,
	systemInstruction?: string,
	options?: GenerateOptions,
	tracking?: Omit<TrackApiRequestOptions, "provider" | "model">,
): Promise<import("./provider").GenerateMetaResult> {
	const requestedModel = model ?? settings.agent.defaultModel;
	return agentGenerateWithMetaResolved(
		text,
		resolveProviderAndModel(requestedModel),
		systemInstruction,
		options,
		tracking,
	);
}

/**
 * Generate text using a history-based conversation.
 * Routes to the correct provider based on the model.
 */
export async function agentGenerateWithHistory(
	systemInstruction: string,
	content: string,
	model?: string,
	locale?: string,
	options?: GenerateOptions,
): Promise<string> {
	const result = await agentGenerateWithHistoryWithMeta(
		systemInstruction,
		content,
		model,
		locale,
		options,
	);
	return result.text;
}

export async function agentGenerateWithHistoryWithMeta(
	systemInstruction: string,
	content: string,
	model?: string,
	locale?: string,
	options?: GenerateOptions,
): Promise<import("./provider").GenerateMetaResult> {
	const requestedModel = model ?? settings.agent.defaultModel;
	const resolved = resolveProviderAndModel(requestedModel);
	return withReasoningMandatoryFallback(
		`${resolved.provider}:${resolved.model}`,
		options,
		async (effectiveOptions) => {
			if (resolved.adapter.generateWithHistoryWithMeta) {
				return resolved.adapter.generateWithHistoryWithMeta(
					systemInstruction,
					content,
					resolved.model,
					locale,
					effectiveOptions,
				);
			}
			return {
				text: await resolved.adapter.generateWithHistory(
					systemInstruction,
					content,
					resolved.model,
					locale,
					effectiveOptions,
				),
			};
		},
	);
}

// === Summary model wrappers ===
// These wrap the standard generate functions with the summary model from settings.
// When the summary model's provider is unavailable, they broadcast a
// `summary_model_unavailable` event via WebSocket so the frontend can prompt
// the user to pick a new model. A 30-second debounce prevents flooding.
// Transient errors (rate limits, overloaded, network issues) are retried with
// exponential backoff — same patterns as the main narrator agent loop.

// Retry count follows the user-configured `agent.maxTransientRetries` (so custom
// retry preferences apply to summaries/titles too) but is hard-capped at 10 for
// these auxiliary calls — see getAuxiliaryMaxRetries() / auxiliaryRetryDelayMs().

/** Timestamp of the last `summary_model_unavailable` broadcast. */
let lastSummaryUnavailableBroadcast = 0;
/** Timestamp of the last `summary_model_error` broadcast. */
let lastSummaryErrorBroadcast = 0;
const SUMMARY_UNAVAILABLE_DEBOUNCE_MS = 30_000;
const SUMMARY_GENERATE_OPTIONS: GenerateOptions = { reasoningEffort: "none" };

/** Check whether an error is an abort/cancellation error. */
function isAbortError(err: unknown): boolean {
	if (err instanceof DOMException && err.name === "AbortError") return true;
	if (err instanceof Error && err.name === "AbortError") return true;
	return false;
}

/**
 * Check whether an error indicates the summary model's provider is unavailable
 * (not configured, not available, disabled, etc.). Shared with the broken-model
 * migration scan so both features agree on what "unusable provider" means.
 */
const isSummaryProviderError = isProviderUnavailableError;

/**
 * Broadcast a `summary_model_unavailable` event to admin WS clients (debounced).
 * Only admins can act on it (the picker sets the instance-wide summary model), and
 * the raw provider error may echo another user's conversation input.
 * Lazy-imports narrator-ws to avoid circular dependency.
 */
async function broadcastSummaryUnavailable(model: string, error?: string): Promise<void> {
	const now = Date.now();
	if (now - lastSummaryUnavailableBroadcast < SUMMARY_UNAVAILABLE_DEBOUNCE_MS) return;
	lastSummaryUnavailableBroadcast = now;
	try {
		const { broadcastToAdmins } = await import("../../websocket/narrator-ws");
		broadcastToAdmins({
			type: "summary_model_unavailable",
			model,
			error: error ?? "Provider not available",
		});
	} catch {
		// WS module not loaded yet — ignore
	}
}

/**
 * Broadcast a `summary_model_error` event to admin WS clients (debounced).
 * Used for non-provider errors (API failures, auth errors, etc.) after retries are exhausted.
 */
async function broadcastSummaryError(model: string, error: string): Promise<void> {
	const now = Date.now();
	if (now - lastSummaryErrorBroadcast < SUMMARY_UNAVAILABLE_DEBOUNCE_MS) return;
	lastSummaryErrorBroadcast = now;
	try {
		const { broadcastToAdmins } = await import("../../websocket/narrator-ws");
		broadcastToAdmins({
			type: "summary_model_error",
			model,
			error,
		});
	} catch {
		// WS module not loaded yet — ignore
	}
}

/**
 * Surface a summary-model failure that a caller handled its own retries for
 * (compaction passes `reportSummaryModelErrors=false`), once those retries are spent.
 */
export function reportSummaryModelFailure(model: string, err: unknown): void {
	if (isAbortError(err)) return;
	const errMsg = err instanceof Error ? err.message : String(err);
	if (isSummaryProviderError(err)) void broadcastSummaryUnavailable(model, errMsg);
	else void broadcastSummaryError(model, errMsg);
}

/**
 * Information about a scheduled summary-model retry. Delivered via
 * `onRetryScheduled` ONLY when a failed attempt is about to be retried — the
 * first attempt, a success and the final failure never fire it, so a UI can
 * treat every invocation as "the user-visible run is now retrying".
 */
export interface SummaryRetryInfo {
	/** 1-based ordinal of the upcoming retry (first retry = 1). */
	attempt: number;
	/** Configured retry cap for this call. */
	maxRetries: number;
	/** Backoff the wrapper sleeps before the next attempt. */
	delayMs: number;
	/** Message of the error that triggered the retry. */
	error: string;
}

/**
 * Retry wrapper for summary model calls.
 * Retries transient errors with exponential backoff; immediately re-throws
 * provider-unavailable errors after broadcasting a WS event.
 * When a `signal` is provided, retries stop as soon as it is aborted and the
 * abort error is re-thrown without broadcasting a summary-model error.
 */
async function withSummaryRetry<T>(
	fn: () => Promise<T>,
	signal: AbortSignal | undefined,
	model: string,
	reportSummaryModelErrors = true,
	onRetryProgress?: () => void,
	onRetryScheduled?: (info: SummaryRetryInfo) => void,
	maxRetries = getAuxiliaryMaxRetries(),
): Promise<T> {
	let lastErr: unknown;
	for (let attempt = 0; attempt <= maxRetries; attempt++) {
		if (signal?.aborted) {
			throw new DOMException("Summary generation aborted", "AbortError");
		}
		// Starting an attempt is observable progress. Callers that bound a summary by
		// INACTIVITY (compact's watchdog) would otherwise see this whole retry chain
		// as one silent gap: the backoff alone sums to ~126s at the default cap, so
		// a rate-limited-but-recovering summary can outlast a 5-minute stall window
		// and be killed while it is actively retrying.
		onRetryProgress?.();
		try {
			return await fn();
		} catch (err) {
			lastErr = err;
			// Aborted by caller (e.g. compact cancellation) — propagate without
			// retrying or broadcasting a summary-model error.
			if (isAbortError(err) || signal?.aborted) {
				throw err;
			}
			const errMsg = err instanceof Error ? err.message : String(err);
			if (isSummaryProviderError(err)) {
				logger.warn("Summary model unavailable, broadcasting to clients", {
					model,
					error: errMsg,
				});
				if (reportSummaryModelErrors) broadcastSummaryUnavailable(model, errMsg);
				throw err;
			}
			if (attempt < maxRetries && isRetryableError(err)) {
				const delayMs = auxiliaryRetryDelayMs(attempt);
				logger.warn("Summary model transient error, retrying", {
					model,
					attempt: attempt + 1,
					maxRetries,
					delayMs,
					error: errMsg,
				});
				onRetryScheduled?.({ attempt: attempt + 1, maxRetries, delayMs, error: errMsg });
				// Beat on both sides of the sleep: a single backoff can be 15s, and the
				// next attempt may itself run long before failing.
				onRetryProgress?.();
				await new Promise((r) => setTimeout(r, delayMs));
				onRetryProgress?.();
				continue;
			}
			// Non-provider, non-retryable (or retries exhausted) — broadcast error
			logger.warn("Summary model error, broadcasting to clients", {
				model,
				error: errMsg,
			});
			if (reportSummaryModelErrors) broadcastSummaryError(model, errMsg);
			throw err;
		}
	}
	/* istanbul ignore next — unreachable: every iteration ends with return/throw/continue */
	throw lastErr;
}

/**
 * Generic retry wrapper for auxiliary (non-primary) AI calls that don't need the
 * summary-model unavailable/error broadcast behavior — e.g. AskUserQuestion
 * reflection/suggestion. Follows the user-configured retry policy (custom retry
 * rules included via {@link isRetryableError}) but hard-caps the number of
 * attempts at the auxiliary cap. `signal` aborts stop retrying immediately and
 * propagate the abort error.
 */
export async function withAuxiliaryRetry<T>(
	fn: () => Promise<T>,
	options: { signal?: AbortSignal; label?: string } = {},
): Promise<T> {
	const { signal, label = "auxiliary AI call" } = options;
	const maxRetries = getAuxiliaryMaxRetries();
	let lastErr: unknown;
	for (let attempt = 0; attempt <= maxRetries; attempt++) {
		if (signal?.aborted) {
			throw new DOMException(`${label} aborted`, "AbortError");
		}
		try {
			return await fn();
		} catch (err) {
			lastErr = err;
			if (isAbortError(err) || signal?.aborted) throw err;
			if (attempt < maxRetries && isRetryableError(err)) {
				const delayMs = auxiliaryRetryDelayMs(attempt);
				logger.warn(`${label} transient error, retrying`, {
					attempt: attempt + 1,
					maxRetries,
					delayMs,
					error: err instanceof Error ? err.message : String(err),
				});
				await new Promise((r) => setTimeout(r, delayMs));
				continue;
			}
			throw err;
		}
	}
	/* istanbul ignore next — unreachable: every iteration ends with return/throw/continue */
	throw lastErr;
}

/**
 * Generate text using the summary model (with meta).
 * Retries transient errors with exponential backoff.
 * On provider-unavailable errors, broadcasts a WS event and re-throws.
 * When `signal` is provided, the underlying request can be cancelled (e.g.
 * when the user cancels an in-progress compact).
 */
export async function summaryGenerate(
	text: string,
	systemInstruction?: string,
	tracking?: Omit<TrackApiRequestOptions, "provider" | "model">,
	signal?: AbortSignal,
	onTextDelta?: GenerateOptions["onTextDelta"],
	modelOverride?: string,
	maxOutputTokens?: number,
	reportSummaryModelErrors = true,
	onReasoningDelta?: GenerateOptions["onReasoningDelta"],
	onRetryProgress?: () => void,
	onRetryScheduled?: (info: SummaryRetryInfo) => void,
	/**
	 * Extra {@link GenerateOptions} layered on top of the fixed summary options.
	 * A trailing bag rather than another positional flag: this signature is
	 * already deep, and callers that need one more capability should not have to
	 * re-count parameters. Only additive options belong here — `signal` and the
	 * delta callbacks keep their dedicated slots so retries and progress stay
	 * connected to the caller's request.
	 */
	extraOptions?: Partial<Pick<GenerateOptions, "responseFormat" | "onGenerationProgress">> & {
		/** An explicit zero leaves transient and reasoning-mandatory retries to the caller. */
		maxRetries?: number;
	},
): Promise<import("./provider").GenerateMetaResult> {
	const model = modelOverride?.trim() || settings.agent.summaryModel;
	// Retries belong to the original invocation, even if the caller reuses its options.
	const requestTracking = tracking ? { ...tracking, userId: tracking.userId ?? null } : undefined;
	const { maxRetries, ...generationOverrides } = extraOptions ?? {};
	const generateOptions: GenerateOptions = {
		...SUMMARY_GENERATE_OPTIONS,
		...(signal ? { signal } : {}),
		...(onTextDelta ? { onTextDelta } : {}),
		...(onReasoningDelta ? { onReasoningDelta } : {}),
		...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
		// Last, so an explicit per-call constraint is never shadowed by the
		// fixed auxiliary defaults above.
		...generationOverrides,
	};
	return withSummaryRetry(
		() =>
			agentGenerateWithMetaResolved(
				text,
				resolveProviderAndModel(model),
				systemInstruction,
				generateOptions,
				requestTracking,
				maxRetries !== 0,
			),
		signal,
		model,
		reportSummaryModelErrors,
		onRetryProgress,
		onRetryScheduled,
		maxRetries,
	);
}

/**
 * Generate text using the summary model (with history).
 * Retries transient errors with exponential backoff.
 * On provider-unavailable errors, broadcasts a WS event and re-throws.
 */
export async function summaryGenerateWithHistory(
	systemInstruction: string,
	content: string,
	locale?: string,
	tracking?: Omit<TrackApiRequestOptions, "provider" | "model">,
	options?: Pick<GenerateOptions, "signal" | "onTextDelta" | "onReasoningDelta">,
): Promise<string> {
	const generateOptions: GenerateOptions = { ...SUMMARY_GENERATE_OPTIONS, ...options };
	const requestTracking = tracking ? { ...tracking, userId: tracking.userId ?? null } : undefined;
	const model = settings.agent.summaryModel;
	const generate = () =>
		agentGenerateWithHistoryWithMeta(systemInstruction, content, model, locale, generateOptions);
	const result = await withSummaryRetry(
		async () => {
			if (!requestTracking) return generate();
			const resolved = resolveProviderAndModel(model);
			return trackApiRequest(
				{
					...requestTracking,
					provider: resolved.provider,
					model: resolved.model,
				},
				generate,
			);
		},
		options?.signal,
		model,
	);
	return result.text;
}
