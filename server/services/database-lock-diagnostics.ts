/**
 * The lock diagnostics an admin copies from Settings > Storage into a bug report, when sessions
 * end with "the database is busy". Everything here is already in memory: the write-lock probe's
 * verdict (`db/write-lock-probe-runtime.ts`), the retry loops that gave up and the lock errors no
 * retry handled (`lib/db-busy.ts`). Reading it touches no database and runs no process.
 */
import type { DatabaseLockDiagnostics } from "@shared/database-lock-diagnostics";
import { RETRY_ATTEMPT_BUSY_TIMEOUT_MS } from "../db/retry-attempt-wait";
import { dbLockHolderSnapshot, getDbLockErrorStats, getRecentDbBusyGiveUps } from "../lib/db-busy";
import { APP_VERSION } from "../lib/version";

/** `busy_timeout` that `openDatabase()` gives the main connection (`db/connection.ts`). */
const MAIN_BUSY_TIMEOUT_MS = 250;

export function databaseLockDiagnostics(
	backend: DatabaseLockDiagnostics["backend"],
	now: number = Date.now(),
): DatabaseLockDiagnostics {
	return {
		generatedAt: now,
		appVersion: APP_VERSION,
		platform: process.platform,
		arch: process.arch,
		pid: process.pid,
		backend,
		busyTimeoutMs:
			backend === "sqlite"
				? { firstAttempt: MAIN_BUSY_TIMEOUT_MS, retryAttempt: RETRY_ATTEMPT_BUSY_TIMEOUT_MS }
				: null,
		probe: dbLockHolderSnapshot() ?? null,
		recentGiveUps: getRecentDbBusyGiveUps(),
		lockErrorsOutsideRetry: getDbLockErrorStats(),
	};
}
