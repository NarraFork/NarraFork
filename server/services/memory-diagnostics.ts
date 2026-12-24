import { heapSize } from "bun:jsc";
import type {
	MemoryAccount,
	MemoryHolderUsage,
	MemoryReport,
	MemorySample,
	MemorySessionUsage,
	MemoryWorkerThread,
} from "@shared/memory-diagnostics";
import { AppError } from "../lib/errors";
import { hotSafe, hotSafeValues, hotTimer } from "../lib/hot-safe";
import { type MemoryHolder, memoryHolders, memorySideTables } from "../lib/memory/holders";
import {
	accountMemory,
	type MainHeapStats,
	readMainHeap,
	readMappedMemory,
	readPrivateBytes,
} from "../lib/memory/process-memory";
import { MemoryWalker } from "../lib/memory/walk";
import { APP_VERSION } from "../lib/version";
import { type LiveWorkerThread, liveWorkerThreads } from "../lib/worker-runtime/lifecycle";

const SAMPLE_INTERVAL_MS = 5 * 60_000;
/** One day of samples. */
const MAX_SAMPLES = 288;
/** An idle thread answers in about a millisecond; a busy one only once its task yields. */
const WORKER_ANSWER_MS = 1_000;
/** Freed pages go back to the system up to a second after a collection. */
const ALLOCATOR_SETTLE_MS = 1_500;
const WALK_MAX_MS = 20_000;
/** The walk remembers what it counted, at roughly 50 bytes each. */
const WALK_MAX_VISITED = 2_000_000;
const LISTED_HOLDERS = 30;
const LISTED_SESSIONS = 20;
const LISTED_TYPES = 25;
const LISTED_SIZES = 12;

const samples = hotSafe("memory.samples", () => [] as MemorySample[]);
const state = hotSafe("memory.report", () => ({ collecting: false }));

/** Keeps a day of coarse samples, so growth can be told from a plateau after the fact. */
export function startMemorySampling(): void {
	const sample = () => void recordMemorySample().catch(() => {});
	hotTimer("memory.sampler", () => {
		const timer = setInterval(sample, SAMPLE_INTERVAL_MS);
		timer.unref();
		return timer;
	});
	sample();
}

export async function recordMemorySample(): Promise<void> {
	samples.push({
		at: Date.now(),
		totalBytes: await readPrivateBytes(),
		mainHeapBytes: heapSize(),
		workers: liveWorkerThreads().length,
	});
	if (samples.length > MAX_SAMPLES) samples.splice(0, samples.length - MAX_SAMPLES);
}

/**
 * One report of where the process's private memory is. Collected only on request: counting
 * the main heap pauses the main thread for about 40 ms per million objects, a collection for
 * about as long; sizing the caches runs in 5 ms slices. One report runs at a time.
 */
export async function collectMemoryReport(options: {
	gc: boolean;
	signal?: AbortSignal;
}): Promise<MemoryReport> {
	if (state.collecting) {
		throw new AppError("A memory report is already being collected", 409, "MEMORY_REPORT_BUSY");
	}
	state.collecting = true;
	try {
		let gc: MemoryReport["gc"] = null;
		if (options.gc) {
			const { account: before } = await measureProcess();
			const startedAt = performance.now();
			Bun.gc(true);
			gc = { before, pauseMs: Math.round(performance.now() - startedAt) };
			await Bun.sleep(ALLOCATOR_SETTLE_MS);
			options.signal?.throwIfAborted();
		}
		// Sizing the holders allocates, so the process is measured before it.
		const process_ = await measureProcess();
		const held = await measureHolders(process_.heap, options.signal);
		return {
			at: Date.now(),
			version: APP_VERSION,
			platform: `${process.platform}-${process.arch}`,
			bun: Bun.version,
			uptimeMs: Math.round(process.uptime() * 1000),
			rssBytes: process_.rssBytes,
			source: process_.source,
			account: process_.account,
			gc,
			allocator: {
				committedBytes: process_.heap.allocator.committed,
				liveBytes: process_.heap.allocator.live,
				largestSizes: process_.heap.allocator.sizes
					.map((size) => ({ ...size, bytes: size.blockBytes * size.count }))
					.sort((a, b) => b.bytes - a.bytes)
					.slice(0, LISTED_SIZES),
			},
			mainHeap: {
				usedBytes: process_.heap.used,
				externalBytes: process_.heap.external,
				objects: process_.heap.objects,
				types: Object.entries(process_.heap.types)
					.map(([name, count]) => ({ name, count }))
					.sort((a, b) => b.count - a.count)
					.slice(0, LISTED_TYPES),
			},
			workers: process_.workers,
			...held,
			samples: [...samples],
		};
	} finally {
		state.collecting = false;
	}
}

