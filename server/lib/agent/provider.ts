import type { ChatParams as ProtocolChatParams } from "@shared/agent-protocol/chat-params";
import type {
	AgentToolUse,
	ApiRequestDiagnostics,
	ApiRequestDiagnosticSource,
	BuiltHistory,
	DbMessage,
	DbToolCall,
	ParsedStreamEvent,
	ProviderTextCitation,
	ReasoningProviderMetadata,
	WebSearchAction,
} from "@shared/agent-protocol/types";
import { ANTIGRAVITY_PROVIDER } from "@shared/antigravity";
import type { ContextInputCharacters } from "@shared/context-usage";
import type { NativeMediaInput } from "@shared/media-attachments";
import type { ProviderReadiness } from "@shared/provider-readiness";
import { codexAccountScope, extraCodexGroups, isCodexPrefix } from "../codex-groups";
import { getCodexManager } from "../codex-manager";
import { resolveCommandCodeToken } from "../commandcode-manager";
import { catalogError } from "../errors";
import { logger } from "../logger";
import {
	COMMAND_CODE_KEY_OWNER,
	getProviderKeyStore,
	nugKeyOwner,
	TOKENDANCE_KEY_OWNER,
} from "../provider-keys";
import {
	FOLLOW_DEFAULT_MODEL,
	getAnthropicProviderConfig,
	getGeminiProviderConfig,
	getNugProviderConfig,
	getOpenaiProviderConfig,
	parseModelId,
	resolveEffectiveModel,
	resolveModelProtocol,
	resolveProvider,
	settings,
} from "../settings";
import { getSourceGroup } from "../sourcing/source-groups";
import { getServiceTemplate } from "../sourcing/templates";
import { getTokenDanceCatalogModels, getTokenDanceRuntimeConfig } from "../tokendance-runtime";
import type { UsageData } from "../usage-tracking";
import { cachedAgyModels } from "./agy/agy-models";
import { AntigravityProvider } from "./agy/agy-provider";
import { agyPrefixOwner, isAgyEnabled } from "./agy/agy-settings";
import { AnthropicProvider } from "./anthropic-provider";
import { CodexProvider } from "./codex-provider";
import type { CodexRequestLineage } from "./codex-request";
import { buildCommandCodeProvider } from "./commandcode-provider";
import { reportCredentialId } from "./credential-report";
import { GeminiInteractionsProvider } from "./gemini-interactions-provider";
import { GeminiProvider } from "./gemini-provider";
import type { ImageGenerationRequest, ImageGenerationResponse } from "./image-generation-api";
import { isNugRelayEligible } from "./nug-delegate-config";
import { NugProvider } from "./nug-provider";
import { OpenAIProvider } from "./openai-provider";
import { PooledProvider, usableProviderKeys, withProviderKey } from "./pooled-provider";
import {
	connectionForProtocolSwitch,
	type ProtocolConnectionFields,
	protocolMatchesConnection,
} from "./protocol-override";
import { type ProviderSource, ProviderSourceRegistry } from "./provider-source-registry";
import type { ApiRequestDumpCollector } from "./request-dump";
import type { StreamProgress } from "./stream-progress";
import { TokenDanceProvider } from "./tokendance-provider";

// === Provider stream protocol types ===
//
// Canonical definitions live in `@shared/agent-protocol/types` so the protocol
// layer and bundled plugin code can use them without importing anything under
// `server/`. Re-exported here to keep existing host import paths working.

export type { ImageGenerationRequest, ImageGenerationResponse } from "./image-generation-api";
export type {
	AgentToolUse,
	ApiRequestDiagnosticSource,
	ApiRequestDiagnostics,
	BuiltHistory,
	DbMessage,
	DbToolCall,
	ParsedStreamEvent,
	ProviderTextCitation,
	ReasoningProviderMetadata,
	WebSearchAction,
};

// === Chat parameters passed to provider.chat() ===

/**
 * Full host-side chat parameters.
 *
 * Extends the protocol-layer subset (`@shared/agent-protocol/chat-params`) with
 * the host runtime concerns — abort signal, request dump collector, callbacks —
 * that the shared request builder never reads. Keeping the `extends` explicit
 * means the shared subset cannot drift away from what the host actually passes.
 */
