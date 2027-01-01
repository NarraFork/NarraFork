/**
 * Live Compact (边做边压) model-only projection:
 * L1 folds an oversized result at ingress, L2 folds stale rounds above the start line,
 * the rewrite guard defers a costly batch, and LiveCompact reads the archive back.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { settings } from "../../settings";
import type { DbMessage } from "../provider";
import { buildAdapterHistory } from "../history-build";
import { LoopTranscript } from "../loop-transcript";
import {
	LIVE_COMPACT_ARCHIVE_ID,
	LIVE_COMPACT_FOLD_PREFIX,
	LIVE_COMPACT_NOTICE_ENVELOPE,
	compactIdRanges,
	liveCompactEnabledFor,
	liveCompactStats,
	liveCompactUsableWindow,
	loadLiveCompactState,
	readArchive,
	resolveLiveCompactConfig,
	saveLiveCompactState,
	setLiveCompactOverride,
} from "../live-compact";
import { OpenAIProvider } from "../openai-provider";
import { projectHistory, type NeutralTurn } from "../projection";
import { liveCompactTool } from "../tools/live-compact";
import type { ToolContext } from "../types";

const NARRATOR = "narrator-live-compact-test";
const TARGET = { strict: false } as const;
const CARD_MARKER = "[live-compact]";

const saved = settings.agent.liveCompact;

function setLiveCompact(patch: Partial<NonNullable<typeof saved>>) {
	settings.agent.liveCompact = {
		enabled: true,
		localCut: true,
		stageFold: false,
		preset: "latest",
		ingressMinTokens: 0,
		minTokens: 1_000,
		keepRounds: 2,
		maxRewriteRatio: 0,
		minResultTokens: 500,
		...patch,
	};
}

function rowsWithSteps(
	steps: Array<{ id: string; output: string; isError?: boolean; name?: string }>,
): DbMessage[] {
	const transcript = new LoopTranscript([
		{
			id: "user-1",
			role: "user",
			contentText: "do the work",
			contentJson: [{ type: "text", text: "do the work" }],
			parentToolUseId: null,
			messageUuid: null,
		},
	]);
	for (const step of steps) {
		transcript.appendStep([
			{
				type: "tool_use",
				toolUseId: step.id,
				name: step.name ?? "Read",
				input: { file_path: `${step.id}.txt` },
			},
		]);
		transcript.settleTool(step.id, {
			output: step.output,
			...(step.isError ? { isError: true } : {}),
		});
	}
	return transcript.rows;
}

function resultTexts(turns: readonly NeutralTurn[]): string[] {
	return turns.flatMap((turn) =>
		turn.kind === "tool_results" ? turn.results.map((result) => result.text) : [],
	);
}

function archiveIdOf(card: string): string | undefined {
	return /archive: ([a-f0-9]{24})/.exec(card)?.[1];
}

function toolContext(narratorId = NARRATOR): ToolContext {
	return {
		narratorId,
		cwd: "/tmp",
		signal: new AbortController().signal,
		locale: "en",
		requestPermission: async () => ({ behavior: "allow" }),
	};
}

beforeEach(() => {
	settings.agent.liveCompact = { ...saved };
});

afterEach(() => {
	settings.agent.liveCompact = saved;
});

describe("Live Compact projection", () => {
	test("off by default: history is unchanged", async () => {
		settings.agent.liveCompact = { ...saved, enabled: false };
		expect(resolveLiveCompactConfig()).toBeNull();
		const output = "A".repeat(30_000);
		const { turns } = await projectHistory(rowsWithSteps([{ id: "c1", output }]), TARGET, NARRATOR);
		expect(resultTexts(turns)).toEqual([output]);
	});

	test("L1: one oversized non-error result is folded at ingress and archived", async () => {
		setLiveCompact({ localCut: false, ingressMinTokens: 3_000 });
		const big = "A".repeat(30_000);
		const failed = "B".repeat(30_000);
		const readback = "R".repeat(30_000);
		const rows = rowsWithSteps([
			{ id: "c1", output: big, name: "Bash" },
			{ id: "c2", output: failed, isError: true },
			{ id: "c3", output: readback, name: "LiveCompact" },
		]);
		const { turns } = await projectHistory(rows, TARGET, NARRATOR);
		const texts = resultTexts(turns);
		const card = texts[0];
		expect(card.startsWith(CARD_MARKER)).toBe(true);
		const id = archiveIdOf(card);
		expect(id).toMatch(LIVE_COMPACT_ARCHIVE_ID);
		expect(card).toContain("LiveCompact");
		expect(readArchive(NARRATOR, id!)).toBe(big);
		// Failure diagnostics are never folded.
		expect(texts[1]).toBe(failed);
		// A LiveCompact read-back stays as read; folding it again would loop.
		expect(texts[2]).toBe(readback);
		// Stored rows keep the original output.
		expect(JSON.stringify(rows)).toContain(big.slice(0, 100));
	});

	test("L2: stale rounds fold above the start line, recent rounds stay intact", async () => {
		setLiveCompact({ keepRounds: 2, minTokens: 1_000, minResultTokens: 500 });
		const outputs = Array.from({ length: 5 }, (_, index) => `${index}:${"C".repeat(4_000)}`);
		const rows = rowsWithSteps(outputs.map((output, index) => ({ id: `c${index}`, output })));
		const { turns } = await projectHistory(rows, TARGET, NARRATOR);
		const texts = resultTexts(turns);
		expect(texts).toHaveLength(5);
		for (const index of [0, 1, 2]) expect(texts[index].startsWith(CARD_MARKER)).toBe(true);
		expect(texts[3]).toBe(outputs[3]);
		expect(texts[4]).toBe(outputs[4]);
	});

	test("L2: below the start line nothing is folded", async () => {
		setLiveCompact({ keepRounds: 1, minTokens: 10_000_000, minResultTokens: 500 });
		const outputs = Array.from({ length: 4 }, (_, index) => `${index}:${"D".repeat(4_000)}`);
		const rows = rowsWithSteps(outputs.map((output, index) => ({ id: `c${index}`, output })));
		const { turns } = await projectHistory(rows, TARGET, NARRATOR);
		expect(resultTexts(turns)).toEqual(outputs);
	});

	test("L2: the rewrite guard defers a batch whose rewritten suffix outweighs the saving", async () => {
		setLiveCompact({ keepRounds: 2, minTokens: 1_000, minResultTokens: 500, maxRewriteRatio: 1 });
		const outputs = Array.from({ length: 5 }, (_, index) => `${index}:${"E".repeat(4_000)}`);
		const rows = rowsWithSteps(outputs.map((output, index) => ({ id: `c${index}`, output })));
		const { turns } = await projectHistory(rows, TARGET, NARRATOR);
		expect(resultTexts(turns)).toEqual(outputs);
	});

	test("L2: short results below minResultTokens are left alone", async () => {
		setLiveCompact({ keepRounds: 1, minTokens: 100, minResultTokens: 5_000 });
		const outputs = ["small-0", "small-1", "small-2"];
		const rows = rowsWithSteps(outputs.map((output, index) => ({ id: `c${index}`, output })));
		const { turns } = await projectHistory(rows, TARGET, NARRATOR);
		expect(resultTexts(turns)).toEqual(outputs);
	});

	test("a provider's built history carries the card instead of the original text", async () => {
		setLiveCompact({ localCut: false, ingressMinTokens: 3_000 });
		const big = `BEGIN-${"I".repeat(29_980)}-END`;
		const rows = rowsWithSteps([{ id: "c1", output: big, name: "Bash" }]);
		const provider = new OpenAIProvider({
			id: "lc-test",
			name: "lc-test",
			prefix: "lc-test",
			apiKey: "unused",
			baseUrl: "https://example.invalid/v1",
			defaultModel: "test-model",
			apiMode: "completions",
		});
		const built = await buildAdapterHistory(
			provider,
			rows,
			{ provider: "lc-test", model: "kimi-k2.5" },
			{ narratorId: NARRATOR },
		);
		const wire = JSON.stringify(built.history);
		expect(wire).toContain(CARD_MARKER);
		expect(wire).not.toContain("I".repeat(5_000));
	});

	test("rebuilding the same history renders identical turns", async () => {
		setLiveCompact({ keepRounds: 1, minTokens: 100, minResultTokens: 500 });
		const outputs = Array.from({ length: 4 }, (_, index) => `${index}:${"F".repeat(4_000)}`);
		const rows = rowsWithSteps(outputs.map((output, index) => ({ id: `c${index}`, output })));
		const first = await projectHistory(rows, TARGET, NARRATOR);
		const second = await projectHistory(rows, TARGET, NARRATOR);
		expect(second.turns).toEqual(first.turns);
		expect(resultTexts(first.turns)[0].startsWith(CARD_MARKER)).toBe(true);
	});
});

describe("LiveCompact tool", () => {
	test("is only offered while the feature is enabled", () => {
		settings.agent.liveCompact = { ...saved, enabled: false };
		expect(liveCompactTool.isAvailable?.()).toBe(false);
		setLiveCompact({});
		expect(liveCompactTool.isAvailable?.()).toBe(true);
	});

	test("reads an archived result back by id, with offset and limit", async () => {
		setLiveCompact({ localCut: false, ingressMinTokens: 3_000 });
		const big = `HEAD-${"G".repeat(29_990)}-TAIL`;
		const rows = rowsWithSteps([{ id: "c1", output: big, name: "Bash" }]);
		const { turns } = await projectHistory(rows, TARGET, NARRATOR);
		const id = archiveIdOf(resultTexts(turns)[0])!;

		const paged = await liveCompactTool.execute({ action: "read", id }, toolContext());
		expect(paged.isError).toBeUndefined();
		expect(paged.output).toContain(big.slice(0, 20_000));
		expect(paged.output).toContain("more available");

		const full = await liveCompactTool.execute(
			{ action: "read", id, limit: 40_000 },
			toolContext(),
		);
		expect(full.isError).toBeUndefined();
		expect(full.output).toContain(big);

		const slice = await liveCompactTool.execute(
			{ action: "read", id, offset: 5, limit: 10 },
			toolContext(),
		);
		expect(slice.output).toContain(big.slice(5, 15));
		expect(slice.output).toContain("more available");
	});

	test("rejects malformed or unknown ids and scopes archives to the narrator", async () => {
		setLiveCompact({ localCut: false, ingressMinTokens: 3_000 });
		const rows = rowsWithSteps([{ id: "c1", output: "H".repeat(30_000), name: "Bash" }]);
		const { turns } = await projectHistory(rows, TARGET, NARRATOR);
		const id = archiveIdOf(resultTexts(turns)[0])!;

		const malformed = await liveCompactTool.execute(
			{ action: "read", id: "../../etc/passwd" },
			toolContext(),
		);
		expect(malformed.isError).toBe(true);

		const otherNarrator = await liveCompactTool.execute(
			{ action: "read", id },
			toolContext("someone-else"),
		);
		expect(otherNarrator.isError).toBe(true);

		const listed = await liveCompactTool.execute({ action: "list" }, toolContext());
		expect(listed.output).toContain(id);
	});

	test("requires an id for read", async () => {
		setLiveCompact({});
		const result = await liveCompactTool.execute({ action: "read" }, toolContext());
		expect(result.isError).toBe(true);
	});
});

describe("Live Compact L3 stage fold (Penro Loop)", () => {
	const MODEL = "gpt-5.4";

	function withLowThresholds<T>(fn: () => Promise<T>): Promise<T> {
		const savedThresholds = settings.agent.contextThresholds;
		settings.agent.contextThresholds = {
			standard: { compactStart: 10 },
			large: { compactStart: 10 },
		};
		return fn().finally(() => {
			settings.agent.contextThresholds = savedThresholds;
		});
	}

	function noticeTextOf(turns: readonly NeutralTurn[]): string | undefined {
		const turn = turns.find(
			(entry) =>
				entry.kind === "input" &&
				entry.items.some((item) => item.envelopeId === LIVE_COMPACT_NOTICE_ENVELOPE),
		);
		return turn && turn.kind === "input" ? turn.items[0].text : undefined;
	}

	function foldTurnTextOf(turns: readonly NeutralTurn[], foldId: string): string | undefined {
		const envelopeId = `${LIVE_COMPACT_FOLD_PREFIX}${foldId}`;
		const turn = turns.find(
			(entry) => entry.kind === "input" && entry.items.some((item) => item.envelopeId === envelopeId),
		);
		return turn && turn.kind === "input" ? turn.items[0].text : undefined;
	}

	test("urgent window: notice grants groups, fold replaces them with summary + directory, originals stay readable", async () => {
		setLiveCompact({ localCut: false, stageFold: true, ingressMinTokens: 1_000_000 });
		await withLowThresholds(async () => {
			const usable = liveCompactUsableWindow(MODEL);
			const chars = Math.ceil((usable * 0.5) / 0.3);
			const outputs = [
				`R1:${"a".repeat(chars)}`,
				`R2:${"b".repeat(chars)}`,
				`R3:${"c".repeat(chars)}`,
			];
			const rows = rowsWithSteps(outputs.map((output, index) => ({ id: `c${index}`, output })));
			const target = { strict: false, model: MODEL } as const;

			const first = await projectHistory(rows, target, NARRATOR);
			const notice = noticeTextOf(first.turns);
			expect(notice).toBeDefined();
			expect(notice).toContain("<live_compact_notice>");
			expect(notice).toContain("[Penro Loop]");
			expect(notice).toContain("Authorized: r1..r2");
			expect(notice).toContain("Largest:");

			const folded = await liveCompactTool.execute(
				{
					action: "fold",
					changes: [{ ids: ["r1", "r2"], summary: "Folded steps one and two; keep 42." }],
				},
				{ ...toolContext(), model: MODEL },
			);
			expect(folded.isError).toBeUndefined();
			expect(folded.output).toContain("folded r1, r2 → f1");

			const second = await projectHistory(rows, target, NARRATOR);
			const summaryText = foldTurnTextOf(second.turns, "f1");
			expect(summaryText).toBeDefined();
			expect(summaryText).toContain('<live_compact_summary id="f1">');
			expect(summaryText).toContain("Folded steps one and two; keep 42.");
			expect(summaryText).toContain("<penro_directory>");
			// r1 and r2 are replaced in the model view; r3 stays as a live tool result.
			const toolTurns = second.turns.filter((turn) => turn.kind === "tool_results");
			expect(toolTurns).toHaveLength(1);
			expect(resultTexts(second.turns)[0]).toContain("R3:");

			const listed = await liveCompactTool.execute({ action: "list" }, toolContext());
			expect(listed.output).toContain("f1 (work): r1, r2");
			const archiveId = /originals: ([a-f0-9]{24})/.exec(listed.output)?.[1];
			expect(archiveId).toMatch(LIVE_COMPACT_ARCHIVE_ID);
			const read = await liveCompactTool.execute({ action: "read", id: archiveId }, toolContext());
			expect(read.isError).toBeUndefined();
			expect(read.output).toContain("R1:");

			const stats = await liveCompactTool.execute({ action: "stats" }, toolContext());
			expect(stats.output).toContain('"l3Folds": 1');
		});
	});

	test("fold outside the authorized boundary is rejected", async () => {
		setLiveCompact({ localCut: false, stageFold: true, ingressMinTokens: 1_000_000 });
		await withLowThresholds(async () => {
			const usable = liveCompactUsableWindow(MODEL);
			const chars = Math.ceil((usable * 0.5) / 0.3);
			const rows = rowsWithSteps([
				{ id: "c0", output: `R1:${"a".repeat(chars)}` },
				{ id: "c1", output: `R2:${"b".repeat(chars)}` },
				{ id: "c2", output: `R3:${"c".repeat(chars)}` },
			]);
			await projectHistory(rows, { strict: false, model: MODEL }, NARRATOR);
			const rejected = await liveCompactTool.execute(
				{ action: "fold", changes: [{ ids: ["r9999"], summary: "nope" }] },
				{ ...toolContext(), model: MODEL },
			);
			expect(rejected.isError).toBe(true);
			expect(rejected.output).toContain("Protected fold range");
		});
	});

	test("notice ids collapse into ranges", () => {
		expect(compactIdRanges(["r1", "r2", "r3", "r7"])).toBe("r1..r3, r7");
		expect(compactIdRanges(["f2", "f1"])).toBe("f1..f2");
		expect(compactIdRanges(["r5"])).toBe("r5");
		expect(compactIdRanges([])).toBe("");
	});

	test("without a delivered notice nothing is authorized and fold is rejected", async () => {
		setLiveCompact({ localCut: false, stageFold: true, ingressMinTokens: 1_000_000 });
		const rows = rowsWithSteps([
			{ id: "c0", output: "small-1" },
			{ id: "c1", output: "small-2" },
		]);
		const { turns } = await projectHistory(rows, { strict: false, model: MODEL }, NARRATOR);
		expect(noticeTextOf(turns)).toBeUndefined();
		const state = loadLiveCompactState(NARRATOR);
		expect(state.lastDecision?.authorizedIds ?? []).toEqual([]);
		expect(state.lastDecision?.notice ?? "").toBe("");
		const rejected = await liveCompactTool.execute(
			{ action: "fold", changes: [{ ids: ["r1"], summary: "nope" }] },
			{ ...toolContext(), model: MODEL },
		);
		expect(rejected.isError).toBe(true);
		expect(rejected.output).toContain("No fold is authorized");
		expect(liveCompactStats(NARRATOR).lastDecision?.authorizedCount ?? 0).toBe(0);
	});

	test("a history reset (native compact or fork) clears folds and resets the policy", async () => {
		setLiveCompact({ localCut: false, stageFold: true, ingressMinTokens: 1_000_000 });
		await withLowThresholds(async () => {
			const usable = liveCompactUsableWindow(MODEL);
			const chars = Math.ceil((usable * 0.5) / 0.3);
			const rows = rowsWithSteps([
				{ id: "c0", output: `R1:${"a".repeat(chars)}` },
				{ id: "c1", output: `R2:${"b".repeat(chars)}` },
				{ id: "c2", output: `R3:${"c".repeat(chars)}` },
			]);
			const target = { strict: false, model: MODEL } as const;
			const first = await projectHistory(rows, target, NARRATOR);
			const notice = noticeTextOf(first.turns);
			expect(notice).toBeDefined();
			const ids = loadLiveCompactState(NARRATOR).lastDecision?.authorizedIds ?? [];
			expect(ids.length).toBeGreaterThanOrEqual(2);
			const folded = await liveCompactTool.execute(
				{ action: "fold", changes: [{ ids: ids.slice(0, 2), summary: "folded" }] },
				{ ...toolContext(), model: MODEL },
			);
			expect(folded.isError).toBeUndefined();
			expect(loadLiveCompactState(NARRATOR).folds.length).toBeGreaterThan(0);

			// Rows after a native compact boundary: none of the previous envelopes survive.
			const fresh = rowsWithSteps([{ id: "n1", output: "small after compact" }]);
			await projectHistory(fresh, target, NARRATOR);
			const state = loadLiveCompactState(NARRATOR);
			expect(state.folds).toHaveLength(0);
			// The reset decision is priced for the fresh rows only: nothing authorized, no notice.
			expect(state.lastDecision?.authorizedIds ?? []).toEqual([]);
			expect(state.lastDecision?.notice ?? "").toBe("");
		});
	});
});

describe("Live Compact dynamic L1 and per-session override", () => {
	test("dynamic ingress folds a large result and leaves a small one alone", async () => {
		setLiveCompact({ localCut: false, stageFold: false, ingressMinTokens: 0 });
		const big = `BIG:${"d".repeat(30_000)}`;
		const small = `SMALL:${"e".repeat(2_000)}`;
		const rows = rowsWithSteps([
			{ id: "c1", output: small },
			{ id: "c2", output: big, name: "Bash" },
		]);
		const { turns } = await projectHistory(rows, TARGET, NARRATOR);
		const texts = resultTexts(turns);
		expect(texts[0]).toBe(small);
		expect(texts[1].startsWith(CARD_MARKER)).toBe(true);
	});

	test("a Read result below the read cap stays intact while a same-size Bash result folds", async () => {
		setLiveCompact({ localCut: false, stageFold: false, ingressMinTokens: 0 });
		// ~9,000 tokens: above the dynamic line, below the 12,000-token read cap.
		const text = "X".repeat(30_000);
		const rows = rowsWithSteps([
			{ id: "c1", output: text, name: "Read" },
			{ id: "c2", output: text, name: "Bash" },
		]);
		const { turns } = await projectHistory(rows, TARGET, NARRATOR);
		const texts = resultTexts(turns);
		expect(texts[0]).toBe(text);
		expect(texts[1].startsWith(CARD_MARKER)).toBe(true);
	});

	test("per-session override turns the feature off for this session only, and stats report counters", async () => {
		settings.agent.liveCompact = {
			...saved,
			enabled: true,
			localCut: false,
			stageFold: false,
			ingressMinTokens: 3_000,
		};
		const big = `OVR:${"f".repeat(30_000)}`;
		const rows = rowsWithSteps([{ id: "c1", output: big, name: "Bash" }]);
		const state = loadLiveCompactState(NARRATOR);
		state.overrideEnabled = false;
		saveLiveCompactState(NARRATOR, state);
		try {
			expect(resolveLiveCompactConfig(state)).toBeNull();
			const off = await projectHistory(rows, TARGET, NARRATOR);
			expect(resultTexts(off.turns)[0]).toBe(big);

			const inherit = await liveCompactTool.execute({ action: "config", enabled: null }, toolContext());
			expect(inherit.isError).toBeUndefined();
			const on = await projectHistory(rows, TARGET, NARRATOR);
			expect(resultTexts(on.turns)[0].startsWith(CARD_MARKER)).toBe(true);

			const stats = await liveCompactTool.execute({ action: "stats" }, toolContext());
			expect(stats.output).toContain('"overrideEnabled": null');
			expect(stats.output).toContain('"l1Folds"');

			const configOff = await liveCompactTool.execute(
				{ action: "config", enabled: false },
				toolContext(),
			);
			expect(configOff.isError).toBeUndefined();
			expect(configOff.output).toContain("off for this session");
			expect(loadLiveCompactState(NARRATOR).overrideEnabled).toBe(false);
		} finally {
			const cleanup = loadLiveCompactState(NARRATOR);
			cleanup.overrideEnabled = null;
			saveLiveCompactState(NARRATOR, cleanup);
		}
	});

	test("a per-session override turns the feature on while the global switch is off", async () => {
		settings.agent.liveCompact = {
			...saved,
			enabled: false,
			localCut: false,
			stageFold: false,
			ingressMinTokens: 3_000,
		};
		const big = `ON:${"g".repeat(30_000)}`;
		const rows = rowsWithSteps([{ id: "c1", output: big, name: "Bash" }]);
		const stats = setLiveCompactOverride(NARRATOR, true);
		try {
			expect(stats.enabled).toBe(true);
			expect(stats.globalEnabled).toBe(false);
			expect(stats.overrideEnabled).toBe(true);
			expect(liveCompactEnabledFor(NARRATOR)).toBe(true);
			expect(liveCompactEnabledFor("someone-else")).toBe(false);
			expect(liveCompactTool.isAvailable?.(NARRATOR)).toBe(true);
			expect(liveCompactTool.isAvailable?.("someone-else")).toBe(false);
			expect(liveCompactTool.isAvailable?.()).toBe(false);
			const on = await projectHistory(rows, TARGET, NARRATOR);
			expect(resultTexts(on.turns)[0].startsWith(CARD_MARKER)).toBe(true);
			expect(liveCompactStats(NARRATOR).counters.l1Folds).toBeGreaterThan(0);
		} finally {
			setLiveCompactOverride(NARRATOR, null);
		}
	});
});
