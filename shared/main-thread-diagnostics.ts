/**
 * What the main-thread profiler (`server/services/main-thread-profiler.ts`) reports through
 * `GET /api/diagnostics/main-thread` and Settings > Maintenance & diagnostics.
 *
 * Meant to be copied into a bug report: function names, route patterns, WebSocket message
 * types, narrator ids and normalised SQL with literals replaced. Never request bodies, bound
 * parameters or message contents.
 */

/** Where main-thread work entered: an HTTP request, a WebSocket message, a timer callback, … */
export type MainThreadEntryKind = "http" | "ws" | "timer" | "event" | "agent" | "tool";

/** One measured callback that overlapped a stall. */
export interface MainThreadStallSegment {
	readonly kind: MainThreadEntryKind;
	readonly label: string;
	readonly narratorId?: string;
	/** Label of the entry this callback ran inside (a timer scheduled by an agent run, …). */
	readonly parent?: string;
	/** Time this callback itself (not callbacks nested in it) spent inside the stall. */
	readonly overlapMs: number;
}

/** Synchronous SQLite statements of one shape, from one entry, that ran during a stall. */
export interface MainThreadStallStatement {
	/** Normalised SQL: literals replaced, truncated. */
	readonly sql: string;
	/** Summed over `count` runs. */
	readonly overlapMs: number;
	readonly count: number;
	readonly kind?: MainThreadEntryKind;
	readonly label?: string;
	readonly narratorId?: string;
}

/** A sampled call stack, innermost frame first. */
export interface MainThreadStack {
	readonly frames: readonly string[];
	readonly samples: number;
	/** samples × sampling interval. */
	readonly ms: number;
}

export interface MainThreadFunctionTime {
	readonly name: string;
	readonly samples: number;
	readonly ms: number;
}

export interface MainThreadStall {
	readonly id: string;
	/** Epoch ms when the stall started. */
	readonly at: number;
	readonly durationMs: number;
	/** Null when the sampler was not recording during the stall. */
	readonly sampled: {
		readonly samples: number;
		/** The stacks the sampler saw most, innermost frame first (at most 5). */
		readonly topStacks: readonly MainThreadStack[];
		/** Self time by function (at most 10). */
		readonly topFunctions: readonly MainThreadFunctionTime[];
	} | null;
	/** Measured callbacks that ran during the stall, longest first (at most 10). */
	readonly segments: readonly MainThreadStallSegment[];
	/** Part of the stall covered by measured callbacks; the rest ran in unmeasured code. */
	readonly measuredMs: number;
	/** Main-thread SQLite statements that ran during the stall, by shape, longest first (at most 5). */
	readonly statements: readonly MainThreadStallStatement[];
	/** Requests, messages and runs still waiting for an answer when the stall ended (at most 10). */
	readonly inFlight: readonly {
		readonly kind: MainThreadEntryKind;
		readonly label: string;
		readonly narratorId?: string;
		readonly ageMs: number;
	}[];
	/** A trimmed .cpuprofile of the stall can be downloaded. */
	readonly hasProfile: boolean;
}

/** Main-thread time by entry label since the profiler started. */
export interface MainThreadEntryTime {
	readonly kind: MainThreadEntryKind;
	readonly label: string;
	readonly count: number;
	/** Synchronous time of the callbacks themselves, nested measured callbacks excluded. */
	readonly syncMs: number;
	readonly maxSyncMs: number;
	/** Main-thread SQLite time spent on behalf of these entries, awaits included. */
	readonly sqlMs: number;
}

export interface MainThreadNarratorTime {
	readonly narratorId: string;
	readonly syncMs: number;
	readonly sqlMs: number;
	readonly count: number;
}

export type MainThreadProfilerStatus =
	| { readonly state: "off" }
	| { readonly state: "running"; readonly since: number }
	/** The sampler could not start (debugger attached, CPU profile already running, …). */
	| { readonly state: "unavailable"; readonly reason: string; readonly since: number };

export interface MainThreadDiagnostics {
	/** Epoch ms. */
	readonly generatedAt: number;
	readonly enabled: boolean;
	readonly status: MainThreadProfilerStatus;
	readonly stallThresholdMs: number;
	readonly samplingIntervalMs: number;
	/** SQLite statements are timed only when the profiler was on at server start. */
	readonly sqlTiming: boolean;
	/** Newest first, at most 100. */
	readonly stalls: readonly MainThreadStall[];
	readonly composition: {
		/** Epoch ms the counters below started from. */
		readonly since: number;
		/** Busy main-thread time the sampler saw. */
		readonly sampledMs: number;
		/** Self time by function (at most 30). */
		readonly functions: readonly MainThreadFunctionTime[];
		/** Time by function including callees (at most 30). */
		readonly inclusive: readonly MainThreadFunctionTime[];
		/** At most 50, most time first. */
		readonly entries: readonly MainThreadEntryTime[];
		/** At most 20, most time first. */
		readonly narrators: readonly MainThreadNarratorTime[];
	};
}

export const MAIN_THREAD_STALL_THRESHOLD_DEFAULT_MS = 200;
export const MAIN_THREAD_STALL_THRESHOLD_MIN_MS = 50;
export const MAIN_THREAD_STALL_THRESHOLD_MAX_MS = 60_000;
