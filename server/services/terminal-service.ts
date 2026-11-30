import { readdir } from "node:fs/promises";
import { and, asc, eq, gt, isNull } from "drizzle-orm";
import { db } from "../db";
import { narrators, terminals } from "../db/schema";
import { readQuery } from "../db/worker-read";
import { localPathSemantics } from "../lib/agent/execution/path-semantics";
import { detectShell } from "../lib/agent/shell";
import { resetCursorForTerminal } from "../lib/agent/tools/terminal";
import { AppError, NotFoundError, ValidationError } from "../lib/errors";
import { eventBus } from "../lib/event-bus";
import { generateId } from "../lib/id";
import { LOCAL_EXECUTOR_ENDPOINT_ID } from "../lib/local-executor/endpoint";
import { logger } from "../lib/logger";
import { envWithAmbientProxy } from "../lib/net/proxy-env";
import { getHome, IS_WINDOWS } from "../lib/platform";
import { settings } from "../lib/settings";
import { BufferManager, type BufferReadCursor } from "../terminal/buffer-manager";
import {
	dtachService,
	findProcessesByArg,
	getDescendantPids,
	ProcessSnapshot,
} from "../terminal/dtach-service";
import {
	RemoteSessionOpenUnknownError,
	type RemoteSessionRuntime,
	SESSION_DURABLE_FEATURE,
	spawnRemoteSession,
	terminalSessionId,
} from "../terminal/remote-session";
import type { TerminalRuntime, TerminalSpawnOptions } from "../terminal/runtime";
import { spawnBunTerminal } from "../terminal/runtime-bun";
import { spawnPortablePty } from "../terminal/runtime-pty";
import { REMOTE_PTY_READY_FEATURE, spawnRemotePty } from "../terminal/runtime-remote";
import { sendToTerminal } from "../websocket/terminal-ws";
import { withTerminalSlot } from "./agent-resource-caps";
import { getConnectedDeviceHello, isDeviceOnline } from "./device-connection-service";
import {
	DeviceScopeError,
	deviceHasFeature,
	requireAuthorizedDeviceForProject,
} from "./device-service";
import { recordExecutorCleanup, stopExecutorSession } from "./executor-session-cleanup";
import {
	checkTextWatchesNow,
	endWatchesForBuffer,
	hasTextWatches,
	interruptTextWatchesForGap,
	interruptTextWatchesForRestart,
	notifyTerminalOutput,
	registerRestoredWatchAnchors,
	suspendTerminalWatchesForShutdown,
} from "./terminal-watch-service";
import { assertLegacyRuntimeOwner } from "./worktree-resource-owner";

/** Unowned terminals read per page, and pages walked, before a worktree removal. */
const WORKTREE_TERMINAL_SCAN_PAGE = 500;
const WORKTREE_TERMINAL_SCAN_MAX_PAGES = 40;

const DEFAULT_SHELL = detectShell().path;

/** An environment without unset entries, as the executor protocol carries it. */
function definedEnv(env: Record<string, string | undefined>): Record<string, string> {
	return Object.fromEntries(
		Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
	);
}

/** Internal tool observation only; marker/buffer never enter the public scrollback DTO. */
export type TerminalReadObserver = (
	buffer: BufferManager,
	cursor: BufferReadCursor | undefined,
	sequence: number,
) => void;

export interface TerminalProcessInfo {
	pid: number;
	ppid: number;
	command: string;
	state: string;
	rss: number;
	cpu: number;
	elapsed: string;
}

/** Batch-fetch process info for multiple PIDs in a single ps call. */
async function getProcessInfoBatch(pids: number[]): Promise<Map<number, TerminalProcessInfo>> {
	const result = new Map<number, TerminalProcessInfo>();
	if (pids.length === 0) return result;
	try {
		if (IS_WINDOWS) {
			const pwsh = Bun.which("pwsh") ?? Bun.which("powershell.exe");
			if (!pwsh) return result;
			const pidList = pids.join(",");
			const proc = Bun.spawn(
				[
					pwsh,
					"-NoProfile",
					"-NonInteractive",
					"-Command",
					`Get-Process -Id ${pidList} -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Id)|$($_.Parent.Id)|$($_.ProcessName)|$($_.WorkingSet64)|$($_.CPU)" }`,
				],
				{ stdout: "pipe", stderr: "ignore", stdin: "ignore", windowsHide: true },
			);
			const output = await Promise.race([
				proc.exited.then(async (code) => {
					if (code !== 0) return null;
					return new Response(proc.stdout).text();
				}),
				new Promise<null>((resolve) => setTimeout(() => resolve(null), 10000)),
			]);
			try {
				proc.kill();
			} catch {
				// already exited
			}
			if (!output) return result;
			for (const line of output.trim().split(/\r?\n/)) {
				const parts = line.split("|");
				if (parts.length < 5) continue;
				const pid = Number.parseInt(parts[0], 10);
				if (Number.isNaN(pid)) continue;
				const ppid = Number.parseInt(parts[1], 10);
				result.set(pid, {
					pid,
					ppid: Number.isNaN(ppid) ? 0 : ppid,
					command: parts[2] || "",
					state: "running",
					rss: Math.round((Number.parseInt(parts[3], 10) || 0) / 1024),
					cpu: Number.parseFloat(parts[4]) || 0,
					elapsed: "",
				});
			}
			return result;
		}
		const proc = Bun.spawn(
			["ps", "-o", "pid=,ppid=,comm=,stat=,rss=,%cpu=,etime=", "-p", pids.join(",")],
			{ stdout: "pipe", stderr: "ignore", stdin: "ignore", windowsHide: true },
		);
		const output = await Promise.race([
			proc.exited.then(async (code) => {
				if (code !== 0) return null;
				return new Response(proc.stdout).text();
			}),
			new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000)),
		]);
		try {
			proc.kill();
		} catch {
			// already exited
		}
		if (!output) return result;
		for (const line of output.trim().split("\n")) {
			const parts = line.trim().split(/\s+/);
			if (parts.length < 7) continue;
			const pid = Number.parseInt(parts[0], 10);
			if (Number.isNaN(pid)) continue;
			result.set(pid, {
				pid,
				ppid: Number.parseInt(parts[1], 10),
				command: parts[2],
				state: parts[3],
				rss: Number.parseInt(parts[4], 10),
				cpu: Number.parseFloat(parts[5]),
				elapsed: parts[6],
			});
		}
	} catch {
		// fallback: empty
	}
	return result;
}

interface ActiveTerminal {
	runtime: TerminalRuntime;
	terminalId: string;
	buffer: BufferManager;
	useDtach: boolean;
	/**
	 * Backed by a durable executor session: like dtach, the shell outlives this
	 * process, so shutdown detaches instead of killing.
	 */
	/** deviceId: the executor endpoint (a device id, or the local executor's). */
	executorSession?: { deviceId: string; sessionId: string };
	/** Serializes geometry changes so the emulator resizes before the PTY. */
	resizeChain?: Promise<void>;
}

const activeTerminals = new Map<string, ActiveTerminal>();
let startupRecovery: Promise<void> | undefined;
let startupRecoverySettled: Promise<void> = Promise.resolve();
const RECOVERY_CONCURRENCY = 4;

/**
 * Mark a terminal as exited in DB and emit the lifecycle event.
 *
 * @param narratorId - Pass `null` if the terminal has no narrator.
 *   Pass `undefined` (or omit) to have the function look up the value from DB.
 */
