/**
 * narrator-block-index.ts — the server's side of the block search index
 * (docs/BLOCK_STORAGE-DESIGN.md §4.6). The index is a file of its own
 * (`db/search-index-store.ts`) that only the index worker writes (`block-index-worker.ts`), so
 * neither its writes nor the merges FTS5 does at a commit run on this thread or hold the main
 * database's write lock.
 *
 *   - A write that changes what a block is found by records the block in
 *     `narrator_block_index_changes`, in its own transaction ({@link queueBlockIndex}). A trigger
 *     records deleted blocks.
 *   - This job has the worker take the changes over a little later, slice by slice: writes nearby
 *     coalesce. Search therefore trails a write by a few hundred milliseconds when idle.
 *   - The first time, the worker also fills the file from every envelope. Search reads the main
 *     database's own index until then, which the worker keeps current too, so nothing is missing
 *     meanwhile. Search then switches over and the old index is cleared in small steps.
 *
 * A worker that cannot start or fails is tried again later; its work never runs here instead. The
 * change rows wait, and a file that no longer fits the database is filled again.
 *
 * SQLite only, like the rest of block storage.
 */

import type { Worker } from "node:worker_threads";
import * as database from "../db";
import { getDbPath } from "../db/connection";
import { hasBlockIndex, retireBlockIndex } from "../db/fts";
import {
	isBlockIndexInFile,
	readSearchIndexLink,
	searchIndexStorePath,
	setBlockIndexInFile,
	setSearchIndexChecked,
	writeSearchIndexLink,
} from "../db/search-index-store";
import { trackDbWriter } from "../db/write-lock-probe";
import { compiledWorkerSpecifiers, connectCompiledWorker } from "../lib/compiled-worker";
import { hotSafe } from "../lib/hot-safe";
import { logger } from "../lib/logger";
import { closeConnectionBeforeExit } from "../lib/worker-runtime/close-connection";
import type { WorkerHandle } from "../lib/worker-runtime/lifecycle";
import { TaskQueue } from "../lib/worker-runtime/queue";
import type { BlockIndexSteps, BlockIndexWorkerResponse, OpenResult } from "./block-index-worker";
import { SEARCH_QUERY_TIMEOUT_MS } from "./search/sqlite-worker-runner";

/** Wait after a change before the job starts: writes nearby coalesce into one slice. */
const START_DELAY_MS = 250;
/** After a failure, the next attempt. */
const RETRY_DELAY_MS = 30_000;
/** Changes the last pass could not take over (their envelope waits on its sync) wait this long. */
const BLOCKED_DELAY_MS = 2_000;
/** Without the disk space to fill the file, search stays on the old index; looked at again then. */
const DISK_RETRY_MS = 10 * 60_000;
/** The worker is closed once there was nothing to do for this long. */
const IDLE_CLOSE_MS = 60_000;
/** A step past this is treated as a hung worker (one is a slice, or two seconds of clearing). */
const STEP_TIMEOUT_MS = 120_000;
/** Queries already sent to the old index must have ended before it goes. */
const RETIRE_GRACE_MS = SEARCH_QUERY_TIMEOUT_MS + 5_000;

let changesTable: boolean | undefined;

/** Whether this database records block index changes (SQLite with block storage). */
function hasChanges(): boolean {
	if (database.activeDatabaseBackend !== "sqlite") return false;
	changesTable ??= !!database.sqlite
		.prepare(
			"SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'narrator_block_index_changes'",
		)
		.get();
	return changesTable;
}

function recordChange(blockId: string, hidden: boolean): void {
	if (!hasChanges()) return;
	database.sqlite
		.query(
			`INSERT INTO narrator_block_index_changes (block_rowid, hidden)
			 SELECT rowid, ? FROM narrator_blocks WHERE id = ?`,
		)
		.run(hidden ? 1 : 0, blockId);
	scheduleBlockIndex();
}

/** A block's index text changed; inside the caller's transaction. */
export function queueBlockIndex(blockId: string): void {
	recordChange(blockId, false);
}

/** The same, and it must not be found by its old text meanwhile: it reopened, or was cleared. */
export function hideBlockIndex(blockId: string): void {
	recordChange(blockId, true);
}

// ─── The worker ──────────────────────────────────────────────────────────────

interface IndexWorker {
	call<Action extends keyof BlockIndexSteps>(
		action: Action,
		request: BlockIndexSteps[Action]["request"],
	): Promise<BlockIndexSteps[Action]["result"]>;
	close(): Promise<void>;
}

