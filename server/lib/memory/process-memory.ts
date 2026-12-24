import { heapStats } from "bun:jsc";
import { readFile } from "node:fs/promises";
import type { MemoryAccount, MemoryReport } from "@shared/memory-diagnostics";

/** Private memory by kind of mapping, swapped-out pages included. */
export interface MappedMemory {
	general: number;
	jitCode: number;
	structures: number;
	stacks: number;
	files: number;
	/** Address space WebAssembly memories hold but cannot use yet; null where it is not listed. */
	wasmReserve: number | null;
}

const KIB = 1024;
/** JSC reserves exactly this much address space for object shapes. */
const STRUCTURE_REGION_BYTES = 4 * KIB ** 3;
/**
 * JSC reserves over 4 GiB for each WebAssembly memory, and the allocator counts all of it as
 * live. The unused rest stays inaccessible; nothing else reserves that much at once.
 */
const WASM_RESERVE_MIN_BYTES = KIB ** 3;
const MAPPING = /^([0-9a-f]+)-([0-9a-f]+) (\S{4}) [0-9a-f]+ [0-9a-f]+:[0-9a-f]+ \d+(?:\s+(.*))?$/;

function noMappings() {
	return { general: 0, jitCode: 0, structures: 0, stacks: 0, files: 0 };
}

/** Splits `/proc/self/smaps`. Names of anonymous mappings exist only on some kernels. */
export function parseSmaps(text: string): MappedMemory {
	const mapped = { ...noMappings(), wasmReserve: 0 };
	let kind: keyof ReturnType<typeof noMappings> = "general";
	for (const line of text.split("\n")) {
		const header = MAPPING.exec(line);
		if (header) {
			const [, start, end, permissions, name = ""] = header;
			const size = Number.parseInt(end, 16) - Number.parseInt(start, 16);
			if (name.startsWith("/")) kind = "files";
			else if (/stack/i.test(name)) kind = "stacks";
			else if (permissions.includes("x")) kind = "jitCode";
			else if (/JSStructureHeap/.test(name) || (!name && size === STRUCTURE_REGION_BYTES))
				kind = "structures";
			else kind = "general";
			if (!name && permissions === "---p" && size >= WASM_RESERVE_MIN_BYTES)
				mapped.wasmReserve += size;
			continue;
		}
		mapped[kind] += privateKib(line) * KIB;
	}
	return mapped;
}

function privateKib(line: string): number {
	const field = /^(?:Anonymous|Swap):\s+(\d+) kB$/.exec(line);
	return field ? Number(field[1]) : 0;
}

/** Null where the system has no such file. */
async function readProc(name: "smaps" | "smaps_rollup"): Promise<string | null> {
	if (process.platform !== "linux") return null;
	return readFile(`/proc/self/${name}`, "utf8").catch(() => null);
}

/** Private memory of the whole process: about a millisecond, off the main thread on Linux. */
export async function readPrivateBytes(): Promise<number> {
	const rollup = await readProc("smaps_rollup");
	if (!rollup) return Bun.unsafe.memoryFootprint() ?? process.memoryUsage.rss();
	return rollup.split("\n").reduce((sum, line) => sum + privateKib(line) * KIB, 0);
}

export interface AllocatorStats {
	committed: number;
	live: number;
	/** The part of `live` in blocks too large for a size class. */
	huge: number;
	sizes: { blockBytes: number; count: number }[];
}

export interface MainHeapStats {
	used: number;
	capacity: number;
	external: number;
	objects: number;
	types: Record<string, number>;
	allocator: AllocatorStats;
}

/**
 * Bun 1.5 adds mimalloc's process-wide counters to `heapStats()`, but not to its types. They
 * cover every thread: JS heaps, SQLite and native allocations all come from this allocator.
 */
interface MimallocCounters {
	committed?: { current?: number };
	allocated?: { current?: number };
	malloc_huge?: { current?: number };
	malloc_bins?: { block_size: number; current: number }[];
}

