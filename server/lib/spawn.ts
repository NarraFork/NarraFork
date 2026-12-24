/**
 * Safe process spawning utilities.
 *
 * On Windows, pipe buffers are small (~4 KB).  If stdout or stderr is opened
 * as `"pipe"` but never consumed, the child process blocks on write and never
 * exits — leaking a "Git for Windows" (or any other) process.
 *
 * `safeSpawn` guarantees that both streams are drained in parallel *before*
 * awaiting `proc.exited`, eliminating the deadlock.
 *
 * A Redisson-style watchdog mechanism periodically checks process health:
 *   - If stdout/stderr produced new output since the last check → renew (process is alive)
 *   - If the process PID is gone → kill (zombie cleanup)
 *   - If no output AND pid alive → suspicious but still renew (may be waiting on I/O)
 * The watchdog never hard-kills a healthy process; callers can hook into
 * `onLongRunning` to surface a "terminate" button in the UI.
 */

import { logger } from "./logger";
import { clearInheritableHandlesBeforeSpawn } from "./win-handle-guard";

export interface SafeSpawnResult {
	stdout: string;
	stderr: string;
	exitCode: number;
	stdoutTruncated?: boolean;
	stderrTruncated?: boolean;
	terminationReason?: "timeout" | "abort" | "watchdog" | "output-limit" | "consumer";
}

/** Watchdog check interval in milliseconds. */
const WATCHDOG_INTERVAL_MS = 15_000;
const DEFAULT_MAX_OUTPUT_BYTES = 10 * 1024 * 1024;

/**
 * Callback invoked by the watchdog on each tick.
 * Return `"kill"` to terminate the process, or `"renew"` to let it continue.
 */
export type WatchdogCallback = (info: WatchdogInfo) => "kill" | "renew";

export interface WatchdogInfo {
	/** Total elapsed time since spawn (ms). */
	elapsed: number;
	/** Whether stdout/stderr produced new bytes since the last check. */
	hadOutput: boolean;
	/** Whether the process PID is still alive. */
	pidAlive: boolean;
	/** Number of watchdog ticks so far. */
	tick: number;
}

export interface SafeSpawnOptions {
	/** Command + arguments array, passed directly to `Bun.spawn`. */
	cmd: string[];
	/** Working directory. */
	cwd?: string;
	/** Bytes written to the child's stdin (closed after); omitted: no stdin. */
	stdin?: Uint8Array;
	/** Environment variables. */
	env?: Record<string, string | undefined>;
	/**
	 * Hard timeout in milliseconds.  When elapsed the process is killed
	 * unconditionally (no watchdog check).
	 * No default — callers decide whether a hard timeout is appropriate.
	 */
	timeout?: number;
	/** AbortSignal for external cancellation (e.g. narrator interrupt). */
	signal?: AbortSignal;
	/**
	 * Watchdog callback, invoked every 15 s while the process is running.
	 * If omitted, the default policy is:
	 *   - pid dead + no output → kill
	 *   - otherwise → renew
	 */
	watchdog?: WatchdogCallback;
	/**
	 * Called when the process has been running for a long time (≥60 s).
	 * Useful for agent tools to push a "terminate" button to the UI.
	 * Called at most once per safeSpawn invocation.
	 */
	onLongRunning?: (elapsed: number) => void;
	/**
	 * Maximum bytes to retain per stdout/stderr stream. Streams are still drained
	 * to avoid child-process pipe deadlocks, but captured strings are truncated.
	 * Set to 0 to keep no output, or Infinity to explicitly allow unbounded capture.
	 */
	maxOutputBytes?: number;
	/** Opt-in raw stdout streaming. Return false to stop, or a promise for backpressure.
	 * Consumers should honor the caller's signal; a timeout/abort also releases a pending read.
	 */
	stdoutStream?: {
		maxBytes: number;
		onChunk: (chunk: Uint8Array) => boolean | void | Promise<boolean | void>;
	};
	/** Independent stderr capture budget; defaults to maxOutputBytes. */
	maxStderrBytes?: number;
	/**
	 * Best-effort cleanup of child processes spawned by the command. Useful for
	 * startup hooks that may launch long-running dev servers via a shell.
	 */
	killProcessTree?: boolean;
}

