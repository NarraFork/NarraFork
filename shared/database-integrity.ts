export type DatabaseIntegrityMode = "quick" | "full";

/** Snapshot of the current or most recent admin-requested SQLite check. Times are epoch ms. */
export interface DatabaseIntegrityState {
	status:
		| "idle"
		| "running"
		| "cancelling"
		| "cancelled"
		| "ok"
		| "corrupt"
		| "unavailable"
		| "unsupported";
	id: string | null;
	mode: DatabaseIntegrityMode | null;
	startedAt: number | null;
	finishedAt: number | null;
	details: string | null;
	repair: "fts" | "database" | "manual" | "verify" | null;
}

export const unsupportedDatabaseIntegrityState: DatabaseIntegrityState = {
	status: "unsupported",
	id: null,
	mode: null,
	startedAt: null,
	finishedAt: null,
	details: null,
	repair: null,
};