/** Counts every object by type: about 40 ms per million objects on the main thread. */
export function readMainHeap(): MainHeapStats {
	const stats = heapStats() as ReturnType<typeof heapStats> & { mimalloc?: MimallocCounters };
	return {
		used: stats.heapSize,
		capacity: Math.max(stats.heapCapacity, stats.heapSize),
		external: stats.extraMemorySize,
		objects: stats.objectCount,
		types: stats.objectTypeCounts,
		allocator: {
			committed: stats.mimalloc?.committed?.current ?? 0,
			live: stats.mimalloc?.allocated?.current ?? 0,
			huge: stats.mimalloc?.malloc_huge?.current ?? 0,
			sizes: (stats.mimalloc?.malloc_bins ?? []).map((bin) => ({
				blockBytes: bin.block_size,
				count: Math.max(0, bin.current),
			})),
		},
	};
}

/** Each reservation is 4 GiB and a little more, far beyond any real buffer in the process. */
function estimateWasmReserve(huge: number): number {
	const reservation = 4 * KIB ** 3;
	return Math.floor(huge / reservation) * reservation;
}

/** Everything is `general` where the system reports one number for the whole process. */
export async function readMappedMemory(): Promise<{
	source: MemoryReport["source"];
	mapped: MappedMemory;
}> {
	const smaps = await readProc("smaps");
	if (smaps) return { source: "smaps", mapped: parseSmaps(smaps) };
	const general = await readPrivateBytes();
	return {
		source: "footprint",
		mapped: { ...noMappings(), general, wasmReserve: null },
	};
}

/**
 * SQLite allocates one block per cached page: the page plus its header. With 4 KiB pages that
 * is the 4608-byte size class, which little else in the process uses.
 */
const SQLITE_PAGE_BLOCK_BYTES = 4608;

/** The allocator's counters without the address space that WebAssembly only reserves. */
export function withoutWasmReserve(
	allocator: AllocatorStats,
	mapped: MappedMemory,
): AllocatorStats {
	const reserve = Math.min(
		mapped.wasmReserve ?? estimateWasmReserve(allocator.huge),
		allocator.huge,
	);
	return {
		...allocator,
		committed: allocator.committed - reserve,
		live: allocator.live - reserve,
		huge: allocator.huge - reserve,
	};
}

/** Splits the process total. The parts add up exactly, whatever the counters say. */
export function accountMemory(input: {
	mapped: MappedMemory;
	main: { used: number; capacity: number };
	workers: readonly { used: number; capacity: number }[];
	allocator: AllocatorStats;
}): MemoryAccount {
	const { mapped, main, workers, allocator } = input;
	const totalBytes =
		mapped.general + mapped.jitCode + mapped.structures + mapped.stacks + mapped.files;
	const workerHeaps = workers.reduce((sum, heap) => sum + heap.used, 0);
	const workerCapacity = workers.reduce((sum, heap) => sum + heap.capacity, 0);
	const outsideHeaps = Math.max(0, allocator.live - main.capacity - workerCapacity);
	const pages = allocator.sizes.find((size) => size.blockBytes === SQLITE_PAGE_BLOCK_BYTES);
	const sqlitePages = Math.min(outsideHeaps, (pages?.count ?? 0) * SQLITE_PAGE_BLOCK_BYTES);
	const attributed = {
		mainHeap: main.used,
		mainHeapFree: main.capacity - main.used,
		workerHeaps,
		workerHeapsFree: workerCapacity - workerHeaps,
		sqlitePages,
		nativeOther: outsideHeaps - sqlitePages,
		// Committed pages the program never touched are in no process total, so cap by it.
		allocatorFree: Math.max(0, Math.min(mapped.general, allocator.committed) - allocator.live),
		jitCode: mapped.jitCode,
		structures: mapped.structures,
		stacks: mapped.stacks,
		files: mapped.files,
	};
	const known = Object.values(attributed).reduce((sum, bytes) => sum + bytes, 0);
	return { totalBytes, parts: { ...attributed, unattributed: totalBytes - known } };
}
