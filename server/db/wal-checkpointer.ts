/**
 * Runs WAL checkpoints off the main thread.
 *
 * WHY
 * ---
 * SQLite's autocheckpoint runs inside the commit that pushes the WAL past `wal_autocheckpoint`
 * pages, on whichever connection committed. For this server that is the main connection, on the
 * JS thread that also serves HTTP/WS. Normally that copy is ~4 MB, but a long reader (an export
 * snapshot, the integrity probe, a read-pool task of up to two minutes) stops checkpoints from
 * getting past its snapshot, the WAL keeps growing, and the first ordinary commit after the reader
 * leaves copies the whole backlog — and fsyncs it — synchronously.
 *
 * WHAT
 * ----
 * Once {@link startWalCheckpointer} runs, the main connection has `wal_autocheckpoint = 0` and a
 * dedicated thread (`wal-checkpointer-worker.ts`) with its own connection runs PASSIVE checkpoints
 * on a timer and when the WAL file grows (`wal-checkpoint-loop.ts`). PASSIVE never blocks readers
 * or the writer, so the main thread neither waits for it nor pays for it.
 *
 * FAILURE
 * -------
 * A dead or stalled thread must not let the WAL grow without bound, so this module also keeps:
 *
 *   - a restart with backoff whenever the thread exits while it should be running;
 *   - a hard-limit fallback: every {@link WAL_FALLBACK_CHECK_MS}, if the thread is not healthy
 *     (gone, or no heartbeat for {@link WAL_CHECKPOINTER_STALE_MS}) and the WAL file is past
 *     {@link WAL_FALLBACK_LIMIT_BYTES}, the main thread runs ONE PASSIVE checkpoint itself.
 *
 * The fallback is not the thread's job moved back to the main thread: the thread's job is to keep
 * checkpoints off the commit path. The fallback is the bound that SQLite's autocheckpoint used to
 * provide, kept at a much larger size and only while no thread is doing the work. While the thread
 * is healthy the fallback never runs — even when a long reader holds the WAL past the limit, since
 * a main-thread checkpoint could not get past that reader either.
 *
 * LIFECYCLE
 * ---------
 * State is pinned with hotSafe, so a Bun --hot reload keeps the running thread and only re-applies
 * `wal_autocheckpoint = 0` to the new main connection. Graceful shutdown awaits
 * {@link stopWalCheckpointer} before the clean-shutdown marker's TRUNCATE checkpoint; the lifecycle's
 * synchronous teardown calls {@link stopWalCheckpointerNow} as a backstop. Stopping restores the
 * main connection's autocheckpoint, so the connection is never left with no checkpointer at all.
 * The admin VACUUM window pauses the thread ({@link pauseWalCheckpointer}) because it runs its own
 * TRUNCATE checkpoints, which a concurrent PASSIVE one would make fail.
 */

import type { Database } from "bun:sqlite";
import type { Worker } from "node:worker_threads";
import {
	type ConnectedWorker,
	compiledWorkerSpecifiers,
	connectCompiledWorker,
} from "../lib/compiled-worker";
import { hotSafe } from "../lib/hot-safe";
import { logger } from "../lib/logger";
import { WorkerCleanupError, type WorkerHandle } from "../lib/worker-runtime/lifecycle";
import { SQLITE_DEFAULT_WAL_AUTOCHECKPOINT_PAGES } from "./connection";
import {
	WAL_CHECKPOINT_GROWTH_BYTES,
	WAL_CHECKPOINT_INTERVAL_MS,
	WAL_CHECKPOINT_POLL_MS,
	type WalCheckpointOutcome,
	walFileBytes,
} from "./wal-checkpoint-loop";
import type { FromWalCheckpointer, ToWalCheckpointer } from "./wal-checkpointer-protocol";

