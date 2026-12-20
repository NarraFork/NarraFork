import {
	compiledWorkerSpecifiers,
	connectCompiledWorker,
	WorkerStartupError,
} from "../compiled-worker";
import { AppError } from "../errors";
import { hotSafe } from "../hot-safe";
import { logger } from "../logger";
import {
	type PoolWorker,
	WorkerPool,
	type WorkerTaskContext,
	type WorkerTaskTiming,
} from "../worker-runtime/pool";
import { TaskQueueError } from "../worker-runtime/queue";
import {
	type DiffReply,
	type DiffRequest,
	type DiffResult,
	type DiffResults,
	MAX_REVISION_CHARS,
	MAX_TASK_CHARS,
} from "./protocol";

const TIMEOUT_MS = 5_000;
const unavailable = (reason: string) => new AppError(reason, 503, "DIFF_WORKER_UNAVAILABLE");
const timedOut = () =>
	new AppError("Diff worker timed out. Retry with a smaller change.", 504, "DIFF_WORKER_TIMEOUT");

function inputBytes(request: DiffRequest): number {
	let chars: number;
	switch (request.kind) {
		case "struct-sed":
			chars = request.before.length + request.after.length;
			break;
		case "file-stats":
			chars = (request.previous?.length ?? 0) + request.next.length;
			break;
		default: {
			const current = request.kind === "knowledge-merge" ? request.currentMain.length : 0;
			if (Math.max(request.base.length, request.proposed.length, current) > MAX_REVISION_CHARS) {
				throw new AppError(
					"Knowledge diff exceeds 1,000,000 characters per revision. Split the entry before comparing.",
					413,
					"KNOWLEDGE_DIFF_LIMIT",
				);
			}
			chars = request.base.length + request.proposed.length + current;
		}
	}
	if (chars > MAX_TASK_CHARS)
		throw new AppError(
			"Diff inputs are too large. Split the change and retry.",
			413,
			"DIFF_INPUT_LIMIT",
		);
	// Bound retained strings conservatively by UTF-16 size, without a main-thread encoding pass.
	return chars * 2 + 256;
}

function validResult(kind: DiffRequest["kind"], value: DiffResult) {
	switch (kind) {
		case "knowledge-patch":
			return typeof value === "string";
		case "knowledge-merge":
			return value === false || typeof value === "string";
		case "knowledge-diff":
			return (
				!!value &&
				typeof value === "object" &&
				"unified" in value &&
				typeof value.unified === "string" &&
				Array.isArray(value.hunks)
			);
		case "file-stats":
			return (
				value === null ||
				(!!value &&
					typeof value === "object" &&
					"added" in value &&
					Number.isSafeInteger(value.added) &&
					Number.isSafeInteger(value.removed))
			);
		case "struct-sed":
			return (
				!!value &&
				typeof value === "object" &&
				!Array.isArray(value) &&
				(!("diffHunks" in value) || Array.isArray(value.diffHunks))
			);
	}
}

async function createWorker(
	context: WorkerTaskContext,
): Promise<PoolWorker<DiffRequest, DiffResult>> {
	const { worker, handle } = await connectCompiledWorker(
		compiledWorkerSpecifiers("lib/diff-worker/worker.ts", "./worker.ts", import.meta.url),
		{ signal: context.signal, deadlineAt: context.deadlineAt },
	);
	worker.unref();
	let failed = false;
	return {
		get closed() {
			return failed || handle.closed;
		},
		close: () => handle.close(),
		run: (request, { requestId, signal }) =>
			new Promise<DiffResult>((resolve, reject) => {
				const cleanup = () => {
					worker.off("message", receive);
					worker.off("messageerror", fail);
					worker.off("error", fail);
					worker.off("exit", exited);
					signal.removeEventListener("abort", abort);
					worker.unref();
				};
				const fail = (error: unknown) => {
					failed = true;
					cleanup();
					reject(error);
				};
				const abort = () => fail(signal.reason);
				const exited = (code: number) => fail(unavailable(`Diff worker exited (${code})`));
				const receive = (reply: DiffReply) => {
					if (reply?.requestId !== requestId || reply.kind !== request.kind) {
						return fail(unavailable("Unexpected diff worker response"));
					}
					if (reply.ok === false && typeof reply.message === "string") {
						const code = request.kind.startsWith("knowledge-")
							? "KNOWLEDGE_DIFF_LIMIT"
							: "DIFF_OUTPUT_LIMIT";
						return fail(
							reply.limit
								? new AppError(reply.message, 413, code)
								: new AppError(reply.message, 500, "DIFF_COMPUTATION_FAILED"),
						);
					}
					if (reply.ok !== true || !validResult(request.kind, reply.value)) {
						return fail(unavailable("Invalid diff worker response"));
					}
					cleanup();
					resolve(reply.value);
				};
				worker.ref();
				worker.on("message", receive);
				worker.once("error", fail);
				worker.once("messageerror", fail);
				worker.once("exit", exited);
				signal.addEventListener("abort", abort, { once: true });
				if (signal.aborted) return abort();
				try {
					worker.postMessage({ requestId, request });
				} catch (error) {
					fail(error);
				}
			}),
	};
}

