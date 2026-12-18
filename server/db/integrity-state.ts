/**
 * Persistent "this database needs repair" marker.
 *
 * A manual integrity check records corruption here rather than repairing a live database:
 * `recoverWithCli` closes the connection and swaps files on disk. Store the marker outside
 * the database because the latter may be unreadable. A later manual check can clear it.
 *
 * Normal startup only reports the finding, regardless of state:
 *   pending  Confirmed corruption. Offline recovery is available only on an explicit
 *            NARRAFORK_DB_REPAIR=1 startup and within {@link MAX_AUTOMATIC_REPAIR_ATTEMPTS}.
 *   manual   Recovery budget spent or unknown. Requires repair by hand.
 *   unknown  Unreadable marker. Not evidence of corruption; never attempt recovery.
 *
 * Attempts are persisted BEFORE each repair attempt so a crash or a CLI timeout during recovery
 * still consumes budget. Without that, a repair that reliably times out retried forever.
 */

import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { getNarraforkPath } from "../lib/narrafork-home";
import type { IntegrityProbeMode } from "./integrity-protocol";

/**
 * How many times startup may run the blocking automatic recovery for one finding.
 *
 * Deliberately tiny: `tryWalRecovery` + full `integrity_check` + `recoverWithCli` are synchronous
 * and run before `Bun.serve()` binds the port, and each `recoverWithCli` call copies the whole
 * database aside. Two attempts bound both the downtime and the disk growth.
 */
export const MAX_AUTOMATIC_REPAIR_ATTEMPTS = 2;

export type DatabaseRepairState = "pending" | "manual" | "unknown";

export interface PendingDatabaseRepair {
	mode: IntegrityProbeMode;
	details: string;
	detectedAt: string;
	state: DatabaseRepairState;
	/** Completed (or started-and-aborted) automatic repair attempts for this finding. */
	attempts: number;
	lastAttemptAt: string | null;
}

/** Callers may omit the bookkeeping fields; they default to a fresh `pending` finding. */
export type PendingDatabaseRepairInput = Pick<
	PendingDatabaseRepair,
	"mode" | "details" | "detectedAt"
> &
	Partial<Pick<PendingDatabaseRepair, "state" | "attempts" | "lastAttemptAt">>;

/** Marker writes never throw: losing the marker must not lose the corruption report. */
export interface MarkerWriteResult {
	ok: boolean;
	error?: string;
}

function statePath(): string {
	return getNarraforkPath("db-integrity-state.json");
}

function normalizeState(value: unknown): DatabaseRepairState {
	// Legacy markers lack a state field. Unrecognised states must not grant repair eligibility.
	if (value === undefined || value === "pending") return "pending";
	return value === "manual" ? "manual" : "unknown";
}

function normalizeAttempts(value: unknown): number {
	const parsed = Number(value);
	if (!Number.isFinite(parsed) || parsed <= 0) return 0;
	return Math.floor(parsed);
}

function normalize(input: PendingDatabaseRepairInput): PendingDatabaseRepair {
	return {
		mode: input.mode === "full" ? "full" : "quick",
		details: String(input.details ?? ""),
		detectedAt: String(input.detectedAt ?? ""),
		state: normalizeState(input.state),
		attempts: normalizeAttempts(input.attempts),
		lastAttemptAt: input.lastAttemptAt ? String(input.lastAttemptAt) : null,
	};
}

/** Read the pending-repair marker, or null when the database is not flagged. */
export function readPendingDatabaseRepair(): PendingDatabaseRepair | null {
	const path = statePath();
	if (!existsSync(path)) return null;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<PendingDatabaseRepair>;
		// Only a real legacy finding may default to pending. A partial object or bad counter
		// must not turn into a fresh repair budget, even during an explicit repair startup.
		if (
			(parsed?.mode !== "quick" && parsed?.mode !== "full") ||
			typeof parsed.details !== "string" ||
			typeof parsed.detectedAt !== "string" ||
			(parsed.attempts !== undefined &&
				(!Number.isSafeInteger(parsed.attempts) || parsed.attempts < 0))
		) {
			throw new Error("Invalid integrity marker");
		}
		return normalize(parsed as PendingDatabaseRepairInput);
	} catch {
		// A malformed marker is not evidence of corruption. Ask for a new manual check.
		return {
			mode: "quick",
			details: "unreadable integrity marker",
			detectedAt: "",
			state: "unknown",
			attempts: 0,
			lastAttemptAt: null,
		};
	}
}

/**
 * Write the marker atomically (temp file + rename) and never throw.
 *
 * Both properties matter: a direct overwrite killed mid-write leaves truncated JSON, and a throw
 * here used to abort the caller before it could log the corruption it had just confirmed.
 */
export function writePendingDatabaseRepair(input: PendingDatabaseRepairInput): MarkerWriteResult {
	return writeMarker(statePath(), normalize(input));
}

function writeMarker(path: string, value: unknown): MarkerWriteResult {
	const tempPath = `${path}.tmp.${process.pid}.${Date.now()}`;
	try {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
		renameSync(tempPath, path);
		return { ok: true };
	} catch (err) {
		try {
			if (existsSync(tempPath)) unlinkSync(tempPath);
		} catch {
			// best effort
		}
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}
}