export interface ChatParams extends ProtocolChatParams {
	signal: AbortSignal;
	/**
	 * Sticky session key for provider-side account affinity.
	 * For narrator loops this is narratorId.
	 */
	stickySessionKey?: string;
	/**
	 * Another sticky session whose credential to start from when `stickySessionKey` has none yet
	 * (an aside borrows its host's account, where the cache for its prefix lives). Read only: the
	 * other session's binding is never changed, and this one binds to whatever it ends up using.
	 */
	stickySessionSeed?: string;
	/** Local transport isolation only; does not change wire session IDs or credential affinity. */
	transportSessionKey?: string;
	/**
	 * Wire prompt cache key (`prompt_cache_key`) when it must differ from
	 * `conversationId`: an ask-in-passing aside replays its host's prefix, so it routes to
	 * the host's cache while keeping its own session identity. Defaults to `conversationId`.
	 */
	promptCacheKey?: string;
	/** Override Codex session/cache routing without affecting other protocols. */
	codexSessionId?: string;
	/** Stable identity of this agent-loop turn, shared by retries and in-turn reflections. */
	turnId?: string;
	/** Opaque per-loop lifetime for HTTP routing, shared by recreated adapters. */
	codexHttpTurn?: object;
	/** Root turn of a delegation chain; independent of the current child turn. */
	rootTurnId?: string;
	/** Codex subagent/side-conversation lineage attached to this request. */
	codexLineage?: CodexRequestLineage;
	/** 只由宿主反思循环设置；不得从对话文本推断或携带待审输入。 */
	dangerReflection?: { requestId: string; locale: import("@shared/i18n-locales").Locale };
	/** Wire-only nudge if projecting a compacted conversation leaves just the system prompt. */
	compactContinuation?: string;
	/** Additional text turns, ordered after the current input (including media and tool results). */
	additionalMessages?: readonly { role: "user"; content: string }[];
	/** One-shot text request: do not execute tools or advance a persistent session. */
	textOnly?: boolean;
	/** Replay routing only. User input always travels as ordinary messages. */
	replay?: {
		credentialId?: string;
		validateCredential?: () => boolean;
	};
	/** Reasoning effort level — maps to thinking config (Anthropic), reasoning config (Codex), or provider-specific effort ("max" may be provider-specific) */
	reasoningEffort?: "none" | "low" | "medium" | "high" | "xhigh" | "max";
	/** Optional output ceiling; effective model metadata may lower, never raise it. */
	maxOutputTokens?: number;
	/** Service tier for Codex-mode providers — "priority" enables fast mode */
	serviceTier?: string;
	/** How tool loads in `history` were rendered; decides the Anthropic tool-change beta. */
	toolLoadingStrategy?: import("./tool-loading").ToolLoadingStrategy;
	/** Metadata to include in the request body (e.g. user_id for Anthropic) */
	metadata?: { user_id: string };
	/** Optional collector for persisting raw provider request/response dumps. */
	requestDump?: ApiRequestDumpCollector;
	/**
	 * Optional transport-progress tracker (headers, body bytes, SSE heartbeats) for the
	 * HTTP attempt. Diagnostic only: it never counts as provider activity.
	 */
	streamProgress?: StreamProgress;
	/** Completed local sends for the current API request, excluding the response wait. */
	uploadTiming?: import("./request-upload").RequestUploadTiming;
	/**
	 * Reset any reusable upstream transport state before this request. Used when the
	 * agent loop rebuilt history (e.g. after compact) so WebSocket/previous-response
	 * chains do not continue from stale context.
	 */
	resetUpstreamSession?: boolean;
	/**
	 * Exact decision tools permitted when executing inside a nested reflection gate
	 * (`dangerReflection`, `exitPlanMode`, `taskReflection`). HTTP and WebSocket adapters
	 * ignore this: a reflection shares the parent's session, connection and prefix cache.
	 * `AntigravityProvider` keeps one subprocess per conversation, which may be waiting for
	 * the very tool under review, so it runs a reflection in a separate one-off session that
	 * only offers these tools.
	 */
	reflectionAllowedTools?: readonly string[];
	/**
	 * Called after the provider has successfully assembled a concrete request and is
	 * about to hand it to the upstream transport.  The agent loop uses this marker
	 * to distinguish a real empty upstream response from local request preparation
	 * paths that completed without ever contacting the API.
	 */
	onRequestStart?: (info?: {
		credentialId?: string;
		validateCredential?: () => boolean;
		/** When the adapter augments declarations, freeze what actually went on the wire. */
		projectedTools?: unknown[];
	}) => void;
	/** Complete final input counts; await bounded numeric preparation before sending/consuming output. */
	onInputCharacters?: (counts: ContextInputCharacters | null) => void | Promise<void>;
}

