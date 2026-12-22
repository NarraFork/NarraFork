/**
 * block-index-rewrite.ts — runs the block index rewrite (`block-index-rewrite-core.ts`) off the
 * main thread, on the rewrite worker's own connection (`block-index-rewrite-worker.ts`). The
 * block jobs (`narrator-block-backfill.ts`) call {@link runBlockIndexRewriteSlice} once the
 * reindex job is complete; the main thread only waits for each step's answer.
 *
 * A worker that cannot start or fails stops the pass for this process: it is never run on the
 * main thread instead, and resumes from its saved cursor at the next start.
 */

import type { Worker } from "node:worker_threads";
import * as database from "../db";
import { getDbPath } from "../db/connection";
import { trackDbWriter } from "../db/write-lock-probe";
import { compiledWorkerSpecifiers, connectCompiledWorker } from "../lib/compiled-worker";
import { hotSafe } from "../lib/hot-safe";
import { logger } from "../lib/logger";
import type { WorkerHandle } from "../lib/worker-runtime/lifecycle";
import { TaskQueue } from "../lib/worker-runtime/queue";
import { blockIndexRewriteState } from "./block-index-rewrite-core";
import type {
	BlockIndexRewriteWorkerRequest,
	BlockIndexRewriteWorkerResponse,
} from "./block-index-rewrite-worker";

export { blockIndexRewriteState } from "./block-index-rewrite-core";

/** One step of the pass; resolves whether there was work. Replaceable in tests. */
export type BlockIndexRewriteRunner = () => Promise<boolean>;

/** A step past this is treated as a hung worker (a step is a slice or two seconds of merging). */
const STEP_TIMEOUT_MS = 120_000;

/** One step at a time: the block jobs ask for the next only after the last one's answer. */
function createStepQueue(): TaskQueue {
	return new TaskQueue({ concurrency: 1, maxQueued: 1, timeoutMs: STEP_TIMEOUT_MS });
}

const owner = hotSafe("narrafork.block-index-rewrite.worker", () => ({
	queue: createStepQueue(),
	worker: undefined as Worker | undefined,
	handle: undefined as WorkerHandle<Worker> | undefined,
	starting: undefined as Promise<boolean> | undefined,
	/** Set once the worker failed or the process is shutting down: the pass waits for a restart. */
	stopped: false,
	sequence: 0,
	pending: undefined as
		{ id: number; resolve(ran: boolean): void; reject(error: unknown): void } | undefined,
	runner: undefined as BlockIndexRewriteRunner | undefined,
	/** Tests: the database the worker opens, in place of the app's. */
	dbPath: undefined as string | undefined,
}));

/** Whether the pass has work left on the main database (read on the main thread; cheap). */
export function blockIndexRewritePending(): boolean {
	const state = blockIndexRewriteState(database.sqlite);
	return !state.rewritten || !state.merged;
}

function fail(reason: string, error?: unknown): false {
	if (!owner.stopped)
		logger.warn("Block index rewrite stopped; it resumes at the next start", {
			reason,
			...(error ? { error: String(error) } : {}),
		});
	owner.stopped = true;
	void closeWorker();
	return false;
}

async function start(): Promise<boolean> {
	try {
		const connected = await connectCompiledWorker(
			compiledWorkerSpecifiers(
				"services/block-index-rewrite-worker.ts",
				"./block-index-rewrite-worker.ts",
				import.meta.url,
			),
		);
		owner.worker = connected.worker;
		owner.handle = connected.handle;
		connected.worker.on("message", (message: BlockIndexRewriteWorkerResponse) => {
			const pending = owner.pending;
			if (!pending || !message || typeof message !== "object" || message.id !== pending.id) return;
			owner.pending = undefined;
			if ("error" in message) pending.reject(new Error(message.error));
			else pending.resolve(message.ran);
		});
		connected.worker.on("exit", () => {
			owner.worker = undefined;
			owner.pending?.reject(new Error("Block index rewrite worker exited"));
			owner.pending = undefined;
		});
		await send({ action: "init", dbPath: owner.dbPath ?? getDbPath() });
		return true;
	} catch (error) {
		return fail("worker did not start", error);
	}
}

