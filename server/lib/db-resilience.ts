import { Database } from "bun:sqlite";
import { execSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { isIntegrityCorruption } from "../db/integrity-protocol";
import {
	DbBusyError,
	dbLockHolderSnapshot,
	type DbRetryScope,
	describeDbLockHolder,
	noticeDbLockContention,
	recordDbBusyGiveUp,
	runInDbRetryScope,
	safeDbOperationLabel,
	shortenDbWaitForRetryAttempt,
} from "./db-busy";
import { sqliteLockCode, UNCODED_LOCK_ERROR, workerFailureDetails } from "./db-worker/failure";
import { logger } from "./logger";

/**
 * The SQLite result code of a failed statement, e.g. `SQLITE_BUSY` or `SQLITE_BUSY_SNAPSHOT`.
 * Both read "database is locked", but they mean different things: BUSY is another connection
 * holding the write lock right now; BUSY_SNAPSHOT is another connection having committed since
 * this transaction's first read. Diagnostics use that code, never the driver message.
 */
export function sqliteErrorCode(err: unknown): string | undefined {
	const code = (err as { code?: unknown } | null)?.code;
	return typeof code === "string" ? code : undefined;
}

/**
 * How long `withDbRetry` keeps retrying lock errors, and how it spaces the attempts.
 *
 * The budget, not an attempt count, is the limit: a burst of contention from another connection
 * (a worker, a CLI, an overlapping process during an update handoff) lasts as long as that
 * connection's transaction, not a fixed number of our attempts. Each attempt on the main
 * connection can block the JS thread for up to `busy_timeout`: 250 ms on the first attempt
 * (`db/connection.ts`), and only the short wait of `db/retry-attempt-wait.ts` on every later one,
 * so a lock held for the whole budget does not freeze the server once per attempt. The waits
 * BETWEEN attempts are async and block nothing.
 */
export interface DbRetryPolicy {
	/** Give up once the next wait would end past this many ms after the first attempt. */
	readonly budgetMs: number;
	/** The first wait's ceiling; each later ceiling doubles. */
	readonly baseDelayMs: number;
	/** No single wait's ceiling exceeds this. */
	readonly maxDelayMs: number;
}

export const DEFAULT_DB_RETRY_POLICY: DbRetryPolicy = {
	budgetMs: 8_000,
	baseDelayMs: 25,
	maxDelayMs: 1_000,
};

/** Time source and timer for `withDbRetry`; tests inject a fake one. */
export interface DbRetryClock {
	now(): number;
	sleep(ms: number, signal?: AbortSignal): Promise<void>;
	/** A number in [0, 1). */
	random(): number;
}

const realClock: DbRetryClock = {
	now: () => performance.now(),
	sleep: (ms, signal) => sleep(ms, signal),
	random: () => Math.random(),
};

/**
 * The policy for writes an agent run waits on ({@link withRunDbRetry}). The run is paused on the
 * write either way, and giving up ends the user's session with `DB_BUSY`, so these keep trying
 * longer than an HTTP write would. A lock held for this long is no blip: by then the write-lock
 * probe (`db/write-lock-probe.ts`) has sampled it, and the give-up log carries its verdict.
 */
export const RUN_DB_RETRY_POLICY: DbRetryPolicy = {
	budgetMs: 30_000,
	baseDelayMs: 25,
	maxDelayMs: 1_000,
};

let defaultClock: DbRetryClock = realClock;
let defaultPolicy: DbRetryPolicy = DEFAULT_DB_RETRY_POLICY;
let runPolicy: DbRetryPolicy = RUN_DB_RETRY_POLICY;

/**
 * Replace the clock and policy that `withDbRetry` uses when a call passes none, for tests that
 * drive a write path to exhaustion without waiting out the real budget. A policy given here also
 * replaces {@link RUN_DB_RETRY_POLICY}. `null` restores all three.
 */
export function setDbRetryDefaultsForTests(
	overrides: { clock?: DbRetryClock; policy?: DbRetryPolicy } | null,
): void {
	defaultClock = overrides?.clock ?? realClock;
	defaultPolicy = overrides?.policy ?? DEFAULT_DB_RETRY_POLICY;
	runPolicy = overrides?.policy ?? RUN_DB_RETRY_POLICY;
}

/**
 * The wait after failed attempt `attempt` (1-based): exponential with "equal jitter", i.e.
 * uniformly between half and all of `min(maxDelayMs, baseDelayMs * 2^(attempt-1))`. Half is
 * kept so retries never collapse to zero, the other half is random so two writers that collided
 * once do not collide again on the same schedule.
 */
export function nextDbRetryDelay(
	attempt: number,
	policy: DbRetryPolicy = DEFAULT_DB_RETRY_POLICY,
	random: () => number = Math.random,
): number {
	const exponent = Math.min(Math.max(attempt, 1) - 1, 30);
	const ceiling = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** exponent);
	const r = Math.min(Math.max(random(), 0), 1);
	return Math.round(ceiling / 2 + (ceiling / 2) * r);
}