/**
 * A JSON-Schema constraint on the model's output channel.
 *
 * Only the JSON-Schema form is modelled because that is the one shape every
 * adapters' native mechanism can express: OpenAI's `response_format`,
 * Anthropic's forced tool `input_schema`, and Gemini's `responseSchema` are all
 * JSON Schema. There is deliberately no `text`/freeform variant — callers that
 * do not need structure simply leave `responseFormat` unset.
 */
export interface ResponseFormatJsonSchema {
	type: "json_schema";
	/** Stable schema name. OpenAI requires one; other adapters ignore or echo it. */
	name: string;
	/** JSON Schema object the model's output must satisfy. */
	schema: Record<string, unknown>;
	/**
	 * Ask for strict enforcement where the adapter supports it (OpenAI does).
	 * Strict mode requires every property to be listed in `required` and
	 * `additionalProperties: false` on every object in the schema.
	 */
	strict?: boolean;
	/**
	 * Optional name of a string field in `schema` carrying a short, user-facing
	 * rationale. When set, adapters lift it into
	 * {@link GenerateMetaResult.reasoningSummary} so a caller does not have to
	 * know the schema's field names.
	 *
	 * It stays in `schema` (and in `required`, for strict mode) and is never
	 * merged into the payload body.
	 */
	summaryField?: string;
}

export type ResponseFormat = ResponseFormatJsonSchema;

export interface GenerateOptions {
	/** Optional reasoning/thinking effort for lightweight generation helpers. */
	reasoningEffort?: ChatParams["reasoningEffort"];
	/** Optional provider output-token ceiling for lightweight generation helpers. */
	maxOutputTokens?: number;
	/** Optional abort signal to cancel the underlying upstream request. */
	signal?: AbortSignal;
	/**
	 * Receives each visible text delta while the lightweight generation is streaming.
	 * Only the new delta is passed so callers can count or coalesce output without
	 * repeatedly copying the full accumulated response. Callers should keep this
	 * callback lightweight and throttle any WebSocket or persistence work.
	 */
	onTextDelta?: (delta: string) => void | Promise<void>;
	/**
	 * Receives each reasoning/thinking delta while the lightweight generation is
	 * streaming — the counterpart of {@link onTextDelta} for the model's private
	 * thinking channel. Used to show a "thinking · N chars" phase before any
	 * visible output exists (see `@shared/progress-phase`).
	 *
	 * Providers that never surface reasoning on their generate path simply never
	 * call this, which degrades to the previous output-only behaviour. Same
	 * contract as `onTextDelta`: deltas only, keep it lightweight.
	 */
	onReasoningDelta?: (delta: string) => void | Promise<void>;
	/** Actual model output outside text/reasoning (e.g. tool arguments), never transport heartbeats. */
	onGenerationProgress?: () => void | Promise<void>;
	/**
	 * Constrain the output channel to a JSON Schema.
	 *
	 * Adapters that can express this natively (OpenAI, Anthropic, Gemini) map it
	 * to their own mechanism and return the parsed payload as
	 * `GenerateMetaResult.structured`. Adapters that cannot MUST report
	 * `responseFormatDegraded` instead of silently ignoring the field, so a
	 * caller can never mistake unconstrained prose for schema-valid output.
	 */
	responseFormat?: ResponseFormat;
}

