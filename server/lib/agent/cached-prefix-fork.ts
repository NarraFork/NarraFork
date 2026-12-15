import { type ApiRequestKind, finishApiRequest, startApiRequest } from "../api-request-tracker";
import { generateId } from "../id";
import { logger } from "../logger";
import type { UsageData } from "../usage-tracking";
import {
	buildModelTraceProbeParams,
	getModelTraceRequest,
	type ModelTraceRequest,
} from "./modeltrace-request";

export interface CachedPrefixForkAvailabilityOptions {
	narratorId: string;
	/** Optional expected contextSummary to detect compact staleness. */
	expectedContextSummary?: string;
	/** Test seam for injecting a custom anchor lookup. */
	getAnchor?: (narratorId: string) => ModelTraceRequest | undefined;
}

export interface RunCachedPrefixForkOptions {
	targetNarratorId: string;
	callerNarratorId?: string | null;
	userId?: string | null;
	/** Prefix for the independent transportSessionKey (e.g. "context-brief"). */
	purpose: string;
	/** API request tracking kind (e.g. "context_brief", "compact", "reflection"). */
	requestKind: ApiRequestKind;
	/** Suffix prompt appended via diagnosticFork without mutating the target's cached prefix. */
	suffix: string;
	maxOutputTokens?: number;
	signal?: AbortSignal;
	/** Expected contextSummary to reject stale anchors after compact. */
	expectedContextSummary?: string;
	onTextDelta?: (delta: string, cumulativeChars: number) => void;
	/** Test seam for injecting a custom anchor lookup. */
	getAnchor?: (narratorId: string) => ModelTraceRequest | undefined;
}

export interface CachedPrefixForkResult {
	text: string;
	provider: string;
	model: string;
	usage?: UsageData;
}

/**
 * Inspect whether a target narrator currently has a usable, non-stale
 * ModelTraceRequest anchor that supports read-only diagnosticFork reuse.
 */
export function resolveUsableCachedPrefixAnchor(
	options: CachedPrefixForkAvailabilityOptions,
): ModelTraceRequest | null {
	const lookup = options.getAnchor ?? getModelTraceRequest;
	const anchor = lookup(options.narratorId);
	if (!anchor?.params.conversationId) return null;
	if (!anchor.adapter.supportsDiagnosticFork?.(anchor.params.model, anchor.credentialId)) {
		return null;
	}
	if (anchor.adapter.isDiagnosticConnectionCurrent?.() === false) return null;
	if (anchor.validateCredential?.() === false) return null;
	if (
		options.expectedContextSummary !== undefined &&
		anchor.contextSummary !== undefined &&
		(anchor.contextSummary?.trim() ?? "") !== options.expectedContextSummary
	) {
		return null;
	}
	return anchor;
}

/**
 * Execute a single-turn, read-only text fork against a target narrator's cached
 * primary-model prefix via `diagnosticFork` without mutating the target's upstream
 * session chain or executing any tools. Returns `null` when no usable anchor exists
 * or when the model produces no text output.
 */
