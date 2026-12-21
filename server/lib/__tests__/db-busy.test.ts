/**
 * `DB_BUSY` and the record of lock errors that no retry loop handles.
 *
 * The record must say where the lock happened (call site, code, wait) and must never carry the
 * driver text, the statement or its parameters. It skips errors inside a `withDbRetry` attempt,
 * which that loop logs itself, and it counts one failure once even when several layers see it.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ERROR_CATALOG } from "@shared/error-catalog";
import { installImmediateTransactionDefault } from "../../db/immediate-transactions";
import {
	DB_LOCK_LOG_INTERVAL_MS,
	dbBundleFramesFromStack,
	DbBusyError,
	dbBusyErrorFrom,
	dbCallSiteFromStack,
	getDbLockErrorStats,
	recordDbLockError,
	resetDbLockErrorStatsForTests,
	runAtDbSite,
	runInDbRetryScope,
	setDbLockContentionListener,
} from "../db-busy";
import { withDbRetry } from "../db-resilience";
import { sqliteLockCode, UNCODED_LOCK_ERROR } from "../db-worker/failure";
import { logger } from "../logger";

const PRIVATE = "SELECT secret FROM private_table WHERE token = 'private-bind'";

function busy(code = "SQLITE_BUSY", stack?: string): Error {
	const error = Object.assign(new Error(`database is locked: ${PRIVATE}`), { code });
	if (stack) error.stack = stack;
	return error;
}

const STACK = [
	"SQLiteError: database is locked",
	"    at run (native)",
	"    at /repo/node_modules/drizzle-orm/sqlite-core/session.js:40:10",
	"    at observingLockErrors (/repo/server/db/immediate-transactions.ts:57:10)",
	"    at updateStatus (/repo/server/services/narrator-service.ts:812:7)",
	"    at handler (/repo/server/routes/narrators.ts:90:3)",
].join("\n");

let warn: ReturnType<typeof spyOn>;
beforeEach(() => {
	resetDbLockErrorStatsForTests();
	warn = spyOn(logger, "warn").mockImplementation(() => {});
});
afterEach(() => {
	warn.mockRestore();
	resetDbLockErrorStatsForTests();
	setDbLockContentionListener(undefined);
});

describe("sqliteLockCode", () => {
	test("reads the code through Drizzle's wrapper and ignores non-lock codes", () => {
		const wrapped = new Error("Failed query: begin immediate\nparams: ", {
			cause: busy("SQLITE_BUSY_SNAPSHOT"),
		});
		expect(sqliteLockCode(wrapped)).toBe("SQLITE_BUSY_SNAPSHOT");
		expect(sqliteLockCode(busy("SQLITE_LOCKED_SHAREDCACHE"))).toBe("SQLITE_LOCKED_SHAREDCACHE");
		expect(sqliteLockCode(busy("SQLITE_CONSTRAINT"), { legacyMessages: true })).toBeUndefined();
		expect(sqliteLockCode(new DbBusyError(), { legacyMessages: true })).toBeUndefined();
		expect(sqliteLockCode(null)).toBeUndefined();
	});

	test("accepts uncoded driver text only when asked, and never from a query dump", () => {
		expect(sqliteLockCode(new Error("database is locked"))).toBeUndefined();
		expect(sqliteLockCode(new Error("database is locked"), { legacyMessages: true })).toBe(
			UNCODED_LOCK_ERROR,
		);
		expect(
			sqliteLockCode(new Error("Failed query: SELECT 'database is locked'"), {
				legacyMessages: true,
			}),
		).toBeUndefined();
	});
});

describe("dbCallSiteFromStack", () => {
	test("skips driver, Drizzle and transaction plumbing to the first caller in the repository", () => {
		expect(dbCallSiteFromStack(STACK)).toBe("server/services/narrator-service.ts:812");
	});

	test("normalizes Windows paths and refuses anything that is not repository source", () => {
		expect(dbCallSiteFromStack("Error\n    at f (C:\\work\\nf\\server\\lib\\x.ts:3:1)")).toBe(
			"server/lib/x.ts:3",
		);
		expect(dbCallSiteFromStack("Error\n    at f (/$bunfs/root/narrafork:1:2)")).toBe("unknown");
		expect(dbCallSiteFromStack(undefined)).toBe("unknown");
	});
});

describe("DbBusyError", () => {
	test("is a 503 catalog error whose text is the catalog sentence", () => {
		const cause = busy();
		const error = new DbBusyError({ operation: "/private/path", cause });
		expect(error.statusCode).toBe(503);
		expect(error.code).toBe("DB_BUSY");
		expect(error.messageCode).toBe("DB_BUSY");
		expect(error.message).toBe(ERROR_CATALOG.DB_BUSY.en);
		expect(error.operation).toBe("db_operation");
		expect(error.cause).toBe(cause);
		expect(Object.keys(error)).not.toContain("cause");
	});

	test("the probe's verdict picks the wording; the behaviour code stays DB_BUSY", () => {
		const held = (lockHolder: ConstructorParameters<typeof DbBusyError>[0]) =>
			new DbBusyError(lockHolder);
		const programs = held({
			lockHolder: {
				holder: "outside_this_process",
				heldMs: 31_400,
				inProcessWriters: [],
				processes: [
					{ pid: 11, command: "rsync" },
					{ pid: 12, command: "narrafork" },
				],
			},
		});
		expect(programs).toMatchObject({
			code: "DB_BUSY",
			statusCode: 503,
			messageCode: "DB_BUSY_HELD_BY_PROGRAMS",
			messageParams: { seconds: 31, programs: "rsync (pid 11), narrafork (pid 12)" },
		});
		expect(programs.message).toContain("about 31 s");
		expect(
			held({
				lockHolder: { holder: "outside_this_process", heldMs: 1_240, inProcessWriters: [] },
			}),
		).toMatchObject({ messageCode: "DB_BUSY_HELD_OUTSIDE", messageParams: { seconds: 1.2 } });
		expect(
			held({
				lockHolder: {
					holder: "in_process_writer",
					heldMs: 9_000,
					inProcessWriters: ["token-recalculation"],
				},
			}),
		).toMatchObject({
			messageCode: "DB_BUSY_HELD_IN_PROCESS",
			messageParams: { seconds: 9, writers: "token-recalculation" },
		});
	});

	test("dbBusyErrorFrom passes a DbBusyError through and wraps only lock errors", () => {
		const typed = new DbBusyError();
		expect(dbBusyErrorFrom(typed, "http")).toBe(typed);
		expect(dbBusyErrorFrom(new Error("outer", { cause: typed }), "http")).toBe(typed);
		expect(dbBusyErrorFrom(new Error("boom"), "http")).toBeUndefined();
		expect(dbBusyErrorFrom(busy("SQLITE_IOERR"), "http")).toBeUndefined();
		const raw = busy("SQLITE_BUSY_SNAPSHOT");
		const wrapped = dbBusyErrorFrom(raw, "agent_loop");
		expect(wrapped).toBeInstanceOf(DbBusyError);
		expect(wrapped?.sqliteCode).toBe("SQLITE_BUSY_SNAPSHOT");
		expect(wrapped?.cause).toBe(raw);
	});
});

describe("recordDbLockError", () => {
	test("counts by source, site and code, logging the first and then once per interval", () => {
		for (let i = 0; i < 3; i++)
			recordDbLockError(busy("SQLITE_BUSY", STACK), { source: "transaction", waitMs: 251, now: i });
		recordDbLockError(busy("SQLITE_BUSY", STACK), {
			source: "transaction",
			waitMs: 12,
			now: DB_LOCK_LOG_INTERVAL_MS + 5,
		});

		expect(getDbLockErrorStats()).toEqual([
			{
				source: "transaction",
				site: "server/services/narrator-service.ts:812",
				code: "SQLITE_BUSY",
				count: 4,
				lastAt: DB_LOCK_LOG_INTERVAL_MS + 5,
				maxWaitMs: 251,
			},
		]);
		expect(warn).toHaveBeenCalledTimes(2);
		expect(warn.mock.calls[0]).toEqual([
			"Database lock error outside retry",
			{
				source: "transaction",
				site: "server/services/narrator-service.ts:812",
				code: "SQLITE_BUSY",
				attempt: 1,
				waitMs: 251,
				count: 1,
				suppressedSinceLastLog: 0,
			},
		]);
		expect(warn.mock.calls[1][1]).toMatchObject({ count: 4, suppressedSinceLastLog: 2 });
		expect(JSON.stringify(warn.mock.calls)).not.toContain("private");
		expect(JSON.stringify(warn.mock.calls)).not.toContain("locked");
	});

	test("skips errors inside a retry attempt, non-lock errors and errors already counted", () => {
		runInDbRetryScope({ operation: "x", attempt: 1 }, () =>
			recordDbLockError(busy(), { source: "transaction" }),
		);
		recordDbLockError(busy("SQLITE_CONSTRAINT"), { source: "transaction" });
		const once = busy();
		recordDbLockError(once, { source: "transaction" });
		recordDbLockError(once, { source: "http" });
		recordDbLockError(new Error("Failed query: UPDATE t", { cause: once }), {
			source: "agent_loop",
		});
		expect(getDbLockErrorStats().map(({ source, count }) => ({ source, count }))).toEqual([
			{ source: "transaction", count: 1 },
		]);
	});

	test("a lock error in a default transaction is recorded with its wait", () => {
		const root = mkdtempSync(join(tmpdir(), "db-busy-tx-"));
		const path = join(root, "test.db");
		const main = installImmediateTransactionDefault(new Database(path));
		const other = new Database(path);
		try {
			main.run("PRAGMA journal_mode = WAL");
			main.run("PRAGMA busy_timeout = 0");
			main.run("CREATE TABLE t (v INTEGER)");
			other.run("PRAGMA busy_timeout = 0");
			other.run("BEGIN IMMEDIATE");
			const write = main.transaction(() => main.run("INSERT INTO t VALUES (1)"));
			expect(() => write()).toThrow();
			// Inside a retry attempt the same failure is left to the retry loop's own log.
			expect(() =>
				runInDbRetryScope({ operation: "retried", attempt: 1 }, () => write()),
			).toThrow();
			other.run("COMMIT");

			const [stat, ...rest] = getDbLockErrorStats();
			expect(rest).toEqual([]);
			expect(stat).toMatchObject({ source: "transaction", code: "SQLITE_BUSY", count: 1 });
			expect(stat.site).toStartWith("server/lib/__tests__/db-busy.test.ts:");
			expect(stat.maxWaitMs).toBeGreaterThanOrEqual(0);
		} finally {
			if (other.inTransaction) other.run("COMMIT");
			main.close();
			other.close();
			rmSync(root, { recursive: true, force: true });
		}
	});
});

/** A compiled binary's stack: minified, no source paths, one bundle file. */
const BUNDLE_STACK = [
	"SQLiteError: database is locked",
	"    at run (native)",
	"    at a (/$bunfs/root/narrafork:12:3456)",
	"    at b (B:/~BUN/root/narrafork.exe:12:7890)",
	"    at c (/home/someone/private/thing.js:1:1)",
	"    at d (/$bunfs/root/narrafork:13:5)",
].join("\n");