export interface GenerateMetaResult {
	text: string;
	/** Partial text retained after an output-token limit; not a complete response. */
	outputTruncated?: boolean;
	contextPercent?: number;
	usage?: UsageData | null;
	credentialId?: string;
	meterUsage?: number;
	meterUnit?: string;
	/**
	 * Parsed JSON payload when `responseFormat` was requested AND the adapter got
	 * schema-shaped output back. Absent when no format was requested, or when the
	 * response could not be parsed — always inspect this together with
	 * {@link responseFormatDegraded} before trusting `text`.
	 */
	structured?: unknown;
	/**
	 * Short, user-facing rationale lifted from the field named by
	 * {@link ResponseFormat.summaryField}. Absent when no format was requested,
	 * when the field was missing/blank, or when the response degraded to text —
	 * it is never synthesized from the body text.
	 */
	reasoningSummary?: string;
	/**
	 * Why a requested `responseFormat` could not be honoured (adapter has no
	 * native mechanism, the upstream rejected the parameter, or the model
	 * answered with something that is not the requested JSON shape).
	 *
	 * This is a *reported* degradation, not a silent one: callers are expected to
	 * switch to their text-parsing fallback rather than assume structure.
	 */
	responseFormatDegraded?: string;
}

// === The adapter interface ===

export interface ProviderAdapter {
	/** Synchronously prepare model-dependent routing before formatting or sending a request. */
	prepareForModel?(model: string): void;
	/** Production configured adapters carry a read-only check against live settings. */
	isConnectionCurrent?(): boolean;
	/** Native wire capability, intersected with effective model input metadata. */
	supportsNativeMediaInput?(
		media: Pick<NativeMediaInput, "type" | "mediaType" | "filename">,
		model: string,
	): boolean;
	/** Convert ToolDefinition[] to provider-specific tool format */
	formatTools(tools: import("./types").ResolvedToolDefinition[]): unknown[];

	/**
	 * True when this provider can leak XML tool calls (`<invoke>...</invoke>`) into the
	 * assistant text stream instead of using native tool-use fields (some gateways). The
	 * agent loop uses this to always collect a bounded raw dump so leaked-tool diagnostics
	 * have downloadable SSE data, and to run the post-turn stateless recovery safety net.
	 */
	mayLeakXmlToolCalls?: boolean;

	/** Convert DB messages to provider history + trailing tool results */
	buildHistory(dbMessages: DbMessage[], model: string, narratorId?: string): Promise<BuiltHistory>;

	/**
	 * The wire protocol this adapter speaks for `model`, used to pick a prefix-preserving
	 * tool loading strategy (see `tool-loading.ts`). Absent means tools are always
	 * re-declared in full.
	 */
	toolLoadingTarget?(model: string): import("./tool-loading").ToolLoadingTarget | undefined;

	/**
	 * Stable identity ("provider:channel") of the upstream this provider is
	 * currently routed to, used to gate thinking-signature replay across
	 * servers. Returns `undefined` for providers that never mint Anthropic-style
	 * signatures (openai/codex) — such blocks carry no signature so there
	 * is nothing to gate. For NUG this reflects the active channel (e.g.
	 * `nug:antigravity` vs `nug:channel-name`), which is only known after
	 * `prepareForModel`/`buildHistory` has resolved the model.
	 */
	getActiveReasoningSource?(): string | undefined;

	/** Inject system prompt into the history array (mutates in place) */
	injectSystemPrompt(
		history: unknown[],
		systemPrompt: string,
		model: string,
		locale?: string,
	): void;

	/** Stream a chat completion, yielding parsed events */
	chat(params: ChatParams): AsyncGenerator<ParsedStreamEvent>;

	/** Simple text generation — no tools, no loop. Returns generated text. */
	generate(text: string, model: string): Promise<string>;

	/**
	 * Send one image generation request without replay/failover. Returns an unconsumed
	 * response, including non-2xx; the caller owns streaming, limits, and error parsing.
	 */
	generateImage?(params: ImageGenerationRequest): Promise<ImageGenerationResponse>;

	/**
	 * Like generate() but also returns contextUsagePercentage if available.
	 * `systemInstruction` is optional and lets providers with a native system/developer
	 * channel place instructions outside the user text.
	 */
	generateWithMeta(
		text: string,
		model: string,
		systemInstruction?: string,
		options?: GenerateOptions,
	): Promise<GenerateMetaResult>;

