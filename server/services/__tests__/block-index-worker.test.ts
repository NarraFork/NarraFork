/**
 * The search index moves to its own file and is kept there by the real index worker, on the real
 * (isolated) database: search finds the same before, during and after, and what cannot run on the
 * worker waits. None of it runs on the main thread instead.
 */

import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, rmSync, statSync } from "node:fs";
import { changedBlocks } from "../../../tests/block-index";
import { cleanDb } from "../../../tests/setup";
import { sqlite } from "../../db";
import { getDbPath } from "../../db/connection";
import { ensureFts } from "../../db/fts";
import * as fts from "../../db/fts";
import {
	isBlockIndexInFile,
	readSearchIndexLink,
	retiredBlockIndexes,
	searchIndexStorePath,
	setBlockIndexInFile,
	setSearchIndexChecked,
} from "../../db/search-index-store";
import { resetDbWorkerPoolForTest, shutdownDbWorkerPool } from "../../lib/db-worker/pool";
import { logger } from "../../lib/logger";
import * as core from "../block-index-core";
import type { IndexWorker } from "../narrator-block-index";
import { createSqliteSearchStore } from "../search/sqlite-store";
import { createSqliteSearchQueryExecutor } from "../search/sqlite-worker-runner";

// narrator-service must be imported before narrator-persistence (pre-existing cycle).
await import("../narrator-service");
const { narratorStore } = await import("../narrator-store");
const blockSync = await import("../narrator-block-sync");
const blockIndex = await import("../narrator-block-index");

const NOW = "2026-10-01T00:00:00.000Z";
const path = searchIndexStorePath(getDbPath());
// Block hits only, through the real read workers.
const store = createSqliteSearchStore(createSqliteSearchQueryExecutor(getDbPath), {
	blockOnly: () => true,
	inFile: isBlockIndexInFile,
});
const viewer = { userId: "admin", isAdmin: true };

const say = async (text: string) => (await narratorStore.appendInput("n1", text)).id;
const search = async (text: string) =>
	(await store.searchMessages({ text, strategy: "index", limit: 50, viewer }))
		.map((row) => row.id)
		.sort();

async function until(what: string, done: () => boolean | Promise<boolean>): Promise<void> {
	const deadline = Date.now() + 20_000;
	while (!(await done())) {
		if (Date.now() > deadline) throw new Error(`never happened: ${what}`);
		await Bun.sleep(20);
	}
}

function forgetFile(): void {
	for (const suffix of ["", "-wal", "-shm"]) rmSync(path + suffix, { force: true });
}

beforeEach(async () => {
	blockIndex.setBlockIndexAutoRunForTests(false);
	await blockIndex.resetBlockIndexForTests();
	setSearchIndexChecked(Promise.resolve());
	await resetDbWorkerPoolForTest();
	forgetFile();
	for (const name of retiredBlockIndexes(sqlite)) sqlite.run(`DROP TABLE ${name}`);
	cleanDb(sqlite);
	sqlite.run("DELETE FROM maintenance_jobs WHERE job LIKE 'block_index_file%'");
	setBlockIndexInFile(false);
	ensureFts(sqlite, { wasClean: true });
	sqlite.run("DELETE FROM narrator_blocks_fts");
	sqlite.run("DELETE FROM narrator_block_index_changes");
	sqlite.run("INSERT INTO narrators (id, title, created_at, updated_at) VALUES ('n1', 'N', ?, ?)", [
		NOW,
		NOW,
	]);
});
afterAll(async () => {
	blockIndex.setBlockIndexAutoRunForTests(false);
	blockSync.stopBlockSyncSweep();
	await blockIndex.stopBlockIndexWorker();
	await shutdownDbWorkerPool();
	setBlockIndexInFile(false);
});

test("search moves to the file without missing anything, and stays right from there", async () => {
	const old = await say("gooseberries from before");
	// Entries are the worker's to write: none of this may run here.
	const here = [
		spyOn(core, "openSearchIndex"),
		spyOn(core, "applyBlockIndexChanges"),
		spyOn(core, "fillSearchIndex"),
		spyOn(core, "clearRetiredBlockIndex"),
		spyOn(fts, "replaceBlockIndexRow"),
	];
	try {
		blockIndex.setBlockIndexAutoRunForTests(true, { retireGraceMs: 400 });
		blockIndex.recoverBlockIndex();
		await until("the main index has it", async () => (await search("gooseberries")).length === 1);
		await until("search reads the file", isBlockIndexInFile);
		// The old index is still there for the queries that began on it, and still kept current.
		const during = await say("gooseberries written meanwhile");
		await until("the old index is cleared", () => !fts.hasBlockIndex(sqlite));
		await until("nothing is left of it", () => retiredBlockIndexes(sqlite).length === 0);
		await until("the changes are taken over", () => changedBlocks(sqlite).length === 0);
		expect(await search("gooseberries")).toEqual([old, during].sort());
		expect(readSearchIndexLink(sqlite)?.inFile).toBe(true);

		// Every way search reads the block index, from the attached file.
		expect(
			await store.searchTimeline({
				text: "gooseberries",
				strategy: "index",
				limit: 10,
				narratorId: "n1",
				inheritedScopes: [],
			}),
		).toHaveLength(2);
		expect(
			(
				await store.searchRecallMessages({
					text: "gooseberries",
					strategy: "index",
					limit: 10,
					narratorId: "n1",
					previewChars: 200,
				})
			)
				.map((row) => row.messageId)
				.sort(),
		).toEqual([old, during].sort());

		// A deleted message is gone from the results at once, whatever the worker is at.
		blockIndex.setBlockIndexAutoRunForTests(false);
		sqlite.run("DELETE FROM narrator_message_refs WHERE message_id = ?", [old]);
		sqlite.run("DELETE FROM narrator_messages WHERE id = ?", [old]);
		expect(await search("gooseberries")).toEqual([during]);
		for (const spy of here) expect(spy).not.toHaveBeenCalled();
	} finally {
		for (const spy of here) spy.mockRestore();
	}
}, 40_000);

