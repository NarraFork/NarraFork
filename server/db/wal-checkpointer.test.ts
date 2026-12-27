import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { logger } from "../lib/logger";
import {
	openDatabase,
	SQLITE_DEFAULT_WAL_AUTOCHECKPOINT_PAGES,
	WAL_JOURNAL_SIZE_LIMIT_BYTES,
} from "./connection";
import { createWalCheckpointLoop, walFileBytes } from "./wal-checkpoint-loop";
import {
	crashWalCheckpointerForTest,
	pauseWalCheckpointer,
	requestPlannerStatistics,
	resumeWalCheckpointer,
	runWalCheckpointFallback,
	startWalCheckpointer,
	stopWalCheckpointer,
	walCheckpointerStatus,
} from "./wal-checkpointer";
import { activeDbWriters } from "./write-lock-probe";

let root = "";
let path = "";
let main: Database;
const extra: Database[] = [];
const restores: Array<() => void> = [];

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "nf-wal-checkpointer-"));
	path = join(root, "main.db");
	main = openDatabase(path);
	main.run("CREATE TABLE t(id INTEGER PRIMARY KEY, body BLOB)");
	for (const level of ["info", "warn"] as const) {
		const spy = spyOn(logger, level).mockImplementation(() => {});
		restores.push(() => spy.mockRestore());
	}
});

afterEach(async () => {
	await stopWalCheckpointer();
	for (const restore of restores.splice(0)) restore();
	for (const db of extra.splice(0)) db.close();
	main.close();
	rmSync(root, { recursive: true, force: true });
});

function pragma(db: Database, name: string): number {
	return Object.values(db.query(`PRAGMA ${name}`).get() as Record<string, number>)[0] as number;
}

/** About `rows * 4 KiB` of new WAL frames in one commit. */
function write(rows: number): void {
	const insert = main.prepare("INSERT INTO t(body) VALUES (randomblob(4000))");
	main.transaction(() => {
		for (let index = 0; index < rows; index++) insert.run();
	})();
}

/** What the checkpointer thread opens: its own writable connection that never writes. */
function checkpointerConnection(): Database {
	const db = openDatabase(path);
	db.run("PRAGMA query_only = ON");
	db.run("PRAGMA wal_autocheckpoint = 0");
	extra.push(db);
	return db;
}

/** The `wal_checkpoint` statements among the SQL a spied connection was asked to run. */
function checkpointCalls(calls: unknown[][]): string[] {
	return calls.map(([sql]) => String(sql)).filter((sql) => sql.includes("wal_checkpoint"));
}

async function waitFor(condition: () => boolean, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error("condition not reached in time");
		await Bun.sleep(10);
	}
}

describe("connection PRAGMAs", () => {
	test("every connection gets journal_size_limit and SQLite's own autocheckpoint", () => {
		expect(pragma(main, "journal_size_limit")).toBe(WAL_JOURNAL_SIZE_LIMIT_BYTES);
		expect(pragma(main, "wal_autocheckpoint")).toBe(SQLITE_DEFAULT_WAL_AUTOCHECKPOINT_PAGES);
	});

	test("journal_size_limit shrinks a WAL that a long reader let grow, once it restarts", () => {
		main.run("PRAGMA wal_autocheckpoint = 0");
		// The production limit is 64 MiB; a smaller one keeps the test fast with the same mechanics.
		main.run(`PRAGMA journal_size_limit = ${256 * 1024}`);
		write(256);
		expect(walFileBytes(`${path}-wal`)).toBeGreaterThan(1024 * 1024);
		const copier = checkpointerConnection();
		expect(copier.query("PRAGMA wal_checkpoint(PASSIVE)").get()).toMatchObject({ busy: 0 });
		write(1);
		expect(walFileBytes(`${path}-wal`)).toBeLessThanOrEqual(256 * 1024);
	});
});

