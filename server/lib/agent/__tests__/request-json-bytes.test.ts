import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { encodeToolOutput } from "@shared/agent-protocol/tool-output";
import { AnthropicProvider } from "../anthropic-provider";
import { GeminiInteractionsProvider } from "../gemini-interactions-provider";
import { GeminiProvider } from "../gemini-provider";
import { buildAdapterHistory } from "../history-build";
import { createNativeMediaDumpEncoder, redactNativeMediaNode } from "../native-media";
import { OpenAIProvider } from "../openai-provider";
import type { DbMessage, ProviderAdapter } from "../provider";
import { ApiRequestDumpCollector } from "../request-dump";
import * as requestJson from "../request-json";
import { NATIVE_FRAGMENT_CHARS } from "../request-json-fragments";
import {
	AWKWARD_TEXT,
	anthropicBody,
	anthropicTools,
	anthropicTurn,
	chatCompletionsBody,
	geminiBody,
	moveAnthropicBreakpoint,
	oddValuesBody,
	payload,
	responsesBody,
	responsesItems,
} from "./request-json-corpus.fixture";
import {
	createLegacyRequestBodyEncoder,
	legacyStringifyRequestBody,
} from "./request-json-legacy.fixture";

/**
 * The provider prefix caches key on request bytes (docs/BLOCK_STORAGE-DESIGN.md
 * §7.6-7.7), so the native-fragment encoder must emit exactly what the walker it
 * replaced emitted, on fresh encoders and on the cached path across steps.
 */
const { createRequestBodyEncoder, stringifyRequestBody } = requestJson;
const SIZES = [1000, NATIVE_FRAGMENT_CHARS - 4096, NATIVE_FRAGMENT_CHARS + 1];

async function expectSameBytes(body: Record<string, unknown>): Promise<string> {
	const expected = await legacyStringifyRequestBody(body);
	expect(await stringifyRequestBody(body)).toBe(expected);
	return expected;
}

describe("request body bytes equal the previous encoder", () => {
	for (const big of SIZES) {
		test(`provider-shaped corpus, single values of ${big} characters`, async () => {
			const turns = Array.from({ length: 40 }, (_, i) => anthropicTurn(i, big)).flat();
			const anthropic = anthropicBody(turns, anthropicTools(24));
			expect(await expectSameBytes(anthropic)).toBe(JSON.stringify(anthropic));
			const input = Array.from({ length: 40 }, (_, i) => responsesItems(i, big)).flat();
			await expectSameBytes(responsesBody(input, 24));
			await expectSameBytes(chatCompletionsBody(40, big));
			await expectSameBytes(geminiBody(40, big));
			await expectSameBytes(oddValuesBody(big));
		});

		test(`native-media diagnostic transform, single values of ${big} characters`, async () => {
			const media = geminiBody(30, big);
			const dump = await createNativeMediaDumpEncoder()(media, "unused wire");
			expect(dump).toBe(await createLegacyRequestBodyEncoder(redactNativeMediaNode)(media));
			expect(dump).not.toBe(JSON.stringify(media));
			// A body without native media keeps the wire bytes; the transform itself still matches.
			const odd = oddValuesBody(big);
			expect(await createNativeMediaDumpEncoder()(odd, "wire")).toBe("wire");
			expect(await createRequestBodyEncoder(redactNativeMediaNode)(odd)).toBe(
				await createLegacyRequestBodyEncoder(redactNativeMediaNode)(odd),
			);
		});
	}

	test("consecutive steps on shared, mutated history reuse fragments without stale bytes", async () => {
		const history: Array<Record<string, unknown>> = [];
		const tools = anthropicTools(24);
		for (let step = 0; step < 40; step++) {
			history.push(...anthropicTurn(step, step % 3 ? 2000 : NATIVE_FRAGMENT_CHARS + 1));
			// The in-place edits provider projections make to shared history objects.
			if (step % 5 === 2) {
				const message = history[history.length - 3];
				message.content = [...(message.content as unknown[]), { type: "text", text: "merged" }];
			}
			if (step % 7 === 3) {
				const block = (history[2].content as Array<Record<string, unknown>>)[0];
				block.text = `${block.text}!`;
			}
			if (step % 9 === 4) {
				const block = (history[0].content as Array<Record<string, unknown>>).at(-1);
				if (block) block.input = { ...(block.input as object), extra: step };
			}
			const messages = history.slice();
			moveAnthropicBreakpoint(messages);
			const body = anthropicBody(messages, tools);
			expect(await expectSameBytes(body)).toBe(JSON.stringify(body));
		}
	});

	test("Codex item fragments equal the previous per-item signature text", async () => {
		const input = Array.from({ length: 30 }, (_, i) =>
			responsesItems(i, i % 4 ? 300 : NATIVE_FRAGMENT_CHARS + 1),
		).flat();
		const values: unknown[] = [...input, undefined, () => 1, { text: AWKWARD_TEXT }];
		const encode = createRequestBodyEncoder();
		const texts = await encode.items(values);
		for (let i = 0; i < values.length; i++) {
			const legacy = await legacyStringifyRequestBody({ item: values[i] });
			expect(texts[i] === undefined ? "{}" : `{"item":${texts[i]}}`).toBe(legacy);
		}
		// The frame encoded after the signatures reuses the same element fragments.
		const body = { type: "response.create", ...responsesBody(input, 8) };
		expect(await encode(body)).toBe(await legacyStringifyRequestBody(body));
		const delta = { ...body, input: input.slice(-4), previous_response_id: "resp_1" };
		expect(await encode(delta)).toBe(await legacyStringifyRequestBody(delta));
	});
});

