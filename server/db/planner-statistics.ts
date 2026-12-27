/**
 * Refreshes the query planner's statistics (`sqlite_stat1`) off the main thread, in short writes.
 *
 * WHY NOT `PRAGMA optimize`
 * -------------------------
 * It analyzes every table that needs it in one statement, under one write transaction. However low
 * `analysis_limit` is, SQLite 3.54 counts each index's entries exactly, which reads the whole index:
 * on a database that outgrew the page cache, a long run of disk reads during which nothing else may
 * write.
 *
 * WHAT
 * ----
 * Runs on the background checkpointer's thread and connection (`wal-checkpointer-worker.ts`):
 *
 *   1. asks SQLite which tables it would analyze (`PRAGMA optimize` in its list-only mode, for all
 *      tables: this connection runs no queries that would mark the useful ones);
 *   2. takes their indexes one at a time: reads the index first, holding no lock, then runs
 *      `ANALYZE` for that index alone. Its pages are in the page cache by then, so the write lock is
 *      held for the count, not for the disk;
 *   3. pauses after each, so waiting writers and the thread's own checkpoints get their turn.
 *
 * A table with indexes that have no statistics yet (a migration added one) gets just those; a table
 * whose size changed tenfold gets all of them. A run cut short leaves the rest to the next one.
 *
 * Other connections keep the statistics they loaded with the schema. The main connection reloads
 * them and the read threads are replaced once a run has changed any (`sqlite-lifecycle.ts`).
 */

import type { Database } from "bun:sqlite";
import { sqliteLockCode } from "../lib/db-worker/failure";

/** Rows sampled per index for the selectivity estimate (the count is exact either way). */
export const STATISTICS_ANALYSIS_LIMIT = 1000;
/** Between two writes; also when the thread polls the WAL and reads its messages. */
const STEP_PAUSE_MS = 25;
/** A write that finds the lock taken tries again after this long… */
const LOCK_RETRY_MS = 100;
/** …at most this often, then the run ends and the next one goes on. */
const LOCK_ATTEMPTS = 50;
/** About one row in this many comes back from an index read, so the thread stays interruptible. */
const READ_STRIDE = 1024;
/** `PRAGMA optimize` mask: list the ANALYZE statements (1) it would run (2), for all tables (0x10000). */
const OPTIMIZE_LIST_ALL = 0x10003;

export interface PlannerStatisticsOutcome {
	readonly source: string;
	readonly ok: boolean;
	/** Tables SQLite asked to analyze. */
	readonly tables: number;
	/** `ANALYZE` statements that ran, one per index. */
	readonly analyzed: number;
	readonly durationMs: number;
	/** The longest one write kept the database's write lock. */
	readonly longestWriteMs: number;
	readonly error?: string;
}

export interface PlannerStatisticsOptions {
	readonly source: string;
	/** Called often during long reads, so a busy thread still reports. */
	readonly onProgress?: () => void;
	readonly pauseMs?: number;
	readonly lockRetryMs?: number;
	readonly lockAttempts?: number;
}

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;
const rounded = (ms: number) => Math.round(ms * 100) / 100;

/** Reads every entry of an index (of the table itself when null), holding no lock but a snapshot. */
function readThrough(
	connection: Database,
	table: string,
	index: string | null,
	onProgress: () => void,
): void {
	const withoutRowid = connection
		.query<{ wr: number }, [string]>("SELECT wr FROM pragma_table_list WHERE name = ?")
		.get(table)?.wr;
	if (withoutRowid) {
		// Only full-text search's own small tables are; they have no index but the table itself.
		connection.query(`SELECT count(*) FROM ${quoted(table)}`).get();
		return;
	}
	const definition = index
		? connection
				.query<{ sql: string | null }, [string]>(
					"SELECT sql FROM sqlite_schema WHERE type = 'index' AND name = ?",
				)
				.get(index)?.sql
		: null;
	// SQLite uses a partial index only for a query that repeats its condition.
	const partial = definition?.match(/\)\s*WHERE\s+([\s\S]+)$/i)?.[1];
	const statement = connection.prepare(
		`SELECT rowid FROM ${quoted(table)} ${index ? `INDEXED BY ${quoted(index)}` : "NOT INDEXED"}
		 WHERE rowid % ${READ_STRIDE} = 0${partial ? ` AND (${partial})` : ""}`,
	);
	try {
		for (const _ of statement.iterate()) onProgress();
	} finally {
		statement.finalize();
	}
}