function send(
	request:
		| Omit<Extract<BlockIndexRewriteWorkerRequest, { action: "init" }>, "id">
		| Omit<Extract<BlockIndexRewriteWorkerRequest, { action: "step" }>, "id">,
): Promise<boolean> {
	const worker = owner.worker;
	if (!worker) return Promise.reject(new Error("Block index rewrite worker is not running"));
	return new Promise<boolean>((resolve, reject) => {
		const id = ++owner.sequence;
		const timer = setTimeout(() => {
			if (owner.pending?.id !== id) return;
			owner.pending = undefined;
			reject(new Error("Block index rewrite step timed out"));
		}, STEP_TIMEOUT_MS);
		owner.pending = {
			id,
			resolve: (ran) => {
				clearTimeout(timer);
				resolve(ran);
			},
			reject: (error) => {
				clearTimeout(timer);
				reject(error);
			},
		};
		worker.postMessage({ ...request, id });
	});
}

async function step(): Promise<boolean> {
	if (owner.stopped) return false;
	if (!owner.worker) {
		owner.starting ??= start().finally(() => {
			owner.starting = undefined;
		});
		if (!(await owner.starting)) return false;
	}
	// The worker's own connection writes: the write-lock probe names it meanwhile.
	const done = trackDbWriter("block-index-rewrite");
	try {
		return await send({ action: "step" });
	} catch (error) {
		return fail("step failed", error);
	} finally {
		done();
	}
}

const workerRunner: BlockIndexRewriteRunner = async () => {
	if (owner.stopped) return false;
	// Tests run the pass inline or opt in to the worker on their own file
	// (`useBlockIndexRewriteWorkerForTests`): a test running the block jobs never leaves a
	// thread writing the shared test database behind it.
	if (process.env.NODE_ENV === "test" && !owner.dbPath) return false;
	try {
		return await owner.queue.run(step, { deadlineAt: Date.now() + STEP_TIMEOUT_MS });
	} catch (error) {
		// Closed for shutdown, or a step already waiting: nothing to run now.
		if (owner.stopped) return false;
		return fail("step not admitted", error);
	}
};

/** One step of the pass, on the worker (or the runner a test installed). */
export function runBlockIndexRewriteSlice(): Promise<boolean> {
	return (owner.runner ?? workerRunner)();
}

async function closeWorker(): Promise<void> {
	const { worker, handle } = owner;
	owner.worker = undefined;
	owner.handle = undefined;
	if (!worker || !handle) return;
	// Let a step end at its next transaction boundary rather than in the middle of one.
	try {
		worker.postMessage({ action: "stop" } satisfies BlockIndexRewriteWorkerRequest);
	} catch {}
	const pending = owner.pending;
	if (pending)
		await Promise.race([
			new Promise<void>((resolve) => {
				const settle = () => resolve();
				owner.pending = {
					...pending,
					resolve: (ran) => {
						pending.resolve(ran);
						settle();
					},
					reject: (error) => {
						pending.reject(error);
						settle();
					},
				};
			}),
			new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
		]);
	await handle.close();
}

/** Shutdown: the pass stops at its next transaction and the worker exits. */
export async function stopBlockIndexRewrite(): Promise<void> {
	owner.stopped = true;
	const drained = owner.queue.close();
	await owner.starting;
	await closeWorker();
	await drained;
}

/** Tests: run the pass inline (or allow the worker again with undefined). */
export function setBlockIndexRewriteRunnerForTests(runner: BlockIndexRewriteRunner | undefined) {
	owner.runner = runner;
	owner.stopped = false;
	owner.queue = createStepQueue();
}

/** Tests: run the real worker on `dbPath` (a worker already open on another database exits). */
export async function useBlockIndexRewriteWorkerForTests(dbPath: string): Promise<void> {
	await closeWorker();
	owner.runner = undefined;
	owner.stopped = false;
	owner.queue = createStepQueue();
	owner.dbPath = dbPath;
}
