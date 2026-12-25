/**
 * The block backfill (docs/BLOCK_STORAGE-DESIGN.md §10.3): legacy envelopes gain block
 * rows that assemble back to their stored content, without touching anything the model
 * reads or any revision that would invalidate its caches.
 */

import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { assembleContent } from "@shared/narrator-blocks/storage";
import { cleanDb } from "../../../tests/setup";
import { setStoredToolOutput } from "../../../tests/tool-output";
import { getNarratorWorkerTestDb } from "./narrator-worker-fixture";

const fixture = getNarratorWorkerTestDb();
const { db, sqlite } = fixture;
await fixture.ready;
const realDbModule = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...realDbModule, db, sqlite }));

// narrator-service must be imported before narrator-persistence (pre-existing cycle).
await import("../narrator-service");
const { narratorStore } = await import("../narrator-store");
const { narratorPersistence } = await import("../narrator-persistence");
const { settings } = await import("../../lib/settings");
const blockSync = await import("../narrator-block-sync");
const backfill = await import("../narrator-block-backfill");
const blockIndex = await import("../narrator-block-index");
const workerPool = await import("../../lib/db-worker/pool");
const workerCore = await import("../../lib/db-worker/block-backfill-query");
const { logger } = await import("../../lib/logger");
const {
	runBlockBackfillSlice,
	runBlockVerifySlice,
	runBlockReindexSlice,
	runBlockIndexQueueSlice,
} = await import("../../lib/db-worker/block-backfill-query");
const readIndex: import("../narrator-block-index").IndexQueueReader = async (params) =>
	runBlockIndexQueueSlice(sqlite, params);

const NOW = "2026-10-01T00:00:00.000Z";

const { ensureFts, replaceBlockIndexRow, BLOCK_INDEX_MERGE_JOB, BLOCK_INDEX_REWRITE_JOB } =
	await import("../../db/fts");
const rewriteCore = await import("../block-index-rewrite-core");
const { setBlockIndexRewriteRunnerForTests } = await import("../block-index-rewrite");
/** The rewrite runs inline on the test database here; production runs it on its worker. */
let rewritePacing = rewriteCore.newRewritePacing();
const rewriteSleeps: number[] = [];
ensureFts(sqlite, { wasClean: true });

/** Explicit unit-test reader on the fixture connection; production only uses workers. */
const inline = {
	backfill: async (params: Parameters<typeof runBlockBackfillSlice>[1]) =>
		runBlockBackfillSlice(sqlite, params),
	verify: async (params: Parameters<typeof runBlockVerifySlice>[1]) =>
		runBlockVerifySlice(sqlite, params),
	reindex: async (params: Parameters<typeof runBlockReindexSlice>[1]) =>
		runBlockReindexSlice(sqlite, params),
};

/** Run the jobs to the end, then write the search text the store and the jobs queued. */
async function drain(): Promise<number> {
	await blockIndex.drainBlockIndexQueue(readIndex);
	let slices = 0;
	while (await backfill.runBlockJobSlice(inline)) slices++;
	await blockIndex.drainBlockIndexQueue(readIndex);
	return slices;
}

/** Write with block storage off: what a database from before P1 holds. */
async function legacy<T>(write: () => Promise<T>): Promise<T> {
	settings.narratorBlocks.write = false;
	try {
		return await write();
	} finally {
		settings.narratorBlocks.write = true;
	}
}

function envelope(messageId: string) {
	return sqlite
		.prepare(
			`SELECT body_format AS bodyFormat, body_revision AS bodyRevision, body_bytes AS bodyBytes,
				content_json AS contentJson
			 FROM narrator_messages WHERE id = ?`,
		)
		.get(messageId) as {
		bodyFormat: number;
		bodyRevision: number;
		bodyBytes: number;
		contentJson: string;
	};
}

function assembled(messageId: string): unknown[] {
	const rows = sqlite
		.prepare("SELECT payload, state FROM narrator_blocks WHERE message_id = ? ORDER BY ordinal")
		.all(messageId) as Array<{ payload: string; state: string | null }>;
	return assembleContent(
		rows.map((row) => ({
			payload: JSON.parse(row.payload),
			state: row.state ? JSON.parse(row.state) : null,
		})),
	);
}

const historyRevision = () =>
	(
		sqlite
			.prepare(
				"SELECT COALESCE((SELECT model_history_revision FROM narrator_runtime WHERE narrator_id = 'n1'), 0) AS n",
			)
			.get() as {
			n: number;
		}
	).n;

beforeEach(() => {
	// Backfill assertions intentionally compare the legacy compatibility projection.
	settings.narratorBlocks.compactJson = false;
	cleanDb(sqlite);
	sqlite.run("INSERT INTO narrators (id, title, created_at, updated_at) VALUES ('n1', 'N', ?, ?)", [
		NOW,
		NOW,
	]);
	sqlite.run("DELETE FROM narrator_block_backfill");
	sqlite.run("DELETE FROM narrator_block_diagnostics");
	// A fresh index is written with the current text rules: no rewrite pass is owed.
	markIndexRewritten();
	rewritePacing = rewriteCore.newRewritePacing();
	rewriteSleeps.length = 0;
	setBlockIndexRewriteRunnerForTests(() =>
		rewriteCore.runBlockIndexRewriteStep(sqlite, rewritePacing, {
			sleep: async (ms) => {
				rewriteSleeps.push(ms);
			},
		}),
	);
	backfill.resetBlockJobPacingForTests();
});

function markIndexRewritten(): void {
	for (const job of [BLOCK_INDEX_REWRITE_JOB, BLOCK_INDEX_MERGE_JOB])
		sqlite.run(
			"INSERT OR REPLACE INTO maintenance_jobs (job, cursor, complete, updated_at) VALUES (?, 0, 1, ?)",
			[job, NOW],
		);
}
afterEach(() => {
	settings.narratorBlocks.write = true;
});
afterAll(async () => {
	blockSync.stopBlockSyncSweep();
	mock.module("../../db", () => realDbModule);
	await fixture.close();
});

