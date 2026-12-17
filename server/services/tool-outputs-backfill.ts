/**
 * tool-outputs-backfill.ts — moves tool results off the legacy `narrator_tool_calls.output_json`.
 *
 * Tool results now live in `narrator_tool_outputs` (`tool-call-output.ts`): readers take the side
 * row first and fall back to the legacy column, and every writer since contract v8 writes the
 * side row and nulls the legacy column in one transaction. What is left in the legacy column is
 * the history written before that, which is most of the table's bytes. This job copies each such
 * value into a side row and nulls the legacy column, so status, revision and metadata updates
 * on the ledger stop rewriting large results, and the column can be dropped afterwards.
 *
 * ORDER AND TRIGGERS
 * In one transaction per shard: insert the side row first (an existing side row wins, as it does
 * for readers), then null the legacy column. The side row then holds exactly the value readers
 * already saw, so the contract v8 triggers see no visible change: no `model_revision` bump, no
 * narrator revision bump and no block sync is queued. A legacy value that is a cleared-output
 * marker gets `output_cleared` set in the same UPDATE, since readers that have not been flagged
 * by `tool-output-cleared-backfill.ts` yet probe only the legacy column for the marker.
 *
 * WHY A BACKGROUND JOB AND NOT THE MIGRATION
 * Same reasons as `tool-output-cleared-backfill.ts`: the SQLite migrations are generated, and
 * one statement over gigabytes of results would hold the write lock for the whole copy. So:
 * shards bounded by both rows and bytes, each one short transaction, a small time budget per
 * tick, and a durable cursor in `maintenance_jobs` so a restart resumes where it stopped. Calls
 * written after contract v8 never write the legacy column, so the walk stops at the highest
 * rowid it saw when it started. A data import that brings rows from an archive (whose format
 * still carries results on the call row) resets the job ({@link resetToolOutputsBackfill}).
 *
 * SQLite only. PostgreSQL stores large values out of line, so an untouched legacy value costs
 * an update nothing there; its copy happens in the migration that drops the column.
 *
 * Moving does not shrink the database file: the freed pages are reused as the side table grows.
 */

import type { Database } from "bun:sqlite";
import { legacyClearedToolOutputSql } from "@shared/narrator-blocks/retention";
import { activeDatabaseBackend, sqlite } from "../db";
import { hotSafe, hotTimer, hotTimerClear } from "../lib/hot-safe";
import { logger } from "../lib/logger";

export const TOOL_OUTPUTS_JOB = "narrator_tool_outputs";
/** Calls with a legacy result moved per shard at most. */
export const SHARD_ROWS = 256;
/**
 * Ledger rows a shard looks at, with a legacy result or not, so a walk over calls that already
 * moved (after an import reset the cursor) stays bounded too.
 */
export const SCAN_ROWS = 4096;
/** Legacy result bytes moved per shard at most (a single larger result still moves alone). */
export const SHARD_BYTES = 2 * 1024 * 1024;
const TICK_BUDGET_MS = 50;
const INTERVAL_MS = 1000;
const TIMER_KEY = "narrafork.tool-outputs-backfill.timer";

const state = hotSafe("narrafork.tool-outputs-backfill.state", () => ({
	running: false,
	stopped: true,
	done: false,
	/** Highest rowid at job start; calls above it were written to the side table already. */
	highWater: null as number | null,
	/** Bumped by a reset: a tick that started before it stops without saving its cursor. */
	generation: 0,
	drain: [] as Array<() => void>,
}));

interface JobRow {
	cursor: number;
	complete: number;
}

function readJob(database: Database): JobRow | null {
	return (
		database
			.query<JobRow, [string]>("SELECT cursor, complete FROM maintenance_jobs WHERE job = ?")
			.get(TOOL_OUTPUTS_JOB) ?? null
	);
}

function saveJob(database: Database, cursor: number, complete: boolean): void {
	database
		.query(
			`INSERT INTO maintenance_jobs (job, cursor, complete, updated_at) VALUES (?, ?, ?, ?)
			ON CONFLICT(job) DO UPDATE SET cursor = excluded.cursor, complete = excluded.complete,
				updated_at = excluded.updated_at`,
		)
		.run(TOOL_OUTPUTS_JOB, cursor, complete ? 1 : 0, new Date().toISOString());
}

/**
 * Moves the next legacy results after rowid `after`, up to `highWater`: it looks at most
 * `SCAN_ROWS` ledger rows and moves at most `SHARD_ROWS` calls and `SHARD_BYTES` bytes of them
 * (the first always, however large), in one transaction. Returns the new cursor, which is
 * `highWater` once no ledger row is left below it.
 */
