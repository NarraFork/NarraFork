import type { ApiRequestHandle, ApiRequestKind } from "../api-request-tracker";
import { ValidationError } from "../errors";
import { hotSafe } from "../hot-safe";
import { generateId } from "../id";
import { logger } from "../logger";
import type { ChatParams, ParsedStreamEvent, ProviderAdapter } from "./provider";

const INCOMPLETE_FORK_STOP_REASONS = new Set([
	"max_tokens",
	"max_output_tokens",
	"length",
	"model_context_window_exceeded",
	"refusal",
	"content_filter",
]);

export type CachedPrefixAnchorParams = Pick<
	ChatParams,
	| "conversationId"
	| "promptCacheKey"
	| "stickySessionKey"
	| "content"
	| "model"
	| "cwd"
	| "history"
	| "tools"
	| "toolResults"
	| "toolLoadingStrategy"
	| "images"
	| "media"
	| "reasoningEffort"
	| "maxOutputTokens"
	| "serviceTier"
	| "metadata"
>;

/**
 * Frozen snapshot of a narrator's latest primary-model upstream request.
 *
 * Shared by every cached primary-model fork consumer (ModelTrace, ContextBrief,
 * primary-model Compaction, and in-turn Reflection): replaying this exact prefix
 * with an appended `diagnosticFork.suffix` over an isolated `transportSessionKey`
 * hits the provider's prompt cache without mutating the parent conversation.
 */
export interface CachedPrefixForkAnchor {
	adapter: ProviderAdapter;
	/** Effective routing provider captured with the adapter, never re-resolved on retry. */
	provider: string;
	credentialId?: string;
	validateCredential?: () => boolean;
	/** Wall-clock timestamp (ms) when this upstream request started. */
	capturedAt: number;
	params: CachedPrefixAnchorParams;
	/** Preserve only the Codex cache override, not the source's turn or lineage. */
	codexPromptCacheKey?: string;
	/**
	 * Id of the last persisted message the request's history was projected from.
	 * `null`: the prefix carried no persisted message (everything in the current
	 * history comes after it). `undefined` only on anchors captured before this field
	 * existed (hot reload); {@link isCachedPrefixAnchorUsable} rejects those.
	 */
	lastMessageId?: string | null;
	/**
	 * `narrator_message_refs.seq` of {@link lastMessageId} at capture, when the host rows
	 * carried it. Informational: a boundary compact marker can shift later refs' seq.
	 */
	lastMessageSeq?: number;
	/**
	 * Compaction summary the request's system prompt was built on: `null` means none.
	 * `undefined` means the host did not report it; a caller that checks staleness
	 * (passes `contextSummary` to {@link isCachedPrefixAnchorUsable}) treats it as stale.
	 */
	contextSummary?: string | null;
	/** Prompt tokens the provider reported for this request (the whole prefix), once known. */
	promptTokens?: number;
	/** Context window the provider reported (or the configured one) for this request. */
	contextWindow?: number;
}

/** What the host knows about the persisted conversation a request was built from. */
export interface CachedPrefixAnchorSource {
	lastMessageId: string | null;
	lastMessageSeq?: number;
	contextSummary?: string | null;
}

/** Current narrator state an anchor must still match to be forked. */
export interface CachedPrefixAnchorExpectation {
	/** The narrator's current effective model; a different anchor model is unusable. */
	model?: string;
	/** The narrator's current effective routing provider. */
	provider?: string;
	/**
	 * The narrator's current compaction summary. When the key is present (even with
	 * `null`), the anchor must have been built on the same summary.
	 */
	contextSummary?: string | null;
}

export interface BuildCachedPrefixForkParamsOptions {
	transportSessionKey: string;
	signal: AbortSignal;
	prompt: string;
	maxOutputTokens?: number;
	onRequestStart?: ChatParams["onRequestStart"];
}

