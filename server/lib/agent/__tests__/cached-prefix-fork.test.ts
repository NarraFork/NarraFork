import { afterEach, describe, expect, test } from "bun:test";
import {
	buildCachedPrefixForkParams,
	forgetCachedPrefixAnchor,
	getCachedPrefixAnchor,
	getUsableCachedPrefixAnchor,
	isCachedPrefixAnchorUsable,
	noteCachedPrefixAnchorUsage,
	rememberCachedPrefixAnchor,
	requireCachedPrefixAnchor,
	runCachedPrefixFork,
	selectMessagesAfterCachedPrefix,
	tryCachedPrefixFork,
} from "../cached-prefix-fork";
import type { ChatParams, ParsedStreamEvent, ProviderAdapter } from "../provider";

function makeAdapter(options?: {
	events?: ParsedStreamEvent[];
	onChat?: (params: ChatParams) => void;
}): ProviderAdapter {
	const events = options?.events ?? [
		{ reasoning: "thinking..." },
		{ text: "Summary part 1. " },
		{ text: "Summary part 2." },
		{
			usage: {
				inputTokens: 1200,
				completionTokens: 80,
				cachedInputTokens: 1000,
				cacheCreationInputTokens: 50,
			},
			contextUsagePercentage: 42,
		},
	];
	return {
		formatTools: () => [],
		buildHistory: async () => ({ history: [] }),
		injectSystemPrompt: () => {},
		generate: async () => "",
		generateWithMeta: async () => ({ text: "" }),
		generateWithHistory: async () => "",
		async *chat(params: ChatParams): AsyncGenerator<ParsedStreamEvent> {
			options?.onChat?.(params);
			for (const event of events) {
				yield event;
			}
		},
	};
}

function makeParams(overrides?: Partial<ChatParams>): ChatParams {
	return {
		model: "openai:gpt-5.4",
		conversationId: "conv-test-1",
		stickySessionKey: "sticky-session-1",
		history: [
			{ role: "user", content: "Hello" },
			{ role: "assistant", content: "Hi there" },
		],
		tools: [{ name: "Read", description: "read a file", parameters: {} }],
		toolResults: [],
		signal: new AbortController().signal,
		content: "",
		cwd: "/tmp",
		...overrides,
	};
}

const TEST_IDS = [
	"cpf-test-1",
	"cpf-test-2",
	"cpf-test-3",
	"cpf-test-4",
	"cpf-test-5",
	"cpf-test-6",
	"cpf-test-7",
	"cpf-test-8",
] as const;
const SOURCE = { lastMessageId: "m2", lastMessageSeq: 2, contextSummary: null };

afterEach(() => {
	for (const id of TEST_IDS) {
		forgetCachedPrefixAnchor(id);
	}
});

