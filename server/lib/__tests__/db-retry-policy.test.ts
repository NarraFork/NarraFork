/**
 * The lock-retry policy of `withDbRetry`: exponential backoff with jitter against a time
 * budget, ending in a typed `DbBusyError` (`DB_BUSY`) instead of the driver error.
 *
 * Every timing test runs on an injected clock whose `sleep` only advances a counter, so the
 * schedule is exact and the tests take no wall time. One test at the end drives real SQLite
 * contention from a second connection to show the default budget absorbs a lock held for a
 * while, through Drizzle's error wrapper.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serializeCatalogErrorMessage } from "@shared/error-catalog";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { integer, sqliteTable } from "drizzle-orm/sqlite-core";
import {
	installImmediateTransactionDefault,
	withImmediateDrizzleTransactions,
} from "../../db/immediate-transactions";
import { installRetryAttemptWait, uninstallRetryAttemptWait } from "../../db/retry-attempt-wait";
import {
	currentDbRetryScope,
	DbBusyError,
	getRecentDbBusyGiveUps,
	resetDbBusyGiveUpsForTests,
	setDbLockHolderSnapshotProvider,
	setDbLockVerdictProvider,
} from "../db-busy";
import {
	type DbRetryClock,
	type DbRetryPolicy,
	DEFAULT_DB_RETRY_POLICY,
	nextDbRetryDelay,
	RUN_DB_RETRY_POLICY,
	runDbRetryPolicy,
	setDbRetryDefaultsForTests,
	withDbRetry,
	withRunDbRetry,
} from "../db-resilience";
import { logger } from "../logger";

/** A clock whose sleeps advance time instantly and are recorded. */
function fakeClock(random = () => 0.5) {
	const state = { now: 0, sleeps: [] as number[] };
	const clock: DbRetryClock = {
		now: () => state.now,
		sleep: async (ms, signal) => {
			signal?.throwIfAborted();
			state.sleeps.push(ms);
			state.now += ms;
		},
		random,
	};
	return { clock, state };
}

function busy(code = "SQLITE_BUSY"): Error {
	return Object.assign(new Error("database is locked"), { code });
}

/** Drizzle 0.45's shape: the statement in the message, the driver error on `cause`. */
function drizzleWrapped(cause: unknown): Error {
	return new Error("Failed query: begin immediate\nparams: ", { cause });
}

function quietLogs() {
	const warn = spyOn(logger, "warn").mockImplementation(() => {});
	const error = spyOn(logger, "error").mockImplementation(() => {});
	return {
		warn,
		error,
		restore() {
			warn.mockRestore();
			error.mockRestore();
		},
	};
}

describe("nextDbRetryDelay", () => {
	const policy: DbRetryPolicy = { budgetMs: 8_000, baseDelayMs: 25, maxDelayMs: 1_000 };

	test("doubles the ceiling per attempt and keeps between half and all of it", () => {
		expect([1, 2, 3, 4, 5, 6].map((a) => nextDbRetryDelay(a, policy, () => 0))).toEqual([
			13, 25, 50, 100, 200, 400,
		]);
		expect([1, 2, 3, 4, 5, 6].map((a) => nextDbRetryDelay(a, policy, () => 0.999999))).toEqual([
			25, 50, 100, 200, 400, 800,
		]);
	});

	test("caps every wait at maxDelayMs, also for very large attempt numbers", () => {
		for (const attempt of [7, 8, 20, 1_000]) {
			const low = nextDbRetryDelay(attempt, policy, () => 0);
			const high = nextDbRetryDelay(attempt, policy, () => 0.999999);
			expect(low).toBe(500);
			expect(high).toBe(1_000);
		}
	});

	test("clamps a random source outside [0, 1)", () => {
		expect(nextDbRetryDelay(3, policy, () => -5)).toBe(50);
		expect(nextDbRetryDelay(3, policy, () => 7)).toBe(100);
	});
});

