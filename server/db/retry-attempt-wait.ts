/**
 * The short lock wait a `withDbRetry` attempt after the first runs with on the main connection.
 *
 * WHY
 * ---
 * bun:sqlite runs every statement synchronously on the JS thread, and a statement that meets a
 * held write lock waits there for up to `busy_timeout` (250 ms, `db/connection.ts`) with the whole
 * server frozen. That wait is right for a write with no retry: it rides out most short locks. In a
 * retry loop it is waste: the first attempt already waited the full 250 ms and found the lock
 * still held, and the loop's own backoff waits asynchronously. Before this, a lock held for the
 * whole 30 s run budget froze the server for 250 ms on each of about 35 attempts.
 *
 * So `withDbRetry` (`lib/db-resilience.ts`) runs the synchronous part of attempt 2 and later with
 * {@link RETRY_ATTEMPT_BUSY_TIMEOUT_MS}, and puts the previous value back right after. A lock that
 * comes free during a short wait is still taken; a longer one goes back to the async backoff.
 *
 * Installed with background upkeep (`backend/sqlite-lifecycle.ts`), like the write-lock probe:
 * in the server only. Worker threads have no main connection and keep their own waits.
 */
import { setDbRetryAttemptWait } from "../lib/db-busy";
import { logger } from "../lib/logger";

/** `busy_timeout` for a retry attempt's synchronous part. */
export const RETRY_ATTEMPT_BUSY_TIMEOUT_MS = 20;

/** The two calls this needs; a bun:sqlite `Database` has them. */
export interface BusyTimeoutConnection {
	query(sql: string): { get(): unknown };
	run(sql: string): unknown;
}

/**
 * Set `busy_timeout` to `ms` and return the undo, or undefined when the connection already waits
 * that little. The undo runs at most once and never throws.
 */
export function shortenBusyTimeout(
	connection: BusyTimeoutConnection,
	ms: number = RETRY_ATTEMPT_BUSY_TIMEOUT_MS,
): (() => void) | undefined {
	const row = connection.query("PRAGMA busy_timeout").get() as { timeout?: unknown } | null;
	const previous = row?.timeout;
	if (typeof previous !== "number" || !Number.isSafeInteger(previous) || previous <= ms)
		return undefined;
	connection.run(`PRAGMA busy_timeout = ${ms}`);
	let restored = false;
	return () => {
		if (restored) return;
		restored = true;
		try {
			connection.run(`PRAGMA busy_timeout = ${previous}`);
		} catch (error) {
			// A closed connection needs no wait back; anything else would leave writes without one.
			logger.warn("Could not restore the main connection's busy_timeout", {
				error: error instanceof Error ? error.name : typeof error,
				busyTimeoutMs: previous,
			});
		}
	};
}

/** Use the short wait on `connection` (the main one, or undefined while closed) from now on. */
export function installRetryAttemptWait(connection: () => BusyTimeoutConnection | undefined): void {
	setDbRetryAttemptWait(() => {
		const current = connection();
		return current ? shortenBusyTimeout(current) : undefined;
	});
}

export function uninstallRetryAttemptWait(): void {
	setDbRetryAttemptWait(undefined);
}
