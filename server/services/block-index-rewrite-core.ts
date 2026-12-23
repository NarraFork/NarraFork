/**
 * block-index-rewrite-core.ts — the block index rewrite itself (`BLOCK_INDEX_TEXT_VERSION`,
 * shared/narrator-blocks/plan.ts §4.6), run on a connection of its own: the rewrite worker's
 * (`block-index-rewrite-worker.ts`) in production, the test database inline in tests.
 *
 * The store writes every new entry with the current rules. Once per version, after the reindex
 * job, this pass goes over every block-format envelope and replaces each block's entry, then
 * merges the index so the old text and its tombstones are dropped. On a real 31 GB database the
 * pass took the index from 10.5 GB to 3.5 GB, but run on the main thread it stalled the event
 * loop up to 1.5 s, mostly in merge steps; it now runs on its own connection, in short
 * transactions sized by how long the last one took, each followed by a pause three times as
 * long (so it holds the write lock at most a quarter of the time).
 *
 * Replacing an entry deletes the old one. By default FTS5 rewrites a segment as soon as a tenth
 * of its rows are deleted (`deletemerge`), so the pass first sets `deletemerge` to 0, where a
 * delete only leaves a tombstone, and once every entry is replaced it merges the index a few
 * pages at a time (`merge`, -16 pages down to -1 when steps run long) until a step finds nothing
 * to do; `deletemerge` then goes back to the default.
 *
 * Every write transaction saves the pass's progress in `maintenance_jobs` with what it wrote, so
 * a restart resumes where the last commit left off (an envelope written in part is written
 * again), and FTS5 keeps a merge's progress in the index itself. Pausing the block jobs (the
 * `reindex` row's `paused`) stops the pass at its next transaction. The index stays searchable
 * throughout: a block is found by its old text until the pass reaches it.
 *
 * SQLite only, like the rest of block storage.
 */

import type { Database } from "bun:sqlite";
import { BLOCK_INDEX_TEXT_VERSION } from "@shared/narrator-blocks/plan";
import {
	BLOCK_INDEX_MERGE_JOB as MERGE_JOB,
	BLOCK_INDEX_REWRITE_JOB as REWRITE_JOB,
	hasBlockIndex,
	replaceBlockIndexRow,
} from "../db/fts";
import { sqliteErrorCode } from "../lib/db-resilience";
import { type ReindexEnvelope, runBlockReindexSlice } from "../lib/db-worker/block-backfill-query";
import { logger } from "../lib/logger";

/** FTS5's default `deletemerge`, restored once the pass is over. */
const DEFAULT_DELETE_MERGE = 10;
/** A write transaction should stay under this, commit included. */
export const REWRITE_TARGET_MS = 25;
/** After a transaction of T ms, the next waits this many times T (the pass's share is a quarter). */
const PACE_FACTOR = 3;
const MAX_PACE_MS = 30_000;
/** How long one step (a slice, or a run of merge steps) may run before it returns. */
const STEP_BUDGET_MS = 2_000;
/** Index text one transaction writes, sized by how long the last one took. */
const TX_CHARS = { initial: 32 * 1024, min: 2 * 1024, max: 256 * 1024 };
/** Pages of merge work one step asks for; negative merges even a lone segment (FTS5 'merge'). */
const MERGE_PAGES = { initial: 16, min: 1, max: 16 };
/** After a busy write lock, the pass waits this long before its next try. */
const BUSY_BACKOFF_MS = 250;
const SLICE = { maxEnvelopes: 100, maxSourceBytes: 4 * 1024 * 1024, maxIndexChars: 256 * 1024 };

export interface BlockIndexRewriteState {
	/** The rewrite's cursor: the last `narrator_messages.rowid` whose blocks it replaced. */
	cursor: number;
	/** Every envelope's entries were replaced. */
	rewritten: boolean;
	/** The index was merged afterwards and `deletemerge` restored: nothing left to do. */
	merged: boolean;
}

