import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { eventBus } from "../event-bus";
import { hotOnce, hotSafe } from "../hot-safe";
import { logger } from "../logger";
import { envWithAmbientProxy } from "../net/proxy-env";
import { killProcessTree } from "../spawn";
import { missingComputerUseBinaryMessage, resolveComputerUseBinary } from "./binary";
import type { ComputerUseMcpResult } from "./result";

/**
 * One open-computer-use (OCU) child process per narrator.
 *
 * OCU keeps the `element_index` snapshot of its last `get_app_state` inside its own
 * process, so two narrators sharing one process would invalidate each other's indexes.
 * There is one mouse, one keyboard and one set of windows, so only one call at a time reaches the
 * desktop, across all narrators and reading included: a tree read while another session clicks
 * describes a screen that is already gone. Stopping a process never waits for that turn.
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
	/** How long a call waits for other calls to be done with the desktop. */
	desktopWaitMs: 120_000,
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

type CloseReason =
	| "explicit"
	| "idle"
	| "evicted"
	| "interrupted"
	| "session ended"
	| "turned off"
	| "shutdown"
	| "failed";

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

const sessions = hotSafe(
	"narrafork:computer-use-sessions",
	() => new Map<string, ComputerUseSession>(),
);
/** The tail of the queue for the desktop; settles when everyone queued so far is done with it. */
const desktop = hotSafe("narrafork:computer-use-desktop", () => ({ tail: Promise.resolve() }));
/** Narrators whose process NarraFork closed behind their back; told once on the next call. */
const invalidated = hotSafe("narrafork:computer-use-invalidated", () => new Map<string, string>());

// An archived or deleted session has no use for its process; do not leave it to the idle timer.
if (hotOnce("narrafork:computer-use-session-ends")) {
	const end = (narratorId: string) => {
		void closeComputerUseSession(narratorId, "session ended");
	};
	eventBus.on("narrator:deleted", (event) => end(event.narratorId));
	eventBus.on("narrator:status_changed", (event) => {
		if (event.status === "archived") end(event.narratorId);
	});
}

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

class DeadlineError extends Error {}
class AbortedError extends Error {}

