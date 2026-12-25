/**
 * The lock diagnostics an admin copies from Settings > Storage: what the probe and the retry
 * loops recorded, with nothing read from the database.
 */
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	recordDbBusyGiveUp,
	resetDbBusyGiveUpsForTests,
	setDbLockHolderSnapshotProvider,
} from "../lib/db-busy";
import { databaseFileFacts, databaseLockDiagnostics } from "./database-lock-diagnostics";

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

test("the file facts answer while another connection holds the write lock", async () => {
	const root = mkdtempSync(join(tmpdir(), "nf-lock-facts-"));
	const path = join(root, "test.db");
	const main = new Database(path);
	const other = new Database(path);
	try {
		main.run("PRAGMA journal_mode = WAL");
		main.run("CREATE TABLE t (v INTEGER)");
		other.run("BEGIN IMMEDIATE");
		const facts = await databaseFileFacts(main, path);
		expect(facts.journalMode).toBe("wal");
		expect(facts.walBytes).toBeGreaterThan(0);
		expect(facts.otherProcesses).not.toBeNull();
	} finally {
		other.close();
		main.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("a journal mode that cannot be read is reported as its SQLite code", async () => {
	const locked = {
		query: () => {
			throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
		},
	} as unknown as Database;
	expect(await databaseFileFacts(locked, "/nowhere/test.db")).toMatchObject({
		journalMode: "SQLITE_BUSY",
		walBytes: null,
	});
});