describe("call sites in release builds", () => {
	test("bundle frames keep only the bundle's name and position", () => {
		expect(dbBundleFramesFromStack(BUNDLE_STACK)).toEqual([
			"narrafork:12:3456",
			"narrafork.exe:12:7890",
			"narrafork:13:5",
		]);
		expect(dbBundleFramesFromStack(STACK)).toEqual([]);
		expect(dbBundleFramesFromStack(undefined)).toEqual([]);
	});

	test("a stack from a binary logs bundle frames; a named site replaces the stack's", () => {
		// From source the caller's own frame still names a site; a binary would log `unknown`.
		recordDbLockError(busy("SQLITE_BUSY", BUNDLE_STACK), { source: "transaction", now: 1 });
		expect(warn.mock.calls[0][1]).toMatchObject({
			frames: ["narrafork:12:3456", "narrafork.exe:12:7890", "narrafork:13:5"],
		});
		expect(JSON.stringify(warn.mock.calls)).not.toContain("someone");

		runAtDbSite("narrator-block-sync:sweep", () =>
			recordDbLockError(busy("SQLITE_BUSY", BUNDLE_STACK), { source: "transaction", now: 2 }),
		);
		expect(warn.mock.calls[1][1]).toMatchObject({ site: "narrator-block-sync:sweep" });
		expect(warn.mock.calls[1][1]).not.toHaveProperty("frames");
		expect(getDbLockErrorStats().map(({ site }) => site)).toEqual([
			expect.stringMatching(/^server\/lib\/__tests__\/db-busy\.test\.ts:\d+$/),
			"narrator-block-sync:sweep",
		]);
	});
});

