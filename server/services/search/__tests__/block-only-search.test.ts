/**
 * Search once the envelope index has retired (docs/BLOCK_STORAGE-DESIGN.md §4.6, P3c): every
 * index path reads the block index, legacy envelopes (no blocks yet) are matched on their
 * text, and excerpts come from the message text or, where only a block matched, the block.
 *
 * The envelope index and its triggers are dropped here, so a path that still read it would
 * fail outright rather than quietly return its rows.
 */

import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { getNarratorWorkerTestDb } from "../../__tests__/narrator-worker-fixture";
import type { EntitySearchQuery } from "../types";

const fixture = getNarratorWorkerTestDb();
const { db, sqlite } = fixture;
await fixture.ready;
const realDbModule = { ...(await import("../../../db")) };
mock.module("../../../db", () => ({
	...realDbModule,
	db,
	sqlite,
	activeDatabaseBackend: "sqlite",
}));

const { ensureFts, replaceBlockIndexText } = await import("../../../db/fts");
ensureFts(sqlite, { skipUncleanShutdownRebuild: true });

// narrator-service must be imported before narrator-persistence (pre-existing cycle).
await import("../../narrator-service");
const { narratorStore } = await import("../../narrator-store");
const blockSync = await import("../../narrator-block-sync");
const blockIndex = await import("../../narrator-block-index");
const { runBlockIndexQueueSlice } = await import(
	"../../../lib/db-worker/block-backfill-query"
);
const { createSqliteSearchStore } = await import("../sqlite-store");
const store = createSqliteSearchStore(
	async (sql, params) =>
		sqlite.prepare<Record<string, unknown>, typeof params>(sql).all(...params),
	{ blockOnly: () => true },
);

const NOW = "2026-10-01T00:00:00.000Z";
const ADMIN = { userId: "u1", isAdmin: true };
const ids: Record<string, string> = {};

beforeAll(async () => {
	sqlite.run(
		"INSERT INTO narrators (id, title, created_at, updated_at) VALUES ('n1', 'Gardening', ?, ?)",
		[NOW, NOW],
	);
	sqlite.run(
		"INSERT INTO narrators (id, title, created_at, updated_at) VALUES ('n2', 'Other', ?, ?)",
		[NOW, NOW],
	);
	ids.input = (
		await narratorStore.appendInput("n1", "how do tomatoes ripen indoors")
	).id;
	const step = await narratorStore.openStep("n1", {
		uuid: "u",
		session_id: "s",
	});
	ids.step = step.id;
	await narratorStore.writeStepItem(step.id, "n1", {
		type: "text",
		id: "t1",
		text: "Tomatoes ripen faster near bananas.",
		completed: true,
		outputIndex: 0,
	});
	const toolCallId = await narratorStore.writeStepItem(step.id, "n1", {
		type: "tool_use",
		id: "c1",
		name: "Grep",
		input: { pattern: "aubergine" },
		outputIndex: 1,
	});
	await narratorStore.settleTool(
		"c1",
		{ output: "notes/aubergine.md", status: "success" },
		step.id,
		toolCallId,
	);
	await narratorStore.writeStepItem(step.id, "n1", {
		type: "text",
		id: "t2",
		text: "Keep them on the windowsill.",
		completed: true,
		outputIndex: 2,
	});
	// The step's flat text, which the substring path and snippets read, is written at its seal.
	await narratorStore.sealStepMeta(step.id, {});
	blockSync.flushChangedEnvelopes();
	// The store queues the blocks' search text; the index job writes it.
	await blockIndex.drainBlockIndexQueue(async (params) =>
		runBlockIndexQueueSlice(sqlite, params),
	);
	// A legacy envelope: no blocks, only its text (an import the backfill has not converted).
	sqlite.run(
		`INSERT INTO narrator_messages (id, narrator_id, role, content_json, content_text, created_at)
		 VALUES ('legacy', 'n2', 'user', '[]', 'tomatoes from the old archive', ?)`,
		[NOW],
	);
	sqlite.run(
		"INSERT INTO narrator_message_refs (id, narrator_id, message_id, seq) VALUES ('rl', 'n2', 'legacy', 0)",
	);
	// What retirement leaves: no envelope index and nothing writing to it.
	for (const trigger of ["insert", "update", "delete"])
		sqlite.run(`DROP TRIGGER IF EXISTS narrator_messages_fts_${trigger}`);
	sqlite.run("DROP TABLE narrator_messages_fts");
});

