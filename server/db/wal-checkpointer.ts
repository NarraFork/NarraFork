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
 * The same thread refreshes the planner statistics when {@link requestPlannerStatistics} asks
 * (`planner-statistics.ts`). A refresh that cannot run there is skipped until the next one.
 *
 * FAILURE
 * -------
 * A dead or stalled thread must not let the WAL grow without bound, so this module also keeps:
 *
 *   - a restart with backoff whenever the thread exits while it should be running;
 *   - a hard-limit fallback: every {@link WAL_FALLBACK_CHECK_MS}, if the thread is not healthy
 *     (gone, or no heartbeat for {@link WAL_CHECKPOINTER_STALE_MS}) and the WAL file is past
 *     {@link WAL_FALLBACK_LIMIT_BYTES}, ONE PASSIVE checkpoint runs in a short-lived subprocess
 *     (`wal-checkpoint-subprocess.ts`), at most one at a time and killed after
 *     {@link WAL_FALLBACK_TIMEOUT_MS}.
 *
 * The fallback never runs on the main thread (CLAUDE.md: work given to a worker never falls back to
 * the service thread). The main thread only stats the WAL file and spawns the subprocess. A process
 * does not depend on worker threads, so the WAL stays bounded even when threads cannot be created.
 * While the thread is healthy the fallback never runs, even when a long reader holds the WAL past
 * the limit, since no checkpoint could get past that reader.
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
import { fileURLToPath } from "node:url";
import type { Worker } from "node:worker_threads";
import {
	compiledWorkerSpecifiers,
	connectCompiledWorker,
	type ConnectedWorker,
} from "../lib/compiled-worker";
import { hotSafe } from "../lib/hot-safe";
import { logger } from "../lib/logger";
import { isCompiledRuntime } from "../lib/runtime-target";
import { WorkerCleanupError, WorkerHandle } from "../lib/worker-runtime/lifecycle";
import { SQLITE_DEFAULT_WAL_AUTOCHECKPOINT_PAGES } from "./connection";
import type { PlannerStatisticsOutcome } from "./planner-statistics";
import {
	WAL_CHECKPOINT_GROWTH_BYTES,
	WAL_CHECKPOINT_INTERVAL_MS,
	WAL_CHECKPOINT_POLL_MS,
	type WalCheckpointOutcome,
	walFileBytes,
} from "./wal-checkpoint-loop";
import {
	decodeWalCheckpointReport,
	type FromWalCheckpointer,
	type ToWalCheckpointer,
	WAL_CHECKPOINT_PATH_ENV,
	WAL_CHECKPOINT_SUBPROCESS_FLAG,
} from "./wal-checkpointer-protocol";
import { trackDbWriter } from "./write-lock-probe";

/** The thread reports at least this often. */
export const WAL_CHECKPOINTER_HEARTBEAT_MS = 10_000;
/** No heartbeat for this long and the thread counts as stalled (a long checkpoint included). */
export const WAL_CHECKPOINTER_STALE_MS = 60_000;
/** How often the main thread looks at the WAL size for the fallback (one `stat`). */
export const WAL_FALLBACK_CHECK_MS = 15_000;
/**
 * WAL size past which an emergency subprocess checkpoints while the thread is not healthy. Above
 * `journal_size_limit` (64 MiB), so a file merely kept at that size after a restart never trips it.
 */
export const WAL_FALLBACK_LIMIT_BYTES = 128 * 1024 * 1024;
/** An emergency checkpoint subprocess still running after this long is killed. */
export const WAL_FALLBACK_TIMEOUT_MS = 2 * 60_000;
/** Bound on what is read from the subprocess's stdout and stderr (the report is one short line). */
const FALLBACK_OUTPUT_LIMIT_BYTES = 16 * 1024;

export interface WalCheckpointerTimings {
	readonly pollMs: number;
	readonly intervalMs: number;
	readonly growthBytes: number;
	readonly heartbeatMs: number;
	readonly staleMs: number;
	readonly fallbackCheckMs: number;
	readonly fallbackLimitBytes: number;
	readonly fallbackTimeoutMs: number;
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
	fallbackTimeoutMs: WAL_FALLBACK_TIMEOUT_MS,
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
	/** A statistics refresh stored new ones; connections keep theirs until they reload them. */
	readonly onStatisticsChanged?: () => void;
	readonly timings?: Partial<WalCheckpointerTimings>;
	/** Replaces the real thread launch. Tests use it to inject start failures. */
	readonly connectWorker?: () => Promise<ConnectedWorker>;
	/** Replaces the emergency subprocess command. Tests run the entry file directly. */
	readonly fallbackCommand?: () => string[];
}

interface ResolvedOptions {
	readonly dbPath: string;
	readonly connection: () => Database | undefined;
	readonly onStatisticsChanged: () => void;
	readonly timings: WalCheckpointerTimings;
	readonly connectWorker: () => Promise<ConnectedWorker>;
	readonly fallbackCommand: () => string[];
}

