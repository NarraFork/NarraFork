/**
 * The background split of the legacy narrator blob columns: it moves exactly the rows that
 * still hold a legacy value into side rows (an existing side row wins), works in rowid shards,
 * saves its cursor and resumes from it, is idempotent, and a reset walks the table again.
 */
import { afterAll, beforeEach, expect, test } from "bun:test";
import { cleanDb } from "../../../tests/setup";
import { sqlite } from "../../db";
import {
	NARRATOR_CONTEXT_BLOBS_JOB,
	resetNarratorContextBlobsBackfill,
	resetNarratorContextBlobsBackfillState,
	runNarratorContextBlobsShard,
	runNarratorContextBlobsTick,
	SHARD_ROWS,
	stopNarratorContextBlobsBackfill,
} from "../narrator-context-blobs-backfill";

const now = new Date().toISOString();

beforeEach(async () => {
	await stopNarratorContextBlobsBackfill();
	cleanDb(sqlite);
	resetNarratorContextBlobsBackfillState();
});
afterAll(async () => {
	await stopNarratorContextBlobsBackfill();
	cleanDb(sqlite);
});

function narrator(id: string, prompt: string | null, usage: string | null = null): number {
	sqlite
		.query(
			`INSERT INTO narrators (id, created_at, updated_at, system_prompt, context_usage_snapshot_json)
			VALUES (?, ?, ?, ?, ?)`,
		)
		.run(id, now, now, prompt, usage);
	return (sqlite.query("SELECT rowid AS r FROM narrators WHERE id = ?").get(id) as { r: number }).r;
}

function legacy(id: string) {
	return sqlite
		.query(
			`SELECT system_prompt AS prompt, context_usage_snapshot_json AS usage,
				context_char_cache_json AS cache FROM narrators WHERE id = ?`,
		)
		.get(id);
}

function side(id: string) {
	return sqlite
		.query(
			`SELECT system_prompt AS prompt, context_usage_snapshot_json AS usage
			FROM narrator_context_blobs WHERE narrator_id = ?`,
		)
		.get(id);
}

function job(): { cursor: number; complete: number } | null {
	return sqlite
		.query("SELECT cursor, complete FROM maintenance_jobs WHERE job = ?")
		.get(NARRATOR_CONTEXT_BLOBS_JOB) as { cursor: number; complete: number } | null;
}

test("moves legacy values into side rows, nulls them and marks the job complete", async () => {
	narrator("a", "prompt a", '{"requestId":"r"}');
	narrator("b", null);
	narrator("c", "legacy c");
	// c was already split by a write; its side row is authoritative and stays as written.
	sqlite.run(
		"INSERT INTO narrator_context_blobs (narrator_id, system_prompt) VALUES ('c', 'new c')",
	);
	expect(await runNarratorContextBlobsTick()).toEqual({ moved: 2, complete: true });
	expect(side("a")).toEqual({ prompt: "prompt a", usage: '{"requestId":"r"}' });
	expect(legacy("a")).toEqual({ prompt: null, usage: null, cache: null });
	// Nothing to move: no side row is made for it.
	expect(side("b")).toBeNull();
	expect(side("c")).toEqual({ prompt: "new c", usage: null });
	expect(legacy("c")).toEqual({ prompt: null, usage: null, cache: null });
	expect(job()?.complete).toBe(1);
	// Complete is durable: a fresh process state reads it and does nothing.
	resetNarratorContextBlobsBackfillState();
	expect(await runNarratorContextBlobsTick()).toEqual({ moved: 0, complete: true });
});

test("a shard covers exactly its rowid window and a rerun changes nothing", () => {
	const rowid = narrator("a", "prompt a");
	expect(runNarratorContextBlobsShard(rowid).moved).toBe(0);
	expect(legacy("a")).toMatchObject({ prompt: "prompt a" });
	expect(runNarratorContextBlobsShard(rowid - 1)).toEqual({
		cursor: rowid - 1 + SHARD_ROWS,
		moved: 1,
	});
	expect(runNarratorContextBlobsShard(rowid - 1).moved).toBe(0);
	expect(side("a")).toEqual({ prompt: "prompt a", usage: null });
});

test("walks in shards and resumes from the saved cursor", async () => {
	const count = SHARD_ROWS * 2 + 3;
	for (let index = 0; index < count; index++) narrator(`n${index}`, `prompt ${index}`);
	// A cursor already past the first shard: the resumed walk must not revisit it.
	const first = (sqlite.query("SELECT min(rowid) AS r FROM narrators").get() as { r: number }).r;
	const resumeAt = first - 1 + SHARD_ROWS;
	sqlite
		.query("INSERT INTO maintenance_jobs (job, cursor, complete, updated_at) VALUES (?, ?, 0, ?)")
		.run(NARRATOR_CONTEXT_BLOBS_JOB, resumeAt, now);
	const result = await runNarratorContextBlobsTick();
	expect(result).toEqual({ moved: count - SHARD_ROWS, complete: true });
	expect(side("n0")).toBeNull();
	expect(side(`n${SHARD_ROWS}`)).toEqual({ prompt: `prompt ${SHARD_ROWS}`, usage: null });
	expect(side(`n${count - 1}`)).toEqual({ prompt: `prompt ${count - 1}`, usage: null });
	expect(job()?.cursor).toBeGreaterThanOrEqual(first - 1 + count);
});

test("a reset walks the table again for rows written with legacy values later", async () => {
	narrator("a", "prompt a");
	expect(await runNarratorContextBlobsTick()).toEqual({ moved: 1, complete: true });
	// An import from an archive that predates the side table writes legacy values again.
	narrator("imported", "old archive prompt");
	expect(await runNarratorContextBlobsTick()).toEqual({ moved: 0, complete: true });
	resetNarratorContextBlobsBackfill(sqlite);
	expect(job()).toMatchObject({ cursor: 0, complete: 0 });
	expect(await runNarratorContextBlobsTick()).toEqual({ moved: 1, complete: true });
	expect(side("imported")).toEqual({ prompt: "old archive prompt", usage: null });
	await stopNarratorContextBlobsBackfill();
});

test("a side row split before the summary moved takes over its legacy summary", async () => {
	narrator("split", null);
	sqlite.run("UPDATE narrators SET context_summary = 'old summary' WHERE id = 'split'");
	sqlite.run(
		"INSERT INTO narrator_context_blobs (narrator_id, system_prompt) VALUES ('split', 'side prompt')",
	);
	// A side summary already written wins over a stale legacy one.
	narrator("written", null);
	sqlite.run("UPDATE narrators SET context_summary = 'stale' WHERE id = 'written'");
	sqlite.run(
		"INSERT INTO narrator_context_blobs (narrator_id, context_summary) VALUES ('written', 'current')",
	);
	narrator("unsplit", null);
	sqlite.run("UPDATE narrators SET context_summary = 'only summary' WHERE id = 'unsplit'");
	await runNarratorContextBlobsTick();
	const summaries = (table: string, key: string) =>
		sqlite.query(`SELECT ${key} AS id, context_summary AS s FROM ${table} ORDER BY ${key}`).all();
	expect(summaries("narrator_context_blobs", "narrator_id")).toEqual([
		{ id: "split", s: "old summary" },
		{ id: "unsplit", s: "only summary" },
		{ id: "written", s: "current" },
	]);
	expect(summaries("narrators", "id")).toEqual([
		{ id: "split", s: null },
		{ id: "unsplit", s: null },
		{ id: "written", s: null },
	]);
	expect(side("split")).toEqual({ prompt: "side prompt", usage: null });
});
