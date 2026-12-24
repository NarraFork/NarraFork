import { expect, test } from "bun:test";
import { accountMemory, parseSmaps, readMappedMemory, readPrivateBytes } from "./process-memory";

const KIB = 1024;
const region = (range: string, permissions: string, name: string, anonymous: number, swap = 0) =>
	`${range} ${permissions} 00000000 00:00 0 ${name ? `                 ${name}` : ""}
Size:               1024 kB
Rss:                ${anonymous} kB
Anonymous:          ${anonymous} kB
Swap:               ${swap} kB
SwapPss:            ${swap} kB
VmFlags: rd wr mr mw me ac`;

test("mappings are split by kind, with swapped pages counted", () => {
	const smaps = [
		region("400000-500000", "r-xp", "/opt/narrafork", 4),
		region("7f0000000000-7f0040000000", "rw-p", "", 700, 23),
		region("7f1000000000-7f1100000000", "rw-p", "", 16),
		region("7f2000000000-7f2040000000", "rwxp", "", 43),
		region("7ffd00000000-7ffd00100000", "rw-p", "[stack]", 1),
		region("7f3000000000-7f3000100000", "rw-p", "[anon:JSStructureHeap]", 2),
	].join("\n");
	expect(parseSmaps(smaps)).toEqual({
		files: 4 * KIB,
		general: 723 * KIB,
		structures: 18 * KIB,
		jitCode: 43 * KIB,
		stacks: KIB,
	});
});

const mapped = { general: 723, jitCode: 43, structures: 16, stacks: 1, files: 4 };

test("the parts add up to the process total", () => {
	const { totalBytes, parts } = accountMemory({
		mapped,
		main: { used: 100, capacity: 120 },
		workers: [
			{ used: 20, capacity: 25 },
			{ used: 5, capacity: 5 },
		],
		allocator: { committed: 700, live: 400, sizes: [] },
	});
	expect(totalBytes).toBe(787);
	expect(Object.values(parts).reduce((sum, bytes) => sum + bytes, 0)).toBe(totalBytes);
	expect(parts).toMatchObject({
		mainHeap: 100,
		mainHeapFree: 20,
		workerHeaps: 25,
		workerHeapsFree: 5,
		nativeOther: 250,
		allocatorFree: 300,
		unattributed: 23,
	});
});

test("cached SQLite pages come out of the live native bytes, never more than there are", () => {
	const account = (live: number) =>
		accountMemory({
			mapped,
			main: { used: 0, capacity: 0 },
			workers: [],
			allocator: { committed: 700, live, sizes: [{ blockBytes: 4608, count: 1 }] },
		}).parts;
	expect(account(5000)).toMatchObject({ sqlitePages: 4608, nativeOther: 392 });
	expect(account(100)).toMatchObject({ sqlitePages: 100, nativeOther: 0 });
});

test("this process can be read", async () => {
	expect(await readPrivateBytes()).toBeGreaterThan(1024 * 1024);
	const { source, mapped: own } = await readMappedMemory();
	expect(source).toBe(process.platform === "linux" ? "smaps" : "footprint");
	expect(own.general).toBeGreaterThan(1024 * 1024);
});
