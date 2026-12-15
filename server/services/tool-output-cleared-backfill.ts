/**
 * tool-output-cleared-backfill.ts — flags tool calls cleared before `output_cleared` existed.
 *
 * Retention replaces a cleared tool output with a small marker JSON. Readers used to detect
 * it with `substr(output_json, 1, 512) LIKE …`; they now read
 * `narrator_tool_calls.output_cleared`.
 * Rows cleared before the column existed still carry only the marker, so this job walks the
 * table once by rowid and sets the flag where the legacy probe matches.
 *
 * WHY A BACKGROUND JOB AND NOT THE MIGRATION
 * The SQLite migrations are generated (`bun run db:generate`) and never hand-edited, and the
 * generator has no custom-SQL step. A single UPDATE over the whole table would also hold the
 * write lock for as long as the scan takes. So: shards of `SHARD_ROWS` rowids, each its own
 * short statement, a small time budget per tick, and a durable cursor in `maintenance_jobs`
 * so a restart resumes where it stopped. Rows written after the job starts are written with
 * the right flag, so the walk stops at the highest rowid it saw when it started.
 *
 * Until the job completes, a row cleared before the upgrade reads as not cleared: its output
 * is the marker text itself ("[Tool details cleared]"), so nothing private reappears. SQLite
 * only: PostgreSQL never clears outputs, and imports derive the flag (`data-portability.ts`);
 * older PostgreSQL rows get `TOOL_OUTPUT_CLEARED_BACKFILL_SQL` as a custom migration.
 */

import { legacyClearedToolOutputSql } from "@shared/narrator-blocks/retention";
import { activeDatabaseBackend, sqlite } from "../db";
import { hotSafe, hotTimer, hotTimerClear } from "../lib/hot-safe";
import { logger } from "../lib/logger";

export const TOOL_OUTPUT_CLEARED_JOB = "tool_output_cleared";
/** Rowids examined per UPDATE. The legacy probe reads only the record header for big rows. */
export const SHARD_ROWS = 2000;
const TICK_BUDGET_MS = 50;
const INTERVAL_MS = 1000;
const TIMER_KEY = "narrafork.tool-output-cleared-backfill.timer";

const state = hotSafe("narrafork.tool-output-cleared-backfill.state", () => ({
	running: false,
	stopped: true,
	done: false,
	/** Highest rowid at job start; rows above it were written with the flag already set. */
	highWater: null as number | null,
	drain: [] as Array<() => void>,
}));

interface JobRow {
	cursor: number;
	complete: number;
}

function readJob(): JobRow | null {
	return (
		sqlite
			.query<JobRow, [string]>("SELECT cursor, complete FROM maintenance_jobs WHERE job = ?")
			.get(TOOL_OUTPUT_CLEARED_JOB) ?? null
	);
}

function saveJob(cursor: number, complete: boolean): void {
	sqlite
		.query(
			`INSERT INTO maintenance_jobs (job, cursor, complete, updated_at) VALUES (?, ?, ?, ?)
			ON CONFLICT(job) DO UPDATE SET cursor = excluded.cursor, complete = excluded.complete,
				updated_at = excluded.updated_at`,
		)
		.run(TOOL_OUTPUT_CLEARED_JOB, cursor, complete ? 1 : 0, new Date().toISOString());
}

/** Flags one rowid window `(after, after + SHARD_ROWS]`. Returns the new cursor. */
export function runToolOutputClearedShard(after: number): { cursor: number; flagged: number } {
	const until = after + SHARD_ROWS;
	const result = sqlite
		.query(
			`UPDATE narrator_tool_calls SET output_cleared = 1
			WHERE rowid > ? AND rowid <= ? AND output_cleared = 0 AND output_json IS NOT NULL
				AND ${legacyClearedToolOutputSql()}`,
		)
		.run(after, until);
	return { cursor: until, flagged: result.changes };
}

export interface ToolOutputClearedTickResult {
	flagged: number;
	complete: boolean;
}

/** One budgeted pass. Exported for tests; production runs it from the interval. */
export async function runToolOutputClearedTick(): Promise<ToolOutputClearedTickResult> {
	if (state.done) return { flagged: 0, complete: true };
	if (state.running) return { flagged: 0, complete: false };
	state.running = true;
	let flagged = 0;
	try {
		const job = readJob();
		if (job?.complete) {
			state.done = true;
			return { flagged: 0, complete: true };
		}
		if (state.highWater === null) {
			const row = sqlite
				.query<{ max: number | null }, []>("SELECT max(rowid) AS max FROM narrator_tool_calls")
				.get();
			state.highWater = row?.max ?? 0;
		}
		let cursor = job?.cursor ?? 0;
		const started = performance.now();
		while (!state.stopped && cursor < state.highWater) {
			const shard = runToolOutputClearedShard(cursor);
			cursor = shard.cursor;
			flagged += shard.flagged;
			const complete = cursor >= state.highWater;
			saveJob(cursor, complete);
			if (complete) break;
			if (performance.now() - started >= TICK_BUDGET_MS) break;
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
		}
		if (cursor >= state.highWater) {
			if (!job || cursor !== job.cursor || !job.complete) saveJob(cursor, true);
			state.done = true;
			logger.info("Tool output cleared-flag backfill complete");
		}
		return { flagged, complete: state.done };
	} finally {
		state.running = false;
		for (const resolve of state.drain.splice(0)) resolve();
	}
}

export function startToolOutputClearedBackfill(): void {
	if (activeDatabaseBackend !== "sqlite") return;
	state.stopped = false;
	if (state.done) return;
	const timer = hotTimer(TIMER_KEY, () =>
		setInterval(() => {
			if (state.done) {
				hotTimerClear(TIMER_KEY);
				return;
			}
			runToolOutputClearedTick().catch((error) => {
				logger.warn("Tool output cleared-flag backfill shard failed", { error: String(error) });
			});
		}, INTERVAL_MS),
	);
	timer.unref();
}

export async function stopToolOutputClearedBackfill(): Promise<void> {
	state.stopped = true;
	hotTimerClear(TIMER_KEY);
	if (state.running) await new Promise<void>((resolve) => state.drain.push(resolve));
}

/** Test hook: forget in-process progress so a fresh database is walked from its saved cursor. */
export function resetToolOutputClearedBackfillState(): void {
	state.done = false;
	state.highWater = null;
	state.stopped = false;
}