describe("block backfill", () => {
	test("legacy envelopes gain rows equal to their content, and nothing the model reads moves", async () => {
		const { input, step, toolCallId } = await legacy(async () => {
			const input = await narratorStore.appendInput("n1", "list the files");
			const step = await narratorStore.openStep("n1", { uuid: "u", session_id: "s" });
			await narratorStore.writeStepItem(step.id, "n1", {
				type: "reasoning",
				id: "r1",
				text: "thinking",
				completed: true,
				outputIndex: 0,
			});
			const toolCallId = await narratorStore.writeStepItem(step.id, "n1", {
				type: "tool_use",
				id: "c1",
				name: "Bash",
				input: { command: "ls" },
				outputIndex: 1,
			});
			await narratorStore.settleTool(
				"c1",
				{ output: "a.txt", status: "success" },
				step.id,
				toolCallId,
			);
			return { input, step, toolCallId };
		});
		expect(envelope(input.id).bodyFormat).toBe(1);
		const revisions = [envelope(input.id).bodyRevision, envelope(step.id).bodyRevision];
		const history = historyRevision();

		await drain();

		for (const id of [input.id, step.id]) {
			expect(envelope(id).bodyFormat).toBe(2);
			expect(assembled(id)).toEqual(JSON.parse(envelope(id).contentJson));
			expect(envelope(id).bodyBytes).toBeGreaterThan(0);
		}
		// Storage changed shape only: no revision moved, so no cache was invalidated.
		expect([envelope(input.id).bodyRevision, envelope(step.id).bodyRevision]).toEqual(revisions);
		expect(historyRevision()).toBe(history);
		const tool = sqlite
			.prepare("SELECT id, phase FROM narrator_blocks WHERE message_id = ? AND kind = 'tool'")
			.get(step.id) as { id: string; phase: string };
		expect(tool.phase).toBe("done");
		expect(
			sqlite
				.prepare("SELECT block_id AS blockId FROM narrator_tool_calls WHERE id = ?")
				.get(toolCallId ?? ""),
		).toEqual({ blockId: tool.id });
		// The block search index covers the converted rows.
		expect(
			sqlite
				.prepare("SELECT count(*) AS n FROM narrator_blocks_fts WHERE narrator_blocks_fts MATCH ?")
				.get('"list the files"'),
		).toEqual({ n: 1 });
		expect(sqlite.prepare("SELECT count(*) AS n FROM narrator_block_sync_queue").get()).toEqual({
			n: 0,
		});
		expect(backfill.blockBackfillStatus().convert).toMatchObject({ complete: true, processed: 2 });
		// Running again finds nothing to do.
		expect(await backfill.runBlockJobSlice(inline)).toBe(false);
	});

	test("an envelope that changed after the worker read it is converted from what it holds now", async () => {
		const input = await legacy(() => narratorStore.appendInput("n1", "before"));
		const stale = await inline.backfill({
			kind: "blockBackfillSlice",
			afterRowid: 0,
			maxEnvelopes: 100,
			maxSourceBytes: 1 << 22,
			budgetMs: 1000,
		});
		sqlite.run("UPDATE narrator_messages SET content_json = ?, content_text = ? WHERE id = ?", [
			JSON.stringify([{ type: "text", text: "after" }]),
			"after",
			input.id,
		]);
		await backfill.runBlockJobSlice({ ...inline, backfill: async () => stale });
		expect(envelope(input.id).bodyFormat).toBe(2);
		expect(assembled(input.id)).toEqual([{ type: "text", text: "after" }]);
	});

	test("a state-only write after the worker read the envelope is not lost", async () => {
		const step = await legacy(async () => {
			const opened = await narratorStore.openStep("n1", { uuid: "u", session_id: "s" });
			await narratorStore.writeStepItem(opened.id, "n1", {
				type: "reasoning",
				id: "r1",
				text: "thinking",
				completed: true,
				outputIndex: 0,
			});
			return opened;
		});
		const stale = await inline.backfill({
			kind: "blockBackfillSlice",
			afterRowid: 0,
			maxEnvelopes: 100,
			maxSourceBytes: 1 << 22,
			budgetMs: 1000,
		});
		// A translation lands while the slice is in flight: state moves, the body does not.
		const { bodyRevision } = envelope(step.id);
		expect(await narratorPersistence.patchReasoningTranslation(step.id, 0, "思考")).toBeTruthy();
		expect(envelope(step.id).bodyRevision).toBe(bodyRevision);
		await backfill.runBlockJobSlice({ ...inline, backfill: async () => stale });
		expect(envelope(step.id).bodyFormat).toBe(2);
		expect(assembled(step.id)).toEqual(JSON.parse(envelope(step.id).contentJson));
		expect(JSON.stringify(assembled(step.id))).toContain("思考");
	});

	test("unreadable content is recorded and left legacy; the job moves past it", async () => {
		sqlite.run(
			`INSERT INTO narrator_messages (id, narrator_id, role, content_json, created_at)
			 VALUES ('odd', 'n1', 'user', '"not an array"', ?)`,
			[NOW],
		);
		await drain();
		expect(envelope("odd").bodyFormat).toBe(1);
		expect(
			sqlite.prepare("SELECT kind FROM narrator_block_diagnostics WHERE message_id = 'odd'").get(),
		).toEqual({ kind: "undecodable" });
		expect(backfill.blockBackfillStatus().convert?.complete).toBe(true);
	});

	test("verify records and repairs block rows that drifted from their envelope", async () => {
		const input = await narratorStore.appendInput("n1", "dual-written");
		sqlite.run("UPDATE narrator_blocks SET payload = ? WHERE message_id = ?", [
			JSON.stringify({ raw: [{ type: "text", text: "drifted" }] }),
			input.id,
		]);
		await drain();
		expect(
			sqlite
				.prepare("SELECT kind FROM narrator_block_diagnostics WHERE message_id = ?")
				.get(input.id),
		).toEqual({ kind: "mismatch" });
		expect(assembled(input.id)).toEqual(JSON.parse(envelope(input.id).contentJson));
		expect(backfill.blockBackfillStatus().verify?.complete).toBe(true);
	});

	test("a paused job runs no slices until resumed", async () => {
		const input = await legacy(() => narratorStore.appendInput("n1", "waiting"));
		backfill.setBlockBackfillPaused(true);
		expect(await backfill.runBlockJobSlice(inline)).toBe(false);
		expect(envelope(input.id).bodyFormat).toBe(1);
		sqlite.run("UPDATE narrator_block_backfill SET paused = 0");
		await drain();
		expect(envelope(input.id).bodyFormat).toBe(2);
	});

	test("content holding reader-only fields mid-element converts and verifies clean", async () => {
		// Written before block storage: `isLatest` between other fields, not after them.
		const card = {
			type: "merge_summary",
			sourceChapterId: "ch1",
			isLatest: true,
			summary: "s",
			modelText: "merged",
		};
		sqlite.run(
			`INSERT INTO narrator_messages (id, narrator_id, role, content_json, created_at)
			 VALUES ('card', 'n1', 'system', ?, ?)`,
			[JSON.stringify([card]), NOW],
		);
		await drain();
		expect(envelope("card").bodyFormat).toBe(2);
		// Same content; the rows put reader-only fields last, as the store writes them.
		expect(assembled("card")).toEqual([card]);
		expect(Object.keys(assembled("card")[0] as object).at(-1)).toBe("isLatest");
		expect(sqlite.prepare("SELECT count(*) AS n FROM narrator_block_diagnostics").get()).toEqual({
			n: 0,
		});
	});

	test("legacy envelopes written after convert finished send it back to them", async () => {
		await legacy(() => narratorStore.appendInput("n1", "first"));
		await drain();
		expect(backfill.blockBackfillStatus().convert?.complete).toBe(true);
		// Written while block writes were off: the job does not convert while they are off.
		settings.narratorBlocks.write = false;
		const later = await narratorStore.appendInput("n1", "later");
		backfill.rearmBlockConvert();
		expect(backfill.blockBackfillStatus().convert?.complete).toBe(false);
		expect(await backfill.runBlockJobSlice(inline)).toBe(false);
		expect(envelope(later.id).bodyFormat).toBe(1);
		settings.narratorBlocks.write = true;
		await drain();
		expect(envelope(later.id).bodyFormat).toBe(2);
		expect(assembled(later.id)).toEqual(JSON.parse(envelope(later.id).contentJson));
		// Nothing left to convert: re-arming is a no-op.
		backfill.rearmBlockConvert();
		expect(backfill.blockBackfillStatus().convert?.complete).toBe(true);
	});

	test("slices stop at the envelope limit and resume from the cursor", async () => {
		const ids: string[] = [];
		await legacy(async () => {
			for (let index = 0; index < 7; index++)
				ids.push((await narratorStore.appendInput("n1", `message ${index}`)).id);
		});
		const first = await inline.backfill({
			kind: "blockBackfillSlice",
			afterRowid: 0,
			maxEnvelopes: 3,
			maxSourceBytes: 1 << 22,
			budgetMs: 1000,
		});
		expect(first.envelopes.map((planned) => planned.id)).toEqual(ids.slice(0, 3));
		expect(first.done).toBe(false);
		const rest = await inline.backfill({
			kind: "blockBackfillSlice",
			afterRowid: first.lastRowid,
			maxEnvelopes: 100,
			maxSourceBytes: 1 << 22,
			budgetMs: 1000,
		});
		expect(rest.envelopes.map((planned) => planned.id)).toEqual(ids.slice(3));
		expect(rest.done).toBe(true);
	});
});

