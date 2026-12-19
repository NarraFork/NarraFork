import { createHash } from "node:crypto";
import { normalizeApiRequestDiagnostics } from "@shared/agent-protocol/error-diagnostics";
import { parseModelId } from "@shared/model-id";
import {
	parseTokenDanceRecoveryAction,
	selectTokenDanceProtocol,
	TOKENDANCE_APP_URL,
	TOKENDANCE_ORIGIN,
	type TokenDanceCatalogModel,
} from "@shared/tokendance";
import type { OpenAIProviderConfig } from "../settings";
import { resolveModelProtocol } from "../settings/provider";
import { readWithTimeout } from "../stream-timeout";
import {
	assertTokenDanceConnection,
	getTokenDanceCatalogModels,
	getTokenDanceRuntimeConfig,
	registerTokenDanceRequest,
	setTokenDanceRecoveryAction,
	type TokenDanceRuntimeConfig,
} from "../tokendance-runtime";
import { AnthropicProvider } from "./anthropic-provider";
import { credentialRequestStart } from "./credential-report";
import { GeminiProvider } from "./gemini-provider";
import { OpenAIProvider } from "./openai-provider";
import type { ChatParams, GenerateMetaResult, GenerateOptions, ProviderAdapter } from "./provider";
import type { ProviderTransport } from "./provider-transport";
import { maskSecretValues } from "./request-dump";
import { ApiError } from "./types";

/** Redacts before delegates, request dumps, SSE parsing and logging see any upstream bytes. */
export function tokenDanceTransport(apiKey: string, generation: number): ProviderTransport {
	const patterns = [
		apiKey,
		JSON.stringify(apiKey).slice(1, -1),
		encodeURIComponent(apiKey),
		Buffer.from(apiKey).toString("base64"),
		Buffer.from(apiKey).toString("base64url"),
	];
	const hold = Math.max(...patterns.map((s) => s.length), 1);
	const mask = (text: string) => maskSecretValues(text, [apiKey]);
	return {
		redactText: mask,
		transportHeaders(headers) {
			headers.set("X-App-URL", TOKENDANCE_APP_URL);
			// Per-key custom headers cannot silently dispatch as another credential.
			if (headers.has("Authorization")) headers.set("Authorization", `Bearer ${apiKey}`);
			if (headers.has("x-api-key")) headers.set("x-api-key", apiKey);
			if (headers.has("x-goog-api-key")) headers.set("x-goog-api-key", apiKey);
		},
		async fetch(input, init, next) {
			assertTokenDanceConnection(generation, apiKey);
			const controller = new AbortController();
			const unregister = registerTokenDanceRequest(controller, generation, apiKey);
			const signal = init?.signal;
			const abort = () => controller.abort(signal?.reason);
			if (signal?.aborted) abort();
			else signal?.addEventListener("abort", abort, { once: true });
			let released = false;
			const release = () => {
				if (released) return;
				released = true;
				signal?.removeEventListener("abort", abort);
				unregister();
			};
			try {
				const response = await next(input, {
					...init,
					signal: controller.signal,
					redirect: "error",
				});
				const headers = new Headers(response.headers);
				for (const [name, value] of headers) headers.set(name, mask(value));
				if (!response.ok) {
					const action = parseTokenDanceRecoveryAction(
						response.headers.get("TokenDance-Recovery-Action"),
					);
					if (action) {
						const accepted = setTokenDanceRecoveryAction(action, generation, apiKey);
						void response.body?.cancel().catch(() => {});
						const message = accepted
							? `TokenDance requires user action: ${action}`
							: `TokenDance API error ${response.status}`;
						throw new ApiError(
							response.status,
							message,
							normalizeApiRequestDiagnostics({
								provider: "tokendance",
								phase: "http",
								statusCode: response.status,
								message,
								...(accepted
									? { tokendanceRecoveryAction: action, retryable: false, resumable: false }
									: {}),
							}),
						);
					}
					let body = "";
					let truncated = false;
					if (response.body) {
						const reader = response.body.getReader();
						const decoder = new TextDecoder();
						let bytes = 0;
						const deadline = performance.now() + 30_000;
						try {
							while (bytes < 8192) {
								const remainingMs = deadline - performance.now();
								if (remainingMs <= 0)
									throw new Error("TokenDance error body read deadline exceeded");
								const chunk = await readWithTimeout(reader, Math.min(10_000, remainingMs));
								if (chunk.done) break;
								const remaining = 8192 - bytes;
								body += decoder.decode(chunk.value.slice(0, remaining), { stream: true });
								bytes += chunk.value.length;
								truncated = bytes >= 8192;
							}
						} catch (error) {
							body += ` [error body unavailable: ${mask(String(error))}]`;
						} finally {
							void reader
								.cancel()
								.finally(() => reader.releaseLock())
								.catch(() => {});
						}
					}
					body = mask(body);
					// Discard the bounded tail after masking complete keys, so a key split by the hard ceiling cannot escape.
					if (truncated) body = body.slice(0, Math.max(0, body.length - hold));
					const message = `TokenDance API error ${response.status}: ${body || response.statusText}`;
					throw new ApiError(
						response.status,
						mask(message),
						normalizeApiRequestDiagnostics({
							provider: "tokendance",
							phase: "http",
							statusCode: response.status,
							message: mask(message),
							responseSnippet: body,
						}),
					);
				}
				if (!response.body) {
					release();
					return new Response(null, {
						status: response.status,
						statusText: mask(response.statusText),
						headers,
					});
				}
				const reader = response.body.getReader();
				const decoder = new TextDecoder();
				const encoder = new TextEncoder();
				let pending = "";
				const stream = new ReadableStream<Uint8Array>({
					async pull(sink) {
						try {
							while (true) {
								const chunk = await readWithTimeout(reader, 60_000);
								if (chunk.done) {
									pending += decoder.decode();
									if (pending) sink.enqueue(encoder.encode(mask(pending)));
									sink.close();
									reader.releaseLock();
									release();
									return;
								}
								pending += decoder.decode(chunk.value, { stream: true });
								let cut = Math.max(0, pending.length - hold);
								for (const pattern of patterns) {
									const start = pending.lastIndexOf(pattern, cut);
									if (start >= 0 && start < cut && start + pattern.length > cut) cut = start;
								}
								if (cut > 0 && /[\uD800-\uDBFF]/.test(pending[cut - 1])) cut--;
								if (!cut) continue;
								sink.enqueue(encoder.encode(mask(pending.slice(0, cut))));
								pending = pending.slice(cut);
								return;
							}
						} catch (error) {
							sink.error(new Error(mask(String(error))));
							release();
							void reader
								.cancel()
								.finally(() => reader.releaseLock())
								.catch(() => {});
						}
					},
					async cancel(reason) {
						controller.abort(reason);
						release();
						await reader
							.cancel(reason)
							.finally(() => reader.releaseLock())
							.catch(() => {});
					},
				});
				return new Response(stream, {
					status: response.status,
					statusText: mask(response.statusText),
					headers,
				});
			} catch (error) {
				release();
				if (error instanceof ApiError) throw error;
				throw new Error(mask(error instanceof Error ? error.message : String(error)));
			}
		},
	};
}