describe("checkpoint loop", () => {
	test("checkpoints only after a commit, on the interval or early when the WAL grows", () => {
		main.run("PRAGMA wal_autocheckpoint = 0");
		let now = 0;
		const loop = createWalCheckpointLoop(
			checkpointerConnection(),
			`${path}-wal`,
			{ intervalMs: 1_000, growthBytes: 256 * 1024 },
			() => now,
		);
		// Whatever startup left behind is copied on the first poll.
		expect(loop.tick()).toMatchObject({ reason: "interval", ok: true, remainingFrames: 0 });
		// Nothing committed since: no checkpoint, however long it has been.
		now += 60_000;
		expect(loop.tick()).toBeNull();

		// After a quiet spell the first commit is copied on the next poll…
		write(1);
		now += 10;
		expect(loop.tick()).toMatchObject({ reason: "interval", remainingFrames: 0 });
		// …and a small commit right after it waits for the interval.
		write(1);
		now += 10;
		expect(loop.tick()).toBeNull();
		now += 1_000;
		expect(loop.tick()).toMatchObject({ reason: "interval", remainingFrames: 0 });

		// A WAL growing faster than the interval does not wait for it.
		write(200);
		now += 10;
		expect(loop.tick()).toMatchObject({ reason: "growth", ok: true, remainingFrames: 0 });
	});

	test("a long reader holds frames back; they are copied by the loop once it leaves, never by a commit", () => {
		main.run("PRAGMA wal_autocheckpoint = 0");
		main.run(`PRAGMA journal_size_limit = ${256 * 1024}`);
		let now = 0;
		const loop = createWalCheckpointLoop(
			checkpointerConnection(),
			`${path}-wal`,
			{ intervalMs: 1_000, growthBytes: 128 * 1024 },
			() => now,
		);
		expect(loop.tick()).toMatchObject({ remainingFrames: 0 });

		const reader = openDatabase(path);
		extra.push(reader);
		reader.run("BEGIN");
		reader.query("SELECT count(*) FROM t").get();
		for (let round = 0; round < 4; round++) {
			write(64);
			now += 1_000;
			const outcome = loop.tick();
			// PASSIVE cannot get past the reader's snapshot, so the loop stays pending.
			expect(outcome?.ok).toBe(true);
			expect(outcome?.remainingFrames ?? 0).toBeGreaterThan(0);
		}
		expect(walFileBytes(`${path}-wal`)).toBeGreaterThan(256 * 1024);

		reader.run("COMMIT");
		// No new commit: the loop still remembers frames are pending and copies them.
		now += 1_000;
		expect(loop.tick()).toMatchObject({ ok: true, busy: false, remainingFrames: 0 });
		// The next ordinary commit only restarts the log (and truncates it to the limit); there is
		// nothing left for it to copy.
		write(1);
		expect(walFileBytes(`${path}-wal`)).toBeLessThanOrEqual(256 * 1024);
	});
});

