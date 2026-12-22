import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { AsyncMutex } from "../async-mutex";
import { logger } from "../logger";
import { envWithAmbientProxy } from "../net/proxy-env";
import { missingComputerUseBinaryMessage, resolveComputerUseBinary } from "./binary";
import type { ComputerUseMcpResult } from "./result";

/**
 * One open-computer-use (OCU) child process per narrator.
 *
 * OCU keeps the `element_index` snapshot of its last `get_app_state` inside its own
 * process, so two narrators sharing one process would invalidate each other's indexes.
 * Calls of one narrator are serialized so two actions never interleave on the desktop.
 * Nothing here retries an action: a desktop action that timed out may already have
 * happened, and repeating it blindly could click or type twice.
 */

const DEFAULT_LIMITS = {
	/** Close a process after this long without a call. */
	idleTtlMs: 10 * 60_000,
	/** Processes allowed at once across all narrators; the least recently used is closed. */
	maxSessions: 4,
	/** Upper bound for one tools/call; never retried. */
	callTimeoutMs: 60_000,
	/** Upper bound for spawn + MCP initialize. */
	connectTimeoutMs: 30_000,
};

type ComputerUseLimits = typeof DEFAULT_LIMITS;

/** Only the tail is kept: enough to explain a failure without buffering a chatty process. */
const STDERR_TAIL_BYTES = 8 * 1024;
/** How long a failure waits for the last stderr bytes after the process closed. */
const STDERR_SETTLE_MS = 250;

export interface ComputerUseSpawnSpec {
	command: string;
	args: string[];
}

type CloseReason = "explicit" | "idle" | "evicted" | "shutdown" | "failed";

class StderrTail {
	private buffer = Buffer.alloc(0);

	push(chunk: Buffer | string): void {
		const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
		if (bytes.length >= STDERR_TAIL_BYTES) {
			this.buffer = Buffer.from(bytes.subarray(bytes.length - STDERR_TAIL_BYTES));
			return;
		}
		const merged = Buffer.concat([this.buffer, bytes]);
		this.buffer =
			merged.length > STDERR_TAIL_BYTES
				? merged.subarray(merged.length - STDERR_TAIL_BYTES)
				: merged;
	}

	text(): string {
		return this.buffer.toString("utf8").trim();
	}
}

interface ComputerUseSession {
	narratorId: string;
	command: string;
	client: Client;
	transport: StdioClientTransport;
	stderr: StderrTail;
	stderrDone: Promise<void>;
	startedAt: number;
	lastUsedAt: number;
	busy: boolean;
	/** Set when NarraFork closes the process on purpose, so that close is not a crash. */
	closeReason: CloseReason | null;
	/** The process went away without NarraFork asking it to. */
	exited: boolean;
	idleTimer: ReturnType<typeof setTimeout> | null;
}

export interface ComputerUseCallOutcome {
	result: ComputerUseMcpResult;
	/** One-time note for this narrator, e.g. that its earlier element indexes are invalid. */
	notice?: string;
}

export interface ComputerUseSessionStatus {
	running: boolean;
	pid?: number;
	command?: string;
	startedAt?: number;
	lastUsedAt?: number;
	activeSessions: number;
	maxSessions: number;
}

let limits: ComputerUseLimits = { ...DEFAULT_LIMITS };
let spawnOverride: ComputerUseSpawnSpec | null = null;

const sessions = new Map<string, ComputerUseSession>();
const locks = new AsyncMutex();
/** Narrators whose process NarraFork closed behind their back; told once on the next call. */
const invalidated = new Map<string, string>();

function staleIndexNotice(why: string): string {
	return (
		`Note: this session's earlier open-computer-use process was closed ${why}, so element_index ` +
		"values from before are no longer valid. Call get_app_state again before acting on elements."
	);
}

function describeDuration(ms: number): string {
	if (ms >= 60_000) return `${Math.round(ms / 60_000)} min`;
	if (ms >= 1000) return `${Math.round(ms / 1000)} s`;
	return `${ms} ms`;
}

function stderrSuffix(session: ComputerUseSession): string {
	const tail = session.stderr.text();
	return tail ? `\nLast stderr output of open-computer-use:\n${tail}` : "";
}

async function settleStderr(session: ComputerUseSession): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	await Promise.race([
		session.stderrDone,
		new Promise<void>((resolve) => {
			timer = setTimeout(resolve, STDERR_SETTLE_MS);
		}),
	]);
	if (timer) clearTimeout(timer);
}

