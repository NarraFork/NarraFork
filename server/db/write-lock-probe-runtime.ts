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
import {
	type DbLockVerdict,
	setDbLockContentionListener,
	setDbLockHolderSnapshotProvider,
	setDbLockVerdictProvider,
} from "../lib/db-busy";
import { logger } from "../lib/logger";
import { safeSpawn } from "../lib/spawn";
import {
	createWriteLockProbe,
	type DatabaseFileHolder,
	parseLsofHolders,
	type WriteLockProbe,
	type WriteLockProbeReport,
	type WriteLockProbeSnapshot,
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

/**
 * Who held the lock for a retry loop that is giving up (`lib/db-resilience.ts`), as long as the
 * probe sampled that loop's contention: the running probe's view so far, or a report that ended
 * while the loop ran with the lock still held (`still_held`). A report whose lock came free is
 * about an earlier lock: the loop kept failing on one the probe, cooling down, never sampled, so
 * that gives no verdict. When another program held it, the other processes are listed, running
 * `lsof` now if the probe has not yet. Undefined when there is no matching verdict.
 */
export async function lockVerdict(
	snapshot: WriteLockProbeSnapshot | undefined,
	holders: HolderLookup | undefined,
	lookUp: () => Promise<HolderLookup>,
	request: { readonly startedAgoMs: number },
): Promise<DbLockVerdict | undefined> {
	if (!snapshot || !snapshot.observedHeld) return undefined;
	let holder: DbLockVerdict["holder"];
	let heldMs: number;
	if (snapshot.state === "reported") {
		if (
			snapshot.outcome !== "still_held" ||
			snapshot.endedAgoMs > request.startedAgoMs ||
			snapshot.holder === "not_observed"
		)
			return undefined;
		holder = snapshot.holder;
		heldMs = snapshot.heldMs;
	} else {
		holder = snapshot.inProcessWriters.length > 0 ? "in_process_writer" : "outside_this_process";
		heldMs = snapshot.sampledMs;
	}
	const verdict = { holder, heldMs, inProcessWriters: [...snapshot.inProcessWriters] };
	if (holder !== "outside_this_process") return verdict;
	// Cached holders belong to the last report; a running probe's episode needs its own lookup.
	const lookup = (snapshot.state === "reported" ? holders : undefined) ?? (await lookUp());
	return lookup.status === "found"
		? {
				...verdict,
				processes: lookup.processes.map(({ pid, command }) => ({ pid, command })),
			}
		: verdict;
}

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
	setDbLockVerdictProvider((request) =>
		lockVerdict(
			state.probe.snapshot(),
			state.holders,
			() => findDatabaseFileHolders(dbPath),
			request,
		),
	);
}

export function stopWriteLockProbe(): void {
	setDbLockContentionListener(undefined);
	setDbLockHolderSnapshotProvider(undefined);
	setDbLockVerdictProvider(undefined);
	holder[HOT_KEY]?.probe.stop();
	holder[HOT_KEY] = undefined;
}