export interface CachedPrefixForkOptions {
	narratorId: string;
	prompt: string;
	kind: ApiRequestKind;
	signal?: AbortSignal;
	userId?: string | null;
	/** Pre-resolved anchor; when omitted, looked up by `narratorId`. */
	anchor?: CachedPrefixForkAnchor;
	/** Optional explicit transport isolation key; defaults to a unique per-fork key. */
	transportSessionKey?: string;
	maxOutputTokens?: number;
	onTextDelta?: (delta: string) => void;
	onReasoningDelta?: (delta: string) => void;
	onProgress?: () => void;
	/** Record usage and cache metrics in `api_requests`. Defaults to `true`. */
	recordApiRequest?: boolean;
}

export interface CachedPrefixForkResult {
	text: string;
	reasoning: string;
	model: string;
	provider: string;
	credentialId?: string;
	usage?: ParsedStreamEvent["usage"];
	contextPercent?: number;
	stopReason?: string;
	invalidState?: ParsedStreamEvent["invalidState"];
	attemptedToolCall?: boolean;
}

// Retain only recent requests, not another copy of each conversation's large payload.
// Keeps the existing hotSafe key so hot reloads preserve active anchors.
const anchors = hotSafe("modeltrace.requests", () => new Map<string, CachedPrefixForkAnchor>());
const MAX_ANCHORS = 64;

export function rememberCachedPrefixAnchor(
	narratorId: string,
	adapter: ProviderAdapter,
	params: CachedPrefixAnchorParams & Pick<ChatParams, "codexSessionId" | "codexLineage">,
	provider: string,
	credentialId?: string,
	validateCredential?: () => boolean,
	source?: CachedPrefixAnchorSource,
): CachedPrefixForkAnchor {
	anchors.delete(narratorId);
	const anchor: CachedPrefixForkAnchor = {
		adapter,
		provider,
		credentialId,
		validateCredential,
		capturedAt: Date.now(),
		codexPromptCacheKey: params.codexSessionId ?? params.codexLineage?.sessionId,
		...(source
			? {
					lastMessageId: source.lastMessageId,
					...(source.lastMessageSeq !== undefined ? { lastMessageSeq: source.lastMessageSeq } : {}),
					...(source.contextSummary !== undefined
						? { contextSummary: normalizeContextSummary(source.contextSummary) }
						: {}),
				}
			: {}),
		params: {
			conversationId: params.conversationId,
			...(params.promptCacheKey ? { promptCacheKey: params.promptCacheKey } : {}),
			stickySessionKey: params.stickySessionKey,
			content: params.content,
			model: params.model,
			cwd: params.cwd,
			// Protocol turns are append-only. Copy the arrays so subsequent turns don't
			// extend the prefix; share existing blocks rather than cloning a large history.
			history: params.history.slice(),
			tools: params.tools?.slice() ?? [],
			toolResults: params.toolResults?.slice() ?? [],
			toolLoadingStrategy: params.toolLoadingStrategy,
			images: params.images?.slice(),
			media: params.media?.slice(),
			reasoningEffort: params.reasoningEffort,
			maxOutputTokens: params.maxOutputTokens,
			serviceTier: params.serviceTier,
			metadata: params.metadata ? { ...params.metadata } : undefined,
		},
	};
	anchors.set(narratorId, anchor);
	if (anchors.size > MAX_ANCHORS) {
		const oldest = anchors.keys().next().value;
		if (oldest !== undefined) anchors.delete(oldest);
	}
	return anchor;
}

function normalizeContextSummary(value: string | null | undefined): string | null | undefined {
	if (value === undefined) return undefined;
	return value ? value : null;
}

/**
 * Record what the provider reported for the anchor's request. Ignored once the anchor
 * has been replaced or forgotten, so a late usage event cannot annotate a newer prefix.
 */
export function noteCachedPrefixAnchorUsage(
	narratorId: string,
	anchor: CachedPrefixForkAnchor,
	usage: { promptTokens?: number; contextWindow?: number },
): void {
	if (anchors.get(narratorId) !== anchor) return;
	if (usage.promptTokens !== undefined && Number.isFinite(usage.promptTokens)) {
		if (usage.promptTokens > 0) anchor.promptTokens = usage.promptTokens;
	}
	if (usage.contextWindow !== undefined && Number.isFinite(usage.contextWindow)) {
		if (usage.contextWindow > 0) anchor.contextWindow = usage.contextWindow;
	}
}

