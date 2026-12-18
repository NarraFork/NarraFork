/**
 * narrator-context-blobs-backfill.ts — moves the legacy blob columns off `narrators`.
 *
 * `system_prompt`, `context_usage_snapshot_json`, `context_char_cache_json` and `context_summary`
 * now live in `narrator_context_blobs` (`narrator-context-blobs.ts`). Readers already prefer a side row and
 * fall back to the legacy columns, and every write splits the narrator it touches, so this job
 * is only about the rows nobody writes: it copies their values into a side row and nulls the
 * legacy columns, so the frequent counter/status UPDATEs on `narrators` stop rewriting them.
 *
 * WHY A BACKGROUND JOB AND NOT THE MIGRATION
 * Same reasons as `tool-output-cleared-backfill.ts`: the SQLite migrations are generated and
 * have no custom-SQL step, and one statement over the whole table would hold the write lock for
 * as long as it takes to copy every prompt. So: windows of `SHARD_ROWS` narrator rowids, each
 * one short transaction, a small time budget per tick, and a durable cursor in
 * `maintenance_jobs` so a restart resumes where it stopped. Narrators created after the split
 * never write the legacy columns, so the walk stops at the highest rowid it saw when it started.
 * A data import that brings rows from an older archive resets the job
 * ({@link resetNarratorContextBlobsBackfill}).
 *
 * `context_summary` moved later, onto side rows that already existed: a narrator split before
 * that still has its summary in the legacy column, so a shard also copies it onto the existing
 * side row (only where the side row has none, which is when readers still see the legacy one).
 * The job key changed with it, so a database whose first split finished walks the table again.
 *
 * PostgreSQL does the same copy inside its migrations (`drizzle-postgres/0093_*`, `0094_*`).
 */

import type { Database } from "bun:sqlite";
import { activeDatabaseBackend, sqlite } from "../db";
import { hotSafe, hotTimer, hotTimerClear } from "../lib/hot-safe";
import { logger } from "../lib/logger";

/** v2: the walk that also moves `context_summary`; the first walk's row was `narrator_context_blobs`. */
export const NARRATOR_CONTEXT_BLOBS_JOB = "narrator_context_blobs_v2";
/** Narrator rowids per shard: each may carry a prompt and a ~16 KB usage snapshot. */
export const SHARD_ROWS = 32;
const TICK_BUDGET_MS = 50;
const INTERVAL_MS = 1000;
const TIMER_KEY = "narrafork.narrator-context-blobs-backfill.timer";

const LEGACY_SET = `(system_prompt IS NOT NULL OR context_usage_snapshot_json IS NOT NULL
	OR context_char_cache_json IS NOT NULL OR context_summary IS NOT NULL)`;