async function connectWorker(): Promise<IndexWorker> {
	const connected = await connectCompiledWorker(
		compiledWorkerSpecifiers(
			"services/block-index-worker.ts",
			"./block-index-worker.ts",
			import.meta.url,
		),
	);
	const worker: Worker = connected.worker;
	const handle: WorkerHandle<Worker> = connected.handle;
	worker.unref();
	const queue = new TaskQueue({ concurrency: 1, maxQueued: 1, timeoutMs: STEP_TIMEOUT_MS });
	let sequence = 0;
	let pending: { id: number; settle(error: Error | null, result?: unknown): void } | undefined;
	worker.on("message", (message: BlockIndexWorkerResponse) => {
		if (!pending || !message || typeof message !== "object" || message.id !== pending.id) return;
		if ("error" in message) pending.settle(new Error(message.error));
		else pending.settle(null, message.result);
	});
	worker.on("error", (error) => pending?.settle(new Error(String(error))));
	worker.on("exit", () => pending?.settle(new Error("Search index worker exited")));
	let closing: Promise<void> | undefined;
	return {
		call: (action, request) =>
			queue.run(
				() =>
					new Promise((resolve, reject) => {
						const id = ++sequence;
						const timer = setTimeout(
							() => pending?.settle(new Error(`Search index step timed out: ${action}`)),
							STEP_TIMEOUT_MS,
						);
						timer.unref?.();
						pending = {
							id,
							settle(error, result) {
								pending = undefined;
								clearTimeout(timer);
								if (error) reject(error);
								else resolve(result as never);
							},
						};
						if (handle.closed) pending.settle(new Error("Search index worker is not running"));
						else worker.postMessage({ ...request, action, id });
					}),
				{ deadlineAt: Date.now() + STEP_TIMEOUT_MS },
			),
		close() {
			// Lets a running step end, and closes the connections: the thread would otherwise
			// checkpoint the main database under its write lock on the way out.
			closing ??= closeConnectionBeforeExit(worker, handle, { action: "stop" }, "block-index").then(
				() => queue.close(),
			);
			return closing;
		},
	};
}

// ─── The job ─────────────────────────────────────────────────────────────────

const runner = hotSafe("narrator-block-index:worker-runner", () => ({
	/** Tests drive the steps themselves (`services/block-index-core.ts`), when they choose. */
	autoRun: process.env.NODE_ENV !== "test",
	stopped: false,
	pauses: 0,
	timer: undefined as ReturnType<typeof setTimeout> | undefined,
	timerAt: 0,
	idle: undefined as ReturnType<typeof setTimeout> | undefined,
	running: undefined as Promise<void> | undefined,
	worker: undefined as IndexWorker | undefined,
	/** Every envelope's blocks are in the file; undefined until the worker has opened it. */
	filled: undefined as boolean | undefined,
	fillStarted: 0,
	/** Envelopes this thread synced for the fill. */
	fillResynced: 0,
	retireAt: 0,
	noSpaceLoggedAt: 0,
	onFilled: undefined as (() => void) | undefined,
	/** Replaceable in tests. */
	connect: undefined as (() => Promise<IndexWorker>) | undefined,
	retireGraceMs: RETIRE_GRACE_MS,
}));

/** Start the job after `delayMs`, unless it runs or is due before. */
export function scheduleBlockIndex(delayMs = START_DELAY_MS): void {
	if (!runner.autoRun || runner.stopped || runner.running) return;
	const at = Date.now() + delayMs;
	if (runner.timer) {
		if (runner.timerAt <= at) return;
		clearTimeout(runner.timer);
	}
	runner.timerAt = at;
	runner.timer = setTimeout(function updateBlockIndex() {
		runner.timer = undefined;
		void runBlockIndex();
	}, delayMs);
	runner.timer.unref?.();
}

/** Stop starting the job (process shutdown, tests); recorded changes stay for the next start. */
export function stopBlockIndex(): void {
	if (runner.timer) clearTimeout(runner.timer);
	runner.timer = undefined;
}

/**
 * Startup: open the file, take over what an earlier process left recorded, and go on filling.
 * Search waits for the file to be checked, should it have to be started over.
 */
export function recoverBlockIndex(): void {
	if (!hasChanges() || !runner.autoRun) return;
	if (isBlockIndexInFile() && runner.filled === undefined)
		setSearchIndexChecked(
			openWorker().then(
				() => {},
				() => {},
			),
		);
	scheduleBlockIndex();
}

