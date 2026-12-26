/**
 * block-index-core.ts — keeping the block search index in step with the main database
 * (docs/BLOCK_STORAGE-DESIGN.md §4.6). The index worker (`block-index-worker.ts`) runs these
 * steps on two connections of its own: `app`, the main database, and `file`, the index file
 * (`db/search-index-store.ts`). Tests run them inline.
 *
 *   - {@link openSearchIndex} opens the file, checks that it belongs to this database, and starts
 *     it over when it does not.
 *   - {@link applyBlockIndexChanges} takes over what changed since (`narrator_block_index_changes`):
 *     the entries are computed from the rows as they are now, written to the file, and only then
 *     are the change rows removed. A crash in between repeats them, which gives the same entries.
 *   - {@link fillSearchIndex} goes over every envelope once, for a new file or new text rules. It
 *     needs no check that a block stood still meanwhile: whatever changed is in the change rows,
 *     and those are applied after it on this same thread.
 *   - {@link clearRetiredBlockIndex} frees the index the main database used to hold.
 *
 * Only this thread writes the file, so its commits, however long a merge makes them, hold up
 * nobody. What it writes to the main database is small: change rows removed, one counter moved.
 * Until the first fill is complete search still reads the main database's own index, which
 * `main` keeps current as well, in short paced transactions.
 */