type TokenDanceProviderConfig = TokenDanceRuntimeConfig & {
	models?: TokenDanceCatalogModel[];
} & Partial<
		Pick<OpenAIProviderConfig, "proxy" | "userAgentMode" | "customUserAgent" | "extraHeaders">
	>;

/** One fixed credential in the platform namespace; never infer protocol from the model name. */
export class TokenDanceProvider implements ProviderAdapter {
	private delegate?: ProviderAdapter;
	private model?: string;
	private protocol?: string;
	private config?: TokenDanceProviderConfig;
	private readonly sessionScope: string;

	constructor(apiKey?: string, config?: TokenDanceProviderConfig) {
		const initial = config ?? getTokenDanceRuntimeConfig();
		this.config = initial
			? { ...initial, ...(apiKey !== undefined ? { apiKey } : {}) }
			: apiKey
				? { apiKey, generation: 0, disabled: false }
				: undefined;
		this.sessionScope = createHash("sha256")
			.update(JSON.stringify([this.config?.apiKey, this.config?.generation]))
			.digest("hex");
	}

	private resolveRoute(model: string, replay: boolean) {
		if (!this.config || this.config.disabled)
			throw new Error("TokenDance connection is not configured or is disabled.");
		assertTokenDanceConnection(this.config.generation, this.config.apiKey);
		const parsed = parseModelId(model);
		if (parsed.provider && parsed.provider !== "tokendance")
			throw new Error("Invalid TokenDance model namespace.");
		// Ordinary requests can carry an explicit catalog (e.g. after a credential import).
		// Only replay must revalidate the captured route against the current runtime catalog.
		const models = replay
			? getTokenDanceCatalogModels(this.config.models)
			: (this.config.models ?? getTokenDanceCatalogModels());
		const catalog = models.find((entry) => entry.id === parsed.model);
		// 设置页为这个模型显式选的协议优先于目录推荐。模型仍必须在目录里，否则没有上下文长度。
		const override = resolveModelProtocol("tokendance", model);
		const recommended = catalog && selectTokenDanceProtocol(catalog.supported_protocols);
		const protocol = override ?? recommended;
		if (!catalog || !protocol)
			throw new Error(
				"TokenDance model is missing or has no supported protocol. Refresh the model catalog.",
			);
		return { parsed, catalog, protocol, connection: this.config };
	}

	prepareForModel(model: string): void {
		this.delegateForModel(model, false);
	}

