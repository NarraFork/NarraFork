/**
 * The one-time removal of the old saved coordinator outputs (P5): the whole
 * `coordinator-outputs/` directory under the data directory is renamed away and removed, in the
 * background, with leftovers of earlier starts, without touching anything beside it or behind a
 * symlink, and a stop is honoured.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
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
	LEGACY_REMOVING_PREFIX,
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
/** The old directory and any renamed copy of it still under the data directory. */
const leftovers = () =>
	readdirSync(testHome).filter((name) => name.startsWith(LEGACY_COORDINATOR_OUTPUTS_DIRNAME));

/** The old layout: one directory per coordinator with hash-named parts. */
function seed(coordinators: number, dir = root()): void {
	for (let i = 0; i < coordinators; i++) {
		const narratorDir = join(dir, `narrator${i}`);
		mkdirSync(narratorDir, { recursive: true });
		writeFileSync(join(narratorDir, `${"a".repeat(32)}.txt`), `output ${i}\n`);
		writeFileSync(join(narratorDir, `${"b".repeat(32)}.part1of2.txt`), "x".repeat(1000));
	}
}

async function waitUntilGone(): Promise<void> {
	const deadline = Date.now() + 5_000;
	while (leftovers().length > 0 && Date.now() < deadline) await Bun.sleep(5);
}

afterEach(() => {
	for (const name of leftovers()) rmSync(join(testHome, name), { recursive: true, force: true });
});

describe("removing the old saved coordinator outputs", () => {
	test("is under the data directory, named as before", () => {
		expect(root()).toBe(join(testHome, LEGACY_COORDINATOR_OUTPUTS_DIRNAME));
		expect(LEGACY_COORDINATOR_OUTPUTS_DIRNAME).toBe("coordinator-outputs");
		expect(LEGACY_REMOVING_PREFIX).toBe("coordinator-outputs.removing-");
	});

	test("removes the whole directory and nothing beside it", async () => {
		seed(3);
		const beside = join(testHome, "tool-outputs");
		mkdirSync(beside, { recursive: true });
		writeFileSync(join(beside, "keep.txt"), "kept");
		expect(await removeLegacyCoordinatorOutputs()).toEqual({ removed: 3, complete: true });
		expect(leftovers()).toEqual([]);
		expect(readFileSync(join(beside, "keep.txt"), "utf8")).toBe("kept");
		// Once gone, a later start finds nothing to do.
		expect(await removeLegacyCoordinatorOutputs()).toBeNull();
	});

	test("renames the directory away before removing anything inside it", async () => {
		seed(3);
		// Stopped before the first entry: the directory is already out of the way, whole.
		expect(await removeLegacyCoordinatorOutputs(() => true)).toEqual({
			removed: 0,
			complete: false,
		});
		expect(existsSync(root())).toBe(false);
		const [renamed, ...rest] = leftovers();
		expect(rest).toEqual([]);
		expect(renamed).toStartWith(LEGACY_REMOVING_PREFIX);
		expect(readdirSync(join(testHome, renamed as string)).sort()).toEqual([
			"narrator0",
			"narrator1",
			"narrator2",
		]);
		// The next start picks the renamed copy up.
		expect(await removeLegacyCoordinatorOutputs()).toEqual({ removed: 3, complete: true });
		expect(leftovers()).toEqual([]);
	});

	test("picks up renamed copies an earlier start left, beside a new directory", async () => {
		seed(2, join(testHome, `${LEGACY_REMOVING_PREFIX}123-1`));
		seed(1, join(testHome, `${LEGACY_REMOVING_PREFIX}456-2`));
		seed(1);
		expect(await removeLegacyCoordinatorOutputs()).toEqual({ removed: 4, complete: true });
		expect(leftovers()).toEqual([]);
	});

	test("keeps a name that only shares the prefix, never made by a rename", async () => {
		const backup = join(testHome, `${LEGACY_REMOVING_PREFIX}backup`);
		seed(1, backup);
		seed(1);
		expect(await removeLegacyCoordinatorOutputs()).toEqual({ removed: 1, complete: true });
		expect(leftovers()).toEqual([`${LEGACY_REMOVING_PREFIX}backup`]);
		expect(readdirSync(backup)).toEqual(["narrator0"]);
	});

	test("never follows a symlink: inside, in place of the directory, or as a renamed copy", async () => {
		const outside = join(testHome, "outside");
		mkdirSync(outside, { recursive: true });
		writeFileSync(join(outside, "precious.txt"), "precious");
		seed(1);
		symlinkSync(outside, join(root(), "linked"));
		expect(await removeLegacyCoordinatorOutputs()).toEqual({ removed: 2, complete: true });
		expect(readFileSync(join(outside, "precious.txt"), "utf8")).toBe("precious");

		symlinkSync(outside, root());
		expect(await removeLegacyCoordinatorOutputs()).toEqual({ removed: 0, complete: true });
		expect(leftovers()).toEqual([]);
		expect(readFileSync(join(outside, "precious.txt"), "utf8")).toBe("precious");

		// A renamed copy that is (or became) a symlink is unlinked, never walked.
		symlinkSync(outside, join(testHome, `${LEGACY_REMOVING_PREFIX}9-9`));
		expect(await removeLegacyCoordinatorOutputs()).toEqual({ removed: 0, complete: true });
		expect(leftovers()).toEqual([]);
		expect(readFileSync(join(outside, "precious.txt"), "utf8")).toBe("precious");
	});

	test("a stop between entries leaves the rest for the next start", async () => {
		seed(4);
		let looks = 0;
		const result = await removeLegacyCoordinatorOutputs(() => ++looks > 3);
		expect(result).toEqual({ removed: 2, complete: false });
		expect(leftovers()).toHaveLength(1);
		expect(await removeLegacyCoordinatorOutputs()).toEqual({ removed: 2, complete: true });
		expect(leftovers()).toEqual([]);
	});

	test("starting does not wait for it; it finishes in the background", async () => {
		seed(2);
		const stop = startCoordinatorMaintenance();
		// Startup returns at once: nothing is renamed or removed synchronously.
		expect(existsSync(root())).toBe(true);
		await waitUntilGone();
		expect(leftovers()).toEqual([]);
		await stop();
	});

	test("a stop right after the start drains without removing more", async () => {
		seed(2);
		const stop = startCoordinatorMaintenance();
		await stop();
		// Stopped before its first entry: what is there waits for the next start.
		expect(leftovers()).toHaveLength(1);
		const next = startCoordinatorMaintenance();
		await waitUntilGone();
		await next();
		expect(leftovers()).toEqual([]);
	});

	test("with nothing there it starts and stops quietly", async () => {
		const stop = startCoordinatorMaintenance();
		await stop();
		expect(leftovers()).toEqual([]);
	});
});
