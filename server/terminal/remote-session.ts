/**
 * Remote terminal runtime backed by a durable executor session
 * (`session.durable.v1`, see docs/GENERAL_EXECUTOR-DESIGN.md).
 *
 * Unlike `runtime-remote.ts` (pty.open), the shell belongs to the executor
 * process: losing the device connection or restarting NarraFork only detaches.
 * Output is numbered by byte offset; this runtime remembers how far it has
 * consumed and resumes with `session.attach { since }` once the device is back,
 * so nothing is shown twice and a missing range is reported, never skipped.
 * Input carries a `writeId` and is sent in order, so a write retried after a
 * reconnect reaches the shell exactly once.
 *
 * Stopping and releasing the executor session is not this runtime's job: the
 * terminal service does it from durable state (`terminals.executor_session_id`)
 * once it has persisted what it needs, so neither a restart nor an offline
 * device can leave a shell orphaned.
 */
import type * as RpcTypes from "../lib/agent/execution/rpc-types";
import { eventBus } from "../lib/event-bus";
import { generateId } from "../lib/id";
import { logger } from "../lib/logger";
import type { SendRpcOptions } from "../services/device-connection-service";
// Namespace import, read at call time: modules that partially mock the device
// connection service still load this one.
import * as deviceConnections from "../services/device-connection-service";
import type { TerminalRuntime } from "./runtime";

/**
 * Same value as `rpc-types.ts`, checked at compile time; defined here so a test
 * that partially mocks rpc-types cannot break loading this module.
 */
export const SESSION_DURABLE_FEATURE: typeof RpcTypes.SESSION_DURABLE_FEATURE =
	"session.durable.v1";
/** `session.open { kind: "exec" }`: a command without a terminal (see rpc-types). */
export const SESSION_EXEC_FEATURE: typeof RpcTypes.SESSION_EXEC_FEATURE = "session.exec.v1";
/** Exec sessions honor `cmd` and `exactEnv` (see rpc-types). */
export const SESSION_EXEC_EXACT_FEATURE: typeof RpcTypes.SESSION_EXEC_EXACT_FEATURE =
	"session.exec.exact.v1";

const DEFAULT_MAX_QUEUED_WRITE_BYTES = 1024 * 1024;
/** Why a session restored by a restarted executor ended without an exit. */
export const LOST_REASON =
	"its executor restarted while it was running; the output above is all that was recorded";
const DEFAULT_OPEN_TIMEOUT_MS = 15_000;
/** Pause before retrying a call whose connection was lost while it still counts as online. */
const CONNECTION_RETRY_MS = 250;

type SendRpc = (
	deviceId: string,
	method: Parameters<typeof deviceConnections.sendRpc>[1],
	params: Record<string, unknown>,
	opts?: SendRpcOptions,
) => Promise<unknown>;

export interface RemoteSessionDependencies {
	sendRpc?: SendRpc;
	isDeviceOnline?: (deviceId: string) => boolean;
	maxQueuedWriteBytes?: number;
	/** How long an open that lost its reply may wait for the device to reconcile it. */
	openTimeoutMs?: number;
}

/**
 * `session.open` was sent but neither its result nor a confirmation arrived:
 * the shell may be running on the device. The caller must keep a cleanup
 * intent for the session instead of forgetting it.
 */
export class RemoteSessionOpenUnknownError extends Error {
	constructor(sessionId: string, cause: string) {
		super(
			`Remote session ${sessionId} may have started, but its start was not confirmed: ${cause}`,
		);
		this.name = "RemoteSessionOpenUnknownError";
	}
}

/** A terminal: a shell on a PTY that takes input. */
export interface RemotePtyOpen {
	kind?: "pty";
	cmd: string[];
	cwd: string;
	env: Record<string, string>;
	/** `env` is the whole environment, not changes to the executor's own. */
	freshEnv?: boolean;
	cols: number;
	rows: number;
}

