/**
 * The SQLite implementation of {@link DatabaseLifecyclePort}.
 *
 * Everything in here is engine-shaped: an instance lock over a local data directory, a
 * clean-shutdown marker stored in `application_id`, a WAL to consume, migration SQL replayed from
 * `drizzle/`, `ALTER TABLE` patching for databases created by older builds, FTS5 virtual tables,
 * planner statistics, and a self-healing runner that can rewrite the file with the `sqlite3` CLI.
 *
 * This module is the reason the port exists. None of the above survives a move to a server-managed
 * engine, and NONE of it should be reimplemented there: a networked engine has no local file to
 * `.recover`, no `application_id` to stamp, and its own operator-owned backup/verify story. A future
 * backend answers `notApplicable` (see `capability.ts`) rather than inheriting a stub that reports a
 * plausible zero.
 *
 * ORDER IS THE CONTRACT, and it is preserved verbatim from the original `server/db/index.ts` body:
 *
 *   1. instance lock          — before any handle exists, so two processes never race the rest
 *   2. open the connection    — with the PRAGMA set the main-thread rules depend on
 *   3. consume the marker     — BEFORE any startup mutation, so a crash during steps 4-8 cannot
 *                               leave a stale "was clean" claim for the next boot
 *   4. report a repair marker — only an explicit repair startup may run offline recovery
 *   5. migrations             — awaited before column patching
 *   6. column patching        — ALTER TABLE for databases from older builds
 *   7. data backfills         — supplied by the caller (see {@link SqliteLifecycleOptions})
 *   8. FTS5 init              — MUST be last: it needs every table and column the steps above add,
 *                               and it consumes the `wasClean` flag read in step 3
 *   9. planner statistics     — real startups only; the stats are process-independent
 *
 * SYNCHRONY: `start()` is async because step 5 genuinely awaits (resolving the migration folder,
 * materialising embedded SQL), and step 7 awaits paginated data backfills. Every atomic section
 * inside those steps stays synchronous — see
 * `transaction-atomicity-contract.test.ts` for why an `await` between BEGIN and COMMIT is unsound on
 * `bun:sqlite`. The shutdown methods are synchronous because their callers cannot await.
 *
 * HOT RELOAD: Bun `--hot` re-evaluates modules inside a live process, so `start()` can run twice.
 * The globalThis-pinned state below makes the second run report `isHotReload: true` and skip the
 * work that is process-independent (the FTS unclean-shutdown rebuild, planner statistics) while
 * never registering a second timer or exit handler. The state keys are unchanged from the original
 * implementation so a reload across this refactor still recognises its own state.
 */

import type { Database } from "bun:sqlite";
// `@server/db/connection` rather than `../connection`, deliberately: the dialect-inventory guard
// detects the connection module by import PATH, and its pattern does not recognise the `../connection`
// spelling that is available from inside this directory. Using it would have made the guard blind to
// the very import that reveals this file opens a local SQLite file — a silent hole in the ledger,
// which is worse than the mixed import style.
import { getDbPath, openDatabase } from "@server/db/connection";
import {
	checkIntegrity,
	createWalUpkeepTick,
	recoverWithCli,
	tryWalRecovery,
	WAL_UPKEEP_INTERVAL_MS,
	withDbRetry,
} from "../../lib/db-resilience";
import { hotOnce, hotSafe, hotTimer } from "../../lib/hot-safe";
import { acquireInstanceLock, releaseInstanceLock } from "../../lib/instance-lock";
import { logger } from "../../lib/logger";
import { reportStartupStep } from "../../lib/startup-status";
import { databaseUpgradeFailed } from "../../lib/startup-status/startup-problems";
import { ensureColumns } from "../ensure-columns";
import { consumeCleanShutdownState, ensureFts, markCleanShutdown } from "../fts";
import {
	abandonAutomaticRepair,
	clearPendingDatabaseRepair,
	clearPendingFtsRepair,
	MAX_AUTOMATIC_REPAIR_ATTEMPTS,
	readPendingDatabaseRepair,
	readPendingFtsRepair,
	recordAutomaticRepairAttempt,
	shouldAttemptAutomaticRepair,
} from "../integrity-state";
import { installRetryAttemptWait, uninstallRetryAttemptWait } from "../retry-attempt-wait";
import { runMigrations } from "../run-migrations";
import {
	requestPlannerStatistics,
	startWalCheckpointer,
	stopWalCheckpointerNow,
} from "../wal-checkpointer";
import { startWriteLockProbe, stopWriteLockProbe } from "../write-lock-probe-runtime";
import { SQLITE_BACKEND_ID } from "./backend-ids";
import { type CapabilityResult, notApplicable, supported, supportedVoid } from "./capability";
import type {
	DatabaseLifecyclePort,
	DatabaseRepairOutcome,
	DatabaseStartupReport,
	DatabaseStartupState,
} from "./lifecycle-port";
import type { BackgroundUpkeepPlan, DatabaseUpkeepPort } from "./maintenance-port";