afterAll(async () => {
	blockSync.stopBlockSyncSweep();
	mock.module("../../../db", () => realDbModule);
	await fixture.close();
});

function query(
	text: string,
	extra: Partial<EntitySearchQuery> = {},
): EntitySearchQuery {
	return { text, strategy: "index", limit: 20, viewer: ADMIN, ...extra };
}

const blockOf = (messageId: string, kind: string, ordinal = 0) =>
	(
		sqlite
			.prepare(
				`SELECT id FROM narrator_blocks WHERE message_id = ? AND kind = ? ORDER BY ordinal LIMIT 1 OFFSET ?`,
			)
			.get(messageId, kind, ordinal) as { id: string }
	).id;

describe("global message search", () => {
	test("finds a message through its block, naming the block and excerpting the text", async () => {
		const rows = await store.searchMessages(query("bananas"));
		expect(rows.map((row) => [row.id, row.blockId])).toEqual([
			[ids.step, blockOf(ids.step, "output")],
		]);
		expect(rows[0].snippet).toContain("near bananas");
		expect(rows[0].rank).toBeLessThan(0);
	});

	test("a term only a tool holds is found there, excerpted from the tool", async () => {
		const [row] = await store.searchMessages(query("aubergine"));
		expect(row.id).toBe(ids.step);
		expect(row.blockId).toBe(blockOf(ids.step, "tool"));
		expect(row.snippet).toContain("aubergine");
	});

	test("legacy envelopes are matched on their text, after ranked hits", async () => {
		const rows = await store.searchMessages(query("tomatoes"));
		expect(rows.map((row) => row.id)).toEqual(
			[ids.input, ids.step, "legacy"].sort((a, b) =>
				a === "legacy" ? 1 : b === "legacy" ? -1 : 0,
			),
		);
		const legacy = rows.find((row) => row.id === "legacy");
		expect(legacy?.blockId).toBeUndefined();
		expect(legacy?.rank).toBe(0);
		expect(legacy?.snippet).toBe("tomatoes from the old archive");
	});

	test("every indexed term must be in one block; short terms filter the message text", async () => {
		// "bananas" and "windowsill" are in two text blocks of the same step.
		expect(await store.searchMessages(query("bananas windowsill"))).toEqual([]);
		expect(
			(await store.searchMessages(query("bananas near"))).map((row) => row.id),
		).toEqual([ids.step]);
		const short = await store.searchMessages(query("ripen ho"));
		expect(short.map((row) => row.id).sort()).toEqual([ids.input].sort());
	});

	test("the time sort and the substring path still work", async () => {
		const byTime = await store.searchMessages(
			query("tomatoes", { sort: "time" }),
		);
		expect(byTime).toHaveLength(3);
		const substring = await store.searchMessages(
			query("ripen", { strategy: "substring" }),
		);
		expect(substring.map((row) => row.id).sort()).toEqual(
			[ids.input, ids.step].sort(),
		);
	});
});

describe("session search", () => {
	test("aggregates count each message once and hits carry their block", async () => {
		const aggregates = await store.searchSessionAggregates(query("tomatoes"));
		expect(
			aggregates.map((row) => [row.narratorId, row.hitCount]).sort(),
		).toEqual([
			["n1", 2],
			["n2", 1],
		]);
		const hits = await store.searchSessionHits({
			...query("aubergine"),
			narratorIds: ["n1"],
			perSession: 5,
		});
		expect(hits).toHaveLength(1);
		expect(hits[0]).toMatchObject({
			id: ids.step,
			blockId: blockOf(ids.step, "tool"),
			toolUseId: "c1",
			toolName: "Grep",
		});
		expect(hits[0].snippet).toContain("aubergine");
	});
});

