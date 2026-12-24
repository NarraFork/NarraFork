import { compiledWorkerSpecifiers, connectCompiledWorker } from "@server/lib/compiled-worker";
import { AppError } from "@server/lib/errors";
import { hotSafe } from "@server/lib/hot-safe";
import { logger } from "@server/lib/logger";
import {
	type PoolWorker,
	WorkerPool,
	type WorkerTaskContext,
} from "@server/lib/worker-runtime/pool";
import { TaskQueueError } from "@server/lib/worker-runtime/queue";
import { ARTIFACT_MAX_BYTES } from "@shared/artifacts";
import { ArtifactAdmission } from "./artifacts-admission";
import type { CodecJob, CodecResult } from "./artifacts-codec-worker";

// Queue before dispatch to avoid the worker's byte limit rejecting a burst of small
// writes, whose encoded size is unknown until the worker has done the work.
const admission = hotSafe("artifact.codec-admission", () => new ArtifactAdmission(3000, 2, 8));

const failed = () =>
	new AppError("Artifact processor unavailable; retry shortly", 503, "ARTIFACT_CODEC");
async function create(context: WorkerTaskContext): Promise<PoolWorker<CodecJob, CodecResult>> {
	const { worker, handle } = await connectCompiledWorker(
		compiledWorkerSpecifiers(
			"services/artifacts-codec-worker.ts",
			"./artifacts-codec-worker.ts",
			import.meta.url,
		),
		{ signal: context.signal, deadlineAt: context.deadlineAt, sendPing: false },
	);
	worker.unref();
	let broken = false;
	return {
		get closed() {
			return broken || handle.closed;
		},
		close: () => handle.close(),
		run(job, { requestId, signal }) {
			return new Promise<CodecResult>((resolve, reject) => {
				const finish = (result?: CodecResult, error?: unknown) => {
					worker.off("message", receive);
					worker.off("exit", exit);
					worker.off("error", fail);
					worker.off("messageerror", fail);
					signal.removeEventListener("abort", abort);
					worker.unref();
					if (result) resolve(result);
					else {
						broken = true;
						reject(error);
					}
				};
				const fail = (error: unknown) => finish(undefined, error);
				const exit = (code: number) => fail(new Error(`Artifact codec worker exited (${code})`));
				const abort = () => fail(signal.reason);
				const receive = (reply: { requestId: string; result: CodecResult }) => {
					if (
						reply?.requestId !== requestId ||
						(reply.result?.op !== job.op && reply.result?.op !== "error")
					)
						return fail(new Error("Invalid artifact codec response"));
					finish(reply.result);
				};
				worker.ref();
				worker.on("message", receive);
				worker.once("exit", exit);
				worker.once("error", fail);
				worker.once("messageerror", fail);
				signal.addEventListener("abort", abort, { once: true });
				if (signal.aborted) return abort();
				try {
					// Only transfer owned, whole snapshot buffers. Never detach a slab or caller's input.
					const bytes = job.op !== "encode" ? job.bytes : undefined;
					const transfer =
						bytes &&
						bytes.buffer instanceof ArrayBuffer &&
						bytes.byteLength === bytes.buffer.byteLength
							? [bytes.buffer]
							: [];
					if (
						job.op === "decode" &&
						job.kit &&
						job.kit.buffer instanceof ArrayBuffer &&
						job.kit.byteLength === job.kit.buffer.byteLength
					)
						transfer.push(job.kit.buffer);
					worker.postMessage({ requestId, job }, transfer);
				} catch (error) {
					fail(error);
				}
			});
		},
	};
}

function createPool() {
	return new WorkerPool<CodecJob, CodecResult>({
		create,
		concurrency: 2,
		maxQueued: 4,
		maxQueuedBytes: 64 * 1024 * 1024,
		timeoutMs: 10_000,
		reuse: true,
		idleTimeoutMs: 30_000,
		onTaskComplete(timing) {
			if (timing.totalMs > 500) logger.warn("Slow artifact codec", { ...timing });
		},
	});
}
const owner = hotSafe("narrafork.artifacts.codec.v1", () => ({ pool: createPool() }));
export function closeArtifactCodecWorkers() {
	return owner.pool.close(failed());
}
export async function resetArtifactCodecWorkersForTests() {
	await closeArtifactCodecWorkers();
	owner.pool = createPool();
}

/** Input comes from the bounded preview compiler/kit or a size-checked snapshot. */
export function artifactCodec<Job extends CodecJob>(
	job: Job,
	signal: AbortSignal,
	budgetKey?: string,
): Promise<Extract<CodecResult, { op: Job["op"] }>>;
export function artifactCodec(
	job: CodecJob,
	signal: AbortSignal,
	budgetKey = "internal",
): Promise<CodecResult> {
	const deadlineAt = Date.now() + 10000;
	return admission.run(budgetKey, signal, () => dispatch(job, signal, deadlineAt));
}
async function dispatch(
	job: CodecJob,
	signal: AbortSignal,
	deadlineAt: number,
): Promise<CodecResult> {
	signal.throwIfAborted();
	const bytes =
		job.op === "encode"
			? ARTIFACT_MAX_BYTES[job.kind] * 2
			: job.bytes.byteLength + (job.op === "decode" ? (job.kit?.byteLength ?? 0) : 0);
	if (
		job.op !== "encode" &&
		bytes > ARTIFACT_MAX_BYTES[job.op === "sources" ? "sources" : "content"]
	)
		throw new AppError("Artifact exceeds snapshot limit", 413, "ARTIFACT_TOO_LARGE");
	let result: CodecResult;
	try {
		result = await owner.pool.run(job, { signal, bytes, deadlineAt });
	} catch (error) {
		signal.throwIfAborted();
		if (error instanceof TaskQueueError && error.code === "TASK_QUEUE_FULL")
			throw new AppError("Artifact processor busy; retry shortly", 429, "ARTIFACT_BUSY");
		logger.warn("Artifact codec failed", {
			operation: job.op,
			error: error instanceof Error ? error.message : String(error),
		});
		throw failed();
	}
	if (result.op === "error") {
		if (result.reason === "privateKit")
			throw new AppError(
				"This canvas includes a private project component kit. Publish a standalone version before sharing.",
				409,
				"ARTIFACT_PRIVATE_KIT",
			);
		if (result.reason === "tooLarge")
			throw new AppError("Artifact exceeds snapshot limit", 413, "ARTIFACT_TOO_LARGE");
		throw new AppError("Invalid artifact snapshot", 422, "ARTIFACT_INVALID");
	}
	return result;
}