export type WalFallbackResult =
	| {
			readonly ran: false;
			readonly reason: "disabled" | "paused" | "healthy" | "below_limit" | "in_flight";
			readonly walBytes?: number;
	  }
	| {
			readonly ran: true;
			readonly ok: boolean;
			readonly walBytes: number;
			readonly durationMs: number;
			readonly busy: boolean | null;
			readonly remainingFrames: number | null;
			readonly error?: string;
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
	/** The emergency checkpoint subprocess, while one runs. */
	fallbackHandle: WorkerHandle<Bun.Subprocess<"ignore", "pipe", "pipe">> | undefined;
	fallbackRunning: Promise<WalFallbackResult> | undefined;
	/** The thread a statistics refresh was asked of, until it answers or exits. */
	statisticsHandle?: WorkerHandle<Worker>;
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
	fallbackHandle: undefined,
	fallbackRunning: undefined,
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

function buildFallbackCommand(): string[] {
	// The compiled binary embeds server/index.ts, which dispatches on the flag; from source, Bun runs
	// the same entry file, resolved from this module rather than from the process cwd.
	if (isCompiledRuntime()) return [process.execPath, WAL_CHECKPOINT_SUBPROCESS_FLAG];
	const entry = fileURLToPath(new URL("../index.ts", import.meta.url));
	return [process.execPath, entry, WAL_CHECKPOINT_SUBPROCESS_FLAG];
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
	if (message.type === "statistics") {
		onStatistics(message.outcome);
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

/** A write this long is worth a warning: other writers waited for it. */
const SLOW_STATISTICS_WRITE_MS = 100;

/**
 * Ask the thread to refresh the planner statistics. Returns whether it was asked: with no thread, or
 * while one refresh runs, nothing happens and the caller's next tick asks again. Never runs here.
 */
export function requestPlannerStatistics(source: string): boolean {
	const handle = state.handle;
	if (!state.enabled || !handle || handle.closed) {
		logger.warn("Planner statistics refresh skipped: no background database thread", { source });
		return false;
	}
	if (state.statisticsHandle) return false;
	const done = trackDbWriter("planner-statistics");
	const finish = () => {
		done();
		if (state.statisticsHandle === handle) state.statisticsHandle = undefined;
	};
	const onAnswer = (message: FromWalCheckpointer) => {
		if (!("type" in message) || message.type !== "statistics") return;
		handle.resource.off("message", onAnswer);
		finish();
	};
	state.statisticsHandle = handle;
	handle.resource.on("message", onAnswer);
	void handle.exited.then(finish, finish);
	try {
		handle.resource.postMessage({ type: "statistics", source } satisfies ToWalCheckpointer);
	} catch (error) {
		handle.resource.off("message", onAnswer);
		finish();
		logger.warn("Planner statistics refresh was not accepted", {
			source,
			error: String(error).slice(0, 500),
		});
		return false;
	}
	return true;
}

function onStatistics(outcome: PlannerStatisticsOutcome): void {
	const { ok, ...data } = outcome;
	const log = ok && outcome.longestWriteMs < SLOW_STATISTICS_WRITE_MS ? logger.info : logger.warn;
	log("SQLite maintenance completed", {
		operation: "planner statistics",
		...data,
		success: ok,
	});
	if (outcome.analyzed > 0) state.options?.onStatisticsChanged();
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
		onStatisticsChanged: options.onStatisticsChanged ?? (() => {}),
		timings,
		connectWorker: options.connectWorker ?? (() => connectRealWorker(timings)),
		fallbackCommand: options.fallbackCommand ?? buildFallbackCommand,
	};
	const connection = options.connection();
	if (connection) disableMainAutocheckpoint(connection);
	if (state.fallbackTimer) clearInterval(state.fallbackTimer);
	state.fallbackTimer = setInterval(() => {
		void runWalCheckpointFallback().catch((error: unknown) => {
			logger.warn("WAL checkpoint fallback check failed", { error: String(error).slice(0, 500) });
		});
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
	killFallbackNow();
	return handle;
}

/**
 * Kill a running emergency checkpoint subprocess at once. `WorkerHandle.close()` defers its stop to
 * a microtask, which never runs when this is called from an exit handler; a subprocess, unlike the
 * thread, would outlive the server and keep the database open. `close()` still confirms the exit
 * for callers that can wait.
 */
function killFallbackNow(): void {
	const fallback = state.fallbackHandle;
	if (!fallback) return;
	try {
		fallback.resource.kill("SIGKILL");
	} catch {
		// Already gone.
	}
	void fallback.close().catch(() => {});
}

/** {@link stopWalCheckpointerNow}, then wait until the thread has really exited. */
export async function stopWalCheckpointer(): Promise<void> {
	const starting = state.starting;
	const fallback = state.fallbackRunning;
	const handle = stopWalCheckpointerNow();
	// A launch still connecting sees the new generation and closes what it gets.
	await starting;
	await handle?.close();
	// The emergency subprocess was killed above; wait for its exit, so the clean-shutdown TRUNCATE
	// checkpoint does not meet its PASSIVE one.
	await fallback;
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
	const fallback = state.fallbackRunning;
	killFallbackNow();
	await starting;
	await handle?.close();
	await fallback;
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
 * The hard-limit fallback, from a timer; exported so tests can drive it. See the module header for
 * when it does anything. The main thread only stats the WAL and spawns the subprocess.
 */
export function runWalCheckpointFallback(now = Date.now()): Promise<WalFallbackResult> {
	const options = state.options;
	if (!state.enabled || !options) return Promise.resolve({ ran: false, reason: "disabled" });
	if (state.paused) return Promise.resolve({ ran: false, reason: "paused" });
	if (state.fallbackRunning) return Promise.resolve({ ran: false, reason: "in_flight" });
	if (isHealthy(now)) return Promise.resolve({ ran: false, reason: "healthy" });
	const walBytes = walFileBytes(`${options.dbPath}-wal`);
	if (walBytes < options.timings.fallbackLimitBytes)
		return Promise.resolve({ ran: false, reason: "below_limit", walBytes });
	state.fallbackRuns++;
	const running = runFallbackSubprocess(options, walBytes);
	state.fallbackRunning = running;
	void running.finally(() => {
		if (state.fallbackRunning === running) state.fallbackRunning = undefined;
	});
	return running;
}

async function readCapped(stream: ReadableStream<Uint8Array>): Promise<string> {
	const decoder = new TextDecoder();
	let text = "";
	let bytes = 0;
	const reader = stream.getReader();
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (bytes >= FALLBACK_OUTPUT_LIMIT_BYTES) continue;
			const room = FALLBACK_OUTPUT_LIMIT_BYTES - bytes;
			const chunk = value.byteLength > room ? value.subarray(0, room) : value;
			bytes += chunk.byteLength;
			text += decoder.decode(chunk, { stream: true });
		}
	} finally {
		reader.releaseLock();
	}
	return text + decoder.decode();
}

async function runFallbackSubprocess(
	options: ResolvedOptions,
	walBytes: number,
): Promise<WalFallbackResult> {
	const started = performance.now();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let timedOut = false;
	let handle: WorkerHandle<Bun.Subprocess<"ignore", "pipe", "pipe">> | undefined;
	let result: WalFallbackResult;
	try {
		handle = WorkerHandle.subprocess(options.fallbackCommand(), {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			windowsHide: true,
			env: {
				...process.env,
				[WAL_CHECKPOINT_PATH_ENV]: options.dbPath,
				// The subprocess must not re-enter server startup paths that take the instance lock.
				NARRAFORK_ALLOW_MULTIPLE: "1",
			},
		});
		state.fallbackHandle = handle;
		const owned = handle;
		timer = setTimeout(() => {
			timedOut = true;
			void owned.close().catch(() => {});
		}, options.timings.fallbackTimeoutMs);
		timer.unref();
		const [stdout, stderr] = await Promise.all([
			readCapped(owned.resource.stdout),
			readCapped(owned.resource.stderr),
		]);
		const exitCode = await owned.exited.catch(() => null);
		const report = decodeWalCheckpointReport(stdout);
		const durationMs = Math.round((performance.now() - started) * 100) / 100;
		if (report) {
			const remainingFrames =
				report.logFrames !== null && report.checkpointedFrames !== null
					? Math.max(0, report.logFrames - report.checkpointedFrames)
					: null;
			result = {
				ran: true,
				ok: report.ok,
				walBytes,
				durationMs,
				busy: report.busy,
				remainingFrames,
				error: report.error,
			};
		} else {
			result = {
				ran: true,
				ok: false,
				walBytes,
				durationMs,
				busy: null,
				remainingFrames: null,
				error: timedOut
					? `timed out after ${options.timings.fallbackTimeoutMs}ms`
					: `no report (exit ${exitCode}): ${(stderr || stdout).slice(0, 500)}`,
			};
		}
	} catch (error) {
		result = {
			ran: true,
			ok: false,
			walBytes,
			durationMs: Math.round((performance.now() - started) * 100) / 100,
			busy: null,
			remainingFrames: null,
			error: `failed to spawn: ${String(error).slice(0, 500)}`,
		};
	} finally {
		if (timer) clearTimeout(timer);
		if (handle) {
			// The subprocess holds the database open until it has really exited.
			await handle.close().catch(() => {});
			if (state.fallbackHandle === handle) state.fallbackHandle = undefined;
		}
	}
	logger.warn("Emergency WAL checkpoint ran in a subprocess: the checkpointer thread is down", {
		operation: "wal_checkpoint(PASSIVE)",
		source: "fallback",
		walBytes,
		limitBytes: options.timings.fallbackLimitBytes,
		durationMs: result.durationMs,
		success: result.ok,
		busy: result.busy,
		remainingPages: result.remainingFrames,
		error: result.error,
		running: !!state.handle,
	});
	return result;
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
	readonly fallbackRunning: boolean;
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
		fallbackRunning: !!state.fallbackRunning,
	};
}

/** Tests only: kill the thread as a crash would, leaving the checkpointer enabled. */
export async function crashWalCheckpointerForTest(): Promise<void> {
	await state.starting;
	await state.handle?.close();
}
