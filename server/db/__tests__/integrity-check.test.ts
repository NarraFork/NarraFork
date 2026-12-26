import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { diskSpaceMonitor } from "../../lib/disk-safety";
import { consumeCleanShutdownState, ensureFts, ftsIndexFindings, markCleanShutdown } from "../fts";
import {
	DB_INTEGRITY_REPORT_PREFIX,
	decodeIntegrityReport,
	encodeIntegrityReport,
	type IntegrityProbeReport,
	isIntegrityCorruption,
	MAX_REPORT_DETAIL_CHARS,
	MAX_REPORT_FINDINGS,
} from "../integrity-protocol";

const MARKER_FILE = "db-integrity-state.json";

function report(overrides: Partial<IntegrityProbeReport> = {}): IntegrityProbeReport {
	return { status: "ok", mode: "quick", details: "ok", durationMs: 1, ...overrides };
}

describe("integrity report protocol", () => {
	test("transient read failures do not authorize a corruption marker", () => {
		for (const code of ["SQLITE_IOERR", "SQLITE_BUSY", "SQLITE_INTERRUPT", undefined]) {
			expect(isIntegrityCorruption({ code })).toBe(false);
		}
		for (const code of ["SQLITE_CORRUPT", "SQLITE_CORRUPT_INDEX", "SQLITE_NOTADB"]) {
			expect(isIntegrityCorruption({ code })).toBe(true);
		}
	});
	test("round-trips a report through stdout", () => {
		const encoded = encodeIntegrityReport({
			status: "corrupt",
			mode: "quick",
			details: "row 3 missing from index idx_a",
			durationMs: 1234,
		});
		expect(decodeIntegrityReport(`${encoded}\n`)).toEqual({
			status: "corrupt",
			mode: "quick",
			details: "row 3 missing from index idx_a",
			durationMs: 1234,
		});
	});

	test("finds the report even when SQLite or Bun wrote other lines to stdout", () => {
		const stdout = [
			"some unrelated warning",
			encodeIntegrityReport({ status: "ok", mode: "full", details: "ok", durationMs: 7 }),
			"trailing noise",
		].join("\n");
		expect(decodeIntegrityReport(stdout)).toEqual({
			status: "ok",
			mode: "full",
			details: "ok",
			durationMs: 7,
		});
	});

	test("returns null when there is no report or the payload is unusable", () => {
		expect(decodeIntegrityReport("")).toBeNull();
		expect(decodeIntegrityReport("probe crashed before reporting")).toBeNull();
		expect(decodeIntegrityReport(`${DB_INTEGRITY_REPORT_PREFIX}{not json}`)).toBeNull();
		// An unknown status must not be silently coerced into a corruption verdict.
		expect(
			decodeIntegrityReport(`${DB_INTEGRITY_REPORT_PREFIX}{"status":"weird","mode":"quick"}`),
		).toBeNull();
	});
});

describe("index-only findings", () => {
	test("name the managed indexes a report blames", () => {
		expect(
			ftsIndexFindings(
				'fts5: corruption found reading blob 137438953473 from table "narrator_blocks_fts"; ' +
					"malformed inverted index for FTS5 table main.knowledge_entries_fts",
			),
		).toEqual(["narrator_blocks_fts", "knowledge_entries_fts"]);
		// One the index worker is clearing: nothing reads it, so there is nothing to rebuild.
		const clearing =
			'fts5: checksum mismatch for table "narrator_blocks_fts_old"; malformed inverted index for FTS5 table main.narrator_blocks_fts_old2';
		expect(ftsIndexFindings(clearing)).toEqual([]);
		expect(
			ftsIndexFindings(`${clearing}; malformed inverted index for FTS5 table main.narrators_fts`),
		).toEqual(["narrators_fts"]);
	});

	test("anything else leaves the database itself suspect", () => {
		// A b-tree finding beside the index one.
		expect(
			ftsIndexFindings(
				'Tree 12 page 345 cell 3: Rowid 9 out of order; fts5: checksum mismatch for table "narrators_fts"',
			),
		).toBeNull();
		// An FTS5 finding about no index this server manages, or a shadow table's name alone.
		expect(ftsIndexFindings('fts5: checksum mismatch for table "other_fts"')).toBeNull();
		expect(ftsIndexFindings("fts5: page 7 of narrators_fts_data is malformed")).toBeNull();
		expect(ftsIndexFindings("")).toBeNull();
	});

	test("a report cut at its limit may hide other findings", () => {
		const finding = 'fts5: checksum mismatch for table "narrators_fts"';
		const full = Array.from({ length: MAX_REPORT_FINDINGS }, () => finding).join("; ");
		expect(ftsIndexFindings(full)).toBeNull();
		expect(ftsIndexFindings(`${finding}; ${"x".repeat(MAX_REPORT_DETAIL_CHARS)}`)).toBeNull();
	});
});