async function markTerminalExited(
	terminalId: string,
	exitCode: number | null,
	narratorId?: string | null,
) {
	await db
		.update(terminals)
		.set({ status: "exited", exitCode: exitCode ?? 0 })
		.where(eq(terminals.id, terminalId));
	// Resolve the narrator ID if not provided
	let nId = narratorId;
	if (nId === undefined) {
		const row = await readQuery(
			db.query.terminals.findFirst({
				where: eq(terminals.id, terminalId),
				columns: { narratorId: true },
			}),
			{ executionPolicy: "worker-required" },
		);
		if (row) nId = row.narratorId;
	}
	eventBus.emit({
		type: "terminal:exited",
		terminalId,
		narratorId: nId ?? null,
	});
}

/**
 * Output held back while a gap is reported to text watches, so neither the
 * visible gap notice nor output after the hole can satisfy a pattern that was
 * being matched against output before it. Work queued while output is held (a
 * second gap) runs in stream order: after the output received before it.
 */
type HeldItem = [string, number | undefined, Uint8Array | undefined] | (() => Promise<void>);
const heldOutput = new Map<string, HeldItem[]>();
/** Settles once a gap's held output has been written back to the buffer. */
const gapDrains = new Map<string, Promise<void>>();

function onGap(id: string, buffer: BufferManager, missingBytes: number) {
	holdOutputWhile(id, buffer, () => interruptTextWatchesForGap(id, buffer, missingBytes));
}

/** The executor restarted under the session: watches settle before its notice lands. */
function onRestartInterrupted(id: string, buffer: BufferManager, outcome: "lost" | "incomplete") {
	holdOutputWhile(id, buffer, () => interruptTextWatchesForRestart(id, buffer, outcome));
}

/** Hold later output (a notice included) back from the buffer while `work` runs. */
function holdOutputWhile(id: string, buffer: BufferManager, work: () => Promise<void>) {
	const queued = heldOutput.get(id);
	if (queued) {
		queued.push(work);
		return;
	}
	const held: HeldItem[] = [];
	heldOutput.set(id, held);
	let drained: Promise<void> | undefined;
	drained = (async () => {
		for (let next: (() => Promise<void>) | undefined = work; next; ) {
			await next().catch((error) =>
				logger.warn("Terminal watch interruption failed", { terminalId: id, error: String(error) }),
			);
			next = undefined;
			// Watches registered by the work (a restart's) see the text they start from
			// before any held output can scroll it away.
			await checkHeldWatches(id, buffer);
			let rows = 0;
			while (held.length > 0) {
				const item = held.shift() as HeldItem;
				if (typeof item === "function") {
					next = item;
					break;
				}
				for (const piece of outputPieces(item[0], item[1], item[2], buffer.cols)) {
					applyPiece(id, buffer, piece);
					rows += estimatedRows(piece.text, buffer.cols);
					if (rows >= HELD_OUTPUT_CHECK_ROWS) {
						rows = 0;
						await checkHeldWatches(id, buffer);
					}
				}
			}
		}
		heldOutput.delete(id);
		if (gapDrains.get(id) === drained) gapDrains.delete(id);
	})();
	gapDrains.set(id, drained);
}

/**
 * Rows of held output written back between two text watch checks: well under the
 * scrollback, so a match cannot leave it unseen however much was held.
 */
const HELD_OUTPUT_CHECK_ROWS = 1_000;

async function checkHeldWatches(id: string, buffer: BufferManager): Promise<void> {
	if (!hasTextWatches(id, buffer)) return;
	await checkTextWatchesNow(id, buffer).catch((error) =>
		logger.warn("Terminal watch check failed", { terminalId: id, error: String(error) }),
	);
}

/** Rows `text` takes at least: its line breaks plus wrapping of `cols`-wide rows. */
function estimatedRows(text: string, cols: number): number {
	let breaks = 0;
	for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) breaks++;
	return breaks + Math.floor(text.length / Math.max(1, cols));
}

interface OutputPiece {
	text: string;
	streamSeq?: number;
}

/**
 * One chunk of output cut into pieces of at most {@link HELD_OUTPUT_CHECK_ROWS}
 * rows, each with its exact stream position, so a snapshot taken between pieces
 * resumes at exactly what it contains. The cut is made in `bytes` (the complete
 * UTF-8 the text was decoded from), before a line break's successor or a lead
 * byte: either ends any sequence before it, so each piece decodes as it did in
 * the whole. Without the bytes the chunk stays whole.
 */
export function outputPieces(
	text: string,
	streamSeq: number | undefined,
	bytes: Uint8Array | undefined,
	cols: number,
): OutputPiece[] {
	if (streamSeq === undefined || !bytes || estimatedRows(text, cols) < HELD_OUTPUT_CHECK_ROWS)
		return [{ text, streamSeq }];
	const pieces: OutputPiece[] = [];
	const start = streamSeq - bytes.length;
	// Decoded as remote-session decodes the whole chunk: a byte-order mark is dropped
	// only at the chunk's start, and kept as text anywhere after it.
	const keepBom = new TextDecoder("utf-8", { ignoreBOM: true });
	for (const [from, to] of splitOutputBytes(bytes, cols))
		pieces.push({
			text: (from === 0 ? new TextDecoder() : keepBom).decode(bytes.subarray(from, to)),
			streamSeq: start + to,
		});
	// Defensive: a cut must never change the text; keep the chunk whole if it would.
	return pieces.map((piece) => piece.text).join("") === text ? pieces : [{ text, streamSeq }];
}

/** Byte ranges of at most {@link HELD_OUTPUT_CHECK_ROWS} rows, cut at safe boundaries. */
export function splitOutputBytes(bytes: Uint8Array, cols: number): Array<[number, number]> {
	const maxBytes = HELD_OUTPUT_CHECK_ROWS * Math.max(1, cols);
	const ranges: Array<[number, number]> = [];
	let from = 0;
	while (from < bytes.length) {
		let end = Math.min(bytes.length, from + maxBytes);
		let breaks = 0;
		for (let at = from; at < end; at++) {
			if (bytes[at] === 0x0a && ++breaks >= HELD_OUTPUT_CHECK_ROWS) {
				end = at + 1;
				break;
			}
		}
		// Never cut before a continuation byte.
		while (end < bytes.length && end > from + 1 && (bytes[end] & 0xc0) === 0x80) end--;
		ranges.push([from, end]);
		from = end;
	}
	return ranges;
}

function applyPiece(id: string, buffer: BufferManager, piece: OutputPiece) {
	if (!piece.text) return;
	buffer.append(piece.text, piece.streamSeq);
	sendToTerminal(id, { type: "output", terminalId: id, data: piece.text });
	notifyTerminalOutput(id);
}

/** Wait until no output is held for a gap, so the buffer holds everything received. */
async function drainHeldOutput(id: string): Promise<void> {
	for (let drained = gapDrains.get(id); drained; drained = gapDrains.get(id)) await drained;
}

function onData(
	id: string,
	buffer: BufferManager,
	data: string | Uint8Array,
	streamSeq?: number,
	bytes?: Uint8Array,
) {
	const text = typeof data === "string" ? data : new TextDecoder().decode(data);
	const held = heldOutput.get(id);
	if (held) {
		if (text) held.push([text, streamSeq, bytes]);
		return;
	}
	applyPiece(id, buffer, { text, streamSeq });
}

/**
 * A runtime whose end means the shell itself ended (direct and remote PTYs,
 * executor sessions). dtach attach processes use monitorAttachProcess instead.
 */