/** Shared across `--hot` re-evaluations. Field names and key match the original implementation. */
interface SqliteLifecycleState {
	initialized: boolean;
	cleanMarked: boolean;
	sqlite: Database | undefined;
	walCheckpointTimer: ReturnType<typeof setInterval> | undefined;
}

const HOT_STATE_KEY = "narrafork.dbLifecycle";
const HOT_TIMER_KEY = "narrafork.walCheckpointTimer";
const HOT_EXIT_HANDLER_KEY = "narrafork.walExitHandler";
/** Long enough for the server to bind and answer the first page load first. */
const STARTUP_STATISTICS_DELAY_MS = 30_000;

export interface SqliteLifecycleOptions {
	/**
	 * Idempotent data backfills, run between column patching and FTS initialisation.
	 *
	 * Passed in rather than implemented here, and typed with `Database` on purpose: these are
	 * product-level data migrations written in SQLite SQL (legacy narrator status values, trait
	 * arrays, handle folding, the knowledge-base seed). They are NOT lifecycle, so hard-coding them
	 * into the adapter would make the lifecycle boundary meaningless — and typing them with the
	 * driver's handle keeps them out of the backend-independent port surface, where a `Database`
	 * parameter would leak `bun:sqlite` into every future backend's signature.
	 *
	 * The contract this adapter provides is only the POSITION in the sequence: after every column
	 * exists (step 6) and before the search indexes are built from the resulting rows (step 8).
	 * Awaited before startup completes. Transactions must stay synchronous; yielding between
	 * pages is allowed. Safe to re-run; required backfills must throw to prevent unsafe startup.
	 */
	readonly applyDataBackfills?: (connection: Database) => void | Promise<void>;
	/**
	 * Move WAL checkpoints off the main thread once background upkeep starts (see
	 * `db/wal-checkpointer.ts`): the main connection gets `wal_autocheckpoint = 0` and a worker
	 * thread checkpoints instead. The same thread refreshes the planner statistics; without it
	 * nobody does. Startup itself (migrations, backfills, FTS) keeps SQLite's
	 * autocheckpoint, so a large migration cannot grow the WAL before the thread exists.
	 *
	 * Off by default; the server turns it on outside tests. Tests that need it opt in.
	 */
	readonly backgroundCheckpoints?: boolean;
	/**
	 * New planner statistics are in the database. This adapter reloads them on its own connection;
	 * the caller replaces the other long-lived connections, which keep the ones they opened with.
	 */
	readonly onPlannerStatisticsChanged?: () => void;
}

export interface SqliteLifecycle extends DatabaseLifecyclePort, DatabaseUpkeepPort {
	/**
	 * The live connection.
	 *
	 * A getter, not a field: startup repair closes the handle and reopens it after
	 * `sqlite3 .recover` swaps the file, so anything that captured the pre-repair handle would be
	 * holding a closed connection to a replaced database.
	 *
	 * Throws before `start()` — a caller that reads this early would otherwise silently get
	 * `undefined` and fail much later with an unrelated message.
	 */
	readonly connection: Database;
	/** Install the periodic upkeep timer under hot-reload-safe ownership. Idempotent per process. */
	startBackgroundUpkeep(): CapabilityResult<BackgroundUpkeepPlan>;
}