/** A command without a terminal: stdout and stderr, no input, optional executor-side deadline. */
export interface RemoteExecOpen {
	kind: "exec";
	command: string;
	/** argv to run instead of `command` through the executor's login shell (`session.exec.exact.v1`). */
	cmd?: string[];
	cwd: string;
	env?: Record<string, string>;
	freshEnv?: boolean;
	/** Exactly `env` as the environment (`session.exec.exact.v1`). */
	exactEnv?: boolean;
	timeoutMs?: number;
}

/** Nothing was accepted; retry only once capacity becomes available. */
export interface RemoteSessionOutputBlocked {
	readonly retryAfter: Promise<void>;
}
// biome-ignore lint/suspicious/noConfusingVoidType: existing void callbacks remain valid acknowledgements.
type OutputAcceptance = void | RemoteSessionOutputBlocked;

export interface RemoteSessionOptions {
	/** Present to start a new session; absent to resume an existing one. */
	open?: RemotePtyOpen | RemoteExecOpen;
	/** First unseen output byte when resuming (0 for a new session). */
	since: number;
	/** Delay reading (not opening or `ready`) until the owner can accept output. */
	readReady?: Promise<void>;
	/**
	 * Output as text; a character split across chunks is held until complete.
	 * `bytes` is the complete UTF-8 the text was decoded from, ending at
	 * `streamSeq`; absent for NarraFork's own notices, which are not stream data.
	 * Returning a capacity gate accepts nothing: reading detaches and retries
	 * from the last accepted byte after the gate resolves. Blocks are <=32 KiB.
	 */
	onData?: (data: string, streamSeq: number, bytes?: Uint8Array) => OutputAcceptance;
	/** Output as raw bytes, used instead of onData. */
	onBytes?: (bytes: Uint8Array, streamSeq: number) => void;
	/**
	 * Output was lost before `streamSeq`. Called before the visible notice and
	 * any later output are delivered.
	 */
	onGap?: (missingBytes: number, streamSeq: number) => OutputAcceptance;
	/**
	 * The executor restarted under the session: `lost` (it was running) or
	 * `incomplete` (its exit is known, but not all output was recorded). Called
	 * after the recorded output and before the notice that says so.
	 */
	onRestartInterrupted?: (outcome: "lost" | "incomplete", streamSeq: number) => OutputAcceptance;
	/**
	 * Keep `sessionPid` current (from the open, and a `session.info` before each
	 * reattach). Only meaningful when the executor runs on this machine.
	 */
	trackPid?: boolean;
	/**
	 * The session ended without an exit from the executor (unknown session,
	 * revoked device, failed open). Not called for detach or kill.
	 */
	onLost?: (reason: string) => void;
	/** The executor reported the exit; `timedOut` when its own deadline stopped an exec session. */
	onExit?: (exit: {
		exitCode: number | null;
		timedOut: boolean;
		outputIncomplete: boolean;
	}) => void;
}

export interface RemoteSessionRuntime extends TerminalRuntime {
	/** Stop reading without stopping the shell (shutdown/restart). */
	detach(): void;
	/** Output bytes consumed so far. */
	readonly consumedSeq: number;
	/** The session process's pid on the executor's machine, with `trackPid`; else null. */
	readonly sessionPid: number | null;
}

/** Executor session id for a terminal: deterministic, so a restart can find it again. */
export function terminalSessionId(terminalId: string): string {
	return `nf-term-${terminalId}`;
}

/**
 * A transport loss the executor survives: wait for the device and resume.
 * Matched by name (`DeviceOfflineError`, `DeviceConnectionChangedError`).
 */
export function isConnectionLoss(error: unknown): boolean {
	const name = error instanceof Error ? error.name : "";
	return name === "DeviceOfflineError" || name === "DeviceConnectionChangedError";
}

/**
 * The call reached (or may have reached) the executor and its outcome is not
 * known: the connection went away, or no answer came in time. Unlike a refusal,
 * the executor may have carried it out.
 */
export function isUnansweredCall(error: unknown): boolean {
	return (
		isConnectionLoss(error) || (error instanceof Error && error.name === "DeviceRpcTimeoutError")
	);
}

/** Asked again shortly while the executor reports the session still starting. */
const STILL_STARTING_RETRY_MS = 200;