/** Bound a wait by a deadline and the caller's signal without leaving a rejection unhandled. */
function raceDeadline<T>(promise: Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const cleanup = () => {
			if (timer) clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		};
		const onAbort = () => {
			cleanup();
			reject(new AbortedError("aborted"));
		};
		if (signal?.aborted) {
			promise.catch(() => undefined);
			onAbort();
			return;
		}
		timer = setTimeout(() => {
			cleanup();
			reject(new DeadlineError("timeout"));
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
	if (error instanceof AbortedError) {
		return new Error(
			"ComputerUse was cancelled while open-computer-use was starting; nothing was sent to the desktop.",
		);
	}
	if (error instanceof DeadlineError) {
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
	await stopProcess(session, reason);
}

/**
 * Kill the process with everything it started, then let the SDK clean up its pipes. The tree goes
 * first: the npm launcher (`open-computer-use`, a `.cmd` shim on Windows) only starts the program
 * that drives the desktop, and once the launcher is gone its children can no longer be found.
 * open-computer-use keeps nothing worth a graceful exit.
 */
async function stopProcess(session: ComputerUseSession, reason: CloseReason): Promise<void> {
	try {
		const { pid } = session.transport;
		if (pid != null) await killProcessTree(pid);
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
		// A call that is using the process cleared this timer; it schedules its own when done.
		if (sessions.get(session.narratorId) !== session || session.busy) return;
		invalidated.set(
			session.narratorId,
			staleIndexNotice(`after ${describeDuration(ttl)} without use`),
		);
		void closeSession(session, "idle");
	}, ttl);
	timer.unref?.();
	session.idleTimer = timer;
}

/**
 * Register `session`, first closing the least recently used processes while the cap is reached.
 * The caller has the desktop to itself, so every registered process is idle.
 */
async function reserveSlot(session: ComputerUseSession): Promise<void> {
	while (sessions.size >= limits.maxSessions) {
		const victim = [...sessions.values()].reduce((oldest, candidate) =>
			candidate.lastUsedAt < oldest.lastUsedAt ? candidate : oldest,
		);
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
		await raceDeadline(client.connect(transport), connectTimeoutMs, signal);
		starting = false;
	} catch (error) {
		starting = false;
		session.closeReason = "failed";
		if (sessions.get(narratorId) === session) sessions.delete(narratorId);
		await stopProcess(session, "failed");
		await settleStderr(session);
		throw startupError(session, error, connectTimeoutMs);
	}
	if (session.exited || session.closeReason !== null) {
		if (sessions.get(narratorId) === session) sessions.delete(narratorId);
		// A close may have come before the child existed; make sure no process is left.
		await stopProcess(session, session.closeReason ?? "failed");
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
	return (
		`${head}, so its outcome is unknown: an action may already have been delivered. ` +
		"open-computer-use was stopped so that it cannot go on acting, and the action was not retried. " +
		"The next call starts a new process: earlier element_index values are no longer valid, so call " +
		"get_app_state to check the app before repeating anything."
	);
}

/** The call ended on our side (stop or timeout) while open-computer-use may still be acting. */
function interrupted(error: unknown, signal?: AbortSignal): boolean {
	return (
		signal?.aborted === true ||
		(error instanceof McpError && error.code === ErrorCode.RequestTimeout)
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
	if (interrupted(error, signal)) {
		return new Error(outcomeUnknownMessage(name, signal?.aborted ? "cancelled" : "timeout"));
	}
	const message = error instanceof Error ? error.message : String(error);
	return new Error(`open-computer-use could not run "${name}": ${message}`);
}

/**
 * Wait for every earlier call to be done with the desktop, then hold it until the returned release
 * is called. A caller that gives up hands its place on at once, without letting anyone overtake
 * the calls still ahead of it.
 */
async function acquireDesktop(name: string, signal?: AbortSignal): Promise<() => void> {
	const ahead = desktop.tail;
	let release!: () => void;
	const done = new Promise<void>((resolve) => {
		release = resolve;
	});
	desktop.tail = ahead.then(() => done);
	const waitMs = limits.desktopWaitMs;
	try {
		await raceDeadline(ahead, waitMs, signal);
	} catch (error) {
		release();
		throw new Error(
			error instanceof DeadlineError
				? `"${name}" waited ${describeDuration(waitMs)} for another session that is using the ` +
						"NarraFork host's desktop, so nothing was sent. Only one session can use the desktop at " +
						"a time; try again later, or ask the user to stop the other session."
				: `"${name}" was cancelled before it was sent; nothing reached the desktop.`,
			{ cause: error },
		);
	}
	return release;
}

/**
 * Call one OCU tool for a narrator, starting its process on first use.
 *
 * Throws with an actionable message on any failure; a timed-out or cancelled call is
 * reported as an unknown outcome and never retried, and its process is stopped before the
 * desktop is handed to the next call. `assertAllowed` runs after each wait, right before
 * something is started or sent; whatever it throws ends the call.
 */
export async function callComputerUseTool(
	narratorId: string,
	name: string,
	args: Record<string, unknown>,
	options: { signal?: AbortSignal; assertAllowed?: () => void } = {},
): Promise<ComputerUseCallOutcome> {
	const { signal, assertAllowed } = options;
	const release = await acquireDesktop(name, signal);
	try {
		assertAllowed?.();
		let session = sessions.get(narratorId);
		if (!session) {
			session = await startSession(narratorId, signal);
			scheduleIdleClose(session);
			session.busy = false;
			assertAllowed?.();
		}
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
			const failure = await callError(current, name, error, signal);
			// Cancelling the request does not stop a long drag or text already under way.
			if (current.closeReason === null && !current.exited && interrupted(error, signal)) {
				invalidated.set(
					narratorId,
					staleIndexNotice("because an action was cancelled or timed out"),
				);
				await closeSession(current, "interrupted");
			}
			throw failure;
		} finally {
			current.busy = false;
			current.lastUsedAt = Date.now();
			if (sessions.get(narratorId) === current) scheduleIdleClose(current);
		}
	} finally {
		release();
	}
}

/**
 * End a narrator's OCU process at once, also in the middle of a call (which then reports an
 * unknown outcome); its element indexes go with it.
 */
export async function closeComputerUseSession(
	narratorId: string,
	reason: "explicit" | "session ended" = "explicit",
): Promise<boolean> {
	invalidated.delete(narratorId);
	const session = sessions.get(narratorId);
	if (!session) return false;
	await closeSession(session, reason);
	return true;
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

/** Shutdown or switched off: close every OCU process without waiting for in-flight calls. */
export async function closeAllComputerUseSessions(
	reason: "shutdown" | "turned off" = "shutdown",
): Promise<void> {
	const all = [...sessions.values()];
	invalidated.clear();
	await Promise.allSettled(all.map((session) => closeSession(session, reason)));
}

/** Test-only: spawn this command instead of the discovered binary. */
export function setComputerUseSpawnOverrideForTests(spec: ComputerUseSpawnSpec | null): void {
	spawnOverride = spec;
}

/** Test-only: shorten timeouts and limits; `null` restores the production values. */
export function setComputerUseLimitsForTests(overrides: Partial<ComputerUseLimits> | null): void {
	limits = { ...DEFAULT_LIMITS, ...(overrides ?? {}) };
}