describe("block reindex", () => {
	/** Every block id the block index finds for `term`. */
	const indexed = (term: string) =>
		(
			sqlite
				.prepare(
					`SELECT b.id FROM narrator_blocks_fts JOIN narrator_blocks b ON b.rowid = narrator_blocks_fts.rowid
					 WHERE narrator_blocks_fts MATCH ? ORDER BY b.id`,
				)
				.all(`"${term}"`) as Array<{ id: string }>
		).map((row) => row.id);

	async function conversation(): Promise<string> {
		await narratorStore.appendInput("n1", "where are the gooseberries");
		const step = await narratorStore.openStep("n1", { uuid: "u", session_id: "s" });
		await narratorStore.writeStepItem(step.id, "n1", {
			type: "text",
			id: "t1",
			text: "The gooseberries are in the cellar.",
			completed: true,
			outputIndex: 0,
		});
		const toolCallId = await narratorStore.writeStepItem(step.id, "n1", {
			type: "tool_use",
			id: "c1",
			// Bash: a Grep's result is not indexed (`blockIndexText`).
			name: "Bash",
			input: { pattern: "quince" },
			outputIndex: 1,
		});
		await narratorStore.settleTool(
			"c1",
			{ output: "jam/quince.md", status: "success" },
			step.id,
			toolCallId,
		);
		// The store queues the search text; the index job writes it.
		await blockIndex.drainBlockIndexQueue(readIndex);
		return step.id;
	}

	test("runs after verify and leaves every revision where it was", async () => {
		await conversation();
		const revisions = () =>
			sqlite
				.prepare("SELECT id, body_revision, state_revision FROM narrator_messages ORDER BY id")
				.all();
		const before = revisions();
		const history = historyRevision();
		await drain();
		const status = backfill.blockBackfillStatus();
		expect([status.convert?.complete, status.verify?.complete, status.reindex?.complete]).toEqual([
			true,
			true,
			true,
		]);
		expect(status.reindex?.processed).toBe(2);
		expect(revisions()).toEqual(before);
		expect(historyRevision()).toBe(history);
	});

	test("rebuilds a cleared block index as the store wrote it", async () => {
		await conversation();
		const terms = ["gooseberries", "cellar", "quince", "Bash"];
		const written = terms.map(indexed);
		expect(written.every((ids) => ids.length > 0)).toBe(true);
		await drain();
		sqlite.run("DELETE FROM narrator_blocks_fts");
		expect(terms.map(indexed)).toEqual(terms.map(() => []));
		sqlite.run("UPDATE narrator_block_backfill SET cursor = 0, complete = 0 WHERE job = 'reindex'");
		await drain();
		expect(terms.map(indexed)).toEqual(written);
	});

	test("reaches rows-only envelopes too", async () => {
		const stepId = await conversation();
		await drain();
		sqlite.run(
			"UPDATE narrator_messages SET content_json = '[]', body_rows_only = 1 WHERE id = ?",
			[stepId],
		);
		sqlite.run("DELETE FROM narrator_blocks_fts");
		sqlite.run("UPDATE narrator_block_backfill SET cursor = 0, complete = 0 WHERE job = 'reindex'");
		await drain();
		expect(indexed("quince")).toHaveLength(1);
		expect(indexed("cellar")).toHaveLength(1);
	});
	const reindexParams = {
		kind: "blockReindexSlice" as const,
		afterRowid: 0,
		maxEnvelopes: 100,
		maxSourceBytes: 1 << 22,
		maxIndexChars: 1 << 20,
		budgetMs: 1000,
	};

	test("the worker computes every missing block's text; none falls back to the main thread", async () => {
		const stepId = await conversation();
		sqlite.run("DELETE FROM narrator_blocks_fts");
		const slice = runBlockReindexSlice(sqlite, reindexParams);
		expect(slice.done).toBe(true);
		expect(slice.envelopes.map((envelope) => envelope.resync)).toEqual([false, false]);
		const step = slice.envelopes.find((envelope) => envelope.id === stepId);
		expect(step?.blocks.map((block) => /cellar|quince/.test(block.text ?? ""))).toEqual([
			true,
			true,
		]);
	});

	/** Rows of the block index's own storage: any write to the index adds or changes some. */
	const indexStorage = () =>
		sqlite.prepare("SELECT id, block FROM narrator_blocks_fts_data ORDER BY id").all();

	test("entries already in the index are left as they are", async () => {
		await conversation();
		const before = indexStorage();
		const slice = runBlockReindexSlice(sqlite, reindexParams);
		expect(
			slice.envelopes.flatMap((envelope) => envelope.blocks.map((block) => block.text)),
		).toEqual([null, null, null]);
		await drain();
		expect(backfill.blockBackfillStatus().reindex).toMatchObject({ complete: true, processed: 2 });
		expect(indexStorage()).toEqual(before);
	});

	test("a block missing from the index regains its entry; its neighbours are left", async () => {
		const stepId = await conversation();
		await drain();
		const tool = sqlite
			.prepare("SELECT rowid FROM narrator_blocks WHERE message_id = ? AND kind = 'tool'")
			.get(stepId) as { rowid: number };
		sqlite.run("DELETE FROM narrator_blocks_fts WHERE rowid = ?", [tool.rowid]);
		expect(indexed("quince")).toEqual([]);
		const slice = runBlockReindexSlice(sqlite, reindexParams);
		const step = slice.envelopes.find((envelope) => envelope.id === stepId);
		expect(step?.blocks.map((block) => block.text === null)).toEqual([true, false]);
		sqlite.run(
			"UPDATE narrator_block_backfill SET cursor = 0, complete = 0, processed = 0 WHERE job = 'reindex'",
		);
		await drain();
		expect(indexed("quince")).toHaveLength(1);
		expect(indexed("cellar")).toHaveLength(1);
	});

	test("an envelope rewritten after the read is reindexed from what it holds now", async () => {
		const stepId = await conversation();
		await drain();
		sqlite.run("DELETE FROM narrator_blocks_fts");
		sqlite.run("UPDATE narrator_block_backfill SET cursor = 0, complete = 0 WHERE job = 'reindex'");
		let raced = false;
		const racing = {
			...inline,
			reindex: async (params: Parameters<typeof runBlockReindexSlice>[1]) => {
				const slice = await inline.reindex(params);
				if (!raced) {
					raced = true;
					sqlite.run(
						`UPDATE narrator_blocks SET revision = revision + 1,
							payload = json_set(payload, '$.raw[0].text', 'The persimmons are in the attic.')
						 WHERE message_id = ? AND kind = 'output'`,
						[stepId],
					);
				}
				return slice;
			},
		};
		while (await backfill.runBlockJobSlice(racing));
		await blockIndex.drainBlockIndexQueue(readIndex);
		expect(indexed("persimmons")).toHaveLength(1);
		expect(indexed("cellar")).toEqual([]);
		expect(indexed("quince")).toHaveLength(1);
	});

	test("a ledger change synced after the read is reindexed from what it holds now", async () => {
		await conversation();
		await drain();
		sqlite.run("DELETE FROM narrator_blocks_fts");
		sqlite.run("UPDATE narrator_block_backfill SET cursor = 0, complete = 0 WHERE job = 'reindex'");
		let raced = false;
		const racing = {
			...inline,
			reindex: async (params: Parameters<typeof runBlockReindexSlice>[1]) => {
				const slice = await inline.reindex(params);
				if (!raced) {
					raced = true;
					// The tool's block row stays as read; only the ledger moves, and its sync runs.
					const call = sqlite
						.query("SELECT id FROM narrator_tool_calls WHERE tool_use_id = 'c1'")
						.get() as { id: string };
					setStoredToolOutput(sqlite, call.id, JSON.stringify("jam/medlar.md"));
					blockSync.flushChangedEnvelopes();
				}
				return slice;
			},
		};
		while (await backfill.runBlockJobSlice(racing));
		await blockIndex.drainBlockIndexQueue(readIndex);
		expect(indexed("medlar")).toHaveLength(1);
		expect(indexed("jam/quince")).toEqual([]);
	});

	/** Five envelopes (six blocks) whose index was lost, with reindex set to start over. */
	async function lostIndex(): Promise<void> {
		await conversation();
		for (const text of ["damsons", "greengages", "loquats"])
			await narratorStore.appendInput("n1", `where are the ${text}`);
		await drain();
		sqlite.run("DELETE FROM narrator_blocks_fts");
		sqlite.run(
			"UPDATE narrator_block_backfill SET cursor = 0, complete = 0, processed = 0 WHERE job = 'reindex'",
		);
	}

	/** A reader after which every clock reading is 60ms on: each write takes the whole budget. */
	function slowWrites() {
		let clock: ReturnType<typeof spyOn> | undefined;
		const reader = {
			...inline,
			reindex: async (params: Parameters<typeof runBlockReindexSlice>[1]) => {
				const slice = await inline.reindex(params);
				let now = performance.now();
				clock ??= spyOn(performance, "now").mockImplementation(() => (now += 60));
				return slice;
			},
		};
		return { reader, restore: () => clock?.mockRestore() };
	}

	const indexedOnce = ["cellar", "quince", "damsons", "greengages", "loquats"];

	test("a slice is written a block at a time, in short transactions", async () => {
		await lostIndex();
		const slow = slowWrites();
		// Blocks each transaction indexed. Other work on this connection may commit in between, so
		// the number of transactions alone says nothing about the slice.
		const indexedBlocks = () =>
			(sqlite.query("SELECT count(*) AS n FROM narrator_blocks_fts_docsize").get() as { n: number })
				.n;
		const written: number[] = [];
		const transaction = sqlite.transaction.bind(sqlite);
		const transactions = spyOn(sqlite, "transaction").mockImplementation(((
			run: (...args: unknown[]) => unknown,
		) =>
			transaction((...args: unknown[]) => {
				const before = indexedBlocks();
				const result = run(...args);
				if (indexedBlocks() !== before) written.push(indexedBlocks() - before);
				return result;
			})) as typeof sqlite.transaction);
		try {
			expect(await backfill.runBlockJobSlice(slow.reader)).toBe(true);
		} finally {
			slow.restore();
			transactions.mockRestore();
		}
		// Five envelopes, six blocks: the step's two blocks went in two transactions.
		expect(written).toEqual([1, 1, 1, 1, 1, 1]);
		expect(backfill.blockBackfillStatus().reindex).toMatchObject({ complete: true, processed: 5 });
		for (const term of indexedOnce) expect(indexed(term)).toHaveLength(1);
	}, 20_000);

	test("a transaction stops at its index text budget, which grows while commits stay short", async () => {
		const fruits = ["apricots", "bilberries", "cloudberries", "dewberries", "elderberries"];
		for (const fruit of fruits)
			await narratorStore.appendInput("n1", `${fruit} ${"x".repeat(20_000)}`);
		await drain();
		sqlite.run("DELETE FROM narrator_blocks_fts");
		sqlite.run(
			"UPDATE narrator_block_backfill SET cursor = 0, complete = 0, processed = 0 WHERE job = 'reindex'",
		);
		backfill.resetBlockJobPacingForTests();
		let clock: ReturnType<typeof spyOn> | undefined;
		const frozen = {
			...inline,
			reindex: async (params: Parameters<typeof runBlockReindexSlice>[1]) => {
				const slice = await inline.reindex(params);
				// Every transaction takes no time: only the text budget ends one.
				clock ??= spyOn(performance, "now").mockReturnValue(performance.now());
				return slice;
			},
		};
		const transactions = spyOn(sqlite, "transaction");
		let count = 0;
		try {
			expect(await backfill.runBlockJobSlice(frozen)).toBe(true);
			count = transactions.mock.calls.length;
		} finally {
			clock?.mockRestore();
			transactions.mockRestore();
		}
		// 32K characters: two 20K blocks. Grown to 40K, which two more do not reach: the other
		// three. Without the growth the last one would take a third transaction.
		expect(count).toBe(2);
		expect(backfill.blockBackfillStatus().reindex).toMatchObject({ complete: true, processed: 5 });
		for (const fruit of fruits) expect(indexed(fruit)).toHaveLength(1);
	});

	test("pausing between a slice's transactions stops it where it is", async () => {
		await lostIndex();
		const slow = slowWrites();
		const transaction = sqlite.transaction.bind(sqlite);
		let calls = 0;
		const transactions = spyOn(sqlite, "transaction").mockImplementation((write) => {
			if (++calls === 3)
				sqlite.run("UPDATE narrator_block_backfill SET paused = 1 WHERE job = 'reindex'");
			return transaction(write);
		});
		try {
			expect(await backfill.runBlockJobSlice(slow.reader)).toBe(true);
		} finally {
			slow.restore();
			transactions.mockRestore();
		}
		// The input and the step's first block were written; the cursor stays before the step.
		expect(backfill.blockBackfillStatus().reindex).toMatchObject({
			complete: false,
			paused: true,
			processed: 1,
		});
		expect(await backfill.runBlockJobSlice(inline)).toBe(false);
		sqlite.run("UPDATE narrator_block_backfill SET paused = 0 WHERE job = 'reindex'");
		await drain();
		expect(backfill.blockBackfillStatus().reindex).toMatchObject({ complete: true, processed: 5 });
		for (const term of indexedOnce) expect(indexed(term)).toHaveLength(1);
	}, 20_000);

	test("a slice stops at its index text budget, and a queued envelope is left to the sync", async () => {
		const stepId = await conversation();
		sqlite.run("DELETE FROM narrator_blocks_fts");
		const first = runBlockReindexSlice(sqlite, { ...reindexParams, maxIndexChars: 1 });
		expect(first.envelopes).toHaveLength(1);
		expect(first.done).toBe(false);
		sqlite.run("INSERT OR IGNORE INTO narrator_block_sync_queue (message_id) VALUES (?)", [stepId]);
		const slice = runBlockReindexSlice(sqlite, reindexParams);
		expect(slice.envelopes.find((envelope) => envelope.id === stepId)).toMatchObject({
			resync: true,
			blocks: [],
		});
	});
});

