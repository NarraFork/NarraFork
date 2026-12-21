/**
 * The server's write-lock probe (`write-lock-probe.ts`) on the main connection, wired to the
 * lock-error notices of `lib/db-busy.ts` and to the log.
 *
 * Started with background upkeep (`backend/sqlite-lifecycle.ts`), so it runs in the server only,
 * once startup is done, and stops with it.
 *
 * When the probe finds the lock held with no writer of this process busy, the holder is another
 * process. On Linux and macOS this then asks `lsof` which processes have the database files open
 * and logs their pids and command names (never their arguments), so a second server, a `sqlite3`
 * shell or a backup or sync tool shows up by name. Windows has no such tool on every machine; the
 * report says so instead.
 */
import type { Database } from "bun:sqlite";
import { setDbLockContentionListener, setDbLockHolderSnapshotProvider } from "../lib/db-busy";
import { logger } from "../lib/logger";
import { safeSpawn } from "../lib/spawn";
import {
	createWriteLockProbe,
	type DatabaseFileHolder,
	parseLsofHolders,
	type WriteLockProbe,
	type WriteLockProbeReport,
} from "./write-lock-probe";

/** Kept across `--hot` re-evaluations, so a reload stops the probe it replaces. */
const HOT_KEY = Symbol.for("narrafork.writeLockProbe");
const holder = globalThis as { [HOT_KEY]?: ProbeState };

interface ProbeState {
	probe: WriteLockProbe;
	holders: HolderLookup | undefined;
}

const LSOF_TIMEOUT_MS = 3_000;
const LSOF_MAX_OUTPUT_BYTES = 64 * 1024;

export type HolderLookup =
	| { readonly status: "found"; readonly processes: readonly DatabaseFileHolder[] }
	| { readonly status: "not_supported" | "unavailable" };

/** Processes other than this one with the database or its WAL files open. Never throws. */
export async function findDatabaseFileHolders(dbPath: string): Promise<HolderLookup> {
	if (process.platform === "win32") return { status: "not_supported" };
	try {
		const result = await safeSpawn({
			cmd: ["lsof", "-F", "pc", "--", dbPath, `${dbPath}-wal`, `${dbPath}-shm`],
			timeout: LSOF_TIMEOUT_MS,
			maxOutputBytes: LSOF_MAX_OUTPUT_BYTES,
		});
		// lsof exits 1 when some of the files are open nowhere; its output is still valid.
		if (result.terminationReason) return { status: "unavailable" };
		return { status: "found", processes: parseLsofHolders(result.stdout, process.pid) };
	} catch {
		// No lsof on this machine.
		return { status: "unavailable" };
	}
}

/** One log line per probe. A lock already free at the first sample is only a debug line. */
export function logWriteLockProbe(report: WriteLockProbeReport, holders?: HolderLookup): void {
	const data = {
		...report,
		triggers: [...report.triggers],
		pid: process.pid,
		...(holders ? { otherProcesses: holders } : {}),
	};
	if (report.outcome === "unavailable" || report.outcome === "failed")
		logger.warn("Database write lock probe ended without a result", data);
	else if (!report.observedHeld) logger.debug("Database write lock was free when probed", data);
	else logger.warn("Database write lock held by another connection", data);
}

export function startWriteLockProbe(connection: () => Database | undefined, dbPath: string): void {
	holder[HOT_KEY]?.probe.stop();
	const state: ProbeState = {
		probe: createWriteLockProbe({
			connection,
			report: (report) => {
				state.holders = undefined;
				if (report.holder !== "outside_this_process") {
					logWriteLockProbe(report);
					return;
				}
				void findDatabaseFileHolders(dbPath).then((holders) => {
					state.holders = holders;
					logWriteLockProbe(report, holders);
				});
			},
		}),
		holders: undefined,
	};
	holder[HOT_KEY] = state;
	setDbLockContentionListener((operation) => state.probe.notice(operation));
	setDbLockHolderSnapshotProvider(() => {
		const snapshot = state.probe.snapshot();
		if (!snapshot) return undefined;
		return { ...snapshot, ...(state.holders ? { otherProcesses: state.holders } : {}) };
	});
}

export function stopWriteLockProbe(): void {
	setDbLockContentionListener(undefined);
	setDbLockHolderSnapshotProvider(undefined);
	holder[HOT_KEY]?.probe.stop();
	holder[HOT_KEY] = undefined;
}
