/**
 * narrator-compact-progress.test.ts — The compaction progress reporter's WS
 * payload: two-phase counts, correct delta→phase routing, and the throttle
 * behaviour around a phase switch.
 */

import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { cleanDb } from "../../../tests/setup";
import { narratorMessages, narrators } from "../../db/schema";
import { closeRuntimeTestDb, getRuntimeTestDb } from "./agent-runtime-test-database";
import { captureWorkerRejectionThrower } from "./narrator-worker-fixture";

const fixture = getRuntimeTestDb();
await fixture.ready;
const { db, sqlite } = fixture;
const realDbModule = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...realDbModule, db, sqlite }));

const realNarratorWs = { ...(await import("../../websocket/narrator-ws")) };

let broadcasts: Array<Record<string, unknown>> = [];

mock.module("../../websocket/narrator-ws", () => ({
	...realNarratorWs,
	broadcastToNarrator: (_narratorId: string, message: Record<string, unknown>) => {
		broadcasts.push(message);
	},
}));

const {
	cancelCompact,
	createCompactProgressReporter,
	isCompactInProgress,
	refreshCompactContextPercentAfter,
	retryFailedCompact,
	runCustomCompact,
	runSegmentCompact,
} = await import("../narrator-compact");
const { narratorService } = await import("../narrator-service");
const bodies = await import("../narrator-body-writes");
const { narratorContext } = await import("../narrator-context");
const { settings, getSummaryModelContextWindowDetail } = await import("../../lib/settings");
const catalog = await import("../../lib/model-catalog");
const historyTokens = await import("../narrator-history-token-estimate");

const settle = () => new Promise((resolve) => setTimeout(resolve, 200));

// Every compact below reads through the DB read Worker. Bun's native `.resolves` / `.rejects`
// matchers wait on a pending promise in a nested loop that can leave a Worker's reply
// undelivered until the 30 s read timeout fires: settle with a plain await, then assert.

function makeReporter(isSegment = false) {
	return createCompactProgressReporter({
		narratorId: "n-compact-progress",
		messageId: "compact-1",
		mode: "blocking",
		...(isSegment ? { isSegment: true } : {}),
	});
}

beforeEach(() => {
	broadcasts = [];
});

afterAll(async () => {
	await closeRuntimeTestDb(sqlite, { sessionTails: true });
	mock.module("../../websocket/narrator-ws", () => realNarratorWs);
	mock.module("../../db", () => realDbModule);
	mock.restore();
});

describe("compact progress reporter", () => {
	test("broadcasts thinking progress before any summary text exists", async () => {
		// The regression this covers: the old de-duplication key was `outputChars`
		// alone, which stays 0 for the whole thinking window, so nothing was ever sent.
		const reporter = makeReporter();
		reporter.onReasoningDelta("r".repeat(64));
		await settle();
		reporter.finish();

		expect(broadcasts).toHaveLength(1);
		expect(broadcasts[0]).toMatchObject({
			type: "compact_progress",
			messageId: "compact-1",
			phase: "thinking",
			thinkingChars: 64,
			outputChars: 0,
			mode: "blocking",
		});
		expect(broadcasts[0]).not.toHaveProperty("output");
		expect(broadcasts[0]).not.toHaveProperty("thinking");
	});

	test("routes text deltas to the output phase and keeps the thinking total", async () => {
		const reporter = makeReporter();
		reporter.onReasoningDelta("r".repeat(30));
		await settle();
		reporter.onTextDelta("summary text");
		reporter.finish();

		const last = broadcasts.at(-1);
		expect(last).toMatchObject({ phase: "output", thinkingChars: 30, outputChars: 12 });
	});

	test("never reverts to thinking once output started", async () => {
		const reporter = makeReporter();
		reporter.onTextDelta("abc");
		await settle();
		reporter.onReasoningDelta("a late reasoning delta");
		await settle();
		reporter.finish();

		expect(broadcasts.every((b) => b.phase === "output")).toBe(true);
		expect(broadcasts.at(-1)).toMatchObject({ outputChars: 3, thinkingChars: 22 });
	});

	test("marks a segment compaction so the right marker is patched", async () => {
		const reporter = makeReporter(true);
		reporter.onTextDelta("x");
		reporter.finish();

		expect(broadcasts.at(-1)).toMatchObject({ isSegment: true });
	});

	test("stops broadcasting after finish()", async () => {
		const reporter = makeReporter();
		reporter.onTextDelta("abc");
		reporter.finish();
		const afterFinish = broadcasts.length;

		reporter.onTextDelta("more");
		reporter.onReasoningDelta("more");
		reporter.finish();
		await settle();

		expect(broadcasts).toHaveLength(afterFinish);
	});

	test("ignores empty deltas", async () => {
		const reporter = makeReporter();
		reporter.onTextDelta("");
		reporter.onReasoningDelta("");
		reporter.finish();
		await settle();

		expect(broadcasts).toHaveLength(0);
	});

	test("reportRetry broadcasts immediately with the current counts", async () => {
		// A retry must not wait out the throttle window: the backoff sleep alone
		// can be 15s, and "0 chars" for that whole span is the exact stall the
		// retry broadcast exists to explain.
		const reporter = makeReporter();
		reporter.reportRetry(1, "provider overloaded");

		expect(broadcasts).toHaveLength(1);
		expect(broadcasts[0]).toMatchObject({
			type: "compact_progress",
			messageId: "compact-1",
			phase: "thinking",
			thinkingChars: 0,
			outputChars: 0,
			mode: "blocking",
			retryCount: 1,
			retryError: "provider overloaded",
		});
	});

	test("reportRetry carries the counts streamed so far", async () => {
		const reporter = makeReporter(true);
		reporter.onTextDelta("partial summary");
		reporter.finish();
		broadcasts = [];

		reporter.reportRetry(2, "rate limit exceeded");

		expect(broadcasts).toHaveLength(1);
		expect(broadcasts[0]).toMatchObject({
			outputChars: 15,
			isSegment: true,
			retryCount: 2,
			retryError: "rate limit exceeded",
		});
	});
});