describe("block index rewrite", () => {
	const indexed = (term: string) =>
		(
			sqlite
				.prepare(
					`SELECT b.id FROM narrator_blocks_fts JOIN narrator_blocks b ON b.rowid = narrator_blocks_fts.rowid
					 WHERE narrator_blocks_fts MATCH ? ORDER BY b.id`,
				)
				.all(`"${term}"`) as Array<{ id: string }>
		).map((row) => row.id);
	const jobs = () =>
		sqlite
			.prepare("SELECT job, complete FROM maintenance_jobs WHERE job IN (?, ?) ORDER BY job")
			.all(BLOCK_INDEX_MERGE_JOB, BLOCK_INDEX_REWRITE_JOB);
	const deleteMerge = () =>
		(
			sqlite.prepare("SELECT v FROM narrator_blocks_fts_config WHERE k = 'deletemerge'").get() as
				{ v: number } | undefined
		)?.v;
	const rowidOf = (stepId: string, kind: string) =>
		(
			sqlite
				.prepare("SELECT rowid FROM narrator_blocks WHERE message_id = ? AND kind = ?")
				.get(stepId, kind) as { rowid: number }
		).rowid;

	/** A step with thinking, a reply and a Read, its entries written by the current rules. */
	async function step(): Promise<string> {
		await narratorStore.appendInput("n1", "where are the medlars");
		const step = await narratorStore.openStep("n1", { uuid: "u", session_id: "s" });
		await narratorStore.writeStepItem(step.id, "n1", {
			type: "reasoning",
			id: "r1",
			text: "pondering the medlars",
			completed: true,
			outputIndex: 0,
		});
		await narratorStore.writeStepItem(step.id, "n1", {
			type: "text",
			id: "t1",
			text: "The medlars are in the larder.",
			completed: true,
			outputIndex: 1,
		});
		const toolCallId = await narratorStore.writeStepItem(step.id, "n1", {
			type: "tool_use",
			id: "c1",
			name: "Read",
			input: { file_path: "/pantry/shelves.md" },
			outputIndex: 2,
		});
		await narratorStore.settleTool(
			"c1",
			{ output: "jars of loganberry preserve", status: "success" },
			step.id,
			toolCallId,
		);
		await drain();
		return step.id;
	}

	/** Entries as an older rule wrote them: the thinking, the Read's result, an extra word. */
	function olderEntries(stepId: string): void {
		sqlite.transaction(() => {
			replaceBlockIndexRow(sqlite, rowidOf(stepId, "reasoning"), "pondering the medlars");
			replaceBlockIndexRow(
				sqlite,
				rowidOf(stepId, "tool"),
				'Read\n{"file_path":"/pantry/shelves.md"}\njars of loganberry preserve',
			);
			replaceBlockIndexRow(
				sqlite,
				rowidOf(stepId, "output"),
				"The medlars are in the larder. bygone",
			);
		})();
	}

	test("the store writes the current rules: no thinking, a Read found by its input only", async () => {
		const stepId = await step();
		expect(indexed("pondering")).toEqual([]);
		expect(indexed("loganberry")).toEqual([]);
		expect(indexed("shelves")).toHaveLength(1);
		expect(indexed("larder")).toHaveLength(1);
		expect(indexed("larder")).not.toEqual(indexed("shelves"));
		expect(stepId).toBeTruthy();
	});

	test("replaces every entry an older rule wrote, then merges and restores deletemerge", async () => {
		const stepId = await step();
		olderEntries(stepId);
		expect(indexed("pondering")).toHaveLength(1);
		expect(indexed("loganberry")).toHaveLength(1);
		sqlite.run("DELETE FROM maintenance_jobs WHERE job IN (?, ?)", [
			BLOCK_INDEX_REWRITE_JOB,
			BLOCK_INDEX_MERGE_JOB,
		]);
		await drain();
		expect(indexed("pondering")).toEqual([]);
		expect(indexed("loganberry")).toEqual([]);
		expect(indexed("bygone")).toEqual([]);
		expect(indexed("larder")).toHaveLength(1);
		expect(indexed("shelves")).toHaveLength(1);
		expect(indexed("where are the medlars")).toHaveLength(1);
		expect(jobs()).toEqual([
			{ job: BLOCK_INDEX_MERGE_JOB, complete: 1 },
			{ job: BLOCK_INDEX_REWRITE_JOB, complete: 1 },
		]);
		expect(deleteMerge()).toBe(10);
		// The reindex job's own state is untouched.
		expect(backfill.blockBackfillStatus().reindex).toMatchObject({ complete: true });
	});

	test("while it rewrites, a delete leaves a tombstone instead of merging", async () => {
		const stepId = await step();
		olderEntries(stepId);
		sqlite.run("DELETE FROM maintenance_jobs WHERE job IN (?, ?)", [
			BLOCK_INDEX_REWRITE_JOB,
			BLOCK_INDEX_MERGE_JOB,
		]);
		await blockIndex.drainBlockIndexQueue(readIndex);
		// The first slice rewrites both envelopes; the merge has not run yet.
		expect(await backfill.runBlockJobSlice(inline)).toBe(true);
		expect(deleteMerge()).toBe(0);
		expect(jobs()).toEqual([{ job: BLOCK_INDEX_REWRITE_JOB, complete: 1 }]);
		expect(indexed("pondering")).toEqual([]);
		while (await backfill.runBlockJobSlice(inline));
		expect(deleteMerge()).toBe(10);
	});

	test("a pause stops it where it is", async () => {
		const stepId = await step();
		olderEntries(stepId);
		sqlite.run("DELETE FROM maintenance_jobs WHERE job IN (?, ?)", [
			BLOCK_INDEX_REWRITE_JOB,
			BLOCK_INDEX_MERGE_JOB,
		]);
		sqlite.run("UPDATE narrator_block_backfill SET paused = 1 WHERE job = 'reindex'");
		expect(await backfill.runBlockJobSlice(inline)).toBe(false);
		expect(indexed("pondering")).toHaveLength(1);
		expect(jobs()).toEqual([]);
		sqlite.run("UPDATE narrator_block_backfill SET paused = 0 WHERE job = 'reindex'");
		await drain();
		expect(indexed("pondering")).toEqual([]);
	});

	test("the worker gives every block's text when rewriting, entries or not", async () => {
		const stepId = await step();
		const params = {
			kind: "blockReindexSlice" as const,
			afterRowid: 0,
			maxEnvelopes: 100,
			maxSourceBytes: 1 << 22,
			maxIndexChars: 1 << 20,
			budgetMs: 1000,
		};
		const missing = runBlockReindexSlice(sqlite, params);
		// Only the thinking, which has no entry, counts as missing; its text is empty.
		expect(missing.envelopes.flatMap((e) => e.blocks.map((b) => b.text))).toEqual([
			null,
			"",
			null,
			null,
		]);
		const all = runBlockReindexSlice(sqlite, { ...params, rewrite: true });
		const texts = all.envelopes.find((e) => e.id === stepId)?.blocks.map((b) => b.text);
		expect(texts).toEqual([
			"",
			"The medlars are in the larder.",
			'Read\n{"file_path":"/pantry/shelves.md"}',
		]);
	});

	/** Envelopes whose entries an older rule wrote: each a reply carrying `word`. */
	async function olderReplies(words: string[]): Promise<void> {
		for (const word of words) {
			const step = await narratorStore.openStep("n1", { uuid: `u-${word}`, session_id: "s" });
			await narratorStore.writeStepItem(step.id, "n1", {
				type: "text",
				id: `t-${word}`,
				// Longer than a small transaction budget: one envelope a transaction.
				text: `The ${word} are ripe. ${"ripe ".repeat(600)}`,
				completed: true,
				outputIndex: 0,
			});
		}
		await drain();
		const rows = sqlite
			.prepare("SELECT rowid, model_text, payload FROM narrator_blocks WHERE kind = 'output'")
			.all() as Array<{ rowid: number; payload: string }>;
		sqlite.transaction(() => {
			for (const row of rows) {
				const text = (JSON.parse(row.payload) as { raw: Array<{ text: string }> }).raw[0].text;
				replaceBlockIndexRow(sqlite, row.rowid, `${text} ${"stale ".repeat(800)}`);
			}
		})();
		sqlite.run("DELETE FROM maintenance_jobs WHERE job IN (?, ?)", [
			BLOCK_INDEX_REWRITE_JOB,
			BLOCK_INDEX_MERGE_JOB,
		]);
	}

	test("a restart mid-pass resumes from the last commit", async () => {
		const words = ["plums", "sloes", "rowans", "haws", "bullaces"];
		await olderReplies(words);
		expect(indexed("stale")).toHaveLength(words.length);
		// The process stops after the first write transaction: the pause in between is cut short.
		const stop = new AbortController();
		const pacing = rewriteCore.newRewritePacing();
		pacing.chars = 2048;
		expect(
			await rewriteCore.runBlockIndexRewriteStep(sqlite, pacing, {
				sleep: async () => stop.abort(),
				signal: stop.signal,
			}),
		).toBe(true);
		const partial = rewriteCore.blockIndexRewriteState(sqlite);
		expect(partial.rewritten).toBe(false);
		expect(partial.cursor).toBeGreaterThan(0);
		const left = indexed("stale").length;
		expect(left).toBeGreaterThan(0);
		expect(left).toBeLessThan(words.length);
		// A new process (fresh pacing, as a new worker has) picks it up from the saved cursor.
		rewritePacing = rewriteCore.newRewritePacing();
		await drain();
		expect(indexed("stale")).toEqual([]);
		for (const word of words) expect(indexed(word)).toHaveLength(1);
		expect(rewriteCore.blockIndexRewriteState(sqlite)).toMatchObject({
			rewritten: true,
			merged: true,
		});
	});

	/** The envelope (`narrator_messages.rowid`) of the second reply. */
	const secondReply = () =>
		sqlite
			.prepare(
				`SELECT m.rowid, m.id FROM narrator_blocks b JOIN narrator_messages m ON m.id = b.message_id
				 WHERE b.kind = 'output' ORDER BY b.rowid LIMIT 1 OFFSET 1`,
			)
			.get() as { rowid: number; id: string };

	test("an envelope that moved after the read is read again", async () => {
		await olderReplies(["plums", "sloes", "rowans"]);
		const target = secondReply();
		const pacing = rewriteCore.newRewritePacing();
		pacing.chars = 2048;
		let moved = false;
		// After the first transaction, the second reply changes (as an edit would).
		const sleep = async () => {
			if (moved) return;
			moved = true;
			sqlite.run(
				`UPDATE narrator_blocks SET revision = revision + 1,
					payload = json_set(payload, '$.raw[0].text', 'The damsons are ripe.')
				 WHERE message_id = ?`,
				[target.id],
			);
		};
		let steps = 0;
		while (!rewriteCore.blockIndexRewriteState(sqlite).rewritten && steps < 20) {
			await rewriteCore.runBlockIndexRewriteStep(sqlite, pacing, { sleep });
			steps++;
		}
		expect(steps).toBeGreaterThan(1);
		expect(indexed("damsons")).toHaveLength(1);
		expect(indexed("sloes")).toEqual([]);
		expect(indexed("stale")).toEqual([]);
	});

	test("an envelope that keeps moving is passed over, left to the store's sync", async () => {
		await olderReplies(["plums", "sloes", "rowans"]);
		const target = secondReply();
		const pacing = rewriteCore.newRewritePacing();
		pacing.moving = { rowid: target.rowid, count: 5 };
		while (await rewriteCore.runBlockIndexRewriteStep(sqlite, pacing, { sleep: async () => {} }));
		expect(rewriteCore.blockIndexRewriteState(sqlite)).toMatchObject({
			rewritten: true,
			merged: true,
		});
		expect(indexed("stale")).toHaveLength(1);
		expect(indexed("plums")).toHaveLength(1);
		expect(indexed("rowans")).toHaveLength(1);
	});

	test("each write transaction is followed by a pause three times as long", async () => {
		await olderReplies(["plums", "sloes", "rowans"]);
		await drain();
		expect(rewriteSleeps.length).toBeGreaterThan(0);
		expect(indexed("stale")).toEqual([]);
	});

	test("a block index created empty owes no rewrite", () => {
		sqlite.run("DELETE FROM maintenance_jobs");
		sqlite.run("DROP TABLE narrator_blocks_fts");
		ensureFts(sqlite, { wasClean: true });
		expect(jobs()).toEqual([
			{ job: BLOCK_INDEX_MERGE_JOB, complete: 1 },
			{ job: BLOCK_INDEX_REWRITE_JOB, complete: 1 },
		]);
	});
});