function childEnv(): Record<string, string> {
	const env: Record<string, string> = {};
	// The user's ambient proxy, like any MCP stdio server; no software cursor drawn by a
	// process the person at the desktop did not start themselves.
	const source = envWithAmbientProxy({ OPEN_COMPUTER_USE_VISUAL_CURSOR: "0" });
	for (const [key, value] of Object.entries(source)) if (value !== undefined) env[key] = value;
	return env;
}

async function spawnSpec(): Promise<ComputerUseSpawnSpec> {
	if (spawnOverride) return spawnOverride;
	const resolution = await resolveComputerUseBinary();
	if ("missing" in resolution) throw new Error(missingComputerUseBinaryMessage(resolution));
	return { command: resolution.path, args: ["mcp"] };
}

class StartupTimeoutError extends Error {}
class StartupAbortedError extends Error {}

/** Bound startup by a deadline and the caller's signal without leaving a rejection unhandled. */
function raceStartup<T>(promise: Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const cleanup = () => {
			if (timer) clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		};
		const onAbort = () => {
			cleanup();
			reject(new StartupAbortedError("aborted"));
		};
		if (signal?.aborted) {
			promise.catch(() => undefined);
			onAbort();
			return;
		}
		timer = setTimeout(() => {
			cleanup();
			reject(new StartupTimeoutError("timeout"));
		}, timeoutMs);
		signal?.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				cleanup();
				resolve(value);
			},
			(error) => {
				cleanup();
				reject(error);
			},
		);
	});
}

function startupError(
	session: ComputerUseSession,
	error: unknown,
	connectTimeoutMs: number,
): Error {
	if (error instanceof StartupAbortedError) {
		return new Error(
			"ComputerUse was cancelled while open-computer-use was starting; nothing was sent to the desktop.",
		);
	}
	if (error instanceof StartupTimeoutError) {
		return new Error(
			`open-computer-use (${session.command}) did not finish starting within ` +
				`${Math.round(connectTimeoutMs / 1000)}s, so nothing was sent to the desktop. ` +
				"It needs a desktop session on the NarraFork host; a service without a display " +
				`(no DISPLAY/WAYLAND_DISPLAY on Linux) cannot use it.${stderrSuffix(session)}`,
		);
	}
	const message = error instanceof Error ? error.message : String(error);
	return new Error(
		`open-computer-use (${session.command}) failed to start: ${message}. Nothing was sent to ` +
			'the desktop. Run ComputerUse with action "status" to see which executable was found.' +
			stderrSuffix(session),
	);
}