interface JobRow {
	cursor: number;
	complete: number;
}

function readJob(sqlite: Database, job: string): JobRow | null {
	return (
		sqlite
			.query<JobRow, [string]>("SELECT cursor, complete FROM maintenance_jobs WHERE job = ?")
			.get(job) ?? null
	);
}

function saveJob(sqlite: Database, job: string, cursor: number, complete: boolean): void {
	sqlite
		.query(
			`INSERT INTO maintenance_jobs (job, cursor, complete, updated_at) VALUES (?, ?, ?, ?)
			ON CONFLICT(job) DO UPDATE SET cursor = excluded.cursor, complete = excluded.complete,
				updated_at = excluded.updated_at`,
		)
		.run(job, cursor, complete ? 1 : 0, new Date().toISOString());
}

/** Set the index's `deletemerge`; an FTS5 without the option (before 3.43) has nothing to set. */
function setDeleteMerge(sqlite: Database, percent: number): void {
	try {
		sqlite
			.query("INSERT INTO narrator_blocks_fts(narrator_blocks_fts, rank) VALUES ('deletemerge', ?)")
			.run(percent);
	} catch (error) {
		logger.info("Block FTS index has no deletemerge option", { error: String(error) });
	}
}

/** Where the pass stands. A database without the block index has nothing to rewrite. */
export function blockIndexRewriteState(sqlite: Database): BlockIndexRewriteState {
	if (!hasBlockIndex(sqlite)) return { cursor: 0, rewritten: true, merged: true };
	const rewrite = readJob(sqlite, REWRITE_JOB);
	const merge = readJob(sqlite, MERGE_JOB);
	return {
		cursor: rewrite?.cursor ?? 0,
		rewritten: !!rewrite?.complete,
		merged: !!merge?.complete,
	};
}

/** The block jobs are paused from the storage page: the pass waits with them. */
function paused(sqlite: Database): boolean {
	const row = sqlite
		.query<{ paused: number }, []>(
			"SELECT paused FROM narrator_block_backfill WHERE job = 'reindex'",
		)
		.get();
	return !!row?.paused;
}

/** Start the pass if it has not started: deletes from here on leave tombstones. */
function begin(sqlite: Database): void {
	if (readJob(sqlite, REWRITE_JOB)) return;
	setDeleteMerge(sqlite, 0);
	saveJob(sqlite, REWRITE_JOB, 0, false);
	logger.info("Block index rewrite started", { version: BLOCK_INDEX_TEXT_VERSION });
}

/** How far a slice's writes have got: an envelope, and a block of it. */
interface Position {
	envelope: number;
	block: number;
}

type Written =
	| { stopped: true }
	| {
			stopped: false;
			envelopes: number;
			blocks: number;
			chars: number;
			/** The envelope the slice stopped before, when it moved since the read. */
			moved: number | undefined;
	  };

/**
 * One write transaction of a rewrite slice, from `at` on, until `maxChars` of index text or
 * {@link REWRITE_TARGET_MS} (at least one block or envelope). Each envelope is checked against
 * what the slice read: rows, revisions and adopted ledger attempts unchanged, no sync queued for
 * it. One that moved is not written: the slice stops before it (`moved`) and the next slice
 * reads it again. One that keeps moving (`skip`, an envelope still being written to) is passed
 * over: the store's sync writes its entries with the current rules. A block whose entry is owed
 * (`narrator_block_index_queue`) is left to that queue.
 */