	/**
	 * Generate text using a history-based conversation (system instruction + user content).
	 * Used for title generation where we need to separate instruction from content.
	 */
	generateWithHistory(
		systemInstruction: string,
		content: string,
		model: string,
		locale?: string,
		options?: GenerateOptions,
	): Promise<string>;

	/** Like generateWithHistory() but also returns usage and other request metadata if available. */
	generateWithHistoryWithMeta?(
		systemInstruction: string,
		content: string,
		model: string,
		locale?: string,
		options?: GenerateOptions,
	): Promise<GenerateMetaResult>;
}

// === Provider resolution ===

export function createGeminiProvider(
	config: import("../settings").GeminiProviderConfig,
): ProviderAdapter {
	return config.geminiTransport === "interactions"
		? new GeminiInteractionsProvider(config)
		: new GeminiProvider(config);
}

const builtinProviderSources = new ProviderSourceRegistry();
const externalProviderSources = new ProviderSourceRegistry();

function hasTokenDancePrefixConflict(): boolean {
	return [
		...(settings.customApiProviders ?? []),
		...(settings.openaiProviders ?? []),
		...(settings.anthropicProviders ?? []),
		...(settings.geminiProviders ?? []),
		...(settings.nugProviders ?? []),
	].some((entry) => entry.prefix === "tokendance");
}

builtinProviderSources.register("tokendance", {
	resolve: (provider) => {
		if (provider !== "tokendance" || settings.tokendance?.disabled) return null;
		const runtime = getTokenDanceRuntimeConfig();
		const stored = getProviderKeyStore().list(TOKENDANCE_KEY_OWNER);
		if (!runtime && stored.length === 0) return null;
		if (hasTokenDancePrefixConflict()) {
			throw new Error(
				"TokenDance prefix conflicts with an existing API provider. Rename the existing provider prefix before using TokenDance.",
			);
		}
		if (getServiceTemplate("tokendance").multiCredential && stored.length > 0) {
			const keys = usableProviderKeys(TOKENDANCE_KEY_OWNER);
			const first = keys[0];
			if (!first) throw new Error("This provider has no usable API key");
			const build = (key: (typeof keys)[number]) =>
				new TokenDanceProvider(
					key.apiKey,
					withProviderKey(
						{
							...runtime,
							...settings.tokendance,
							apiKey: key.apiKey,
							generation: runtime?.generation ?? 0,
							disabled: false,
						},
						key,
					),
				);
			return stored.length === 1 && !first.network
				? reportCredentialId(build(first), "tokendance")
				: new PooledProvider(TOKENDANCE_KEY_OWNER, build);
		}
		return reportCredentialId(new TokenDanceProvider(), "tokendance");
	},
	listReadiness: () => {
		const config = getTokenDanceRuntimeConfig();
		return [
			{
				id: "builtin:tokendance",
				prefix: "tokendance",
				name: "TokenDance",
				ready: !!config && !config.disabled,
			},
		];
	},
});

builtinProviderSources.register("codex", {
	resolve: (provider) =>
		isCodexPrefix(settings, provider)
			? new CodexProvider({
					prefix: provider,
					useWebSocket: settings.codex?.useWebSocket ?? true,
					useWebSearch: settings.codex?.useWebSearch ?? true,
					useImageGeneration: settings.codex?.useImageGeneration ?? true,
				})
			: null,
	listReadiness: () =>
		[{ prefix: "codex", name: "Codex" }, ...extraCodexGroups(settings)].map(({ prefix, name }) => ({
			id: `builtin:${prefix}`,
			prefix,
			name,
			ready: getCodexManager().hasAvailableCredentials(codexAccountScope(settings, prefix)),
		})),
});