/**
 * The id is reserved by an open that is still starting its process (for example
 * resolving its working directory): nothing runs yet, but it may in a moment.
 */
export function isStillStarting(error: unknown): boolean {
	return error instanceof Error && error.message.includes("session is still starting");
}

/**
 * The executor received the call and refused it, or it was never sent (the
 * connection lacks a required feature): nothing was started.
 */
export function isDefiniteRefusal(error: unknown): boolean {
	const name = error instanceof Error ? error.name : "";
	return name === "DeviceRpcError" || name === "DeviceCapabilityError";
}

/** Bytes at the end of `bytes` that start an unfinished UTF-8 sequence. */
export function utf8IncompleteTail(bytes: Uint8Array): number {
	for (let back = 1; back <= Math.min(3, bytes.length); back++) {
		const byte = bytes[bytes.length - back];
		if ((byte & 0xc0) === 0x80) continue;
		const needed = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
		return back < needed ? back : 0;
	}
	return 0;
}

export function spawnRemoteSession(
	deviceId: string,
	sessionId: string,
	opts: RemoteSessionOptions,
	deps: RemoteSessionDependencies = {},
): RemoteSessionRuntime {
	const sendRpc: SendRpc =
		deps.sendRpc ??
		((deviceId, method, params, options) =>
			deviceConnections.sendRpc(deviceId, method, params, options));
	// The connection this session's calls go to: the endpoint's own, or (a local
	// session the draining predecessor holds) the predecessor's. Waiting on the
	// endpoint's status instead would retry at once while that one is down.
	const servingEndpoint = (endpoint: string) =>
		deviceConnections.sessionEndpointOf?.(endpoint, sessionId) ?? endpoint;
	const isDeviceOnline =
		deps.isDeviceOnline ??
		((deviceId: string) => deviceConnections.isDeviceOnline(servingEndpoint(deviceId)));
	const maxQueuedWriteBytes = deps.maxQueuedWriteBytes ?? DEFAULT_MAX_QUEUED_WRITE_BYTES;
	const openTimeoutMs = deps.openTimeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS;
	const rpcOpts = { requiredFeatures: [SESSION_DURABLE_FEATURE] };

	let consumed = opts.since;
	let sessionPid: number | null = null;
	const notePid = (info: unknown) => {
		const pid = (info as { pid?: unknown } | undefined)?.pid;
		sessionPid = typeof pid === "number" && pid > 0 ? pid : null;
	};
	let carry = new Uint8Array(0);
	// Decode independently for rollback, but only strip the logical stream's
	// initial BOM: frame/block/replay boundaries must never eat output bytes.
	const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
	let stopped = false; // detached, killed or exited: no more reads
	let exited = false;
	let attach: AbortController | undefined;
	// Readers, the write pump and resize may all wait for the device at once.
	const capacityWaiters = new Set<() => void>();
	const onlineWaiters = new Set<() => void>();
	const wakeWaiters = () => {
		const waiters = [...onlineWaiters];
		onlineWaiters.clear();
		for (const wake of waiters) wake();
	};
	let pendingResize: { cols: number; rows: number } | undefined;

	let exitedResolve: (code: number | null) => void = () => {};
	const exitedPromise = new Promise<number | null>((resolve) => {
		exitedResolve = resolve;
	});

	const onStatus = (event: { deviceId: string; status: string }) => {
		if (event.deviceId !== deviceId && event.deviceId !== servingEndpoint(deviceId)) return;
		if (event.status === "online") wakeWaiters();
	};
	const onRoutes = (event: { deviceId: string }) => {
		if (event.deviceId === deviceId && isDeviceOnline(deviceId)) wakeWaiters();
	};
	const onRevoked = (event: { deviceId: string }) => {
		if (event.deviceId === deviceId) finish(null, "the device was revoked");
	};
	eventBus.on("device:status", onStatus);
	eventBus.on("device:session_routes", onRoutes);
	eventBus.on("device:revoked", onRevoked);

	const stopListening = () => {
		eventBus.off("device:status", onStatus);
		eventBus.off("device:session_routes", onRoutes);
		eventBus.off("device:revoked", onRevoked);
		wakeWaiters();
		for (const wake of capacityWaiters) wake();
		capacityWaiters.clear();
	};

	function finish(code: number | null, reason?: string) {
		if (exited) return;
		exited = true;
		sessionPid = null;
		stopped = true;
		attach?.abort();
		stopListening();
		writeQueue.length = 0;
		queuedBytes = 0;
		if (reason) {
			logger.info("Remote session ended", { deviceId, sessionId, reason });
			try {
				opts.onLost?.(reason);
			} catch (error) {
				logger.warn("Remote session loss callback failed", {
					deviceId,
					sessionId,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		exitedResolve(code);
	}

	function waitUntilOnline(): Promise<void> {
		if (isDeviceOnline(deviceId)) return Promise.resolve();
		if (stopped) return Promise.resolve();
		return new Promise<void>((resolve) => {
			onlineWaiters.add(resolve);
		});
	}

	function deliverText(text: string, seq: number): OutputAcceptance {
		if (opts.onBytes) opts.onBytes(new TextEncoder().encode(text), seq);
		else return opts.onData?.(text, seq);
	}

	// Only a capacity gate and a single synthetic gap notice survive an attach.
	// Never retain its unconsumed frame: the executor replays it from `consumed`.
	let blocked: RemoteSessionOutputBlocked | undefined;
	let pendingNotice: string | undefined;
	function pause(output: OutputAcceptance): boolean {
		if (!output || typeof output !== "object" || !("retryAfter" in output)) return false;
		blocked = output;
		attach?.abort();
		return true;
	}

	function waitForCapacity(gate: RemoteSessionOutputBlocked): Promise<void> {
		if (stopped) return Promise.resolve();
		return new Promise<void>((resolve) => {
			const wake = () => {
				capacityWaiters.delete(wake);
				resolve();
			};
			capacityWaiters.add(wake);
			void gate.retryAfter.then(
				() => {
					wake();
				},
				() => {
					if (!stopped) finish(null, "output capacity wait failed");
					wake();
				},
			);
		});
	}

	async function acceptControl(action: () => OutputAcceptance) {
		while (!stopped) {
			const gate = action();
			if (!gate || typeof gate !== "object" || !("retryAfter" in gate)) return;
			await waitForCapacity(gate);
		}
	}

	function emitData(frame: Uint8Array) {
		for (let offset = 0; offset < frame.length && !stopped; ) {
			const chunk = frame.subarray(offset, offset + 32 * 1024 - carry.length);
			if (opts.onBytes) {
				opts.onBytes(chunk, consumed + chunk.length);
				consumed += chunk.length;
			} else {
				const joined = new Uint8Array(carry.length + chunk.length);
				joined.set(carry);
				joined.set(chunk, carry.length);
				const tail = utf8IncompleteTail(joined);
				const complete = joined.subarray(0, joined.length - tail);
				let text = decoder.decode(complete);
				if (consumed - carry.length === 0 && text.startsWith("\uFEFF")) text = text.slice(1);
				if (text && pause(opts.onData?.(text, consumed + chunk.length - tail, complete))) return;
				carry = joined.slice(joined.length - tail);
				consumed += chunk.length;
			}
			offset += chunk.length;
		}
	}

	function onStream(channel: string, chunk: Uint8Array) {
		if (stopped) return;
		if (channel === "session.data") {
			emitData(chunk);
			return;
		}
		if (channel === "session.gap") {
			let gap: { to?: number } = {};
			try {
				gap = JSON.parse(decoder.decode(chunk));
			} catch {
				return;
			}
			if (typeof gap.to !== "number" || !Number.isSafeInteger(gap.to) || gap.to <= consumed) return;
			const missing = gap.to - consumed;
			if (pause(opts.onGap?.(missing, gap.to))) return;
			carry = new Uint8Array(0);
			consumed = gap.to;
			pendingNotice = opts.onBytes
				? `\n[NarraFork: ${missing} bytes of output were not retained by the device]\n`
				: `\r\n\x1b[2m[NarraFork: ${missing} bytes of output were not retained by the device]\x1b[0m\r\n`;
			if (!pause(deliverText(pendingNotice, consumed))) pendingNotice = undefined;
		}
	}

	function failRead(error: unknown) {
		finish(null, error instanceof Error ? error.message : String(error));
	}

	async function readLoop() {
		try {
			await readUntilStopped();
		} catch (error) {
			if (!stopped) failRead(error);
		}
	}

	async function readUntilStopped() {
		if (readReady) await waitForCapacity({ retryAfter: readReady });
		while (!stopped) {
			if (blocked) {
				const gate = blocked;
				blocked = undefined;
				await waitForCapacity(gate);
				if (stopped) return;
			}
			if (pendingNotice !== undefined) {
				const notice = pendingNotice;
				await acceptControl(() => deliverText(notice, consumed));
				pendingNotice = undefined;
				if (stopped) return;
			}
			await waitUntilOnline();
			if (stopped) return;
			if (opts.trackPid) {
				// The process may have changed since the last reader (it never does in
				// place, but a resumed terminal has not asked yet).
				await sendRpc(deviceId, "session.info", { sessionId }, rpcOpts).then(notePid, () => {});
				if (stopped) return;
			}
			const reader = new AbortController();
			attach = reader;
			let reading = true;
			let abortRead: (() => void) | undefined;
			try {
				// Race abort explicitly: transports and test doubles may still settle
				// successfully, or send late frames, after cancellation.
				const aborted = new Promise<never>((_, reject) => {
					abortRead = () => reject(new Error("attach paused"));
					reader.signal.addEventListener("abort", abortRead, { once: true });
				});
				const result = (await Promise.race([
					aborted,
					sendRpc(
						deviceId,
						"session.attach",
						{ sessionId, since: consumed },
						{
							...rpcOpts,
							signal: reader.signal,
							longLived: true,
							onStream: (channel, chunk) => {
								if (!reading || attach !== reader || reader.signal.aborted) return;
								try {
									onStream(channel, chunk);
								} catch (error) {
									failRead(error);
								}
							},
						},
					),
				])) as {
					exitCode?: number;
					timedOut?: boolean;
					lost?: boolean;
					outputIncomplete?: boolean;
				};
				reading = false;
				if (abortRead) reader.signal.removeEventListener("abort", abortRead);
				if (stopped) return;
				if (blocked) continue;
				if (result?.lost === true) {
					// The executor restarted while this ran (session.journal.disk.v1): the
					// output it recorded has been delivered, but the outcome was never seen.
					await acceptControl(() => opts.onRestartInterrupted?.("lost", consumed));
					if (!opts.onLost)
						await acceptControl(() =>
							deliverText(
								"\r\n\x1b[2m[NarraFork: the device's executor restarted while this was running; the output above is all it recorded]\x1b[0m\r\n",
								consumed,
							),
						);
					if (stopped) return;
					finish(null, LOST_REASON);
					return;
				}
				// Not released here: the owner releases after persisting the final state.
				const exitCode = typeof result?.exitCode === "number" ? result.exitCode : null;
				const outputIncomplete = result?.outputIncomplete === true;
				if (outputIncomplete)
					await acceptControl(() => opts.onRestartInterrupted?.("incomplete", consumed));
				if (outputIncomplete)
					// The device could not record all of it before restarting: say so
					// rather than present the replay as the whole output.
					await acceptControl(() =>
						deliverText(
							opts.onBytes
								? "\n[NarraFork: the device could not record all of this output; part of it is missing]\n"
								: "\r\n\x1b[2m[NarraFork: the device could not record all of this output; part of it is missing]\x1b[0m\r\n",
							consumed,
						),
					);
				if (stopped) return;
				opts.onExit?.({ exitCode, timedOut: result?.timedOut === true, outputIncomplete });
				finish(exitCode);
				return;
			} catch (error) {
				reading = false;
				if (stopped) return;
				if (blocked) continue;
				if (isConnectionLoss(error)) {
					// The shell keeps running on the device; resume once it reconnects.
					await yieldBeforeRetry();
					continue;
				}
				// Unknown session (executor restarted), unsupported executor, bad sequence.
				failRead(error);
				return;
			} finally {
				reading = false;
				if (abortRead) reader.signal.removeEventListener("abort", abortRead);
			}
		}
	}

	// Input: one in-flight write at a time keeps order; each keeps its writeId
	// across retries so the executor applies it once.
	const writeQueue: { writeId: string; bytes: Uint8Array }[] = [];
	let queuedBytes = 0;
	let pumping = false;
	async function pumpWrites() {
		if (pumping) return;
		pumping = true;
		try {
			while (writeQueue.length > 0 && !stopped) {
				const next = writeQueue[0];
				try {
					await waitUntilOnline();
					if (stopped) return;
					await sendRpc(
						deviceId,
						"session.write",
						{
							sessionId,
							writeId: next.writeId,
							dataB64: Buffer.from(next.bytes).toString("base64"),
						},
						rpcOpts,
					);
				} catch (error) {
					if (isConnectionLoss(error)) {
						await yieldBeforeRetry();
						continue;
					}
					logger.warn("Remote terminal input dropped", {
						deviceId,
						sessionId,
						error: error instanceof Error ? error.message : String(error),
					});
				}
				writeQueue.shift();
				queuedBytes -= next.bytes.byteLength;
			}
		} finally {
			pumping = false;
		}
	}

	async function sendResize() {
		while (pendingResize && !stopped) {
			const size = pendingResize;
			try {
				await waitUntilOnline();
				if (stopped) return;
				await sendRpc(deviceId, "session.resize", { sessionId, ...size }, rpcOpts);
				if (pendingResize === size) pendingResize = undefined;
			} catch (error) {
				if (!isConnectionLoss(error)) {
					pendingResize = undefined;
					return;
				}
				await yieldBeforeRetry();
			}
		}
	}

	/**
	 * After a lost connection: if it already counts as back (or never counted as
	 * gone, e.g. it dropped between the check and the send), pause before trying
	 * again rather than retrying in a loop that never yields.
	 */
	async function yieldBeforeRetry() {
		if (!stopped && isDeviceOnline(deviceId)) await Bun.sleep(CONNECTION_RETRY_MS);
	}

	/** Resolves true once the device is online, false after `ms` or when stopped. */
	function waitOnlineWithin(ms: number): Promise<boolean> {
		return new Promise<boolean>((resolve) => {
			const timer = setTimeout(() => resolve(false), ms);
			void waitUntilOnline().then(() => {
				clearTimeout(timer);
				resolve(!stopped && isDeviceOnline(deviceId));
			});
		});
	}

	/**
	 * A command's lost open reply is reconciled, never resent: an executor that
	 * restarted meanwhile no longer knows the session, and opening it again would
	 * run the command a second time. Present: adopted. Absent: the start stays
	 * unknown (the caller keeps a stop intent).
	 */
	async function confirmExecOpen(cause: string) {
		const deadline = Date.now() + openTimeoutMs;
		let reason = cause;
		for (;;) {
			const remaining = deadline - Date.now();
			if (remaining <= 0 || !(await waitOnlineWithin(remaining)))
				throw new RemoteSessionOpenUnknownError(sessionId, reason);
			try {
				await sendRpc(deviceId, "session.info", { sessionId }, rpcOpts);
				return;
			} catch (error) {
				reason = error instanceof Error ? error.message : String(error);
				if (isStillStarting(error)) {
					await Bun.sleep(Math.min(STILL_STARTING_RETRY_MS, Math.max(0, deadline - Date.now())));
					continue;
				}
				if (!isConnectionLoss(error))
					throw new RemoteSessionOpenUnknownError(
						sessionId,
						`${cause}; the device does not report the session (${reason}), and the command is not sent again`,
					);
			}
		}
	}

	/**
	 * A lost reply does not mean the shell did not start. Retry once the device is
	 * back: "already exists" then proves the earlier open landed and is adopted.
	 * (A command without a terminal is reconciled instead, see confirmExecOpen.)
	 */
	async function openSession(open: NonNullable<RemoteSessionOptions["open"]>) {
		// The recovery window starts at the first unanswered open, not before it: a
		// first call that waited out its whole RPC timeout still gets a retry.
		let deadline: number | undefined;
		for (;;) {
			try {
				const info = await sendRpc(
					deviceId,
					"session.open",
					// reportStarting: a retry that finds the first open still starting is told
					// so (and asks again) instead of adopting a session with no process yet.
					{ sessionId, ...open, kind: open.kind ?? "pty", reportStarting: true },
					open.kind === "exec"
						? {
								// An executor without the exact feature would ignore cmd/exactEnv and
								// run something else: it must refuse instead.
								requiredFeatures:
									open.cmd || open.exactEnv
										? [SESSION_DURABLE_FEATURE, SESSION_EXEC_FEATURE, SESSION_EXEC_EXACT_FEATURE]
										: [SESSION_DURABLE_FEATURE, SESSION_EXEC_FEATURE],
							}
						: deadline === undefined
							? rpcOpts
							: // A retry is bounded by what is left of the recovery window.
								{ ...rpcOpts, timeoutMs: Math.max(1, deadline - Date.now()) },
				);
				if (opts.trackPid) notePid(info);
				return;
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (deadline !== undefined && message.includes("already exists")) return;
				// The earlier open is still starting the shell: ask again shortly, within the
				// recovery window, rather than adopt a session that has no process yet.
				if (deadline !== undefined && isStillStarting(error)) {
					const remaining = deadline - Date.now();
					if (remaining <= 0) throw new RemoteSessionOpenUnknownError(sessionId, message);
					await Bun.sleep(Math.min(STILL_STARTING_RETRY_MS, remaining));
					continue;
				}
				// A timeout is as ambiguous as a lost connection: the executor may have
				// started the session and only the answer is missing.
				if (!isUnansweredCall(error)) throw error;
				if (open.kind === "exec") return confirmExecOpen(message);
				deadline ??= Date.now() + openTimeoutMs;
				const remaining = deadline - Date.now();
				if (remaining <= 0 || !(await waitOnlineWithin(remaining)))
					throw new RemoteSessionOpenUnknownError(sessionId, message);
			}
		}
	}

	// Observe rejection immediately, even while session.open is still pending.
	// The read barrier must never hold `ready`: startup completes before Watch
	// registers the consumer that opens this gate.
	const readReady = opts.readReady?.catch((error) => {
		if (!stopped)
			finish(
				null,
				`output read readiness failed: ${error instanceof Error ? error.message : String(error)}`,
			);
	});
	let readyPromise: Promise<void>;
	if (opts.open) {
		readyPromise = openSession(opts.open).then(() => {
			void readLoop();
		});
		readyPromise.catch((error) =>
			finish(null, `open failed: ${error instanceof Error ? error.message : String(error)}`),
		);
	} else {
		readyPromise = Promise.resolve();
		void readLoop();
	}

	return {
		write(data) {
			if (stopped) return;
			const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
			if (queuedBytes + bytes.byteLength > maxQueuedWriteBytes) {
				logger.warn("Remote terminal input dropped: queue full while the device is away", {
					deviceId,
					sessionId,
					queuedBytes,
				});
				return;
			}
			writeQueue.push({ writeId: generateId(), bytes: Uint8Array.from(bytes) });
			queuedBytes += bytes.byteLength;
			void pumpWrites();
		},
		resize(cols, rows) {
			if (stopped) return;
			const active = pendingResize !== undefined;
			pendingResize = { cols, rows };
			if (!active) void sendResize();
		},
		detach() {
			stopped = true;
			attach?.abort();
			stopListening();
		},
		close() {
			this.detach();
		},
		kill() {
			// Stops reading only: the terminal service stops and releases the
			// executor session from its persisted cleanup intent.
			finish(-1);
		},
		get pid() {
			return null;
		},
		get sessionPid() {
			return sessionPid;
		},
		get exited() {
			return exitedPromise;
		},
		get ready() {
			return readyPromise;
		},
		get consumedSeq() {
			return consumed;
		},
	};
}