/**
 * Check whether a PID is still alive.
 * Uses `process.kill(pid, 0)` which works cross-platform:
 * signal 0 doesn't send a real signal — it just checks if the process exists.
 * Throws ESRCH if the process doesn't exist (both Unix and Windows).
 */
function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/*
 * Killing a process tree spawns helpers (`pgrep`, `taskkill`), and it happens on cancellation
 * paths: a client switching narrators aborts that narrator's Git requests, each holding a few Git
 * processes. These helpers must never be `spawnSync` — a synchronous `taskkill` held the event
 * loop for about half a second per process, so one switch stalled every request and socket for
 * seconds. They never reject.
 */

async function getChildPids(pid: number): Promise<number[]> {
	if (process.platform === "win32") return [];
	try {
		const pgrep = Bun.spawn(["pgrep", "-P", String(pid)], {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "ignore",
			windowsHide: true,
		});
		const [text, exitCode] = await Promise.all([new Response(pgrep.stdout).text(), pgrep.exited]);
		if (exitCode !== 0) return [];
		return text
			.split(/\s+/)
			.map((part) => Number.parseInt(part, 10))
			.filter((childPid) => Number.isInteger(childPid) && childPid > 0);
	} catch {
		return [];
	}
}

/** Descendants before their parent: once a parent is gone, `pgrep -P` cannot find its children. */
async function killUnixProcessTree(pid: number, signal: NodeJS.Signals = "SIGTERM"): Promise<void> {
	for (const childPid of await getChildPids(pid)) {
		await killUnixProcessTree(childPid, signal);
	}
	try {
		process.kill(pid, signal);
	} catch {
		// already gone or not permitted; best effort only
	}
}

/** `taskkill /T /F` on `pid`; resolves when taskkill has exited, within 5s. */
export async function killWindowsProcessTree(pid: number): Promise<void> {
	try {
		clearInheritableHandlesBeforeSpawn();
		const taskkill = Bun.spawn(["taskkill", "/T", "/F", "/PID", String(pid)], {
			stdio: ["ignore", "ignore", "ignore"],
			timeout: 5000,
			windowsHide: true,
		});
		await taskkill.exited;
	} catch {
		// best effort — the process may already be gone
	}
}

/** Force-kill `pid` and everything it started, on any platform. Best effort, never rejects. */
export function killProcessTree(pid: number): Promise<void> {
	return process.platform === "win32"
		? killWindowsProcessTree(pid)
		: killUnixProcessTree(pid, "SIGKILL");
}

/**
 * Spawn a process and safely drain both stdout and stderr before awaiting exit.
 *
 * This prevents the Windows pipe-buffer deadlock where an unconsumed stderr
 * (or stdout) causes the child to hang forever.
 *
 * Includes a Redisson-style watchdog that periodically checks process health
 * and renews or kills based on output activity and PID liveness.
 */