function removeMarker(path: string): void {
	if (!existsSync(path)) return;
	try {
		unlinkSync(path);
	} catch {
		// Best effort: startup may see a stale finding if removal fails.
	}
}

export function clearPendingDatabaseRepair(): void {
	removeMarker(statePath());
}

/** Marker eligibility only. Startup must separately require the operator's explicit opt-in. */
export function shouldAttemptAutomaticRepair(repair: PendingDatabaseRepair): boolean {
	return repair.state === "pending" && repair.attempts < MAX_AUTOMATIC_REPAIR_ATTEMPTS;
}

/** Consume one attempt from the budget. Persisted before the repair runs, so crashes still count. */
export function recordAutomaticRepairAttempt(repair: PendingDatabaseRepair): {
	repair: PendingDatabaseRepair;
	write: MarkerWriteResult;
} {
	const next: PendingDatabaseRepair = {
		...repair,
		attempts: repair.attempts + 1,
		lastAttemptAt: new Date().toISOString(),
	};
	return { repair: next, write: writePendingDatabaseRepair(next) };
}

/** Stop automatic repair for this finding; the database stays flagged for a human. */
export function abandonAutomaticRepair(repair: PendingDatabaseRepair): {
	repair: PendingDatabaseRepair;
	write: MarkerWriteResult;
} {
	const next: PendingDatabaseRepair = { ...repair, state: "manual" };
	return { repair: next, write: writePendingDatabaseRepair(next) };
}

export type CorruptionRecordAction =
	/** Marker written (or replaced) — the finding is persisted, not a request to repair. */
	| "recorded"
	/** Existing marker left untouched: the finding is already pending or requires manual repair. */
	| "kept"
	/** Nothing could be persisted. The caller must still log the finding. */
	| "failed";

/**
 * Persist a corruption finding, idempotently.
 *
 * Re-detecting the same corruption must not reset the attempt budget or flip a `manual` marker
 * back to `pending` — that is exactly how the old code turned one bad database into an endless
 * "block startup for minutes, fail, copy the database aside, repeat" loop.
 */
export function recordCorruptionFinding(
	finding: Pick<PendingDatabaseRepair, "mode" | "details" | "detectedAt">,
): { action: CorruptionRecordAction; state: DatabaseRepairState; error?: string } {
	const existing = readPendingDatabaseRepair();
	if (existing && (existing.state === "pending" || existing.state === "manual")) {
		// Preserve the strongest evidence across manual rechecks without renewing the budget.
		if (existing.mode === "quick" && finding.mode === "full") {
			const write = writePendingDatabaseRepair({ ...existing, ...finding });
			if (!write.ok) return { action: "failed", state: existing.state, error: write.error };
			return { action: "recorded", state: existing.state };
		}
		return { action: "kept", state: existing.state };
	}
	// An unreadable or unrecognised marker cannot tell us how much budget was spent.
	// Treat it as exhausted rather than granting a fresh round of recovery attempts.
	if (existing?.state === "unknown") {
		const write = writePendingDatabaseRepair({
			...finding,
			state: "manual",
			attempts: MAX_AUTOMATIC_REPAIR_ATTEMPTS,
		});
		if (!write.ok) return { action: "failed", state: "manual", error: write.error };
		return { action: "recorded", state: "manual" };
	}
	const write = writePendingDatabaseRepair({
		...finding,
		state: "pending",
		attempts: existing?.attempts ?? 0,
	});
	if (!write.ok) return { action: "failed", state: "pending", error: write.error };
	return { action: "recorded", state: "pending" };
}

/**
 * Search indexes a manual check found corrupt, rebuilt on the next startup.
 *
 * Apart from the database marker on purpose: an index is rebuilt from the rows it indexes (the
 * block index is emptied and refilled by a background job), which needs no recovery budget,
 * while a database finding runs `recoverWithCli` over the whole file.
 */
export interface PendingFtsRepair {
	tables: string[];
	details: string;
	detectedAt: string;
}

function ftsRepairPath(): string {
	return getNarraforkPath("fts-repair.json");
}

/** The indexes owed a rebuild, or null. An unreadable marker counts as none. */
export function readPendingFtsRepair(): PendingFtsRepair | null {
	const path = ftsRepairPath();
	if (!existsSync(path)) return null;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<PendingFtsRepair>;
		const tables = Array.isArray(parsed?.tables)
			? parsed.tables.filter((table): table is string => typeof table === "string")
			: [];
		if (tables.length === 0) return null;
		return {
			tables,
			details: String(parsed.details ?? ""),
			detectedAt: String(parsed.detectedAt ?? ""),
		};
	} catch {
		return null;
	}
}

/** Queue indexes for a rebuild, adding to any already queued. */
export function recordFtsRepair(repair: PendingFtsRepair): MarkerWriteResult {
	const queued = readPendingFtsRepair();
	const tables = [...new Set([...(queued?.tables ?? []), ...repair.tables])];
	return writeMarker(ftsRepairPath(), { ...repair, tables });
}

export function clearPendingFtsRepair(): void {
	removeMarker(ftsRepairPath());
}
