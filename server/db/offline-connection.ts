import { acquireInstanceLock } from "../lib/instance-lock";
import { InstanceLockedError } from "../lib/startup-status/startup-problems";
import { getDbPath, openDatabase } from "./connection";

/** A live NarraFork service holds the data directory, so an offline writer must not start. */
export class LiveServiceHoldsDatabaseError extends Error {
	constructor(
		readonly pid: number,
		dbPath: string,
		detail: string,
	) {
		super(
			`Refusing to write ${dbPath}: a running NarraFork service (pid ${pid}) holds its instance ` +
				`lock. Stop the service first, then re-run.\n${detail}`,
		);
		this.name = "LiveServiceHoldsDatabaseError";
	}
}

/**
 * The writable main-DB connection for an operator CLI that runs OUTSIDE the server process
 * (`db:migrate`, `server/scripts/repair-plugin-authority.ts`).
 *
 * It takes the data directory's instance lock first — the same lock the server takes before any
 * database work (`lib/instance-lock.ts`) — so the script refuses while a live service holds it,
 * and no service can start while the script writes. The lock is released by the lock module's
 * process-exit handler. A stale or unverifiable lock is cleared exactly as at server startup, and
 * `NARRAFORK_FORCE_UNLOCK=1` takes over a live one, as it does for the server.
 */
export function openOfflineDatabase(dbPath = getDbPath()): ReturnType<typeof openDatabase> {
	try {
		acquireInstanceLock(dbPath);
	} catch (error) {
		if (error instanceof InstanceLockedError)
			throw new LiveServiceHoldsDatabaseError(error.pid, dbPath, error.problem.detail ?? "");
		throw error;
	}
	return openDatabase(dbPath);
}