	private delegateForModel(
		model: string,
		isolated: boolean,
	): { delegate: ProviderAdapter; protocol: string } {
		const { parsed, catalog, protocol, connection } = this.resolveRoute(model, isolated);
		// Only the presentation preference is live; secret/network/generation remain captured.
		const { toolResultImages } = getTokenDanceRuntimeConfig() ?? connection;
		if (!isolated && this.delegate && this.model === parsed.model) {
			if (this.protocol !== protocol)
				throw new Error(
					"TokenDance model protocol changed. Rebuild the conversation before retrying.",
				);
			if (toolResultImages === connection.toolResultImages)
				return { delegate: this.delegate, protocol };
		}
		const config = {
			...connection,
			toolResultImages,
			id: "tokendance",
			name: "TokenDance",
			prefix: "tokendance",
			defaultModel: parsed.model,
			defaultContextWindow: catalog.context_length,
			baseUrl: `${TOKENDANCE_ORIGIN}/gateway/v1`,
		};
		const transport = tokenDanceTransport(connection.apiKey, connection.generation);
		let delegate: AnthropicProvider | GeminiProvider | OpenAIProvider;
		if (protocol === "anthropic-messages") {
			delegate = new AnthropicProvider({ ...config, officialApi: false }, transport);
		} else if (protocol === "gemini-compatible") {
			delegate = new GeminiProvider(
				{ ...config, baseUrl: `${TOKENDANCE_ORIGIN}/gateway/v1beta` },
				transport,
			);
		} else {
			delegate = new OpenAIProvider(
				{ ...config, apiMode: protocol === "openai-responses" ? "responses" : "completions" },
				undefined,
				transport,
			);
		}
		delegate.setReasoningSourceOverride(`tokendance:${protocol}`);
		if (!isolated) {
			connection.toolResultImages = toolResultImages;
			this.delegate = delegate;
			this.model = parsed.model;
			this.protocol = protocol;
		}
		return { delegate, protocol };
	}
	private active(model?: string): ProviderAdapter {
		if (model) this.prepareForModel(model);
		if (!this.delegate)
			throw new Error("TokenDance protocol must be prepared before formatting history or tools.");
		return this.delegate;
	}
	getActiveReasoningSource() {
		return this.active().getActiveReasoningSource?.();
	}
	formatTools(...args: Parameters<ProviderAdapter["formatTools"]>) {
		return this.active().formatTools(...args);
	}
	toolLoadingTarget(model: string) {
		return this.active(model).toolLoadingTarget?.(model);
	}
	buildHistory(...args: Parameters<ProviderAdapter["buildHistory"]>) {
		return this.active(args[1]).buildHistory(...args);
	}
	injectSystemPrompt(...args: Parameters<ProviderAdapter["injectSystemPrompt"]>) {
		this.active(args[2]).injectSystemPrompt(...args);
	}
	async *chat(params: ChatParams) {
		// Upstream prompt/session caches must not join two users of the same conversation.
		const scope = (value: string | undefined) =>
			value ? `${value}:tokendance:${this.sessionScope}` : value;
		const { model, replay } = params;
		if (replay?.validateCredential?.() === false) throw new Error("The parent route changed");
		const { delegate, protocol } = this.delegateForModel(model, !!replay);
		delegate.prepareForModel?.(model);
		yield* delegate.chat({
			...params,
			onRequestStart: credentialRequestStart(
				params.onRequestStart,
				() => this.resolveRoute(model, true).protocol === protocol,
			),
			conversationId: `${params.conversationId}:tokendance:${this.sessionScope}`,
			transportSessionKey: scope(params.transportSessionKey),
			stickySessionKey: scope(params.stickySessionKey),
			stickySessionSeed: scope(params.stickySessionSeed),
			// A borrowed cache key (an aside's) is the host's conversation id, so it gets the
			// same scope the host's own id gets above, or the two never share a cache.
			promptCacheKey: scope(params.promptCacheKey),
		});
	}
	async generate(text: string, model: string) {
		return (await this.generateWithMeta(text, model)).text;
	}
	async generateWithMeta(
		text: string,
		model: string,
		system?: string,
		options?: GenerateOptions,
	): Promise<GenerateMetaResult> {
		const delegate = this.active(model);
		delegate.prepareForModel?.(model);
		return delegate.generateWithMeta(text, model, system, options);
	}
	async generateWithHistory(
		system: string,
		content: string,
		model: string,
		locale?: string,
		options?: GenerateOptions,
	) {
		return (await this.generateWithHistoryWithMeta(system, content, model, locale, options)).text;
	}
	async generateWithHistoryWithMeta(
		system: string,
		content: string,
		model: string,
		locale?: string,
		options?: GenerateOptions,
	): Promise<GenerateMetaResult> {
		const delegate = this.active(model);
		delegate.prepareForModel?.(model);
		return delegate.generateWithHistoryWithMeta
			? delegate.generateWithHistoryWithMeta(system, content, model, locale, options)
			: { text: await delegate.generateWithHistory(system, content, model, locale, options) };
	}
}