async function closeSession(session: ComputerUseSession, reason: CloseReason): Promise<void> {
	if (session.closeReason !== null) return;
	session.closeReason = reason;
	clearIdleTimer(session);
	if (sessions.get(session.narratorId) === session) sessions.delete(session.narratorId);
	try {
		// stdin end → SIGTERM → SIGKILL, each step bounded by the SDK.
		await session.transport.close();
	} catch (error) {
		logger.warn("ComputerUse: closing open-computer-use failed", {
			narratorId: session.narratorId,
			reason,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

function clearIdleTimer(session: ComputerUseSession): void {
	if (session.idleTimer) {
		clearTimeout(session.idleTimer);
		session.idleTimer = null;
	}
}

function scheduleIdleClose(session: ComputerUseSession): void {
	clearIdleTimer(session);
	const ttl = limits.idleTtlMs;
	const timer = setTimeout(() => {
		void locks
			.acquire(session.narratorId, async () => {
				// A call that ran while this timer waited for the lock rescheduled its own.
				if (sessions.get(session.narratorId) !== session || session.busy) return;
				if (Date.now() - session.lastUsedAt < ttl) return;
				invalidated.set(
					session.narratorId,
					staleIndexNotice(`after ${describeDuration(ttl)} without use`),
				);
				await closeSession(session, "idle");
			})
			.catch((error) =>
				logger.warn("ComputerUse: idle close failed", {
					narratorId: session.narratorId,
					error: error instanceof Error ? error.message : String(error),
				}),
			);
	}, ttl);
	timer.unref?.();
	session.idleTimer = timer;
}

/**
 * Register `session`, first closing the least recently used idle processes while the cap is
 * reached. A busy process (running or starting an action) is never closed: interrupting it
 * would leave that action's outcome unknown, so the new call is refused instead.
 *
 * The final capacity check and the registration happen without an await in between, so two
 * narrators starting at once cannot both slip past the cap.
 */
async function reserveSlot(session: ComputerUseSession): Promise<void> {
	while (sessions.size >= limits.maxSessions) {
		let victim: ComputerUseSession | undefined;
		for (const candidate of sessions.values()) {
			if (candidate.busy) continue;
			if (!victim || candidate.lastUsedAt < victim.lastUsedAt) victim = candidate;
		}
		if (!victim) {
			throw new Error(
				`All ${limits.maxSessions} open-computer-use processes are busy with other sessions' ` +
					"actions, so nothing was sent to the desktop. Try again when one of them finishes.",
			);
		}
		invalidated.set(
			victim.narratorId,
			staleIndexNotice(
				`to stay within the limit of ${limits.maxSessions} concurrent ComputerUse processes`,
			),
		);
		logger.info("ComputerUse: closing the least recently used open-computer-use process", {
			narratorId: victim.narratorId,
			maxSessions: limits.maxSessions,
		});
		await closeSession(victim, "evicted");
	}
	sessions.set(session.narratorId, session);
}

async function startSession(narratorId: string, signal?: AbortSignal): Promise<ComputerUseSession> {
	const spec = await spawnSpec();
	const connectTimeoutMs = limits.connectTimeoutMs;
	const transport = new StdioClientTransport({
		command: spec.command,
		args: spec.args,
		env: childEnv(),
		stderr: "pipe",
	});
	const stderr = new StderrTail();
	let markStderrDone!: () => void;
	const stderrDone = new Promise<void>((resolve) => {
		markStderrDone = resolve;
	});
	// Consume stderr from the first byte: an unread pipe backpressures the child and stalls
	// its MCP responses. Only the bounded tail is kept, never logged in full or broadcast.
	const stream = transport.stderr;
	if (stream) {
		stream.on("data", (chunk: Buffer | string) => stderr.push(chunk));
		stream.on("end", () => markStderrDone());
		stream.on("close", () => markStderrDone());
		stream.on("error", () => markStderrDone());
	} else {
		markStderrDone();
	}
	const client = new Client(
		{ name: "narrafork-computer-use", version: "0.1.0" },
		{ capabilities: {} },
	);
	const now = Date.now();
	const session: ComputerUseSession = {
		narratorId,
		command: spec.command,
		client,
		transport,
		stderr,
		stderrDone,
		startedAt: now,
		lastUsedAt: now,
		// Busy while starting, so a concurrent start elsewhere never evicts it half-built.
		busy: true,
		closeReason: null,
		exited: false,
		idleTimer: null,
	};
	await reserveSlot(session);
	// Set before connect: the SDK chains a pre-existing onclose into its own handler, which
	// runs ours first, so a crash is recorded before pending calls are rejected.
	let starting = true;
	transport.onclose = () => {
		if (session.closeReason === null && !session.exited) {
			session.exited = true;
			// A process that dies while starting is reported by the startup error instead.
			if (!starting) {
				logger.warn("ComputerUse: open-computer-use exited unexpectedly", {
					narratorId,
					command: spec.command,
					stderrTail: stderr.text().slice(-1000),
				});
			}
		}
		clearIdleTimer(session);
		if (sessions.get(narratorId) === session) sessions.delete(narratorId);
	};
	try {
		await raceStartup(client.connect(transport), connectTimeoutMs, signal);
		starting = false;
	} catch (error) {
		starting = false;
		session.closeReason = "failed";
		if (sessions.get(narratorId) === session) sessions.delete(narratorId);
		try {
			await transport.close();
		} catch {
			// The startup error below is what the caller needs; close failures add nothing.
		}
		await settleStderr(session);
		throw startupError(session, error, connectTimeoutMs);
	}
	if (session.exited || session.closeReason !== null) {
		if (sessions.get(narratorId) === session) sessions.delete(narratorId);
		// Shutdown may have closed it before the child existed; make sure no process is left.
		await transport.close().catch(() => undefined);
		await settleStderr(session);
		throw new Error(
			`open-computer-use (${spec.command}) exited right after starting; nothing was sent to the desktop.` +
				stderrSuffix(session),
		);
	}
	logger.info("ComputerUse: started open-computer-use", {
		narratorId,
		command: spec.command,
		pid: transport.pid,
	});
	return session;
}

function outcomeUnknownMessage(name: string, why: "timeout" | "cancelled"): string {
	const head =
		why === "timeout"
			? `open-computer-use did not answer "${name}" within ${Math.round(limits.callTimeoutMs / 1000)}s`
			: `"${name}" was cancelled before open-computer-use answered`;
	const tail =
		why === "timeout"
			? ' If calls keep timing out, use action "close" to restart open-computer-use.'
			: "";
	return (
		`${head}, so its outcome is unknown: an action may already have been delivered. ` +
		`Call get_app_state to check the app before repeating it; it was not retried.${tail}`
	);
}

async function callError(
	session: ComputerUseSession,
	name: string,
	error: unknown,
	signal?: AbortSignal,
): Promise<Error> {
	if (session.exited) {
		await settleStderr(session);
		return new Error(
			`open-computer-use exited unexpectedly while running "${name}". The action may or may not ` +
				"have been delivered; call get_app_state before repeating it. The next ComputerUse call " +
				"starts a new process, so earlier element_index values are no longer valid." +
				stderrSuffix(session),
		);
	}
	if (session.closeReason !== null) {
		return new Error(
			`The open-computer-use process of this session was closed (${session.closeReason}) while ` +
				`"${name}" was running, so its outcome is unknown. Call get_app_state before repeating it.`,
		);
	}
	if (signal?.aborted) return new Error(outcomeUnknownMessage(name, "cancelled"));
	if (error instanceof McpError && error.code === ErrorCode.RequestTimeout) {
		return new Error(outcomeUnknownMessage(name, "timeout"));
	}
	const message = error instanceof Error ? error.message : String(error);
	return new Error(`open-computer-use could not run "${name}": ${message}`);
}

/**
 * Call one OCU tool for a narrator, starting its process on first use.
 *
 * Throws with an actionable message on any failure; a timed-out or cancelled call is
 * reported as an unknown outcome and never retried.
 */
export async function callComputerUseTool(
	narratorId: string,
	name: string,
	args: Record<string, unknown>,
	options: { signal?: AbortSignal } = {},
): Promise<ComputerUseCallOutcome> {
	const { signal } = options;
	return locks.acquire(narratorId, async () => {
		if (signal?.aborted) {
			throw new Error(`"${name}" was cancelled before it was sent; nothing reached the desktop.`);
		}
		let session = sessions.get(narratorId);
		if (session && (session.exited || session.closeReason !== null)) {
			sessions.delete(narratorId);
			session = undefined;
		}
		if (!session) session = await startSession(narratorId, signal);
		const current = session;
		current.busy = true;
		current.lastUsedAt = Date.now();
		clearIdleTimer(current);
		try {
			const raw = await current.client.callTool({ name, arguments: args }, undefined, {
				...(signal ? { signal } : {}),
				timeout: limits.callTimeoutMs,
			});
			const notice = invalidated.get(narratorId);
			invalidated.delete(narratorId);
			return {
				result: raw as unknown as ComputerUseMcpResult,
				...(notice ? { notice } : {}),
			};
		} catch (error) {
			throw await callError(current, name, error, signal);
		} finally {
			current.busy = false;
			current.lastUsedAt = Date.now();
			if (sessions.get(narratorId) === current) scheduleIdleClose(current);
		}
	});
}

/** End a narrator's OCU process; its element indexes go with it. */
export async function closeComputerUseSession(narratorId: string): Promise<boolean> {
	return locks.acquire(narratorId, async () => {
		invalidated.delete(narratorId);
		const session = sessions.get(narratorId);
		if (!session) return false;
		await closeSession(session, "explicit");
		return true;
	});
}

/** Local snapshot for diagnostics; never starts a process. */
export function getComputerUseSessionStatus(narratorId: string): ComputerUseSessionStatus {
	const session = sessions.get(narratorId);
	const base = { activeSessions: sessions.size, maxSessions: limits.maxSessions };
	if (!session || session.exited || session.closeReason !== null)
		return { running: false, ...base };
	return {
		running: true,
		...(session.transport.pid != null ? { pid: session.transport.pid } : {}),
		command: session.command,
		startedAt: session.startedAt,
		lastUsedAt: session.lastUsedAt,
		...base,
	};
}

/** Shutdown hook: close every OCU process without waiting for in-flight calls. */
export async function closeAllComputerUseSessions(): Promise<void> {
	const all = [...sessions.values()];
	invalidated.clear();
	await Promise.allSettled(all.map((session) => closeSession(session, "shutdown")));
}

/** Test-only: spawn this command instead of the discovered binary. */
export function setComputerUseSpawnOverrideForTests(spec: ComputerUseSpawnSpec | null): void {
	spawnOverride = spec;
}

/** Test-only: shorten timeouts and limits; `null` restores the production values. */
export function setComputerUseLimitsForTests(overrides: Partial<ComputerUseLimits> | null): void {
	limits = { ...DEFAULT_LIMITS, ...(overrides ?? {}) };
}
