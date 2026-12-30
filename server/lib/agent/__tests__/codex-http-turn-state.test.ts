/**
 * HTTP codex transport turn-state parity: codex-rs replays the
 * `x-codex-turn-state` token (handed back on a turn's first response) as a
 * request header on every later request of that same turn — here the
 * strip-and-retry attempts inside one chat call. The token is per-turn, so
 * it must never leak into the next independent request.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { setOutboundFetchOverrideForTest } from "../../net/outbound-fetch";
import { __resetProviderAddressesForTests } from "../backup-address";
import { CodexProvider } from "../codex-provider";
import { OpenAIProvider } from "../openai-provider";
import { resetUnsupportedParameterMemory } from "../unsupported-parameter-fallback";

type Captured = {
	url: string;
	headers: Partial<Record<string, string>>;
	body: Record<string, unknown>;
};

function makeProvider(
	overrides: Partial<ConstructorParameters<typeof OpenAIProvider>[0]> = {},
): OpenAIProvider {
	return new OpenAIProvider({
		id: "codex",
		name: "Codex",
		prefix: "codex",
		apiKey: "sk-test-key",
		baseUrl: "https://chatgpt.com/backend-api/codex",
		defaultModel: "gpt-6.1-sol",
		apiMode: "codex",
		userAgentMode: "codex",
		codexWebSearch: false,
		codexImageGeneration: false,
		...overrides,
		// test config subset
	} as any);
}

function headersOf(init?: RequestInit): Record<string, string> {
	const headers: Record<string, string> = {};
	const raw = init?.headers;
	if (raw instanceof Headers) {
		raw.forEach((v, k) => {
			headers[k.toLowerCase()] = v;
		});
	} else if (Array.isArray(raw)) {
		for (const [k, v] of raw) headers[String(k).toLowerCase()] = String(v);
	} else {
		for (const [k, v] of Object.entries((raw ?? {}) as Record<string, string>)) {
			headers[k.toLowerCase()] = v;
		}
	}
	return headers;
}

function sseResponse(extraHeaders: Record<string, string> = {}): Response {
	const sse = 'data: {"type":"response.completed","response":{"output":[]}}\n\n';
	return new Response(sse, {
		status: 200,
		headers: { "content-type": "text/event-stream", ...extraHeaders },
	});
}

const genMeta = (p: OpenAIProvider) =>
	p.generateWithMeta("hello", "codex:gpt-6.1-sol", "You are a title generator.", {
		reasoningEffort: "high",
	});

function mockFailover(...responses: Response[]) {
	const requests: Captured[] = [];
	setOutboundFetchOverrideForTest(async (input, init) => {
		requests.push({
			url: String(input),
			headers: headersOf(init),
			body: JSON.parse(String(init?.body)),
		});
		const response = responses.shift();
		if (!response) throw new Error("Unexpected extra request");
		return response;
	});
	const provider = makeProvider({
		baseUrl: "https://relay.invalid/main",
		backupBaseUrls: ["https://relay.invalid/backup"],
		// Skip direct TCP probes; the outbound fetch above is entirely in memory.
		proxy: { mode: "custom", url: "http://proxy.invalid" },
	});
	const routes = () =>
		requests.map(({ url, headers }) => [new URL(url).pathname, headers["x-codex-turn-state"]]);
	return { provider, requests, routes };
}

function rejectCacheKey(route: string) {
	return Response.json(
		{ error: { message: "Unsupported parameter: prompt_cache_key" } },
		{
			status: 400,
			headers: { "x-codex-turn-state": route },
		},
	);
}

afterEach(() => {
	setOutboundFetchOverrideForTest(null);
	__resetProviderAddressesForTests();
	resetUnsupportedParameterMemory();
});

describe("codex HTTP turn-state", () => {
	test("pool assertion refresh keeps routing only for the same agent identity and task", async () => {
		const provider = new CodexProvider({ useWebSocket: false });
		const credential = {
			id: "account",
			authMode: "agent_identity",
			agentRuntimeId: "runtime",
			taskId: "task",
			agentPrivateKey: "fixture-key",
		};
		let sequence = 0;
		Object.assign(provider, {
			manager: {
				acquireContext: async () => ({
					credential,
					id: credential.id,
					token: "",
					authorization: `AgentAssertion signed-${++sequence}`,
				}),
				countAvailable: () => 1,
				refreshUsageOnUseIfNeeded: async () => {},
				reportSuccess: () => {},
			},
		});
		const codexHttpTurn = {};
		const requests: Captured["headers"][] = [];
		const realFetch = globalThis.fetch;
		globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
			requests.push(headersOf(init));
			return sseResponse({ "x-codex-turn-state": `route-${requests.length}` });
		}) as typeof fetch;
		const chat = async () => {
			for await (const _ of provider.chat({
				codexHttpTurn,
				turnId: "turn",
				conversationId: "thread",
				model: "codex:gpt-5.5",
				cwd: ".",
				content: "continue",
				history: [],
				tools: [],
				toolResults: [],
				signal: new AbortController().signal,
			})) {
				/* consume */
			}
		};
		try {
			await chat();
			await chat();
			credential.taskId = "task-2";
			await chat();
			credential.agentRuntimeId = "runtime-2";
			await chat();
			credential.agentPrivateKey = "fixture-key-2";
			await chat();
			credential.id = "other-account";
			await chat();
			expect(requests.map((r) => r.authorization)).toEqual(
				Array.from({ length: 6 }, (_, i) => `AgentAssertion signed-${i + 1}`),
			);
			expect(requests.map((r) => r["x-codex-turn-state"])).toEqual([
				undefined,
				"route-1",
				undefined,
				undefined,
				undefined,
				undefined,
			]);
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	test("replays the first route across HTTP tool calls only for the same upstream turn", async () => {
		const requests: Captured[] = [];
		const realFetch = globalThis.fetch;
		const call = { type: "function_call", call_id: "call-1", name: "Read", arguments: "{}" };
		globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
			requests.push({
				url: String(input),
				headers: headersOf(init),
				body: JSON.parse(String(init?.body)),
			});
			if (requests.length !== 1) return sseResponse({ "x-codex-turn-state": "route-B" });
			const events = [
				{ type: "response.output_item.added", output_index: 0, item: { ...call, arguments: "" } },
				{ type: "response.output_item.done", output_index: 0, item: call },
				{ type: "response.completed", response: { output: [call] } },
			];
			return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
				headers: { "content-type": "text/event-stream", "x-codex-turn-state": "route-A" },
			});
		}) as typeof fetch;
		const codexHttpTurn = {};
		const chat = async (
			overrides: Partial<Parameters<OpenAIProvider["chat"]>[0]> = {},
			provider = makeProvider(),
		) => {
			const events = [];
			for await (const event of provider.chat({
				codexHttpTurn,
				conversationId: "thread",
				turnId: "turn-A",
				model: "codex:gpt-6.1-sol",
				cwd: process.cwd(),
				history: [],
				content: "hello",
				tools: [],
				toolResults: [],
				signal: new AbortController().signal,
				...overrides,
			}))
				events.push(event);
			return events;
		};
		try {
			const first = await chat();
			expect(first.some((event) => event.toolUseChunk?.name === "Read")).toBe(true);
			const result = { type: "function_call_output", call_id: call.call_id, output: "result" };
			await chat({ content: "", history: [call], toolResults: [result] });
			expect(requests[1].body.input).toContainEqual(result);
			await chat({ textOnly: true });
			await chat({ replay: {}, additionalMessages: [{ role: "user", content: "suffix" }] });
			await chat();
			expect(requests.map((r) => r.headers["x-codex-turn-state"])).toEqual([
				undefined,
				"route-A",
				undefined,
				undefined,
				"route-A",
			]);
			const isolated = async (...args: Parameters<typeof chat>) => {
				await chat(...args);
				expect(requests.at(-1)?.headers["x-codex-turn-state"]).toBeUndefined();
				await chat(); // restore the baseline before changing one field at a time
			};
			await isolated({ turnId: "turn-B" });
			await isolated({ codexHttpTurn: {} });
			await isolated({ codexSessionId: "other" });
			await isolated({ conversationId: "other", codexSessionId: "thread" });
			await isolated({}, makeProvider({ apiKey: "other" }));
			// A user-configured assertion is not a trusted pool identity.
			await chat({}, makeProvider({ authorizationHeader: "AgentAssertion custom-1" }));
			await isolated({}, makeProvider({ authorizationHeader: "AgentAssertion custom-2" }));
			await isolated({}, makeProvider({ codexCredentialId: "other" }));
			await isolated({}, makeProvider({ baseUrl: "https://other.invalid" }));
			const relay = makeProvider();
			relay.setReasoningSourceOverride("other");
			await isolated({}, relay);
			await isolated({ resetUpstreamSession: true });
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	test("chat retries and continuations replay only the selected address's first token", async () => {
		const { provider, requests, routes } = mockFailover(
			sseResponse({ "x-codex-turn-state": "main" }),
			new Response(null, { status: 502 }),
			rejectCacheKey("backup"),
			sseResponse({ "x-codex-turn-state": "later" }),
			new Response(null, { status: 504 }),
			sseResponse(),
		);
		const params = {
			codexHttpTurn: {},
			conversationId: "thread",
			turnId: "turn",
			model: "codex:gpt-6.1-sol",
			cwd: ".",
			history: [],
			content: "continue",
			tools: [],
			toolResults: [],
			signal: new AbortController().signal,
		};
		for (let i = 0; i < 3; i++) await Array.fromAsync(provider.chat(params));
		expect(requests[2].body.prompt_cache_key).toBe("thread");
		expect(requests[3].body.prompt_cache_key).toBeUndefined();
		expect(routes()).toEqual([
			["/main/responses", undefined],
			["/main/responses", "main"],
			["/backup/responses", undefined],
			["/backup/responses", "backup"],
			["/backup/responses", "backup"],
			["/main/responses", "main"],
		]);
	});

	test.each(["generateWithMeta", "generateWithHistoryWithMeta"] as const)(
		"%s does not send the main token when the retry fails over",
		async (method) => {
			const { provider, routes } = mockFailover(
				rejectCacheKey("main"),
				new Response(null, { status: 502 }),
				sseResponse(),
			);
			if (method === "generateWithMeta") await genMeta(provider);
			else await provider.generateWithHistoryWithMeta("Title", "hello", "codex:gpt-6.1-sol");
			expect(routes()).toEqual([
				["/main/responses", undefined],
				["/main/responses", "main"],
				["/backup/responses", undefined],
			]);
		},
	);

	test("replays a captured x-codex-turn-state on the same-turn retry", async () => {
		const provider = makeProvider();
		const requests: Captured[] = [];
		const realFetch = globalThis.fetch;
		globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
			requests.push({
				url: String(input),
				headers: headersOf(init),
				body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
			});
			if (requests.length === 1) {
				// Reject an optional field so the transport strips it and retries —
				// the retry is a later request of the SAME turn and must carry the
				// token this response hands back.
				return new Response(
					JSON.stringify({
						error: {
							message: "Unsupported parameter: prompt_cache_key",
							type: "invalid_request_error",
						},
					}),
					{
						status: 400,
						headers: { "content-type": "application/json", "x-codex-turn-state": "ts-123" },
					},
				);
			}
			return sseResponse();
			// fetch stub
		}) as any;

		try {
			await genMeta(provider);
		} finally {
			globalThis.fetch = realFetch;
		}

		expect(requests.length).toBe(2);
		// The turn's first request cannot carry a token it does not have yet.
		expect(requests[0].headers["x-codex-turn-state"]).toBeUndefined();
		// The retry came from the unsupported-parameter fallback (the rejected
		// field is stripped before re-sending).
		expect(requests[1].body.prompt_cache_key).toBeUndefined();
		expect(requests[1].headers["x-codex-turn-state"]).toBe("ts-123");
	});

	test("never leaks the token into the next turn", async () => {
		const provider = makeProvider();
		const requests: Captured[] = [];
		const realFetch = globalThis.fetch;
		globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
			requests.push({
				url: String(input),
				headers: headersOf(init),
				body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
			});
			return sseResponse({ "x-codex-turn-state": "ts-per-turn" });
			// fetch stub
		}) as any;

		try {
			await genMeta(provider);
			await genMeta(provider);
		} finally {
			globalThis.fetch = realFetch;
		}

		expect(requests.length).toBe(2);
		// Each chat call is its own turn: the second call's first request starts
		// clean even though the previous turn's response carried a token.
		expect(requests[1].headers["x-codex-turn-state"]).toBeUndefined();
	});
});