describe("integrity probe subprocess", () => {
	let home = "";

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "narrafork-integrity-probe-"));
	});

	afterEach(() => {
		rmSync(home, { recursive: true, force: true });
	});

	async function probeIn(narraforkHome: string, options: { command?: string[] } = {}) {
		const { runIntegrityProbe } = await import("../integrity-check");
		const previous = process.env.NARRAFORK_HOME;
		process.env.NARRAFORK_HOME = narraforkHome;
		try {
			return await runIntegrityProbe("quick", options);
		} finally {
			if (previous === undefined) delete process.env.NARRAFORK_HOME;
			else process.env.NARRAFORK_HOME = previous;
		}
	}

	function createHealthyDb(): void {
		const db = new Database(join(home, "narrafork.db"));
		db.run("PRAGMA journal_mode = WAL");
		db.run("CREATE TABLE t (a integer primary key, b text)");
		db.run("INSERT INTO t (b) VALUES ('x'), ('y')");
		db.close();
	}

	test("reports ok for a healthy database without blocking this thread", async () => {
		createHealthyDb();
		const report = await probeIn(home);
		expect(report.status).toBe("ok");
		expect(report.mode).toBe("quick");
	}, 90_000);

	test("reports corrupt for a database whose file is not a database", async () => {
		writeFileSync(join(home, "narrafork.db"), "this is definitely not sqlite");
		const report = await probeIn(home);
		// Either the read-only open or the pragma rejects it; both are corruption signals, and
		// neither may be reported as a healthy database.
		expect(report.status === "corrupt" || report.status === "unavailable").toBe(true);
		expect(report.status).not.toBe("ok");
	}, 90_000);

	test("reports unavailable (never ok) when the database file is missing", async () => {
		const report = await probeIn(home);
		expect(report.status).toBe("unavailable");
	}, 30_000);

	test("still finds its entry point when the process cwd is not the repo root", async () => {
		createHealthyDb();
		// The dev probe command used to be a cwd-relative "server/index.ts", so a server started by
		// a service manager (or from a subdirectory) spawned nothing and verification died silently.
		const originalCwd = process.cwd();
		process.chdir(home);
		try {
			const report = await probeIn(home);
			expect(report.status).toBe("ok");
		} finally {
			process.chdir(originalCwd);
		}
	}, 90_000);

	test("does not arm a scan deadline, even for a long-running subprocess", async () => {
		createHealthyDb();
		// The volume probe has its own short I/O budget; isolate it from the scan clock.
		const assess = spyOn(diskSpaceMonitor, "assess").mockResolvedValue({
			path: home,
			level: "ok",
			space: {
				key: "local",
				mountPath: home,
				freeBytes: 2 ** 40,
				totalBytes: 2 ** 41,
				checkedAt: 0,
			},
		});
		const timer = spyOn(globalThis, "setTimeout");
		try {
			const result = await probeIn(home, {
				command: [
					process.execPath,
					"-e",
					`await Bun.sleep(30); console.log(${JSON.stringify(encodeIntegrityReport(report({ durationMs: 3_600_000 })))});`,
				],
			});
			expect(result.status).toBe("ok");
			expect(result.durationMs).toBe(3_600_000);
			expect(timer.mock.calls.filter(([, ms]) => Number(ms) > 250)).toEqual([]);
		} finally {
			timer.mockRestore();
			assess.mockRestore();
		}
	}, 30_000);

	test("unknown disk headroom refuses admission without launching a reader", async () => {
		createHealthyDb();
		const assess = spyOn(diskSpaceMonitor, "assess").mockResolvedValue({
			path: home,
			level: "unknown",
			space: null,
		});
		const spawn = spyOn(Bun, "spawn");
		try {
			const result = await probeIn(home);
			expect(result.status).toBe("unavailable");
			expect(result.details).toContain("disk space");
			expect(spawn).not.toHaveBeenCalled();
		} finally {
			spawn.mockRestore();
			assess.mockRestore();
		}
	});

	test("disk pressure reaps a pinned WAL reader so writes can checkpoint again", async () => {
		createHealthyDb();
		const path = join(home, "narrafork.db");
		const ready = join(home, "reader-ready");
		const writer = new Database(path);
		writer.run("PRAGMA wal_autocheckpoint = 0");
		writer.run("PRAGMA wal_checkpoint(TRUNCATE)");
		// Ensure the WAL and its shared-memory index exist before the read-only child opens it.
		writer.run("INSERT INTO t (b) VALUES ('before scan')");
		let held = false;
		const assess = spyOn(diskSpaceMonitor, "assess").mockImplementation(async () => {
			const reading = existsSync(ready);
			if (reading) {
				writer.run("INSERT INTO t (b) VALUES ('during scan')");
				const row = writer.query("PRAGMA wal_checkpoint(PASSIVE)").get() as {
					log: number;
					checkpointed: number;
				};
				held = row.log > row.checkpointed;
			}
			return {
				path,
				level: reading ? "critical" : "ok",
				space: {
					key: "test",
					mountPath: home,
					freeBytes: reading ? 0 : 2 ** 40,
					totalBytes: 2 ** 41,
					checkedAt: Date.now(),
				},
			};
		});
		try {
			const result = await probeIn(home, {
				command: [
					process.execPath,
					"-e",
					`
				import {Database} from "bun:sqlite";
				const db = new Database(${JSON.stringify(path)}, {readonly:true});
				db.run("BEGIN");
				db.query("SELECT * FROM t").all();
				await Bun.write(${JSON.stringify(ready)}, "ready");
				await Bun.sleep(15000);
				db.run("ROLLBACK");
				db.close();
			`,
				],
			});
			expect(held, result.details).toBe(true);
			expect(result.status).toBe("unavailable");
			expect(result.details).toContain("Insufficient disk space");
			writer.run("INSERT INTO t (b) VALUES ('after scan')");
			expect(writer.query("PRAGMA wal_checkpoint(TRUNCATE)").get()).toMatchObject({
				busy: 0,
				log: 0,
			});
		} finally {
			assess.mockRestore();
			writer.close();
		}
	}, 25_000);
	test("does not report ok when output exceeds the capture cap and the report is cut off", async () => {
		createHealthyDb();
		const { MAX_PROBE_OUTPUT_BYTES } = await import("../integrity-check");
		// Flood stdout past the cap, then emit an `ok` report. Reading stops at the cap, so the
		// report never arrives — the verdict must degrade to inconclusive, never to healthy.
		const script = [
			`const pad = "x".repeat(64 * 1024) + "\\n";`,
			`for (let i = 0; i < ${Math.ceil((MAX_PROBE_OUTPUT_BYTES * 8) / (64 * 1024))}; i++) {`,
			`  process.stdout.write(pad);`,
			`}`,
			`await Bun.sleep(300);`,
			`console.log(${JSON.stringify(encodeIntegrityReport(report({ durationMs: 5 })))});`,
		].join("\n");
		const result = await probeIn(home, {
			command: [process.execPath, "-e", script],
		});
		expect(result.status).toBe("unavailable");
		expect(result.status).not.toBe("ok");
	}, 60_000);
});