describe("withDbRetry lock budget", () => {
	test("keeps retrying until the next wait would pass the budget, then throws DB_BUSY", async () => {
		const logs = quietLogs();
		const { clock, state } = fakeClock(() => 0.5);
		let attempts = 0;
		try {
			const outcome = await withDbRetry(
				async () => {
					attempts++;
					throw busy();
				},
				{ label: "test.write", clock },
			).catch((error: unknown) => error);

			expect(outcome).toBeInstanceOf(DbBusyError);
			const failure = outcome as DbBusyError;
			expect(failure.code).toBe("DB_BUSY");
			expect(failure.statusCode).toBe(503);
			expect(failure.messageCode).toBe("DB_BUSY");
			expect(failure.operation).toBe("test.write");
			expect(failure.sqliteCode).toBe("SQLITE_BUSY");
			expect(failure.message).not.toContain("locked");
			expect((failure.cause as Error).message).toBe("database is locked");

			// 0.5 jitter: 3/4 of each ceiling (25, 50, …, 1000 capped).
			expect(state.sleeps).toEqual([
				19, 38, 75, 150, 300, 600, 750, 750, 750, 750, 750, 750, 750, 750, 750,
			]);
			const total = state.sleeps.reduce((sum, ms) => sum + ms, 0);
			expect(total).toBeLessThanOrEqual(DEFAULT_DB_RETRY_POLICY.budgetMs);
			// One more wait would have passed the budget.
			expect(total + 750).toBeGreaterThan(DEFAULT_DB_RETRY_POLICY.budgetMs);
			expect(attempts).toBe(state.sleeps.length + 1);
			expect(failure.attempts).toBe(attempts);
			expect(failure.elapsedMs).toBe(total);

			expect(logs.warn).toHaveBeenCalledTimes(attempts - 1);
			expect(logs.error).toHaveBeenCalledTimes(1);
			expect(logs.error.mock.calls[0][0]).toBe("Database operation gave up on lock contention");
			expect(logs.error.mock.calls[0][1]).toMatchObject({
				operation: "test.write",
				attempt: attempts,
				code: "SQLITE_BUSY",
				elapsedMs: total,
				budgetMs: 8_000,
			});
		} finally {
			logs.restore();
		}
	});

	test("time spent inside an attempt counts against the budget", async () => {
		const logs = quietLogs();
		const { clock, state } = fakeClock(() => 0);
		let attempts = 0;
		try {
			const outcome = await withDbRetry(
				async () => {
					attempts++;
					// Each attempt blocked 250 ms in busy_timeout before failing.
					state.now += 250;
					throw busy();
				},
				{ clock, policy: { budgetMs: 1_000, baseDelayMs: 25, maxDelayMs: 1_000 } },
			).catch((error: unknown) => error);
			expect(outcome).toBeInstanceOf(DbBusyError);
			expect(state.now).toBeLessThanOrEqual(1_000 + 250);
			expect(attempts).toBe(4);
		} finally {
			logs.restore();
		}
	});

	test("a wait that wakes past the budget starts no further attempt", async () => {
		const logs = quietLogs();
		const { clock, state } = fakeClock(() => 0);
		// Synchronous SQLite work on the same thread held the timer: a 13 ms wait woke 5 s later.
		clock.sleep = async (ms) => {
			state.sleeps.push(ms);
			state.now += 5_000;
		};
		let attempts = 0;
		try {
			const outcome = await withDbRetry(
				async () => {
					attempts++;
					throw busy();
				},
				{ clock, policy: { budgetMs: 1_000, baseDelayMs: 25, maxDelayMs: 1_000 } },
			).catch((error: unknown) => error);
			expect(outcome).toBeInstanceOf(DbBusyError);
			expect(outcome).toMatchObject({ attempts: 1, elapsedMs: 5_000, sqliteCode: "SQLITE_BUSY" });
			expect(attempts).toBe(1);
			expect(state.sleeps).toEqual([13]);
			expect(logs.error.mock.calls.at(-1)?.[1]).toMatchObject({
				attempt: 1,
				elapsedMs: 5_000,
				budgetMs: 1_000,
				lateWakeMs: 4_987,
			});
		} finally {
			logs.restore();
		}
	});

	test("succeeds as soon as the lock is gone and runs each attempt in a retry scope", async () => {
		const logs = quietLogs();
		const { clock, state } = fakeClock();
		const scopes: Array<{ operation: string; attempt: number } | undefined> = [];
		try {
			const result = await withDbRetry(
				async () => {
					scopes.push(currentDbRetryScope());
					if (scopes.length < 4) throw busy("SQLITE_BUSY_SNAPSHOT");
					return "saved";
				},
				{ label: "test.save", clock },
			);
			expect(result).toBe("saved");
			expect(state.sleeps).toHaveLength(3);
			expect(scopes).toEqual([1, 2, 3, 4].map((attempt) => ({ operation: "test.save", attempt })));
			expect(currentDbRetryScope()).toBeUndefined();
		} finally {
			logs.restore();
		}
	});

	test.each(["SQLITE_BUSY", "SQLITE_BUSY_SNAPSHOT", "SQLITE_BUSY_TIMEOUT", "SQLITE_LOCKED"])(
		"retries a Drizzle-wrapped %s by its cause's code",
		async (code) => {
			const logs = quietLogs();
			const { clock } = fakeClock();
			let attempts = 0;
			try {
				const result = await withDbRetry(
					async () => {
						if (++attempts === 1) throw drizzleWrapped(busy(code));
						return attempts;
					},
					{ clock, retryLegacyMessages: false },
				);
				expect(result).toBe(2);
				expect(logs.warn.mock.calls[0][1]).toMatchObject({ code });
			} finally {
				logs.restore();
			}
		},
	);

	test.each(["SQLITE_CORRUPT", "SQLITE_NOTADB"])(
		"%s alerts without retrying or exposing the query",
		async (code) => {
			const logs = quietLogs();
			const failure = drizzleWrapped(Object.assign(new Error("sensitive"), { code }));
			try {
				await expect(
					withDbRetry(async () => {
						throw failure;
					}),
				).rejects.toBe(failure);
				expect(logs.error).toHaveBeenCalledTimes(1);
				expect(logs.error.mock.calls[0][0]).toContain("manual integrity check");
				expect(logs.error.mock.calls[0][1]).toMatchObject({ code });
				expect(JSON.stringify(logs.error.mock.calls)).not.toContain("sensitive");
			} finally {
				logs.restore();
			}
		},
	);
	test("a wrapped non-lock failure is thrown at once, unchanged", async () => {
		const logs = quietLogs();
		const { clock, state } = fakeClock();
		const failure = drizzleWrapped(
			Object.assign(new Error("UNIQUE constraint failed"), { code: "SQLITE_CONSTRAINT_UNIQUE" }),
		);
		let attempts = 0;
		try {
			await expect(
				withDbRetry(
					async () => {
						attempts++;
						throw failure;
					},
					{ clock },
				),
			).rejects.toBe(failure);
			expect(attempts).toBe(1);
			expect(state.sleeps).toEqual([]);
		} finally {
			logs.restore();
		}
	});

	test("legacy driver text without a code is retried only when allowed", async () => {
		const logs = quietLogs();
		try {
			for (const retryLegacyMessages of [true, false]) {
				const { clock } = fakeClock();
				let attempts = 0;
				const outcome = await withDbRetry(
					async () => {
						if (++attempts === 1) throw new Error("database is locked");
						return "ok";
					},
					{ clock, retryLegacyMessages },
				).catch((error: unknown) => error);
				if (retryLegacyMessages) expect(outcome).toBe("ok");
				else expect((outcome as Error).message).toBe("database is locked");
				expect(attempts).toBe(retryLegacyMessages ? 2 : 1);
			}
		} finally {
			logs.restore();
		}
	});

	test("an inner DbBusyError is not retried again by an outer retry", async () => {
		const logs = quietLogs();
		const { clock, state } = fakeClock();
		const inner = new DbBusyError({ operation: "inner", attempts: 12, elapsedMs: 7_900 });
		let attempts = 0;
		try {
			await expect(
				withDbRetry(
					async () => {
						attempts++;
						throw inner;
					},
					{ clock },
				),
			).rejects.toBe(inner);
			expect(attempts).toBe(1);
			expect(state.sleeps).toEqual([]);
		} finally {
			logs.restore();
		}
	});

	test("abort during a wait ends the retry with the abort reason", async () => {
		const logs = quietLogs();
		const controller = new AbortController();
		const { state } = fakeClock();
		const clock: DbRetryClock = {
			now: () => state.now,
			sleep: async (_ms, signal) => {
				controller.abort(new Error("cancelled"));
				signal?.throwIfAborted();
			},
			random: () => 0,
		};
		let attempts = 0;
		try {
			await expect(
				withDbRetry(
					async () => {
						attempts++;
						throw busy();
					},
					{ clock, signal: controller.signal },
				),
			).rejects.toThrow("cancelled");
			expect(attempts).toBe(1);
		} finally {
			logs.restore();
		}
	});

	test("the typed error serializes to a catalog error with no driver text", () => {
		const error = new DbBusyError({
			operation: "insertMessageRef",
			sqliteCode: "SQLITE_BUSY",
			cause: drizzleWrapped(busy()),
		});
		const stored = JSON.parse(serializeCatalogErrorMessage(error));
		expect(stored).toEqual({
			type: "catalog_error",
			error: error.message,
			messageCode: "DB_BUSY",
			messageParams: {},
		});
		expect(JSON.stringify(stored)).not.toContain("locked");
		expect(JSON.stringify(stored)).not.toContain("Failed query");
	});
});