/** The thread reports at least this often. */
export const WAL_CHECKPOINTER_HEARTBEAT_MS = 10_000;
/** No heartbeat for this long and the thread counts as stalled (a long checkpoint included). */
export const WAL_CHECKPOINTER_STALE_MS = 60_000;
/** How often the main thread looks at the WAL size for the fallback (one `stat`). */
export const WAL_FALLBACK_CHECK_MS = 15_000;
/**
 * WAL size past which the main thread checkpoints itself while the thread is not healthy. Above
 * `journal_size_limit` (64 MiB), so a file merely kept at that size after a restart never trips it.
 */
export const WAL_FALLBACK_LIMIT_BYTES = 128 * 1024 * 1024;

export interface WalCheckpointerTimings {
	readonly pollMs: number;
	readonly intervalMs: number;
	readonly growthBytes: number;
	readonly heartbeatMs: number;
	readonly staleMs: number;
	readonly fallbackCheckMs: number;
	readonly fallbackLimitBytes: number;
	readonly restartMinMs: number;
	readonly restartMaxMs: number;
	readonly startupTimeoutMs: number;
}

const DEFAULT_TIMINGS: WalCheckpointerTimings = {
	pollMs: WAL_CHECKPOINT_POLL_MS,
	intervalMs: WAL_CHECKPOINT_INTERVAL_MS,
	growthBytes: WAL_CHECKPOINT_GROWTH_BYTES,
	heartbeatMs: WAL_CHECKPOINTER_HEARTBEAT_MS,
	staleMs: WAL_CHECKPOINTER_STALE_MS,
	fallbackCheckMs: WAL_FALLBACK_CHECK_MS,
	fallbackLimitBytes: WAL_FALLBACK_LIMIT_BYTES,
	restartMinMs: 1_000,
	restartMaxMs: 5 * 60_000,
	startupTimeoutMs: 10_000,
};

export interface StartWalCheckpointerOptions {
	readonly dbPath: string;
	/**
	 * The main connection, read on every use: startup repair and hot reloads replace it, and a
	 * captured handle would be a closed connection.
	 */
	readonly connection: () => Database | undefined;
	readonly timings?: Partial<WalCheckpointerTimings>;
	/** Replaces the real thread launch. Tests use it to inject start failures. */
	readonly connectWorker?: () => Promise<ConnectedWorker>;
}

interface ResolvedOptions {
	readonly dbPath: string;
	readonly connection: () => Database | undefined;
	readonly timings: WalCheckpointerTimings;
	readonly connectWorker: () => Promise<ConnectedWorker>;
}

export type WalFallbackResult =
	| {
			readonly ran: false;
			readonly reason: "disabled" | "paused" | "healthy" | "below_limit" | "no_connection";
			readonly walBytes?: number;
	  }
	| {
			readonly ran: true;
			readonly ok: boolean;
			readonly walBytes: number;
			readonly durationMs: number;
			readonly busy: boolean | null;
			readonly remainingFrames: number | null;
	  };

interface CheckpointerState {
	enabled: boolean;
	paused: boolean;
	/** Bumped by every stop/pause/start, so a launch that finishes late knows it is stale. */
	generation: number;
	options: ResolvedOptions | undefined;
	handle: WorkerHandle<Worker> | undefined;
	starting: Promise<void> | undefined;
	restartTimer: ReturnType<typeof setTimeout> | undefined;
	restartDelayMs: number;
	fallbackTimer: ReturnType<typeof setInterval> | undefined;
	lastHeartbeatAt: number;
	checkpoints: number;
	lastCheckpoint: WalCheckpointOutcome | undefined;
	restarts: number;
	fallbackRuns: number;
}

const state = hotSafe<CheckpointerState>("narrafork.walCheckpointer.v1", () => ({
	enabled: false,
	paused: false,
	generation: 0,
	options: undefined,
	handle: undefined,
	starting: undefined,
	restartTimer: undefined,
	restartDelayMs: DEFAULT_TIMINGS.restartMinMs,
	fallbackTimer: undefined,
	lastHeartbeatAt: 0,
	checkpoints: 0,
	lastCheckpoint: undefined,
	restarts: 0,
	fallbackRuns: 0,
}));