describe("pending repair marker", () => {
	let home = "";
	let previousHome: string | undefined;

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "narrafork-integrity-state-"));
		previousHome = process.env.NARRAFORK_HOME;
		process.env.NARRAFORK_HOME = home;
	});

	afterEach(() => {
		if (previousHome === undefined) delete process.env.NARRAFORK_HOME;
		else process.env.NARRAFORK_HOME = previousHome;
		rmSync(home, { recursive: true, force: true });
	});

	test("is absent by default, persists a finding, and clears after repair", async () => {
		const { clearPendingDatabaseRepair, readPendingDatabaseRepair, writePendingDatabaseRepair } =
			await import("../integrity-state");

		expect(readPendingDatabaseRepair()).toBeNull();

		expect(
			writePendingDatabaseRepair({
				mode: "quick",
				details: "malformed database disk image",
				detectedAt: "2026-07-27T00:00:00.000Z",
			}).ok,
		).toBe(true);
		expect(readPendingDatabaseRepair()).toEqual({
			mode: "quick",
			details: "malformed database disk image",
			detectedAt: "2026-07-27T00:00:00.000Z",
			state: "pending",
			attempts: 0,
			lastAttemptAt: null,
		});

		clearPendingDatabaseRepair();
		expect(readPendingDatabaseRepair()).toBeNull();
		// Clearing an already-absent marker must not throw.
		expect(() => clearPendingDatabaseRepair()).not.toThrow();
	});

	test("reads a legacy marker (no state/attempts) as a fresh pending finding", async () => {
		const { readPendingDatabaseRepair, shouldAttemptAutomaticRepair } =
			await import("../integrity-state");
		writeFileSync(
			join(home, MARKER_FILE),
			JSON.stringify({
				mode: "full",
				details: "database disk image is malformed",
				detectedAt: "2026-01-01T00:00:00.000Z",
			}),
		);
		const marker = readPendingDatabaseRepair();
		expect(marker).not.toBeNull();
		if (!marker) return;
		expect(marker.state).toBe("pending");
		expect(marker.attempts).toBe(0);
		expect(marker.lastAttemptAt).toBeNull();
		expect(marker.mode).toBe("full");
		// A legacy finding remains pending but no longer authorizes an automatic repair.
		expect(shouldAttemptAutomaticRepair(marker)).toBe(true);
	});

	test("treats an unreadable marker as unknown: still flagged, but never auto-repaired", async () => {
		const { readPendingDatabaseRepair, shouldAttemptAutomaticRepair } =
			await import("../integrity-state");
		writeFileSync(join(home, MARKER_FILE), "{ truncated");
		const marker = readPendingDatabaseRepair();
		expect(marker).not.toBeNull();
		if (!marker) return;
		expect(marker.state).toBe("unknown");
		// A corrupt marker file is not evidence of a corrupt database: do not spend minutes of
		// blocking recovery on it, but do let the probe establish the real state.
		expect(shouldAttemptAutomaticRepair(marker)).toBe(false);
	});

	test("spends the attempt budget, then abandons automatic repair", async () => {
		const {
			MAX_AUTOMATIC_REPAIR_ATTEMPTS,
			abandonAutomaticRepair,
			readPendingDatabaseRepair,
			recordAutomaticRepairAttempt,
			shouldAttemptAutomaticRepair,
			writePendingDatabaseRepair,
		} = await import("../integrity-state");

		writePendingDatabaseRepair({
			mode: "quick",
			details: "malformed database disk image",
			detectedAt: "2026-07-27T00:00:00.000Z",
		});

		let marker = readPendingDatabaseRepair();
		expect(marker).not.toBeNull();
		if (!marker) return;

		for (let i = 1; i <= MAX_AUTOMATIC_REPAIR_ATTEMPTS; i++) {
			expect(shouldAttemptAutomaticRepair(marker)).toBe(true);
			const recorded = recordAutomaticRepairAttempt(marker);
			expect(recorded.write.ok).toBe(true);
			// The counter is durable, so a recovery that crashes or times out still burns budget.
			const reread = readPendingDatabaseRepair();
			expect(reread?.attempts).toBe(i);
			expect(reread?.lastAttemptAt).toBeTruthy();
			marker = recorded.repair;
		}

		expect(shouldAttemptAutomaticRepair(marker)).toBe(false);
		expect(abandonAutomaticRepair(marker).write.ok).toBe(true);

		const abandoned = readPendingDatabaseRepair();
		expect(abandoned).not.toBeNull();
		if (!abandoned) return;
		expect(abandoned.state).toBe("manual");
		expect(abandoned.attempts).toBe(MAX_AUTOMATIC_REPAIR_ATTEMPTS);
		// A later manual verification can clear the flag after the database is repaired.
		expect(shouldAttemptAutomaticRepair(abandoned)).toBe(false);
	});

	test("re-detecting corruption never resets the budget or revives abandoned repair", async () => {
		const { abandonAutomaticRepair, readPendingDatabaseRepair, recordCorruptionFinding } =
			await import("../integrity-state");

		const first = recordCorruptionFinding({
			mode: "quick",
			details: "malformed database disk image",
			detectedAt: "2026-07-27T00:00:00.000Z",
		});
		expect(first.action).toBe("recorded");

		// Still pending: the queued repair already covers this finding.
		expect(
			recordCorruptionFinding({
				mode: "quick",
				details: "malformed database disk image",
				detectedAt: "2026-07-28T00:00:00.000Z",
			}).action,
		).toBe("kept");

		const pending = readPendingDatabaseRepair();
		expect(pending).not.toBeNull();
		if (!pending) return;
		abandonAutomaticRepair({ ...pending, attempts: 2 });

		const again = recordCorruptionFinding({
			mode: "quick",
			details: "malformed database disk image",
			detectedAt: "2026-07-29T00:00:00.000Z",
		});
		expect(again.action).toBe("kept");
		expect(again.state).toBe("manual");
		const after = readPendingDatabaseRepair();
		expect(after?.state).toBe("manual");
		expect(after?.attempts).toBe(2);
	});

	test("a marker write failure is reported instead of thrown", async () => {
		const { writePendingDatabaseRepair } = await import("../integrity-state");
		// A regular file where the home directory should be: mkdir/write cannot succeed.
		const blocked = join(home, "blocked");
		writeFileSync(blocked, "not a directory");
		process.env.NARRAFORK_HOME = join(blocked, "home");
		const result = writePendingDatabaseRepair({
			mode: "quick",
			details: "malformed database disk image",
			detectedAt: "2026-07-27T00:00:00.000Z",
		});
		expect(result.ok).toBe(false);
		expect(result.error).toBeTruthy();
		process.env.NARRAFORK_HOME = home;
	});
});

