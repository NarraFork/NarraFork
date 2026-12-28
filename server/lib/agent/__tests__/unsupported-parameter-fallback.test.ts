/**
 * NUG's Responses-compatible gateway rejects `max_output_tokens` with a FastAPI
 * envelope (`{"detail":"Unsupported parameter: max_output_tokens"}`). Without a
 * strip-and-retry the whole turn dies even though the model is fine.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { replaceModelOverridesForTests } from "../../model-catalog";
import { settings } from "../../settings";
import { ProviderInvalidStateError } from "../error-handling";
import { OpenAIProvider } from "../openai-provider";
import type { ParsedStreamEvent } from "../provider";
import { ApiError } from "../types";
import {
	modelRejectsParameter,
	parseUnsupportedParameter,
	resetUnsupportedParameterMemory,
	stripUnsupportedParameter,
	unsupportedParameterFromError,
	withUnsupportedParameterFallback,
} from "../unsupported-parameter-fallback";

const config = {
	id: "unsupported-param",
	prefix: "unsup",
	name: "Unsupported param",
	apiKey: "test",
	baseUrl: "https://example.invalid/v1",
	defaultModel: "gpt-6-astra",
	apiMode: "codex" as const,
	codexWebSocket: false,
};
const model = `${config.prefix}:gpt-6-astra`;

const NUG_DETAIL_MESSAGE =
	'upstream status 400: {"detail":"Unsupported parameter: max_output_tokens"}';

beforeEach(() => {
	resetUnsupportedParameterMemory();
});

describe("parseUnsupportedParameter", () => {
	test("extracts the field name from observed gateways", () => {
		expect(parseUnsupportedParameter(NUG_DETAIL_MESSAGE)).toBe("max_output_tokens");
		expect(parseUnsupportedParameter("Unsupported parameter: max_output_tokens")).toBe(
			"max_output_tokens",
		);
		expect(parseUnsupportedParameter('Unsupported parameter: "max_tokens"')).toBe("max_tokens");
		expect(
			parseUnsupportedParameter(
				"OpenAI Responses stream error (400): upstream status 400: " +
					'{"detail":"Unsupported parameter: max_output_tokens"}',
			),
		).toBe("max_output_tokens");
	});

	test("ignores unrelated errors", () => {
		expect(parseUnsupportedParameter("rate limit exceeded")).toBeUndefined();
		expect(parseUnsupportedParameter(undefined)).toBeUndefined();
		expect(unsupportedParameterFromError(new Error("quota exceeded"))).toBeUndefined();
	});

	test("finds the parameter through error graphs", () => {
		expect(
			unsupportedParameterFromError(
				new ProviderInvalidStateError(
					"400",
					`OpenAI Responses stream error (400): ${NUG_DETAIL_MESSAGE}`,
				),
			),
		).toBe("max_output_tokens");
		expect(
			unsupportedParameterFromError({
				message: "OpenAI API error 400",
				diagnostics: { responseSnippet: NUG_DETAIL_MESSAGE },
			}),
		).toBe("max_output_tokens");
	});
});

describe("stripUnsupportedParameter", () => {
	test("removes only the rejected field and remembers it", () => {
		const body: Record<string, unknown> = { model: "m", max_output_tokens: 2300, store: false };
		expect(stripUnsupportedParameter(body, "p:m", new ApiError(400, NUG_DETAIL_MESSAGE))).toBe(
			true,
		);
		expect(body).toEqual({ model: "m", store: false });
		expect(modelRejectsParameter("p:m", "max_output_tokens")).toBe(true);
		expect(modelRejectsParameter("p:m", "store")).toBe(false);
	});

	test("returns false when the field is not on the body", () => {
		const body: Record<string, unknown> = { model: "m" };
		expect(stripUnsupportedParameter(body, "p:m", new ApiError(400, NUG_DETAIL_MESSAGE))).toBe(
			false,
		);
		expect(modelRejectsParameter("p:m", "max_output_tokens")).toBe(false);
	});
});

describe("withUnsupportedParameterFallback", () => {
	test("retries without the rejected field and succeeds", async () => {
		const seen: Array<Record<string, unknown>> = [];
		const result = await withUnsupportedParameterFallback(
			"p:m",
			{ max_output_tokens: 10 },
			async (body) => {
				seen.push({ ...body });
				if ("max_output_tokens" in body) throw new ApiError(400, NUG_DETAIL_MESSAGE);
				return "ok";
			},
		);
		expect(result).toBe("ok");
		expect(seen).toHaveLength(2);
		expect(seen[0]).toHaveProperty("max_output_tokens");
		expect(seen[1]).not.toHaveProperty("max_output_tokens");
		expect(modelRejectsParameter("p:m", "max_output_tokens")).toBe(true);
	});

	test("skips the doomed first attempt once the model is known", async () => {
		const body = { max_output_tokens: 10 };
		await withUnsupportedParameterFallback("p:m", body, (b) => {
			if ("max_output_tokens" in b) throw new ApiError(400, NUG_DETAIL_MESSAGE);
			return Promise.resolve("ok");
		});

		const seen: Array<Record<string, unknown>> = [];
		const second = await withUnsupportedParameterFallback("p:m", { max_output_tokens: 99 }, (b) => {
			seen.push({ ...b });
			return Promise.resolve("ok");
		});
		expect(second).toBe("ok");
		expect(seen).toHaveLength(1);
		expect(seen[0]).not.toHaveProperty("max_output_tokens");
	});

	test("re-throws unrelated errors without retrying", async () => {
		let calls = 0;
		await expect(
			withUnsupportedParameterFallback("p:m", { max_output_tokens: 1 }, async () => {
				calls++;
				throw new ApiError(429, "rate limit");
			}),
		).rejects.toThrow("rate limit");
		expect(calls).toBe(1);
	});

	test("propagates the second failure when the retry also fails", async () => {
		await expect(
			withUnsupportedParameterFallback("p:m", { max_output_tokens: 1 }, async (body) => {
				if ("max_output_tokens" in body) throw new ApiError(400, NUG_DETAIL_MESSAGE);
				throw new ApiError(500, "upstream exploded");
			}),
		).rejects.toThrow("upstream exploded");
	});
});

describe("OpenAI request paths", () => {
	const originalFetch = globalThis.fetch;
	let requests: Array<Record<string, unknown>> = [];
	let savedOpenAI: typeof settings.openaiProviders;
	let restoreOverrides: () => void = () => {};

	beforeEach(() => {
		resetUnsupportedParameterMemory();
		requests = [];
		savedOpenAI = settings.openaiProviders;
		settings.openaiProviders = [...(savedOpenAI ?? []), { ...config }];
		// The entry's own override declares an output ceiling.
		restoreOverrides = replaceModelOverridesForTests({
			connections: { [model]: { maxOutputTokens: 2300 } },
		});

		globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
			const raw = init?.body;
			const body = typeof raw === "string" ? JSON.parse(raw) : {};
			requests.push(body);
			const sse =
				'data: {"type":"response.output_text.delta","delta":"hi"}\n\n' +
				'data: {"type":"response.completed","response":{"status":"completed"}}\n\n';
			return new Response(sse, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			});
		}) as typeof fetch;
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
		settings.openaiProviders = savedOpenAI;
		restoreOverrides();
	});

	test("replay never retries with tool execution enabled, even after a previous parameter rejection", async () => {
		const error = "Unsupported parameter: tool_choice";
		// An ordinary chat may already have learned that this gateway rejects tool_choice.
		expect(
			stripUnsupportedParameter({ tool_choice: "auto" }, model, new ApiError(400, error)),
		).toBe(true);
		globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
			requests.push(JSON.parse(String(init?.body)));
			return new Response(JSON.stringify({ detail: error }), { status: 400 });
		}) as typeof fetch;
		const tools = [{ type: "web_search" }, { type: "image_generation", output_format: "png" }];
		const provider = new OpenAIProvider({ ...config });
		const stream = provider.chat({
			conversationId: "independent",
			promptCacheKey: "original",
			model,
			cwd: ".",
			history: [],
			content: "question",
			additionalMessages: [{ role: "user", content: "summarize" }],
			tools,
			toolResults: [],
			replay: {},
			textOnly: true,
			signal: new AbortController().signal,
		});
		await expect(stream.next()).rejects.toThrow();
		expect(requests).toHaveLength(1);
		expect(requests[0]).toMatchObject({ tools, tool_choice: "none", prompt_cache_key: "original" });
	});
	test("codex chat omits max_output_tokens even when metadata declares a ceiling", async () => {
		const provider = new OpenAIProvider({ ...config });
		const events: ParsedStreamEvent[] = [];
		for await (const event of provider.chat({
			conversationId: "unsupported-parameter-chat",
			content: "hello",
			model,
			cwd: process.cwd(),
			history: [],
			tools: [],
			toolResults: [],
			signal: new AbortController().signal,
			maxOutputTokens: 2300,
		})) {
			events.push(event);
		}
		expect(events.map((event) => event.text ?? "").join("")).toBe("hi");
		expect(requests).toHaveLength(1);
		expect(requests[0]).not.toHaveProperty("max_output_tokens");
		expect(requests[0]).not.toHaveProperty("max_tokens");
		expect(modelRejectsParameter(model, "max_output_tokens")).toBe(false);
	});

	test("codex generateWithMeta omits max_output_tokens even when requested", async () => {
		const provider = new OpenAIProvider({ ...config });
		const result = await provider.generateWithMeta("hello", model, undefined, {
			maxOutputTokens: 2300,
		});
		expect(result.text).toBe("hi");
		expect(requests).toHaveLength(1);
		expect(requests[0]).not.toHaveProperty("max_output_tokens");
	});
});

describe("Completions prompt cache key fallback", () => {
	const completionsConfig = { ...config, apiMode: "completions" as const };
	const completionsModel = `${completionsConfig.prefix}:gpt-6-astra`;
	const originalFetch = globalThis.fetch;
	let requests: Array<Record<string, unknown>> = [];
	let savedOpenAI: typeof settings.openaiProviders;

	beforeEach(() => {
		resetUnsupportedParameterMemory();
		requests = [];
		savedOpenAI = settings.openaiProviders;
		settings.openaiProviders = [...(savedOpenAI ?? []), { ...completionsConfig }];
		globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
			const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
			requests.push(body);
			if ("prompt_cache_key" in body)
				return new Response('{"detail":"Unsupported parameter: prompt_cache_key"}', {
					status: 400,
				});
			return new Response(
				'data: {"choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
				{ status: 200, headers: { "content-type": "text/event-stream" } },
			);
		}) as typeof fetch;
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
		settings.openaiProviders = savedOpenAI;
	});

	const send = async (provider: OpenAIProvider) => {
		for await (const _event of provider.chat({
			conversationId: "unsupported-cache-key",
			content: "hello",
			model: completionsModel,
			cwd: process.cwd(),
			history: [],
			tools: [],
			toolResults: [],
			signal: new AbortController().signal,
		})) {
			/* drain */
		}
	};

	test("chat strips the rejected key, retries, and skips it afterwards", async () => {
		const provider = new OpenAIProvider({ ...completionsConfig });
		await send(provider);
		expect(requests).toHaveLength(2);
		expect(requests[0].prompt_cache_key).toBe("unsupported-cache-key");
		expect(requests[1]).not.toHaveProperty("prompt_cache_key");
		expect(modelRejectsParameter(completionsModel, "prompt_cache_key")).toBe(true);

		requests = [];
		await send(provider);
		expect(requests).toHaveLength(1);
		expect(requests[0]).not.toHaveProperty("prompt_cache_key");
	});
});