export async function runCachedPrefixFork(
	options: RunCachedPrefixForkOptions,
): Promise<CachedPrefixForkResult | null> {
	const anchor = resolveUsableCachedPrefixAnchor({
		narratorId: options.targetNarratorId,
		expectedContextSummary: options.expectedContextSummary,
		getAnchor: options.getAnchor,
	});
	if (!anchor) return null;
	if (options.signal?.aborted) {
		throw new DOMException(`${options.purpose} aborted`, "AbortError");
	}

	const controller = new AbortController();
	const onAbort = () => controller.abort();
	if (options.signal) {
		options.signal.addEventListener("abort", onAbort, { once: true });
	}

	const transportSessionKey = `${options.purpose}:${options.targetNarratorId}:${generateId()}`;
	const baseParams = buildModelTraceProbeParams(
		anchor,
		transportSessionKey,
		controller.signal,
		options.suffix,
	);
	const probeParams = {
		...baseParams,
		...(options.maxOutputTokens !== undefined
			? {
					maxOutputTokens: Math.min(
						baseParams.maxOutputTokens ?? options.maxOutputTokens,
						options.maxOutputTokens,
					),
				}
			: {}),
	};

	const reqHandle = startApiRequest({
		userId: options.userId,
		narratorId: options.callerNarratorId ?? options.targetNarratorId,
		provider: anchor.provider,
		model: probeParams.model,
		credentialId: anchor.credentialId ?? null,
		kind: options.requestKind,
	});

	let text = "";
	let totalOutputChars = 0;
	let mergedStreamUsage: Record<string, number | boolean | undefined> | undefined;
	const toUsageData = (): UsageData | undefined => {
		if (!mergedStreamUsage) return undefined;
		const inputTokens =
			typeof mergedStreamUsage.inputTokens === "number"
				? mergedStreamUsage.inputTokens
				: typeof mergedStreamUsage.promptTokens === "number"
					? mergedStreamUsage.promptTokens
					: 0;
		const outputTokens =
			typeof mergedStreamUsage.outputTokens === "number"
				? mergedStreamUsage.outputTokens
				: typeof mergedStreamUsage.completionTokens === "number"
					? mergedStreamUsage.completionTokens
					: 0;
		const cachedInputTokens =
			typeof mergedStreamUsage.cachedInputTokens === "number"
				? mergedStreamUsage.cachedInputTokens
				: undefined;
		const cacheCreationTokens =
			typeof mergedStreamUsage.cacheCreationTokens === "number"
				? mergedStreamUsage.cacheCreationTokens
				: undefined;
		const reasoningTokens =
			typeof mergedStreamUsage.reasoningTokens === "number"
				? mergedStreamUsage.reasoningTokens
				: undefined;
		return {
			inputTokens,
			outputTokens,
			...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
			...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
			...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
		};
	};
	const safeFinish = async (payload: Parameters<typeof finishApiRequest>[1]) => {
		try {
			await finishApiRequest(reqHandle, payload);
		} catch (trackErr) {
			logger.debug("Cached prefix fork request tracking skipped", {
				purpose: options.purpose,
				error: trackErr instanceof Error ? trackErr.message : String(trackErr),
			});
		}
	};
	let streamError: string | null = null;
	try {
		for await (const event of anchor.adapter.chat(probeParams)) {
			if (controller.signal.aborted) {
				throw new DOMException(`${options.purpose} aborted`, "AbortError");
			}
			if (event.usage) {
				mergedStreamUsage = { ...mergedStreamUsage, ...event.usage };
			}
			if (event.text) {
				text += event.text;
				totalOutputChars += event.text.length;
				options.onTextDelta?.(event.text, totalOutputChars);
			}
			if (
				event.toolUseChunk ||
				event.toolUses?.length ||
				event.webSearch ||
				event.imageGeneration
			) {
				streamError = `${options.purpose} cached prefix fork attempted a tool call; no tools were executed`;
				break;
			}
			if (event.invalidState) {
				streamError =
					event.invalidState.message || `${options.purpose} cached prefix fork stream error`;
				break;
			}
		}
		const finalUsage = toUsageData();
		if (streamError) {
			await safeFinish({
				usage: finalUsage,
				errorMessage: streamError,
			});
			throw new Error(streamError);
		}
		const trimmed = text.trim();
		await safeFinish({
			usage: finalUsage,
			...(trimmed
				? {}
				: { errorMessage: `${options.purpose} cached prefix fork returned empty text` }),
		});
		if (!trimmed) return null;
		return {
			text: trimmed,
			provider: anchor.provider,
			model: probeParams.model,
			usage: finalUsage,
		};
	} catch (error) {
		if (!streamError) {
			await safeFinish({
				usage: toUsageData(),
				errorMessage: error instanceof Error ? error.message : String(error),
			});
		}
		throw error;
	} finally {
		options.signal?.removeEventListener("abort", onAbort);
	}
}
