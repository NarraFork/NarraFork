/**
 * Who held the main database's write lock when a write failed on it.
 *
 * WHY
 * ---
 * A "database is locked" error on the server's main thread always means ANOTHER connection holds
 * the write lock: every main-thread transaction is synchronous on one connection, so they never
 * contend with each other. The retry log (`Database operation retrying`) and the outside-retry log
 * (`Database lock error outside retry`) say which write lost, never who won. Reports from release
 * builds could not tell an in-process background writer from another program on the machine.
 *
 * After a lock error this module samples the lock from the main connection until it is free:
 * every {@link WRITE_LOCK_PROBE_INTERVAL_MS} it sets `busy_timeout` to 0, tries `BEGIN IMMEDIATE`
 * and rolls back at once when it gets the lock. One log line then says how long the lock stayed
 * held after the first error, and which in-process writers on other connections
 * ({@link trackDbWriter}) were busy meanwhile. None busy means the holder is outside this process:
 * another program on the database file, a second copy of the server, a backup, sync or antivirus
 * tool. One in-process holder escapes this: Bun checkpoints a connection's databases in TRUNCATE
 * mode when its thread ends with the connection still open, a read-only one included. Workers of
 * ours close it first, and one that did not is named `<worker>:exit` while it is stopped
 * (`lib/worker-runtime/close-connection.ts`).
 *
 * The WAL checkpointer thread is a writer here only while it refreshes the planner statistics
 * (`planner-statistics.ts`): a PASSIVE checkpoint never takes the write lock. Read-only connections
 * (the read pool, model-history and audit workers) take it only by ending unclosed, as above.
 *
 * COST
 * ----
 * A probe never waits (`busy_timeout` 0 for the one attempt, restored right after), never runs
 * inside a transaction, runs at most one at a time, samples for at most
 * {@link WRITE_LOCK_PROBE_MAX_MS}, and waits {@link WRITE_LOCK_PROBE_COOLDOWN_MS} before the next
 * one. A free lock is held for one `BEGIN IMMEDIATE`/`ROLLBACK` pair, which writes nothing.
 *
 * This module imports nothing from the app, so its tests run on a bare SQLite file.
 */
import type { Database } from "bun:sqlite";

/** Time between two samples of a held lock. */
export const WRITE_LOCK_PROBE_INTERVAL_MS = 25;
/** A lock still held after this long is reported as such, and sampling stops. */
export const WRITE_LOCK_PROBE_MAX_MS = 30_000;
/** After a probe ends, lock errors start no new probe for this long. */
export const WRITE_LOCK_PROBE_COOLDOWN_MS = 60_000;
/** Distinct operations named in one report. */
const MAX_TRIGGERS = 8;

// ─── In-process writers on other connections ─────────────────────────────────

const activeWriters = new Map<string, number>();

/**
 * Mark an in-process writer on another connection to the main database as busy, until the
 * returned function is called (once; later calls do nothing). Call it on the main thread around
 * the request that makes the other connection write, e.g. a worker's batch.
 */
export function trackDbWriter(name: string): () => void {
	activeWriters.set(name, (activeWriters.get(name) ?? 0) + 1);
	let done = false;
	return () => {
		if (done) return;
		done = true;
		const left = (activeWriters.get(name) ?? 1) - 1;
		if (left > 0) activeWriters.set(name, left);
		else activeWriters.delete(name);
	};
}

/** The in-process writers on other connections that are busy now, sorted. */
export function activeDbWriters(): string[] {
	return [...activeWriters.keys()].sort();
}

export function resetDbWritersForTests(): void {
	activeWriters.clear();
}

// ─── One sample ──────────────────────────────────────────────────────────────

export type WriteLockSample = "free" | "held" | "in_transaction";

type ProbeConnection = Pick<Database, "run" | "query" | "inTransaction">;

function isLockError(error: unknown): boolean {
	let current: unknown = error;
	for (let depth = 0; depth < 4 && current && typeof current === "object"; depth++) {
		const code = (current as { code?: unknown }).code;
		if (typeof code === "string" && /^SQLITE_(BUSY|LOCKED)/.test(code)) return true;
		current = (current as { cause?: unknown }).cause;
	}
	return false;
}

/**
 * Try the write lock once without waiting: `held` when another connection has it, `free` when
 * this connection got it (and gave it back at once). A connection already inside a transaction
 * is not touched. Any other error is thrown, with `busy_timeout` restored.
 */