describe("cached-prefix-fork", () => {
	test("stores a frozen snapshot immune to source and fork mutations", () => {
		const id = TEST_IDS[0];
		const adapter = makeAdapter();
		const params = makeParams();
		rememberCachedPrefixAnchor(id, adapter, params, "openai", "cred-1", () => true);

		// Mutate source arrays after capture
		params.history.push({ role: "user", content: "mutated" });
		params.tools?.push({ name: "Write", description: "write", parameters: {} });

		const anchor = getCachedPrefixAnchor(id);
		expect(anchor).toBeDefined();
		expect(anchor?.params.history).toHaveLength(2);
		expect(anchor?.params.tools).toHaveLength(1);
		expect(anchor?.credentialId).toBe("cred-1");

		if (!anchor) throw new Error("expected anchor");

		// Mutate fork params built from anchor
		const forkParams = buildCachedPrefixForkParams(anchor, {
			prompt: "Compact now",
			transportSessionKey: "fork-transport-1",
			signal: new AbortController().signal,
		});
		forkParams.history.push({ role: "user", content: "extra" });
		expect(getCachedPrefixAnchor(id)?.params.history).toHaveLength(2);
	});

	test("buildCachedPrefixForkParams preserves prefix, appends a user message, and isolates transport", () => {
		const id = TEST_IDS[1];
		const adapter = makeAdapter();
		rememberCachedPrefixAnchor(
			id,
			adapter,
			makeParams({
				compactContinuation: "Continue.",
				additionalMessages: [{ role: "user", content: "existing message" }],
				turnId: "parent-turn",
				rootTurnId: "root-turn",
				codexLineage: { kind: "subagent", parentTurnId: "grandparent-turn" },
			}),
			"openai",
			"cred-1",
			() => true,
		);
		const anchor = requireCachedPrefixAnchor(id);

		const forkParams = buildCachedPrefixForkParams(anchor, {
			prompt: "Summarize this session.",
			transportSessionKey: "compact:cpf-test-2:1",
			signal: new AbortController().signal,
		});

		expect(forkParams.textOnly).toBe(true);
		expect(forkParams.model).toBe("openai:gpt-5.4");
		expect(forkParams.transportSessionKey).toBe(forkParams.conversationId);
		expect(forkParams.promptCacheKey).toBe("conv-test-1");
		expect(forkParams.stickySessionKey).toBe("sticky-session-1");
		expect(forkParams.transportSessionKey).toBe("compact:cpf-test-2:1");
		expect(forkParams.codexSessionId).toBeUndefined();
		expect(forkParams.turnId).toBe("compact:cpf-test-2:1");
		expect(forkParams.rootTurnId).toBe("compact:cpf-test-2:1");
		expect(forkParams.codexLineage).toEqual({
			kind: "side",
			forkedFromThreadId: "conv-test-1",
		});
		expect(forkParams.resetUpstreamSession).toBe(true);
		expect(forkParams.compactContinuation).toBe("Continue.");
		expect(forkParams.additionalMessages).toEqual([
			{ role: "user", content: "existing message" },
			{ role: "user", content: "Summarize this session." },
		]);
		expect(anchor.params.additionalMessages).toHaveLength(1);
		expect(forkParams.replay?.credentialId).toBe("cred-1");

		// Rejects reusing the parent conversationId or stickySessionKey
		expect(() =>
			buildCachedPrefixForkParams(anchor, {
				prompt: "bad",
				transportSessionKey: "sticky-session-1",
				signal: new AbortController().signal,
			}),
		).toThrow(/independent transport session/i);
		expect(() =>
			buildCachedPrefixForkParams(anchor, {
				prompt: "bad",
				transportSessionKey: "conv-test-1",
				signal: new AbortController().signal,
			}),
		).toThrow(/independent transport session/i);
	});

	test("checks credential freshness without requiring a provider capability flag", () => {
		const id = TEST_IDS[2];
		let valid = true;
		rememberCachedPrefixAnchor(
			id,
			makeAdapter(),
			makeParams(),
			"openai",
			"cred-1",
			() => valid,
			SOURCE,
		);
		expect(getUsableCachedPrefixAnchor(id)).not.toBeNull();

		valid = false;
		expect(getUsableCachedPrefixAnchor(id)).toBeNull();
		expect(() => requireCachedPrefixAnchor(id)).toThrow(/credential/i);

		const id2 = TEST_IDS[3];
		rememberCachedPrefixAnchor(
			id2,
			makeAdapter(),
			makeParams(),
			"gemini",
			undefined,
			undefined,
			SOURCE,
		);
		expect(getUsableCachedPrefixAnchor(id2)).toBe(requireCachedPrefixAnchor(id2));
	});

	test("runCachedPrefixFork streams deltas, normalizes cached usage, and appends a user turn", async () => {
		const id = TEST_IDS[4];
		let seenParams: ChatParams | undefined;
		const adapter = makeAdapter({
			onChat: (p) => {
				seenParams = p;
			},
		});
		rememberCachedPrefixAnchor(id, adapter, makeParams(), "openai", "cred-1", () => true);

		const textDeltas: string[] = [];
		const reasoningDeltas: string[] = [];
		let progressCalls = 0;

		const result = await runCachedPrefixFork({
			narratorId: id,
			kind: "compact",
			prompt: "Generate a compact summary.",
			recordApiRequest: false,
			onTextDelta: (d) => textDeltas.push(d),
			onReasoningDelta: (d) => reasoningDeltas.push(d),
			onProgress: () => {
				progressCalls += 1;
			},
		});

		expect(result.text).toBe("Summary part 1. Summary part 2.");
		expect(result.reasoning).toBe("thinking...");
		expect(result.model).toBe("openai:gpt-5.4");
		expect(result.provider).toBe("openai");
		expect(result.contextPercent).toBe(42);
		expect(result.usage?.cachedInputTokens).toBe(1000);
		expect(textDeltas).toEqual(["Summary part 1. ", "Summary part 2."]);
		expect(reasoningDeltas).toEqual(["thinking..."]);
		expect(progressCalls).toBeGreaterThan(0);

		expect(seenParams?.textOnly).toBe(true);
		expect(seenParams?.additionalMessages).toEqual([
			{ role: "user", content: "Generate a compact summary." },
		]);
		expect(seenParams?.conversationId).toBe(seenParams?.transportSessionKey);
		expect(seenParams?.promptCacheKey).toBe("conv-test-1");
		expect(seenParams?.stickySessionKey).toBe("sticky-session-1");
		expect(seenParams?.transportSessionKey).not.toBe("sticky-session-1");
		expect(seenParams?.transportSessionKey).not.toBe("conv-test-1");
	});

	test("treats anchors missing history fields (hot-reloaded legacy shape) as unusable", () => {
		const id = TEST_IDS[5];
		// Captured without a source, as ModelTrace-era anchors were.
		const legacy = rememberCachedPrefixAnchor(id, makeAdapter(), makeParams(), "openai");
		expect(isCachedPrefixAnchorUsable(legacy)).toBe(false);
		// ModelTrace keeps working on the same anchor: it needs only the request prefix.
		expect(requireCachedPrefixAnchor(id)).toBe(legacy);

		const current = rememberCachedPrefixAnchor(
			id,
			makeAdapter(),
			makeParams(),
			"openai",
			undefined,
			undefined,
			SOURCE,
		);
		expect(isCachedPrefixAnchorUsable(current)).toBe(true);
		const withoutCapturedAt = { ...current } as Partial<typeof current>;
		delete withoutCapturedAt.capturedAt;
		expect(isCachedPrefixAnchorUsable(withoutCapturedAt as typeof current)).toBe(false);
	});

	test("rejects anchors built for another model, provider or compaction summary", () => {
		const id = TEST_IDS[6];
		rememberCachedPrefixAnchor(id, makeAdapter(), makeParams(), "openai", undefined, undefined, {
			lastMessageId: "m2",
			contextSummary: "summary v1",
		});
		expect(
			getUsableCachedPrefixAnchor(id, {
				model: "openai:gpt-5.4",
				provider: "openai",
				contextSummary: "summary v1",
			}),
		).not.toBeNull();
		expect(getUsableCachedPrefixAnchor(id, { model: "openai:gpt-5.5" })).toBeNull();
		expect(getUsableCachedPrefixAnchor(id, { provider: "codex" })).toBeNull();
		expect(getUsableCachedPrefixAnchor(id, { contextSummary: "summary v2" })).toBeNull();
		expect(getUsableCachedPrefixAnchor(id, { contextSummary: null })).toBeNull();

		// A host that did not report the summary is stale for any caller that checks it.
		rememberCachedPrefixAnchor(id, makeAdapter(), makeParams(), "openai", undefined, undefined, {
			lastMessageId: "m2",
		});
		expect(getUsableCachedPrefixAnchor(id)).not.toBeNull();
		expect(getUsableCachedPrefixAnchor(id, { contextSummary: null })).toBeNull();

		// An empty summary is the same as none.
		rememberCachedPrefixAnchor(id, makeAdapter(), makeParams(), "openai", undefined, undefined, {
			lastMessageId: null,
			contextSummary: "",
		});
		expect(getUsableCachedPrefixAnchor(id, { contextSummary: null })).not.toBeNull();
	});

	test("selects the messages persisted after the prefix by id, never by timestamp", () => {
		const id = TEST_IDS[7];
		// Model-history rows carry id and seq but no createdAt.
		const history = [
			{ id: "m1", seq: 1, role: "user" },
			{ id: "m2", seq: 2, role: "assistant" },
			{ id: "m3", seq: 3, role: "assistant" },
			{ id: "m4", seq: 4, role: "user" },
		];
		const anchor = rememberCachedPrefixAnchor(
			id,
			makeAdapter(),
			makeParams(),
			"openai",
			undefined,
			undefined,
			SOURCE,
		);
		expect(selectMessagesAfterCachedPrefix(anchor, history)?.map((m) => m.id)).toEqual([
			"m3",
			"m4",
		]);
		// A boundary compact marker shifts later seqs; order still comes from the history.
		expect(
			selectMessagesAfterCachedPrefix(
				anchor,
				history.map((m) => ({ ...m, seq: m.seq + 1 })),
			)?.map((m) => m.id),
		).toEqual(["m3", "m4"]);
		// The prefix's last message was reverted or deleted: the anchor no longer applies.
		expect(selectMessagesAfterCachedPrefix(anchor, [history[0], history[2]])).toBeNull();

		const empty = rememberCachedPrefixAnchor(
			id,
			makeAdapter(),
			makeParams(),
			"openai",
			undefined,
			undefined,
			{ lastMessageId: null },
		);
		expect(selectMessagesAfterCachedPrefix(empty, history)).toHaveLength(4);
		const legacy = rememberCachedPrefixAnchor(id, makeAdapter(), makeParams(), "openai");
		expect(selectMessagesAfterCachedPrefix(legacy, history)).toBeNull();
	});

	test("records reported usage only on the anchor that is still current", () => {
		const id = TEST_IDS[0];
		const first = rememberCachedPrefixAnchor(
			id,
			makeAdapter(),
			makeParams(),
			"openai",
			undefined,
			undefined,
			SOURCE,
		);
		noteCachedPrefixAnchorUsage(id, first, { promptTokens: 1200, contextWindow: 200_000 });
		expect(first.promptTokens).toBe(1200);
		expect(first.contextWindow).toBe(200_000);
		noteCachedPrefixAnchorUsage(id, first, { promptTokens: 0 });
		expect(first.promptTokens).toBe(1200);

		const second = rememberCachedPrefixAnchor(
			id,
			makeAdapter(),
			makeParams(),
			"openai",
			undefined,
			undefined,
			SOURCE,
		);
		noteCachedPrefixAnchorUsage(id, first, { promptTokens: 9999 });
		expect(first.promptTokens).toBe(1200);
		expect(second.promptTokens).toBeUndefined();
		expect(getCachedPrefixAnchor(id)).toBe(second);
	});

	test("rejects tool calls and truncated forks rather than returning partial text", async () => {
		const id = TEST_IDS[1];
		const anchor = rememberCachedPrefixAnchor(
			id,
			makeAdapter({
				events: [
					{ text: "Let me check..." },
					{
						toolUses: [{ toolUseId: "tu-1", name: "Read", input: { file_path: "a.ts" } }],
						stopReason: "tool_use",
					},
				],
			}),
			makeParams(),
			"anthropic",
			undefined,
			undefined,
			SOURCE,
		);
		await expect(
			runCachedPrefixFork({
				narratorId: id,
				anchor,
				kind: "context_brief",
				prompt: "Brief me",
				recordApiRequest: false,
			}),
		).rejects.toThrow("attempted a tool call");

		const truncatedAnchor = rememberCachedPrefixAnchor(
			id,
			makeAdapter({
				events: [
					{ text: "Partial summary" },
					{
						stopReason: "max_tokens",
						invalidState: { reason: "max_tokens", message: "hit max tokens" },
					},
				],
			}),
			makeParams(),
			"anthropic",
			undefined,
			undefined,
			SOURCE,
		);
		// Truncated forks are rejected outright instead of returning partial text.
		await expect(
			runCachedPrefixFork({
				narratorId: id,
				anchor: truncatedAnchor,
				kind: "context_brief",
				prompt: "Brief me",
				recordApiRequest: false,
			}),
		).rejects.toThrow("max tokens");
	});

	test("tryCachedPrefixFork returns null when no usable anchor exists", async () => {
		const result = await tryCachedPrefixFork({
			narratorId: "non-existent-narrator-id",
			kind: "compact",
			prompt: "Summarize",
		});
		expect(result).toBeNull();
	});
});
