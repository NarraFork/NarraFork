import {
	type ApiRequestHandle,
	type ApiRequestKind,
	finishApiRequest,
	startApiRequest,
} from "../api-request-tracker";
import { ValidationError } from "../errors";
import { hotSafe } from "../hot-safe";
import { generateId } from "../id";
import { logger } from "../logger";
import { buildUsageDataFromSnapshot } from "../usage-tracking";
import type { ChatParams, ParsedStreamEvent, ProviderAdapter } from "./provider";

export type CachedPrefixAnchorParams = Pick<
	ChatParams,
	| "conversationId"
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
}

// Retain only recent requests, not another copy of each conversation's large payload.
// Keeps the existing hotSafe key so hot reloads preserve active anchors.
const anchors = hotSafe("modeltrace.requests", () => new Map<string, CachedPrefixForkAnchor>());
const MAX_ANCHORS = 64;

export function rememberCachedPrefixAnchor(
	narratorId: string,
	adapter: ProviderAdapter,
	params: CachedPrefixAnchorParams,
	provider: string,
	credentialId?: string,
	validateCredential?: () => boolean,
): void {
	anchors.delete(narratorId);
	anchors.set(narratorId, {
		adapter,
		provider,
		credentialId,
		validateCredential,
		capturedAt: Date.now(),
		params: {
			conversationId: params.conversationId,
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
	});
	if (anchors.size > MAX_ANCHORS) {
		const oldest = anchors.keys().next().value;
		if (oldest !== undefined) anchors.delete(oldest);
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

export function isCachedPrefixAnchorUsable(
	anchor: CachedPrefixForkAnchor | undefined,
): anchor is CachedPrefixForkAnchor {
	if (!anchor?.params.conversationId) return false;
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

export function getUsableCachedPrefixAnchor(narratorId: string): CachedPrefixForkAnchor | null {
	const anchor = getCachedPrefixAnchor(narratorId);
	return isCachedPrefixAnchorUsable(anchor) ? anchor : null;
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
			credentialId: anchor.credentialId,
			validateCredential: () => {
				assertCachedPrefixCredential(anchor);
				return true;
			},
		},
		transportSessionKey,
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
	let apiRequestHandle: ApiRequestHandle | null = null;

	if (options.recordApiRequest !== false) {
		apiRequestHandle = startApiRequest({
			narratorId: options.narratorId,
			userId: options.userId ?? null,
			provider: anchor.provider,
			model: anchor.params.model,
			credentialId: credentialId ?? null,
			kind: options.kind,
		});
	}

	let errorMessage: string | null = null;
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
		return {
			text,
			reasoning,
			model: anchor.params.model,
			provider: anchor.provider,
			credentialId,
			usage,
			contextPercent,
		};
	} catch (error) {
		errorMessage = error instanceof Error ? error.message : String(error);
		throw error;
	} finally {
		if (apiRequestHandle) {
			const finishedAt = Date.now();
			const durationMs = finishedAt - startedAt;
			const ttftMs = firstContentAt !== undefined ? firstContentAt - startedAt : null;
			const decodeMs = firstContentAt !== undefined ? finishedAt - firstContentAt : null;
			await finishApiRequest(apiRequestHandle, {
				usage: buildUsageDataFromSnapshot(usage),
				credentialId: credentialId ?? null,
				ttftMs,
				durationMs,
				decodeMs,
				contextPercent: contextPercent ?? null,
				meterUsage: metering?.usage ?? null,
				meterUnit: metering?.unit ?? null,
				errorMessage,
			}).catch((err) => {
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