export function sampleWriteLock(connection: ProbeConnection): WriteLockSample {
	if (connection.inTransaction) return "in_transaction";
	const row = connection.query("PRAGMA busy_timeout").get() as { timeout?: unknown } | null;
	const saved = Number(row?.timeout);
	const restore = Number.isSafeInteger(saved) && saved >= 0 ? saved : 250;
	connection.run("PRAGMA busy_timeout = 0");
	try {
		try {
			connection.run("BEGIN IMMEDIATE");
		} catch (error) {
			if (isLockError(error)) return "held";
			throw error;
		}
		connection.run("ROLLBACK");
		return "free";
	} finally {
		connection.run(`PRAGMA busy_timeout = ${restore}`);
	}
}

// ─── The probe ───────────────────────────────────────────────────────────────

export interface WriteLockProbeReport {
	/** `released`: the lock came free; `still_held`: it was held for the whole sampling window;
	 *  `unavailable`: there was no connection to sample; `failed`: sampling itself errored. */
	readonly outcome: "released" | "still_held" | "unavailable" | "failed";
	/** Whether any sample found the lock held. False: it was free by the first sample. */
	readonly observedHeld: boolean;
	/** From the lock error that started the probe to the first free sample (or the window's end). */
	readonly heldMs: number;
	readonly samples: number;
	/** The operations whose lock errors this probe covers, first one first. */
	readonly triggers: readonly string[];
	/** In-process writers on other connections busy at any sample. */
	readonly inProcessWriters: readonly string[];
	/**
	 * `outside_this_process`: held, and no in-process writer was busy, so another program or
	 * process holds it. `in_process_writer`: an in-process writer was busy meanwhile.
	 * `not_observed`: the lock was never seen held, or could not be sampled.
	 */
	readonly holder: "outside_this_process" | "in_process_writer" | "not_observed";
	/** Set when `outcome` is `failed`: the error's name and SQLite code, never its text. */
	readonly error?: string;
}

export interface WriteLockProbeOptions {
	/** The main connection, or undefined while it is closed. */
	readonly connection: () => ProbeConnection | undefined;
	readonly report: (report: WriteLockProbeReport) => void;
	readonly intervalMs?: number;
	readonly maxMs?: number;
	readonly cooldownMs?: number;
	readonly now?: () => number;
	readonly setTimer?: (run: () => void, ms: number) => unknown;
	readonly clearTimer?: (timer: unknown) => void;
}

/** What the probe knows now: the probe in progress, or the last report and how long ago. */
export type WriteLockProbeSnapshot =
	| {
			readonly state: "sampling";
			readonly sampledMs: number;
			readonly samples: number;
			readonly observedHeld: boolean;
			readonly triggers: readonly string[];
			readonly inProcessWriters: readonly string[];
	  }
	| (WriteLockProbeReport & { readonly state: "reported"; readonly endedAgoMs: number });

export interface WriteLockProbe {
	/** A write failed on the lock: start a probe unless one runs or the cooldown holds. */
	notice(operation: string): void;
	/** Undefined until the first probe starts. */
	snapshot(): WriteLockProbeSnapshot | undefined;
	/** Drop a running probe without reporting it (shutdown). */
	stop(): void;
	readonly running: boolean;
}

function defaultSetTimer(run: () => void, ms: number): unknown {
	const timer = setTimeout(run, ms);
	(timer as { unref?: () => void }).unref?.();
	return timer;
}

function defaultClearTimer(timer: unknown): void {
	clearTimeout(timer as ReturnType<typeof setTimeout>);
}

/** One probe in progress. */
interface ProbeRun {
	readonly startedAt: number;
	samples: number;
	observedHeld: boolean;
	readonly triggers: Set<string>;
	readonly writers: Set<string>;
	timer: unknown;
}

function errorLabel(error: unknown): string {
	const name = error instanceof Error ? error.name : typeof error;
	const code = (error as { code?: unknown } | null)?.code;
	return typeof code === "string" ? `${name}:${code}` : name;
}