describe("manual integrity checks", () => {
	let home = "";
	let previousHome: string | undefined;
	beforeEach(async () => {
		const { resetBackgroundIntegrityCheckForTests } = await import("../integrity-check");
		await resetBackgroundIntegrityCheckForTests();
		home = mkdtempSync(join(tmpdir(), "nf-manual-check-"));
		previousHome = process.env.NARRAFORK_HOME;
		process.env.NARRAFORK_HOME = home;
	});
	afterEach(async () => {
		const { resetBackgroundIntegrityCheckForTests } = await import("../integrity-check");
		await resetBackgroundIntegrityCheckForTests();
		if (previousHome === undefined) delete process.env.NARRAFORK_HOME;
		else process.env.NARRAFORK_HOME = previousHome;
		rmSync(home, { recursive: true, force: true });
	});

	test("unknown repair marker prompts a full check, not backup restoration", async () => {
		const { startDatabaseIntegrityCheck: start, getDatabaseIntegrityState: state } =
			await import("../integrity-check");
		writeFileSync(join(home, MARKER_FILE), "{");
		expect(state()).toMatchObject({ status: "idle", repair: "verify" });
		start("quick", { probe: async () => report() });
		await Promise.resolve();
		expect(state().repair).toBe("verify");
		start("full", { probe: async () => report({ mode: "full" }) });
		await Promise.resolve();
		expect(state().repair).toBeNull();
	});
	test("a manual full scan uses a real read-only subprocess and publishes its verdict", async () => {
		const { startDatabaseIntegrityCheck, getDatabaseIntegrityState, runIntegrityProbe } =
			await import("../integrity-check");
		const db = new Database(join(home, "narrafork.db"));
		db.run("CREATE TABLE t (value text unique)");
		db.close();
		const finished = Promise.withResolvers<IntegrityProbeReport>();
		const initial = startDatabaseIntegrityCheck("full", {
			probe: (mode, options) => {
				const work = runIntegrityProbe(mode, options);
				finished.resolve(work);
				return work;
			},
		});
		expect(initial.status).toBe("running");
		expect(await finished.promise).toMatchObject({ status: "ok", mode: "full" });
		expect(getDatabaseIntegrityState()).toMatchObject({
			id: initial.id,
			status: "ok",
			mode: "full",
			repair: null,
		});
	}, 30_000);
	test("coalesces starts, waits for actual cancellation and ignores stale ids", async () => {
		const {
			startDatabaseIntegrityCheck: start,
			getDatabaseIntegrityState: state,
			cancelDatabaseIntegrityCheck: cancel,
		} = await import("../integrity-check");
		const { readPendingDatabaseRepair } = await import("../integrity-state");
		const release = Promise.withResolvers<IntegrityProbeReport>();
		let calls = 0;
		let signal: AbortSignal | undefined;
		const options = {
			probe: (_mode: string, opts: { signal: AbortSignal }) => {
				calls++;
				signal = opts.signal;
				return release.promise;
			},
		};
		expect(state().status).toBe("idle");
		const first = start("full", options);
		expect(first).toMatchObject({ status: "running", mode: "full" });
		expect(start("quick", options)).toEqual(first);
		expect(cancel("stale")).toEqual(first);
		expect(signal?.aborted).toBe(false);
		expect(cancel(first.id ?? "").status).toBe("cancelling");
		expect(signal?.aborted).toBe(true);
		expect(start("full", options).status).toBe("cancelling");
		expect(calls).toBe(1);
		release.resolve(report({ status: "corrupt", mode: "full" }));
		await release.promise;
		expect(state().status).toBe("cancelled");
		expect(readPendingDatabaseRepair()).toBeNull();
		const next = start("quick", { probe: async () => report() });
		expect(next.id).not.toBe(first.id);
		expect(cancel(first.id ?? "")).toEqual(next);
		await Promise.resolve();
		expect(state().status).toBe("ok");
		expect(state().finishedAt).not.toBeNull();
	});

	test("a quick pass does not clear a previous full-check failure", async () => {
		const { startDatabaseIntegrityCheck: start, getDatabaseIntegrityState: state } =
			await import("../integrity-check");
		const { writePendingDatabaseRepair, readPendingDatabaseRepair } =
			await import("../integrity-state");
		writePendingDatabaseRepair({
			mode: "quick",
			details: "bad page",
			attempts: 1,
			detectedAt: new Date().toISOString(),
		});
		expect(state()).toMatchObject({ status: "idle", repair: "database" });
		start("full", {
			probe: async () =>
				report({ status: "corrupt", mode: "full", details: "missing index entry" }),
		});
		await Promise.resolve();
		expect(readPendingDatabaseRepair()).toMatchObject({ mode: "full", attempts: 1 });
		start("quick", { probe: async () => report() });
		await Promise.resolve();
		expect(state().repair).toBe("database");
		start("full", { probe: async () => report({ mode: "full" }) });
		await Promise.resolve();
		expect(state().repair).toBeNull();
	});
});
describe("manual probe bookkeeping", () => {
	let home = "";
	let previousHome: string | undefined;

	beforeEach(async () => {
		const { resetBackgroundIntegrityCheckForTests } = await import("../integrity-check");
		await resetBackgroundIntegrityCheckForTests();
		home = mkdtempSync(join(tmpdir(), "narrafork-integrity-book-"));
		previousHome = process.env.NARRAFORK_HOME;
		process.env.NARRAFORK_HOME = home;
	});

	afterEach(async () => {
		const { resetBackgroundIntegrityCheckForTests } = await import("../integrity-check");
		await resetBackgroundIntegrityCheckForTests();
		if (previousHome === undefined) delete process.env.NARRAFORK_HOME;
		else process.env.NARRAFORK_HOME = previousHome;
		rmSync(home, { recursive: true, force: true });
	});

	async function runWithVerdict(verdict: IntegrityProbeReport): Promise<void> {
		const { startDatabaseIntegrityCheck, getDatabaseIntegrityState } =
			await import("../integrity-check");
		expect(startDatabaseIntegrityCheck(verdict.mode, { probe: async () => verdict }).status).toBe(
			"running",
		);
		await Promise.resolve();
		expect(getDatabaseIntegrityState().status).toBe(verdict.status);
	}

	test("a corruption verdict flags the database for offline repair", async () => {
		const { readPendingDatabaseRepair } = await import("../integrity-state");
		await runWithVerdict(report({ status: "corrupt", details: "page 42 is never used" }));
		const marker = readPendingDatabaseRepair();
		expect(marker?.state).toBe("pending");
		expect(marker?.details).toBe("page 42 is never used");
		expect(marker?.attempts).toBe(0);
	});

	test("an index-only finding queues those indexes, not a database repair", async () => {
		const { readPendingDatabaseRepair, readPendingFtsRepair } = await import("../integrity-state");
		const details =
			'fts5: corruption found reading blob 137438953473 from table "narrator_blocks_fts"';
		await runWithVerdict(report({ status: "corrupt", details }));
		expect(readPendingDatabaseRepair()).toBeNull();
		expect(readPendingFtsRepair()).toMatchObject({ tables: ["narrator_blocks_fts"], details });
		// A second manual finding adds to the queue rather than replacing it.
		await runWithVerdict(
			report({ status: "corrupt", details: 'fts5: checksum mismatch for table "narrators_fts"' }),
		);
		expect(readPendingFtsRepair()?.tables).toEqual(["narrator_blocks_fts", "narrators_fts"]);
	});

	test("an inconclusive verdict never flags the database", async () => {
		const { readPendingDatabaseRepair } = await import("../integrity-state");
		await runWithVerdict(report({ status: "unavailable", details: "database busy" }));
		expect(readPendingDatabaseRepair()).toBeNull();
	});

	test("a passing verdict clears a marker left behind by abandoned automatic repair", async () => {
		const { readPendingDatabaseRepair, writePendingDatabaseRepair } =
			await import("../integrity-state");
		writePendingDatabaseRepair({
			mode: "quick",
			details: "malformed database disk image",
			detectedAt: "2026-07-27T00:00:00.000Z",
			state: "manual",
			attempts: 2,
		});
		await runWithVerdict(report({ status: "ok" }));
		// The whole point of probing an abandoned marker: a database fixed by hand stops being
		// flagged without anyone editing files under ~/.narrafork.
		expect(readPendingDatabaseRepair()).toBeNull();
	});

	test("corruption is logged even when the marker cannot be persisted", async () => {
		// A regular file where the home directory should be: every marker write fails.
		const blocked = join(home, "blocked");
		writeFileSync(blocked, "not a directory");
		process.env.NARRAFORK_HOME = join(blocked, "home");

		const errors: string[] = [];
		const spy = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
			errors.push(args.map(String).join(" "));
		});
		try {
			await runWithVerdict(report({ status: "corrupt", details: "malformed disk image" }));
		} finally {
			spy.mockRestore();
			process.env.NARRAFORK_HOME = home;
		}

		// The finding itself must survive a failed write — this used to be swallowed by an
		// unhandled rejection that also skipped the log line.
		expect(errors.some((line) => line.includes("Database corruption detected"))).toBe(true);
		expect(errors.some((line) => line.includes("Failed to persist the database repair flag"))).toBe(
			true,
		);
	});
});

