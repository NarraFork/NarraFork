import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";

// Providers import usage tracking, but this suite must never open a runtime database.
mock.module("@server/db", () => ({ db: {}, sqlite: {}, activeDatabaseBackend: "sqlite" }));
mock.module("../../../db", () => ({ db: {}, sqlite: {}, activeDatabaseBackend: "sqlite" }));

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	diagnosticsFromError,
	normalizeApiRequestDiagnostics,
} from "@shared/agent-protocol/error-diagnostics";
import {
	selectTokenDanceProtocol,
	TOKENDANCE_APP_URL,
	type TokenDanceCatalogModel,
} from "@shared/tokendance";
import { z } from "zod/v4";
import { ValidationError } from "../../errors";
import { registerTokenDanceRuntime } from "../../tokendance-runtime";
import type { ChatParams } from "../provider";
import type { TokenDanceProvider as ProviderType } from "../tokendance-provider";

let TokenDanceProvider: typeof ProviderType;
let setFetch: typeof import("../../net/outbound-fetch").setOutboundFetchOverrideForTest;
let retry: typeof import("../error-handling").isRetryableError;
let resumable: typeof import("../error-handling").isResumableError;
let settingsProvider: typeof import("../../settings/provider");
let settings: typeof import("../../settings").settings;
let transport: typeof import("../tokendance-provider").tokenDanceTransport;
let runTransport: typeof import("../provider-transport").runProviderTransport;
let resolve: typeof import("../provider").resolveProviderAndModel;
let LoopTranscript: typeof import("../loop-transcript").LoopTranscript;
let home = "";
let oldHome: string | undefined;
const apiKey = "test-key-that-must-never-escape-12345";
let config:
	| {
			apiKey: string;
			generation: number;
			disabled: boolean;
			toolResultImages?: "off" | "inline" | "separate";
	  }
	| undefined;
let models: TokenDanceCatalogModel[] = [];
let dispose: () => void;
const controllers = new Set<AbortController>();
beforeAll(async () => {
	oldHome = process.env.NARRAFORK_HOME;
	home = mkdtempSync(join(tmpdir(), "narrafork-tokendance-runtime-"));
	process.env.NARRAFORK_HOME = home;
	const provider = await import("../tokendance-provider");
	TokenDanceProvider = provider.TokenDanceProvider;
	transport = provider.tokenDanceTransport;
	runTransport = (await import("../provider-transport")).runProviderTransport;
	setFetch = (await import("../../net/outbound-fetch")).setOutboundFetchOverrideForTest;
	const errors = await import("../error-handling");
	retry = errors.isRetryableError;
	resumable = errors.isResumableError;
	settingsProvider = await import("../../settings/provider");
	settings = (await import("../../settings")).settings;
	resolve = (await import("../provider")).resolveProviderAndModel;
	LoopTranscript = (await import("../loop-transcript")).LoopTranscript;
});
beforeEach(() => {
	config = { apiKey, generation: 1, disabled: false };
	models = [];
	const assert = (generation: number) => {
		if (!config || config.disabled || config.generation !== generation)
			throw new Error("TokenDance connection changed");
	};
	dispose = registerTokenDanceRuntime({
		getTokenDanceRuntimeConfig: () => config,
		getTokenDanceCatalogModels: () => models,
		setTokenDanceRecoveryAction: (_action, generation, selectedKey) =>
			!!config && config.generation === generation && selectedKey === config.apiKey,
		assertTokenDanceConnection: assert,
		registerTokenDanceRequest(controller, generation) {
			assert(generation);
			controllers.add(controller);
			return () => {
				controllers.delete(controller);
			};
		},
	});
});
afterEach(() => {
	setFetch(null);
	dispose();
	controllers.clear();
});
afterAll(() => {
	if (oldHome === undefined) delete process.env.NARRAFORK_HOME;
	else process.env.NARRAFORK_HOME = oldHome;
	rmSync(home, { recursive: true, force: true });
});
const protocols = [
	["openai:responses", "/gateway/v1/responses"],
	["anthropic:messages", "/gateway/v1/messages"],
	["openai:chat-completions", "/gateway/v1/chat/completions"],
	["gemini:generate-content", "/gateway/v1beta/models/opaque-model:streamGenerateContent?alt=sse"],
] as const;
function catalog(protocol: string) {
	models = [
		{
			id: "opaque-model",
			name: "Not a protocol hint",
			context_length: 123456,
			supported_protocols: [protocol],
		},
	];
}
function params(): ChatParams {
	return {
		model: "tokendance:opaque-model",
		conversationId: "test-conversation",
		content: "hello",
		cwd: home,
		history: [],
		tools: [],
		toolResults: [],
		signal: new AbortController().signal,
	};
}

