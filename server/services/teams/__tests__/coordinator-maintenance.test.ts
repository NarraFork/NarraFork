/**
 * The one-time removal of the old saved coordinator outputs (P5): the whole
 * `coordinator-outputs/` directory under the data directory goes, in the background, without
 * touching anything beside it or behind a symlink, and a stop is honoured.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const previousHome = process.env.NARRAFORK_HOME;
const testHome = mkdtempSync(join(tmpdir(), "narrafork-coordinator-maintenance-"));
process.env.NARRAFORK_HOME = testHome;
process.env.NARRAFORK_ALLOW_MULTIPLE = "1";

const {
	LEGACY_COORDINATOR_OUTPUTS_DIRNAME,
	legacyCoordinatorOutputsRoot,
	removeLegacyCoordinatorOutputs,
	startCoordinatorMaintenance,
} = await import("../coordinator-maintenance");

afterAll(() => {
	if (previousHome === undefined) delete process.env.NARRAFORK_HOME;
	else process.env.NARRAFORK_HOME = previousHome;
	rmSync(testHome, { recursive: true, force: true });
});

const root = () => legacyCoordinatorOutputsRoot();

/** The old layout: one directory per coordinator with hash-named parts. */
function seed(coordinators: number): void {
	for (let i = 0; i < coordinators; i++) {
		const dir = join(root(), `narrator${i}`);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, `${"a".repeat(32)}.txt`), `output ${i}\n`);
		writeFileSync(join(dir, `${"b".repeat(32)}.part1of2.txt`), "x".repeat(1000));
	}
}

afterEach(() => {
	rmSync(root(), { recursive: true, force: true });
});

describe("removing the old saved coordinator outputs", () => {
	test("is under the data directory, named as before", () => {
		expect(root()).toBe(join(testHome, LEGACY_COORDINATOR_OUTPUTS_DIRNAME));
		expect(LEGACY_COORDINATOR_OUTPUTS_DIRNAME).toBe("coordinator-outputs");
	});

	test("removes the whole directory and nothing beside it", async () => {
		seed(3);
		const beside = join(testHome, "tool-outputs");
		mkdirSync(beside, { recursive: true });
		writeFileSync(join(beside, "keep.txt"), "kept");
		expect(await removeLegacyCoordinatorOutputs()).toEqual({ removed: 3, complete: true });
		expect(existsSync(root())).toBe(false);
		expect(readFileSync(join(beside, "keep.txt"), "utf8")).toBe("kept");
		// Once gone, a later start finds nothing to do.
		expect(await removeLegacyCoordinatorOutputs()).toBeNull();
	});

	test("never follows a symlink, inside or in place of the directory", async () => {
		const outside = join(testHome, "outside");
		mkdirSync(outside, { recursive: true });
		writeFileSync(join(outside, "precious.txt"), "precious");
		seed(1);
		symlinkSync(outside, join(root(), "linked"));
		expect(await removeLegacyCoordinatorOutputs()).toEqual({ removed: 2, complete: true });
		expect(readFileSync(join(outside, "precious.txt"), "utf8")).toBe("precious");

		symlinkSync(outside, root());
		expect(await removeLegacyCoordinatorOutputs()).toEqual({ removed: 0, complete: true });
		expect(existsSync(root())).toBe(false);
		expect(readFileSync(join(outside, "precious.txt"), "utf8")).toBe("precious");
	});

	test("a stop between entries leaves the rest for the next start", async () => {
		seed(4);
		let looks = 0;
		const result = await removeLegacyCoordinatorOutputs(() => ++looks > 2);
		expect(result).toEqual({ removed: 2, complete: false });
		expect(existsSync(root())).toBe(true);
		expect(await removeLegacyCoordinatorOutputs()).toEqual({ removed: 2, complete: true });
		expect(existsSync(root())).toBe(false);
	});

	test("starting does not wait for it; it finishes in the background", async () => {
		seed(2);
		const stop = startCoordinatorMaintenance();
		// Startup returns at once: nothing is removed synchronously.
		expect(existsSync(root())).toBe(true);
		const deadline = Date.now() + 5_000;
		while (existsSync(root()) && Date.now() < deadline) await Bun.sleep(5);
		expect(existsSync(root())).toBe(false);
		await stop();
	});

	test("a stop right after the start drains without removing more", async () => {
		seed(2);
		const stop = startCoordinatorMaintenance();
		await stop();
		// Stopped before its first entry: what is there waits for the next start.
		expect(existsSync(root())).toBe(true);
		const next = startCoordinatorMaintenance();
		const deadline = Date.now() + 5_000;
		while (existsSync(root()) && Date.now() < deadline) await Bun.sleep(5);
		await next();
		expect(existsSync(root())).toBe(false);
	});

	test("with nothing there it starts and stops quietly", async () => {
		const stop = startCoordinatorMaintenance();
		await stop();
		expect(existsSync(root())).toBe(false);
	});
});