describe("timeline and Recall", () => {
	test("the timeline finds the narrator's own messages with a block and an excerpt", async () => {
		const rows = await store.searchTimeline({
			narratorId: "n1",
			text: "tomatoes",
			strategy: "index",
			limit: 10,
			inheritedScopes: [],
		});
		expect(rows.map((row) => row.messageId)).toEqual([ids.step, ids.input]);
		expect(rows[0].blockId).toBe(blockOf(ids.step, "output"));
		expect(rows[1].snippet).toContain("tomatoes ripen");
	});

	test("Recall marks the match, globally and within one narrator", async () => {
		const global = await store.searchRecallMessages({
			text: "bananas",
			strategy: "index",
			limit: 10,
			narratorId: null,
			previewChars: 200,
		});
		expect(global.map((row) => row.messageId)).toEqual([ids.step]);
		expect(global[0].snippet).toContain(">>>bananas<<<");
		const scoped = await store.searchRecallMessages({
			text: "tomatoes",
			strategy: "index",
			limit: 10,
			narratorId: "n2",
			previewChars: 200,
		});
		expect(scoped.map((row) => [row.messageId, row.narratorId])).toEqual([
			["legacy", "n2"],
		]);
		expect(scoped[0].snippet).toBe(">>>tomatoes<<< from the old archive");
	});
});