function monitorShellExit(terminalId: string, runtime: TerminalRuntime, narratorId: string | null) {
	runtime.exited.then(async (code) => {
		const active = activeTerminals.get(terminalId);
		if (!active || active.runtime !== runtime) return;
		// Output held behind a gap arrived before the exit; persist it with the buffer.
		await drainHeldOutput(terminalId);
		if (activeTerminals.get(terminalId) !== active) return;
		await active.buffer.dispose();
		activeTerminals.delete(terminalId);
		runtime.close();
		await markTerminalExited(terminalId, code ?? 0, narratorId);
		// Only now, with the final output and exit persisted, may the device forget them.
		if (active.executorSession)
			await stopExecutorSession(active.executorSession.deviceId, active.executorSession.sessionId);
		sendToTerminal(terminalId, { type: "exit", terminalId, code: code ?? 0 });
		logger.info("Terminal exited", { terminalId, code });
	});
}

/**
 * Where a terminal's executor session lives: its device, or (no device) the
 * local executor. Null for dtach and direct terminals.
 */
export function executorEndpointOf(terminal: {
	deviceId: string | null;
	executorSessionId: string | null;
}): string | null {
	if (!terminal.executorSessionId) return null;
	return terminal.deviceId ?? LOCAL_EXECUTOR_ENDPOINT_ID;
}

/**
 * The shell's pid when it runs in a local executor session (it is a process on
 * this machine). A device's pid means nothing here, so remote sessions have none.
 */
function localSessionPid(active: ActiveTerminal): number | null {
	if (active.executorSession?.deviceId !== LOCAL_EXECUTOR_ENDPOINT_ID) return null;
	return (active.runtime as Partial<RemoteSessionRuntime>).sessionPid ?? null;
}

/** How long a new terminal waits for the local executor before using dtach instead. */
const LOCAL_EXECUTOR_WAIT_MS = 3_000;
let localExecutorUnavailableLogged = false;

/**
 * The local executor's endpoint when it can take a new terminal now: enabled,
 * on Linux/macOS, and connected (or started) within LOCAL_EXECUTOR_WAIT_MS. A
 * slower start continues in the background for later terminals.
 */
async function localExecutorForTerminal(): Promise<string | null> {
	if (IS_WINDOWS || settings.workspace?.localExecutor === false) return null;
	// Loaded on first use: only a NarraFork that runs local executor terminals needs it.
	const { localExecutorSupervisor } = await import("../lib/local-executor/supervisor");
	const supervisor = localExecutorSupervisor();
	const pending = supervisor.ensure();
	const result = await Promise.race([pending, Bun.sleep(LOCAL_EXECUTOR_WAIT_MS).then(() => null)]);
	if (result?.status === "unavailable" && !localExecutorUnavailableLogged) {
		localExecutorUnavailableLogged = true;
		logger.info("Local terminals use dtach: the local executor is unavailable", {
			reason: result.reason,
		});
	}
	if (result?.status !== "ready") return null;
	return supervisor.hasFeature(SESSION_DURABLE_FEATURE) ? LOCAL_EXECUTOR_ENDPOINT_ID : null;
}

/**
 * Resume a terminal whose shell lives in a durable executor session.
 * The snapshot on disk records how much output it contains, so reading resumes
 * at exactly that byte; a snapshot without that record cannot be matched to the
 * stream and is replaced by replaying what the device retained. The device may
 * still be offline: the runtime waits for it and leaves the row running.
 */
async function resumeExecutorSession(
	terminalId: string,
	deviceId: string,
	sessionId: string,
	narratorId: string | null,
): Promise<void> {
	if (activeTerminals.has(terminalId)) return;
	let runtime: TerminalRuntime | undefined;
	let buffer = createBufferManager(terminalId, undefined, undefined, () => runtime);
	const loaded = await buffer.loadFromDisk();
	let since = buffer.restoredStreamSeq;
	if (loaded && since === undefined) {
		await buffer.dispose();
		buffer = createBufferManager(terminalId, undefined, undefined, () => runtime);
	}
	since ??= 0;
	const anchors = await buffer.takeRestoredAnchors();
	if (activeTerminals.has(terminalId)) {
		await buffer.dispose();
		return;
	}
	buffer.startPeriodicFlush();
	// Text watches saved with the snapshot resume from it: hold the replayed output
	// until restart recovery has re-registered them (or given them up).
	const restoredWatches = registerRestoredWatchAnchors(terminalId, buffer, anchors);
	if (restoredWatches) holdOutputWhile(terminalId, buffer, () => restoredWatches);
	const resumed = spawnRemoteSession(deviceId, sessionId, {
		since,
		onData: (data, streamSeq, bytes) => onData(terminalId, buffer, data, streamSeq, bytes),
		onGap: (missing) => onGap(terminalId, buffer, missing),
		onRestartInterrupted: (outcome) => onRestartInterrupted(terminalId, buffer, outcome),
		trackPid: deviceId === LOCAL_EXECUTOR_ENDPOINT_ID,
	});
	runtime = resumed;
	activeTerminals.set(terminalId, {
		runtime: resumed,
		terminalId,
		buffer,
		useDtach: false,
		executorSession: { deviceId, sessionId },
	});
	resetCursorForTerminal(terminalId);
	monitorShellExit(terminalId, resumed, narratorId);
}

/**
 * Build a buffer whose parser answers the queries it is asked.
 *
 * The headless xterm holds the cursor state and sees the same byte stream, so
 * it answers DA / DSR-CPR (`CSI 6n`) / DECRPM / DECRQSS. It does not answer
 * OSC color or focus queries; the browser terminal still does. Without the
 * cursor report, atuin, codex and reedline block until their own timeout.
 *
 * `getRuntime` covers the window before the terminal is in `activeTerminals`.
 * Remote `runtime.write` queues until the PTY is ready, so a startup CPR is
 * kept instead of dropped. Other callers resolve the live runtime from the map.
 */
function createBufferManager(
	terminalId: string,
	cols?: number,
	rows?: number,
	getRuntime?: () => TerminalRuntime | undefined,
): BufferManager {
	const buffer: BufferManager = new BufferManager(terminalId, cols, rows, {
		onReply: (data) => {
			const runtime = getRuntime ? getRuntime() : activeTerminals.get(terminalId)?.runtime;
			runtime?.write(data);
		},
		// Last chance for watches to see the final output while it can still be read.
		beforeDispose: () =>
			endWatchesForBuffer(terminalId, buffer, "the terminal exited or was closed"),
	});
	return buffer;
}

/**
 * Monitor a dtach attach process. When it exits:
 * - If the dtach socket is still alive, save buffer and remove from activeTerminals
 *   (lazy re-attach will happen when a client subscribes via ensureAttached).
 * - If the socket is dead, the shell truly exited — mark terminal as exited.
 */
function monitorAttachProcess(
	terminalId: string,
	runtime: TerminalRuntime,
	narratorId?: string | null,
) {
	runtime.exited.then(async (code) => {
		const active = activeTerminals.get(terminalId);
		if (!active) return;

		if (await dtachService.isSocketAlive(terminalId)) {
			// Detached — save buffer, remove from active. Will re-attach on demand.
			// A re-attach builds a new buffer, so watches on this one cannot continue.
			await endWatchesForBuffer(
				terminalId,
				active.buffer,
				"the terminal was detached from the server",
			);
			active.buffer.saveToDisk();
			active.runtime.close();
			activeTerminals.delete(terminalId);
			logger.info("dtach attach process exited, session still alive", { terminalId });
			return;
		}

		// Shell actually exited
		await active.buffer.dispose();
		activeTerminals.delete(terminalId);
		runtime.close();
		await markTerminalExited(terminalId, code ?? 0, narratorId);
		sendToTerminal(terminalId, { type: "exit", terminalId, code: code ?? 0 });
		logger.info("Terminal exited", { terminalId, code });
	});
}