builtinProviderSources.register("CommandCode", {
	resolve: (provider, model) => {
		if (provider !== "CommandCode") return null;
		if (settings.commandCode?.disabled) return null;
		const stored = getProviderKeyStore().list(COMMAND_CODE_KEY_OWNER);
		if (getServiceTemplate("command-code").multiCredential && stored.length > 0) {
			const keys = usableProviderKeys(COMMAND_CODE_KEY_OWNER);
			const first = keys[0];
			if (!first) throw new Error("This provider has no usable API key");
			const build = (key: (typeof keys)[number]) => {
				const config = withProviderKey({ ...settings.commandCode, apiKey: key.apiKey }, key);
				const adapter = buildCommandCodeProvider(model, config, key.apiKey);
				if (!adapter) throw new Error("This provider has no usable API key");
				return adapter;
			};
			return stored.length === 1 && !first.network
				? reportCredentialId(build(first), "CommandCode")
				: new PooledProvider(COMMAND_CODE_KEY_OWNER, build);
		}
		// CLI auth is a fallback only when no managed credentials exist, not when disabled.
		const adapter = buildCommandCodeProvider(model, settings.commandCode);
		return adapter ? reportCredentialId(adapter, "CommandCode") : null;
	},
	listReadiness: () => [
		{
			id: "builtin:CommandCode",
			prefix: "CommandCode",
			name: "Command Code",
			ready:
				!settings.commandCode?.disabled &&
				!!resolveCommandCodeToken(settings.commandCode?.apiKey).credential,
		},
	],
});

builtinProviderSources.register(ANTIGRAVITY_PROVIDER, {
	// The adapter looks `agy` up itself and reports a missing installation on the first request.
	resolve: (provider) =>
		provider === ANTIGRAVITY_PROVIDER && isAgyEnabled(settings.antigravity)
			? new AntigravityProvider()
			: null,
	listReadiness: () =>
		!isAgyEnabled(settings.antigravity) && agyPrefixOwner(settings)
			? []
			: [
					{
						id: `builtin:${ANTIGRAVITY_PROVIDER}`,
						prefix: ANTIGRAVITY_PROVIDER,
						name: "Antigravity",
						ready: cachedAgyModels(settings.antigravity).length > 0,
					},
				],
});

/** API families expose the same instances used to construct their adapters. */
function registerCredentialProviderSource<
	T extends {
		id: string;
		prefix: string;
		name: string;
		apiKey: string;
		disabled?: boolean;
	},
