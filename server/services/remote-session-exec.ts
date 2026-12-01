/**
 * Background Bash on a remote device, in a durable executor session
 * (`session.exec.v1`, see docs/GENERAL_EXECUTOR-DESIGN.md).
 *
 * Unlike `exec.start`, the command belongs to the executor process: a lost device
 * connection or a NarraFork restart only detaches, and reading resumes at the next
 * unread byte. The session is stopped and released only from a durable intent
 * (`executor-session-cleanup`): on kill, or once the task's terminal state is
 * committed, so the executor keeps the output and exit until NarraFork no longer
 * needs them.
 */
import type {
	ExecHandle,
	ExecParams,
	ExecutorSessionBinding,
} from "../lib/agent/execution/backend";
import {
	isDefiniteRefusal,
	type RemoteExecOpen,
	type RemoteSessionDependencies,
	type RemoteSessionRuntime,
	spawnRemoteSession,
} from "../terminal/remote-session";
import { recordExecutorCleanup, stopExecutorSession } from "./executor-session-cleanup";

export interface BackgroundExecSessionStart {
	/** The executor endpoint: a device id, or the local executor's. */
	endpoint: string;
	command: string;
	/**
	 * Exactly this argv and `env` (only for an executor declaring
	 * `session.exec.exact.v1`), instead of `command` through its login shell.
	 */
	exact?: { cmd: string[] };
	cwd: string;
	env?: Record<string, string | undefined>;
	freshEnv?: boolean;
	signal?: AbortSignal;
	background: NonNullable<ExecParams["backgroundSession"]>;
}

/**
 * Start a background command in a durable executor session. The session is bound to
 * the task before it is opened; a start whose confirmation was lost leaves a durable
 * stop intent, since the command may be running. Any other failure is definite: the
 * executor refused it and nothing runs.
 */
export async function startBackgroundExecSession(
	start: BackgroundExecSessionStart,
): Promise<RemoteSessionExecHandle> {
	start.signal?.throwIfAborted();
	const { background } = start;
	const binding: ExecutorSessionBinding = {
		deviceId: start.endpoint,
		sessionId: backgroundSessionId(background.taskId),
		...(background.timeoutMs !== undefined ? { timeoutMs: background.timeoutMs } : {}),
		startedAt: new Date().toISOString(),
	};
	await background.bind(binding);
	const env = start.env
		? Object.fromEntries(
				Object.entries(start.env).filter(
					(entry): entry is [string, string] => entry[1] !== undefined,
				),
			)
		: undefined;
	const handle = new RemoteSessionExecHandle(binding, {
		open: {
			kind: "exec",
			command: start.command,
			...(start.exact ? { cmd: start.exact.cmd, exactEnv: true } : {}),
			cwd: start.cwd,
			...(env ? { env } : {}),
			...(start.freshEnv ? { freshEnv: true } : {}),
			...(background.timeoutMs !== undefined ? { timeoutMs: background.timeoutMs } : {}),
		},
		...(start.signal ? { signal: start.signal } : {}),
	});
	try {
		await handle.ready;
	} catch (error) {
		// Unless the executor certainly did not start it, the command may be running:
		// keep a durable stop for it.
		// Delivered now, not only at the next reconnect: an executor still starting the
		// command (its id reserved) stops it as soon as it runs.
		if (!isDefiniteRefusal(error)) await stopExecutorSession(binding.deviceId, binding.sessionId);
		throw error;
	}
	return handle;
}

/** Executor session id for a background task: deterministic, so a restart finds it. */
export function backgroundSessionId(taskId: string): string {
	return `nf-bash-${taskId}`;
}

export interface RemoteSessionExecOptions {
	/** Present to start the command; absent to re-attach after a restart. */
	open?: RemoteExecOpen;
	/** Stops the command when aborted (cancellation of a fresh launch). */
	signal?: AbortSignal;
}

