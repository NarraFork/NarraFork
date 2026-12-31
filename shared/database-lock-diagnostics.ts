/**
 * What Settings > Maintenance & diagnostics shows and copies about SQLite lock contention
 * (`GET /api/storage/database/lock-diagnostics`, `server/services/database-lock-diagnostics.ts`).
 *
 * It is meant to be pasted into a bug report, so it holds internal operation names, timings,
 * SQLite codes and, for other processes that had the database open, their pids and command names.
 * Never paths, statements, parameters or driver text.
 */

/** Who held the write lock when a retry loop gave up, as the write-lock probe saw it. */
export interface DatabaseLockVerdict {
	readonly holder: "outside_this_process" | "in_process_writer";
	readonly heldMs: number;
	readonly inProcessWriters: readonly string[];
	readonly processes?: readonly { readonly pid: number; readonly command: string }[];
}

export type DatabaseOtherProcesses =
	| {
			readonly status: "found";
			readonly processes: readonly { readonly pid: number; readonly command: string }[];
	  }
	| { readonly status: "not_supported" | "unavailable" };

export interface DatabaseLockGiveUp {
	/** Epoch ms. */
	readonly at: number;
	readonly operation: string;
	readonly attempts: number;
	readonly elapsedMs: number;
	readonly budgetMs: number;
	readonly code: string;
	readonly lockHolder?: DatabaseLockVerdict;
}

/** Where a lock error outside a retry loop was observed. */
export type DatabaseLockErrorSource =
	/** A main-database transaction (`server/db/immediate-transactions.ts`). */
	| "transaction"
	/** A read on a reader worker (`db-worker/pool.ts`): the whole file was locked, not one write. */
	| "read"
	/** Reached the global HTTP error handler. */
	| "http"
	/** Ended an agent run (`agent-runtime/orchestrator.ts`). */
	| "agent_loop"
	/** Failed a narrator event write (`narrator-event-handler.ts`, `narrator-executor.ts`). */
	| "event_persistence"
	/** Failed a tool call (`agent/tool-executor.ts`): one autocommit write no layer above counts. */
	| "tool";

/** The site of a lock error whose operation has no name (`server/lib/db-busy.ts`). */
export const UNKNOWN_LOCK_SITE = "unknown";

export interface DatabaseLockErrorStat {
	readonly source: DatabaseLockErrorSource;
	/** The operation's name or call site, or {@link UNKNOWN_LOCK_SITE}. */
	readonly site: string;
	readonly code: string;
	readonly count: number;
	readonly lastAt: number;
	readonly maxWaitMs: number | null;
}

export interface DatabaseLockDiagnostics {
	/** Epoch ms. */
	readonly generatedAt: number;
	readonly appVersion: string;
	readonly platform: string;
	readonly arch: string;
	readonly pid: number;
	readonly backend: "sqlite" | "postgres";
	/** The main SQLite connection's lock waits: the first attempt, and every retry after it. Null
	 *  on PostgreSQL, which has no such connection. */
	readonly busyTimeoutMs: { readonly firstAttempt: number; readonly retryAttempt: number } | null;
	/**
	 * The journal mode the main connection reports (`wal` when healthy), or the SQLite code when even
	 * that could not be read. In any other mode writes and reads lock each other out. Null on
	 * PostgreSQL.
	 */
	readonly journalMode: string | null;
	/** Size of the write-ahead log, null when there is none. */
	readonly walBytes: number | null;
	/** Other programs with the database open when this was read (Linux and macOS, from `lsof`). */
	readonly otherProcesses: DatabaseOtherProcesses | null;
	/** The write-lock probe's running or latest verdict, null when it never ran. */
	readonly probe: Record<string, unknown> | null;
	/** Retry loops that ran out of time since the server started, newest first (at most 20). */
	readonly recentGiveUps: readonly DatabaseLockGiveUp[];
	/** Lock errors no retry handled since the server started, most frequent first. */
	readonly lockErrorsOutsideRetry: readonly DatabaseLockErrorStat[];
}
