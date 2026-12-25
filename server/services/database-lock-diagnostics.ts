/**
 * The lock diagnostics an admin copies from Settings > Maintenance & diagnostics into a bug report, when sessions
 * end with "the database is busy". The history is already in memory: the write-lock probe's verdict
 * (`db/write-lock-probe-runtime.ts`), the retry loops that gave up and the lock errors no retry
 * handled (`lib/db-busy.ts`). {@link collectDatabaseLockDiagnostics} adds what tells the causes
 * apart right now: the journal mode, the WAL's size and the other programs with the file open.
 * None of it needs a lock, so it answers while the database is locked.
 */
import type { Database } from "bun:sqlite";
import { statSync } from "node:fs";
import type { DatabaseLockDiagnostics } from "@shared/database-lock-diagnostics";
import { RETRY_ATTEMPT_BUSY_TIMEOUT_MS } from "../db/retry-attempt-wait";
import { findDatabaseFileHolders } from "../db/write-lock-probe-runtime";
import { dbLockHolderSnapshot, getDbLockErrorStats, getRecentDbBusyGiveUps } from "../lib/db-busy";
import { safeSqliteCode } from "../lib/db-worker/failure";
import { APP_VERSION } from "../lib/version";

/** `busy_timeout` that `openDatabase()` gives the main connection (`db/connection.ts`). */
const MAIN_BUSY_TIMEOUT_MS = 250;

type FileFacts = Pick<DatabaseLockDiagnostics, "journalMode" | "walBytes" | "otherProcesses">;
const NO_FILE_FACTS: FileFacts = { journalMode: null, walBytes: null, otherProcesses: null };

export function databaseLockDiagnostics(
	backend: DatabaseLockDiagnostics["backend"],
	now: number = Date.now(),
	facts: FileFacts = NO_FILE_FACTS,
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
		...facts,
		probe: dbLockHolderSnapshot() ?? null,
		recentGiveUps: getRecentDbBusyGiveUps(),
		lockErrorsOutsideRetry: getDbLockErrorStats(),
	};
}

/** The journal mode `connection` reports, or the SQLite code of the failure to read it. */
function readJournalMode(connection: Pick<Database, "query">): string {
	try {
		const row = connection.query("PRAGMA journal_mode").get() as { journal_mode?: string } | null;
		return row?.journal_mode ?? "unknown";
	} catch (error) {
		return safeSqliteCode(error) ?? "unreadable";
	}
}

/** What the database file looks like from here now. Never throws. */
export async function databaseFileFacts(
	connection: Pick<Database, "query">,
	dbPath: string,
): Promise<FileFacts> {
	let walBytes: number | null = null;
	try {
		walBytes = statSync(`${dbPath}-wal`).size;
	} catch {
		// No WAL file: null says so.
	}
	return {
		journalMode: readJournalMode(connection),
		walBytes,
		otherProcesses: await findDatabaseFileHolders(dbPath),
	};
}

/** The report for this server's own database. */
export async function collectDatabaseLockDiagnostics(): Promise<DatabaseLockDiagnostics> {
	const { activeDatabaseBackend, sqlite } = await import("../db");
	const facts =
		activeDatabaseBackend === "sqlite"
			? await databaseFileFacts(sqlite, sqlite.filename)
			: NO_FILE_FACTS;
	return databaseLockDiagnostics(activeDatabaseBackend, Date.now(), facts);
}