describe("cancelBackgroundIntegrityCheck", () => {
	let home = "";
	let previousHome: string | undefined;

	beforeEach(async () => {
		const { resetBackgroundIntegrityCheckForTests } = await import("../integrity-check");
		await resetBackgroundIntegrityCheckForTests();
		home = mkdtempSync(join(tmpdir(), "narrafork-integrity-cancel-"));
		previousHome = process.env.NARRAFORK_HOME;
		process.env.NARRAFORK_HOME = home;
	});

	afterEach(async () => {
		const { resetBackgroundIntegrityCheckForTests } = await import("../integrity-check");
		await resetBackgroundIntegrityCheckForTests();
		if (previousHome === undefined) delete process.env.NARRAFORK_HOME;
		else process.env.NARRAFORK_HOME = previousHome;
		rmSync(home, { recursive: true, force: true });
	});

	test("shutdown closes manual admission even before the first scan", async () => {
		const { cancelBackgroundIntegrityCheck, startDatabaseIntegrityCheck } =
			await import("../integrity-check");
		await cancelBackgroundIntegrityCheck();
		expect(startDatabaseIntegrityCheck("quick").status).toBe("unavailable");
	});

	function fakeProbe() {
		writeFileSync(join(home, "narrafork.db"), "fake probe existence fixture");
		const exit = Promise.withResolvers<number>();
		const killed = Promise.withResolvers<void>();
		const terminated = Promise.withResolvers<void>();
		const signals: string[] = [];
		const proc = {
			exited: exit.promise,
			stdout: null,
			stderr: null,
			kill: (signal: string) => {
				signals.push(signal);
				if (signal === "SIGTERM") terminated.resolve();
				if (signal === "SIGKILL") killed.resolve();
			},
		};
		const started = Promise.withResolvers<void>();
		const spawn = spyOn(Bun, "spawn").mockImplementation(() => {
			started.resolve();
			return proc as unknown as ReturnType<typeof Bun.spawn>;
		});
		return {
			exit,
			killed,
			signals,
			spawn,
			started: started.promise,
			terminated: terminated.promise,
		};
	}
	test("escalates TERM to KILL but waits for the owned subprocess's real exit", async () => {
		const { cancelBackgroundIntegrityCheck, runIntegrityProbe, getIntegrityCheckShutdownSnapshot } =
			await import("../integrity-check");
		const fake = fakeProbe();
		try {
			const pending = runIntegrityProbe("quick");
			await fake.started;
			let stopped = false;
			const stopping = cancelBackgroundIntegrityCheck().then(() => {
				stopped = true;
			});
			const repeated = cancelBackgroundIntegrityCheck();
			await fake.terminated;
			expect(fake.signals).toEqual(["SIGTERM"]);
			await fake.killed.promise;
			expect(fake.signals).toEqual(["SIGTERM", "SIGKILL"]);
			expect(stopped).toBe(false);
			expect(getIntegrityCheckShutdownSnapshot().pendingProcesses).toBe(1);
			const blocked = await runIntegrityProbe("full");
			expect(blocked.status).toBe("unavailable");
			expect(fake.spawn).toHaveBeenCalledTimes(1);
			fake.exit.resolve(137);
			await Promise.all([stopping, repeated]);
			expect((await pending).status).toBe("unavailable");
			expect(getIntegrityCheckShutdownSnapshot()).toEqual({
				stopped: true,
				pendingProcesses: 0,
				pendingTasks: 0,
				scheduled: false,
			});
		} finally {
			fake.exit.resolve(137);
			await cancelBackgroundIntegrityCheck();
			fake.spawn.mockRestore();
		}
	});
	test("a deadline retains the live process and task until exited really resolves", async () => {
		const { cancelBackgroundIntegrityCheck, runIntegrityProbe, getIntegrityCheckShutdownSnapshot } =
			await import("../integrity-check");
		const fake = fakeProbe();
		try {
			const pending = runIntegrityProbe("quick");
			await fake.started;
			await expect(cancelBackgroundIntegrityCheck({ deadlineAt: Date.now() + 20 })).rejects.toThrow(
				"shutdown deadline",
			);
			expect(getIntegrityCheckShutdownSnapshot().pendingProcesses).toBe(1);
			expect(getIntegrityCheckShutdownSnapshot().pendingTasks).toBe(1);
			await fake.killed.promise;
			expect(fake.signals).toEqual(["SIGTERM", "SIGKILL"]);
			fake.exit.resolve(137);
			await pending;
			await cancelBackgroundIntegrityCheck();
			expect(getIntegrityCheckShutdownSnapshot().pendingProcesses).toBe(0);
		} finally {
			fake.exit.resolve(137);
			await cancelBackgroundIntegrityCheck();
			fake.spawn.mockRestore();
		}
	});
	test("external cancellation terminates its own probe and releases its listener", async () => {
		const { runIntegrityProbe, getIntegrityCheckShutdownSnapshot } =
			await import("../integrity-check");
		const fake = fakeProbe();
		const controller = new AbortController();
		const remove = spyOn(controller.signal, "removeEventListener");
		try {
			const pending = runIntegrityProbe("quick", { signal: controller.signal });
			await fake.started;
			controller.abort();
			await fake.terminated;
			expect(fake.signals).toEqual(["SIGTERM"]);
			fake.exit.resolve(143);
			expect((await pending).status).toBe("unavailable");
			expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
			expect(getIntegrityCheckShutdownSnapshot().pendingProcesses).toBe(0);
		} finally {
			fake.exit.resolve(143);
			fake.spawn.mockRestore();
			remove.mockRestore();
		}
	});
	test("a spawn failure leaves neither a live process nor an active task", async () => {
		const { cancelBackgroundIntegrityCheck, runIntegrityProbe, getIntegrityCheckShutdownSnapshot } =
			await import("../integrity-check");
		writeFileSync(join(home, "narrafork.db"), "fake existence fixture");
		const spawn = spyOn(Bun, "spawn").mockImplementation(() => {
			throw new Error("fake spawn failed");
		});
		try {
			expect((await runIntegrityProbe("quick")).details).toContain("fake spawn failed");
			await cancelBackgroundIntegrityCheck();
			expect(getIntegrityCheckShutdownSnapshot().pendingProcesses).toBe(0);
			expect(getIntegrityCheckShutdownSnapshot().pendingTasks).toBe(0);
		} finally {
			spawn.mockRestore();
		}
	});

	test("cancel waits for actual process exit and does not admit a replacement on a kill request", async () => {
		const { cancelBackgroundIntegrityCheck, runIntegrityProbe } =
			await import("../integrity-check");
		const db = new Database(join(home, "narrafork.db"));
		db.run("CREATE TABLE t (a integer primary key)");
		db.close();
		const original = Bun.spawn;
		const spawned = Promise.withResolvers<void>();
		const processes: ReturnType<typeof Bun.spawn>[] = [];
		let stopRequests = 0;
		const spawn = spyOn(Bun, "spawn").mockImplementation((command, options?) => {
			const child = original(command as string[], options as never) as ReturnType<typeof Bun.spawn>;
			processes.push(child);
			spawned.resolve();
			return new Proxy(child, {
				get(target, key) {
					if (key === "kill")
						return () => {
							stopRequests++;
						};
					return Reflect.get(target, key, target);
				},
			});
		});
		try {
			const first = runIntegrityProbe("quick", {
				command: [process.execPath, "-e", "await Bun.sleep(60000)"],
			});
			await spawned.promise;
			const second = runIntegrityProbe("quick");
			let finished = false;
			const closing = cancelBackgroundIntegrityCheck().then((value) => {
				finished = true;
				return value;
			});
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(stopRequests).toBe(1);
			expect(finished).toBe(false);
			expect(processes).toHaveLength(1);
			processes[0]?.kill("SIGKILL");
			expect(await closing).toEqual({ timerCleared: false, killed: 1 });
			expect((await first).status).toBe("unavailable");
			expect((await second).status).toBe("unavailable");
			expect(processes).toHaveLength(1);
		} finally {
			spawn.mockRestore();
			for (const child of processes) {
				child.kill("SIGKILL");
				await child.exited;
			}
		}
	});

	test("is safe to call when nothing is scheduled", async () => {
		const { cancelBackgroundIntegrityCheck } = await import("../integrity-check");
		expect(await cancelBackgroundIntegrityCheck()).toEqual({ timerCleared: false, killed: 0 });
	});
	test("drains an already-started scheduled task and suppresses its cancelled bookkeeping", async () => {
		const {
			startDatabaseIntegrityCheck,
			getDatabaseIntegrityState,
			cancelBackgroundIntegrityCheck,
			getIntegrityCheckShutdownSnapshot,
		} = await import("../integrity-check");
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<IntegrityProbeReport>();
		startDatabaseIntegrityCheck("quick", {
			probe: () => {
				started.resolve();
				return release.promise;
			},
		});
		await started.promise;
		await expect(cancelBackgroundIntegrityCheck({ deadlineAt: Date.now() + 10 })).rejects.toThrow(
			"shutdown deadline",
		);
		expect(getIntegrityCheckShutdownSnapshot().pendingTasks).toBe(1);
		release.resolve(report({ status: "corrupt" }));
		await cancelBackgroundIntegrityCheck();
		expect(getDatabaseIntegrityState().status).toBe("cancelled");
		expect((await import("../integrity-state")).readPendingDatabaseRepair()).toBeNull();
		expect(getIntegrityCheckShutdownSnapshot().pendingTasks).toBe(0);
	});
	test("is safe to call repeatedly when nothing is scheduled", async () => {
		const { cancelBackgroundIntegrityCheck } = await import("../integrity-check");
		await cancelBackgroundIntegrityCheck();
		await cancelBackgroundIntegrityCheck();
	});
});

