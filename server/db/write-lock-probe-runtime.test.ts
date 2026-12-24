/**
 * The other processes the write-lock probe names when the lock is held outside this process.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WriteLockProbeSnapshot } from "./write-lock-probe";
import {
	findDatabaseFileHolders,
	type HolderLookup,
	lockVerdict,
} from "./write-lock-probe-runtime";

describe("findDatabaseFileHolders", () => {
	test.skipIf(process.platform === "win32")(
		"never names this process, and never throws",
		async () => {
			const root = mkdtempSync(join(tmpdir(), "nf-lock-holders-"));
			const path = join(root, "test.db");
			const db = new Database(path);
			try {
				db.run("PRAGMA journal_mode = WAL");
				db.run("CREATE TABLE t (v INTEGER)");
				const found = await findDatabaseFileHolders(path);
				// Without lsof on the machine the lookup reports itself unavailable.
				expect(["found", "unavailable"]).toContain(found.status);
				if (found.status === "found")
					expect(found.processes.some((holder) => holder.pid === process.pid)).toBe(false);
			} finally {
				db.close();
				rmSync(root, { recursive: true, force: true });
			}
		},
	);

	test.skipIf(process.platform !== "win32")("is not attempted on Windows", async () => {
		expect(await findDatabaseFileHolders("C:\\\\nowhere.db")).toEqual({ status: "not_supported" });
	});
});

describe("lockVerdict", () => {
	const sampling = (inProcessWriters: string[] = []): WriteLockProbeSnapshot => ({
		state: "sampling",
		sampledMs: 12_000,
		samples: 480,
		observedHeld: true,
		triggers: ["updateMessageUsage"],
		inProcessWriters,
	});
	const found: HolderLookup = { status: "found", processes: [{ pid: 7, command: "rsync" }] };
	// The retry loop giving up started failing 30 s ago.
	const loop = { startedAgoMs: 30_000 };
	const noLookup = async (): Promise<HolderLookup> => {
		throw new Error("not expected");
	};

	test("a running probe with no busy writer here blames another program and lists them", async () => {
		let lookups = 0;
		const verdict = await lockVerdict(
			sampling(),
			{ status: "unavailable" },
			async () => {
				lookups++;
				return found;
			},
			loop,
		);
		// Cached holders belong to an earlier report, so this episode looks again.
		expect(lookups).toBe(1);
		expect(verdict).toEqual({
			holder: "outside_this_process",
			heldMs: 12_000,
			inProcessWriters: [],
			processes: [{ pid: 7, command: "rsync" }],
		});
	});

	test("a busy writer here is named and no process lookup runs", async () => {
		expect(await lockVerdict(sampling(["token-recalculation"]), undefined, noLookup, loop)).toEqual(
			{
				holder: "in_process_writer",
				heldMs: 12_000,
				inProcessWriters: ["token-recalculation"],
			},
		);
	});

	test("a report counts only if the lock was still held when it ended during this loop", async () => {
		const report = {
			state: "reported" as const,
			outcome: "still_held" as const,
			observedHeld: true,
			heldMs: 30_000,
			samples: 1_200,
			triggers: [],
			inProcessWriters: [],
			holder: "outside_this_process" as const,
		};
		expect(
			await lockVerdict({ ...report, endedAgoMs: 5_000 }, found, noLookup, loop),
		).toMatchObject({
			heldMs: 30_000,
			processes: [{ pid: 7, command: "rsync" }],
		});
		// Ended before this loop's first failure: an earlier episode.
		expect(
			await lockVerdict({ ...report, endedAgoMs: 40_000 }, found, noLookup, loop),
		).toBeUndefined();
		// The lock came free: the loop then failed on another lock the probe never sampled.
		expect(
			await lockVerdict(
				{ ...report, outcome: "released", endedAgoMs: 5_000 },
				found,
				noLookup,
				loop,
			),
		).toBeUndefined();
		expect(
			await lockVerdict({ ...report, endedAgoMs: 0, observedHeld: false }, found, noLookup, loop),
		).toBeUndefined();
		expect(await lockVerdict(undefined, found, noLookup, loop)).toBeUndefined();
	});

	test("without a process list the verdict still says another program held it", async () => {
		expect(
			await lockVerdict(sampling(), undefined, async () => ({ status: "not_supported" }), loop),
		).toEqual({ holder: "outside_this_process", heldMs: 12_000, inProcessWriters: [] });
	});
});