/** The main connection stops checkpointing inside its own commits. */
export function disableMainAutocheckpoint(connection: Database): void {
	connection.run("PRAGMA wal_autocheckpoint = 0");
}

/** SQLite's own bound again, for when no background checkpointer runs. */
export function restoreMainAutocheckpoint(connection: Database): void {
	connection.run(`PRAGMA wal_autocheckpoint = ${SQLITE_DEFAULT_WAL_AUTOCHECKPOINT_PAGES}`);
}

function connectRealWorker(timings: WalCheckpointerTimings): Promise<ConnectedWorker> {
	return connectCompiledWorker(
		compiledWorkerSpecifiers(
			"db/wal-checkpointer-worker.ts",
			"./wal-checkpointer-worker.ts",
			import.meta.url,
		),
		{ timeoutMs: timings.startupTimeoutMs },
	);
}

function isHealthy(now = Date.now()): boolean {
	const timings = state.options?.timings ?? DEFAULT_TIMINGS;
	return !!state.handle && !state.handle.closed && now - state.lastHeartbeatAt <= timings.staleMs;
}

function wanted(generation: number): boolean {
	return state.enabled && !state.paused && state.generation === generation;
}

function scheduleRestart(generation: number): void {
	const options = state.options;
	if (!options || !wanted(generation) || state.restartTimer) return;
	const delay = state.restartDelayMs;
	state.restartDelayMs = Math.min(delay * 2, options.timings.restartMaxMs);
	state.restartTimer = setTimeout(() => {
		state.restartTimer = undefined;
		if (!wanted(generation)) return;
		state.restarts++;
		launch();
	}, delay);
	state.restartTimer.unref();
}

/** Each thread reports its own running total; the status adds up what is new across restarts. */
const handleCheckpointCounts = new WeakMap<WorkerHandle<Worker>, number>();
function handleCheckpoints(handle: WorkerHandle<Worker>): number {
	return handleCheckpointCounts.get(handle) ?? 0;
}

function onMessage(handle: WorkerHandle<Worker>, message: FromWalCheckpointer): void {
	if (state.handle !== handle || !message || typeof message !== "object" || !("type" in message))
		return;
	if (message.type === "started") {
		state.lastHeartbeatAt = Date.now();
		return;
	}
	if (message.type === "heartbeat") {
		state.lastHeartbeatAt = Date.now();
		state.checkpoints += Math.max(0, message.checkpoints - handleCheckpoints(handle));
		handleCheckpointCounts.set(handle, message.checkpoints);
		if (message.lastCheckpoint) state.lastCheckpoint = message.lastCheckpoint;
		// A thread that reports is a thread that works; the next failure starts from the short delay.
		if (state.options) state.restartDelayMs = state.options.timings.restartMinMs;
		return;
	}
	if (message.type === "failed") {
		logger.warn("Background WAL checkpointer could not open the database", {
			error: message.error,
		});
		void handle.close().catch(() => {});
	}
}

function launch(): void {
	const options = state.options;
	if (!options || !state.enabled || state.paused || state.handle || state.starting) return;
	const generation = state.generation;
	const starting = (async () => {
		let connected: ConnectedWorker;
		try {
			connected = await options.connectWorker();
		} catch (error) {
			if (error instanceof WorkerCleanupError) {
				// A thread that would not confirm its exit is still ours until it does.
				void error.handle.exited.catch(() => {});
			}
			logger.warn("Background WAL checkpointer did not start", {
				error: String(error).slice(0, 500),
			});
			scheduleRestart(generation);
			return;
		}
		const { worker, handle } = connected;
		if (!wanted(generation)) {
			await handle.close().catch(() => {});
			return;
		}
		state.handle = handle;
		// Checkpoints are upkeep: they must never keep a finished process alive.
		worker.unref();
		worker.on("message", (message: FromWalCheckpointer) => onMessage(handle, message));
		void handle.exited.then(
			(code) => onExit(handle, generation, code),
			(error: unknown) => onExit(handle, generation, String(error)),
		);
		try {
			worker.postMessage({
				type: "start",
				dbPath: options.dbPath,
				pollMs: options.timings.pollMs,
				intervalMs: options.timings.intervalMs,
				growthBytes: options.timings.growthBytes,
				heartbeatMs: options.timings.heartbeatMs,
			} satisfies ToWalCheckpointer);
		} catch (error) {
			logger.warn("Background WAL checkpointer did not accept its start message", {
				error: String(error).slice(0, 500),
			});
			void handle.close().catch(() => {});
		}
	})();
	state.starting = starting;
	void starting.finally(() => {
		if (state.starting === starting) state.starting = undefined;
	});
}