export function runToolOutputsShard(
	after: number,
	highWater: number,
	database: Database = sqlite,
): { cursor: number; moved: number; bytes: number } {
	// `octet_length` of a SQLite text value is answered from the record header, so this reads
	// neither the results nor the rows with no legacy result beyond their header.
	const page = database
		.query<{ r: number; b: number | null }, [number, number, number]>(
			`SELECT rowid AS r, octet_length(output_json) AS b FROM narrator_tool_calls
			WHERE rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ?`,
		)
		.all(after, highWater, SCAN_ROWS);
	if (page.length === 0) return { cursor: highWater, moved: 0, bytes: 0 };
	// The shard ends at the last row looked at, or before the first legacy result over a limit.
	let until = page.length < SCAN_ROWS ? highWater : (page.at(-1) as { r: number }).r;
	let bytes = 0;
	let taken = 0;
	for (const row of page) {
		if (row.b === null) continue;
		if (taken === SHARD_ROWS || (taken > 0 && bytes + row.b > SHARD_BYTES)) {
			until = row.r - 1;
			break;
		}
		bytes += row.b;
		taken++;
	}
	if (taken === 0) return { cursor: until, moved: 0, bytes: 0 };
	const moved = database.transaction(() => {
		database
			.query(
				`INSERT INTO narrator_tool_outputs (tool_call_id, output_json)
				SELECT id, output_json FROM narrator_tool_calls
				WHERE rowid > ? AND rowid <= ? AND output_json IS NOT NULL
				ON CONFLICT (tool_call_id) DO NOTHING`,
			)
			.run(after, until);
		return database
			.query(
				`UPDATE narrator_tool_calls
				SET output_cleared = (output_cleared OR ${legacyClearedToolOutputSql()}), output_json = NULL
				WHERE rowid > ? AND rowid <= ? AND output_json IS NOT NULL`,
			)
			.run(after, until).changes;
	})();
	return { cursor: until, moved, bytes };
}

export interface ToolOutputsTickResult {
	moved: number;
	complete: boolean;
}

/** One budgeted pass. Exported for tests; production runs it from the interval. */
export async function runToolOutputsTick(
	database: Database = sqlite,
): Promise<ToolOutputsTickResult> {
	if (state.done) return { moved: 0, complete: true };
	if (state.running) return { moved: 0, complete: false };
	state.running = true;
	const generation = state.generation;
	let moved = 0;
	try {
		const job = readJob(database);
		if (job?.complete) {
			state.done = true;
			return { moved: 0, complete: true };
		}
		if (state.highWater === null) {
			const row = database
				.query<{ max: number | null }, []>("SELECT max(rowid) AS max FROM narrator_tool_calls")
				.get();
			state.highWater = row?.max ?? 0;
		}
		const highWater = state.highWater;
		let cursor = job?.cursor ?? 0;
		const started = performance.now();
		while (!state.stopped && cursor < highWater) {
			const shard = runToolOutputsShard(cursor, highWater, database);
			cursor = shard.cursor;
			moved += shard.moved;
			const complete = cursor >= highWater;
			saveJob(database, cursor, complete);
			if (complete) break;
			if (performance.now() - started >= TICK_BUDGET_MS) break;
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
			// A reset (an import wrote legacy results) while this tick yielded: its cursor and high
			// water are stale, so leave the restarted walk to the next tick.
			if (generation !== state.generation) return { moved, complete: false };
		}
		if (cursor >= highWater) {
			if (!job || cursor !== job.cursor || !job.complete) saveJob(database, cursor, true);
			state.done = true;
			logger.info("Tool result move to narrator_tool_outputs complete");
		}
		return { moved, complete: state.done };
	} finally {
		state.running = false;
		for (const resolve of state.drain.splice(0)) resolve();
	}
}

function schedule(): void {
	const timer = hotTimer(TIMER_KEY, () =>
		setInterval(() => {
			if (state.done) {
				hotTimerClear(TIMER_KEY);
				return;
			}
			runToolOutputsTick().catch((error) => {
				logger.warn("Tool result move shard failed", { error: String(error) });
			});
		}, INTERVAL_MS),
	);
	timer.unref();
}

export function startToolOutputsBackfill(): void {
	if (activeDatabaseBackend !== "sqlite") return;
	state.stopped = false;
	if (state.done) return;
	schedule();
}

export async function stopToolOutputsBackfill(): Promise<void> {
	state.stopped = true;
	hotTimerClear(TIMER_KEY);
	if (state.running) await new Promise<void>((resolve) => state.drain.push(resolve));
}

/**
 * Walk the table again from the start: calls were just written with legacy results (a data
 * import of an archive). Runs in the caller's transaction if one is open; the walk itself
 * resumes on the next tick, or at the next start.
 */
export function resetToolOutputsBackfill(database: Database = sqlite): void {
	if (activeDatabaseBackend !== "sqlite") return;
	saveJob(database, 0, false);
	state.generation += 1;
	state.done = false;
	state.highWater = null;
	if (!state.stopped) schedule();
}

/** Test hook: forget in-process progress so a fresh database is walked from its saved cursor. */
export function resetToolOutputsBackfillState(): void {
	state.done = false;
	state.highWater = null;
	state.stopped = false;
}
