/**
 * The background move of legacy tool results into `narrator_tool_outputs`: it moves exactly the
 * calls that still hold a legacy result (an existing side row wins), leaves what readers see and
 * every revision untouched and queues no block sync, flags moved cleared-output markers, bounds a
 * shard by rows looked at, rows moved and bytes, resumes from its saved cursor, and a reset walks the table again.
 */
import { afterAll, beforeEach, expect, test } from "bun:test";
import { cleanDb } from "../../../tests/setup";
import { sqlite } from "../../db";
import { toolOutputSql } from "../../lib/tool-output-sql";
import {
	resetToolOutputsBackfill,
	resetToolOutputsBackfillState,
	runToolOutputsShard,
	runToolOutputsTick,
	SCAN_ROWS,
	SHARD_BYTES,
	SHARD_ROWS,
	stopToolOutputsBackfill,
	TOOL_OUTPUTS_JOB,
} from "../tool-outputs-backfill";

const now = "2026-12-17T00:00:00.000Z";
const CLEARED = '{"_text":"[Tool details cleared]","_payloadClearedAt":"2026-12-01T00:00:00.000Z"}';

beforeEach(async () => {
	await stopToolOutputsBackfill();
	cleanDb(sqlite);
	resetToolOutputsBackfillState();
	sqlite.run(
		`INSERT INTO narrators (id, traits, created_at, updated_at) VALUES ('n', '["standalone"]', ?, ?)`,
		[now, now],
	);
	sqlite.run(
		`INSERT INTO narrator_messages (id, narrator_id, role, content_json, body_format, created_at)
		VALUES ('m', 'n', 'assistant', '[]', 2, ?)`,
		[now],
	);
});
afterAll(async () => {
	await stopToolOutputsBackfill();
	cleanDb(sqlite);
});

/** A settled call whose result sits in the legacy column, as written before contract v8. */
function call(id: string, output: string | null): number {
	sqlite.run(
		`INSERT INTO narrator_tool_calls
			(id, narrator_id, message_id, tool_use_id, tool_name, input_json, output_json, status, created_at)
		VALUES (?, 'n', 'm', ?, 'Read', '{}', ?, 'success', ?)`,
		[id, `use-${id}`, output, now],
	);
	return (
		sqlite.query("SELECT rowid AS r FROM narrator_tool_calls WHERE id = ?").get(id) as {
			r: number;
		}
	).r;
}

function stored(id: string) {
	return sqlite
		.query(
			`SELECT t.output_json AS legacy,
				(SELECT o.output_json FROM narrator_tool_outputs o WHERE o.tool_call_id = t.id) AS side,
				${toolOutputSql("t")} AS effective, t.output_cleared AS cleared,
				t.model_revision AS revision
			FROM narrator_tool_calls t WHERE t.id = ?`,
		)
		.get(id) as {
		legacy: string | null;
		side: string | null;
		effective: string | null;
		cleared: number;
		revision: number;
	};
}

function job(): { cursor: number; complete: number } | null {
	return sqlite
		.query("SELECT cursor, complete FROM maintenance_jobs WHERE job = ?")
		.get(TOOL_OUTPUTS_JOB) as { cursor: number; complete: number } | null;
}

const narratorRevision = () =>
	(
		sqlite
			.query("SELECT model_history_revision AS r FROM narrator_runtime WHERE narrator_id = 'n'")
			.get() as { r: number | null } | null
	)?.r ?? 0;
const queued = () =>
	(sqlite.query("SELECT count(*) AS c FROM narrator_block_sync_queue").get() as { c: number }).c;

test("moves legacy results into side rows without changing what readers or revisions see", async () => {
	call("a", '{"text":"result a"}');
	call("b", null);
	call("c", '"stale legacy"');
	// c was written by a v8 writer after the legacy value: its side row is what readers see.
	sqlite.run(
		`INSERT INTO narrator_tool_outputs (tool_call_id, output_json) VALUES ('c', '"side c"')`,
	);
	call("cleared", CLEARED);
	sqlite.run("DELETE FROM narrator_block_sync_queue");
	// The contract v8 triggers are installed, so a visible change would bump and queue.
	expect(
		sqlite
			.query("SELECT name FROM sqlite_master WHERE name = 'model_history_v8_tool_output_insert'")
			.get(),
	).not.toBeNull();
	const before = {
		a: stored("a"),
		c: stored("c"),
		cleared: stored("cleared"),
		narrator: narratorRevision(),
	};

	expect(await runToolOutputsTick()).toEqual({ moved: 3, complete: true });

	expect(stored("a")).toEqual({ ...before.a, legacy: null, side: '{"text":"result a"}' });
	expect(stored("a").effective).toBe('{"text":"result a"}');
	// No result: no side row is made.
	expect(stored("b")).toMatchObject({ legacy: null, side: null, effective: null });
	expect(stored("c")).toEqual({ ...before.c, legacy: null, side: '"side c"' });
	// A moved cleared marker is flagged, since readers probe only the legacy column for it.
	expect(before.cleared.cleared).toBe(0);
	expect(stored("cleared")).toEqual({
		...before.cleared,
		legacy: null,
		side: CLEARED,
		cleared: 1,
	});
	// Readers saw the same value before and after: nothing to bump, nothing to sync.
	expect(narratorRevision()).toBe(before.narrator);
	expect(queued()).toBe(0);
	expect(job()?.complete).toBe(1);
	// Complete is durable: a fresh process state reads it and does nothing.
	resetToolOutputsBackfillState();
	expect(await runToolOutputsTick()).toEqual({ moved: 0, complete: true });
});