async function measureProcess() {
	// Busy threads can take a second to give up on; read the rest together afterwards.
	const workers = await Promise.all(liveWorkerThreads().map(measureWorker));
	const { source, mapped } = await readMappedMemory();
	const heap = readMainHeap();
	const account: MemoryAccount = accountMemory({
		mapped,
		main: heap,
		workers: workers.flatMap(({ heap: worker }) =>
			worker ? [{ used: worker.usedBytes, capacity: worker.capacityBytes }] : [],
		),
		allocator: heap.allocator,
	});
	return { source, account, heap, workers, rssBytes: process.memoryUsage.rss() };
}

/** Bun answers both on the thread itself, on its event loop; `cpuUsage` is Node's Worker API. */
interface MeasuredThread {
	readonly threadId: number;
	getHeapStatistics?(): Promise<{
		used_heap_size: number;
		external_memory: number;
		total_physical_size: number;
	}>;
	cpuUsage?(): Promise<{ user: number; system: number }>;
}

async function measureWorker(live: LiveWorkerThread): Promise<MemoryWorkerThread> {
	const thread = live.thread as unknown as MeasuredThread;
	const now = Date.now();
	// A thread that exits meanwhile rejects; it is reported like one that did not answer.
	const answer = <T>(value: Promise<T> | undefined) =>
		Promise.race([
			Promise.resolve(value).catch(() => undefined),
			Bun.sleep(WORKER_ANSWER_MS).then(() => undefined),
		]);
	const [heap, cpu] = await Promise.all([
		answer(thread.getHeapStatistics?.()),
		answer(thread.cpuUsage?.()),
	]);
	return {
		name: live.name,
		threadId: thread.threadId,
		ageMs: now - live.startedAt,
		messages: live.messages,
		lastMessageAgeMs: live.lastMessageAt === null ? null : now - live.lastMessageAt,
		heap: heap
			? {
					usedBytes: heap.used_heap_size,
					capacityBytes: Math.max(heap.total_physical_size, heap.used_heap_size),
					externalBytes: heap.external_memory,
				}
			: null,
		cpuMs: cpu ? Math.round((cpu.user + cpu.system) / 1000) : null,
	};
}

async function measureHolders(
	heap: MainHeapStats,
	signal: AbortSignal | undefined,
): Promise<Pick<MemoryReport, "holders" | "sessions">> {
	const startedAt = performance.now();
	const walker = new MemoryWalker(
		{ maxVisited: WALK_MAX_VISITED, deadlineAt: Date.now() + WALK_MAX_MS, signal },
		memorySideTables(),
	);
	const pinned = hotSafeValues().filter(([key]) => !key.startsWith("memory."));
	const items: MemoryHolderUsage[] = [];
	const sessions = new Map<string, { bytes: number; holders: Record<string, number> }>();
	const registered = memoryHolders();
	const all: readonly MemoryHolder[] = [
		...registered,
		...pinned.map(([name, value]) => ({ name, read: () => [["", value] as const] })),
	];
	for (const holder of all) {
		let bytes = 0;
		let objects = 0;
		let entries = 0;
		for (const [id, value] of [...holder.read()]) {
			const held = await walker.measure(value);
			entries++;
			bytes += held.bytes;
			objects += held.objects;
			if (!holder.perSession) continue;
			const session = sessions.get(id) ?? { bytes: 0, holders: {} };
			session.bytes += held.bytes;
			session.holders[holder.name] = (session.holders[holder.name] ?? 0) + held.bytes;
			sessions.set(id, session);
		}
		items.push({
			name: holder.name,
			bytes,
			objects,
			entries,
			...(holder.limitBytes === undefined ? {} : { limitBytes: holder.limitBytes }),
		});
	}
	for (const { name, held } of walker.sideTotals) items.push({ name, ...held, entries: 0 });
	const bytes = items.reduce((sum, item) => sum + item.bytes, 0);
	return {
		holders: {
			items: items.sort((a, b) => b.bytes - a.bytes).slice(0, LISTED_HOLDERS),
			bytes,
			unlistedBytes: heap.used - bytes,
			elapsedMs: Math.round(performance.now() - startedAt),
			stopped: walker.stopped,
		},
		sessions: [...sessions]
			.map(([narratorId, session]): MemorySessionUsage => ({ narratorId, ...session }))
			.sort((a, b) => b.bytes - a.bytes)
			.slice(0, LISTED_SESSIONS),
	};
}