/** Startup work is deliberately batched: cap xterm/disk/PTY work and yield even
 * when every operation completes synchronously (e.g. missing buffer files).
 */
async function recoverTerminalsOnStartup(): Promise<void> {
	const started = performance.now();
	const stats = {
		tracked: 0,
		recovered: 0,
		marked: 0,
		revivedFromExited: 0,
		unknown: 0,
		failed: 0,
		yieldedBatches: 0,
		concurrency: RECOVERY_CONCURRENCY,
		loadMs: 0,
		attachMs: 0,
		phase1Ms: 0,
		phase2Ms: 0,
	};
	async function batches<T>(items: T[], work: (item: T) => Promise<void>) {
		for (let offset = 0; offset < items.length; offset += RECOVERY_CONCURRENCY) {
			await Promise.all(items.slice(offset, offset + RECOVERY_CONCURRENCY).map(work));
			stats.yieldedBatches++;
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
		}
	}
	async function isolated(terminalId: string, work: () => Promise<void>) {
		try {
			await work();
		} catch (error) {
			stats.failed++;
			logger.warn("Terminal startup recovery failed; preserving status", { terminalId, error });
		}
	}
	async function attach(terminalId: string, narratorId: string | null) {
		if (activeTerminals.has(terminalId)) return;
		const buffer = createBufferManager(terminalId);
		try {
			const loadStarted = performance.now();
			await buffer.loadFromDisk();
			stats.loadMs += performance.now() - loadStarted;
			// An on-demand reattach may have completed while disk IO was pending.
			if (activeTerminals.has(terminalId)) {
				await buffer.dispose();
				return;
			}
			const attachStarted = performance.now();
			const runtime = dtachService.attachSession({
				terminalId,
				cols: 80,
				rows: 24,
				onData: (text) => onData(terminalId, buffer, text),
			});
			activeTerminals.set(terminalId, { runtime, terminalId, buffer, useDtach: true });
			buffer.startPeriodicFlush();
			resetCursorForTerminal(terminalId);
			monitorAttachProcess(terminalId, runtime, narratorId);
			stats.attachMs += performance.now() - attachStarted;
		} catch (error) {
			// Releasing a failed restore must not delete its persisted scrollback.
			await buffer.dispose();
			throw error;
		}
	}

	const available = await dtachService.isAvailable();
	const availabilityMs = Math.round(performance.now() - started);
	const queryStarted = performance.now();
	const running = await readQuery(
		db.query.terminals.findMany({
			where: and(eq(terminals.status, "running"), isNull(terminals.worktreeResourceId)),
			columns: {
				id: true,
				narratorId: true,
				dtachSocket: true,
				worktreeResourceId: true,
				deviceId: true,
				executorSessionId: true,
			},
		}),
		{ executionPolicy: "worker-required" },
	);
	const queryMs = Math.round(performance.now() - queryStarted);
	stats.tracked = running.length;
	let probeTask: ReturnType<typeof dtachService.createRecoveryProbe> | undefined;
	const getProbe = () => (probeTask ??= dtachService.createRecoveryProbe());
	const phase1Started = performance.now();
	const attempted = new Set(running.map((terminal) => terminal.id));
	await batches(running, (terminal) =>
		isolated(terminal.id, async () => {
			if (terminal.worktreeResourceId != null || activeTerminals.has(terminal.id)) return;
			const endpoint = executorEndpointOf(terminal);
			if (endpoint && terminal.executorSessionId) {
				// The shell lives in an executor session (on the device, or in the local
				// executor); reattach, or wait for the executor to come back.
				await resumeExecutorSession(
					terminal.id,
					endpoint,
					terminal.executorSessionId,
					terminal.narratorId,
				);
				stats.recovered++;
				return;
			}
			const state =
				terminal.dtachSocket && available
					? await (await getProbe()).check(dtachService.getSocketPath(terminal.id))
					: "dead";
			if (state === "unknown") {
				stats.unknown++;
			} else if (state === "alive") {
				await attach(terminal.id, terminal.narratorId);
				stats.recovered++;
			} else {
				await markTerminalExited(terminal.id, null, terminal.narratorId);
				stats.marked++;
			}
		}),
	);
	stats.phase1Ms = Math.round(performance.now() - phase1Started);

	// Only revive exited legacy rows. Never adopt resource-owned or untracked sockets.
	// Phase 1 failures/unknowns are not retried again within the same recovery run.
	const phase2Started = performance.now();
	if (available) {
		let files: string[] = [];
		try {
			files = await readdir(dtachService.socketsDir);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
				stats.failed++;
				logger.warn("Terminal recovery socket listing failed", { error });
			}
		}
		await batches(files, async (file) => {
			const match = file.match(/^terminal-(.+)\.sock$/);
			if (!match) return;
			const terminalId = match[1];
			if (attempted.has(terminalId) || activeTerminals.has(terminalId)) return;
			await isolated(terminalId, async () => {
				const existing = await readQuery(
					db.query.terminals.findFirst({
						where: eq(terminals.id, terminalId),
						columns: { status: true, worktreeResourceId: true, narratorId: true },
					}),
					{ executionPolicy: "worker-required", maxRows: 1 },
				);
				if (!existing || existing.worktreeResourceId != null || existing.status !== "exited")
					return;
				const state = await (await getProbe()).check(dtachService.getSocketPath(terminalId));
				if (state === "unknown") stats.unknown++;
				if (state !== "alive") return;
				await attach(terminalId, existing.narratorId);
				await db
					.update(terminals)
					.set({ status: "running", dtachSocket: dtachService.getSocketPath(terminalId) })
					.where(eq(terminals.id, terminalId));
				stats.revivedFromExited++;
			});
		});
	}
	stats.phase2Ms = Math.round(performance.now() - phase2Started);
	stats.loadMs = Math.round(stats.loadMs);
	stats.attachMs = Math.round(stats.attachMs);
	logger.info("Terminal startup recovery completed", {
		...stats,
		...((await probeTask)?.stats ?? { processProbes: 0, socketChecks: 0 }),
		availabilityMs,
		queryMs,
		durationMs: Math.round(performance.now() - started),
	});
}

interface CreateTerminalOptions {
	narratorId?: string;
	name?: string;
	cols?: number;
	rows?: number;
	/** Route this terminal to a remote executor device. */
	deviceId?: string;
	/** Internal: the local executor failed to start this terminal; use dtach. */
	avoidLocalExecutor?: boolean;
	worktreeResourceId?: string;
}

