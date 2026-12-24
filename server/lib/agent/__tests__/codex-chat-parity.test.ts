/**
 * The Codex HTTP chat path (provider.chat) must present the same client shape as
 * the WebSocket transport and the one-shot utility calls. It previously set only
 * `prompt_cache_key` + `parallel_tool_calls: true` and built its own reasoning
 * block, so a relay that fingerprints request shape saw three different clients
 * depending on which NarraFork path issued the call.
 *
 * Locks the outbound HTTP chat request against the shared stable contract.
 */
import { describe, expect, test } from "bun:test";
import { narratorCodexLineage, narratorPromptCacheKey } from "../../narrator-utils";
import { ORIGINATOR, ORIGINATOR_CODEX } from "../../user-agent";
import {
	buildCachedPrefixForkParams,
	forgetCachedPrefixAnchor,
	rememberCachedPrefixAnchor,
} from "../cached-prefix-fork";
import { CodexProvider } from "../codex-provider";
import type { CodexRequestLineage } from "../codex-request";
import { OpenAIProvider } from "../openai-provider";
import type { ChatParams } from "../provider";
import { resetUnsupportedParameterMemory } from "../unsupported-parameter-fallback";

type Captured = { url: string; headers: Record<string, string>; body: Record<string, unknown> };

async function captureChat(
	overrides: {
		reasoningEffort?: "none" | "low" | "medium" | "high" | "xhigh" | "max";
		userAgentMode?: "narrafork" | "claude-code" | "codex" | "custom";
		apiMode?: "codex" | "responses";
		extraHeaders?: Record<string, string>;
		turnId?: string;
		rootTurnId?: string;
		promptCacheKey?: string;
		codexLineage?: CodexRequestLineage;
		params?: ChatParams;
		rejectServiceTier?: boolean;
	} = {},
): Promise<Captured> {
	const provider = new OpenAIProvider({
		id: "codex",
		name: "Codex",
		prefix: "codex",
		apiKey: "sk-test-key",
		baseUrl: "https://chatgpt.com/backend-api/codex",
		defaultModel: "gpt-5.3-codex",
		apiMode: overrides.apiMode ?? "codex",
		// Match codexFingerprintConfig() used by the built-in CodexProvider.
		userAgentMode: overrides.userAgentMode ?? "codex",
		extraHeaders: overrides.extraHeaders,
		// test config subset
	} as any);

	let captured: Captured | undefined;
	const realFetch = globalThis.fetch;
	globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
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
		captured = {
			url: String(input),
			headers,
			body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
		};
		if (overrides.rejectServiceTier && captured.body.service_tier) {
			return new Response('{"detail":"Unsupported parameter: service_tier"}', { status: 400 });
		}
		const sse = 'data: {"type":"response.completed","response":{"output":[]}}\n\n';
		return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
		// fetch stub
	}) as any;

	try {
		for await (const _event of provider.chat({
			conversationId: "conv-http-1",
			content: "hello",
			model: "codex:gpt-5.3-codex",
			cwd: process.cwd(),
			history: [],
			tools: [],
			toolResults: [],
			signal: new AbortController().signal,
			reasoningEffort: overrides.reasoningEffort ?? "high",
			turnId: overrides.turnId,
			rootTurnId: overrides.rootTurnId,
			promptCacheKey: overrides.promptCacheKey,
			codexLineage: overrides.codexLineage,
			...overrides.params,
		})) {
			// Drain the stream so the request completes.
		}
	} finally {
		globalThis.fetch = realFetch;
	}

	if (!captured) throw new Error("no request captured");
	return captured;
}

