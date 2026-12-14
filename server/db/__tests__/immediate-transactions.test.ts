/**
 * Write transactions on the main database default to BEGIN IMMEDIATE.
 *
 * The race these tests pin down is the main source of "database is locked" in production: a
 * deferred transaction reads, another connection commits, and the first write then fails with
 * SQLITE_BUSY_SNAPSHOT without ever consulting busy_timeout. Each test drives that interleaving
 * deterministically by committing from a second connection inside the transaction callback.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { openDatabase } from "../connection";
import {
	installImmediateTransactionDefault,
	withImmediateDrizzleTransactions,
} from "../immediate-transactions";

let dir: string;
let path: string;
let main: Database;
let other: Database;

function openPair(install: boolean): void {
	main = new Database(path);
	main.run("PRAGMA journal_mode = WAL");
	main.run("PRAGMA busy_timeout = 20");
	if (install) installImmediateTransactionDefault(main);
	main.run("CREATE TABLE t (id INTEGER PRIMARY KEY, v INTEGER NOT NULL)");
	main.run("INSERT INTO t VALUES (1, 0)");
	other = new Database(path);
	other.run("PRAGMA busy_timeout = 20");
}

/** Commit from the second connection; report whether it got through. */
function otherWrite(): "committed" | "blocked" {
	try {
		other.run("UPDATE t SET v = v + 1 WHERE id = 1");
		return "committed";
	} catch (error) {
		expect((error as { code?: string }).code).toStartWith("SQLITE_BUSY");
		return "blocked";
	}
}

function readValue(): number {
	return (main.query("SELECT v FROM t WHERE id = 1").get() as { v: number }).v;
}

beforeEach(() => {
	dir = mkdtempSync(resolve(tmpdir(), "narrafork-immediate-tx-"));
	path = resolve(dir, "test.db");
});

afterEach(() => {
	other?.close();
	main?.close();
	rmSync(dir, { recursive: true, force: true });
});

describe("native transactions", () => {
	test("baseline: a deferred read-then-write section fails on another connection's commit", () => {
		openPair(false);
		const tx = main.transaction(() => {
			readValue();
			expect(otherWrite()).toBe("committed");
			main.run("UPDATE t SET v = v + 10 WHERE id = 1");
		});
		expect(() => tx()).toThrow(/locked/);
		expect(readValue()).toBe(1);
	});

	test("default call runs IMMEDIATE: the section keeps its lock and commits", () => {
		openPair(true);
		const tx = main.transaction(() => {
			readValue();
			expect(otherWrite()).toBe("blocked");
			main.run("UPDATE t SET v = v + 10 WHERE id = 1");
		});
		tx();
		expect(readValue()).toBe(10);
	});

	test("explicit .deferred() is still deferred", () => {
		openPair(true);
		const tx = main.transaction(() => {
			readValue();
			expect(otherWrite()).toBe("committed");
			main.run("UPDATE t SET v = v + 10 WHERE id = 1");
		});
		expect(() => tx.deferred()).toThrow(/locked/);
	});

	test("nested transactions stay savepoints and roll back alone", () => {
		openPair(true);
		const outer = main.transaction(() => {
			main.run("UPDATE t SET v = 5 WHERE id = 1");
			const inner = main.transaction(() => {
				main.run("UPDATE t SET v = 99 WHERE id = 1");
				throw new Error("inner");
			});
			expect(() => inner()).toThrow("inner");
			expect(main.inTransaction).toBe(true);
		});
		outer();
		expect(readValue()).toBe(5);
	});

	test("installing twice keeps one wrapper and arguments pass through", () => {
		openPair(true);
		installImmediateTransactionDefault(main);
		const tx = main.transaction((value: number) => {
			main.run("UPDATE t SET v = ? WHERE id = 1", [value]);
			return value * 2;
		});
		expect(tx(21)).toBe(42);
		expect(readValue()).toBe(21);
	});

	test("openDatabase() installs the IMMEDIATE default", () => {
		main = openDatabase(path);
		main.run("CREATE TABLE t (id INTEGER PRIMARY KEY, v INTEGER NOT NULL)");
		main.run("INSERT INTO t VALUES (1, 0)");
		other = new Database(path);
		other.run("PRAGMA busy_timeout = 20");
		const tx = main.transaction(() => {
			readValue();
			expect(otherWrite()).toBe("blocked");
			main.run("UPDATE t SET v = v + 10 WHERE id = 1");
		});
		tx();
		expect(readValue()).toBe(10);
	});
});

describe("Drizzle transactions", () => {
	test("db.transaction defaults to IMMEDIATE", () => {
		openPair(true);
		const db = withImmediateDrizzleTransactions(drizzle({ client: main }));
		db.transaction((tx) => {
			tx.get(sql`SELECT v FROM t WHERE id = 1`);
			expect(otherWrite()).toBe("blocked");
			tx.run(sql`UPDATE t SET v = v + 10 WHERE id = 1`);
		});
		expect(readValue()).toBe(10);
	});

	test("an explicit behavior wins", () => {
		openPair(true);
		const db = withImmediateDrizzleTransactions(drizzle({ client: main }));
		let thrown: unknown;
		try {
			db.transaction(
				(tx) => {
					tx.get(sql`SELECT v FROM t WHERE id = 1`);
					expect(otherWrite()).toBe("committed");
					tx.run(sql`UPDATE t SET v = v + 10 WHERE id = 1`);
				},
				{ behavior: "deferred" },
			);
		} catch (error) {
			thrown = error;
		}
		// Drizzle wraps a raw `tx.run` failure; the SQLite error is its cause.
		const cause = (thrown as { cause?: unknown } | undefined)?.cause ?? thrown;
		expect((cause as { code?: string } | undefined)?.code).toBe("SQLITE_BUSY_SNAPSHOT");
	});

	test("nested tx.transaction is a savepoint", () => {
		openPair(true);
		const db = withImmediateDrizzleTransactions(drizzle({ client: main }));
		db.transaction((tx) => {
			tx.run(sql`UPDATE t SET v = 5 WHERE id = 1`);
			expect(() =>
				tx.transaction((inner) => {
					inner.run(sql`UPDATE t SET v = 99 WHERE id = 1`);
					throw new Error("inner");
				}),
			).toThrow("inner");
		});
		expect(readValue()).toBe(5);
	});
});