export function getCachedPrefixAnchor(narratorId: string): CachedPrefixForkAnchor | undefined {
	return anchors.get(narratorId);
}

export function forgetCachedPrefixAnchor(narratorId: string): void {
	anchors.delete(narratorId);
}

export function assertCachedPrefixCredential(anchor: CachedPrefixForkAnchor): void {
	if (
		anchor.adapter.isDiagnosticConnectionCurrent?.() === false ||
		anchor.validateCredential?.() === false
	) {
		throw new ValidationError(
			"The parent diagnostic connection or credential changed; send a message and try again",
		);
	}
}

/**
 * Whether an anchor carries every field a history-aware consumer needs. Anchors kept
 * across a hot reload from before these fields existed are treated as unusable.
 */
export function hasCachedPrefixAnchorFields(anchor: CachedPrefixForkAnchor): boolean {
	const value = anchor as Partial<CachedPrefixForkAnchor>;
	return (
		!!value.adapter &&
		typeof value.provider === "string" &&
		typeof value.capturedAt === "number" &&
		Number.isFinite(value.capturedAt) &&
		!!value.params &&
		Array.isArray(value.params.history) &&
		typeof value.params.model === "string" &&
		(value.lastMessageId === null || typeof value.lastMessageId === "string")
	);
}

/**
 * Whether an anchor can be forked now for a consumer that also reads the conversation
 * persisted after it (compaction, ContextBrief, Reflection). Rejects anchors that lack
 * the history fields, whose provider cannot fork, whose connection or credential moved,
 * or that no longer match the narrator's current model or compaction summary.
 */
export function isCachedPrefixAnchorUsable(
	anchor: CachedPrefixForkAnchor | undefined,
	expect?: CachedPrefixAnchorExpectation,
): anchor is CachedPrefixForkAnchor {
	if (!anchor || !hasCachedPrefixAnchorFields(anchor)) return false;
	if (!anchor.params.conversationId) return false;
	if (expect?.model !== undefined && anchor.params.model !== expect.model) return false;
	if (expect?.provider !== undefined && anchor.provider !== expect.provider) return false;
	if (expect && Object.hasOwn(expect, "contextSummary")) {
		if (anchor.contextSummary === undefined) return false;
		if (anchor.contextSummary !== normalizeContextSummary(expect.contextSummary)) return false;
	}
	if (!anchor.adapter.supportsDiagnosticFork?.(anchor.params.model, anchor.credentialId)) {
		return false;
	}
	try {
		assertCachedPrefixCredential(anchor);
		return true;
	} catch {
		return false;
	}
}

export function getUsableCachedPrefixAnchor(
	narratorId: string,
	expect?: CachedPrefixAnchorExpectation,
): CachedPrefixForkAnchor | null {
	const anchor = getCachedPrefixAnchor(narratorId);
	return isCachedPrefixAnchorUsable(anchor, expect) ? anchor : null;
}

/**
 * The messages of `history` (oldest first, the current post-compaction history) that
 * the anchor's request did not carry: everything strictly after its last persisted
 * message. Returns `null` when that message is no longer in the history (reverted,
 * deleted or compacted away), so the anchor must not be used.
 */
export function selectMessagesAfterCachedPrefix<T extends { readonly id: string }>(
	anchor: CachedPrefixForkAnchor,
	history: readonly T[],
): T[] | null {
	if (anchor.lastMessageId === undefined) return null;
	if (anchor.lastMessageId === null) return history.slice();
	const index = history.findIndex((message) => message.id === anchor.lastMessageId);
	if (index < 0) return null;
	// Order comes from the history itself: `seq` may legitimately shift (a compact marker
	// inserted at a boundary moves later refs), so it is recorded but not compared.
	return history.slice(index + 1);
}

