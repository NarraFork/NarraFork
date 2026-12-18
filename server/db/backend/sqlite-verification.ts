/**
 * The SQLite implementation of {@link DatabaseVerificationPort}.
 *
 * SQLite can be verified, but only OUT OF PROCESS. `PRAGMA quick_check` / `integrity_check` read
 * every page and `bun:sqlite` is synchronous, so an in-process scan stalls all HTTP/WS/agent traffic
 * for its whole duration (measured: 77s on a 5.3 GB file). The probe therefore runs in a read-only
 * subprocess (`integrity-probe-worker.ts`), which can neither write nor take the write lock.
 *
 * Manual admission, cancellation, the output cap and verdict bookkeeping stay in
 * `integrity-check.ts` with the hot-reload-safe owner. There is no scan deadline.
 *
 * The reason this is a capability at all: on a server-managed engine the honest answer is
 * `notApplicable` — that engine verifies itself on its own schedule and an operator owns the backup
 * policy. A stub probe that always answered "ok" would silently retire the entire
 * corruption-detection path while looking perfectly healthy.
 */

import { SQLITE_BACKEND_ID } from "./backend-ids";
import { type CapabilityResult, supported } from "./capability";
import type { DatabaseVerificationPort } from "./lifecycle-port";

export function createSqliteVerification(): DatabaseVerificationPort {
	return {
		backendId: SQLITE_BACKEND_ID,
		outOfBandProbe(): CapabilityResult<{ description: string; readOnly: boolean }> {
			return supported({
				description: "read-only integrity probe subprocess",
				readOnly: true,
			});
		},
	};
}

/** Shared by manual checks. The capability itself is stateless. */
export const sqliteVerificationPort: DatabaseVerificationPort = createSqliteVerification();