/**
 * Run a database operation, retrying it while it fails on lock contention.
 *
 * Lock errors are `SQLITE_BUSY*` / `SQLITE_LOCKED*`, raw or wrapped in Drizzle's
 * `Failed query:` error (`sqliteLockCode`). Anything else is thrown at once, unchanged. Each
 * attempt must be a whole transaction: a failed attempt has rolled back, so running `fn` again
 * starts clean.
 *
 * Retries wait `nextDbRetryDelay` between attempts until the next wait would pass
 * `policy.budgetMs` (8 s by default), or `maxAttempts` attempts were made when that is given.
 * A wait that wakes late, past the budget, ends the loop too: no attempt starts after the deadline.
 * Then it throws `DbBusyError` (`DB_BUSY`): a catalog error with a localized message, the last
 * lock error as `cause`. The HTTP handler and the agent loop show that instead of the driver's
 * "database is locked".
 *
 * Each attempt runs in a retry scope (`lib/db-busy.ts`), so lock errors inside it are not counted
 * again as "outside retry".
 */
export async function withDbRetry<T>(
	fn: () => Promise<T>,
	opts: {
		label?: string;
		/** Optional cap on attempts, including the first. The time budget applies either way. */
		maxAttempts?: number;
		signal?: AbortSignal;
		/** Existing callers retain text-only compatibility; isolated history requires result codes. */
		retryLegacyMessages?: boolean;
		policy?: DbRetryPolicy;
		clock?: DbRetryClock;
	} = {},
): Promise<T> {
	const {
		maxAttempts,
		signal,
		retryLegacyMessages = true,
		policy = defaultPolicy,
		clock = defaultClock,
	} = opts;
	const operation = safeDbOperationLabel(opts.label);
	const startedAt = clock.now();

	for (let attempt = 1; ; attempt++) {
		signal?.throwIfAborted();
		try {
			return await startDbRetryAttempt({ operation, attempt }, fn);
		} catch (err) {
			if (signal?.aborted) throw err;
			const lockCode = sqliteLockCode(err, { legacyMessages: retryLegacyMessages });
			if (lockCode === undefined) {
				try {
					const failure = workerFailureDetails(err, false);
					// A driver error warrants an alert, not a scan or permission to replace a live DB.
					const suspectedCorruption = isIntegrityCorruption(failure);
					logger.error(
						suspectedCorruption
							? "Possible SQLite corruption — back up the database and run a manual integrity check in Settings > Maintenance & diagnostics"
							: "Database operation failed",
						{
							operation,
							attempt,
							...failure,
						},
					);
				} catch {
					// Diagnostic failure must not replace the original error.
				}
				throw err;
			}

			// Lets the write-lock probe (`db/write-lock-probe.ts`) report who held the lock.
			noticeDbLockContention(operation);
			const elapsedMs = Math.round((clock.now() - startedAt) * 100) / 100;
			const delayMs = nextDbRetryDelay(attempt, policy, () => clock.random());
			const exhausted =
				(maxAttempts !== undefined && attempt >= maxAttempts) ||
				elapsedMs + delayMs > policy.budgetMs;
			try {
				const details = {
					operation,
					attempt,
					...(maxAttempts !== undefined ? { maxAttempts } : {}),
					errorType: workerFailureDetails(err, false).errorType,
					code: lockCode,
					elapsedMs,
					budgetMs: policy.budgetMs,
					...(exhausted ? {} : { delayMs }),
				};
				if (exhausted)
					logger.error("Database operation gave up on lock contention", {
						...details,
						...lockHolderDetails(),
					});
				else logger.warn("Database operation retrying", details);
			} catch {
				// Diagnostic failure must not replace the original error or suppress a retry.
			}
			// The probe's verdict picks the message the user sees and goes to the lock diagnostics.
			const busy = async (spentMs: number) => {
				const lockHolder = await describeDbLockHolder({ startedAgoMs: spentMs });
				recordDbBusyGiveUp({
					at: Date.now(),
					operation,
					attempts: attempt,
					elapsedMs: spentMs,
					budgetMs: policy.budgetMs,
					code: lockCode,
					...(lockHolder ? { lockHolder } : {}),
				});
				return new DbBusyError({
					operation,
					attempts: attempt,
					elapsedMs: spentMs,
					sqliteCode: lockCode === UNCODED_LOCK_ERROR ? undefined : lockCode,
					lockHolder,
					cause: err,
				});
			};
			if (exhausted) throw await busy(elapsedMs);
			await clock.sleep(delayMs, signal);
			// The wait is a timer on the thread that runs every synchronous SQLite call, so it can
			// wake well after `delayMs`. Never start another attempt past the deadline.
			const wokeAtMs = Math.round((clock.now() - startedAt) * 100) / 100;
			if (wokeAtMs > policy.budgetMs) {
				try {
					logger.error("Database operation gave up on lock contention", {
						operation,
						attempt,
						code: lockCode,
						elapsedMs: wokeAtMs,
						budgetMs: policy.budgetMs,
						lateWakeMs: Math.round((wokeAtMs - elapsedMs - delayMs) * 100) / 100,
						...lockHolderDetails(),
					});
				} catch {
					// Diagnostic failure must not replace the DB_BUSY error.
				}
				throw await busy(wokeAtMs);
			}
		}
	}
}