const owner = hotSafe("narrafork.diffWorkers.v1", () => {
	const diagnostics: { lastTask?: Readonly<WorkerTaskTiming> } = {};
	const pool = new WorkerPool<DiffRequest, DiffResult>({
		concurrency: 2,
		maxQueued: 16,
		maxQueuedBytes: 32 * 1024 * 1024,
		idleTimeoutMs: 30_000,
		create: createWorker,
		onTaskComplete(timing) {
			diagnostics.lastTask = timing;
			if (timing.totalMs >= 250) logger.warn("Slow diff worker task", { ...timing });
		},
	});
	return { pool, diagnostics };
});

export function diffWorkerStats() {
	return { ...owner.pool.stats, lastTask: owner.diagnostics.lastTask };
}

export function retireIdleDiffWorkers() {
	return owner.pool.retireIdle();
}

export function closeDiffWorkers() {
	return owner.pool.close(unavailable("Diff workers are closed"));
}

export interface DiffOptions {
	signal?: AbortSignal;
	timeoutMs?: number;
	deadlineAt?: number;
}

export async function runDiffTask<R extends DiffRequest>(
	request: R,
	options: DiffOptions = {},
): Promise<DiffResults[R["kind"]]> {
	options.signal?.throwIfAborted();
	if (process.env.NARRAFORK_DISABLE_DIFF_WORKER === "1")
		throw unavailable("Diff worker is disabled");
	const now = Date.now();
	const deadlineAt = Math.min(
		now + TIMEOUT_MS,
		now + (options.timeoutMs ?? TIMEOUT_MS),
		options.deadlineAt ?? Infinity,
	);
	if (!(deadlineAt > now)) throw timedOut();
	const bytes = inputBytes(request);
	const timeout = new AbortController();
	const timer = setTimeout(() => timeout.abort(timedOut()), deadlineAt - now);
	const signal = options.signal
		? AbortSignal.any([options.signal, timeout.signal])
		: timeout.signal;
	// Return cancellation promptly even while native code is unwinding. WorkerPool retains
	// its permit and retires the thread through handle.close() until real exit is observed.
	const cancelled = Promise.withResolvers<never>();
	const abort = () => cancelled.reject(signal.reason);
	signal.addEventListener("abort", abort, { once: true });
	try {
		const work = owner.pool.run({ ...request }, { signal, deadlineAt, bytes });
		return (await Promise.race([work, cancelled.promise])) as DiffResults[R["kind"]];
	} catch (error) {
		if (options.signal?.aborted) throw options.signal.reason;
		if (error instanceof AppError) throw error;
		if (error instanceof TaskQueueError && error.code === "TASK_QUEUE_FULL") {
			throw new AppError("Diff workers are busy. Retry shortly.", 429, "DIFF_WORKER_BUSY");
		}
		if (
			(error instanceof TaskQueueError && error.code === "TASK_QUEUE_TIMEOUT") ||
			(error instanceof WorkerStartupError && error.code === "TIMEOUT") ||
			Date.now() >= deadlineAt
		)
			throw timedOut();
		logger.warn("Diff worker failed", {
			kind: request.kind,
			error: error instanceof Error ? error.message : String(error),
		});
		throw unavailable("Diff worker unavailable. Retry shortly.");
	} finally {
		clearTimeout(timer);
		signal.removeEventListener("abort", abort);
	}
}
