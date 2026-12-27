import { Database } from "bun:sqlite";
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { createWalUpkeepTick } from "../db-resilience";
import { logger } from "../logger";

const databases: Database[] = [];
afterEach(() => {
	mock.restore();
	for (const db of databases.splice(0)) db.close();
});

function logs() {
	return {
		info: spyOn(logger, "info").mockImplementation(() => {}),
		warn: spyOn(logger, "warn").mockImplementation(() => {}),
	};
}

function fakeDatabase(
	checkpoint: () => { busy: number; log: number; checkpointed: number },
	run: (sql: string) => void = () => {},
): Database {
	return {
		query: (sql: string) => {
			expect(sql).toBe("PRAGMA wal_checkpoint(PASSIVE)");
			return { get: checkpoint };
		},
		run,
	} as unknown as Database;
}

function completedCalls(spy: ReturnType<typeof logs>["info"]) {
	return spy.mock.calls
		.filter(([message]) => message === "SQLite maintenance completed")
		.map(([, data]) => data);
}

describe("SQLite maintenance timing", () => {
	test("real SQLite checkpoints every tick and asks for statistics every sixth, analyzing nothing", () => {
		const { info } = logs();
		const db = new Database(":memory:");
		databases.push(db);
		db.run("CREATE TABLE t(id INTEGER PRIMARY KEY, x); CREATE INDEX tx ON t(x)");
		db.run("INSERT INTO t(x) VALUES (1), (2)");
		const refreshStatistics = mock((_source: string) => {});
		const tick = createWalUpkeepTick(db, { refreshStatistics });
		for (let i = 0; i < 12; i++) tick();
		const completed = completedCalls(info);
		expect(completed).toHaveLength(12);
		expect(completed.every((data) => data?.operation === "wal_checkpoint(PASSIVE)")).toBe(true);
		expect(completed[0]).toMatchObject({ logPages: -1, remainingPages: null });
		expect(refreshStatistics.mock.calls).toEqual([["periodic"], ["periodic"]]);
		// Asking is all the main connection does.
		expect(db.query("SELECT name FROM sqlite_schema WHERE name = 'sqlite_stat1'").get()).toBeNull();
	});

	test("with the background checkpointer the tick touches the main connection for nothing", () => {
		const { info } = logs();
		const run = mock((_sql: string) => {});
		const refreshStatistics = mock((_source: string) => {});
		const tick = createWalUpkeepTick(
			fakeDatabase(() => {
				throw new Error("the main thread must not checkpoint");
			}, run),
			{ checkpoint: false, refreshStatistics },
		);
		for (let i = 0; i < 12; i++) expect(tick).not.toThrow();
		expect(completedCalls(info)).toEqual([]);
		expect(run).not.toHaveBeenCalled();
		expect(refreshStatistics.mock.calls).toEqual([["periodic"], ["periodic"]]);
	});

	test("records WAL positions without calling them new write volume", () => {
		const { info } = logs();
		createWalUpkeepTick(fakeDatabase(() => ({ busy: 0, log: 396, checkpointed: 211 })))();
		expect(completedCalls(info)[0]).toMatchObject({
			operation: "wal_checkpoint(PASSIVE)",
			tick: 1,
			busy: 0,
			logPages: 396,
			checkpointedPagesTotal: 211,
			remainingPages: 185,
			success: true,
		});
	});

	test("warns for a slow checkpoint with its measured duration", () => {
		const { warn } = logs();
		let elapsed = 0;
		spyOn(performance, "now").mockImplementation(() => elapsed);
		createWalUpkeepTick(
			fakeDatabase(() => {
				elapsed += 45_000;
				return { busy: 0, log: 1, checkpointed: 1 };
			}),
		)();
		expect(completedCalls(warn)[0]).toMatchObject({ durationMs: 45_000, success: true });
	});

	test("checkpoint failure remains best-effort and does not skip the sixth tick's request", () => {
		const { warn } = logs();
		const refreshStatistics = mock((_source: string) => {});
		const tick = createWalUpkeepTick(
			fakeDatabase(() => {
				throw new Error("checkpoint failure");
			}),
			{ refreshStatistics },
		);
		for (let i = 0; i < 6; i++) expect(tick).not.toThrow();
		expect(completedCalls(warn)).toHaveLength(6);
		expect(completedCalls(warn)[0]).toMatchObject({ success: false, logPages: null });
		expect(refreshStatistics).toHaveBeenCalledTimes(1);
	});
});