describe("Chat Completions output limit field", () => {
	const USE_COMPLETION_TOKENS =
		"Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.";
	const USE_MAX_TOKENS =
		'Unsupported parameter: "max_completion_tokens". Use "max_tokens" instead.';
	const chatConfig = { ...config, apiMode: "completions" as const };
	const originalFetch = globalThis.fetch;
	let requests: Array<Record<string, unknown>> = [];
	let rejections: Record<string, string> = {};
	let savedOpenAI: typeof settings.openaiProviders;
	let restoreOverrides: () => void = () => {};

	beforeEach(() => {
		requests = [];
		rejections = {};
		savedOpenAI = settings.openaiProviders;
		settings.openaiProviders = [...(savedOpenAI ?? []), { ...chatConfig }];
		restoreOverrides = replaceModelOverridesForTests({
			connections: { [model]: { maxOutputTokens: 2300 } },
		});
		globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
			const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
			requests.push(body);
			for (const [field, message] of Object.entries(rejections)) {
				if (field in body) return Response.json({ error: { message } }, { status: 400 });
			}
			return new Response(
				'data: {"choices":[{"index":0,"delta":{"content":"{\\"title\\":\\"hi\\"}"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
				{ status: 200, headers: { "content-type": "text/event-stream" } },
			);
		}) as typeof fetch;
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
		settings.openaiProviders = savedOpenAI;
		restoreOverrides();
	});

	/** Every way this provider talks to /chat/completions. */
	const senders: Record<string, (provider: OpenAIProvider) => Promise<unknown>> = {
		chat: async (provider) => {
			for await (const _event of provider.chat({
				conversationId: "output-limit",
				content: "hello",
				model,
				cwd: process.cwd(),
				history: [],
				tools: [],
				toolResults: [],
				signal: new AbortController().signal,
			})) {
				/* drain */
			}
		},
		generate: (provider) => provider.generateWithMeta("hello", model),
		"structured generate": (provider) =>
			provider.generateWithMeta("hello", model, undefined, {
				responseFormat: {
					type: "json_schema",
					name: "title",
					schema: {
						type: "object",
						properties: { title: { type: "string" } },
						required: ["title"],
						additionalProperties: false,
					},
				},
			}),
		"title from history": (provider) =>
			provider.generateWithHistoryWithMeta("system", "hello", model),
	};
	const limits = () =>
		requests.map(({ max_tokens, max_completion_tokens }) => ({
			...(max_tokens !== undefined && { max_tokens }),
			...(max_completion_tokens !== undefined && { max_completion_tokens }),
		}));

	for (const [name, send] of Object.entries(senders)) {
		test(`${name}: OpenAI's own API gets max_completion_tokens, other gateways max_tokens`, async () => {
			for (const baseUrl of ["", "https://api.openai.com/v1", "https://eu.api.openai.com/v1/"]) {
				await send(new OpenAIProvider({ ...chatConfig, baseUrl }));
			}
			for (const baseUrl of [chatConfig.baseUrl, "https://api.openai.com.example.invalid/v1"]) {
				await send(new OpenAIProvider({ ...chatConfig, baseUrl }));
			}
			expect(limits()).toEqual([
				{ max_completion_tokens: 2300 },
				{ max_completion_tokens: 2300 },
				{ max_completion_tokens: 2300 },
				{ max_tokens: 2300 },
				{ max_tokens: 2300 },
			]);
		});

		test(`${name}: renames the limit when the gateway names the other field`, async () => {
			rejections = { max_tokens: USE_COMPLETION_TOKENS };
			const provider = new OpenAIProvider({ ...chatConfig });
			await send(provider);
			expect(limits()).toEqual([{ max_tokens: 2300 }, { max_completion_tokens: 2300 }]);
			// Learned: the next request goes straight to the accepted field.
			requests = [];
			await send(provider);
			expect(limits()).toEqual([{ max_completion_tokens: 2300 }]);
		});

		test(`${name}: still drops the limit when the gateway refuses both fields`, async () => {
			for (const second of [
				USE_MAX_TOKENS,
				"Unrecognized request argument supplied: max_completion_tokens",
			]) {
				resetUnsupportedParameterMemory();
				requests = [];
				rejections = { max_tokens: USE_COMPLETION_TOKENS, max_completion_tokens: second };
				const provider = new OpenAIProvider({ ...chatConfig });
				await send(provider);
				expect(limits()).toEqual([{ max_tokens: 2300 }, { max_completion_tokens: 2300 }, {}]);
				requests = [];
				await send(provider);
				expect(limits()).toEqual([{}]);
			}
		});

		test(`${name}: a rejection that names no replacement still drops the limit`, async () => {
			rejections = { max_tokens: "Unsupported parameter: max_tokens" };
			await send(new OpenAIProvider({ ...chatConfig }));
			expect(limits()).toEqual([{ max_tokens: 2300 }, {}]);
		});
	}

	test("renames back to max_tokens when that is what the endpoint asks for", async () => {
		rejections = { max_completion_tokens: USE_MAX_TOKENS };
		await senders.chat(new OpenAIProvider({ ...chatConfig, baseUrl: "" }));
		expect(limits()).toEqual([{ max_completion_tokens: 2300 }, { max_tokens: 2300 }]);
	});
});