describe("withDbRetry against real contention", () => {
	const roots: string[] = [];
	afterEach(() => {
		for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	});

	test("a lock another connection holds for a while is waited out, not shown", async () => {
		const root = mkdtempSync(join(tmpdir(), "db-retry-budget-"));
		roots.push(root);
		const path = join(root, "test.db");
		const main = installImmediateTransactionDefault(new Database(path));
		main.run("PRAGMA journal_mode = WAL");
		main.run("PRAGMA busy_timeout = 0");
		main.run("CREATE TABLE t (id INTEGER PRIMARY KEY, v INTEGER NOT NULL)");
		main.run("INSERT INTO t VALUES (1, 0)");
		const other = new Database(path);
		other.run("PRAGMA busy_timeout = 0");
		const db = withImmediateDrizzleTransactions(drizzle({ client: main }));
		const logs = quietLogs();

		other.run("BEGIN IMMEDIATE");
		const release = setTimeout(() => other.run("COMMIT"), 300);
		let attempts = 0;
		try {
			await withDbRetry(
				async () => {
					attempts++;
					db.transaction((tx) => {
						tx.run(sql`UPDATE t SET v = v + 1 WHERE id = 1`);
					});
				},
				{ label: "test.contended" },
			);
			expect(attempts).toBeGreaterThan(1);
			expect(main.query("SELECT v FROM t WHERE id = 1").get()).toEqual({ v: 1 });
			// Every failed attempt was Drizzle's wrapper around the driver's lock code.
			for (const call of logs.warn.mock.calls) {
				if (call[0] === "Database operation retrying")
					expect(call[1]).toMatchObject({ code: "SQLITE_BUSY" });
			}
		} finally {
			clearTimeout(release);
			if (other.inTransaction) other.run("COMMIT");
			logs.restore();
			main.close();
			other.close();
		}
	});
});