describe("lock contention notices", () => {
	test("an outside-retry lock error tells the listener its site, every time", () => {
		const seen: string[] = [];
		setDbLockContentionListener((operation) => seen.push(operation));
		recordDbLockError(busy("SQLITE_BUSY", STACK), { source: "transaction", now: 1 });
		recordDbLockError(busy("SQLITE_BUSY", STACK), { source: "transaction", now: 2 });
		recordDbLockError(busy("SQLITE_BUSY", BUNDLE_STACK), { source: "http", now: 3 });
		runAtDbSite("narrator-block-sync:sweep", () =>
			recordDbLockError(busy(), { source: "transaction", now: 4 }),
		);
		recordDbLockError(busy("SQLITE_CONSTRAINT"), { source: "transaction", now: 5 });
		expect(seen).toEqual([
			"server/services/narrator-service.ts:812",
			"server/services/narrator-service.ts:812",
			expect.stringMatching(/^server\/lib\/__tests__\/db-busy\.test\.ts:\d+$/),
			"narrator-block-sync:sweep",
		]);
	});

	test("withDbRetry tells the listener of each failed attempt, and survives a bad one", async () => {
		const seen: string[] = [];
		setDbLockContentionListener((operation) => {
			seen.push(operation);
			throw new Error("listener broke");
		});
		let attempts = 0;
		const result = await withDbRetry(
			async () => {
				if (++attempts < 3) throw busy();
				return "ok";
			},
			{
				label: "updateToolCallResult",
				clock: { now: () => 0, sleep: async () => {}, random: () => 0 },
			},
		);
		expect(result).toBe("ok");
		expect(seen).toEqual(["updateToolCallResult", "updateToolCallResult"]);
	});
});
