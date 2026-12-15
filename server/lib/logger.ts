import { appendFileSync, existsSync, mkdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { resolve } from "node:path";
import { isMainThread } from "node:worker_threads";
import { getNarraforkHome } from "./narrafork-home";

type LogLevel = "debug" | "info" | "warn" | "error";
type LogData = Record<string, unknown>;

const LEVEL_PRIORITY: Record<LogLevel, number> = {
	debug: 10,
	info: 20,
	warn: 30,
	error: 40,
};

const consoleMethods: Record<LogLevel, (msg: string) => void> = {
	debug: (msg) => console.debug(msg),
	info: (msg) => console.info(msg),
	warn: (msg) => console.warn(msg),
	error: (msg) => console.error(msg),
};

const DEFAULT_LOG_LEVEL: LogLevel = "info";
const DEFAULT_MAX_LOG_BYTES = 50 * 1024 * 1024;
const DEFAULT_MAX_LOG_FILES = 5;
const DEFAULT_FLUSH_INTERVAL_MS = 250;
/** A burst larger than this is written at once instead of waiting for the timer. */
const FLUSH_THRESHOLD_BYTES = 64 * 1024;

/**
 * The flush timer is logger plumbing, not work of the code that logs. Bind the
 * timer functions once at load so code (and tests) that wrap or count
 * `globalThis.setTimeout` around a log call never see, delay or collect the
 * logger's own flush timer.
 */
const scheduleFlushTimer: typeof setTimeout = globalThis.setTimeout;
const cancelFlushTimer: typeof clearTimeout = globalThis.clearTimeout;

function parseLogLevel(value: string | undefined): LogLevel {
	if (value === "debug" || value === "info" || value === "warn" || value === "error") {
		return value;
	}
	return DEFAULT_LOG_LEVEL;
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
	if (!value) return fallback;
	const parsed = Number.parseInt(value, 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseNonNegativeInt(value: string | undefined, fallback: number): number {
	if (!value) return fallback;
	const parsed = Number.parseInt(value, 10);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function pad(value: number, length = 2): string {
	return String(value).padStart(length, "0");
}

function formatLocalTimestamp(date = new Date()): string {
	const offsetMinutes = -date.getTimezoneOffset();
	const sign = offsetMinutes >= 0 ? "+" : "-";
	const absOffsetMinutes = Math.abs(offsetMinutes);
	const offsetHours = Math.floor(absOffsetMinutes / 60);
	const offsetRemainderMinutes = absOffsetMinutes % 60;

	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
		date.getHours(),
	)}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}${sign}${pad(offsetHours)}:${pad(offsetRemainderMinutes)}`;
}

export interface LogFileSinkOptions {
	path: string;
	maxBytes: number;
	maxFiles: number;
	/**
	 * Buffered sinks batch lines in memory and append them off the caller's stack
	 * (one async append per batch). Unbuffered sinks append each line synchronously.
	 */
	buffered: boolean;
	flushIntervalMs?: number;
	/** Async append used for batches; injectable for tests. */
	appendAsync?: (path: string, text: string) => Promise<void>;
}

/**
 * Rotating append-only log file.
 *
 * In buffered mode a log call only pushes a string: lines are joined and appended
 * asynchronously at most every `flushIntervalMs`, or as soon as 64 KB wait. Only
 * one async append is in flight at a time, so lines land in order. Lines are kept
 * when it matters:
 * - An `error` line flushes the buffer synchronously, so a crash right after an
 *   error still leaves the last lines on disk. If an async append is in flight,
 *   that synchronous flush runs as soon as the append settles, to keep the order.
 * - `flushSync()` runs from the process `exit` hook and writes everything still
 *   queued, including a batch whose async append has not confirmed yet. Such a
 *   batch can then appear twice, which is preferable to losing the last lines.
 */
export class LogFileSink {
	private pending: string[] = [];
	private pendingBytes = 0;
	private currentBytes: number;
	private inflight: { text: string; done: Promise<void> } | null = null;
	private urgent = false;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private readonly flushIntervalMs: number;

	constructor(private readonly options: LogFileSinkOptions) {
		this.currentBytes = this.readSize();
		this.flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
	}

	write(line: string, urgent = false): void {
		if (!this.options.buffered) {
			this.appendNow(line);
			return;
		}
		this.pending.push(line);
		this.pendingBytes += Buffer.byteLength(line, "utf-8");
		if (urgent) {
			if (this.inflight === null) this.flushSync();
			else this.urgent = true;
			return;
		}
		this.schedule(this.pendingBytes >= FLUSH_THRESHOLD_BYTES ? 0 : this.flushIntervalMs);
	}

	/** Write everything still queued synchronously. Safe inside an `exit` handler. */
	flushSync(): void {
		this.clearTimer();
		const text = (this.inflight?.text ?? "") + this.pending.join("");
		this.inflight = null;
		this.pending = [];
		this.pendingBytes = 0;
		this.urgent = false;
		if (text) this.appendNow(text);
	}

	/** Resolve once every line written so far has been appended. */
	async flush(): Promise<void> {
		this.clearTimer();
		for (;;) {
			if (this.inflight) await this.inflight.done;
			else if (this.pending.length) await this.drainOnce();
			else return;
		}
	}

	get queuedBytes(): number {
		return this.pendingBytes;
	}

	private schedule(delayMs: number): void {
		if (this.inflight) return; // The in-flight append reschedules when it settles.
		if (this.timer !== undefined) {
			if (delayMs > 0) return;
			this.clearTimer();
		}
		this.timer = scheduleFlushTimer(() => {
			this.timer = undefined;
			void this.drainOnce();
		}, delayMs);
		this.timer.unref?.();
	}

	private clearTimer(): void {
		if (this.timer === undefined) return;
		cancelFlushTimer(this.timer);
		this.timer = undefined;
	}

	private drainOnce(): Promise<void> {
		if (this.inflight) return this.inflight.done;
		if (!this.pending.length) return Promise.resolve();
		const text = this.pending.join("");
		const bytes = this.pendingBytes;
		this.pending = [];
		this.pendingBytes = 0;
		const batch: { text: string; done: Promise<void> } = { text, done: Promise.resolve() };
		this.inflight = batch;
		batch.done = (async () => {
			try {
				this.rotateIfNeeded(bytes);
				await (this.options.appendAsync ?? appendFile)(this.options.path, text);
				this.currentBytes += bytes;
			} catch {
				// Silently ignore file write failures to avoid cascading errors.
			}
			// flushSync() may have taken this batch over while the append was pending.
			if (this.inflight !== batch) return;
			this.inflight = null;
			if (this.urgent) this.flushSync();
			else if (this.pending.length) this.schedule(this.flushIntervalMs);
		})();
		return batch.done;
	}

	private appendNow(text: string): void {
		try {
			const bytes = Buffer.byteLength(text, "utf-8");
			this.rotateIfNeeded(bytes);
			appendFileSync(this.options.path, text);
			this.currentBytes += bytes;
		} catch {
			// Silently ignore file write failures to avoid cascading errors.
		}
	}

	private readSize(): number {
		try {
			return statSync(this.options.path).size;
		} catch {
			return 0;
		}
	}

	/** Rotation is rare (once per `maxBytes`) and stays synchronous between appends. */
	private rotateIfNeeded(nextBytes: number): void {
		const { path, maxBytes, maxFiles } = this.options;
		if (maxBytes <= 0 || this.currentBytes + nextBytes <= maxBytes) return;
		try {
			if (maxFiles <= 0) {
				if (existsSync(path)) unlinkSync(path);
				this.currentBytes = 0;
				return;
			}

			const oldest = `${path}.${maxFiles}`;
			if (existsSync(oldest)) unlinkSync(oldest);

			for (let i = maxFiles - 1; i >= 1; i--) {
				const from = `${path}.${i}`;
				const to = `${path}.${i + 1}`;
				if (existsSync(from)) renameSync(from, to);
			}

			if (existsSync(path)) renameSync(path, `${path}.1`);
			this.currentBytes = 0;
		} catch {
			// If rotation fails, refresh the size so we don't repeatedly retry on a stale value.
			this.currentBytes = this.readSize();
		}
	}
}

const narraforkDir = getNarraforkHome();
mkdirSync(narraforkDir, { recursive: true, mode: 0o700 });
const logPath = resolve(narraforkDir, "server.log");

const configuredLevel = parseLogLevel(process.env.NARRAFORK_LOG_LEVEL);

// Worker threads can be terminated without running `exit` hooks, so only the main
// thread buffers; its `exit` hook below writes whatever is still queued.
const sink = new LogFileSink({
	path: logPath,
	maxBytes: parsePositiveInt(process.env.NARRAFORK_LOG_MAX_BYTES, DEFAULT_MAX_LOG_BYTES),
	maxFiles: parseNonNegativeInt(process.env.NARRAFORK_LOG_MAX_FILES, DEFAULT_MAX_LOG_FILES),
	buffered: isMainThread && process.env.NARRAFORK_LOG_SYNC !== "1",
});

const EXIT_HOOK_KEY = Symbol.for("narrafork.logger.exitFlush");
type ExitHookHost = typeof globalThis & { [EXIT_HOOK_KEY]?: { sink: LogFileSink } };
const exitHook = (globalThis as ExitHookHost)[EXIT_HOOK_KEY];
if (exitHook) {
	// A --hot re-evaluation: hand the existing exit hook to this module's sink.
	const previous = exitHook.sink;
	exitHook.sink = sink;
	previous.flushSync();
} else {
	const holder = { sink };
	(globalThis as ExitHookHost)[EXIT_HOOK_KEY] = holder;
	process.on("exit", () => holder.sink.flushSync());
}

function shouldLog(level: LogLevel): boolean {
	return LEVEL_PRIORITY[level] >= LEVEL_PRIORITY[configuredLevel];
}

function log(level: LogLevel, message: string, data?: LogData) {
	if (!shouldLog(level)) return;
	const entry = JSON.stringify({ ts: formatLocalTimestamp(), level, msg: message, ...data });
	consoleMethods[level](entry);
	sink.write(`${entry}\n`, level === "error");
}

/** Append everything still buffered; for orderly shutdown paths and tests. */
export function flushLogs(): Promise<void> {
	return sink.flush();
}

/** Synchronous variant for `exit` handlers. */
export function flushLogsSync(): void {
	sink.flushSync();
}

export const logger = {
	debug: (msg: string, data?: LogData) => log("debug", msg, data),
	info: (msg: string, data?: LogData) => log("info", msg, data),
	warn: (msg: string, data?: LogData) => log("warn", msg, data),
	error: (msg: string, data?: LogData) => log("error", msg, data),
};