/** What to analyze in one table: an index, or null for the table as a whole. */
function statisticsTargets(connection: Database, table: string): Array<string | null> {
	const indexes = connection
		.query<{ name: string; partial: number }, [string]>(
			"SELECT name, partial FROM pragma_index_list(?)",
		)
		.all(table);
	// The table's own row count is recorded with a full index, or alone when it has none.
	if (!indexes.some((index) => !index.partial)) return [null];
	const known = connection.query("SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_stat1'").get()
		? new Set(
				connection
					.query<{ idx: string }, [string]>("SELECT idx FROM sqlite_stat1 WHERE tbl = ?")
					.all(table)
					.map((row) => row.idx),
			)
		: new Set<string>();
	const names = indexes.map((index) => index.name);
	const missing = names.filter((name) => !known.has(name));
	return missing.length ? missing : names;
}

/** Tables that hold at least one row. Also brings in the pages the list below estimates sizes from. */
function filledTables(connection: Database): Set<string> {
	const names = connection
		.query<{ name: string }, []>(
			`SELECT name FROM pragma_table_list
			 WHERE schema = 'main' AND type IN ('table', 'shadow') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'`,
		)
		.all()
		.map((row) => row.name);
	return new Set(
		names.filter((name) => {
			const statement = connection.prepare(`SELECT 1 FROM ${quoted(name)} NOT INDEXED LIMIT 1`);
			try {
				return statement.get() !== null;
			} finally {
				statement.finalize();
			}
		}),
	);
}

/** Never throws: the outcome says what went wrong. Runs on a background thread's own connection. */
export async function refreshPlannerStatistics(
	connection: Database,
	options: PlannerStatisticsOptions,
): Promise<PlannerStatisticsOutcome> {
	const pauseMs = options.pauseMs ?? STEP_PAUSE_MS;
	const retryMs = options.lockRetryMs ?? LOCK_RETRY_MS;
	const attempts = options.lockAttempts ?? LOCK_ATTEMPTS;
	const onProgress = options.onProgress ?? (() => {});
	const started = performance.now();
	let tables = 0;
	let analyzed = 0;
	let longestWriteMs = 0;
	let error: string | undefined;

	/** One write transaction. Waits for the lock without holding anything. */
	const write = async <T>(work: () => T): Promise<T> => {
		for (let attempt = 1; ; attempt++) {
			try {
				connection.run("BEGIN IMMEDIATE");
				break;
			} catch (failure) {
				if (!sqliteLockCode(failure) || attempt >= attempts) throw failure;
				onProgress();
				await Bun.sleep(retryMs);
			}
		}
		const locked = performance.now();
		try {
			const result = work();
			connection.run("COMMIT");
			return result;
		} catch (failure) {
			if (connection.inTransaction) connection.run("ROLLBACK");
			throw failure;
		} finally {
			longestWriteMs = Math.max(longestWriteMs, performance.now() - locked);
		}
	};

	try {
		connection.run(`PRAGMA analysis_limit = ${STATISTICS_ANALYSIS_LIMIT}`);
		const filled = filledTables(connection);
		// SQLite takes the write lock for the list too; its pages were just read.
		const listed = await write(() =>
			connection.query(`PRAGMA optimize(${OPTIMIZE_LIST_ALL})`).values(),
		);
		const wanted = listed
			.map(([sql]) => /^ANALYZE "main"\."(.*)"$/s.exec(String(sql))?.[1]?.replaceAll('""', '"'))
			.filter((name): name is string => name !== undefined && filled.has(name));
		tables = wanted.length;
		for (const table of wanted) {
			for (const target of statisticsTargets(connection, table)) {
				await Bun.sleep(pauseMs);
				onProgress();
				try {
					readThrough(connection, table, target, onProgress);
					await write(() => connection.run(`ANALYZE "main".${quoted(target ?? table)}`));
					analyzed++;
				} catch (failure) {
					if (sqliteLockCode(failure)) throw failure;
					// One index that cannot be read must not keep the others from theirs.
					error ??= `${target ?? table}: ${String(failure).slice(0, 500)}`;
				}
			}
		}
	} catch (failure) {
		error ??= String(failure).slice(0, 500);
	}
	return {
		source: options.source,
		ok: error === undefined,
		tables,
		analyzed,
		durationMs: rounded(performance.now() - started),
		longestWriteMs: rounded(longestWriteMs),
		...(error === undefined ? {} : { error }),
	};
}