describe("ensureFts clean-shutdown detection", () => {
	function createBaseTables(): Database {
		const db = new Database(":memory:");
		db.run("CREATE TABLE chapters (rowid integer primary key, title text, description text)");
		db.run("CREATE TABLE narrators (rowid integer primary key, title text)");
		db.run("CREATE TABLE narrator_messages (rowid integer primary key, content_text text)");
		// A clean restart already has its FTS tables and sync triggers installed.
		ensureFts(db, { wasClean: true });
		return db;
	}

	test("trusts the caller's wasClean flag after the marker was already consumed", () => {
		const db = createBaseTables();
		try {
			markCleanShutdown(db);
			// Startup consumes (and zeroes) the marker before ensureFts runs, so re-reading the
			// pragma inside ensureFts would misreport a clean shutdown as unclean.
			const { wasClean } = consumeCleanShutdownState(db);
			expect(wasClean).toBe(true);

			expect(ensureFts(db, { wasClean }).rebuilt).toBe(false);
		} finally {
			db.close();
		}
	});

	test("does not verify indexes following an unclean shutdown", () => {
		const db = createBaseTables();
		try {
			const { wasClean } = consumeCleanShutdownState(db);
			expect(wasClean).toBe(false);
			const run = spyOn(db, "run");
			try {
				// FTS5's integrity-check needs the write lock and reads the whole index: on a large
				// database startup sat in it before listening. The subprocess quick_check covers it.
				expect(ensureFts(db, { wasClean }).rebuilt).toBe(false);
				expect(run.mock.calls.some(([sql]) => /integrity-check|rebuild/.test(String(sql)))).toBe(
					false,
				);
			} finally {
				run.mockRestore();
			}
		} finally {
			db.close();
		}
	});
});
