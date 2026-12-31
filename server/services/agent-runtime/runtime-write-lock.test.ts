/**
 * runtime-write-lock.test.ts — runtime write sections hold the write lock from BEGIN.
 *
 * Several worker threads keep their own writable connection to the main database (prefix
 * snapshots, token recalculation). A section that reads, checks, then writes inside a DEFERRED
 * transaction must upgrade its read snapshot at the first write, and SQLite refuses that at once
 * — "database is locked" (SQLITE_BUSY_SNAPSHOT), no busy wait — when such a connection committed
 * in between. Parallel Agent calls surfaced it as "Subagent error: database is locked".
 *
 * IMMEDIATE takes the write lock at BEGIN, so no other connection's commit can land between the
 * section's read and its write; another writer waits instead.
 */

import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { sql } from "drizzle-orm";
import { db, sqlite } from "../../db";
import { getDbLockErrorStats, resetDbLockErrorStatsForTests } from "../../lib/db-busy";
import { runAtomicWrite } from "./runtime-write";

const TABLE = "runtime_write_lock_probe";
let other: Database;

beforeAll(() => {
	sqlite.run(`CREATE TABLE IF NOT EXISTS ${TABLE} (x INTEGER)`);
	sqlite.run(`DELETE FROM ${TABLE}`);
	other = new Database(sqlite.filename);
	other.run("PRAGMA busy_timeout = 0");
});

afterAll(() => {
	other.close();
	sqlite.run(`DROP TABLE IF EXISTS ${TABLE}`);
});

describe("runAtomicWrite", () => {
	it("keeps another connection's commit out from between its read and its write", () => {
		let otherError: unknown;
		runAtomicWrite(db, "test.lockProbe", (tx) => {
			tx.get(sql.raw(`SELECT count(*) FROM ${TABLE}`));
			try {
				other.run(`INSERT INTO ${TABLE} VALUES (1)`);
			} catch (error) {
				otherError = error;
			}
			tx.run(sql.raw(`INSERT INTO ${TABLE} VALUES (2)`));
		});
		expect((otherError as { code?: string } | undefined)?.code).toBe("SQLITE_BUSY");
		expect(sqlite.query(`SELECT x FROM ${TABLE}`).all()).toEqual([{ x: 2 }]);
	});

	it("names the operation in the lock diagnostics, where a release build's stack cannot", () => {
		resetDbLockErrorStatsForTests();
		other.run("BEGIN IMMEDIATE");
		try {
			expect(() => runAtomicWrite(db, "test.namedWrite", () => {})).toThrow("database is locked");
		} finally {
			other.run("ROLLBACK");
		}
		expect(getDbLockErrorStats()).toMatchObject([
			{ source: "transaction", site: "test.namedWrite", code: "SQLITE_BUSY", count: 1 },
		]);
		resetDbLockErrorStatsForTests();
	});

	it("the deferred shape it replaced fails at once on such a commit", () => {
		let thrown: unknown;
		const started = performance.now();
		try {
			// Main-database transactions now default to IMMEDIATE (db/immediate-transactions.ts);
			// ask for the old DEFERRED shape explicitly to show what it did.
			db.transaction(
				(tx) => {
					tx.get(sql.raw(`SELECT count(*) FROM ${TABLE}`));
					other.run(`INSERT INTO ${TABLE} VALUES (3)`);
					tx.run(sql.raw(`INSERT INTO ${TABLE} VALUES (4)`));
				},
				{ behavior: "deferred" },
			);
		} catch (error) {
			thrown = error;
		}
		// Drizzle wraps a raw `tx.run` failure; the SQLite error is its cause.
		const sqliteError = (thrown as { cause?: unknown } | undefined)?.cause ?? thrown;
		expect((sqliteError as { code?: string } | undefined)?.code).toBe("SQLITE_BUSY_SNAPSHOT");
		// No busy wait: the connection's busy_timeout is never consulted for an upgrade.
		expect(performance.now() - started).toBeLessThan(200);
	});
});
