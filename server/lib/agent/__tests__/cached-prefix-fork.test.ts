import { afterEach, describe, expect, test } from "bun:test";
import {
	buildCachedPrefixForkParams,
	forgetCachedPrefixAnchor,
	getCachedPrefixAnchor,
	getUsableCachedPrefixAnchor,
	rememberCachedPrefixAnchor,
	requireCachedPrefixAnchor,
	runCachedPrefixFork,
	tryCachedPrefixFork,
} from "../cached-prefix-fork";
import type { ChatParams, ParsedStreamEvent, ProviderAdapter } from "../provider";

function makeAdapter(options?: {
	supportsDiagnosticFork?: boolean;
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
		supportsDiagnosticFork: () => options?.supportsDiagnosticFork ?? true,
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

const TEST_IDS = ["cpf-test-1", "cpf-test-2", "cpf-test-3", "cpf-test-4", "cpf-test-5"] as const;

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

	test("buildCachedPrefixForkParams preserves prefix, sets diagnosticFork, and isolates transport", () => {
		const id = TEST_IDS[1];
		const adapter = makeAdapter();
		rememberCachedPrefixAnchor(id, adapter, makeParams(), "openai", "cred-1", () => true);
		const anchor = requireCachedPrefixAnchor(id);

		const forkParams = buildCachedPrefixForkParams(anchor, {
			prompt: "Summarize this session.",
			transportSessionKey: "compact:cpf-test-2:1",
			signal: new AbortController().signal,
		});

		expect(forkParams.diagnostic).toBe(true);
		expect(forkParams.model).toBe("openai:gpt-5.4");
		expect(forkParams.conversationId).toBe("conv-test-1");
		expect(forkParams.stickySessionKey).toBe("sticky-session-1");
		expect(forkParams.transportSessionKey).toBe("compact:cpf-test-2:1");
		expect(forkParams.resetUpstreamSession).toBe(true);
		expect(forkParams.diagnosticFork?.suffix).toBe("Summarize this session.");
		expect(forkParams.diagnosticFork?.credentialId).toBe("cred-1");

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

	test("rejects anchors whose credential rotated or provider lacks diagnostic support", () => {
		const id = TEST_IDS[2];
		let valid = true;
		rememberCachedPrefixAnchor(id, makeAdapter(), makeParams(), "openai", "cred-1", () => valid);
		expect(getUsableCachedPrefixAnchor(id)).not.toBeNull();

		valid = false;
		expect(getUsableCachedPrefixAnchor(id)).toBeNull();
		expect(() => requireCachedPrefixAnchor(id)).toThrow(/credential/i);

		const id2 = TEST_IDS[3];
		rememberCachedPrefixAnchor(
			id2,
			makeAdapter({ supportsDiagnosticFork: false }),
			makeParams(),
			"gemini",
		);
		expect(getUsableCachedPrefixAnchor(id2)).toBeNull();
		expect(() => requireCachedPrefixAnchor(id2)).toThrow(/cannot safely fork/i);
	});

	test("runCachedPrefixFork streams deltas, normalizes cached usage, and passes diagnosticFork", async () => {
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

		expect(seenParams?.diagnostic).toBe(true);
		expect(seenParams?.diagnosticFork?.suffix).toBe("Generate a compact summary.");
		expect(seenParams?.conversationId).toBe("conv-test-1");
		expect(seenParams?.stickySessionKey).toBe("sticky-session-1");
		expect(seenParams?.transportSessionKey).not.toBe("sticky-session-1");
		expect(seenParams?.transportSessionKey).not.toBe("conv-test-1");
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