export function requireCachedPrefixAnchor(narratorId: string): CachedPrefixForkAnchor {
	const anchor = getCachedPrefixAnchor(narratorId);
	if (!anchor?.params.conversationId) {
		throw new ValidationError("No recent upstream request to fork; send a message and try again");
	}
	if (!anchor.adapter.supportsDiagnosticFork?.(anchor.params.model, anchor.credentialId)) {
		throw new ValidationError("This provider cannot safely fork the diagnostic request prefix");
	}
	assertCachedPrefixCredential(anchor);
	return anchor;
}

export function buildCachedPrefixForkParams(
	anchor: CachedPrefixForkAnchor,
	options: BuildCachedPrefixForkParamsOptions,
): ChatParams {
	assertCachedPrefixCredential(anchor);
	const source = anchor.params;
	const { transportSessionKey, signal, prompt, maxOutputTokens, onRequestStart } = options;
	if (
		!transportSessionKey ||
		transportSessionKey === source.stickySessionKey ||
		transportSessionKey === source.conversationId
	) {
		throw new ValidationError("A diagnostic fork requires an independent transport session");
	}
	return {
		...source,
		...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
		history: source.history.slice(),
		tools: source.tools.slice(),
		toolResults: source.toolResults.slice(),
		images: source.images?.slice(),
		media: source.media?.slice(),
		metadata: source.metadata ? { ...source.metadata } : undefined,
		diagnostic: true,
		diagnosticFork: {
			suffix: prompt,
			codexPromptCacheKey: anchor.codexPromptCacheKey,
			credentialId: anchor.credentialId,
			validateCredential: () => {
				assertCachedPrefixCredential(anchor);
				return true;
			},
		},
		transportSessionKey,
		// Borrow only the parent's cache prefix: the diagnostic's session/thread stay its own.
		codexSessionId: transportSessionKey,
		// A cached-prefix diagnostic is a new auxiliary turn, not an in-turn reflection.
		// Keep its borrowed cache/prefix, but never reuse the parent's turn or lineage.
		turnId: transportSessionKey,
		rootTurnId: transportSessionKey,
		codexLineage: undefined,
		resetUpstreamSession: true,
		signal,
		...(onRequestStart ? { onRequestStart } : {}),
	};
}

/**
 * Execute a single-turn text fork against the narrator's cached primary-model prefix.
 *
 * Uses `diagnostic: true` + `diagnosticFork` so upstream-hosted tools cannot run and
 * the parent's upstream session state is never mutated, while preserving the exact
 * prompt-cache prefix and credential affinity.
 */
