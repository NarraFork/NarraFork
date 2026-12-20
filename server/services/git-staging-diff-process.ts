import { deserialize, serialize } from "bun:jsc";
import { fileURLToPath } from "node:url";
import { GIT_STAGING_LIMITS } from "../../shared/git-staging-lists";
import { isCompiledRuntime } from "../lib/runtime-target";
import { WorkerHandle } from "../lib/worker-runtime/lifecycle";
import { TEXT_DIFF_TIMEOUT_MS, TextOwnershipError } from "./git-changelist-ownership";
import type { DiffCommands } from "./git-staging-diff-worker";
import { GitStagingKernelError, reportStagingChild } from "./git-staging-process";

export interface DiffRequest {
	id: number;
	command: keyof DiffCommands;
	payload: Buffer;
}
export type DiffResponse =
	| { id: number; payload: Buffer }
	| { id: number; ownershipCode: TextOwnershipError["code"]; message: string }
	| { id: number; code: string; message: string };

// One in-flight file: a 64 MiB ownership snapshot plus its commit mapping and new text.
// Check the actual serialized bytes before sending either direction. JSC preserves UTF-16.
const MAX_WIRE_BYTES = 128 * 1024 * 1024;
// The full compiled application can take longer to load than a single file's CPU budget.
const READY_TIMEOUT_MS = 5_000;
function checked(payload: Buffer) {
	if (!Buffer.isBuffer(payload)) throw unavailable("invalid IPC frame");
	if (payload.byteLength > MAX_WIRE_BYTES)
		throw new GitStagingKernelError("GIT_STAGING_LIMIT", "Git diff IPC frame exceeds 128 MiB");
	return payload;
}
export function encodeDiff(value: unknown): Buffer {
	return checked(serialize(value, { binaryType: "nodebuffer" }));
}
export function decodeDiff(payload: Buffer): unknown {
	return deserialize(checked(payload));
}

const unavailable = (message: string) =>
	new GitStagingKernelError("GIT_STAGING_WORKER_UNAVAILABLE", `Git diff worker: ${message}`);

/**
 * Each admitted staging Worker owns at most one lazy CPU child. Files run serially;
 * all gaps and rebase passes for a file share one deadline. Terminating a Bun thread
 * would wait for synchronous native diff to return, so only this child gets SIGKILL.
 */
export class GitStagingDiffProcess {
	private handle?: WorkerHandle<Bun.Subprocess<"ignore", "ignore", "ignore">>;
	private sequence = 0;
	private pending?:
		| { id: "ready"; reject: (error: Error) => void }
		| {
				id: number;
				resolve: (reply: DiffResponse) => void;
				reject: (error: Error) => void;
		  };

	constructor(private readonly signal?: AbortSignal) {}

	private async start() {
		const ready = Promise.withResolvers<void>();
		this.pending = { id: "ready", reject: ready.reject };
		const deadline = performance.now() + READY_TIMEOUT_MS;
		const command = isCompiledRuntime()
			? [process.execPath, "changelists", "--internal-diff-worker"]
			: [
					process.execPath,
					"--no-env-file",
					fileURLToPath(new URL("./git-staging-diff-worker.ts", import.meta.url)),
				];
		const handle = WorkerHandle.subprocess(command, {
			stdin: "ignore",
			stdout: "ignore",
			stderr: "ignore",
			windowsHide: true,
			detached: process.platform !== "win32",
			timeout: GIT_STAGING_LIMITS.writeTimeoutMs,
			ipc: (reply: DiffResponse | "ready") => {
				if (reply === "ready") ready.resolve();
				else if (this.pending?.id === "ready") ready.reject(unavailable("invalid ready frame"));
				else if (this.pending && reply?.id === this.pending.id) this.pending.resolve(reply);
			},
			onDisconnect: () => this.pending?.reject(unavailable("IPC disconnected")),
		});
		this.handle = handle;
		const pid = handle.resource.pid;
		reportStagingChild(pid, true);
		void handle.exited.then((code) => {
			reportStagingChild(pid, false);
			this.pending?.reject(unavailable(`exited with code ${code}`));
		});
		const timeout = () => unavailable(`not ready within ${READY_TIMEOUT_MS} ms`);
		const timer = setTimeout(() => ready.reject(timeout()), deadline - performance.now());
		try {
			await ready.promise;
			if (performance.now() >= deadline) throw timeout();
			return handle;
		} finally {
			clearTimeout(timer);
		}
	}

	async run<K extends keyof DiffCommands>(
		command: K,
		...args: Parameters<DiffCommands[K]>
	): Promise<ReturnType<DiffCommands[K]>> {
		if (this.pending) throw unavailable("previous computation still active");
		if (process.env.NARRAFORK_DISABLE_GIT_STAGING_WORKER === "1") throw unavailable("disabled");
		this.signal?.throwIfAborted();
		const cancelled = () => new GitStagingKernelError("GIT_STAGING_ABORTED", "Git diff cancelled");
		const abort = () => this.pending?.reject(cancelled());
		this.signal?.addEventListener("abort", abort, { once: true });
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const handle = this.handle ?? (await this.start());
			if (this.signal?.aborted) throw cancelled();
			if (handle.closed) throw unavailable("process closed");
			const id = ++this.sequence;
			const deadline = performance.now() + TEXT_DIFF_TIMEOUT_MS;
			const timeout = () =>
				new GitStagingKernelError(
					"GIT_STAGING_LIMIT",
					`Git ${command} diff exceeded ${TEXT_DIFF_TIMEOUT_MS} ms`,
				);
			timer = setTimeout(() => {
				if (this.pending?.id === id) this.pending.reject(timeout());
			}, TEXT_DIFF_TIMEOUT_MS);
			const payload = encodeDiff(args);
			if (performance.now() >= deadline) throw timeout();
			const reply = await new Promise<DiffResponse>((resolve, reject) => {
				this.pending = { id, resolve, reject };
				handle.resource.send({ id, command, payload } satisfies DiffRequest);
			});
			if (performance.now() >= deadline) throw timeout();
			if ("ownershipCode" in reply)
				throw new TextOwnershipError(reply.ownershipCode, reply.message);
			if ("code" in reply) throw new GitStagingKernelError(reply.code, reply.message);
			const value = decodeDiff(reply.payload);
			if (command === "preview" ? typeof value !== "string" : !value || typeof value !== "object")
				throw unavailable(`invalid ${command} result`);
			// IPC and decoding can delay the timer; never accept a late answer.
			if (performance.now() >= deadline) throw timeout();
			this.signal?.throwIfAborted();
			return value as ReturnType<DiffCommands[K]>;
		} catch (error) {
			await this.close();
			if (error instanceof GitStagingKernelError || error instanceof TextOwnershipError)
				throw error;
			throw unavailable(error instanceof Error ? error.message : String(error));
		} finally {
			this.pending = undefined;
			clearTimeout(timer);
			this.signal?.removeEventListener("abort", abort);
		}
	}

	async close() {
		await this.handle?.close();
	}
}
