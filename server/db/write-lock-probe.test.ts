/**
 * The write-lock probe on a real SQLite file with two connections: one plays the server's main
 * connection, the other the holder of the write lock.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	activeDbWriters,
	createWriteLockProbe,
	parseLsofHolders,
	resetDbWritersForTests,
	sampleWriteLock,
	trackDbWriter,
	type WriteLockProbeOptions,
	type WriteLockProbeReport,
} from "./write-lock-probe";

let dir: string;
let main: Database;
let other: Database;

function open(path: string): Database {
	const db = new Database(path);
	db.run("PRAGMA journal_mode = WAL");
	db.run("PRAGMA busy_timeout = 250");
	return db;
}

beforeEach(() => {
	resetDbWritersForTests();
	dir = mkdtempSync(join(tmpdir(), "nf-write-lock-probe-"));
	const path = join(dir, "test.db");
	main = open(path);
	main.run("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
	other = open(path);
});

afterEach(() => {
	resetDbWritersForTests();
	try {
		if (other.inTransaction) other.run("ROLLBACK");
	} catch {}
	other.close();
	main.close();
	rmSync(dir, { recursive: true, force: true });
});

function busyTimeout(db: Database): number {
	return (db.query("PRAGMA busy_timeout").get() as { timeout: number }).timeout;
}

/** Run a probe to its report on real timers. */
function probeUntilReport(
	options: Partial<WriteLockProbeOptions> = {},
	trigger = "updateToolCallResult",
): Promise<WriteLockProbeReport> {
	return new Promise((resolve) => {
		const probe = createWriteLockProbe({
			connection: () => main,
			report: resolve,
			intervalMs: 5,
			maxMs: 2_000,
			...options,
		});
		probe.notice(trigger);
	});
}

describe("sampleWriteLock", () => {
	test("free: takes the lock without writing, gives it back, restores busy_timeout", () => {
		expect(sampleWriteLock(main)).toBe("free");
		expect(main.inTransaction).toBe(false);
		expect(busyTimeout(main)).toBe(250);
		// The other connection can take the lock right after.
		other.run("BEGIN IMMEDIATE");
		other.run("ROLLBACK");
	});

	test("held: another connection's write lock reads as held at once, without waiting", () => {
		other.run("BEGIN IMMEDIATE");
		const started = performance.now();
		expect(sampleWriteLock(main)).toBe("held");
		// busy_timeout is 250 ms; a sample that waited would take that long.
		expect(performance.now() - started).toBeLessThan(200);
		expect(busyTimeout(main)).toBe(250);
		expect(main.inTransaction).toBe(false);
	});

	test("a connection inside a transaction is left alone", () => {
		main.run("BEGIN");
		main.run("INSERT INTO t (v) VALUES ('kept')");
		expect(sampleWriteLock(main)).toBe("in_transaction");
		expect(main.inTransaction).toBe(true);
		main.run("COMMIT");
		expect((main.query("SELECT count(*) AS n FROM t").get() as { n: number }).n).toBe(1);
	});
});