/** Spawn the PTY and record the terminal; the subagent cap is checked by `create`. */
async function createTerminal(opts: CreateTerminalOptions) {
	assertLegacyRuntimeOwner(opts);
	const cols = opts.cols ?? 80;
	const rows = opts.rows ?? 24;
	let cwd: string;
	const projectId: string | null = null;
	const narratorId: string | undefined = opts.narratorId;
	const requestedDeviceId = opts.deviceId?.trim();
	const hasExplicitDevice = requestedDeviceId !== undefined && requestedDeviceId !== "";
	let deviceId: string | undefined =
		hasExplicitDevice && requestedDeviceId !== "local" ? requestedDeviceId : undefined;

	if (narratorId) {
		const narrator = await readQuery(
			db.query.narrators.findFirst({
				where: eq(narrators.id, narratorId),
			}),
			{ executionPolicy: "worker-required" },
		);
		if (!narrator) throw new NotFoundError("Narrator", narratorId);
		if (!hasExplicitDevice && narrator.defaultDeviceId && narrator.defaultDeviceId !== "local") {
			deviceId = narrator.defaultDeviceId;
		}
		cwd = narrator.cwd ?? getHome();
		if (!cwd || cwd === getHome()) {
			logger.warn("Narrator has no cwd, falling back", { narratorId, cwd });
		}
	} else {
		// Standalone terminals are used by global flows such as setup wizard dependency installs.
		cwd = getHome();
	}

	let remoteShell: string | null = null;
	let durableRemote = false;
	if (deviceId) {
		const device = await requireAuthorizedDeviceForProject(deviceId, projectId);
		if (!isDeviceOnline(deviceId)) {
			throw new DeviceScopeError(
				`Selected remote device "${deviceId}" is offline`,
				"DEVICE_OFFLINE",
			);
		}
		const hello = getConnectedDeviceHello(deviceId);
		const capabilities = hello?.capabilities ?? device.capabilities;
		if (capabilities?.pty !== true) {
			throw new DeviceScopeError(
				`Remote device "${deviceId}" does not support interactive PTY terminals`,
				"DEVICE_PTY_UNAVAILABLE",
			);
		}
		const platformOs = hello?.platform.os ?? device.platformOs;
		if (platformOs === "windows") {
			throw new DeviceScopeError(
				"Remote interactive terminals are not supported on Windows devices yet",
				"DEVICE_PLATFORM_UNSUPPORTED",
			);
		}
		if (!deviceHasFeature(capabilities, REMOTE_PTY_READY_FEATURE)) {
			throw new DeviceScopeError(
				`Remote device "${deviceId}" requires an executor upgrade for interactive terminals (${REMOTE_PTY_READY_FEATURE})`,
				"DEVICE_EXECUTOR_UPGRADE_REQUIRED",
			);
		}
		cwd = hello?.defaultCwd || device.defaultCwd || "/";
		remoteShell = hello?.platform.shellPath || device.shellPath || "/bin/sh";
		durableRemote = deviceHasFeature(capabilities, SESSION_DURABLE_FEATURE);
	}

	// All remote authorization/capability checks above must finish before any terminal side effect.
	const id = generateId();
	const now = new Date().toISOString();
	// Assigned as soon as the PTY exists, before `await runtime.ready`, so
	// replies during remote startup hit the runtime's pre-ready queue.
	let runtime: TerminalRuntime | undefined;
	const buffer = createBufferManager(id, cols, rows, () => runtime);
	buffer.startPeriodicFlush();
	// Remote terminals run on a device PTY; dtach (local detach) does not apply.
	// Local ones prefer a session of the local executor, then dtach.
	const useRemote = !!deviceId;
	const localEndpoint =
		useRemote || opts.avoidLocalExecutor ? null : await localExecutorForTerminal();
	const sessionEndpoint = useRemote ? (durableRemote ? deviceId : null) : localEndpoint;
	const useDtach = !useRemote && !localEndpoint && (await dtachService.isAvailable());

	let dtachSocket: string | null = null;
	const executorSessionId = sessionEndpoint ? terminalSessionId(id) : null;

	if (sessionEndpoint && executorSessionId) {
		runtime = spawnRemoteSession(sessionEndpoint, executorSessionId, {
			open: useRemote
				? {
						cmd: [remoteShell ?? "/bin/sh", "-l"],
						cwd,
						env: { HISTFILE: "/dev/null", TERM: "xterm-256color" },
						cols,
						rows,
					}
				: {
						cmd: [DEFAULT_SHELL, "-l"],
						cwd,
						// The same environment a local shell gets on the other paths, whole:
						// the executor may predate this process and hold variables since removed.
						env: definedEnv(envWithAmbientProxy({ HISTFILE: "", TERM: "xterm-256color" })),
						freshEnv: true,
						cols,
						rows,
					},
			since: 0,
			onData: (data, streamSeq, bytes) => onData(id, buffer, data, streamSeq, bytes),
			onGap: (missing) => onGap(id, buffer, missing),
			onRestartInterrupted: (outcome) => onRestartInterrupted(id, buffer, outcome),
			trackPid: sessionEndpoint === LOCAL_EXECUTOR_ENDPOINT_ID,
		});
	} else if (useRemote && deviceId && remoteShell) {
		runtime = spawnRemotePty(deviceId, {
			cmd: [remoteShell, "-l"],
			cwd,
			env: {
				HISTFILE: "/dev/null",
				TERM: "xterm-256color",
			},
			cols,
			rows,
			onData: (data) => onData(id, buffer, data),
		});
	} else if (useDtach) {
		// dtach mode: create detached session, then attach via PTY
		await dtachService.createSession({ terminalId: id, cwd });
		dtachSocket = dtachService.getSocketPath(id);
		runtime = dtachService.attachSession({
			terminalId: id,
			cols,
			rows,
			onData: (text) => onData(id, buffer, text),
		});
	} else {
		// Direct mode: platform-appropriate PTY. On some Linux-like runtimes
		// (notably Android/proot), Bun.Terminal may be present but fail at spawn
		// time, so keep the portable PTY as a Unix fallback too.
		const spawnOpts: TerminalSpawnOptions = {
			cmd: [DEFAULT_SHELL, "-l"],
			cwd,
			// User-facing shell: restore the ambient proxy variables NarraFork
			// blanks for its own fetch, so the user's tools behave as they do
			// outside NarraFork.
			env: envWithAmbientProxy({
				// Empty disables Bash history on every platform. "NUL" is an ordinary
				// filename to Git Bash and creates a Windows-reserved file in the terminal CWD.
				HISTFILE: "",
				TERM: "xterm-256color",
			}),
			cols,
			rows,
			onData: (data) => onData(id, buffer, data),
		};
		if (IS_WINDOWS) {
			runtime = spawnPortablePty(spawnOpts);
		} else {
			try {
				runtime = spawnBunTerminal(spawnOpts);
			} catch (err) {
				logger.warn("Bun.Terminal failed, falling back to portable PTY", {
					error: String(err),
				});
				runtime = spawnPortablePty(spawnOpts);
			}
		}
	}

	if (runtime.ready) {
		try {
			await runtime.ready;
		} catch (error) {
			runtime.kill();
			await buffer.dispose();
			// The shell may be running in the executor without a confirmed start.
			if (error instanceof RemoteSessionOpenUnknownError && sessionEndpoint && executorSessionId)
				await stopExecutorSession(sessionEndpoint, executorSessionId);
			if (!useRemote && localEndpoint) {
				logger.warn("Local executor terminal failed to start; using dtach", {
					error: error instanceof Error ? error.message : String(error),
				});
				return createTerminal({ ...opts, avoidLocalExecutor: true });
			}
			throw new ValidationError(
				`Remote terminal failed to start: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	activeTerminals.set(id, {
		runtime,
		terminalId: id,
		buffer,
		useDtach,
		...(executorSessionId && sessionEndpoint
			? { executorSession: { deviceId: sessionEndpoint, sessionId: executorSessionId } }
			: {}),
	});

	if (useDtach) {
		monitorAttachProcess(id, runtime, narratorId ?? null);
	} else {
		// Direct, remote and executor-session modes: runtime exit means the shell exited.
		monitorShellExit(id, runtime, narratorId ?? null);
	}

	const [terminal] = await db
		.insert(terminals)
		.values({
			id,
			narratorId: narratorId ?? null,
			name: opts.name ?? "Terminal",
			cwd,
			dtachSocket,
			deviceId: deviceId ?? null,
			executorSessionId,
			status: "running",
			createdAt: now,
		})
		.returning();

	logger.info("Terminal created", {
		id,
		narratorId,
		mode: useRemote ? "remote" : localEndpoint ? "local-executor" : useDtach ? "dtach" : "direct",
	});
	eventBus.emit({
		type: "terminal:created",
		terminalId: id,
		narratorId: narratorId ?? null,
	});
	return terminal;
}

export const terminalService = {
	/**
	 * A subagent holds at most `SUBAGENT_TERMINAL_LIMIT` running terminals; the count and the
	 * create run serialized per narrator (`agent-resource-caps.ts`).
	 */
	async create(opts: CreateTerminalOptions) {
		return withTerminalSlot(
			opts.narratorId,
			() => createTerminal(opts),
			(terminal) => this.kill(terminal.id),
		);
	},

	write(terminalId: string, data: string) {
		const active = activeTerminals.get(terminalId);
		if (!active) {
			logger.warn("Terminal write: no active terminal", { terminalId });
			return;
		}
		active.runtime.write(data);
	},

	resize(terminalId: string, cols: number, rows: number) {
		const active = activeTerminals.get(terminalId);
		if (!active) return;
		const previous = active.resizeChain ?? Promise.resolve();
		// Parse bytes already on the wire at the old size, resize the emulator,
		// then the PTY. A SIGWINCH CPR is therefore answered at the new geometry.
		// Concurrent requests stay ordered so an older size cannot land last.
		active.resizeChain = previous
			.catch(() => {})
			.then(async () => {
				if (activeTerminals.get(terminalId) !== active) return;
				await active.buffer.resize(cols, rows);
				if (activeTerminals.get(terminalId) !== active) return;
				// Reflow can expire an observation even if the child emits no output.
				notifyTerminalOutput(terminalId);
				active.runtime.resize(cols, rows);
				// Bun.Terminal.resize() does not send SIGWINCH to the child.
				// dtach relies on SIGWINCH to forward the new size. Only on Unix.
				if (active.useDtach && !IS_WINDOWS && active.runtime.pid) {
					try {
						process.kill(active.runtime.pid, "SIGWINCH");
					} catch {
						// process may have exited
					}
				}
			});
	},

	async kill(terminalId: string) {
		const terminal = await this.getById(terminalId);
		// The stop intent is durable before anything is torn down or marked exited, so an
		// interrupted close can never leave an exited row whose shell nobody will stop.
		const endpoint = executorEndpointOf(terminal);
		if (endpoint && terminal.executorSessionId)
			await recordExecutorCleanup(endpoint, terminal.executorSessionId);
		const active = activeTerminals.get(terminalId);
		// The buffer is being deleted; output held behind a gap has nowhere to go.
		heldOutput.get(terminalId)?.splice(0);
		if (active) {
			await active.buffer.dispose(true);
			if (active.useDtach) {
				await dtachService.killSession(terminalId);
			}
			active.runtime.kill();
			active.runtime.close();
			activeTerminals.delete(terminalId);
		} else if (terminal.executorSessionId) {
			await createBufferManager(terminalId).deleteFromDisk();
		} else if (await dtachService.isAvailable()) {
			// Terminal might be detached (no active entry) but dtach session alive
			if (await dtachService.isSocketAlive(terminalId)) {
				await dtachService.killSession(terminalId);
			}
			// Clean up buffer file
			const buf = createBufferManager(terminalId);
			await buf.deleteFromDisk();
		}

		await markTerminalExited(terminalId, -1, terminal.narratorId);
		if (endpoint && terminal.executorSessionId)
			await stopExecutorSession(endpoint, terminal.executorSessionId);

		sendToTerminal(terminalId, { type: "exit", terminalId, code: -1 });
		logger.info("Terminal killed", { terminalId });
	},

	async rename(terminalId: string, name: string) {
		const terminal = await readQuery(
			db.query.terminals.findFirst({
				where: eq(terminals.id, terminalId),
			}),
			{ executionPolicy: "worker-required" },
		);
		if (!terminal) throw new NotFoundError("Terminal", terminalId);
		assertLegacyRuntimeOwner(terminal);
		await db.update(terminals).set({ name }).where(eq(terminals.id, terminalId));
	},

	async getById(id: string) {
		const terminal = await readQuery(
			db.query.terminals.findFirst({
				where: eq(terminals.id, id),
			}),
			{ executionPolicy: "worker-required" },
		);
		if (!terminal) throw new NotFoundError("Terminal", id);
		assertLegacyRuntimeOwner(terminal);
		return terminal;
	},

	async listByNarrator(narratorId: string) {
		return readQuery(
			db.query.terminals.findMany({
				where: and(eq(terminals.narratorId, narratorId), isNull(terminals.worktreeResourceId)),
			}),
			{ executionPolicy: "worker-required" },
		);
	},

	/** List all terminals (admin use) */
	async listAll() {
		return readQuery(
			db.query.terminals.findMany({
				where: isNull(terminals.worktreeResourceId),
				orderBy: (t, { desc }) => [desc(t.createdAt)],
			}),
			{ executionPolicy: "worker-required" },
		);
	},

	/** Find orphan dtach sockets — sockets on disk with no matching running terminal in DB */
	async listOrphanSockets(
		snapshot?: ProcessSnapshot,
	): Promise<{ socketPath: string; terminalId: string }[]> {
		if (!(await dtachService.isAvailable())) return [];
		const orphans: { socketPath: string; terminalId: string }[] = [];
		try {
			const files = await readdir(dtachService.socketsDir);
			for (const file of files) {
				const match = file.match(/^terminal-(.+)\.sock$/);
				if (!match) continue;
				const terminalId = match[1];
				const tracked = await readQuery(
					db.query.terminals.findFirst({
						where: eq(terminals.id, terminalId),
						columns: { worktreeResourceId: true },
					}),
					{ executionPolicy: "worker-required" },
				);
				if (tracked?.worktreeResourceId != null) continue;
				const socketPath = dtachService.getSocketPath(terminalId);
				// Check if the socket is alive but terminal is not in activeTerminals
				const alive = snapshot
					? snapshot.findByArg(socketPath).length > 0
					: await dtachService.isSocketAlive(terminalId);
				if (alive && !activeTerminals.has(terminalId)) {
					orphans.push({ socketPath, terminalId });
				}
			}
		} catch {
			// sockets dir may not exist
		}
		return orphans;
	},

	/** Kill an orphan dtach socket that has no DB record */
	async killOrphanSocket(terminalId: string) {
		const existing = await readQuery(
			db.query.terminals.findFirst({ where: eq(terminals.id, terminalId) }),
			{ executionPolicy: "worker-required" },
		);
		if (existing) assertLegacyRuntimeOwner(existing);
		await dtachService.killSession(terminalId);
		// Clean up buffer file if any
		const buf = createBufferManager(terminalId);
		await buf.deleteFromDisk();
	},

	/** Check if a terminal is currently attached (has an active PTY connection) */
	isAttached(terminalId: string): boolean {
		return activeTerminals.has(terminalId);
	},

	/**
	 * Ensure a dtach terminal is attached. If it's a running dtach terminal
	 * that's not in activeTerminals (e.g. after server restart or detach),
	 * automatically re-attach so new output flows through WebSocket.
	 * No-op for non-dtach terminals or already-attached terminals.
	 */
	async ensureAttached(terminalId: string): Promise<void> {
		if (activeTerminals.has(terminalId)) return;
		if (!(await dtachService.isAvailable())) return;

		const terminal = await readQuery(
			db.query.terminals.findFirst({
				where: eq(terminals.id, terminalId),
				columns: { id: true, status: true, dtachSocket: true, worktreeResourceId: true },
			}),
			{ executionPolicy: "worker-required" },
		);
		if (!terminal || terminal.status !== "running" || !terminal.dtachSocket) return;
		if (terminal.worktreeResourceId != null) return;

		await this.reattach(terminalId);
	},

	/** Get attached status for multiple terminals at once */
	getAttachedSet(): Set<string> {
		return new Set(activeTerminals.keys());
	},

	/**
	 * Re-attach to a dtach terminal that exists in DB but is not in activeTerminals.
	 * Returns true if successfully re-attached.
	 */
	async reattach(terminalId: string): Promise<boolean> {
		const terminal = await readQuery(
			db.query.terminals.findFirst({
				where: eq(terminals.id, terminalId),
			}),
			{ executionPolicy: "worker-required" },
		);
		if (!terminal) return false;
		assertLegacyRuntimeOwner(terminal);
		if (activeTerminals.has(terminalId)) return true; // already attached
		if (!(await dtachService.isAvailable())) return false;
		if (!(await dtachService.isSocketAlive(terminalId))) return false;

		const buffer = createBufferManager(terminalId);
		await buffer.loadFromDisk();
		// Startup or another subscriber may have attached while disk IO was pending.
		// From this ownership check through registration there must be no await.
		if (activeTerminals.has(terminalId)) {
			await buffer.dispose();
			return true;
		}
		buffer.startPeriodicFlush();

		const runtime = dtachService.attachSession({
			terminalId,
			cols: 80,
			rows: 24,
			onData: (text) => onData(terminalId, buffer, text),
		});

		activeTerminals.set(terminalId, {
			runtime,
			terminalId,
			buffer,
			useDtach: true,
		});

		// Ensure DB status is running
		await db.update(terminals).set({ status: "running" }).where(eq(terminals.id, terminalId));

		// Clear stale read cursors so next read returns full buffer
		resetCursorForTerminal(terminalId);

		monitorAttachProcess(terminalId, runtime);

		logger.info("Terminal re-attached", { terminalId });
		return true;
	},

	/**
	 * Re-attach to an orphan dtach socket (no DB record).
	 * Creates a DB record and attaches. Returns the new terminal record.
	 */
	async reattachOrphan(terminalId: string): Promise<unknown> {
		const existing = await readQuery(
			db.query.terminals.findFirst({ where: eq(terminals.id, terminalId) }),
			{ executionPolicy: "worker-required" },
		);
		if (existing) assertLegacyRuntimeOwner(existing);
		if (!(await dtachService.isAvailable()) || !(await dtachService.isSocketAlive(terminalId))) {
			throw new AppError("dtach socket not alive", 500);
		}

		const id = terminalId;
		const now = new Date().toISOString();
		const dtachSocket = dtachService.getSocketPath(terminalId);

		if (!existing) {
			// Create DB record for the orphan
			await db.insert(terminals).values({
				id,
				narratorId: null,
				name: `Recovered ${id.slice(0, 8)}`,
				cwd: getHome(),
				dtachSocket,
				status: "running",
				createdAt: now,
			});
		} else {
			await db
				.update(terminals)
				.set({ status: "running", dtachSocket })
				.where(eq(terminals.id, id));
		}

		// Now reattach
		const success = await this.reattach(id);
		if (!success) throw new AppError("Failed to reattach", 500);

		return readQuery(db.query.terminals.findFirst({ where: eq(terminals.id, id) }), {
			executionPolicy: "worker-required",
		});
	},

	async getScrollback(
		terminalId: string,
		observe?: TerminalReadObserver,
	): Promise<{ data: string; cols: number; rows: number } | null> {
		// Same-ID legacy buffers are not evidence of ownership of a resource terminal.
		await this.getById(terminalId);
		const active = activeTerminals.get(terminalId);
		if (active) {
			const contents = await active.buffer.getContents(
				observe ? (cursor, sequence) => observe(active.buffer, cursor, sequence) : undefined,
			);
			await this.getById(terminalId);
			if (!contents) return null;
			return { data: contents, cols: active.buffer.cols, rows: active.buffer.rows };
		}
		// Try loading from disk (detached terminal)
		const buf = createBufferManager(terminalId);
		if (await buf.loadFromDisk()) {
			const contents = await buf.getContents();
			await this.getById(terminalId);
			if (!contents) return null;
			return { data: contents, cols: buf.cols, rows: buf.rows };
		}
		return null;
	},

	/** Live buffer of an attached terminal (watches read it); undefined when detached. */
	getActiveBuffer(terminalId: string): BufferManager | undefined {
		return activeTerminals.get(terminalId)?.buffer;
	},

	getBufferState(terminalId: string): { mouseTracking: boolean; cursorVisible: boolean } | null {
		const active = activeTerminals.get(terminalId);
		if (!active) return null;
		return active.buffer.getState();
	},

	/** Concurrent startup callers share one scan and one attach per terminal. */
	recoverOnStartup(): Promise<void> {
		if (!startupRecovery) {
			startupRecovery = recoverTerminalsOnStartup().finally(() => {
				startupRecovery = undefined;
			});
			startupRecoverySettled = startupRecovery.catch(() => {});
		}
		return startupRecovery;
	},

	/** Resolves once the latest startup recovery has settled (immediately if none ran). */
	whenStartupRecoverySettled(): Promise<void> {
		return startupRecoverySettled;
	},

	/**
	 * Terminals whose rows were deleted with their narrator: stop reading them and
	 * drop their buffers. Their executor sessions are stopped by the caller from the
	 * stops recorded with the delete; dtach and direct terminals are left as before.
	 */
	async releaseDeletedTerminals(terminalIds: readonly string[]) {
		for (const terminalId of terminalIds) {
			const active = activeTerminals.get(terminalId);
			heldOutput.get(terminalId)?.splice(0);
			if (active) {
				activeTerminals.delete(terminalId);
				await active.buffer.dispose(true);
				active.runtime.kill();
				active.runtime.close();
			} else {
				await createBufferManager(terminalId).deleteFromDisk();
			}
		}
	},

	async cleanupForNarrator(narratorId: string) {
		const col = terminals.narratorId;
		const value = narratorId;
		const matched = await readQuery(
			db.query.terminals.findMany({
				where: and(eq(col, value), isNull(terminals.worktreeResourceId)),
			}),
			{ executionPolicy: "worker-required" },
		);
		for (const terminal of matched) {
			if (terminal.worktreeResourceId != null) continue;
			if (terminal.status === "running") {
				try {
					await this.kill(terminal.id);
				} catch {
					// best effort
				}
			}
		}
		await db.delete(terminals).where(and(eq(col, value), isNull(terminals.worktreeResourceId)));
	},

	/**
	 * Terminals that die with a worktree: the resource-owned shells and any narrator
	 * shell whose directory is inside the checkout.
	 *
	 * Both kinds must be gone before the owner row is, because `terminals.worktree_resource_id`
	 * is `onDelete: restrict`. Nothing here touches a shell that merely shares a parent
	 * directory — the path check is containment, and the scan is bounded.
	 */
	async cleanupForWorktree(input: {
		worktreeResourceId?: string | null;
		worktreePath?: string | null;
	}): Promise<{ closedTerminals: number }> {
		const matched: (typeof terminals.$inferSelect)[] = [];
		if (input.worktreeResourceId) {
			matched.push(
				...(await readQuery(
					db.query.terminals.findMany({
						where: eq(terminals.worktreeResourceId, input.worktreeResourceId),
					}),
					{ executionPolicy: "worker-required" },
				)),
			);
		}
		const path = input.worktreePath ?? null;
		if (path) {
			// Containment is checked in JS (path semantics), so every unowned terminal has to be
			// seen. Walk them in id order; a scan that cannot finish fails the retirement rather
			// than leaving a shell running inside a removed checkout.
			let after: string | null = null;
			for (let page = 0; ; page++) {
				if (page >= WORKTREE_TERMINAL_SCAN_MAX_PAGES)
					throw new AppError(
						"Too many terminals to check before removing this worktree",
						409,
						"WORKTREE_REMOVAL_TERMINAL_SCAN_INCOMPLETE",
					);
				const owned: (typeof terminals.$inferSelect)[] = await readQuery(
					db
						.select()
						.from(terminals)
						.where(
							and(
								isNull(terminals.worktreeResourceId),
								after === null ? undefined : gt(terminals.id, after),
							),
						)
						.orderBy(asc(terminals.id))
						.limit(WORKTREE_TERMINAL_SCAN_PAGE),
					{ executionPolicy: "worker-required", maxRows: WORKTREE_TERMINAL_SCAN_PAGE },
				);
				for (const terminal of owned) {
					if (terminal.cwd && localPathSemantics.contains(path, terminal.cwd))
						matched.push(terminal);
				}
				if (owned.length < WORKTREE_TERMINAL_SCAN_PAGE) break;
				after = owned[owned.length - 1].id;
			}
		}
		const ids = [...new Set(matched.map((terminal) => terminal.id))];
		for (const terminal of matched) {
			if (terminal.status !== "running") continue;
			try {
				await this.kill(terminal.id);
			} catch {
				// best effort: a dead runtime must not keep the row alive
			}
		}
		for (const id of ids) await db.delete(terminals).where(eq(terminals.id, id));
		return { closedTerminals: ids.length };
	},

	/**
	 * Get the root shell PID for a terminal.
	 * dtach mode: find the dtach process via socket path, its child is the shell.
	 * direct mode: the subprocess PID is the shell.
	 */
	async getShellPid(terminalId: string): Promise<number | null> {
		const existing = await readQuery(
			db.query.terminals.findFirst({ where: eq(terminals.id, terminalId) }),
			{ executionPolicy: "worker-required" },
		);
		if (existing) assertLegacyRuntimeOwner(existing);
		const active = activeTerminals.get(terminalId);
		if (active) {
			if (active.useDtach) {
				// In dtach mode, active.process is the "dtach -a" attach process, not the shell.
				// The actual shell is a child of the "dtach -n" server process.
				const socketPath = dtachService.getSocketPath(terminalId);
				const dtachPids = await findProcessesByArg(socketPath);
				for (const pid of dtachPids) {
					const children = await getDescendantPids(pid);
					if (children.length > 0) return children[0];
				}
				return null;
			}
			return localSessionPid(active) ?? active.runtime.pid ?? null;
		}
		// Detached dtach terminal (not in activeTerminals)
		if ((await dtachService.isAvailable()) && (await dtachService.isSocketAlive(terminalId))) {
			const socketPath = dtachService.getSocketPath(terminalId);
			const dtachPids = await findProcessesByArg(socketPath);
			for (const pid of dtachPids) {
				const children = await getDescendantPids(pid);
				if (children.length > 0) return children[0];
			}
		}
		return null;
	},

	/**
	 * Get process info for a terminal: the shell and all its descendants.
	 */
	async getProcesses(terminalId: string): Promise<TerminalProcessInfo[]> {
		const shellPid = await this.getShellPid(terminalId);
		if (!shellPid) return [];

		const allPids = [shellPid, ...(await getDescendantPids(shellPid))];
		const infoMap = await getProcessInfoBatch(allPids);
		return allPids
			.map((pid) => infoMap.get(pid))
			.filter((info): info is TerminalProcessInfo => info !== undefined);
	},

	/**
	 * Batch-get process info for multiple terminals using a single ps snapshot.
	 * Returns a Map from terminalId to its process list.
	 */
	async getProcessesBatch(
		terminalIds: string[],
		snapshot?: ProcessSnapshot,
	): Promise<Map<string, TerminalProcessInfo[]>> {
		const result = new Map<string, TerminalProcessInfo[]>();
		if (terminalIds.length === 0) return result;

		const snap = snapshot ?? (await ProcessSnapshot.create());

		for (const terminalId of terminalIds) {
			const shellPid = await this._getShellPidWithSnapshot(terminalId, snap);
			if (!shellPid) {
				result.set(terminalId, []);
				continue;
			}
			const allPids = [shellPid, ...snap.getDescendants(shellPid)];
			const processes = allPids
				.map((pid) => snap.getInfo(pid))
				.filter((info): info is TerminalProcessInfo => info !== null);
			result.set(terminalId, processes);
		}
		return result;
	},

	/**
	 * getShellPid variant that uses a pre-built ProcessSnapshot instead of spawning processes.
	 */
	async _getShellPidWithSnapshot(
		terminalId: string,
		snapshot: ProcessSnapshot,
	): Promise<number | null> {
		const active = activeTerminals.get(terminalId);
		if (active) {
			if (active.useDtach) {
				const socketPath = dtachService.getSocketPath(terminalId);
				const dtachPids = snapshot.findByArg(socketPath);
				for (const pid of dtachPids) {
					const children = snapshot.getChildren(pid);
					if (children.length > 0) return children[0];
				}
				return null;
			}
			return localSessionPid(active) ?? active.runtime.pid ?? null;
		}
		if (await dtachService.isAvailable()) {
			const socketPath = dtachService.getSocketPath(terminalId);
			const dtachPids = snapshot.findByArg(socketPath);
			for (const pid of dtachPids) {
				const children = snapshot.getChildren(pid);
				if (children.length > 0) return children[0];
			}
		}
		return null;
	},

	/**
	 * Graceful shutdown: detach from dtach sessions (keeping them alive)
	 * and kill direct-mode terminals.
	 */
	async shutdownAll() {
		// Do not publish watch results (and wake sessions) while shutting down:
		// the rows stay running and restart recovery reports them.
		suspendTerminalWatchesForShutdown();
		const promises: Promise<void>[] = [];
		for (const [id, active] of activeTerminals) {
			promises.push(
				(async () => {
					if (active.executorSession) {
						// The shell lives in the executor: save the snapshot (with its stream
						// position) and stop reading. The row stays running for recovery. Saved
						// right away: held output not yet written back stays in the replay.
						await active.buffer.saveToDisk();
						active.buffer.stopPeriodicFlush();
						active.runtime.close();
					} else if (active.useDtach) {
						// dtach mode: save buffer and close the attach process,
						// but do NOT kill the dtach session — it should survive restart.
						// DB status stays "running" so recoverOnStartup can find it.
						// Watches cannot survive the process; restart recovery reports them.
						await active.buffer.saveToDisk();
						active.buffer.stopPeriodicFlush();
						active.runtime.close();
					} else {
						// Direct mode: kill the process and mark as exited.
						await active.buffer.dispose(true);
						active.runtime.kill();
						active.runtime.close();
						await markTerminalExited(id, -1);
					}
				})(),
			);
		}
		const results = await Promise.allSettled(promises);
		const count = activeTerminals.size;
		activeTerminals.clear();
		if (count > 0) {
			logger.info("Shutdown: detached/killed active terminals", { count });
		}
		const failures = results.flatMap((result) =>
			result.status === "rejected" ? [result.reason] : [],
		);
		if (failures.length > 0) {
			throw new AggregateError(failures, `Failed to shut down ${failures.length} terminal(s)`);
		}
	},
};
