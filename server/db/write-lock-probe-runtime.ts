/**
 * The server's write-lock probe (`write-lock-probe.ts`) on the main connection, wired to the
 * lock-error notices of `lib/db-busy.ts` and to the log.
 *
 * Started with background upkeep (`backend/sqlite-lifecycle.ts`), so it runs in the server only,
 * once startup is done, and stops with it.
 */
import type { Database } from "bun:sqlite";
import { setDbLockContentionListener } from "../lib/db-busy";
import { logger } from "../lib/logger";
import {
	createWriteLockProbe,
	type WriteLockProbe,
	type WriteLockProbeReport,
} from "./write-lock-probe";

/** Kept across `--hot` re-evaluations, so a reload stops the probe it replaces. */
const HOT_KEY = Symbol.for("narrafork.writeLockProbe");
const holder = globalThis as { [HOT_KEY]?: WriteLockProbe };

/** One log line per probe. A lock already free at the first sample is only a debug line. */
export function logWriteLockProbe(report: WriteLockProbeReport): void {
	const data = { ...report, triggers: [...report.triggers], pid: process.pid };
	if (report.outcome === "unavailable" || report.outcome === "failed")
		logger.warn("Database write lock probe ended without a result", data);
	else if (!report.observedHeld) logger.debug("Database write lock was free when probed", data);
	else logger.warn("Database write lock held by another connection", data);
}

export function startWriteLockProbe(connection: () => Database | undefined): void {
	holder[HOT_KEY]?.stop();
	const probe = createWriteLockProbe({ connection, report: logWriteLockProbe });
	holder[HOT_KEY] = probe;
	setDbLockContentionListener((operation) => probe.notice(operation));
}

export function stopWriteLockProbe(): void {
	setDbLockContentionListener(undefined);
	holder[HOT_KEY]?.stop();
	holder[HOT_KEY] = undefined;
}
