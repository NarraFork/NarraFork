import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { FOLLOW_PARENT_MODEL } from "@shared/model-inheritance";
import { eq, inArray } from "drizzle-orm";
import { db } from "../../db";
import { aclGrants, narrators, users } from "../../db/schema";
import type { ChatParams } from "../../lib/agent/provider";
import { settings } from "../../lib/settings";
import { AGG_MODEL_PREFIX, resolveAggregation } from "../../lib/settings/provider";
import { delegationRegistration } from "../../lib/validators/runtime-registration";
import {
	CONTEXT_ASK_MAX_CONCURRENCY,
	CONTEXT_ASK_MAX_OUTPUT_CHARS,
	ContextBriefTimeoutError,
	contextAskService,
} from "../context-ask-service";
import type { ContextAskHistorySnapshot } from "../narrator-messages";
import { narratorService } from "../narrator-service";

const originalGetById = narratorService.getById;
const originalGetSnapshot = narratorService.getContextAskHistorySnapshot;
const originalGenerate = contextAskService._generate;
const originalGetCachedPrefixAnchor = contextAskService._getCachedPrefixAnchor;
const originalCanReplayTargetPrefix = contextAskService._canReplayTargetPrefix;

function makeTarget(contextSummary: string | null = null, id = "child-1") {
	return {
		id,
		title: "Worker",
		status: "working",
		variant: "explore",
		model: "claude-sonnet-4-6",
		contextSummary,
	} as Awaited<ReturnType<typeof narratorService.getById>>;
}

function makeSnapshot(
	messages: ContextAskHistorySnapshot["messages"],
	overrides: Partial<ContextAskHistorySnapshot> = {},
): ContextAskHistorySnapshot {
	return {
		messages,
		hasMore: false,
		sourceTruncated: false,
		toolCallsTruncated: false,
		sourceBytes: JSON.stringify(messages).length,
		...overrides,
	};
}

function makeMessage(seq: number, contentText: string) {
	return {
		id: `m-${seq}`,
		seq,
		role: seq % 2 === 0 ? "assistant" : "user",
		contentText,
		contentTruncated: false,
		toolCalls: [],
		omittedToolCalls: 0,
	};
}

beforeEach(() => {
	// Replay authorization has its own tests below; the rest exercise the fork itself.
	contextAskService._canReplayTargetPrefix = mock(async () => true);
});

afterEach(() => {
	contextAskService._canReplayTargetPrefix = originalCanReplayTargetPrefix;
	narratorService.getById = originalGetById;
	narratorService.getContextAskHistorySnapshot = originalGetSnapshot;
	contextAskService._generate = originalGenerate;
	contextAskService._getCachedPrefixAnchor = originalGetCachedPrefixAnchor;
	mock.restore();
});