/** Whether the file has every block, so that no index is owed to what was written before it. */
export function isBlockIndexFilled(): boolean {
	return runner.filled === true;
}

/** Called each time the file is found, or becomes, complete. */
export function onBlockIndexFilled(callback: () => void): void {
	runner.onFilled = callback;
}

let opening: Promise<IndexWorker> | undefined;

function openWorker(): Promise<IndexWorker> {
	if (runner.worker) return Promise.resolve(runner.worker);
	opening ??= (async () => {
		const worker = await (runner.connect ?? connectWorker)();
		try {
			const dbPath = getDbPath();
			const opened = await worker.call("open", { dbPath, filePath: searchIndexStorePath(dbPath) });
			if (runner.stopped) throw new Error("Search index job stopped");
			runner.worker = worker;
			noteOpened(opened);
			return worker;
		} catch (error) {
			await worker.close();
			throw error;
		}
	})().finally(() => {
		opening = undefined;
	});
	return opening;
}

function noteOpened(opened: OpenResult): void {
	const known = runner.filled;
	runner.filled = opened.filled;
	if (opened.rebuilt)
		logger.warn("Search index file is being rebuilt; until then search may miss older messages", {
			reason: opened.rebuilt,
		});
	if (opened.filled && !known) runner.onFilled?.();
}

async function closeWorker(): Promise<void> {
	if (runner.idle) clearTimeout(runner.idle);
	runner.idle = undefined;
	const worker = runner.worker;
	runner.worker = undefined;
	await worker?.close();
}

/** Pausing the block jobs from the storage page pauses filling, not the changes. */
function fillPaused(): boolean {
	const row = database.sqlite
		.query("SELECT paused FROM narrator_block_backfill WHERE job = 'reindex'")
		.get() as { paused: number } | null;
	return !!row?.paused;
}

/** Run steps until there is nothing left to do now; a failure retries later. */
export function runBlockIndex(): Promise<void> {
	if (runner.running) return runner.running;
	if (runner.stopped || runner.pauses > 0 || !hasChanges()) return Promise.resolve();
	if (runner.idle) clearTimeout(runner.idle);
	runner.idle = undefined;
	let next: number | undefined;
	runner.running = work()
		.then((delay) => {
			next = delay;
		})
		.catch(async (error) => {
			// A worker whose step failed may be hung, or hold a broken file: start a new one.
			await closeWorker().catch(() => {});
			if (runner.stopped || runner.pauses > 0) return;
			logger.warn("Search index job failed; it retries", { error: String(error) });
			next = RETRY_DELAY_MS;
		})
		.finally(() => {
			runner.running = undefined;
			if (runner.stopped || runner.pauses > 0) return;
			if (next !== undefined) scheduleBlockIndex(next);
			else if (runner.worker) {
				runner.idle = setTimeout(() => {
					if (!runner.running) void closeWorker().catch(() => {});
				}, IDLE_CLOSE_MS);
				runner.idle.unref?.();
			}
		});
	return runner.running;
}

/** One run of the job. Resolves to when it has to run again, or undefined. */
async function work(): Promise<number | undefined> {
	const worker = await openWorker();
	const going = () => !runner.stopped && runner.pauses === 0;
	const again: number[] = [];
	let applied = 0;
	while (going()) {
		applied = await takeChanges(worker, going);
		if (!going()) return undefined;
		if (!runner.filled) {
			if (fillPaused()) break;
			const needsBytes = await fill(worker);
			if (needsBytes) {
				noteNoSpace(needsBytes);
				again.push(DISK_RETRY_MS);
				break;
			}
			continue;
		}
		if (hasBlockIndex(database.sqlite)) {
			const wait = switchOver();
			if (wait > 0) {
				again.push(wait);
				break;
			}
		}
		if (!(await trackedCall(worker, "clear", {}))) break;
	}
	// Recorded while the last pass ran, or not ready to be taken over yet: those wait a little.
	if (database.sqlite.query("SELECT 1 FROM narrator_block_index_changes LIMIT 1").get())
		again.push(applied > 0 ? START_DELAY_MS : BLOCKED_DELAY_MS);
	return again.length ? Math.min(...again) : undefined;
}

/** The worker's own connection writes to the main database: name it to the write-lock probe. */
async function trackedCall<Action extends keyof BlockIndexSteps>(
	worker: IndexWorker,
	action: Action,
	request: BlockIndexSteps[Action]["request"],
): Promise<BlockIndexSteps[Action]["result"]> {
	const done = trackDbWriter("block-index");
	try {
		return await worker.call(action, request);
	} finally {
		done();
	}
}