describe("compact metadata lookup failure cleanup", () => {
	const narratorId = "n-metadata";
	const validModel = "anthropic:claude-haiku-4-5";
	const originalSummaryModel = settings.agent.summaryModel;

	beforeEach(() => {
		cleanDb(sqlite);
		const now = new Date().toISOString();
		db.insert(narrators)
			.values({
				id: narratorId,
				type: "primary",
				inheritMode: "fresh",
				createdAt: now,
				updatedAt: now,
			})
			.run();
		db.insert(narratorMessages)
			.values({
				id: "m-metadata",
				narratorId,
				role: "user",
				contentText: "Keep this history",
				contentJson: [{ type: "text", text: "Keep this history" }],
				createdAt: now,
			})
			.run();
		sqlite.run(
			"INSERT INTO narrator_message_refs (id, narrator_id, message_id, seq) VALUES ('r-metadata', ?, 'm-metadata', 0)",
			[narratorId],
		);
		// The catalog accepts any model value, so a lookup failure is injected at the
		// catalog boundary for this one value; the settings and compact paths stay real.
		const realProfile = catalog.getEffectiveModelProfile;
		spyOn(catalog, "getEffectiveModelProfile").mockImplementation((model, options) => {
			if (model === "anthropic:catalog-failure-fixture")
				throw new Error("catalog lookup failed: upstreamModelId");
			return realProfile(model, options);
		});
		settings.agent.summaryModel = "anthropic:catalog-failure-fixture";
	});

	afterEach(() => {
		settings.agent.summaryModel = originalSummaryModel;
		mock.restore();
	});

	async function assertSettledFailure(isSegment: boolean) {
		const markers = await db.query.narratorMessages.findMany({
			where: eq(narratorMessages.narratorId, narratorId),
		});
		const marker = markers.find((message) => message.id !== "m-metadata");
		expect(marker).toBeDefined();
		// A rows-only marker's column is not its body: read it through the body layer.
		const body = marker ? bodies.readEnvelopeBody(db, marker.id) : undefined;
		const blocks = Array.isArray(body) ? body : [];
		const detail = isSegment
			? (blocks[0] as { status: string; error?: string })
			: await narratorService.getCompactSummary(narratorId, marker?.id ?? "");
		expect(detail).toMatchObject({ status: "failed" });
		expect(detail?.error).toContain("upstreamModelId");
		const row = await narratorService.getById(narratorId);
		expect(String(row.substatus)).not.toContain("compacting");
		const failed = broadcasts.find((event) => event.type === "compact_failed");
		expect(failed).toMatchObject({ messageId: marker?.id, error: detail?.error });
		// There is no genuine provenance when lookup failed: do not invent fallback.
		expect(failed?.contextWindowSource).toBeUndefined();
		expect(isCompactInProgress(narratorId)).toBe(false);
		expect(cancelCompact(narratorId)).toBe(false);
		if (!isSegment) expect(row.errorMessage).toContain("Compact failed");
		return marker?.id ?? "";
	}

	test("history and failed-marker retry both settle a catalog lookup throw", async () => {
		expect(() => getSummaryModelContextWindowDetail("anthropic:catalog-failure-fixture")).toThrow(
			"upstreamModelId",
		);
		const generate = spyOn(narratorContext, "generateCompactSummary").mockResolvedValue({
			summary: "Retained history summary",
		});
		expect(await captureWorkerRejectionThrower(runCustomCompact(narratorId, "en"))).toThrow(
			"upstreamModelId",
		);
		const markerId = await assertSettledFailure(false);
		expect(generate).not.toHaveBeenCalled();

		broadcasts = [];
		const invalidRetry = await retryFailedCompact(
			narratorId,
			"en",
			markerId,
			"anthropic:catalog-failure-fixture",
		);
		expect(await captureWorkerRejectionThrower(invalidRetry.promise)).toThrow("upstreamModelId");
		await assertSettledFailure(false);
		expect(generate).not.toHaveBeenCalled();

		broadcasts = [];
		const oldMarkerTime = "2000-01-01T00:00:00.000Z";
		db.update(narratorMessages)
			.set({ createdAt: oldMarkerTime })
			.where(eq(narratorMessages.id, markerId))
			.run();
		const retry = await retryFailedCompact(narratorId, "en", markerId, validModel, "compact-user");
		expect(await retry.promise).toBe(true);
		expect(generate.mock.calls[0]?.[4]).toBe(validModel);
		expect(generate.mock.calls[0]?.[9]).toBe("compact-user");
		const detail = await narratorService.getCompactSummary(narratorId, retry.messageId);
		expect(detail.status).toBe("compacted");
		const startedAt = detail.attempts.at(-1)?.startedAt;
		expect(startedAt).toBeString();
		expect(startedAt).not.toBe(oldMarkerTime);
		const progress = broadcasts.find((event) => event.type === "compact_progress");
		expect(progress).toMatchObject({ messageId: retry.messageId, startedAt });
		expect(broadcasts.some((event) => event.type === "compact_done")).toBe(true);
		expect(isCompactInProgress(narratorId)).toBe(false);
	});

	test("segment metadata failure clears its marker and permits the next segment run", async () => {
		const generate = spyOn(narratorContext, "generateCompactSummary").mockResolvedValue({
			summary: "Retained segment summary",
		});
		expect(
			await captureWorkerRejectionThrower(runSegmentCompact(narratorId, "en", ["m-metadata"])),
		).toThrow("upstreamModelId");
		const markerId = await assertSettledFailure(true);
		expect(generate).not.toHaveBeenCalled();
		// Restore the segment's original visibility through its normal undo API.
		await narratorService.deleteSegmentCompact(narratorId, markerId);
		settings.agent.summaryModel = validModel;
		broadcasts = [];
		await runSegmentCompact(narratorId, "en", ["m-metadata"], "compact-user");
		expect(generate.mock.calls[0]?.[9]).toBe("compact-user");
		expect(broadcasts.some((event) => event.type === "compact_done")).toBe(true);
		expect(isCompactInProgress(narratorId)).toBe(false);
	});
});