describe("real provider bodies encode to the previous encoder's bytes", () => {
	const restores: Array<() => void> = [];
	afterEach(() => {
		for (const restore of restores.splice(0)) restore();
	});

	/** Every body a provider encodes is checked against the oracle at encode time. */
	function checkEveryEncode(): { count: () => number } {
		let count = 0;
		const realStringify = requestJson.stringifyRequestBody;
		const realCreate = requestJson.createRequestBodyEncoder;
		const stringify = spyOn(requestJson, "stringifyRequestBody").mockImplementation(
			async (body, signal) => {
				const expected = await legacyStringifyRequestBody(body);
				const text = await realStringify(body, signal);
				expect(text).toBe(expected);
				count++;
				return text;
			},
		);
		const create = spyOn(requestJson, "createRequestBodyEncoder").mockImplementation(
			(transform) => {
				const real = realCreate(transform);
				const legacy = createLegacyRequestBodyEncoder(transform);
				return Object.assign(
					async (body: Record<string, unknown>, signal?: AbortSignal) => {
						const expected = await legacy(body);
						const text = await real(body, signal);
						expect(text).toBe(expected);
						count++;
						return text;
					},
					{ items: real.items },
				);
			},
		);
		restores.push(
			() => stringify.mockRestore(),
			() => create.mockRestore(),
		);
		return { count: () => count };
	}

	function rows(turns: number): DbMessage[] {
		const result: DbMessage[] = [
			{
				id: "input",
				role: "user",
				messageUuid: null,
				parentToolUseId: null,
				contentText: `start ${AWKWARD_TEXT}`,
				contentJson: [{ type: "text", text: `start ${AWKWARD_TEXT}` }],
			},
		];
		for (let i = 0; i < turns; i++) {
			const id = `toolu_${i}`;
			const output = i % 4 === 1 ? payload(NATIVE_FRAGMENT_CHARS + 1, i) : payload(900 + i, i);
			result.push({
				id: `assistant-${i}`,
				role: "assistant",
				messageUuid: null,
				parentToolUseId: null,
				contentText: `step ${i}`,
				contentJson: [
					{ type: "text", text: `step ${i} ${i % 3 ? "" : AWKWARD_TEXT}` },
					{ type: "tool_use", id, name: "Read", input: { file_path: `/repo/${i}.ts` } },
				],
				toolCalls: [
					{
						toolUseId: id,
						toolName: "Read",
						inputJson: { file_path: `/repo/${i}.ts` },
						outputJson: encodeToolOutput(output),
						status: "success",
					},
				],
			});
		}
		return result;
	}

	test("Anthropic, OpenAI, Gemini and Gemini Interactions across growing steps", async () => {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
			init?.signal?.throwIfAborted();
			return new Response("stub upstream", { status: 400 });
		}) as unknown as typeof fetch;
		restores.push(() => {
			globalThis.fetch = originalFetch;
		});
		const checked = checkEveryEncode();
		const config = {
			id: "request-json-bytes",
			name: "Request JSON bytes",
			prefix: "request-json-bytes",
			apiKey: "unused",
			baseUrl: "https://example.invalid/v1",
			defaultModel: "gpt-5.5",
		};
		const clients: Array<[ProviderAdapter, string]> = [
			[new AnthropicProvider({ ...config, officialApi: true }), "claude-opus-5"],
			[new AnthropicProvider({ ...config, officialApi: false }), "claude-opus-5"],
			[new OpenAIProvider({ ...config, apiMode: "responses" }), "gpt-5.5"],
			[new OpenAIProvider({ ...config, apiMode: "completions" }), "gpt-5.5"],
			[new GeminiProvider(config), "gemini-2.5-pro"],
			[new GeminiInteractionsProvider(config), "gemini-2.5-pro"],
		];
		for (const [provider, model] of clients) {
			for (const turns of [6, 7, 9]) {
				const { history } = await buildAdapterHistory(provider, rows(turns), {
					provider: "test",
					model,
				});
				provider.injectSystemPrompt(history, `baseline ${AWKWARD_TEXT}`, model);
				try {
					for await (const _event of provider.chat({
						conversationId: "bytes",
						content: "",
						model,
						cwd: ".",
						history,
						tools: [],
						toolResults: [],
						signal: new AbortController().signal,
						requestDump: new ApiRequestDumpCollector(),
						onInputCharacters: () => {},
					})) {
						/* the stub upstream fails the request after its body was encoded */
					}
				} catch {
					// Expected: the stub answers 400. Only the encoded bytes matter here.
				}
			}
		}
		expect(checked.count()).toBeGreaterThanOrEqual(clients.length * 3);
	}, 30_000);
});
