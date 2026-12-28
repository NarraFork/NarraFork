import { describe, expect, test } from "bun:test";
import type { AnthropicProviderConfig, OpenAIProviderConfig } from "../../settings";
import { AnthropicProvider } from "../anthropic-provider";
import {
	buildCommandCodeSessionHeader,
	COMMAND_CODE_SESSION_HEADER,
	deriveCommandCodeSessionId,
	isCommandCodeEndpoint,
} from "../commandcode-session";
import { OpenAIProvider } from "../openai-provider";

/**
 * Command Code 的会话头。
 *
 * Provider API 的推理端点自 2026-12-23 23:59 UTC 起要求带 `CommandCode-Session-Id`，
 * 缺了返回 400 session_id_required。所有断言都走真实出站请求（stub fetch），
 * 避免“算出来了但没上线路”的情形。
 */

const CONVERSATION = "0f9d3a1e-2b4c-4d5e-8f10-112233445566";
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PROVIDER_BASE = "https://api.commandcode.ai/provider/v1";

async function chatHeaders(
	provider: { chat: (params: never) => AsyncIterable<unknown> },
	model: string,
	body: string,
	overrides: Record<string, unknown> = {},
): Promise<Headers> {
	const original = globalThis.fetch;
	let captured = new Headers();
	globalThis.fetch = (async (_input: unknown, init: { headers?: unknown }) => {
		captured = new Headers((init?.headers ?? {}) as HeadersInit);
		return new Response(body, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
	}) as unknown as typeof fetch;
	try {
		for await (const _event of provider.chat({
			conversationId: CONVERSATION,
			content: "hi",
			model,
			cwd: "/w",
			history: [],
			tools: [],
			toolResults: [],
			signal: new AbortController().signal,
			...overrides,
		} as never)) {
			// drain
		}
	} finally {
		globalThis.fetch = original;
	}
	return captured;
}

function anthropicConfig(overrides: Partial<AnthropicProviderConfig> = {}) {
	return {
		id: "CommandCode",
		name: "Command Code",
		prefix: "CommandCode",
		apiKey: "key",
		baseUrl: PROVIDER_BASE,
		defaultModel: "claude-haiku",
		officialApi: false,
		...overrides,
	} as unknown as AnthropicProviderConfig;
}

function openaiConfig(overrides: Partial<OpenAIProviderConfig> = {}) {
	return {
		id: "CommandCode",
		name: "Command Code",
		prefix: "CommandCode",
		apiKey: "key",
		baseUrl: PROVIDER_BASE,
		defaultModel: "gpt-test",
		apiMode: "completions",
		...overrides,
	} as unknown as OpenAIProviderConfig;
}

describe("isCommandCodeEndpoint", () => {
	test("matches both hosted APIs on the shared host", () => {
		expect(isCommandCodeEndpoint("https://api.commandcode.ai/provider/v1")).toBe(true);
		expect(isCommandCodeEndpoint("https://api.commandcode.ai/inference/v1")).toBe(true);
		expect(isCommandCodeEndpoint("https://commandcode.ai/anything")).toBe(true);
	});

	test("does not match a relay or a lookalike host", () => {
		expect(isCommandCodeEndpoint("https://relay.example/provider/v1")).toBe(false);
		expect(isCommandCodeEndpoint("https://notcommandcode.ai/v1")).toBe(false);
		expect(isCommandCodeEndpoint("https://api.anthropic.com")).toBe(false);
		expect(isCommandCodeEndpoint(undefined)).toBe(false);
		expect(isCommandCodeEndpoint("not a url")).toBe(false);
	});
});

describe("buildCommandCodeSessionHeader", () => {
	test("is stable across turns of one conversation", () => {
		const first = buildCommandCodeSessionHeader({
			baseUrl: PROVIDER_BASE,
			conversationId: CONVERSATION,
		});
		const second = buildCommandCodeSessionHeader({
			baseUrl: PROVIDER_BASE,
			conversationId: CONVERSATION,
		});
		expect(first[COMMAND_CODE_SESSION_HEADER]).toBe(second[COMMAND_CODE_SESSION_HEADER]);
		expect(first[COMMAND_CODE_SESSION_HEADER]).toMatch(UUID_SHAPE);
	});

	test("differs between conversations", () => {
		expect(deriveCommandCodeSessionId("a")).not.toBe(deriveCommandCodeSessionId("b"));
	});

	test("falls back to a process-stable id without a conversation", () => {
		const first = buildCommandCodeSessionHeader({ baseUrl: PROVIDER_BASE });
		const second = buildCommandCodeSessionHeader({ baseUrl: PROVIDER_BASE });
		expect(first[COMMAND_CODE_SESSION_HEADER]).toMatch(UUID_SHAPE);
		expect(first[COMMAND_CODE_SESSION_HEADER]).toBe(second[COMMAND_CODE_SESSION_HEADER]);
	});

	test("yields to an operator-configured header regardless of casing", () => {
		expect(
			buildCommandCodeSessionHeader({
				baseUrl: PROVIDER_BASE,
				conversationId: CONVERSATION,
				extraHeaders: { "commandcode-session-id": "operator" },
			}),
		).toEqual({});
	});

	test("stays empty for a non-Command-Code endpoint", () => {
		expect(
			buildCommandCodeSessionHeader({
				baseUrl: "https://api.deepseek.com/v1",
				providerId: "openai-test",
				conversationId: CONVERSATION,
			}),
		).toEqual({});
	});

	test("still applies to a Command Code provider on a custom (relay) base", () => {
		const header = buildCommandCodeSessionHeader({
			baseUrl: "https://relay.example/provider/v1",
			providerId: "CommandCode",
			conversationId: CONVERSATION,
		});
		expect(header[COMMAND_CODE_SESSION_HEADER]).toBe(deriveCommandCodeSessionId(CONVERSATION));
	});
});

describe("outgoing requests", () => {
	test("the Anthropic-compatible path sends the session header", async () => {
		const headers = await chatHeaders(
			new AnthropicProvider(anthropicConfig()),
			"CommandCode:claude-haiku",
			'event: message_stop\ndata: {"type":"message_stop"}\n\n',
		);
		expect(headers.get(COMMAND_CODE_SESSION_HEADER)).toBe(deriveCommandCodeSessionId(CONVERSATION));
	});

	test("the OpenAI Chat Completions path sends the session header", async () => {
		const headers = await chatHeaders(
			new OpenAIProvider(openaiConfig()),
			"CommandCode:gpt-test",
			"data: [DONE]\n\n",
		);
		expect(headers.get(COMMAND_CODE_SESSION_HEADER)).toBe(deriveCommandCodeSessionId(CONVERSATION));
	});

	test("the OpenAI Responses path sends the session header", async () => {
		const headers = await chatHeaders(
			new OpenAIProvider(openaiConfig({ apiMode: "responses" })),
			"CommandCode:gpt-test",
			'data: {"type":"response.completed","response":{"output":[]}}\n\n',
		);
		expect(headers.get(COMMAND_CODE_SESSION_HEADER)).toBe(deriveCommandCodeSessionId(CONVERSATION));
	});

	test("a non-Command-Code endpoint is left untouched", async () => {
		const headers = await chatHeaders(
			new OpenAIProvider(
				openaiConfig({ id: "openai-test", baseUrl: "https://api.deepseek.com/v1" }),
			),
			"CommandCode:gpt-test",
			"data: [DONE]\n\n",
		);
		expect(headers.get(COMMAND_CODE_SESSION_HEADER)).toBeNull();
	});

	test("a full-prefix side request shares its host's session", async () => {
		const side = { conversationId: "side", promptCacheKey: CONVERSATION };
		for (const headers of [
			await chatHeaders(
				new OpenAIProvider(openaiConfig()),
				"CommandCode:gpt-test",
				"data: [DONE]\n\n",
				side,
			),
			await chatHeaders(
				new AnthropicProvider(anthropicConfig()),
				"CommandCode:claude-haiku",
				'event: message_stop\ndata: {"type":"message_stop"}\n\n',
				side,
			),
		]) {
			expect(headers.get(COMMAND_CODE_SESSION_HEADER)).toBe(
				deriveCommandCodeSessionId(CONVERSATION),
			);
		}
	});

	test("a blank operator header does not leave the request without a session", async () => {
		const extraHeaders = { "CommandCode-Session-Id": "" };
		const openai = await chatHeaders(
			new OpenAIProvider(openaiConfig({ extraHeaders })),
			"CommandCode:gpt-test",
			"data: [DONE]\n\n",
		);
		expect(openai.get(COMMAND_CODE_SESSION_HEADER)).toBe(deriveCommandCodeSessionId(CONVERSATION));
		const anthropic = await chatHeaders(
			new AnthropicProvider(anthropicConfig({ extraHeaders })),
			"CommandCode:claude-haiku",
			'event: message_stop\ndata: {"type":"message_stop"}\n\n',
		);
		expect(anthropic.get(COMMAND_CODE_SESSION_HEADER)).toBe(
			deriveCommandCodeSessionId(CONVERSATION),
		);
	});

	test("requests outside a conversation still carry a session header", async () => {
		const original = globalThis.fetch;
		const seen: Array<string | null> = [];
		globalThis.fetch = (async (_input: unknown, init: { headers?: unknown }) => {
			seen.push(new Headers((init?.headers ?? {}) as HeadersInit).get(COMMAND_CODE_SESSION_HEADER));
			return new Response("data: [DONE]\n\n", {
				headers: { "content-type": "text/event-stream" },
			});
		}) as unknown as typeof fetch;
		try {
			for (const provider of [
				new OpenAIProvider(openaiConfig()),
				new OpenAIProvider(openaiConfig({ apiMode: "responses" })),
				new AnthropicProvider(anthropicConfig()),
			]) {
				// The stub returns no text; only the outgoing headers matter here.
				await provider.generateWithMeta("title", "CommandCode:claude-haiku").catch(() => {});
			}
		} finally {
			globalThis.fetch = original;
		}
		expect(seen.length).toBeGreaterThanOrEqual(3);
		expect(seen.every((id) => !!id && UUID_SHAPE.test(id))).toBe(true);
	});

	test("an operator override reaches the wire instead of the derived id", async () => {
		const headers = await chatHeaders(
			new OpenAIProvider(openaiConfig({ extraHeaders: { "commandcode-session-id": "operator" } })),
			"CommandCode:gpt-test",
			"data: [DONE]\n\n",
		);
		expect(headers.get(COMMAND_CODE_SESSION_HEADER)).toBe("operator");
	});
});