describe("compact context occupancy bookkeeping", () => {
	const narratorId = "n-occupancy";
	const model = "anthropic:claude-haiku-4-5";
	const originalSummaryModel = settings.agent.summaryModel;

	beforeEach(() => {
		cleanDb(sqlite);
		const now = new Date().toISOString();
		db.insert(narrators)
			.values({
				id: narratorId,
				type: "primary",
				model,
				inheritMode: "fresh",
				createdAt: now,
				updatedAt: now,
			})
			.run();
		db.insert(narratorMessages)
			.values({
				id: "m-occupancy",
				narratorId,
				role: "user",
				contentText: "Keep this history",
				contentJson: [{ type: "text", text: "Keep this history" }],
				createdAt: now,
			})
			.run();
		sqlite.run(
			"INSERT INTO narrator_message_refs (id, narrator_id, message_id, seq) VALUES ('r-occupancy', ?, 'm-occupancy', 0)",
			[narratorId],
		);
		settings.agent.summaryModel = model;
		broadcasts = [];
	});

	afterEach(() => {
		settings.agent.summaryModel = originalSummaryModel;
		mock.restore();
	});

	test("uses the session's measured ratio and the actual tail at background compact completion", async () => {
		const { storeNarratorContextUsage } = await import("../narrator-context-composition");
		const { measureMessageCharacters } = await import("../../lib/context-characters");
		const now = new Date().toISOString();
		sqlite.run(
			`UPDATE narrators SET context_summary_chars=10000, context_system_chars=20000,
			context_tools_chars=30000 WHERE id=?`,
			[narratorId],
		);
		sqlite.run("UPDATE narrator_messages SET context_chars_json=? WHERE id='m-occupancy'", [
			JSON.stringify({ segments: [{ category: "user", chars: 500_000 }] }),
		]);
		const append = (id: string, seq: number, size: number) => {
			const content = [
				{ type: "text", text: "x".repeat(size) },
				{ type: "image", source: { type: "base64", data: "a".repeat(700_000) } },
			];
			db.insert(narratorMessages)
				.values({
					id,
					narratorId,
					role: "user",
					contentJson: content,
					contextCharsJson: measureMessageCharacters("user", content),
					createdAt: now,
				})
				.run();
			sqlite.run(
				"INSERT INTO narrator_message_refs (id, narrator_id, message_id, seq) VALUES (?, ?, ?, ?)",
				[`r-${id}`, narratorId, id, seq],
			);
		};
		append("kept", 1, 40_000);
		await storeNarratorContextUsage(narratorId, {
			requestId: "pre-compact",
			startedAt: now,
			source: "usage",
			percentage: 75,
			contextWindow: 200_000,
			occupiedTokens: 150_000,
			inputCharacters: { totalChars: 600_000, systemChars: 30_000, toolsChars: 30_000 },
			composition: null,
		});
		spyOn(narratorContext, "generateCompactSummary").mockImplementation(async () => {
			append("arrived-during-compact", 3, 2_000);
			return { summary: "s".repeat(12_000), contextPercent: 99 };
		});
		await runCustomCompact(narratorId, "en", "kept", {
			mode: "background",
			contextPercentBefore: 75,
		});
		// (20k system + 30k tools + 40k retained + 2k new + 12k summary) × 0.25.
		const marker = db
			.select()
			.from(narratorMessages)
			.where(eq(narratorMessages.role, "system"))
			.get();
		expect(marker?.tokensIn).toBe(26_000);
		expect(marker?.turnUsageJson).toMatchObject({
			prompt_tokens: 26_000,
			context_window: 200_000,
			is_estimated: true,
		});
		expect(await narratorService.getCompactSummary(narratorId, marker?.id ?? "")).toMatchObject({
			contextPercentBefore: 75,
			contextPercentAfter: 13,
		});
		expect(broadcasts.find((event) => event.type === "compact_done")?.contextPercentAfter).toBe(13);
	});

	test("segment occupancy never uses the summary request's window", async () => {
		const { storeNarratorContextUsage } = await import("../narrator-context-composition");
		await storeNarratorContextUsage(narratorId, {
			requestId: "segment",
			startedAt: new Date().toISOString(),
			source: "usage",
			percentage: 50,
			contextWindow: 10_000,
			occupiedTokens: 5_000,
			inputCharacters: { totalChars: 10_000, systemChars: 200, toolsChars: 100 },
			composition: null,
		});
		spyOn(narratorContext, "generateCompactSummary").mockResolvedValue({
			summary: "s".repeat(100),
			contextPercent: 77,
		});
		await runSegmentCompact(narratorId, "en", ["m-occupancy"]);
		expect(broadcasts.find((event) => event.type === "compact_done")?.contextPercentAfter).toBe(
			0.1,
		);
	});

	test("summary edits keep the original measured ratio without carrying over an obsolete window", async () => {
		const { storeNarratorContextUsage } = await import("../narrator-context-composition");
		const { FOLLOW_DEFAULT_MODEL, getSettingsRevision } = await import("../../lib/settings");
		const { recordNarratorRuntimeModel } = await import("../narrator-session-state");
		const previous = settings.agent.defaultModel;
		try {
			sqlite.run("UPDATE narrators SET model=? WHERE id=?", [FOLLOW_DEFAULT_MODEL, narratorId]);
			settings.agent.defaultModel = model;
			recordNarratorRuntimeModel(
				narratorId,
				FOLLOW_DEFAULT_MODEL,
				"external",
				"old",
				"external:old",
				getSettingsRevision() - 1,
			);
			await storeNarratorContextUsage(narratorId, {
				requestId: "old-default",
				startedAt: new Date().toISOString(),
				source: "usage",
				percentage: 20,
				contextWindow: 10_000,
				occupiedTokens: 2_000,
				inputCharacters: { totalChars: 10_000, systemChars: 1000, toolsChars: 1000 },
				composition: null,
			});
			spyOn(narratorContext, "generateCompactSummary").mockResolvedValue({
				summary: "s".repeat(3000),
			});
			await runCustomCompact(narratorId, "en");
			const marker = db
				.select()
				.from(narratorMessages)
				.where(eq(narratorMessages.role, "system"))
				.get();
			expect(marker?.turnUsageJson).toMatchObject({ prompt_tokens: 1000, context_window: 200_000 });
			const messageId = marker?.id ?? "";
			for (const size of [2500, 2000]) {
				await narratorService.updateCompactSummary(narratorId, messageId, "s".repeat(size));
				const percent = await refreshCompactContextPercentAfter(narratorId, messageId, "en");
				expect(percent).toBeCloseTo((((size + 2000) * 0.2) / 200_000) * 100);
			}
		} finally {
			settings.agent.defaultModel = previous;
		}
	});

	test("a legacy imported turn without counts is not measured as an empty turn", async () => {
		sqlite.run("UPDATE narrators SET context_tools_chars=500 WHERE id=?", [narratorId]);
		sqlite.run(
			"UPDATE narrator_messages SET origin_label='Imported', context_chars_json=NULL WHERE id='m-occupancy'",
		);
		const error = await historyTokens
			.estimateNarratorBuildHistoryTokens(narratorId, "en")
			.catch((error: Error) => error.message);
		expect(error).toContain("Missing character counts");
		sqlite.run(
			`UPDATE narrator_messages SET context_chars_json='{"segments":[]}' WHERE id='m-occupancy'`,
		);
		expect(
			(await historyTokens.estimateNarratorBuildHistoryTokens(narratorId, "en"))?.promptTokens,
		).toBe(150);
	});

	test("records the narrator's own occupancy on both ends of a manual compact", async () => {
		// The regression this covers: `before` was never recorded for a manual compact, and
		// `after` was the summary model's own request occupancy (a percentage of a different
		// window, and usually absent entirely).
		const percents = [91.5, 2.4];
		const estimate = spyOn(historyTokens, "estimateNarratorBuildHistoryTokens").mockImplementation(
			async () => ({
				promptTokens: 9_150,
				contextWindow: 10_000,
				contextPercent: percents.shift(),
				turnUsage: { prompt_tokens: 9_150, input_tokens: 9_150, is_estimated: true },
			}),
		);
		spyOn(narratorContext, "generateCompactSummary").mockResolvedValue({
			summary: "Retained history summary",
			// Measured against the summary model's window: never the marker's occupancy.
			contextPercent: 77,
		});

		await runCustomCompact(narratorId, "en");

		const markers = await db.query.narratorMessages.findMany({
			where: eq(narratorMessages.narratorId, narratorId),
		});
		const marker = markers.find((message) => message.id !== "m-occupancy");
		expect(marker).toBeDefined();
		const detail = await narratorService.getCompactSummary(narratorId, marker?.id ?? "");
		expect(detail.status).toBe("compacted");
		expect(detail.contextPercentBefore).toBe(91.5);
		expect(detail.contextPercentAfter).toBe(2.4);
		expect(estimate).toHaveBeenCalledTimes(2);
	});

	test("editing the summary re-measures the compact's after occupancy", async () => {
		// A shorter or longer summary moves how much history the next request carries, so the
		// percentage the detail panel shows has to move with the edit.
		let percent = 5;
		spyOn(historyTokens, "estimateNarratorBuildHistoryTokens").mockImplementation(async () => ({
			promptTokens: 500,
			contextWindow: 10_000,
			contextPercent: percent,
			turnUsage: { prompt_tokens: 500, input_tokens: 500, is_estimated: true },
		}));
		spyOn(narratorContext, "generateCompactSummary").mockResolvedValue({
			summary: "Retained history summary",
			contextPercent: 77,
		});
		await runCustomCompact(narratorId, "en");

		const markers = await db.query.narratorMessages.findMany({
			where: eq(narratorMessages.narratorId, narratorId),
		});
		const marker = markers.find((message) => message.id !== "m-occupancy");
		expect(marker).toBeDefined();
		const messageId = marker?.id ?? "";
		expect(
			(await narratorService.getCompactSummary(narratorId, messageId)).contextPercentAfter,
		).toBe(5);

		percent = 1.1;
		await narratorService.updateCompactSummary(narratorId, messageId, "A much shorter summary");
		expect(await refreshCompactContextPercentAfter(narratorId, messageId, "en")).toBe(1.1);

		expect(
			(await narratorService.getCompactSummary(narratorId, messageId)).contextPercentAfter,
		).toBe(1.1);
		const row = await db.query.narratorMessages.findFirst({
			where: eq(narratorMessages.id, messageId),
		});
		expect(row?.contextPercent).toBe(1.1);
	});

	async function compactWithEstimates(percent: () => number) {
		spyOn(historyTokens, "estimateNarratorBuildHistoryTokens").mockImplementation(async () => ({
			promptTokens: 500,
			contextWindow: 10_000,
			contextPercent: percent(),
			turnUsage: { prompt_tokens: 500, input_tokens: 500, is_estimated: true },
		}));
		spyOn(narratorContext, "generateCompactSummary").mockResolvedValue({
			summary: "Retained history summary",
			contextPercent: 77,
		});
		await runCustomCompact(narratorId, "en");
		const markers = await db.query.narratorMessages.findMany({
			where: eq(narratorMessages.narratorId, narratorId),
		});
		const marker = markers.find((message) => message.id !== "m-occupancy");
		expect(marker).toBeDefined();
		return marker?.id ?? "";
	}

	test("an edit after later turns keeps the recorded after instead of measuring them", async () => {
		// Once the narrator has moved on, its current history no longer describes this
		// compact: re-measuring would publish an `after` that includes the later turns.
		let percent = 5;
		const messageId = await compactWithEstimates(() => percent);
		const later = new Date(Date.now() + 60_000).toISOString();
		db.insert(narratorMessages)
			.values({
				id: "m-later",
				narratorId,
				role: "user",
				contentText: "A later turn",
				contentJson: [{ type: "text", text: "A later turn" }],
				createdAt: later,
			})
			.run();
		sqlite.run(
			"INSERT INTO narrator_message_refs (id, narrator_id, message_id, seq) VALUES ('r-later', ?, 'm-later', 100)",
			[narratorId],
		);

		percent = 60;
		await narratorService.updateCompactSummary(narratorId, messageId, "Edited summary");
		expect(await refreshCompactContextPercentAfter(narratorId, messageId, "en")).toBe(undefined);
		expect(
			(await narratorService.getCompactSummary(narratorId, messageId)).contextPercentAfter,
		).toBe(5);
	});

	test("an edit copied on write re-measures the copy, never the row a fork still owns", async () => {
		let percent = 5;
		const messageId = await compactWithEstimates(() => percent);
		const now = new Date().toISOString();
		db.insert(narrators)
			.values({
				id: "n-fork",
				type: "primary",
				inheritMode: "full",
				createdAt: now,
				updatedAt: now,
			})
			.run();
		sqlite.run(
			"INSERT INTO narrator_message_refs (id, narrator_id, message_id, seq, is_compact) VALUES ('r-fork', 'n-fork', ?, 1, 1)",
			[messageId],
		);

		percent = 1.1;
		const editedId = await narratorService.updateCompactSummary(
			narratorId,
			messageId,
			"A much shorter summary",
		);
		expect(editedId).not.toBe(messageId);
		broadcasts = [];
		expect(await refreshCompactContextPercentAfter(narratorId, editedId, "en")).toBe(1.1);

		expect(
			(await narratorService.getCompactSummary(narratorId, editedId)).contextPercentAfter,
		).toBe(1.1);
		// The fork's row keeps the occupancy measured when the compact ran.
		expect((await narratorService.getCompactSummary("n-fork", messageId)).contextPercentAfter).toBe(
			5,
		);
		const original = await db.query.narratorMessages.findFirst({
			where: eq(narratorMessages.id, messageId),
		});
		expect(original?.contextPercent).toBe(5);
		expect(
			broadcasts.every((event) => (event.message as { id?: string } | undefined)?.id !== messageId),
		).toBe(true);
	});
});