import type { Database } from "bun:sqlite";
import { existsSync, rmSync, statfsSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { BLOCK_INDEX_TEXT_VERSION } from "@shared/narrator-blocks/plan";
import { openDatabase } from "../db/connection";
import { replaceBlockIndexRow } from "../db/fts";
import {
	createBlockIndexTable,
	readSearchIndexLink,
	retiredBlockIndexes,
	writeSearchIndexLink,
	writeSearchIndexSeq,
} from "../db/search-index-store";
import { sqliteErrorCode } from "../lib/db-resilience";
import {
	type BlockIndexEntry,
	readBlockIndexChanges,
	readBlockIndexFill,
} from "../lib/db-worker/block-backfill-query";
import { logger } from "../lib/logger";

/** A write transaction on the main database should stay under this, commit included. */
const MAIN_TARGET_MS = 25;
/** After one of T ms the next waits this many times T: at most a quarter of the lock is ours. */
const MAIN_PACE_FACTOR = 3;
/** The fill rests as long as it worked: it shares the disk with the server. */
const FILL_PACE_FACTOR = 1;
const MAX_PACE_MS = 10_000;
/** Tries for a main database transaction while another connection holds its write lock. */
const LOCK_TRIES = 40;
const LOCK_BACKOFF_MS = 100;
/** A write that took this long is logged with where the time went. */
const SLOW_WRITE_MS = 1_000;

const CHANGES = { maxRows: 500, maxIndexChars: 512 * 1024, budgetMs: 500 };
/** Index text one slice may write to the main database's own index, sized by its last commit. */
const MAIN_CHARS = { initial: 32 * 1024, min: 4 * 1024, max: 256 * 1024 };
const FILL = {
	maxEnvelopes: 200,
	maxSourceBytes: 8 * 1024 * 1024,
	maxIndexChars: 1024 * 1024,
	budgetMs: 500,
};
/** Batches whose blocks the file remembers, to repeat them should the main database lose some. */
const REPLAY_BATCHES = 5_000;
const PRUNE_EVERY = 500;
/** Disk space the fill leaves free, on top of what the index still needs. */
const DISK_RESERVE_BYTES = 512 * 1024 * 1024;
/** Index bytes per character of text: 2.3 measured on source code and prose. */
const INDEX_BYTES_PER_CHAR = 3;
/** How long clearing works before it lets newer changes through. */
const CLEAR_BUDGET_MS = 2_000;

export interface BlockIndexConnections {
	app: Database;
	/** Null in tests of the main database's own index. */
	file: Database | null;
}

export interface StepOptions {
	/** Resolves after `ms`, or early once `signal` aborts. */
	sleep(ms: number): Promise<void>;
	signal?: AbortSignal;
	/** Tests: the free space on the disk of `path`, in place of the real one. */
	freeBytes?(path: string): number;
}

function freeDiskBytes(path: string): number {
	const disk = statfsSync(path);
	return disk.bavail * disk.bsize;
}

interface FileState {
	epoch: number;
	seq: number;
	/** Batches after this one can be repeated from `block_index_recent`. */
	replay_from: number;
	text_version: number;
	fill_cursor: number;
	filled: number;
}

export function isLockError(error: unknown): boolean {
	const code = sqliteErrorCode(error);
	return !!code && (code.startsWith("SQLITE_BUSY") || code.startsWith("SQLITE_LOCKED"));
}

/** Run a main database transaction, waiting off SQLite's busy handler while the lock is taken. */
async function onMain<T>(options: StepOptions, run: () => T): Promise<T> {
	for (let attempt = 1; ; attempt++) {
		try {
			return run();
		} catch (error) {
			if (!isLockError(error) || attempt >= LOCK_TRIES || options.signal?.aborted) throw error;
			await options.sleep(LOCK_BACKOFF_MS);
		}
	}
}

// ─── The file ────────────────────────────────────────────────────────────────

function fileState(file: Database): FileState {
	const state = file
		.query("SELECT * FROM block_index_state WHERE id = 1")
		.get() as FileState | null;
	if (!state) throw new Error("search index file has no state");
	return state;
}

/** Whether every block's entry is in the file, by the current text rules. */
export function isSearchIndexFilled(file: Database): boolean {
	return !!fileState(file).filled;
}

function openFile(path: string): Database {
	const file = openDatabase(path);
	// A change row is removed from the main database once the file has the change, and the two are
	// not checkpointed in order: with NORMAL a power loss could keep the removal and lose the entry.
	file.run("PRAGMA synchronous = FULL");
	return file;
}

function createFile(app: Database, path: string, inFile: boolean): Database {
	for (const suffix of ["", "-wal", "-shm"]) rmSync(path + suffix, { force: true });
	const file = openFile(path);
	// Never 0 (disownSearchIndex).
	const epoch = 1 + Math.floor(Math.random() * (Number.MAX_SAFE_INTEGER - 1));
	file.transaction(() => {
		createBlockIndexTable(file);
		file.run(`CREATE TABLE block_index_state (
			id INTEGER PRIMARY KEY CHECK (id = 1), epoch INTEGER NOT NULL, seq INTEGER NOT NULL,
			replay_from INTEGER NOT NULL, text_version INTEGER NOT NULL,
			fill_cursor INTEGER NOT NULL, filled INTEGER NOT NULL)`);
		file.run(
			"CREATE TABLE block_index_recent (block_rowid INTEGER PRIMARY KEY, seq INTEGER NOT NULL)",
		);
		file
			.query("INSERT INTO block_index_state VALUES (1, ?, 0, 0, ?, 0, 0)")
			.run(epoch, BLOCK_INDEX_TEXT_VERSION);
	})();
	writeSearchIndexLink(app, { epoch, seq: 0, inFile });
	return file;
}

/** Why the file cannot serve this database as it is, or null when it can. */
function mismatch(link: { epoch: number; seq: number }, state: FileState): string | null {
	if (link.epoch !== state.epoch) return "it belongs to another database, or its rows moved";
	if (state.seq < link.seq) return "it is older than the database";
	if (link.seq < state.replay_from) return "the database is much older than it";
	return null;
}

/**
 * Open the index file, checked against the main database. `rebuilt` says why it was started over,
 * null when it was not: it is then empty, and search finds what the fill has reached.
 */
export function openSearchIndex(
	app: Database,
	path: string,
): { file: Database; rebuilt: string | null } {
	const link = readSearchIndexLink(app);
	if (!link) return { file: createFile(app, path, false), rebuilt: null };
	let reason: string | null = "it is missing";
	if (existsSync(path)) {
		let file: Database | undefined;
		try {
			file = openFile(path);
			const state = fileState(file);
			reason = mismatch(link, state);
			if (!reason) {
				if (state.seq > link.seq) repeatRecent(app, file, link.seq, state.seq);
				if (state.text_version !== BLOCK_INDEX_TEXT_VERSION)
					file
						.query("UPDATE block_index_state SET text_version = ?, fill_cursor = 0, filled = 0")
						.run(BLOCK_INDEX_TEXT_VERSION);
				return { file, rebuilt: null };
			}
			file.close();
		} catch (error) {
			file?.close();
			if (isLockError(error)) throw error;
			reason = String(error);
		}
	}
	return { file: createFile(app, path, link.inFile), rebuilt: reason };
}

/**
 * The file has batches the main database does not know of: the process ended between the two
 * commits, or the main database lost its last ones (power loss, a restored backup). Their blocks
 * may not be what the file says, so they count as changed.
 */
function repeatRecent(app: Database, file: Database, from: number, to: number): void {
	const rows = file
		.query("SELECT block_rowid AS rowid FROM block_index_recent WHERE seq > ?")
		.all(from) as Array<{ rowid: number }>;
	app.transaction(() => {
		const add = app.query(
			"INSERT INTO narrator_block_index_changes (block_rowid, hidden) VALUES (?, 1)",
		);
		for (const row of rows) add.run(row.rowid);
		writeSearchIndexSeq(app, to);
	})();
	logger.info("Search index is ahead of the database; repeating its last changes", {
		batches: to - from,
		blocks: rows.length,
	});
}

/** In rowid order: FTS5 flushes its pending terms whenever a write goes back. */
function sorted<T extends BlockIndexEntry>(entries: readonly T[]): T[] {
	return [...entries].sort((a, b) => a.rowid - b.rowid);
}

/** Log a slow file write by phase: a merge that falls due is paid at the commit. */
function timedWrite(file: Database, what: string, chars: number, write: () => void): void {
	const started = performance.now();
	let written = started;
	file.transaction(() => {
		write();
		written = performance.now();
	})();
	const finished = performance.now();
	if (finished - started > SLOW_WRITE_MS)
		logger.info("Slow search index write; it held up nothing else", {
			what,
			chars,
			writeMs: Math.round(written - started),
			commitMs: Math.round(finished - written),
		});
}

// ─── Changes ─────────────────────────────────────────────────────────────────

/** Sizes carried from step to step on one pair of connections. */
export interface BlockIndexPacing {
	mainChars: number;
	/** The retired index being cleared, and how far. */
	clearing?: { table: string; cursor: number; last: number; rows: number };
}

export function newBlockIndexPacing(): BlockIndexPacing {
	return { mainChars: MAIN_CHARS.initial };
}

export interface ChangesResult {
	/** Change rows settled. */
	applied: number;
	lastSeq: number;
	more: boolean;
}

/**
 * Bring the entries of the next changed blocks up to date, from `afterSeq` on. With `main`, the
 * main database's own index too: search still reads that one.
 */
export async function applyBlockIndexChanges(
	{ app, file }: BlockIndexConnections,
	request: { afterSeq: number; main: boolean },
	pacing: BlockIndexPacing,
	options: StepOptions,
): Promise<ChangesResult> {
	const budget = request.main ? pacing.mainChars : CHANGES.maxIndexChars;
	// One read transaction: the rows and the changes recorded for them are of the same moment.
	const slice = app
		.transaction(() => {
			const read = readBlockIndexChanges(app, {
				...CHANGES,
				afterSeq: request.afterSeq,
				maxIndexChars: budget,
			});
			return read;
		})
		.deferred();
	const result = { applied: 0, lastSeq: slice.lastSeq, more: slice.more };
	if (!slice.entries.length) return result;
	const entries = sorted(slice.entries);
	const chars = entries.reduce((sum, entry) => sum + entry.text.length, 0);
	let seq = 0;
	if (file) {
		seq = fileState(file).seq + 1;
		timedWrite(file, "changes", chars, () => {
			const recent = file.query("INSERT OR REPLACE INTO block_index_recent VALUES (?, ?)");
			for (const entry of entries) {
				replaceBlockIndexRow(file, entry.rowid, entry.text);
				recent.run(entry.rowid, seq);
			}
			file.query("UPDATE block_index_state SET seq = ?").run(seq);
			if (seq % PRUNE_EVERY === 0 && seq > REPLAY_BATCHES) {
				const from = seq - REPLAY_BATCHES;
				file.query("DELETE FROM block_index_recent WHERE seq <= ?").run(from);
				file.query("UPDATE block_index_state SET replay_from = ?").run(from);
			}
		});
	}
	const elapsed = await onMain(options, () => {
		const started = performance.now();
		app.transaction(() => {
			if (request.main)
				for (const entry of entries) replaceBlockIndexRow(app, entry.rowid, entry.text);
			const settled = app.query("DELETE FROM narrator_block_index_changes WHERE seq = ?");
			for (const entry of entries)
				for (const change of entry.seqs) result.applied += settled.run(change).changes;
			if (file) writeSearchIndexSeq(app, seq);
		})();
		return performance.now() - started;
	});
	if (request.main) {
		if (elapsed > MAIN_TARGET_MS) pacing.mainChars = Math.max(MAIN_CHARS.min, budget >> 1);
		else if (elapsed < MAIN_TARGET_MS / 2 && chars >= budget)
			pacing.mainChars = Math.min(MAIN_CHARS.max, Math.ceil(budget * 1.25));
		await options.sleep(Math.min(MAX_PACE_MS, elapsed * MAIN_PACE_FACTOR));
	}
	return result;
}

// ─── Fill ────────────────────────────────────────────────────────────────────

export interface FillResult {
	filled: boolean;
	/** Envelopes for the main thread to sync, which records their blocks as changed. */
	resync: string[];
	/** Free space the fill waits for; it wrote nothing. */
	needsBytes?: number;
}

/** Characters the main database's own index covers, from FTS5's averages record (its row 1). */
export function indexedChars(app: Database): number {
	try {
		const row = app.query("SELECT block FROM narrator_blocks_fts_data WHERE id = 1").get() as {
			block: Uint8Array;
		} | null;
		if (!row) return 0;
		// Two varints, most significant group first: the row count, then the column's tokens (a
		// trigram per character).
		const values: number[] = [];
		let value = 0;
		for (const byte of row.block) {
			value = value * 128 + (byte & 0x7f);
			if (byte & 0x80) continue;
			values.push(value);
			value = 0;
		}
		return values[1] ?? 0;
	} catch {
		return 0;
	}
}

function missingDiskSpace(app: Database, path: string, options: StepOptions): number {
	const size = existsSync(path) ? statSync(path).size : 0;
	const wanted = Math.max(0, indexedChars(app) * INDEX_BYTES_PER_CHAR - size) + DISK_RESERVE_BYTES;
	return Math.max(0, wanted - (options.freeBytes ?? freeDiskBytes)(dirname(path)));
}

/** Write the entries of the next envelopes, in one transaction with how far the fill has got. */
export async function fillSearchIndex(
	app: Database,
	file: Database,
	options: StepOptions,
): Promise<FillResult> {
	const state = fileState(file);
	if (state.filled) return { filled: true, resync: [] };
	const needsBytes = missingDiskSpace(app, file.filename, options);
	if (needsBytes > 0) return { filled: false, resync: [], needsBytes };
	const started = performance.now();
	const slice = app
		.transaction(() => {
			const read = readBlockIndexFill(app, { ...FILL, afterRowid: state.fill_cursor });
			return read;
		})
		.deferred();
	const entries = sorted(slice.entries);
	const chars = entries.reduce((sum, entry) => sum + entry.text.length, 0);
	timedWrite(file, "fill", chars, () => {
		for (const entry of entries) replaceBlockIndexRow(file, entry.rowid, entry.text);
		file
			.query("UPDATE block_index_state SET fill_cursor = ?, filled = ?")
			.run(slice.lastRowid, slice.done ? 1 : 0);
	});
	if (!slice.done)
		await options.sleep(Math.min(MAX_PACE_MS, (performance.now() - started) * FILL_PACE_FACTOR));
	return { filled: slice.done, resync: slice.resync };
}

// ─── The index left behind in the main database ──────────────────────────────

/**
 * One entry in this many is kept until the end. An FTS5 merge step ends once it has written a
 * page, and reads on while everything it meets is deleted: with nothing left, one step would go
 * through the whole index in a single transaction.
 */
const CLEAR_KEEPS_ONE_IN = 100;
const CLEAR_ROWS = { initial: 50, min: 5, max: 1_000 };

function configure(app: Database, table: string, command: string, value: number): void {
	app.query(`INSERT INTO ${table}(${table}, rank) VALUES (?, ?)`).run(command, value);
}

/**
 * Run one short transaction on the main database, then the pause it is owed. Returns how long the
 * transaction took.
 */
async function pacedWrite(options: StepOptions, transaction: () => void): Promise<number> {
	const elapsed = await onMain(options, () => {
		const started = performance.now();
		transaction();
		return performance.now() - started;
	});
	await options.sleep(Math.min(MAX_PACE_MS, elapsed * MAIN_PACE_FACTOR));
	return elapsed;
}

/**
 * Free a retired block index a little at a time, for up to {@link CLEAR_BUDGET_MS}: its pages can
 * then be reused, and VACUUM returns them to the disk. SQLite refuses writes to an FTS5 index's
 * own tables, so this deletes nearly every entry, merges the index a page at a time, which drops
 * what was deleted, and removes the little that is left. Returns whether there is more to do.
 */
export async function clearRetiredBlockIndex(
	app: Database,
	pacing: BlockIndexPacing,
	options: StepOptions,
): Promise<boolean> {
	const table = retiredBlockIndexes(app)[0];
	if (!table) return false;
	const until = performance.now() + CLEAR_BUDGET_MS;
	if (pacing.clearing?.table !== table) {
		const edge = (order: string) =>
			(
				app.query(`SELECT rowid FROM ${table} ORDER BY rowid ${order} LIMIT 1`).get() as {
					rowid: number;
				} | null
			)?.rowid ?? 0;
		pacing.clearing = {
			table,
			cursor: edge("ASC") - 1,
			last: edge("DESC"),
			rows: CLEAR_ROWS.initial,
		};
		const prepare = app.transaction(() => {
			configure(app, table, "automerge", 0);
			try {
				configure(app, table, "deletemerge", 0);
			} catch {
				// An FTS5 without the option (before 3.43) has nothing to set.
			}
		});
		await pacedWrite(options, prepare);
	}
	const clearing = pacing.clearing;
	const deleteRows = app.transaction((from: number, to: number) => {
		const remove = app.query(
			`DELETE FROM ${table} WHERE rowid > ? AND rowid <= ? AND rowid % ${CLEAR_KEEPS_ONE_IN} <> 0`,
		);
		remove.run(from, to);
	});
	/** Whether the step merged anything. */
	const merge = app.transaction(() => {
		const changes = () => (app.query("SELECT total_changes() AS n").get() as { n: number }).n;
		const before = changes();
		// Negative: merge every segment, not only a level that has too many. FTS5 reports a step
		// that found nothing to do as fewer than two rows changed.
		configure(app, table, "merge", -1);
		return changes() - before >= 2;
	});
	while (performance.now() < until && !options.signal?.aborted) {
		if (clearing.cursor < clearing.last) {
			const rows = clearing.rows;
			const elapsed = await pacedWrite(options, () =>
				deleteRows(clearing.cursor, clearing.cursor + rows),
			);
			clearing.cursor += rows;
			if (elapsed > MAIN_TARGET_MS) clearing.rows = Math.max(CLEAR_ROWS.min, rows >> 1);
			else if (elapsed < MAIN_TARGET_MS / 2)
				clearing.rows = Math.min(CLEAR_ROWS.max, Math.ceil(rows * 1.25));
			continue;
		}
		let worked = false;
		await pacedWrite(options, () => {
			worked = merge();
		});
		if (worked) continue;
		await pacedWrite(options, () => void app.run(`DROP TABLE ${table}`));
		pacing.clearing = undefined;
		logger.info("The search index the main database used to hold is cleared", { table });
		return retiredBlockIndexes(app).length > 0;
	}
	return true;
}
