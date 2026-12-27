/**
 * The block backfill (docs/BLOCK_STORAGE-DESIGN.md §10.3): legacy envelopes gain block
 * rows that assemble back to their stored content, without touching anything the model
 * reads or any revision that would invalidate its caches.
 */

import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { assembleContent } from "@shared/narrator-blocks/storage";
import { drainBlockIndex } from "../../../tests/block-index";
import { cleanDb } from "../../../tests/setup";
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
const { runBlockBackfillSlice, runBlockVerifySlice } = workerCore;

const NOW = "2026-10-01T00:00:00.000Z";

const { ensureFts } = await import("../../db/fts");
ensureFts(sqlite, { wasClean: true });

/** Explicit unit-test reader on the fixture connection; production only uses workers. */
const inline = {
	backfill: async (params: Parameters<typeof runBlockBackfillSlice>[1]) =>
		runBlockBackfillSlice(sqlite, params),
	verify: async (params: Parameters<typeof runBlockVerifySlice>[1]) =>
		runBlockVerifySlice(sqlite, params),
};

/** Run the jobs to the end, then write the search text the store and the jobs queued. */
async function drain(): Promise<number> {
	await drainBlockIndex(sqlite);
	let slices = 0;
	while (await backfill.runBlockJobSlice(inline)) slices++;
	await drainBlockIndex(sqlite);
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

beforeEach(async () => {
	// Backfill assertions intentionally compare the legacy compatibility projection.
	settings.narratorBlocks.compactJson = false;
	cleanDb(sqlite);
	sqlite.run("INSERT INTO narrators (id, title, created_at, updated_at) VALUES ('n1', 'N', ?, ?)", [
		NOW,
		NOW,
	]);
	sqlite.run("DELETE FROM narrator_block_backfill");
	sqlite.run("DELETE FROM narrator_block_diagnostics");
	await blockIndex.resetBlockIndexForTests(true);
	backfill.resetBlockJobPacingForTests();
});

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
		await drainBlockIndex(sqlite);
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
		expect(revisions()).toEqual(before);
		expect(historyRevision()).toBe(history);
	});

	test("waits until the index file has every block, and is then done", async () => {
		await conversation();
		await blockIndex.resetBlockIndexForTests();
		await drain();
		expect(backfill.blockBackfillStatus().verify?.complete).toBe(true);
		expect(backfill.blockBackfillStatus().reindex?.complete ?? false).toBe(false);
		await blockIndex.resetBlockIndexForTests(true);
		expect(await backfill.runBlockJobSlice(inline)).toBe(true);
		expect(backfill.blockBackfillStatus().reindex?.complete).toBe(true);
		expect(await backfill.runBlockJobSlice(inline)).toBe(false);
	});

	test("stays where it is while paused", async () => {
		await conversation();
		await drain();
		sqlite.run("UPDATE narrator_block_backfill SET complete = 0, paused = 1 WHERE job = 'reindex'");
		expect(await backfill.runBlockJobSlice(inline)).toBe(false);
		sqlite.run("UPDATE narrator_block_backfill SET paused = 0 WHERE job = 'reindex'");
		expect(await backfill.runBlockJobSlice(inline)).toBe(true);
		expect(backfill.blockBackfillStatus().reindex?.complete).toBe(true);
	});

	test("the index holds no thinking, and a Read is found by its input only", async () => {
		const step = await narratorStore.openStep("n1", { uuid: "u", session_id: "s" });
		await narratorStore.writeStepItem(step.id, "n1", {
			type: "reasoning",
			id: "r1",
			text: "pondering the medlars",
			completed: true,
			outputIndex: 0,
		});
		const toolCallId = await narratorStore.writeStepItem(step.id, "n1", {
			type: "tool_use",
			id: "c1",
			name: "Read",
			input: { file_path: "/pantry/shelves.md" },
			outputIndex: 1,
		});
		await narratorStore.settleTool(
			"c1",
			{ output: "jars of loganberry preserve", status: "success" },
			step.id,
			toolCallId,
		);
		await drain();
		expect(indexed("pondering")).toEqual([]);
		expect(indexed("loganberry")).toEqual([]);
		expect(indexed("shelves")).toHaveLength(1);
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
	] as const) {
		for (const [failure, error] of workerFailures) {
			test(`${job}: ${failure} preserves the durable cursor without inline decoding`, async () => {
				for (const name of ["convert", "verify"])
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