export class RemoteSessionExecHandle implements ExecHandle {
	readonly pid = undefined;
	readonly exited: Promise<number | null>;
	/** Settles once the executor confirmed the start (immediately when re-attaching). */
	readonly ready: Promise<void>;
	private readonly runtime: RemoteSessionRuntime;
	private readonly callbacks: Array<(chunk: Uint8Array) => void> = [];
	private pending: Uint8Array[] = [];
	private incomplete = false;
	private exitedFlag = false;
	private stopRequested = false;
	private detached = false;
	private executorTimedOut = false;

	constructor(
		readonly binding: ExecutorSessionBinding,
		options: RemoteSessionExecOptions,
		deps: RemoteSessionDependencies = {},
	) {
		this.runtime = spawnRemoteSession(
			binding.deviceId,
			binding.sessionId,
			{
				...(options.open ? { open: options.open } : {}),
				// The task's output lives in memory only, so a re-attach replays everything the
				// executor still retains; anything older arrives as a gap notice.
				since: 0,
				onBytes: (chunk) => this.deliver(chunk),
				onGap: () => {
					this.incomplete = true;
				},
				onExit: ({ timedOut, outputIncomplete }) => {
					this.executorTimedOut = timedOut;
					if (outputIncomplete) this.incomplete = true;
				},
				onLost: (reason) => {
					this.incomplete = true;
					this.deliver(
						new TextEncoder().encode(
							`\n[NarraFork: the device no longer has this command's session: ${reason}]\n`,
						),
					);
				},
			},
			deps,
		);
		this.ready = this.runtime.ready ?? Promise.resolve();
		this.exited = this.runtime.exited.then((code) => {
			this.exitedFlag = true;
			return code;
		});
		const signal = options.signal;
		if (signal) {
			const onAbort = () => void this.kill();
			if (signal.aborted) onAbort();
			else {
				signal.addEventListener("abort", onAbort, { once: true });
				void this.exited.finally(() => signal.removeEventListener("abort", onAbort));
			}
		}
	}

	private deliver(chunk: Uint8Array): void {
		if (this.callbacks.length === 0) {
			this.pending.push(chunk);
			return;
		}
		for (const cb of this.callbacks) cb(chunk);
	}

	onData(cb: (chunk: Uint8Array) => void): void {
		this.callbacks.push(cb);
		if (this.callbacks.length !== 1) return;
		const queued = this.pending;
		this.pending = [];
		for (const chunk of queued) cb(chunk);
	}

	isExited(): boolean {
		return this.exitedFlag;
	}

	/** True after a gap or a lost session: some of the command's output never arrived. */
	outputIncomplete(): boolean {
		return this.incomplete;
	}

	/** The executor's own deadline stopped the command (it enforces the task's timeout). */
	timedOut(): boolean {
		return this.executorTimedOut;
	}

	/**
	 * Stop the command. The intent is durable before anything else happens, so a
	 * device that is away (or a restart) cannot leave it running, and reading stops
	 * at once instead of waiting for the device. The stop itself is sent only once
	 * the open has an answer: an executor that has not seen the open yet would
	 * report the session unknown and the stop would be dropped.
	 */
	async kill(): Promise<void> {
		if (this.stopRequested || this.detached) return;
		this.stopRequested = true;
		try {
			await recordExecutorCleanup(this.binding.deviceId, this.binding.sessionId);
		} finally {
			this.runtime.kill();
		}
		await this.ready.catch(() => {});
		await stopExecutorSession(this.binding.deviceId, this.binding.sessionId);
	}

	/** The task's result is persisted: the executor may forget the session now. */
	async afterTerminalCommitted(): Promise<void> {
		if (this.stopRequested) return;
		this.stopRequested = true;
		this.runtime.detach();
		await stopExecutorSession(this.binding.deviceId, this.binding.sessionId);
	}

	/**
	 * This server is shutting down; the command belongs to the executor and keeps
	 * running. Stop reading without stopping it, and ignore any later kill from the
	 * shutdown, so the next server process re-attaches to it.
	 */
	detachForShutdown(): void {
		this.detached = true;
		this.runtime.detach();
	}
}