describe("writes an agent run waits on", () => {
	afterEach(() => {
		setDbRetryDefaultsForTests(null);
		setDbLockHolderSnapshotProvider(undefined);
	});

	test("withRunDbRetry keeps trying for the run budget, past the 8 s of an ordinary write", async () => {
		expect(RUN_DB_RETRY_POLICY.budgetMs).toBeGreaterThan(DEFAULT_DB_RETRY_POLICY.budgetMs);
		expect(runDbRetryPolicy()).toBe(RUN_DB_RETRY_POLICY);
		const { clock, state } = fakeClock();
		setDbRetryDefaultsForTests({ clock });
		const logs = quietLogs();
		try {
			let attempts = 0;
			const result = await withRunDbRetry("bumpNarratorMessageVersions", () => {
				// Locked until 20 s in: an ordinary write would have given up at 8 s.
				attempts++;
				if (state.now < 20_000) throw busy();
				return "stored";
			});
			expect(result).toBe("stored");
			expect(state.now).toBeGreaterThanOrEqual(20_000);
			expect(attempts).toBeGreaterThan(10);
		} finally {
			logs.restore();
		}
	});

	test("the give-up log carries the write-lock probe's verdict", async () => {
		const { clock } = fakeClock();
		setDbRetryDefaultsForTests({ clock });
		setDbLockHolderSnapshotProvider(() => ({
			state: "reported",
			holder: "outside_this_process",
			heldMs: 30_000,
		}));
		const logs = quietLogs();
		try {
			const error = await withRunDbRetry("updateMessageUsage", () => {
				throw busy();
			}).catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(DbBusyError);
			const gaveUp = logs.error.mock.calls.find(
				([message]) => message === "Database operation gave up on lock contention",
			);
			expect(gaveUp?.[1]).toMatchObject({
				operation: "updateMessageUsage",
				budgetMs: RUN_DB_RETRY_POLICY.budgetMs,
				lockHolder: { holder: "outside_this_process", heldMs: 30_000 },
			});
		} finally {
			logs.restore();
		}
	});

	test("a give-up names who held the lock in the error and keeps it for the diagnostics", async () => {
		const { clock } = fakeClock();
		setDbRetryDefaultsForTests({ clock });
		resetDbBusyGiveUpsForTests();
		setDbLockVerdictProvider(async () => ({
			holder: "outside_this_process",
			heldMs: 30_000,
			inProcessWriters: [],
			processes: [{ pid: 4242, command: "rsync" }],
		}));
		const logs = quietLogs();
		try {
			const error = await withRunDbRetry("updateMessageUsage", () => {
				throw busy();
			}).catch((e: unknown) => e);
			expect(error).toBeInstanceOf(DbBusyError);
			expect(error).toMatchObject({
				code: "DB_BUSY",
				statusCode: 503,
				messageCode: "DB_BUSY_HELD_BY_PROGRAMS",
				messageParams: { seconds: 30, programs: "rsync (pid 4242)" },
			});
			expect((error as Error).message).toContain("rsync (pid 4242)");
			expect(getRecentDbBusyGiveUps()).toMatchObject([
				{
					operation: "updateMessageUsage",
					budgetMs: RUN_DB_RETRY_POLICY.budgetMs,
					code: "SQLITE_BUSY",
					lockHolder: { holder: "outside_this_process", heldMs: 30_000 },
				},
			]);
		} finally {
			logs.restore();
			setDbLockVerdictProvider(undefined);
			resetDbBusyGiveUpsForTests();
		}
	});

	test("with no verdict the error stays the plain DB_BUSY sentence", async () => {
		const { clock } = fakeClock();
		setDbRetryDefaultsForTests({ clock });
		setDbLockVerdictProvider(async () => {
			throw new Error("probe failed");
		});
		const logs = quietLogs();
		try {
			const error = await withRunDbRetry("x", () => {
				throw busy();
			}).catch((e: unknown) => e);
			expect(error).toMatchObject({ messageCode: "DB_BUSY" });
		} finally {
			logs.restore();
			setDbLockVerdictProvider(undefined);
			resetDbBusyGiveUpsForTests();
		}
	});

	test("a query builder is refused: it would run after the attempt's short lock wait", async () => {
		const client = new Database(":memory:");
		const db = drizzle({ client });
		const t = sqliteTable("t", { v: integer("v") });
		try {
			db.run(sql`CREATE TABLE t (v INTEGER)`);
			await expect(withRunDbRetry("lazyWrite", () => db.update(t).set({ v: 2 }))).rejects.toThrow(
				TypeError,
			);
			await withRunDbRetry("write", () => db.insert(t).values({ v: 1 }).run());
			expect(db.select().from(t).all()).toEqual([{ v: 1 }]);
		} finally {
			client.close();
		}
	});

	test("a policy set for tests also shortens the run budget", async () => {
		const policy: DbRetryPolicy = { budgetMs: 100, baseDelayMs: 10, maxDelayMs: 50 };
		const { clock } = fakeClock();
		setDbRetryDefaultsForTests({ clock, policy });
		expect(runDbRetryPolicy()).toBe(policy);
		const logs = quietLogs();
		try {
			await expect(
				withRunDbRetry("x", () => {
					throw busy();
				}),
			).rejects.toBeInstanceOf(DbBusyError);
		} finally {
			logs.restore();
		}
	});
});