function writeSlice(
	sqlite: Database,
	envelopes: ReindexEnvelope[],
	at: Position,
	cursor: number,
	lastRowid: number,
	done: boolean,
	maxChars: number,
	started: number,
	skip: number | undefined,
): Written {
	return sqlite
		.transaction((): Written => {
			const state = blockIndexRewriteState(sqlite);
			if (paused(sqlite) || state.rewritten || state.cursor !== cursor) return { stopped: true };
			begin(sqlite);
			const rows = sqlite.query<
				{ rowid: number; id: string; revision: number; ledger: string | null },
				[string]
			>(
				`SELECT rowid, id, revision, ledger_revision AS ledger FROM narrator_blocks
				 WHERE message_id = ? ORDER BY ordinal`,
			);
			const queued = sqlite.query("SELECT 1 FROM narrator_block_sync_queue WHERE message_id = ?");
			const owed = sqlite.query("SELECT 1 FROM narrator_block_index_queue WHERE block_id = ?");
			const written = {
				envelopes: 0,
				blocks: 0,
				chars: 0,
				moved: undefined as number | undefined,
			};
			const spent = () =>
				written.envelopes + written.blocks > 0 &&
				(written.chars >= maxChars || performance.now() - started > REWRITE_TARGET_MS);
			let next = cursor;
			while (at.envelope < envelopes.length && !spent()) {
				const envelope = envelopes[at.envelope];
				if (!envelope.resync && envelope.rowid !== skip) {
					const current = rows.all(envelope.id);
					const asRead =
						!queued.get(envelope.id) &&
						current.length === envelope.blocks.length &&
						current.every((row, ordinal) => {
							const block = envelope.blocks[ordinal];
							return (
								row.rowid === block.rowid &&
								row.id === block.id &&
								row.revision === block.revision &&
								row.ledger === (block.ledgerRevision ?? null)
							);
						});
					if (!asRead) {
						written.moved = envelope.rowid;
						break;
					}
					// In rowid order: FTS5 flushes its pending terms whenever a write goes back.
					const blocks = envelope.blocks
						.filter((block): block is typeof block & { text: string } => block.text !== null)
						.sort((a, b) => a.rowid - b.rowid);
					while (at.block < blocks.length && !spent()) {
						const block = blocks[at.block++];
						if (owed.get(block.id)) continue;
						replaceBlockIndexRow(sqlite, block.rowid, block.text);
						written.blocks++;
						written.chars += block.text.length;
					}
					if (at.block < blocks.length) break;
				}
				// Not computed by the reader (its rows did not line up, or a sync was queued): the
				// store's sync writes its entries with the current rules.
				next = envelope.rowid;
				at.envelope++;
				at.block = 0;
				written.envelopes++;
			}
			const complete = done && written.moved === undefined && at.envelope === envelopes.length;
			saveJob(sqlite, REWRITE_JOB, complete ? lastRowid : next, complete);
			if (complete) logger.info("Block index rewrite complete; merging the index", { lastRowid });
			return { stopped: false, ...written };
		})
		.immediate();
}

/**
 * One merge step, in its own transaction. Returns whether it did any work; the step that finds
 * nothing left restores `deletemerge` and finishes the pass.
 */
function mergeStep(sqlite: Database, pages: number): "paused" | "merged" | "done" {
	return sqlite
		.transaction(() => {
			if (paused(sqlite)) return "paused" as const;
			const changes = () => (sqlite.query("SELECT total_changes() AS n").get() as { n: number }).n;
			const before = changes();
			sqlite
				.query("INSERT INTO narrator_blocks_fts(narrator_blocks_fts, rank) VALUES ('merge', ?)")
				.run(-pages);
			// FTS5: fewer than two rows changed means the merge found nothing to do.
			if (changes() - before >= 2) return "merged" as const;
			setDeleteMerge(sqlite, DEFAULT_DELETE_MERGE);
			saveJob(sqlite, MERGE_JOB, 0, true);
			logger.info("Block index merged after its rewrite", { version: BLOCK_INDEX_TEXT_VERSION });
			return "done" as const;
		})
		.immediate();
}

function isLockError(error: unknown): boolean {
	const code = sqliteErrorCode(error);
	return !!code && (code.startsWith("SQLITE_BUSY") || code.startsWith("SQLITE_LOCKED"));
}