describe("credential-isolated TokenDance providers", () => {
	for (const action of ["top_up_balance", "reauthorize_api_key", "api_key_quota"] as const) {
		for (const bridge of [true, false]) {
			test(`manual key ${action} cannot trigger portal recovery (bridge=${bridge})`, async () => {
				if (!bridge) dispose();
				let cancelled = false;
				try {
					await runTransport(
						transport("manual-other-user-key", 1),
						"https://example.test",
						{},
						async () =>
							new Response(
								new ReadableStream({
									cancel() {
										cancelled = true;
									},
								}),
								{ status: 402, headers: { "TokenDance-Recovery-Action": action } },
							),
					);
					throw new Error("expected failure");
				} catch (error) {
					const diagnostics = diagnosticsFromError(error);
					expect(error).toHaveProperty("status", 402);
					expect(diagnostics?.tokendanceRecoveryAction).toBeUndefined();
					expect(diagnostics?.retryable).not.toBe(false);
					expect(diagnostics?.resumable).not.toBe(false);
					expect(String(error)).not.toContain("requires user action");
					const { classifyKeyFault } = await import("../pooled-provider");
					expect(classifyKeyFault(error)).toMatchObject({ kind: "cooldown", reason: "quota" });
				}
				expect(cancelled).toBe(true);
				expect(controllers.size).toBe(0);
			});
		}
	}

	test("manual recovery headers still allow the pool to fail over to another credential", async () => {
		catalog("openai:chat-completions");
		const { getProviderKeyStore } = await import("../../provider-keys");
		const { PooledProvider } = await import("../pooled-provider");
		const store = getProviderKeyStore();
		const group = "tokendance-manual-recovery-failover";
		store.add(group, { apiKey: "manual-other-user-key" });
		store.add(group, { apiKey });
		const seen: string[] = [];
		setFetch(async (_input, init) => {
			const authorization = new Headers(init?.headers).get("Authorization") ?? "";
			seen.push(authorization);
			return authorization.includes("manual-other-user-key")
				? new Response("insufficient balance", {
						status: 402,
						headers: { "TokenDance-Recovery-Action": "top_up_balance" },
					})
				: new Response("data: [DONE]\n\n");
		});
		try {
			const provider = new PooledProvider(
				group,
				(key) =>
					new TokenDanceProvider(key.apiKey, {
						apiKey: key.apiKey,
						generation: 1,
						disabled: false,
					}),
			);
			for await (const _ of provider.chat(params())) {
			}
			expect(seen).toEqual(["Bearer manual-other-user-key", `Bearer ${apiKey}`]);
		} finally {
			store.removeProvider(group);
		}
	});

	test("explicit key and network do not follow a reordered runtime projection", async () => {
		catalog("openai:responses");
		const second = "second-user-secret-key";
		const provider = new TokenDanceProvider(second, {
			apiKey: second,
			generation: 1,
			disabled: false,
			extraHeaders: { "X-Credential-Network": "second", Authorization: "Bearer wrong-user" },
		});
		const requests: { authorization: string | null; body: string; network: string | null }[] = [];
		setFetch(async (_input, init) => {
			const headers = new Headers(init?.headers);
			requests.push({
				authorization: headers.get("Authorization"),
				network: headers.get("X-Credential-Network"),
				body: String(init?.body),
			});
			return new Response("data: [DONE]\n\n", {
				headers: { "content-type": "text/event-stream" },
			});
		});
		for await (const _ of provider.chat(params())) {
		}
		config = { apiKey: "new-first-key", generation: 1, disabled: false };
		for await (const _ of provider.chat(params())) {
		}
		const other = new TokenDanceProvider(apiKey, {
			apiKey,
			generation: 1,
			disabled: false,
		});
		for await (const _ of other.chat(params())) {
		}
		expect(requests[0].authorization).toBe(`Bearer ${second}`);
		expect(requests[1]).toEqual(requests[0]);
		expect(requests[0].network).toBe("second");
		expect(JSON.parse(requests[0].body).prompt_cache_key).not.toBe(
			JSON.parse(requests[2].body).prompt_cache_key,
		);
	});

	for (const protocol of ["openai:responses", "openai:chat-completions"] as const) {
		test(`an aside's borrowed cache key is scoped like its host's own id (${protocol})`, async () => {
			catalog(protocol);
			const provider = new TokenDanceProvider(apiKey, { apiKey, generation: 1, disabled: false });
			const keys: string[] = [];
			setFetch(async (_input, init) => {
				keys.push(JSON.parse(String(init?.body)).prompt_cache_key);
				return new Response("data: [DONE]\n\n", {
					headers: { "content-type": "text/event-stream" },
				});
			});
			for await (const _ of provider.chat({ ...params(), conversationId: "host-conversation" })) {
			}
			for await (const _ of provider.chat({
				...params(),
				conversationId: "aside-conversation",
				promptCacheKey: "host-conversation",
			})) {
			}
			expect(keys[0]).toStartWith("host-conversation:tokendance:");
			expect(keys[1]).toBe(keys[0]);
		});
	}

	test("stored credentials validate the live catalog, including an empty refresh", async () => {
		catalog("openai:chat-completions");
		const provider = new TokenDanceProvider(apiKey, {
			apiKey,
			generation: 1,
			disabled: false,
			models,
		});
		let calls = 0;
		setFetch(async () => {
			calls++;
			return new Response("data: [DONE]\n\n");
		});
		let validateCredential: (() => boolean) | undefined;
		for await (const _ of provider.chat({
			...params(),
			onRequestStart: (info) => {
				validateCredential = info?.validateCredential;
			},
		})) {
		}
		expect(validateCredential?.()).toBe(true);
		const replay = { ...params(), textOnly: true, replay: { validateCredential } };
		catalog("openai:responses");
		expect(validateCredential?.()).toBe(false);
		await expect(provider.chat(replay).next()).rejects.toThrow("parent route changed");
		models = [];
		expect(validateCredential?.()).toBe(false);
		await expect(provider.chat(replay).next()).rejects.toThrow("parent route changed");
		expect(calls).toBe(1);
	});

	test("Chat Completions replay distinguishes a truncated stream from a real finish", async () => {
		catalog("openai:chat-completions");
		const provider = new TokenDanceProvider();
		const text = 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n';
		const chat = async (end: string) => {
			setFetch(
				async () => new Response(text + end, { headers: { "content-type": "text/event-stream" } }),
			);
			return Array.fromAsync(provider.chat({ ...params(), textOnly: true, replay: {} }));
		};
		expect(
			(await chat('data: {"choices":[],"usage":{"prompt_tokens":8}}\n\n')).at(-1)?.silentDisconnect,
		).toBe(true);
		expect(
			(await chat('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}')).at(-1)?.stopReason,
		).toBe("stop");
		expect((await chat("data: [DONE]\n\n")).at(-1)?.stopReason).toBe("stop");
	});
	test("a replay keeps the original scoped cache and rechecks the captured protocol and generation", async () => {
		catalog("openai:chat-completions");
		const provider = new TokenDanceProvider();
		const bodies: string[] = [];
		setFetch(async (_input, init) => {
			bodies.push(String(init?.body));
			return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
		});
		let validateCredential: (() => boolean) | undefined;
		for await (const _ of provider.chat({
			...params(),
			onRequestStart: (info) => {
				validateCredential = info?.validateCredential;
			},
		})) {
		}
		const replay: ChatParams = {
			...params(),
			conversationId: "independent",
			transportSessionKey: "independent",
			promptCacheKey: params().conversationId,
			additionalMessages: [{ role: "user", content: "replay question" }],
			textOnly: true,
			replay: { validateCredential },
		};
		models.push({ ...models[0], id: "other", supported_protocols: ["anthropic:messages"] });
		provider.prepareForModel("tokendance:other");
		expect(validateCredential?.()).toBe(true);
		for await (const _ of provider.chat(replay)) {
		}
		expect(provider.getActiveReasoningSource()).toBe("tokendance:anthropic-messages");
		expect(JSON.parse(bodies[1]).prompt_cache_key).toBe(JSON.parse(bodies[0]).prompt_cache_key);
		expect(JSON.parse(bodies[1]).messages.at(-1)).toEqual(replay.additionalMessages?.[0]);
		catalog("openai:responses");
		expect(validateCredential?.()).toBe(false);
		await expect(provider.chat(replay).next()).rejects.toThrow("parent route changed");
		catalog("openai:chat-completions");
		expect(validateCredential?.()).toBe(true);
		config = { apiKey, generation: 2, disabled: false };
		expect(validateCredential?.()).toBe(false);
		await expect(provider.chat(replay).next()).rejects.toThrow("parent route changed");
		expect(bodies).toHaveLength(2);
	});

	test("explicit credential keeps its identity while image preferences update live", async () => {
		catalog("openai:chat-completions");
		const selected = "fixed-nonfirst-credential";
		const provider = new TokenDanceProvider(selected, {
			apiKey: selected,
			generation: 1,
			disabled: false,
			toolResultImages: "off",
			extraHeaders: { "X-Credential-Network": "fixed" },
		});
		const bodies: string[] = [];
		setFetch(async (_input, init) => {
			const headers = new Headers(init?.headers);
			expect(headers.get("Authorization")).toBe(`Bearer ${selected}`);
			expect(headers.get("X-Credential-Network")).toBe("fixed");
			bodies.push(String(init?.body));
			return new Response("data: [DONE]\n\n");
		});
		for (const mode of ["off", "inline", "separate", "off"] as const) {
			config = {
				apiKey: "changed-first-key",
				generation: 1,
				disabled: false,
				toolResultImages: mode,
			};
			for await (const _ of provider.chat({
				...params(),
				toolResults: [
					{
						tool_call_id: "call-1",
						content: "read",
						_images: [{ format: "png", mediaType: "image/png", base64: "aGVsbG8=" }],
					},
				],
			})) {
			}
			expect(bodies.at(-1)?.includes("data:image/png;base64,aGVsbG8=")).toBe(mode !== "off");
		}
	});

	test("explicit config works without the optional runtime service", async () => {
		catalog("openai:chat-completions");
		const provider = new TokenDanceProvider(apiKey, {
			apiKey,
			generation: 1,
			disabled: false,
			models,
		});
		dispose();
		setFetch(async () => new Response("data: [DONE]\n\n"));
		for await (const _ of provider.chat(params())) {
		}
		expect(provider.getActiveReasoningSource()).toBe("tokendance:completions-compatible");
	});

	test("chat and generation synchronously prepare the selected delegate", async () => {
		catalog("openai:chat-completions");
		const provider = new TokenDanceProvider();
		provider.prepareForModel(params().model);
		const delegate = (provider as unknown as { delegate: import("../provider").ProviderAdapter })
			.delegate;
		let prepared = false;
		delegate.prepareForModel = () => {
			prepared = true;
		};
		delegate.chat = async function* () {
			expect(prepared).toBe(true);
			yield* [];
		};
		await provider.chat(params()).next();
		expect(prepared).toBe(true);
		prepared = false;
		delegate.generateWithMeta = async () => {
			expect(prepared).toBe(true);
			return { text: "ready" };
		};
		expect(await provider.generateWithMeta("hello", params().model)).toEqual({ text: "ready" });
		expect(prepared).toBe(true);
	});
});