const state = hotSafe("narrafork.narrator-context-blobs-backfill.state", () => ({
	running: false,
	stopped: true,
	done: false,
	/** Highest rowid at job start; rows above it were written split already. */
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
			.get(NARRATOR_CONTEXT_BLOBS_JOB) ?? null
	);
}

function saveJob(database: Database, cursor: number, complete: boolean): void {
	database
		.query(
			`INSERT INTO maintenance_jobs (job, cursor, complete, updated_at) VALUES (?, ?, ?, ?)
			ON CONFLICT(job) DO UPDATE SET cursor = excluded.cursor, complete = excluded.complete,
				updated_at = excluded.updated_at`,
		)
		.run(NARRATOR_CONTEXT_BLOBS_JOB, cursor, complete ? 1 : 0, new Date().toISOString());
}

/**
 * Splits the narrators in rowid window `(after, after + SHARD_ROWS]` that still hold a legacy
 * value, in one transaction: their side row is created from the legacy values (an existing side
 * row wins, as it does for readers) and the legacy columns are nulled. Returns the new cursor.
 */
export function runNarratorContextBlobsShard(
	after: number,
	database: Database = sqlite,
): { cursor: number; moved: number } {
	const until = after + SHARD_ROWS;
	const moved = database.transaction(() => {
		database
			.query(
				`INSERT INTO narrator_context_blobs
					(narrator_id, system_prompt, context_usage_snapshot_json, context_char_cache_json,
						context_summary)
				SELECT id, system_prompt, context_usage_snapshot_json, context_char_cache_json,
					context_summary
				FROM narrators WHERE rowid > ? AND rowid <= ? AND ${LEGACY_SET}
				ON CONFLICT (narrator_id) DO NOTHING`,
			)
			.run(after, until);
		// Split before the summary moved: its side row has no summary, so readers still see the
		// legacy one. Copy it over; a side row that has one already wins, as it does for readers.
		database
			.query(
				`UPDATE narrator_context_blobs SET context_summary = (
					SELECT n.context_summary FROM narrators n WHERE n.id = narrator_context_blobs.narrator_id)
				WHERE context_summary IS NULL AND narrator_id IN (
					SELECT id FROM narrators WHERE rowid > ? AND rowid <= ? AND context_summary IS NOT NULL)`,
			)
			.run(after, until);
		return database
			.query(
				`UPDATE narrators SET system_prompt = NULL, context_usage_snapshot_json = NULL,
					context_char_cache_json = NULL, context_summary = NULL
				WHERE rowid > ? AND rowid <= ? AND ${LEGACY_SET}`,
			)
			.run(after, until).changes;
	})();
	return { cursor: until, moved };
}

export interface NarratorContextBlobsTickResult {
	moved: number;
	complete: boolean;
}

/** One budgeted pass. Exported for tests; production runs it from the interval. */
export async function runNarratorContextBlobsTick(
	database: Database = sqlite,
): Promise<NarratorContextBlobsTickResult> {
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
				.query<{ max: number | null }, []>("SELECT max(rowid) AS max FROM narrators")
				.get();
			state.highWater = row?.max ?? 0;
		}
		const highWater = state.highWater;
		let cursor = job?.cursor ?? 0;
		const started = performance.now();
		while (!state.stopped && cursor < highWater) {
			const shard = runNarratorContextBlobsShard(cursor, database);
			cursor = shard.cursor;
			moved += shard.moved;
			const complete = cursor >= highWater;
			saveJob(database, cursor, complete);
			if (complete) break;
			if (performance.now() - started >= TICK_BUDGET_MS) break;
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
			// A reset (an import wrote legacy rows) while this tick yielded: its cursor and high
			// water are stale, so leave the restarted walk to the next tick.
			if (generation !== state.generation) return { moved, complete: false };
		}
		if (cursor >= highWater) {
			if (!job || cursor !== job.cursor || !job.complete) saveJob(database, cursor, true);
			state.done = true;
			logger.info("Narrator context blob split complete");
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
			runNarratorContextBlobsTick().catch((error) => {
				logger.warn("Narrator context blob split shard failed", { error: String(error) });
			});
		}, INTERVAL_MS),
	);
	timer.unref();
}

export function startNarratorContextBlobsBackfill(): void {
	if (activeDatabaseBackend !== "sqlite") return;
	state.stopped = false;
	if (state.done) return;
	schedule();
}

export async function stopNarratorContextBlobsBackfill(): Promise<void> {
	state.stopped = true;
	hotTimerClear(TIMER_KEY);
	if (state.running) await new Promise<void>((resolve) => state.drain.push(resolve));
}

/**
 * Walk the table again from the start: rows were just written with legacy values (a data import
 * of an archive from before the side table). Runs in the caller's transaction if one is open;
 * the walk itself resumes on the next tick, or at the next start.
 */
export function resetNarratorContextBlobsBackfill(database: Database = sqlite): void {
	if (activeDatabaseBackend !== "sqlite") return;
	saveJob(database, 0, false);
	state.generation += 1;
	state.done = false;
	state.highWater = null;
	if (!state.stopped) schedule();
}

/** Test hook: forget in-process progress so a fresh database is walked from its saved cursor. */
export function resetNarratorContextBlobsBackfillState(): void {
	state.done = false;
	state.highWater = null;
	state.stopped = false;
}