/**
 * Start one attempt inside its retry scope. A retry (attempt 2 on) runs its synchronous part with
 * the main connection's short lock wait: the attempt before it already waited the full
 * `busy_timeout` and found the lock held, and the async backoff waits better than a frozen thread.
 * Only the synchronous part: once `fn` awaits, other code may use the connection.
 */
function startDbRetryAttempt<T>(scope: DbRetryScope, fn: () => Promise<T>): Promise<T> {
	const restore = scope.attempt > 1 ? shortenDbWaitForRetryAttempt() : undefined;
	try {
		return runInDbRetryScope(scope, fn);
	} finally {
		restore?.();
	}
}

/** The policy {@link withRunDbRetry} uses now, for a run-path `withDbRetry` with other options. */
export function runDbRetryPolicy(): DbRetryPolicy {
	return runPolicy;
}

/**
 * {@link withDbRetry} for a write an agent run waits on, under {@link RUN_DB_RETRY_POLICY}.
 *
 * `write` must be one whole unit: a single transaction, or a single autocommit statement. A
 * failed attempt then wrote nothing, so running it again cannot repeat a committed write. Two
 * statements that must both happen belong in one transaction before they are wrapped here.
 *
 * `write` must also run the statement itself (`.run()`, `.all()`, `.get()`, `db.transaction`),
 * not return a Drizzle query builder: a builder only executes when awaited, after the attempt's
 * synchronous part, so it would miss the short lock wait of a retry (`db/retry-attempt-wait.ts`)
 * and block the server for the full `busy_timeout` on every attempt.
 */
export function withRunDbRetry<T>(label: string, write: () => T | Promise<T>): Promise<T> {
	return withDbRetry(
		async () => {
			const result = write();
			if (isUnexecutedQuery(result)) unexecutedQuery(label);
			return result;
		},
		{ label, policy: runPolicy },
	);
}

/** A Drizzle query builder (`QueryPromise`): it runs only once something awaits it. */
function isUnexecutedQuery(value: unknown): boolean {
	return (
		typeof value === "object" &&
		value !== null &&
		(value as { [Symbol.toStringTag]?: unknown })[Symbol.toStringTag] === "QueryPromise"
	);
}

