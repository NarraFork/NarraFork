import { afterAll, expect, test } from "bun:test";
import { statSync } from "node:fs";
import { BLOCK_INDEX_MERGE_JOB, BLOCK_INDEX_REWRITE_JOB, ensureFts } from "../../db/fts";
import { blockIndexRewriteState } from "../block-index-rewrite-core";
import { getNarratorWorkerTestDb } from "./narrator-worker-fixture";

const fixture = getNarratorWorkerTestDb();
const { sqlite } = fixture;
ensureFts(sqlite, { wasClean: true });
const rewrite = await import("../block-index-rewrite");

afterAll(async () => {
	await rewrite.stopBlockIndexRewrite();
	await fixture.close();
});

test("the worker runs the pass on its own connection to the end, then stops", async () => {
	// Entries an older rule wrote, with nothing yet saved of the pass.
	sqlite.transaction(() => {
		for (let rowid = 1; rowid <= 200; rowid++)
			sqlite.run("INSERT INTO narrator_blocks_fts(rowid, text) VALUES (?, ?)", [
				rowid,
				`old entry ${rowid} ${"stale ".repeat(50)}`,
			]);
	})();
	sqlite.run("DELETE FROM maintenance_jobs WHERE job IN (?, ?)", [
		BLOCK_INDEX_REWRITE_JOB,
		BLOCK_INDEX_MERGE_JOB,
	]);
	await rewrite.useBlockIndexRewriteWorkerForTests(sqlite.filename);
	let steps = 0;
	while (await rewrite.runBlockIndexRewriteSlice()) {
		steps++;
		expect(steps).toBeLessThan(200);
	}
	expect(steps).toBeGreaterThan(0);
	expect(blockIndexRewriteState(sqlite)).toMatchObject({ rewritten: true, merged: true });
	const deleteMerge = sqlite
		.prepare("SELECT v FROM narrator_blocks_fts_config WHERE k = 'deletemerge'")
		.get() as { v: number };
	expect(deleteMerge.v).toBe(10);
	const wal = `${sqlite.filename}-wal`;
	sqlite.run("CREATE TABLE wal_filler AS SELECT randomblob(100000) AS body");
	const walBytes = statSync(wal).size;
	await rewrite.stopBlockIndexRewrite();
	// The thread closed its connection first, so ending it did not checkpoint under the write lock.
	expect(statSync(wal).size).toBe(walBytes);
	// Stopped for this process: no step runs, and nothing is run on this thread instead.
	expect(await rewrite.runBlockIndexRewriteSlice()).toBe(false);
}, 60_000);
