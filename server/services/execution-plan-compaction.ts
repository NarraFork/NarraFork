/**
 * execution-plan-compaction.ts — rewrites old `narrator_tool_calls.execution_targets_json`
 * values in the compact form.
 *
 * New writes store a target the row's flat columns describe exactly as the marker "row"
 * (`server/lib/tool-execution-plan-storage.ts`); rows written before that hold the full target,
 * which is most of the column's bytes. This job walks the ledger once and stores each such value
 * in the compact form. Readers expand both forms the same way, so a row reads the same before and
 * after; the column is not watched by any trigger, so the rewrite bumps no model history and
 * queues no block sync.
 *
 * The walk: windows of `SHARD_ROWS` ledger rowids, each one short IMMEDIATE transaction, a small
 * time budget per tick, and a durable cursor in `maintenance_jobs` so a restart resumes where it
 * stopped. Each row is rewritten only if its stored text is still the text the shard read, so a
 * concurrent write always wins. Rows written after the walk started are compact already, so the
 * walk stops at the highest rowid it saw when it started. A data import that brings rows from an
 * older archive resets the job ({@link resetExecutionPlanCompaction}).
 *
 * SQLite only. PostgreSQL rows written before this change keep their full values; new ones are
 * compact on both backends.
 */

import type { Database } from "bun:sqlite";
import { activeDatabaseBackend, sqlite } from "../db";
import { hotSafe, hotTimer, hotTimerClear } from "../lib/hot-safe";
import { logger } from "../lib/logger";
import {
	compactStoredExecutionTargets,
	type FlatExecutionTargetColumns,
} from "../lib/tool-execution-plan-storage";

export const EXECUTION_PLAN_COMPACTION_JOB = "execution_plan_compaction";
/** Ledger rowids per shard: each stored plan is a few hundred bytes. */
export const SHARD_ROWS = 512;
const TICK_BUDGET_MS = 50;
const INTERVAL_MS = 1000;
const TIMER_KEY = "narrafork.execution-plan-compaction.timer";

const state = hotSafe("narrafork.execution-plan-compaction.state", () => ({
	running: false,
	stopped: true,
	done: false,
	/** Highest rowid at job start; rows above it were written compact already. */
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
			.get(EXECUTION_PLAN_COMPACTION_JOB) ?? null
	);
}

function saveJob(database: Database, cursor: number, complete: boolean): void {
	database
		.query(
			`INSERT INTO maintenance_jobs (job, cursor, complete, updated_at) VALUES (?, ?, ?, ?)
			ON CONFLICT(job) DO UPDATE SET cursor = excluded.cursor, complete = excluded.complete,
				updated_at = excluded.updated_at`,
		)
		.run(EXECUTION_PLAN_COMPACTION_JOB, cursor, complete ? 1 : 0, new Date().toISOString());
}

type ShardRow = FlatExecutionTargetColumns & { rowid: number; stored: string };

/** The compact text for a stored value, or null when it is malformed or already compact. */
function compactText(row: ShardRow): string | null {
	let value: unknown;
	try {
		value = JSON.parse(row.stored);
	} catch {
		return null;
	}
	const next = JSON.stringify(compactStoredExecutionTargets(value, row));
	return next.length < row.stored.length ? next : null;
}

/**
 * Compacts the stored execution targets of the ledger rows in rowid window
 * `(after, after + SHARD_ROWS]`, in one transaction. Returns the new cursor and how many rows
 * were rewritten.
 */
export function runExecutionPlanCompactionShard(
	after: number,
	database: Database = sqlite,
): { cursor: number; compacted: number } {
	const until = after + SHARD_ROWS;
	const compacted = database
		.transaction(() => {
			const rows = database
				.query<ShardRow, [number, number]>(
					`SELECT rowid, execution_targets_json AS stored,
						execution_device_id AS executionDeviceId, execution_cwd AS executionCwd,
						execution_path_flavor AS executionPathFlavor,
						resolved_file_path AS resolvedFilePath, canonical_file_path AS canonicalFilePath,
						runtime_generation AS runtimeGeneration,
						device_selection_source AS deviceSelectionSource
					FROM narrator_tool_calls
					WHERE rowid > ? AND rowid <= ? AND execution_targets_json IS NOT NULL
						AND execution_device_id IS NOT NULL AND execution_cwd IS NOT NULL`,
				)
				.all(after, until);
			const update = database.query<unknown, [string, number, string]>(
				`UPDATE narrator_tool_calls SET execution_targets_json = ?
				WHERE rowid = ? AND execution_targets_json = ?`,
			);
			let changes = 0;
			for (const row of rows) {
				const next = compactText(row);
				if (next !== null) changes += update.run(next, row.rowid, row.stored).changes;
			}
			return changes;
		})
		.immediate();
	return { cursor: until, compacted };
}

export interface ExecutionPlanCompactionTickResult {
	compacted: number;
	complete: boolean;
}

/** One budgeted pass. Exported for tests; production runs it from the interval. */
export async function runExecutionPlanCompactionTick(
	database: Database = sqlite,
): Promise<ExecutionPlanCompactionTickResult> {
	if (state.done) return { compacted: 0, complete: true };
	if (state.running) return { compacted: 0, complete: false };
	state.running = true;
	const generation = state.generation;
	let compacted = 0;
	try {
		const job = readJob(database);
		if (job?.complete) {
			state.done = true;
			return { compacted: 0, complete: true };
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
			const shard = runExecutionPlanCompactionShard(cursor, database);
			cursor = shard.cursor;
			compacted += shard.compacted;
			const complete = cursor >= highWater;
			saveJob(database, cursor, complete);
			if (complete) break;
			if (performance.now() - started >= TICK_BUDGET_MS) break;
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
			// A reset (an import wrote full-form rows) while this tick yielded: its cursor and high
			// water are stale, so leave the restarted walk to the next tick.
			if (generation !== state.generation) return { compacted, complete: false };
		}
		if (cursor >= highWater) {
			if (!job || cursor !== job.cursor || !job.complete) saveJob(database, cursor, true);
			state.done = true;
			logger.info("Execution plan compaction complete");
		}
		return { compacted, complete: state.done };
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
			runExecutionPlanCompactionTick().catch((error) => {
				logger.warn("Execution plan compaction shard failed", { error: String(error) });
			});
		}, INTERVAL_MS),
	);
	timer.unref();
}

export function startExecutionPlanCompaction(): void {
	if (activeDatabaseBackend !== "sqlite") return;
	state.stopped = false;
	if (state.done) return;
	schedule();
}

export async function stopExecutionPlanCompaction(): Promise<void> {
	state.stopped = true;
	hotTimerClear(TIMER_KEY);
	if (state.running) await new Promise<void>((resolve) => state.drain.push(resolve));
}

/**
 * Walk the ledger again from the start: rows were just written in the full form (a data import
 * of an archive from before the compact form). Runs in the caller's transaction if one is open;
 * the walk itself resumes on the next tick, or at the next start.
 */
export function resetExecutionPlanCompaction(database: Database = sqlite): void {
	if (activeDatabaseBackend !== "sqlite") return;
	saveJob(database, 0, false);
	state.generation += 1;
	state.done = false;
	state.highWater = null;
	if (!state.stopped) schedule();
}

/** Test hook: forget in-process progress so a fresh database is walked from its saved cursor. */
export function resetExecutionPlanCompactionState(): void {
	state.done = false;
	state.highWater = null;
	state.stopped = false;
}