describe("contextAskService", () => {
	test("answers ordered questions from compact context and persisted messages", async () => {
		narratorService.getById = mock(async () => makeTarget("Earlier compact findings"));
		narratorService.getContextAskHistorySnapshot = mock(async () =>
			makeSnapshot([makeMessage(3, "Changed server/a.ts")]),
		);
		const calls: Array<{
			payload: Record<string, unknown>;
			tracking: Record<string, unknown> | undefined;
			maxOutputTokens: number | undefined;
		}> = [];
		contextAskService._generate = mock(
			async (
				text,
				_systemPrompt,
				tracking,
				_signal,
				_onTextDelta,
				_modelOverride,
				maxOutputTokens,
			) => {
				calls.push({ payload: JSON.parse(text), tracking, maxOutputTokens });
				return { text: "1. server/a.ts\n2. No blocker", contextPercent: 12 };
			},
		);

		const result = await contextAskService.ask({
			callerNarratorId: "parent-1",
			targetNarratorId: "child-1",
			questions: ["Which files changed?", "What is blocked?"],
			userId: "caller-user",
			locale: "en",
		});

		expect(result.answer).toContain("server/a.ts");
		expect(result.questions).toEqual(["Which files changed?", "What is blocked?"]);
		expect(result.chunkCount).toBe(1);
		expect(result.contextPercent).toBe(12);
		expect(calls).toHaveLength(1);
		expect(calls[0].payload).toMatchObject({
			phase: "source",
			requestedLocale: "en",
			questions: ["Which files changed?", "What is blocked?"],
			accumulatedKind: "persisted_context_summary",
			accumulatedContextOrAnswer: "Earlier compact findings",
		});
		expect(calls[0].payload.sourceChunk).toMatchObject({
			index: 1,
			total: 1,
			messages: [expect.stringContaining("Changed server/a.ts")],
		});
		expect(calls[0].tracking).toEqual({
			narratorId: "parent-1",
			userId: "caller-user",
			kind: "context_brief",
		});
		expect(calls[0].maxOutputTokens).toBe(64_000);
	});

	test("returns a deterministic localized result without calling the model for empty context", async () => {
		narratorService.getById = mock(async () => makeTarget());
		narratorService.getContextAskHistorySnapshot = mock(async () => makeSnapshot([]));
		const generate = mock(async () => ({ text: "should not run" }));
		contextAskService._generate = generate;

		const result = await contextAskService.ask({
			callerNarratorId: "parent-1",
			targetNarratorId: "child-1",
			locale: "zh-CN",
		});

		expect(result.answer).toContain("没有可供 ContextBrief 读取的持久化上下文");
		expect(result.chunkCount).toBe(0);
		expect(generate).not.toHaveBeenCalled();
	});

	test("maps long context concurrently and reduces partial answers in source order", async () => {
		narratorService.getById = mock(async () => makeTarget());
		const messages = Array.from({ length: 72 }, (_, index) =>
			makeMessage(index + 1, `MARKER_${index + 1} ${"x".repeat(6_000)}`),
		);
		narratorService.getContextAskHistorySnapshot = mock(async () => makeSnapshot(messages));
		const payloads: Array<Record<string, unknown>> = [];
		const maxOutputTokens: Array<number | undefined> = [];
		let activeSourceCalls = 0;
		let maxActiveSourceCalls = 0;
		contextAskService._generate = mock(
			async (
				text,
				_systemPrompt,
				_tracking,
				_signal,
				_onTextDelta,
				_modelOverride,
				outputTokens,
			) => {
				const payload = JSON.parse(text) as Record<string, unknown>;
				payloads.push(payload);
				maxOutputTokens.push(outputTokens);
				const sourceChunk = payload.sourceChunk as { index: number; messages: string[] };
				if (payload.phase === "source") {
					activeSourceCalls++;
					maxActiveSourceCalls = Math.max(maxActiveSourceCalls, activeSourceCalls);
					await Bun.sleep(5);
					activeSourceCalls--;
					return { text: `partial-${sourceChunk.index}`, contextPercent: sourceChunk.index };
				}
				return {
					text: "final-answer",
					contextPercent: 99,
				};
			},
		);

		const result = await contextAskService.ask({
			callerNarratorId: "parent-1",
			targetNarratorId: "child-1",
			questions: ["Summarize all markers"],
		});

		const sourcePayloads = payloads.filter((payload) => payload.phase === "source");
		const reducePayloads = payloads.filter((payload) => payload.phase === "reduce");
		expect(result.chunkCount).toBeGreaterThan(1);
		expect(sourcePayloads).toHaveLength(result.chunkCount);
		expect(reducePayloads).toHaveLength(1);
		expect(maxActiveSourceCalls).toBeGreaterThan(1);
		expect(maxActiveSourceCalls).toBeLessThanOrEqual(CONTEXT_ASK_MAX_CONCURRENCY);
		expect(maxOutputTokens.every((value) => value === 64_000)).toBe(true);
		const reduceMessages = (
			(reducePayloads[0].sourceChunk as { messages: string[] }).messages ?? []
		).join("\n");
		expect(reduceMessages.indexOf("partial-1")).toBeLessThan(
			reduceMessages.indexOf(`partial-${result.chunkCount}`),
		);
		expect(result.answer).toBe("final-answer");
		expect(result.contextPercent).toBe(99);
	});

	test("caps model output and rejects empty output", async () => {
		narratorService.getById = mock(async () => makeTarget());
		narratorService.getContextAskHistorySnapshot = mock(async () =>
			makeSnapshot([makeMessage(1, "context")]),
		);
		contextAskService._generate = mock(async () => ({ text: "z".repeat(20_000) }));

		const capped = await contextAskService.ask({
			callerNarratorId: "parent-1",
			targetNarratorId: "child-1",
		});
		expect(capped.answer.length).toBeLessThanOrEqual(CONTEXT_ASK_MAX_OUTPUT_CHARS);
		expect(capped.answer).toContain("ContextBrief content truncated");

		contextAskService._generate = mock(async () => ({ text: "" }));
		await expect(
			contextAskService.ask({
				callerNarratorId: "parent-1",
				targetNarratorId: "child-1",
			}),
		).rejects.toThrow("returned empty output");
	});

	test("reports cumulative streamed character count across map and reduce requests", async () => {
		narratorService.getById = mock(async () => makeTarget());
		const messages = Array.from({ length: 72 }, (_, index) =>
			makeMessage(index + 1, `MARKER_${index + 1} ${"x".repeat(6_000)}`),
		);
		narratorService.getContextAskHistorySnapshot = mock(async () => makeSnapshot(messages));
		contextAskService._generate = mock(
			async (text, _systemPrompt, _tracking, _signal, onTextDelta) => {
				const payload = JSON.parse(text) as { phase?: string };
				// Emit two deltas per request so we exercise incremental accumulation.
				await onTextDelta?.("ab");
				await onTextDelta?.("cde");
				return {
					text: payload.phase === "source" ? "partial" : "final-answer",
					contextPercent: 50,
				};
			},
		);

		const progress: number[] = [];
		const result = await contextAskService.ask({
			callerNarratorId: "parent-1",
			targetNarratorId: "child-1",
			questions: ["Summarize"],
			onProgress: (chars) => progress.push(chars),
		});

		// map chunks (chunkCount) + one reduce request, each emitting 2 deltas (2 + 3 chars).
		const requestCount = result.chunkCount + 1;
		expect(result.chunkCount).toBeGreaterThan(1);
		expect(progress).toHaveLength(requestCount * 2);
		// Monotonically non-decreasing cumulative counter.
		for (let i = 1; i < progress.length; i++) {
			expect(progress[i]).toBeGreaterThanOrEqual(progress[i - 1]);
		}
		// Final value equals total characters streamed: 5 chars per request.
		expect(progress.at(-1)).toBe(requestCount * 5);
	});

	test("omits progress reporting when onProgress is not provided", async () => {
		narratorService.getById = mock(async () => makeTarget());
		narratorService.getContextAskHistorySnapshot = mock(async () =>
			makeSnapshot([makeMessage(1, "context")]),
		);
		let deltaHandlerReceived: unknown;
		contextAskService._generate = mock(
			async (_text, _systemPrompt, _tracking, _signal, onTextDelta) => {
				deltaHandlerReceived = onTextDelta;
				return { text: "answer", contextPercent: 10 };
			},
		);

		const result = await contextAskService.ask({
			callerNarratorId: "parent-1",
			targetNarratorId: "child-1",
		});

		expect(result.answer).toBe("answer");
		// Without onProgress, no onTextDelta handler is wired (stays undefined).
		expect(deltaHandlerReceived).toBeUndefined();
	});

	test("replays the target primary model prefix with a trailing user message for fresh context", async () => {
		narratorService.getById = mock(async () => makeTarget("Compact v1"));
		narratorService.getContextAskHistorySnapshot = mock(async () =>
			makeSnapshot([
				makeMessage(1, "Older turn already in cache"),
				makeMessage(2, "Fresh assistant reply after last request"),
			]),
		);
		const capturedParams: ChatParams[] = [];
		const fakeAdapter = {
			isConnectionCurrent: () => true,
			async *chat(params: ChatParams) {
				capturedParams.push(params);
				yield { text: "Primary cached " };
				yield { text: "brief answer." };
				yield { usage: { inputTokens: 100, outputTokens: 12, cachedInputTokens: 90 } };
			},
		};
		contextAskService._getCachedPrefixAnchor = mock(() => ({
			adapter: fakeAdapter as never,
			provider: "anthropic",
			credentialId: "cred-1",
			capturedAt: Date.now(),
			contextSummary: "Compact v1",
			lastMessageId: "m-1",
			lastMessageSeq: 1,
			params: {
				conversationId: "conv-child-1",
				promptCacheKey: "original-cache-key",
				stickySessionKey: "child-1",
				content: "prev user",
				model: "claude-sonnet-4-6",
				cwd: "/tmp",
				history: [{ role: "user", content: "Older turn already in cache" }],
				tools: [{ name: "Read", description: "Read file", inputSchema: {} }],
				toolResults: [],
				maxOutputTokens: 32_000,
			},
		}));
		const summaryGenerateMock = mock(async () => ({ text: "should not fall back" }));
		contextAskService._generate = summaryGenerateMock;

		const progress: number[] = [];
		const result = await contextAskService.ask({
			callerNarratorId: "parent-1",
			targetNarratorId: "child-1",
			questions: ["What is the latest reply?"],
			locale: "en",
			onProgress: (chars) => progress.push(chars),
		});

		expect(result.executionMode).toBe("primary_cached");
		expect(result.answer).toBe("Primary cached brief answer.");
		expect(summaryGenerateMock).not.toHaveBeenCalled();
		expect(capturedParams).toHaveLength(1);
		const params = capturedParams[0];
		expect(params.textOnly).toBe(true);
		expect(params.resetUpstreamSession).toBe(true);
		expect(params.transportSessionKey).toStartWith("context-brief:child-1:");
		expect(params.transportSessionKey).toBe(params.conversationId);
		expect(params.promptCacheKey).toBe("original-cache-key");
		expect(params.stickySessionKey).toBe("child-1");
		expect(params.replay?.credentialId).toBe("cred-1");
		expect(params.content).toBe("prev user");
		// Preserves original tools array for prompt-cache prefix compatibility.
		expect(params.tools).toEqual([{ name: "Read", description: "Read file", inputSchema: {} }]);
		// Bounds maxOutputTokens below the 64k summary default.
		expect(params.maxOutputTokens).toBe(8_192);
		expect(params.additionalMessages).toHaveLength(1);
		expect(params.additionalMessages?.at(-1)?.role).toBe("user");
		const suffix = params.additionalMessages?.at(-1)?.content ?? "";
		expect(suffix).toContain("Do NOT call any tools");
		expect(suffix).toContain("Fresh assistant reply after last request");
		// Only the messages persisted after the anchor's last message are appended.
		expect(suffix).not.toContain("Older turn already in cache");
		expect(suffix).toContain("What is the latest reply?");
		expect(progress).toEqual([15, 28]);
	});

	test("falls back automatically to summary_model when cached anchor is stale after compact or fails", async () => {
		narratorService.getById = mock(async () => makeTarget("Compact v2 (newer)"));
		narratorService.getContextAskHistorySnapshot = mock(async () =>
			makeSnapshot([makeMessage(1, "New turn")]),
		);
		const chatSpy = mock(async function* () {
			yield { type: "text" as const, content: "should not run" };
		});
		contextAskService._getCachedPrefixAnchor = mock(() => ({
			adapter: {
				isConnectionCurrent: () => true,
				chat: chatSpy,
			} as never,
			provider: "anthropic",
			capturedAt: Date.now(),
			contextSummary: "Compact v1 (stale)",
			lastMessageId: "m-1",
			params: {
				conversationId: "conv-child-1",
				stickySessionKey: "child-1",
				content: "prev",
				model: "claude-sonnet-4-6",
				cwd: "/tmp",
				history: [],
				tools: [],
				toolResults: [],
			},
		}));
		contextAskService._generate = mock(async () => ({ text: "Fallback summary answer" }));

		const result = await contextAskService.ask({
			callerNarratorId: "parent-1",
			targetNarratorId: "child-1",
			questions: ["Status?"],
		});

		expect(result.executionMode).toBe("summary_model");
		expect(result.answer).toBe("Fallback summary answer");
		expect(chatSpy).not.toHaveBeenCalled();

		// Explicit mode="primary_cached" rejects when anchor is unavailable/stale.
		await expect(
			contextAskService.ask({
				callerNarratorId: "parent-1",
				targetNarratorId: "child-1",
				mode: "primary_cached",
			}),
		).rejects.toThrow("Primary cached ContextBrief is unavailable");
	});

	test("captures all trailing messages after lastMessageId and rejects anchors whose lastMessageId was compacted away", async () => {
		narratorService.getById = mock(async () => makeTarget("Compact v1"));
		narratorService.getContextAskHistorySnapshot = mock(async () =>
			makeSnapshot([
				makeMessage(1, "Cached message 1"),
				makeMessage(2, "Delta A"),
				makeMessage(3, "Delta B"),
				makeMessage(4, "Delta C"),
			]),
		);
		const capturedSuffixes: string[] = [];
		const fakeAdapter = {
			isConnectionCurrent: () => true,
			async *chat(params: ChatParams) {
				capturedSuffixes.push(params.additionalMessages?.at(-1)?.content ?? "");
				yield { text: "All deltas seen." };
			},
		};
		contextAskService._getCachedPrefixAnchor = mock(() => ({
			adapter: fakeAdapter as never,
			provider: "anthropic",
			capturedAt: Date.now(),
			contextSummary: "Compact v1",
			lastMessageId: "m-1",
			params: {
				conversationId: "conv-child-1",
				stickySessionKey: "child-1",
				content: "prev",
				model: "claude-sonnet-4-6",
				cwd: "/tmp",
				history: [],
				tools: [],
				toolResults: [],
			},
		}));

		const fresh = await contextAskService.ask({
			callerNarratorId: "parent-1",
			targetNarratorId: "child-1",
			questions: ["List deltas"],
		});
		expect(fresh.executionMode).toBe("primary_cached");
		expect(capturedSuffixes[0]).toContain("Delta A");
		expect(capturedSuffixes[0]).toContain("Delta B");
		expect(capturedSuffixes[0]).toContain("Delta C");

		// If lastMessageId is no longer in the persisted snapshot (e.g., compacted/reverted), fall back.
		contextAskService._getCachedPrefixAnchor = mock(() => ({
			adapter: fakeAdapter as never,
			provider: "anthropic",
			capturedAt: Date.now(),
			contextSummary: "Compact v1",
			lastMessageId: "m-compacted-out",
			params: {
				conversationId: "conv-child-1",
				stickySessionKey: "child-1",
				content: "prev",
				model: "claude-sonnet-4-6",
				cwd: "/tmp",
				history: [],
				tools: [],
				toolResults: [],
			},
		}));
		contextAskService._generate = mock(async () => ({ text: "Fallback after missing anchor id" }));
		const stale = await contextAskService.ask({
			callerNarratorId: "parent-1",
			targetNarratorId: "child-1",
			questions: ["List deltas"],
		});
		expect(stale.executionMode).toBe("summary_model");
		expect(stale.answer).toBe("Fallback after missing anchor id");
	});

	test("caps in-flight primary_cached forks per target and falls back to the summary model", async () => {
		narratorService.getById = mock(async () => makeTarget("Compact v1"));
		narratorService.getContextAskHistorySnapshot = mock(async () =>
			makeSnapshot([makeMessage(1, "cached"), makeMessage(2, "delta")]),
		);
		let releaseFirst: () => void = () => {};
		const firstBlocked = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		let started: () => void = () => {};
		const firstStarted = new Promise<void>((resolve) => {
			started = resolve;
		});
		const chat = mock(async function* () {
			started();
			await firstBlocked;
			yield { text: "Primary brief." };
		});
		contextAskService._getCachedPrefixAnchor = mock(() => ({
			adapter: {
				isConnectionCurrent: () => true,
				chat,
			} as never,
			provider: "anthropic",
			capturedAt: Date.now(),
			contextSummary: "Compact v1",
			lastMessageId: "m-1",
			params: {
				conversationId: "conv-child-1",
				stickySessionKey: "child-1",
				content: "prev",
				model: "claude-sonnet-4-6",
				cwd: "/tmp",
				history: [],
				tools: [],
				toolResults: [],
			},
		}));
		contextAskService._generate = mock(async () => ({ text: "Summary while busy" }));

		const first = contextAskService.ask({
			callerNarratorId: "parent-1",
			targetNarratorId: "child-1",
		});
		await firstStarted;
		const second = await contextAskService.ask({
			callerNarratorId: "parent-2",
			targetNarratorId: "child-1",
		});
		expect(second.executionMode).toBe("summary_model");
		expect(second.answer).toBe("Summary while busy");
		releaseFirst();
		expect((await first).executionMode).toBe("primary_cached");
		expect(chat).toHaveBeenCalledTimes(1);

		// The slot is released once the first fork finishes.
		const third = await contextAskService.ask({
			callerNarratorId: "parent-2",
			targetNarratorId: "child-1",
		});
		expect(third.executionMode).toBe("primary_cached");
	});

	test("rejects truncated or tool-calling primary_cached responses instead of reporting success", async () => {
		narratorService.getById = mock(async () => makeTarget("Compact v1"));
		narratorService.getContextAskHistorySnapshot = mock(async () =>
			makeSnapshot([makeMessage(1, "cached"), makeMessage(2, "delta")]),
		);
		contextAskService._generate = mock(async () => ({ text: "Complete summary fallback" }));

		const makeIncompleteAnchor = (chat: () => AsyncGenerator<Record<string, unknown>>) => ({
			adapter: {
				isConnectionCurrent: () => true,
				chat,
			} as never,
			provider: "anthropic",
			capturedAt: Date.now(),
			contextSummary: "Compact v1",
			lastMessageId: "m-1",
			params: {
				conversationId: "conv-child-1",
				stickySessionKey: "child-1",
				content: "prev",
				model: "claude-sonnet-4-6",
				cwd: "/tmp",
				history: [],
				tools: [],
				toolResults: [],
			},
		});

		// Output hit max_tokens after emitting partial text: auto falls back, explicit fails.
		contextAskService._getCachedPrefixAnchor = mock(() =>
			makeIncompleteAnchor(async function* () {
				yield { text: "Partial answer cut off mid-sentence" };
				yield { stopReason: "max_tokens" };
			}),
		);
		const autoTruncated = await contextAskService.ask({
			callerNarratorId: "parent-1",
			targetNarratorId: "child-1",
		});
		expect(autoTruncated.executionMode).toBe("summary_model");
		expect(autoTruncated.answer).toBe("Complete summary fallback");

		const explicitTruncated = await contextAskService
			.ask({
				callerNarratorId: "parent-1",
				targetNarratorId: "child-1",
				mode: "primary_cached",
			})
			.then(
				() => null,
				(error: unknown) => error,
			);
		expect(String(explicitTruncated)).toContain("incomplete stop reason: max_tokens");

		// Text preamble followed by a tool call: auto falls back, explicit fails.
		contextAskService._getCachedPrefixAnchor = mock(() =>
			makeIncompleteAnchor(async function* () {
				yield { text: "Let me inspect the repository first." };
				yield {
					toolUses: [{ toolUseId: "tu-1", name: "Read", input: { file_path: "README.md" } }],
					stopReason: "tool_use",
				};
			}),
		);
		const autoToolCall = await contextAskService.ask({
			callerNarratorId: "parent-1",
			targetNarratorId: "child-1",
		});
		expect(autoToolCall.executionMode).toBe("summary_model");
		expect(autoToolCall.answer).toBe("Complete summary fallback");

		const explicitToolCall = await contextAskService
			.ask({
				callerNarratorId: "parent-1",
				targetNarratorId: "child-1",
				mode: "primary_cached",
			})
			.then(
				() => null,
				(error: unknown) => error,
			);
		expect(String(explicitToolCall)).toContain("attempted a tool call");
	});

	test("gives the primary attempt and the summary fallback separate budgets", async () => {
		narratorService.getById = mock(async () => makeTarget("Compact v1"));
		narratorService.getContextAskHistorySnapshot = mock(async () =>
			makeSnapshot([makeMessage(1, "cached"), makeMessage(2, "delta")]),
		);
		const hangingChat = mock(async function* (params: { signal?: AbortSignal }) {
			await new Promise<void>((_, reject) => {
				params.signal?.addEventListener("abort", () => reject(params.signal?.reason), {
					once: true,
				});
			});
			yield { text: "never" };
		});
		contextAskService._getCachedPrefixAnchor = mock(() => ({
			adapter: {
				isConnectionCurrent: () => true,
				chat: hangingChat,
			} as never,
			provider: "anthropic",
			capturedAt: Date.now(),
			contextSummary: "Compact v1",
			lastMessageId: "m-1",
			params: {
				conversationId: "conv-child-1",
				stickySessionKey: "child-1",
				content: "prev",
				model: "claude-sonnet-4-6",
				cwd: "/tmp",
				history: [],
				tools: [],
				toolResults: [],
			},
		}));
		contextAskService._generate = mock(async () => ({ text: "Fallback after slow primary" }));

		// A primary attempt that runs out of its budget falls back in auto mode.
		const fallback = await contextAskService.ask({
			callerNarratorId: "parent-1",
			targetNarratorId: "child-1",
			primaryTimeoutMs: 20,
		});
		expect(fallback.executionMode).toBe("summary_model");
		expect(fallback.answer).toBe("Fallback after slow primary");

		// An explicit primary_cached request reports the timeout.
		const explicit = await contextAskService
			.ask({
				callerNarratorId: "parent-1",
				targetNarratorId: "child-1",
				mode: "primary_cached",
				primaryTimeoutMs: 20,
			})
			.then(
				() => null,
				(error: unknown) => error,
			);
		expect(explicit).toBeInstanceOf(ContextBriefTimeoutError);

		// The summary model's own budget yields a timeout error, not a generic failure.
		contextAskService._generate = mock(
			(_payload: string, _system: string, _meta: unknown, signal?: AbortSignal) =>
				new Promise((_, reject) => {
					signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
				}),
		) as unknown as typeof contextAskService._generate;
		const slowSummary = await contextAskService
			.ask({
				callerNarratorId: "parent-1",
				targetNarratorId: "child-1",
				mode: "summary_model",
				summaryTimeoutMs: 20,
			})
			.then(
				() => null,
				(error: unknown) => error,
			);
		expect(slowSummary).toBeInstanceOf(ContextBriefTimeoutError);
		expect((slowSummary as ContextBriefTimeoutError).timeoutMs).toBe(20);
	});
});

