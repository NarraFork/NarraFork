import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { db } from "../../db";
import { narratorMessageRefs, narratorMessages, narrators } from "../../db/schema";
import {
	type CachedPrefixAnchorSource,
	forgetCachedPrefixAnchor,
	getCachedPrefixAnchor,
	rememberCachedPrefixAnchor,
} from "../../lib/agent/cached-prefix-fork";
import type { ChatParams, ParsedStreamEvent, ProviderAdapter } from "../../lib/agent/provider";
import { generateId } from "../../lib/id";
import { resolveCompactUsePrimaryModel, settings } from "../../lib/settings";
import { narratorContext, PRIMARY_COMPACT_MAX_ATTEMPTS } from "../narrator-context";
import { narratorService } from "../narrator-service";
import { resetActiveUpstreamSession } from "../narrator-session-state";

function makePrimaryAdapter(options?: {
	text?: string;
	events?: ParsedStreamEvent[];
	throwError?: Error;
	onChat?: (params: ChatParams) => void;
}): ProviderAdapter {
	return {
		formatTools: () => [],
		buildHistory: async () => ({ history: [] }),
		injectSystemPrompt: () => {},
		generate: async () => "",
		generateWithMeta: async () => ({ text: "" }),
		generateWithHistory: async () => "",
		async *chat(params: ChatParams): AsyncGenerator<ParsedStreamEvent> {
			options?.onChat?.(params);
			if (options?.throwError) throw options.throwError;
			if (options?.events) {
				for (const event of options.events) yield event;
				return;
			}
			yield { reasoning: "analyzing prefix" };
			yield { text: options?.text ?? "## Compact Summary\nPrimary-model high-quality summary." };
			yield {
				usage: { inputTokens: 8000, completionTokens: 200, cachedInputTokens: 7800 },
				contextUsagePercentage: 18,
			};
		},
	};
}

function makeAnchorParams(): ChatParams {
	return {
		model: "anthropic:claude-opus-4-6",
		conversationId: TEST_NARRATOR_ID,
		stickySessionKey: "sticky-primary-1",
		history: [
			{ role: "system", content: "Primary system prompt" },
			{ role: "user", content: "Build feature X" },
			{ role: "assistant", content: "Working on feature X" },
		],
		tools: [{ name: "Read", description: "read", parameters: {} }],
		toolResults: [],
		signal: new AbortController().signal,
		content: "",
		cwd: "/tmp",
	};
}

function remember(
	adapter: ProviderAdapter,
	source: CachedPrefixAnchorSource = { lastMessageId: "m2", contextSummary: null },
	narratorId = TEST_NARRATOR_ID,
) {
	return rememberCachedPrefixAnchor(
		narratorId,
		adapter,
		makeAnchorParams(),
		"anthropic",
		"cred-primary",
		() => true,
		source,
	);
}

/** Rows shaped like `ModelSourceRow`: id and seq, no createdAt. */
function row(id: string, seq: number, role: "user" | "assistant", text: string) {
	return {
		id,
		seq,
		role,
		contentText: text,
		contentJson: [{ type: "text", text }],
		parentToolUseId: null,
		messageUuid: null,
		toolCalls: [],
	};
}

const HISTORY = [
	row("m1", 1, "user", "Old message in the cached prefix"),
	row("m2", 2, "assistant", "Assistant reply the prefix ends with"),
	row("m3", 3, "assistant", "Latest assistant reply after the cached prefix"),
	row("m4", 4, "user", "Newest user message after the cached prefix"),
];

const origCompactUsePrimaryModel = settings.agent.compactUsePrimaryModel;
const spies: Array<{ mockRestore: () => void }> = [];
const TEST_NARRATOR_ID = "compact-primary-test-narrator";

function stubNarrator(contextSummary: string | null = null) {
	spies.push(
		spyOn(narratorService, "getById").mockResolvedValue({
			id: TEST_NARRATOR_ID,
			contextSummary,
		} as never),
	);
}