function onExit(handle: WorkerHandle<Worker>, generation: number, code: number | string): void {
	if (state.handle !== handle) return;
	state.handle = undefined;
	if (!wanted(generation)) return;
	logger.warn("Background WAL checkpointer stopped; restarting it", {
		code,
		error: handle.error === undefined ? undefined : String(handle.error).slice(0, 500),
	});
	scheduleRestart(generation);
}

function clearTimers(): void {
	if (state.restartTimer) clearTimeout(state.restartTimer);
	state.restartTimer = undefined;
	if (state.fallbackTimer) clearInterval(state.fallbackTimer);
	state.fallbackTimer = undefined;
}

/**
 * Start the background checkpointer for the main database and stop the main connection's own
 * autocheckpoint. Idempotent: a second call (a hot reload) re-applies the PRAGMA to the current
 * connection and keeps the running thread.
 */
export function startWalCheckpointer(options: StartWalCheckpointerOptions): void {
	const timings = { ...DEFAULT_TIMINGS, ...options.timings };
	state.options = {
		dbPath: options.dbPath,
		connection: options.connection,
		timings,
		connectWorker: options.connectWorker ?? (() => connectRealWorker(timings)),
	};
	const connection = options.connection();
	if (connection) disableMainAutocheckpoint(connection);
	if (state.fallbackTimer) clearInterval(state.fallbackTimer);
	state.fallbackTimer = setInterval(() => {
		try {
			runWalCheckpointFallback();
		} catch (error) {
			logger.warn("WAL checkpoint fallback check failed", { error: String(error).slice(0, 500) });
		}
	}, timings.fallbackCheckMs);
	state.fallbackTimer.unref();
	if (state.enabled) {
		if (!state.paused) launch();
		return;
	}
	state.enabled = true;
	state.paused = false;
	state.generation++;
	state.restartDelayMs = timings.restartMinMs;
	state.lastHeartbeatAt = 0;
	state.checkpoints = 0;
	state.lastCheckpoint = undefined;
	state.restarts = 0;
	state.fallbackRuns = 0;
	launch();
}

/**
 * Stop the thread and give the main connection its autocheckpoint back. Synchronous, for the
 * lifecycle teardown and the exit handler; the thread's exit is not awaited. Returns the handle
 * that is closing, if any.
 */
export function stopWalCheckpointerNow(): WorkerHandle<Worker> | undefined {
	const handle = state.handle;
	if (!state.enabled) return handle;
	state.enabled = false;
	state.paused = false;
	state.generation++;
	clearTimers();
	try {
		const connection = state.options?.connection();
		if (connection) restoreMainAutocheckpoint(connection);
	} catch {
		// The connection is already closed: nothing left that could commit.
	}
	state.handle = undefined;
	void handle?.close().catch(() => {});
	return handle;
}

/** {@link stopWalCheckpointerNow}, then wait until the thread has really exited. */
export async function stopWalCheckpointer(): Promise<void> {
	const starting = state.starting;
	const handle = stopWalCheckpointerNow();
	// A launch still connecting sees the new generation and closes what it gets.
	await starting;
	await handle?.close();
}