>(
	kind: string,
	listConfigs: () => T[],
	getConfig: (prefix: string) => T | undefined,
	create: (config: T) => ProviderAdapter,
	isComplete: (config: T) => boolean = (config) => !!config.apiKey.trim(),
	isEligible?: (config: T, model: string) => boolean,
): void {
	const adapterFor = (prefix: string, model: string, config: T): ProviderAdapter => {
		// 逐模型协议覆盖：协议和这条连接本来的适配器不同时，换一族适配器，但留下代理和指纹。
		const protocol = resolveModelProtocol(prefix, model);
		const connection = config as ProtocolConnectionFields;
		if (protocol && !protocolMatchesConnection(kind, connection, protocol)) {
			try {
				const shared = connectionForProtocolSwitch(connection, model);
				if (protocol === "anthropic-messages") return new AnthropicProvider(shared);
				if (protocol === "gemini-compatible") return createGeminiProvider(shared);
				return new OpenAIProvider({
					...shared,
					apiMode: protocol === "openai-responses" ? "responses" : "completions",
				});
			} catch (error) {
				logger.warn("Model protocol override fell back to the provider default", {
					prefix,
					protocol,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		return create(config);
	};
	builtinProviderSources.register(kind, {
		resolve: (prefix, model) => {
			const config = getConfig(prefix);
			if (!config) return null;
			// Storage owners retain their S1 compatibility names until S5; whether a group
			// supports a pool is a template capability, not a provider-kind exception.
			const owner = kind === "nug" ? nugKeyOwner(config.id) : config.id;
			const template = getServiceTemplate(
				getSourceGroup(config.id)?.templateId ?? "openai-compatible",
			);
			const stored = template.multiCredential ? getProviderKeyStore().list(owner) : [];
			const keys = template.multiCredential ? usableProviderKeys(owner) : [];
			if (stored.length > 0 && keys.length === 0) {
				throw new Error("This provider has no usable API key");
			}
			// Custom APIs retain their historical single-usable-first-key fast path.
			// Newly pooled namespaced owners use real ids whenever multiple keys exist.
			const plain =
				stored.length === 0 ||
				(keys.length === 1 &&
					keys[0]?.apiKey === config.apiKey &&
					!keys[0]?.network &&
					(owner === config.id || stored.length === 1));
			const selectedConfig = keys[0] ? withProviderKey(config, keys[0]) : config;
			const configVersion = JSON.stringify(config);
			const proxyVersion = JSON.stringify(settings.proxy);
			const protocolVersion = resolveModelProtocol(prefix, model);
			// A single-credential connection is billed to the connection itself.
			const adapter: ProviderAdapter = plain
				? reportCredentialId(adapterFor(prefix, model, selectedConfig), config.id)
				: new PooledProvider(
						owner,
						(key) => adapterFor(prefix, model, withProviderKey(config, key)),
						isEligible
							? (key, value) => isEligible(withProviderKey(config, key), value)
							: undefined,
					);
			// A stale connection must not replay history or publish quota for its replacement.
			adapter.isConnectionCurrent = () => {
				const live = getConfig(prefix);
				if (
					!live ||
					JSON.stringify(live) !== configVersion ||
					JSON.stringify(settings.proxy) !== proxyVersion ||
					resolveModelProtocol(prefix, model) !== protocolVersion
				)
					return false;
				if (!plain) return true;
				const stored = getProviderKeyStore().list(owner);
				return stored.length === 0
					? keys.length === 0
					: stored.some((key) => !key.disabled && key.apiKey === live.apiKey && !key.network);
			};
			return adapter;
		},
		listReadiness: () =>
			listConfigs().map((config) => ({
				id: `api:${config.id}`,
				prefix: config.prefix,
				name: config.name,
				ready: !config.disabled && isComplete(config),
			})),
	});
}

registerCredentialProviderSource(
	"anthropic",
	() => settings.anthropicProviders ?? [],
	getAnthropicProviderConfig,
	(config) => new AnthropicProvider(config),
);
registerCredentialProviderSource(
	"nug",
	() => settings.nugProviders ?? [],
	getNugProviderConfig,
	(config) =>
		new NugProvider(
			config,
			settings.nugProviders?.find((entry) => entry.id === config.id) ?? config,
		),
	(config) => !!config.apiKey.trim() && !!config.baseUrl.trim(),
	isNugRelayEligible,
);
registerCredentialProviderSource(
	"openai",
	() => settings.openaiProviders ?? [],
	getOpenaiProviderConfig,
	(config) => new OpenAIProvider(config),
);
registerCredentialProviderSource(
	"gemini",
	() => settings.geminiProviders ?? [],
	getGeminiProviderConfig,
	createGeminiProvider,
);

/** Synchronous routing and asynchronous local readiness share the registered sources. */
export async function listProviderReadiness(): Promise<ProviderReadiness[]> {
	const disabled = new Set(settings.agent.disabledProviders ?? []);
	disabled.add("tutorial");
	if (getTokenDanceRuntimeConfig() && hasTokenDancePrefixConflict()) disabled.add("tokendance");
	const builtin = await builtinProviderSources.listReadiness(disabled);
	const external = await externalProviderSources.listReadiness(disabled);
	const reserved = new Set([
		"codex",
		"tokendance",
		"tutorial",
		ANTIGRAVITY_PROVIDER,
		...builtin.map((entry) => entry.prefix),
	]);
	return [...builtin, ...external.filter((entry) => !reserved.has(entry.prefix))];
}

function createProviderByName(
	provider: string,
	model = `${provider}:default`,
): ProviderAdapter | null {
	// The retired prefix must never route to a billable upstream or plugin.
	if (provider === "tutorial") throw catalogError("TUTORIAL_REMOVED");
	return builtinProviderSources.resolve(provider, model);
}

function isDefaultSentinel(model: string | undefined): boolean {
	if (!model) return false;
	const trimmed = model.trim();
	if (trimmed === FOLLOW_DEFAULT_MODEL) return true;
	const parsed = parseModelId(trimmed);
	return !!parsed.provider && parsed.model === FOLLOW_DEFAULT_MODEL;
}

function prefixProviderModel(provider: string, model: string | undefined): string | null {
	const trimmed = model?.trim();
	if (!trimmed || isDefaultSentinel(trimmed)) return null;
	return trimmed.includes(":") ? trimmed : `${provider}:${trimmed}`;
}

function defaultModelForProvider(provider: string): string | null {
	if (provider === "tokendance" && getTokenDanceRuntimeConfig()) {
		const model = getTokenDanceCatalogModels()[0];
		return model ? `tokendance:${model.id}` : null;
	}
	if (isCodexPrefix(settings, provider)) {
		const custom = settings.agent.customModels ?? [];
		const codexCustom = custom.find((m) => m.provider === provider)?.value;
		const normalized = prefixProviderModel(provider, codexCustom);
		return normalized ?? `${provider}:gpt-5.5`;
	}
	if (provider === ANTIGRAVITY_PROVIDER && isAgyEnabled(settings.antigravity)) {
		const configured = prefixProviderModel(
			ANTIGRAVITY_PROVIDER,
			settings.antigravity?.defaultModel,
		);
		if (configured) return configured;
		const first = cachedAgyModels(settings.antigravity)[0]?.id;
		return first ? `${ANTIGRAVITY_PROVIDER}:${first}` : null;
	}

	const openaiDefault = prefixProviderModel(
		provider,
		getOpenaiProviderConfig(provider)?.defaultModel,
	);
	if (openaiDefault) return openaiDefault;

	const anthropicDefault = prefixProviderModel(
		provider,
		getAnthropicProviderConfig(provider)?.defaultModel,
	);
	if (anthropicDefault) return anthropicDefault;

	const nugDefault = prefixProviderModel(provider, getNugProviderConfig(provider)?.defaultModel);
	if (nugDefault) return nugDefault;

	const geminiDefault = prefixProviderModel(
		provider,
		getGeminiProviderConfig(provider)?.defaultModel,
	);
	if (geminiDefault) return geminiDefault;

	const custom = settings.agent.customModels ?? [];
	const providerCustom = custom.find((m) => m.provider === provider)?.value;
	if (providerCustom) {
		return prefixProviderModel(provider, providerCustom);
	}

	return null;
}

export interface ProviderResolution {
	requestedProvider: string;
	requestedModel: string;
	provider: string;
	adapter: ProviderAdapter;
	model: string;
}

export type ExternalProviderResolver = ProviderSource;

/** External routing cannot be registered without its readiness projection. */
export function registerExternalProviderResolver(source: ProviderSource): () => void {
	return externalProviderSources.register("external", source);
}

function buildResolution(
	requestedProvider: string,
	requestedModel: string,
	provider: string,
	adapter: ProviderAdapter,
): ProviderResolution {
	const bareRequestedModel = parseModelId(requestedModel).model;
	const model =
		provider === requestedProvider
			? requestedModel
			: (defaultModelForProvider(provider) ?? `${provider}:${bareRequestedModel || "default"}`);
	adapter.prepareForModel?.(model);
	return {
		requestedProvider,
		requestedModel,
		provider,
		adapter,
		model,
	};
}

export function resolveProviderAndModel(
	model?: string,
	stickyProvider?: string,
): ProviderResolution {
	const requestedModel = resolveEffectiveModel(model, stickyProvider);
	const requestedProvider = resolveProvider(requestedModel);

	const explicit = createProviderByName(requestedProvider, requestedModel);
	if (explicit) {
		return buildResolution(requestedProvider, requestedModel, requestedProvider, explicit);
	}

	// Executable-plugin providers are resolved only after every builtin and
	// compatible-API provider has declined, so a plugin can never shadow a
	// builtin prefix (anthropic/openai/nug/gemini/codex).
	const external = externalProviderSources.resolve(requestedProvider, requestedModel);
	if (external) {
		return buildResolution(requestedProvider, requestedModel, requestedProvider, external);
	}

	throw new Error(
		`Provider "${requestedProvider}" is not configured. ` +
			`Please check your provider settings or choose a different model.`,
	);
}

export function getProvider(provider: string): ProviderAdapter {
	const explicit = createProviderByName(provider);
	if (explicit) return explicit;
	const fallback = resolveProviderAndModel(`${provider}:default`);
	return fallback.adapter;
}