/** Tests fail on a builder; production still runs it (correct, only without the short wait). */
function unexecutedQuery(label: string): void {
	const message = `withRunDbRetry("${label}") was given a query builder; run it with .run(), .all() or .get()`;
	if (process.env.NODE_ENV === "test") throw new TypeError(message);
	logger.warn("Run-path write passed as a query builder", { operation: label });
}

/** The write-lock probe's verdict for a give-up log, when one is known. Never throws. */
function lockHolderDetails(): { lockHolder?: Record<string, unknown> } {
	try {
		const lockHolder = dbLockHolderSnapshot();
		return lockHolder ? { lockHolder } : {};
	} catch {
		return {};
	}
}

/**
 * Run PRAGMA integrity_check and return whether the database is healthy.
 */
export function checkIntegrity(sqlite: Database): { ok: boolean; details: string } {
	try {
		const result = sqlite.prepare("PRAGMA integrity_check").get() as
			{ integrity_check: string } | undefined;
		const status = result?.integrity_check ?? "unknown";
		const ok = status === "ok";
		if (!ok) {
			logger.error("Database integrity check failed", { status });
		}
		return { ok, details: status };
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		logger.error("Database integrity check threw", { error: msg });
		return { ok: false, details: msg };
	}
}

/**
 * Run PRAGMA quick_check and return whether the database is healthy.
 *
 * `quick_check` does the same page-level and structural checks as `integrity_check` but SKIPS
 * the most expensive step — verifying that index content matches table content. Both modes
 * scan the database and are unsuitable for automatic startup or request-path checks.
 */
export function quickCheck(sqlite: Database): { ok: boolean; details: string } {
	try {
		const result = sqlite.prepare("PRAGMA quick_check").get() as
			{ quick_check: string } | undefined;
		const status = result?.quick_check ?? "unknown";
		const ok = status === "ok";
		if (!ok) {
			logger.error("Database quick_check failed", { status });
		}
		return { ok, details: status };
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		logger.error("Database quick_check threw", { error: msg });
		return { ok: false, details: msg };
	}
}

/**
 * Attempt WAL checkpoint to flush pending writes.
 */
export function tryWalRecovery(sqlite: Database): boolean {
	try {
		logger.info("Attempting WAL checkpoint recovery");
		sqlite.run("PRAGMA wal_checkpoint(TRUNCATE)");
		logger.info("WAL checkpoint completed");
		return true;
	} catch (err) {
		logger.error("WAL checkpoint failed", { error: String(err) });
		return false;
	}
}

/**
 * Recover a malformed database using sqlite3 CLI.
 * Dumps the DB to SQL, filters out FTS5 artifacts and triggers (both are
 * recreated by the app on startup), then imports into a fresh DB.
 *
 * Returns true if recovery succeeded, false otherwise.
 */