/**
 * Stop the thread for a maintenance window that checkpoints by itself (VACUUM). Resolves once the
 * thread has exited, so no PASSIVE checkpoint is in flight. The fallback stays quiet meanwhile.
 * A no-op when the checkpointer is not running.
 */
export async function pauseWalCheckpointer(): Promise<void> {
	if (!state.enabled || state.paused) return;
	state.paused = true;
	state.generation++;
	if (state.restartTimer) clearTimeout(state.restartTimer);
	state.restartTimer = undefined;
	const starting = state.starting;
	const handle = state.handle;
	state.handle = undefined;
	await starting;
	await handle?.close();
}

/** Undo {@link pauseWalCheckpointer}. Never starts a checkpointer that was not running before. */
export function resumeWalCheckpointer(): void {
	if (!state.enabled || !state.paused) return;
	state.paused = false;
	state.generation++;
	state.restartDelayMs = state.options?.timings.restartMinMs ?? DEFAULT_TIMINGS.restartMinMs;
	launch();
}

/**
 * The hard-limit fallback. Runs on the main thread from a timer; exported so tests can drive it.
 * See the module header for when it does anything.
 */
export function runWalCheckpointFallback(now = Date.now()): WalFallbackResult {
	const options = state.options;
	if (!state.enabled || !options) return { ran: false, reason: "disabled" };
	if (state.paused) return { ran: false, reason: "paused" };
	if (isHealthy(now)) return { ran: false, reason: "healthy" };
	const walBytes = walFileBytes(`${options.dbPath}-wal`);
	if (walBytes < options.timings.fallbackLimitBytes)
		return { ran: false, reason: "below_limit", walBytes };
	const connection = options.connection();
	if (!connection) return { ran: false, reason: "no_connection", walBytes };
	state.fallbackRuns++;
	const started = performance.now();
	let row: { busy: number; log: number; checkpointed: number } | null = null;
	let ok = false;
	try {
		row = connection
			.query<{ busy: number; log: number; checkpointed: number }, []>(
				"PRAGMA wal_checkpoint(PASSIVE)",
			)
			.get();
		ok = true;
	} catch (error) {
		logger.warn("WAL checkpoint fallback failed", { error: String(error).slice(0, 500) });
	}
	const durationMs = Math.round((performance.now() - started) * 100) / 100;
	const remainingFrames =
		row && row.log >= 0 && row.checkpointed >= 0 ? Math.max(0, row.log - row.checkpointed) : null;
	logger.warn("WAL checkpoint ran on the main thread: the background checkpointer is unavailable", {
		operation: "wal_checkpoint(PASSIVE)",
		source: "fallback",
		walBytes,
		limitBytes: options.timings.fallbackLimitBytes,
		durationMs,
		success: ok,
		busy: row ? row.busy === 1 : null,
		remainingPages: remainingFrames,
		running: !!state.handle,
	});
	return {
		ran: true,
		ok,
		walBytes,
		durationMs,
		busy: row ? row.busy === 1 : null,
		remainingFrames,
	};
}

export interface WalCheckpointerStatus {
	readonly enabled: boolean;
	readonly paused: boolean;
	readonly running: boolean;
	readonly healthy: boolean;
	readonly checkpoints: number;
	readonly lastCheckpoint: WalCheckpointOutcome | undefined;
	readonly restarts: number;
	readonly restartScheduled: boolean;
	readonly fallbackRuns: number;
}

export function walCheckpointerStatus(): WalCheckpointerStatus {
	return {
		enabled: state.enabled,
		paused: state.paused,
		running: !!state.handle && !state.handle.closed,
		healthy: isHealthy(),
		checkpoints: state.checkpoints,
		lastCheckpoint: state.lastCheckpoint,
		restarts: state.restarts,
		restartScheduled: !!state.restartTimer,
		fallbackRuns: state.fallbackRuns,
	};
}

/** Tests only: kill the thread as a crash would, leaving the checkpointer enabled. */
export async function crashWalCheckpointerForTest(): Promise<void> {
	await state.starting;
	await state.handle?.close();
}