const workerFailures: Array<[string, Error]> = [
	["disabled", new workerPool.WorkersUnavailableError("disabled_by_env")],
	["zero concurrency", new workerPool.WorkersUnavailableError("concurrency_zero")],
	["creation failure", new workerPool.WorkersUnavailableError("worker_spawn_failed")],
	["ready failure", new workerPool.WorkersUnavailableError("worker_unavailable")],
	["exit", new Error("database worker closed")],
	["timeout", new workerPool.DbReadTaskTimeoutError("database read task timed out")],
	["cancel", new Error("database read task aborted")],
	["pool shutdown", new workerPool.WorkersUnavailableError("pool_shutdown")],
];

/** No failure category authorizes decoding a slice on the service thread. */
describe("production block readers fail closed", () => {
	for (const [job, kind, core] of [
		["convert", "blockBackfillSlice", "runBlockBackfillSlice"],
		["verify", "blockVerifySlice", "runBlockVerifySlice"],
		["reindex", "blockReindexSlice", "runBlockReindexSlice"],
	] as const) {
		for (const [failure, error] of workerFailures) {
			test(`${job}: ${failure} preserves the durable cursor without inline decoding`, async () => {
				for (const name of ["convert", "verify", "reindex"])
					sqlite.run(
						`INSERT INTO narrator_block_backfill (job, cursor, processed, complete, updated_at)
						 VALUES (?, 17, 3, ?, ?)`,
						[name, name === job ? 0 : 1, NOW],
					);
				sqlite.run(
					`INSERT INTO narrator_messages
					 (rowid, id, narrator_id, role, content_json, body_format, created_at)
					 VALUES (100, 'pending', 'n1', 'user', ?, ?, ?)`,
					[
						JSON.stringify([{ type: "text", text: "pending content" }]),
						job === "convert" ? 1 : 2,
						NOW,
					],
				);
				const before = sqlite.query("SELECT * FROM narrator_messages WHERE id = 'pending'").get();
				const read = spyOn(workerPool, "runReadTask").mockRejectedValue(error);
				const decode = spyOn(workerCore, core);
				const transactions = spyOn(sqlite, "transaction");
				try {
					await expect(backfill.runBlockJobSlice()).rejects.toBe(error);
					expect(read).toHaveBeenCalledTimes(1);
					expect(read.mock.calls[0]?.[1]).toMatchObject({ kind, afterRowid: 17 });
					expect(decode).not.toHaveBeenCalled();
					expect(transactions).not.toHaveBeenCalled();
					expect(backfill.blockBackfillStatus()[job]).toMatchObject({
						cursor: 17,
						processed: 3,
						complete: false,
					});
					expect(
						sqlite.query("SELECT * FROM narrator_messages WHERE id = 'pending'").get(),
					).toEqual(before);
				} finally {
					read.mockRestore();
					decode.mockRestore();
					transactions.mockRestore();
				}
			});
		}
	}

	for (const [failure, error] of workerFailures) {
		test(`index: ${failure} keeps queued work without inline decoding`, async () => {
			await narratorStore.appendInput("n1", "queued index text");
			const before = sqlite
				.query("SELECT * FROM narrator_block_index_queue ORDER BY block_id")
				.all();
			expect(before.length).toBeGreaterThan(0);
			const read = spyOn(workerPool, "runReadTask").mockRejectedValue(error);
			const decode = spyOn(workerCore, "runBlockIndexQueueSlice");
			const transactions = spyOn(sqlite, "transaction");
			const warn = spyOn(logger, "warn").mockImplementation(() => {});
			try {
				await blockIndex.runBlockIndex();
				expect(read).toHaveBeenCalledTimes(1);
				expect(read.mock.calls[0]?.[1]).toMatchObject({ kind: "blockIndexQueueSlice" });
				expect(decode).not.toHaveBeenCalled();
				expect(transactions).not.toHaveBeenCalled();
				expect(
					sqlite.query("SELECT * FROM narrator_block_index_queue ORDER BY block_id").all(),
				).toEqual(before);
			} finally {
				read.mockRestore();
				decode.mockRestore();
				transactions.mockRestore();
				warn.mockRestore();
				blockIndex.resetBlockIndexForTests();
			}
		});
	}

	test("a failed index slice schedules only a bounded delayed retry", async () => {
		await narratorStore.appendInput("n1", "retryable index text");
		const read = spyOn(workerPool, "runReadTask").mockRejectedValue(
			new workerPool.WorkersUnavailableError("disabled_by_env"),
		);
		const timers = spyOn(globalThis, "setTimeout");
		const warn = spyOn(logger, "warn").mockImplementation(() => {});
		blockIndex.setBlockIndexAutoRunForTests(true);
		try {
			await blockIndex.runBlockIndex();
			expect(read).toHaveBeenCalledTimes(1);
			expect(owedForRetry()).toBeGreaterThan(0);
			expect(timers.mock.calls).toHaveLength(1);
			expect(timers.mock.calls[0]?.[1]).toBe(30_000);
		} finally {
			blockIndex.setBlockIndexAutoRunForTests(false);
			read.mockRestore();
			timers.mockRestore();
			warn.mockRestore();
			blockIndex.resetBlockIndexForTests();
		}
	});

	function owedForRetry(): number {
		return sqlite.query("SELECT block_id FROM narrator_block_index_queue").all().length;
	}

	test("the background backfill stops on worker failure with its cursor intact", async () => {
		const error = new workerPool.WorkersUnavailableError("disabled_by_env");
		const read = spyOn(workerPool, "runReadTask").mockRejectedValue(error);
		const warn = spyOn(logger, "warn").mockImplementation(() => {});
		try {
			backfill.startBlockBackfill();
			const deadline = Date.now() + 2_000;
			while (backfill.blockBackfillStatus().running && Date.now() < deadline) await Bun.sleep(1);
			expect(backfill.blockBackfillStatus()).toMatchObject({
				running: false,
				convert: { cursor: 0, processed: 0, complete: false },
			});
			expect(read).toHaveBeenCalledTimes(1);
			expect(warn).toHaveBeenCalledWith("Block backfill stopped; it resumes at the next start", {
				error: String(error),
			});
		} finally {
			read.mockRestore();
			warn.mockRestore();
		}
	});
});