export function createSqliteLifecycle(options: SqliteLifecycleOptions = {}): SqliteLifecycle {
	const state = hotSafe<SqliteLifecycleState>(HOT_STATE_KEY, () => ({
		initialized: false,
		cleanMarked: false,
		sqlite: undefined,
		walCheckpointTimer: undefined,
	}));

	function connection(): Database {
		const current = state.sqlite;
		if (!current) {
			throw new Error("SQLite lifecycle has not been started — no connection is open yet");
		}
		return current;
	}

	function acquireExclusiveAccess(): void {
		// Idempotent for this process (the lock recognises its own pid + boot session), so calling
		// this and then `start()` is safe.
		acquireInstanceLock(getDbPath());
	}

	/**
	 * Normal startup reads only a small marker, never scans or repairs the database. A finding
	 * (including one from an older build) is evidence of corruption, not permission to repair.
	 * An operator must opt into offline recovery on a real startup: each attempt can block port
	 * binding for a full `integrity_check`, `sqlite3 .recover` and a copy of the whole file.
	 */
	function runPendingRepair(isHotReload: boolean): DatabaseRepairOutcome {
		const dbPath = getDbPath();
		const pendingRepair = readPendingDatabaseRepair();
		if (!pendingRepair) return { kind: "not_flagged" };
		if (isHotReload) return { kind: "skipped", reason: "hot_reload" };

		if (pendingRepair.state === "unknown") {
			// An unreadable marker is not proof of corruption; its budget is treated as spent.
			logger.warn("Unreadable database integrity marker — run a manual integrity check");
			return { kind: "skipped", reason: "budget_spent" };
		}
		if (!shouldAttemptAutomaticRepair(pendingRepair)) {
			logger.error("Database is flagged as corrupt and requires manual recovery", {
				state: pendingRepair.state,
				attempts: pendingRepair.attempts,
				maxAttempts: MAX_AUTOMATIC_REPAIR_ATTEMPTS,
				detectedAt: pendingRepair.detectedAt,
				details: pendingRepair.details,
				hint: `sqlite3 "${dbPath}" ".recover" | sqlite3 "${dbPath}.manual"`,
			});
			return { kind: "skipped", reason: "budget_spent" };
		}

		if (process.env.NARRAFORK_DB_REPAIR !== "1") {
			logger.error("Database is flagged as corrupt — offline repair was not requested", {
				mode: pendingRepair.mode,
				detectedAt: pendingRepair.detectedAt,
				details: pendingRepair.details,
				hint: "Back up the database and restart with NARRAFORK_DB_REPAIR=1 to attempt offline recovery.",
			});
			return { kind: "skipped", reason: "not_requested" };
		}

		logger.error("Database was flagged as corrupt by a previous integrity check — repairing now", {
			mode: pendingRepair.mode,
			detectedAt: pendingRepair.detectedAt,
			details: pendingRepair.details,
			attempt: pendingRepair.attempts + 1,
			maxAttempts: MAX_AUTOMATIC_REPAIR_ATTEMPTS,
		});

		// Consume the attempt BEFORE running it: recoverWithCli can be killed by its own execSync
		// timeout or take the process down with it, and an attempt that never records itself is an
		// attempt that repeats forever.
		const { repair: attempted, write } = recordAutomaticRepairAttempt(pendingRepair);
		if (!write.ok) {
			logger.error("Failed to persist the repair attempt counter — skipping automatic repair", {
				error: write.error,
				hint: `sqlite3 "${dbPath}" ".recover" | sqlite3 "${dbPath}.manual"`,
			});
			return { kind: "skipped", reason: "attempt_counter_unwritable" };
		}

		const walOk = tryWalRecovery(connection());
		// Confirm with the authoritative full integrity_check: a WAL checkpoint alone may be enough,
		// and this runs only on the rare confirmed-corruption path, so the scan cost is justified.
		let repaired = walOk && checkIntegrity(connection()).ok;
		let via = "wal_checkpoint";
		if (repaired) {
			logger.info("Database recovered after WAL checkpoint");
		} else {
			logger.warn("WAL recovery insufficient, attempting CLI .recover");
			connection().close();
			const recovered = recoverWithCli(dbPath);
			state.sqlite = openDatabase();
			repaired = recovered && checkIntegrity(connection()).ok;
			via = "sqlite3_cli_recover";
			if (repaired) logger.info("Database recovered via sqlite3 CLI .recover");
		}

		if (repaired) {
			clearPendingDatabaseRepair();
			return { kind: "repaired", via };
		}
		if (attempted.attempts >= MAX_AUTOMATIC_REPAIR_ATTEMPTS) {
			abandonAutomaticRepair(attempted);
			logger.error("Automatic recovery failed and is now abandoned — manual repair needed", {
				attempts: attempted.attempts,
				hint: `sqlite3 "${dbPath}" ".recover" | sqlite3 "${dbPath}.manual"`,
			});
			return { kind: "failed", abandoned: true };
		}
		// Keep the marker pending, but a retry still requires an explicit repair startup.
		logger.error("Offline recovery failed — restart with NARRAFORK_DB_REPAIR=1 to retry", {
			attempts: attempted.attempts,
			maxAttempts: MAX_AUTOMATIC_REPAIR_ATTEMPTS,
			hint: `sqlite3 "${dbPath}" ".recover" | sqlite3 "${dbPath}.manual"`,
		});
		return { kind: "failed", abandoned: false };
	}

	async function start(): Promise<DatabaseStartupReport> {
		acquireExclusiveAccess();

		// Read the reload flag BEFORE anything marks this evaluation as initialised.
		const isHotReload = state.initialized;
		state.sqlite = openDatabase();
		state.cleanMarked = false;

		// Consume the previous process' marker before any startup mutation. If this process crashes
		// during migrations/backfills/FTS setup, the next startup must not reuse a stale marker.
		const { wasClean } = consumeCleanShutdownState(connection());

		const repair = runPendingRepair(isHotReload);

		let migrationSource: string;
		let migrationFolder: string;
		reportStartupStep({ key: "database" });
		try {
			const migrationResult = await runMigrations(connection());
			migrationSource = migrationResult.source;
			migrationFolder = migrationResult.folder;
			if (migrationResult.source === "embedded") {
				logger.info("Database migrated from embedded migration data", {
					migrationsFolder: migrationResult.folder,
				});
			}
		} catch (err) {
			logger.error("Database migration failed on startup", {
				error: String(err),
				stack: (err as Error)?.stack,
			});
			throw databaseUpgradeFailed(err);
		}
		// Column patches, backfills and an FTS rebuild can still take a while.
		reportStartupStep({ key: "database" });

		// Patch missing columns for databases created by older versions.
		ensureColumns(connection());

		await options.applyDataBackfills?.(connection());

		// FTS5 virtual tables and triggers — managed outside Drizzle (which cannot express FTS5).
		// Indexes the manual check found corrupt are rebuilt here; startup reads no index to
		// find out. The marker goes only once the rebuild has run, so a killed rebuild retries.
		const ftsRepair = isHotReload ? null : readPendingFtsRepair();
		ensureFts(connection(), {
			skipUncleanShutdownRebuild: isHotReload,
			// consumeCleanShutdownState already cleared the marker, so ensureFts cannot re-read it.
			wasClean,
			repairFtsTables: ftsRepair?.tables,
		});
		if (ftsRepair) clearPendingFtsRepair();
		state.initialized = true;

		// Refresh query-planner statistics once on a real startup (skip hot reloads — the stats are
		// process-independent and this avoids redundant work on every --hot cycle), on the background
		// database thread. Deferred past the port bind: it can read many indexes from disk, and the
		// statistics only help later queries.
		if (!isHotReload && options.backgroundCheckpoints) {
			setTimeout(() => requestPlannerStatistics("startup"), STARTUP_STATISTICS_DELAY_MS).unref();
		}

		// Guarantee the instance lock is released on process exit. Deliberately NOT the clean-shutdown
		// marker: this handler also fires after a crash, a forced process.exit(), or a degraded
		// graceful shutdown, and the marker asserts "teardown fully completed". Writing it here would
		// let the next startup skip unclean-shutdown handling even if the database state is unknown.
		if (hotOnce(HOT_EXIT_HANDLER_KEY)) {
			process.on("exit", () => {
				abandonWithoutCleanMarker();
			});
		}

		return {
			backendId: SQLITE_BACKEND_ID,
			startup: supported<DatabaseStartupState>({ wasClean, isHotReload }),
			migration: { source: migrationSource, detail: migrationFolder },
			repair: supported(repair),
		};
	}

	function stopUpkeepTimer(): void {
		if (state.walCheckpointTimer) {
			clearInterval(state.walCheckpointTimer);
			state.walCheckpointTimer = undefined;
		}
		// Backstop for paths that cannot await (exit handler, the sync shutdown tail). The graceful
		// shutdown already awaited the thread's exit before this runs. Also gives the main connection
		// its autocheckpoint back, so it is never left with no checkpointer at all.
		if (options.backgroundCheckpoints) {
			stopWriteLockProbe();
			uninstallRetryAttemptWait();
			stopWalCheckpointerNow();
		}
	}

	function finishCleanly(): CapabilityResult<void> {
		stopUpkeepTimer();
		const current = state.sqlite;
		try {
			if (!state.cleanMarked && current) {
				markCleanShutdown(current);
				state.cleanMarked = true;
			}
			return state.cleanMarked
				? supportedVoid()
				: notApplicable("no open SQLite connection to stamp the clean-shutdown marker on");
		} catch (err) {
			logger.warn("Failed to mark database clean shutdown", { error: String(err) });
			// A failed marker write is a real failure of a supported capability, not an absent
			// capability. Reported as unsupported would tell the caller "this engine has no such
			// concept", which is the opposite of what happened.
			return { supported: false, code: "notImplemented", reason: String(err) };
		} finally {
			releaseInstanceLock();
		}
	}

	function abandonWithoutCleanMarker(): void {
		stopUpkeepTimer();
		releaseInstanceLock();
	}

	/** SQLite reads the statistics with the schema; analyzing the schema table only reloads them. */
	function adoptPlannerStatistics(): void {
		withDbRetry(async () => state.sqlite?.run("ANALYZE sqlite_schema"), {
			label: "plannerStatistics.reload",
		}).catch((error: unknown) =>
			logger.warn("Main connection kept its old planner statistics", { error: String(error) }),
		);
		options.onPlannerStatisticsChanged?.();
	}

	function planBackgroundUpkeep(): CapabilityResult<BackgroundUpkeepPlan> {
		const current = state.sqlite;
		if (!current) {
			return notApplicable("SQLite upkeep needs an open connection; start() has not run");
		}
		const minutes = Math.round(WAL_UPKEEP_INTERVAL_MS / 60_000);
		return supported<BackgroundUpkeepPlan>({
			intervalMs: WAL_UPKEEP_INTERVAL_MS,
			tick: createWalUpkeepTick(
				current,
				options.backgroundCheckpoints
					? { checkpoint: false, refreshStatistics: requestPlannerStatistics }
					: {},
			),
			description: options.backgroundCheckpoints
				? `WAL checkpoints and planner statistics (every ${minutes * 6}m) on a background thread`
				: `WAL checkpoint every ${minutes}m`,
		});
	}

	function startBackgroundUpkeep(): CapabilityResult<BackgroundUpkeepPlan> {
		const plan = planBackgroundUpkeep();
		if (!plan.supported) return plan;
		// hotTimer clears the previous interval on Bun --hot reloads before creating a new one, so a
		// reload cannot accumulate duplicate checkpoint timers.
		state.walCheckpointTimer = hotTimer(HOT_TIMER_KEY, () =>
			setInterval(plan.value.tick, plan.value.intervalMs),
		);
		if (options.backgroundCheckpoints) {
			// Idempotent across --hot reloads: the running thread stays, and the PRAGMA is re-applied to
			// whichever connection start() opened this time.
			startWalCheckpointer({
				dbPath: getDbPath(),
				connection: () => state.sqlite,
				onStatisticsChanged: adoptPlannerStatistics,
			});
			// After a lock error, log how long the lock stayed held and whether a writer in this
			// process was busy meanwhile (db/write-lock-probe.ts). Server only, like the checkpointer.
			startWriteLockProbe(() => state.sqlite, getDbPath());
			// Retries after the first wait for the lock asynchronously, not on a frozen thread
			// (db/retry-attempt-wait.ts).
			installRetryAttemptWait(() => state.sqlite);
		}
		return plan;
	}

	return {
		backendId: SQLITE_BACKEND_ID,
		get connection() {
			return connection();
		},
		acquireExclusiveAccess,
		start,
		finishCleanly,
		abandonWithoutCleanMarker,
		planBackgroundUpkeep,
		startBackgroundUpkeep,
	};
}