describe("strict TokenDance protocol mapping", () => {
	for (const mode of [undefined, "off", "inline", "separate"] as const) {
		test(`Chat Completions forwards tool images with mode ${mode}`, async () => {
			catalog("openai:chat-completions");
			if (!config) throw new Error("missing config");
			const provider = new TokenDanceProvider();
			provider.prepareForModel("tokendance:opaque-model");
			config = { ...config, toolResultImages: mode };
			let body = "";
			setFetch(async (_input, init) => {
				body = String(init?.body);
				return new Response("data: [DONE]\n\n", {
					headers: { "content-type": "text/event-stream" },
				});
			});
			for await (const _ of provider.chat({
				...params(),
				toolResults: [
					{
						tool_call_id: "call-1",
						content: "read",
						_images: [{ format: "png", mediaType: "image/png", base64: "aGVsbG8=" }],
					},
				],
			})) {
			}
			expect(body).toContain("read");
			expect(body.includes("data:image/png;base64,aGVsbG8=")).toBe(
				mode === "inline" || mode === "separate",
			);
		});
	}
	test("image preference changes cannot bypass the live protocol guard", () => {
		catalog("openai:chat-completions");
		const provider = new TokenDanceProvider();
		provider.prepareForModel("tokendance:opaque-model");
		if (!config) throw new Error("missing config");
		config.toolResultImages = "separate";
		const previous = settings.agent.modelProtocolOverrides;
		settings.agent.modelProtocolOverrides = { "tokendance:opaque-model": "anthropic-messages" };
		try {
			expect(() => provider.prepareForModel("tokendance:opaque-model")).toThrow(
				"Rebuild the conversation",
			);
			expect(() => provider.prepareForModel("tokendance:opaque-model")).toThrow(
				"Rebuild the conversation",
			);
		} finally {
			settings.agent.modelProtocolOverrides = previous;
		}
	});
	test("fixed priority and no inference", () => {
		expect(selectTokenDanceProtocol(protocols.map(([protocol]) => protocol).reverse())).toBe(
			"anthropic-messages",
		);
		expect(selectTokenDanceProtocol(["openai", "claude", "gemini"])).toBeUndefined();
		models = [
			{ id: "claude-gpt-gemini", name: "guess", context_length: 123, supported_protocols: [] },
		];
		expect(() => new TokenDanceProvider().prepareForModel("tokendance:claude-gpt-gemini")).toThrow(
			"no supported protocol",
		);
	});
	test("an explicit model protocol overrides the catalog recommendation", () => {
		catalog("openai:responses");
		const previous = settings.agent.modelProtocolOverrides;
		settings.agent.modelProtocolOverrides = {
			"tokendance:opaque-model": "anthropic-messages",
		};
		try {
			const provider = new TokenDanceProvider();
			provider.prepareForModel("tokendance:opaque-model");
			expect(provider.getActiveReasoningSource()).toBe("tokendance:anthropic-messages");
			// The stateful /responses helpers follow the protocol actually used.
			expect(settingsProvider.usesStatefulModel("tokendance", "opaque-model")).toBe(false);
		} finally {
			settings.agent.modelProtocolOverrides = previous;
		}
	});
	test("registry, resolution, stateful helpers and context windows", () => {
		catalog("openai:responses");
		expect(resolve("tokendance:opaque-model").adapter).toBeInstanceOf(TokenDanceProvider);
		expect(settingsProvider.getVisibleModels()).toContain("tokendance:opaque-model");
		expect(settingsProvider.usesStatefulModel("tokendance", "opaque-model")).toBe(true);
		expect(settingsProvider.getModelContextWindow("opaque-model", "tokendance")).toBe(123456);
		if (!config) throw new Error("test connection missing");
		config.disabled = true;
		expect(settingsProvider.getVisibleModels()).not.toContain("tokendance:opaque-model");
	});
	test("fixed and default selections preserve the entire colon-containing model ID", () => {
		models = [
			{
				id: "vendor:opaque/id",
				name: "opaque",
				context_length: 456789,
				supported_protocols: ["openai:responses"],
			},
		];
		const binding = "tokendance:vendor:opaque/id";
		settings.agent.defaultModel = binding;
		for (const selection of [binding, "__default__"]) {
			const resolved = resolve(selection);
			expect(resolved.adapter).toBeInstanceOf(TokenDanceProvider);
			expect(resolved.model).toBe(binding);
		}
		expect(settingsProvider.usesStatefulModel("tokendance", "vendor:opaque/id")).toBe(true);
		expect(settingsProvider.getModelContextWindow("vendor:opaque/id", "tokendance")).toBe(456789);
	});
	test("retired or unavailable selections cannot call a pinned member or the configured default", () => {
		catalog("openai:responses");
		settings.agent.defaultModel = "tokendance:opaque-model";
		expect(resolve("__default__").adapter).toBeInstanceOf(TokenDanceProvider);
		for (const value of [
			"__agg__:td-test",
			"__agg__:td-test:tokendance:opaque-model",
			"__unavailable__:td-test",
		]) {
			expect(() => resolve(value)).toThrow(ValidationError);
		}
	});
	test("disconnected singleton does not hijack existing legacy prefix", () => {
		config = undefined;
		const previous = settings.openaiProviders;
		try {
			settings.openaiProviders = [
				{
					id: "legacy",
					name: "legacy",
					prefix: "tokendance",
					apiKey: "fake-key",
					baseUrl: "https://legacy.test/v1",
					defaultModel: "opaque-model",
					apiMode: "responses",
				},
			];
			expect(resolve("tokendance:opaque-model").adapter).not.toBeInstanceOf(TokenDanceProvider);
			expect(settingsProvider.usesStatefulModel("tokendance", "opaque-model")).toBe(true);
			config = { apiKey, generation: 1, disabled: false };
			expect(() => resolve("tokendance:opaque-model")).toThrow("prefix conflicts");
		} finally {
			settings.openaiProviders = previous;
		}
	});
	test("stable protocol-specific tools, history and signatures", async () => {
		for (const [protocol] of protocols) {
			catalog(protocol);
			const provider = new TokenDanceProvider();
			provider.prepareForModel("tokendance:opaque-model");
			const source = provider.getActiveReasoningSource();
			expect(source?.startsWith("tokendance:")).toBe(true);
			const tool = {
				name: "inspect",
				description: "inspect",
				parameters: z.object({ text: z.string() }),
			};
			const formatted = provider.formatTools([tool as never]);
			expect(formatted.length).toBe(1);
			if (protocol === "openai:responses") expect(formatted[0]).toHaveProperty("type", "function");
			if (protocol === "openai:chat-completions") expect(formatted[0]).toHaveProperty("function");
			if (protocol === "anthropic:messages") expect(formatted[0]).toHaveProperty("name", "inspect");
			if (protocol === "gemini:generate-content")
				expect(formatted[0]).toHaveProperty("functionDeclarations");
			await provider.buildHistory([], "tokendance:opaque-model");
			expect(provider.getActiveReasoningSource()).toBe(source);
			const transcript = new LoopTranscript();
			transcript.appendStep([
				{ type: "text", text: "calling" },
				{ type: "tool_use", toolUseId: "tool1", name: "inspect", input: { text: "x" } },
			]);
			transcript.settleTool("tool1", { output: "done" });
			const { history } = await provider.buildHistory(transcript.rows, "tokendance:opaque-model");
			expect(JSON.stringify(history)).toContain("done");
		}
	});
});

