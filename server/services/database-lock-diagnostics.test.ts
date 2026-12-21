/**
 * The lock diagnostics an admin copies from Settings > Storage: what the probe and the retry
 * loops recorded, with nothing read from the database.
 */
import { afterEach, expect, test } from "bun:test";
import {
	recordDbBusyGiveUp,
	resetDbBusyGiveUpsForTests,
	setDbLockHolderSnapshotProvider,
} from "../lib/db-busy";
import { databaseLockDiagnostics } from "./database-lock-diagnostics";

afterEach(() => {
	resetDbBusyGiveUpsForTests();
	setDbLockHolderSnapshotProvider(undefined);
});

test("collects the probe's view and the give-ups, newest first", () => {
	setDbLockHolderSnapshotProvider(() => ({ state: "reported", holder: "outside_this_process" }));
	for (let i = 0; i < 25; i++)
		recordDbBusyGiveUp({
			at: i,
			operation: `op${i}`,
			attempts: 30,
			elapsedMs: 30_000,
			budgetMs: 30_000,
			code: "SQLITE_BUSY",
		});
	const diagnostics = databaseLockDiagnostics("sqlite", 1_000);
	expect(diagnostics).toMatchObject({
		generatedAt: 1_000,
		backend: "sqlite",
		pid: process.pid,
		busyTimeoutMs: { firstAttempt: 250, retryAttempt: 20 },
		probe: { state: "reported", holder: "outside_this_process" },
	});
	// Only the newest 20 are kept.
	expect(diagnostics.recentGiveUps.map((g) => g.operation)).toEqual(
		Array.from({ length: 20 }, (_, i) => `op${24 - i}`),
	);
});

test("with no probe the view is null, not missing; PostgreSQL has no SQLite waits", () => {
	const diagnostics = databaseLockDiagnostics("postgres");
	expect(diagnostics.probe).toBeNull();
	expect(diagnostics.busyTimeoutMs).toBeNull();
});