/** One pass over the recorded changes. Returns how many it settled. */
async function takeChanges(worker: IndexWorker, going: () => boolean): Promise<number> {
	let applied = 0;
	let afterSeq = 0;
	while (going()) {
		const changes = await trackedCall(worker, "changes", {
			afterSeq,
			main: hasBlockIndex(database.sqlite),
		});
		applied += changes.applied;
		afterSeq = changes.lastSeq;
		if (!changes.more) break;
	}
	return applied;
}

/** One slice of filling the file. Returns the disk space it lacks, if it does. */
async function fill(worker: IndexWorker): Promise<number | undefined> {
	runner.fillStarted ||= Date.now();
	const slice = await worker.call("fill", {});
	if (slice.needsBytes) return slice.needsBytes;
	if (slice.resync.length) {
		// Loaded late: the sync imports this module.
		const { reindexEnvelope } = await import("./narrator-block-sync");
		for (const id of slice.resync)
			database.sqlite.transaction(() => {
				reindexEnvelope(id);
				runner.fillResynced++;
			})();
	}
	if (slice.filled) {
		runner.filled = true;
		logger.info("Search index file filled", {
			durationMs: Date.now() - runner.fillStarted,
			resynced: runner.fillResynced,
		});
		runner.fillStarted = 0;
		runner.fillResynced = 0;
		runner.onFilled?.();
	}
	return undefined;
}

/**
 * The file is complete: search reads it from here on, and the main database's index goes once no
 * query can still be on it. Returns how long that takes. Until then the worker keeps both current,
 * so a restart in between starts from either.
 */
function switchOver(): number {
	if (!isBlockIndexInFile()) {
		setBlockIndexInFile(true);
		runner.retireAt = Date.now() + runner.retireGraceMs;
	}
	const wait = runner.retireAt - Date.now();
	if (wait > 0) return wait;
	database.sqlite.transaction(() => {
		const link = readSearchIndexLink(database.sqlite);
		if (!link) throw new Error("search index file is not linked");
		retireBlockIndex(database.sqlite);
		writeSearchIndexLink(database.sqlite, { ...link, inFile: true });
	})();
	logger.info("Search reads its own index file now; the old index in the database is cleared");
	return 0;
}

function noteNoSpace(needsBytes: number): void {
	if (Date.now() - runner.noSpaceLoggedAt < 6 * 60 * 60_000) return;
	runner.noSpaceLoggedAt = Date.now();
	logger.warn(
		"Not enough disk space to move the search index to its own file; search keeps using the old one",
		{ missingMiB: Math.ceil(needsBytes / 1024 / 1024) },
	);
}

/** Shutdown: the running step ends and the worker closes its connections. */
export async function stopBlockIndexWorker(): Promise<void> {
	runner.stopped = true;
	stopBlockIndex();
	await opening?.catch(() => {});
	await closeWorker();
	await runner.running;
}

/** Keep the worker off the main database until the returned function is called (VACUUM). */
export async function pauseBlockIndex(): Promise<() => void> {
	runner.pauses++;
	stopBlockIndex();
	let resumed = false;
	const resume = () => {
		if (resumed) return;
		resumed = true;
		runner.pauses--;
		if (runner.pauses === 0 && hasChanges()) scheduleBlockIndex();
	};
	try {
		await runner.running;
		await closeWorker();
	} catch (error) {
		resume();
		throw error;
	}
	return resume;
}

/** Tests: let the job run by itself, with the real worker or the one `connect` gives. */
export function setBlockIndexAutoRunForTests(
	enabled: boolean,
	options: { connect?: () => Promise<IndexWorker>; retireGraceMs?: number } = {},
): void {
	runner.autoRun = enabled;
	runner.connect = options.connect;
	runner.retireGraceMs = options.retireGraceMs ?? RETIRE_GRACE_MS;
	if (!enabled) stopBlockIndex();
}

/** Tests: forget the worker and what is known of the file, or have it be complete (`filled`). */
export async function resetBlockIndexForTests(filled?: boolean): Promise<void> {
	runner.stopped = true;
	stopBlockIndex();
	await closeWorker();
	await runner.running;
	runner.stopped = false;
	runner.filled = filled;
	runner.retireAt = 0;
	changesTable = undefined;
}

export type { IndexWorker };
