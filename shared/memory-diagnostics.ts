/**
 * What the memory report (`server/services/memory-diagnostics.ts`) returns through
 * `POST /api/diagnostics/memory` and Settings > Maintenance & diagnostics.
 *
 * Meant to be copied into a bug report: worker entry names, cache names, object type names,
 * narrator ids and sizes. Never message contents, file paths or keys of a cache.
 */

/**
 * Where the process's private memory (anonymous pages, swapped ones included) is. The parts
 * always add up to `totalBytes`; what no measurement explains is `unattributed`.
 */
export interface MemoryParts {
	/** Main thread: live JS objects with their strings and buffers. */
	readonly mainHeap: number;
	/** Main thread: space its JS heap keeps for new objects. */
	readonly mainHeapFree: number;
	readonly workerHeaps: number;
	readonly workerHeapsFree: number;
	/** Blocks of the size SQLite uses for cached 4 KiB pages, over all connections. */
	readonly sqlitePages: number;
	/** Other live native allocations: runtime, parsers, buffers not yet collected. */
	readonly nativeOther: number;
	/** Freed by the program, still held by the allocator. */
	readonly allocatorFree: number;
	readonly jitCode: number;
	/** JSC's region for object shapes only. Ordinary objects are not in it. */
	readonly structures: number;
	readonly stacks: number;
	/** Private copies of file-backed pages. */
	readonly files: number;
	/** The remainder. Negative when two counters overlap by that much. */
	readonly unattributed: number;
}

export interface MemoryAccount {
	readonly totalBytes: number;
	readonly parts: MemoryParts;
}

export interface MemoryWorkerThread {
	readonly name: string;
	readonly threadId: number;
	readonly ageMs: number;
	/** Messages sent to it, roughly its tasks, and how long ago the last one was. */
	readonly messages: number;
	readonly lastMessageAgeMs: number | null;
	/** Null when it was too busy to answer; its heap is then inside `nativeOther`. */
	readonly heap: {
		readonly usedBytes: number;
		readonly capacityBytes: number;
		/** Strings and buffers, included in `usedBytes`. */
		readonly externalBytes: number;
	} | null;
	readonly cpuMs: number | null;
}

export interface MemoryHolderUsage {
	readonly name: string;
	/** Estimated, and only what no holder listed before it already counted. */
	readonly bytes: number;
	readonly objects: number;
	/** The parts of `bytes` that are text, and typed arrays or ArrayBuffers. */
	readonly stringBytes: number;
	readonly bufferBytes: number;
	/** Functions it holds. What they capture is not in `bytes`. */
	readonly functions: number;
	readonly entries: number;
	readonly limitBytes?: number;
	/** Detailed reports only: the biggest entries, largest first. */
	readonly largest?: readonly MemoryHolderEntry[];
}

export interface MemoryHolderEntry {
	/**
	 * A field name from the code or a narrator id. Null for an entry of a cache: its key can be
	 * a path or a token, so it is left out.
	 */
	readonly name: string | null;
	readonly bytes: number;
	readonly objects: number;
	readonly stringBytes: number;
	readonly bufferBytes: number;
	readonly functions: number;
}

export interface MemorySessionUsage {
	readonly narratorId: string;
	readonly bytes: number;
	/** Bytes by holder name. */
	readonly holders: Readonly<Record<string, number>>;
}

/** One periodic sample. */
export interface MemorySample {
	readonly at: number;
	readonly totalBytes: number;
	readonly mainHeapBytes: number;
	readonly workers: number;
}

export interface MemoryReport {
	readonly at: number;
	/** True when no list below was shortened and holders name their biggest entries. */
	readonly detailed: boolean;
	readonly version: string;
	readonly platform: string;
	readonly bun: string;
	readonly uptimeMs: number;
	readonly rssBytes: number;
	/**
	 * How `totalBytes` was read: `smaps` splits it by kind of mapping; `footprint` is a single
	 * number, so JIT code, structures and stacks are inside `unattributed`.
	 */
	readonly source: "smaps" | "footprint";
	readonly account: MemoryAccount;
	/** Present when the report collected garbage on the main thread first. */
	readonly gc: { readonly before: MemoryAccount; readonly pauseMs: number } | null;
	readonly allocator: {
		readonly committedBytes: number;
		readonly liveBytes: number;
		/** Size classes holding the most live bytes. */
		readonly largestSizes: readonly {
			readonly blockBytes: number;
			readonly count: number;
			readonly bytes: number;
		}[];
	};
	readonly mainHeap: {
		readonly usedBytes: number;
		readonly externalBytes: number;
		readonly objects: number;
		readonly types: readonly { readonly name: string; readonly count: number }[];
	};
	readonly workers: readonly MemoryWorkerThread[];
	readonly holders: {
		readonly items: readonly MemoryHolderUsage[];
		/** Estimated bytes of every holder, the ones too small to list included. */
		readonly bytes: number;
		/** Main-thread live bytes that no holder accounts for. */
		readonly unlistedBytes: number;
		readonly elapsedMs: number;
		/** Set when the walk hit its limit, so later holders are low or missing. */
		readonly stopped: "objects" | "time" | null;
	};
	/** Sessions holding the most, over the holders kept per session. */
	readonly sessions: readonly MemorySessionUsage[];
	/** Periodic samples, oldest first. */
	readonly samples: readonly MemorySample[];
}