describe("background checkpointer", () => {
	const fast = { pollMs: 20, intervalMs: 50, heartbeatMs: 50, fallbackCheckMs: 60_000 };
	// Production spawns server/index.ts with the dispatch flag; tests run the entry file itself.
	const entry = join(import.meta.dir, "wal-checkpoint-subprocess.ts");
	const subprocess = () => [process.execPath, entry];

	test("a real thread checkpoints the main database; stopping restores autocheckpoint", async () => {
		startWalCheckpointer({ dbPath: path, connection: () => main, timings: fast });
		expect(pragma(main, "wal_autocheckpoint")).toBe(0);
		await waitFor(() => walCheckpointerStatus().healthy);

		write(64);
		const before = walCheckpointerStatus().checkpoints;
		await waitFor(
			() =>
				walCheckpointerStatus().checkpoints > before &&
				walCheckpointerStatus().lastCheckpoint?.remainingFrames === 0,
		);
		expect(walCheckpointerStatus().lastCheckpoint).toMatchObject({ ok: true, busy: false });

		await stopWalCheckpointer();
		expect(walCheckpointerStatus()).toMatchObject({ enabled: false, running: false });
		expect(pragma(main, "wal_autocheckpoint")).toBe(SQLITE_DEFAULT_WAL_AUTOCHECKPOINT_PAGES);
	});

	test("starting twice (a hot reload) keeps one thread and re-applies the PRAGMA", async () => {
		startWalCheckpointer({ dbPath: path, connection: () => main, timings: fast });
		await waitFor(() => walCheckpointerStatus().healthy);
		main.run("PRAGMA wal_autocheckpoint = 1000");
		startWalCheckpointer({ dbPath: path, connection: () => main, timings: fast });
		expect(pragma(main, "wal_autocheckpoint")).toBe(0);
		expect(walCheckpointerStatus()).toMatchObject({ running: true, restarts: 0 });
	});

	test("with no thread, a subprocess checkpoints once the WAL passes the hard limit", async () => {
		let attempts = 0;
		const mainCheckpoints = spyOn(main, "query");
		startWalCheckpointer({
			dbPath: path,
			connection: () => main,
			timings: { ...fast, fallbackLimitBytes: 512 * 1024, restartMinMs: 60_000 },
			fallbackCommand: subprocess,
			connectWorker: () => {
				attempts++;
				return Promise.reject(new Error("thread unavailable"));
			},
		});
		await waitFor(() => walCheckpointerStatus().restartScheduled);
		expect(attempts).toBe(1);
		expect(walCheckpointerStatus()).toMatchObject({ running: false, healthy: false });

		// Below the limit nothing runs.
		write(8);
		expect(await runWalCheckpointFallback()).toMatchObject({ ran: false, reason: "below_limit" });

		write(256);
		expect(await runWalCheckpointFallback()).toMatchObject({
			ran: true,
			ok: true,
			busy: false,
			remainingFrames: 0,
		});
		expect(walCheckpointerStatus()).toMatchObject({ fallbackRuns: 1, fallbackRunning: false });
		// The copy ran in the subprocess: the main connection never checkpointed.
		expect(checkpointCalls(mainCheckpoints.mock.calls)).toEqual([]);
		mainCheckpoints.mockRestore();
	});

	test("the default command reaches the subprocess through server/index.ts", async () => {
		startWalCheckpointer({
			dbPath: path,
			connection: () => main,
			timings: { ...fast, fallbackLimitBytes: 512 * 1024, restartMinMs: 60_000 },
			connectWorker: () => Promise.reject(new Error("thread unavailable")),
		});
		await waitFor(() => walCheckpointerStatus().restartScheduled);
		write(256);
		expect(await runWalCheckpointFallback()).toMatchObject({
			ran: true,
			ok: true,
			remainingFrames: 0,
		});
	}, 90_000);

	test("a stuck subprocess is killed, runs one at a time, and never falls back to the main thread", async () => {
		startWalCheckpointer({
			dbPath: path,
			connection: () => main,
			timings: {
				...fast,
				fallbackLimitBytes: 512 * 1024,
				fallbackTimeoutMs: 300,
				restartMinMs: 60_000,
			},
			connectWorker: () => Promise.reject(new Error("thread unavailable")),
			fallbackCommand: () => [process.execPath, "-e", "setTimeout(() => {}, 60_000)"],
		});
		await waitFor(() => walCheckpointerStatus().restartScheduled);
		write(256);
		const mainCheckpoints = spyOn(main, "query");

		const first = runWalCheckpointFallback();
		expect(await runWalCheckpointFallback()).toMatchObject({ ran: false, reason: "in_flight" });
		const result = await first;
		expect(result).toMatchObject({ ran: true, ok: false });
		expect(result.ran && result.error).toContain("timed out");
		expect(walCheckpointerStatus().fallbackRunning).toBe(false);
		// The main connection did not checkpoint in its place.
		expect(checkpointCalls(mainCheckpoints.mock.calls)).toEqual([]);
		mainCheckpoints.mockRestore();
	});

	test("an exit handler's synchronous stop kills a running emergency subprocess", async () => {
		const pidFile = join(root, "fallback.pid");
		const script = join(root, "exit-with-fallback.ts");
		const sleeper = `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 60_000);`;
		writeFileSync(
			script,
			[
				`import { existsSync } from "node:fs";`,
				`import { openDatabase } from ${JSON.stringify(join(import.meta.dir, "connection.ts"))};`,
				`import * as checkpointer from ${JSON.stringify(join(import.meta.dir, "wal-checkpointer.ts"))};`,
				`const db = openDatabase(${JSON.stringify(path)});`,
				`checkpointer.startWalCheckpointer({`,
				`	dbPath: ${JSON.stringify(path)},`,
				`	connection: () => db,`,
				`	timings: { fallbackLimitBytes: 0, fallbackCheckMs: 60_000, restartMinMs: 60_000 },`,
				`	connectWorker: () => Promise.reject(new Error("thread unavailable")),`,
				`	fallbackCommand: () => [process.execPath, "-e", ${JSON.stringify(sleeper)}],`,
				`});`,
				`while (!checkpointer.walCheckpointerStatus().restartScheduled) await Bun.sleep(10);`,
				`void checkpointer.runWalCheckpointFallback();`,
				`while (!existsSync(${JSON.stringify(pidFile)})) await Bun.sleep(10);`,
				// What the lifecycle's exit handler does: a synchronous stop, then the process ends.
				`checkpointer.stopWalCheckpointerNow();`,
				`process.exit(0);`,
			].join("\n"),
		);
		const parent = Bun.spawn([process.execPath, script], { stdout: "ignore", stderr: "pipe" });
		const exitCode = await parent.exited;
		expect(exitCode, await new Response(parent.stderr).text()).toBe(0);
		const pid = Number(readFileSync(pidFile, "utf8"));
		expect(pid).toBeGreaterThan(0);
		const alive = () => {
			try {
				process.kill(pid, 0);
				return true;
			} catch {
				return false;
			}
		};
		await waitFor(() => !alive(), 10_000);
	}, 60_000);

	test("a crashed thread lets the fallback run and is restarted; a healthy one never does", async () => {
		startWalCheckpointer({
			dbPath: path,
			connection: () => main,
			timings: { ...fast, fallbackLimitBytes: 512 * 1024, restartMinMs: 200 },
			fallbackCommand: subprocess,
		});
		await waitFor(() => walCheckpointerStatus().healthy);
		write(256);
		// Over the limit, but the thread is doing the work: no emergency checkpoint.
		expect(await runWalCheckpointFallback()).toMatchObject({ ran: false, reason: "healthy" });

		await crashWalCheckpointerForTest();
		expect(walCheckpointerStatus()).toMatchObject({ enabled: true, running: false });
		// (The dying thread's connection may itself truncate a fully copied WAL on close.)
		write(256);
		expect(await runWalCheckpointFallback()).toMatchObject({
			ran: true,
			ok: true,
			remainingFrames: 0,
		});

		await waitFor(() => walCheckpointerStatus().restarts === 1 && walCheckpointerStatus().healthy);
		expect(await runWalCheckpointFallback()).toMatchObject({ ran: false, reason: "healthy" });
	});

	test("pause stops the thread for a maintenance window and resume brings it back", async () => {
		startWalCheckpointer({ dbPath: path, connection: () => main, timings: fast });
		await waitFor(() => walCheckpointerStatus().healthy);
		write(64);

		await pauseWalCheckpointer();
		expect(walCheckpointerStatus()).toMatchObject({ paused: true, running: false });
		// The window's own TRUNCATE checkpoint has nobody to compete with.
		expect(main.query("PRAGMA wal_checkpoint(TRUNCATE)").get()).toMatchObject({ busy: 0 });
		expect(await runWalCheckpointFallback()).toMatchObject({ ran: false, reason: "paused" });

		resumeWalCheckpointer();
		await waitFor(() => walCheckpointerStatus().healthy);
		expect(walCheckpointerStatus()).toMatchObject({ paused: false, running: true });
	});

	/** Rows whose best index only statistics reveal. */
	function skewed(rows: number): void {
		main.run("CREATE TABLE s(id INTEGER PRIMARY KEY, x INTEGER, y INTEGER)");
		main.run("CREATE INDEX s_x ON s(x)");
		main.run("CREATE INDEX s_y ON s(y)");
		main.run(
			"WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) INSERT INTO s SELECT i, i, 0 FROM n",
			[rows],
		);
	}
	const stored = () =>
		main.query("SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_stat1'").get()
			? main.query("SELECT idx FROM sqlite_stat1 WHERE tbl = 's' ORDER BY idx").values().flat()
			: [];

	test("the thread refreshes the planner statistics; the main connection analyzes nothing", async () => {
		skewed(5_000);
		let changed = 0;
		const statements = spyOn(main, "run");
		startWalCheckpointer({
			dbPath: path,
			connection: () => main,
			timings: fast,
			onStatisticsChanged: () => changed++,
		});
		await waitFor(() => walCheckpointerStatus().healthy);
		expect(requestPlannerStatistics("test")).toBe(true);
		// While it writes, a lock error on the main thread can name it; a second request is dropped.
		expect(activeDbWriters()).toEqual(["planner-statistics"]);
		expect(requestPlannerStatistics("test")).toBe(false);
		await waitFor(() => changed === 1);
		expect(activeDbWriters()).toEqual([]);
		expect(stored()).toEqual(["s_x", "s_y"]);
		const analyzed = statements.mock.calls.filter(([sql]) => /ANALYZE|optimize/i.test(String(sql)));
		expect(analyzed).toEqual([]);
		statements.mockRestore();

		// Its own commits are checkpointed too, and the connection refuses other writes again.
		await waitFor(() => walCheckpointerStatus().lastCheckpoint?.remainingFrames === 0);
		// Nothing changed since: the next refresh ends without telling anyone.
		expect(requestPlannerStatistics("test")).toBe(true);
		await waitFor(() => activeDbWriters().length === 0);
		expect(changed).toBe(1);
	});

	test("without the thread a statistics refresh is skipped, never run here", async () => {
		skewed(100);
		expect(requestPlannerStatistics("test")).toBe(false);
		startWalCheckpointer({
			dbPath: path,
			connection: () => main,
			timings: { ...fast, restartMinMs: 60_000 },
			connectWorker: () => Promise.reject(new Error("thread unavailable")),
		});
		await waitFor(() => walCheckpointerStatus().restartScheduled);
		expect(requestPlannerStatistics("test")).toBe(false);
		expect(stored()).toEqual([]);
		expect(activeDbWriters()).toEqual([]);
	});

	test("stopping or losing the thread during a refresh leaves no lock and no busy writer", async () => {
		skewed(200_000);
		startWalCheckpointer({
			dbPath: path,
			connection: () => main,
			timings: { ...fast, restartMinMs: 50 },
		});
		await waitFor(() => walCheckpointerStatus().healthy);
		expect(requestPlannerStatistics("test")).toBe(true);
		await Bun.sleep(5);
		await crashWalCheckpointerForTest();
		expect(activeDbWriters()).toEqual([]);
		main.run("INSERT INTO t(body) VALUES ('free')");
		// The restarted thread takes a new request, which finishes what the first one left.
		await waitFor(() => walCheckpointerStatus().healthy);
		expect(requestPlannerStatistics("test")).toBe(true);
		await waitFor(() => stored().length === 2);

		await stopWalCheckpointer();
		expect(activeDbWriters()).toEqual([]);
		main.run("INSERT INTO t(body) VALUES ('free')");
	});

	test("pause and resume are no-ops when no checkpointer was started", async () => {
		await pauseWalCheckpointer();
		resumeWalCheckpointer();
		expect(walCheckpointerStatus()).toMatchObject({ enabled: false, running: false });
		expect(await runWalCheckpointFallback()).toMatchObject({ ran: false, reason: "disabled" });
	});
});