export function createWriteLockProbe(options: WriteLockProbeOptions): WriteLockProbe {
	const intervalMs = options.intervalMs ?? WRITE_LOCK_PROBE_INTERVAL_MS;
	const maxMs = options.maxMs ?? WRITE_LOCK_PROBE_MAX_MS;
	const cooldownMs = options.cooldownMs ?? WRITE_LOCK_PROBE_COOLDOWN_MS;
	const now = options.now ?? (() => performance.now());
	const setTimer = options.setTimer ?? defaultSetTimer;
	const clearTimer = options.clearTimer ?? defaultClearTimer;

	let running: ProbeRun | undefined;
	let lastEndedAt = Number.NEGATIVE_INFINITY;
	let lastReport: WriteLockProbeReport | undefined;

	function finish(outcome: WriteLockProbeReport["outcome"], error?: unknown): void {
		const state = running;
		if (!state) return;
		running = undefined;
		const ended = now();
		lastEndedAt = ended;
		const sampled = outcome === "released" || outcome === "still_held";
		const report: WriteLockProbeReport = {
			outcome,
			observedHeld: state.observedHeld,
			heldMs: Math.round(ended - state.startedAt),
			samples: state.samples,
			triggers: [...state.triggers],
			inProcessWriters: [...state.writers].sort(),
			holder:
				sampled && state.observedHeld
					? state.writers.size > 0
						? "in_process_writer"
						: "outside_this_process"
					: "not_observed",
			...(error === undefined ? {} : { error: errorLabel(error) }),
		};
		lastReport = report;
		try {
			options.report(report);
		} catch {
			// A diagnostic must never throw into the code that noticed the lock error.
		}
	}

	function tick(): void {
		const state = running;
		if (!state) return;
		state.timer = undefined;
		for (const writer of activeDbWriters()) state.writers.add(writer);
		let connection: ProbeConnection | undefined;
		try {
			connection = options.connection();
		} catch {
			connection = undefined;
		}
		if (!connection) {
			finish("unavailable");
			return;
		}
		let sample: WriteLockSample;
		try {
			sample = sampleWriteLock(connection);
		} catch (error) {
			finish("failed", error);
			return;
		}
		if (sample === "free") {
			state.samples++;
			finish("released");
			return;
		}
		if (sample === "held") {
			state.samples++;
			state.observedHeld = true;
		}
		if (now() - state.startedAt >= maxMs) {
			finish("still_held");
			return;
		}
		state.timer = setTimer(tick, intervalMs);
	}

	return {
		notice(operation) {
			try {
				const label = /^[a-zA-Z0-9_.:/-]{1,160}$/.test(operation) ? operation : "db_operation";
				if (running) {
					if (running.triggers.size < MAX_TRIGGERS) running.triggers.add(label);
					return;
				}
				const at = now();
				if (at - lastEndedAt < cooldownMs) return;
				running = {
					startedAt: at,
					samples: 0,
					observedHeld: false,
					triggers: new Set([label]),
					writers: new Set(activeDbWriters()),
					timer: undefined,
				};
				// Never sample inside the caller's stack: it may still be unwinding a transaction.
				running.timer = setTimer(tick, 0);
			} catch {
				// Diagnostics never throw.
			}
		},
		snapshot() {
			const state = running;
			if (state) {
				const writers = new Set([...state.writers, ...activeDbWriters()]);
				return {
					state: "sampling",
					sampledMs: Math.round(now() - state.startedAt),
					samples: state.samples,
					observedHeld: state.observedHeld,
					triggers: [...state.triggers],
					inProcessWriters: [...writers].sort(),
				};
			}
			if (!lastReport) return undefined;
			return { ...lastReport, state: "reported", endedAgoMs: Math.round(now() - lastEndedAt) };
		},
		stop() {
			if (running?.timer !== undefined) clearTimer(running.timer);
			running = undefined;
		},
		get running() {
			return running !== undefined;
		},
	};
}

// ─── Other processes with the database open ──────────────────────────────────

/** A process that has the database file open, from `lsof`. */
export interface DatabaseFileHolder {
	readonly pid: number;
	/** The process's command name (at most 64 characters), never its arguments. */
	readonly command: string;
}

/** Most processes one report names. */
const MAX_HOLDERS = 16;

/**
 * Parse `lsof -F pc` output: a `p<pid>` line opens each process, a `c<command>` line names it.
 * This process is left out, and so is anything that is not a well-formed pid.
 */
export function parseLsofHolders(output: string, ownPid: number): DatabaseFileHolder[] {
	const holders = new Map<number, string>();
	let pid: number | undefined;
	for (const line of output.split("\n")) {
		if (line.startsWith("p")) {
			const value = Number(line.slice(1));
			pid = Number.isSafeInteger(value) && value > 0 && value !== ownPid ? value : undefined;
			if (pid !== undefined && !holders.has(pid) && holders.size < MAX_HOLDERS)
				holders.set(pid, "");
		} else if (line.startsWith("c") && pid !== undefined && holders.has(pid)) {
			holders.set(pid, line.slice(1).slice(0, 64));
		}
	}
	return [...holders].map(([holderPid, command]) => ({ pid: holderPid, command }));
}