export async function safeSpawn(opts: SafeSpawnOptions): Promise<SafeSpawnResult> {
	let proc: ReturnType<typeof Bun.spawn>;
	try {
		clearInheritableHandlesBeforeSpawn();
		proc = Bun.spawn(opts.cmd, {
			cwd: opts.cwd,
			env: opts.env,
			...(opts.stdin ? { stdin: opts.stdin } : {}),
			stdout: "pipe",
			stderr: "pipe",
			// Windows 上不隐藏会让每个子进程弹出控制台窗口（GUI 模式运行的服务尤其明显）。
			windowsHide: true,
		});
	} catch (err) {
		// ENOENT means the executable was not found in PATH (e.g. git not installed)
		if (err instanceof Error && err.message.includes("ENOENT")) {
			const cmd = opts.cmd[0];
			throw new Error(
				`Command "${cmd}" not found. Please ensure it is installed and available in your system PATH.`,
				{ cause: err },
			);
		}
		throw err;
	}

	let killed = false;
	const streamStop = opts.stdoutStream ? new AbortController() : undefined;
	let terminationReason: SafeSpawnResult["terminationReason"];
	let hardTimer: ReturnType<typeof setTimeout> | undefined;
	let watchdogTimer: ReturnType<typeof setInterval> | undefined;
	/** The tree kill in flight; safeSpawn settles only after it, as it did when it was synchronous. */
	let treeKill: Promise<void> | undefined;

	const killRoot = () => {
		try {
			proc.kill();
		} catch {
			/* already gone */
		}
	};
	const kill = (reason: SafeSpawnResult["terminationReason"]) => {
		if (killed) return;
		killed = true;
		terminationReason = reason;
		streamStop?.abort();
		if (opts.killProcessTree && process.platform !== "win32" && proc.pid) {
			treeKill = killUnixProcessTree(proc.pid).then(killRoot);
			return;
		}
		killRoot();
		// Windows: proc.kill() 只终止主进程，不会杀子进程树。
		// taskkill /T /F 确保整个进程树被清理（如 sh.exe → git.exe 链）。
		if (process.platform === "win32" && proc.pid) treeKill = killWindowsProcessTree(proc.pid);
	};

	// --- Hard timeout (unconditional kill) ---
	if (opts.timeout != null && opts.timeout > 0) {
		hardTimer = setTimeout(() => {
			logger.warn("safeSpawn: hard timeout, killing", {
				cmd: opts.cmd.join(" "),
				timeout: opts.timeout,
			});
			kill("timeout");
		}, opts.timeout);
	}

	// --- External abort ---
	const abortHandler = () => kill("abort");
	if (opts.signal) {
		if (opts.signal.aborted) {
			kill("abort");
		} else {
			opts.signal.addEventListener("abort", abortHandler, { once: true });
		}
	}

	// --- Watchdog (Redisson-style renew/kill) ---
	let lastOutputLength = 0;
	let currentOutputLength = 0;
	let longRunningFired = false;
	const spawnedAt = Date.now();

	// Track output length as streams are consumed
	const trackOutput = (chunk: string) => {
		currentOutputLength += chunk.length;
	};

	if (!killed) {
		let tick = 0;
		watchdogTimer = setInterval(() => {
			if (killed) return;
			tick++;

			const elapsed = Date.now() - spawnedAt;
			const hadOutput = currentOutputLength > lastOutputLength;
			lastOutputLength = currentOutputLength;
			const pidAlive = proc.pid ? isPidAlive(proc.pid) : false;

			const info: WatchdogInfo = { elapsed, hadOutput, pidAlive, tick };

			// Invoke custom or default watchdog
			const decision = opts.watchdog ? opts.watchdog(info) : defaultWatchdog(info);

			if (decision === "kill") {
				logger.warn("safeSpawn: watchdog killed process", {
					cmd: opts.cmd.join(" "),
					elapsed,
					hadOutput,
					pidAlive,
					tick,
				});
				kill("watchdog");
				return;
			}

			// 60s 阈值后触发一次回调，通知调用方进程长时间运行。
			// 在 agent 工具层中，此回调经 事件总线 → WS 推送到前端显示终止按钮。
			if (!longRunningFired && elapsed >= 60_000 && opts.onLongRunning) {
				longRunningFired = true;
				opts.onLongRunning(elapsed);
			}
		}, WATCHDOG_INTERVAL_MS);
	}

	try {
		// 关键：先并行读完 stdout/stderr 再 await exit。
		// Windows 管道缓冲区仅 4KB，如果不先消费输出，子进程 write() 会阻塞，
		// 而 await proc.exited 又在等子进程退出 → 死锁。
		const maxOutputBytes = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
		const [stdout, stderr] = await Promise.all([
			opts.stdoutStream
				? consumeStdout(
						proc.stdout as ReadableStream<Uint8Array>,
						opts.stdoutStream,
						kill,
						streamStop?.signal,
						(bytes) => {
							currentOutputLength += bytes;
						},
					)
				: drainStream(proc.stdout as ReadableStream<Uint8Array>, trackOutput, maxOutputBytes),
			drainStream(
				proc.stderr as ReadableStream<Uint8Array>,
				trackOutput,
				opts.maxStderrBytes ?? maxOutputBytes,
				opts.maxStderrBytes == null,
			),
		]);
		const exitCode = await proc.exited;

		return {
			stdout: stdout.text,
			stderr: stderr.text,
			exitCode,
			stdoutTruncated: stdout.truncated,
			stderrTruncated: stderr.truncated,
			...(opts.stdoutStream ? { terminationReason } : {}),
		};
	} catch (error) {
		// Pipe failures must not release callers' resource locks while the child still runs.
		kill("consumer");
		await proc.exited;
		throw error;
	} finally {
		if (hardTimer != null) clearTimeout(hardTimer);
		if (watchdogTimer != null) clearInterval(watchdogTimer);
		opts.signal?.removeEventListener("abort", abortHandler);
		await treeKill;
	}
}

