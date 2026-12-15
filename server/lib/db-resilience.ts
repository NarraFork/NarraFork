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
import { isSqliteLockError, workerFailureDetails } from "./db-worker/failure";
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
 * Retry a database operation with exponential backoff.
 * Retries on transient SQLite errors (busy, locked).
 */
export async function withDbRetry<T>(
	fn: () => Promise<T>,
	opts: {
		label?: string;
		/** Historical option name: total attempts, including the first execution. */
		maxRetries?: number;
		signal?: AbortSignal;
		/** Existing callers retain text-only compatibility; isolated history requires result codes. */
		retryLegacyMessages?: boolean;
	} = {},
): Promise<T> {
	const { label = "db_operation", maxRetries = 3, signal, retryLegacyMessages = true } = opts;
	let lastError: unknown;

	for (let attempt = 1; attempt <= maxRetries; attempt++) {
		signal?.throwIfAborted();
		try {
			return await fn();
		} catch (err) {
			lastError = err;
			const msg = err instanceof Error ? err.message : String(err);
			if (signal?.aborted) throw err;
			const isRetryable =
				isSqliteLockError(err) ||
				(retryLegacyMessages &&
					sqliteErrorCode(err) === undefined &&
					(msg.includes("database is locked") || msg.includes("SQLITE_BUSY")));

			const terminal = !isRetryable || attempt === maxRetries;
			try {
				const details = {
					// Labels are internal operation tags, not paths or free-form error text.
					operation: /^[a-zA-Z0-9_.:-]{1,96}$/.test(label) ? label : "db_operation",
					attempt,
					maxAttempts: maxRetries,
					...workerFailureDetails(err, false),
				};
				if (terminal) logger.error("Database operation failed", details);
				else logger.warn("Database operation retrying", details);
			} catch {
				// Diagnostic failure must not replace the original error or suppress a retry.
			}
			if (terminal) throw err;

			// Exponential backoff: 200ms, 400ms, 800ms
			await sleep(200 * 2 ** (attempt - 1), signal);
		}
	}

	throw lastError;
}

/**
 * Run PRAGMA integrity_check and return whether the database is healthy.
 */
export function checkIntegrity(sqlite: Database): { ok: boolean; details: string } {
	try {
		const result = sqlite.prepare("PRAGMA integrity_check").get() as
			| { integrity_check: string }
			| undefined;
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
 * the most expensive step — verifying that index content matches table content. On a multi-GB
 * database this is typically several times faster than `integrity_check`, which is why it is
 * used as the default startup probe after an unclean shutdown.
 *
 * Safety trade-off: it can miss "index rows out of sync with the table" corruption that a full
 * `integrity_check` would catch. That residual risk is covered by the runtime malformed-error
 * safety net (recoverWithCli) and by the NARRAFORK_DB_FULL_INTEGRITY_CHECK=1 escape hatch, which
 * forces the caller to run the full check instead.
 */
export function quickCheck(sqlite: Database): { ok: boolean; details: string } {
	try {
		const result = sqlite.prepare("PRAGMA quick_check").get() as
			| { quick_check: string }
			| undefined;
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
				| { integrity_check: string }
				| undefined;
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
