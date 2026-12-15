import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
	forgetCachedPrefixAnchor,
	getCachedPrefixAnchor,
	rememberCachedPrefixAnchor,
} from "../../lib/agent/cached-prefix-fork";
import type { ChatParams, ParsedStreamEvent, ProviderAdapter } from "../../lib/agent/provider";
import { resolveCompactUsePrimaryModel, settings } from "../../lib/settings";
import { narratorContext } from "../narrator-context";
import { narratorService } from "../narrator-service";

function makePrimaryAdapter(options?: {
	text?: string;
	throwError?: Error;
	onChat?: (params: ChatParams) => void;
}): ProviderAdapter {
	return {
		supportsDiagnosticFork: () => true,
		formatTools: () => [],
		buildHistory: async () => ({ history: [] }),
		injectSystemPrompt: () => {},
		generate: async () => "",
		generateWithMeta: async () => ({ text: "" }),
		generateWithHistory: async () => "",
		async *chat(params: ChatParams): AsyncGenerator<ParsedStreamEvent> {
			options?.onChat?.(params);
			if (options?.throwError) throw options.throwError;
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

const origCompactUsePrimaryModel = settings.agent.compactUsePrimaryModel;
const spies: Array<{ mockRestore: () => void }> = [];
const TEST_NARRATOR_ID = "compact-primary-test-narrator";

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
	test("forks cached primary-model prefix, streams deltas, and includes trailing messages", async () => {
		let capturedParams: ChatParams | undefined;
		const adapter = makePrimaryAdapter({
			onChat: (p) => {
				capturedParams = p;
			},
		});
		rememberCachedPrefixAnchor(
			TEST_NARRATOR_ID,
			adapter,
			makeAnchorParams(),
			"anthropic",
			"cred-primary",
			() => true,
		);
		const anchor = getCachedPrefixAnchor(TEST_NARRATOR_ID);
		if (!anchor) throw new Error("expected anchor");

		spies.push(
			spyOn(narratorService, "getById").mockResolvedValue({
				id: TEST_NARRATOR_ID,
				contextSummary: null,
			} as never),
		);

		const textChunks: string[] = [];
		const reasoningChunks: string[] = [];
		const result = await narratorContext.generatePrimaryModelCompactSummary(
			TEST_NARRATOR_ID,
			"en",
			[
				{
					id: "m1",
					role: "user",
					contentText: "Old message before anchor",
					createdAt: new Date(anchor.capturedAt - 60_000).toISOString(),
				},
				{
					id: "m2",
					role: "assistant",
					contentText: "Latest assistant reply after anchor capture",
					createdAt: new Date(anchor.capturedAt + 500).toISOString(),
				},
			],
			undefined,
			(d) => {
				textChunks.push(d);
			},
			(d) => {
				reasoningChunks.push(d);
			},
		);

		expect(result).not.toBeNull();
		expect(result?.summary).toContain("Primary-model high-quality summary.");
		expect(result?.model).toBe("anthropic:claude-opus-4-6");
		expect(result?.contextPercent).toBe(18);
		expect(textChunks.join("")).toContain("Primary-model high-quality summary.");
		expect(reasoningChunks).toEqual(["analyzing prefix"]);

		expect(capturedParams?.diagnostic).toBe(true);
		expect(capturedParams?.conversationId).toBe(TEST_NARRATOR_ID);
		expect(capturedParams?.stickySessionKey).toBe("sticky-primary-1");
		expect(capturedParams?.history).toHaveLength(3);
		expect(capturedParams?.tools).toHaveLength(1);
		expect(capturedParams?.diagnosticFork?.suffix).toContain(
			"Latest assistant reply after anchor capture",
		);
		expect(capturedParams?.diagnosticFork?.suffix).not.toContain("Old message before anchor");
		expect(capturedParams?.diagnosticFork?.suffix).toContain("Do not call any tools");
	});

	test("returns null when no usable anchor exists so caller can fall back to summary model", async () => {
		const result = await narratorContext.generatePrimaryModelCompactSummary(TEST_NARRATOR_ID, "en");
		expect(result).toBeNull();
	});

	test("returns null on context overflow so caller can fall back to summary model", async () => {
		const adapter = makePrimaryAdapter({
			throwError: new Error("maximum context length exceeded"),
		});
		rememberCachedPrefixAnchor(
			TEST_NARRATOR_ID,
			adapter,
			makeAnchorParams(),
			"anthropic",
			"cred-primary",
			() => true,
		);
		spies.push(
			spyOn(narratorService, "getById").mockResolvedValue({
				id: TEST_NARRATOR_ID,
				contextSummary: null,
			} as never),
		);

		const result = await narratorContext.generatePrimaryModelCompactSummary(
			TEST_NARRATOR_ID,
			"en",
			[{ id: "m1", role: "user", contentText: "Hello" }],
		);
		expect(result).toBeNull();
	});

	test("falls back immediately without retrying when diagnostic fork rejects hosted tools", async () => {
		let chatCalls = 0;
		const adapter = makePrimaryAdapter({
			onChat: () => {
				chatCalls += 1;
			},
			throwError: new Error("A diagnostic fork cannot replay upstream-hosted tools"),
		});
		rememberCachedPrefixAnchor(
			TEST_NARRATOR_ID,
			adapter,
			makeAnchorParams(),
			"openai",
			"cred-primary",
			() => true,
		);
		spies.push(
			spyOn(narratorService, "getById").mockResolvedValue({
				id: TEST_NARRATOR_ID,
				contextSummary: null,
			} as never),
		);

		const result = await narratorContext.generatePrimaryModelCompactSummary(
			TEST_NARRATOR_ID,
			"en",
			[{ id: "m1", role: "user", contentText: "Hello" }],
		);
		expect(result).toBeNull();
		expect(chatCalls).toBe(1);
	});

	test("adds boundary note when beforeMessageId is provided", async () => {
		let capturedPrompt = "";
		const adapter = makePrimaryAdapter({
			onChat: (p) => {
				capturedPrompt = p.diagnosticFork?.suffix ?? "";
			},
		});
		rememberCachedPrefixAnchor(
			TEST_NARRATOR_ID,
			adapter,
			makeAnchorParams(),
			"anthropic",
			"cred-primary",
			() => true,
		);
		spies.push(
			spyOn(narratorService, "getById").mockResolvedValue({
				id: TEST_NARRATOR_ID,
				contextSummary: null,
			} as never),
		);

		const result = await narratorContext.generatePrimaryModelCompactSummary(
			TEST_NARRATOR_ID,
			"zh-CN",
			[{ id: "m1", role: "user", contentText: "Hello" }],
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			{ beforeMessageId: "m2" },
		);

		expect(result).not.toBeNull();
		expect(capturedPrompt).toContain("压缩边界");
		expect(capturedPrompt).toContain("不要调用任何工具");
	});
});