test("a shard stops at the high water and a rerun changes nothing", () => {
	const first = call("a", '"a"');
	const second = call("b", '"b"');
	// The high water excludes b: it stays where it is.
	expect(runToolOutputsShard(first - 1, first)).toEqual({ cursor: first, moved: 1, bytes: 3 });
	expect(stored("b")).toMatchObject({ legacy: '"b"', side: null });
	// Nothing left below the high water: the cursor jumps to it.
	expect(runToolOutputsShard(first, second)).toEqual({ cursor: second, moved: 1, bytes: 3 });
	expect(runToolOutputsShard(first - 1, second)).toEqual({ cursor: second, moved: 0, bytes: 0 });
	expect(stored("a")).toMatchObject({ legacy: null, side: '"a"' });
	expect(stored("b")).toMatchObject({ legacy: null, side: '"b"' });
});

test("a shard is bounded by rows and by bytes, and one large result moves alone", () => {
	const big = `"${"x".repeat(SHARD_BYTES)}"`;
	const first = call("big", big);
	call("after", '"small"');
	const high = call("last", '"last"');
	// The large result exceeds the byte budget on its own: it moves alone.
	expect(runToolOutputsShard(first - 1, high)).toEqual({
		cursor: first,
		moved: 1,
		bytes: big.length,
	});
	expect(stored("big")).toMatchObject({ legacy: null, side: big });
	expect(stored("after")).toMatchObject({ legacy: '"small"', side: null });
	expect(runToolOutputsShard(first, high)).toEqual({ cursor: high, moved: 2, bytes: 13 });

	cleanDb(sqlite);
	sqlite.run(
		`INSERT INTO narrators (id, traits, created_at, updated_at) VALUES ('n', '["standalone"]', ?, ?)`,
		[now, now],
	);
	sqlite.run(
		`INSERT INTO narrator_messages (id, narrator_id, role, content_json, body_format, created_at)
		VALUES ('m', 'n', 'assistant', '[]', 2, ?)`,
		[now],
	);
	const rowids: number[] = [];
	for (let index = 0; index <= SHARD_ROWS; index++) rowids.push(call(`r${index}`, '"r"'));
	const start = (rowids[0] as number) - 1;
	const top = rowids.at(-1) as number;
	expect(runToolOutputsShard(start, top)).toEqual({
		cursor: rowids[SHARD_ROWS - 1],
		moved: SHARD_ROWS,
		bytes: SHARD_ROWS * 3,
	});
	expect(stored(`r${SHARD_ROWS}`)).toMatchObject({ legacy: '"r"', side: null });
});

test("a shard looks at no more than SCAN_ROWS ledger rows when nothing is left to move", () => {
	const rowids: number[] = [];
	for (let index = 0; index <= SCAN_ROWS; index++) rowids.push(call(`m${index}`, null));
	const start = (rowids[0] as number) - 1;
	const top = rowids.at(-1) as number;
	// Calls that already moved (as after an import reset the cursor) are walked a page at a time.
	expect(runToolOutputsShard(start, top)).toEqual({
		cursor: rowids[SCAN_ROWS - 1],
		moved: 0,
		bytes: 0,
	});
	expect(runToolOutputsShard(rowids[SCAN_ROWS - 1] as number, top)).toEqual({
		cursor: top,
		moved: 0,
		bytes: 0,
	});
});

test("walks in shards and resumes from the saved cursor", async () => {
	const count = SHARD_ROWS * 2 + 3;
	const rowids: number[] = [];
	for (let index = 0; index < count; index++) rowids.push(call(`c${index}`, `"${index}"`));
	// A cursor already past the first calls: the resumed walk must not revisit them.
	const resumeAt = rowids[9] as number;
	sqlite
		.query("INSERT INTO maintenance_jobs (job, cursor, complete, updated_at) VALUES (?, ?, 0, ?)")
		.run(TOOL_OUTPUTS_JOB, resumeAt, now);
	let moved = 0;
	for (let tick = 0; tick < 20; tick++) {
		const result = await runToolOutputsTick();
		moved += result.moved;
		if (result.complete) break;
	}
	expect(moved).toBe(count - 10);
	expect(stored("c9")).toMatchObject({ legacy: '"9"', side: null });
	expect(stored("c10")).toMatchObject({ legacy: null, side: '"10"' });
	expect(stored(`c${count - 1}`)).toMatchObject({ legacy: null, side: `"${count - 1}"` });
	expect(job()).toEqual({ cursor: rowids.at(-1) as number, complete: 1 });
});

test("a reset walks the table again for calls written with legacy results later", async () => {
	call("a", '"a"');
	expect(await runToolOutputsTick()).toEqual({ moved: 1, complete: true });
	// An import from an archive writes results on the call row again.
	call("imported", '"from an archive"');
	expect(await runToolOutputsTick()).toEqual({ moved: 0, complete: true });
	resetToolOutputsBackfill();
	await stopToolOutputsBackfill();
	resetToolOutputsBackfillState();
	expect(job()?.complete).toBe(0);
	expect(await runToolOutputsTick()).toEqual({ moved: 1, complete: true });
	expect(stored("imported")).toMatchObject({ legacy: null, side: '"from an archive"' });
});
