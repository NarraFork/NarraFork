import { Worker as NodeWorker, type WorkerOptions as NodeWorkerOptions } from "node:worker_threads";

/** A failed startup stop still owns a resource; callers must retain it until exited settles. */
export class WorkerCleanupError extends Error {
	constructor(
		readonly handle: WorkerHandle<unknown>,
		cause: unknown,
	) {
		super(cause instanceof Error ? cause.message : "Worker shutdown was not confirmed", { cause });
		this.name = "WorkerCleanupError";
		Object.defineProperty(this, "handle", { enumerable: false });
	}
}

/** Ownership only: domain protocols, readiness checks, and graceful draining stay with the caller. */
export class WorkerHandle<Resource> {
	readonly exited: Promise<number>;
	private didExit = false;
	private stopping = false;
	private failure: unknown;
	private closing: Promise<void> | undefined;

	/** Existing launchers may supply their resource; exited must confirm its real termination. */
	constructor(
		readonly resource: Resource,
		exited: Promise<number>,
		private readonly stop: () => unknown | Promise<unknown>,
	) {
		this.exited = exited.then((code) => {
			this.didExit = true;
			return code;
		});
		void this.exited.catch((error: unknown) => {
			this.failure ??= error;
		});
	}

	/** Unusable also includes closing/failed; this does not claim that resources have exited. */
	get closed(): boolean {
		return this.stopping || this.didExit || this.failure !== undefined;
	}

	get error(): unknown {
		return this.failure;
	}

	/** Idempotent; successful termination means the underlying exit was actually observed. */
	close(): Promise<void> {
		if (!this.closing) {
			this.stopping = true;
			this.closing = Promise.resolve().then(async () => {
				if (!this.didExit) await this.stop();
				await this.exited;
			});
		}
		return this.closing;
	}

	/** Entries must already be normalized by compiled-worker, or be trusted eval source. */
	static thread(entry: string | URL, options?: NodeWorkerOptions): WorkerHandle<NodeWorker> {
		const worker = new NodeWorker(entry, options);
		let exited!: (code: number) => void;
		const exit = new Promise<number>((resolve) => {
			exited = resolve;
		});
		const handle = new WorkerHandle(worker, exit, () => worker.terminate());
		worker.on("error", (error: Error) => handle.fail(error));
		worker.on("messageerror", () => handle.fail(new Error("Worker message could not be decoded")));
		worker.once("exit", exited);
		return handle;
	}

	/** Bun Blob workers keep their native API instead of changing how the source is evaluated. */
	static bunThread(
		entry: string | URL,
		options?: Bun.WorkerOptions,
	): WorkerHandle<globalThis.Worker> {
		const worker = new globalThis.Worker(entry, options);
		let exited!: (code: number) => void;
		const exit = new Promise<number>((resolve) => {
			exited = resolve;
		});
		const handle = new WorkerHandle(worker, exit, () => worker.terminate());
		worker.addEventListener("error", (event) => {
			handle.fail(event.error ?? new Error(event.message || "Worker failed"));
		});
		worker.addEventListener("messageerror", () =>
			handle.fail(new Error("Worker message could not be decoded")),
		);
		// lib.dom's Worker map omits Bun's close event, which is a CloseEvent at runtime.
		worker.addEventListener("close", (event) => exited((event as CloseEvent).code), { once: true });
		return handle;
	}

	/** Dedicated worker subprocesses only. Graceful flush/drain happens before calling close. */
	static subprocess<
		const In extends Bun.SpawnOptions.Writable = "ignore",
		const Out extends Bun.SpawnOptions.Readable = "pipe",
		const Err extends Bun.SpawnOptions.Readable = "inherit",
	>(
		command: string[],
		options?: Bun.SpawnOptions.SpawnOptions<In, Out, Err>,
		stop?: (process: Bun.Subprocess<In, Out, Err>) => unknown | Promise<unknown>,
	): WorkerHandle<Bun.Subprocess<In, Out, Err>> {
		const process = Bun.spawn(command, options);
		return new WorkerHandle(process, process.exited, () => {
			if (stop) return stop(process);
			process.kill("SIGKILL");
		});
	}

	private fail(error: unknown): void {
		this.failure ??= error;
		// Keep lifetime error listeners: Bun can report a late error while terminating a probe.
		void this.close().catch(() => {});
	}
}

/** One live worker thread of this process, for memory diagnostics. */
export interface LiveWorkerThread {
	/** Last two segments of the entry path; `inline` for source passed as text. */
	readonly name: string;
	readonly thread: NodeWorker | globalThis.Worker;
	readonly startedAt: number;
	/** Messages sent to the thread, roughly its tasks, and when the last one was. */
	messages: number;
	lastMessageAt: number | null;
}

// Pinned like `hotSafe`, so a hot reload keeps listing the threads it leaves running. This
// module imports nothing of ours: compiled-worker fixtures build it from a few copied files.
const liveThreadsKey = Symbol.for("narrafork.liveWorkerThreads");
const pinned = globalThis as unknown as { [liveThreadsKey]?: Set<LiveWorkerThread> };
const liveThreads = (pinned[liveThreadsKey] ??= new Set());

/** Every tracked worker thread that has not exited yet. */
export function liveWorkerThreads(): readonly LiveWorkerThread[] {
	return [...liveThreads];
}

/**
 * Lists a handle's thread until it exits. Whoever starts a thread calls this, not the handle:
 * the class is also sent to another runtime as source, so it cannot use anything around it.
 */
export function trackWorkerThread<Thread extends NodeWorker | globalThis.Worker>(
	handle: WorkerHandle<Thread>,
	entry: string | URL,
): WorkerHandle<Thread> {
	const thread = handle.resource;
	const text = String(entry);
	const live: LiveWorkerThread = {
		name: /^(?:blob|data):/.test(text)
			? "inline"
			: text
					.split(/[\\/]/)
					.slice(-2)
					.join("/")
					.replace(/\.[cm]?[jt]s$/, ""),
		thread,
		startedAt: Date.now(),
		messages: 0,
		lastMessageAt: null,
	};
	liveThreads.add(live);
	const forget = () => void liveThreads.delete(live);
	void handle.exited.then(forget, forget);
	// Counted where messages are sent: a listener of our own would show up in the listener
	// counts owners check. A method replaced on the thread before, or on the prototype at any
	// time, is still the one that runs.
	const own = Object.hasOwn(thread, "postMessage") ? thread.postMessage : undefined;
	const prototype = Object.getPrototypeOf(thread) as Pick<NodeWorker, "postMessage">;
	Object.defineProperty(thread, "postMessage", {
		configurable: true,
		writable: true,
		value(...args: Parameters<NodeWorker["postMessage"]>) {
			live.messages++;
			live.lastMessageAt = Date.now();
			return Reflect.apply(own ?? prototype.postMessage, thread, args);
		},
	});
	return handle;
}
