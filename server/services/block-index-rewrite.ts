/**
 * block-index-rewrite.ts — bring the block search index's existing entries to the current
 * text rules (`BLOCK_INDEX_TEXT_VERSION`, shared/narrator-blocks/plan.ts §4.6).
 *
 * The store writes every new entry with the current rules. Once per version, after the reindex
 * job, the block jobs (`narrator-block-backfill.ts`) go over every block-format envelope again
 * and replace each block's entry; this module keeps that pass's durable state in
 * `maintenance_jobs` and does the index work around it. An index that starts empty (created,
 * or cleared for the reindex job) is marked current at once (`ensureFts`).
 *
 * Replacing an entry deletes the old one. By default FTS5 rewrites a segment as soon as a
 * tenth of its rows are deleted (`deletemerge`), which on a large index made single commits
 * rewrite hundreds of milliseconds' worth of segment. So the pass starts by setting
 * `deletemerge` to 0, where a delete only leaves a tombstone, and once every entry is
 * replaced the index is merged a few pages at a time (`merge`, about 10 ms a step) until
 * nothing is left to merge, which drops the old text and its tombstones; `deletemerge` then
 * goes back to the default. The index stays searchable throughout: a block is found by its
 * old text until the pass reaches it.
 *
 * SQLite only, like the rest of block storage.
 */

import type { Database } from "bun:sqlite";
import { BLOCK_INDEX_TEXT_VERSION } from "@shared/narrator-blocks/plan";
import {
	BLOCK_INDEX_MERGE_JOB as MERGE_JOB,
	BLOCK_INDEX_REWRITE_JOB as REWRITE_JOB,
	hasBlockIndex,
} from "../db/fts";
import { logger } from "../lib/logger";
/** FTS5's default `deletemerge`, restored once the pass is over. */
const DEFAULT_DELETE_MERGE = 10;
/** Pages of merge work one step does; negative merges even a lone segment (§ FTS5 'merge'). */
const MERGE_STEP_PAGES = -16;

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

/**
 * Start the pass if it has not started: deletes from here on leave tombstones. Call inside the
 * transaction that writes the pass's first entries, so a crash cannot leave one without the
 * other.
 */
export function beginBlockIndexRewrite(sqlite: Database): void {
	if (readJob(sqlite, REWRITE_JOB)) return;
	setDeleteMerge(sqlite, 0);
	saveJob(sqlite, REWRITE_JOB, 0, false);
	logger.info("Block index rewrite started", { version: BLOCK_INDEX_TEXT_VERSION });
}

/** Record the pass's progress; `complete` once every envelope's entries were replaced. */
export function advanceBlockIndexRewrite(
	sqlite: Database,
	cursor: number,
	complete: boolean,
): void {
	saveJob(sqlite, REWRITE_JOB, cursor, complete);
	if (complete) logger.info("Block index rewrite complete; merging the index", { cursor });
}

/**
 * One merge step, in the caller's transaction. Returns whether it did any work; the step that
 * finds nothing left restores `deletemerge` and finishes the pass.
 */
export function mergeBlockIndexStep(sqlite: Database): boolean {
	const changes = () => (sqlite.query("SELECT total_changes() AS n").get() as { n: number }).n;
	const before = changes();
	sqlite
		.query("INSERT INTO narrator_blocks_fts(narrator_blocks_fts, rank) VALUES ('merge', ?)")
		.run(MERGE_STEP_PAGES);
	// FTS5: fewer than two rows changed means the merge found nothing to do.
	if (changes() - before >= 2) return true;
	setDeleteMerge(sqlite, DEFAULT_DELETE_MERGE);
	saveJob(sqlite, MERGE_JOB, 0, true);
	logger.info("Block index merged after its rewrite", { version: BLOCK_INDEX_TEXT_VERSION });
	return false;
}