export function recoverWithCli(dbPath: string): boolean {
	const timestamp = Date.now();
	const backupPath = `${dbPath}.corrupt.${timestamp}`;
	const walPath = `${dbPath}-wal`;
	const shmPath = `${dbPath}-shm`;
	const recoveredPath = `${dbPath}.recovered.${timestamp}`;
	const sqlDumpPath = `${dbPath}.dump.${timestamp}.sql`;

	try {
		logger.warn("Starting CLI-based database recovery", { dbPath });

		// Back up corrupt files
		if (existsSync(dbPath)) copyFileSync(dbPath, backupPath);
		if (existsSync(walPath)) copyFileSync(walPath, `${backupPath}-wal`);
		if (existsSync(shmPath)) copyFileSync(shmPath, `${backupPath}-shm`);

		// Step 1: Try .recover first (handles corruption), fall back to .dump
		try {
			execSync(`sqlite3 "${dbPath}" ".recover" > "${sqlDumpPath}"`, {
				timeout: 60_000,
				stdio: "pipe",
				windowsHide: true,
			});
		} catch {
			logger.warn("sqlite3 .recover failed, trying .dump");
			execSync(`sqlite3 "${dbPath}" ".dump" > "${sqlDumpPath}"`, {
				timeout: 60_000,
				stdio: "pipe",
				windowsHide: true,
			});
		}

		// Step 2: Filter out FTS artifacts, ALL triggers, and virtual tables.
		// All of these are recreated by db/fts.ts (ensureFts) on startup.
		//
		// Known limitations of this line-based filter:
		// - Multi-line INSERT values (e.g. strings with embedded newlines) may be
		//   partially filtered if only the first line matches a skip pattern.
		// - The END; detection for trigger blocks assumes it appears on its own line;
		//   non-standard formatting from .recover may cause over/under-skipping.
		// - Indented SQL heuristic (line 150) may false-positive on legitimate
		//   indented statements, though .dump/.recover output is typically unindented.
		// These edge cases are acceptable because all filtered objects (FTS tables,
		// triggers) are recreated by db/fts.ts (ensureFts) on startup anyway.
		const rawSql = readFileSync(sqlDumpPath, "utf-8");
		const lines = rawSql.split("\n");
		const filtered: string[] = [];
		let inSkipBlock = false;

		for (const line of lines) {
			// Start skipping multi-line blocks: triggers, virtual tables, sqlite_schema
			if (
				/^CREATE TRIGGER\b/i.test(line) ||
				/^CREATE VIRTUAL TABLE\b/i.test(line) ||
				/^INSERT INTO sqlite_schema\b/i.test(line) ||
				/^INSERT INTO sqlite_master\b/i.test(line)
			) {
				inSkipBlock = true;
			}

			if (inSkipBlock) {
				// Triggers end with END; (possibly indented)
				if (/^\s*END;\s*$/i.test(line) || /'\);\s*$/.test(line)) {
					inSkipBlock = false;
				}
				continue;
			}

			// Skip FTS backing table statements (CREATE TABLE / INSERT)
			if (/^CREATE TABLE\s.*_fts_/i.test(line)) continue;
			if (/^INSERT\s.*INTO\s.*_fts/i.test(line)) continue;
			// Skip orphaned trigger body fragments (indented SQL between triggers)
			if (/^\s+(INSERT\s|DELETE\s|VALUES\s|SELECT\s|WHEN\s|BEGIN\s|END)/i.test(line)) continue;

			filtered.push(line);
		}

		writeFileSync(sqlDumpPath, filtered.join("\n"));

		// Step 3: Import cleaned SQL into new DB
		execSync(`sqlite3 "${recoveredPath}" < "${sqlDumpPath}"`, {
			timeout: 60_000,
			stdio: "pipe",
			windowsHide: true,
		});

		// Clean up dump file
		if (existsSync(sqlDumpPath)) unlinkSync(sqlDumpPath);

		if (!existsSync(recoveredPath)) {
			logger.error("Recovery produced no output file");
			return false;
		}

		// Verify the recovered DB
		const testDb = new Database(recoveredPath, { readonly: true });
		try {
			const result = testDb.prepare("PRAGMA integrity_check").get() as
				{ integrity_check: string } | undefined;
			if (result?.integrity_check !== "ok") {
				logger.error("Recovered DB failed integrity check", {
					details: result?.integrity_check,
				});
				testDb.close();
				unlinkSync(recoveredPath);
				return false;
			}
		} finally {
			testDb.close();
		}

		// Swap: remove old WAL/SHM, replace main DB
		if (existsSync(walPath)) unlinkSync(walPath);
		if (existsSync(shmPath)) unlinkSync(shmPath);
		renameSync(recoveredPath, dbPath);

		logger.info("Database recovery successful", { backupPath });
		return true;
	} catch (err) {
		logger.error("CLI-based database recovery failed", {
			error: String(err),
			backupPath,
			hint: `Manual recovery: sqlite3 "${dbPath}" ".recover" | sqlite3 "${dbPath}.manual"`,
		});
		for (const f of [recoveredPath, sqlDumpPath]) {
			if (existsSync(f)) {
				try {
					unlinkSync(f);
				} catch {}
			}
		}
		return false;
	}
}

/**
 * Refresh planner statistics with a bounded sample per index.
 * This is still synchronous: sampling is not a wall-time or I/O budget, so record
 * its actual duration instead of assuming multi-GB databases are always cheap.
 */