export async function runCachedPrefixFork(
	options: CachedPrefixForkOptions,
): Promise<CachedPrefixForkResult> {
	const anchor = options.anchor ?? requireCachedPrefixAnchor(options.narratorId);
	const signal = options.signal ?? new AbortController().signal;
	signal.throwIfAborted();

	const transportSessionKey =
		options.transportSessionKey ?? `cached-fork:${options.kind}:${generateId()}`;
	let credentialId = anchor.credentialId;
	const params = buildCachedPrefixForkParams(anchor, {
		transportSessionKey,
		signal,
		prompt: options.prompt,
		maxOutputTokens: options.maxOutputTokens,
		onRequestStart: (info) => {
			if (info?.credentialId) credentialId = info.credentialId;
			options.onProgress?.();
		},
	});

	const startedAt = Date.now();
	let firstContentAt: number | undefined;
	let text = "";
	let reasoning = "";
	let usage: ParsedStreamEvent["usage"];
	let contextPercent: number | undefined;
	let metering: ParsedStreamEvent["metering"];
	let stopReason: string | undefined;
	let invalidState: ParsedStreamEvent["invalidState"];
	let attemptedToolCall = false;
	const { ProviderInvalidStateError } = await import("./error-handling");
	let apiRequestTracker: typeof import("../api-request-tracker") | null = null;
	let apiRequestHandle: ApiRequestHandle | null = null;

	if (options.recordApiRequest !== false) {
		apiRequestTracker = await import("../api-request-tracker");
		apiRequestHandle = apiRequestTracker.startApiRequest({
			narratorId: options.narratorId,
			userId: options.userId ?? null,
			provider: anchor.provider,
			model: anchor.params.model,
			credentialId: credentialId ?? null,
			kind: options.kind,
		});
	}

	let errorMessage: string | null = null;
	let incompleteStopReason: string | null = null;
	try {
		for await (const event of anchor.adapter.chat(params)) {
			signal.throwIfAborted();
			options.onProgress?.();

			if (event.credentialId) credentialId = event.credentialId;
			if (event.usage) usage = { ...usage, ...event.usage };
			if (event.contextUsagePercentage !== undefined) {
				contextPercent = event.contextUsagePercentage;
			}
			if (event.metering) metering = event.metering;
			if (event.stopReason) stopReason = event.stopReason;
			if (event.invalidState) invalidState = event.invalidState;
			if ((event.toolUses && event.toolUses.length > 0) || event.toolUseChunk) {
				attemptedToolCall = true;
			}

			if (event.invalidState) {
				throw new ProviderInvalidStateError(event.invalidState.reason, event.invalidState.message, {
					diagnostics: event.invalidState.diagnostics,
				});
			}
			if (event.silentDisconnect) {
				throw new ProviderInvalidStateError(
					"silent_disconnect",
					"Cached prefix fork stream disconnected before completion",
					{ providerRetryable: true },
				);
			}
			if (event.stopReason && INCOMPLETE_FORK_STOP_REASONS.has(event.stopReason.toLowerCase())) {
				incompleteStopReason = event.stopReason;
			}

			if (event.reasoning) {
				if (firstContentAt === undefined) firstContentAt = Date.now();
				reasoning += event.reasoning;
				if (!signal.aborted) options.onReasoningDelta?.(event.reasoning);
			}
			if (event.text) {
				if (firstContentAt === undefined) firstContentAt = Date.now();
				text += event.text;
				if (!signal.aborted) options.onTextDelta?.(event.text);
			}
		}
		signal.throwIfAborted();
		const normalizedStopReason = stopReason?.trim().toLowerCase();
		if (normalizedStopReason === "tool_use" || normalizedStopReason === "tool_calls") {
			attemptedToolCall = true;
		}
		if (incompleteStopReason) {
			throw new ProviderInvalidStateError(
				incompleteStopReason,
				`Cached prefix fork ended with incomplete stop reason: ${incompleteStopReason}`,
			);
		}
		return {
			text,
			reasoning,
			model: anchor.params.model,
			provider: anchor.provider,
			credentialId,
			usage,
			contextPercent,
			stopReason,
			invalidState,
			attemptedToolCall,
		};
	} catch (error) {
		errorMessage = error instanceof Error ? error.message : String(error);
		throw error;
	} finally {
		if (apiRequestHandle && apiRequestTracker) {
			const finishedAt = Date.now();
			const durationMs = finishedAt - startedAt;
			const ttftMs = firstContentAt !== undefined ? firstContentAt - startedAt : null;
			const decodeMs = firstContentAt !== undefined ? finishedAt - firstContentAt : null;
			const { buildUsageDataFromSnapshot } = await import("../usage-tracking");
			await apiRequestTracker
				.finishApiRequest(apiRequestHandle, {
					usage: buildUsageDataFromSnapshot(usage),
					credentialId: credentialId ?? null,
					ttftMs,
					durationMs,
					decodeMs,
					contextPercent: contextPercent ?? null,
					meterUsage: metering?.usage ?? null,
					meterUnit: metering?.unit ?? null,
					errorMessage,
				})
				.catch((err) => {
					logger.warn("Failed to record cached prefix fork API request", {
						narratorId: options.narratorId,
						kind: options.kind,
						error: String(err),
					});
				});
		}
	}
}

/**
 * Attempt a cached primary-model prefix fork; returns `null` when no usable anchor
 * exists for this narrator so the caller can fall back to its non-cached path.
 */
export async function tryCachedPrefixFork(
	options: CachedPrefixForkOptions,
): Promise<CachedPrefixForkResult | null> {
	const anchor = options.anchor ?? getUsableCachedPrefixAnchor(options.narratorId);
	if (!anchor) return null;
	return runCachedPrefixFork({ ...options, anchor });
}
