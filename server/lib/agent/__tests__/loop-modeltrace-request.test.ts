import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { forgetModelTraceRequest, getModelTraceRequest } from "../modeltrace-request";
import type { ChatParams, ProviderAdapter } from "../provider";
import type { AgentConfig } from "../types";

const id = "modeltrace-loop-test";
let outbound: ChatParams | undefined;
let startsRequest = true;
let reportsUsage = false;
let projectedTools: unknown[] | undefined;
const adapter: ProviderAdapter = {
	formatTools: (tools) => tools,
	buildHistory: async (rows) => ({
		history: rows.map((row) => ({ role: row.role, content: row.contentText })),
	}),
	injectSystemPrompt: (history, text) => history.unshift({ system: text }),
	async *chat(params) {
		outbound = params;
		if (startsRequest) params.onRequestStart?.({ projectedTools });
		if (reportsUsage) yield { usage: { promptTokens: 4321, contextWindow: 200_000 } };
		yield { text: "finished", stopReason: "stop" };
	},
	generate: async () => "",
	generateWithMeta: async () => ({ text: "" }),
	generateWithHistory: async () => "",
};
const realProvider = { ...(await import("../provider")) };
mock.module("../provider", () => ({
	...realProvider,
	resolveProviderAndModel: () => ({ adapter, provider: "test", model: "test-model" }),
}));
const { agentLoop } = await import("../loop");
afterEach(() => {
	forgetModelTraceRequest(id);
	outbound = undefined;
	startsRequest = true;
	reportsUsage = false;
	projectedTools = undefined;
});
afterAll(() => {
	mock.module("../provider", () => realProvider);
	mock.restore();
});
function config(): AgentConfig {
	return {
		narratorId: id,
		conversationId: "parent-session-id",
		model: "test-model",
		provider: "test",
		cwd: "/workspace",
		systemPrompt: "parent system prompt",
		signal: new AbortController().signal,
		permissionHandler: async () => ({ behavior: "deny", message: "no tools" }),
		maxTurns: 1,
	};
}

test("captures the actual post-injection provider prefix, before later answer turns", async () => {
	for await (const _event of agentLoop(config(), "parent question", {
		rows: [
			{
				id: "old",
				role: "user",
				contentJson: [],
				contentText: "earlier history",
				parentToolUseId: null,
				messageUuid: null,
			},
		],
	})) {
		// Consume the single request, including history append after completion.
	}
	const snapshot = getModelTraceRequest(id);
	expect(snapshot?.adapter).toBe(adapter);
	expect(snapshot?.provider).toBe("test");
	expect(snapshot?.params.conversationId).toBe("parent-session-id");
	expect(snapshot?.params.stickySessionKey).toBe(id);
	// Public builds the full current user turn into history, not ChatParams.content.
	expect(snapshot?.params.content).toBe("");
	expect(snapshot?.params.history).toEqual([
		{ system: "parent system prompt" },
		{ role: "user", content: expect.stringContaining("earlier history") },
		{ role: "user", content: "parent question" },
	]);
	expect(snapshot?.params.tools).toEqual(outbound?.tools);
	expect(snapshot?.params).not.toHaveProperty("onRequestStart");
});

test("freezes the final wire tool declarations including provider-added tools", async () => {
	projectedTools = [{ type: "web_search" }, { type: "image_generation" }];
	for await (const _event of agentLoop(config(), "parent question", { rows: [] })) {
		// Drain a turn whose provider supplies its final declarations.
	}
	const snapshot = getModelTraceRequest(id);
	expect(snapshot?.params.tools).toEqual(projectedTools);
	expect(snapshot?.params.tools).not.toBe(projectedTools);
	expect(outbound?.tools).not.toEqual(projectedTools);
});
test("does not capture local preparation that never starts an upstream request", async () => {
	startsRequest = false;
	for await (const _event of agentLoop(config(), "parent question", { rows: [] })) {
		// Some adapters can end during preparation without contacting the upstream.
	}
	expect(getModelTraceRequest(id)).toBeUndefined();
});

test("records the request's last persisted message, summary and reported prompt size", async () => {
	reportsUsage = true;
	const row = (id: string, text: string, seq?: number) => ({
		id,
		...(seq !== undefined ? { seq } : {}),
		role: "user" as const,
		contentJson: [],
		contentText: text,
		parentToolUseId: null,
		messageUuid: null,
	});
	for await (const _event of agentLoop(
		{ ...config(), contextSummary: "summary the prompt was built on" },
		"parent question",
		{ rows: [row("first", "older", 7), row("last", "newest", 9)] },
	)) {
		// One request; the transcript's own rows never become the anchor's last message.
	}
	const snapshot = getModelTraceRequest(id);
	expect(snapshot?.lastMessageId).toBe("last");
	expect(snapshot?.lastMessageSeq).toBe(9);
	expect(snapshot?.contextSummary).toBe("summary the prompt was built on");
	expect(snapshot?.promptTokens).toBe(4321);
	expect(snapshot?.contextWindow).toBe(200_000);
});

test("an anchor without persisted rows starts the following history at its beginning", async () => {
	for await (const _event of agentLoop(config(), "parent question", { rows: [] })) {
		// The input is not a persisted row.
	}
	const snapshot = getModelTraceRequest(id);
	expect(snapshot?.lastMessageId).toBeNull();
	// The host did not report a summary: forks that check staleness treat it as stale.
	expect(snapshot?.contextSummary).toBeUndefined();
});

test("an aside's borrowed prompt cache key reaches the request and its anchor", async () => {
	for await (const _event of agentLoop(
		{
			...config(),
			conversationId: "aside-session-id",
			promptCacheKey: "host-session-id",
			stickySessionSeed: "host-narrator",
		},
		"aside question",
		{ rows: [] },
	)) {
		// One request.
	}
	// The wire session stays the aside's own; only the cache routing key is borrowed.
	expect(outbound?.conversationId).toBe("aside-session-id");
	expect(outbound?.promptCacheKey).toBe("host-session-id");
	expect(outbound?.stickySessionKey).toBe(id);
	expect(outbound?.stickySessionSeed).toBe("host-narrator");
	// A cached-prefix fork of the aside replays the same cache key.
	expect(getModelTraceRequest(id)?.params.promptCacheKey).toBe("host-session-id");
});

test("an ordinary narrator sends no separate prompt cache key", async () => {
	for await (const _event of agentLoop(config(), "parent question", { rows: [] })) {
		// One request.
	}
	expect(outbound).not.toHaveProperty("promptCacheKey");
	expect(outbound).not.toHaveProperty("stickySessionSeed");
	expect(getModelTraceRequest(id)?.params).not.toHaveProperty("promptCacheKey");
});
