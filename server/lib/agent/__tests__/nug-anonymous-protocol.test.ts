import { describe, expect, test } from "bun:test";
import { setOutboundFetchOverrideForTest } from "../../net/outbound-fetch";
import { setNugCachedModels } from "../../nug-model-cache";
import {
	forgetCachedPrefixAnchor,
	rememberCachedPrefixAnchor,
	runCachedPrefixFork,
} from "../cached-prefix-fork";
import { NugProvider } from "../nug-provider";
import type { ChatParams, DbMessage, ParsedStreamEvent } from "../provider";

let nextId = 0;
function fixture(channelType = "anonymous") {
	const id = `nug-anonymous-protocol-${nextId++}`;
	const model = "nug:anonymous:model";
	const setChannelType = (value: string, channel = "anonymous", routed = "model") =>
		setNugCachedModels(id, [{ id: "anonymous:model", channel, channelType: value, model: routed }]);
	setChannelType(channelType);
	const provider = new NugProvider({
		id,
		name: "Anonymous protocol test",
		prefix: "nug",
		apiKey: "test-key",
		baseUrl: "https://gateway.example.test",
		defaultModel: "anonymous:model",
	});
	return { provider, model, setChannelType };
}

const userRow: DbMessage = {
	id: "user-1",
	role: "user",
	contentJson: [{ type: "text", text: "hello" }],
	contentText: "hello",
	parentToolUseId: null,
	messageUuid: null,
};

const protocolError =
	/NUG protocol configuration error: unsupported channelType.*Refresh the model catalog and check gateway\/client protocol compatibility/;