describe("final headers, recovery, redaction and generation", () => {
	for (const [protocol, path] of protocols) {
		for (const mode of ["chat", "generate"] as const) {
			test(`${protocol} ${mode} uses exact path and typed terminal recovery`, async () => {
				catalog(protocol);
				let calls = 0;
				setFetch(async (input, init) => {
					calls++;
					const url = String(input);
					expect(url).toBe(`https://tokendance.space${path}`);
					expect(new Headers(init?.headers).get("x-app-url")).toBe(TOKENDANCE_APP_URL);
					return new Response(`rate limit try again ${apiKey}`, {
						status: 429,
						headers: { "TokenDance-Recovery-Action": "top_up_balance" },
					});
				});
				const provider = new TokenDanceProvider();
				provider.prepareForModel("tokendance:opaque-model");
				try {
					if (mode === "generate") await provider.generate("hello", "tokendance:opaque-model");
					else
						for await (const _ of provider.chat(params())) {
							/* no output expected */
						}
					throw new Error("Expected API failure");
				} catch (error) {
					const diagnostics = diagnosticsFromError(error);
					expect(diagnostics?.provider).toBe("tokendance");
					expect(diagnostics?.tokendanceRecoveryAction).toBe("top_up_balance");
					expect(JSON.stringify(diagnostics)).not.toContain(apiKey);
					expect(String(error)).not.toContain(apiKey);
					expect(retry(error, [{ type: "status", value: "429", retryable: true } as never])).toBe(
						false,
					);
					expect(resumable(error)).toBe(false);
				}
				expect(calls).toBe(1);
				expect(controllers.size).toBe(0);
			});
		}
	}
	test("header override is case-insensitive and survives repeated requests", async () => {
		for (let n = 0; n < 2; n++) {
			await runTransport(
				transport(apiKey, 1),
				"https://tokendance.space",
				{ headers: { "x-App-Url": "attacker" } },
				async (_, init) => {
					expect(new Headers(init?.headers).get("X-App-URL")).toBe(TOKENDANCE_APP_URL);
					return new Response(null, { status: 204 });
				},
			);
		}
	});
	test("redacts success stream even when key spans chunks", async () => {
		const response = await runTransport(
			transport(apiKey, 1),
			"https://tokendance.space",
			{},
			async () =>
				new Response(
					new ReadableStream({
						start(controller) {
							const encoder = new TextEncoder();
							controller.enqueue(encoder.encode(`prefix ${apiKey.slice(0, 9)}`));
							controller.enqueue(encoder.encode(`${apiKey.slice(9)} suffix`));
							controller.close();
						},
					}),
				),
		);
		expect(await response.text()).not.toContain(apiKey);
		expect(controllers.size).toBe(0);
	});
	test("transparent streaming preserves UTF-8, surrogate boundaries and tool SSE JSON", async () => {
		const original = `event: response.output_item.added\ndata: ${JSON.stringify({ type: "function_call", name: "inspect", arguments: JSON.stringify({ text: "Unicode \\u{1f680} \\u{1f308}" }) })}\n\n`;
		const bytes = new TextEncoder().encode(original);
		const response = await runTransport(
			transport(apiKey, 1),
			"https://tokendance.space",
			{},
			async () =>
				new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							for (let i = 0; i < bytes.length; i++) controller.enqueue(bytes.slice(i, i + 1));
							controller.close();
						},
					}),
				),
		);
		expect(await response.text()).toBe(original);
		expect(controllers.size).toBe(0);
	});
	test("old wrapper and old transport cannot use new authorization", async () => {
		catalog("openai:responses");
		const provider = new TokenDanceProvider();
		provider.prepareForModel("tokendance:opaque-model");
		if (!config) throw new Error("test connection missing");
		config.generation++;
		let calls = 0;
		setFetch(async () => {
			calls++;
			return new Response(null);
		});
		await expect(provider.generate("hello", "tokendance:opaque-model")).rejects.toThrow("changed");
		await expect(
			runTransport(transport(apiKey, 1), "https://tokendance.space", {}, async () => {
				calls++;
				return new Response(null);
			}),
		).rejects.toThrow("changed");
		expect(calls).toBe(0);
	});
	test("deleting connection aborts in-flight controller and unregisters", async () => {
		const pending = runTransport(
			transport(apiKey, 1),
			"https://tokendance.space",
			{},
			async (_, init) => {
				config = undefined;
				for (const controller of controllers) controller.abort();
				expect(init?.signal?.aborted).toBe(true);
				throw new Error("connection deleted");
			},
		);
		await expect(pending).rejects.toThrow("deleted");
		expect(controllers.size).toBe(0);
	});
	test("known recovery cancels never-closing body without reading it", async () => {
		let cancelled = false;
		const response = new Response(
			new ReadableStream<Uint8Array>({
				cancel() {
					cancelled = true;
				},
			}),
			{
				status: 503,
				headers: { "TokenDance-Recovery-Action": "reauthorize_api_key" },
			},
		);
		try {
			await runTransport(
				transport(apiKey, 1),
				"https://tokendance.space",
				{},
				async () => response,
			);
			throw new Error("expected failure");
		} catch (error) {
			expect(diagnosticsFromError(error)?.tokendanceRecoveryAction).toBe("reauthorize_api_key");
			expect(retry(error)).toBe(false);
		}
		expect(cancelled).toBe(true);
		expect(controllers.size).toBe(0);
	});
	test("known recovery survives a broken body, unknown recovery redacts body and header echoes", async () => {
		for (const action of ["api_key_quota", "unknown"] as const) {
			const response = new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						controller.error(new Error(apiKey));
					},
				}),
				{
					status: 503,
					headers: { "TokenDance-Recovery-Action": action, "x-request-id": apiKey },
				},
			);
			try {
				await runTransport(
					transport(apiKey, 1),
					"https://tokendance.space",
					{},
					async () => response,
				);
				throw new Error("expected failure");
			} catch (error) {
				expect(String(error)).not.toContain(apiKey);
				expect(JSON.stringify(diagnosticsFromError(error))).not.toContain(apiKey);
				expect(diagnosticsFromError(error)?.tokendanceRecoveryAction).toBe(
					action === "unknown" ? undefined : action,
				);
			}
			expect(controllers.size).toBe(0);
		}
	});
	test("unknown recovery masks bounded failed body before diagnostics", async () => {
		try {
			await runTransport(
				transport(apiKey, 1),
				"https://tokendance.space",
				{},
				async () => new Response(`prefix ${apiKey} suffix`, { status: 400 }),
			);
			throw new Error("expected failure");
		} catch (error) {
			expect(String(error)).not.toContain(apiKey);
			expect(diagnosticsFromError(error)?.responseSnippet).toContain("prefix");
			expect(diagnosticsFromError(error)?.responseSnippet).toContain("suffix");
		}
		expect(controllers.size).toBe(0);
	});
	test("unknown action and other providers keep existing defaults", () => {
		for (const action of ["top_up_balance", "reauthorize_api_key", "api_key_quota"] as const) {
			const diag = normalizeApiRequestDiagnostics({
				provider: "tokendance",
				tokendanceRecoveryAction: action,
			});
			expect(diag?.tokendanceRecoveryAction).toBe(action);
			expect(retry({ status: 503, message: "overloaded", diagnostics: diag })).toBe(false);
		}
		expect(
			normalizeApiRequestDiagnostics({
				provider: "other",
				tokendanceRecoveryAction: "top_up_balance",
			})?.tokendanceRecoveryAction,
		).toBeUndefined();
		expect(retry({ status: 503, message: "overloaded" })).toBe(true);
		expect(retry({ status: 401, message: "unauthorized" })).toBe(false);
		expect(settings.agent).toBeDefined();
	});
});