describe("scoped Recall over the block index", () => {
	const recall = (
		text: string,
		extra: Partial<Parameters<typeof store.searchRecallMessages>[0]> = {},
		target = store,
	) =>
		target.searchRecallMessages({
			text,
			strategy: text.length >= 3 ? "index" : "substring",
			limit: 10,
			narratorId: "n1",
			previewChars: 200,
			...extra,
		});

	beforeAll(async () => {
		ids.greek = (
			await narratorStore.appendInput(
				"n1",
				"Σίσυφος met Saint-Étienne at foo_bar",
			)
		).id;
		ids.near = (
			await narratorStore.appendInput("n1", "fooXbar is not the literal term")
		).id;
		ids.strong = (
			await narratorStore.appendInput("n1", "quota quota quota exceeded")
		).id;
		ids.weak = (
			await narratorStore.appendInput("n1", "quota once, then the rest")
		).id;
		blockSync.flushChangedEnvelopes();
		await blockIndex.drainBlockIndexQueue(async (params) =>
			runBlockIndexQueueSlice(sqlite, params),
		);
	});

	test("tool input values and output are found through the tool block", async () => {
		const rows = await recall("aubergine");
		expect(rows.map((row) => row.messageId)).toEqual([ids.step]);
		expect(rows[0]).toMatchObject({
			hitKind: "tool",
			toolUseId: "c1",
			toolName: "Grep",
		});
		expect(rows[0].snippet).toContain("aubergine");
		expect(rows.scanTruncated).toBeUndefined();
		// Same persisted step, but the dialogue search only matches its spoken output.
		expect(await recall("aubergine", { dialogue: true })).toEqual([]);
		expect((await recall("windowsill", { dialogue: true }))[0]).toMatchObject({
			messageId: ids.step,
			hitKind: "output",
		});
	});

	test("matching folds Unicode case (final sigma too) and treats _ literally", async () => {
		for (const text of [
			"ΣΊΣΥΦΟΣ",
			"σίσυφοσ",
			"SAINT-ÉTIENNE",
			"saint-étienne",
			"foo_bar",
		])
			expect((await recall(text)).map((row) => row.messageId)).toEqual([
				ids.greek,
			]);
		expect((await recall("fooxbar")).map((row) => row.messageId)).toEqual([
			ids.near,
		]);
	});

	test("relevance ranks by the index's bm25, newest first otherwise", async () => {
		expect((await recall("quota")).map((row) => row.messageId)).toEqual([
			ids.strong,
			ids.weak,
		]);
		expect(
			(await recall("quota", { sort: "newest" })).map((row) => row.messageId),
		).toEqual([ids.weak, ids.strong]);
	});

	test("bounds are reported: candidates, the substring window and skipped ranking", async () => {
		const bounded = createSqliteSearchStore(
			async (sql, params) =>
				sqlite
					.prepare<Record<string, unknown>, typeof params>(sql)
					.all(...params),
			{
				blockOnly: () => true,
				scopedRecallLimits: { candidates: 1, substringScan: 1, rankDocs: 1 },
			},
		);
		const capped = await recall("tomatoes", {}, bounded);
		expect(capped.scanTruncated).toBe(true);
		expect(capped.unranked).toBe(true);
		expect(capped.map((row) => row.messageId)).toEqual([ids.step]);
		const short = await recall("on", {}, bounded);
		expect(short.scanTruncated).toBe(true);
		expect((await recall("on")).scanTruncated).toBeUndefined();
	});

	test("a time-sorted cursor pages through the candidate window", async () => {
		const zA = (await narratorStore.appendInput("n1", "zebra alpha")).id;
		const zB = (await narratorStore.appendInput("n1", "zebra beta")).id;
		const zC = (await narratorStore.appendInput("n1", "zebra gamma")).id;
		for (const [id, at] of [
			[zA, "2026-10-02T00:00:01.000Z"],
			[zB, "2026-10-02T00:00:02.000Z"],
			[zC, "2026-10-02T00:00:03.000Z"],
		] as const)
			sqlite.run("UPDATE narrator_messages SET created_at = ? WHERE id = ?", [
				at,
				id,
			]);
		blockSync.flushChangedEnvelopes();
		await blockIndex.drainBlockIndexQueue(async (params) =>
			runBlockIndexQueueSlice(sqlite, params),
		);
		const bounded = createSqliteSearchStore(
			async (sql, params) =>
				sqlite
					.prepare<Record<string, unknown>, typeof params>(sql)
					.all(...params),
			{
				blockOnly: () => true,
				scopedRecallLimits: { candidates: 1, substringScan: 2, rankDocs: 1 },
			},
		);
		const newest = (
			extra: Partial<Parameters<typeof store.searchRecallMessages>[0]> = {},
		) =>
			recall(
				"zebra",
				{ sort: "newest", cursorPaging: true, limit: 10, ...extra },
				bounded,
			);
		const p1 = await newest();
		expect(p1.map((row) => row.messageId)).toEqual([zC]);
		expect(p1.scanTruncated).toBe(true);
		expect(p1.nextCursor).toEqual({
			createdAt: "2026-10-02T00:00:03.000Z",
			id: zC,
		});
		const p2 = await newest({ cursor: p1.nextCursor });
		expect(p2.map((row) => row.messageId)).toEqual([zB]);
		expect(p2.nextCursor).toEqual({
			createdAt: "2026-10-02T00:00:02.000Z",
			id: zB,
		});
		const p3 = await newest({ cursor: p2.nextCursor });
		expect(p3.map((row) => row.messageId)).toEqual([zA]);
		const done = await newest({ cursor: p3.nextCursor });
		expect(done).toHaveLength(0);
		expect(done.scanTruncated).toBeUndefined();
		expect(done.nextCursor).toBeUndefined();

		const oldest = await recall(
			"zebra",
			{ sort: "oldest", cursorPaging: true, limit: 10 },
			bounded,
		);
		expect(oldest.map((row) => row.messageId)).toEqual([zA]);
		const oldestNext = await recall(
			"zebra",
			{
				sort: "oldest",
				cursorPaging: true,
				limit: 10,
				cursor: oldest.nextCursor,
			},
			bounded,
		);
		expect(oldestNext.map((row) => row.messageId)).toEqual([zB]);

		const global = await store.searchRecallMessages({
			text: "zebra",
			strategy: "index",
			sort: "newest",
			limit: 2,
			narratorId: null,
			previewChars: 200,
		});
		expect(global.map((row) => row.messageId)).toEqual([zC, zB]);
		const globalNext = await store.searchRecallMessages({
			text: "zebra",
			strategy: "index",
			sort: "newest",
			limit: 2,
			narratorId: null,
			previewChars: 200,
			cursor: { createdAt: global[1].createdAt, id: global[1].messageId },
		});
		expect(globalNext.map((row) => row.messageId)).toEqual([zA]);
	});

	test("time-sorted cursors page equal-timestamp rows without skipping", async () => {
		const ids = [
			(await narratorStore.appendInput("n1", "yak alpha")).id,
			(await narratorStore.appendInput("n1", "yak beta")).id,
			(await narratorStore.appendInput("n1", "yak gamma")).id,
		];
		for (const id of ids)
			sqlite.run("UPDATE narrator_messages SET created_at = ? WHERE id = ?", [
				"2026-10-04T00:00:00.000Z",
				id,
			]);
		blockSync.flushChangedEnvelopes();
		await blockIndex.drainBlockIndexQueue(async (params) =>
			runBlockIndexQueueSlice(sqlite, params),
		);
		const bounded = createSqliteSearchStore(
			async (sql, params) =>
				sqlite
					.prepare<Record<string, unknown>, typeof params>(sql)
					.all(...params),
			{
				blockOnly: () => true,
				scopedRecallLimits: { candidates: 1, substringScan: 2, rankDocs: 1 },
			},
		);
		const seen: string[] = [];
		let cursor: { createdAt: string; id: string } | undefined;
		for (let page = 0; page < 10; page++) {
			const rows = await recall(
				"yak",
				{
					sort: "newest",
					cursorPaging: true,
					limit: 1,
					...(cursor ? { cursor } : {}),
				},
				bounded,
			);
			seen.push(...rows.map((row) => row.messageId));
			if (!rows.nextCursor) break;
			cursor = rows.nextCursor;
		}
		expect(seen).toEqual([...ids].sort());
	});

	test("mixed block and legacy candidates cut at the earlier truncated boundary", async () => {
		sqlite.run(
			"INSERT INTO narrators (id, title, created_at, updated_at) VALUES ('n4', 'Mixed', ?, ?)",
			[NOW, NOW],
		);
		const mixed = [
			["mx1", "body", "2026-10-05T00:00:03.000Z", 2, ["mx1-b0", "mx1-b1"]],
			["mx2", "body", "2026-10-05T00:00:02.000Z", 2, ["mx2-b0"]],
			["mxlegacy", "mixedneedle legacy", "2026-10-05T00:00:01.000Z", 1, []],
		] as const;
		for (const [seq, [id, text, at, bodyFormat, blocks]] of mixed.entries()) {
			sqlite.run(
				`INSERT INTO narrator_messages (id, narrator_id, role, content_json, content_text, created_at, body_format)
				 VALUES (?, 'n4', 'user', '[]', ?, ?, ?)`,
				[id, text, at, bodyFormat],
			);
			sqlite.run(
				"INSERT INTO narrator_message_refs (id, narrator_id, message_id, seq) VALUES (?, 'n4', ?, ?)",
				[`r-${id}`, id, seq + 1],
			);
			for (const [ordinal, blockId] of blocks.entries()) {
				sqlite.run(
					`INSERT INTO narrator_blocks (id, message_id, ordinal, kind, payload, created_at)
					 VALUES (?, ?, ?, 'output', ?, ?)`,
					[
						blockId,
						id,
						ordinal,
						JSON.stringify({ text: "mixedneedle block" }),
						at,
					],
				);
				replaceBlockIndexText(sqlite, blockId, "mixedneedle block");
			}
		}
		const bounded = createSqliteSearchStore(
			async (sql, params) =>
				sqlite
					.prepare<Record<string, unknown>, typeof params>(sql)
					.all(...params),
			{
				blockOnly: () => true,
				scopedRecallLimits: { candidates: 2, substringScan: 2, rankDocs: 1 },
			},
		);
		const seen: string[] = [];
		let cursor: { createdAt: string; id: string } | undefined;
		for (let page = 0; page < 6; page++) {
			const rows = await bounded.searchRecallMessages({
				text: "mixedneedle",
				strategy: "index",
				sort: "newest",
				cursorPaging: true,
				limit: 3,
				narratorId: "n4",
				previewChars: 200,
				...(cursor ? { cursor } : {}),
			});
			seen.push(...rows.map((row) => row.messageId));
			const last = rows.at(-1);
			if (rows.length === 3 && last)
				cursor = { createdAt: last.createdAt, id: last.messageId };
			else if (rows.scanTruncated && rows.nextCursor) cursor = rows.nextCursor;
			else break;
		}
		expect(seen).toEqual(["mx1", "mx2", "mxlegacy"]);
		const merged = await bounded.searchRecallMessages({
			text: "mixedneedle",
			strategy: "index",
			sort: "newest",
			limit: 3,
			narratorId: "n4",
			previewChars: 200,
		});
		expect(merged.map((row) => row.messageId)).toEqual([
			"mx1",
			"mx2",
			"mxlegacy",
		]);
		expect(merged.scanTruncated).toBe(true);
		expect(merged.nextCursor).toBeUndefined();
	});

	test("substring scans apply filters and cursor inside the scan window", async () => {
		sqlite.run(
			"INSERT INTO narrators (id, title, created_at, updated_at) VALUES ('n3', 'Substr', ?, ?)",
			[NOW, NOW],
		);
		for (const [id, text, at, ref, seq] of [
			["s1", "qq one", "2026-10-03T00:00:01.000Z", "r1", 1],
			["s2", "qq two", "2026-10-03T00:00:02.000Z", "r2", 2],
			["s3", "qq three", "2026-10-03T00:00:03.000Z", "r3", 3],
		] as const) {
			sqlite.run(
				`INSERT INTO narrator_messages (id, narrator_id, role, content_json, content_text, created_at)
				 VALUES (?, 'n3', 'user', '[]', ?, ?)`,
				[id, text, at],
			);
			sqlite.run(
				"INSERT INTO narrator_message_refs (id, narrator_id, message_id, seq) VALUES (?, 'n3', ?, ?)",
				[ref, id, seq],
			);
		}
		const bounded = createSqliteSearchStore(
			async (sql, params) =>
				sqlite
					.prepare<Record<string, unknown>, typeof params>(sql)
					.all(...params),
			{
				blockOnly: () => true,
				scopedRecallLimits: { candidates: 1, substringScan: 2, rankDocs: 1 },
			},
		);
		const scan = (
			extra: Partial<Parameters<typeof store.searchRecallMessages>[0]> = {},
		) =>
			bounded.searchRecallMessages({
				text: "qq",
				strategy: "substring",
				sort: "newest",
				cursorPaging: true,
				limit: 10,
				narratorId: "n3",
				previewChars: 200,
				...extra,
			});
		const first = await scan();
		expect(first.map((row) => row.messageId)).toEqual(["s3", "s2"]);
		expect(first.scanTruncated).toBe(true);
		expect(first.nextCursor).toEqual({
			createdAt: "2026-10-03T00:00:02.000Z",
			id: "s2",
		});
		const second = await scan({ cursor: first.nextCursor });
		expect(second.map((row) => row.messageId)).toEqual(["s1"]);
		expect(second.scanTruncated).toBeUndefined();
		expect(second.nextCursor).toBeUndefined();
		const filtered = await scan({ createdTo: "2026-10-03T00:00:01.500Z" });
		expect(filtered.map((row) => row.messageId)).toEqual(["s1"]);
	});
});