describe("NUG anonymous protocol rejection", () => {
	test("preparation rejects unsupported channels repeatedly", () => {
		const { provider, model } = fixture();
		expect(() => provider.prepareForModel(model)).toThrow(protocolError);
		expect(() => provider.prepareForModel(model)).toThrow(protocolError);
	});

	test("history rejects instead of returning an empty history", async () => {
		const { provider, model } = fixture();
		await expect(provider.buildHistory([], model)).rejects.toThrow(protocolError);
	});

	test("chat rejects on its first event without changing history or starting a request", async () => {
		const { provider, model } = fixture();
		const history = [{ role: "user", content: "retained history" }];
		let started = false;
		const stream = provider.chat({
			conversationId: "anonymous-test",
			content: "hello",
			model,
			cwd: ".",
			history,
			tools: [],
			toolResults: [],
			signal: new AbortController().signal,
			onRequestStart: () => {
				started = true;
			},
		});
		await expect(stream.next()).rejects.toThrow(protocolError);
		expect(started).toBe(false);
		expect(history).toEqual([{ role: "user", content: "retained history" }]);
	});

	test("all auxiliary generation methods reject instead of returning empty output", async () => {
		const { provider, model } = fixture();
		await expect(provider.generate("hello", model)).rejects.toThrow(protocolError);
		await expect(provider.generateWithMeta("hello", model)).rejects.toThrow(protocolError);
		await expect(provider.generateWithHistory("system", "hello", model)).rejects.toThrow(
			protocolError,
		);
		await expect(provider.generateWithHistoryWithMeta("system", "hello", model)).rejects.toThrow(
			protocolError,
		);
	});

	test("history mutation rejects repeatedly rather than caching a failed delegate", async () => {
		const { provider, model } = fixture();
		const history: unknown[] = [];
		for (let attempt = 0; attempt < 2; attempt++) {
			expect(() => provider.injectSystemPrompt(history, "system", model)).toThrow(protocolError);
			await expect(provider.buildHistory([userRow], model)).rejects.toThrow(protocolError);
		}
		expect(history).toEqual([]);
	});

	test("catalog changes cannot reuse a stale supported delegate for the same routed model", async () => {
		const { provider, model, setChannelType } = fixture("anthropic");
		provider.prepareForModel(model);
		setChannelType("unsupported");
		for (let attempt = 0; attempt < 2; attempt++) {
			await expect(provider.buildHistory([userRow], model)).rejects.toThrow(protocolError);
		}
		setChannelType("anthropic");
		const { history } = await provider.buildHistory([userRow], model);
		expect(history.length).toBeGreaterThan(0);
	});

	for (const channel of ["openai", "anthropic"]) {
		test(`${channel} gateway replay rejects a partial summary at EOF`, async () => {
			const { provider, model } = fixture(channel);
			const id = `partial-${channel}`;
			const anchor = rememberCachedPrefixAnchor(
				id,
				provider,
				{
					model,
					conversationId: id,
					cwd: ".",
					content: "parent",
					history: [],
					tools: [],
					toolResults: [],
				},
				"nug",
			);
			const frame =
				channel === "openai"
					? { choices: [{ delta: { content: "partial" } }] }
					: {
							type: "content_block_delta",
							index: 0,
							delta: { type: "text_delta", text: "partial" },
						};
			let tail = "";
			setOutboundFetchOverrideForTest(
				async () =>
					new Response(`data: ${JSON.stringify(frame)}\n\n${tail}`, {
						headers: { "content-type": "text/event-stream" },
					}),
			);
			try {
				const run = () =>
					runCachedPrefixFork({
						narratorId: id,
						anchor,
						kind: "compact",
						prompt: "summarize",
						recordApiRequest: false,
					});
				await expect(run()).rejects.toThrow("disconnected before completion");
				tail =
					channel === "openai"
						? 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'
						: 'data: {"type":"message_stop"}\n\n';
				expect((await run()).text).toBe("partial");
			} finally {
				forgetCachedPrefixAnchor(id);
				setOutboundFetchOverrideForTest(null);
			}
		});
	}
	test("replay verifies the original channel and protocol without changing shared images or active route", async () => {
		const { provider, model, setChannelType } = fixture("openai");
		const url = "data:image/png;base64,Y2FjaGVkLWltYWdl";
		const image = Object.freeze({ type: "image_url", image_url: Object.freeze({ url }) });
		const params: ChatParams = {
			conversationId: "original",
			model,
			content: "hello",
			cwd: ".",
			history: [{ role: "user", content: [image] }],
			tools: [],
			toolResults: [],
			signal: new AbortController().signal,
		};
		const requests: string[] = [];
		setOutboundFetchOverrideForTest(async (_input, init) => {
			const request = String(init?.body);
			requests.push(request);
			const ref = JSON.parse(request).messages[0].content[0].imageRef;
			expect(ref).toStartWith("sha256:");
			return new Response(
				`event: imageCacheAckEvent\ndata: ${JSON.stringify({ refs: [ref] })}\n\ndata: [DONE]\n\n`,
				{
					headers: { "content-type": "text/event-stream" },
				},
			);
		});
		try {
			let validateCredential: (() => boolean) | undefined;
			for await (const _ of provider.chat({
				...params,
				onRequestStart: (info) => {
					validateCredential = info?.validateCredential;
				},
			})) {
			}
			provider.prepareForModel("nug:anthropic:other");
			expect(validateCredential?.()).toBe(true);
			const replay: ChatParams = {
				...params,
				conversationId: "separate",
				transportSessionKey: "separate",
				promptCacheKey: params.conversationId,
				textOnly: true,
				replay: { validateCredential },
				additionalMessages: [{ role: "user", content: "replay question" }],
			};
			for await (const _ of provider.chat(replay)) {
			}
			expect(provider.getActiveReasoningSource()).toBe("nug:anthropic");
			expect(requests[0]).toContain(url);
			expect(requests[1]).not.toContain(url);
			expect(JSON.parse(requests[1]).messages.at(-1)).toEqual(replay.additionalMessages?.[0]);
			expect(JSON.parse(requests[1]).prompt_cache_key).toBe(params.conversationId);
			expect(image.image_url.url).toBe(url);
			expect(image).not.toHaveProperty("imageRef");
			for (const [type, channel, routed] of [
				["responses"],
				["openai", "other"],
				["openai", "anonymous", "other"],
			]) {
				setChannelType(type, channel, routed);
				expect(validateCredential?.()).toBe(false);
				await expect(provider.chat(replay).next()).rejects.toThrow("parent route changed");
			}
			expect(requests).toHaveLength(2);
		} finally {
			setOutboundFetchOverrideForTest(null);
		}
	});

	test("anonymous channel delegates real requests and trailing gateway measurements", async () => {
		const { provider, model } = fixture("anthropic");
		const savedFetch = globalThis.fetch;
		const requests: Request[] = [];
		let started = 0;
		const sse = [
			{
				type: "message_start",
				message: {
					id: "anonymous-message",
					content: [],
					usage: { input_tokens: 0, output_tokens: 0 },
				},
			},
			{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
			{
				type: "content_block_delta",
				index: 0,
				delta: { type: "text_delta", text: "Anonymous response." },
			},
			{ type: "content_block_stop", index: 0 },
			{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 0 } },
			{ type: "message_stop" },
			{ type: "contextUsageEvent", contextUsagePercentage: 42 },
		]
			.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
			.join("");
		try {
			globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
				requests.push(new Request(input, init));
				return new Response(sse, { headers: { "content-type": "text/event-stream" } });
			}) as typeof fetch;
			const events: ParsedStreamEvent[] = [];
			for await (const event of provider.chat({
				conversationId: "anonymous-delegate-test",
				content: "hello",
				model,
				cwd: ".",
				history: [],
				tools: [],
				toolResults: [],
				signal: new AbortController().signal,
				onRequestStart: () => {
					started++;
				},
			})) {
				events.push(event);
			}
			expect(requests).toHaveLength(1);
			const request = requests[0];
			expect(request.url).toBe("https://gateway.example.test/v1/anthropic/messages");
			expect((await request.json()).model).toBe("anonymous:model");
			expect(request.headers.get("X-NUG-Model-Hash")).toBeTruthy();
			expect(started).toBe(1);
			expect(events.map((event) => event.text ?? "").join("")).toBe("Anonymous response.");
			expect(
				events.find((event) => event.contextUsagePercentage != null)?.contextUsagePercentage,
			).toBe(42);
		} finally {
			globalThis.fetch = savedFetch;
		}
	});

	for (const channelType of ["anthropic", "openai", "codex", "responses"]) {
		test(`supported ${channelType} protocol still prepares and builds nonempty history`, async () => {
			const { provider, model } = fixture(channelType);
			provider.prepareForModel(model);
			const { history } = await provider.buildHistory([userRow], model);
			expect(history.length).toBeGreaterThan(0);
		});
	}
});