afterEach(() => {
	settings.agent.compactUsePrimaryModel = origCompactUsePrimaryModel;
	forgetCachedPrefixAnchor(TEST_NARRATOR_ID);
	for (const s of spies.splice(0)) s.mockRestore();
});

describe("resolveCompactUsePrimaryModel", () => {
	test("resolves global setting and per-session tri-state override", () => {
		settings.agent.compactUsePrimaryModel = false;
		expect(resolveCompactUsePrimaryModel(undefined)).toBe(false);
		expect(resolveCompactUsePrimaryModel("inherit")).toBe(false);
		expect(resolveCompactUsePrimaryModel("on")).toBe(true);
		expect(resolveCompactUsePrimaryModel("off")).toBe(false);

		settings.agent.compactUsePrimaryModel = true;
		expect(resolveCompactUsePrimaryModel(undefined)).toBe(true);
		expect(resolveCompactUsePrimaryModel("inherit")).toBe(true);
		expect(resolveCompactUsePrimaryModel("on")).toBe(true);
		expect(resolveCompactUsePrimaryModel("off")).toBe(false);
	});
});

describe("narratorContext.generatePrimaryModelCompactSummary", () => {
	test("forks the cached prefix and appends the messages persisted after its last message", async () => {
		let capturedParams: ChatParams | undefined;
		const anchor = remember(
			makePrimaryAdapter({
				onChat: (p) => {
					capturedParams = p;
				},
			}),
		);
		stubNarrator();

		const textChunks: string[] = [];
		const reasoningChunks: string[] = [];
		const result = await narratorContext.generatePrimaryModelCompactSummary(
			TEST_NARRATOR_ID,
			"en",
			{
				anchor,
				history: HISTORY,
				onTextDelta: (d) => {
					textChunks.push(d);
				},
				onReasoningDelta: (d) => {
					reasoningChunks.push(d);
				},
			},
		);

		expect(result).not.toBeNull();
		expect(result?.summary).toContain("Primary-model high-quality summary.");
		expect(result?.model).toBe("anthropic:claude-opus-4-6");
		expect(result?.contextPercent).toBe(18);
		// Reasoning was streamed but is not separately metered: use the text ratio instead.
		expect(result?.summaryTokens).toBeUndefined();
		expect(textChunks.join("")).toContain("Primary-model high-quality summary.");
		expect(reasoningChunks).toEqual(["analyzing prefix"]);

		expect(capturedParams?.textOnly).toBe(true);
		expect(capturedParams?.conversationId).toStartWith("cached-fork:compact:");
		expect(capturedParams?.conversationId).toBe(capturedParams?.transportSessionKey);
		expect(capturedParams?.promptCacheKey).toBe(TEST_NARRATOR_ID);
		expect(capturedParams?.stickySessionKey).toBe("sticky-primary-1");
		expect(capturedParams?.replay?.credentialId).toBe("cred-primary");
		expect(capturedParams?.history).toEqual(anchor.params.history);
		expect(capturedParams?.tools).toEqual(anchor.params.tools);
		expect(capturedParams?.content).toBe("");
		expect(capturedParams?.additionalMessages).toHaveLength(1);
		expect(capturedParams?.additionalMessages?.at(-1)?.role).toBe("user");
		const suffix = capturedParams?.additionalMessages?.at(-1)?.content ?? "";
		expect(suffix).toContain("Latest assistant reply after the cached prefix");
		expect(suffix).toContain("Newest user message after the cached prefix");
		expect(suffix).not.toContain("Old message in the cached prefix");
		expect(suffix).not.toContain("Assistant reply the prefix ends with");
		expect(suffix).not.toContain("kept_verbatim_after_compaction");
		expect(suffix).toContain("Do not call any tools");
	});

	test("Gemini candidate tokens already exclude thoughts; plain text needs no deduction", async () => {
		stubNarrator();
		for (const events of [
			[{ text: "summary", usage: { completionTokens: 34 } }],
			[
				{ reasoning: "thinking" },
				{ text: "summary", usage: { completionTokens: 34, reasoningTokens: 12 } },
			],
		]) {
			const adapter = makePrimaryAdapter({ events });
			adapter.toolLoadingTarget = () => ({ protocol: "gemini-compatible" });
			const result = await narratorContext.generatePrimaryModelCompactSummary(
				TEST_NARRATOR_ID,
				"en",
				{
					anchor: remember(adapter),
					history: HISTORY,
				},
			);
			expect(result?.summaryTokens).toBe(34);
		}
	});

	test("reads the real model history (rows without createdAt) and keeps the tail", async () => {
		const narratorId = generateId();
		const now = new Date().toISOString();
		await db
			.insert(narrators)
			.values({ id: narratorId, cwd: "/tmp", createdAt: now, updatedAt: now });
		const entries = [
			["user", "Persisted question inside the prefix"],
			["assistant", "Persisted answer the prefix ends with"],
			["assistant", "Persisted reply written after the request started"],
		] as const;
		const ids: string[] = [];
		for (const [seq, [role, text]] of entries.entries()) {
			const id = generateId();
			ids.push(id);
			await db.insert(narratorMessages).values({
				id,
				narratorId,
				role,
				contentText: text,
				contentJson: [{ type: "text", text }],
				createdAt: now,
			});
			await db
				.insert(narratorMessageRefs)
				.values({ id: generateId(), narratorId, messageId: id, seq });
		}
		const real = await narratorService.getModelHistorySinceLastCompact(narratorId);
		expect(real.map((m) => m.id)).toEqual(ids);
		expect(real.every((m) => !("createdAt" in m))).toBe(true);

		let suffix = "";
		const anchor = remember(
			makePrimaryAdapter({
				onChat: (p) => {
					suffix = p.additionalMessages?.at(-1)?.content ?? "";
				},
			}),
			{ lastMessageId: ids[1], lastMessageSeq: 1, contextSummary: null },
			narratorId,
		);
		try {
			const result = await narratorContext.generatePrimaryModelCompactSummary(narratorId, "en", {
				anchor,
			});
			expect(result?.summary).toContain("Primary-model high-quality summary.");
			expect(suffix).toContain("Persisted reply written after the request started");
			expect(suffix).not.toContain("Persisted question inside the prefix");
		} finally {
			forgetCachedPrefixAnchor(narratorId);
		}
	});

	test("returns null without a request when the prefix's last message left the history", async () => {
		let chatCalls = 0;
		const anchor = remember(
			makePrimaryAdapter({
				onChat: () => {
					chatCalls += 1;
				},
			}),
			{ lastMessageId: "reverted-message", contextSummary: null },
		);
		stubNarrator();
		const result = await narratorContext.generatePrimaryModelCompactSummary(
			TEST_NARRATOR_ID,
			"en",
			{
				anchor,
				history: HISTORY,
			},
		);
		expect(result).toBeNull();
		expect(chatCalls).toBe(0);
	});

	test("boundary compaction lists the kept messages and summarizes only what precedes them", async () => {
		let suffix = "";
		const anchor = remember(
			makePrimaryAdapter({
				onChat: (p) => {
					suffix = p.additionalMessages?.at(-1)?.content ?? "";
				},
			}),
			{ lastMessageId: "m1", contextSummary: null },
		);
		stubNarrator();
		const result = await narratorContext.generatePrimaryModelCompactSummary(
			TEST_NARRATOR_ID,
			"zh-CN",
			{ anchor, history: HISTORY, beforeMessageId: "m3" },
		);
		expect(result?.summary).toContain("Primary-model high-quality summary.");
		const recent = suffix.match(
			/<recent_messages_after_cached_prefix>([\s\S]*?)<\/recent_messages_after_cached_prefix>/,
		)?.[1];
		const kept = suffix.match(
			/<kept_verbatim_after_compaction>([\s\S]*?)<\/kept_verbatim_after_compaction>/,
		)?.[1];
		// m2 is after the prefix and before the boundary: it must be summarized.
		expect(recent).toContain("Assistant reply the prefix ends with");
		expect(recent).not.toContain("Latest assistant reply after the cached prefix");
		// m3 (the boundary) and m4 stay verbatim after compaction.
		expect(kept).toContain("Latest assistant reply after the cached prefix");
		expect(kept).toContain("Newest user message after the cached prefix");
		expect(kept).not.toContain("Assistant reply the prefix ends with");
		expect(suffix.indexOf("<kept_verbatim_after_compaction>")).toBeGreaterThan(
			suffix.indexOf("<recent_messages_after_cached_prefix>"),
		);
		expect(suffix).toContain("压缩边界");
	});

	test("boundary compaction falls back when the boundary is not in the cached history", async () => {
		let chatCalls = 0;
		const anchor = remember(
			makePrimaryAdapter({
				onChat: () => {
					chatCalls += 1;
				},
			}),
		);
		stubNarrator();
		// A retry passes its own marker id, which the model history never contains; the
		// first message leaves nothing to summarize before it.
		for (const beforeMessageId of ["compact-marker-id", "m1"]) {
			const result = await narratorContext.generatePrimaryModelCompactSummary(
				TEST_NARRATOR_ID,
				"en",
				{ anchor, history: HISTORY, beforeMessageId },
			);
			expect(result).toBeNull();
		}
		expect(chatCalls).toBe(0);
	});

	test("skips the fork when the recorded prompt size would overflow the window", async () => {
		let chatCalls = 0;
		const anchor = remember(
			makePrimaryAdapter({
				onChat: () => {
					chatCalls += 1;
				},
			}),
		);
		// The prompt fits by itself, but not with a usable summary and the fork suffix.
		anchor.promptTokens = 198_000;
		anchor.contextWindow = 200_000;
		stubNarrator();
		const skipped = await narratorContext.generatePrimaryModelCompactSummary(
			TEST_NARRATOR_ID,
			"en",
			{ anchor, history: HISTORY },
		);
		expect(skipped).toBeNull();
		expect(chatCalls).toBe(0);

		anchor.promptTokens = 50_000;
		const sent = await narratorContext.generatePrimaryModelCompactSummary(TEST_NARRATOR_ID, "en", {
			anchor,
			history: HISTORY,
		});
		expect(sent).not.toBeNull();
		expect(chatCalls).toBe(1);
	});

	test("a tight window never raises a lower output limit from the primary request", async () => {
		const limits: (number | undefined)[] = [];
		const anchor = remember(
			makePrimaryAdapter({ onChat: (params) => limits.push(params.maxOutputTokens) }),
		);
		anchor.promptTokens = 190_000;
		anchor.contextWindow = 200_000;
		anchor.params.maxOutputTokens = 3_000;
		stubNarrator();
		await narratorContext.generatePrimaryModelCompactSummary(TEST_NARRATOR_ID, "en", {
			anchor,
			history: HISTORY,
		});
		expect(limits).toEqual([3_000]);
	});

	test("returns null at once on a provider context overflow", async () => {
		let chatCalls = 0;
		const anchor = remember(
			makePrimaryAdapter({
				onChat: () => {
					chatCalls += 1;
				},
				throwError: new Error("maximum context length exceeded"),
			}),
		);
		stubNarrator();
		const result = await narratorContext.generatePrimaryModelCompactSummary(
			TEST_NARRATOR_ID,
			"en",
			{
				anchor,
				history: HISTORY,
			},
		);
		expect(result).toBeNull();
		expect(chatCalls).toBe(1);
	});

	test("falls back immediately without accepting partial text when provider stops at max_tokens", async () => {
		let chatCalls = 0;
		const anchor = remember(
			makePrimaryAdapter({
				onChat: () => {
					chatCalls += 1;
				},
				events: [
					{ text: "Partial summary cut off mid-sent" },
					{ stopReason: "max_tokens" },
					{
						invalidState: {
							reason: "max_tokens",
							message: "Upstream returned stop_reason=max_tokens (no error message provided).",
						},
					},
				],
			}),
		);
		stubNarrator();
		const result = await narratorContext.generatePrimaryModelCompactSummary(
			TEST_NARRATOR_ID,
			"en",
			{
				anchor,
				history: HISTORY,
				beforeMessageId: "m3",
			},
		);
		expect(result).toBeNull();
		expect(chatCalls).toBe(1);
	});

	test.each([
		{ stopReason: "tool_calls" },
		{ stopReason: "requires_action" },
		{ stopReason: "function_call" },
		{ silentDisconnect: true },
		{ webSearch: { id: "search", status: "in_progress" as const } },
		{ imageGeneration: { id: "image", status: "in_progress" as const } },
	])("rejects partial summaries if a gateway ignores text-only mode: %j", async (event) => {
		const anchor = remember(
			makePrimaryAdapter({ events: [{ text: "Let me look that up" }, event] }),
		);
		stubNarrator();
		const result = await narratorContext.generatePrimaryModelCompactSummary(
			TEST_NARRATOR_ID,
			"en",
			{
				anchor,
				history: HISTORY,
			},
		);
		expect(result).toBeNull();
	});
	test("falls back without retrying when the provider rejects disabling tool calls", async () => {
		let chatCalls = 0;
		const anchor = remember(
			makePrimaryAdapter({
				onChat: () => {
					chatCalls += 1;
				},
				throwError: new Error("400 Bad Request: unsupported tool_choice 'none'"),
			}),
		);
		stubNarrator();
		const result = await narratorContext.generatePrimaryModelCompactSummary(
			TEST_NARRATOR_ID,
			"en",
			{
				anchor,
				history: HISTORY,
			},
		);
		expect(result).toBeNull();
		expect(chatCalls).toBe(1);
	});

	test("retryable failures use the primary path's own bounded budget, then fall back", async () => {
		let chatCalls = 0;
		const anchor = remember(
			makePrimaryAdapter({
				onChat: () => {
					chatCalls += 1;
				},
				throwError: new Error("503 Service Unavailable"),
			}),
		);
		stubNarrator();
		const retries: Array<{ attempt: number; maxRetries: number }> = [];
		let failures = 0;
		const result = await narratorContext.generatePrimaryModelCompactSummary(
			TEST_NARRATOR_ID,
			"en",
			{
				anchor,
				history: HISTORY,
				onRetryScheduled: ({ attempt, maxRetries }) => {
					retries.push({ attempt, maxRetries });
				},
				requestHooks: {
					onRequestFailure: () => {
						failures += 1;
					},
				},
			},
		);
		expect(result).toBeNull();
		expect(chatCalls).toBe(PRIMARY_COMPACT_MAX_ATTEMPTS);
		expect(failures).toBe(PRIMARY_COMPACT_MAX_ATTEMPTS);
		expect(retries).toEqual([{ attempt: 1, maxRetries: PRIMARY_COMPACT_MAX_ATTEMPTS - 1 }]);
	}, 30_000);
});

describe("cached-prefix anchor invalidation", () => {
	test("resetting the upstream session forgets the anchor, active or not", () => {
		remember(makePrimaryAdapter());
		expect(getCachedPrefixAnchor(TEST_NARRATOR_ID)).toBeDefined();
		// Revert, undo, compact and clear context all converge here.
		expect(resetActiveUpstreamSession(TEST_NARRATOR_ID, { persistedIdentityCleared: true })).toBe(
			false,
		);
		expect(getCachedPrefixAnchor(TEST_NARRATOR_ID)).toBeUndefined();
	});
});