describe("codex HTTP chat request parity", () => {
	test("HTTP and WebSocket send the same speed tier without changing reasoning effort", async () => {
		const provider = new CodexProvider({ useWebSocket: true });
		for (const serviceTier of [undefined, "priority", "ultrafast"]) {
			const params: ChatParams = {
				model: "codex:gpt-6.2-astra",
				conversationId: "speed-test",
				content: "hello",
				cwd: process.cwd(),
				history: [],
				tools: [],
				toolResults: [],
				signal: new AbortController().signal,
				reasoningEffort: "high",
				serviceTier,
			};
			const http = await captureChat({ params });
			expect(http.headers["x-codex-routing-hint"]).toBe(
				serviceTier ? `model=gpt-6.2-astra;tier=${serviceTier}` : "model=gpt-6.2-astra",
			);
			const ws = (
				provider as unknown as {
					buildResponsesWebSocketRequest(params: ChatParams): Record<string, unknown>;
				}
			).buildResponsesWebSocketRequest(params);
			for (const body of [http.body, ws]) {
				expect(body.service_tier).toBe(serviceTier);
				expect(body.reasoning).toMatchObject({ effort: "high" });
			}
		}
	});
	test("a rejected tier is stripped from both the body and routing hint on retry", async () => {
		try {
			const { headers, body } = await captureChat({
				rejectServiceTier: true,
				params: {
					model: "codex:gpt-6.2-sol",
					conversationId: "tier-retry",
					content: "hello",
					cwd: ".",
					history: [],
					tools: [],
					toolResults: [],
					signal: new AbortController().signal,
					serviceTier: "ultrafast",
				},
			});
			expect(body).not.toHaveProperty("service_tier");
			expect(headers["x-codex-routing-hint"]).toBe("model=gpt-6.2-sol");
		} finally {
			resetUnsupportedParameterMemory();
		}
	});

	test("sends the stable managed Codex client headers", async () => {
		const req = await captureChat();

		expect(req.headers.originator).toBe(ORIGINATOR_CODEX);
		// Official /responses never projects the installation id onto a header.
		expect(req.headers["x-codex-installation-id"]).toBeUndefined();
		expect(req.headers["user-agent"]).toMatch(new RegExp(`^${ORIGINATOR_CODEX}/[^ ]+ `));
		// The Codex Responses transport is always streamed.
		expect(req.headers.accept).toBe("text/event-stream");
	});

	/**
	 * User-reported bug lock: selecting NarraFork UA on the Codex provider must
	 * change both identity headers, not just User-Agent. originator is what
	 * request dumps and relays surface first.
	 */
	test("NarraFork UA mode presents NarraFork on User-Agent and originator", async () => {
		const req = await captureChat({ userAgentMode: "narrafork" });

		expect(req.headers.originator).toBe(ORIGINATOR);
		expect(req.headers["user-agent"]).toMatch(new RegExp(`^${ORIGINATOR}/[^ ]+ `));
		expect(req.headers["user-agent"]).not.toMatch(/^codex-tui\//);
		// Protocol identity fields still travel in the body; only the presented
		// client name changes. No direct installation-id header.
		expect(req.headers["x-codex-installation-id"]).toBeUndefined();
	});

	test("does not claim the responses-lite contract while sending a non-lite body", async () => {
		const req = await captureChat();

		expect(req.headers["x-openai-internal-codex-responses-lite"]).toBeUndefined();
		expect(req.body.tools).toBeDefined();
		expect(req.body).not.toHaveProperty("instructions");
		expect((req.body.input as unknown[])[0]).toMatchObject({
			role: "developer",
			content: [{ type: "input_text", text: expect.stringContaining("NarraFork Narrator") }],
		});
	});

	test("correlates the conversation identity across headers and body", async () => {
		const req = await captureChat();
		const clientMetadata = req.body.client_metadata as Record<string, string>;

		expect(req.headers["session-id"]).toBe("conv-http-1");
		expect(req.headers["thread-id"]).toBe("conv-http-1");
		expect(req.body.prompt_cache_key).toBe("conv-http-1");
		expect(clientMetadata.session_id).toBe("conv-http-1");
		expect(clientMetadata.thread_id).toBe("conv-http-1");
		// The real client uses the hyphenated key here and carries it ONLY in
		// client_metadata — never as a matching direct header.
		expect(clientMetadata["x-codex-installation-id"]).toBeTruthy();
		expect(req.headers["x-codex-installation-id"]).toBeUndefined();
	});

	test("sends the same stable body fields as the WebSocket and utility paths", async () => {
		const req = await captureChat();

		expect(req.body.tool_choice).toBe("auto");
		// Parallel tool calls stay on outside the responses-lite contract.
		expect(req.body.parallel_tool_calls).toBe(true);
		// No reasoning.context: the real client only sends it in responses-lite
		// mode; the non-lite shape omits it so the server default applies.
		expect(req.body.reasoning).toEqual({ effort: "high", summary: "auto" });
		expect(req.body.include).toEqual(["reasoning.encrypted_content"]);
		expect(req.body.text).toEqual({ verbosity: "low" });
		expect(req.body.store).toBe(false);
		expect(req.body.stream).toBe(true);
	});

	test("normalizes the requested reasoning effort onto the Codex ladder", async () => {
		const req = await captureChat({ reasoningEffort: "medium" });

		expect(req.body.reasoning).toEqual({ effort: "medium", summary: "auto" });
	});

	test("sends the window identity and omits the turn-metadata blob", async () => {
		const req = await captureChat();
		const clientMetadata = req.body.client_metadata as Record<string, string>;

		expect(req.headers["x-codex-turn-metadata"]).toBeUndefined();
		// Window id is conversation-stable and mirrored between the direct
		// header and client_metadata, like the real client's compatibility
		// projection of CodexResponsesMetadata.
		expect(req.headers["x-codex-window-id"]).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
		);
		expect(clientMetadata["x-codex-window-id"]).toBe(req.headers["x-codex-window-id"]);
	});

	test("projects a spawned subagent into the root session with its own thread", async () => {
		const req = await captureChat({
			turnId: "turn-child",
			rootTurnId: "turn-root",
			codexLineage: {
				kind: "subagent",
				sessionId: "root-session",
				parentThreadId: "parent-thread",
				parentTurnId: "turn-parent",
				rootTurnId: "turn-root",
				agentName: "/root/worker",
			},
			extraHeaders: {
				originator: "operator-originator",
				"session-id": "operator-session",
				"thread-id": "operator-thread",
				"x-codex-turn-metadata": "operator-metadata",
			},
		});
		const metadata = req.body.client_metadata as Record<string, string>;
		const turn = JSON.parse(req.headers["x-codex-turn-metadata"] as string);

		expect(req.headers.originator).toBe("operator-originator");
		expect(metadata.originator).toBe("operator-originator");
		expect(req.headers["session-id"]).toBe("root-session");
		expect(req.headers["thread-id"]).toBe("conv-http-1");
		expect(req.headers["x-client-request-id"]).toBe("conv-http-1");
		expect(req.headers["x-openai-subagent"]).toBe("collab_spawn");
		expect(req.headers["x-codex-parent-thread-id"]).toBe("parent-thread");
		expect(req.body.prompt_cache_key).toBe("root-session");
		expect(metadata.session_id).toBe("root-session");
		expect(metadata.thread_id).toBe("conv-http-1");
		expect(metadata.turn_id).toBe("turn-child");
		expect(metadata["x-codex-parent-thread-id"]).toBe("parent-thread");
		expect(turn).toMatchObject({
			session_id: "root-session",
			thread_id: "conv-http-1",
			turn_id: "turn-child",
			parent_thread_id: "parent-thread",
			parent_turn_id: "turn-parent",
			root_turn_id: "turn-root",
			request_kind: "turn",
			subagent_kind: "thread_spawn",
			thread_source: "subagent",
			agent_name: "/root/worker",
		});
		expect(turn).not.toHaveProperty("workspaces");
		expect(turn).not.toHaveProperty("sandbox");
	});

	test("normalizes mixed-case operator originator into both HTTP header and body", async () => {
		const req = await captureChat({
			extraHeaders: { Originator: "operator-mixed-case" },
		});

		expect(req.headers.originator).toBe("operator-mixed-case");
		expect(req.body.client_metadata).toMatchObject({ originator: "operator-mixed-case" });
	});

	test("routes replay as a side thread without reusing the parent body session", async () => {
		const provider = new CodexProvider();
		const id = "compact-parent-test";
		const anchor = rememberCachedPrefixAnchor(
			id,
			provider,
			{
				conversationId: "conv-http-1",
				content: "hello",
				model: "codex:gpt-5.3-codex",
				cwd: process.cwd(),
				history: [],
				tools: [],
				toolResults: [],
			},
			"codex",
			"cred-test",
		);
		forgetCachedPrefixAnchor(id);
		const params = buildCachedPrefixForkParams(anchor, {
			prompt: "Summarize",
			transportSessionKey: "replay-session",
			signal: new AbortController().signal,
		});
		const req = await captureChat({ params });
		const metadata = req.body.client_metadata as Record<string, string>;

		expect(req.headers["session-id"]).toBe("conv-http-1");
		expect(req.headers["thread-id"]).toBe("replay-session");
		expect(req.body.prompt_cache_key).toBe("conv-http-1");
		expect(metadata).toMatchObject({
			session_id: "replay-session",
			thread_id: "replay-session",
			turn_id: "replay-session",
			root_turn_id: "replay-session",
		});
	});

	test("a subagent replay shares the Codex root route but forks from the worker thread", async () => {
		const provider = new CodexProvider({ useWebSearch: true, useImageGeneration: true });
		const source: ChatParams = {
			model: "codex:gpt-5.3-codex",
			conversationId: "worker-thread",
			codexLineage: { kind: "subagent", sessionId: "root-session" },
			content: "hello",
			cwd: process.cwd(),
			history: [],
			tools: [],
			toolResults: [],
			signal: new AbortController().signal,
		};
		const live = await captureChat({ params: source });
		expect(live.body.prompt_cache_key).toBe("root-session");
		const id = "compact-worker-test";
		const anchor = rememberCachedPrefixAnchor(
			id,
			provider,
			{ ...source, tools: live.body.tools as unknown[] },
			"codex",
			"cred-test",
		);
		forgetCachedPrefixAnchor(id);
		const params = buildCachedPrefixForkParams(anchor, {
			prompt: "Summarize",
			transportSessionKey: "compact-session",
			signal: source.signal,
		});
		const http = await captureChat({ params });
		const ws = (
			provider as unknown as {
				buildResponsesWebSocketRequest(params: ChatParams): Record<string, unknown>;
			}
		).buildResponsesWebSocketRequest(params);
		expect(http.headers["session-id"]).toBe("root-session");
		expect(http.headers["thread-id"]).toBe("compact-session");
		expect(JSON.parse(http.headers["x-codex-turn-metadata"] as string)).toMatchObject({
			thread_source: "tui_side_chat",
			forked_from_thread_id: "worker-thread",
			session_id: "compact-session",
		});
		for (const body of [http.body, ws]) {
			expect(body.prompt_cache_key).toBe(live.body.prompt_cache_key);
			expect(body.tools).toEqual(live.body.tools);
			expect(body.tool_choice).toBe("none");
			expect(body.input).toEqual([
				...(live.body.input as unknown[]),
				{ role: "user", content: [{ type: "input_text", text: "Summarize" }] },
			]);
			expect(body.client_metadata).toMatchObject({
				session_id: "compact-session",
				thread_id: "compact-session",
			});
			expect(body.client_metadata).not.toHaveProperty("x-openai-subagent");
		}
		const generic = await captureChat({ params, apiMode: "responses" });
		expect(generic.body.prompt_cache_key).toBe("worker-thread");
	});

	test("legacy asides borrow the host cache without guessing a source thread", async () => {
		const aside = { isAskInPassing: true, traits: ["prompt-cache-key:host-session"] };
		const req = await captureChat({
			turnId: "legacy-aside-turn",
			promptCacheKey: narratorPromptCacheKey(aside),
			codexLineage: narratorCodexLineage(aside),
		});
		expect(req.headers["session-id"]).toBe("host-session");
		expect(req.body.prompt_cache_key).toBe("host-session");
		expect(req.body.client_metadata).toMatchObject({
			session_id: "conv-http-1",
			thread_id: "conv-http-1",
		});
		const turn = JSON.parse(req.headers["x-codex-turn-metadata"] as string);
		expect(turn.thread_source).toBe("tui_side_chat");
		expect(turn).not.toHaveProperty("forked_from_thread_id");
	});

	test("does not project Codex lineage into another Responses provider", async () => {
		const req = await captureChat({
			apiMode: "responses",
			turnId: "turn-child",
			rootTurnId: "turn-root",
			codexLineage: {
				kind: "subagent",
				sessionId: "root-session",
				parentThreadId: "parent-thread",
				parentTurnId: "turn-parent",
				rootTurnId: "turn-root",
			},
		});

		expect(req.body.prompt_cache_key).toBe("conv-http-1");
		expect(req.headers["x-openai-subagent"]).toBeUndefined();
		expect(req.headers["x-codex-parent-thread-id"]).toBeUndefined();
		expect(req.headers["x-codex-turn-metadata"]).toBeUndefined();
	});

	test("keeps generic and Codex aside cache ancestry independent", async () => {
		const lineage: CodexRequestLineage = {
			kind: "side",
			sessionId: "codex-root",
			forkedFromThreadId: "child-thread",
		};
		const codex = await captureChat({
			promptCacheKey: "child-cache",
			codexLineage: lineage,
		});
		const responses = await captureChat({
			apiMode: "responses",
			promptCacheKey: "child-cache",
			codexLineage: lineage,
		});

		expect(codex.body.prompt_cache_key).toBe("codex-root");
		expect(codex.headers["session-id"]).toBe("codex-root");
		expect(responses.body.prompt_cache_key).toBe("child-cache");
	});

	test("keeps an aside's own session in metadata while routing through its host", async () => {
		const req = await captureChat({
			turnId: "turn-aside",
			promptCacheKey: "host-session",
			codexLineage: { kind: "side", forkedFromThreadId: "host-thread" },
		});
		const metadata = req.body.client_metadata as Record<string, string>;
		const turn = JSON.parse(req.headers["x-codex-turn-metadata"] as string);

		expect(req.headers["session-id"]).toBe("host-session");
		expect(req.headers["thread-id"]).toBe("conv-http-1");
		expect(req.headers["x-openai-subagent"]).toBeUndefined();
		expect(req.headers["x-codex-parent-thread-id"]).toBeUndefined();
		expect(req.body.prompt_cache_key).toBe("host-session");
		expect(metadata.session_id).toBe("conv-http-1");
		expect(metadata.thread_id).toBe("conv-http-1");
		expect(turn).toMatchObject({
			session_id: "conv-http-1",
			thread_id: "conv-http-1",
			turn_id: "turn-aside",
			root_turn_id: "turn-aside",
			forked_from_thread_id: "host-thread",
			request_kind: "turn",
			thread_source: "tui_side_chat",
		});
		expect(turn).not.toHaveProperty("subagent_kind");
		expect(req.body).not.toHaveProperty("previous_response_id");
	});
});
