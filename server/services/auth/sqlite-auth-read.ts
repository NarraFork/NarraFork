/**
 * SQLite authentication reads are admitted FIFO and executed as bounded point lookups on the
 * short-read Worker pool. Admission and execution share one deadline; reads never fall back.
 */
import { readQuery } from "@server/db/worker-read";
import { authReadAdmission, type AuthReadOptions } from "@server/lib/auth-read-admission";
import { sqliteLockCode } from "@server/lib/db-worker/failure";

/**
 * How long a read keeps trying while the database file is locked. Another connection's ordinary
 * write never blocks a read (WAL), but a lock on the whole file or a WAL recovery does, and every
 * request starts with one of these reads: without a retry, a short one fails the whole UI.
 */
export const AUTH_READ_LOCK_BUDGET_MS = 2_000;
const AUTH_READ_LOCK_RETRY_MS = 100;

export async function authRead<T>(
	query: Parameters<typeof readQuery<T>>[0],
	options: AuthReadOptions & { maxRows?: number } = {},
): Promise<T[]> {
	const retryUntil = Math.min(
		options.deadlineAt ?? Number.POSITIVE_INFINITY,
		Date.now() + AUTH_READ_LOCK_BUDGET_MS,
	);
	for (;;) {
		try {
			return await authReadOnce(query, options);
		} catch (error) {
			if (sqliteLockCode(error) === undefined || options.signal?.aborted) throw error;
			if (Date.now() + AUTH_READ_LOCK_RETRY_MS >= retryUntil) throw error;
			await Bun.sleep(AUTH_READ_LOCK_RETRY_MS);
		}
	}
}

function authReadOnce<T>(
	query: Parameters<typeof readQuery<T>>[0],
	{ signal, deadlineAt, maxRows = 1 }: AuthReadOptions & { maxRows?: number },
): Promise<T[]> {
	return authReadAdmission.run(
		(context) =>
			readQuery(query, {
				executionPolicy: "worker-required",
				diagnosticSource: "auth.session",
				shortRead: true,
				maxRows,
				signal: context.signal,
				timeoutMs: context.timeoutMs,
			}),
		{ signal, deadlineAt },
	);
}
