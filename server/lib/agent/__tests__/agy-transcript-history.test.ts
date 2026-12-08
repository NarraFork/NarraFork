import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	computeAgyInputCharacters,
	extractAgyHistory,
	extractTrailingToolContinuation,
	historyPrefixFingerprint,
	injectAgySystemPrompt,
	renderHistoryReplayPrompt,
	renderMidTurnInjectionText,
} from "../agy/agy-history";
import { AgyTranscriptReader, parseTranscriptPlannerLine } from "../agy/agy-transcript";
import type { NeutralTurn } from "../projection/turns";

describe("agy-transcript & agy-history", () => {
	const tempDirs: string[] = [];
	afterEach(() => {
		while (tempDirs.length) {
			const dir = tempDirs.pop();
			if (dir) rmSync(dir, { recursive: true, force: true });
		}
	});

	test("parseTranscriptPlannerLine extracts disjoint usage and parallel tool_calls", () => {
		const line = JSON.stringify({
			type: "PLANNER_RESPONSE",
			status: "DONE",
			usage: {
				input_tokens: 120,
				cache_read_tokens: 4800,
				output_tokens: 85,
				thinking_tokens: 40,
			},
			tool_calls: [
				{ name: "mcp_n_Read", args: { path: "a.ts", toolSummary: "Read a.ts" } },
				{ name: "mcp_n_Read", args: { path: "b.ts" } },
			],
		});
		const parsed = parseTranscriptPlannerLine(line);
		expect(parsed).not.toBeNull();
		expect(parsed?.usage).toEqual({
			promptTokens: 4920,
			inputTokens: 120,
			completionTokens: 85,
			cachedInputTokens: 4800,
			reasoningTokens: 40,
			cacheReported: true,
		});
		expect(parsed?.toolCalls).toHaveLength(2);
		expect(parsed?.toolCalls[0]?.rawName).toBe("mcp_n_Read");
		expect(parsed?.toolCalls[1]?.args).toEqual({ path: "b.ts" });

		// Real `agy` writes top-level input_tokens / cache_read_tokens / output_tokens.
		const topLevelLine = JSON.stringify({
			step_index: 7,
			type: "PLANNER_RESPONSE",
			status: "DONE",
			input_tokens: 2300,
			cache_read_tokens: 1686,
			output_tokens: 55,
			tool_calls: [{ name: "mcp_n_LookupSecret", args: { key: "alpha" } }],
		});
		const topLevelParsed = parseTranscriptPlannerLine(topLevelLine);
		expect(topLevelParsed?.usage).toEqual({
			promptTokens: 3986,
			inputTokens: 2300,
			completionTokens: 55,
			cachedInputTokens: 1686,
			cacheReported: true,
		});
		expect(topLevelParsed?.toolCalls).toHaveLength(1);

		// Non-planner lines are ignored.
		expect(parseTranscriptPlannerLine(JSON.stringify({ type: "USER_INPUT" }))).toBeNull();
		expect(parseTranscriptPlannerLine("not json")).toBeNull();
	});

	test("AgyTranscriptReader reads only newly appended steps incrementally", () => {
		const dir = mkdtempSync(join(tmpdir(), "agy-transcript-"));
		tempDirs.push(dir);
		const file = join(dir, "transcript_full.jsonl");
		const step1 = JSON.stringify({
			type: "PLANNER_RESPONSE",
			status: "DONE",
			usage: { input_tokens: 50, cache_read_tokens: 0, output_tokens: 10 },
			tool_calls: [{ name: "mcp_n_Read", args: { path: "x.ts" } }],
		});
		writeFileSync(file, `${step1}\n`, "utf8");

		const reader = new AgyTranscriptReader("fake-session", file);
		const first = reader.readNewSteps();
		expect(first).toHaveLength(1);
		expect(first[0]?.usage?.inputTokens).toBe(50);

		// Reading again without writes yields nothing.
		expect(reader.readNewSteps()).toEqual([]);

		// Appending a partial line followed by completion reads cleanly.
		const step2 = JSON.stringify({
			type: "PLANNER_RESPONSE",
			status: "DONE",
			usage: { input_tokens: 20, cache_read_tokens: 500, output_tokens: 30 },
		});
		appendFileSync(file, step2.slice(0, 20), "utf8");
		expect(reader.readNewSteps()).toEqual([]);
		appendFileSync(file, `${step2.slice(20)}\n`, "utf8");
		const second = reader.readNewSteps();
		expect(second).toHaveLength(1);
		expect(second[0]?.usage?.cachedInputTokens).toBe(500);
	});

	test("agy-history injects system prompt, detects trailing tool continuations, fingerprints prefixes, and renders replays with images", () => {
		const turns: NeutralTurn[] = [
			{
				kind: "input",
				items: [
					{
						envelopeId: "e1",
						role: "user",
						text: "Inspect file and image",
						images: [{ mediaType: "image/png", format: "png", base64: "IMG1" }],
					},
				],
			},
			{
				kind: "assistant",
				envelopeId: "e2",
				items: [
					{
						kind: "tool_call",
						blockId: "b1",
						wireId: "agy_call_1",
						name: "Read",
						input: { path: "foo.ts" },
					},
				],
			},
			{
				kind: "tool_results",
				envelopeId: "e3",
				results: [
					{
						wireId: "agy_call_1",
						name: "Read",
						isError: false,
						text: "export const x = 1;",
						images: [{ mediaType: "image/jpeg", format: "jpg", base64: "IMG2" }],
					},
				],
			},
			{
				kind: "input",
				items: [
					{
						envelopeId: "e4",
						role: "sys",
						text: "Updated cwd context",
						images: [],
					},
				],
			},
		];

		const history: unknown[] = [...turns];
		injectAgySystemPrompt(history, "You are NarraFork.");
		const extracted = extractAgyHistory(history);
		expect(extracted.injectedSystemPrompt).toBe("You are NarraFork.");
		expect(extracted.turns).toHaveLength(4);

		const cont = extractTrailingToolContinuation(extracted.turns);
		expect(cont).not.toBeNull();
		if (!cont) return;
		expect(cont.results[0]?.wireId).toBe("agy_call_1");
		expect(cont.trailingInputs).toHaveLength(1);
		expect(renderMidTurnInjectionText(cont.trailingInputs)).toContain("Updated cwd context");

		// Prefix fingerprint stays stable when new turns append, changes when prefix changes.
		const fpBefore = historyPrefixFingerprint(extracted.turns, 2);
		const extended: NeutralTurn[] = [
			...extracted.turns,
			{
				kind: "assistant",
				envelopeId: "e5",
				items: [{ kind: "text", blockId: "b2", text: "Done" }],
			},
		];
		expect(historyPrefixFingerprint(extended, 2)).toBe(fpBefore);
		const firstTurn = turns[0];
		expect(firstTurn).toBeDefined();
		if (!firstTurn) return;
		const edited: NeutralTurn[] = [
			{
				kind: "input",
				items: [{ envelopeId: "e1", role: "user", text: "Edited prompt", images: [] }],
			},
			...extracted.turns.slice(1),
		];
		expect(historyPrefixFingerprint(edited, 2)).not.toBe(fpBefore);

		// Replay prompt includes prior history inside <conversation_history> and places the latest
		// active input turn cleanly outside it so reflections and user guidance are never buried.
		const replay = renderHistoryReplayPrompt(extracted.turns);
		expect(replay[0]?.type).toBe("text");
		const replayText = (replay[0] as { text: string }).text;
		expect(replayText).toContain("<conversation_history>");
		expect(replayText).toContain("export const x = 1;");
		const historyEnd = replayText.indexOf("</conversation_history>");
		const trailingPos = replayText.indexOf("Updated cwd context");
		expect(historyEnd).toBeGreaterThan(0);
		expect(trailingPos).toBeGreaterThan(historyEnd);
		const imageBlocks = replay.filter((b) => b.type === "image");
		expect(imageBlocks).toHaveLength(2);

		// Single-turn input skips replay wrapper.
		const single = renderHistoryReplayPrompt([firstTurn]);
		expect((single[0] as { text: string }).text).toBe("Inspect file and image");

		const chars = computeAgyInputCharacters("Sys", extracted.turns, "Docs");
		expect(chars.systemChars).toBe(3);
		expect(chars.toolsChars).toBe(4);
		expect(chars.totalChars).toBeGreaterThan(7);
	});
});