test("stopping closes the worker's connections before its thread ends", async () => {
	await say("medlars");
	await blockIndex.runBlockIndex();
	sqlite.run("CREATE TABLE IF NOT EXISTS wal_filler AS SELECT randomblob(100000) AS body");
	const wal = `${sqlite.filename}-wal`;
	const bytes = statSync(wal).size;
	await blockIndex.resetBlockIndexForTests();
	// Ending the thread with a connection open would checkpoint under the write lock.
	expect(statSync(wal).size).toBe(bytes);
	sqlite.run("DROP TABLE wal_filler");
}, 40_000);

test("a file lost between two runs is filled again, and search follows to the new one", async () => {
	blockIndex.setBlockIndexAutoRunForTests(true, { retireGraceMs: 0 });
	const id = await say("persimmons");
	await until("the index has moved", () => !fts.hasBlockIndex(sqlite) && isBlockIndexInFile());
	await until("search finds it", async () => (await search("persimmons")).length === 1);

	blockIndex.setBlockIndexAutoRunForTests(false);
	await blockIndex.resetBlockIndexForTests();
	forgetFile();
	expect(ensureFts(sqlite, { wasClean: true })).toEqual({ rebuilt: false });
	const warn = spyOn(logger, "warn").mockImplementation(() => {});
	try {
		blockIndex.setBlockIndexAutoRunForTests(true, { retireGraceMs: 0 });
		blockIndex.recoverBlockIndex();
		// The read workers still had the old file attached.
		await until("it is found again", async () => (await search("persimmons")).length === 1);
		expect(await search("persimmons")).toEqual([id]);
		expect(warn.mock.calls.map((call) => call[0]).join(" ")).toContain("being rebuilt");
	} finally {
		warn.mockRestore();
	}
	expect(existsSync(path)).toBe(true);
}, 40_000);

test("VACUUM's pause closes the worker, and the job goes on after it", async () => {
	await say("quinces");
	await blockIndex.runBlockIndex();
	const resume = await blockIndex.pauseBlockIndex();
	await say("medlars");
	await blockIndex.runBlockIndex();
	expect(changedBlocks(sqlite).length).toBeGreaterThan(0);
	resume();
	await blockIndex.runBlockIndex();
	expect(changedBlocks(sqlite)).toEqual([]);
}, 40_000);

const step = async () => {
	throw new Error("not reached");
};
const failing = (action: string, error: Error): (() => Promise<IndexWorker>) => {
	const answers: Record<string, () => Promise<unknown>> = {
		open: async () => ({ filled: false, rebuilt: null }),
		changes: async () => ({ applied: 0, lastSeq: 0, more: false }),
		fill: step,
		clear: step,
	};
	answers[action] = async () => {
		throw error;
	};
	return async () => ({
		call: (name) => answers[name]() as never,
		close: async () => {},
	});
};

test.each([
	[
		"cannot start",
		async () => {
			throw new Error("worker_spawn_failed");
		},
	],
	["cannot open its files", failing("open", new Error("disk I/O error"))],
	["fails at a change", failing("changes", new Error("database is locked"))],
	["hangs", failing("changes", new Error("Search index step timed out: changes"))],
	["exits", failing("fill", new Error("Search index worker exited"))],
] as Array<[string, () => Promise<IndexWorker>]>)(
	"a worker that %s leaves the work recorded and is tried again later, never run here",
	async (_name, connect) => {
		await say("damsons");
		const recorded = changedBlocks(sqlite);
		expect(recorded.length).toBeGreaterThan(0);
		const warn = spyOn(logger, "warn").mockImplementation(() => {});
		const here = [
			spyOn(core, "applyBlockIndexChanges"),
			spyOn(core, "fillSearchIndex"),
			spyOn(fts, "replaceBlockIndexRow"),
			spyOn(sqlite, "transaction"),
		];
		const timers = spyOn(globalThis, "setTimeout");
		try {
			blockIndex.setBlockIndexAutoRunForTests(true, { connect });
			await blockIndex.runBlockIndex();
			for (const spy of here) expect(spy).not.toHaveBeenCalled();
			expect(timers.mock.calls.map((call) => call[1])).toEqual([30_000]);
			expect(warn).toHaveBeenCalledTimes(1);
			expect(changedBlocks(sqlite)).toEqual(recorded);
			expect(isBlockIndexInFile()).toBe(false);
		} finally {
			blockIndex.setBlockIndexAutoRunForTests(false);
			for (const spy of [...here, timers, warn]) spy.mockRestore();
		}
		// The next attempt, with a worker that works.
		await blockIndex.runBlockIndex();
		expect(changedBlocks(sqlite)).toEqual([]);
		expect(await search("damsons")).toHaveLength(1);
	},
	40_000,
);