describe("withRunDbRetry against real contention", () => {
	test("a lock held well past busy_timeout is waited out", async () => {
		const root = mkdtempSync(join(tmpdir(), "db-run-retry-"));
		const path = join(root, "test.db");
		const main = installImmediateTransactionDefault(new Database(path));
		const other = new Database(path);
		const logs = quietLogs();
		try {
			main.run("PRAGMA journal_mode = WAL");
			main.run("PRAGMA busy_timeout = 50");
			main.run("CREATE TABLE versions (id TEXT PRIMARY KEY, v INTEGER NOT NULL)");
			main.run("INSERT INTO versions VALUES ('n', 0)");
			other.run("BEGIN IMMEDIATE");
			setTimeout(() => other.run("COMMIT"), 400);
			await withRunDbRetry("bumpNarratorMessageVersions", () =>
				main.transaction(() => main.run("UPDATE versions SET v = v + 1 WHERE id = 'n'"))(),
			);
			// One unit, retried until it committed once.
			expect((main.query("SELECT v FROM versions").get() as { v: number }).v).toBe(1);
		} finally {
			logs.restore();
			if (other.inTransaction) other.run("COMMIT");
			other.close();
			main.close();
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("lock waits of retry attempts", () => {
	afterEach(() => {
		uninstallRetryAttemptWait();
		setDbRetryDefaultsForTests(null);
	});

	test("attempts after the first run with the short busy_timeout, restored after each", async () => {
		const db = new Database(":memory:");
		db.run("PRAGMA busy_timeout = 250");
		const timeout = () => (db.query("PRAGMA busy_timeout").get() as { timeout: number }).timeout;
		installRetryAttemptWait(() => db);
		const { clock } = fakeClock();
		setDbRetryDefaultsForTests({ clock });
		const seen: number[] = [];
		const logs = quietLogs();
		try {
			await withRunDbRetry("x", () => {
				seen.push(timeout());
				if (seen.length < 3) throw busy();
			});
			expect(seen).toEqual([250, 20, 20]);
			expect(timeout()).toBe(250);
		} finally {
			logs.restore();
			db.close();
		}
	});

	test("after an attempt awaits, other code sees the connection's own wait again", async () => {
		const db = new Database(":memory:");
		db.run("PRAGMA busy_timeout = 250");
		const timeout = () => (db.query("PRAGMA busy_timeout").get() as { timeout: number }).timeout;
		installRetryAttemptWait(() => db);
		const { clock } = fakeClock();
		setDbRetryDefaultsForTests({ clock });
		let attempts = 0;
		let afterAwait = -1;
		const logs = quietLogs();
		try {
			await withDbRetry(async () => {
				attempts++;
				if (attempts === 1) throw busy();
				await Promise.resolve();
				afterAwait = timeout();
			});
			expect(afterAwait).toBe(250);
		} finally {
			logs.restore();
			db.close();
		}
	});
});