describe("createWriteLockProbe", () => {
	test("a lock held outside the process: how long, and no in-process writer", async () => {
		other.run("BEGIN IMMEDIATE");
		setTimeout(() => other.run("ROLLBACK"), 80);
		const report = await probeUntilReport();
		expect(report.outcome).toBe("released");
		expect(report.observedHeld).toBe(true);
		expect(report.holder).toBe("outside_this_process");
		expect(report.inProcessWriters).toEqual([]);
		expect(report.heldMs).toBeGreaterThanOrEqual(60);
		expect(report.samples).toBeGreaterThan(1);
		expect(report.triggers).toEqual(["updateToolCallResult"]);
		expect(busyTimeout(main)).toBe(250);
	});

	test("an in-process writer busy meanwhile is named", async () => {
		const done = trackDbWriter("token-recalculation");
		other.run("BEGIN IMMEDIATE");
		setTimeout(() => {
			other.run("ROLLBACK");
			done();
		}, 40);
		const report = await probeUntilReport();
		expect(report.holder).toBe("in_process_writer");
		expect(report.inProcessWriters).toEqual(["token-recalculation"]);
		expect(activeDbWriters()).toEqual([]);
	});

	test("a lock still held when the window ends is reported as such", async () => {
		other.run("BEGIN IMMEDIATE");
		const report = await probeUntilReport({ maxMs: 40 });
		expect(report.outcome).toBe("still_held");
		expect(report.observedHeld).toBe(true);
		expect(report.holder).toBe("outside_this_process");
		expect(report.heldMs).toBeGreaterThanOrEqual(40);
	});

	test("a lock already free at the first sample is not attributed", async () => {
		const report = await probeUntilReport();
		expect(report.outcome).toBe("released");
		expect(report.observedHeld).toBe(false);
		expect(report.holder).toBe("not_observed");
		expect(report.samples).toBe(1);
	});

	test("no connection: ends without a result", async () => {
		const report = await probeUntilReport({ connection: () => undefined });
		expect(report.outcome).toBe("unavailable");
		expect(report.holder).toBe("not_observed");
	});

	test("a closed connection: ends with the error's name only", async () => {
		const closed = new Database(":memory:");
		closed.close();
		const report = await probeUntilReport({ connection: () => closed });
		expect(report.outcome).toBe("failed");
		expect(report.error).toBeString();
		expect(report.holder).toBe("not_observed");
	});

	test("one probe at a time: later notices join it, then the cooldown holds", async () => {
		other.run("BEGIN IMMEDIATE");
		const reports: WriteLockProbeReport[] = [];
		let resolveFirst: () => void = () => {};
		const first = new Promise<void>((resolve) => {
			resolveFirst = resolve;
		});
		const probe = createWriteLockProbe({
			connection: () => main,
			report: (report) => {
				reports.push(report);
				resolveFirst();
			},
			intervalMs: 5,
			maxMs: 2_000,
			cooldownMs: 60_000,
		});
		probe.notice("updateToolCallResult");
		probe.notice("appendPersistedMessage");
		probe.notice("updateToolCallResult");
		probe.notice("bad label with spaces");
		expect(probe.running).toBe(true);
		setTimeout(() => other.run("ROLLBACK"), 30);
		await first;
		expect(reports).toHaveLength(1);
		expect(reports[0].triggers).toEqual([
			"updateToolCallResult",
			"appendPersistedMessage",
			"db_operation",
		]);
		expect(probe.running).toBe(false);
		probe.notice("appendPersistedMessage");
		expect(probe.running).toBe(false);
	});

	test("stop drops a running probe without a report", async () => {
		other.run("BEGIN IMMEDIATE");
		const reports: WriteLockProbeReport[] = [];
		const probe = createWriteLockProbe({
			connection: () => main,
			report: (report) => reports.push(report),
			intervalMs: 5,
		});
		probe.notice("updateToolCallResult");
		await Bun.sleep(20);
		probe.stop();
		expect(probe.running).toBe(false);
		await Bun.sleep(30);
		expect(reports).toEqual([]);
	});

	test("a throwing report callback does not escape", async () => {
		let called = false;
		const probe = createWriteLockProbe({
			connection: () => main,
			report: () => {
				called = true;
				throw new Error("logger down");
			},
			intervalMs: 5,
		});
		probe.notice("updateToolCallResult");
		await Bun.sleep(20);
		expect(called).toBe(true);
		expect(probe.running).toBe(false);
	});
});

describe("trackDbWriter", () => {
	test("counts overlapping spans per name; the release is idempotent", () => {
		const a = trackDbWriter("token-recalculation");
		const b = trackDbWriter("token-recalculation");
		const c = trackDbWriter("another");
		expect(activeDbWriters()).toEqual(["another", "token-recalculation"]);
		a();
		a();
		expect(activeDbWriters()).toEqual(["another", "token-recalculation"]);
		b();
		c();
		expect(activeDbWriters()).toEqual([]);
	});
});

describe("snapshot", () => {
	test("nothing before the first probe; the running probe; then the last report", async () => {
		other.run("BEGIN IMMEDIATE");
		const reports: WriteLockProbeReport[] = [];
		const probe = createWriteLockProbe({
			connection: () => main,
			report: (report) => reports.push(report),
			intervalMs: 5,
			maxMs: 2_000,
		});
		expect(probe.snapshot()).toBeUndefined();
		probe.notice("updateToolCallResult");
		await Bun.sleep(30);
		expect(probe.snapshot()).toMatchObject({
			state: "sampling",
			observedHeld: true,
			triggers: ["updateToolCallResult"],
			inProcessWriters: [],
		});
		other.run("ROLLBACK");
		await Bun.sleep(30);
		expect(reports).toHaveLength(1);
		const after = probe.snapshot();
		expect(after).toMatchObject({
			state: "reported",
			outcome: "released",
			holder: "outside_this_process",
		});
		expect(after?.state === "reported" && after.endedAgoMs).toBeGreaterThanOrEqual(0);
	});
});

describe("parseLsofHolders", () => {
	test("pids and command names, without this process, duplicates or malformed pids", () => {
		const output = [
			"p100",
			"csqlite3",
			"p200",
			"cnarrafork",
			"p100",
			"csqlite3",
			"p42",
			"cthis-process",
			"pabc",
			"cbroken",
			"p300",
			`c${"x".repeat(100)}`,
			"",
		].join("\n");
		expect(parseLsofHolders(output, 42)).toEqual([
			{ pid: 100, command: "sqlite3" },
			{ pid: 200, command: "narrafork" },
			{ pid: 300, command: "x".repeat(64) },
		]);
		expect(parseLsofHolders("", 1)).toEqual([]);
	});
});