/** Only one chunk is in flight. Detach the abort handler after each chunk instead of
 * accumulating one Promise.race handler per read on a process-wide cancellation promise. */
async function waitForConsumer(result: Promise<boolean | void>, stopped?: AbortSignal) {
	if (!stopped) return result;
	const wait = Promise.withResolvers<boolean | void>();
	const interrupt = () => wait.resolve(false);
	stopped.addEventListener("abort", interrupt, { once: true });
	if (stopped.aborted) interrupt();
	result.then(wait.resolve, wait.reject);
	try {
		return await wait.promise;
	} finally {
		stopped.removeEventListener("abort", interrupt);
	}
}
/** Consume raw stdout without retaining it; intentional stops kill and close the pipe. */
async function consumeStdout(
	stream: ReadableStream<Uint8Array>,
	options: NonNullable<SafeSpawnOptions["stdoutStream"]>,
	stop: (reason: SafeSpawnResult["terminationReason"]) => void,
	stopped: AbortSignal | undefined,
	track: (bytes: number) => void,
): Promise<{ text: string; truncated: boolean }> {
	const reader = stream.getReader();
	let bytes = 0;
	let truncated = false;
	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			track(value.byteLength);
			const chunk = value.subarray(0, Math.max(0, options.maxBytes - bytes));
			bytes += chunk.byteLength;
			if (stopped?.aborted) {
				truncated = true;
				break;
			}
			const consumed = chunk.byteLength ? options.onChunk(chunk) : undefined;
			if (
				consumed === false ||
				(consumed &&
					typeof consumed !== "boolean" &&
					(await waitForConsumer(consumed, stopped)) === false)
			) {
				stop("consumer");
				truncated = true;
				break;
			}
			if (bytes >= options.maxBytes) {
				stop("output-limit");
				truncated = true;
				break;
			}
		}
		if (truncated) await reader.cancel();
	} finally {
		reader.releaseLock();
	}
	return { text: "", truncated };
}

/** Kill a dead process with no output; otherwise renew the watchdog. */
function defaultWatchdog(info: WatchdogInfo): "kill" | "renew" {
	if (!info.pidAlive && !info.hadOutput) return "kill";
	return "renew";
}

/**
 * Read a ReadableStream to completion, calling `onChunk` with each decoded
 * text fragment for output-length tracking. Captured output is bounded by
 * maxBytes, but the stream is always drained to avoid child-process deadlocks.
 */
async function drainStream(
	stream: ReadableStream<Uint8Array>,
	onChunk: (text: string) => void,
	maxBytes: number,
	includeTruncationMarker = true,
): Promise<{ text: string; truncated: boolean }> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	const chunks: string[] = [];
	let capturedBytes = 0;
	let truncated = false;
	const capture = (text: string) => {
		onChunk(text);
		if (maxBytes <= 0 || truncated) return;
		if (!Number.isFinite(maxBytes)) {
			chunks.push(text);
			return;
		}
		const chunkBytes = Buffer.byteLength(text, "utf-8");
		if (capturedBytes + chunkBytes <= maxBytes) {
			chunks.push(text);
			capturedBytes += chunkBytes;
			return;
		}
		const remaining = Math.max(0, maxBytes - capturedBytes);
		if (remaining > 0) {
			let cutLen = Math.min(text.length, remaining);
			while (cutLen > 0 && Buffer.byteLength(text.slice(0, cutLen), "utf-8") > remaining) {
				cutLen = Math.floor(cutLen * 0.9);
			}
			if (cutLen > 0) chunks.push(text.slice(0, cutLen));
		}
		if (includeTruncationMarker)
			chunks.push("\n\n[safeSpawn output truncated — exceeded capture limit]");
		truncated = true;
	};
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			capture(decoder.decode(value, { stream: true }));
		}
		// Flush any remaining bytes
		const final = decoder.decode();
		if (final) capture(final);
	} finally {
		reader.releaseLock();
	}
	return { text: chunks.join(""), truncated };
}