export interface RewriteStepOptions {
	/** Resolves after `ms`, or early once `signal` aborts. */
	sleep(ms: number): Promise<void>;
	signal?: AbortSignal;
}

/** Sizes of the next transaction, carried from step to step on one connection. */
export interface RewritePacing {
	chars: number;
	pages: number;
	/** The envelope that last stopped a slice by moving, and how many slices in a row it did. */
	moving: { rowid: number; count: number } | undefined;
}

/** Slices an envelope may stop in a row by moving before the pass passes over it. */
const MAX_MOVING = 5;

export function newRewritePacing(): RewritePacing {
	return { chars: TX_CHARS.initial, pages: MERGE_PAGES.initial, moving: undefined };
}

/**
 * Do one step of the pass: one rewrite slice (read, then written in paced transactions), or
 * merge steps for up to {@link STEP_BUDGET_MS}. Returns whether there was work to do; false once
 * the pass is over or paused.
 */
export async function runBlockIndexRewriteStep(
	sqlite: Database,
	pacing: RewritePacing,
	options: RewriteStepOptions,
): Promise<boolean> {
	const state = blockIndexRewriteState(sqlite);
	if (state.merged || paused(sqlite)) return false;
	const pace = (elapsedMs: number) =>
		options.sleep(Math.min(MAX_PACE_MS, Math.ceil(elapsedMs * PACE_FACTOR)));
	const stepStarted = performance.now();
	try {
		if (!state.rewritten) {
			const slice = runBlockReindexSlice(sqlite, {
				kind: "blockReindexSlice",
				afterRowid: state.cursor,
				...SLICE,
				budgetMs: 1_000,
				rewrite: true,
			});
			const at: Position = { envelope: 0, block: 0 };
			let cursor = state.cursor;
			const skip =
				pacing.moving && pacing.moving.count >= MAX_MOVING ? pacing.moving.rowid : undefined;
			while (!options.signal?.aborted) {
				const started = performance.now();
				const result = writeSlice(
					sqlite,
					slice.envelopes,
					at,
					cursor,
					slice.lastRowid,
					slice.done,
					pacing.chars,
					started,
					skip,
				);
				if (result.stopped) return true;
				if (result.moved !== undefined)
					pacing.moving = {
						rowid: result.moved,
						count: pacing.moving?.rowid === result.moved ? pacing.moving.count + 1 : 1,
					};
				else if (result.envelopes > 0) pacing.moving = undefined;
				const elapsed = performance.now() - started;
				if (elapsed > REWRITE_TARGET_MS) pacing.chars = Math.max(TX_CHARS.min, pacing.chars >> 1);
				else if (elapsed < REWRITE_TARGET_MS / 2 && result.chars >= pacing.chars)
					pacing.chars = Math.min(TX_CHARS.max, Math.ceil(pacing.chars * 1.25));
				cursor = blockIndexRewriteState(sqlite).cursor;
				await pace(elapsed);
				if (result.moved !== undefined || at.envelope >= slice.envelopes.length) return true;
			}
			return true;
		}
		while (!options.signal?.aborted && performance.now() - stepStarted < STEP_BUDGET_MS) {
			const started = performance.now();
			const result = mergeStep(sqlite, pacing.pages);
			const elapsed = performance.now() - started;
			// A merge step stops only between terms, so it can run past its pages: ask for fewer.
			if (elapsed > REWRITE_TARGET_MS) pacing.pages = Math.max(MERGE_PAGES.min, pacing.pages >> 1);
			else if (elapsed < REWRITE_TARGET_MS / 2)
				pacing.pages = Math.min(MERGE_PAGES.max, pacing.pages * 2);
			if (result !== "merged") return result === "done";
			await pace(elapsed);
		}
		return true;
	} catch (error) {
		if (!isLockError(error)) throw error;
		// Another connection held the write lock past this connection's short busy timeout.
		await options.sleep(BUSY_BACKOFF_MS);
		return true;
	}
}