describe("ContextBrief primary_cached replay authorization", () => {
	const suffix = Date.now().toString(36);
	const callerUser = `brief-caller-user-${suffix}`;
	const otherUser = `brief-other-user-${suffix}`;
	const callerId = `brief-caller-${suffix}`;
	const ownedTargetId = `brief-owned-${suffix}`;
	const inheritingSubagentId = `brief-inherit-${suffix}`;
	const foreignTargetId = `brief-foreign-${suffix}`;
	const ids = [callerId, ownedTargetId, inheritingSubagentId, foreignTargetId];

	beforeAll(async () => {
		const now = new Date().toISOString();
		await db.insert(users).values(
			[callerUser, otherUser].map((id) => ({
				id,
				username: id,
				passwordHash: "unused",
				role: "user" as const,
				createdAt: now,
			})),
		);
		await db.insert(narrators).values([
			{
				id: callerId,
				title: "Caller",
				model: "claude-sonnet-4-6",
				ownerUserId: callerUser,
				createdAt: now,
				updatedAt: now,
			},
			{
				id: ownedTargetId,
				title: "Owned",
				ownerUserId: callerUser,
				createdAt: now,
				updatedAt: now,
			},
			{
				id: inheritingSubagentId,
				title: "Inheriting subagent",
				type: "subagent",
				variant: "subagent:general",
				subagentType: "general",
				parentNarratorId: callerId,
				aclRootNarratorId: callerId,
				policySourceNarratorId: callerId,
				runtimeRegistrationJson: delegationRegistration(callerId, "general"),
				model: FOLLOW_PARENT_MODEL,
				ownerUserId: callerUser,
				createdAt: now,
				updatedAt: now,
			},
			{
				id: foreignTargetId,
				title: "Foreign",
				ownerUserId: otherUser,
				visibility: "private",
				createdAt: now,
				updatedAt: now,
			},
		]);
		// Read is enough for ContextBrief to read persisted messages, not to replay.
		await db.insert(aclGrants).values({
			id: `brief-grant-${suffix}`,
			principalType: "user",
			principalId: callerUser,
			scopeType: "narrator",
			scopeId: foreignTargetId,
			capability: "read",
			createdAt: now,
		});
	});

	afterAll(async () => {
		await db.delete(aclGrants).where(eq(aclGrants.scopeId, foreignTargetId));
		await db.delete(narrators).where(inArray(narrators.id, ids));
		await db.delete(users).where(inArray(users.id, [callerUser, otherUser]));
	});

	function installAnchor(
		chat: (params: Record<string, unknown>) => AsyncGenerator<{ text?: string }>,
		overrides: { provider?: string; model?: string } = {},
	) {
		contextAskService._getCachedPrefixAnchor = mock(() => ({
			adapter: {
				isConnectionCurrent: () => true,
				chat,
			} as never,
			provider: overrides.provider ?? "anthropic",
			credentialId: "target-credential",
			capturedAt: Date.now(),
			contextSummary: null,
			lastMessageId: "m-1",
			params: {
				conversationId: "conv-target",
				stickySessionKey: "target",
				content: "prev",
				model: overrides.model ?? "claude-sonnet-4-6",
				cwd: "/tmp",
				history: [],
				tools: [],
				toolResults: [],
			},
		}));
	}

	test("replays the target's prefix when the caller's user may write and read it", async () => {
		contextAskService._canReplayTargetPrefix = originalCanReplayTargetPrefix;
		narratorService.getById = mock(async () => makeTarget(null, ownedTargetId));
		narratorService.getContextAskHistorySnapshot = mock(async () =>
			makeSnapshot([makeMessage(1, "cached"), makeMessage(2, "delta")]),
		);
		const chat = mock(async function* () {
			yield { text: "Primary brief." };
		});
		installAnchor(chat);
		contextAskService._generate = mock(async () => ({ text: "summary" }));
		const result = await contextAskService.ask({
			callerNarratorId: callerId,
			targetNarratorId: ownedTargetId,
			userId: callerUser,
		});
		expect(result.executionMode).toBe("primary_cached");
		expect(chat).toHaveBeenCalledTimes(1);
	});

	test("falls back to summary_model when the caller's user may only read the target", async () => {
		contextAskService._canReplayTargetPrefix = originalCanReplayTargetPrefix;
		narratorService.getById = mock(async () => makeTarget(null, foreignTargetId));
		narratorService.getContextAskHistorySnapshot = mock(async () =>
			makeSnapshot([makeMessage(1, "cached"), makeMessage(2, "delta")]),
		);
		const chat = mock(async function* () {
			yield { text: "must not replay" };
		});
		installAnchor(chat);
		contextAskService._generate = mock(async () => ({ text: "Summary-model brief" }));
		const result = await contextAskService.ask({
			callerNarratorId: callerId,
			targetNarratorId: foreignTargetId,
			userId: callerUser,
		});
		expect(result.executionMode).toBe("summary_model");
		expect(result.answer).toBe("Summary-model brief");
		expect(chat).not.toHaveBeenCalled();
		const explicit = await contextAskService
			.ask({
				callerNarratorId: callerId,
				targetNarratorId: foreignTargetId,
				userId: callerUser,
				mode: "primary_cached",
			})
			.then(
				() => null,
				(error: unknown) => error,
			);
		expect(String(explicit)).toContain("Primary cached ContextBrief is unavailable");
		expect(chat).not.toHaveBeenCalled();
	});

	test("replays the cached prefix for an idle model-inheriting subagent (__parent__)", async () => {
		contextAskService._canReplayTargetPrefix = originalCanReplayTargetPrefix;
		narratorService.getById = originalGetById;
		narratorService.getContextAskHistorySnapshot = mock(async () =>
			makeSnapshot([makeMessage(1, "cached"), makeMessage(2, "delta")]),
		);
		const chat = mock(async function* () {
			yield { text: "Inherited-model primary brief." };
		});
		installAnchor(chat);
		contextAskService._generate = mock(async () => ({ text: "summary" }));

		const autoResult = await contextAskService.ask({
			callerNarratorId: callerId,
			targetNarratorId: inheritingSubagentId,
			userId: callerUser,
		});
		expect(autoResult.executionMode).toBe("primary_cached");
		expect(autoResult.answer).toBe("Inherited-model primary brief.");

		const explicitResult = await contextAskService.ask({
			callerNarratorId: callerId,
			targetNarratorId: inheritingSubagentId,
			userId: callerUser,
			mode: "primary_cached",
		});
		expect(explicitResult.executionMode).toBe("primary_cached");
		expect(explicitResult.answer).toBe("Inherited-model primary brief.");
		expect(chat).toHaveBeenCalledTimes(2);
	});

	test("pins balanced aggregation resolution to the anchor provider without advancing round-robin", async () => {
		const aggId = "ctx-brief-balanced-sticky";
		const prevAggs = settings.agent.modelAggregations;
		const prevCallerModel = "anthropic:claude-sonnet-4-6";
		settings.agent.modelAggregations = [
			...(prevAggs ?? []),
			{
				id: aggId,
				name: "Balanced test",
				models: ["anthropic:claude-sonnet-4-6", "openai:gpt-5.4"],
				routingMode: "balanced",
			},
		];
		await db
			.update(narrators)
			.set({ model: `${AGG_MODEL_PREFIX}${aggId}` })
			.where(eq(narrators.id, callerId));
		try {
			contextAskService._canReplayTargetPrefix = originalCanReplayTargetPrefix;
			narratorService.getById = originalGetById;
			narratorService.getContextAskHistorySnapshot = mock(async () =>
				makeSnapshot([makeMessage(1, "cached"), makeMessage(2, "delta")]),
			);
			const chat = mock(async function* () {
				yield { text: "Sticky balanced primary brief." };
			});
			// Anchor lives on the second member ("openai") while the round-robin cursor is at index 0 ("anthropic").
			installAnchor(chat, { provider: "openai", model: "openai:gpt-5.4" });
			contextAskService._generate = mock(async () => ({ text: "summary" }));

			const result = await contextAskService.ask({
				callerNarratorId: callerId,
				targetNarratorId: inheritingSubagentId,
				userId: callerUser,
				mode: "primary_cached",
			});
			expect(result.executionMode).toBe("primary_cached");
			expect(result.answer).toBe("Sticky balanced primary brief.");
			expect(chat).toHaveBeenCalledTimes(1);
			// The balanced round-robin cursor must still point to the first slot.
			expect(resolveAggregation(aggId)).toBe("anthropic:claude-sonnet-4-6");
		} finally {
			settings.agent.modelAggregations = prevAggs;
			await db.update(narrators).set({ model: prevCallerModel }).where(eq(narrators.id, callerId));
		}
	});
});