export function optimizeDatabase(
	sqlite: Database,
	context: { source?: string; tick?: number } = {},
): void {
	const operation = "PRAGMA optimize";
	const startedAt = new Date().toISOString();
	logger.info("SQLite maintenance started", { operation, ...context, startedAt });
	const started = performance.now();
	let success = false;
	try {
		sqlite.run("PRAGMA analysis_limit = 1000");
		sqlite.run("PRAGMA optimize");
		success = true;
	} catch (err) {
		logger.warn("PRAGMA optimize failed", { error: String(err), ...context });
	} finally {
		const durationMs = Math.round((performance.now() - started) * 100) / 100;
		const log = durationMs >= 100 || !success ? logger.warn : logger.info;
		log("SQLite maintenance completed", {
			operation,
			...context,
			startedAt,
			durationMs,
			analysisLimit: 1000,
			success,
		});
	}
}

/** How often the periodic WAL/statistics upkeep runs. */
export const WAL_UPKEEP_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Best-effort five-minute checkpoint; every sixth tick also refreshes statistics.
 *
 * `checkpoint: false` when the background checkpointer (`db/wal-checkpointer.ts`) owns the WAL:
 * the tick then only refreshes statistics, and the main thread runs no checkpoint of its own.
 */
export function createWalUpkeepTick(
	sqlite: Database,
	options: { checkpoint?: boolean } = {},
): () => void {
	const checkpoint = options.checkpoint ?? true;
	let ticks = 0;
	return () => {
		const tick = ++ticks;
		if (!checkpoint) {
			if (tick % 6 === 0) optimizeDatabase(sqlite, { source: "periodic", tick });
			return;
		}
		const operation = "wal_checkpoint(PASSIVE)";
		const startedAt = new Date().toISOString();
		logger.info("SQLite maintenance started", {
			operation,
			source: "periodic",
			tick,
			startedAt,
		});
		const started = performance.now();
		let success = false;
		let result: { busy: number; log: number; checkpointed: number } | null = null;
		try {
			result = sqlite
				.query<{ busy: number; log: number; checkpointed: number }, []>(
					"PRAGMA wal_checkpoint(PASSIVE)",
				)
				.get();
			success = true;
		} catch (err) {
			logger.warn("Periodic WAL checkpoint failed", { error: String(err), tick });
		} finally {
			const durationMs = Math.round((performance.now() - started) * 100) / 100;
			const log = durationMs >= 100 || !success ? logger.warn : logger.info;
			log("SQLite maintenance completed", {
				operation,
				source: "periodic",
				tick,
				startedAt,
				durationMs,
				success,
				busy: result?.busy ?? null,
				logPages: result?.log ?? null,
				// SQLite returns the cumulative checkpoint position, not pages newly
				// copied by this invocation. Never label this as per-call write volume.
				checkpointedPagesTotal: result?.checkpointed ?? null,
				remainingPages:
					result && result.log >= 0 && result.checkpointed >= 0
						? Math.max(0, result.log - result.checkpointed)
						: null,
			});
		}
		if (tick % 6 === 0) {
			optimizeDatabase(sqlite, { source: "periodic", tick });
		}
	};
}

/**
 * Periodic WAL checkpoint to prevent WAL file from growing unbounded.
 *
 * Kept as the standalone entry point for callers that own a plain interval; the startup path goes
 * through the lifecycle port instead, which registers the same tick under hot-reload-safe state.
 */
export function startWalCheckpointInterval(
	sqlite: Database,
	intervalMs = WAL_UPKEEP_INTERVAL_MS,
): ReturnType<typeof setInterval> {
	return setInterval(createWalUpkeepTick(sqlite), intervalMs);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	signal?.throwIfAborted();
	return new Promise((resolve, reject) => {
		const finish = () => {
			signal?.removeEventListener("abort", abort);
			resolve();
		};
		const timer = setTimeout(finish, ms);
		const abort = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", abort);
			reject(signal?.reason);
		};
		signal?.addEventListener("abort", abort, { once: true });
		if (signal?.aborted) abort();
	});
}
